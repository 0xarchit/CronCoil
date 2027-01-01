import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readFile, readdir, writeFile } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { parseArgs } from 'node:util';
import { bundleWorker, owner, receiver, runtime, sessionClient, workerBundle } from '../tests/runtime.mjs';

const { values } = parseArgs({ options: {
  bundle: { type: 'string' },
  out: { type: 'string', default: '.wrangler/dashboard-benchmark.json' },
  legacy: { type: 'boolean' },
  baseline: { type: 'boolean' },
} });
const base = resolve('.wrangler/dashboard-benchmark');
await mkdir(base, { recursive: true });
if (!values.bundle) await bundleWorker();
const source = await readFile(resolve(values.bundle ?? workerBundle, 'index.js'), 'utf8');
const schedulerExport = /(export\s*\{[^{}]*?\b)Scheduler(?=\s*[,}])/;
assert.match(source, schedulerExport);
const bundle = await mkdtemp(join(base, 'retention-worker-'));
await writeFile(join(bundle, 'index.js'), source.replace(schedulerExport, '$1MeasuredScheduler as Scheduler') + `
class MeasuredScheduler extends Scheduler {
  constructor(ctx, env) {
    super(ctx, env);
    const counters = this.counters = { reads: 0, writes: 0, alarmSets: 0 };
    const queries = this.queries = new Map();
    const native = this.db.storage;
    const sql = native.sql;
    this.db.storage = new Proxy(native, { get(target, prop) {
      if (prop === 'sql') return { exec(...args) {
        const cursor = sql.exec(...args);
        // Count each cursor once even if SQLite consumers read several row-count getters (Muse tooling).
        let recorded = false;
        function record() {
          if (recorded) return;
          recorded = true;
          counters.reads += cursor.rowsRead;
          counters.writes += cursor.rowsWritten;
          if (cursor.rowsRead) queries.set(args[0], (queries.get(args[0]) ?? 0) + cursor.rowsRead);
        }
        return {
          toArray() { const rows = cursor.toArray(); record(); return rows; },
          get rowsWritten() { record(); return cursor.rowsWritten; },
          get rowsRead() { record(); return cursor.rowsRead; },
        };
      } };
      const member = target[prop];
      if (prop === 'setAlarm') return async (...args) => {
        const result = await member.apply(target, args);
        counters.alarmSets++;
        return result;
      };
      return typeof member === 'function' ? member.bind(target) : member;
    } });
  }
  async fetch(req) {
    const path = new URL(req.url).pathname;
    if (path === '/api/v1/fixture-storage') return Response.json(this.counters);
    if (path === '/api/v1/fixture-build-rollups') {
      const before = { ...this.counters };
      if (typeof this.db.refreshRunRollup === 'function') {
        const now = Date.now();
        for (let day = 0; day <= 7; day++) this.db.storage.transactionSync(() => this.db.refreshRunRollup(now, 7));
      }
      return Response.json({ readRows: this.counters.reads - before.reads, writtenRows: this.counters.writes - before.writes });
    }
    if (path === '/api/v1/fixture-status-refresh') {
      return Response.json(this.statusPages.publicView('benchmark-service', Date.now() + 31_000));
    }
    if (path.startsWith('/api/v1/fixture-alarm')) {
      const dueAt = Date.now();
      if (path.endsWith('-due')) this.db.write("UPDATE jobs SET next = ?, config = json_set(config, '$.schedule.start', ?, '$.schedule.kind.anchor', ?) WHERE id IN (SELECT id FROM jobs ORDER BY name LIMIT 3)", dueAt, dueAt, dueAt);
      const retry = path.endsWith('-retry');
      if (retry) this.db.write("UPDATE jobs SET next = ?, config = json_set(config, '$.schedule.start', ?, '$.schedule.kind.anchor', ?) WHERE name = 'Retry fixture'", dueAt, dueAt, dueAt);
      if (path.endsWith('-expired')) {
        const job = this.db.one("SELECT * FROM jobs WHERE name = 'Expired fixture'");
        const now = Date.now();
        const id = crypto.randomUUID();
        this.db.write("INSERT INTO runs (id, job_id, job_name, revision, source, scheduled, state) VALUES (?, ?, ?, ?, 'scheduled', ?, 'queued')",
          id, job.id, job.name, job.execution_revision, now - 60_000);
        this.db.write("INSERT INTO pending (run_id, due, attempt, lease, lease_until) VALUES (?, ?, 1, 'fixture-lease', ?)",
          id, now - 60_000, now - 1);
      }
      this.queries.clear();
      const before = { ...this.counters };
      await super.alarm();
      if (retry) {
        this.db.write("UPDATE pending SET due = ? WHERE lease IS NULL", Date.now());
        await super.alarm();
      }
      const top = [...this.queries].sort((a, b) => b[1] - a[1]).slice(0, 4)
        .map(([sql, reads]) => ({ sql: sql.replace(/\\s+/g, ' ').trim(), reads }));
      return Response.json({ readRows: this.counters.reads - before.reads, writtenRows: this.counters.writes - before.writes,
        setAlarms: this.counters.alarmSets - before.alarmSets, top });
    }
    return super.fetch(req);
  }
}
`);

const day = 86_400_000;
async function workload(count, logging) {
  const persist = await mkdtemp(join(base, 'retention-db-'));
  let instance = await runtime({ persist, bundle });
  try {
    const api = sessionClient(instance);
    await api('login', 'POST', { token: owner });
    const { result: settings } = await api('settings');
    assert.equal((await api('settings', 'PUT', {
      ...settings, retention: 7, allowlist: [receiver], saveWriteMode: logging !== 'full',
    })).status, 200);
    const jobs = [];
    for (let i = 0; i < 10; i++) {
      const response = await api('jobs', 'POST', {
        name: 'Retained job ' + i, enabled: true,
        schedule: { timezone: 'UTC', start: Date.now() + 6 * 60 * 60_000, kind: { type: 'interval', minutes: 5 } },
        request: { url: 'https://' + receiver + '/' },
      });
      assert.equal(response.status, 201);
      jobs.push(response.result);
    }
    await instance.dispose();
    instance = undefined;
    const dir = join(persist, 'do', '-Scheduler');
    const name = (await readdir(dir)).find(file => /^[a-f0-9]{64}\.sqlite$/.test(file));
    const db = new DatabaseSync(join(dir, name));
    try {
      const run = db.prepare('INSERT INTO runs (id, job_id, job_name, revision, source, scheduled, state, finished) VALUES (?, ?, ?, ?, ?, ?, ?, ?)');
      const attempt = db.prepare(`INSERT INTO attempts
        (id, run_id, job_id, job_name, source, scheduled, started, finished, drift, duration, attempt, status, outcome, error)
        VALUES (?, ?, ?, ?, 'scheduled', ?, ?, ?, ?, ?, 1, ?, ?, ?)`);
      const now = Date.now() - 3_000;
      db.exec('BEGIN');
      for (let i = 0; i < count; i++) {
        const job = jobs[i % jobs.length];
        const scheduled = now - Math.floor(i * (7 * day - 60_000) / count);
        const failed = logging !== 'healthy' && (i % 37 === 5);
        const state = failed ? 'failure' : 'success';
        const id = 'fixture-' + String(i).padStart(6, '0');
        run.run(id, job.id, job.name, job.revision, 'scheduled', scheduled, state, scheduled + 150);
        if (logging !== 'save-writes' || failed) {
          attempt.run(id + '-1', id, job.id, job.name, scheduled, scheduled + 21, scheduled + 150, 21, 129,
            failed ? 503 : 204, state, failed ? 'Unexpected HTTP status' : null);
        }
      }
      db.exec('COMMIT');
    } finally { db.close(); }

    let executed = 0;
    let failures = 0;
    instance = await runtime({ persist, bundle, onFetch: () => {
      executed++;
      if (failures) { failures--; return new Response(null, { status: 503 }); }
      return new Response(null, { status: 204 });
    } });
    const live = sessionClient(instance);
    assert.equal((await live('login', 'POST', { token: owner })).status, 200);
    const get = async path => {
      const before = (await live('fixture-storage')).result;
      const began = performance.now();
      const response = await live(path);
      const elapsedMs = Math.round(performance.now() - began);
      assert.equal(response.status, 200, path);
      const after = (await live('fixture-storage')).result;
      return { readRows: after.reads - before.reads, writtenRows: after.writes - before.writes,
        setAlarms: after.alarmSets - before.alarmSets, elapsedMs, data: response.result };
    };
    const analytics = values.legacy ? 'analytics?' : 'analytics?dashboard=1&usage=0&';
    const rawActivity = values.legacy ? null : await get(analytics + 'activity=1');
    const rollupBuild = values.legacy ? null : (await live('fixture-build-rollups')).result;
    const rolledActivity = values.legacy ? null : await get(analytics + 'activity=1&refresh=fresh');
    if (rawActivity && rolledActivity) assert.deepEqual(rolledActivity.data.activity, rawActivity.data.activity);
    const overview = await get(analytics);
    const background = await get(analytics);
    const job = jobs[0].id;
    const detail = await get(analytics + 'job=' + job);
    const history = await get('jobs/' + job + '/runs');
    const timings = await get('jobs/' + job + '/runs?timings=1');
    const older = history.data.next ? await get('jobs/' + job + '/runs?cursor=' + history.data.next) : null;
    const logs = await get('logs');
    const filteredLogs = await get('logs?outcome=unsuccessful');
    const activity = values.legacy ? null : await get('analytics?dashboard=1&usage=0&activity=1&refresh=fresh');
    const range = values.legacy ? null : await get('analytics?range=24h&activity=1');
    const warmRange = values.legacy ? null : await get('analytics?range=24h&activity=1');
    const snapshot = { runs: count, logging, overview, background, detail, history, older, timings, logs, filteredLogs, activity, range, warmRange };
    const versions = {};
    for (const [label, value] of Object.entries(snapshot)) {
      if (!value || typeof value !== 'object') { versions[label] = value; continue; }
      const { data, ...sizes } = value;
      versions[label] = sizes;
      if (data.rows) sizes.resultRows = data.rows.length;
      if (Array.isArray(data)) sizes.resultRows = data.length;
      if (label === 'overview') sizes.uncachedPollingRowsPerDay = sizes.readRows * 2880;
    }
    const statusMetrics = {};
    const publicPage = async (method, slug = 'benchmark-service') => {
      const before = (await live('fixture-storage')).result;
      const response = await instance.dispatchFetch('https://croncoil.example.com/status/' + slug, { method });
      assert.equal(response.status, 200);
      await response.text();
      const after = (await live('fixture-storage')).result;
      return { readRows: after.reads - before.reads, writtenRows: after.writes - before.writes,
        setAlarms: after.alarmSets - before.alarmSets };
    };
    if (!values.legacy) {
      for (const slug of ['benchmark-service', 'benchmark-head']) {
        const page = await live('status-pages', 'POST', {
          title: 'Benchmark service', slug, published: true,
          components: jobs.slice(0, 3).map(job => ({ sourceType: 'job', sourceId: job.id, label: job.name })),
        });
        assert.equal(page.status, 201);
      }
      statusMetrics.statusCold = await publicPage('GET');
      statusMetrics.statusWarm = await publicPage('GET');
      statusMetrics.statusHead = await publicPage('HEAD', 'benchmark-head');
      const { data: status, ...statusRefresh } = await get('fixture-status-refresh');
      assert.equal(status.components.length, 3);
      statusMetrics.statusRefresh = statusRefresh;
    }
    const idleAlarm = await live('fixture-alarm');
    const healthyAlarm = await live('fixture-alarm-due');
    assert.equal(idleAlarm.status, 200);
    assert.equal(healthyAlarm.status, 200);
    assert.equal(executed, 3, 'The fixture alarm executed every due job');
    const alarmMetrics = { idleAlarm: idleAlarm.result, healthyAlarm: healthyAlarm.result };
    if (count === 28_000 && logging === 'save-writes' && !values.legacy) {
      for (const [name, enabled, retries] of [['Retry fixture', true, 1], ['Expired fixture', false, 0]]) {
        const fixture = await live('jobs', 'POST', {
          name, enabled, schedule: { timezone: 'UTC', start: Date.now() + day, kind: { type: 'interval', minutes: 5 } },
          request: { url: 'https://' + receiver + '/', retries, delay: 10_000 },
        });
        assert.equal(fixture.status, 201);
      }
      failures = 1;
      const retry = await live('fixture-alarm-retry');
      const expired = await live('fixture-alarm-expired');
      assert.equal(retry.status, 200);
      assert.equal(expired.status, 200);
      assert.equal(executed, 5, 'The fixture sent one failed attempt and its retry. Expired work made no network call');
      alarmMetrics.retryAlarm = retry.result;
      alarmMetrics.expiredAlarm = expired.result;
    }
    return { ...versions, ...statusMetrics, ...alarmMetrics, rollupBuild,
      rawActivity: rawActivity && { readRows: rawActivity.readRows },
      rolledActivity: rolledActivity && { readRows: rolledActivity.readRows } };
  } finally { await instance?.dispose(); }
}

const result = [];
for (const [count, logging] of [[0, 'save-writes'], [20_160, 'save-writes'], [28_000, 'save-writes'], [28_000, 'full'], [28_000, 'healthy']]) {
  const measurement = await workload(count, logging);
  result.push(measurement);
  console.log(JSON.stringify(measurement));
}
const output = resolve(values.out);
await mkdir(dirname(output), { recursive: true });
await writeFile(output, JSON.stringify(result, null, 2) + '\n');

if (!values.legacy && !values.baseline) {
  for (const { runs, logging, filteredLogs, background, logs, idleAlarm, healthyAlarm, retryAlarm, expiredAlarm, history, statusHead, statusRefresh, warmRange, rollupBuild, rawActivity, rolledActivity, ...samples } of result) {
    const fixture = `${runs} retained runs, ${logging}`;
    assert.ok(background.readRows <= 100, `${fixture}: warm Overview read ${background.readRows} rows`);
    assert.ok(logs.readRows <= 100, `${fixture}: unfiltered Logs read ${logs.readRows} rows`);
    assert.ok(filteredLogs.readRows <= runs + 150, `${fixture}: unsuccessful Logs filter read ${filteredLogs.readRows} rows`);
    if (logging === 'healthy') {
      assert.equal(filteredLogs.resultRows, 0, `${fixture}: all-success fixture has no failures`);
      assert.ok(filteredLogs.readRows <= 10, `${fixture}: empty unsuccessful filter read ${filteredLogs.readRows} rows`);
    }
    assert.ok(history.readRows <= 150, `${fixture}: one history page read ${history.readRows} rows`);
    assert.ok(statusHead.readRows <= 5, `${fixture}: public HEAD read ${statusHead.readRows} rows`);
    assert.ok(statusRefresh.readRows <= 250, `${fixture}: public health refresh read ${statusRefresh.readRows} rows`);
    assert.ok(warmRange.readRows <= 15, `${fixture}: cached activity range read ${warmRange.readRows} rows`);
    assert.ok(samples.activity.readRows <= runs + 150, `${fixture}: cold activity read ${samples.activity.readRows} rows`);
    if (runs) assert.ok(rolledActivity.readRows < rawActivity.readRows, `${fixture}: completed buckets must reduce cold activity reads`);
    assert.ok(idleAlarm.readRows <= 80, `${fixture}: idle alarm read ${idleAlarm.readRows} rows`);
    assert.ok(healthyAlarm.readRows <= 500, `${fixture}: three jobs read ${healthyAlarm.readRows} rows`);
    if (retryAlarm) assert.ok(retryAlarm.readRows <= 500, `${fixture}: a retry read ${retryAlarm.readRows} rows`);
    if (expiredAlarm) assert.ok(expiredAlarm.readRows <= 250, `${fixture}: expired lease recovery read ${expiredAlarm.readRows} rows`);
    for (const sample of [background, logs, filteredLogs, history, statusHead, statusRefresh, warmRange, ...Object.values(samples)].filter(Boolean)) {
      assert.equal(sample.writtenRows, 0, `${fixture}: dashboard wrote SQLite rows`);
      assert.equal(sample.setAlarms, 0, `${fixture}: dashboard scheduled an alarm`);
    }
  }
}
