// Regression coverage for the Code Review 2 queue findings owned by this change set:
// L3 (attempt evidence), L4 (expired one-time bookkeeping), M5 (generation isolation),
// R11 (interrupted is not a failure) and R16 (Retry-After and jitter).
import assert from 'node:assert/strict';
import { mkdtemp } from 'node:fs/promises';
import { resolve } from 'node:path';
import { before, test } from 'node:test';
import { backoff, retryDelay } from '../worker/engine.ts';
import { bundleWorker, eventually, openDatabase, owner, receiver, runtime, sessionClient, putSettings } from './runtime.mjs';

before(bundleWorker);

async function login(mf) {
  const api = sessionClient(mf);
  const response = await api('login', 'POST', { token: owner });
  assert.equal(response.status, 200);
  return api;
}

async function preferences(api, changes = {}) {
  const { result } = await api('settings');
  const response = await putSettings(api, { ...result, ...changes });
  assert.equal(response.status, 200);
  return response.result;
}

test('R16 · Retry-After wins over backoff, stays under the one-hour cap and jitter only delays', () => {
  // A server-directed delay is honored even when the configured backoff is much larger.
  assert.equal(retryDelay(3_600_000, 1, false, 5_000, () => 0), 5_000);
  assert.equal(retryDelay(30_000, 1, true, 300_000, () => 0.5), 315_000);
  assert.equal(retryDelay(30_000, 1, true, 7_200_000, () => 0), 3_600_000);
  // Without Retry-After the configured backoff applies, spread upward but never shortened.
  assert.equal(retryDelay(30_000, 3, true, null, () => 0), backoff(30_000, 3, true));
  assert.equal(retryDelay(30_000, 3, true, null, () => 0.5), 126_000);
  const spread = retryDelay(30_000, 3, true, null, () => 0.999);
  assert.ok(spread > backoff(30_000, 3, true) && spread <= 132_000);
  assert.ok(retryDelay(30_000, 1, true, 300_000, () => 0.999) >= 300_000, 'never earlier than the server asks');
});

test('M5/L3 · a superseded queued run counts only dispatched attempts and its alert is suppressed', async t => {
  const persist = await mkdtemp(resolve('.wrangler', 'review2-superseded-'));
  let mf = await runtime({ persist });
  t.after(() => mf?.dispose());
  let api = await login(mf);
  await preferences(api, { allowlist: [receiver] });
  const notification = (await api('notifications', 'POST', {
    type: 'webhook', name: 'Generation fixture', url: 'https://' + receiver + '/notify',
  })).result;
  const created = await api('jobs', 'POST', {
    name: 'Superseded run', enabled: false,
    schedule: { timezone: 'UTC', kind: { type: 'interval', minutes: 60 } },
    request: { url: 'https://' + receiver + '/old' },
    notificationIds: [notification.id], notificationMode: 'custom',
  });
  assert.equal(created.status, 201);
  await mf.dispose();
  mf = undefined;

  const runId = crypto.randomUUID();
  const deliveryId = crypto.randomUUID();
  const now = Date.now();
  const db = await openDatabase(persist);
  try {
    const job = db.prepare('SELECT execution_revision FROM jobs WHERE id = ?').get(created.result.id);
    // The run belongs to the previous execution generation and its second attempt was never dispatched.
    db.prepare(`INSERT INTO runs (id, job_id, job_name, revision, source, scheduled, state)
      VALUES (?, ?, ?, ?, 'manual', ?, 'queued')`)
      .run(runId, created.result.id, created.result.name, job.execution_revision - 1, now - 5000);
    db.prepare('INSERT INTO pending (run_id, due, attempt) VALUES (?, ?, 2)').run(runId, now - 1000);
    db.prepare(`INSERT INTO attempts (id, run_id, job_id, job_name, source, scheduled, started, finished, drift, attempt, outcome)
      VALUES (?, ?, ?, ?, 'manual', ?, ?, ?, 0, 1, 'failure')`)
      .run(crypto.randomUUID(), runId, created.result.id, created.result.name, now - 5000, now - 5000, now - 4000);
    db.prepare(`INSERT INTO deliveries (id, run_id, target, event, message, due, target_revision)
      VALUES (?, ?, ?, 'failure', 'old generation alert', ?, 1)`)
      .run(deliveryId, runId, notification.id, now - 1000);
  } finally { db.close(); }

  mf = await runtime({ persist });
  api = await login(mf);
  await api('session');
  const run = await eventually(async () => {
    const response = await api('jobs/' + created.result.id + '/runs?run=' + runId);
    return response.status === 200 ? response.result.run : undefined;
  }, 15000);
  assert.equal(run.state, 'cancelled');
  assert.equal(run.attempts, 1, 'the never-dispatched pending attempt is not counted');
  const history = (await api('jobs/' + created.result.id + '/runs')).result.rows.find(row => row.id === runId);
  assert.equal(history.reason, 'Superseded by a new job configuration');
  const job = (await api('jobs/' + created.result.id)).result;
  assert.equal(job.failures, 0, 'an old generation does not touch current counters');
  const delivery = await eventually(async () =>
    (await api('notifications')).result.deliveries.find(row => row.id === deliveryId && row.finished != null));
  assert.equal(delivery.error, 'Alert superseded by a new job configuration');

  await mf.dispose();
  mf = undefined;
  const check = await openDatabase(persist);
  try {
    assert.equal(check.prepare('SELECT COUNT(*) AS count FROM attempts WHERE run_id = ?').get(runId).count, 1);
  } finally { check.close(); }
});

test('L4 · a scheduled one-time run that expires before dispatch is recorded as missed', async t => {
  const persist = await mkdtemp(resolve('.wrangler', 'review2-once-expired-'));
  let mf = await runtime({ persist });
  t.after(() => mf?.dispose());
  let api = await login(mf);
  await preferences(api, { allowlist: [receiver] });
  const created = await api('jobs', 'POST', {
    name: 'Expired once', enabled: true,
    schedule: { timezone: 'UTC', kind: { type: 'once', at: Date.now() + 120_000 } },
    request: { url: 'https://' + receiver + '/once' },
  });
  assert.equal(created.status, 201);
  await mf.dispose();
  mf = undefined;

  const runId = crypto.randomUUID();
  const now = Date.now();
  const db = await openDatabase(persist);
  try {
    const job = db.prepare('SELECT execution_revision, config FROM jobs WHERE id = ?').get(created.result.id);
    const config = JSON.parse(job.config);
    // Keep the persisted schedule renderable: once.at must stay inside [start, end).
    config.schedule.kind.at = now - 5000;
    config.schedule.end = now - 1000;
    db.prepare('UPDATE jobs SET config = ?, next = ? WHERE id = ?')
      .run(JSON.stringify(config), now - 500, created.result.id);
    db.prepare(`INSERT INTO runs (id, job_id, job_name, revision, source, scheduled, state)
      VALUES (?, ?, ?, ?, 'scheduled', ?, 'queued')`)
      .run(runId, created.result.id, created.result.name, job.execution_revision, now - 500);
    db.prepare('INSERT INTO pending (run_id, due, attempt) VALUES (?, ?, 1)').run(runId, now - 500);
  } finally { db.close(); }

  mf = await runtime({ persist });
  api = await login(mf);
  await api('session');
  const job = await eventually(async () => {
    const { result } = await api('jobs/' + created.result.id);
    return result.state === 'completed' ? result : undefined;
  }, 15000);
  assert.equal(job.next, null);
  assert.equal(job.scheduleOutcome, 'missed');
  assert.equal(job.failures, 0, 'a missed occurrence is not a failure');
  const run = (await api('jobs/' + created.result.id + '/runs')).result.rows.find(row => row.id === runId);
  assert.equal(run.state, 'cancelled');
  assert.equal(run.scheduleOutcome, 'missed');
});

test('R11 · an interrupted recovery records unknown delivery without a failure streak, incident or alert', async t => {
  const persist = await mkdtemp(resolve('.wrangler', 'review2-interrupted-'));
  let mf = await runtime({ persist });
  t.after(() => mf?.dispose());
  let api = await login(mf);
  await preferences(api, { allowlist: [receiver] });
  const notification = (await api('notifications', 'POST', {
    type: 'webhook', name: 'Interrupted fixture', url: 'https://' + receiver + '/notify',
  })).result;
  const created = await api('jobs', 'POST', {
    name: 'Interrupted', enabled: false,
    schedule: { timezone: 'UTC', kind: { type: 'interval', minutes: 60 } },
    monitor: { enabled: true, failureThreshold: 1, recoveryThreshold: 1 },
    notificationIds: [notification.id], notificationMode: 'custom', events: ['failure'],
    request: { url: 'https://' + receiver + '/slow', retries: 0 },
  });
  assert.equal(created.status, 201);
  await mf.dispose();
  mf = undefined;

  // Simulate a Worker eviction after the request started but before its result was finalized.
  const runId = crypto.randomUUID();
  const expired = Date.now() - 1000;
  const db = await openDatabase(persist);
  try {
    const job = db.prepare('SELECT execution_revision FROM jobs WHERE id = ?').get(created.result.id);
    db.prepare(`INSERT INTO runs (id, job_id, job_name, revision, source, scheduled, state)
      VALUES (?, ?, ?, ?, 'manual', ?, 'queued')`)
      .run(runId, created.result.id, created.result.name, job.execution_revision, expired - 5000);
    db.prepare('INSERT INTO pending (run_id, due, attempt, lease, lease_until) VALUES (?, ?, 1, ?, ?)')
      .run(runId, expired - 5000, 'expired-lease', expired);
  } finally { db.close(); }

  mf = await runtime({ persist });
  api = await login(mf);
  await api('session');
  const evidence = await eventually(async () => {
    const response = await api('jobs/' + created.result.id + '/runs?run=' + runId);
    return response.status === 200 ? response.result : undefined;
  }, 15000);
  assert.equal(evidence.run.state, 'interrupted');
  assert.equal(evidence.attempts.length, 1);
  assert.equal(evidence.attempts[0].outcome, 'interrupted');
  const job = (await api('jobs/' + created.result.id)).result;
  assert.equal(job.failures, 0, 'delivery unknown does not increment the failure streak');
  assert.equal(job.last, 'interrupted');
  assert.equal((await api('monitoring')).result.openCount, 0, 'no incident is opened');
  assert.equal((await api('notifications')).result.deliveries.length, 0, 'no failure alert is queued');
});

// Seed a run whose lease expired without a final result, so recover() finalizes it as interrupted.
async function seedInterruptedRun(persist, jobId, jobName) {
  const runId = crypto.randomUUID();
  const expired = Date.now() - 1000;
  const db = await openDatabase(persist);
  try {
    const job = db.prepare('SELECT execution_revision FROM jobs WHERE id = ?').get(jobId);
    db.prepare(`INSERT INTO runs (id, job_id, job_name, revision, source, scheduled, state)
      VALUES (?, ?, ?, ?, 'manual', ?, 'queued')`)
      .run(runId, jobId, jobName, job.execution_revision, expired - 5000);
    db.prepare('INSERT INTO pending (run_id, due, attempt, lease, lease_until) VALUES (?, ?, 1, ?, ?)')
      .run(runId, expired - 5000, 'expired-lease', expired);
  } finally { db.close(); }
}

test('R11 · an interrupted run never counts as a success and preserves the prior success streak', async t => {
  const persist = await mkdtemp(resolve('.wrangler', 'review2-streak-'));
  const alerts = [];
  let failing = false;
  const onFetch = async req => {
    const url = new URL(req.url);
    if (url.pathname === '/notify') {
      alerts.push(await req.json());
      return new Response(null, { status: 204 });
    }
    return new Response(null, { status: failing ? 503 : 204 });
  };
  let mf = await runtime({ persist, onFetch });
  t.after(() => mf?.dispose());
  let api = await login(mf);
  await preferences(api, { allowlist: [receiver] });
  const notification = (await api('notifications', 'POST', {
    type: 'webhook', name: 'Streak fixture', url: 'https://' + receiver + '/notify',
  })).result;
  const created = await api('jobs', 'POST', {
    name: 'Streak job', enabled: false,
    schedule: { timezone: 'UTC', kind: { type: 'interval', minutes: 60 } },
    monitor: { enabled: true, failureThreshold: 1, recoveryThreshold: 2 },
    notificationIds: [notification.id], notificationMode: 'custom', events: ['failure', 'recovery'],
    request: { url: 'https://' + receiver + '/ok', retries: 0 },
  });
  assert.equal(created.status, 201);
  const path = 'jobs/' + created.result.id;
  const run = async () => assert.equal((await api(path + '/run', 'POST')).status, 202);
  const waitLast = value => eventually(async () => (await api(path)).result.last === value, 5000);
  const open = async () => (await api('monitoring')).result.openCount;
  const recoveries = () => alerts.filter(item => item.event === 'recovery').length;
  const interrupt = async () => {
    await mf.dispose();
    mf = undefined;
    await seedInterruptedRun(persist, created.result.id, created.result.name);
    mf = await runtime({ persist, onFetch });
    api = await login(mf);
    await api('session');
    await waitLast('interrupted');
  };

  // Failure opens the incident; interrupted is unknown, not a success.
  failing = true;
  await run();
  await waitLast('failure');
  assert.equal(await open(), 1);
  await interrupt();
  assert.equal(await open(), 1, 'an interrupted run leaves the incident alone');
  failing = false;
  await run();
  await waitLast('success');
  assert.equal(await open(), 1, 'one success is not recovery at threshold 2');
  assert.equal(recoveries(), 0);
  await run();
  await eventually(async () => (await open()) === 0, 5000);
  await eventually(() => recoveries() === 1, 5000);

  // The case that distinguishes streak preservation: an interrupted run between two successes
  // must not reset the streak, or recovery needs one extra success.
  failing = true;
  await run();
  await waitLast('failure');
  assert.equal(await open(), 1);
  failing = false;
  await run();
  await waitLast('success');
  await interrupt();
  assert.equal(await open(), 1);
  await run();
  await eventually(async () => (await open()) === 0, 5000);
  await eventually(() => recoveries() === 2, 5000);
});

test('P2 · a malformed job config cannot block an unrelated settings save or the alarm', async t => {
  const persist = await mkdtemp(resolve('.wrangler', 'review2-quarantine-'));
  let mf = await runtime({ persist });
  t.after(() => mf?.dispose());
  let api = await login(mf);
  await preferences(api, { allowlist: [receiver] });
  const created = await api('jobs', 'POST', {
    name: 'Quarantined', enabled: false,
    schedule: { timezone: 'UTC', kind: { type: 'interval', minutes: 60 } },
    request: { url: 'https://' + receiver + '/quarantined' },
  });
  assert.equal(created.status, 201);
  await mf.dispose();
  mf = undefined;

  const runId = crypto.randomUUID();
  const now = Date.now();
  const db = await openDatabase(persist);
  try {
    const job = db.prepare('SELECT execution_revision FROM jobs WHERE id = ?').get(created.result.id);
    db.prepare('UPDATE jobs SET config = ? WHERE id = ?').run('{"schedule":', created.result.id);
    db.prepare(`INSERT INTO runs (id, job_id, job_name, revision, source, scheduled, state)
      VALUES (?, ?, ?, ?, 'scheduled', ?, 'queued')`)
      .run(runId, created.result.id, created.result.name, job.execution_revision, now - 5000);
    // Not yet due: the save below still evaluates the schedule-end subquery while re-arming.
    db.prepare('INSERT INTO pending (run_id, due, attempt) VALUES (?, ?, 1)').run(runId, now + 60_000);
  } finally { db.close(); }

  mf = await runtime({ persist });
  api = await login(mf);
  assert.equal((await putSettings(api, (await api('settings')).result)).status, 200,
    'an unrelated settings save is not aborted by the malformed config');

  await mf.dispose();
  mf = undefined;
  const retryDb = await openDatabase(persist);
  try {
    // Make the run claimable and cancellable (old revision) without dispatching it.
    retryDb.prepare('UPDATE pending SET due = ? WHERE run_id = ?').run(now - 1000, runId);
    retryDb.prepare('UPDATE runs SET revision = revision - 1 WHERE id = ?').run(runId);
  } finally { retryDb.close(); }

  mf = await runtime({ persist });
  api = await login(mf);
  await api('session');
  const run = await eventually(async () => {
    const rows = (await api('jobs/' + created.result.id + '/runs')).result.rows;
    const found = rows.find(row => row.id === runId);
    return found?.finished != null ? found : undefined;
  }, 15000);
  assert.equal(run.state, 'cancelled');
  assert.equal(run.attempts, 0);
  assert.equal((await putSettings(api, (await api('settings')).result)).status, 200,
    'the alarm did not roll back and leave the scheduler wedged');
});
