import assert from 'node:assert/strict';
import { mkdtemp } from 'node:fs/promises';
import { resolve } from 'node:path';
import { before, test } from 'node:test';
import { parseCurl } from '../src/curl.ts';
import { bundleWorker, eventually, owner, putSettings, receiver, runtime, sessionClient } from './runtime.mjs';

before(bundleWorker);

test('parseCurl extracts method, URL, query, headers, auth, and body', () => {
  const post = parseCurl(`curl -X POST "https://api.example.com/v1/hooks?env=prod" \\
    -H "Authorization: Bearer secret-tok" \\
    -H "Content-Type: application/json" \\
    -H "X-Custom: yes" \\
    -d '{"ok":true}' -L -m 15`);
  assert.equal(post.method, 'POST');
  assert.equal(post.url, 'https://api.example.com/v1/hooks?env=prod');
  assert.deepEqual(post.auth, { type: 'bearer', token: 'secret-tok', username: '', password: '' });
  assert.deepEqual(post.headers, [['X-Custom', 'yes']]);
  assert.deepEqual(post.body, { type: 'json', value: '{"ok":true}' });
  assert.equal(post.follow, true);
  assert.equal(post.timeout, 15000);

  const basic = parseCurl('curl -u alice:pw123 https://api.example.com/status');
  assert.equal(basic.method, 'GET');
  assert.deepEqual(basic.auth, { type: 'basic', token: '', username: 'alice', password: 'pw123' });
  assert.throws(() => parseCurl('curl -X TRACE https://api.example.com/'), /supported HTTP method/);
  assert.throws(() => parseCurl('curl -I https://api.example.com/'), /unsupported cURL options/);
  assert.throws(() => parseCurl('curl -d @request.json https://api.example.com/'), /Paste the request body/);
  assert.deepEqual(parseCurl("curl --data-urlencode 'label=a&b' https://api.example.com/").body,
    { type: 'form', value: 'label=a%26b' });
});

test('usage views, readiness report, test requests, bulk controls, import/export, and webhook triggers work end-to-end', async t => {
  const persist = await mkdtemp(resolve('.wrangler', 'extensions-'));
  const received = [];
  const mf = await runtime({
    persist,
    onFetch: async req => {
      const url = new URL(req.url);
      if (url.pathname === '/test-echo') {
        return Response.json({ echoed: await req.text(), auth: req.headers.get('authorization') });
      }
      if (url.pathname === '/hook') {
        received.push(await req.json());
        return new Response(null, { status: 204 });
      }
      return new Response('ok', { status: 200 });
    },
  });
  t.after(() => mf.dispose());
  const api = sessionClient(mf);
  assert.equal((await api('login', 'POST', { token: owner })).status, 200);
  const { result: prefs } = await api('settings');
  assert.equal((await putSettings(api, { ...prefs, allowlist: [receiver] })).status, 200);

  // Richer readiness report
  const readiness = await api('readiness');
  assert.equal(readiness.status, 200);
  assert.equal(readiness.result.ready, true);
  assert.equal(readiness.result.encryptionKeyValid, true);
  assert.equal(readiness.result.storageOk, true);
  assert.equal(readiness.result.schemaVersion, 30);
  const leanOverview = await api('analytics?dashboard=1&activity=1&usage=0');
  assert.equal(leanOverview.status, 200);
  assert.equal(leanOverview.result.usage, undefined);
  assert.ok(leanOverview.result.monitoring);
  assert.ok((await api('analytics?dashboard=1&activity=1')).result.usage);

  // Test request (unsaved draft) does not create runs
  const draftTest = await api('jobs/test', 'POST', {
    request: { method: 'POST', url: `https://${receiver}/test-echo`, body: { type: 'json', value: '{"ping":1}' }, auth: { type: 'bearer', token: 'abc' } },
  });
  assert.equal(draftTest.status, 200);
  assert.equal(draftTest.result.ok, true);
  assert.equal(draftTest.result.status, 200);

  // Create two jobs
  const baseSchedule = { kind: { type: 'interval', minutes: 10, anchor: Date.now() }, timezone: 'UTC', start: null, end: null };
  const j1 = await api('jobs', 'POST', {
    name: 'Ext Job 1', description: '', tags: [], enabled: true, schedule: baseSchedule, missed: 'skip',
    notificationMode: 'default', notificationIds: [], events: ['failure'], threshold: 2,
    request: { method: 'POST', url: `https://${receiver}/test-echo`, auth: { type: 'bearer', token: 'secret-keep' } },
  });
  assert.equal(j1.status, 201);
  const j2 = await api('jobs', 'POST', {
    name: 'Ext Job 2', description: '', tags: [], enabled: true, schedule: baseSchedule, missed: 'skip',
    notificationMode: 'default', notificationIds: [], events: ['failure'], threshold: 2,
    request: { method: 'GET', url: `https://${receiver}/ok` },
  });
  assert.equal(j2.status, 201);

  // Test saved job preserves encrypted auth without creating a run
  const savedTest = await api(`jobs/${j1.result.id}/test`, 'POST', { request: {} });
  assert.equal(savedTest.status, 200);
  assert.equal(savedTest.result.ok, true);
  const runsBefore = await api(`jobs/${j1.result.id}/runs`);
  assert.equal(runsBefore.result.rows.length, 0);

  // Bounded scheduler & job usage views
  const usage = await api('usage');
  assert.equal(usage.status, 200);
  assert.equal(usage.result.jobs, 2);
  assert.equal(usage.result.activeJobs, 2);
  const jobUsage = await api(`usage?job=${j1.result.id}`);
  assert.equal(jobUsage.status, 200);
  assert.equal(jobUsage.result.jobId, j1.result.id);
  assert.equal(jobUsage.result.runsInRetention, 0);

  // Bulk pause & resume
  const bulkPause = await api('jobs/bulk', 'POST', { ids: [j1.result.id, j2.result.id], action: 'pause' });
  assert.equal(bulkPause.status, 200);
  assert.equal(bulkPause.result.updated, 2);
  assert.equal((await api(`jobs/${j1.result.id}`)).result.enabled, false);

  const bulkResume = await api('jobs/bulk', 'POST', { ids: [j1.result.id], action: 'resume' });
  assert.equal(bulkResume.status, 200);
  assert.equal(bulkResume.result.updated, 1);

  // Webhook trigger token: generate, trigger, revoke
  const trig = await api(`jobs/${j1.result.id}/trigger-token`, 'POST');
  assert.equal(trig.status, 200);
  assert.ok(trig.result.token);
  const badTrig = await mf.dispatchFetch(`https://croncoil.example.com/api/v1/trigger/${j1.result.id}`, {
    method: 'POST', headers: { authorization: 'Bearer wrong-token-000000000000000000' },
  });
  assert.equal(badTrig.status, 401);
  const okTrig = await mf.dispatchFetch(`https://croncoil.example.com/api/v1/trigger/${j1.result.id}`, {
    method: 'POST', headers: { authorization: `Bearer ${trig.result.token}` },
  });
  assert.equal(okTrig.status, 202);
  const { id: triggeredRunId } = await okTrig.json();
  const triggeredRun = await eventually(async () => (await api(`jobs/${j1.result.id}/runs?source=manual`))
    .result.rows.find(run => run.id === triggeredRunId));
  assert.equal(triggeredRun.source, 'manual');
  assert.equal(triggeredRun.triggeredBy, 'webhook');

  assert.equal((await api(`jobs/${j1.result.id}/trigger-token`, 'DELETE')).status, 200);
  const revokedTrig = await mf.dispatchFetch(`https://croncoil.example.com/api/v1/trigger/${j1.result.id}`, {
    method: 'POST', headers: { authorization: `Bearer ${trig.result.token}` },
  });
  assert.equal(revokedTrig.status, 401);

  // Export & Import (secrets omitted from export, imported jobs start paused)
  const exported = await api('export');
  assert.equal(exported.status, 200);
  assert.equal(exported.result.jobs.length, 2);
  assert.equal(JSON.stringify(exported.result).includes('secret-keep'), false);
  const imported = await api('import', 'POST', {
    jobs: [{ ...exported.result.jobs[1], name: 'Imported Job' }],
    heartbeats: [{ name: 'Imported Heartbeat', interval: 5, grace: 1 }],
  });
  assert.equal(imported.status, 200);
  assert.equal(imported.result.importedJobs, 0, 'an export without request configuration is refused');
  assert.equal(imported.result.skippedJobs, 1);
  assert.match(imported.result.errors[0], /request configuration is required/);
  assert.equal(imported.result.importedHeartbeats, 1);
  const heartbeats = (await api('heartbeats')).result;
  const restored = heartbeats.find(heartbeat => heartbeat.name === 'Imported Heartbeat');
  assert.equal(restored.state, 'disabled');
  assert.equal(restored.deadline, null);
  const allJobs = await api('jobs');
  assert.equal(allJobs.result.length, 2);

  // Bulk delete
  const bulkDel = await api('jobs/bulk', 'POST', { ids: [j2.result.id], action: 'delete' });
  assert.equal(bulkDel.status, 200);
  assert.equal(bulkDel.result.updated, 1);
});

test('heartbeat start/success/fail reporting and structured webhook events work', async t => {
  const persist = await mkdtemp(resolve('.wrangler', 'hb-events-'));
  const webhooks = [];
  const mf = await runtime({
    persist,
    onFetch: async req => {
      webhooks.push(await req.json());
      return new Response(null, { status: 204 });
    },
  });
  t.after(() => mf.dispose());
  const api = sessionClient(mf);
  assert.equal((await api('login', 'POST', { token: owner })).status, 200);
  const { result: prefs } = await api('settings');
  assert.equal((await putSettings(api, { ...prefs, allowlist: [receiver] })).status, 200);

  const target = await api('notifications', 'POST', {
    type: 'webhook', name: 'Ops Hook', url: `https://${receiver}/webhook`,
  });
  assert.equal(target.status, 201);

  const testHook = await api(`notifications/${target.result.id}/test`, 'POST');
  assert.equal(testHook.status, 200);
  assert.equal(webhooks.length, 1);
  assert.equal(webhooks[0].event, 'test');
  assert.equal(webhooks[0].subjectType, 'test');

  const hb = await api('heartbeats', 'POST', {
    name: 'Nightly Backup', interval: 10, grace: 2,
    notificationMode: 'custom', notificationIds: [target.result.id], notificationEvents: ['failure', 'recovery'],
  });
  assert.equal(hb.status, 201);
  const hbId = hb.result.monitor.id;
  const hbToken = hb.result.token;

  const startRes = await mf.dispatchFetch(`http://127.0.0.1/api/v1/heartbeat/${hbId}/start`, {
    method: 'POST', headers: { authorization: `Bearer ${hbToken}` },
  });
  assert.equal(startRes.status, 204);

  const failRes = await mf.dispatchFetch(`http://127.0.0.1/api/v1/heartbeat/${hbId}/fail`, {
    method: 'POST', headers: { authorization: `Bearer ${hbToken}` },
  });
  assert.equal(failRes.status, 204);

  const detailAfterFail = await api(`heartbeats/${hbId}`);
  assert.equal(detailAfterFail.result.monitor.state, 'overdue');
  assert.ok(detailAfterFail.result.monitor.lastStart > 0);
  assert.deepEqual(detailAfterFail.result.history.slice(0, 2).map(e => e.event), ['failed', 'started']);

  const okRes = await mf.dispatchFetch(`http://127.0.0.1/api/v1/heartbeat/${hbId}/success`, {
    method: 'POST', headers: { authorization: `Bearer ${hbToken}` },
  });
  assert.equal(okRes.status, 204);
  const detailAfterOk = await api(`heartbeats/${hbId}`);
  assert.equal(detailAfterOk.result.monitor.state, 'healthy');
  assert.equal(detailAfterOk.result.history[0].event, 'recovered');
});
