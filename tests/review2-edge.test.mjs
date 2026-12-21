// Edge-routing regressions for Code Review 2 (__local__/code_review2.md): R15, R17 and L15.
// The limiter tests rely on the documented per-isolate limits: status 60/min, readiness 30/min.
import assert from 'node:assert/strict';
import { before, test } from 'node:test';
import { boundedBody } from '../worker/outbound.ts';
import { bundleWorker, owner, runtime, sessionClient } from './runtime.mjs';

before(bundleWorker);
const origin = 'https://croncoil.example.com';

test('L15 · the status purge payload is read through a 256-byte bound', async () => {
  const request = size => new Request('https://croncoil.example.com/status-cache/purge', {
    method: 'POST', body: 'a'.repeat(size),
  });
  const exact = await boundedBody(request(256), 256);
  assert.deepEqual(exact, { text: 'a'.repeat(256), truncated: false });
  const oversized = await boundedBody(request(1024), 256);
  assert.equal(oversized.truncated, true, 'an oversized purge request is cut off, not buffered');
  assert.equal(oversized.text.length, 256);
});

async function login(mf) {
  const api = sessionClient(mf);
  const response = await api('login', 'POST', { token: owner });
  assert.equal(response.status, 200, JSON.stringify(response.result));
  // Expose the session material for direct fetch calls that bypass sessionClient.
  api.cookie = response.cookie;
  api.csrf = response.result.csrf;
  return api;
}

test('L15/R15 · HEAD /status/:slug is uncached, tagless, and bodyless', async t => {
  const mf = await runtime();
  t.after(() => mf.dispose());
  const api = await login(mf);
  const created = await api('status-pages', 'POST', { title: 'HEAD fixture', slug: 'head-fixture', published: true });
  assert.equal(created.status, 201, JSON.stringify(created.result));

  // HEAD first, so no earlier GET response can answer it from the entrypoint cache.
  const head = await mf.dispatchFetch(origin + '/status/head-fixture', { method: 'HEAD' });
  assert.equal(head.status, 200);
  assert.equal(await head.text(), '');
  assert.equal(head.headers.get('cache-control'), 'no-store', 'HEAD is never stored untagged');
  assert.equal(head.headers.has('cache-tag'), false);

  const get = await mf.dispatchFetch(origin + '/status/head-fixture');
  assert.equal(get.status, 200, 'the GET view still renders');
  assert.equal(get.headers.has('cache-tag'), false, 'the client-facing response strips the edge tag');
  assert.equal(get.headers.has('cloudflare-cdn-cache-control'), false);
});

test('R15 · uncached status requests are rate limited per isolate', async t => {
  const mf = await runtime();
  t.after(() => mf.dispose());
  const api = await login(mf);
  assert.equal((await api('status-pages', 'POST', { title: 'Limit fixture', slug: 'limit-fixture', published: true })).status, 201);

  let last;
  for (let index = 0; index < 61; index++) {
    last = await mf.dispatchFetch(origin + '/status/limit-fixture', { method: 'HEAD' });
  }
  assert.equal(last.status, 429, 'the 61st uncached request is rejected');
  assert.equal(last.headers.get('cache-control'), 'no-store');
  assert.equal(last.headers.get('retry-after'), '60');
});

test('R15 · repeated deep readiness probes are rate limited', async t => {
  const mf = await runtime({ bindings: { CRONCOIL_INSTALL_ID: 'fixture-install', CRONCOIL_RELEASE: '0.3.0' } });
  t.after(() => mf.dispose());
  const url = origin + '/.well-known/croncoil?check=scheduler';

  let last;
  for (let index = 0; index < 31; index++) last = await mf.dispatchFetch(url);
  assert.equal(last.status, 429, 'the 31st readiness probe in a minute is rejected');
  assert.equal(last.headers.get('cache-control'), 'no-store');
  assert.equal(last.headers.get('retry-after'), '60');
});

test('R17 · a status-page mutation commits and never exposes the purge header', async t => {
  const mf = await runtime();
  t.after(() => mf.dispose());
  const api = await login(mf);
  const response = await mf.dispatchFetch(origin + '/api/v1/status-pages', {
    method: 'POST',
    headers: { origin, cookie: api.cookie, 'x-csrf-token': api.csrf, 'content-type': 'application/json' },
    body: JSON.stringify({ title: 'Purge fixture', slug: 'purge-fixture', published: true }),
  });
  assert.equal(response.status, 201, 'the committed mutation keeps its 2xx response');
  assert.equal(response.headers.has('x-croncoil-purge-status'), false, 'the internal purge header is stripped');
  const page = await response.json();
  assert.equal((await api('status-pages/' + page.id, 'PUT', { ...page, title: 'Renamed' })).status, 200);
  assert.equal((await api('status-pages/' + page.id, 'DELETE')).status, 200);
});

test('error and redirect responses on non-public paths are not cacheable', async t => {
  const mf = await runtime();
  t.after(() => mf.dispose());

  const redirect = await mf.dispatchFetch(origin + '/dashboard', { redirect: 'manual' });
  assert.equal(redirect.status, 302);
  assert.equal(redirect.headers.get('cache-control'), 'no-store');

  const unsupported = await mf.dispatchFetch(origin + '/dashboard', { method: 'POST' });
  assert.equal(unsupported.status, 405);
  assert.equal(unsupported.headers.get('cache-control'), 'no-store');

  const wellKnown = await mf.dispatchFetch(origin + '/.well-known/croncoil', { method: 'POST' });
  assert.equal(wellKnown.status, 405);
  assert.equal(wellKnown.headers.get('cache-control'), 'no-store');

  const missing = await mf.dispatchFetch(origin + '/api/nope');
  assert.equal(missing.status, 404);
  assert.equal(missing.headers.get('cache-control'), 'no-store');
});
