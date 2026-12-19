import test from 'node:test';
import assert from 'node:assert/strict';
import { createServer as createHttpServer } from 'node:http';
import { connect as netConnect } from 'node:net';
import { proxyRelay } from '../scripts/http-proxy-relay.mjs';
import { headerPolicyError } from '../worker/headers.ts';
import { DestinationError, RELAY_ERRORS, RELAY_ERROR_HEADER, RELAY_RESULT_HEADER, RELAY_RESULT_VALUE } from '../worker/outbound.ts';
import { bundleWorker, eventually, owner, putSettings, receiver, runtime, sessionClient } from './runtime.mjs';

const TOKEN = 'relay-token-' + 'x'.repeat(40);
const TARGET = 'target.example.com';
const PROXY = 'proxy.example.com';

async function serve(t, server) {
  const sockets = new Set();
  server.on('connection', socket => {
    sockets.add(socket);
    socket.once('close', () => sockets.delete(socket));
  });
  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      server.off('error', reject);
      resolve();
    });
  });
  t.after(async () => {
    for (const socket of sockets) socket.destroy();
    server.closeAllConnections?.();
    if (server.listening) await new Promise(resolve => server.close(() => resolve()));
  });
  return server.address().port;
}

async function forwardingFixture(t) {
  const target = createHttpServer(async (req, res) => {
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    res.on('error', () => {});
    req.on('error', () => {});
    const record = { method: req.method, url: req.url, headers: req.headers, body: Buffer.concat(chunks).toString() };
    target.records.push(record);
    if (target.behavior) return target.behavior(req, res, record);
    res.writeHead(200, { 'content-type': 'text/plain' });
    res.end('upstream ok');
  });
  target.records = [];
  target.behavior = null;
  const targetPort = await serve(t, target);

  const proxy = createHttpServer();
  proxy.on('connect', (req, clientSocket, head) => {
    const upstream = netConnect(targetPort, '127.0.0.1', () => {
      clientSocket.write('HTTP/1.1 200 Connection Established\r\n\r\n');
      if (head.length) upstream.write(head);
      clientSocket.pipe(upstream);
      upstream.pipe(clientSocket);
    });
    upstream.on('error', () => clientSocket.destroy());
    clientSocket.on('error', () => upstream.destroy());
  });
  const proxyPort = await serve(t, proxy);
  return { target, targetPort, proxy, proxyPort };
}

async function startRelay(t, { proxyPort, hosts = [TARGET], resolvePublic, tlsConnect, limits, token = TOKEN } = {}) {
  const relay = proxyRelay({
    token,
    hosts,
    proxies: { office: `http://${PROXY}:${proxyPort}` },
    resolvePublic: resolvePublic ?? (async () => '127.0.0.1'),
    tlsConnect: tlsConnect ?? (({ socket }) => socket),
    ...(limits ? { limits } : {}),
  });
  const port = await serve(t, relay);
  return { relay, port };
}

function forward(port, message, { token = TOKEN, headers = {} } = {}) {
  return fetch(`http://127.0.0.1:${port}/forward`, {
    method: 'POST',
    headers: { authorization: 'Bearer ' + token, 'content-type': 'application/json', ...headers },
    body: JSON.stringify(message),
  }).then(async response => ({ status: response.status, headers: response.headers, text: await response.text() }));
}

test('shared header policy agrees across Worker validation and the relay', async t => {
  const fixture = await forwardingFixture(t);
  const { target } = fixture;
  const { port } = await startRelay(t, fixture);

  const allowed = await forward(port, {
    proxy: 'office', url: `https://${TARGET}/echo?x=1`, method: 'POST',
    headers: [['x-custom', 'one'], ['accept', 'application/json'], ['content-type', 'text/plain'],
      ['authorization', 'Bearer inner-token'], ['idempotency-key', 'key-1']],
    body: 'payload',
  });
  assert.equal(allowed.status, 200);
  assert.equal(allowed.headers.get(RELAY_RESULT_HEADER), RELAY_RESULT_VALUE);
  assert.equal(allowed.text, 'upstream ok');
  const received = target.records.at(-1);
  assert.equal(received.method, 'POST');
  assert.equal(received.url, '/echo?x=1');
  assert.equal(received.body, 'payload');
  assert.equal(received.headers['x-custom'], 'one');
  assert.equal(received.headers.accept, 'application/json');
  assert.equal(received.headers.authorization, 'Bearer inner-token');
  assert.equal(received.headers['idempotency-key'], 'key-1');
  assert.equal(received.headers['accept-encoding'], 'identity');

  const rejectedHeaders = ['host', 'connection', 'content-length', 'transfer-encoding', 'upgrade', 'te', 'trailer',
    'keep-alive', 'forwarded', 'x-forwarded-for', 'cf-connecting-ip', 'cookie', 'expect', 'accept-encoding',
    'proxy-authorization'];
  const workerOnly = ['authorization', 'idempotency-key'];
  for (const name of rejectedHeaders) {
    assert.ok(headerPolicyError(name, 'value', true), 'Worker rejects ' + name);
    assert.ok(headerPolicyError(name, 'value', false), 'Relay rejects ' + name);
    const result = await forward(port, {
      proxy: 'office', url: `https://${TARGET}/rejected`, method: 'GET', headers: [[name, 'value']],
    });
    assert.equal(result.status, 400, name + ' should be rejected by the relay');
    assert.equal(result.headers.get(RELAY_ERROR_HEADER), RELAY_ERRORS.invalidRequest);
  }
  for (const name of workerOnly) {
    assert.ok(headerPolicyError(name, 'value', true), 'Worker configuration rejects ' + name);
    assert.equal(headerPolicyError(name, 'value', false), null, 'Transport-generated ' + name + ' is allowed');
  }
  const before = target.records.length;
  for (const message of [
    { proxy: 'office', url: `https://${TARGET}/bad`, method: 'GET', headers: [['x', '1', 'extra']] },
    { proxy: 'office', url: `https://${TARGET}/bad`, method: 'GET', headers: [['x', 1]] },
    { proxy: 'office', url: `https://${TARGET}/bad`, method: 'GET', headers: [['bad name', 'value']] },
    { proxy: 'office', url: `https://${TARGET}/bad`, method: 'GET', headers: [['x', 'line\nbreak']] },
    { proxy: 'office', url: `https://${TARGET}/bad`, method: 'GET', headers: [['x', '1'], ['X', '2']] },
    { proxy: 'office', url: `https://${TARGET}/bad`, method: 'GET', headers: null },
    { proxy: 'office', url: `https://${TARGET}/bad`, method: 'GET', headers: Array.from({ length: 33 }, (_, i) => ['x' + i, '1']) },
    { proxy: 'office', url: `https://${TARGET}/bad`, method: 'TRACE', headers: [] },
    { proxy: 'office', url: `https://${TARGET}/bad`, method: 'GET', headers: [], body: 'nope' },
  ]) {
    const result = await forward(port, message);
    assert.equal(result.status, 400, JSON.stringify(message));
    assert.equal(result.headers.get(RELAY_ERROR_HEADER), RELAY_ERRORS.invalidRequest);
  }
  assert.equal(target.records.length, before, 'Rejected messages never reach the destination');
  const unauthorized = await forward(port, { proxy: 'office', url: `https://${TARGET}/`, method: 'GET', headers: [] },
    { token: 'wrong-token-' + 'y'.repeat(40) });
  assert.equal(unauthorized.status, 401);
  assert.equal(unauthorized.headers.get(RELAY_ERROR_HEADER), RELAY_ERRORS.unauthorized);
  const missingProxy = await forward(port, { proxy: 'missing', url: `https://${TARGET}/`, method: 'GET', headers: [] });
  assert.equal(missingProxy.status, 404);
  assert.equal(missingProxy.headers.get(RELAY_ERROR_HEADER), RELAY_ERRORS.proxyNotFound);
  const unapproved = await forward(port, { proxy: 'office', url: 'https://other.example.com/', method: 'GET', headers: [] });
  assert.equal(unapproved.status, 400);
  assert.equal(unapproved.headers.get(RELAY_ERROR_HEADER), RELAY_ERRORS.destinationDenied);

  await bundleWorker();
  const mf = await runtime({ onFetch: () => new Response(null, { status: 204 }) });
  t.after(() => mf.dispose());
  const api = sessionClient(mf);
  await api('login', 'POST', { token: owner });
  assert.equal((await putSettings(api, { ...(await api('settings')).result, allowlist: [receiver, TARGET] })).status, 200);
  const job = headers => ({
    name: 'Header policy', enabled: false,
    schedule: { timezone: 'UTC', kind: { type: 'interval', minutes: 5 } },
    request: { url: `https://${TARGET}/policy`, headers },
  });
  for (const name of [...rejectedHeaders, ...workerOnly]) {
    const result = await api('jobs', 'POST', job([[name, 'value']]));
    assert.equal(result.status, 400, 'Worker rejects ' + name);
    assert.match(result.result.message, /header/i);
  }
  for (const headers of [[['bad name', 'value']], [['x', 'line\nbreak']]]) {
    const result = await api('jobs', 'POST', job(headers));
    assert.equal(result.status, 400);
    assert.match(result.result.message, /header/i);
  }
  const valid = await api('jobs', 'POST', job([['x-custom', 'one'], ['accept', 'application/json'],
    ['content-type', 'text/plain'], ['user-agent', 'CronCoil test']]));
  assert.equal(valid.status, 201, JSON.stringify(valid.result));
});

test('relay classifies transient resolver failures separately from rejected destinations and inputs', async t => {
  const fixture = await forwardingFixture(t);
  const transient = await startRelay(t, {
    ...fixture,
    resolvePublic: async () => { throw new Error('EAI_AGAIN'); },
  });
  const resolverFailure = await forward(transient.port, {
    proxy: 'office', url: `https://${TARGET}/`, method: 'GET', headers: [],
  });
  assert.equal(resolverFailure.status, 503);
  assert.equal(resolverFailure.headers.get(RELAY_ERROR_HEADER), RELAY_ERRORS.resolverUnavailable);

  const rejected = await startRelay(t, {
    ...fixture,
    resolvePublic: async () => { throw new DestinationError('Non-public address'); },
  });
  const rejectedFailure = await forward(rejected.port, {
    proxy: 'office', url: `https://${TARGET}/`, method: 'GET', headers: [],
  });
  assert.equal(rejectedFailure.status, 400);
  assert.equal(rejectedFailure.headers.get(RELAY_ERROR_HEADER), RELAY_ERRORS.destinationDenied);
});

test('Worker retries transient relay failures and stops on permanent categories and unconsented writes', async t => {
  await bundleWorker();
  const relay = 'relay.example.com';
  const relays = [];
  const mf = await runtime({
    bindings: { CRONCOIL_PROXY_RELAY_URL: `https://${relay}/forward`, CRONCOIL_PROXY_RELAY_TOKEN: 'test-token' },
    onFetch: async request => {
      const url = new URL(request.url);
      assert.equal(url.hostname, relay);
      const payload = await request.json();
      relays.push(payload);
      const path = new URL(payload.url).pathname;
      if (path === '/transient') {
        const count = relays.filter(item => new URL(item.url).pathname === path).length;
        if (count === 1) {
          return new Response(null, { status: 503, headers: { [RELAY_ERROR_HEADER]: RELAY_ERRORS.resolverUnavailable } });
        }
        return new Response(null, { status: 204, headers: { [RELAY_RESULT_HEADER]: RELAY_RESULT_VALUE } });
      }
      if (path === '/permanent') {
        return new Response(null, { status: 400, headers: { [RELAY_ERROR_HEADER]: RELAY_ERRORS.destinationDenied } });
      }
      if (path === '/write') {
        return new Response(null, { status: 503, headers: { [RELAY_ERROR_HEADER]: RELAY_ERRORS.resolverUnavailable } });
      }
      if (path === '/legacy-transient') {
        const count = relays.filter(item => new URL(item.url).pathname === path).length;
        if (count === 1) return new Response(null, { status: 503 });
        return new Response(null, { status: 204, headers: { [RELAY_RESULT_HEADER]: RELAY_RESULT_VALUE } });
      }
      if (path === '/legacy-permanent') {
        return new Response(null, { status: 400 });
      }
      return new Response(null, { status: 204, headers: { [RELAY_RESULT_HEADER]: RELAY_RESULT_VALUE } });
    },
  });
  t.after(() => mf.dispose());
  const api = sessionClient(mf);
  await api('login', 'POST', { token: owner });
  assert.equal((await putSettings(api, { ...(await api('settings')).result, allowlist: [receiver, relay] })).status, 200);
  const create = async (path, request = {}) => {
    const result = await api('jobs', 'POST', {
      name: path.slice(1), enabled: false,
      schedule: { timezone: 'UTC', kind: { type: 'interval', minutes: 5 } },
      request: { url: `https://${receiver}${path}`, proxy: 'office', retries: 1, delay: 1000, exponential: false, ...request },
    });
    assert.equal(result.status, 201, JSON.stringify(result.result));
    return result.result;
  };
  const run = async job => {
    assert.equal((await api(`jobs/${job.id}/run`, 'POST')).status, 202);
  };
  const jobState = async id => (await api('jobs/' + id)).result;

  const transient = await create('/transient');
  await run(transient);
  await eventually(async () => (await jobState(transient.id)).last === 'success', 6000);
  assert.equal(relays.filter(item => new URL(item.url).pathname === '/transient').length, 2);

  const permanent = await create('/permanent');
  await run(permanent);
  await eventually(async () => (await jobState(permanent.id)).last === 'failure');
  assert.equal(relays.filter(item => new URL(item.url).pathname === '/permanent').length, 1);
  const runs = await api('jobs/' + permanent.id + '/runs');
  const evidence = await api('jobs/' + permanent.id + '/runs?run=' + runs.result.rows[0].id);
  assert.equal(evidence.result.attempts[0].error, 'HTTP proxy relay rejected the destination');

  const write = await create('/write', { method: 'POST', retryWrites: false });
  await run(write);
  await eventually(async () => (await jobState(write.id)).last === 'failure');
  assert.equal(relays.filter(item => new URL(item.url).pathname === '/write').length, 1);

  const legacyTransient = await create('/legacy-transient');
  await run(legacyTransient);
  await eventually(async () => (await jobState(legacyTransient.id)).last === 'success', 6000);
  assert.equal(relays.filter(item => new URL(item.url).pathname === '/legacy-transient').length, 2);

  const legacyPermanent = await create('/legacy-permanent');
  await run(legacyPermanent);
  await eventually(async () => (await jobState(legacyPermanent.id)).last === 'failure');
  assert.equal(relays.filter(item => new URL(item.url).pathname === '/legacy-permanent').length, 1);
});

test('relay bounds request, response, concurrency, deadline, and shutdown resources', async t => {
  const fixture = await forwardingFixture(t);
  const { target } = fixture;
  let slowStarted;
  const slowSeen = new Promise(resolve => { slowStarted = resolve; });
  let releaseSlow;
  const slowGate = new Promise(resolve => { releaseSlow = resolve; });
  let hangSeen;
  const hangStarted = new Promise(resolve => { hangSeen = resolve; });
  let hangClosed = false;
  let shutdownSeen;
  const shutdownStarted = new Promise(resolve => { shutdownSeen = resolve; });
  let shutdownClosed = false;
  target.behavior = async (req, res) => {
    if (req.url === '/slow') {
      slowStarted();
      await slowGate;
      res.writeHead(200, { 'content-type': 'text/plain' });
      res.end('slow ok');
      return;
    }
    if (req.url === '/hang') {
      hangSeen();
      req.once('close', () => { hangClosed = true; });
      res.once('close', () => { hangClosed = true; });
      return;
    }
    if (req.url === '/shutdown') {
      shutdownSeen();
      req.once('close', () => { shutdownClosed = true; });
      res.once('close', () => { shutdownClosed = true; });
      return;
    }
    if (req.url === '/large-declared') {
      res.writeHead(200, { 'content-type': 'text/plain', 'content-length': '2048' });
      res.end('a'.repeat(2048));
      return;
    }
    if (req.url === '/large-chunked') {
      res.writeHead(200, { 'content-type': 'text/plain' });
      res.write('a'.repeat(1024));
      res.end('b'.repeat(1024));
      return;
    }
    res.writeHead(200, { 'content-type': 'text/plain' });
    res.end('ok');
  };
  const { port } = await startRelay(t, {
    ...fixture,
    limits: { requestBytes: 1024, responseBytes: 1024, concurrency: 1, timeoutMs: 700 },
  });
  const message = (path, extra = {}) => ({
    proxy: 'office', url: `https://${TARGET}${path}`, method: 'GET', headers: [], ...extra,
  });

  const tooLargeRequest = await forward(port, message('/ok', { body: 'x'.repeat(2048) }),
    { headers: {} });
  assert.equal(tooLargeRequest.status, 400);
  assert.equal(tooLargeRequest.headers.get(RELAY_ERROR_HEADER), RELAY_ERRORS.invalidRequest);

  const declared = await forward(port, message('/large-declared'));
  assert.equal(declared.status, 502);
  assert.equal(declared.headers.get(RELAY_ERROR_HEADER), RELAY_ERRORS.responseTooLarge);

  await assert.rejects(forward(port, message('/large-chunked')),
    error => error instanceof TypeError || /fetch failed|terminated/i.test(String(error)));

  const first = forward(port, message('/slow'));
  await slowSeen;
  const busy = await forward(port, message('/ok'));
  assert.equal(busy.status, 503);
  assert.equal(busy.headers.get(RELAY_ERROR_HEADER), RELAY_ERRORS.busy);
  releaseSlow();
  assert.equal((await first).text, 'slow ok');

  const started = Date.now();
  const timedOut = await forward(port, message('/hang'));
  assert.equal(timedOut.status, 504);
  assert.equal(timedOut.headers.get(RELAY_ERROR_HEADER), RELAY_ERRORS.upstreamTimeout);
  assert.ok(Date.now() - started < 3000);
  await hangStarted;
  await eventually(() => hangClosed);
  assert.equal((await forward(port, message('/ok'))).status, 200, 'Timeout releases the concurrency slot');

  const shutdownRelay = await startRelay(t, {
    ...fixture,
    limits: { timeoutMs: 5000, concurrency: 1, requestBytes: 1024, responseBytes: 1024 },
  });
  const pending = forward(shutdownRelay.port, message('/shutdown')).catch(error => error);
  await shutdownStarted;
  shutdownRelay.relay.closeAllConnections();
  const closed = await Promise.race([
    new Promise(resolve => shutdownRelay.relay.close(() => resolve(true))),
    new Promise(resolve => setTimeout(() => resolve(false), 2000)),
  ]);
  assert.equal(closed, true);
  const outcome = await pending;
  assert.ok(outcome instanceof Error || outcome.status >= 400, 'In-flight client request is interrupted');
  await eventually(() => shutdownClosed);
});
