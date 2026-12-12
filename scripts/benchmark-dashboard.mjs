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
} });
const base = resolve('.wrangler/dashboard-benchmark');
await mkdir(base, { recursive: true });
if (!values.bundle) await bundleWorker();
const source = await readFile(resolve(values.bundle ?? workerBundle, 'index.js'), 'utf8');
assert.match(source, /export\s*\{\s*Scheduler,/);
const bundle = await mkdtemp(join(base, 'retention-worker-'));
await writeFile(join(bundle, 'index.js'), source.replace(/export\s*\{\s*Scheduler,/, 'export { MeasuredScheduler as Scheduler,') + `
class MeasuredScheduler extends Scheduler {
  constructor(ctx, env) {
    super(ctx, env);
    const counters = this.counters = { reads: 0, writes: 0, alarmSets: 0 };
    const native = this.db.storage;
    const sql = native.sql;
    this.db.storage = new Proxy(native, { get(target, prop) {
      if (prop === 'sql') return { exec(...args) {
        const cursor = sql.exec(...args);
        function record() { counters.reads += cursor.rowsRead; counters.writes += cursor.rowsWritten; }
        return {
          toArray() { const rows = cursor.toArray(); record(); return rows; },
          get rowsWritten() { record(); return cursor.rowsWritten; },
          get rowsRead() { return cursor.rowsRead; },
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
  fetch(req) {
    if (new URL(req.url).pathname === '/api/v1/fixture-storage') return Promise.resolve(Response.json(this.counters));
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

    instance = await runtime({ persist, bundle });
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
    const analytics = values.legacy ? 'analytics?' : 'analytics?dashboard=1&';
    const overview = await get(analytics);
    const background = await get(analytics);
    const job = jobs[0].id;
    const detail = await get(analytics + 'job=' + job);
    const history = await get('jobs/' + job + '/runs');
    const timings = await get('jobs/' + job + '/runs?timings=1');
    const older = history.data.next ? await get('jobs/' + job + '/runs?cursor=' + history.data.next) : null;
    const logs = await get('logs');
    const filteredLogs = await get('logs?outcome=unsuccessful');
    const snapshot = { runs: count, logging, overview, background, detail, history, older, timings, logs, filteredLogs };
    const versions = {};
    for (const [label, value] of Object.entries(snapshot)) {
      if (!value || typeof value !== 'object') { versions[label] = value; continue; }
      const { data, ...sizes } = value;
      versions[label] = sizes;
      if (data.rows) sizes.resultRows = data.rows.length;
      if (Array.isArray(data)) sizes.resultRows = data.length;
      if (label === 'overview') sizes.uncachedPollingRowsPerDay = sizes.readRows * 2880;
    }
    return versions;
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

if (!values.legacy) {
  for (const { runs, logging, background, logs, ...samples } of result) {
    const fixture = `${runs} retained runs, ${logging}`;
    assert.ok(background.readRows <= 100, `${fixture}: warm Overview read ${background.readRows} rows`);
    assert.ok(logs.readRows <= 100, `${fixture}: unfiltered Logs read ${logs.readRows} rows`);
    for (const sample of [background, logs, ...Object.values(samples)].filter(Boolean)) {
      assert.equal(sample.writtenRows, 0, `${fixture}: dashboard wrote SQLite rows`);
      assert.equal(sample.setAlarms, 0, `${fixture}: dashboard scheduled an alarm`);
    }
  }
}
