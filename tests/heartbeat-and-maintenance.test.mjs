// Regression coverage for the monitoring findings in __local__/code_review2.md, following
// the signed-off S1 policy (__local__/audit/lead/s1-monitoring.md).
import assert from 'node:assert/strict';
import { mkdtemp } from 'node:fs/promises';
import { resolve } from 'node:path';
import { before, test } from 'node:test';
import { bundleWorker, eventually, openDatabase, owner, receiver, runtime, sessionClient, putSettings } from './runtime.mjs';

before(bundleWorker);
const origin = 'https://croncoil.example.com';

async function login(mf) {
  const api = sessionClient(mf);
  assert.equal((await api('login', 'POST', { token: owner })).status, 200);
  return api;
}

async function preferences(api, changes = {}) {
  const { result } = await api('settings');
  const response = await putSettings(api, { ...result, ...changes });
  assert.equal(response.status, 200);
  return response.result;
}

async function configureAlerts(api, events = ['failure', 'recovery']) {
  await preferences(api, { allowlist: [receiver] });
  const destination = await api('notifications', 'POST', {
    type: 'webhook', name: 'Monitor alerts', url: 'https://' + receiver + '/notify',
  });
  assert.equal(destination.status, 201);
  assert.equal((await api('notifications/defaults', 'PUT', {
    notificationIds: [destination.result.id], events, threshold: 2,
  })).status, 200);
  return destination.result;
}

function ping(mf, created, suffix = '') {
  return mf.dispatchFetch(origin + '/api/v1/heartbeat/' + created.monitor.id + suffix, {
    method: 'POST', headers: { authorization: 'Bearer ' + created.token },
  });
}

test('M4 · a success right after /fail, a token rotate or an interval edit is not debounced', async t => {
  const mf = await runtime();
  t.after(() => mf.dispose());
  const api = await login(mf);
  const create = async name => {
    const response = await api('heartbeats', 'POST', { name, interval: 10, grace: 0 });
    assert.equal(response.status, 201);
    return response.result;
  };
  const detail = async created => (await api('heartbeats/' + created.monitor.id)).result;

  const afterFail = await create('Fail recovery');
  assert.equal((await ping(mf, afterFail)).status, 204);
  assert.equal((await ping(mf, afterFail, '/fail')).status, 204);
  assert.equal((await detail(afterFail)).monitor.state, 'overdue');
  assert.equal((await ping(mf, afterFail)).status, 204);
  const recovered = await detail(afterFail);
  assert.equal(recovered.monitor.state, 'healthy', 'a success after /fail recovers immediately');
  assert.equal(recovered.history[0].event, 'recovered');

  const rotated = await create('Rotated token');
  assert.equal((await ping(mf, rotated)).status, 204);
  const rotation = await api('heartbeats/' + rotated.monitor.id + '/rotate', 'POST');
  assert.equal(rotation.status, 200);
  const rotatedPing = await mf.dispatchFetch(origin + '/api/v1/heartbeat/' + rotated.monitor.id, {
    method: 'POST', headers: { authorization: 'Bearer ' + rotation.result.token },
  });
  assert.equal(rotatedPing.status, 204);
  assert.equal((await detail(rotated)).history.filter(entry => entry.event === 'received').length, 2,
    'the first ping after a rotate is accepted');

  const edited = await create('Edited interval');
  assert.equal((await ping(mf, edited)).status, 204);
  const current = (await detail(edited)).monitor;
  assert.equal((await api('heartbeats/' + edited.monitor.id, 'PUT', {
    name: current.name, interval: 20, grace: 0, revision: current.revision,
  })).status, 200);
  assert.equal((await ping(mf, edited)).status, 204);
  assert.equal((await detail(edited)).history.filter(entry => entry.event === 'received').length, 2,
    'the first ping after a timing edit is accepted');
});

test('the first success after an explicit start advances the heartbeat deadline', async t => {
  const mf = await runtime();
  t.after(() => mf.dispose());
  const api = await login(mf);
  const response = await api('heartbeats', 'POST', { name: 'Completion signals', interval: 5, grace: 1 });
  assert.equal(response.status, 201);
  const created = response.result;
  const detail = async () => (await api('heartbeats/' + created.monitor.id)).result;
  assert.equal((await ping(mf, created, '/success')).status, 204);
  const previous = (await detail()).monitor.deadline;
  assert.equal((await ping(mf, created, '/start')).status, 204);
  assert.equal((await detail()).monitor.deadline, previous, 'a start is not a completion');
  assert.equal((await ping(mf, created, '/success')).status, 204);
  const completed = await detail();
  assert.deepEqual(completed.history.map(entry => entry.event), ['received', 'started', 'received']);
  assert.ok(completed.monitor.deadline > previous);
  assert.equal((await ping(mf, created, '/success')).status, 204);
  assert.deepEqual(await detail(), completed, 'resending the completion is still a no-op');
});

test('R4 · a late success before the alarm records the miss without a zero-length incident or failure alert', async t => {
  const persist = await mkdtemp(resolve('.wrangler', 'late-success-'));
  const alerts = [];
  const onFetch = async req => {
    if (new URL(req.url).pathname === '/notify') { alerts.push(await req.text()); return new Response(null, { status: 204 }); }
    return new Response(null, { status: 204 });
  };
  let mf = await runtime({ persist, onFetch });
  t.after(() => mf?.dispose());
  let api = await login(mf);
  await configureAlerts(api);
  const created = await api('heartbeats', 'POST', { name: 'Late success', interval: 5, grace: 0 });
  assert.equal(created.status, 201);
  await mf.dispose();
  mf = undefined;
  const db = await openDatabase(persist);
  const now = Date.now();
  const deadline = now - 1000;
  try {
    db.prepare("UPDATE heartbeats SET state = 'healthy', last_ping = ?, deadline = ?, history = '[]' WHERE id = ?")
      .run(now - 6 * 60_000, deadline, created.result.monitor.id);
  } finally { db.close(); }
  mf = await runtime({ persist, onFetch });
  api = await login(mf);
  // Login does not re-arm the alarm, so this ping wins the race against the deadline alarm.
  assert.equal((await ping(mf, created.result)).status, 204);
  const detail = (await api('heartbeats/' + created.result.monitor.id)).result;
  assert.equal(detail.monitor.state, 'healthy');
  assert.equal(detail.monitor.lastMissed, deadline);
  assert.equal(detail.monitor.lastRecovered, null);
  assert.deepEqual(detail.history.map(entry => entry.event), ['received', 'missed']);
  assert.equal(detail.history[1].id, undefined, 'the miss is history, not a failure transition');
  const state = await api('monitoring');
  assert.equal(state.result.transitions.filter(item => item.subject === created.result.monitor.id).length, 0);
  assert.equal(state.result.incidents.filter(item => item.subject === created.result.monitor.id).length, 0);
  await new Promise(done => setTimeout(done, 300));
  assert.equal(alerts.length, 0, 'a miss answered by the same ping never pages anyone');
});

test('R9 · a duplicate /fail for the same overdue episode records no second transition or alert', async t => {
  const persist = await mkdtemp(resolve('.wrangler', 'duplicate-fail-'));
  let mf = await runtime({ persist, onFetch: () => new Response(null, { status: 204 }) });
  t.after(() => mf?.dispose());
  const api = await login(mf);
  await configureAlerts(api);
  const created = await api('heartbeats', 'POST', { name: 'Duplicate fail', interval: 10, grace: 0 });
  assert.equal(created.status, 201);
  const id = created.result.monitor.id;
  assert.equal((await ping(mf, created.result, '/fail')).status, 204);
  const first = (await api('heartbeats/' + id)).result;
  assert.equal(first.monitor.state, 'overdue');
  assert.equal((await ping(mf, created.result, '/fail')).status, 204, 'the duplicate stays idempotent 204');
  const second = (await api('heartbeats/' + id)).result;
  assert.equal(second.monitor.state, 'overdue');
  assert.equal(second.history.filter(entry => entry.event === 'failed').length, 1);
  assert.equal((await api('monitoring')).result.incidents.filter(item => item.subject === id).length, 1);
  await mf.dispose();
  mf = undefined;
  const db = await openDatabase(persist);
  try {
    assert.equal(db.prepare('SELECT COUNT(*) AS n FROM monitor_transitions WHERE subject = ?').get(id).n, 1);
    assert.equal(db.prepare(`SELECT COUNT(*) AS n FROM deliveries d JOIN runs r ON r.id = d.run_id
      WHERE r.job_id = ? AND d.event = 'failure'`).get(id).n, 1);
  } finally { db.close(); }
});

test('R12 · pause keeps the incident and pending failure, and resume does not claim recovery', async t => {
  const mf = await runtime();
  t.after(() => mf.dispose());
  const api = await login(mf);
  await configureAlerts(api);
  const created = await api('heartbeats', 'POST', { name: 'Paused episode', interval: 10, grace: 0 });
  assert.equal(created.status, 201);
  const id = created.result.monitor.id;
  assert.equal((await api('maintenance', 'POST', {
    name: 'Long window', subjects: [id], starts: Date.now() - 1000, ends: Date.now() + 60_000,
  })).status, 201);
  assert.equal((await ping(mf, created.result, '/fail')).status, 204);
  const failed = (await api('heartbeats/' + id)).result.monitor;
  assert.equal(failed.state, 'overdue');
  assert.equal(failed.pendingRecovery, true, 'the suppressed failure is pending');
  const paused = (await api('heartbeats/' + id + '/pause', 'POST')).result;
  assert.equal(paused.state, 'paused');
  assert.equal(paused.pendingRecovery, true, 'pause does not drop the pending failure');
  assert.equal((await api('monitoring')).result.openCount, 1, 'pause keeps the incident open');
  const resumed = (await api('heartbeats/' + id + '/resume', 'POST')).result;
  assert.equal(resumed.state, 'waiting', 'resume never claims healthy');
  assert.equal(resumed.lastRecovered, null, 'resume records no recovery');
  assert.equal((await api('monitoring')).result.openCount, 1, 'resume keeps the incident open');
  assert.deepEqual((await api('monitoring')).result.transitions.filter(item => item.subject === id).map(item => item.event), ['failure']);
  assert.equal((await ping(mf, created.result)).status, 204);
  const recovered = (await api('heartbeats/' + id)).result.monitor;
  assert.equal(recovered.state, 'healthy', 'fresh evidence recovers after resume');
  assert.equal((await api('monitoring')).result.openCount, 0);
});

test('cancelling another maintenance window preserves the alert from an expired window', async t => {
  const persist = await mkdtemp(resolve('.wrangler', 'maintenance-cancel-overlap-'));
  const alerts = [];
  const onFetch = async request => {
    if (new URL(request.url).pathname === '/notify') alerts.push(await request.json());
    return new Response(null, { status: 204 });
  };
  let mf = await runtime({ persist, onFetch });
  t.after(() => mf?.dispose());
  let api = await login(mf);
  await configureAlerts(api, ['failure']);
  const created = await api('heartbeats', 'POST', { name: 'Overlapping maintenance heartbeat', interval: 10, grace: 0 });
  assert.equal(created.status, 201);
  const id = created.result.monitor.id;
  const now = Date.now();
  const schedule = async (name, starts, ends) => {
    const response = await api('maintenance', 'POST', { name, starts, ends, subjects: [id] });
    assert.equal(response.status, 201);
    return response.result.id;
  };
  const first = await schedule('First active window', now - 1000, now + 600_000);
  const overlap = await schedule('Second active window', now - 1000, now + 900_000);
  const future = await schedule('Unrelated future window', now + 1_800_000, now + 2_400_000);
  assert.equal((await ping(mf, created.result, '/fail')).status, 204);
  assert.equal((await api('maintenance/' + first, 'DELETE')).status, 200);
  const pending = async () => (await api('heartbeats/' + id)).result.monitor.pendingRecovery;
  assert.equal(await pending(), true, 'the remaining active window retains the alert');
  assert.equal((await api('heartbeats/' + id + '/pause', 'POST')).status, 200);
  assert.equal(alerts.length, 0);
  await mf.dispose();
  mf = undefined;
  const database = await openDatabase(persist);
  try { database.prepare('UPDATE maintenance SET ends = ? WHERE id = ?').run(Date.now() - 1, overlap); }
  finally { database.close(); }
  mf = await runtime({ persist, onFetch });
  api = await login(mf);
  assert.equal((await api('maintenance/' + future, 'DELETE')).status, 200);
  assert.equal(await pending(), true, 'cancelling a window that never started does not lose the earlier alert');
  assert.equal((await api('maintenance/' + overlap, 'DELETE')).status, 200);
  assert.equal(await pending(), true, 'removing an expired window does not lose the earlier alert');
  assert.equal((await api('heartbeats/' + id + '/resume', 'POST')).status, 200);
  await eventually(() => alerts.length === 1);
  assert.match(alerts[0].message, /Overlapping maintenance heartbeat/);
  assert.equal(await pending(), undefined);
  await putSettings(api, (await api('settings')).result);
  assert.equal((await api('notifications')).result.deliveries.filter(item => item.event === 'failure').length, 1);
});

test('R1 · malformed persisted heartbeat history and maintenance subjects never throw from the alarm', async t => {
  const persist = await mkdtemp(resolve('.wrangler', 'malformed-monitor-'));
  const alerts = [];
  const onFetch = async req => {
    if (new URL(req.url).pathname === '/notify') { alerts.push(await req.text()); return new Response(null, { status: 204 }); }
    return new Response(null, { status: 204 });
  };
  let mf = await runtime({ persist, onFetch });
  t.after(() => mf?.dispose());
  let api = await login(mf);
  await configureAlerts(api);
  const created = await api('heartbeats', 'POST', { name: 'Corrupt history', interval: 5, grace: 0 });
  assert.equal(created.status, 201);
  const id = created.result.monitor.id;
  assert.equal((await api('maintenance', 'POST', {
    name: 'Corrupt window', subjects: [id], starts: Date.now() - 1000, ends: Date.now() + 60_000,
  })).status, 201);
  await mf.dispose();
  mf = undefined;
  const db = await openDatabase(persist);
  const now = Date.now();
  try {
    db.prepare("UPDATE heartbeats SET state = 'healthy', last_ping = ?, deadline = ?, history = 'not json' WHERE id = ?")
      .run(now - 6 * 60_000, now + 300, id);
    db.prepare("UPDATE maintenance SET subjects = 'not json'").run();
  } finally { db.close(); }
  mf = await runtime({ persist, onFetch });
  api = await login(mf);
  assert.equal((await api('session')).status, 200);
  await eventually(async () => (await api('heartbeats/' + id)).result.monitor.state === 'overdue', 8000);
  const state = await api('monitoring');
  assert.equal(state.status, 200, 'the maintenance list tolerates the malformed subjects');
  assert.deepEqual(state.result.maintenance[0].subjects, []);
  const detail = (await api('heartbeats/' + id)).result;
  assert.equal(detail.history[0].event, 'missed', 'the alarm parsed the malformed history with a fallback');
  await eventually(() => alerts.length === 1, 8000);
});

test('M8 · every uncovered pending alert is processed instead of starving behind covered rows', async t => {
  const persist = await mkdtemp(resolve('.wrangler', 'maintenance-fairness-'));
  const delivered = [];
  const alarms = [];
  const onFetch = async req => {
    if (new URL(req.url).pathname === '/notify') { delivered.push(await req.text()); return new Response(null, { status: 204 }); }
    return new Response(null, { status: 204 });
  };
  let mf = await runtime({ persist, onFetch });
  t.after(() => mf?.dispose());
  let api = await login(mf);
  await preferences(api, { allowlist: [receiver] });
  const destination = (await api('notifications', 'POST', {
    type: 'webhook', name: 'Fairness alerts', url: 'https://' + receiver + '/notify',
  })).result;
  const jobs = [];
  for (let index = 0; index < 21; index++) {
    const created = await api('jobs', 'POST', {
      name: 'Pending ' + index, enabled: false,
      schedule: { timezone: 'UTC', kind: { type: 'interval', minutes: 60 } },
      notificationMode: 'custom', notificationIds: [destination.id], events: ['failure'], threshold: 2,
      request: { url: 'https://' + receiver + '/job-' + index },
    });
    assert.equal(created.status, 201);
    jobs.push(created.result);
  }
  assert.equal((await api('maintenance', 'POST', {
    name: 'Covered batch', subjects: jobs.slice(0, 20).map(job => job.id),
    starts: Date.now() - 1000, ends: Date.now() + 60_000,
  })).status, 201);
  await mf.dispose();
  mf = undefined;
  const db = await openDatabase(persist);
  const at = Date.now();
  try {
    db.exec('BEGIN');
    const insert = db.prepare(`INSERT INTO monitor_transitions (id, subject, kind, sequence, event, at, batch, detail)
      VALUES (?, ?, 'job', 1, 'failure', ?, NULL, ?)`);
    const pending = db.prepare('UPDATE jobs SET failures = 1, pending_failure_id = ? WHERE id = ?');
    for (const job of jobs) {
      const transition = crypto.randomUUID();
      insert.run(transition, job.id, at, job.name + ' failed');
      pending.run(transition, job.id);
    }
    db.exec('COMMIT');
  } finally { db.close(); }
  mf = await runtime({ persist, onFetch, onAlarm(starting) { if (starting) alarms.push(Date.now()); } });
  api = await login(mf);
  assert.equal((await api('session')).status, 200);
  // The uncovered 21st row must be delivered even though 20 covered rows sort first.
  await eventually(() => delivered.some(body => body.includes(jobs[20].name)), 15000);
  const settled = alarms.length;
  await new Promise(done => setTimeout(done, 400));
  assert.ok(alarms.length - settled <= 2, 'no 5 ms no-progress alarm loop once only covered rows remain');
});

test('R10 · maintenance reevaluation uses failures >= threshold for repeated', async t => {
  const persist = await mkdtemp(resolve('.wrangler', 'repeated-predicate-'));
  const delivered = [];
  const onFetch = async req => {
    if (new URL(req.url).pathname === '/notify') { delivered.push(await req.text()); return new Response(null, { status: 204 }); }
    return new Response(null, { status: 204 });
  };
  let mf = await runtime({ persist, onFetch });
  t.after(() => mf?.dispose());
  let api = await login(mf);
  await preferences(api, { allowlist: [receiver] });
  const destination = (await api('notifications', 'POST', {
    type: 'webhook', name: 'Repeated alerts', url: 'https://' + receiver + '/notify',
  })).result;
  const created = await api('jobs', 'POST', {
    name: 'Third failure', enabled: false,
    schedule: { timezone: 'UTC', kind: { type: 'interval', minutes: 60 } },
    notificationMode: 'custom', notificationIds: [destination.id], events: ['failure', 'repeated'], threshold: 2,
    monitor: { enabled: true, failureThreshold: 2, recoveryThreshold: 1 },
    request: { url: 'https://' + receiver + '/job' },
  });
  assert.equal(created.status, 201);
  await mf.dispose();
  mf = undefined;
  const db = await openDatabase(persist);
  const at = Date.now();
  try {
    const transition = crypto.randomUUID();
    db.prepare(`INSERT INTO monitor_transitions (id, subject, kind, sequence, event, at, batch, detail)
      VALUES (?, ?, 'job', 1, 'failure', ?, NULL, 'Third failure failed')`).run(transition, created.result.id, at);
    db.prepare('UPDATE jobs SET failures = 3, pending_failure_id = ? WHERE id = ?').run(transition, created.result.id);
  } finally { db.close(); }
  mf = await runtime({ persist, onFetch });
  api = await login(mf);
  assert.equal((await api('session')).status, 200);
  await eventually(() => delivered.some(body => /has failed 3 times in a row/.test(body)), 10000);
  assert.equal(delivered.filter(body => /has failed 3 times in a row/.test(body)).length, 1);
});

test('R18 · heartbeat alert runs survive a same-heartbeat same-millisecond key collision', async t => {
  const persist = await mkdtemp(resolve('.wrangler', 'heartbeat-run-collision-'));
  let mf = await runtime({ persist, onFetch: () => new Response(null, { status: 204 }) });
  t.after(() => mf?.dispose());
  let api = await login(mf);
  await configureAlerts(api);
  const created = await api('heartbeats', 'POST', { name: 'Collision', interval: 10, grace: 0 });
  assert.equal(created.status, 201);
  const id = created.result.monitor.id;
  await mf.dispose();
  mf = undefined;
  // Occupy the runs unique key for every millisecond the next alert could land on.
  const rangeStart = Date.now() + 500;
  // Generous enough that a slow Miniflare restart plus login still lands inside the window.
  const rangeEnd = rangeStart + 120_000;
  const db = await openDatabase(persist);
  try {
    db.prepare("UPDATE heartbeats SET state = 'healthy', last_ping = ?, deadline = ? WHERE id = ?")
      .run(Date.now() - 6 * 60_000, Date.now() + 600_000, id);
    db.exec('BEGIN');
    const insert = db.prepare(`INSERT INTO runs (id, job_id, job_name, revision, source, scheduled, state, finished)
      VALUES (?, ?, 'Collision', 0, 'heartbeat-failure', ?, 'heartbeat', ?)`);
    for (let at = rangeStart; at <= rangeEnd; at++) insert.run(crypto.randomUUID(), id, at, at);
    db.exec('COMMIT');
  } finally { db.close(); }
  mf = await runtime({ persist, onFetch: () => new Response(null, { status: 204 }) });
  api = await login(mf);
  assert.equal((await ping(mf, created.result, '/fail')).status, 204, 'the alert does not abort the alarm transaction');
  assert.equal((await api('heartbeats/' + id)).result.monitor.state, 'overdue');
  await mf.dispose();
  mf = undefined;
  const check = await openDatabase(persist);
  try {
    const run = check.prepare(`SELECT r.scheduled, r.source FROM deliveries d JOIN runs r ON r.id = d.run_id
      WHERE d.event = 'failure' AND r.job_id = ? LIMIT 1`).get(id);
    assert.ok(run, 'the failure delivery is attached to a run');
    assert.ok(run.scheduled >= rangeStart && run.scheduled <= rangeEnd + 5, 'the alert landed inside the seeded collision window');
  } finally { check.close(); }
});

test('P2 · pausing during maintenance keeps the suppressed failure until resume and window end', async t => {
  const alerts = [];
  const onFetch = async req => {
    if (new URL(req.url).pathname === '/notify') { alerts.push(await req.json()); return new Response(null, { status: 204 }); }
    return new Response(null, { status: 204 });
  };
  const mf = await runtime({ onFetch });
  t.after(() => mf.dispose());
  const api = await login(mf);
  await configureAlerts(api);
  const created = await api('heartbeats', 'POST', { name: 'Paused window', interval: 10, grace: 0 });
  assert.equal(created.status, 201);
  const id = created.result.monitor.id;
  const monitor = async () => (await api('heartbeats/' + id)).result.monitor;
  assert.equal((await api('maintenance', 'POST', {
    name: 'Window', subjects: [id], starts: Date.now() - 1000, ends: Date.now() + 4000,
  })).status, 201);
  assert.equal((await ping(mf, created.result, '/fail')).status, 204);
  assert.equal((await monitor()).pendingRecovery, true, 'the failure is suppressed by maintenance');
  assert.equal((await api('heartbeats/' + id + '/pause', 'POST')).result.pendingRecovery, true);
  // An unrelated alarm runs reevaluateMaintenance while the heartbeat is paused.
  const other = (await api('jobs', 'POST', {
    name: 'Unrelated', enabled: false,
    schedule: { timezone: 'UTC', kind: { type: 'interval', minutes: 60 } },
    request: { url: 'https://' + receiver + '/other' },
  })).result;
  assert.equal((await api('jobs/' + other.id + '/run', 'POST')).status, 202);
  await eventually(async () => (await api('jobs/' + other.id)).result.last === 'success');
  assert.equal((await monitor()).pendingRecovery, true, 'an unrelated alarm does not clear a paused monitor');
  assert.equal((await api('monitoring')).result.openCount, 1, 'pause keeps the incident open');
  // Resume never claims recovery; the window end delivers the suppressed failure exactly once.
  assert.equal((await api('heartbeats/' + id + '/resume', 'POST')).result.state, 'waiting');
  await eventually(() => alerts.length >= 1, 10000);
  await new Promise(done => setTimeout(done, 300));
  assert.equal(alerts.length, 1);
  assert.match(alerts[0].message, /Paused window/);
  assert.equal((await monitor()).pendingRecovery, undefined);
});
