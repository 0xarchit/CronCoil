import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdtemp, readdir } from 'node:fs/promises';
import { resolve } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { before, test } from 'node:test';
import { bundleWorker, eventually, openDatabase, owner, receiver, runtime, sessionClient, putSettings } from './runtime.mjs';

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
  async function runToSuccess() {
    assert.equal((await api(path + '/run', 'POST')).status, 202);
    await eventually(async () => (await api(path)).result.last === 'success');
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

  status = 204;
  const acks = Promise.all([1, 2].map(() => api('incidents/' + incidents[0].id + '/acknowledge', 'POST')));
  await runToSuccess();
  const [first, repeated] = await acks;
  assert.equal(first.result.acknowledged, repeated.result.acknowledged);
  const resolved = (await operationState(api)).incidents[0];
  assert.ok(resolved.acknowledged && resolved.resolved);
  await eventually(() => alerts.length === 1);
  assert.match(alerts[0], /recovered/);
  const current = (await api(path)).result;
  assert.equal((await api(path, 'PUT', { ...input, revision: current.revision, request: { ...input.request, method: 'GET' } })).status, 200);
  await runToSuccess();
  assert.equal((await operationState(api)).transitions.filter(item => item.subject === job.id && item.event === 'recovery').length, 1);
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
  const privateNote = 'Private monitor diagnosis';
  assert.equal((await mf.dispatchFetch(origin + '/api/v1/heartbeat/' + heartbeat.id, {
    method: 'POST', headers: { authorization: 'Bearer ' + created.result.token, 'content-type': 'application/json' },
    body: JSON.stringify({ status: 'fail', message: privateNote }),
  })).status, 204);
  const ops = await operationState(api);
  const privateIncident = ops.incidents.find(item => item.subject === heartbeat.id);
  assert.ok(privateIncident);
  assert.ok(ops.transitions.some(item => item.detail?.includes(privateNote)));
  assert.equal((await sessionClient(mf)('incidents?state=open')).status, 401);
  assert.equal((await sessionClient(mf)('monitoring')).status, 401);
  markup = await (await publicPage('contest')).text();
  assert.match(markup, /Runner outage/);
  for (const privateText of [job.id, heartbeat.id, 'Private service', 'Private external task', receiver, 'private-fixture', created.result.token, privateIncident.id, privateNote]) {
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

test('status page incidents enforce public labels, revisions, ordering, and orphan resolution', async t => {
  const mf = await runtime({ onFetch: () => new Response(null, { status: 204 }) });
  t.after(() => mf.dispose());
  const api = await login(mf);
  const { result: preferences } = await api('settings');
  assert.equal((await putSettings(api, { ...preferences, allowlist: [receiver] })).status, 200);
  const createJob = async name => (await api('jobs', 'POST', {
    name, schedule: { timezone: 'UTC', kind: { type: 'interval', minutes: 5 } },
    request: { url: 'https://' + receiver + '/' + encodeURIComponent(name) },
  })).result;
  const checkout = await createJob('Checkout internal');
  const apiJob = await createJob('API internal');
  const blank = await api('status-pages', 'POST', {
    title: 'Blank label', components: [{ sourceType: 'job', sourceId: checkout.id, label: '   ' }],
  });
  assert.equal(blank.status, 400);
  const missing = await api('status-pages', 'POST', {
    title: 'Missing label', components: [{ sourceType: 'job', sourceId: checkout.id }],
  });
  assert.equal(missing.status, 400);
  const created = await api('status-pages', 'POST', {
    title: 'Public service', slug: 'public-service', published: true,
    components: [
      { sourceType: 'job', sourceId: checkout.id, label: 'Public checkout' },
      { sourceType: 'job', sourceId: apiJob.id, label: 'Public API' },
    ],
  });
  assert.equal(created.status, 201);
  const page = created.result;
  assert.equal(page.components[0].label, 'Public checkout');
  assert.ok(!JSON.stringify(page.components).includes('Checkout internal'));
  const spaces = await api('status-pages/' + page.id, 'PUT', {
    ...page, components: [{ ...page.components[0], label: '  ' }, page.components[1]],
  });
  assert.equal(spaces.status, 400);
  const preserved = await api('status-pages/' + page.id, 'PUT', { ...page, title: 'Public service updated' });
  assert.equal(preserved.status, 200);
  assert.equal(preserved.result.components[0].label, 'Public checkout');
  const pagePath = 'status-pages/' + page.id;
  const incidentUrl = pagePath + '/incidents';
  const createdIncident = await api(incidentUrl, 'POST', {
    title: 'Checkout outage', description: 'Investigating checkout', severity: 'major',
    componentIds: [page.components[0].id], startedAt: Date.now() - 10_000, message: 'Investigating',
  });
  assert.equal(createdIncident.status, 201);
  const initial = createdIncident.result.incidents.find(item => item.title === 'Checkout outage');
  assert.equal(initial.revision, 1);
  assert.equal(initial.componentLabels[page.components[0].id], 'Public checkout');
  const resolved = await api(incidentUrl, 'PUT', { ...initial, state: 'resolved', message: 'Recovered' });
  assert.equal(resolved.status, 200);
  const resolvedIncident = resolved.result.incidents.find(item => item.id === initial.id);
  assert.equal(resolvedIncident.state, 'resolved');
  assert.equal(resolvedIncident.revision, 2);
  const stale = await api(incidentUrl, 'PUT', { ...initial, state: 'investigating', message: 'Stale reopen' });
  assert.equal(stale.status, 409);
  const afterStale = (await api(pagePath)).result.incidents.find(item => item.id === initial.id);
  assert.equal(afterStale.state, 'resolved');
  assert.equal(afterStale.revision, 2);
  await new Promise(resolve => setTimeout(resolve, 5));
  const ordering = await api(incidentUrl, 'PUT', { ...resolvedIncident, startedAt: resolvedIncident.resolvedAt + 1 });
  assert.equal(ordering.status, 400);
  const orphanCreated = await api(incidentUrl, 'POST', {
    title: 'API outage', description: 'API unavailable', severity: 'critical',
    componentIds: [page.components[1].id], message: 'Down',
  });
  assert.equal(orphanCreated.status, 201);
  const orphan = orphanCreated.result.incidents.find(item => item.title === 'API outage');
  const current = (await api(pagePath)).result;
  const removed = await api(pagePath, 'PUT', {
    ...current, components: current.components.filter(item => item.id !== page.components[1].id),
  });
  assert.equal(removed.status, 200);
  const orphanView = removed.result.incidents.find(item => item.id === orphan.id);
  assert.equal(orphanView.componentLabels[page.components[1].id], 'Public API');
  const badComponent = await api(incidentUrl, 'PUT', {
    ...orphanView, state: 'resolved', componentIds: [crypto.randomUUID()],
  });
  assert.equal(badComponent.status, 400);
  const resolveOrphan = await api(incidentUrl, 'PUT', { ...orphanView, state: 'resolved', message: 'Restored' });
  assert.equal(resolveOrphan.status, 200);
  assert.equal(resolveOrphan.result.incidents.find(item => item.id === orphan.id).state, 'resolved');
  const markup = await (await mf.dispatchFetch(origin + '/status/public-service')).text();
  assert.match(markup, /API outage/);
  assert.match(markup, /Public API/);
  assert.doesNotMatch(markup, /API internal|Checkout internal/);
});

test('all open incidents drive public health and remain reachable beyond fifty entries', async t => {
  const mf = await runtime({ onFetch: () => new Response(null, { status: 204 }) });
  t.after(() => mf.dispose());
  const api = await login(mf);
  const { result: preferences } = await api('settings');
  assert.equal((await putSettings(api, { ...preferences, allowlist: [receiver] })).status, 200);
  const { result: job } = await api('jobs', 'POST', {
    name: 'Public source', schedule: { timezone: 'UTC', kind: { type: 'interval', minutes: 5 } },
    request: { url: 'https://' + receiver + '/source' },
  });
  const page = (await api('status-pages', 'POST', {
    title: 'Many incidents', slug: 'many-incidents', published: true,
    components: [{ sourceType: 'job', sourceId: job.id, label: 'Service' }],
  })).result;
  const incidentUrl = 'status-pages/' + page.id + '/incidents';
  const now = Date.now();
  const critical = await api(incidentUrl, 'POST', {
    title: 'Critical older outage', severity: 'critical', componentIds: [], startedAt: now - 100_000, message: 'Critical',
  });
  assert.equal(critical.status, 201);
  for (let index = 0; index < 50; index++) {
    const attempt = await api(incidentUrl, 'POST', {
      title: 'Minor later incident ' + index, severity: 'minor', componentIds: [],
      startedAt: now - 90_000 + index * 100, message: 'Minor',
    });
    assert.equal(attempt.status, 201);
  }
  const detail = (await api('status-pages/' + page.id)).result;
  assert.equal(detail.incidents.filter(item => item.state !== 'resolved').length, 51);
  assert.equal(detail.health, 'Major Outage');
  assert.ok(detail.incidents.some(item => item.title === 'Critical older outage'));
  const markup = await (await mf.dispatchFetch(origin + '/status/many-incidents')).text();
  assert.match(markup, /Critical older outage/);
  assert.match(markup, /Major Outage/);
});

test('resolved incident history archives at capacity, paginates, and page unpublish uses config only', async t => {
  const persist = await mkdtemp(resolve('.wrangler', 'status-archive-'));
  let mf = await runtime({ persist });
  t.after(() => mf?.dispose());
  let api = await login(mf);
  const { result: preferences } = await api('settings');
  assert.equal((await putSettings(api, { ...preferences, allowlist: [receiver] })).status, 200);
  const { result: job } = await api('jobs', 'POST', {
    name: 'Archive source', schedule: { timezone: 'UTC', kind: { type: 'interval', minutes: 5 } },
    request: { url: 'https://' + receiver + '/archive' },
  });
  const page = (await api('status-pages', 'POST', {
    title: 'Archive page', slug: 'archive-page', published: true,
    components: [{ sourceType: 'job', sourceId: job.id, label: 'Archive service' }],
  })).result;
  await mf.dispose();
  mf = undefined;
  const db = await openDatabase(persist);
  const componentId = page.components[0].id;
  const now = Date.now();
  try {
    const insert = db.prepare('INSERT INTO status_incidents (id, page_id, started, resolved, config) VALUES (?, ?, ?, ?, ?)');
    db.exec('BEGIN');
    for (let index = 0; index < 200; index++) {
      const started = now - 2_000_000 + index * 1_000;
      const resolved = started + 500;
      const id = crypto.randomUUID();
      insert.run(id, page.id, started, resolved, JSON.stringify({
        id, title: 'Historical incident ' + index, description: 'Detail '.repeat(250), severity: 'minor',
        state: 'resolved', componentIds: [componentId], startedAt: started, resolvedAt: resolved, message: 'Recovered',
        revision: 1, updates: Array.from({ length: 4 }, (_, updateIndex) => ({
          at: started + updateIndex, state: 'resolved', message: 'Update ' + updateIndex + ' ' + 'x'.repeat(800),
        })),
      }));
    }
    db.exec('COMMIT');
  } finally { db.close(); }
  mf = await runtime({ persist, onFetch: () => new Response(null, { status: 204 }) });
  api = await login(mf);
  const pagePath = 'status-pages/' + page.id;
  const detail = (await api(pagePath)).result;
  assert.equal(detail.incidents.length, 50);
  assert.ok(detail.incidentNext);
  const nextPage = await api(pagePath + '/incidents?cursor=' + encodeURIComponent(detail.incidentNext));
  assert.equal(nextPage.status, 200);
  assert.equal(nextPage.result.rows.length, 50);
  assert.ok(nextPage.result.next);
  const unpublish = await api(pagePath, 'PUT', {
    title: detail.title, slug: detail.slug, description: detail.description, logo: detail.logo,
    theme: detail.theme, layout: detail.layout, published: false, historyDays: detail.historyDays,
    showLatency: detail.showLatency, timezone: detail.timezone, groups: detail.groups,
    components: detail.components, revision: detail.revision,
  });
  assert.equal(unpublish.status, 200);
  assert.equal(unpublish.result.published, false);
  assert.equal((await mf.dispatchFetch(origin + '/status/archive-page')).status, 404);
  const created = await api(pagePath + '/incidents', 'POST', {
    title: 'Created after archival', description: 'New active incident', severity: 'major', message: 'Opened',
  });
  assert.equal(created.status, 201);
  assert.ok(created.result.incidents.some(item => item.title === 'Created after archival'));
  const archived = await api(pagePath + '/incidents?archived=1');
  assert.equal(archived.status, 200);
  assert.equal(archived.result.rows.length, 1);
  assert.equal(archived.result.rows[0].title, 'Historical incident 0');
});

test('public health follows execution identity, interruptions, period aggregation, and retention limits', async t => {
  const persist = await mkdtemp(resolve('.wrangler', 'status-evidence-'));
  let mf = await runtime({ persist, onFetch: () => new Response(null, { status: 204 }) });
  t.after(() => mf?.dispose());
  let api = await login(mf);
  const { result: preferences } = await api('settings');
  assert.equal((await putSettings(api, { ...preferences, allowlist: [receiver] })).status, 200);
  async function fixture(name, path, component = {}) {
    const jobResponse = await api('jobs', 'POST', {
      name,
      schedule: { timezone: 'UTC', kind: { type: 'interval', minutes: path === 'fortnight' ? 20160 : 5 } },
      request: { url: 'https://' + receiver + '/' + path },
    });
    assert.equal(jobResponse.status, 201);
    const job = jobResponse.result;
    const pageResponse = await api('status-pages', 'POST', {
      title: name + ' page', slug: path + '-page', published: true, historyDays: 7,
      components: [{ sourceType: 'job', sourceId: job.id, label: name + ' public', ...component }],
    });
    assert.equal(pageResponse.status, 201);
    const page = pageResponse.result;
    assert.equal(page.components.length, 1);
    return { job, page, input: {
      name, schedule: { timezone: 'UTC', kind: { type: 'interval', minutes: path === 'fortnight' ? 20160 : 5 } },
      request: { url: 'https://' + receiver + '/' + path },
    } };
  }
  const retarget = await fixture('Retarget', 'retarget');
  const interrupted = await fixture('Interrupted', 'interrupted');
  const highFrequency = await fixture('High frequency', 'high-frequency', { successThreshold: 100 });
  const fortnight = await fixture('Fortnight', 'fortnight', { staleMinutes: 20160 });
  const explicitStale = await fixture('Explicit stale', 'explicit-stale', { staleMinutes: 60 });
  // Keep the 10-day-old seeded run inside retention from the moment it is written.
  const { result: preSeed } = await api('settings');
  assert.equal((await putSettings(api, { ...preSeed, retention: 30 })).status, 200);
  await mf.dispose();
  mf = undefined;
  const db = await openDatabase(persist);
  const now = Date.now();
  try {
    const insert = db.prepare(`INSERT INTO runs (id, job_id, job_name, revision, source, scheduled, state, finished, response_ms)
      VALUES (?, ?, ?, ?, 'scheduled', ?, ?, ?, ?)`);
    db.exec('BEGIN');
    const add = (job, state, finished, scheduled = finished - 1_000) => insert.run(
      crypto.randomUUID(), job.id, job.name, 1, scheduled, state, finished, Date.now() - finished);
    add(retarget.job, 'success', now - 60_000);
    add(interrupted.job, 'success', now - 20 * 60_000);
    add(interrupted.job, 'interrupted', now - 5 * 60_000);
    for (let index = 0; index < 600; index++) {
      add(highFrequency.job, index === 0 ? 'failure' : 'success', now - (600 - index) * 60_000);
    }
    add(fortnight.job, 'success', now - 10 * 86400000);
    add(explicitStale.job, 'failure', now - 20 * 60_000);
    db.prepare('UPDATE jobs SET next = ?, last = ?, failures = ? WHERE id = ?')
      .run(now - 30 * 60_000, 'failure', 1, explicitStale.job.id);
    db.exec('COMMIT');
  } finally { db.close(); }
  mf = await runtime({ persist, onFetch: () => new Response(null, { status: 204 }) });
  api = await login(mf);
  const { result: settings } = await api('settings');
  assert.equal((await putSettings(api, { ...settings, retention: 30 })).status, 200);
  const pagePath = page => 'status-pages/' + page.id;
  const healthOf = async page => (await api(pagePath(page))).result.componentHealth[page.components[0].id];
  const markupOf = async page => (await mf.dispatchFetch(origin + '/status/' + page.slug)).text();

  assert.equal(await healthOf(retarget.page), 'Operational');
  assert.match(await markupOf(retarget.page), /Operational/);
  const updated = await api('jobs/' + retarget.job.id, 'PUT', {
    ...retarget.input, revision: retarget.job.revision,
    request: { ...retarget.input.request, url: 'https://' + receiver + '/retargeted' },
  });
  assert.equal(updated.status, 200);
  assert.equal(await healthOf(retarget.page), 'Unknown');
  const retargetMarkup = await markupOf(retarget.page);
  assert.match(retargetMarkup, /No recent scheduled results/);
  assert.doesNotMatch(retargetMarkup, /Operational/);
  const retained = (await api('jobs/' + retarget.job.id + '/runs')).result.rows;
  assert.equal(retained.length, 1);
  assert.equal(retained[0].state, 'success');

  assert.equal(await healthOf(interrupted.page), 'Unknown');
  const interruptedMarkup = await markupOf(interrupted.page);
  assert.match(interruptedMarkup, /Latest check was interrupted/);
  assert.match(interruptedMarkup, /1 completed check and 1 interrupted check in the 7-day window/);
  assert.doesNotMatch(interruptedMarkup, /Operational/);

  assert.equal(await healthOf(highFrequency.page), 'Degraded Performance');
  const frequencyMarkup = await markupOf(highFrequency.page);
  assert.match(frequencyMarkup, /99\.83% of sampled checks passed/);
  assert.match(frequencyMarkup, /600 completed checks in the 7-day window/);
  assert.match(frequencyMarkup, /Success rate below threshold/);

  assert.equal(await healthOf(fortnight.page), 'Operational');
  assert.equal((await putSettings(api, { ...(await api('settings')).result, retention: 5 })).status, 200);
  assert.equal(await healthOf(fortnight.page), 'Unknown');
  assert.match(await markupOf(fortnight.page), /No recent scheduled results/);

  assert.equal(await healthOf(explicitStale.page), 'Degraded Performance');
});

test('deleting notification destinations reconciles heartbeat policies and migration cleans stale references', async t => {
  const persist = await mkdtemp(resolve('.wrangler', 'monitor-destinations-'));
  let mf = await runtime({ persist, onFetch: () => new Response(null, { status: 204 }) });
  t.after(() => mf?.dispose());
  let api = await login(mf);
  const { result: prefs } = await api('settings');
  assert.equal((await putSettings(api, { ...prefs, allowlist: [receiver] })).status, 200);
  const createDestination = async name => {
    const response = await api('notifications', 'POST', {
      type: 'webhook', name, url: 'https://' + receiver + '/' + encodeURIComponent(name),
    });
    assert.equal(response.status, 201);
    return response.result;
  };
  const alpha = await createDestination('Alpha');
  const bravo = await createDestination('Bravo');
  const charlie = await createDestination('Charlie');
  assert.equal((await api('notifications/defaults', 'PUT', {
    notificationIds: [alpha.id, bravo.id], events: ['failure', 'recovery'], threshold: 2,
  })).status, 200);
  const custom = await api('heartbeats', 'POST', {
    name: 'Custom heartbeat', interval: 5, grace: 1, notificationMode: 'custom',
    notificationIds: [alpha.id, bravo.id], notificationEvents: ['failure'],
  });
  assert.equal(custom.status, 201);
  const customId = custom.result.monitor.id;
  const customRevision = custom.result.monitor.revision;
  const off = await api('heartbeats', 'POST', {
    name: 'Off heartbeat', interval: 5, grace: 1, notificationMode: 'off',
  });
  assert.equal(off.status, 201);
  const offId = off.result.monitor.id;

  assert.equal((await api('notifications/' + alpha.id, 'DELETE')).status, 200);
  const afterAlpha = (await api('heartbeats/' + customId)).result.monitor;
  assert.equal(afterAlpha.notificationMode, 'custom');
  assert.deepEqual(afterAlpha.notificationIds, [bravo.id]);
  assert.deepEqual(afterAlpha.notificationEvents, ['failure']);
  assert.equal(afterAlpha.notificationWarning, null);
  assert.ok(afterAlpha.revision > customRevision);
  assert.deepEqual((await api('notifications')).result.defaults.notificationIds, [bravo.id]);
  const saved = await api('heartbeats/' + customId, 'PUT', {
    name: 'Custom heartbeat', interval: 5, grace: 1, notificationMode: 'custom',
    notificationIds: [bravo.id], notificationEvents: ['failure'], revision: afterAlpha.revision,
  });
  assert.equal(saved.status, 200);
  assert.deepEqual(saved.result.notificationIds, [bravo.id]);

  assert.equal((await api('notifications/' + bravo.id, 'DELETE')).status, 200);
  const afterBravo = (await api('heartbeats/' + customId)).result.monitor;
  assert.equal(afterBravo.notificationMode, 'custom');
  assert.deepEqual(afterBravo.notificationIds, []);
  assert.deepEqual(afterBravo.notificationEvents, ['failure']);
  assert.match(afterBravo.notificationWarning, /No destinations are selected/);
  const offAfter = (await api('heartbeats/' + offId)).result.monitor;
  assert.equal(offAfter.notificationMode, 'off');
  assert.deepEqual(offAfter.effectiveEvents, []);
  assert.equal(offAfter.notificationWarning, null);

  const legacy = await api('heartbeats', 'POST', {
    name: 'Legacy policy heartbeat', interval: 5, grace: 1, notificationMode: 'custom',
    notificationIds: [charlie.id], notificationEvents: ['recovery'],
  });
  assert.equal(legacy.status, 201);
  const legacyId = legacy.result.monitor.id;
  const legacyRevision = legacy.result.monitor.revision;
  assert.equal((await api('heartbeats/' + customId, 'PUT', {
    name: 'Custom heartbeat', interval: 5, grace: 1, notificationMode: 'off', revision: afterBravo.revision,
  })).status, 200);
  await mf.dispose();
  mf = undefined;
  const db = await openDatabase(persist);
  try {
    assert.equal(db.prepare('SELECT MAX(version) AS version FROM migrations').get().version, 25);
    db.prepare('DELETE FROM notifications WHERE id = ?').run(charlie.id);
    db.prepare('DELETE FROM migrations WHERE version >= 20').run();
  } finally { db.close(); }
  mf = await runtime({ persist, onFetch: () => new Response(null, { status: 204 }) });
  api = await login(mf);
  const migrated = (await api('heartbeats/' + legacyId)).result.monitor;
  assert.equal(migrated.notificationMode, 'custom');
  assert.deepEqual(migrated.notificationIds, []);
  assert.deepEqual(migrated.notificationEvents, ['recovery']);
  assert.match(migrated.notificationWarning, /No destinations are selected/);
  assert.ok(migrated.revision > legacyRevision);
});

test('maintenance-end reevaluation alerts missed heartbeats once and respects recovery before or after the window', async t => {
  const persist = await mkdtemp(resolve('.wrangler', 'monitor-maintenance-heartbeat-'));
  const alerts = [];
  const onFetch = async req => {
    if (new URL(req.url).pathname === '/notify') {
      alerts.push(await req.text());
      return new Response(null, { status: 204 });
    }
    return new Response(null, { status: 503 });
  };
  let mf = await runtime({ persist, onFetch });
  t.after(() => mf?.dispose());
  let api = await login(mf);
  await configureAlerts(api);
  const createHeartbeat = async name => {
    const response = await api('heartbeats', 'POST', { name, interval: 5, grace: 0 });
    assert.equal(response.status, 201);
    return response.result;
  };
  const first = await createHeartbeat('Maintenance missed');
  const second = await createHeartbeat('Maintenance recovered');
  // Windows are created long enough that setup cannot race their end; the end is written explicitly below.
  for (const [name, monitor] of [['Planned maintenance', first.monitor], ['Planned maintenance two', second.monitor]]) {
    assert.equal((await api('maintenance', 'POST', {
      name, subjects: [monitor.id], starts: Date.now() - 1000, ends: Date.now() + 600_000,
    })).status, 201);
  }
  await mf.dispose();
  mf = undefined;
  const db = await openDatabase(persist);
  try {
    const now = Date.now();
    db.prepare("UPDATE heartbeats SET state = 'healthy', last_ping = ?, deadline = ? WHERE id = ?")
      .run(now - 6 * 60_000, now + 300, first.monitor.id);
    db.prepare("UPDATE heartbeats SET state = 'healthy', last_ping = ?, deadline = ? WHERE id = ?")
      .run(now - 6 * 60_000, now + 450, second.monitor.id);
  } finally { db.close(); }
  mf = await runtime({ persist, onFetch });
  api = await login(mf);
  assert.equal((await api('session')).status, 200);
  const ping = (item, token) => mf.dispatchFetch(origin + '/api/v1/heartbeat/' + item.id, {
    method: 'POST', headers: { authorization: 'Bearer ' + token },
  });
  const heartbeatOf = async id => (await api('heartbeats/' + id)).result;
  await eventually(async () => (await heartbeatOf(first.monitor.id)).monitor.state === 'overdue' &&
    (await heartbeatOf(second.monitor.id)).monitor.state === 'overdue', 5000);
  assert.equal(alerts.length, 0);
  assert.deepEqual((await api('notifications')).result.deliveries, [], 'Suppressed failures never page while the window is active');
  assert.equal((await ping(second.monitor, second.token)).status, 204);
  const recoveredEarly = await heartbeatOf(second.monitor.id);
  assert.equal(recoveredEarly.monitor.state, 'healthy');
  assert.equal(recoveredEarly.monitor.pendingRecovery, undefined);
  assert.equal(alerts.length, 0);

  // End both windows explicitly instead of racing a seconds-long timer. A settings write re-arms
  // the persisted alarm from the rewritten state.
  await mf.dispose();
  mf = undefined;
  const ended = await openDatabase(persist);
  try { ended.prepare('UPDATE maintenance SET ends = ?').run(Date.now() - 1); }
  finally { ended.close(); }
  mf = await runtime({ persist, onFetch });
  api = await login(mf);
  assert.equal((await putSettings(api, (await api('settings')).result)).status, 200);
  await eventually(() => alerts.length >= 1, 5000);
  assert.match(alerts[0], /Maintenance missed missed its heartbeat deadline/);
  // The alarm that delivered the first alert processed every pending subject in the same pass.
  const deliveries = (await api('notifications')).result.deliveries;
  assert.equal(deliveries.filter(item => item.event === 'failure').length, 1);
  assert.equal((await heartbeatOf(first.monitor.id)).monitor.pendingRecovery, undefined);
  assert.equal((await ping(first.monitor, first.token)).status, 204);
  await eventually(() => alerts.length === 2, 5000);
  assert.match(alerts[1], /Maintenance missed heartbeat recovered/);
  const transitions = (await operationState(api)).transitions.filter(item => item.subject === second.monitor.id);
  assert.deepEqual(transitions.map(item => item.event), ['recovery', 'failure']);
});

test('maintenance suppresses job failures and reevaluates them once after the window without replaying recoveries', async t => {
  const persist = await mkdtemp(resolve('.wrangler', 'monitor-maintenance-queue-'));
  const alerts = [];
  let jobSucceeds = false;
  const onFetch = async req => {
    if (new URL(req.url).pathname === '/notify') {
      alerts.push(await req.text());
      return new Response(null, { status: 204 });
    }
    return new Response(null, { status: jobSucceeds ? 204 : 503 });
  };
  let mf = await runtime({ persist, onFetch });
  t.after(() => mf?.dispose());
  let api = await login(mf);
  const { result: prefs } = await api('settings');
  assert.equal((await putSettings(api, { ...prefs, allowlist: [receiver] })).status, 200);
  const destination = await api('notifications', 'POST', {
    type: 'webhook', name: 'Maintenance alerts', url: 'https://' + receiver + '/notify',
  });
  assert.equal(destination.status, 201);
  assert.equal((await api('notifications/defaults', 'PUT', {
    notificationIds: [destination.result.id], events: ['failure', 'repeated', 'recovery'], threshold: 2,
  })).status, 200);
  const create = async name => {
    const created = await api('jobs', 'POST', {
      name, enabled: false,
      schedule: { timezone: 'UTC', kind: { type: 'interval', minutes: 60 } },
      request: { url: 'https://' + receiver + '/job' },
    });
    assert.equal(created.status, 201);
    return created.result;
  };
  const maintained = await create('Maintained job');
  const recovered = await create('Recovered job');
  const run = async job => assert.equal((await api('jobs/' + job.id + '/run', 'POST')).status, 202);
  const waitFailures = (job, count) => eventually(async () => (await api('jobs/' + job.id)).result.failures === count, 5000);
  // Long windows avoid racing setup; their end is written explicitly before the final restart.
  for (const [name, job] of [['Upgrade', maintained], ['Upgrade follow-up', recovered]]) {
    assert.equal((await api('maintenance', 'POST', {
      name, subjects: [job.id], starts: Date.now() - 1000, ends: Date.now() + 600_000,
    })).status, 201);
  }
  await run(maintained);
  await waitFailures(maintained, 1);
  await run(maintained);
  await waitFailures(maintained, 2);
  assert.equal(alerts.length, 0);
  await run(recovered);
  await waitFailures(recovered, 1);
  jobSucceeds = true;
  await run(recovered);
  await eventually(async () => {
    const current = (await api('jobs/' + recovered.id)).result;
    return current.failures === 0 && current.last === 'success';
  }, 5000);
  assert.equal(alerts.length, 0);

  // Both windows end explicitly; the restart plus a settings write re-arms the persisted alarm.
  await mf.dispose();
  mf = undefined;
  const db = await openDatabase(persist);
  try { db.prepare('UPDATE maintenance SET ends = ?').run(Date.now() - 1); }
  finally { db.close(); }
  mf = await runtime({ persist, onFetch });
  api = await login(mf);
  assert.equal((await putSettings(api, (await api('settings')).result)).status, 200);
  await eventually(() => alerts.length >= 2, 5000);
  assert.ok(alerts.every(body => /Maintained job/.test(body)), JSON.stringify(alerts));
  assert.ok(alerts.some(body => /Maintained job failed/.test(body)));
  assert.ok(alerts.some(body => /has failed 2 times in a row/.test(body)));
  const deliveries = await eventually(async () => {
    const rows = (await api('notifications')).result.deliveries.filter(item => item.finished);
    return rows.length === 2 && rows;
  }, 5000);
  assert.deepEqual(deliveries.map(item => item.event).sort(), ['failure', 'repeated']);
  const recoveredTransitions = (await operationState(api)).transitions.filter(item => item.subject === recovered.id);
  assert.deepEqual(recoveredTransitions.map(item => item.event), ['recovery', 'failure']);
});

test('a late heartbeat ping that answers its deadline records the miss without an incident or alert', async t => {
  const persist = await mkdtemp(resolve('.wrangler', 'heartbeat-boundary-'));
  const alerts = [];
  const onFetch = async req => {
    if (new URL(req.url).pathname === '/notify') {
      alerts.push(await req.text());
      return new Response(null, { status: 204 });
    }
    return new Response(null, { status: 204 });
  };
  let mf = await runtime({ persist, onFetch });
  t.after(() => mf?.dispose());
  let api = await login(mf);
  await configureAlerts(api);
  const created = await api('heartbeats', 'POST', { name: 'Boundary task', interval: 5, grace: 0 });
  assert.equal(created.status, 201);
  const heartbeat = created.result.monitor;
  const token = created.result.token;
  await mf.dispose();
  mf = undefined;
  const db = await openDatabase(persist);
  const now = Date.now();
  const deadline = now - 1500;
  try {
    db.prepare("UPDATE heartbeats SET state = 'healthy', deadline = ?, last_ping = ?, last_recovered = NULL WHERE id = ?")
      .run(deadline, now - 6 * 60_000, heartbeat.id);
  } finally { db.close(); }
  mf = await runtime({ persist, onFetch });
  api = await login(mf);
  const response = await mf.dispatchFetch(origin + '/api/v1/heartbeat/' + heartbeat.id, {
    method: 'POST', headers: { authorization: 'Bearer ' + token },
  });
  assert.equal(response.status, 204);
  const detail = (await api('heartbeats/' + heartbeat.id)).result;
  assert.equal(detail.monitor.state, 'healthy');
  assert.deepEqual(detail.history.slice(0, 2).map(entry => entry.event), ['received', 'missed']);
  assert.equal(detail.history[1].id, undefined, 'the miss is history, not a failure transition');
  assert.equal(detail.monitor.lastMissed, deadline);
  assert.equal(detail.monitor.lastRecovered, null);
  const state = await operationState(api);
  assert.equal(state.transitions.filter(item => item.subject === heartbeat.id).length, 0);
  const incidents = (await api('incidents?state=resolved')).result;
  assert.equal(incidents.counts.open, 0);
  assert.deepEqual((await api('notifications')).result.deliveries, [], 'a miss answered by the same ping never pages anyone');
});

test('heartbeat timing edits preserve overdue health and incidents until a ping', async t => {
  const persist = await mkdtemp(resolve('.wrangler', 'heartbeat-overdue-edit-'));
  let mf = await runtime({ persist, onFetch: () => new Response(null, { status: 204 }) });
  t.after(() => mf?.dispose());
  let api = await login(mf);
  const created = await api('heartbeats', 'POST', { name: 'Overdue edit', interval: 5, grace: 0 });
  assert.equal(created.status, 201);
  const heartbeat = created.result;
  const page = await api('status-pages', 'POST', {
    title: 'Overdue service', slug: 'overdue-service', published: true,
    components: [{ sourceType: 'heartbeat', sourceId: heartbeat.monitor.id, label: 'External task' }],
  });
  assert.equal(page.status, 201);
  await mf.dispose();
  mf = undefined;
  const db = await openDatabase(persist);
  const now = Date.now();
  try {
    db.prepare("UPDATE heartbeats SET state = 'healthy', last_ping = ?, deadline = ? WHERE id = ?")
      .run(now - 6 * 60_000, now + 300, heartbeat.monitor.id);
  } finally { db.close(); }
  mf = await runtime({ persist, onFetch: () => new Response(null, { status: 204 }) });
  api = await login(mf);
  assert.equal((await api('session')).status, 200);
  await eventually(async () => (await api('heartbeats/' + heartbeat.monitor.id)).result.monitor.state === 'overdue', 5000);
  const openIncidents = (await api('incidents?state=open')).result;
  assert.equal(openIncidents.rows.filter(item => item.subject === heartbeat.monitor.id).length, 1);
  const current = (await api('heartbeats/' + heartbeat.monitor.id)).result;
  const edited = await api('heartbeats/' + heartbeat.monitor.id, 'PUT', {
    name: current.monitor.name, interval: 10, grace: 2, revision: current.monitor.revision,
  });
  assert.equal(edited.status, 200);
  assert.equal(edited.result.state, 'overdue');
  assert.ok(edited.result.deadline > Date.now());
  assert.equal(edited.result.revision, current.monitor.revision + 1);
  const afterEdit = (await api('heartbeats/' + heartbeat.monitor.id)).result;
  assert.equal(afterEdit.history[0].event, 'missed');
  const stale = await api('heartbeats/' + heartbeat.monitor.id, 'PUT', {
    name: current.monitor.name, interval: 20, grace: 2, revision: current.monitor.revision,
  });
  assert.equal(stale.status, 409);
  const statusDetail = (await api('status-pages/' + page.result.id)).result;
  assert.equal(statusDetail.componentHealth[page.result.components[0].id], 'Major Outage');
  assert.match(await (await mf.dispatchFetch(origin + '/status/overdue-service')).text(), /Major Outage/);
  assert.equal((await api('incidents?state=open')).result.rows.filter(item => item.subject === heartbeat.monitor.id).length, 1);

  const paused = await api('heartbeats/' + heartbeat.monitor.id + '/pause', 'POST');
  assert.equal(paused.result.state, 'paused');
  const resumed = await api('heartbeats/' + heartbeat.monitor.id + '/resume', 'POST');
  assert.equal(resumed.result.state, 'waiting');
  const ping = await mf.dispatchFetch(origin + '/api/v1/heartbeat/' + heartbeat.monitor.id, {
    method: 'POST', headers: { authorization: 'Bearer ' + heartbeat.token },
  });
  assert.equal(ping.status, 204);
  const recovered = await api('heartbeats/' + heartbeat.monitor.id);
  assert.equal(recovered.result.monitor.state, 'healthy');
  assert.equal(recovered.result.history[0].event, 'recovered');
  assert.equal((await api('incidents?state=open')).result.rows.filter(item => item.subject === heartbeat.monitor.id).length, 0);
  assert.equal((await api('incidents?state=resolved')).result.rows.filter(item => item.subject === heartbeat.monitor.id).length, 1);
});

test('explicit monitor settings and tag fallback drive incident thresholds', async t => {
  const persist = await mkdtemp(resolve('.wrangler', 'monitor-settings-'));
  let fail = true;
  const onFetch = () => new Response(null, { status: fail ? 503 : 204 });
  const mf = await runtime({ persist, onFetch });
  t.after(() => mf?.dispose());
  const api = await login(mf);
  const { result: prefs } = await api('settings');
  assert.equal((await putSettings(api, { ...prefs, allowlist: [receiver] })).status, 200);
  const schedule = { timezone: 'UTC', kind: { type: 'interval', minutes: 60 } };
  const createJob = async (name, input = {}) => {
    const response = await api('jobs', 'POST', {
      name, enabled: false, schedule, request: { url: 'https://' + receiver + '/' + name.replace(/\s/g, '-') }, ...input,
    });
    assert.equal(response.status, 201);
    return response.result;
  };
  const explicit = await createJob('Explicit thresholds', {
    monitor: { enabled: true, failureThreshold: 3, recoveryThreshold: 2 },
  });
  assert.deepEqual(explicit.monitor, { enabled: true, failureThreshold: 3, recoveryThreshold: 2, source: 'explicit' });
  const tagged = await createJob('Tagged monitor', { tags: ['MONITOR'] });
  assert.deepEqual(tagged.monitor, { enabled: true, failureThreshold: 2, recoveryThreshold: 1, source: 'tag' });
  const unconfigured = await createJob('Unconfigured monitor');
  assert.deepEqual(unconfigured.monitor, { enabled: false, failureThreshold: 2, recoveryThreshold: 1, source: 'none' });
  const jobPath = job => 'jobs/' + job.id;
  const run = async job => assert.equal((await api(jobPath(job) + '/run', 'POST')).status, 202);
  const waitFailures = (job, count) => eventually(async () => (await api(jobPath(job))).result.failures === count, 5000);
  const incidentsOf = async job => (await operationState(api)).incidents.filter(item => item.subject === job.id);

  fail = true;
  await run(explicit);
  await waitFailures(explicit, 1);
  await run(explicit);
  await waitFailures(explicit, 2);
  assert.equal((await incidentsOf(explicit)).length, 0);
  await run(explicit);
  await waitFailures(explicit, 3);
  let open = await incidentsOf(explicit);
  assert.equal(open.length, 1);
  assert.equal(open[0].resolved, null);
  fail = false;
  await run(explicit);
  await eventually(async () => (await api(jobPath(explicit))).result.failures === 0, 5000);
  open = await incidentsOf(explicit);
  assert.equal(open.length, 1);
  assert.equal(open[0].resolved, null);
  await run(explicit);
  await eventually(async () => {
    const current = await incidentsOf(explicit);
    return current.length === 1 && current[0].resolved > 0;
  }, 5000);

  fail = true;
  await run(tagged);
  await waitFailures(tagged, 1);
  assert.equal((await incidentsOf(tagged)).length, 0);
  await run(tagged);
  await waitFailures(tagged, 2);
  open = await incidentsOf(tagged);
  assert.equal(open.length, 1);
  assert.equal(open[0].resolved, null);
  fail = false;
  await run(tagged);
  open = await eventually(async () => {
    const current = await incidentsOf(tagged);
    return current.length === 1 && current[0].resolved > 0 && current;
  }, 5000);
  assert.ok(open[0].resolved);
});

test('legacy monitor aliases remain enrolled, editable, and overridable by explicit settings', async t => {
  const persist = await mkdtemp(resolve('.wrangler', 'monitor-legacy-'));
  let fail = true;
  const onFetch = () => new Response(null, { status: fail ? 503 : 204 });
  let mf = await runtime({ persist, onFetch });
  t.after(() => mf?.dispose());
  let api = await login(mf);
  const { result: prefs } = await api('settings');
  assert.equal((await putSettings(api, { ...prefs, allowlist: [receiver] })).status, 200);
  const legacy = (await api('jobs', 'POST', {
    name: 'Legacy alias', enabled: false,
    schedule: { timezone: 'UTC', kind: { type: 'interval', minutes: 60 } },
    request: { url: 'https://' + receiver + '/legacy' },
  })).result;
  assert.deepEqual(legacy.monitor, { enabled: false, failureThreshold: 2, recoveryThreshold: 1, source: 'none' });
  await mf.dispose();
  mf = undefined;
  const db = await openDatabase(persist);
  try {
    db.prepare('INSERT INTO job_monitors VALUES (?, ?, ?)').run(crypto.randomUUID(), legacy.id, 'Legacy alias');
  } finally { db.close(); }
  mf = await runtime({ persist, onFetch });
  api = await login(mf);
  const jobPath = 'jobs/' + legacy.id;
  const run = async () => assert.equal((await api(jobPath + '/run', 'POST')).status, 202);
  const waitFailures = count => eventually(async () => (await api(jobPath)).result.failures === count, 5000);
  const incidentsOf = async () => (await operationState(api)).incidents.filter(item => item.subject === legacy.id);
  const migrated = (await api(jobPath)).result;
  assert.deepEqual(migrated.monitor, { enabled: true, failureThreshold: 2, recoveryThreshold: 1, source: 'legacy' });
  fail = true;
  await run();
  await waitFailures(1);
  assert.equal((await incidentsOf()).length, 0);
  await run();
  await waitFailures(2);
  let open = await incidentsOf();
  assert.equal(open.length, 1);
  assert.equal(open[0].resolved, null);
  const saved = await api(jobPath, 'PUT', {
    name: 'Legacy alias renamed', description: migrated.description, tags: migrated.tags,
    enabled: migrated.enabled, schedule: migrated.schedule, missed: migrated.missed,
    notificationMode: migrated.notificationMode, notificationIds: migrated.notificationIds,
    events: migrated.events, threshold: migrated.threshold, revision: migrated.revision,
  });
  assert.equal(saved.status, 200);
  assert.deepEqual(saved.result.monitor, { enabled: true, failureThreshold: 2, recoveryThreshold: 1, source: 'legacy' });
  const disabled = await api(jobPath, 'PUT', {
    name: saved.result.name, description: saved.result.description, tags: saved.result.tags,
    enabled: saved.result.enabled, schedule: saved.result.schedule, missed: saved.result.missed,
    notificationMode: saved.result.notificationMode, notificationIds: saved.result.notificationIds,
    events: saved.result.events, threshold: saved.result.threshold, revision: saved.result.revision,
    monitor: { enabled: false, failureThreshold: 2, recoveryThreshold: 1 },
  });
  assert.equal(disabled.status, 200);
  assert.deepEqual(disabled.result.monitor, { enabled: false, failureThreshold: 2, recoveryThreshold: 1, source: 'explicit' });
  open = await incidentsOf();
  assert.equal(open.length, 1);
  assert.ok(open[0].resolved);
});

test('queued alert retries honor current policy and keep the original webhook event ID', async t => {
  const persist = await mkdtemp(resolve('.wrangler', 'alert-policy-retry-'));
  const seen = new Map();
  const onFetch = async request => {
    if (new URL(request.url).pathname !== '/notify') return new Response(null, { status: 503 });
    const payload = await request.json();
    const attempts = seen.get(payload.subject) ?? [];
    attempts.push(payload);
    seen.set(payload.subject, attempts);
    return new Response(null, { status: attempts.length === 1 ? 503 : 204 });
  };
  let mf = await runtime({ persist, onFetch });
  t.after(() => mf?.dispose());
  let api = await login(mf);
  await configureAlerts(api);
  const jobInput = { enabled: false, schedule: { timezone: 'UTC', kind: { type: 'interval', minutes: 60 } },
    request: { url: 'https://' + receiver + '/job', retries: 0 } };
  const job = (await api('jobs', 'POST', { ...jobInput, name: 'Disable job alerts' })).result;
  const retryJob = (await api('jobs', 'POST', { ...jobInput, name: 'Retry job alerts' })).result;
  const heartbeat = (await api('heartbeats', 'POST', { name: 'Disable heartbeat alerts', interval: 60, grace: 2 })).result;
  for (const current of [job, retryJob]) assert.equal((await api('jobs/' + current.id + '/run', 'POST')).status, 202);
  assert.equal((await mf.dispatchFetch(origin + '/api/v1/heartbeat/' + heartbeat.monitor.id + '/fail', {
    method: 'POST', headers: { authorization: 'Bearer ' + heartbeat.token },
  })).status, 204);
  const queued = await eventually(async () => {
    const { result } = await api('notifications/deliveries');
    return result.deliveries.length === 3 && result.deliveries.every(item => item.tries === 1 && !item.finished && item.error) && result.deliveries;
  });
  for (const item of queued) assert.ok(item.due - Date.now() > 20_000, 'the first failure defers delivery for 30 seconds');
  const current = (await api('jobs/' + job.id)).result;
  assert.equal((await api('jobs/' + job.id, 'PUT', { ...current, request: undefined, notificationMode: 'off' })).status, 200);
  const state = (await api('heartbeats/' + heartbeat.monitor.id)).result.monitor;
  assert.equal((await api('heartbeats/' + heartbeat.monitor.id, 'PUT', { ...state, notificationMode: 'off' })).status, 200);
  await mf.dispose();
  mf = undefined;
  const db = await openDatabase(persist);
  try { db.prepare('UPDATE deliveries SET due = ? WHERE finished IS NULL').run(Date.now() - 1); }
  finally { db.close(); }
  mf = await runtime({ persist, onFetch });
  api = await login(mf);
  await putSettings(api, (await api('settings')).result);
  const finished = await eventually(async () => {
    const { result } = await api('notifications/deliveries');
    return result.deliveries.length === 3 && result.deliveries.every(item => item.finished) && result.deliveries;
  });
  assert.equal(seen.get(job.id).length, 1);
  assert.equal(seen.get(heartbeat.monitor.id).length, 1);
  assert.equal(finished.filter(item => item.tries === 1 && /policy changed/.test(item.error)).length, 2);
  const attempts = seen.get(retryJob.id);
  assert.equal(attempts.length, 2);
  assert.ok(attempts[0].eventId);
  assert.equal(attempts[1].eventId, attempts[0].eventId);
  assert.equal(finished.filter(item => item.tries === 2 && !item.error).length, 1);
});

test('queued failure deliveries are suppressed after recovery and destination edits', async t => {
  const persist = await mkdtemp(resolve('.wrangler', 'monitor-delivery-'));
  let jobFails = true;
  let notifyFails = true;
  const notifyBodies = [];
  const onFetch = async req => {
    if (new URL(req.url).pathname === '/notify') {
      if (notifyFails) {
        notifyFails = false;
        return new Response('busy', { status: 503 });
      }
      notifyBodies.push(await req.text());
      return new Response(null, { status: 204 });
    }
    return new Response(null, { status: jobFails ? 503 : 204 });
  };
  let mf = await runtime({ persist, onFetch });
  t.after(() => mf?.dispose());
  let api = await login(mf);
  await configureAlerts(api);
  const created = await api('jobs', 'POST', {
    name: 'Delivery job', enabled: false, schedule: { timezone: 'UTC', kind: { type: 'interval', minutes: 60 } },
    request: { url: 'https://' + receiver + '/job' },
  });
  assert.equal(created.status, 201);
  const job = created.result;
  const jobPath = 'jobs/' + job.id;
  assert.equal((await api(jobPath + '/run', 'POST')).status, 202);
  await eventually(async () => (await api(jobPath)).result.failures === 1, 5000);
  await eventually(async () => {
    const data = (await api('notifications')).result;
    return data.deliveries.some(item => item.event === 'failure' && item.tries === 1 && item.finished === null);
  }, 5000);
  jobFails = false;
  assert.equal((await api(jobPath + '/run', 'POST')).status, 202);
  await eventually(async () => {
    const current = (await api(jobPath)).result;
    return current.failures === 0 && current.last === 'success';
  }, 5000);
  await eventually(() => notifyBodies.length === 1, 5000);
  assert.match(notifyBodies[0], /recovered/);
  await mf.dispose();
  mf = undefined;
  const db = await openDatabase(persist);
  try {
    const pending = db.prepare("SELECT id, event_id AS eventId FROM deliveries WHERE event = 'failure' AND finished IS NULL").all();
    assert.equal(pending.length, 1);
    assert.ok(pending[0].eventId);
    db.prepare("UPDATE deliveries SET due = ? WHERE event = 'failure' AND finished IS NULL").run(Date.now() - 1000);
  } finally { db.close(); }
  mf = await runtime({ persist, onFetch });
  api = await login(mf);
  assert.equal((await api('session')).status, 200);
  const suppressed = await eventually(async () => {
    const data = (await api('notifications')).result;
    const delivery = data.deliveries.find(item => item.event === 'failure');
    return delivery && delivery.finished && /superseded/.test(delivery.error ?? '') && delivery;
  }, 5000);
  assert.equal(suppressed.tries, 1);
  await mf.dispose();
  mf = undefined;
  const checked = await openDatabase(persist);
  try {
    const delivery = checked.prepare("SELECT error, finished FROM deliveries WHERE event = 'failure'").get();
    assert.match(delivery.error, /superseded/);
    assert.ok(delivery.finished);
  } finally { checked.close(); }
  assert.equal(notifyBodies.length, 1);

  const secondPersist = await mkdtemp(resolve('.wrangler', 'monitor-delivery-edit-'));
  let destinationFails = true;
  const destinationBodies = [];
  const onEditFetch = async req => {
    if (new URL(req.url).pathname === '/notify') {
      if (destinationFails) {
        destinationFails = false;
        return new Response('busy', { status: 503 });
      }
      destinationBodies.push(await req.text());
      return new Response(null, { status: 204 });
    }
    return new Response(null, { status: 503 });
  };
  let second = await runtime({ persist: secondPersist, onFetch: onEditFetch });
  api = await login(second);
  await configureAlerts(api);
  const target = (await api('notifications')).result.targets[0];
  const secondJob = (await api('jobs', 'POST', {
    name: 'Destination edit job', enabled: false,
    schedule: { timezone: 'UTC', kind: { type: 'interval', minutes: 60 } },
    request: { url: 'https://' + receiver + '/job' },
  })).result;
  assert.equal((await api('jobs/' + secondJob.id + '/run', 'POST')).status, 202);
  await eventually(async () => (await api('jobs/' + secondJob.id)).result.failures === 1, 5000);
  await eventually(async () => {
    const data = (await api('notifications')).result;
    return data.deliveries.some(item => item.event === 'failure' && item.tries === 1 && item.finished === null);
  }, 5000);
  assert.equal((await api('notifications/' + target.id, 'PUT', { name: 'Fixture renamed' })).status, 200);
  await second.dispose();
  second = undefined;
  const editDb = await openDatabase(secondPersist);
  try {
    editDb.prepare("UPDATE deliveries SET due = ? WHERE event = 'failure' AND finished IS NULL").run(Date.now() - 1000);
  } finally { editDb.close(); }
  second = await runtime({ persist: secondPersist, onFetch: onEditFetch });
  api = await login(second);
  assert.equal((await api('session')).status, 200);
  await eventually(async () => {
    const data = (await api('notifications')).result;
    const delivery = data.deliveries.find(item => item.event === 'failure');
    return delivery && delivery.finished && /destination changed/.test(delivery.error ?? '');
  }, 5000);
  assert.equal(destinationBodies.length, 0);
  await second.dispose();
  second = undefined;
  const finalDb = await openDatabase(secondPersist);
  try {
    const delivery = finalDb.prepare("SELECT error, finished FROM deliveries WHERE event = 'failure'").get();
    assert.match(delivery.error, /destination changed/);
    assert.ok(delivery.finished);
  } finally { finalDb.close(); }
});

test('maintenance suppresses an already-queued failure and re-delivers it after the window', async t => {
  const persist = await mkdtemp(resolve('.wrangler', 'monitor-maintenance-queue-'));
  const alerts = [];
  const onFetch = async req => {
    if (new URL(req.url).pathname === '/notify') {
      alerts.push(await req.text());
      return new Response(null, { status: 204 });
    }
    return new Response(null, { status: 503 });
  };
  let mf = await runtime({ persist, onFetch });
  t.after(() => mf?.dispose());
  let api = await login(mf);
  await configureAlerts(api);
  const job = (await api('jobs', 'POST', {
    name: 'Queued failure job', enabled: false,
    schedule: { timezone: 'UTC', kind: { type: 'interval', minutes: 60 } },
    request: { url: 'https://' + receiver + '/job' },
  })).result;
  assert.equal((await api('jobs/' + job.id + '/run', 'POST')).status, 202);
  await eventually(async () => (await api('jobs/' + job.id)).result.failures === 1, 5000);
  await eventually(async () => {
    const data = (await api('notifications')).result;
    const delivery = data.deliveries.find(item => item.event === 'failure');
    return delivery && delivery.finished && delivery;
  }, 5000);
  await mf.dispose();
  mf = undefined;
  alerts.length = 0;
  const db = await openDatabase(persist);
  const now = Date.now();
  try {
    const delivery = db.prepare("SELECT id FROM deliveries WHERE event = 'failure' ORDER BY due DESC LIMIT 1").get();
    assert.ok(delivery);
    db.prepare("UPDATE deliveries SET finished = NULL, lease = NULL, lease_until = NULL, tries = 0, error = NULL, due = ? WHERE id = ?")
      .run(now - 1000, delivery.id);
    db.prepare('INSERT INTO maintenance (id, name, subjects, starts, ends) VALUES (?, ?, ?, ?, ?)')
      .run(crypto.randomUUID(), 'Active window', JSON.stringify([job.id]), now - 1000, now + 2500);
  } finally { db.close(); }
  mf = await runtime({ persist, onFetch });
  api = await login(mf);
  assert.equal((await api('session')).status, 200);
  await eventually(async () => {
    const data = (await api('notifications')).result;
    const delivery = data.deliveries.find(item => item.event === 'failure');
    return delivery && delivery.finished && delivery.error === 'Suppressed by maintenance' && delivery;
  }, 5000);
  assert.equal(alerts.length, 0);
  await eventually(() => alerts.length >= 1, 5000);
  assert.match(alerts[0], /Queued failure job failed/);
  const delivered = await eventually(async () => {
    const rows = (await api('notifications')).result.deliveries.filter(item => item.event === 'failure' && item.finished && !item.error);
    return rows.length === 1 && rows;
  }, 5000);
  assert.equal(delivered.length, 1, 'the reevaluated failure is delivered exactly once');
  assert.equal(alerts.length, 1);
});

test('repeated-only defaults expose heartbeat gaps and stay silent while other policies alert', async t => {
  const persist = await mkdtemp(resolve('.wrangler', 'monitor-repeated-'));
  const alerts = [];
  const onFetch = async req => {
    if (new URL(req.url).pathname === '/notify') {
      alerts.push(await req.text());
      return new Response(null, { status: 204 });
    }
    return new Response(null, { status: 204 });
  };
  let mf = await runtime({ persist, onFetch });
  t.after(() => mf?.dispose());
  let api = await login(mf);
  await configureAlerts(api);
  const target = (await api('notifications')).result.targets[0];
  assert.equal((await api('notifications/defaults', 'PUT', {
    notificationIds: [target.id], events: ['repeated'], threshold: 2,
  })).status, 200);
  const silent = await api('heartbeats', 'POST', { name: 'Repeated-only default', interval: 5, grace: 0 });
  assert.equal(silent.status, 201);
  const silentMonitor = silent.result.monitor;
  assert.deepEqual(silentMonitor.effectiveEvents, []);
  assert.match(silentMonitor.notificationWarning, /never send failure alerts/);
  const listed = (await api('heartbeats')).result.find(item => item.id === silentMonitor.id);
  assert.match(listed.notificationWarning, /never send failure alerts/);
  const recoveryOnly = await api('heartbeats', 'POST', {
    name: 'Recovery-only custom', interval: 5, grace: 0, notificationMode: 'custom',
    notificationIds: [target.id], notificationEvents: ['recovery'],
  });
  assert.equal(recoveryOnly.status, 201);
  assert.deepEqual(recoveryOnly.result.monitor.effectiveEvents, ['recovery']);
  assert.match(recoveryOnly.result.monitor.notificationWarning, /Failure alerts are not selected/);
  const failureOnly = await api('heartbeats', 'POST', {
    name: 'Failure-only custom', interval: 5, grace: 0, notificationMode: 'custom',
    notificationIds: [target.id], notificationEvents: ['failure'],
  });
  assert.equal(failureOnly.status, 201);
  assert.deepEqual(failureOnly.result.monitor.effectiveEvents, ['failure']);
  assert.equal(failureOnly.result.monitor.notificationWarning, null);
  const failureId = failureOnly.result.monitor.id;
  const renamed = await api('heartbeats/' + recoveryOnly.result.monitor.id, 'PUT', {
    name: 'Recovery-only renamed', interval: 5, grace: 0, revision: recoveryOnly.result.monitor.revision,
  });
  assert.equal(renamed.status, 200);
  assert.deepEqual(renamed.result.notificationEvents, ['recovery']);
  await mf.dispose();
  mf = undefined;
  const db = await openDatabase(persist);
  const now = Date.now();
  try {
    db.prepare("UPDATE heartbeats SET state = 'healthy', last_ping = ?, deadline = ? WHERE id IN (?, ?)")
      .run(now - 6 * 60_000, now + 300, silentMonitor.id, failureId);
  } finally { db.close(); }
  mf = await runtime({ persist, onFetch });
  api = await login(mf);
  assert.equal((await api('session')).status, 200);
  await eventually(async () => {
    const state = await operationState(api);
    return state.heartbeats.find(item => item.id === silentMonitor.id).state === 'overdue' &&
      state.heartbeats.find(item => item.id === failureId).state === 'overdue';
  }, 5000);
  await eventually(() => alerts.length >= 1, 5000);
  assert.equal(alerts.length, 1);
  assert.match(alerts[0], /Failure-only custom missed its heartbeat deadline/);
  const state = await operationState(api);
  assert.equal(state.heartbeats.find(item => item.id === silentMonitor.id).state, 'overdue');
  assert.equal(state.transitions.filter(item => item.subject === silentMonitor.id).length, 1);
});

test('incident pagination reaches every open incident with stable counts and keyset cursors', async t => {
  const persist = await mkdtemp(resolve('.wrangler', 'monitor-incidents-'));
  let mf = await runtime({ persist, onFetch: () => new Response(null, { status: 204 }) });
  t.after(() => mf?.dispose());
  let api = await login(mf);
  await mf.dispose();
  mf = undefined;
  const db = await openDatabase(persist);
  const base = Date.now() - 100_000;
  try {
    const insert = db.prepare('INSERT INTO incidents (id, subject, name, opened, acknowledged, resolved) VALUES (?, ?, ?, ?, ?, ?)');
    db.exec('BEGIN');
    for (let index = 0; index < 57; index++) {
      insert.run(crypto.randomUUID(), crypto.randomUUID(), 'Open ' + index, base + index * 1000, null, null);
    }
    for (let index = 0; index < 2; index++) {
      const opened = base - index * 1000;
      insert.run(crypto.randomUUID(), crypto.randomUUID(), 'Resolved ' + index, opened, null, opened + 500);
    }
    db.exec('COMMIT');
  } finally { db.close(); }
  mf = await runtime({ persist, onFetch: () => new Response(null, { status: 204 }) });
  api = await login(mf);
  const first = await api('incidents?state=open');
  assert.equal(first.status, 200);
  assert.equal(first.result.rows.length, 50);
  assert.ok(first.result.next);
  assert.equal(first.result.counts.open, 57);
  assert.equal(first.result.counts.resolved, 2);
  const second = await api('incidents?state=open&cursor=' + encodeURIComponent(first.result.next));
  assert.equal(second.status, 200);
  assert.equal(second.result.rows.length, 7);
  assert.equal(second.result.next, null);
  const all = [...first.result.rows, ...second.result.rows];
  assert.equal(new Set(all.map(item => item.id)).size, 57);
  for (let index = 1; index < all.length; index++) assert.ok(all[index - 1].opened >= all[index].opened);
  assert.equal(all[56].name, 'Open 0');
  const acknowledged = await api('incidents/' + all[56].id + '/acknowledge', 'POST');
  assert.equal(acknowledged.status, 200);
  assert.ok(acknowledged.result.acknowledged);
  const resolved = await api('incidents?state=resolved');
  assert.equal(resolved.result.rows.length, 2);
  assert.equal(resolved.result.counts.open, 57);
  const legacy = (await api('monitoring')).result;
  assert.equal(legacy.incidents.length, 50);
  assert.equal(legacy.openCount, 57);
  assert.equal(legacy.resolvedCount, 2);
  assert.ok(legacy.incidentNext);
  const alias = await api('monitoring/incidents?state=open&limit=10');
  assert.equal(alias.status, 200);
  assert.equal(alias.result.rows.length, 10);
  assert.ok(alias.result.next);
  assert.equal((await api('incidents?state=bogus')).status, 400);
  assert.equal((await api('incidents?cursor=bogus')).status, 400);
});

test('heartbeat failures are rate limited per client IP hash without blocking other clients', async t => {
  const persist = await mkdtemp(resolve('.wrangler', 'heartbeat-limit-'));
  let mf = await runtime({ persist, onFetch: () => new Response(null, { status: 204 }) });
  t.after(() => mf?.dispose());
  let api = await login(mf);
  const created = await api('heartbeats', 'POST', { name: 'Rate limited', interval: 5, grace: 0 });
  assert.equal(created.status, 201);
  const id = created.result.monitor.id;
  const token = created.result.token;
  const wrong = 'A'.repeat(43);
  if (Date.now() % 60_000 > 55_000) await new Promise(resolve => setTimeout(resolve, 60_000 - (Date.now() % 60_000) + 50));
  const ping = (value, address) => mf.dispatchFetch(origin + '/api/v1/heartbeat/' + id, {
    method: 'POST', headers: { authorization: 'Bearer ' + value, 'cf-connecting-ip': address },
  });
  for (let index = 0; index < 30; index++) assert.equal((await ping(wrong, '203.0.113.9')).status, 401);
  assert.equal((await ping(wrong, '203.0.113.9')).status, 429);
  assert.equal((await ping(wrong, '203.0.113.10')).status, 401);
  assert.equal((await ping(token, '203.0.113.10')).status, 204);
  assert.equal((await ping(token, '203.0.113.9')).status, 429);
  await mf.dispose();
  mf = undefined;
  const db = await openDatabase(persist);
  try {
    const key = createHash('sha256').update('croncoil-heartbeat:203.0.113.9').digest('base64');
    const row = db.prepare('SELECT client, count FROM heartbeat_failures WHERE client = ?').get(key);
    assert.equal(row.count, 30);
    assert.equal(db.prepare("SELECT COUNT(*) AS count FROM heartbeat_failures WHERE client LIKE '%203.0.113%'").get().count, 0);
  } finally { db.close(); }
});
