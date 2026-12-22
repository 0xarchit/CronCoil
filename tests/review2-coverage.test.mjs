import assert from 'node:assert/strict';
import { mkdtemp } from 'node:fs/promises';
import { resolve } from 'node:path';
import { before, test } from 'node:test';
import { bundleWorker, eventually, openDatabase, owner, receiver, runtime, sessionClient, putSettings } from './runtime.mjs';

before(bundleWorker);

const origin = 'https://croncoil.example.com';
const once = (name, at, request = {}) => ({
  name, schedule: { timezone: 'UTC', kind: { type: 'once', at } },
  request: { url: 'https://' + receiver + '/', ...request },
});

async function login(mf) {
  const api = sessionClient(mf);
  const response = await api('login', 'POST', { token: owner });
  assert.equal(response.status, 200, JSON.stringify(response.result));
  return { api, response };
}

test('SSRF checks block metadata, private, reserved, IPv6, and mixed DNS answers before fetching', async t => {
  const cases = [
    { host: 'metadata.ssrf.example.com', type: 1, answers: ['169.254.169.254'] },
    { host: 'private-ten.ssrf.example.com', type: 1, answers: ['10.0.0.1'] },
    { host: 'private-192.ssrf.example.com', type: 1, answers: ['192.168.1.1'] },
    { host: 'unspecified.ssrf.example.com', type: 1, answers: ['0.0.0.0'] },
    { host: 'loopback6.ssrf.example.com', type: 28, answers: ['::1'] },
    { host: 'mapped6.ssrf.example.com', type: 28, answers: ['::ffff:127.0.0.1'] },
    { host: 'ula6.ssrf.example.com', type: 28, answers: ['fd00::1'] },
    { host: 'mixed.ssrf.example.com', type: 1, answers: ['93.184.215.14', '10.0.0.1'] },
  ];
  const publicHost = 'public.ssrf.example.com';
  const answers = new Map(cases.map(entry => [entry.host + ':' + entry.type, entry.answers]));
  const fetched = [];
  const mf = await runtime({
    onDns(host, type) {
      const records = answers.get(host + ':' + type);
      return records && Response.json({ Status: 0, Answer: records.map(data => ({ type, data })) });
    },
    onFetch(request) {
      fetched.push(new URL(request.url).hostname);
      return new Response(null, { status: 204 });
    },
  });
  t.after(() => mf.dispose());
  const { api } = await login(mf);
  assert.equal((await putSettings(api, { ...(await api('settings')).result, saveWriteMode: false,
    allowlist: [...cases.map(entry => entry.host), publicHost, receiver] })).status, 200);

  const create = async host => {
    const created = await api('jobs', 'POST', once('DNS ' + host, Date.now() + 120_000, { url: 'https://' + host + '/' }));
    assert.equal(created.status, 201, JSON.stringify(created.result));
    assert.equal((await api('jobs/' + created.result.id + '/run', 'POST')).status, 202);
    return created.result.id;
  };

  const blocked = [];
  for (const entry of cases) blocked.push({ ...entry, id: await create(entry.host) });
  await eventually(async () => {
    const details = await Promise.all(blocked.map(entry => api('jobs/' + entry.id)));
    return details.every(detail => detail.result.last === 'failure');
  });
  for (const entry of blocked) {
    assert.equal(fetched.includes(entry.host), false, entry.host + ' never reaches fetch');
    const rows = (await api('logs?job=' + entry.id)).result.rows;
    assert.equal(rows.length, 1, entry.host + ' records exactly one attempt');
    assert.match(rows[0].error, /blocked address/, entry.host + ' is rejected by the address policy');
  }

  const publicId = await create(publicHost);
  await eventually(async () => (await api('jobs/' + publicId)).result.last === 'success');
  assert.ok(fetched.some(host => host === publicHost), 'A public DNS answer proceeds to the request');
});

test('session lifecycle enforces expiry, the 20-session cap, and logout cookie clearing', async t => {
  const persist = await mkdtemp(resolve('.wrangler', 'review2-sessions-'));
  let mf = await runtime({ persist });
  t.after(() => mf?.dispose());

  const { api, response: firstLogin } = await login(mf);
  const first = await api('session');
  assert.equal(first.status, 200);
  assert.ok(first.result.csrf);
  assert.ok(first.result.expires > Date.now());

  const logout = await api('session', 'DELETE');
  assert.equal(logout.status, 200);
  assert.match(logout.setCookie, /^__Host-croncoil=;/);
  assert.match(logout.setCookie, /Max-Age=0/);
  const revoked = await sessionClient(mf)('session', 'GET', undefined, { cookie: firstLogin.cookie });
  assert.equal(revoked.status, 401, 'The logged-out cookie no longer authenticates');

  const second = await api('login', 'POST', { token: owner });
  assert.equal(second.status, 200);
  await mf.dispose();
  mf = undefined;
  const db = await openDatabase(persist);
  try { db.prepare('UPDATE sessions SET expires = ?').run(Date.now() - 1); } finally { db.close(); }

  mf = await runtime({ persist });
  const expired = await sessionClient(mf)('session', 'GET', undefined, { cookie: second.cookie });
  assert.equal(expired.status, 401);
  assert.match(expired.result.message, /expired/i);

  const client = sessionClient(mf);
  const cookies = [];
  for (let index = 0; index < 21; index++) {
    const response = await client('login', 'POST', { token: owner });
    assert.equal(response.status, 200, JSON.stringify(response.result));
    cookies.push(response.cookie);
  }
  let valid = 0;
  for (const cookie of cookies) {
    if ((await sessionClient(mf)('session', 'GET', undefined, { cookie })).status === 200) valid++;
  }
  assert.equal(valid, 20, 'Logging in past the cap retires the oldest sessions');
  await mf.dispose();
  mf = undefined;
  const checked = await openDatabase(persist);
  try { assert.equal(checked.prepare('SELECT COUNT(*) AS count FROM sessions').get().count, 20); }
  finally { checked.close(); }
});

test('mutations without the session CSRF token are rejected', async t => {
  const mf = await runtime({ onFetch: () => new Response(null, { status: 204 }) });
  t.after(() => mf.dispose());
  const { api, response: session } = await login(mf);
  assert.equal((await putSettings(api, { ...(await api('settings')).result, allowlist: [receiver] })).status, 200);
  const input = once('CSRF fixture', Date.now() + 120_000);
  const created = await api('jobs', 'POST', input);
  assert.equal(created.status, 201, JSON.stringify(created.result));
  const { request: _request, ...metadata } = input;
  const put = headers => mf.dispatchFetch(origin + '/api/v1/jobs/' + created.result.id, {
    method: 'PUT',
    headers: { origin, cookie: session.cookie, 'content-type': 'application/json', ...headers },
    body: JSON.stringify({ ...metadata, enabled: true, revision: created.result.revision, name: 'Renamed job' }),
  });

  const missing = await put();
  assert.equal(missing.status, 403);
  assert.equal((await missing.json()).code, 'csrf');
  assert.equal((await put({ 'x-csrf-token': 'not-the-session-token' })).status, 403);
  const accepted = await put({ 'x-csrf-token': session.result.csrf });
  assert.equal(accepted.status, 200, await accepted.text());
  assert.equal((await api('jobs/' + created.result.id)).result.name, 'Renamed job');
});

test('latency thresholds mark components degraded for both 90 and 95 percentiles', async t => {
  const persist = await mkdtemp(resolve('.wrangler', 'review2-latency-'));
  let mf = await runtime({ persist, onFetch: () => new Response(null, { status: 204 }) });
  t.after(() => mf?.dispose());
  let { api } = await login(mf);
  assert.equal((await putSettings(api, { ...(await api('settings')).result, allowlist: [receiver] })).status, 200);
  const job = (await api('jobs', 'POST', {
    name: 'Latency source',
    schedule: { timezone: 'UTC', kind: { type: 'interval', minutes: 5 } },
    request: { url: 'https://' + receiver + '/' },
  })).result;
  const page = (await api('status-pages', 'POST', {
    title: 'Latency page', slug: 'latency-page', published: true, showLatency: true,
    components: [
      { sourceType: 'job', sourceId: job.id, label: 'P90 service', latencyThreshold: 1000, latencyPercentile: 90 },
      { sourceType: 'job', sourceId: job.id, label: 'P95 service', latencyThreshold: 1000, latencyPercentile: 95 },
    ],
  })).result;
  assert.equal(page.components.length, 2);
  await mf.dispose();
  mf = undefined;

  const db = await openDatabase(persist);
  try {
    const insert = db.prepare(`INSERT INTO runs (id, job_id, job_name, revision, source, scheduled, state, finished, response_ms)
      VALUES (?, ?, ?, ?, 'scheduled', ?, 'success', ?, ?)`);
    const finished = Date.now() - 60_000;
    db.exec('BEGIN');
    // A fresh job has execution_revision 1; 20 samples of 100..2000 ms put p90 at 1800 and p95 at 1900.
    for (let index = 1; index <= 20; index++) {
      insert.run(crypto.randomUUID(), job.id, job.name, 1, finished + index * 1000, finished + index * 1000, index * 100);
    }
    db.exec('COMMIT');
  } finally { db.close(); }

  mf = await runtime({ persist, onFetch: () => new Response(null, { status: 204 }) });
  api = (await login(mf)).api;
  const detail = (await api('status-pages/' + page.id)).result;
  const [p90, p95] = page.components;
  assert.equal(detail.componentHealth[p90.id], 'Degraded Performance');
  assert.equal(detail.componentHealth[p95.id], 'Degraded Performance');
  const markup = await (await mf.dispatchFetch(origin + '/status/' + page.slug)).text();
  assert.match(markup, /Latency above threshold/);
  assert.match(markup, /Latency percentile 1800 ms/);
  assert.match(markup, /Latency percentile 1900 ms/);

  const relaxed = await api('status-pages/' + page.id, 'PUT', {
    ...detail, components: detail.components.map(item => ({ ...item, latencyThreshold: 5000 })),
  });
  assert.equal(relaxed.status, 200, JSON.stringify(relaxed.result));
  const health = (await api('status-pages/' + page.id)).result.componentHealth;
  assert.equal(health[p90.id], 'Operational');
  assert.equal(health[p95.id], 'Operational');
});
