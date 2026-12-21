// Regression coverage for Code Review 2 status-page findings (__local__/code_review2.md).
// Harness tests run against Miniflare; the rendering check imports the worker module directly.
import assert from 'node:assert/strict';
import { mkdtemp } from 'node:fs/promises';
import { resolve } from 'node:path';
import { before, test } from 'node:test';
import { renderStatus } from '../worker/status-page.ts';
import { bundleWorker, openDatabase, owner, runtime, sessionClient } from './runtime.mjs';

before(bundleWorker);
const origin = 'https://croncoil.example.com';
// Mirrors the documented INCIDENT_ARCHIVE_LIMIT in worker/status-pages.ts.
const archiveLimit = 500;

async function login(mf) {
  const api = sessionClient(mf);
  const response = await api('login', 'POST', { token: owner });
  assert.equal(response.status, 200);
  api.cookie = response.cookie;
  api.csrf = response.result.csrf;
  return api;
}

function storedIncident(id, componentId, at) {
  return JSON.stringify({
    id, title: 'Stored ' + componentId, description: '', componentIds: componentId ? [componentId] : [],
    severity: 'minor', state: 'resolved', startedAt: at, resolvedAt: at + 1, revision: 1, updates: [],
  });
}

test('L2 · an empty slug on update keeps the existing public URL', async t => {
  const mf = await runtime();
  t.after(() => mf.dispose());
  const api = await login(mf);
  const created = await api('status-pages', 'POST', { title: 'Stable URL', slug: 'keep-this-slug', published: true });
  assert.equal(created.status, 201);
  const path = 'status-pages/' + created.result.id;
  const cleared = await api(path, 'PUT', { ...created.result, slug: '' });
  assert.equal(cleared.status, 200);
  assert.equal(cleared.result.slug, 'keep-this-slug', 'an empty slug keeps the current URL');
  const { slug: _slug, ...withoutSlug } = cleared.result;
  assert.equal((await api(path, 'PUT', withoutSlug)).status, 200, 'an omitted slug is also tolerated');
  assert.equal((await api(path)).result.slug, 'keep-this-slug');
  assert.equal((await mf.dispatchFetch(origin + '/status/keep-this-slug')).status, 200, 'the public URL still resolves');
  const generated = await api('status-pages', 'POST', { title: 'Generated URL' });
  assert.equal(generated.status, 201);
  assert.match(generated.result.slug, /^[A-Za-z0-9_-]{3,64}$/, 'creation still generates a slug');
});

test('L30 · status page updates are strict full replacements', async t => {
  const mf = await runtime();
  t.after(() => mf.dispose());
  const api = await login(mf);
  const created = await api('status-pages', 'POST', { title: 'Strict page', slug: 'strict-page' });
  assert.equal(created.status, 201);
  const path = 'status-pages/' + created.result.id;
  const { theme: _theme, ...withoutTheme } = created.result;
  assert.equal((await api(path, 'PUT', withoutTheme)).status, 400, 'an omitted setting is rejected');
  const { groups: _groups, ...withoutGroups } = created.result;
  assert.equal((await api(path, 'PUT', withoutGroups)).status, 400, 'omitted groups are rejected');
  const { components: _components, ...withoutComponents } = created.result;
  assert.equal((await api(path, 'PUT', withoutComponents)).status, 400, 'omitted components are rejected');
  assert.equal((await api(path, 'PUT', created.result)).status, 200, 'a complete replacement is accepted');
  const minimal = await api('status-pages', 'POST', { title: 'Minimal page' });
  assert.equal(minimal.status, 201);
  assert.equal(minimal.result.theme, 'system', 'creation still fills defaults');
  assert.equal(minimal.result.historyDays, 7);
  assert.equal(minimal.result.published, false);
});

test('L31 · incident edits reject impossible chronology and merge stale updates', async t => {
  const mf = await runtime();
  t.after(() => mf.dispose());
  const api = await login(mf);
  const page = (await api('status-pages', 'POST', { title: 'Chronology' })).result;
  const path = 'status-pages/' + page.id + '/incidents';
  const opened = await api(path, 'POST', { title: 'Outage', startedAt: Date.now() - 60_000, message: 'Opened' });
  assert.equal(opened.status, 201);
  const first = opened.result.incidents.find(item => item.title === 'Outage');
  assert.equal(first.updates.length, 1);
  await new Promise(done => setTimeout(done, 10));
  const second = await api(path, 'PUT', { ...first, revision: undefined, updates: first.updates, message: 'Second' });
  assert.equal(second.status, 200);
  const afterSecond = second.result.incidents.find(item => item.id === first.id);
  assert.equal(afterSecond.updates.length, 2);
  assert.equal(afterSecond.revision, 2);
  await new Promise(done => setTimeout(done, 10));
  const third = await api(path, 'PUT', { ...afterSecond, revision: undefined, updates: first.updates, message: 'Third' });
  assert.equal(third.status, 200);
  const afterThird = third.result.incidents.find(item => item.id === first.id);
  assert.equal(afterThird.updates.length, 3, 'stale updates merge instead of replacing newer ones');
  assert.equal(afterThird.revision, 3);
  await new Promise(done => setTimeout(done, 10));
  const badStart = await api(path, 'PUT', { ...afterThird, revision: undefined, startedAt: Date.now(), message: 'Impossible start' });
  assert.equal(badStart.status, 400, 'startedAt cannot move after the latest recorded update');
});

test('L32 · removed component labels survive only while incident history references them', async t => {
  const persist = await mkdtemp(resolve('.wrangler', 'status-removed-'));
  let mf = await runtime({ persist });
  t.after(() => mf?.dispose());
  let api = await login(mf);
  const page = (await api('status-pages', 'POST', { title: 'Labels', slug: 'labels' })).result;
  await mf.dispose();
  mf = undefined;
  const now = Date.now();
  const liveId = crypto.randomUUID();
  const archivedId = crypto.randomUUID();
  const db = await openDatabase(persist);
  try {
    const config = JSON.parse(db.prepare('SELECT config FROM status_pages WHERE id = ?').get(page.id).config);
    config.removedComponents = { live: 'Live label', archived: 'Archived label', stale: 'Stale label' };
    db.prepare('UPDATE status_pages SET config = ? WHERE id = ?').run(JSON.stringify(config), page.id);
    db.prepare('INSERT INTO status_incidents (id, page_id, started, resolved, config) VALUES (?, ?, ?, ?, ?)')
      .run(liveId, page.id, now - 5_000, now - 4_000, storedIncident(liveId, 'live', now - 5_000));
    db.prepare('INSERT INTO status_incident_archive (id, page_id, started, resolved, archived_at, config) VALUES (?, ?, ?, ?, ?, ?)')
      .run(archivedId, page.id, now - 6_000, now - 5_000, now - 4_000, storedIncident(archivedId, 'archived', now - 6_000));
  } finally { db.close(); }
  mf = await runtime({ persist });
  api = await login(mf);
  const detail = (await api('status-pages/' + page.id)).result;
  const live = detail.incidents.find(item => item.id === liveId);
  assert.equal(live.componentLabels.live, 'Live label', 'a referenced historical label is still resolved');
  assert.equal((await api('status-pages/' + page.id, 'PUT', detail)).status, 200);
  await mf.dispose();
  mf = undefined;
  const check = await openDatabase(persist);
  try {
    const config = JSON.parse(check.prepare('SELECT config FROM status_pages WHERE id = ?').get(page.id).config);
    assert.deepEqual(Object.keys(config.removedComponents).sort(), ['archived', 'live'],
      'live and archived references stay; unreferenced labels are pruned');
  } finally { check.close(); }
});

test('L33 · an invalid stored timezone falls back to UTC in config and rendering', async t => {
  const view = {
    title: 'Service', description: '', logo: '', theme: 'system', layout: 'expanded', timezone: 'Not/AZone',
    health: 'Operational', updatedAt: 0, components: [], incidents: [], maintenance: [],
  };
  assert.doesNotThrow(() => renderStatus(view), 'rendering never throws on an invalid zone');
  assert.match(renderStatus(view), /Last updated/);

  const persist = await mkdtemp(resolve('.wrangler', 'status-timezone-'));
  let mf = await runtime({ persist });
  t.after(() => mf?.dispose());
  let api = await login(mf);
  const page = (await api('status-pages', 'POST', { title: 'Resilient', slug: 'resilient', published: true })).result;
  await mf.dispose();
  mf = undefined;
  const db = await openDatabase(persist);
  try {
    const config = JSON.parse(db.prepare('SELECT config FROM status_pages WHERE id = ?').get(page.id).config);
    db.prepare('UPDATE status_pages SET config = ? WHERE id = ?').run(JSON.stringify({ ...config, timezone: 'Not/AZone' }), page.id);
  } finally { db.close(); }
  mf = await runtime({ persist });
  api = await login(mf);
  assert.equal((await api('status-pages/' + page.id)).result.timezone, 'UTC', 'the stored zone falls back to UTC');
  const response = await mf.dispatchFetch(origin + '/status/resilient');
  assert.equal(response.status, 200, 'GET renders with the UTC fallback');
  assert.match(await response.text(), /Resilient/);
  assert.equal((await mf.dispatchFetch(origin + '/status/resilient', { method: 'HEAD' })).status, 200);
});

test('R1 · malformed persisted page state never aborts startup or the page', async t => {
  const persist = await mkdtemp(resolve('.wrangler', 'status-malformed-'));
  let mf = await runtime({ persist });
  t.after(() => mf?.dispose());
  let api = await login(mf);
  const page = (await api('status-pages', 'POST', { title: 'Malformed', slug: 'malformed', published: true })).result;
  await mf.dispose();
  mf = undefined;
  const db = await openDatabase(persist);
  try {
    db.prepare('INSERT INTO settings (key, value) VALUES (?, ?)').run('publicStatusPage', '{not json');
    db.prepare('UPDATE status_pages SET config = ? WHERE id = ?').run('not json', page.id);
  } finally { db.close(); }
  mf = await runtime({ persist });
  api = await login(mf);
  assert.equal((await api('status-pages')).status, 200, 'the Scheduler DO starts with a malformed legacy blob');
  const detail = await api('status-pages/' + page.id);
  assert.equal(detail.status, 200, 'the malformed page still reads with defaults');
  assert.equal(detail.result.timezone, 'UTC');
  assert.equal((await mf.dispatchFetch(origin + '/status/malformed')).status, 404, 'a malformed page config defaults to unpublished');
});

test('R1 · a structurally malformed legacy singleton migrates entry by entry instead of throwing', async t => {
  const persist = await mkdtemp(resolve('.wrangler', 'status-legacy-'));
  let mf = await runtime({ persist });
  t.after(() => mf?.dispose());
  // Instantiate the Durable Object once so its SQLite file exists before we inspect it.
  await mf.dispatchFetch(origin + '/api/v1/session');
  await mf.dispose();
  mf = undefined;
  const db = await openDatabase(persist);
  try {
    db.prepare('INSERT INTO settings (key, value) VALUES (?, ?)').run('publicStatusPage', JSON.stringify({
      slug: 'INVALID SLUG', title: 42, timezone: 'Not/AZone',
      entries: [null, 5, { id: 7 }, { id: 'legacy-source', label: 9 }, { id: 'legacy-source', label: 'Good label' }],
    }));
  } finally { db.close(); }
  mf = await runtime({ persist });
  const api = await login(mf);
  const pages = (await api('status-pages')).result;
  assert.equal(pages.length, 1, 'the legacy singleton is migrated with a safe slug');
  assert.match(pages[0].slug, /^[A-Za-z0-9_-]{3,64}$/);
  const detail = (await api('status-pages/' + pages[0].id)).result;
  assert.deepEqual(detail.components.map(item => item.label), ['Service', 'Good label'], 'unreadable entries are skipped');
});

test('L5/F3 · incident archive retention is bounded per page', async t => {
  const persist = await mkdtemp(resolve('.wrangler', 'status-archive-cap-'));
  let mf = await runtime({ persist });
  t.after(() => mf?.dispose());
  let api = await login(mf);
  const page = (await api('status-pages', 'POST', { title: 'Archive cap', slug: 'archive-cap' })).result;
  await mf.dispose();
  mf = undefined;
  const now = Date.now();
  const db = await openDatabase(persist);
  try {
    const live = db.prepare('INSERT INTO status_incidents (id, page_id, started, resolved, config) VALUES (?, ?, ?, ?, ?)');
    const archive = db.prepare('INSERT INTO status_incident_archive (id, page_id, started, resolved, archived_at, config) VALUES (?, ?, ?, ?, ?, ?)');
    db.exec('BEGIN');
    for (let index = 0; index < 200; index++) {
      const id = crypto.randomUUID();
      const started = now - 2_000_000 + index * 1_000;
      live.run(id, page.id, started, started + 500, storedIncident(id, '', started));
    }
    for (let index = 0; index < archiveLimit; index++) {
      const id = crypto.randomUUID();
      const started = now - 1_000_000 + index * 1_000;
      archive.run(id, page.id, started, started + 500, started + 600, storedIncident(id, '', started));
    }
    db.exec('COMMIT');
  } finally { db.close(); }
  mf = await runtime({ persist });
  api = await login(mf);
  assert.equal((await api('status-pages/' + page.id + '/incidents', 'POST', { title: 'Triggers archive', message: 'Open' })).status, 201);
  await mf.dispose();
  mf = undefined;
  const check = await openDatabase(persist);
  try {
    const count = check.prepare('SELECT COUNT(*) AS value FROM status_incident_archive WHERE page_id = ?').get(page.id).value;
    assert.equal(count, archiveLimit, 'the archive is capped independently of execution-log retention');
  } finally { check.close(); }
});

test('L12 · public updatedAt reports stored data time, not render time', async t => {
  const persist = await mkdtemp(resolve('.wrangler', 'status-updated-'));
  let mf = await runtime({ persist });
  t.after(() => mf?.dispose());
  let api = await login(mf);
  const page = (await api('status-pages', 'POST', { title: 'Timestamp', slug: 'timestamp', published: true })).result;
  await mf.dispose();
  mf = undefined;
  const stored = Date.UTC(2020, 0, 2, 3, 4);
  const db = await openDatabase(persist);
  try { db.prepare('UPDATE status_pages SET updated = ? WHERE id = ?').run(stored, page.id); }
  finally { db.close(); }
  mf = await runtime({ persist });
  api = await login(mf);
  const first = await (await mf.dispatchFetch(origin + '/status/timestamp')).text();
  assert.ok(first.includes('Last updated'));
  assert.ok(first.includes('2020'), 'the footer reports the stored data timestamp');
  assert.ok(!first.includes(String(new Date().getUTCFullYear())), 'the footer does not report the render time');
  const second = await (await mf.dispatchFetch(origin + '/status/timestamp')).text();
  assert.equal(second, first, 'the 30-second view cache still serves the same view');
  const detail = (await api('status-pages/' + page.id)).result;
  assert.equal((await api('status-pages/' + page.id, 'PUT', { ...detail, title: 'Timestamp updated' })).status, 200);
  const third = await (await mf.dispatchFetch(origin + '/status/timestamp')).text();
  assert.match(third, /Timestamp updated/, 'a page mutation invalidates the cached public view');
});

test('L12 · invalidateSources evicts only matching pages and source caches', async () => {
  // The worker modules use TypeScript parameter properties and extensionless imports, which the
  // default strip-only test loader cannot import. Register a small transform loader for this unit test.
  const { register } = await import('node:module');
  const resolver = `export async function resolve(specifier, context, nextResolve) {
    try { return await nextResolve(specifier, context); }
    catch (error) {
      if (error.code === 'ERR_MODULE_NOT_FOUND' && (specifier.startsWith('.') || specifier.startsWith('..'))) {
        return nextResolve(specifier + '.ts', context);
      }
      throw error;
    }
  }`;
  const loader = `export async function load(url, context, nextLoad) {
    if (url.endsWith('.ts')) {
      const { readFile } = await import('node:fs/promises');
      const { stripTypeScriptTypes } = await import('node:module');
      const source = await readFile(new URL(url), 'utf8');
      return { format: 'module', source: stripTypeScriptTypes(source, { mode: 'transform' }), shortCircuit: true };
    }
    return nextLoad(url, context);
  }`;
  register('data:text/javascript,' + encodeURIComponent(resolver));
  register('data:text/javascript,' + encodeURIComponent(loader));
  const { StatusPages } = await import('../worker/status-pages.ts');
  const pages = [
    { slug: 'matched', config: JSON.stringify({ components: [{ sourceId: 'job-1' }] }) },
    { slug: 'unrelated', config: JSON.stringify({ components: [{ sourceId: 'job-2' }] }) },
  ];
  let scans = 0;
  const db = { rows(sql, ...args) {
    scans++;
    assert.match(sql, /FROM status_pages/);
    assert.equal(args.at(-1), 20, 'the page scan is bounded');
    return pages;
  } };
  const status = new StatusPages(db, {});
  const view = { expires: Date.now() + 30_000, page: { title: 'cached' } };
  status.cache.set('matched', view);
  status.cache.set('unrelated', view);
  status.histories.set('job-1:1:7:7:0', { at: 0, rows: [] });
  status.histories.set('job-2:1:7:7:0', { at: 0, rows: [] });
  status.latencies.set('job-1:1:7', { at: 0, rows: [] });
  status.rates.set('job-1:1:7', { at: 0, rows: [] });
  status.invalidateSources([]);
  assert.equal(scans, 0, 'an empty id list does nothing');
  assert.ok(status.cache.has('matched') && status.cache.has('unrelated'));
  status.invalidateSources(['job-1']);
  assert.equal(status.cache.has('matched'), false, 'the referencing page view is evicted');
  assert.equal(status.cache.has('unrelated'), true, 'an unrelated page stays cached');
  assert.equal(status.histories.has('job-1:1:7:7:0'), false, 'matching history is evicted');
  assert.equal(status.histories.has('job-2:1:7:7:0'), true, 'unrelated history stays cached');
  assert.equal(status.latencies.has('job-1:1:7'), false);
  assert.equal(status.rates.has('job-1:1:7'), false);
});
