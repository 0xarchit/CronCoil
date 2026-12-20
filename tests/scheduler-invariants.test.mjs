import assert from 'node:assert/strict';
import { mkdtemp } from 'node:fs/promises';
import { resolve } from 'node:path';
import { before, test } from 'node:test';
import { bundleWorker, eventually, openDatabase, owner, receiver, runtime, sessionClient, putSettings } from './runtime.mjs';

before(bundleWorker);

const once = (name, at, request = {}) => ({
  name, schedule: { timezone: 'UTC', kind: { type: 'once', at } }, request: { url: 'https://' + receiver + '/', ...request },
});

async function setup(t, options = {}, preferences = {}) {
  const mf = await runtime(options);
  t.after(() => mf.dispose());
  const api = sessionClient(mf);
  assert.equal((await api('login', 'POST', { token: owner })).status, 200);
  const settings = { ...(await api('settings')).result, saveWriteMode: false, allowlist: [receiver], ...preferences };
  const saved = await putSettings(api, settings);
  assert.equal(saved.status, 200);
  return { api, settings: saved.result, mf };
}

async function restart(persist, mutate, options = {}) {
  const db = await openDatabase(persist);
  try { mutate(db); } finally { db.close(); }
}

test('Q01 a fixed interval restores its next anchored slot after live work settles', async t => {
  const { promise, resolve: release } = Promise.withResolvers();
  let started = false;
  const { api, settings } = await setup(t, { onFetch: async () => {
    started = true;
    await promise;
    return new Response(null, { status: 204 });
  } });
  const start = Date.now() + 700;
  const created = await api('jobs', 'POST', {
    name: 'Anchored interval',
    schedule: { timezone: 'UTC', kind: { type: 'interval', minutes: 1 }, start },
    request: { url: 'https://' + receiver + '/' },
  });
  assert.equal(created.status, 201, JSON.stringify(created.result));
  const id = created.result.id;
  try {
    await eventually(() => started, 5000);
    assert.equal((await putSettings(api, { ...settings, minInterval: 2 })).status, 200);
    const blocked = await eventually(async () => {
      const { result } = await api('jobs/' + id);
      return result.next === null && result;
    });
    assert.equal(blocked.state, 'blocked');
    assert.equal((await putSettings(api, settings)).status, 200);
    const live = (await api('jobs/' + id)).result;
    assert.equal(live.next, null, 'Reconciliation leaves the live occurrence to settle');
  } finally { release(); }
  const settled = await eventually(async () => {
    const { result } = await api('jobs/' + id);
    return result.last === 'success' && result.next !== null && result;
  }, 5000);
  assert.ok(settled.next > Date.now(), 'A future anchored slot is restored');
  assert.equal(settled.state, 'active');
});

test('Q02 the newest timely occurrence runs when the stored slot is stale', async t => {
  const persist = await mkdtemp(resolve('.wrangler', 'stale-slot-'));
  let fetches = 0;
  const onFetch = () => { fetches++; return new Response(null, { status: 204 }); };
  let mf = await runtime({ persist, onFetch });
  t.after(() => mf?.dispose());
  let api = sessionClient(mf);
  await api('login', 'POST', { token: owner });
  const settings = { ...(await api('settings')).result, saveWriteMode: false, allowlist: [receiver] };
  await putSettings(api, settings);
  const { result: job } = await api('jobs', 'POST', {
    name: 'Every minute',
    schedule: { timezone: 'UTC', kind: { type: 'cron', expression: '* * * * *' } },
    request: { url: 'https://' + receiver + '/' },
  });
  await mf.dispose();
  mf = undefined;
  const stale = Date.now() - 120_000;
  await restart(persist, db => db.prepare('UPDATE jobs SET next = ? WHERE id = ?').run(stale, job.id));

  mf = await runtime({ persist, onFetch });
  api = sessionClient(mf);
  await api('login', 'POST', { token: owner });
  assert.equal((await putSettings(api, settings)).status, 200);
  await eventually(() => fetches >= 1, 5000);
  const settled = await eventually(async () => {
    const { result } = await api('jobs/' + job.id);
    return result.last === 'success' && result;
  }, 5000);
  assert.ok(settled.next > Date.now());
  const history = (await api('jobs/' + job.id + '/runs')).result.rows;
  assert.equal(history.length, 1);
  assert.ok(history[0].scheduled > stale + 60_000, 'The newest slot is used instead of the stale stored slot');
});

test('Q03 a missed one-time occurrence is recorded as Missed without dispatch', async t => {
  const persist = await mkdtemp(resolve('.wrangler', 'missed-once-'));
  let fetches = 0;
  const onFetch = () => { fetches++; return new Response(null, { status: 204 }); };
  let mf = await runtime({ persist, onFetch });
  t.after(() => mf?.dispose());
  let api = sessionClient(mf);
  await api('login', 'POST', { token: owner });
  const settings = { ...(await api('settings')).result, saveWriteMode: false, allowlist: [receiver] };
  await putSettings(api, settings);
  const { result: job } = await api('jobs', 'POST', once('Late once', Date.now() + 120_000));
  await mf.dispose();
  mf = undefined;
  const past = Date.now() - 120_000;
  await restart(persist, db => {
    const row = db.prepare('SELECT config FROM jobs WHERE id = ?').get(job.id);
    const config = JSON.parse(row.config);
    config.schedule.kind.at = past;
    db.prepare('UPDATE jobs SET config = ?, next = ? WHERE id = ?').run(JSON.stringify(config), past, job.id);
  });

  mf = await runtime({ persist, onFetch });
  api = sessionClient(mf);
  await api('login', 'POST', { token: owner });
  assert.equal((await putSettings(api, settings)).status, 200);
  const missed = await eventually(async () => {
    const { result } = await api('jobs/' + job.id);
    return result.scheduleOutcome === 'missed' && result;
  }, 5000);
  assert.equal(missed.next, null);
  assert.equal(fetches, 0, 'A missed occurrence is never dispatched');
  const runs = (await api('jobs/' + job.id + '/runs')).result.rows;
  assert.equal(runs.length, 1);
  assert.equal(runs[0].state, 'cancelled');
  assert.ok(runs[0].reason);
  const listed = (await api('jobs')).result.find(item => item.id === job.id);
  assert.equal(listed.state, 'completed');
  assert.equal(listed.scheduleOutcome, 'missed');
});

test('Q03 the latest missed policy still runs the latest one-time occurrence', async t => {
  const persist = await mkdtemp(resolve('.wrangler', 'missed-latest-'));
  let fetches = 0;
  const onFetch = () => { fetches++; return new Response(null, { status: 204 }); };
  let mf = await runtime({ persist, onFetch });
  t.after(() => mf?.dispose());
  let api = sessionClient(mf);
  await api('login', 'POST', { token: owner });
  const settings = { ...(await api('settings')).result, saveWriteMode: false, allowlist: [receiver] };
  await putSettings(api, settings);
  const { result: job } = await api('jobs', 'POST', { ...once('Catch up once', Date.now() + 120_000), missed: 'latest' });
  await mf.dispose();
  mf = undefined;
  const past = Date.now() - 120_000;
  await restart(persist, db => {
    const row = db.prepare('SELECT config FROM jobs WHERE id = ?').get(job.id);
    const config = JSON.parse(row.config);
    config.schedule.kind.at = past;
    db.prepare('UPDATE jobs SET config = ?, next = ? WHERE id = ?').run(JSON.stringify(config), past, job.id);
  });
  mf = await runtime({ persist, onFetch });
  api = sessionClient(mf);
  await api('login', 'POST', { token: owner });
  assert.equal((await putSettings(api, settings)).status, 200);
  await eventually(() => fetches === 1, 5000);
  const done = await eventually(async () => {
    const { result } = await api('jobs/' + job.id);
    return result.last === 'success' && result;
  }, 5000);
  assert.equal(done.state, 'completed');
});

test('Q04 enabling an exhausted schedule is rejected consistently by save and resume', async t => {
  const { api } = await setup(t);
  const created = await api('jobs', 'POST', {
    name: 'Exhausted', enabled: false,
    schedule: { timezone: 'UTC', kind: { type: 'once', at: Date.now() - 5000 } },
    request: { url: 'https://' + receiver + '/' },
  });
  assert.equal(created.status, 201, JSON.stringify(created.result));
  const job = created.result;
  assert.equal(job.state, 'paused');
  const current = async () => {
    const { request, ...metadata } = (await api('jobs/' + job.id)).result;
    return metadata;
  };
  const renamed = await api('jobs/' + job.id, 'PUT', { ...(await current()), name: 'Still paused' });
  assert.equal(renamed.status, 200, JSON.stringify(renamed.result));
  assert.equal(renamed.result.state, 'paused');
  assert.equal(renamed.result.next, null);
  const enable = await api('jobs/' + job.id, 'PUT', { ...(await current()), name: 'Enable exhausted', enabled: true });
  assert.equal(enable.status, 409);
  assert.match(enable.result.message, /Update the schedule before enabling/);
  const resume = await api('jobs/' + job.id + '/resume', 'POST');
  assert.equal(resume.status, 409);
  assert.match(resume.result.message, /Update the schedule before enabling/);
  const fresh = await api('jobs', 'POST', { ...once('Fresh exhausted', Date.now() - 5000), enabled: true });
  assert.equal(fresh.status, 409);
  const fixed = await api('jobs/' + job.id, 'PUT', {
    ...(await current()), name: 'Fixed schedule', enabled: true,
    schedule: { timezone: 'UTC', kind: { type: 'once', at: Date.now() + 60_000 } },
  });
  assert.equal(fixed.status, 200, JSON.stringify(fixed.result));
  assert.equal(fixed.result.state, 'active');
  assert.ok(fixed.result.next > Date.now());
});

test('Q05 the minimum interval also applies to cron spacing and legacy jobs stay editable', async t => {
  const { api, settings } = await setup(t);
  const cronJob = (name, expression) => ({
    name, schedule: { timezone: 'UTC', kind: { type: 'cron', expression } }, request: { url: 'https://' + receiver + '/' },
  });
  const legacy = await api('jobs', 'POST', cronJob('Every minute', '* * * * *'));
  assert.equal(legacy.status, 201, JSON.stringify(legacy.result));
  const id = legacy.result.id;
  assert.equal((await putSettings(api, { ...settings, minInterval: 5 })).status, 200);
  const blocked = await eventually(async () => {
    const { result } = await api('jobs/' + id);
    return result.state === 'blocked' && result;
  });
  assert.equal(blocked.next, null);
  const rejected = await api('jobs', 'POST', cronJob('Too frequent', '*/4 * * * *'));
  assert.equal(rejected.status, 400);
  assert.match(rejected.result.message, /cron/i);
  const allowed = await api('jobs', 'POST', cronJob('Every five', '*/5 * * * *'));
  assert.equal(allowed.status, 201, JSON.stringify(allowed.result));

  const { request, ...metadata } = blocked;
  const renamed = await api('jobs/' + id, 'PUT', { ...metadata, name: 'Renamed blocked', revision: blocked.revision });
  assert.equal(renamed.status, 200, JSON.stringify(renamed.result));
  assert.equal(renamed.result.state, 'blocked');
  assert.equal(renamed.result.next, null);
  const scheduleChange = await api('jobs/' + id, 'PUT', {
    ...metadata, name: 'Renamed blocked', revision: renamed.result.revision,
    schedule: { timezone: 'UTC', kind: { type: 'cron', expression: '*/3 * * * *' } },
  });
  assert.equal(scheduleChange.status, 400);
  assert.equal((await api('jobs/' + id + '/pause', 'POST')).status, 200);
  const resume = await api('jobs/' + id + '/resume', 'POST');
  assert.equal(resume.status, 400);
  assert.match(resume.result.message, /minimum/i);
  assert.equal((await putSettings(api, settings)).status, 200);
  const resumed = await api('jobs/' + id + '/resume', 'POST');
  assert.equal(resumed.status, 200, JSON.stringify(resumed.result));
  assert.equal(resumed.result.state, 'active');

  assert.equal((await putSettings(api, { ...settings, minInterval: 1440 })).status, 200);
  assert.equal((await api('jobs', 'POST', cronJob('Daily', '0 9 * * *'))).status, 201);
});

test('Q08 changing execution settings of a retrying one-time job requires reschedule or pause', async t => {
  const calls = [];
  const { api } = await setup(t, { onFetch: req => {
    const path = new URL(req.url).pathname;
    calls.push(path);
    return new Response(null, { status: path === '/first' && calls.filter(item => item === '/first').length === 1 ? 503 : 204 });
  } });
  const at = Date.now() + 1200;
  const created = await api('jobs', 'POST', once('Retrying once', at, { url: 'https://' + receiver + '/first', retries: 1, delay: 1500 }));
  assert.equal(created.status, 201, JSON.stringify(created.result));
  const id = created.result.id;
  await eventually(async () => (await api('logs?job=' + id)).result.rows.some(row => row.outcome === 'failure'), 5000);
  const { request, ...metadata } = (await api('jobs/' + id)).result;
  const conflict = await api('jobs/' + id, 'PUT', {
    ...metadata, name: 'Changed request',
    request: { url: 'https://' + receiver + '/second', retries: 1, delay: 1500 },
  });
  assert.equal(conflict.status, 409);
  assert.match(conflict.result.message, /Reschedule|pause/i);
  assert.deepEqual(calls, ['/first'], 'No new attempt starts while the conflict stands');
  const later = Date.now() + 1500;
  const rescheduled = await api('jobs/' + id, 'PUT', {
    ...metadata, name: 'Rescheduled',
    schedule: { timezone: 'UTC', kind: { type: 'once', at: later } },
    request: { url: 'https://' + receiver + '/second', retries: 1, delay: 1500 },
  });
  assert.equal(rescheduled.status, 200, JSON.stringify(rescheduled.result));
  assert.equal(rescheduled.result.next, later);
  await eventually(async () => (await api('jobs/' + id)).result.last === 'success', 6000);
  assert.deepEqual(calls, ['/first', '/second']);
});

test('Q08 execution changes are rejected while a one-time run is in flight', async t => {
  const { promise, resolve: release } = Promise.withResolvers();
  let started = false;
  const { api } = await setup(t, { onFetch: async () => {
    started = true;
    await promise;
    return new Response(null, { status: 204 });
  } });
  const created = await api('jobs', 'POST', once('In flight once', Date.now() + 700, { url: 'https://' + receiver + '/first' }));
  assert.equal(created.status, 201);
  const id = created.result.id;
  try {
    await eventually(() => started, 5000);
    const { request, ...metadata } = (await api('jobs/' + id)).result;
    const conflict = await api('jobs/' + id, 'PUT', {
      ...metadata, name: 'Changed in flight', request: { url: 'https://' + receiver + '/second' },
    });
    assert.equal(conflict.status, 409);
    const paused = await api('jobs/' + id, 'PUT', { ...metadata, name: 'Paused in flight', enabled: false });
    assert.equal(paused.status, 200, JSON.stringify(paused.result));
    assert.equal(paused.result.state, 'paused');
  } finally { release(); }
});

test('D06 a fixed interval preview anchor is reused by save', async t => {
  const { api } = await setup(t);
  const schedule = { timezone: 'UTC', kind: { type: 'interval', minutes: 7 } };
  const preview = (await api('preview', 'POST', schedule)).result;
  assert.ok(Number.isSafeInteger(preview.anchor));
  assert.equal(preview.next[0], preview.anchor);
  await new Promise(done => setTimeout(done, 1100));
  const saved = await api('jobs', 'POST', {
    name: 'Anchored draft', schedule: { ...schedule, kind: { ...schedule.kind, anchor: preview.anchor } },
    request: { url: 'https://' + receiver + '/' },
  });
  assert.equal(saved.status, 201, JSON.stringify(saved.result));
  assert.equal(saved.result.next, preview.next[0], 'Save does not drift from the previewed next run');
  assert.equal(saved.result.schedule.kind.anchor, preview.anchor);
  const again = (await api('preview', 'POST', { ...saved.result.schedule, job: saved.result.id })).result;
  assert.equal(again.anchor, preview.anchor);
  assert.equal(again.next[0], saved.result.next);
});

test('D07 blocked random intervals still allow metadata-only edits', async t => {
  const { api, settings } = await setup(t);
  const created = await api('jobs', 'POST', {
    name: 'Random task',
    schedule: { timezone: 'UTC', kind: { type: 'random', minMinutes: 10, maxMinutes: 20 } },
    request: { url: 'https://' + receiver + '/' },
  });
  assert.equal(created.status, 201, JSON.stringify(created.result));
  const id = created.result.id;
  assert.equal((await putSettings(api, { ...settings, minInterval: 15 })).status, 200);
  const blocked = await eventually(async () => {
    const { result } = await api('jobs/' + id);
    return result.state === 'blocked' && result;
  });
  assert.equal(blocked.next, null);
  const { request, ...metadata } = blocked;
  const renamed = await api('jobs/' + id, 'PUT', { ...metadata, name: 'Random renamed', revision: blocked.revision });
  assert.equal(renamed.status, 200, JSON.stringify(renamed.result));
  assert.equal(renamed.result.name, 'Random renamed');
  assert.equal(renamed.result.state, 'blocked');
  const changed = await api('jobs/' + id, 'PUT', {
    ...metadata, name: 'Random renamed', revision: renamed.result.revision,
    schedule: { timezone: 'UTC', kind: { type: 'random', minMinutes: 11, maxMinutes: 20 } },
  });
  assert.equal(changed.status, 400);
});
