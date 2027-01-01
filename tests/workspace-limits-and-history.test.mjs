import assert from 'node:assert/strict';
import { mkdtemp } from 'node:fs/promises';
import { resolve } from 'node:path';
import { before, test } from 'node:test';
import { bundleWorker, eventually, openDatabase, owner, receiver, runtime, sessionClient, putSettings } from './runtime.mjs';

before(bundleWorker);

const DAY = 86_400_000;

async function login(mf) {
  const api = sessionClient(mf);
  assert.equal((await api('login', 'POST', { token: owner })).status, 200);
  return api;
}

async function editDatabase(persist, edit) {
  const db = await openDatabase(persist);
  try { return edit(db); } finally { db.close(); }
}

test('closed-day rollups match raw dashboard and public history and expire on legacy deletion', async t => {
  const persist = await mkdtemp(resolve('.wrangler', 'run-rollups-'));
  let mf = await runtime({ persist, onFetch: () => new Response(null, { status: 204 }) });
  t.after(() => mf?.dispose());
  let api = await login(mf);
  assert.equal((await putSettings(api, { ...(await api('settings')).result, allowlist: [receiver], retention: 7 })).status, 200);
  const create = (name) => api('jobs', 'POST', { name, enabled: false, request: { url: 'https://' + receiver },
    schedule: { timezone: 'UTC', kind: { type: 'interval', minutes: 60 } } });
  const job = (await create('Rollup service')).result;
  const helper = (await create('Wake scheduler')).result;
  assert.equal((await api('status-pages', 'POST', { title: 'Rollup service', slug: 'rollup-service', published: true,
    showLatency: false, components: [{ sourceType: 'job', sourceId: job.id, label: 'Rollup service' }] })).status, 201);
  await mf.dispose();
  mf = undefined;
  const yesterday = Math.floor(Date.now() / DAY) * DAY - DAY;
  const successId = crypto.randomUUID();
  await editDatabase(persist, db => {
    const insert = db.prepare(`INSERT INTO runs (id, job_id, job_name, revision, source, scheduled, state, finished)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?)`);
    for (const [i, source, state, revision] of [
      [1, 'scheduled', 'success', 1], [2, 'scheduled', 'failure', 1], [3, 'scheduled', 'interrupted', 1],
      [4, 'manual', 'failure', 1], [5, 'scheduled', 'failure', 0],
    ]) insert.run(i === 1 ? successId : crypto.randomUUID(), job.id, job.name, revision, source, yesterday + i, state, yesterday + i);
  });
  const open = async () => {
    mf = await runtime({ persist, onFetch: () => new Response(null, { status: 204 }) });
    return login(mf);
  };
  api = await open();
  const activity = async () => (await api('analytics?range=7d&activity=1&refresh=fresh')).result.activity.find(row => row.day === new Date(yesterday).toISOString().slice(0, 10));
  const publicMarkup = () => mf.dispatchFetch('https://croncoil.example.com/status/rollup-service').then(res => res.text());
  const raw = await activity();
  assert.deepEqual([raw.success, raw.failures], [1, 4]);
  const markup = await publicMarkup();
  assert.match(markup, /50\.00%/);
  assert.equal((await api('jobs/' + helper.id + '/run', 'POST')).status, 202);
  await eventually(async () => (await api('jobs/' + helper.id)).result.last === 'success');
  assert.deepEqual(await activity(), raw);
  await mf.dispose();
  mf = undefined;
  await editDatabase(persist, db => {
    assert.ok(db.prepare('SELECT 1 FROM run_day_rollups WHERE day = ?').get(yesterday));
  });
  api = await open();
  assert.match(await publicMarkup(), /50\.00%/);
  await mf.dispose();
  mf = undefined;
  await editDatabase(persist, db => {
    db.prepare('DELETE FROM runs WHERE id = ?').run(successId);
    assert.equal(db.prepare('SELECT 1 FROM run_day_rollups WHERE day = ?').get(yesterday), undefined);
  });
  api = await open();
  assert.equal((await activity()).success, 0);
  assert.match(await publicMarkup(), /0\.00%/);
});

test('optional KV archive keeps expired attempts on failure and downloads an acknowledged batch', async t => {
  const persist = await mkdtemp(resolve('.wrangler', 'log-archive-'));
  let mf = await runtime({ persist, onFetch: () => new Response(null, { status: 204 }) });
  t.after(() => mf?.dispose());
  let api = await login(mf);
  assert.equal((await api('log-archive')).status, 404);
  assert.equal((await putSettings(api, { ...(await api('settings')).result, retention: 1, allowlist: [receiver] })).status, 200);
  const { result: job } = await api('jobs', 'POST', { name: 'Archive fixture', enabled: false,
    request: { url: 'https://' + receiver }, schedule: { timezone: 'UTC', kind: { type: 'interval', minutes: 60 } } });
  await mf.dispose();
  mf = undefined;
  const at = Date.now() - 2 * DAY;
  const run = crypto.randomUUID();
  const attempt = crypto.randomUUID();
  await editDatabase(persist, db => {
    db.prepare(`INSERT INTO runs (id, job_id, job_name, revision, source, scheduled, state, finished)
      VALUES (?, ?, ?, 1, 'manual', ?, 'failure', ?)`).run(run, job.id, job.name, at, at);
    db.prepare(`INSERT INTO attempts (id, run_id, job_id, job_name, source, scheduled, started, finished, drift,
      duration, attempt, status, outcome, error) VALUES (?, ?, ?, ?, 'manual', ?, ?, ?, 0, 10, 1, 503, 'failure', 'Fixture error')`)
      .run(attempt, run, job.id, job.name, at, at, at);
  });
  const alarmCount = { value: 0 };
  const options = { persist, onAlarm: starting => { if (!starting) alarmCount.value++; }, onFetch: () => new Response(null, { status: 204 }) };
  mf = await runtime({ ...options, bindings: { CRONCOIL_LOG_ARCHIVE: {} } });
  api = await login(mf);
  await api('session');
  await eventually(() => alarmCount.value > 0);
  assert.equal((await api('log-archive')).result.rows.length, 0);
  assert.equal((await api('logs')).result.archiveAvailable, true);
  await mf.dispose();
  mf = undefined;
  await editDatabase(persist, db => {
    assert.ok(db.prepare('SELECT 1 FROM attempts WHERE id = ?').get(attempt));
    db.prepare("DELETE FROM settings WHERE key = 'logArchiveNext'").run();
  });
  mf = await runtime({ ...options, kvNamespaces: { CRONCOIL_LOG_ARCHIVE: 'test-log-archive' } });
  api = await login(mf);
  await api('session');
  const batches = await eventually(async () => {
    const page = await api('log-archive');
    return page.result.rows[0];
  });
  assert.equal(batches.entries, 1);
  const downloaded = await api('log-archive/' + batches.id);
  assert.equal(downloaded.status, 200);
  assert.equal(downloaded.result[0].id, attempt);
  assert.equal(downloaded.result[0].error, 'Fixture error');
  assert.equal((await sessionClient(mf)('log-archive/' + batches.id)).status, 401);
  await mf.dispose();
  mf = undefined;
  await editDatabase(persist, db => assert.equal(db.prepare('SELECT 1 FROM attempts WHERE id = ?').get(attempt), undefined));
});

test('expired KV archive batch metadata is purged even when no attempts are due', async t => {
  const persist = await mkdtemp(resolve('.wrangler', 'log-archive-cleanup-'));
  const alarmCount = { value: 0 };
  const options = {
    persist,
    kvNamespaces: { CRONCOIL_LOG_ARCHIVE: 'test-log-archive' },
    onAlarm: starting => { if (!starting) alarmCount.value++; },
  };
  let mf = await runtime(options);
  t.after(() => mf?.dispose());
  let api = await login(mf);
  const settings = (await api('settings')).result;
  await mf.dispose();
  mf = undefined;

  const now = Date.now();
  const expiredId = 'a'.repeat(43);
  const activeId = 'b'.repeat(43);
  await editDatabase(persist, db => {
    db.prepare('INSERT INTO log_archive_batches (id, created, expires, first_started, last_started, entries) VALUES (?, ?, ?, ?, ?, ?)')
      .run(expiredId, now - 31 * DAY, now - 1000, now - 32 * DAY, now - 32 * DAY, 3);
    db.prepare('INSERT INTO log_archive_batches (id, created, expires, first_started, last_started, entries) VALUES (?, ?, ?, ?, ?, ?)')
      .run(activeId, now - DAY, now + DAY, now - 2 * DAY, now - 2 * DAY, 2);
  });

  mf = await runtime(options);
  api = await login(mf);
  assert.equal((await putSettings(api, { ...settings, allowlist: [receiver] })).status, 200);
  await eventually(() => alarmCount.value > 0);
  const batches = (await api('log-archive')).result.rows;
  assert.deepEqual(batches.map(b => b.id), [activeId]);
  await mf.dispose();
  mf = undefined;
  await editDatabase(persist, db => {
    assert.equal(db.prepare('SELECT 1 FROM log_archive_batches WHERE id = ?').get(expiredId), undefined);
    assert.ok(db.prepare('SELECT 1 FROM log_archive_batches WHERE id = ?').get(activeId));
  });
});

function pad(index) { return String(index).padStart(2, '0'); }

function expectedOrder(specs) {
  return [...specs]
    .sort((a, b) => b.started - a.started || (a.id < b.id ? 1 : a.id > b.id ? -1 : 0))
    .map(spec => spec.id);
}

// --- T10: harness ergonomics ------------------------------------------------------------------

test('T10 · eventually reports the last value or error and sessionClient accepts empty responses', async () => {
  await assert.rejects(eventually(() => false, 150), /last value: false/);
  await assert.rejects(eventually(() => { throw new Error('probe failure'); }, 120), /last error: Error: probe failure/);
  const client = sessionClient({ dispatchFetch: async () => new Response(null, { status: 204 }) });
  assert.deepEqual(await client('empty'), { status: 204, result: null, cookie: undefined, setCookie: null });
  const empty = sessionClient({ dispatchFetch: async () => new Response('', { status: 200 }) });
  assert.deepEqual(await empty('empty'), { status: 200, result: null, cookie: undefined, setCookie: null });
});

// --- T4: owner-managed limits and concurrency ------------------------------------------------

test('T4 · maxJobs accepts N-1 jobs and rejects N, and every managed collection stops at its cap', async t => {
  const mf = await runtime();
  t.after(() => mf.dispose());
  const api = await login(mf);
  const settings = (await api('settings')).result;
  assert.equal((await putSettings(api, { ...settings, maxJobs: 2, allowlist: [receiver] })).status, 200);
  const createJob = name => api('jobs', 'POST', {
    name: 'Cap job ' + name,
    schedule: { timezone: 'UTC', kind: { type: 'once', at: Date.now() + 120_000 } },
    request: { url: 'https://' + receiver + '/cap-' + name },
  });
  const firstJob = await createJob('one');
  assert.equal(firstJob.status, 201, 'one job exists, below the maximum of two');
  const secondJob = await createJob('two');
  assert.equal(secondJob.status, 201, 'the N-1 boundary still accepts');
  const overJobs = await createJob('three');
  assert.equal(overJobs.status, 409);
  assert.equal(overJobs.result.code, 'job_limit');
  assert.equal((await putSettings(api, { ...(await api('settings')).result, maxJobs: 1 })).status, 200);
  assert.equal((await createJob('four')).status, 409, 'a lowered maximum also rejects new jobs');

  for (let index = 0; index < 20; index++) {
    assert.equal((await api('heartbeats', 'POST', { name: 'Heartbeat ' + index, interval: 5, grace: 0, notificationMode: 'off' })).status, 201);
  }
  const overHeartbeats = await api('heartbeats', 'POST', { name: 'Heartbeat 20', interval: 5, grace: 0, notificationMode: 'off' });
  assert.equal(overHeartbeats.status, 400);
  assert.match(overHeartbeats.result.message, /Remove a heartbeat monitor first/);

  for (let index = 0; index < 20; index++) {
    assert.equal((await api('notifications', 'POST', { type: 'webhook', name: 'Destination ' + index, url: 'https://' + receiver + '/notify-' + index })).status, 201);
  }
  const overNotifications = await api('notifications', 'POST', { type: 'webhook', name: 'Destination 20', url: 'https://' + receiver + '/notify-20' });
  assert.equal(overNotifications.status, 400);
  assert.match(overNotifications.result.message, /Remove a notification destination first/);

  const componentPage = await api('status-pages', 'POST', {
    title: 'Component page',
    components: Array.from({ length: 30 }, (_, index) => ({ sourceType: 'job', sourceId: firstJob.result.id, label: 'Component ' + index })),
  });
  assert.equal(componentPage.status, 201);
  for (let index = 1; index < 20; index++) {
    assert.equal((await api('status-pages', 'POST', { title: 'Status page ' + index })).status, 201);
  }
  const overPages = await api('status-pages', 'POST', { title: 'Status page 20' });
  assert.equal(overPages.status, 400);
  assert.match(overPages.result.message, /Remove a status page first/);
  const detail = (await api('status-pages/' + componentPage.result.id)).result;
  const overComponents = await api('status-pages/' + detail.id, 'PUT', {
    ...detail,
    components: [...detail.components, { sourceType: 'job', sourceId: firstJob.result.id, label: 'Component 30' }],
  });
  assert.equal(overComponents.status, 400);
  assert.match(overComponents.result.message, /Components/);

  for (let index = 0; index < 20; index++) {
    assert.equal((await api('maintenance', 'POST', {
      name: 'Window ' + index, subjects: [firstJob.result.id], starts: Date.now() - 1000, ends: Date.now() + 600_000,
    })).status, 201);
  }
  const overWindows = await api('maintenance', 'POST', {
    name: 'Window 20', subjects: [firstJob.result.id], starts: Date.now() - 1000, ends: Date.now() + 600_000,
  });
  assert.equal(overWindows.status, 400);
  assert.match(overWindows.result.message, /Remove a maintenance window first/);

  const hosts = Array.from({ length: 98 }, (_, index) => 'host' + index + '.example.com');
  assert.equal((await putSettings(api, { ...(await api('settings')).result, allowlist: [receiver, ...hosts] })).status, 200);
  assert.equal((await api('settings/approved-hosts', 'POST', { host: 'last.example.com' })).status, 200,
    'the hundredth approved host is accepted');
  const overHosts = await api('settings/approved-hosts', 'POST', { host: 'over.example.com' });
  assert.equal(overHosts.status, 400);
  assert.match(overHosts.result.message, /Remove an approved host/);
});

test('T4 · concurrency 1 starts the second due run only after the first finishes', async t => {
  let release;
  const held = new Promise(done => { release = done; });
  let slowStarted = false;
  let slowFinishedAt;
  let fastStartedAt;
  const mf = await runtime({ onFetch: async req => {
    const path = new URL(req.url).pathname;
    if (path === '/slow') {
      slowStarted = true;
      await held;
      slowFinishedAt = Date.now();
    } else if (path === '/fast') {
      fastStartedAt = Date.now();
    }
    return new Response(null, { status: 204 });
  } });
  t.after(async () => { release(); await mf.dispose(); });
  const api = await login(mf);
  assert.equal((await putSettings(api, { ...(await api('settings')).result, concurrency: 1, allowlist: [receiver] })).status, 200);
  const create = async (name, path) => {
    const response = await api('jobs', 'POST', {
      name, enabled: false,
      schedule: { timezone: 'UTC', kind: { type: 'interval', minutes: 60 } },
      request: { url: 'https://' + receiver + path, timeout: 30_000 },
    });
    assert.equal(response.status, 201);
    return response.result;
  };
  const slow = await create('Slow run', '/slow');
  const fast = await create('Fast run', '/fast');
  assert.equal((await api('jobs/' + slow.id + '/run', 'POST')).status, 202);
  await eventually(() => slowStarted, 5000);
  assert.equal((await api('jobs/' + fast.id + '/run', 'POST')).status, 202);
  await eventually(async () => (await api('jobs/' + fast.id)).result.queue.state === 'queued');
  assert.equal(fastStartedAt, undefined, 'the only execution slot is still held');
  release();
  await eventually(() => fastStartedAt !== undefined, 5000);
  assert.ok(fastStartedAt >= slowFinishedAt, 'the second run began after the first response returned');
});

// --- T5: pagination and filters ---------------------------------------------------------------

function seedAttempt(db, job, spec, index) {
  const runId = 'seed-' + job.id + '-' + index;
  db.prepare(`INSERT INTO runs (id, job_id, job_name, revision, source, scheduled, state, finished)
    VALUES (?, ?, ?, 1, 'scheduled', ?, ?, ?)`).run(
    runId, job.id, spec.jobName, index, spec.outcome === 'success' ? 'success' : 'failure', spec.started + 5);
  db.prepare(`INSERT INTO attempts (id, run_id, job_id, job_name, source, scheduled, started, finished, drift, duration,
    attempt, status, outcome, preview, error, readiness, ready_elapsed, method)
    VALUES (?, ?, ?, ?, 'scheduled', ?, ?, ?, 0, 5, 1, ?, ?, NULL, ?, NULL, NULL, ?)`).run(
    spec.id, runId, job.id, spec.jobName, spec.started - 100, spec.started, spec.started + 5,
    spec.status ?? (spec.outcome === 'success' ? 204 : 503), spec.outcome, spec.error ?? null, spec.method ?? null);
}

async function collectLogPages(api, path) {
  const seen = [];
  let cursor = null;
  do {
    const query = path + (cursor ? '&cursor=' + encodeURIComponent(cursor) : '');
    const response = await api(query);
    assert.equal(response.status, 200, query);
    seen.push(...response.result.rows.map(row => row.id));
    cursor = response.result.next;
  } while (cursor);
  return seen;
}

test('T5 · log cursors page without duplicates or gaps and combine with outcome, search, range and method filters', async t => {
  const persist = await mkdtemp(resolve('.wrangler', 'review2-gaps-logs-'));
  let mf = await runtime({ persist, onFetch: () => new Response(null, { status: 204 }) });
  t.after(() => mf?.dispose());
  let api = await login(mf);
  assert.equal((await putSettings(api, { ...(await api('settings')).result, allowlist: [receiver], retention: 30 })).status, 200);
  const createJob = async name => {
    const response = await api('jobs', 'POST', {
      name, enabled: false,
      schedule: { timezone: 'UTC', kind: { type: 'interval', minutes: 60 } },
      request: { url: 'https://' + receiver + '/' + encodeURIComponent(name) },
    });
    assert.equal(response.status, 201, JSON.stringify(response.result));
    return response.result;
  };
  const pagedJob = await createJob('Paged job');
  const unsuccessfulJob = await createJob('Unsuccessful job');
  const filterJob = await createJob('Filter job');
  await mf.dispose();
  mf = undefined;

  const now = Date.now();
  const paging = Array.from({ length: 34 }, (_, index) => ({
    id: 'page-' + pad(index), jobName: 'Paged job',
    started: now - 3600_000 + Math.floor(index / 3) * 1000, outcome: 'success',
  }));
  const unsuccessful = [
    ...Array.from({ length: 30 }, (_, index) => ({
      id: 'fail-' + pad(index), jobName: 'Billing failure ' + index,
      started: now - 60_000 - (index + 1) * 1000, outcome: 'failure',
    })),
    ...Array.from({ length: 5 }, (_, index) => ({
      id: 'intr-' + pad(index), jobName: 'Billing interrupted ' + index,
      started: now - 60_000 - (index + 31) * 1000, outcome: 'interrupted',
    })),
  ];
  const filters = [
    { id: 'filter-alpha', jobName: 'Alpha Payments', started: now - 3600_000, outcome: 'failure', error: 'Upstream Timeout', method: 'POST' },
    { id: 'filter-beta', jobName: 'alpha refunds', started: now - 7200_000, outcome: 'success', method: 'GET' },
    { id: 'filter-unicode', jobName: 'ÉCLAIR', started: now - 10800_000, outcome: 'failure', method: 'POST' },
    { id: 'filter-method-null', jobName: 'No method', started: now - 14400_000, outcome: 'failure', method: null },
    { id: 'filter-range-2d', jobName: 'Older', started: now - 2 * DAY, outcome: 'success', method: 'GET' },
    { id: 'filter-range-10d', jobName: 'Oldest', started: now - 10 * DAY, outcome: 'success', method: 'HEAD' },
  ];
  await editDatabase(persist, db => {
    db.exec('BEGIN');
    for (const [specs, job] of [[paging, pagedJob], [unsuccessful, unsuccessfulJob], [filters, filterJob]]) {
      specs.forEach((spec, index) => seedAttempt(db, job, spec, index));
    }
    db.exec('COMMIT');
  });

  mf = await runtime({ persist, onFetch: () => new Response(null, { status: 204 }) });
  api = await login(mf);

  const paged = await collectLogPages(api, 'logs?job=' + pagedJob.id);
  assert.deepEqual(paged, expectedOrder(paging));
  assert.equal(new Set(paged).size, paging.length, 'no attempt is repeated across pages');
  const firstPage = (await api('logs?job=' + pagedJob.id)).result;
  assert.equal(firstPage.rows.length, 25);
  assert.deepEqual(firstPage.rows.map(row => row.id), paged.slice(0, 25), 'the first page is stable');
  assert.equal(firstPage.next, firstPage.rows.at(-1).started + '.' + firstPage.rows.at(-1).id);
  const repeatedPage = (await api('logs?job=' + pagedJob.id)).result;
  assert.deepEqual(repeatedPage.rows.map(row => row.id), firstPage.rows.map(row => row.id));
  const exact = (await api('logs?' + new URLSearchParams({ job: pagedJob.id, attempt: paged.at(-1) }))).result;
  assert.deepEqual(exact.rows.map(row => row.id), [paged.at(-1)]);
  assert.equal(exact.next, null);
  const wrongJob = (await api('logs?' + new URLSearchParams({ job: filterJob.id, attempt: paged.at(-1) }))).result;
  assert.deepEqual(wrongJob.rows, []);

  const unsuccessfulIds = await collectLogPages(api, 'logs?job=' + unsuccessfulJob.id + '&outcome=unsuccessful');
  assert.deepEqual(unsuccessfulIds, expectedOrder(unsuccessful));
  assert.equal(unsuccessfulIds.length, 35);
  const unsuccessfulFirst = (await api('logs?job=' + unsuccessfulJob.id + '&outcome=unsuccessful')).result;
  assert.ok(unsuccessfulFirst.rows.every(row => row.outcome === 'failure' || row.outcome === 'interrupted'));

  const search = async value => (await api('logs?job=' + filterJob.id + '&q=' + encodeURIComponent(value))).result.rows.map(row => row.id);
  assert.deepEqual(await search('alpha'), ['filter-alpha', 'filter-beta']);
  assert.deepEqual(await search('ALPHA'), ['filter-alpha', 'filter-beta'], 'search folds ASCII case');
  assert.deepEqual(await search('timeout'), ['filter-alpha'], 'the error text is searchable');
  assert.deepEqual(await search('no-match-fixture'), []);

  const range = async value => (await api('logs?job=' + filterJob.id + '&range=' + value)).result.rows.map(row => row.id);
  assert.deepEqual(await range('24h'), ['filter-alpha', 'filter-beta', 'filter-unicode', 'filter-method-null']);
  assert.deepEqual(await range('7d'), ['filter-alpha', 'filter-beta', 'filter-unicode', 'filter-method-null', 'filter-range-2d']);
  assert.deepEqual(await range('bogus'), filters.map(spec => spec.id), 'an unknown range is ignored');

  const method = async value => (await api('logs?job=' + filterJob.id + '&method=' + value)).result.rows.map(row => row.id);
  assert.deepEqual(await method('POST'), ['filter-alpha', 'filter-unicode']);
  assert.deepEqual(await method('GET'), ['filter-beta', 'filter-range-2d']);
  assert.deepEqual(await method('unknown'), ['filter-method-null']);
  assert.deepEqual(await method('DELETE'), []);
  assert.deepEqual(await method('bogus'), filters.map(spec => spec.id), 'an unknown method is ignored');
});

test('T5 · notification delivery cursors page real long ids without duplicates or gaps', async t => {
  const persist = await mkdtemp(resolve('.wrangler', 'review2-gaps-deliveries-'));
  let mf = await runtime({ persist });
  t.after(() => mf?.dispose());
  let api = await login(mf);
  assert.equal((await putSettings(api, { ...(await api('settings')).result, allowlist: [receiver] })).status, 200);
  const target = (await api('notifications', 'POST', {
    type: 'webhook', name: 'Delivery fixture', url: 'https://' + receiver + '/notify',
  })).result;
  await mf.dispose();
  mf = undefined;

  const base = Date.now() - 60_000;
  const expected = [];
  await editDatabase(persist, db => {
    const insertRun = db.prepare(`INSERT INTO runs (id, job_id, job_name, revision, source, scheduled, state, finished)
      VALUES (?, 'delivery-job', 'Delivery fixture', 1, 'scheduled', ?, 'failure', ?)`);
    const insert = db.prepare(`INSERT INTO deliveries (id, run_id, target, event, message, due, tries, finished)
      VALUES (?, ?, ?, 'recovery', ?, ?, 1, ?)`);
    db.exec('BEGIN');
    for (let index = 0; index < 31; index++) {
      const run = crypto.randomUUID();
      const due = base - Math.floor(index / 3) * 1000;
      const id = run + ':' + target.id + ':recovery';
      insertRun.run(run, index, base);
      insert.run(id, run, target.id, 'Delivery ' + index, due, base);
      expected.push({ id, due });
    }
    db.exec('COMMIT');
  });
  const expectedIds = [...expected]
    .sort((a, b) => b.due - a.due || (a.id < b.id ? 1 : a.id > b.id ? -1 : 0))
    .map(item => item.id);

  mf = await runtime({ persist });
  api = await login(mf);
  const page = async query => (await api('notifications/deliveries' + query)).result;
  const first = await page('?limit=10');
  assert.equal(first.deliveries.length, 10);
  assert.ok(first.next);
  assert.equal(first.next.split('.', 2)[1].length, 82, 'a real delivery id is run:target:event');
  assert.deepEqual((await page('?limit=10')).deliveries.map(item => item.id), first.deliveries.map(item => item.id),
    'the first page is stable');

  const seen = [];
  let cursor = null;
  let pages = 0;
  do {
    const result = await page('?limit=10' + (cursor ? '&cursor=' + encodeURIComponent(cursor) : ''));
    const ids = result.deliveries.map(item => item.id);
    assert.equal(new Set(ids).size, ids.length, 'no duplicate within a page');
    seen.push(...ids);
    cursor = result.next;
    pages++;
  } while (cursor);
  assert.equal(pages, 4);
  assert.deepEqual(seen, expectedIds);
  assert.equal(new Set(seen).size, 31, 'every delivery appears exactly once');

  assert.equal((await api('notifications/deliveries?limit=0')).status, 400);
  assert.equal((await api('notifications/deliveries?limit=101')).status, 400);
  assert.equal((await api('notifications/deliveries?limit=nope')).status, 400);
  const all = await page('?limit=100');
  assert.equal(all.deliveries.length, 31);
  assert.equal(all.next, null);
  const single = await page('?limit=1');
  assert.deepEqual(single.deliveries.map(item => item.id), [expectedIds[0]]);
  const oversized = await page('?limit=10&cursor=' + encodeURIComponent(expectedIds[0].length + '.' + 'x'.repeat(83)));
  assert.deepEqual(oversized.deliveries.map(item => item.id), first.deliveries.map(item => item.id),
    'a cursor id beyond the supported length falls back to the first page');
});

// --- T9: rollback direction ------------------------------------------------------------------

test('T9 · legacy Worker storage contracts read and write state produced by the current schema', async t => {
  const persist = await mkdtemp(resolve('.wrangler', 'rollback-forward-'));
  const onFetch = () => new Response(null, { status: 204 });
  let mf = await runtime({ persist, onFetch });
  t.after(() => mf?.dispose());
  let api = await login(mf);
  assert.equal((await putSettings(api, { ...(await api('settings')).result, allowlist: [receiver] })).status, 200);
  const job = (await api('jobs', 'POST', {
    name: 'Rollback job',
    schedule: { timezone: 'UTC', kind: { type: 'interval', minutes: 60 } },
    request: { url: 'https://' + receiver + '/rollback' },
  })).result;
  const notification = (await api('notifications', 'POST', {
    type: 'webhook', name: 'Rollback alerts', url: 'https://' + receiver + '/notify',
  })).result;
  // The legacy job inherits workspace defaults, including for already-queued alerts.
  assert.equal((await api('notifications/defaults', 'PUT', {
    notificationIds: [notification.id], events: ['failure'], threshold: 3,
  })).status, 200);
  assert.equal((await api('heartbeats', 'POST', { name: 'Rollback heartbeat', interval: 5, grace: 1 })).status, 201);
  assert.equal((await api('status-pages', 'POST', {
    title: 'Rollback page', published: true,
    components: [{ sourceType: 'job', sourceId: job.id, label: 'Rollback service' }],
  })).status, 201);
  assert.equal((await api('jobs/' + job.id + '/run', 'POST')).status, 202);
  await eventually(async () => (await api('jobs/' + job.id)).result.last === 'success');
  await mf.dispose();
  mf = undefined;

  // AGENTS.md's rollback target is the PREVIOUS Worker running against state written by this one.
  // The harness has no old bundle (and a test must not depend on git history), so this exercises the
  // same contract: the legacy SQL column lists and legacy JSON shapes read from and written into a
  // database created by the current code, then read back by it.
  const legacyColumns = {
    jobs: ['id', 'name', 'config', 'method', 'origin', 'has_auth', 'revision', 'enabled', 'next', 'last', 'failures', 'completed', 'deleted'],
    runs: ['id', 'job_id', 'job_name', 'revision', 'source', 'scheduled', 'state', 'finished'],
    attempts: ['id', 'run_id', 'job_id', 'job_name', 'source', 'scheduled', 'started', 'finished', 'drift', 'duration', 'attempt', 'status', 'outcome', 'preview', 'error'],
    deliveries: ['id', 'run_id', 'target', 'event', 'message', 'due', 'lease', 'lease_until', 'tries', 'finished', 'error'],
    heartbeats: ['id', 'name', 'interval', 'grace', 'token_digest', 'last_ping', 'deadline', 'state', 'last_missed', 'last_recovered'],
  };
  const now = Date.now();
  const legacyRunId = crypto.randomUUID();
  const legacyPendingRunId = crypto.randomUUID();
  const legacyDeliveryId = legacyRunId + ':' + notification.id + ':failure';
  await editDatabase(persist, db => {
    for (const [table, legacy] of Object.entries(legacyColumns)) {
      for (const column of db.prepare('PRAGMA table_info(' + table + ')').all()) {
        if (legacy.includes(column.name)) continue;
        assert.ok(column.notnull === 0 || column.dflt_value !== null,
          `${table}.${column.name} is additive and can be omitted by an older writer`);
      }
    }
    // Legacy reads must still parse every persisted JSON shape.
    for (const row of db.prepare('SELECT ' + legacyColumns.jobs.join(',') + ' FROM jobs WHERE deleted = 0').all()) {
      const config = JSON.parse(row.config);
      assert.equal(typeof config.name, 'string');
      assert.ok(config.schedule && typeof config.schedule.timezone === 'string' && config.schedule.kind);
      assert.equal(typeof config.enabled, 'boolean');
    }
    const legacyPreferences = JSON.parse(db.prepare("SELECT value FROM settings WHERE key = 'preferences'").get().value);
    for (const key of ['timezone', 'allowlist', 'retention', 'minInterval', 'dailyAttempts']) assert.ok(key in legacyPreferences);
    assert.ok(db.prepare('SELECT ' + legacyColumns.runs.join(',') + ' FROM runs').all().some(row => row.job_id === job.id));

    // Legacy writes: an old Worker only knows this column list and this JSON shape.
    const used = new Set(db.prepare('SELECT scheduled FROM runs WHERE job_id = ?').all(job.id).map(row => row.scheduled));
    const unused = start => { let value = start; while (used.has(value)) value--; used.add(value); return value; };
    const legacyFinishedScheduled = unused(now - 500);
    const legacyPendingScheduled = unused(now);
    db.prepare(`INSERT INTO runs (id, job_id, job_name, revision, source, scheduled, state, finished)
      VALUES (?, ?, ?, ?, 'manual', ?, 'success', ?)`).run(legacyRunId, job.id, job.name, job.revision, legacyFinishedScheduled, now);
    db.prepare(`INSERT INTO runs (id, job_id, job_name, revision, source, scheduled, state)
      VALUES (?, ?, ?, ?, 'manual', ?, 'queued')`).run(legacyPendingRunId, job.id, job.name, job.revision, legacyPendingScheduled);
    db.prepare('INSERT INTO pending (run_id, due, attempt) VALUES (?, ?, 1)').run(legacyPendingRunId, now);
    db.prepare(`INSERT INTO attempts (id, run_id, job_id, job_name, source, scheduled, started, finished, drift, duration,
      attempt, status, outcome) VALUES (?, ?, ?, ?, 'manual', ?, ?, ?, 0, 5, 1, 204, 'success')`)
      .run(crypto.randomUUID(), legacyRunId, job.id, job.name, now - 500, now - 500, now);
    db.prepare(`INSERT INTO deliveries (id, run_id, target, event, message, due)
      VALUES (?, ?, ?, 'failure', 'Legacy delivery', ?)`).run(legacyDeliveryId, legacyRunId, notification.id, now);
    db.prepare("UPDATE settings SET value = ? WHERE key = 'preferences'").run(JSON.stringify({
      timezone: 'UTC', allowlist: [receiver], retention: 7, minInterval: 1, dailyAttempts: 4000,
    }));
    const stored = JSON.parse(db.prepare('SELECT config FROM jobs WHERE id = ?').get(job.id).config);
    for (const key of ['description', 'tags', 'monitor', 'notificationIds', 'events', 'threshold', 'notificationMode']) delete stored[key];
    db.prepare('UPDATE jobs SET config = ? WHERE id = ?').run(JSON.stringify(stored), job.id);
  });

  mf = await runtime({ persist, onFetch });
  api = await login(mf);
  const restored = (await api('settings')).result;
  assert.equal(restored.maxJobs, 100, 'missing settings fields fall back to defaults');
  assert.equal(restored.concurrency, 5);
  assert.equal(restored.saveWriteMode, true);
  assert.equal(restored.revision, 0);
  const listed = (await api('jobs')).result.find(item => item.id === job.id);
  assert.ok(listed, 'the job survives the legacy rewrite');
  assert.equal(listed.notificationMode, 'default');
  assert.deepEqual(listed.notificationIds, []);
  assert.deepEqual(listed.events, ['failure']);
  assert.equal(listed.threshold, 3);
  assert.equal(listed.description, '');
  assert.deepEqual(listed.tags, []);
  const deliveries = (await api('notifications/deliveries?limit=100')).result.deliveries;
  assert.ok(deliveries.some(item => item.id === legacyDeliveryId), 'a legacy-shaped delivery is still listed');
  const runs = (await api('jobs/' + job.id + '/runs')).result.rows;
  assert.ok(runs.some(item => item.id === legacyRunId), 'a legacy-shaped run is still listed');

  // A settings write re-arms the persisted alarm so the legacy queued run is claimed and executed.
  assert.equal((await putSettings(api, (await api('settings')).result)).status, 200);
  await eventually(async () => {
    const evidence = await api('jobs/' + job.id + '/runs?run=' + legacyPendingRunId);
    return evidence.status === 200 && evidence.result.run.state === 'success';
  }, 10_000);
  await eventually(async () => {
    const legacy = (await api('notifications/deliveries?limit=100')).result.deliveries.find(item => item.id === legacyDeliveryId);
    return legacy && legacy.finished && !legacy.error;
  }, 10_000);
});

test('notifyErrorLogs setting appends redacted error and preview to failure notifications when enabled', async t => {
  const sent = [];
  const mf = await runtime({
    onFetch: async req => {
      const url = new URL(req.url);
      if (url.hostname === 'api.telegram.org') {
        sent.push(await req.json());
        return new Response(JSON.stringify({ ok: true }), { status: 200 });
      }
      return new Response('upstream failure body', { status: 502 });
    },
  });
  t.after(() => mf.dispose());
  const api = await login(mf);
  const initial = (await api('settings')).result;
  assert.equal(initial.notifyErrorLogs, false);
  assert.equal((await putSettings(api, { ...initial, allowlist: [receiver, 'api.telegram.org'] })).status, 200);

  const notif = await api('notifications', 'POST', {
    name: 'TG alerts', type: 'telegram', token: '123456:ABCDEF_test_token', chat: '987654321',
  });
  assert.equal(notif.status, 201);

  const job = await api('jobs', 'POST', {
    name: 'Alert job',
    enabled: false,
    notificationMode: 'custom',
    notificationIds: [notif.result.id],
    events: ['failure'],
    request: { url: `https://${receiver}/fail`, preview: true },
    schedule: { timezone: 'UTC', kind: { type: 'interval', minutes: 60 } },
  });
  assert.equal(job.status, 201);

  assert.equal((await api(`jobs/${job.result.id}/run`, 'POST')).status, 202);
  await eventually(() => sent.length >= 1);
  assert.equal(sent[0].text, 'Alert job failed (HTTP 502)');

  const latestSettings = (await api('settings')).result;
  assert.equal((await putSettings(api, { ...latestSettings, notifyErrorLogs: true })).status, 200);
  assert.equal((await api(`jobs/${job.result.id}/run`, 'POST')).status, 202);
  await eventually(() => sent.length >= 2);
  assert.match(sent[1].text, /^Alert job failed \(HTTP 502\)\nError: Unexpected HTTP status\nResponse: upstream \[redacted\]ure body$/);
});
