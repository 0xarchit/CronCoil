// Regression coverage for the two-mode workspace export/import (Code Review 2 M1 / F1):
// the default template stays backward compatible and sanitized, and the encrypted backup is a
// full-fidelity disaster-recovery restore that refuses merges and wrong keys.
import assert from 'node:assert/strict';
import { mkdtemp } from 'node:fs/promises';
import { resolve } from 'node:path';
import { before, test } from 'node:test';
import { bundleWorker, eventually, openDatabase, owner, putSettings, receiver, runtime, sessionClient } from './runtime.mjs';
import { MAX_ENCRYPTED_FIELD } from '../worker/limits.ts';

before(bundleWorker);
const origin = 'https://croncoil.example.com';
const schedule = { timezone: 'UTC', kind: { type: 'interval', minutes: 60 } };

async function login(mf) {
  const api = sessionClient(mf);
  const response = await api('login', 'POST', { token: owner });
  assert.equal(response.status, 200, JSON.stringify(response.result));
  return api;
}

async function preferences(api, changes = {}) {
  const { result } = await api('settings');
  const response = await putSettings(api, { ...result, ...changes });
  assert.equal(response.status, 200, JSON.stringify(response.result));
  return response.result;
}

function pingHeartbeat(mf, created, suffix = '') {
  return mf.dispatchFetch(origin + '/api/v1/heartbeat/' + created.monitor.id + suffix, {
    method: 'POST', headers: { authorization: 'Bearer ' + created.token },
  });
}

test('template export is sanitized and template import still refuses a job without a request', async t => {
  const mf = await runtime({ onFetch: () => new Response(null, { status: 204 }) });
  t.after(() => mf.dispose());
  const api = await login(mf);
  await preferences(api, { allowlist: [receiver] });

  const notification = (await api('notifications', 'POST', {
    type: 'webhook', name: 'Ops webhook', url: 'https://' + receiver + '/hook/secret-notify-token',
  })).result;
  const job = (await api('jobs', 'POST', {
    name: 'Template job', enabled: false, schedule,
    request: {
      url: 'https://' + receiver + '/private/path', method: 'POST',
      auth: { type: 'bearer', token: 'secret-job-token' },
      headers: [['x-secret', 'secret-header-value']],
    },
  })).result;
  const heartbeat = (await api('heartbeats', 'POST', { name: 'Template heartbeat', interval: 10, grace: 2 })).result;
  const page = (await api('status-pages', 'POST', {
    title: 'Template page', slug: 'template-page', published: true, theme: 'dark', layout: 'compact',
    historyDays: 30, groups: ['Core'],
    components: [{ sourceId: job.id, sourceType: 'job', label: 'Public label', group: 'Core' }],
  })).result;
  const window = await api('maintenance', 'POST', {
    name: 'Template window', subjects: [job.id], starts: Date.now() - 1000, ends: Date.now() + 3_600_000,
  });
  assert.equal(window.status, 201, JSON.stringify(window.result));

  const exported = (await api('export')).result;
  // Backward-compatible envelope: version 1 keeps every existing field.
  assert.equal(exported.version, 1);
  assert.equal(exported.mode, 'template');
  assert.ok(exported.exportedAt);
  for (const field of ['timezone', 'allowlist', 'retention', 'minInterval', 'saveWriteMode']) {
    assert.ok(field in exported.settings, field);
  }
  assert.ok(Array.isArray(exported.notificationDefaults.events));
  assert.equal(exported.jobs.length, 1);
  assert.equal(exported.heartbeats.length, 1);
  // Informational sections are present but sanitized.
  assert.deepEqual(exported.notifications, [{ name: 'Ops webhook', type: 'webhook', topicId: null }]);
  assert.equal(exported.statusPages.length, 1);
  const summary = exported.statusPages[0];
  assert.equal(summary.slug, 'template-page');
  assert.equal(summary.title, 'Template page');
  assert.equal(summary.published, true);
  assert.equal(summary.layout, 'compact');
  assert.equal(summary.theme, 'dark');
  assert.equal(summary.historyDays, 30);
  assert.deepEqual(summary.components, [{ label: 'Public label', group: 'Core', sourceType: 'job' }]);
  assert.deepEqual(exported.maintenance.map(item => item.name), ['Template window']);
  // No secret, id or ciphertext ever appears in a template export.
  const text = JSON.stringify(exported);
  for (const secret of ['secret-notify-token', 'secret-job-token', 'secret-header-value', heartbeat.token,
    notification.id, job.id, page.id]) {
    assert.equal(text.includes(secret), false, secret);
  }
  assert.equal(text.includes('encrypted'), false);

  const imported = await api('import', 'POST', { ...exported, heartbeats: [] });
  assert.equal(imported.status, 200);
  assert.equal(imported.result.importedJobs, 0);
  assert.equal(imported.result.skippedJobs, 1);
  assert.match(imported.result.errors.join(' '), /request configuration is required/);
  // Informational sections are ignored, not applied.
  assert.equal((await api('jobs')).result.length, 1);
  assert.equal((await api('status-pages')).result.length, 1);
  assert.equal((await api('notifications/targets')).result.targets.length, 1);

  // A template entry that still carries its request imports as before (paused).
  const reconfigured = await api('import', 'POST', {
    jobs: [{ ...exported.jobs[0], name: 'Reconfigured', request: { url: 'https://' + receiver + '/again' } }],
  });
  assert.equal(reconfigured.result.importedJobs, 1);
  const restored = (await api('jobs')).result.find(item => item.name === 'Reconfigured');
  assert.equal(restored.enabled, false);
});

test('encrypted backup round trip restores jobs, requests, heartbeats, pages, maintenance and settings', async t => {
  let source = await runtime();
  t.after(() => source?.dispose());
  const api = await login(source);
  await preferences(api, { allowlist: [receiver], retention: 3, minInterval: 2, timezone: 'UTC', concurrency: 2 });

  const notification = (await api('notifications', 'POST', {
    type: 'webhook', name: 'Backup webhook', url: 'https://' + receiver + '/notify/backup',
  })).result;
  const posted = (await api('jobs', 'POST', {
    name: 'Backup POST', enabled: true, schedule,
    notificationIds: [notification.id], notificationMode: 'custom', events: ['failure'], threshold: 2,
    request: {
      url: 'https://' + receiver + '/webhook/paid', method: 'POST',
      headers: [['x-fixture', 'kept']], query: [['source', 'backup']],
      auth: { type: 'bearer', token: 'backup-bearer' },
      body: { type: 'json', value: '{"paid":true}' },
      retries: 2, delay: 5000, exponential: false, timeout: 15000,
    },
  })).result;
  const put = (await api('jobs', 'POST', {
    name: 'Backup PUT', enabled: false,
    schedule: { timezone: 'UTC', kind: { type: 'cron', expression: '0 3 * * *' } },
    request: {
      url: 'https://' + receiver + '/webhook/other', method: 'PUT',
      auth: { type: 'basic', username: 'user', password: 'pass' },
      body: { type: 'text', value: 'plain' }, retries: 0, timeout: 5000,
    },
  })).result;
  const heartbeat = (await api('heartbeats', 'POST', { name: 'Backup heartbeat', interval: 10, grace: 3 })).result;
  const page = (await api('status-pages', 'POST', {
    title: 'Backup status', slug: 'backup-status', published: true,
    components: [{ sourceId: posted.id, sourceType: 'job', label: 'POST job' }],
  })).result;
  assert.equal((await api('maintenance', 'POST', {
    name: 'Backup window', subjects: [posted.id], starts: Date.now() - 1000, ends: Date.now() + 3_600_000,
  })).status, 201);

  const backup = (await api('export?mode=backup')).result;
  for (const field of ['format', 'version', 'mode', 'exportedAt', 'settings', 'notificationDefaults', 'notifications',
    'jobs', 'heartbeats', 'statusPages', 'statusIncidents', 'maintenance']) {
    assert.ok(field in backup, field);
  }
  assert.equal(backup.format, 'croncoil-backup');
  assert.equal(backup.version, 1);
  assert.equal(backup.mode, 'backup');
  assert.equal(backup.jobs.length, 2);
  assert.equal(backup.notifications.length, 1);
  assert.equal(backup.heartbeats.length, 1);
  assert.equal(backup.statusPages.length, 1);
  assert.equal(backup.maintenance.length, 1);
  assert.equal('sessions' in backup, false, 'sessions are never exported');
  const backupText = JSON.stringify(backup);
  assert.equal(backupText.includes(owner), false, 'the owner token is never exported');
  assert.equal(backupText.includes('backup-bearer'), false, 'secrets stay encrypted');
  const exportedJob = backup.jobs.find(job => job.id === posted.id);
  assert.ok(exportedJob.encryptedRequest, 'the encrypted request travels with the backup');

  await source.dispose();
  source = undefined;

  // A second, empty installation with the same encryption key restores the backup.
  const captured = [];
  const target = await runtime({ onFetch: async req => {
    captured.push({
      url: req.url, method: req.method,
      authorization: req.headers.get('authorization'), fixture: req.headers.get('x-fixture'),
      body: req.body ? await req.clone().text() : null,
    });
    return new Response(null, { status: 204 });
  } });
  t.after(() => target.dispose());
  const restore = await login(target);

  const imported = await restore('import', 'POST', backup);
  assert.equal(imported.status, 200, JSON.stringify(imported.result));
  assert.equal(imported.result.mode, 'backup');
  assert.equal(imported.result.importedJobs, 2);
  assert.equal(imported.result.importedHeartbeats, 1);
  assert.equal(imported.result.importedNotifications, 1);
  assert.equal(imported.result.importedStatusPages, 1);
  assert.equal(imported.result.importedMaintenance, 1);
  assert.equal(imported.result.settingsRestored, true);
  assert.equal(imported.result.notificationDefaultsRestored, true);

  // Settings, heartbeat, status page and maintenance window are restored.
  const settings = (await restore('settings')).result;
  assert.equal(settings.retention, 3);
  assert.equal(settings.minInterval, 2);
  assert.equal(settings.timezone, 'UTC');
  assert.equal(settings.concurrency, 2);
  assert.deepEqual(settings.allowlist, [receiver]);
  const heartbeats = (await restore('heartbeats')).result;
  assert.equal(heartbeats.length, 1);
  assert.equal(heartbeats[0].id, heartbeat.monitor.id);
  assert.equal(heartbeats[0].interval, 10);
  assert.equal(heartbeats[0].grace, 3);
  const pages = (await restore('status-pages')).result;
  assert.equal(pages.length, 1);
  assert.equal(pages[0].id, page.id);
  assert.equal(pages[0].slug, 'backup-status');
  const maintenance = (await restore('monitoring')).result.maintenance;
  assert.equal(maintenance.length, 1);
  assert.equal(maintenance[0].name, 'Backup window');
  assert.deepEqual(maintenance[0].subjects, [posted.id]);
  // The original heartbeat ping token still authenticates after the restore.
  assert.equal((await pingHeartbeat(target, heartbeat)).status, 204);
  assert.ok((await restore('heartbeats')).result.find(item => item.id === heartbeat.monitor.id).lastPing,
    'the restored token digest still authenticates');

  // Jobs keep their ids, enabled state and a re-armed schedule.
  const jobs = (await restore('jobs')).result;
  assert.equal(jobs.length, 2);
  assert.deepEqual(jobs.map(job => job.id).sort(), [posted.id, put.id].sort());
  const restoredPosted = jobs.find(job => job.id === posted.id);
  assert.equal(restoredPosted.enabled, true);
  assert.ok(restoredPosted.next, 'the restored schedule is re-armed');
  assert.equal(jobs.find(job => job.id === put.id).enabled, false);

  // GET job detail shows the restored request summary.
  const detail = (await restore('jobs/' + posted.id)).result;
  assert.equal(detail.request.method, 'POST');
  assert.equal(detail.request.origin, 'https://' + receiver);
  assert.equal(detail.request.hasAuth, true);
  assert.equal(detail.request.timeout, 15000);
  assert.equal(detail.request.retries, 2);
  assert.equal(detail.request.delay, 5000);
  assert.equal(detail.request.exponential, false);

  // Running the restored job reproduces the original outbound request.
  assert.equal((await restore('jobs/' + posted.id + '/run', 'POST')).status, 202);
  const outbound = await eventually(() => captured[0]);
  assert.equal(outbound.method, 'POST');
  const outboundUrl = new URL(outbound.url);
  assert.equal(outboundUrl.pathname, '/webhook/paid');
  assert.equal(outboundUrl.search, '?source=backup');
  assert.equal(outbound.authorization, 'Bearer backup-bearer');
  assert.equal(outbound.fixture, 'kept');
  assert.equal(outbound.body, '{"paid":true}');
});

test('a backup from a different encryption key is refused and writes nothing', async t => {
  let source = await runtime();
  t.after(() => source?.dispose());
  const api = await login(source);
  await preferences(api, { allowlist: [receiver] });
  assert.equal((await api('jobs', 'POST', {
    name: 'Keyed job', enabled: false, schedule, request: { url: 'https://' + receiver + '/keyed' },
  })).status, 201);
  const backup = (await api('export?mode=backup')).result;
  await source.dispose();
  source = undefined;

  const target = await runtime({ encryptionKey: Buffer.alloc(32, 42).toString('base64') });
  t.after(() => target.dispose());
  const restore = await login(target);
  const imported = await restore('import', 'POST', backup);
  assert.equal(imported.status, 400);
  assert.match(imported.result.message, /different key|decrypt/i);
  assert.deepEqual((await restore('jobs')).result, []);
  assert.deepEqual((await restore('heartbeats')).result, []);
  assert.deepEqual((await restore('notifications/targets')).result.targets, []);
  assert.deepEqual((await restore('status-pages')).result, []);
});

test('restoring into a non-empty workspace is refused with counts and changes nothing', async t => {
  let source = await runtime();
  t.after(() => source?.dispose());
  const api = await login(source);
  await preferences(api, { allowlist: [receiver] });
  assert.equal((await api('jobs', 'POST', {
    name: 'Backup source', enabled: false, schedule, request: { url: 'https://' + receiver + '/source' },
  })).status, 201);
  const backup = (await api('export?mode=backup')).result;
  await source.dispose();
  source = undefined;

  const target = await runtime();
  t.after(() => target.dispose());
  const restore = await login(target);
  await preferences(restore, { allowlist: [receiver] });
  const existing = (await restore('jobs', 'POST', {
    name: 'Target job', enabled: false, schedule, request: { url: 'https://' + receiver + '/target' },
  })).result;
  const imported = await restore('import', 'POST', backup);
  assert.equal(imported.status, 409);
  assert.match(imported.result.message, /empty workspace/i);
  assert.match(imported.result.message, /1 jobs/);
  const jobs = (await restore('jobs')).result;
  assert.equal(jobs.length, 1, 'the existing workspace is untouched');
  assert.equal(jobs[0].id, existing.id);
});

test('a near-capacity backup exports and restores through one shared bound', async t => {
  let source = await runtime();
  t.after(async () => { await source?.dispose(); });
  const api = await login(source);
  await preferences(api, { allowlist: [receiver] });
  const headers = Array.from({ length: 24 }, (_, index) => ['x-fixture-' + index, 'h'.repeat(1200)]);
  const query = Array.from({ length: 24 }, (_, index) => ['q' + index, 'q'.repeat(1200)]);
  const request = { url: 'https://' + receiver + '/capacity', method: 'POST', headers,
    query, body: { type: 'text', value: 'b'.repeat(24_000) } };
  for (let index = 0; index < 100; index++) {
    const created = await api('jobs', 'POST', { name: 'Capacity ' + index, enabled: false, schedule, request });
    assert.equal(created.status, 201, JSON.stringify(created.result));
  }
  const exported = await api('export?mode=backup');
  assert.equal(exported.status, 200);
  assert.ok(JSON.stringify(exported.result).length > 8 * 1024 * 1024, 'the backup exceeds the old 8 MiB import bound');
  await source.dispose();
  source = undefined;

  const target = await runtime();
  t.after(() => target.dispose());
  const restore = await login(target);
  const imported = await restore('import', 'POST', exported.result);
  assert.equal(imported.status, 200, JSON.stringify(imported.result));
  assert.equal(imported.result.importedJobs, 100);
  assert.equal((await restore('jobs')).result.length, 100, 'every near-capacity job is restored');
});

test('a job with near-maximum request fields restores beyond the legacy encrypted-field cap', async t => {
  let source = await runtime();
  t.after(async () => { await source?.dispose(); });
  const api = await login(source);
  await preferences(api, { allowlist: [receiver] });
  const headers = Array.from({ length: 24 }, (_, index) => ['x-max-' + index, 'h'.repeat(1700)]);
  const query = Array.from({ length: 24 }, (_, index) => ['q' + index, 'q'.repeat(1700)]);
  const assertions = Array.from({ length: 12 }, () => ({ type: 'contains', text: 'a'.repeat(500) }));
  const created = await api('jobs', 'POST', {
    name: 'Large request', enabled: false, schedule,
    request: {
      method: 'POST', url: 'https://' + receiver + '/' + 'u'.repeat(1500),
      headers, query, body: { type: 'text', value: 'b'.repeat(24_000) }, assertions,
      auth: { type: 'basic', username: 'user', password: 'p'.repeat(2000) },
    },
  });
  assert.equal(created.status, 201, JSON.stringify(created.result));
  const backup = (await api('export?mode=backup')).result;
  const field = backup.jobs[0].encryptedRequest;
  assert.ok(field.length > 131072, 'the encrypted request exceeds the legacy per-field cap (' + field.length + ')');
  assert.ok(field.length < MAX_ENCRYPTED_FIELD, 'the encrypted request stays inside the derived bound');
  await source.dispose();
  source = undefined;

  const target = await runtime();
  t.after(() => target.dispose());
  const restore = await login(target);
  const imported = await restore('import', 'POST', backup);
  assert.equal(imported.status, 200, JSON.stringify(imported.result));
  const restored = (await restore('jobs/' + created.result.id)).result;
  assert.equal(restored.request.method, 'POST');
  assert.equal(restored.request.hasAuth, true);
});

test('a backup encrypted field beyond the derived bound is still rejected', async t => {
  const source = await runtime();
  t.after(() => source.dispose());
  const api = await login(source);
  await preferences(api, { allowlist: [receiver] });
  assert.equal((await api('jobs', 'POST', {
    name: 'Bounded', enabled: false, schedule, request: { url: 'https://' + receiver + '/' },
  })).status, 201);
  const backup = (await api('export?mode=backup')).result;
  backup.jobs[0].encryptedRequest = 'x'.repeat(MAX_ENCRYPTED_FIELD + 1);

  const target = await runtime();
  t.after(() => target.dispose());
  const restore = await login(target);
  const imported = await restore('import', 'POST', backup);
  assert.equal(imported.status, 400);
  assert.match(imported.result.message, /Encrypted request/i);
  assert.deepEqual((await restore('jobs')).result, [], 'nothing is written');
});

test('archived status incidents are part of the backup and survive a restore', async t => {
  const persist = await mkdtemp(resolve('.wrangler', 'review2-archive-backup-'));
  let source = await runtime({ persist });
  t.after(async () => { await source?.dispose(); });
  const api = await login(source);
  const page = (await api('status-pages', 'POST', { title: 'Archive page', slug: 'archive-page', published: true })).result;
  const created = await api('status-pages/' + page.id + '/incidents', 'POST', {
    title: 'Archived outage', description: 'Long resolved', severity: 'major',
    startedAt: Date.now() - 10_000, message: 'Investigating',
  });
  assert.equal(created.status, 201);
  const incident = created.result.incidents.find(item => item.title === 'Archived outage');
  assert.ok(incident);
  const resolved = await api('status-pages/' + page.id + '/incidents', 'PUT', { ...incident, state: 'resolved', message: 'Recovered' });
  assert.equal(resolved.status, 200);
  await source.dispose();
  source = undefined;

  const db = await openDatabase(persist);
  try {
    db.prepare(`INSERT INTO status_incident_archive (id, page_id, started, resolved, archived_at, config)
      SELECT id, page_id, started, resolved, ?, config FROM status_incidents WHERE id = ?`).run(Date.now(), incident.id);
    db.prepare('DELETE FROM status_incidents WHERE id = ?').run(incident.id);
  } finally { db.close(); }

  source = await runtime({ persist });
  const sourceApi = await login(source);
  const before = await sourceApi('status-pages/' + page.id + '/incidents?archived=1');
  assert.equal(before.status, 200);
  assert.equal(before.result.rows.length, 1, 'the archived incident is visible before the backup');
  const backup = (await sourceApi('export?mode=backup')).result;
  assert.equal(backup.statusArchivedIncidents.length, 1);
  await source.dispose();
  source = undefined;

  const target = await runtime();
  t.after(() => target.dispose());
  const restore = await login(target);
  const imported = await restore('import', 'POST', backup);
  assert.equal(imported.status, 200, JSON.stringify(imported.result));
  assert.equal(imported.result.importedStatusArchivedIncidents, 1);
  const after = await restore('status-pages/' + page.id + '/incidents?archived=1');
  assert.equal(after.status, 200);
  assert.equal(after.result.rows.length, 1, 'the archived incident survives the restore');
  assert.equal(after.result.rows[0].id, incident.id);
});
