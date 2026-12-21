// Regression coverage for Code Review 2 backend findings (__local__/code_review2.md).
// Each test asserts the expected post-fix behavior, so a test failing on current code is intended.
//
// TODO(Gate S1): R4, R5, R11 and R12 describe contested alert-lifecycle semantics and are
// deliberately not encoded here until Gate S1 settles the policy.
import assert from 'node:assert/strict';
import { mkdtemp } from 'node:fs/promises';
import { request as httpRequest } from 'node:http';
import { resolve } from 'node:path';
import { before, test } from 'node:test';
import { bundleWorker, eventually, openDatabase, owner, receiver, runtime, sessionClient, putSettings } from './runtime.mjs';

before(bundleWorker);
const origin = 'https://croncoil.example.com';

async function login(mf) {
  const api = sessionClient(mf);
  const response = await api('login', 'POST', { token: owner });
  assert.equal(response.status, 200);
  // Expose the session material for direct fetch calls that bypass sessionClient.
  api.cookie = response.cookie;
  api.csrf = response.result.csrf;
  return api;
}

async function preferences(api, changes = {}) {
  const { result } = await api('settings');
  const response = await putSettings(api, { ...result, ...changes });
  assert.equal(response.status, 200);
  return response.result;
}

function pingHeartbeat(mf, created, { suffix = '', query = '', body, headers = {} } = {}) {
  return mf.dispatchFetch(origin + '/api/v1/heartbeat/' + created.monitor.id + suffix + query, {
    method: 'POST',
    headers: { authorization: 'Bearer ' + created.token, ...headers },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
}

// Raw HTTP request: GET with a body cannot be expressed through the fetch API, so L14 goes over
// the wire to Miniflare's entry socket.
function rawRequest(url, { method = 'GET', headers = {}, body } = {}) {
  return new Promise((resolveRequest, reject) => {
    const request = httpRequest(url, { method, headers, agent: false }, response => {
      const chunks = [];
      response.on('data', chunk => chunks.push(chunk));
      response.on('end', () => resolveRequest({
        status: response.statusCode, headers: response.headers, text: Buffer.concat(chunks).toString('utf8'),
      }));
    });
    request.on('error', reject);
    request.end(body);
  });
}

test('M1 · export/import never silently retargets a job to the origin root', async t => {
  const captures = [];
  const mf = await runtime({ onFetch: async req => {
    captures.push({
      url: req.url, method: req.method,
      authorization: req.headers.get('authorization'), fixture: req.headers.get('x-fixture'),
      body: req.body ? await req.clone().text() : null,
    });
    return new Response(null, { status: 204 });
  } });
  t.after(() => mf.dispose());
  const api = await login(mf);
  await preferences(api, { allowlist: [receiver] });
  const created = await api('jobs', 'POST', {
    name: 'Paid webhook', enabled: false,
    schedule: { timezone: 'UTC', kind: { type: 'interval', minutes: 60 } },
    request: {
      url: 'https://' + receiver + '/webhook/paid?source=fixture', method: 'POST',
      auth: { type: 'bearer', token: 'fixture-token' },
      headers: [['x-fixture', 'kept']],
      body: { type: 'json', value: '{"paid":true}' },
    },
  });
  assert.equal(created.status, 201);
  const exported = await api('export');
  assert.equal(exported.status, 200);
  const source = exported.result.jobs.find(job => job.name === 'Paid webhook');
  assert.ok(source, 'the exported workspace contains the job');
  const summary = (await api('import', 'POST', { jobs: [source] })).result;
  // Both documented fixes are correct: preserve the endpoint, or refuse with a per-job warning.
  // A silent import that points the job at the origin root is not.
  if (summary.importedJobs === 1) {
    const restored = (await api('jobs')).result.find(job => job.id !== created.result.id && job.name === 'Paid webhook');
    assert.ok(restored, 'the imported job is listed');
    assert.equal((await api('jobs/' + restored.id + '/run', 'POST')).status, 202);
    const captured = await eventually(() => captures[0]);
    assert.equal(new URL(captured.url).pathname, '/webhook/paid', 'the restored job keeps its endpoint path');
    assert.equal(new URL(captured.url).search, '?source=fixture', 'the restored job keeps its query');
    assert.equal(captured.method, 'POST');
    assert.equal(captured.authorization, 'Bearer fixture-token', 'the restored job keeps its authentication');
    assert.equal(captured.fixture, 'kept', 'the restored job keeps its headers');
    assert.equal(captured.body, '{"paid":true}', 'the restored job keeps its request body');
  } else {
    assert.equal(summary.importedJobs, 0);
    assert.equal(summary.skippedJobs, 1, 'the import refuses the job instead of inventing a URL');
    const notes = [...(summary.errors ?? []), ...(summary.warnings ?? [])];
    assert.ok(notes.length > 0, 'the refusal carries a per-job warning');
    assert.match(notes.join(' '), /reconfigur|request|url|endpoint/i, 'the warning explains what must be reconfigured');
    assert.equal((await api('jobs')).result.filter(job => job.name === 'Paid webhook').length, 1, 'no job was imported');
  }
});

test('M4 · a success ping after /fail recovers the heartbeat immediately', async t => {
  const mf = await runtime({ onFetch: () => new Response(null, { status: 204 }) });
  t.after(() => mf.dispose());
  const api = await login(mf);
  const created = await api('heartbeats', 'POST', { name: 'Recovery debounce', interval: 10, grace: 0 });
  assert.equal(created.status, 201);
  assert.equal((await pingHeartbeat(mf, created.result)).status, 204);
  assert.equal((await pingHeartbeat(mf, created.result, { suffix: '/fail' })).status, 204);
  assert.equal((await api('heartbeats/' + created.result.monitor.id)).result.monitor.state, 'overdue');
  assert.equal((await pingHeartbeat(mf, created.result)).status, 204);
  const { monitor, history } = (await api('heartbeats/' + created.result.monitor.id)).result;
  assert.equal(monitor.state, 'healthy', 'the success ping recovers an overdue monitor');
  assert.ok(history.some(entry => entry.event === 'recovered'), 'history records the recovery');
  assert.notEqual(monitor.lastRecovered, null);
  assert.equal((await api('monitoring')).result.openCount, 0, 'recovery closes the incident');
});

test('L1 · deleting a notification destination bumps affected job revisions', async t => {
  const mf = await runtime({ onFetch: () => new Response(null, { status: 204 }) });
  t.after(() => mf.dispose());
  const api = await login(mf);
  await preferences(api, { allowlist: [receiver] });
  const notification = (await api('notifications', 'POST', {
    type: 'webhook', name: 'Fixture', url: 'https://' + receiver + '/notify',
  })).result;
  const created = await api('jobs', 'POST', {
    name: 'Notify me', enabled: false,
    schedule: { timezone: 'UTC', kind: { type: 'interval', minutes: 60 } },
    notificationIds: [notification.id], notificationMode: 'custom',
    request: { url: 'https://' + receiver },
  });
  assert.equal(created.status, 201);
  assert.deepEqual(created.result.notificationIds, [notification.id]);
  assert.equal((await api('notifications/' + notification.id, 'DELETE')).status, 200);
  const after = (await api('jobs/' + created.result.id)).result;
  assert.deepEqual(after.notificationIds, []);
  assert.ok(after.revision > created.result.revision, 'rewriting the job config bumps its revision');
});

test('L2 · clearing the slug field never renames an existing status page', async t => {
  const mf = await runtime();
  t.after(() => mf.dispose());
  const api = await login(mf);
  const created = await api('status-pages', 'POST', { title: 'Stable URL', slug: 'keep-this-slug', published: true });
  assert.equal(created.status, 201);
  const updated = await api('status-pages/' + created.result.id, 'PUT', { ...created.result, slug: '' });
  if (updated.status === 200) assert.equal(updated.result.slug, 'keep-this-slug', 'the existing slug is kept');
  else assert.ok(updated.status >= 400, 'an empty slug is rejected instead of renaming the page');
  assert.equal((await mf.dispatchFetch(origin + '/status/keep-this-slug')).status, 200, 'the public URL is unchanged');
});

test('L6 · usage reports the same status-page cap that creation enforces', async t => {
  const mf = await runtime();
  t.after(() => mf.dispose());
  const api = await login(mf);
  const { result: initial } = await api('usage');
  assert.equal(typeof initial.maxStatusPages, 'number');
  let created = 0;
  let rejection;
  for (let index = 0; index <= initial.maxStatusPages; index++) {
    const response = await api('status-pages', 'POST', { title: 'Page ' + index });
    if (response.status === 201) { created++; continue; }
    rejection = response;
    break;
  }
  assert.ok(rejection, 'creation is capped');
  assert.equal(rejection.status, 400);
  assert.equal(created, initial.maxStatusPages, 'the enforced cap equals the reported cap');
  const { result: usage } = await api('usage');
  assert.equal(usage.maxStatusPages, initial.maxStatusPages);
  assert.equal(usage.statusPages, created);
});

test('L8 · resuming a job does not cancel a queued manual run', async t => {
  let release;
  const held = new Promise(resolveHeld => { release = resolveHeld; });
  const mf = await runtime({ onFetch: async req => {
    if (new URL(req.url).pathname === '/hold') await held;
    return new Response(null, { status: 204 });
  } });
  t.after(async () => { release(); await mf.dispose(); });
  const api = await login(mf);
  await preferences(api, { allowlist: [receiver], concurrency: 1 });
  const blocker = (await api('jobs', 'POST', {
    name: 'Blocker', enabled: false,
    schedule: { timezone: 'UTC', kind: { type: 'interval', minutes: 60 } },
    request: { url: 'https://' + receiver + '/hold', timeout: 30000 },
  })).result;
  const queuedJob = (await api('jobs', 'POST', {
    name: 'Queued manual', enabled: true,
    schedule: { timezone: 'UTC', kind: { type: 'interval', minutes: 60 } },
    request: { url: 'https://' + receiver + '/queued' },
  })).result;
  assert.equal((await api('jobs/' + blocker.id + '/run', 'POST')).status, 202);
  await eventually(async () => (await api('jobs/' + blocker.id)).result.queue.state === 'running');
  // The only execution slot is held, so this manual run stays queued.
  assert.equal((await api('jobs/' + queuedJob.id + '/pause', 'POST')).status, 200);
  assert.equal((await api('jobs/' + queuedJob.id + '/run', 'POST')).status, 202);
  assert.equal((await api('jobs/' + queuedJob.id)).result.queue.state, 'queued');
  assert.equal((await api('jobs/' + queuedJob.id + '/resume', 'POST')).status, 200);
  assert.equal((await api('jobs/' + queuedJob.id)).result.queue.state, 'queued', 'resume keeps the queued manual run');
});

test('L9 · an unknown heartbeat status in the query is rejected even with a JSON body', async t => {
  const mf = await runtime();
  t.after(() => mf.dispose());
  const api = await login(mf);
  const created = await api('heartbeats', 'POST', { name: 'Bogus status', interval: 10, grace: 0 });
  assert.equal(created.status, 201);
  const response = await pingHeartbeat(mf, created.result, {
    query: '?status=bogus', body: { message: 'deploy finished' }, headers: { 'content-type': 'application/json' },
  });
  assert.equal(response.status, 400, 'the invalid status is rejected instead of being treated as success');
  const { monitor } = (await api('heartbeats/' + created.result.monitor.id)).result;
  assert.equal(monitor.state, 'waiting', 'no success ping is applied');
});

test('L13 · HEAD mirrors GET and unsupported job methods return 405 with Allow', async t => {
  const mf = await runtime();
  t.after(() => mf.dispose());
  const api = await login(mf);
  const get = await mf.dispatchFetch(origin + '/api/v1/jobs', { headers: { cookie: api.cookie } });
  assert.equal(get.status, 200);
  const head = await mf.dispatchFetch(origin + '/api/v1/jobs', { method: 'HEAD', headers: { cookie: api.cookie } });
  assert.equal(head.status, get.status, 'HEAD mirrors the GET status');
  assert.equal(head.headers.get('content-type'), get.headers.get('content-type'), 'HEAD mirrors the GET headers');
  assert.equal(await head.text(), '', 'HEAD has no body');
  const patch = await mf.dispatchFetch(origin + '/api/v1/jobs', {
    method: 'PATCH',
    headers: { cookie: api.cookie, origin, 'x-csrf-token': api.csrf, 'content-type': 'application/json' },
    body: '{}',
  });
  assert.equal(patch.status, 405, 'an unsupported method is not a 404');
  const allow = patch.headers.get('allow') ?? '';
  assert.match(allow, /\bGET\b/i);
  assert.match(allow, /\bPOST\b/i);
});

test('L14 · GET /login with a request body does not crash the Worker', async t => {
  const mf = await runtime();
  t.after(() => mf.dispose());
  const entry = await mf.ready;
  const body = 'x';
  const response = await rawRequest(new URL('/login', entry), {
    method: 'GET', body, headers: { 'content-type': 'text/plain', 'content-length': String(body.length) },
  });
  assert.notEqual(response.status, 500, 'a GET body on /login is ignored instead of throwing');
  assert.ok(response.status < 500);
  if (response.status === 200) assert.match(String(response.headers['content-type']), /text\/html/);
});

test('H1 · recovery does not retry a POST when retryWrites is off', async t => {
  const persist = await mkdtemp(resolve('.wrangler', 'recover-write-'));
  const captures = [];
  const onFetch = req => {
    captures.push({ method: req.method, url: req.url });
    return new Response(null, { status: 204 });
  };
  let mf = await runtime({ persist, onFetch });
  t.after(() => mf?.dispose());
  let api = await login(mf);
  await preferences(api, { allowlist: [receiver] });
  const created = await api('jobs', 'POST', {
    name: 'Recovered write', enabled: false,
    schedule: { timezone: 'UTC', kind: { type: 'interval', minutes: 60 } },
    request: { url: 'https://' + receiver + '/charge', method: 'POST', retries: 1, retryWrites: false, delay: 1000 },
  });
  assert.equal(created.status, 201);
  await mf.dispose();
  mf = undefined;
  // Simulate a crash after the POST was delivered but before the lease was finalized.
  const runId = crypto.randomUUID();
  const expired = Date.now() - 1000;
  const db = await openDatabase(persist);
  try {
    const row = db.prepare('SELECT execution_revision FROM jobs WHERE id = ?').get(created.result.id);
    db.prepare(`INSERT INTO runs (id, job_id, job_name, revision, source, scheduled, state)
      VALUES (?, ?, ?, ?, 'manual', ?, 'queued')`).run(runId, created.result.id, created.result.name, row.execution_revision, expired - 5000);
    db.prepare('INSERT INTO pending (run_id, due, attempt, lease, lease_until) VALUES (?, ?, 1, ?, ?)')
      .run(runId, expired - 5000, 'expired-lease', expired);
  } finally { db.close(); }
  mf = await runtime({ persist, onFetch });
  api = await login(mf);
  await api('session'); // arms the alarm; alarm() runs recover() first
  const run = await eventually(async () => {
    const rows = (await api('jobs/' + created.result.id + '/runs')).result.rows;
    const found = rows.find(row => row.id === runId);
    return found?.finished != null ? found : undefined;
  }, 15000);
  assert.equal(captures.length, 0, 'no second POST is delivered without write consent');
  assert.ok(run.state === 'interrupted' || run.state === 'failure', 'the run is finalized without a retry');
});
