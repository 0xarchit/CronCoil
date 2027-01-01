import assert from 'node:assert/strict';
import { createCipheriv, createHash, randomBytes } from 'node:crypto';
import { appendFile, cp, mkdtemp, readdir, rm } from 'node:fs/promises';
import { resolve } from 'node:path';
import { before, test } from 'node:test';
import { DatabaseSync } from 'node:sqlite';
import { bundleWorker, eventually, key, owner, receiver, runtime, sessionClient, putSettings, workerBundle } from './runtime.mjs';

before(bundleWorker);
test('CLI health reports a managed release without opening the scheduler', async t => {
  const mf = await runtime({ bindings: { CRONCOIL_INSTALL_ID: 'fixture-install', CRONCOIL_RELEASE: '0.2.0' } });
  t.after(() => mf.dispose());
  const url = 'https://croncoil.example.com/.well-known/croncoil';
  const response = await mf.dispatchFetch(url);
  assert.equal(response.status, 200);
  assert.equal(response.headers.get('cache-control'), 'no-store');
  assert.deepEqual(await response.json(), { product: 'croncoil', version: '0.2.0', ready: true });
  assert.equal((await mf.dispatchFetch(url, { method: 'POST' })).status, 405);
});

const zone = 'Asia/Kolkata';
const configuration = (name, at, request = {}) => ({
  name, schedule: { timezone: zone, kind: { type: 'once', at } },
  request: { url: 'https://' + receiver + '/', ...request },
});
async function openDatabase(persist) {
  const directory = resolve(persist, 'do', '-Scheduler');
  const sqlite = (await readdir(directory)).find(file => /[\da-f]{64}\.sqlite$/.test(file));
  assert.ok(sqlite, 'Scheduler SQLite file exists');
  return new DatabaseSync(resolve(directory, sqlite));
}

test('live readiness checks scheduler storage and reports failure separately from the dashboard', async t => {
  const persist = await mkdtemp(resolve('.wrangler', 'scheduler-health-'));
  const bindings = { CRONCOIL_INSTALL_ID: 'fixture-install', CRONCOIL_RELEASE: '0.3.0' };
  const url = 'https://croncoil.example.com/.well-known/croncoil';
  const deepUrl = url + '?check=scheduler';
  let mf = await runtime({ persist, bindings });
  t.after(() => mf.dispose());
  const ready = await mf.dispatchFetch(deepUrl);
  assert.equal(ready.status, 200);
  assert.deepEqual(await ready.json(), { product: 'croncoil', version: '0.3.0', ready: true, schedulerReady: true });
  await mf.dispose();

  const db = await openDatabase(persist);
  try { db.exec('DROP TABLE jobs'); } finally { db.close(); }
  mf = await runtime({ persist, bindings });
  assert.equal((await mf.dispatchFetch(url)).status, 200);
  const failed = await mf.dispatchFetch(deepUrl);
  assert.equal(failed.status, 503);
  assert.deepEqual(await failed.json(), { product: 'croncoil', version: '0.3.0', ready: false, schedulerReady: false });
});

test('deep readiness verifies legacy encrypted state and detects wrong keys', async t => {
  const seal = (value, secret) => {
    const iv = randomBytes(12);
    const cipher = createCipheriv('aes-256-gcm', Buffer.from(secret, 'base64'), iv);
    const sealed = Buffer.concat([cipher.update(JSON.stringify(value), 'utf8'), cipher.final(), cipher.getAuthTag()]);
    return iv.toString('base64') + '.' + sealed.toString('base64');
  };
  const persist = await mkdtemp(resolve('.wrangler', 'scheduler-readiness-crypto-'));
  const bindings = { CRONCOIL_INSTALL_ID: 'fixture-install', CRONCOIL_RELEASE: '0.3.0' };
  const shallowUrl = 'https://croncoil.example.com/.well-known/croncoil';
  const deepUrl = shallowUrl + '?check=scheduler';
  const expected = { product: 'croncoil', version: '0.3.0', ready: true, schedulerReady: true };
  const unavailable = { product: 'croncoil', version: '0.3.0', ready: false, schedulerReady: false };
  let mf = await runtime({ persist, bindings });
  t.after(() => mf.dispose());
  const api = sessionClient(mf);
  assert.equal((await api('login', 'POST', { token: owner })).status, 200);
  const settings = (await api('settings')).result;
  assert.equal((await putSettings(api, { ...settings, allowlist: [receiver] })).status, 200);
  const job = await api('jobs', 'POST', configuration('Legacy request fixture', Date.now() + 600_000));
  assert.ok(job.status >= 200 && job.status < 300);
  const notification = await api('notifications', 'POST', {
    name: 'Legacy notification fixture', type: 'webhook', url: `https://${receiver}/notify`,
  });
  assert.ok(notification.status >= 200 && notification.status < 300);
  await mf.dispose();

  const legacyRequest = { method: 'GET', url: `https://${receiver}/` };
  const legacyNotification = { type: 'webhook', url: `https://${receiver}/notify` };
  const rewrite = async (requests, notification, secret = key) => {
    const db = await openDatabase(persist);
    try {
      if (requests) db.prepare('UPDATE requests SET encrypted = ?').run(seal(legacyRequest, requests));
      if (notification) db.prepare('UPDATE notifications SET encrypted = ?').run(seal(legacyNotification, notification));
    } finally { db.close(); }
  };

  await rewrite(key, key);
  mf = await runtime({ persist, bindings });
  const legacy = await mf.dispatchFetch(deepUrl);
  assert.equal(legacy.status, 200);
  assert.deepEqual(await legacy.json(), expected);
  await mf.dispose();

  const wrongKey = Buffer.alloc(32, 99).toString('base64');
  await rewrite(null, wrongKey);
  mf = await runtime({ persist, bindings });
  assert.equal((await mf.dispatchFetch(deepUrl)).status, 503);
  await mf.dispose();

  await rewrite(null, key);
  mf = await runtime({ persist, bindings, encryptionKey: wrongKey });
  const shallow = await mf.dispatchFetch(shallowUrl);
  assert.equal(shallow.status, 200);
  assert.deepEqual(await shallow.json(), { product: 'croncoil', version: '0.3.0', ready: true });
  const failed = await mf.dispatchFetch(deepUrl);
  assert.equal(failed.status, 503);
  assert.deepEqual(await failed.json(), unavailable);
  const degradedClient = sessionClient(mf);
  assert.equal((await degradedClient('login', 'POST', { token: owner })).status, 200);
  const report = await degradedClient('readiness');
  assert.equal(report.status, 200);
  assert.equal(report.result.ready, false);
  assert.equal(report.result.storageOk, true);
  assert.equal(report.result.encryptionKeyValid, true);
  assert.equal(report.result.storedCredentialsReadable, false);
  assert.doesNotMatch(JSON.stringify(report.result), new RegExp(receiver.replaceAll('.', '\\.'), 'i'));
});

test('readiness reports a storage failure when a diagnostic table is unavailable', async t => {
  const persist = await mkdtemp(resolve('.wrangler', 'readiness-storage-'));
  let mf = await runtime({ persist });
  t.after(() => mf.dispose());
  const client = sessionClient(mf);
  assert.equal((await client('login', 'POST', { token: owner })).status, 200);
  await mf.dispose();
  const db = await openDatabase(persist);
  try { db.exec('DROP TABLE requests'); } finally { db.close(); }
  mf = await runtime({ persist });
  const degradedClient = sessionClient(mf);
  assert.equal((await degradedClient('login', 'POST', { token: owner })).status, 200);
  const report = await degradedClient('readiness');
  assert.equal(report.status, 200);
  assert.equal(report.result.ready, false);
  assert.equal(report.result.storageOk, false);
  assert.equal(report.result.encryptionKeyValid, true);
  assert.equal(report.result.storedCredentialsReadable, undefined);
});

async function setup(t, options, preferences = {}) {
  const mf = await runtime(options);
  t.after(() => mf.dispose());
  const api = sessionClient(mf);
  assert.equal((await api('login', 'POST', { token: owner })).status, 200);
  const settings = { ...(await api('settings')).result, saveWriteMode: false, allowlist: [receiver], ...preferences };
  const saved = await putSettings(api, settings);
  assert.equal(saved.status, 200);
  return { api, settings: saved.result, mf };
}

test('approving a hostname preserves preferences and merges overlapping requests', async t => {
  const { api, settings, mf } = await setup(t, {}, { timezone: 'UTC', saveWriteMode: true, retention: 3, minInterval: 2 });
  const route = 'settings/approved-hosts';
  assert.equal((await sessionClient(mf)(route, 'POST', { host: receiver })).status, 401);
  assert.equal((await api(route, 'POST', { host: receiver }, { origin: 'https://wrong.example.com' })).status, 403);
  for (const host of ['127.0.0.1', 'private.internal', 'https://example.com/', 'croncoil.example.com']) {
    assert.equal((await api(route, 'POST', { host })).status, 400);
  }
  const records = await Promise.all(['first.example.com', 'second.example.com', 'FIRST.EXAMPLE.COM'].map(host => api(route, 'POST', { host })));
  assert.ok(records.every(response => response.status === 200));
  const { result: updated } = await api('settings');
  assert.deepEqual(updated, { ...settings, allowlist: updated.allowlist, revision: settings.revision + 2 });
  assert.deepEqual([...updated.allowlist].sort(), ['first.example.com', receiver, 'second.example.com']);
});

test('Save Write Mode defaults on, logs failed attempts and keeps run counts', async t => {
  const mf = await runtime({ onFetch: req => new Response(null, { status: req.url.endsWith('/fail') ? 503 : 204 }) });
  t.after(() => mf.dispose());
  const api = sessionClient(mf);
  await api('login', 'POST', { token: owner });
  const settings = (await api('settings')).result;
  assert.equal(settings.saveWriteMode, true);
  await putSettings(api, { ...settings, allowlist: [receiver] });
  const at = Date.now() + 60_000;
  const good = (await api('jobs', 'POST', configuration('Good', at))).result;
  const bad = (await api('jobs', 'POST', configuration('Bad', at, { url: `https://${receiver}/fail` }))).result;
  await api(`jobs/${good.id}/run`, 'POST');
  await api(`jobs/${bad.id}/run`, 'POST');
  await eventually(async () => (await api(`jobs/${good.id}`)).result.last === 'success' &&
    (await api(`jobs/${bad.id}`)).result.last === 'failure');
  assert.deepEqual((await api('logs')).result.rows.map(row => row.outcome), ['failure']);
  const analytics = (await api('analytics')).result;
  assert.equal(analytics.success, 1);
  assert.equal(analytics.failures, 1);

  const full = { ...(await api('settings')).result, saveWriteMode: false };
  await putSettings(api, full);
  delete full.saveWriteMode; // Older clients omit the flag.
  assert.equal((await putSettings(api, full)).result.saveWriteMode, false);
  await api(`jobs/${good.id}/run`, 'POST');
  await eventually(async () => (await api('logs')).result.rows.some(row => row.outcome === 'success'));
});

test('dashboard history can reuse a snapshot while current failures update and manual refresh recomputes counts', async t => {
  const { api, settings } = await setup(t, { onFetch: () => new Response(null, { status: 503 }) }, { saveWriteMode: true });
  const path = 'analytics?dashboard=1';
  const first = (await api(path)).result;
  assert.ok(first.historyAt);
  assert.equal(first.failures, 0);
  assert.equal(first.settings, undefined);
  assert.deepEqual((await api(path + '&settings=1')).result.settings, settings);

  const config = configuration('Live failure', Date.now() + 60_000);
  const { result: job } = await api('jobs', 'POST', config);
  await api('jobs/' + job.id + '/run', 'POST');
  await eventually(async () => (await api('jobs/' + job.id)).result.last === 'failure');

  const automatic = (await api(path)).result;
  assert.equal(automatic.historyAt, first.historyAt);
  assert.equal(automatic.failures, 0);
  assert.equal(automatic.recent[0].job_id, job.id);
  assert.equal(automatic.active, 1);
  assert.deepEqual(automatic.upcoming, [{ id: job.id, name: job.name, next: job.next, kind: 'once' }]);
  const manual = (await api(path + '&refresh=fresh')).result;
  assert.equal(manual.failures, 1);
  assert.ok(manual.historyAt > first.historyAt);
  const { result: legacy } = await api('analytics');
  assert.equal(legacy.historyAt, undefined);
  assert.deepEqual(legacy.upcoming, [{ id: job.id, name: job.name, next: job.next }]);

  assert.equal((await putSettings(api, { ...settings, retention: 1 })).status, 200);
  assert.ok((await api(path)).result.historyAt > manual.historyAt);
});

test('configured request bodies reach the endpoint and stay out of execution logs', async t => {
  const received = [];
  const { api } = await setup(t, { onFetch: async req => {
    received.push([req.headers.get('content-type')?.split(';')[0], await req.text()]);
    return new Response(null, { status: 204 });
  } });
  const at = Date.now() + 60_000;
  const create = (type, value, method = 'POST') => configuration('Send ' + type, at, { method, body: { type, value } });
  const bodies = [
    ['json', '{"name":"café 😀"}', 'application/json'],
    ['text', '界'.repeat(24_000), 'text/plain'],
    ['form', 'name=caf%C3%A9&enabled=true', 'application/x-www-form-urlencoded'],
  ];
  for (const [type, value, mime] of bodies) {
    const { request, ...metadata } = create(type, value);
    const created = await api('jobs', 'POST', { ...metadata, request });
    assert.equal(created.status, 201);
    assert.equal((await api('jobs/' + created.result.id, 'PUT', { ...metadata, name: 'Rename ' + type, revision: created.result.revision })).status, 200);
    await api('jobs/' + created.result.id + '/run', 'POST');
    await eventually(async () => (await api('jobs/' + created.result.id)).result.last === 'success');
    assert.deepEqual(received.at(-1), [mime, value]);
    assert.equal(JSON.stringify((await api('logs')).result).includes(value.slice(0, 16)), false);
  }
  assert.equal((await api('jobs', 'POST', create('text', '😀'.repeat(12_001)))).status, 400);
  assert.equal((await api('jobs', 'POST', create('json', '{"a":'))).status, 400);
  for (const method of ['GET', 'HEAD']) assert.equal((await api('jobs', 'POST', create('text', 'ignored', method))).status, 400);
  assert.equal((await api('jobs', 'POST', { ...create('text', 'test'), oversized: 'x'.repeat(128 * 1024) })).status, 413);
});

test('run history keeps successful outcomes, paginates tied finish times, and scopes evidence to the job', async t => {
  const persist = await mkdtemp(resolve('.wrangler', 'run-history-'));
  const onFetch = () => new Response(null, { status: 204 });
  let mf = await runtime({ persist, onFetch });
  t.after(() => mf?.dispose());
  const api = sessionClient(mf);
  await api('login', 'POST', { token: owner });
  await putSettings(api, { ...(await api('settings')).result, allowlist: [receiver] });
  const at = Date.now() + 120_000;
  const { result: job } = await api('jobs', 'POST', configuration('Run history fixture', at));
  const { result: other } = await api('jobs', 'POST', configuration('Other job', at));
  await mf.dispose();
  mf = undefined;
  const db = await openDatabase(persist);
  const finished = Date.now() - 10_000;
  try {
    const insert = db.prepare('INSERT INTO runs (id, job_id, job_name, revision, source, scheduled, state, finished) VALUES (?, ?, ?, ?, ?, ?, ?, ?)');
    for (let i = 1; i <= 29; i++) {
      insert.run('scheduled-' + String(i).padStart(2, '0'), job.id, job.name, job.revision, 'scheduled', finished - 60_000 + i, 'success', finished);
    }
    const old = finished - 8 * 86_400_000;
    insert.run('expired-run', job.id, job.name, job.revision, 'scheduled', old, 'success', old);
  } finally { db.close(); }

  mf = await runtime({ persist, onFetch });
  const after = sessionClient(mf);
  const path = 'jobs/' + job.id + '/runs';
  assert.equal((await after(path)).status, 401);
  await after('login', 'POST', { token: owner });
  const first = (await after(path)).result;
  assert.equal(first.rows.length, 25);
  assert.equal(first.rows[0].id, 'scheduled-29');
  const { result: manual } = await after('jobs/' + job.id + '/run', 'POST');
  const details = await eventually(async () => {
    const response = await after(path + '?run=' + manual.id);
    return response.status === 200 && response.result;
  });
  assert.equal(details.attempts.length, 0);
  assert.equal(details.deliveries.length, 0);
  assert.equal(details.run.state, 'success');
  assert.ok(details.run.responseMs >= 0);
  assert.equal(details.run.attempts, 1);
  const { result: mixedUsage } = await after('usage?job=' + job.id);
  assert.equal(mixedUsage.dispatchedAttemptsInRetention, undefined, 'Legacy runs without counts must not produce a partial total');
  const mixed = (await after(path)).result;
  assert.equal(mixed.rows[0].id, manual.id);
  assert.equal(mixed.rows[1].id, 'scheduled-29');
  assert.deepEqual((await after(path + '?cursor=' + mixed.next)).result.rows.map(run => run.id),
    ['scheduled-05', 'scheduled-04', 'scheduled-03', 'scheduled-02', 'scheduled-01']);
  const older = (await after(path + '?cursor=' + first.next)).result;
  assert.deepEqual(older.rows.map(run => run.id), ['scheduled-04', 'scheduled-03', 'scheduled-02', 'scheduled-01']);
  assert.equal(older.next, null);
  assert.deepEqual((await after(path + '?source=manual')).result.rows.map(run => run.id), [manual.id]);
  assert.equal((await after('jobs/' + other.id + '/runs?run=' + manual.id)).status, 404);
});

test('mixed scheduled work stays within the per-alarm outbound budget and resumes after deferral', async t => {
  const relay = 'relay.example.com';
  const counts = [];
  let active, readiness = 0, alerts = 0, relays = 0;
  const { api } = await setup(t, {
    bindings: { CRONCOIL_PROXY_RELAY_URL: 'https://' + relay + '/forward', CRONCOIL_PROXY_RELAY_TOKEN: 'test-token' },
    onAlarm(starting) {
      if (starting) {
        assert.equal(active, undefined, 'Fixture records each alarm separately');
        active = 0;
      } else {
        counts.push(active);
        active = undefined;
      }
    },
    onOutbound() {
      assert.notEqual(active, undefined, 'Every outbound request is attributed to its alarm');
      active++;
    },
    onFetch(request) {
      const url = new URL(request.url);
      if (url.hostname === relay) {
        relays++;
        return new Response(null, { status: 204, headers: { 'x-croncoil-proxy-result': 'upstream-v1' } });
      }
      if (url.pathname === '/notify') { alerts++; return new Response(null, { status: 204 }); }
      if (url.pathname.endsWith('/start')) return new Response(null, { status: 302, headers: { location: './hop' } });
      if (url.pathname.endsWith('/hop')) return new Response(null, { status: 302, headers: { location: './done' } });
      const failed = url.pathname.includes('/error/') || (url.pathname.includes('/readiness/') && ++readiness === 1);
      return new Response(null, { status: failed ? 503 : 204 });
    },
  }, { saveWriteMode: true, allowlist: [receiver, relay] });
  const { result: target } = await api('notifications', 'POST', { name: 'Burst alerts', type: 'webhook', url: 'https://' + receiver + '/notify' });
  const at = Date.now() + 2_000;
  const jobs = [];
  for (const name of ['error', 'readiness', 'direct-a', 'direct-b', 'direct-c', 'direct-d', 'direct-e', 'proxy']) {
    const result = await api('jobs', 'POST', {
      ...configuration(name, at, { url: 'https://' + receiver + '/' + name + '/start', follow: true,
        ...(name === 'readiness' ? { wake: { readyText: null }, retries: 1, delay: 1_000, exponential: false } : {}),
        ...(name === 'proxy' ? { proxy: 'fixture' } : {}) }),
      ...(name === 'error' ? { notificationMode: 'custom', notificationIds: [target.id], events: ['failure'] } : {}),
    });
    assert.equal(result.status, 201, JSON.stringify(result.result));
    jobs.push(result.result);
  }
  await eventually(async () => alerts === 1 && readiness === 2 && active === undefined &&
    (await api('analytics')).result.success === 7);
  assert.equal((await api('jobs/' + jobs[0].id)).result.last, 'failure');
  assert.equal(relays, 1);
  assert.equal(counts.reduce((sum, calls) => sum + calls, 0), 78);
  assert.ok(counts.filter(Boolean).length > 1, 'Expected work to span multiple alarms');
  assert.ok(counts.every(calls => calls <= 45), JSON.stringify(counts));
  t.diagnostic('External requests by alarm: ' + counts.join(', '));
  const evidence = await api('jobs/' + jobs[0].id + '/runs');
  const { result: failure } = await api('jobs/' + jobs[0].id + '/runs?run=' + evidence.result.rows[0].id);
  assert.equal(failure.attempts[0].status, 503);
  assert.equal(failure.deliveries[0].name, 'Burst alerts');
  const timings = await api('jobs/' + jobs[0].id + '/runs?timings=1');
  assert.equal(timings.result.length, 1);
  assert.equal(timings.result[0].source, 'scheduled');
  assert.equal(timings.result[0].duration, failure.attempts[0].duration);
  assert.equal(timings.result[0].drift, failure.attempts[0].drift);
});

test('webhook validation rejects bad URLs and can test delivery as the owner', async t => {
  const sent = [];
  const { api } = await setup(t, { onFetch: async req => {
    sent.push(await req.json());
    return new Response(null, { status: req.url.endsWith('/bad') ? 410 : 204 });
  } });
  const create = url => api('notifications', 'POST', { name: url.split('/').at(-1), type: 'webhook', url });
  assert.equal((await create(`http://${receiver}/insecure`)).status, 400);
  assert.equal((await create('https://127.0.0.1/private')).status, 400);
  const good = (await create(`https://${receiver}/good`)).result.id;
  const bad = (await create(`https://${receiver}/bad`)).result.id;
  assert.equal((await api(`notifications/${good}/test`, 'POST', undefined, { origin: 'https://wrong.example.com' })).status, 403);
  assert.equal((await api(`notifications/${good}/test`, 'POST')).status, 200);
  const failed = await api(`notifications/${bad}/test`, 'POST');
  assert.equal(failed.status, 422);
  assert.match(failed.result.message, /HTTP 410/);
  assert.deepEqual(sent.map(({ message, event, subjectType, subjectName }) => ({ message, event, subjectType, subjectName })), [
    { message: 'CronCoil test notification', event: 'test', subjectType: 'test', subjectName: 'good' },
    { message: 'CronCoil test notification', event: 'test', subjectType: 'test', subjectName: 'bad' },
  ]);
  assert.deepEqual((await api('notifications')).result.deliveries, []);
});

test('Discord test sends suppress mentions and explain blocked destinations without exposing credentials', async t => {
  const payloads = [];
  const { api } = await setup(t, { onFetch: async request => {
    payloads.push(await request.json());
    return new Response('Provider body containing fixture-secret', { status: 403 });
  } });
  const created = await api('notifications', 'POST', {
    name: 'Discord fixture', type: 'discord', url: 'https://' + receiver + '/webhook/fixture-secret',
  });
  assert.equal(created.status, 201);
  const route = 'notifications/' + created.result.id + '/test';
  const refused = await api(route, 'POST');
  assert.equal(refused.status, 422);
  assert.match(refused.result.message, /HTTP 403/);
  assert.doesNotMatch(JSON.stringify(refused.result), /fixture-secret|Provider body/);
  assert.deepEqual(payloads, [{ content: 'CronCoil test notification', allowed_mentions: { parse: [] } }]);
  assert.equal((await putSettings(api, { ...(await api('settings')).result, allowlist: [] })).status, 200);
  const blocked = await api(route, 'POST');
  assert.equal(blocked.status, 422);
  assert.match(blocked.result.message, /approved-host policy/);
  assert.equal(payloads.length, 1);
});

test('proxy jobs use the authorized relay and still reject unapproved destinations', async t => {
  const gateway = 'relay.example.com';
  const secret = 'relay-fixture-secret';
  const got = [];
  const { api } = await setup(t, { bindings: { CRONCOIL_PROXY_RELAY_URL: `https://${gateway}/forward`,
    CRONCOIL_PROXY_RELAY_TOKEN: secret }, onFetch: async req => {
    assert.equal(req.url, `https://${gateway}/forward`);
    assert.equal(req.headers.get('authorization'), `Bearer ${secret}`);
    got.push(await req.json());
    return new Response(null, { status: 204, headers: { 'x-croncoil-proxy-result': 'upstream-v1' } });
  } }, { allowlist: [receiver, gateway] });
  const at = Date.now() + 60_000;
  assert.equal((await api('jobs', 'POST', configuration('Blocked', at, { url: 'https://other.example.com/', proxy: 'office' }))).status, 400);
  const { result: job } = await api('jobs', 'POST', configuration('Proxy job', at, { proxy: 'office' }));
  assert.equal((await api(`jobs/${job.id}`)).result.request.proxy, 'office');
  assert.equal((await api(`jobs/${job.id}/run`, 'POST')).status, 202);
  await eventually(async () => (await api(`jobs/${job.id}`)).result.last === 'success');
  assert.deepEqual(got, [{ url: `https://${receiver}/`, proxy: 'office', method: 'GET', headers: [] }]);
});

test('metadata edits preserve an outstanding scheduled retry', async t => {
  let calls = 0;
  const { api } = await setup(t, { onFetch: () => new Response(null, { status: ++calls === 1 ? 503 : 204 }) });
  const input = configuration('Before rename', Date.now() + 800, { retries: 1, delay: 1500 });
  const { result: job } = await api('jobs', 'POST', input);
  await eventually(async () => (await api('logs')).result.rows.some(row => row.outcome === 'failure'));
  const { request, ...metadata } = input;
  assert.equal((await api('jobs/' + job.id, 'PUT', { ...metadata, revision: job.revision, name: 'Renamed' })).status, 200);
  assert.equal((await api('jobs/' + job.id, 'PUT', { ...metadata, revision: job.revision, name: 'Stale name' })).status, 409);
  await eventually(async () => (await api('logs')).result.rows.some(row => row.outcome === 'success'), 3500);
  assert.equal(calls, 2);
  assert.equal((await api('jobs/' + job.id)).result.state, 'completed');
});

test('a metadata edit preserves the result of an in-flight occurrence', async t => {
  let release;
  const held = new Promise(resolve => { release = resolve; });
  let started = false;
  const { api } = await setup(t, { onFetch: async () => {
    started = true;
    await held;
    return new Response(null, { status: 204 });
  } });
  const input = configuration('In flight', Date.now() + 800);
  const { result: job } = await api('jobs', 'POST', input);
  try {
    await eventually(() => started);
    const { request, ...metadata } = input;
    assert.equal((await api('jobs/' + job.id, 'PUT', { ...metadata, revision: job.revision, name: 'Renamed in flight' })).status, 200);
  } finally { release(); }
  const final = await eventually(async () => {
    const { result } = await api('jobs/' + job.id);
    return result.state !== 'active' && result;
  });
  assert.equal(final.state, 'completed');
  assert.equal(final.last, 'success');
});

test('lowering the minimum restores an enabled interval schedule', async t => {
  const { api, settings } = await setup(t);
  const schedule = { timezone: zone, kind: { type: 'interval', minutes: 1 }, start: Date.now() + 800 };
  const { result: job } = await api('jobs', 'POST', { ...configuration('Interval', 0), schedule });
  await putSettings(api, { ...settings, minInterval: 2 });
  const readJob = async () => (await api('jobs/' + job.id)).result;
  const blocked = await eventually(async () => { const job = await readJob(); return job.next === null && job; });
  await putSettings(api, settings);
  const restored = await readJob();
  assert.ok(restored.next > Date.now());
  assert.equal(blocked.state, 'blocked');
  assert.equal(restored.state, 'active');
});

test('a retry that expires while waiting still finalizes its failed run', async t => {
  const persist = await mkdtemp(resolve('.wrangler', 'retry-expiry-'));
  let requests = 0;
  let alerts = 0;
  const onFetch = req => {
    if (new URL(req.url).pathname === '/notify') { alerts++; return new Response(null, { status: 204 }); }
    requests++;
    return new Response(null, { status: 503 });
  };
  let mf = await runtime({ persist, onFetch });
  t.after(() => mf?.dispose());
  let api = sessionClient(mf);
  assert.equal((await api('login', 'POST', { token: owner })).status, 200);
  const settings = { ...(await api('settings')).result, saveWriteMode: false, allowlist: [receiver] };
  assert.equal((await putSettings(api, settings)).status, 200);
  const { result: target } = await api('notifications', 'POST', { type: 'webhook', name: 'Failures', url: 'https://' + receiver + '/notify' });
  const at = Date.now() + 800;
  const input = configuration('Retry cutoff', at, { retries: 1, delay: 30_000 });
  input.schedule.end = at + 120_000;
  const { result: job } = await api('jobs', 'POST', { ...input, notificationIds: [target.id], events: ['failure'] });
  await eventually(async () => (await api('logs')).result.rows.some(row => row.outcome === 'failure'));
  await mf.dispose();
  mf = undefined;
  // Present the waiting retry as already past its schedule end instead of sleeping until a short window closes.
  const db = await openDatabase(persist);
  try {
    const now = Date.now();
    const stored = JSON.parse(db.prepare('SELECT config FROM jobs WHERE id = ?').get(job.id).config);
    stored.schedule.end = now - 1;
    db.prepare('UPDATE jobs SET config = ? WHERE id = ?').run(JSON.stringify(stored), job.id);
    db.prepare(`UPDATE pending SET due = ? WHERE run_id IN (SELECT id FROM runs WHERE job_id = ? AND finished IS NULL)`)
      .run(now - 1, job.id);
  } finally { db.close(); }
  mf = await runtime({ persist, onFetch });
  api = sessionClient(mf);
  assert.equal((await api('login', 'POST', { token: owner })).status, 200);
  // Re-arm the persisted alarm from the rewritten due time.
  assert.equal((await putSettings(api, (await api('settings')).result)).status, 200);
  const final = await eventually(async () => {
    const { result } = await api('jobs/' + job.id);
    return result.state !== 'active' && result;
  });
  assert.equal(final.last, 'failure');
  assert.equal(final.failures, 1);
  assert.equal((await api('analytics?job=' + job.id)).result.failures, 1);
  await eventually(() => alerts === 1);
  assert.equal(requests, 1);
});

test('the alarm starts newly due work while an earlier request is outstanding', async t => {
  let release;
  const held = new Promise(resolve => { release = resolve; });
  let slowStarted = false;
  let fastStarted = false;
  const { api } = await setup(t, { onFetch: async req => {
    if (new URL(req.url).pathname === '/slow') { slowStarted = true; await held; }
    else fastStarted = true;
    return new Response(null, { status: 204 });
  } }, { concurrency: 2 });
  try {
    const at = Date.now() + 60_000;
    const { result: slow } = await api('jobs', 'POST', configuration('Slow', at, { url: 'https://' + receiver + '/slow' }));
    const { result: fast } = await api('jobs', 'POST', configuration('Fast', at));
    await api('jobs/' + slow.id + '/run', 'POST');
    await eventually(() => slowStarted);
    assert.equal((await api('jobs/' + fast.id + '/run', 'POST')).status, 202);
    await eventually(() => fastStarted, 2000);
  } finally { release(); }
});

test('temporary DNS failures retry', async t => {
  let queries = 0;
  const { api } = await setup(t, {
    onDns: () => {
      queries++;
      if (queries === 1) return Response.json({ Status: 2 });
      if (queries === 2) return new Response(null, { status: 503 });
    },
    onFetch: () => new Response(null, { status: 204 }),
  });
  const { result: job } = await api('jobs', 'POST', configuration('DNS recovery', Date.now() + 60_000, { retries: 2, delay: 1000 }));
  await api('jobs/' + job.id + '/run', 'POST');
  const rows = await eventually(async () => {
    const { result } = await api('logs');
    return result.rows.some(row => row.outcome === 'success') && result.rows;
  }, 5000);
  assert.deepEqual(rows.map(row => row.outcome), ['success', 'failure', 'failure']);
});

test('redirected responses omit previews while still checking assertions', async t => {
  const { api } = await setup(t, {
    onFetch: req => new URL(req.url).pathname === '/' ?
      new Response(null, { status: 302, headers: { location: '/final' } }) : new Response('final response'),
  });
  const { result: job } = await api('jobs', 'POST', configuration('Redirect', Date.now() + 60_000,
    { preview: true, follow: true, assertions: [{ type: 'contains', text: 'final response' }] }));
  await api('jobs/' + job.id + '/run', 'POST');
  const rows = await eventually(async () => {
    const { result } = await api('logs');
    return result.rows.every(row => row.outcome !== 'running') && result.rows.length && result.rows;
  });
  assert.equal(rows[0].outcome, 'success');
  assert.equal(rows[0].preview, null);
});

test('login rate-limit state affects only the client it belongs to', async t => {
  const persist = await mkdtemp(resolve('.wrangler', 'login-state-'));
  let mf = await runtime({ persist });
  t.after(() => mf?.dispose());
  await sessionClient(mf)('settings');
  await mf.dispose();
  const db = await openDatabase(persist);
  const address = '192.0.2.1';
  const client = createHash('sha256').update('croncoil-login:' + owner + ':' + address).digest('base64');
  // Use the next minute so a restart cannot cross a minute boundary and expire the fixture.
  const minute = Math.floor(Date.now() / 60_000) + 1;
  try {
    db.prepare('INSERT INTO login_failures VALUES (?, ?, 12)').run(client, minute);
    db.prepare('INSERT INTO login_failures VALUES (?, ?, 12)').run('old-fixture', minute - 2);
  } finally { db.close(); }
  mf = await runtime({ persist });
  const attempt = address => sessionClient(mf)('login', 'POST', { token: owner }, { 'cf-connecting-ip': address });
  assert.equal((await attempt(address)).status, 429);
  assert.equal((await attempt('192.0.2.2')).status, 200);
  await mf.dispose();
  mf = undefined;
  const checked = await openDatabase(persist);
  try { assert.equal(checked.prepare("SELECT COUNT(*) AS count FROM login_failures WHERE client = 'old-fixture'").get().count, 0); }
  finally { checked.close(); }
});

test('retention expires attempts and unlogged runs even with no enabled jobs', async t => {
  const persist = await mkdtemp(resolve('.wrangler', 'idle-retention-'));
  let mf = await runtime({ persist, onFetch: () => new Response(null, { status: 204 }) });
  t.after(() => mf?.dispose());
  const api = sessionClient(mf);
  await api('login', 'POST', { token: owner });
  await putSettings(api, { ...(await api('settings')).result, retention: 1, saveWriteMode: false, allowlist: [receiver] });
  const { result: job } = await api('jobs', 'POST', { ...configuration('Paused', Date.now() + 60_000), enabled: false });
  await api('jobs/' + job.id + '/run', 'POST');
  await eventually(async () => (await api('logs')).result.rows.some(row => row.outcome === 'success'));
  await mf.dispose();
  const db = await openDatabase(persist);
  const finished = Date.now() - 86_400_000 + 1900;
  const childlessFinished = finished + 220;
  try {
    db.prepare('UPDATE runs SET finished = ?').run(finished);
    db.prepare('UPDATE attempts SET finished = ?').run(finished);
    db.prepare("INSERT INTO runs (id, job_id, job_name, revision, source, scheduled, state, finished) VALUES (?, ?, ?, ?, 'scheduled', ?, 'success', ?)")
      .run('childless', job.id, job.name, job.revision, childlessFinished - 200, childlessFinished);
    db.exec("UPDATE settings SET value = '0' WHERE key = 'cleanupAt'");
  } finally { db.close(); }
  mf = await runtime({ persist });
  const after = sessionClient(mf);
  await after('login', 'POST', { token: owner });
  await after('session');
  await new Promise(resolve => setTimeout(resolve, Math.max(0, childlessFinished + 86_400_000 + 650 - Date.now())));
  await mf.dispose();
  mf = undefined;
  const checked = await openDatabase(persist);
  try {
    assert.equal(checked.prepare('SELECT COUNT(*) AS count FROM attempts').get().count, 0);
    assert.equal(checked.prepare('SELECT COUNT(*) AS count FROM runs').get().count, 0);
  }
  finally { checked.close(); }
});

test('first login diagnoses missing or malformed deploy secrets without issuing a session', async () => {
  for (const [options, name] of [
    [{ token: null }, 'CRONCOIL_OWNER_TOKEN'],
    [{ token: 'example-token' }, 'CRONCOIL_OWNER_TOKEN'],
    [{ encryptionKey: null }, 'CRONCOIL_ENCRYPTION_KEY'],
    [{ encryptionKey: '%%%' }, 'CRONCOIL_ENCRYPTION_KEY'],
    [{ encryptionKey: 'YQ==' }, 'CRONCOIL_ENCRYPTION_KEY'],
  ]) {
    const mf = await runtime(options);
    try {
      const res = await sessionClient(mf)('login', 'POST', { token: owner });
      assert.equal(res.status, 503);
      assert.equal(res.result.code, 'setup');
      assert.ok(res.result.message.includes(name));
      assert.equal(res.setCookie, null);
    } finally {
      await mf.dispose();
    }
  }
});

test('owner authentication, same-origin CSRF, revocation and Kolkata schedule preview', async t => {
  const mf = await runtime();
  t.after(() => mf.dispose());
  const api = sessionClient(mf);
  assert.equal((await api('jobs')).status, 401);
  assert.equal((await api('login', 'POST', { token: owner + 'x' })).status, 401);
  assert.equal((await api('login', 'POST', { token: owner }, { origin: 'https://foreign.example.com' })).status, 403);
  const login = await api('login', 'POST', { token: owner });
  assert.equal(login.status, 200, JSON.stringify(login.result));
  assert.match(login.setCookie, /Secure; HttpOnly; SameSite=Strict/);
  assert.equal((await api('settings')).result.timezone, zone);
  assert.equal((await api('preview', 'POST', {}, { 'x-csrf-token': 'invalid' })).status, 403);
  const preview = await api('preview', 'POST', { timezone: zone, kind: { type: 'cron', expression: '0 9 * * *' } });
  assert.equal(preview.status, 200);
  assert.equal(preview.result.next.length, 5);
  assert.equal(new Date(preview.result.next[0]).toISOString().slice(11, 16), '03:30');
  assert.equal((await api('preview', 'POST', { timezone: zone, kind: { type: 'cron', expression: '* * * * * *' } })).status, 400);
  assert.equal((await api('sessions', 'DELETE')).status, 200);
  assert.equal((await api('jobs')).status, 401);
});

test('durable alarms execute simultaneous jobs, persist attempts, and stop paused or deleted jobs', async t => {
  const calls = [];
  const persist = await mkdtemp(resolve('.wrangler', 'test-storage-'));
  let mf = await runtime({ persist, onFetch: req => {
    calls.push(new URL(req.url).pathname);
    return Response.json({ ok: true });
  } });
  t.after(() => mf.dispose());
  const api = sessionClient(mf);
  const apiCookie = await api('login', 'POST', { token: owner });
  const settings = (await api('settings')).result;
  assert.equal((await putSettings(api, { ...settings, saveWriteMode: false, allowlist: [receiver] })).status, 200);
  const at = Date.now() + 4000;
  const first = await api('jobs', 'POST', configuration('first', at, {
    url: 'https://' + receiver + '/first', preview: true, assertions: [{ type: 'equals', pointer: '/ok', value: true }],
  }));
  assert.equal(first.status, 201, JSON.stringify(first.result));
  const second = await api('jobs', 'POST', configuration('second', at, { url: 'https://' + receiver + '/second' }));
  const paused = await api('jobs', 'POST', configuration('paused', at, { url: 'https://' + receiver + '/paused' }));
  const removed = await api('jobs', 'POST', configuration('removed', at, { url: 'https://' + receiver + '/removed' }));
  assert.equal((await api('jobs/' + paused.result.id + '/pause', 'POST')).status, 200);
  assert.equal((await api('jobs/' + removed.result.id, 'DELETE')).status, 200);
  assert.equal((await api('jobs/' + removed.result.id)).status, 404);
  // Let the alarm fire without dashboard traffic.
  await eventually(() => calls.length === 2);
  const logs = await eventually(async () => {
    const { result } = await api('logs');
    return result.rows.filter(row => row.outcome === 'success').length === 2 && result.rows;
  });
  assert.deepEqual(calls.sort(), ['/first', '/second']);
  assert.equal(logs.find(row => row.job_id === first.result.id).preview, '{"ok":true}');
  assert.equal((await api('jobs/' + second.result.id)).result.state, 'completed');
  assert.equal((await api('jobs/' + paused.result.id)).result.state, 'paused');
  const pausedJob = (await api('jobs/' + paused.result.id)).result;
  const future = { ...pausedJob, enabled: false, schedule: { timezone: zone, kind: { type: 'once', at: Date.now() + 60000 } } };
  delete future.request;
  assert.equal((await api('jobs/' + paused.result.id, 'PUT', { ...future, revision: paused.result.revision })).status, 409);
  assert.equal((await api('jobs/' + paused.result.id, 'PUT', future)).status, 200);
  assert.equal((await api('jobs/' + paused.result.id + '/resume', 'POST')).result.state, 'active');
  assert.equal((await api('jobs/' + paused.result.id + '/pause', 'POST')).status, 200);
  await mf.dispose();
  // Present a previously completed slot to the alarm again.
  const db = await openDatabase(persist);
  try { db.prepare('UPDATE jobs SET next = ? WHERE id = ?').run(at, first.result.id); }
  finally { db.close(); }
  mf = await runtime({ persist, token: owner + 'x', onFetch: req => {
    calls.push(new URL(req.url).pathname);
    return new Response(null, { status: 204 });
  } });
  const restarted = sessionClient(mf);
  assert.equal((await restarted('session', 'GET', undefined, { cookie: apiCookie.cookie })).status, 401);
  assert.equal((await restarted('login', 'POST', { token: owner + 'x' })).status, 200);
  assert.equal((await restarted('session')).status, 200);
  await eventually(async () => (await restarted('jobs/' + first.result.id)).result.next === null);
  assert.equal((await restarted('logs')).result.rows.length, 2);
  assert.equal(calls.length, 2);
});

test('resuming a one-time job during its scheduled request leaves the active run intact', async t => {
  const { promise, resolve: finish } = Promise.withResolvers();
  const mf = await runtime({ onFetch: async () => {
    await promise;
    return new Response(null, { status: 204 });
  } });
  t.after(async () => { finish(); await mf.dispose(); });
  const api = sessionClient(mf);
  await api('login', 'POST', { token: owner });
  await putSettings(api, { ...(await api('settings')).result, saveWriteMode: false, allowlist: [receiver] });
  const created = await api('jobs', 'POST', configuration('One-time job', Date.now() + 1500));
  assert.equal(created.status, 201);
  const { id, revision } = created.result;
  await eventually(async () => (await api('logs?job=' + id)).result.rows.some(row => row.outcome === 'running'));
  const resumed = await api('jobs/' + id + '/resume', 'POST');
  assert.equal(resumed.status, 200);
  assert.equal(resumed.result.revision, revision);
  finish();
  await eventually(async () => (await api('jobs/' + id)).result.state === 'completed');
  assert.equal((await api('logs?job=' + id)).result.rows.length, 1);
});

test('replacing the Worker bundle preserves jobs, execution history, and encrypted request credentials', async t => {
  const root = await mkdtemp(resolve('.wrangler', 'upgrade-test-'));
  const persist = resolve(root, 'storage');
  const bundle = resolve(root, 'next-bundle');
  const token = 'upgrade-credential-fixture';
  const auth = [];
  const onFetch = req => {
    auth.push(req.headers.get('authorization'));
    return new Response(null, { status: 204 });
  };
  let mf;
  t.after(async () => {
    await mf?.dispose();
    await rm(root, { recursive: true, force: true });
  });
  mf = await runtime({ persist, onFetch });
  const api = sessionClient(mf);
  assert.equal((await api('login', 'POST', { token: owner })).status, 200);
  assert.equal((await putSettings(api, { ...(await api('settings')).result, saveWriteMode: false, allowlist: [receiver] })).status, 200);
  const job = await api('jobs', 'POST', configuration('Authenticated job', Date.now() + 60_000, { auth: { type: 'bearer', token } }));
  assert.equal(job.status, 201);
  const path = `jobs/${job.result.id}`;
  const logsPath = `logs?job=${job.result.id}`;
  assert.equal((await api(`${path}/run`, 'POST')).status, 202);
  await eventually(async () => (await api(logsPath)).result.rows.some(row => row.outcome === 'success'));
  const originalLogs = (await api(logsPath)).result.rows;
  await mf.dispose();

  await cp(workerBundle, bundle, { recursive: true });
  await appendFile(resolve(bundle, 'index.js'), '\n// A new bundle with the same Scheduler class and schema.\n');
  mf = await runtime({ persist, onFetch, bundle, bindings: { CRONCOIL_INSTALL_ID: 'fixture-install', CRONCOIL_RELEASE: '0.2.0' } });
  const upgraded = sessionClient(mf);
  assert.equal((await upgraded('login', 'POST', { token: owner })).status, 200);
  const restored = (await upgraded(path)).result;
  assert.equal(restored.id, job.result.id);
  assert.equal(restored.request.hasAuth, true);
  assert.equal(JSON.stringify(restored).includes(token), false);
  assert.deepEqual((await upgraded(logsPath)).result.rows, originalLogs);
  assert.equal((await upgraded(`${path}/run`, 'POST')).status, 202);
  await eventually(async () => (await upgraded(logsPath)).result.rows.filter(row => row.outcome === 'success').length === 2);
  assert.deepEqual(auth, [`Bearer ${token}`, `Bearer ${token}`]);
});

test('runtime blocks private DNS and redirects, redacts credentials, and retries with one idempotency key', async t => {
  const calls = [];
  const mf = await runtime({ onFetch: async req => {
    const path = new URL(req.url).pathname;
    calls.push({ path, key: req.headers.get('idempotency-key'), auth: req.headers.get('authorization') });
    if (path === '/redirect') return new Response(null, { status: 302, headers: { location: 'https://blocked.example.com/' } });
    return calls.filter(call => call.path === '/retry').length === 1 ? new Response('failure', { status: 502 }) : Response.json({ ok: true });
  } });
  t.after(() => mf.dispose());
  const api = sessionClient(mf);
  await api('login', 'POST', { token: owner });
  await putSettings(api, { ...(await api('settings')).result, saveWriteMode: false, allowlist: [receiver, 'blocked.example.com'] });
  const at = Date.now() + 60000;
  assert.equal((await api('jobs', 'POST', configuration('private literal', at, { url: 'https://127.0.0.1/' }))).status, 400);
  const blocked = (await api('jobs', 'POST', configuration('private DNS', at, { url: 'https://blocked.example.com/' }))).result;
  const redirected = (await api('jobs', 'POST', configuration('redirect', at, { url: 'https://' + receiver + '/redirect', follow: true }))).result;
  const token = 'never-return-this-test-token';
  const retry = (await api('jobs', 'POST', configuration('retry', at, {
    url: 'https://' + receiver + '/retry?secret=hidden', retries: 1, delay: 1000,
    idempotency: true, auth: { type: 'bearer', token }, preview: true,
  }))).result;
  assert.doesNotMatch(JSON.stringify((await api('jobs/' + retry.id)).result), /never-return-this-test-token|secret=hidden/);
  for (const job of [blocked, redirected, retry]) assert.equal((await api('jobs/' + job.id + '/run', 'POST')).status, 202);
  const rows = await eventually(async () => {
    const log = (await api('logs')).result.rows;
    return log.length === 4 && log.every(row => row.finished) && log;
  });
  assert.match(rows.find(row => row.job_id === blocked.id).error, /blocked address/);
  assert.match(rows.find(row => row.job_id === redirected.id).error, /Cross-origin/);
  assert.equal(rows.find(row => row.job_id === retry.id && row.attempt === 2).outcome, 'success');
  assert.equal(rows.find(row => row.job_id === retry.id && row.attempt === 2).preview, null);
  const retries = calls.filter(call => call.path === '/retry');
  assert.equal(retries.length, 2);
  assert.equal(retries[0].key, retries[1].key);
  assert.equal(retries[0].auth, 'Bearer ' + token);
});

test('migrates an expired claim with encrypted credentials, resumes its retry and prunes history', async t => {
  const persist = await mkdtemp(resolve('.wrangler', 'recovery-storage-'));
  let mf = await runtime({ persist });
  t.after(() => mf?.dispose());
  const api = sessionClient(mf);
  await api('login', 'POST', { token: owner });
  await putSettings(api, { ...(await api('settings')).result, saveWriteMode: false, allowlist: [receiver] });
  const at = Date.now() + 60000;
  const secret = 'migration-test-credential';
  const input = configuration('interrupted', at, { retries: 1, delay: 1000, auth: { type: 'bearer', token: secret } });
  const { result: created } = await api('jobs', 'POST', input);
  const { request, ...metadata } = input;
  const { result: job } = await api('jobs/' + created.id, 'PUT', { ...metadata, revision: created.revision, name: 'Legacy revision two' });
  assert.equal(job.revision, 2);
  await mf.dispose();

  // Recreate the preceding schema and the persisted state expected just after a crash.
  const db = await openDatabase(persist);
  try {
    db.exec(`DROP TABLE status_incidents; DROP TABLE status_pages; DROP INDEX IF EXISTS status_runs_source;
      DROP INDEX runs_job_source_finished; DROP INDEX runs_manual_scheduled; ALTER TABLE runs DROP COLUMN response_ms;
      ALTER TABLE runs DROP COLUMN reason; ALTER TABLE runs DROP COLUMN attempts; ALTER TABLE runs DROP COLUMN readiness;
      DROP TABLE job_monitors`);
    db.exec('DROP INDEX deliveries_run');
    db.exec('ALTER TABLE jobs DROP COLUMN execution_revision');
    db.exec('DROP TABLE login_failures');
    db.exec('ALTER TABLE attempts DROP COLUMN method; DROP TABLE incidents; DROP TABLE maintenance; DROP TABLE heartbeats');
    db.prepare('DELETE FROM migrations WHERE version >= 9').run();
    const recent = Date.now() - 60000;
    const old = Date.now() - 9 * 86400000;
    db.prepare('INSERT INTO runs (id, job_id, job_name, revision, source, scheduled, state, finished) VALUES (?, ?, ?, ?, ?, ?, ?, ?)').run('old-run', job.id, job.name, 1, 'manual', old, 'success', old);
    db.prepare(`INSERT INTO attempts (id, run_id, job_id, job_name, source, scheduled, started, finished, drift, attempt, outcome)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, 0, 1, ?)`).run('old-attempt', 'old-run', job.id, job.name, 'manual', old, old, old, 'success');
    db.prepare('INSERT INTO runs (id, job_id, job_name, revision, source, scheduled, state, finished) VALUES (?, ?, ?, ?, ?, ?, ?, NULL)').run('stale-run', job.id, job.name, job.revision, 'manual', recent, 'queued');
    db.prepare('INSERT INTO pending (run_id, due, attempt, lease, lease_until) VALUES (?, ?, ?, ?, ?)')
      .run('stale-run', recent, 1, 'stale-lease', recent + 45000);
    db.prepare(`INSERT INTO attempts (id, run_id, job_id, job_name, source, scheduled, started, drift, attempt, outcome)
      VALUES (?, ?, ?, ?, ?, ?, ?, 0, 1, ?)`).run('stale-attempt', 'stale-run', job.id, job.name, 'manual', recent, recent, 'running');
    db.prepare("UPDATE settings SET value = '0' WHERE key = 'cleanupAt'").run();
  } finally { db.close(); }
  const credentials = [];
  mf = await runtime({ persist, onFetch: req => {
    credentials.push(req.headers.get('authorization'));
    return new Response(null, { status: 204 });
  } });
  const after = sessionClient(mf);
  await after('login', 'POST', { token: owner });
  assert.equal((await after('session')).status, 200);
  const rows = await eventually(async () => {
    const log = (await after('logs')).result.rows;
    return log.some(item => item.outcome === 'success' && item.run_id === 'stale-run') && log;
  });
  assert.deepEqual(rows.map(row => row.outcome), ['success', 'interrupted']);
  assert.equal(rows[1].error, 'Execution interrupted. Delivery is unknown.');
  assert.deepEqual((await after('logs?method=unknown')).result.rows.map(row => row.outcome), ['interrupted']);
  assert.deepEqual(credentials, ['Bearer ' + secret]);
  await mf.dispose();
  mf = undefined;

  const migrated = await openDatabase(persist);
  try {
    const plan = migrated.prepare(`EXPLAIN QUERY PLAN SELECT id FROM runs r WHERE finished < ?
      AND NOT EXISTS (SELECT 1 FROM deliveries d WHERE d.run_id = r.id) LIMIT 100`).all(Date.now());
    assert.ok(plan.some(row => row.detail.includes('deliveries_run')), 'Retention uses the delivery lookup index after restart');
  } finally { migrated.close(); }
});

test('timeouts, webhook delivery, recovery events and daily attempt budgets', async t => {
  const notifications = [];
  let succeed = false;
  const mf = await runtime({ onFetch: async req => {
    if (new URL(req.url).pathname === '/notify') {
      notifications.push((await req.json()).message);
      return new Response(null, { status: 204 });
    }
    if (!succeed) {
      await new Promise(done => setTimeout(done, 550));
      return new Response('slow');
    }
    return new Response(null, { status: 204 });
  } });
  t.after(() => mf.dispose());
  const api = sessionClient(mf);
  await api('login', 'POST', { token: owner });
  const preferences = { ...(await api('settings')).result, saveWriteMode: false, allowlist: [receiver], dailyAttempts: 2 };
  await putSettings(api, preferences);
  const target = (await api('notifications', 'POST', { type: 'webhook', name: 'Test webhook', url: 'https://' + receiver + '/notify' })).result;
  const job = (await api('jobs', 'POST', { ...configuration('timeout fixture', Date.now() + 60000, { timeout: 150 }),
    notificationIds: [target.id], events: ['failure', 'recovery'] })).result;
  assert.equal((await api('jobs/' + job.id + '/run', 'POST')).status, 202);
  await eventually(async () => {
    const deliveries = (await api('notifications')).result.deliveries;
    return deliveries.some(delivery => delivery.event === 'failure' && delivery.finished);
  });
  assert.equal((await api('logs')).result.rows[0].error, 'Request timed out');
  succeed = true;
  assert.equal((await api('jobs/' + job.id + '/run', 'POST')).status, 202);
  await eventually(async () => {
    const deliveries = (await api('notifications')).result.deliveries;
    return deliveries.some(delivery => delivery.event === 'recovery' && delivery.finished);
  });
  assert.deepEqual(notifications, ['timeout fixture failed', 'timeout fixture recovered']);
  assert.equal(Object.hasOwn((await api('analytics')).result, 'usage'), false);
  assert.equal((await api('jobs/' + job.id + '/run', 'POST')).status, 202);
  assert.equal((await api('jobs/' + job.id + '/run', 'POST')).status, 409);
  assert.equal((await api('logs')).result.rows.length, 2);
});

test('Wake & Verify retries loading responses and records time to readiness', async t => {
  let checks = 0;
  const marker = 'application-readiness-fixture';
  const mf = await runtime({ onFetch: req => {
    assert.equal(req.method, 'GET');
    switch (new URL(req.url).pathname) {
      case '/health': return new Response(null, { status: 204 });
      case '/missing': return new Response('Missing', { status: 404 });
      default:
        checks++;
        if (checks === 1) return new Response('<h1>Starting</h1>');
        if (checks === 2) return new Response('Unavailable', { status: 503 });
        return new Response('<h1>' + marker + '</h1>');
    }
  } });
  t.after(() => mf.dispose());
  const api = sessionClient(mf);
  await api('login', 'POST', { token: owner });
  await putSettings(api, { ...(await api('settings')).result, saveWriteMode: false, allowlist: [receiver] });
  const at = Date.now() + 60000;
  const wake = { readyText: marker };
  assert.equal((await api('jobs', 'POST', configuration('Invalid method', at, { method: 'POST', wake }))).status, 400);
  assert.equal((await api('jobs', 'POST', configuration('Missing marker', at, { wake: { readyText: '' } }))).status, 400);
  const loading = (await api('jobs', 'POST', configuration('Cold app', at, { wake, retries: 2, delay: 1000 }))).result;
  const health = (await api('jobs', 'POST', configuration('Ready API', at, {
    url: 'https://' + receiver + '/health', wake: { readyText: null },
  }))).result;
  const missing = (await api('jobs', 'POST', configuration('Wrong endpoint', at, {
    url: 'https://' + receiver + '/missing', wake: { readyText: null },
  }))).result;
  const stored = (await api('jobs/' + loading.id)).result;
  assert.equal(stored.request.wakeCheck, 'text');
  assert.equal(stored.request.timeout, 20000);
  assert.doesNotMatch(JSON.stringify(stored), new RegExp(marker));
  const reveal = 'jobs/' + loading.id + '/ready-text';
  assert.equal((await sessionClient(mf)(reveal, 'POST')).status, 401);
  assert.equal((await api(reveal, 'POST', undefined, { 'x-csrf-token': 'invalid' })).status, 403);
  assert.deepEqual((await api(reveal, 'POST')).result, { readyText: marker });
  assert.equal((await api('jobs/' + health.id + '/ready-text', 'POST')).status, 404);
  for (const job of [loading, health, missing]) assert.equal((await api('jobs/' + job.id + '/run', 'POST')).status, 202);
  const rows = await eventually(async () => {
    const { rows } = (await api('logs')).result;
    return rows.length === 5 && rows.every(item => item.finished) && rows;
  });
  assert.deepEqual(rows.filter(item => item.job_id === loading.id).map(item => [item.status, item.readiness]),
    [[200, 'ready'], [503, 'retrying'], [200, 'retrying']]);
  assert.ok(rows.find(item => item.job_id === loading.id && item.readiness === 'ready').ready_elapsed >= 2000);
  assert.equal(rows.find(item => item.job_id === health.id).readiness, 'ready');
  assert.equal(rows.find(item => item.job_id === missing.id).readiness, 'not_ready');
  assert.equal(checks, 3);
});

test('Telegram sends to the regular chat, a saved topic, then the regular chat again', async t => {
  const messages = [];
  const token = '123456:fixture-notification-token';
  const chat = '-1001234567890';
  const mf = await runtime({ onFetch: async req => {
    const url = new URL(req.url);
    if (url.hostname !== 'api.telegram.org') return new Response('Failure fixture', { status: 500 });
    assert.equal(url.pathname, '/bot' + token + '/sendMessage');
    messages.push(await req.json());
    return Response.json({ ok: true });
  } });
  t.after(() => mf.dispose());
  const api = sessionClient(mf);
  await api('login', 'POST', { token: owner });
  await putSettings(api, { ...(await api('settings')).result, saveWriteMode: false, allowlist: [receiver, 'api.telegram.org'] });
  const saved = await api('notifications', 'POST', { type: 'telegram', name: 'Telegram alerts', token, chat });
  assert.equal(saved.status, 201);
  const { id } = saved.result;
  assert.equal(saved.result.topicId, null);
  const schedule = { ...configuration('Telegram probe', Date.now() + 60000), notificationIds: [id], events: ['failure'] };
  const job = (await api('jobs', 'POST', schedule)).result;
  async function deliver(expectedCount) {
    assert.equal((await api('jobs/' + job.id + '/run', 'POST')).status, 202);
    await eventually(async () => (await api('notifications')).result.deliveries.filter(item => item.finished && !item.error).length === expectedCount);
  }
  await deliver(1);
  assert.equal((await api('notifications/' + id, 'PUT', { topicId: 0 })).status, 400);
  assert.equal((await api('notifications/' + id, 'PUT', { topicId: 42 })).result.topicId, 42);
  const targets = (await api('notifications')).result.targets;
  assert.deepEqual(targets, [{ id, type: 'telegram', name: 'Telegram alerts', topicId: 42 }]);
  await deliver(2);
  assert.equal((await api('notifications/' + id, 'PUT', { topicId: null })).result.topicId, null);
  await deliver(3);
  assert.deepEqual(messages.map(message => message.chat_id), [chat, chat, chat]);
  assert.deepEqual(messages.map(message => message.message_thread_id), [undefined, 42, undefined]);
  assert.equal('message_thread_id' in messages[0], false);
  assert.equal('message_thread_id' in messages[2], false);
});

test('random intervals persist each sampled slot and draw again after a scheduled readiness check', async t => {
  const persist = await mkdtemp(resolve('.wrangler', 'random-storage-'));
  let mf = await runtime({ persist, onFetch: () => new Response('App is ready') });
  t.after(() => mf.dispose());
  const api = sessionClient(mf);
  await api('login', 'POST', { token: owner });
  await putSettings(api, { ...(await api('settings')).result, saveWriteMode: false, allowlist: [receiver] });
  const schedule = { timezone: zone, start: null, end: null, kind: { type: 'random', minMinutes: 7, maxMinutes: 10 } };
  assert.equal((await api('preview', 'POST', { ...schedule, kind: { ...schedule.kind, maxMinutes: 6 } })).status, 400);
  const shortWindow = { ...schedule, end: Date.now() + 60_000 };
  const tooShort = await api('preview', 'POST', shortWindow);
  assert.equal(tooShort.status, 200);
  assert.deepEqual(tooShort.result.next, []);
  assert.equal((await api('jobs', 'POST', { name: 'Too short', schedule: shortWindow,
    request: { url: 'https://' + receiver } })).status, 409);
  assert.equal(tooShort.result.randomWindowClosed, true);
  const openWindow = await api('preview', 'POST', { ...schedule, end: Date.now() + 8 * 60_000 });
  assert.equal(openWindow.status, 200);
  assert.deepEqual(openWindow.result.next, [], 'Do not sample a random slot for a draft');
  assert.equal(openWindow.result.randomWindowClosed, undefined);
  const start = Date.now();
  const created = await api('jobs', 'POST', { name: 'Random check', schedule, request: {
    url: 'https://' + receiver, wake: { readyText: 'App is ready' },
  } });
  assert.equal(created.status, 201);
  const { id, next } = created.result;
  assert.ok(next >= start + 420000 && next <= Date.now() + 600000);
  const detail = (await api('jobs/' + id)).result;
  assert.equal(detail.request.wakeCheck, 'text');
  assert.deepEqual((await api('preview', 'POST', { ...schedule, job: id })).result.next, [next]);
  const updated = await api('jobs/' + id, 'PUT', { ...detail, name: 'Updated random check', request: undefined });
  assert.equal(updated.result.next, next);
  assert.equal((await api('jobs/' + id + '/resume', 'POST')).result.next, next);
  assert.equal((await api('jobs/' + id + '/run', 'POST')).status, 202);
  await eventually(async () => (await api('logs?job=' + id)).result.rows.some(row => row.readiness === 'ready'));
  assert.equal((await api('jobs/' + id)).result.next, next);
  await mf.dispose();

  // Move the persisted due time forward to exercise a real alarm without waiting seven minutes.
  const db = await openDatabase(persist);
  const due = Date.now() - 100;
  try { db.prepare('UPDATE jobs SET next = ? WHERE id = ?').run(due, id); }
  finally { db.close(); }
  mf = await runtime({ persist, onFetch: () => new Response('App is ready') });
  const restarted = sessionClient(mf);
  await restarted('login', 'POST', { token: owner });
  await restarted('session');
  const attempt = await eventually(async () => (await restarted('logs?job=' + id)).result.rows
    .find(row => row.source === 'scheduled' && row.readiness === 'ready'));
  const following = (await restarted('jobs/' + id)).result.next;
  assert.equal(attempt.scheduled, due);
  assert.ok([7, 8, 9, 10].includes((following - attempt.finished) / 60000));
});

test('jobs use default notifications, override them, or turn delivery off', async t => {
  const deliveries = [];
  const mf = await runtime({ onFetch: async req => {
    const path = new URL(req.url).pathname;
    if (req.method === 'POST') {
      deliveries.push({ path, message: (await req.json()).message });
      return new Response(null, { status: 204 });
    }
    return new Response('Failure fixture', { status: 500 });
  } });
  t.after(() => mf.dispose());
  const api = sessionClient(mf);
  await api('login', 'POST', { token: owner });
  await putSettings(api, { ...(await api('settings')).result, saveWriteMode: false, allowlist: [receiver] });
  const at = Date.now() + 60000;
  const fallback = (await api('notifications', 'POST', {
    type: 'webhook', name: 'Default alerts', url: 'https://' + receiver + '/defaults',
  })).result.id;
  const dedicated = (await api('notifications', 'POST', {
    type: 'webhook', name: 'Dedicated alerts', url: 'https://' + receiver + '/dedicated',
  })).result.id;
  const policy = { notificationIds: [fallback], events: ['failure'], threshold: 2 };
  assert.equal((await api('notifications/defaults', 'PUT', { ...policy, notificationIds: ['missing'] })).status, 400);
  assert.deepEqual((await api('notifications/defaults', 'PUT', policy)).result, policy);
  const prefs = (await api('notifications')).result.defaults;
  assert.deepEqual(prefs, policy);

  const jobs = [
    { ...configuration('Default job', at), notificationMode: 'default' },
    { ...configuration('Custom job', at), notificationMode: 'custom', notificationIds: [dedicated], events: ['failure'] },
    { ...configuration('Quiet job', at), notificationMode: 'off', notificationIds: [dedicated], events: ['failure'] },
    { ...configuration('Old client job', at), notificationIds: [dedicated] },
    { ...configuration('Explicitly silent job', at), notificationMode: 'custom', notificationIds: [dedicated], events: [] },
  ];
  for (const input of jobs) {
    const saved = await api('jobs', 'POST', input);
    assert.equal(saved.status, 201);
    assert.equal(saved.result.notificationMode, input.notificationMode ?? 'custom');
    if (input.events?.length === 0) assert.deepEqual(saved.result.events, []);
    assert.equal((await api('jobs/' + saved.result.id + '/run', 'POST')).status, 202);
  }
  await eventually(async () => {
    const logs = (await api('logs')).result.rows;
    const outbox = (await api('notifications')).result.deliveries;
    return logs.length === jobs.length && logs.every(item => item.finished) && outbox.length === 3 && outbox.every(item => item.finished);
  });
  assert.deepEqual(deliveries.map(item => item.path + ': ' + item.message).sort(), [
    '/dedicated: Custom job failed (HTTP 500)',
    '/dedicated: Old client job failed (HTTP 500)',
    '/defaults: Default job failed (HTTP 500)',
  ]);
  assert.equal((await api('notifications/' + fallback, 'DELETE')).status, 200);
  assert.deepEqual((await api('notifications')).result.defaults.notificationIds, []);
});
