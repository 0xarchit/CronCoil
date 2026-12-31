// Cross-cutting regression coverage for the second review round: alert episode semantics,
// pause/resume pending consistency, generation supersede reasons, stageDue quarantine and
// the shared fixed limits.
import assert from 'node:assert/strict';
import { mkdtemp } from 'node:fs/promises';
import { resolve } from 'node:path';
import { before, test } from 'node:test';
import { MAX_ALLOWLIST_HOSTS, MAX_HEARTBEATS, MAX_MAINTENANCE_WINDOWS, MAX_NOTIFICATIONS } from '../worker/limits.ts';
import { bundleWorker, eventually, openDatabase, owner, receiver, runtime, sessionClient, putSettings } from './runtime.mjs';

before(bundleWorker);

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

test('repeated fires once per failure episode, at the threshold', async t => {
  const alerts = [];
  const mf = await runtime({ onFetch: async req => {
    if (new URL(req.url).pathname === '/notify') { alerts.push(await req.text()); return new Response(null, { status: 204 }); }
    return new Response('failure', { status: 500 });
  } });
  t.after(() => mf.dispose());
  const api = await login(mf);
  await preferences(api, { allowlist: [receiver] });
  const destination = (await api('notifications', 'POST', {
    type: 'webhook', name: 'Episode alerts', url: 'https://' + receiver + '/notify',
  })).result;
  const created = (await api('jobs', 'POST', {
    name: 'Episode', enabled: true,
    schedule: { timezone: 'UTC', kind: { type: 'interval', minutes: 60 } },
    monitor: { enabled: true, failureThreshold: 2, recoveryThreshold: 1 },
    notificationMode: 'custom', notificationIds: [destination.id], events: ['failure', 'repeated'], threshold: 2,
    request: { url: 'https://' + receiver + '/fail', retries: 0, delay: 1000 },
  })).result;
  const failOnce = async () => {
    const previous = (await api('jobs/' + created.id)).result.failures;
    assert.equal((await api('jobs/' + created.id + '/run', 'POST')).status, 202);
    await eventually(async () => (await api('jobs/' + created.id)).result.failures > previous);
  };
  await failOnce();
  await failOnce();
  await failOnce();
  await eventually(() => alerts.some(body => /has failed \d+ times in a row/.test(body)));
  // The third failure would have re-sent `repeated` under the old >= predicate.
  await new Promise(done => setTimeout(done, 500));
  assert.equal(alerts.filter(body => /has failed \d+ times in a row/.test(body)).length, 1,
    'only the threshold crossing sends the repeated alert');
});

test('resuming a job keeps its maintenance-pending failure', async t => {
  const persist = await mkdtemp(resolve('.wrangler', 'review2-resume-pending-'));
  let mf = await runtime({ persist, onFetch: () => new Response('failure', { status: 500 }) });
  t.after(() => mf?.dispose());
  const api = await login(mf);
  await preferences(api, { allowlist: [receiver] });
  const notification = (await api('notifications', 'POST', {
    type: 'webhook', name: 'Pending alerts', url: 'https://' + receiver + '/notify',
  })).result;
  const created = (await api('jobs', 'POST', {
    name: 'Pending through resume', enabled: true,
    schedule: { timezone: 'UTC', kind: { type: 'interval', minutes: 60 } },
    monitor: { enabled: true, failureThreshold: 1, recoveryThreshold: 1 },
    notificationIds: [notification.id], notificationMode: 'custom', events: ['failure'], threshold: 2,
    request: { url: 'https://' + receiver + '/fail', retries: 0, delay: 1000 },
  })).result;
  assert.equal((await api('maintenance', 'POST', {
    name: 'Covering window', subjects: [created.id], starts: Date.now() - 1000, ends: Date.now() + 3_600_000,
  })).status, 201);
  assert.equal((await api('jobs/' + created.id + '/run', 'POST')).status, 202);
  await eventually(async () => (await api('jobs/' + created.id)).result.failures > 0);
  assert.equal((await api('jobs/' + created.id + '/pause', 'POST')).status, 200);
  assert.equal((await api('jobs/' + created.id + '/resume', 'POST')).status, 200);
  await mf.dispose();
  mf = undefined;
  const db = await openDatabase(persist);
  try {
    const row = db.prepare('SELECT pending_failure_id FROM jobs WHERE id = ?').get(created.id);
    assert.ok(row.pending_failure_id, 'resume does not drop the suppressed failure');
  } finally { db.close(); }
});

test('a generation change supersedes the open incident with a reason, not a recovery', async t => {
  let failing = true;
  const mf = await runtime({ onFetch: () => failing ? new Response('failure', { status: 500 }) : new Response(null, { status: 204 }) });
  t.after(() => mf.dispose());
  const api = await login(mf);
  await preferences(api, { allowlist: [receiver] });
  const created = (await api('jobs', 'POST', {
    name: 'Generation incident', enabled: true,
    schedule: { timezone: 'UTC', kind: { type: 'interval', minutes: 60 } },
    monitor: { enabled: true, failureThreshold: 1, recoveryThreshold: 1 },
    request: { url: 'https://' + receiver + '/fail', retries: 0, delay: 1000 },
  })).result;
  assert.equal((await api('jobs/' + created.id + '/run', 'POST')).status, 202);
  await eventually(async () => (await api('monitoring')).result.openCount === 1);
  const current = (await api('jobs/' + created.id)).result;
  const edited = await api('jobs/' + created.id, 'PUT', {
    ...current, request: { ...current.request, headers: [['x-generation', '2']] },
  });
  assert.equal(edited.status, 200, JSON.stringify(edited.result));
  const resolved = (await api('incidents?state=resolved')).result.rows.find(row => row.subject === created.id);
  assert.ok(resolved, 'the old incident is resolved');
  assert.notEqual(resolved.resolved, null);
  assert.match(resolved.reason ?? '', /superseded/i, 'the resolution records why it happened');
  assert.equal((await api('monitoring')).result.openCount, 0);
  const transitions = (await api('monitoring')).result.transitions.filter(item => item.subject === created.id);
  assert.deepEqual(transitions.map(item => item.event), ['failure'], 'supersede records no recovery transition');
  const run = async outcome => {
    assert.equal((await api('jobs/' + created.id + '/run', 'POST')).status, 202);
    await eventually(async () => (await api('jobs/' + created.id)).result.last === outcome);
  };
  const events = async () => (await api('monitoring')).result.transitions.filter(item => item.subject === created.id)
    .sort((a, b) => a.sequence - b.sequence).map(item => item.event);
  failing = false;
  await run('success');
  assert.deepEqual(await events(), ['failure'], 'the first success on the edited job does not recover the previous generation');
  failing = true;
  await run('failure');
  failing = false;
  await run('success');
  assert.deepEqual(await events(), ['failure', 'failure', 'recovery']);
});

test('an unevaluable persisted schedule is quarantined without stopping other jobs', async t => {
  const persist = await mkdtemp(resolve('.wrangler', 'review2-quarantine-'));
  const hits = [];
  const alarms = [];
  let mf = await runtime({ persist, onFetch: req => {
    hits.push(new URL(req.url).pathname);
    return new Response(null, { status: 204 });
  } });
  t.after(() => mf?.dispose());
  let api = await login(mf);
  await preferences(api, { allowlist: [receiver] });
  const now = Date.now();
  const good = (await api('jobs', 'POST', {
    name: 'Healthy neighbour', enabled: true, missed: 'latest',
    // A past start anchors the interval so the overridden next slot has a real occurrence.
    schedule: { timezone: 'UTC', start: now - 10 * 60_000, kind: { type: 'interval', minutes: 1 } },
    request: { url: 'https://' + receiver + '/good' },
  })).result;
  const bad = (await api('jobs', 'POST', {
    name: 'Broken once', enabled: false,
    schedule: { timezone: 'UTC', kind: { type: 'once', at: now + 3_600_000 } },
    request: { url: 'https://' + receiver + '/bad' },
  })).result;
  await mf.dispose();
  mf = undefined;
  const db = await openDatabase(persist);
  try {
    // A one-time slot at or after its end makes the engine throw on every evaluation.
    const config = JSON.parse(db.prepare('SELECT config FROM jobs WHERE id = ?').get(bad.id).config);
    config.enabled = true;
    config.schedule = { ...config.schedule, end: now + 1000, kind: { type: 'once', at: now + 2000 } };
    db.prepare('UPDATE jobs SET config = ?, enabled = 1, next = ?, completed = 0 WHERE id = ?')
      .run(JSON.stringify(config), now - 100, bad.id);
    db.prepare('UPDATE jobs SET next = ? WHERE id = ?').run(now - 50, good.id);
  } finally { db.close(); }
  mf = await runtime({ persist, onFetch: req => {
    hits.push(new URL(req.url).pathname);
    return new Response(null, { status: 204 });
  }, onAlarm(starting) { if (starting) alarms.push(Date.now()); } });
  api = await login(mf);
  // The rows were edited out-of-band, so re-arm the persisted alarm explicitly.
  await api('session');
  await eventually(() => hits.includes('/good'), 15000);
  const settled = alarms.length;
  await new Promise(done => setTimeout(done, 500));
  assert.ok(alarms.length - settled <= 2, 'the quarantined row does not spin the alarm');
  const broken = (await api('jobs/' + bad.id)).result;
  assert.equal(broken.next, null, 'the broken job stops being scheduled');
  assert.match(broken.scheduleDescription, /Stored schedule is invalid/);
  await mf.dispose();
  mf = undefined;
  const check = await openDatabase(persist);
  try {
    assert.equal(check.prepare('SELECT next FROM jobs WHERE id = ?').get(bad.id).next, null);
  } finally { check.close(); }
});

test('fixed workspace limits stay at their documented values', async t => {
  assert.deepEqual([MAX_HEARTBEATS, MAX_MAINTENANCE_WINDOWS, MAX_NOTIFICATIONS, MAX_ALLOWLIST_HOSTS], [20, 20, 20, 100]);
  const mf = await runtime();
  t.after(() => mf.dispose());
  const api = await login(mf);
  for (let index = 0; index < MAX_HEARTBEATS; index++) {
    assert.equal((await api('heartbeats', 'POST', { name: 'Heartbeat ' + index, interval: 10, grace: 0 })).status, 201);
  }
  const over = await api('heartbeats', 'POST', { name: 'One too many', interval: 10, grace: 0 });
  assert.equal(over.status, 400);
  assert.match(over.result.message, /Remove a heartbeat monitor first/);
});
