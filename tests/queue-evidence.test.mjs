import assert from 'node:assert/strict';
import { mkdtemp } from 'node:fs/promises';
import { resolve } from 'node:path';
import { before, test } from 'node:test';
import { bundleWorker, eventually, openDatabase, owner, receiver, runtime, sessionClient, putSettings } from './runtime.mjs';

before(bundleWorker);

const DAY = 86_400_000;
const once = (name, at, request = {}) => ({
  name, schedule: { timezone: 'UTC', kind: { type: 'once', at } },
  request: { url: 'https://' + receiver + '/' + name.toLowerCase().replaceAll(' ', '-'), ...request },
});

async function configure(mf, preferences = {}) {
  const api = sessionClient(mf);
  assert.equal((await api('login', 'POST', { token: owner })).status, 200);
  const settings = { ...(await api('settings')).result, saveWriteMode: false, allowlist: [receiver], ...preferences };
  const saved = await putSettings(api, settings);
  assert.equal(saved.status, 200);
  return { api, settings: saved.result };
}

test('Q06 run now reports an exhausted attempt budget and recovers after UTC rollover', async t => {
  const persist = await mkdtemp(resolve('.wrangler', 'queue-budget-'));
  const calls = [];
  const onFetch = req => { calls.push(new URL(req.url).pathname); return new Response(null, { status: 204 }); };
  let mf = await runtime({ persist, onFetch });
  t.after(() => mf?.dispose());
  let { api, settings } = await configure(mf, { dailyAttempts: 1 });
  const at = Date.now() + 120_000;
  const first = (await api('jobs', 'POST', once('First run', at))).result;
  const second = (await api('jobs', 'POST', once('Second run', at))).result;
  assert.equal((await api('jobs/' + first.id + '/run', 'POST')).status, 202);
  await eventually(async () => (await api('jobs/' + first.id)).result.last === 'success');
  assert.deepEqual(calls, ['/first-run']);

  const accepted = await api('jobs/' + second.id + '/run', 'POST');
  assert.equal(accepted.status, 202);
  const deferred = accepted.result.queue;
  assert.equal(deferred.state, 'budget_wait');
  assert.equal(deferred.deferReason, 'daily_attempts');
  assert.equal(deferred.nextEligibleAt, deferred.budget.resetsAt);
  assert.ok(deferred.nextEligibleAt > Date.now());
  assert.deepEqual(deferred.budget, {
    dailyAttempts: 1, attemptsToday: 1, remaining: 0, resetsAt: deferred.budget.resetsAt,
    reservedWrites: 40, writeLimit: 80_000,
  });
  const detail = (await api('jobs/' + second.id)).result;
  assert.equal(detail.queue.deferReason, 'daily_attempts');
  assert.equal(detail.queue.nextEligibleAt, deferred.nextEligibleAt);
  const listed = (await api('jobs')).result.find(job => job.id === second.id);
  assert.equal(listed.queue.deferReason, 'daily_attempts');
  const overview = (await api('analytics?dashboard=1')).result;
  assert.equal(overview.queue.budget.remaining, 0);
  assert.equal(overview.queue.queued, 1);
  assert.equal(overview.queue.deferred, 1);
  assert.equal(overview.queue.nextEligibleAt, deferred.nextEligibleAt);
  await new Promise(done => setTimeout(done, 300));
  assert.deepEqual(calls, ['/first-run'], 'Deferred work does not call out');

  await mf.dispose();
  mf = undefined;
  const db = await openDatabase(persist);
  try {
    const today = Math.floor(Date.now() / DAY) * DAY;
    db.prepare('UPDATE daily_attempts SET day = ? WHERE day = ?').run(today - DAY, today);
  } finally { db.close(); }
  mf = await runtime({ persist, onFetch });
  ({ api } = await configure(mf, { dailyAttempts: 1 }));
  assert.equal((await putSettings(api, settings)).status, 200);
  await eventually(() => calls.includes('/second-run'), 5000);
  const done = await eventually(async () => {
    const { result } = await api('jobs/' + second.id);
    return result.last === 'success' && result;
  }, 5000);
  assert.equal(done.queue.state, 'idle');
  assert.equal(done.queue.budget.attemptsToday, 1);
});

test('write and retry reservations keep pending work durable and release it after UTC rollover', async t => {
  const persist = await mkdtemp(resolve('.wrangler', 'dispatch-reservations-'));
  const calls = [];
  const onFetch = req => {
    const path = new URL(req.url).pathname;
    calls.push(path);
    return new Response(null, { status: path === '/retry' && calls.filter(value => value === path).length === 1 ? 503 : 204 });
  };
  let mf = await runtime({ persist, onFetch });
  t.after(() => mf?.dispose());
  let { api } = await configure(mf);
  const at = Date.now() + 120_000;
  const retry = (await api('jobs', 'POST', { ...once('Retry', at, { retries: 1, delay: 1000 }), enabled: false })).result;
  const next = (await api('jobs', 'POST', { ...once('First attempt', at), enabled: false })).result;
  async function setBudget(retries, reserved, rollDay = false) {
    await mf.dispose();
    mf = undefined;
    const db = await openDatabase(persist);
    try {
      const today = Math.floor(Date.now() / DAY) * DAY;
      if (rollDay) db.prepare('UPDATE daily_attempts SET day = ? WHERE day = ?').run(today - DAY, today);
      else db.prepare(`INSERT INTO daily_attempts(day, retries, reserved) VALUES (?, ?, ?)
        ON CONFLICT(day) DO UPDATE SET retries=excluded.retries, reserved=excluded.reserved`).run(today, retries, reserved);
    } finally { db.close(); }
    mf = await runtime({ persist, onFetch });
    ({ api } = await configure(mf));
  }
  await setBudget(500, 0);
  assert.equal((await api('jobs/' + retry.id + '/run', 'POST')).status, 202);
  await eventually(async () => (await api('jobs/' + retry.id)).result.queue.deferReason === 'daily_retries');
  assert.equal((await api('jobs/' + next.id + '/run', 'POST')).status, 202);
  await eventually(async () => (await api('jobs/' + next.id)).result.last === 'success');
  assert.deepEqual(calls, ['/retry', '/first-attempt']);
  await setBudget(500, 79_999);
  const held = (await api('jobs/' + next.id + '/run', 'POST')).result.queue;
  assert.equal(held.deferReason, 'daily_writes');
  assert.equal(held.nextEligibleAt, held.budget.resetsAt);
  await setBudget(0, 0, true);
  await eventually(async () => (await api('jobs/' + retry.id)).result.last === 'success');
  await eventually(() => calls.length === 4);
  assert.equal(calls.filter(path => path === '/retry').length, 2);
  assert.equal(calls.filter(path => path === '/first-attempt').length, 2);
});

test('the alert quota coalesces unsent failures and releases one delivery after UTC rollover', async t => {
  const persist = await mkdtemp(resolve('.wrangler', 'notification-reservations-'));
  const sent = [];
  const onFetch = async req => {
    if (new URL(req.url).pathname === '/webhook') {
      sent.push(await req.json());
      return new Response(null, { status: 204 });
    }
    return new Response(null, { status: 503 });
  };
  let mf = await runtime({ persist, onFetch });
  t.after(() => mf?.dispose());
  let { api } = await configure(mf);
  const target = (await api('notifications', 'POST', { type: 'webhook', name: 'Outage alert', url: 'https://' + receiver + '/webhook' })).result;
  const job = (await api('jobs', 'POST', {
    ...once('Outage', Date.now() + 120_000), enabled: false,
    notificationMode: 'custom', notificationIds: [target.id], events: ['failure'],
  })).result;
  async function resetDay(rollover) {
    await mf.dispose();
    mf = undefined;
    const db = await openDatabase(persist);
    try {
      const today = Math.floor(Date.now() / DAY) * DAY;
      if (rollover) db.prepare('UPDATE daily_attempts SET day = ? WHERE day = ?').run(today - DAY, today);
      else db.prepare('INSERT INTO daily_attempts(day, deliveries, reserved) VALUES (?, 500, 9000)').run(today);
    } finally { db.close(); }
    mf = await runtime({ persist, onFetch });
    ({ api } = await configure(mf));
  }
  await resetDay(false);
  for (const failures of [1, 2]) {
    assert.equal((await api('jobs/' + job.id + '/run', 'POST')).status, 202);
    await eventually(async () => (await api('jobs/' + job.id)).result.failures === failures);
  }
  assert.deepEqual(sent, []);
  const held = (await api('notifications/deliveries')).result.deliveries;
  assert.equal(held.length, 1);
  assert.equal(held[0].finished, null);
  await resetDay(true);
  await eventually(() => sent.length === 1);
  await eventually(async () => (await api('notifications/deliveries')).result.deliveries[0].finished !== null);
  assert.equal(sent[0].eventId, held[0].eventId);
});

test('Q06 retry backoff and budget deferral are distinguished while accounting attempts', async t => {
  let calls = 0;
  const mf = await runtime({ onFetch: () => new Response(null, { status: ++calls === 1 ? 503 : 204 }) });
  t.after(() => mf.dispose());
  const { api, settings } = await configure(mf);
  const created = await api('jobs', 'POST', {
    ...once('Retry accounting', Date.now() + 900, { retries: 1, delay: 5000 }),
    missed: 'skip',
  });
  assert.equal(created.status, 201, JSON.stringify(created.result));
  const id = created.result.id;
  await eventually(async () => (await api('logs?job=' + id)).result.rows.some(row => row.outcome === 'failure'), 5000);
  const retrying = (await api('jobs/' + id)).result;
  assert.equal(retrying.queue.state, 'retry_wait');
  assert.equal(retrying.queue.deferReason, 'retry_backoff');
  assert.ok(retrying.queue.nextEligibleAt > Date.now());
  assert.equal(retrying.queue.budget.attemptsToday, 1);
  assert.ok(retrying.queue.budget.remaining > 0);

  assert.equal((await putSettings(api, { ...settings, dailyAttempts: 1 })).status, 200);
  const budgetWait = (await api('jobs/' + id)).result;
  assert.equal(budgetWait.queue.state, 'budget_wait');
  assert.equal(budgetWait.queue.deferReason, 'daily_attempts');
  assert.equal(budgetWait.queue.nextEligibleAt, budgetWait.queue.budget.resetsAt);
  assert.equal(calls, 1, 'The retry waits for the next UTC budget day');

  assert.equal((await putSettings(api, { ...settings, dailyAttempts: 2 })).status, 200);
  await eventually(() => calls === 2, 8000);
  const finished = await eventually(async () => {
    const { result } = await api('jobs/' + id);
    return result.last === 'success' && result;
  }, 5000);
  assert.equal(finished.queue.state, 'idle');
  assert.equal(finished.queue.budget.attemptsToday, 2);
});

for (const saveWriteMode of [true, false]) {
  test(`R05 run evidence and latency trends keep run results when Save Write Mode is ${saveWriteMode}`, async t => {
    const mf = await runtime({ onFetch: () => new Response(null, { status: 204 }) });
    t.after(() => mf.dispose());
    const { api } = await configure(mf, { saveWriteMode });
    const created = await api('jobs', 'POST', once('Latency job', Date.now() + 120_000));
    assert.equal(created.status, 201, JSON.stringify(created.result));
    const id = created.result.id;
    const accepted = await api('jobs/' + id + '/run', 'POST');
    assert.equal(accepted.status, 202);
    const finished = await eventually(async () => {
      const { result } = await api('jobs/' + id);
      return result.last === 'success' && result;
    }, 5000);
    assert.equal(finished.queue.state, 'idle');
    assert.equal(finished.usage.dispatchedAttemptsInRetention, 1);
    assert.equal(finished.usage.attemptsInRetention, saveWriteMode ? 0 : 1);
    const runs = (await api('jobs/' + id + '/runs')).result.rows;
    assert.equal(runs.length, 1);
    assert.equal(runs[0].state, 'success');
    assert.equal(runs[0].responseMs >= 0, true);
    assert.equal(runs[0].attempts, 1);
    const evidence = (await api('jobs/' + id + '/runs?run=' + runs[0].id)).result;
    assert.equal(evidence.run.state, 'success');
    assert.ok(evidence.run.responseMs >= 0);
    assert.equal(evidence.run.attempts, 1);
    assert.equal(evidence.run.readyElapsedMs, undefined, 'Ordinary HTTP runs have no readiness duration');
    assert.equal(evidence.attempts.length, saveWriteMode ? 0 : 1);
    if (!saveWriteMode) assert.equal(evidence.attempts[0].outcome, 'success');
    const trend = (await api('jobs/' + id + '/runs?trend=7d')).result;
    assert.equal(trend.runs.reduce((sum, bucket) => sum + bucket.samples, 0), 1);
    assert.equal(trend.buckets.reduce((sum, bucket) => sum + bucket.samples, 0), saveWriteMode ? 0 : 1);
  });
}

for (const saveWriteMode of [true, false]) {
  test(`Q07 finished Wake runs resolve retry rows to the final run result (Save Write Mode ${saveWriteMode})`, async t => {
    let checks = 0;
    const mf = await runtime({ onFetch: () => {
      checks++;
      if (checks === 1) return new Response('<h1>Starting</h1>');
      if (checks === 2) return new Response('Unavailable', { status: 503 });
      return new Response('<h1>ready-marker</h1>');
    } });
    t.after(() => mf.dispose());
    const { api } = await configure(mf, { saveWriteMode });
    const created = await api('jobs', 'POST', once('Wake retry', Date.now() + 120_000, {
      wake: { readyText: 'ready-marker' }, retries: 2, delay: 1000,
    }));
    assert.equal(created.status, 201, JSON.stringify(created.result));
    const id = created.result.id;
    assert.equal((await api('jobs/' + id + '/run', 'POST')).status, 202);
    const finished = await eventually(async () => {
      const { result } = await api('jobs/' + id);
      return result.last === 'success' && result;
    }, 6000);
    assert.equal(finished.last, 'success');
    assert.equal(finished.usage.dispatchedAttemptsInRetention, 3);
    assert.equal(finished.usage.attemptsInRetention, saveWriteMode ? 2 : 3);
    const rows = (await api('logs?job=' + id)).result.rows;
    assert.ok(rows.length >= 1);
    assert.ok(rows.every(row => row.run_state === 'success'), 'Retry rows expose the parent run final state');
    const run = (await api('jobs/' + id + '/runs')).result.rows[0];
    const evidence = (await api('jobs/' + id + '/runs?run=' + run.id)).result;
    assert.equal(evidence.run.state, 'success');
    assert.equal(evidence.run.readiness, 'ready');
    assert.equal(evidence.run.attempts, 3);
    assert.equal(evidence.run.readyElapsedMs, evidence.run.finished - evidence.attempts[0].started);
    assert.ok(evidence.run.readyElapsedMs >= 2000);
    if (saveWriteMode) {
      assert.equal(evidence.attempts.length, 2, 'Only failed Wake attempts remain retained');
      assert.ok(evidence.attempts.every(attempt => attempt.outcome === 'failure'));
    } else {
      assert.equal(evidence.attempts.length, 3);
      assert.equal(evidence.attempts.at(-1).readiness, 'ready');
    }
  });
}

test('first-attempt readiness time is available without an attempt log', async t => {
  const mf = await runtime({ onFetch: () => new Response(null, { status: 204 }) });
  t.after(() => mf.dispose());
  const { api } = await configure(mf, { saveWriteMode: true });
  const job = (await api('jobs', 'POST', once('Ready status', Date.now() + 120_000, { wake: { readyText: null } }))).result;
  assert.equal((await api('jobs/' + job.id + '/run', 'POST')).status, 202);
  const run = await eventually(async () => (await api('jobs/' + job.id + '/runs')).result.rows[0]);
  const evidence = (await api('jobs/' + job.id + '/runs?run=' + run.id)).result;
  assert.equal(evidence.run.readiness, 'ready');
  assert.ok(evidence.run.responseMs >= 0);
  assert.equal(evidence.run.readyElapsedMs, evidence.run.responseMs);
  assert.deepEqual(evidence.attempts, []);
});
