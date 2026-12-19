import assert from 'node:assert/strict';
import { mkdtemp } from 'node:fs/promises';
import { resolve } from 'node:path';
import { before, test } from 'node:test';
import { bundleWorker, eventually, openDatabase, owner, receiver, runtime, sessionClient } from './runtime.mjs';

before(bundleWorker);

async function login(mf) {
  const api = sessionClient(mf);
  assert.equal((await api('login', 'POST', { token: owner })).status, 200);
  return api;
}

test('legacy job JSON defaults and additive migrations remain readable and executable', async t => {
  const persist = await mkdtemp(resolve('.wrangler', 'rollback-legacy-'));
  const onFetch = () => new Response(null, { status: 204 });
  let mf = await runtime({ persist, onFetch });
  t.after(() => mf?.dispose());
  let api = await login(mf);
  assert.equal((await api('settings', 'PUT', { ...(await api('settings')).result, allowlist: [receiver] })).status, 200);
  const created = await api('jobs', 'POST', {
    name: 'Legacy job', enabled: false,
    schedule: { timezone: 'UTC', kind: { type: 'once', at: Date.now() + 60_000 } },
    request: { url: 'https://' + receiver + '/' },
  });
  assert.equal(created.status, 201);
  await mf.dispose();
  mf = undefined;

  const db = await openDatabase(persist);
  try {
    const row = db.prepare('SELECT config FROM jobs WHERE id = ?').get(created.result.id);
    const legacy = JSON.parse(row.config);
    for (const key of ['notificationMode', 'notificationIds', 'events', 'threshold', 'description', 'tags']) delete legacy[key];
    db.prepare('UPDATE jobs SET config = ? WHERE id = ?').run(JSON.stringify(legacy), created.result.id);
    // Simulate the previous release: the newest additive migration has not run yet.
    db.exec(`ALTER TABLE runs DROP COLUMN reason; ALTER TABLE runs DROP COLUMN attempts; ALTER TABLE runs DROP COLUMN readiness;
      DELETE FROM migrations WHERE version >= 17`);
  } finally { db.close(); }

  mf = await runtime({ persist, onFetch });
  api = await login(mf);
  const legacyJob = (await api('jobs')).result.find(job => job.id === created.result.id);
  assert.ok(legacyJob, 'Legacy job is listed');
  assert.deepEqual(legacyJob.notificationIds, []);
  assert.equal(legacyJob.notificationMode, 'default');
  assert.deepEqual(legacyJob.events, ['failure']);
  assert.equal(legacyJob.threshold, 3);
  assert.equal(legacyJob.description, '');
  assert.deepEqual(legacyJob.tags, []);

  const { request, ...metadata } = legacyJob;
  const saved = await api('jobs/' + legacyJob.id, 'PUT', {
    ...metadata, name: 'Legacy renamed', enabled: false, revision: legacyJob.revision,
  });
  assert.equal(saved.status, 200, JSON.stringify(saved.result));
  assert.equal(saved.result.name, 'Legacy renamed');
  assert.deepEqual(saved.result.notificationIds, []);
  assert.equal((await api('jobs/' + legacyJob.id + '/run', 'POST')).status, 202);
  await eventually(async () => (await api('jobs/' + legacyJob.id)).result.last === 'success');

  const migrated = await openDatabase(persist);
  try {
    const columns = migrated.prepare('PRAGMA table_info(runs)').all().map(column => column.name);
    assert.ok(columns.includes('reason'), 'Additive migration recreated the reason column');
    assert.ok(columns.includes('attempts') && columns.includes('readiness'));
    assert.equal(migrated.prepare('SELECT COUNT(*) AS count FROM migrations WHERE version = 18').get().count, 1);
  } finally { migrated.close(); }
});
