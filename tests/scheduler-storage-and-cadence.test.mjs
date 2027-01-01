// Regression coverage for Code Review 2 data/schedule findings (__local__/code_review2.md):
// M2/M3 cadence, R1 persisted JSON, R6 retention orphans, R13 migration state, L6 limits,
// L18 request flags and N1 delivery cursors.
import assert from 'node:assert/strict';
import { mkdtemp } from 'node:fs/promises';
import { resolve } from 'node:path';
import { before, test } from 'node:test';
import { CADENCE_CACHE_LIMIT, cadenceCacheSize, cronCadence, meetsMinimumInterval } from '../worker/cadence.ts';
import { bundleWorker, eventually, openDatabase, owner, putSettings, runtime, sessionClient } from './runtime.mjs';

before(bundleWorker);
const origin = 'https://croncoil.example.com';
const DAY = 86400000;
const schedule = (kind, timezone = 'UTC', start = null, end = null) => ({ kind, timezone, start, end });
const cron = (expression, timezone = 'UTC', start = null, end = null) =>
  schedule({ type: 'cron', expression }, timezone, start, end);

async function login(mf) {
  const api = sessionClient(mf);
  const response = await api('login', 'POST', { token: owner });
  assert.equal(response.status, 200, JSON.stringify(response.result));
  return api;
}

async function editDatabase(persist, change) {
  const db = await openDatabase(persist);
  try { change(db); } finally { db.close(); }
}

// --- M2/M3: nominal cron cadence -------------------------------------------------------------

test('M2/M3 · cron cadence is nominal, timezone-independent and bounded', () => {
  assert.equal(cronCadence('0 9 * * *'), 1440);
  assert.equal(cronCadence('0 9,21 * * *'), 720);
  assert.equal(cronCadence('30 2 * * *'), 1440);
  assert.equal(cronCadence('*/5 * * * *'), 5);
  assert.equal(cronCadence('* * * * *'), 1);
  assert.equal(cronCadence('0 0 31 2 *'), Infinity, 'an expression that never matches accepts any minimum');
  // The DST-shortened elapsed gaps no longer change the verdict, in any season or timezone.
  for (const timezone of ['America/New_York', 'Australia/Lord_Howe', 'Asia/Kolkata', 'UTC']) {
    assert.equal(meetsMinimumInterval(cron('0 9 * * *', timezone), 1440), true, timezone);
    assert.equal(meetsMinimumInterval(cron('0 9,21 * * *', timezone), 720), true, timezone);
    assert.equal(meetsMinimumInterval(cron('0 9,21 * * *', timezone), 721), false, timezone);
    assert.equal(meetsMinimumInterval(cron('30 2 * * *', timezone), 1440), true, timezone);
  }
  // start/end/now bound when a job runs, not how often the expression fires.
  assert.equal(meetsMinimumInterval(cron('0 9 * * *', 'UTC', Date.now(), Date.now() + 1), 1440), true);
  // Interval and random schedules keep elapsed-time semantics.
  assert.equal(meetsMinimumInterval(schedule({ type: 'interval', minutes: 5, anchor: 0 }), 5), true);
  assert.equal(meetsMinimumInterval(schedule({ type: 'interval', minutes: 4, anchor: 0 }), 5), false);
  assert.equal(meetsMinimumInterval(schedule({ type: 'random', minMinutes: 5, maxMinutes: 10 }), 5), true);
  assert.equal(meetsMinimumInterval(schedule({ type: 'random', minMinutes: 4, maxMinutes: 10 }), 5), false);
  // An unparseable stored expression is blocked rather than thrown.
  assert.equal(meetsMinimumInterval(cron('not a cron'), 5), false);
});

test('M2 · boundary pairs are found beyond a fixed occurrence prefix', () => {
  // Dense time lists plus DOM/DOW OR: the first 200 occurrences end before a 23:59 -> 00:00 pair.
  const dense = '0,15,30,45,59 0,6,12,18,23 31 * 1';
  assert.equal(cronCadence(dense), 1);
  assert.equal(meetsMinimumInterval(cron(dense), 5), false, 'a one-minute calendar gap fails a five-minute minimum');
  // Leap-day OR weekday branch at a February boundary.
  const leap = '0,15,30,45,59 0,6,12,18,23 29 2 1';
  assert.equal(cronCadence(leap), 1);
  // Ordinary weekly spacing is unchanged.
  assert.equal(cronCadence('0 0 * * 1'), 7 * 1440);
});

test('P2 · named weekday and month ranges expand exactly like the scheduler', () => {
  const named = '0,59 0,23 * * FRI-SUN';
  assert.equal(cronCadence(named), 1);
  assert.equal(meetsMinimumInterval(cron(named), 5), false, 'FRI-SUN wraps 5..0');
  const numeric = '0,59 0,23 * * 5-7';
  assert.equal(cronCadence(numeric), 1);
  assert.equal(meetsMinimumInterval(cron(numeric), 5), false, '5-7 is the same wrapped set');
  // A single time per day keeps the real 24-hour spacing.
  assert.equal(cronCadence('0 9 * * FRI-SUN'), 1440);
  assert.equal(meetsMinimumInterval(cron('0 9 * * FRI-SUN'), 1440), true);
  assert.equal(meetsMinimumInterval(cron('0 9 * * FRI-SUN'), 1441), false);
  // DOW 7 aliases Sunday, and named month ranges expand like numeric ones.
  assert.equal(cronCadence('0 9 * * 7'), cronCadence('0 9 * * SUN'));
  assert.equal(cronCadence('0 0 1 JAN-MAR *'), cronCadence('0 0 1 1-3 *'));
});

test('M3 · the expression cadence cache stays bounded and still returns correct values', () => {
  for (let index = 0; index <= CADENCE_CACHE_LIMIT; index++) cronCadence(`${index % 24} ${Math.floor(index / 24)} * * *`);
  assert.ok(cadenceCacheSize() <= CADENCE_CACHE_LIMIT, `cache size ${cadenceCacheSize()}`);
  assert.equal(cronCadence('0 9 * * *'), 1440);
});

// --- R1: persisted JSON hardening ------------------------------------------------------------

test('R1 · corrupt persisted settings and notification defaults are clamped, not thrown', async t => {
  const persist = await mkdtemp(resolve('.wrangler', 'review2-data-settings-'));
  let mf = await runtime({ persist });
  t.after(() => mf?.dispose());
  await login(mf);
  await mf.dispose();
  mf = undefined;

  await editDatabase(persist, db => {
    db.prepare(`INSERT INTO settings (key, value) VALUES ('preferences', ?)
      ON CONFLICT(key) DO UPDATE SET value = excluded.value`).run(JSON.stringify({
      timezone: 42, allowlist: 'nope', retention: 0, maxJobs: -1, concurrency: 99,
      dailyAttempts: 'many', minInterval: 0, saveWriteMode: 'yes', notifyErrorLogs: 'yes', revision: 'x',
    }));
    db.prepare(`INSERT INTO settings (key, value) VALUES ('notificationDefaults', ?)
      ON CONFLICT(key) DO UPDATE SET value = excluded.value`).run(JSON.stringify({
      notificationIds: 'x', events: ['failure', 'bogus', 7], threshold: 0,
    }));
  });

  mf = await runtime({ persist });
  let api = await login(mf);
  assert.deepEqual((await api('settings')).result, {
    timezone: 'Asia/Kolkata', allowlist: [], retention: 7, maxJobs: 100, concurrency: 5,
    dailyAttempts: 4000, minInterval: 1, saveWriteMode: true, notifyErrorLogs: false, revision: 0,
  });
  assert.deepEqual((await api('notifications/targets')).result.defaults,
    { notificationIds: [], events: ['failure'], threshold: 3 });

  // A literal JSON 'null' used to throw on `.revision`; it must read as an empty object.
  await mf.dispose();
  mf = undefined;
  await editDatabase(persist, db => db.prepare("UPDATE settings SET value = 'null' WHERE key = 'preferences'").run());
  mf = await runtime({ persist });
  api = await login(mf);
  assert.equal((await api('settings')).result.retention, 7);
});

test('R1 · malformed job configs are quarantined without rewriting stored rows', async t => {
  const persist = await mkdtemp(resolve('.wrangler', 'review2-data-config-'));
  let mf = await runtime({ persist });
  t.after(() => mf?.dispose());
  await login(mf);
  await mf.dispose();
  mf = undefined;

  const stored = ['not json', JSON.stringify({ name: 'No schedule', enabled: true })];
  await editDatabase(persist, db => {
    const insert = db.prepare(`INSERT INTO jobs
      (id, name, config, method, origin, has_auth, revision, enabled, next, last, failures, completed, deleted, execution_revision)
      VALUES (?, ?, ?, 'GET', 'https://receiver.example.com', 0, 1, 1, NULL, NULL, 0, 0, 0, 1)`);
    insert.run('job-corrupt', 'Corrupt', stored[0]);
    insert.run('job-missing-schedule', 'Missing schedule', stored[1]);
  });

  mf = await runtime({ persist });
  const api = await login(mf);
  const list = await api('jobs');
  assert.equal(list.status, 200, JSON.stringify(list.result));
  assert.equal(list.result.length, 2);
  for (const job of list.result) {
    assert.equal(job.next, null);
    assert.equal(job.state, 'expired', 'the quarantine sentinel has no runnable occurrence');
  }

  await mf.dispose();
  mf = undefined;
  await editDatabase(persist, db => {
    const rows = db.prepare("SELECT id, config FROM jobs WHERE id IN ('job-corrupt', 'job-missing-schedule') ORDER BY id").all();
    assert.deepEqual(rows.map(row => row.config), [stored[0], stored[1]], 'stored configuration is left untouched');
  });
});

// --- R6: retention orphan finalization ------------------------------------------------------

test('R6 · orphan attempts are finalized as interrupted instead of pinning retention', async t => {
  const persist = await mkdtemp(resolve('.wrangler', 'review2-data-cleanup-'));
  let mf = await runtime({ persist });
  t.after(() => mf?.dispose());
  await login(mf);
  await mf.dispose();
  mf = undefined;

  const now = Date.now();
  const runFinished = now - 2 * DAY;
  const attemptStarted = now - 8 * DAY;
  await editDatabase(persist, db => {
    db.prepare(`INSERT INTO runs (id, job_id, job_name, revision, source, scheduled, state, finished)
      VALUES ('run-orphan', 'job-orphan', 'Orphan', 1, 'scheduled', ?, 'failure', ?)`).run(attemptStarted, runFinished);
    db.prepare(`INSERT INTO attempts
      (id, run_id, job_id, job_name, source, scheduled, started, finished, drift, attempt, outcome)
      VALUES ('attempt-orphan', 'run-orphan', 'job-orphan', 'Orphan', 'scheduled', ?, ?, NULL, 0, 1, 'failure')`)
      .run(attemptStarted, attemptStarted);
  });

  mf = await runtime({ persist });
  const api = await login(mf);
  assert.equal((await api('logs')).status, 200);

  await mf.dispose();
  mf = undefined;
  await editDatabase(persist, db => {
    const attempt = db.prepare("SELECT finished, outcome, error FROM attempts WHERE id = 'attempt-orphan'").get();
    assert.ok(attempt, 'the attempt row is retained as evidence');
    assert.equal(attempt.finished, runFinished, 'finalized at the run finish, never before its start');
    assert.equal(attempt.outcome, 'interrupted');
    assert.match(attempt.error, /Interrupted/);
    assert.ok(db.prepare("SELECT 1 FROM runs WHERE id = 'run-orphan'").get(), 'the run is no longer pinned');
  });
});

// --- R13: migration state -------------------------------------------------------------------

test('R13 · a non-contiguous migration history is reported, not repaired', async t => {
  const persist = await mkdtemp(resolve('.wrangler', 'review2-data-migrations-'));
  let mf = await runtime({ persist });
  t.after(() => mf?.dispose());
  await login(mf);
  await mf.dispose();
  mf = undefined;

  let applied = 0;
  await editDatabase(persist, db => {
    applied = db.prepare('SELECT COUNT(*) AS count FROM migrations').get().count;
    db.prepare('DELETE FROM migrations WHERE version = 3').run();
  });

  mf = await runtime({ persist });
  const response = await mf.dispatchFetch(origin + '/api/v1/session');
  assert.equal(response.status, 503);
  assert.equal((await response.json()).code, 'unavailable');

  await mf.dispose();
  mf = undefined;
  await editDatabase(persist, db => {
    assert.equal(db.prepare('SELECT COUNT(*) AS count FROM migrations').get().count, applied - 1,
      'the runner neither re-applies nor invents missing versions');
    assert.equal(db.prepare('SELECT 1 FROM migrations WHERE version = 3').get(), undefined);
  });
});

// --- L6: shared limit constant --------------------------------------------------------------

test('L6 · usage reports the enforced status-page limit', async t => {
  const mf = await runtime();
  t.after(() => mf.dispose());
  const api = await login(mf);
  const usage = (await api('usage')).result;
  assert.equal(usage.maxStatusPages, 20);
  assert.equal(usage.statusPages, 0);
});

// --- L18: strict request flags and destination-scoped proxy ---------------------------------

test('L18 · request flags are strict booleans and a destination change clears the proxy', async t => {
  const mf = await runtime({ bindings: {
    CRONCOIL_PROXY_RELAY_URL: 'https://relay.example.com',
    CRONCOIL_PROXY_RELAY_TOKEN: 'relay-token',
  } });
  t.after(() => mf.dispose());
  const api = await login(mf);
  const settings = (await api('settings')).result;
  assert.equal((await putSettings(api, {
    ...settings, allowlist: ['receiver.example.com', 'relay.example.com', 'other.example.com'],
  })).status, 200);

  const schedule = { timezone: 'UTC', kind: { type: 'interval', minutes: 60 } };
  for (const field of ['follow', 'exponential', 'idempotency', 'preview']) {
    const response = await api('jobs', 'POST', {
      name: 'Bad flag', schedule,
      request: { url: 'https://receiver.example.com/one', [field]: 'true' },
    });
    assert.equal(response.status, 400, field);
  }

  const created = await api('jobs', 'POST', {
    name: 'Proxy job', schedule,
    request: { url: 'https://receiver.example.com/one', proxy: 'relay', follow: false },
  });
  assert.equal(created.status, 201, JSON.stringify(created.result));
  const id = created.result.id;
  assert.equal((await api('jobs/' + id)).result.request.proxy, 'relay');

  const detail = (await api('jobs/' + id)).result;
  const moved = await api('jobs/' + id, 'PUT', { ...detail, request: { url: 'https://other.example.com/two' } });
  assert.equal(moved.status, 200, JSON.stringify(moved.result));
  assert.equal((await api('jobs/' + id)).result.request.proxy, undefined,
    'proxy is destination-scoped and was not explicitly provided');

  const detail2 = (await api('jobs/' + id)).result;
  const explicit = await api('jobs/' + id, 'PUT', {
    ...detail2, request: { url: 'https://other.example.com/two', proxy: 'relay' },
  });
  assert.equal(explicit.status, 200, JSON.stringify(explicit.result));
  assert.equal((await api('jobs/' + id)).result.request.proxy, 'relay');
});

// --- Follow-up: explicit empty defaults ------------------------------------------------------

test('R1 · explicitly empty notification defaults stay empty and send no alert', async t => {
  const calls = [];
  const mf = await runtime({ onFetch: request => {
    const path = new URL(request.url).pathname;
    calls.push(path);
    return new Response(null, { status: path === '/hook' ? 204 : 500 });
  } });
  t.after(() => mf.dispose());
  const api = await login(mf);
  const settings = (await api('settings')).result;
  assert.equal((await putSettings(api, { ...settings, allowlist: ['receiver.example.com'] })).status, 200);

  const cleared = await api('notifications/defaults', 'PUT', { notificationIds: [], events: [], threshold: 3 });
  assert.equal(cleared.status, 200, JSON.stringify(cleared.result));
  assert.deepEqual((await api('notifications')).result.defaults,
    { notificationIds: [], events: [], threshold: 3 });

  const target = (await api('notifications', 'POST', {
    name: 'Alerts', type: 'webhook', url: 'https://receiver.example.com/hook',
  })).result;
  assert.equal((await api('notifications/defaults', 'PUT', {
    notificationIds: [target.id], events: [], threshold: 3,
  })).status, 200);

  const created = await api('jobs', 'POST', {
    name: 'Failing job',
    schedule: { timezone: 'UTC', kind: { type: 'interval', minutes: 60 } },
    request: { url: 'https://receiver.example.com/fail' },
  });
  assert.equal(created.status, 201, JSON.stringify(created.result));
  assert.equal((await api('jobs/' + created.result.id + '/run', 'POST')).status, 202);
  await eventually(async () => (await api('jobs/' + created.result.id)).result.last === 'failure');
  const deliveries = (await api('notifications/deliveries')).result.deliveries;
  assert.equal(deliveries.filter(delivery => delivery.name === 'Alerts').length, 0,
    'an empty event policy queues no failure alert');
  assert.ok(!calls.includes('/hook'), 'the alert destination was never called');
});

// --- R14/L17: cleanup dependencies ----------------------------------------------------------

test('R14/L17 · cleanup removes dependent rows before runs and jobs', async t => {
  const persist = await mkdtemp(resolve('.wrangler', 'review2-data-fk-'));
  let mf = await runtime({ persist });
  t.after(() => mf?.dispose());
  await login(mf);
  await mf.dispose();
  mf = undefined;

  const now = Date.now();
  const old = now - 8 * DAY;
  await editDatabase(persist, db => {
    db.prepare(`INSERT INTO runs (id, job_id, job_name, revision, source, scheduled, state, finished)
      VALUES ('run-fk', 'job-fk', 'FK', 1, 'scheduled', ?, 'failure', ?)`).run(old, old);
    // A future lease keeps the alarm from claiming this orphan before cleanup sees it.
    db.prepare(`INSERT INTO pending (run_id, due, attempt, lease, lease_until) VALUES ('run-fk', ?, 1, 'held', ?)`)
      .run(old, now + DAY);
    db.prepare(`INSERT INTO jobs (id, name, config, method, origin, has_auth, revision, enabled, next, last, failures, completed, deleted, execution_revision)
      VALUES ('job-deleted', 'Deleted', '{}', 'GET', 'https://x.example.com', 0, 1, 0, NULL, NULL, 0, 0, 1, 1)`).run();
    db.prepare(`INSERT INTO requests (job_id, encrypted) VALUES ('job-deleted', 'x')`).run();
    db.prepare(`INSERT INTO job_monitors (id, job_id, name) VALUES ('mon', 'job-deleted', 'm')`).run();
    db.prepare(`INSERT INTO login_failures (client, minute, count) VALUES ('client', ?, 1)`)
      .run(Math.floor(now / 60000) - 10);
  });

  mf = await runtime({ persist });
  const api = await login(mf);
  assert.equal((await api('logs')).status, 200, 'cleanup completes instead of aborting on a foreign key');

  await mf.dispose();
  mf = undefined;
  await editDatabase(persist, db => {
    assert.equal(db.prepare("SELECT COUNT(*) AS n FROM pending WHERE run_id = 'run-fk'").get().n, 0);
    assert.equal(db.prepare("SELECT COUNT(*) AS n FROM runs WHERE id = 'run-fk'").get().n, 0);
    assert.equal(db.prepare("SELECT COUNT(*) AS n FROM requests WHERE job_id = 'job-deleted'").get().n, 0);
    assert.equal(db.prepare("SELECT COUNT(*) AS n FROM job_monitors WHERE job_id = 'job-deleted'").get().n, 0);
    assert.equal(db.prepare("SELECT COUNT(*) AS n FROM jobs WHERE id = 'job-deleted'").get().n, 0);
    assert.equal(db.prepare("SELECT COUNT(*) AS n FROM login_failures WHERE client = 'client'").get().n, 0,
      'old failed-login rows are pruned');

    // Query-shape regression for cleanupDue (P1); exact row counts are environment-dependent.
    const index = db.prepare("SELECT sql FROM sqlite_master WHERE type = 'index' AND name = 'attempts_unfinished'").get();
    assert.match(index.sql, /WHERE finished IS NULL/);
    const plan = sql => db.prepare('EXPLAIN QUERY PLAN ' + sql).all().map(row => row.detail).join(' | ');
    const completed = plan(`SELECT a.finished FROM attempts a WHERE a.finished IS NOT NULL
      AND EXISTS (SELECT 1 FROM runs r WHERE r.id = a.run_id AND r.finished IS NOT NULL)
      ORDER BY a.finished LIMIT 1`);
    assert.match(completed, /attempts_finished/);
    const unfinished = plan(`SELECT MIN(CASE WHEN r.finished < a.started THEN r.finished ELSE a.started END) AS at
      FROM attempts a INDEXED BY attempts_unfinished JOIN runs r ON r.id = a.run_id
      WHERE a.finished IS NULL AND r.finished IS NOT NULL`);
    assert.match(unfinished, /attempts_unfinished/);
    assert.match(unfinished, /SEARCH r/);
  });
});

// --- N1: delivery cursor bound --------------------------------------------------------------

test('N1 · delivery cursors accept real long delivery ids', async t => {
  const persist = await mkdtemp(resolve('.wrangler', 'review2-data-deliveries-'));
  let mf = await runtime({ persist });
  t.after(() => mf?.dispose());
  await login(mf);
  await mf.dispose();
  mf = undefined;

  const run = crypto.randomUUID();
  const target = crypto.randomUUID();
  const ids = [`${run}:${target}:failure`, `${run}:${target}:recovery`];
  await editDatabase(persist, db => {
    db.prepare(`INSERT INTO runs (id, job_id, job_name, revision, source, scheduled, state, finished)
      VALUES (?, 'job-delivery', 'Delivery', 1, 'scheduled', ?, 'failure', ?)`).run(run, Date.now(), Date.now());
    // A live lease keeps the alarm from claiming these fixture rows before the read below.
    const insert = db.prepare(`INSERT INTO deliveries (id, run_id, target, event, message, due, lease, lease_until)
      VALUES (?, ?, ?, ?, ?, ?, 'held', ?)`);
    const held = Date.now() + DAY;
    insert.run(ids[0], run, target, 'failure', 'first', 2000, held);
    insert.run(ids[1], run, target, 'recovery', 'second', 1000, held);
  });

  mf = await runtime({ persist });
  const api = await login(mf);
  const first = (await api('notifications/deliveries?limit=1')).result;
  assert.equal(first.deliveries.length, 1);
  assert.equal(first.deliveries[0].id, ids[0]);
  assert.ok(first.next, 'a second page exists');
  assert.ok(first.next.split('.')[1].length > 64, 'the real delivery id exceeds the old 64-char cap');

  const second = (await api('notifications/deliveries?limit=1&cursor=' + encodeURIComponent(first.next))).result;
  assert.equal(second.deliveries.length, 1);
  assert.equal(second.deliveries[0].id, ids[1], 'the cursor is honored instead of ignored');

  const unparseable = (await api('notifications/deliveries?limit=1&cursor=not-a-number.' + ids[0])).result;
  assert.equal(unparseable.deliveries[0].id, ids[0], 'a non-numeric due keeps the first page');
});
