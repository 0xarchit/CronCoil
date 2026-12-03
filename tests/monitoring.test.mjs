import assert from 'node:assert/strict';
import { mkdtemp, readdir } from 'node:fs/promises';
import { resolve } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { before, test } from 'node:test';
import { bundleWorker, eventually, owner, receiver, runtime, sessionClient } from './runtime.mjs';

before(bundleWorker);
const origin = 'https://croncoil.example.com';

async function login(mf) {
  const api = sessionClient(mf);
  assert.equal((await api('login', 'POST', { token: owner })).status, 200);
  return api;
}
const operationState = async api => (await api('monitoring')).result;
async function configureAlerts(api) {
  const { result: prefs } = await api('settings');
  const changed = await api('settings', 'PUT', { ...prefs, allowlist: [receiver] });
  assert.equal(changed.status, 200);
  const { status, result } = await api('notifications', 'POST', { type: 'webhook', name: 'Fixture', url: 'https://' + receiver + '/notify' });
  assert.equal(status, 201);
  assert.equal((await api('notifications/defaults', 'PUT', { notificationIds: [result.id], events: ['failure', 'recovery'], threshold: 2 })).status, 200);
}

test('confirmed incidents follow final runs, preserve acknowledgement, and respect maintenance', async t => {
  let status = 503;
  let calls = 0;
  const alerts = [];
  const mf = await runtime({ onFetch: async req => {
    if (new URL(req.url).pathname === '/notify') { alerts.push(await req.text()); return new Response(null, { status: 204 }); }
    calls++;
    return new Response(null, { status });
  } });
  t.after(() => mf.dispose());
  const api = await login(mf);
  await configureAlerts(api);
  assert.equal((await sessionClient(mf)('monitoring')).status, 401);
  const input = {
    name: 'Private payments', tags: ['MONITOR'], enabled: false,
    schedule: { timezone: 'Asia/Kolkata', kind: { type: 'interval', minutes: 5 } },
    request: { url: 'https://' + receiver + '/internal?private=server', method: 'POST', retries: 1, delay: 1000 },
  };
  const created = await api('jobs', 'POST', input);
  assert.equal(created.status, 201);
  const job = created.result;
  const path = 'jobs/' + job.id;
  const maintenance = await api('maintenance', 'POST', { name: 'Upgrade', subjects: [job.id], starts: Date.now() - 1000, ends: Date.now() + 60_000 });
  assert.equal(maintenance.status, 201);
  async function runTo(failures) {
    assert.equal((await api(path + '/run', 'POST')).status, 202);
    await eventually(async () => (await api(path)).result.failures === failures);
  }
  await runTo(1);
  assert.equal(calls, 2);
  assert.deepEqual((await operationState(api)).incidents, []);
  await runTo(2);
  await runTo(3);
  const { incidents } = await operationState(api);
  assert.equal(incidents.length, 1);
  assert.equal(incidents[0].resolved, null);
  assert.equal(alerts.length, 0);
  assert.equal((await api('logs?method=POST')).result.rows.length, 6);
  assert.equal((await api('logs?method=GET')).result.rows.length, 0);
  assert.equal((await api(path + '/runs?trend=30d')).result.buckets.length, 30);
  assert.equal((await api('analytics?range=24h')).result.activity.length, 24);
  assert.equal((await api(path + '/runs?trend=bogus')).status, 400);
  const page = await api('status-page', 'PUT', { enabled: true, title: '<Service>', entries: [{ id: job.id, label: '<Checkout> & API' }] });
  assert.equal(page.status, 200);
  const publicPath = slug => origin + '/status/' + slug;
  let published = await mf.dispatchFetch(publicPath(page.result.slug));
  assert.match(published.headers.get('cache-control'), /max-age=30/);
  const markup = await published.text();
  assert.match(markup, /&lt;Service&gt;/);
  assert.match(markup, /&lt;Checkout&gt; &amp; API/);
  assert.match(markup, /Maintenance/);
  for (const privateText of [job.id, input.name, receiver, 'private=server']) assert.ok(!markup.includes(privateText));
  const head = await mf.dispatchFetch(publicPath(page.result.slug), { method: 'HEAD' });
  assert.equal(head.status, 200);
  assert.equal(await head.text(), '');
  const rotated = await api('status-page', 'PUT', { ...page.result, rotate: true });
  assert.notEqual(rotated.result.slug, page.result.slug);
  assert.equal((await mf.dispatchFetch(publicPath(page.result.slug))).status, 404);
  assert.equal((await api('status-page', 'PUT', { enabled: false })).status, 200);
  assert.equal((await mf.dispatchFetch(publicPath(rotated.result.slug))).status, 404);
  assert.equal((await api('maintenance/' + maintenance.result.id, 'DELETE')).status, 200);

  const current = (await api(path)).result;
  assert.equal((await api(path, 'PUT', { ...input, revision: current.revision, request: { ...input.request, method: 'GET' } })).status, 200);
  status = 204;
  const acks = Promise.all([1, 2].map(() => api('incidents/' + incidents[0].id + '/acknowledge', 'POST')));
  await runTo(0);
  const [first, repeated] = await acks;
  assert.equal(first.result.acknowledged, repeated.result.acknowledged);
  const resolved = (await operationState(api)).incidents[0];
  assert.ok(resolved.acknowledged && resolved.resolved);
  await eventually(() => alerts.length === 1);
  assert.match(alerts[0], /recovered/);
  assert.equal((await api('logs?method=POST')).result.rows.length, 6, 'Original methods remain attached to retained failures');
  assert.equal((await api('logs?method=GET')).result.rows.length, 0, 'Save Write Mode skips successful detailed logs');
});

test('a blocked HTTP monitor stops showing its last success as operational on the public page', async t => {
  const mf = await runtime({ onFetch: () => new Response(null, { status: 204 }) });
  t.after(() => mf.dispose());
  const api = await login(mf);
  const { result: settings } = await api('settings');
  const preferences = { ...settings, allowlist: [receiver] };
  assert.equal((await api('settings', 'PUT', preferences)).status, 200);
  const { status, result: monitor } = await api('jobs', 'POST', {
    name: 'HTTP monitor', tags: ['monitor'],
    schedule: { timezone: 'UTC', kind: { type: 'interval', minutes: 5 } },
    request: { url: 'https://' + receiver, method: 'GET' },
  });
  assert.equal(status, 201);
  const path = 'jobs/' + monitor.id;
  assert.equal((await api(path + '/run', 'POST')).status, 202);
  await eventually(async () => (await api(path)).result.last === 'success');
  const page = await api('status-page', 'PUT', {
    enabled: true, title: 'Public service', entries: [{ id: monitor.id, label: 'Service' }],
  });
  assert.equal(page.status, 200);
  const render = async () => (await mf.dispatchFetch(origin + '/status/' + page.result.slug)).text();
  assert.match(await render(), /Operational/);
  assert.equal((await api('settings', 'PUT', { ...preferences, minInterval: 10 })).status, 200);
  assert.equal((await api(path)).result.state, 'blocked');
  assert.match(await render(), /Monitoring inactive/);
  assert.doesNotMatch(await render(), /Operational/);
  assert.equal((await api('settings', 'PUT', preferences)).status, 200);
  assert.match(await render(), /Operational/);
});

test('heartbeat deadlines survive restart and duplicate or revoked pings do not advance them', async t => {
  const persist = await mkdtemp(resolve('.wrangler', 'heartbeat-'));
  const alerts = [];
  const onFetch = async req => { alerts.push(await req.text()); return new Response(null, { status: 204 }); };
  let mf = await runtime({ persist, onFetch });
  t.after(() => mf?.dispose());
  let api = await login(mf);
  await configureAlerts(api);
  assert.equal((await api('heartbeats', 'POST', { name: 'Too frequent', interval: 2, grace: 0 })).status, 400);
  const created = await api('heartbeats', 'POST', { name: 'Backup task', interval: 5, grace: 2 });
  assert.equal(created.status, 201);
  const id = created.result.monitor.id;
  const ping = token => mf.dispatchFetch(origin + '/api/v1/heartbeat/' + id, { method: 'POST', headers: { authorization: 'Bearer ' + token } });
  assert.equal((await ping('wrong')).status, 401);
  assert.equal((await ping(created.result.token)).status, 204);
  const [accepted] = (await operationState(api)).heartbeats;
  assert.equal(accepted.state, 'healthy');
  assert.equal((await ping(created.result.token)).status, 204);
  assert.deepEqual((await operationState(api)).heartbeats, [accepted]);
  assert.doesNotMatch(JSON.stringify(await operationState(api)), /token|digest/i);
  assert.equal((await api('logs')).result.rows.length, 0);
  await mf.dispose();
  mf = undefined;
  const dbDir = resolve(persist, 'do', '-Scheduler');
  const sqlite = (await readdir(dbDir)).find(file => /^[a-f0-9]{64}\.sqlite$/.test(file));
  assert.ok(sqlite);
  const db = new DatabaseSync(resolve(dbDir, sqlite));
  const deadline = Date.now() + 850;
  try { db.prepare('UPDATE heartbeats SET deadline = ?, last_ping = ? WHERE id = ?').run(deadline, deadline - 7 * 60_000, id); }
  finally { db.close(); }
  mf = await runtime({ persist, onFetch });
  api = await login(mf);
  await api('session');
  const overdue = await eventually(async () => {
    const [row] = (await operationState(api)).heartbeats;
    return row.state === 'overdue' && row;
  });
  assert.equal(overdue.lastMissed, deadline);
  await eventually(() => alerts.length === 1);
  assert.match(alerts[0], /missed its heartbeat deadline/);
  const rotated = await api('heartbeats/' + id + '/rotate', 'POST');
  assert.equal((await ping(created.result.token)).status, 401);
  assert.equal((await ping(rotated.result.token)).status, 204);
  const [recovered] = (await operationState(api)).heartbeats;
  assert.equal(recovered.state, 'healthy');
  assert.ok(recovered.lastRecovered >= deadline);
  await eventually(() => alerts.length === 2);
  assert.match(alerts[1], /heartbeat recovered/);
  assert.equal((await api('heartbeats/' + id + '/revoke', 'POST')).status, 200);
  assert.equal((await ping(rotated.result.token)).status, 401);
  assert.equal((await operationState(api)).heartbeats[0].deadline, null);
});
