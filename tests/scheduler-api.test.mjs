// Regression coverage for Code Review 2 findings owned by the Scheduler routes:
// L1, L8, L9, L13, R5, S1 (job part), S2 (boot re-arm), N2 and M1.
import assert from 'node:assert/strict';
import { mkdtemp } from 'node:fs/promises';
import { resolve } from 'node:path';
import { before, test } from 'node:test';
import { bundleWorker, eventually, openDatabase, owner, putSettings, receiver, runtime, sessionClient } from './runtime.mjs';

before(bundleWorker);
const origin = 'https://croncoil.example.com';
const schedule = { timezone: 'UTC', kind: { type: 'interval', minutes: 60 } };

async function login(mf) {
  const api = sessionClient(mf);
  const response = await api('login', 'POST', { token: owner });
  assert.equal(response.status, 200);
  // Session material for direct fetch calls (HEAD responses have no JSON body).
  api.cookie = response.cookie;
  api.csrf = response.result.csrf;
  return api;
}

async function preferences(api, changes = {}) {
  const { result } = await api('settings');
  const response = await putSettings(api, { ...result, ...changes });
  assert.equal(response.status, 200, JSON.stringify(response.result));
  return response.result;
}

test('request tests follow approved redirects and wait for large streamed responses within the deadline', async t => {
  const paths = [];
  let finished = false;
  const chunk = new Uint8Array(32 * 1024).fill(97);
  const mf = await runtime({ onFetch: request => {
    const { pathname } = new URL(request.url);
    paths.push(pathname);
    if (pathname === '/redirect') return new Response(null, { status: 302, headers: { location: '/large' } });
    if (pathname === '/cross-origin') return new Response(null, { status: 302, headers: { location: 'https://other.example.com/large' } });
    if (pathname === '/stall') {
      return new Response(new ReadableStream({ start(controller) { controller.enqueue(chunk); } }));
    }
    let remaining = 80;
    return new Response(new ReadableStream({
      pull(controller) {
        if (remaining-- > 0) controller.enqueue(chunk);
        else { finished = true; controller.close(); }
      },
    }));
  } });
  t.after(() => mf.dispose());
  const api = await login(mf);
  await preferences(api, { allowlist: [receiver, 'other.example.com'] });
  const check = (path, options) => api('jobs/test', 'POST', { request: { url: 'https://' + receiver + path, ...options } });

  const manual = await check('/redirect', { expected: '302' });
  assert.equal(manual.result.status, 302);
  assert.deepEqual(paths, ['/redirect']);
  const complete = await check('/redirect', { follow: true, waitForBody: true, timeout: 150_000, preview: true });
  assert.equal(complete.result.ok, true);
  assert.equal(complete.result.status, 200);
  assert.equal(complete.result.preview, null);
  assert.equal(finished, true);
  assert.deepEqual(paths, ['/redirect', '/redirect', '/large']);
  const blocked = await check('/cross-origin', { follow: true });
  assert.match(blocked.result.error, /Cross-origin redirects/);
  assert.equal(paths.length, 4);
  const timedOut = await check('/stall', { timeout: 700, waitForBody: true });
  assert.equal(timedOut.result.status, 200);
  assert.equal(timedOut.result.ok, false);
  assert.equal(timedOut.result.error, 'Response body timed out');
  const headersOnly = await check('/stall', { timeout: 700 });
  assert.equal(headersOnly.result.ok, true);
});

test('scheduled jobs extend the queue lease before dispatching a slow request', async t => {
  const persist = await mkdtemp(resolve('.wrangler', 'slow-request-'));
  const received = Promise.withResolvers();
  const finish = Promise.withResolvers();
  const mf = await runtime({ persist, onFetch: async () => {
    received.resolve();
    await finish.promise;
    return new Response(null, { status: 204 });
  } });
  t.after(() => { finish.resolve(); return mf.dispose(); });
  const api = await login(mf);
  await preferences(api, { allowlist: [receiver] });
  const job = await api('jobs', 'POST', { name: 'Slow request', enabled: false, schedule,
    request: { url: 'https://' + receiver + '/slow', timeout: 150_000, waitForBody: true } });
  assert.equal(job.status, 201);
  assert.equal((await api('jobs/' + job.result.id + '/run', 'POST')).status, 202);
  try {
    await Promise.race([received.promise, new Promise((_, reject) => {
      const timer = setTimeout(() => reject(new Error('Slow request was never dispatched')), 5000);
      timer.unref();
    })]);
    const db = await openDatabase(persist);
    try {
      const lease = db.prepare('SELECT lease_until, lease_started FROM pending WHERE lease IS NOT NULL').get();
      assert.ok(lease.lease_until - lease.lease_started >= 165_000);
      assert.ok(lease.lease_started <= Date.now());
    } finally { db.close(); }
  } finally { finish.resolve(); }
  await eventually(async () => (await api('jobs/' + job.result.id)).result.last === 'success');
});

test('L1 · removing a notification bumps job revisions and keeps unknown config keys', async t => {
  const persist = await mkdtemp(resolve('.wrangler', 'review2-routes-l1-'));
  let mf = await runtime({ persist, onFetch: () => new Response(null, { status: 204 }) });
  t.after(async () => { await mf?.dispose(); });
  let api = await login(mf);
  await preferences(api, { allowlist: [receiver] });
  const notification = (await api('notifications', 'POST', {
    type: 'webhook', name: 'Fixture', url: 'https://' + receiver + '/notify',
  })).result;
  const created = (await api('jobs', 'POST', {
    name: 'Notify me', enabled: false, schedule,
    notificationIds: [notification.id], notificationMode: 'custom',
    request: { url: 'https://' + receiver + '/' },
  })).result;
  await mf.dispose();
  mf = undefined;

  const db = await openDatabase(persist);
  let revision;
  try {
    const row = db.prepare('SELECT config, revision FROM jobs WHERE id = ?').get(created.id);
    revision = row.revision;
    const config = JSON.parse(row.config);
    config.futureField = { keep: true };
    db.prepare('UPDATE jobs SET config = ? WHERE id = ?').run(JSON.stringify(config), created.id);
  } finally { db.close(); }

  mf = await runtime({ persist, onFetch: () => new Response(null, { status: 204 }) });
  api = await login(mf);
  assert.equal((await api('notifications/' + notification.id, 'DELETE')).status, 200);
  const after = (await api('jobs/' + created.id)).result;
  assert.deepEqual(after.notificationIds, []);
  assert.ok(after.revision > revision, 'rewriting the config bumps the job revision');
  await mf.dispose();
  mf = undefined;

  const check = await openDatabase(persist);
  try {
    const stored = JSON.parse(check.prepare('SELECT config FROM jobs WHERE id = ?').get(created.id).config);
    assert.deepEqual(stored.futureField, { keep: true }, 'unknown config keys survive the rewrite');
  } finally { check.close(); }
});

test('S2 · boot always reconciles enabled jobs so a cleared next slot re-arms', async t => {
  const persist = await mkdtemp(resolve('.wrangler', 'review2-routes-s2-'));
  let mf = await runtime({ persist });
  t.after(async () => { await mf?.dispose(); });
  let api = await login(mf);
  await preferences(api, { allowlist: [receiver] });
  const created = (await api('jobs', 'POST', {
    name: 'Blocked', enabled: true, schedule, request: { url: 'https://' + receiver + '/' },
  })).result;
  assert.notEqual(created.next, null);
  await mf.dispose();
  mf = undefined;

  const db = await openDatabase(persist);
  try { db.prepare('UPDATE jobs SET next = NULL WHERE id = ?').run(created.id); } finally { db.close(); }

  mf = await runtime({ persist });
  api = await login(mf);
  const after = (await api('jobs/' + created.id)).result;
  assert.notEqual(after.next, null, 'a valid enabled schedule is re-armed at boot without a migration');
});

test('L8 · resuming keeps a queued manual run and still executes it', async t => {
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
    name: 'Blocker', enabled: false, schedule, request: { url: 'https://' + receiver + '/hold', timeout: 30000 },
  })).result;
  const queued = (await api('jobs', 'POST', {
    name: 'Queued manual', enabled: true, schedule, request: { url: 'https://' + receiver + '/queued' },
  })).result;
  assert.equal((await api('jobs/' + blocker.id + '/run', 'POST')).status, 202);
  await eventually(async () => (await api('jobs/' + blocker.id)).result.queue.state === 'running');
  assert.equal((await api('jobs/' + queued.id + '/pause', 'POST')).status, 200);
  assert.equal((await api('jobs/' + queued.id + '/run', 'POST')).status, 202);
  assert.equal((await api('jobs/' + queued.id)).result.queue.state, 'queued');
  assert.equal((await api('jobs/' + queued.id + '/resume', 'POST')).status, 200);
  assert.equal((await api('jobs/' + queued.id)).result.queue.state, 'queued', 'resume does not cancel the manual run');
  release();
  const run = await eventually(async () => {
    const page = (await api('jobs/' + queued.id + '/runs')).result;
    return page.rows.find(row => row.source === 'manual' && row.state === 'success');
  }, 15000);
  assert.ok(run, 'the kept manual run executes after the resume');
});

test('L9 · an invalid status is rejected even when a JSON body is sent', async t => {
  const mf = await runtime();
  t.after(() => mf.dispose());
  const api = await login(mf);
  const created = (await api('heartbeats', 'POST', { name: 'Bogus status', interval: 10, grace: 0 })).result;
  const response = await mf.dispatchFetch(origin + '/api/v1/heartbeat/' + created.monitor.id + '?status=bogus', {
    method: 'POST',
    headers: { authorization: 'Bearer ' + created.token, 'content-type': 'application/json' },
    body: JSON.stringify({ message: 'deploy finished' }),
  });
  assert.equal(response.status, 400);
  const details = (await api('heartbeats/' + created.monitor.id)).result;
  assert.equal(details.monitor.state, 'waiting', 'the invalid report never becomes a success ping');
});

test('L13 · HEAD mirrors cheap GETs and unsupported methods return 405 with Allow', async t => {
  const mf = await runtime();
  t.after(() => mf.dispose());
  const api = await login(mf);
  await preferences(api, { allowlist: [receiver] });
  const get = await mf.dispatchFetch(origin + '/api/v1/jobs', { headers: { cookie: api.cookie } });
  assert.equal(get.status, 200);
  const head = await mf.dispatchFetch(origin + '/api/v1/jobs', { method: 'HEAD', headers: { cookie: api.cookie } });
  assert.equal(head.status, get.status);
  assert.equal(head.headers.get('content-type'), get.headers.get('content-type'));
  assert.equal(await head.text(), '');

  const patch = await mf.dispatchFetch(origin + '/api/v1/jobs', {
    method: 'PATCH',
    headers: { cookie: api.cookie, origin, 'x-csrf-token': api.csrf, 'content-type': 'application/json' },
    body: '{}',
  });
  assert.equal(patch.status, 405);
  assert.match(patch.headers.get('allow') ?? '', /\bGET\b/);
  assert.match(patch.headers.get('allow') ?? '', /\bPOST\b/);

  const runs = await mf.dispatchFetch(origin + '/api/v1/jobs/' + crypto.randomUUID() + '/runs', {
    method: 'POST', headers: { cookie: api.cookie, origin, 'x-csrf-token': api.csrf },
  });
  assert.equal(runs.status, 405);
  assert.match(runs.headers.get('allow') ?? '', /^GET$/i);

  const ping = await mf.dispatchFetch(origin + '/api/v1/heartbeat/' + crypto.randomUUID(), {
    headers: { cookie: api.cookie },
  });
  assert.equal(ping.status, 405);
  assert.match(ping.headers.get('allow') ?? '', /POST/);

  // Expensive GET routes never run for HEAD.
  const analytics = await mf.dispatchFetch(origin + '/api/v1/analytics', { method: 'HEAD', headers: { cookie: api.cookie } });
  assert.equal(analytics.status, 405);
  assert.match(analytics.headers.get('allow') ?? '', /GET/);

  const created = (await api('jobs', 'POST', {
    name: 'Head target', enabled: false, schedule, request: { url: 'https://' + receiver + '/' },
  })).result;
  const detail = await mf.dispatchFetch(origin + '/api/v1/jobs/' + created.id, { method: 'HEAD', headers: { cookie: api.cookie } });
  assert.equal(detail.status, 200);
  assert.equal(await detail.text(), '');
  const missing = await mf.dispatchFetch(origin + '/api/v1/jobs/' + crypto.randomUUID(), { method: 'HEAD', headers: { cookie: api.cookie } });
  assert.equal(missing.status, 404);

  const page = (await api('status-pages', 'POST', { title: 'Head page', slug: 'head-page', published: true })).result;
  assert.equal((await mf.dispatchFetch(origin + '/status/' + page.slug, { method: 'HEAD' })).status, 200);
  assert.equal((await mf.dispatchFetch(origin + '/status/not-published', { method: 'HEAD' })).status, 404);
});

test('R5 · pause, resume and execution edits reset failure streaks', async t => {
  const mf = await runtime({ onFetch: () => new Response('failure', { status: 500 }) });
  t.after(() => mf.dispose());
  const api = await login(mf);
  await preferences(api, { allowlist: [receiver] });
  const created = (await api('jobs', 'POST', {
    name: 'Streaks', enabled: true, schedule, request: { url: 'https://' + receiver + '/fail', retries: 0, delay: 1000 },
  })).result;
  const failOnce = async () => {
    assert.equal((await api('jobs/' + created.id + '/run', 'POST')).status, 202);
    return eventually(async () => {
      const current = (await api('jobs/' + created.id)).result;
      return current.failures > 0 ? current : undefined;
    });
  };

  await failOnce();
  assert.equal((await api('jobs/' + created.id + '/pause', 'POST')).status, 200);
  assert.equal((await api('jobs/' + created.id)).result.failures, 0, 'pause resets the failure streak');
  await failOnce();
  assert.equal((await api('jobs/' + created.id + '/resume', 'POST')).status, 200);
  assert.equal((await api('jobs/' + created.id)).result.failures, 0, 'resume resets the failure streak');
  await failOnce();
  const current = (await api('jobs/' + created.id)).result;
  const edited = await api('jobs/' + created.id, 'PUT', {
    ...current, request: { url: 'https://' + receiver + '/fail', headers: [['x-generation', '2']], retries: 0, delay: 1000 },
  });
  assert.equal(edited.status, 200, JSON.stringify(edited.result));
  assert.equal((await api('jobs/' + created.id)).result.failures, 0, 'a request edit resets the failure streak');
});

test('L12 · changing the minimum interval invalidates cached public status views', async t => {
  const mf = await runtime();
  t.after(() => mf.dispose());
  const api = await login(mf);
  await preferences(api, { allowlist: [receiver] });
  const job = (await api('jobs', 'POST', {
    name: 'Frequent', enabled: true,
    schedule: { timezone: 'UTC', kind: { type: 'interval', minutes: 1 } },
    request: { url: 'https://' + receiver + '/' },
  })).result;
  const page = (await api('status-pages', 'POST', {
    title: 'Cached', slug: 'cached-view', published: true,
    components: [{ sourceId: job.id, sourceType: 'job', label: 'Frequent job' }],
  })).result;
  const first = await (await mf.dispatchFetch(origin + '/status/' + page.slug)).text();
  assert.doesNotMatch(first, /Schedule blocked/);
  await preferences(api, { minInterval: 2 });
  const second = await (await mf.dispatchFetch(origin + '/status/' + page.slug)).text();
  assert.match(second, /Schedule blocked/, 'the cached public view is recomputed after the interval change');
});

test('S1 · pausing keeps a maintenance-pending failure and the open incident', async t => {
  const persist = await mkdtemp(resolve('.wrangler', 'review2-routes-s1-'));
  let mf = await runtime({ persist, onFetch: () => new Response('failure', { status: 500 }) });
  t.after(async () => { await mf?.dispose(); });
  const api = await login(mf);
  await preferences(api, { allowlist: [receiver] });
  const notification = (await api('notifications', 'POST', {
    type: 'webhook', name: 'Ops', url: 'https://' + receiver + '/notify',
  })).result;
  const created = (await api('jobs', 'POST', {
    name: 'Monitored', enabled: true, schedule,
    monitor: { enabled: true, failureThreshold: 1, recoveryThreshold: 1 },
    notificationIds: [notification.id], notificationMode: 'custom', events: ['failure'], threshold: 2,
    request: { url: 'https://' + receiver + '/fail', retries: 0, delay: 1000 },
  })).result;
  const window = await api('maintenance', 'POST', {
    name: 'Window', subjects: [created.id], starts: Date.now() - 1000, ends: Date.now() + 3_600_000,
  });
  assert.equal(window.status, 201, JSON.stringify(window.result));
  assert.equal((await api('jobs/' + created.id + '/run', 'POST')).status, 202);
  await eventually(async () => (await api('jobs/' + created.id)).result.failures > 0);
  assert.equal((await api('monitoring')).result.openCount, 1);
  assert.equal((await api('jobs/' + created.id + '/pause', 'POST')).status, 200);
  assert.equal((await api('monitoring')).result.openCount, 1, 'pause keeps the open incident');
  await mf.dispose();
  mf = undefined;

  const db = await openDatabase(persist);
  try {
    const row = db.prepare('SELECT pending_failure_id FROM jobs WHERE id = ?').get(created.id);
    assert.ok(row.pending_failure_id, 'pause keeps the pending failure pointer');
    const incident = db.prepare('SELECT resolved FROM incidents WHERE subject = ?').get(created.id);
    assert.equal(incident.resolved, null, 'the incident stays open');
  } finally { db.close(); }
});

test('N2 · test requests are bounded per minute and by the daily budget', async t => {
  const mf = await runtime({ onFetch: () => new Response(null, { status: 204 }) });
  t.after(() => mf.dispose());
  const api = await login(mf);
  await preferences(api, { allowlist: [receiver] });
  const request = { url: 'https://' + receiver + '/test' };
  for (let index = 0; index < 10; index++) {
    assert.equal((await api('jobs/test', 'POST', { request })).status, 200, 'test ' + (index + 1) + ' is allowed');
  }
  assert.equal((await api('jobs/test', 'POST', { request })).status, 429);
  const notification = (await api('notifications', 'POST', {
    type: 'webhook', name: 'Fixture', url: 'https://' + receiver + '/notify',
  })).result;
  assert.equal((await api('notifications/' + notification.id + '/test', 'POST')).status, 429,
    'job and notification tests share one allowance');
});

test('N2 · test requests are refused when the daily attempt budget is exhausted', async t => {
  const persist = await mkdtemp(resolve('.wrangler', 'review2-routes-budget-'));
  let mf = await runtime({ persist });
  t.after(async () => { await mf?.dispose(); });
  let api = await login(mf);
  await preferences(api, { allowlist: [receiver], dailyAttempts: 1 });
  await mf.dispose();
  mf = undefined;

  const db = await openDatabase(persist);
  try {
    const day = Math.floor(Date.now() / 86400000) * 86400000;
    db.prepare('INSERT INTO daily_attempts (day, attempts) VALUES (?, 1) ON CONFLICT(day) DO UPDATE SET attempts = 1').run(day);
  } finally { db.close(); }

  mf = await runtime({ persist });
  api = await login(mf);
  const response = await api('jobs/test', 'POST', { request: { url: 'https://' + receiver + '/test' } });
  assert.equal(response.status, 429);
  assert.match(response.result.message, /budget|attempt/i);
});

test('quarantined job configs survive pause and are only repaired by a valid schedule', async t => {
  const persist = await mkdtemp(resolve('.wrangler', 'review2-routes-quarantine-'));
  let mf = await runtime({ persist, onFetch: () => new Response(null, { status: 204 }) });
  t.after(async () => { await mf?.dispose(); });
  let api = await login(mf);
  await preferences(api, { allowlist: [receiver] });
  const created = (await api('jobs', 'POST', {
    name: 'Broken schedule', enabled: true, schedule, request: { url: 'https://' + receiver + '/' },
  })).result;
  await mf.dispose();
  mf = undefined;

  let db = await openDatabase(persist);
  let original;
  let revision;
  try {
    const row = db.prepare('SELECT config, revision FROM jobs WHERE id = ?').get(created.id);
    revision = row.revision;
    const config = JSON.parse(row.config);
    config.schedule = { timezone: 'UTC', kind: { type: 'unknown' }, start: null, end: null };
    original = JSON.stringify(config);
    db.prepare('UPDATE jobs SET config = ? WHERE id = ?').run(original, created.id);
  } finally { db.close(); }

  mf = await runtime({ persist, onFetch: () => new Response(null, { status: 204 }) });
  api = await login(mf);
  assert.equal((await api('jobs/' + created.id + '/pause', 'POST')).status, 200);
  await mf.dispose();
  mf = undefined;
  db = await openDatabase(persist);
  try {
    const row = db.prepare('SELECT config, enabled, revision FROM jobs WHERE id = ?').get(created.id);
    assert.equal(row.config, original, 'pause leaves the raw config byte-for-byte unchanged');
    assert.equal(row.enabled, 0);
    assert.ok(row.revision > revision, 'pause still bumps the revision');
  } finally { db.close(); }

  mf = await runtime({ persist, onFetch: () => new Response(null, { status: 204 }) });
  api = await login(mf);
  const duplicated = await api('jobs/' + created.id + '/duplicate', 'POST');
  assert.equal(duplicated.status, 400);
  assert.match(duplicated.result.message, /repair.*schedule|schedule.*repair/i);
  const view = (await api('jobs/' + created.id)).result;
  const { request, ...metadata } = view;
  const rejected = await api('jobs/' + created.id, 'PUT', { ...metadata, schedule: view.schedule });
  assert.equal(rejected.status, 400);
  assert.equal(rejected.result.message, 'Re-enter a valid schedule to repair this job');
  const repaired = await api('jobs/' + created.id, 'PUT', { ...metadata, schedule });
  assert.equal(repaired.status, 200, JSON.stringify(repaired.result));
  assert.equal(repaired.result.state, 'paused');
});

test('backup restore re-arms an enabled one-time job', async t => {
  let source = await runtime();
  t.after(async () => { await source?.dispose(); });
  const sourceApi = await login(source);
  await preferences(sourceApi, { allowlist: [receiver] });
  const at = Date.now() + 3_600_000;
  const created = (await sourceApi('jobs', 'POST', {
    name: 'One time', enabled: true,
    schedule: { timezone: 'UTC', kind: { type: 'once', at } },
    request: { url: 'https://' + receiver + '/once' },
  })).result;
  const backup = (await sourceApi('export?mode=backup')).result;
  await source.dispose();
  source = undefined;

  const target = await runtime();
  t.after(() => target.dispose());
  const targetApi = await login(target);
  const imported = await targetApi('import', 'POST', backup);
  assert.equal(imported.status, 200, JSON.stringify(imported.result));
  const restored = (await targetApi('jobs/' + created.id)).result;
  assert.equal(restored.enabled, true);
  assert.equal(restored.next, at, 'the one-time occurrence is armed from the restored schedule');
});

test('backup restore validates status-page slugs and references before writing', async t => {
  let source = await runtime();
  t.after(async () => { await source?.dispose(); });
  const sourceApi = await login(source);
  await sourceApi('status-pages', 'POST', { title: 'Backup page', slug: 'backup-page', published: true });
  const backup = (await sourceApi('export?mode=backup')).result;
  assert.equal(backup.statusPages.length, 1);
  await source.dispose();
  source = undefined;

  const target = await runtime();
  t.after(() => target.dispose());
  const api = await login(target);
  const invalidSlug = { ...backup, statusPages: [{ ...backup.statusPages[0], slug: 'x' }] };
  const rejected = await api('import', 'POST', invalidSlug);
  assert.equal(rejected.status, 400);
  assert.match(rejected.result.message, /slug/i);
  assert.deepEqual((await api('status-pages')).result, []);

  const missingPage = { ...backup, statusIncidents: [{
    id: crypto.randomUUID(), page_id: crypto.randomUUID(), started: Date.now(), resolved: null, config: '{}',
  }] };
  const missing = await api('import', 'POST', missingPage);
  assert.equal(missing.status, 400);
  assert.match(missing.result.message, /missing status page/i);
  assert.deepEqual((await api('status-pages')).result, []);
});

test('L13 · HEAD session mirrors GET and HEAD login is 405 with Allow', async t => {
  const mf = await runtime();
  t.after(() => mf.dispose());
  const api = await login(mf);
  const get = await mf.dispatchFetch(origin + '/api/v1/session', { headers: { cookie: api.cookie } });
  const head = await mf.dispatchFetch(origin + '/api/v1/session', { method: 'HEAD', headers: { cookie: api.cookie } });
  assert.equal(get.status, 200);
  assert.equal(head.status, get.status);
  assert.equal(head.headers.get('content-type'), get.headers.get('content-type'));
  assert.equal(await head.text(), '');
  const loginHead = await mf.dispatchFetch(origin + '/api/v1/login', { method: 'HEAD' });
  assert.equal(loginHead.status, 405);
  assert.match(loginHead.headers.get('allow') ?? '', /POST/);
});

test('L12 · maintenance changes invalidate the cached public page that uses them', async t => {
  const mf = await runtime();
  t.after(() => mf.dispose());
  const api = await login(mf);
  await preferences(api, { allowlist: [receiver] });
  const job = (await api('jobs', 'POST', {
    name: 'Maintained', enabled: false, schedule, request: { url: 'https://' + receiver + '/' },
  })).result;
  const page = (await api('status-pages', 'POST', {
    title: 'Maintenance page', slug: 'maintenance-page', published: true,
    components: [{ sourceId: job.id, sourceType: 'job', label: 'Maintained job' }],
  })).result;
  const first = await (await mf.dispatchFetch(origin + '/status/' + page.slug)).text();
  assert.doesNotMatch(first, /Under Maintenance/);
  const window = await api('maintenance', 'POST', {
    name: 'Window', subjects: [job.id], starts: Date.now() - 1000, ends: Date.now() + 3_600_000,
  });
  assert.equal(window.status, 201, JSON.stringify(window.result));
  const during = await (await mf.dispatchFetch(origin + '/status/' + page.slug)).text();
  assert.match(during, /Under Maintenance/, 'the cached page reflects the new window immediately');
  assert.equal((await api('maintenance/' + window.result.id, 'DELETE')).status, 200);
  const after = await (await mf.dispatchFetch(origin + '/status/' + page.slug)).text();
  assert.doesNotMatch(after, /Under Maintenance/, 'the cached page reflects the cancelled window immediately');
});

test('M1 · import refuses jobs without a request payload and keeps templates working', async t => {
  const mf = await runtime();
  t.after(() => mf.dispose());
  const api = await login(mf);
  await preferences(api, { allowlist: [receiver] });
  const legacy = await api('import', 'POST', {
    jobs: [{ name: 'Legacy template', method: 'POST', url: 'https://' + receiver + '/webhook/paid', schedule }],
  });
  assert.equal(legacy.status, 200);
  assert.equal(legacy.result.importedJobs, 0);
  assert.equal(legacy.result.skippedJobs, 1);
  assert.match(legacy.result.errors.join(' '), /request/i);
  assert.equal((await api('jobs')).result.some(job => job.name === 'Legacy template'), false, 'no job is retargeted');

  const template = await api('import', 'POST', {
    jobs: [{ name: 'Template import', schedule, request: { url: 'https://' + receiver + '/template' } }],
  });
  assert.equal(template.result.importedJobs, 1);
  const imported = (await api('jobs')).result.find(job => job.name === 'Template import');
  assert.ok(imported);
  assert.equal(imported.enabled, false);
});
