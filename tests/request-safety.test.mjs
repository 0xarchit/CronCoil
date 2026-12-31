import assert from 'node:assert/strict';
import { mkdtemp } from 'node:fs/promises';
import { resolve } from 'node:path';
import { before, test } from 'node:test';
import { bundleWorker, eventually, key, openDatabase, owner, receiver, runtime, sessionClient, putSettings } from './runtime.mjs';

before(bundleWorker);

const once = (name, at, request = {}) => ({
  name, schedule: { timezone: 'UTC', kind: { type: 'once', at } }, request: { url: 'https://' + receiver + '/', ...request },
});
const metadata = job => ({
  name: job.name, description: job.description, tags: job.tags, enabled: job.enabled,
  schedule: job.schedule, missed: job.missed, notificationMode: job.notificationMode,
  notificationIds: job.notificationIds, events: job.events, threshold: job.threshold, revision: job.revision,
});
async function login(mf) {
  const api = sessionClient(mf);
  assert.equal((await api('login', 'POST', { token: owner })).status, 200);
  return api;
}
const encoder = new TextEncoder();
const toBytes = value => Uint8Array.from(atob(value), byte => byte.charCodeAt(0));
function fromBytes(bytes) {
  let raw = '';
  for (const byte of bytes) raw += String.fromCharCode(byte);
  return btoa(raw);
}
async function encryptionKey() {
  return crypto.subtle.importKey('raw', toBytes(key), 'AES-GCM', false, ['encrypt', 'decrypt']);
}
async function encrypt(value) {
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const cipher = await crypto.subtle.encrypt({ name: 'AES-GCM', iv }, await encryptionKey(), encoder.encode(JSON.stringify(value)));
  return fromBytes(iv) + '.' + fromBytes(new Uint8Array(cipher));
}
async function decrypt(payload) {
  const [iv, cipher] = payload.split('.');
  const clear = await crypto.subtle.decrypt({ name: 'AES-GCM', iv: toBytes(iv) }, await encryptionKey(), toBytes(cipher));
  return JSON.parse(new TextDecoder().decode(clear));
}

test('H01 destination changes drop hidden request fields unless confirmed or explicitly replaced', async t => {
  const other = 'other.example.com';
  const records = [];
  const mf = await runtime({ onFetch: async request => {
    const url = new URL(request.url);
    records.push({
      host: url.hostname, path: url.pathname, search: url.search, method: request.method,
      headers: Object.fromEntries(request.headers),
      body: request.method === 'GET' || request.method === 'HEAD' ? null : await request.text(),
    });
    return Response.json({ ok: true });
  } });
  t.after(() => mf.dispose());
  const api = await login(mf);
  assert.equal((await putSettings(api, { ...(await api('settings')).result, saveWriteMode: false, allowlist: [receiver, other] })).status, 200);
  const secret = 'synthetic-h01-secret-token';
  const base = {
    enabled: true, missed: 'skip', notificationMode: 'off',
    schedule: { timezone: 'UTC', kind: { type: 'once', at: Date.now() + 120_000 } },
    request: {
      url: 'https://' + receiver + '/start', method: 'POST',
      headers: [['x-api-key', secret + '-header']], query: [['api_key', secret + '-query']],
      body: { type: 'json', value: JSON.stringify({ token: secret + '-body' }) },
      auth: { type: 'bearer', token: secret + '-bearer' },
      assertions: [{ type: 'contains', text: '"ok":true' }], expected: '200-299',
    },
  };
  const created = await api('jobs', 'POST', { ...base, name: 'Hidden request fields' });
  assert.equal(created.status, 201, JSON.stringify(created.result));
  const job = created.result;
  assert.equal(job.request.hasAuth, true);
  assert.equal(JSON.stringify(job).includes(secret), false);
  const edited = await api('jobs/' + job.id, 'PUT', { ...metadata(job), request: { url: 'https://' + other + '/moved' } });
  assert.equal(edited.status, 200, JSON.stringify(edited.result));
  assert.equal(edited.result.request.hasAuth, false);
  assert.equal((await api('jobs/' + job.id + '/run', 'POST')).status, 202);
  await eventually(async () => (await api('jobs/' + job.id)).result.last === 'success');
  const moved = records.at(-1);
  assert.deepEqual([moved.host, moved.path, moved.search], [other, '/moved', '']);
  assert.equal(JSON.stringify(moved).includes(secret), false, 'No hidden saved request material follows a destination change');
  assert.equal(moved.headers['x-api-key'], undefined);
  assert.equal(moved.headers.authorization, undefined);

  const confirmedInput = {
    ...base, name: 'Confirmed destination change',
    request: { ...base.request, url: 'https://' + receiver + '/confirmed', assertions: [{ type: 'contains', text: 'ok' }],
      body: { type: 'json', value: JSON.stringify({ token: secret + '-confirmed-body' }) } },
  };
  const confirmed = (await api('jobs', 'POST', confirmedInput)).result;
  const carried = await api('jobs/' + confirmed.id, 'PUT', {
    ...metadata(confirmed), request: { url: 'https://' + other + '/carried', confirmDestinationChange: true },
  });
  assert.equal(carried.status, 200, JSON.stringify(carried.result));
  assert.equal(carried.result.request.hasAuth, true);
  assert.equal((await api('jobs/' + confirmed.id + '/run', 'POST')).status, 202);
  await eventually(async () => (await api('jobs/' + confirmed.id)).result.last === 'success');
  const carriedRequest = records.at(-1);
  assert.equal(carriedRequest.path, '/carried');
  assert.equal(carriedRequest.headers['x-api-key'], secret + '-header');
  assert.equal(carriedRequest.headers.authorization, 'Bearer ' + secret + '-bearer');
  assert.equal(carriedRequest.search, '?api_key=' + secret + '-query');
  assert.match(carriedRequest.body, new RegExp(secret + '-confirmed-body'));

  const replacement = 'synthetic-replacement-value';
  const replacedInput = {
    ...confirmedInput, name: 'Explicit request replacement',
    request: { ...base.request, url: 'https://' + receiver + '/replaced' },
  };
  const replacedJob = (await api('jobs', 'POST', replacedInput)).result;
  const replaced = await api('jobs/' + replacedJob.id, 'PUT', {
    ...metadata(replacedJob), request: {
      url: 'https://' + other + '/replaced', method: 'POST',
      headers: [['x-api-key', replacement + '-header']], query: [['api_key', replacement + '-query']],
      body: { type: 'json', value: JSON.stringify({ token: replacement + '-body' }) },
      auth: { type: 'bearer', token: replacement + '-bearer' },
      assertions: [{ type: 'contains', text: 'ok' }],
    },
  });
  assert.equal(replaced.status, 200, JSON.stringify(replaced.result));
  assert.equal((await api('jobs/' + replacedJob.id + '/run', 'POST')).status, 202);
  await eventually(async () => (await api('jobs/' + replacedJob.id)).result.last === 'success');
  const replacedRequest = records.at(-1);
  assert.equal(JSON.stringify(replacedRequest).includes(secret), false, 'Replaced hidden fields do not forward earlier values');
  assert.equal(replacedRequest.headers['x-api-key'], replacement + '-header');
  assert.equal(replacedRequest.headers.authorization, 'Bearer ' + replacement + '-bearer');
  assert.match(replacedRequest.body, new RegExp(replacement + '-body'));
  assert.equal((await api('jobs/' + job.id, 'PUT', {
    ...metadata(edited.result), request: { url: 'https://' + other + '/bad', confirmDestinationChange: 'true' },
  })).status, 400);
});

test('H02 stored and returned previews are small and redact credential values', async t => {
  const pathToken = 'synthetic-preview-token-7c1f';
  const credentialToken = 'synthetic-credential-preview-token';
  const mf = await runtime({ onFetch: request => {
    const path = new URL(request.url).pathname;
    if (path.startsWith('/echo')) {
      return new Response(
        `token=${pathToken} encoded=${encodeURIComponent(pathToken)} json=${JSON.stringify({ token: pathToken })} ` +
        'Authorization: Bearer synthetic-other-token-xyz password="hunter2 with spaces" ' + 'x'.repeat(5000),
        { status: 200 });
    }
    if (path === '/credential') return Response.json({ echo: request.headers.get('authorization'), ok: true });
    return Response.json({ ok: true });
  } });
  t.after(() => mf.dispose());
  const api = await login(mf);
  assert.equal((await putSettings(api, { ...(await api('settings')).result, saveWriteMode: false, allowlist: [receiver] })).status, 200);

  const credential = await api('jobs', 'POST', once('Credential preview', Date.now() + 120_000, {
    url: 'https://' + receiver + '/credential', method: 'GET',
    auth: { type: 'bearer', token: credentialToken }, preview: true,
    assertions: [{ type: 'contains', text: credentialToken }],
  }));
  assert.equal(credential.status, 201, JSON.stringify(credential.result));
  assert.equal((await api('jobs/' + credential.result.id + '/run', 'POST')).status, 202);
  await eventually(async () => (await api('jobs/' + credential.result.id)).result.last === 'success');
  const credentialRow = (await api('logs?job=' + credential.result.id)).result.rows[0];
  assert.equal(credentialRow.preview, null, 'Credential-bearing requests never retain previews');
  assert.equal(JSON.stringify((await api('logs?job=' + credential.result.id)).result).includes(credentialToken), false);

  const pathJob = await api('jobs', 'POST', once('Path token preview', Date.now() + 120_000, {
    url: 'https://' + receiver + '/echo/' + pathToken, preview: true,
  }));
  assert.equal(pathJob.status, 201, JSON.stringify(pathJob.result));
  assert.equal((await api('jobs/' + pathJob.result.id + '/run', 'POST')).status, 202);
  await eventually(async () => (await api('jobs/' + pathJob.result.id)).result.last === 'success');
  const row = (await api('logs?job=' + pathJob.result.id)).result.rows[0];
  assert.equal(typeof row.preview, 'string');
  for (const secret of [pathToken, encodeURIComponent(pathToken), 'synthetic-other-token-xyz', 'hunter2 with spaces']) {
    assert.equal(row.preview.includes(secret), false, `Preview redacts ${secret}`);
  }
  assert.ok(Buffer.byteLength(row.preview, 'utf8') <= 1024, 'Stored previews are bounded to 1 KiB');
  const returned = JSON.stringify((await api('logs?job=' + pathJob.result.id)).result);
  assert.equal(returned.includes(pathToken), false);
  assert.equal(returned.includes('synthetic-other-token-xyz'), false);
  assert.equal(returned.includes('hunter2 with spaces'), false);
});

test('H03 retries separate permanent rejections, assertion failures, transport errors, and write consent', async t => {
  const calls = [];
  const transient = new Set(['/transient', '/write-consent']);
  const mf = await runtime({ onFetch: async request => {
    const path = new URL(request.url).pathname;
    calls.push(path);
    if (path === '/permanent') return new Response('missing', { status: 404 });
    if (path === '/assertion') return Response.json({ ok: false });
    if (transient.has(path)) {
      if (calls.filter(item => item === path).length === 1) return new Response('temporary', { status: 503 });
      return new Response(null, { status: 204 });
    }
    if (path === '/write-no-consent') return new Response('temporary', { status: 503 });
    return new Response(null, { status: 204 });
  } });
  t.after(() => mf.dispose());
  const api = await login(mf);
  assert.equal((await putSettings(api, { ...(await api('settings')).result, saveWriteMode: false, allowlist: [receiver] })).status, 200);
  const at = Date.now() + 120_000;
  const create = async (name, request) => {
    const response = await api('jobs', 'POST', once(name, at, request));
    assert.equal(response.status, 201, JSON.stringify(response.result));
    return response.result;
  };
  const permanent = await create('Permanent rejection', { url: 'https://' + receiver + '/permanent', retries: 2, delay: 1000 });
  const assertion = await create('Failed assertion', {
    url: 'https://' + receiver + '/assertion', retries: 2, delay: 1000,
    assertions: [{ type: 'equals', pointer: '/ok', value: true }],
  });
  const transientJob = await create('Transient status', { url: 'https://' + receiver + '/transient', retries: 1, delay: 1000 });
  const noConsent = await create('Write without consent', {
    url: 'https://' + receiver + '/write-no-consent', method: 'POST', retries: 1, delay: 1000,
    body: { type: 'json', value: '{"write":true}' },
  });
  const consent = await create('Write with consent', {
    url: 'https://' + receiver + '/write-consent', method: 'POST', retries: 1, delay: 1000, retryWrites: true,
    body: { type: 'json', value: '{"write":true}' },
  });
  for (const job of [permanent, assertion, transientJob, noConsent, consent]) {
    assert.equal((await api('jobs/' + job.id + '/run', 'POST')).status, 202);
  }
  await eventually(async () => {
    const states = await Promise.all([permanent, assertion, transientJob, noConsent, consent].map(async job => (await api('jobs/' + job.id)).result.last));
    return states[0] === 'failure' && states[1] === 'failure' && states[2] === 'success' &&
      states[3] === 'failure' && states[4] === 'success';
  }, 8000);
  // A pending retry would surface as retry_wait in the persisted queue state; no fixed sleep is needed.
  for (const job of [permanent, assertion, transientJob, noConsent, consent]) {
    assert.notEqual((await api('jobs/' + job.id)).result.queue.state, 'retry_wait');
  }
  const count = path => calls.filter(item => item === path).length;
  assert.equal(count('/permanent'), 1, 'Permanent remote rejections are not retried');
  assert.equal(count('/assertion'), 1, 'Deterministic assertion failures are not retried');
  assert.equal(count('/transient'), 2, 'Transient read failures retry');
  assert.equal(count('/write-no-consent'), 1, 'Writes do not retry without explicit consent');
  assert.equal(count('/write-consent'), 2, 'Explicit write retry consent retries transient failures');
  assert.equal((await api('jobs', 'POST', once('Invalid write consent', at, { retryWrites: 'yes' }))).status, 400);
  const noConsentLogs = (await api('logs?job=' + noConsent.id)).result.rows;
  assert.equal(noConsentLogs.length, 1);
});

test('an interrupted preview body preserves the HTTP status outcome', async t => {
  const mf = await runtime({ onFetch: req => {
    const status = new URL(req.url).pathname === '/ok' ? 200 : 404;
    return new Response(new ReadableStream({
      start(controller) {
        controller.enqueue(new TextEncoder().encode('partial body'));
        setTimeout(() => controller.error(new Error('Fixture body interrupted')), 100);
      },
    }), { status, headers: { 'content-length': '100' } });
  } });
  t.after(() => mf.dispose());
  const api = await login(mf);
  assert.equal((await putSettings(api, { ...(await api('settings')).result, allowlist: [receiver] })).status, 200);

  for (const [path, status, ok] of [['/ok', 200, true], ['/missing', 404, false]]) {
    const result = await api('jobs/test', 'POST', { request: { url: 'https://' + receiver + path, preview: true, timeout: 2000 } });
    assert.equal(result.status, 200);
    assert.equal(result.result.status, status);
    assert.equal(result.result.ok, ok);
    assert.equal(result.result.preview, null);
    assert.equal(result.result.error, ok ? null : 'Unexpected HTTP status');
  }
  const requiredBody = await api('jobs/test', 'POST', { request: { url: 'https://' + receiver + '/ok', timeout: 2000,
    assertions: [{ type: 'contains', text: 'complete body' }], preview: true } });
  assert.equal(requiredBody.status, 200);
  assert.equal(requiredBody.result.status, 200);
  assert.equal(requiredBody.result.ok, false);
  assert.equal(requiredBody.result.preview, null);
});

test('H03 legacy stored write jobs keep explicit retry configuration', async t => {
  const persist = await mkdtemp(resolve('.wrangler', 'legacy-write-'));
  let mf = await runtime({ persist, onFetch: () => new Response(null, { status: 503 }) });
  t.after(() => mf?.dispose());
  let api = await login(mf);
  assert.equal((await putSettings(api, { ...(await api('settings')).result, saveWriteMode: false, allowlist: [receiver] })).status, 200);
  const created = await api('jobs', 'POST', once('Legacy write retry', Date.now() + 120_000, {
    url: 'https://' + receiver + '/legacy-write', method: 'POST', retries: 1, delay: 1000,
    body: { type: 'json', value: '{"legacy":true}' },
  }));
  assert.equal(created.status, 201, JSON.stringify(created.result));
  const id = created.result.id;
  await mf.dispose();
  mf = undefined;
  const db = await openDatabase(persist);
  try {
    const row = db.prepare('SELECT encrypted FROM requests WHERE job_id = ?').get(id);
    const stored = await decrypt(row.encrypted);
    delete stored.retryWrites;
    db.prepare('UPDATE requests SET encrypted = ? WHERE job_id = ?').run(await encrypt(stored), id);
  } finally { db.close(); }
  let calls = 0;
  mf = await runtime({ persist, onFetch: () => new Response(null, { status: ++calls === 1 ? 503 : 204 }) });
  api = await login(mf);
  const detail = (await api('jobs/' + id)).result;
  assert.equal(detail.request.retryWrites, true, 'Legacy write retry consent remains visible');
  assert.equal((await api('jobs/' + id + '/run', 'POST')).status, 202);
  await eventually(async () => (await api('jobs/' + id)).result.last === 'success', 8000);
  assert.equal(calls, 2, 'Legacy explicit write retry configuration still retries');
});

test('H04 settings revision rejects stale forms and host approvals advance it', async t => {
  const mf = await runtime({ onFetch: () => new Response(null, { status: 204 }) });
  t.after(() => mf.dispose());
  const api = await login(mf);
  const initial = (await api('settings')).result;
  assert.ok(Number.isSafeInteger(initial.revision) && initial.revision >= 0);
  const draftA = { ...initial, timezone: 'UTC' };
  const draftB = { ...initial, allowlist: [receiver] };
  const first = await api('settings', 'PUT', draftA);
  assert.equal(first.status, 200, JSON.stringify(first.result));
  assert.equal(first.result.revision, initial.revision + 1);
  const second = await api('settings', 'PUT', draftB);
  assert.equal(second.status, 409, 'A stale form cannot overwrite a newer save');
  assert.match(second.result.message, /Settings changed/);
  const saved = (await api('settings')).result;
  assert.equal(saved.timezone, 'UTC');
  assert.deepEqual(saved.allowlist, []);

  const beforeApproval = saved;
  const approved = await api('settings/approved-hosts', 'POST', { host: receiver });
  assert.equal(approved.status, 200);
  assert.equal(approved.result.revision, beforeApproval.revision + 1);
  assert.ok(approved.result.allowlist.includes(receiver));
  const staleRestore = await api('settings', 'PUT', { ...beforeApproval, allowlist: [] });
  assert.equal(staleRestore.status, 409, 'A stale form cannot undo host approval');
  assert.ok((await api('settings')).result.allowlist.includes(receiver));

  const legacyClient = { ...(await api('settings')).result, allowlist: [receiver], timezone: 'Asia/Kolkata' };
  delete legacyClient.revision;
  const accepted = await api('settings', 'PUT', legacyClient);
  assert.equal(accepted.status, 200, 'Old clients without a revision remain supported');
  assert.equal(accepted.result.revision, approved.result.revision + 1);
  assert.equal(accepted.result.timezone, 'Asia/Kolkata');
  assert.equal((await api('settings', 'PUT', { ...accepted.result, revision: '0' })).status, 400);
  assert.equal((await api('settings', 'PUT', { ...accepted.result, revision: -1 })).status, 400);
});

test('D05 enabled must be a boolean when supplied and still defaults on when omitted', async t => {
  const mf = await runtime({ onFetch: () => new Response(null, { status: 204 }) });
  t.after(() => mf.dispose());
  const api = await login(mf);
  assert.equal((await putSettings(api, { ...(await api('settings')).result, allowlist: [receiver] })).status, 200);
  const base = {
    name: 'Enabled validation', schedule: { timezone: 'UTC', kind: { type: 'interval', minutes: 5 } },
    request: { url: 'https://' + receiver + '/' },
  };
  for (const enabled of ['false', 'true', 0, 1, null, [], {}]) {
    const response = await api('jobs', 'POST', { ...base, enabled });
    assert.equal(response.status, 400, `enabled ${JSON.stringify(enabled)} is rejected`);
  }
  const omitted = await api('jobs', 'POST', base);
  assert.equal(omitted.status, 201, JSON.stringify(omitted.result));
  assert.equal(omitted.result.enabled, true, 'Omitted enabled keeps the existing default');
  const disabled = await api('jobs', 'POST', { ...base, name: 'Disabled job', enabled: false });
  assert.equal(disabled.status, 201);
  assert.equal(disabled.result.enabled, false);
  const malformed = await api('jobs/' + disabled.result.id, 'PUT', {
    ...base, name: 'Renamed disabled', enabled: 'false', revision: disabled.result.revision,
  });
  assert.equal(malformed.status, 400);
  const unchanged = (await api('jobs/' + disabled.result.id)).result;
  assert.equal(unchanged.enabled, false);
  assert.equal(unchanged.name, 'Disabled job');
});
