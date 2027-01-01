import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import test from 'node:test';
import { bundleWorker, eventually, owner, putSettings, receiver, runtime, sessionClient } from './runtime.mjs';

async function login(mf) {
  const api = sessionClient(mf);
  assert.equal((await api('login', 'POST', { token: owner })).status, 200);
  return api;
}

await bundleWorker();

test('direct HTTP proxy validation accepts URL and host:port:user:pass formats and blocks private/invalid proxies', async t => {
  const mf = await runtime({ onFetch: () => new Response('ok') });
  t.after(() => mf.dispose());
  const api = await login(mf);
  const settings = (await api('settings')).result;
  assert.equal((await putSettings(api, { ...settings, allowlist: [receiver] })).status, 200);

  // Valid host:port:user:pass normalizes to http://user:pass@host:port/
  const created = await api('jobs', 'POST', {
    name: 'Direct proxy colon format',
    enabled: false,
    request: { url: `https://${receiver}/hook`, proxy: '45.38.107.97:6014:alice:secret' },
    schedule: { timezone: 'UTC', kind: { type: 'interval', minutes: 60 } },
  });
  assert.equal(created.status, 201);
  const fetched = await api(`jobs/${created.result.id}`);
  assert.equal(fetched.result.request.proxy, 'http://alice:secret@45.38.107.97:6014/');

  // Valid http:// URL
  const updated = await api(`jobs/${created.result.id}`, 'PUT', {
    revision: fetched.result.revision,
    name: 'Direct proxy colon format',
    enabled: false,
    request: { url: `https://${receiver}/hook`, proxy: 'http://bob:pass@45.38.107.97:6014' },
    schedule: { timezone: 'UTC', kind: { type: 'interval', minutes: 60 } },
  });
  assert.equal(updated.status, 200);
  const fetchedUpdated = await api(`jobs/${created.result.id}`);
  assert.equal(fetchedUpdated.result.request.proxy, 'http://bob:pass@45.38.107.97:6014/');

  // Rejects loopback, private IPs, blocked port 25, and unconfigured named relay
  for (const bad of ['127.0.0.1:8080', 'http://10.0.0.1:3128', 'http://45.38.107.97:25', 'not-a-proxy!']) {
    const res = await api('jobs', 'POST', {
      name: 'Bad proxy',
      enabled: false,
      request: { url: `https://${receiver}/hook`, proxy: bad },
      schedule: { timezone: 'UTC', kind: { type: 'interval', minutes: 60 } },
    });
    assert.equal(res.status, 400, `expected 400 for ${bad}`);
  }

  const relayRes = await api('jobs', 'POST', {
    name: 'Unconfigured relay',
    enabled: false,
    request: { url: `https://${receiver}/hook`, proxy: 'office' },
    schedule: { timezone: 'UTC', kind: { type: 'interval', minutes: 60 } },
  });
  assert.equal(relayRes.status, 400);
  assert.match(relayRes.result.message, /relay/i);
});

const proxiesPath = resolve('.local/proxies.txt');
const firstProxy = existsSync(proxiesPath)
  ? readFileSync(proxiesPath, 'utf8').split(/\r?\n/).map(s => s.trim()).find(Boolean)
  : process.env.CRONCOIL_TEST_PROXY;

test('live job test and scheduled run succeed through an HTTP proxy from .local/proxies.txt', { skip: !firstProxy }, async t => {
  const [expectedIp] = firstProxy.split(':');
  const mf = await runtime();
  t.after(() => mf.dispose());
  const api = await login(mf);
  const settings = (await api('settings')).result;
  assert.equal((await putSettings(api, { ...settings, saveWriteMode: false, allowlist: ['api.ipify.org'] })).status, 200);

  // 1. Test Request via POST /api/v1/jobs/test
  const testRes = await api('jobs/test', 'POST', {
    request: {
      url: 'https://api.ipify.org?format=json',
      proxy: firstProxy,
      timeout: 20_000,
      assertions: [{ type: 'contains', text: expectedIp }],
    },
  });
  assert.equal(testRes.status, 200);
  assert.equal(testRes.result.outcome, 'success', JSON.stringify(testRes.result));
  assert.equal(testRes.result.status, 200);

  // 2. Create a job with the proxy and run it via POST /api/v1/jobs/:id/run
  const job = await api('jobs', 'POST', {
    name: 'Live proxy job',
    enabled: false,
    request: {
      url: 'https://api.ipify.org?format=json',
      proxy: firstProxy,
      timeout: 20_000,
      assertions: [{ type: 'contains', text: expectedIp }],
    },
    schedule: { timezone: 'UTC', kind: { type: 'interval', minutes: 60 } },
  });
  assert.equal(job.status, 201);

  const triggered = await api(`jobs/${job.result.id}/run`, 'POST');
  assert.equal(triggered.status, 202);

  const finished = await eventually(async () => {
    const logs = await api(`logs?job=${job.result.id}`);
    const row = logs.result.rows?.[0];
    return row && row.outcome !== 'running' ? row : null;
  }, 20_000);
  assert.equal(finished.outcome, 'success', JSON.stringify(finished));
  assert.equal(finished.status, 200);
});
