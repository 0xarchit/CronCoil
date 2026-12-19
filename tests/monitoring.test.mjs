import assert from 'node:assert/strict';
import { mkdtemp, readdir } from 'node:fs/promises';
import { resolve } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { before, test } from 'node:test';
import { bundleWorker, eventually, owner, receiver, runtime, sessionClient, putSettings } from './runtime.mjs';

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
  const changed = await putSettings(api, { ...prefs, allowlist: [receiver] });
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
    request: { url: 'https://' + receiver + '/internal?private=server', method: 'POST', retries: 1, delay: 1000, retryWrites: true },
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
  const page = await api('status-pages', 'POST', { published: true, title: '<Service>', components: [{ sourceId: job.id, sourceType: 'job', label: '<Checkout> & API' }] });
  assert.equal(page.status, 201);
  const publicPath = slug => origin + '/status/' + slug;
  let published = await mf.dispatchFetch(publicPath(page.result.slug));
  assert.match(published.headers.get('cache-control'), /max-age=0/);
  const markup = await published.text();
  assert.match(markup, /&lt;Service&gt;/);
  assert.match(markup, /&lt;Checkout&gt; &amp; API/);
  assert.match(markup, /Maintenance/);
  for (const privateText of [job.id, input.name, receiver, 'private=server']) assert.ok(!markup.includes(privateText));
  const head = await mf.dispatchFetch(publicPath(page.result.slug), { method: 'HEAD' });
  assert.equal(head.status, 200);
  assert.equal(await head.text(), '');
  const rotated = await api('status-pages/' + page.result.id, 'PUT', { ...page.result, slug: 'new-service' });
  assert.notEqual(rotated.result.slug, page.result.slug);
  assert.equal((await mf.dispatchFetch(publicPath(page.result.slug))).status, 404);
  assert.equal((await api('status-pages/' + page.result.id, 'PUT', { ...rotated.result, published: false })).status, 200);
  assert.equal((await mf.dispatchFetch(publicPath(rotated.result.slug))).status, 404);
  assert.equal((await mf.dispatchFetch(publicPath(rotated.result.slug), { method: 'HEAD' })).status, 404);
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

test('a public page distinguishes manual-only results from blocked scheduling', async t => {
  const mf = await runtime({ onFetch: () => new Response(null, { status: 204 }) });
  t.after(() => mf.dispose());
  const api = await login(mf);
  const { result: settings } = await api('settings');
  const preferences = { ...settings, allowlist: [receiver] };
  assert.equal((await putSettings(api, preferences)).status, 200);
  const { status, result: monitor } = await api('jobs', 'POST', {
    name: 'HTTP monitor', tags: ['monitor'],
    schedule: { timezone: 'UTC', kind: { type: 'interval', minutes: 5 } },
    request: { url: 'https://' + receiver, method: 'GET' },
  });
  assert.equal(status, 201);
  const path = 'jobs/' + monitor.id;
  assert.equal((await api(path + '/run', 'POST')).status, 202);
  await eventually(async () => (await api(path)).result.last === 'success');
  const page = await api('status-pages', 'POST', {
    published: true, title: 'Public service', components: [{ sourceId: monitor.id, sourceType: 'job', label: 'Service' }],
  });
  assert.equal(page.status, 201);
  const render = async () => (await mf.dispatchFetch(origin + '/status/' + page.result.slug)).text();
  assert.match(await render(), /No recent scheduled results/);
  assert.equal((await putSettings(api, { ...preferences, minInterval: 10 })).status, 200);
  assert.equal((await api(path)).result.state, 'blocked');
  await api('status-pages/' + page.result.id, 'PUT', page.result);
  assert.match(await render(), /Schedule blocked/);
  assert.doesNotMatch(await render(), /Operational/);
  assert.equal((await putSettings(api, preferences)).status, 200);
  const current = (await api('status-pages/' + page.result.id)).result;
  await api('status-pages/' + page.result.id, 'PUT', current);
  assert.match(await render(), /No recent scheduled results/);
});

test('public status reflects a manual recovery while retaining scheduled uptime history', async t => {
  const persist = await mkdtemp(resolve('.wrangler', 'status-recovery-'));
  let mf = await runtime({ persist });
  t.after(() => mf?.dispose());
  let api = await login(mf);
  const { result: settings } = await api('settings');
  assert.equal((await putSettings(api, { ...settings, allowlist: [receiver] })).status, 200);
  const created = await api('jobs', 'POST', {
    name: 'Fixture job',
    schedule: { timezone: 'UTC', kind: { type: 'interval', minutes: 5 } },
    request: { url: 'https://' + receiver },
  });
  assert.equal(created.status, 201);
  const job = created.result;
  const { result: page, status } = await api('status-pages', 'POST', {
    published: true, title: 'Service health',
    components: [
      { sourceType: 'job', sourceId: job.id, label: 'Default recovery' },
      { sourceType: 'job', sourceId: job.id, label: 'Confirmed recovery', recoveryThreshold: 2 },
    ],
  });
  assert.equal(status, 201);
  await mf.dispose();
  mf = undefined;

  const dbDir = resolve(persist, 'do', '-Scheduler');
  const sqlite = (await readdir(dbDir)).find(file => /^[a-f0-9]{64}\.sqlite$/.test(file));
  const db = new DatabaseSync(resolve(dbDir, sqlite));
  const failedAt = Date.now() - 5_000;
  try {
    db.prepare("UPDATE jobs SET last = 'failure', failures = 1 WHERE id = ?").run(job.id);
    db.prepare(`INSERT INTO runs (id, job_id, job_name, revision, source, scheduled, state, finished)
      VALUES (?, ?, ?, ?, 'scheduled', ?, 'failure', ?)`).run(crypto.randomUUID(), job.id, job.name, job.revision, failedAt, failedAt);
  } finally { db.close(); }

  mf = await runtime({ persist, onFetch: () => new Response(null, { status: 204 }) });
  api = await login(mf);
  const pagePath = 'status-pages/' + page.id;
  const jobPath = 'jobs/' + job.id;
  assert.equal((await api(pagePath)).result.health, 'Degraded Performance');
  assert.equal((await api(jobPath + '/run', 'POST')).status, 202);
  await eventually(async () => (await api(jobPath)).result.last === 'success');
  assert.equal((await api('logs')).result.rows.length, 0, 'Successful attempt details are omitted in Save Write Mode');
  const url = origin + '/status/' + page.slug;
  const recovered = await (await mf.dispatchFetch(url)).text();
  assert.match(recovered, /Default recovery<\/h3><span class="good">Operational/);
  assert.match(recovered, /Awaiting recovery checks/);
  assert.match(recovered, /0\.00% of sampled checks passed/);

  assert.equal((await api(jobPath + '/run', 'POST')).status, 202);
  await eventually(async () => (await api(jobPath + '/runs')).result.rows.filter(run => run.state === 'success').length === 2);
  assert.equal((await api(pagePath)).result.health, 'Operational');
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

test('status pages share sources, isolate public settings and incidents, and hide unpublished pages', async t => {
  let requests = 0;
  const mf = await runtime({ onFetch: () => { requests++; return new Response(null, { status: 204 }); } });
  t.after(() => mf.dispose());
  const api = await login(mf);
  await configureAlerts(api);
  const { result: job } = await api('jobs', 'POST', {
    name: 'Private service', enabled: false, schedule: { timezone: 'UTC', kind: { type: 'interval', minutes: 60 } },
    request: { url: 'https://' + receiver + '/private?ignored=credentials', auth: { type: 'bearer', token: 'private-fixture' } },
  });
  const created = await api('heartbeats', 'POST', { name: 'Private external task', interval: 5, grace: 2, notificationMode: 'off' });
  assert.equal(created.status, 201);
  const heartbeat = created.result.monitor;
  const ping = () => mf.dispatchFetch(origin + '/api/v1/heartbeat/' + heartbeat.id, {
    method: 'POST', headers: { authorization: 'Bearer ' + created.result.token },
  });
  assert.equal((await ping()).status, 204);
  assert.equal((await api('heartbeats/' + heartbeat.id)).result.history[0].event, 'received');
  assert.equal((await api('heartbeats/' + heartbeat.id + '/pause', 'POST')).result.state, 'paused');
  assert.equal((await ping()).status, 204);
  assert.equal((await api('heartbeats/' + heartbeat.id)).result.monitor.state, 'paused');
  assert.equal((await api('heartbeats/' + heartbeat.id + '/resume', 'POST')).result.state, 'waiting');
  assert.equal((await ping()).status, 204);
  const publicPage = slug => mf.dispatchFetch(origin + '/status/' + slug);
  const first = await api('status-pages', 'POST', {
    title: 'Contest Sync', slug: 'contest', published: true, groups: ['Workers'],
    components: [
      { sourceType: 'heartbeat', sourceId: heartbeat.id, label: 'External runner', group: 'Workers' },
      { sourceType: 'job', sourceId: job.id, label: 'Web server' },
    ],
  });
  assert.equal(first.status, 201);
  const second = await api('status-pages', 'POST', {
    title: 'Personal infrastructure', slug: 'personal',
    components: [{ sourceType: 'heartbeat', sourceId: heartbeat.id, label: 'Daily task' }],
  });
  assert.equal(second.status, 201);
  const unpublished = await publicPage('personal');
  assert.equal(unpublished.status, 404);
  assert.equal(unpublished.headers.get('cache-control'), 'no-store');
  assert.equal((await sessionClient(mf)('status-pages')).status, 401);
  const secondUrl = 'status-pages/' + second.result.id;
  assert.equal((await api(secondUrl, 'PUT', { ...second.result, published: true })).status, 200);
  assert.equal((await api(secondUrl, 'PUT', second.result)).status, 409);
  const affected = first.result.components[0].id;
  const incidentUrl = 'status-pages/' + first.result.id + '/incidents';
  const incident = await api(incidentUrl, 'POST', {
    title: 'Runner outage', description: 'Public notes', severity: 'major', componentIds: [affected], message: 'Initial report',
  });
  assert.equal(incident.status, 201);
  assert.equal(incident.result.health, 'Partial Outage');
  const publicResponse = await publicPage('contest?ignored=1');
  assert.equal(publicResponse.headers.get('cache-control'), 'public, max-age=0, must-revalidate');
  assert.equal(publicResponse.headers.has('cache-tag'), false);
  assert.equal(publicResponse.headers.has('cloudflare-cdn-cache-control'), false);
  let markup = await publicResponse.text();
  assert.match(markup, /Runner outage|Initial report/);
  const otherMarkup = await (await publicPage('personal')).text();
  assert.match(otherMarkup, /Daily task/);
  assert.doesNotMatch(otherMarkup, /Runner outage|External runner/);
  for (const privateText of [job.id, heartbeat.id, 'Private service', 'Private external task', receiver, 'private-fixture', created.result.token]) {
    assert.ok(!markup.includes(privateText));
  }
  const resolved = await api(incidentUrl, 'PUT', {
    ...incident.result.incidents[0], state: 'resolved', message: 'Recovered',
  });
  assert.equal(resolved.status, 200);
  markup = await (await publicPage('contest')).text();
  assert.match(markup, /Incident history/);
  assert.match(markup, /Recovered/);
  assert.equal((await api('status-pages/' + first.result.id, 'DELETE')).status, 200);
  assert.equal((await publicPage('contest')).status, 404);
  assert.equal((await publicPage('personal')).status, 200);
  assert.equal((await api('jobs')).result.length, 1);
  assert.equal((await api('heartbeats')).result.length, 1);
  assert.equal(requests, 0);
});

test('migrating a singleton status page preserves its public URL and resolves legacy aliases', async t => {
  const persist = await mkdtemp(resolve('.wrangler', 'status-migration-'));
  let mf = await runtime({ persist });
  t.after(() => mf?.dispose());
  let api = await login(mf);
  await configureAlerts(api);
  const { result: job } = await api('jobs', 'POST', {
    name: 'Private legacy job', enabled: false, schedule: { timezone: 'UTC', kind: { type: 'interval', minutes: 5 } },
    request: { url: 'https://' + receiver },
  });
  await mf.dispose();
  mf = undefined;
  const dbDir = resolve(persist, 'do', '-Scheduler');
  const sqlite = (await readdir(dbDir)).find(file => /^[a-f0-9]{64}\.sqlite$/.test(file));
  const db = new DatabaseSync(resolve(dbDir, sqlite));
  const alias = '12345678-0000-4000-8000-000000000001';
  const slug = 'old-link-0000000000000';
  try {
    db.exec(`DROP TABLE status_incidents; DROP TABLE status_pages; DROP INDEX IF EXISTS status_runs_source;
      DROP INDEX runs_job_source_finished; DROP INDEX runs_manual_scheduled; ALTER TABLE runs DROP COLUMN response_ms;
      ALTER TABLE runs DROP COLUMN reason; ALTER TABLE runs DROP COLUMN attempts; ALTER TABLE runs DROP COLUMN readiness;
      ALTER TABLE heartbeats DROP COLUMN history; ALTER TABLE heartbeats DROP COLUMN notification_policy;
      DELETE FROM migrations WHERE version >= 15`);
    db.prepare('INSERT INTO job_monitors VALUES (?, ?, ?)').run(alias, job.id, 'Private alias');
    db.prepare('INSERT INTO settings VALUES (?, ?)').run('publicStatusPage', JSON.stringify({
      slug, title: 'Legacy public service', entries: [{ id: alias, label: 'Public check' }],
    }));
    const finished = Date.now() - 20_000;
    db.prepare('UPDATE jobs SET enabled = 1, next = ?, last = ? WHERE id = ?').run(Date.now() + 240_000, 'success', job.id);
    db.prepare(`INSERT INTO runs (id, job_id, job_name, revision, source, scheduled, state, finished)
      VALUES (?, ?, ?, ?, 'scheduled', ?, 'success', ?)`).run(crypto.randomUUID(), job.id, job.name, job.revision, finished - 50, finished);
  } finally { db.close(); }
  mf = await runtime({ persist });
  api = await login(mf);
  const [migrated] = (await api('status-pages')).result;
  assert.equal(migrated.slug, slug);
  assert.equal((await api('status-pages/' + migrated.id)).result.components[0].sourceId, job.id);
  const response = await mf.dispatchFetch(origin + '/status/' + slug);
  assert.equal(response.status, 200);
  const markup = await response.text();
  assert.match(markup, /Legacy public service/);
  assert.match(markup, /Public check/);
  assert.match(markup, /100\.00% of sampled checks passed/);
  assert.doesNotMatch(markup, /Private legacy job|Private alias/);
});
