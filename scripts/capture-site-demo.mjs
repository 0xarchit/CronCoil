import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readdir } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { parseArgs } from 'node:util';
import { chromium } from 'playwright-core';
import { stableVersion } from '../cli/release.mjs';
import { bundleWorker, owner, receiver, runtime, sessionClient } from '../tests/runtime.mjs';

const { values } = parseArgs({ options: {
  version: { type: 'string' },
  out: { type: 'string', default: '.wrangler/site-demo' },
} });
if (!stableVersion(values.version)) throw new Error('Pass the Worker candidate version with --version MAJOR.MINOR.PATCH.');
if (!process.env.CRONCOIL_CHROME) throw new Error('Set CRONCOIL_CHROME to an installed Chromium executable.');

const directory = resolve(values.out);
await mkdir(directory, { recursive: true });
const persist = await mkdtemp(join(directory, 'fixture-'));
const labels = [
  ['Public API health', 'monitor', true],
  ['Checkout API', 'monitor', true],
  ['Send inventory digest', 'cron', true],
  ['Refresh nightly snapshots', 'cron', true],
  ['Rebuild search index', 'cron', false],
];
const day = 86_400_000;
const now = Date.now();
const utcDay = Math.floor(now / day) * day;

await bundleWorker();
let mf = await runtime({ persist });
let browser;
try {
  const api = sessionClient(mf);
  assert.equal((await api('login', 'POST', { token: owner })).status, 200);
  const { result: settings } = await api('settings');
  assert.equal((await api('settings', 'PUT', { ...settings, allowlist: [receiver], timezone: 'UTC' })).status, 200);
  const jobs = [];
  for (const [name, type, enabled] of labels) {
    const { status, result } = await api('jobs', 'POST', {
      name, tags: [type], enabled, schedule: {
        timezone: 'UTC',
        kind: type === 'monitor' ? { type: 'interval', minutes: 10 } : { type: 'cron', expression: '0 */2 * * *' },
      },
      request: { url: 'https://' + receiver + '/health' },
    });
    assert.equal(status, 201);
    jobs.push(result);
  }
  await mf.dispose();
  mf = undefined;

  const scheduler = join(persist, 'do', '-Scheduler');
  const database = (await readdir(scheduler)).find(file => /^[a-f0-9]{64}\.sqlite$/.test(file));
  assert.ok(database);
  const db = new DatabaseSync(join(scheduler, database));
  try {
    const insertRun = db.prepare('INSERT INTO runs (id, job_id, job_name, revision, source, scheduled, state, finished) VALUES (?, ?, ?, ?, ?, ?, ?, ?)');
    const insertAttempt = db.prepare(`INSERT INTO attempts
      (id, run_id, job_id, job_name, source, scheduled, started, finished, drift, duration, attempt, status, outcome, error)
      VALUES (?, ?, ?, ?, 'scheduled', ?, ?, ?, ?, ?, 1, ?, ?, ?)`);
    const setResult = db.prepare('UPDATE jobs SET last = ?, failures = ? WHERE id = ?');
    db.exec('BEGIN');
    for (let offset = 6; offset >= 0; offset--) {
      for (const [index, job] of jobs.entries()) {
        const count = 21 + ((offset * 3 + index * 7) % 13);
        const window = offset === 0 ? Math.max(60_000, now - utcDay) : day;
        let consecutiveFailures = 0;
        for (let i = 0; i < count; i++) {
          const scheduled = utcDay - offset * day + Math.floor(window * i / count) - 1_000;
          const status = (index === 1 && offset === 0 && i >= count - 3) ||
            ((i + offset * 7 + index * 8) % 37 === 0) ? 'failure' : 'success';
          const duration = 90 + ((i * 47 + offset * 13 + index * 17) % 140);
          consecutiveFailures = status === 'failure' ? consecutiveFailures + 1 : 0;
          const drift = 15 + ((i * 7 + offset * 6) % 39);
          const runId = 'demo-' + index + '-' + offset + '-' + i;
          const started = scheduled + drift;
          const finished = started + duration;
          insertRun.run(runId, job.id, job.name, job.revision, 'scheduled', scheduled, status, finished);
          if (status === 'failure' || (index === 1 && i % 3 === 0)) {
            insertAttempt.run(runId + '-attempt', runId, job.id, job.name, scheduled, started, finished,
              drift, duration, status === 'failure' ? 503 : 204, status,
              status === 'failure' ? 'Unexpected HTTP status' : null);
          }
          if (offset === 0 && i === count - 1) setResult.run(status, consecutiveFailures, job.id);
        }
      }
    }
    db.prepare('INSERT INTO incidents (id, subject, name, opened, acknowledged) VALUES (?, ?, ?, ?, ?)')
      .run('checkout-incident-demo', jobs[1].id, jobs[1].name, now - 45 * 60_000, now - 8 * 60_000);
    db.exec('COMMIT');
  } finally { db.close(); }

  mf = await runtime({ persist, bindings: { CRONCOIL_RELEASE: values.version } });
  const origin = (await mf.ready).origin;
  const operations = sessionClient(mf);
  assert.equal((await operations('login', 'POST', { token: owner })).status, 200);
  const heartbeat = await operations('heartbeats', 'POST', { name: 'Warehouse import', interval: 10, grace: 3 });
  assert.equal(heartbeat.status, 201);
  assert.equal((await mf.dispatchFetch(origin + '/api/v1/heartbeat/' + heartbeat.result.monitor.id, {
    method: 'POST', headers: { authorization: 'Bearer ' + heartbeat.result.token },
  })).status, 204);
  assert.equal((await operations('maintenance', 'POST', {
    name: 'Checkout database maintenance', subjects: [jobs[1].id], starts: now - 10 * 60_000, ends: now + 30 * 60_000,
  })).status, 201);
  const statusPage = await operations('status-pages', 'POST', { published: true, title: 'Storefront status', components: [
    { sourceId: jobs[0].id, sourceType: 'job', label: 'Public API' },
    { sourceId: jobs[1].id, sourceType: 'job', label: 'Checkout' },
    { sourceId: heartbeat.result.monitor.id, sourceType: 'heartbeat', label: 'Warehouse imports' },
  ] });
  assert.equal(statusPage.status, 201);
  browser = await chromium.launch({ executablePath: process.env.CRONCOIL_CHROME, headless: true });
  const page = await browser.newPage({ viewport: { width: 1440, height: 900 }, colorScheme: 'light', reducedMotion: 'reduce' });
  await page.goto(origin);
  await page.getByLabel('Owner token', { exact: true }).fill(owner);
  await page.getByRole('button', { name: 'Sign in' }).click();
  await page.getByRole('heading', { name: 'Execution activity' }).waitFor();
  await page.locator('#dashboard-sidebar').getByText('Worker v' + values.version, { exact: true }).waitFor();
  await page.mouse.move(20, 12);
  await page.screenshot({ path: join(directory, 'overview.png'), animations: 'disabled' });

  await page.goto(origin + '/operations');
  await page.getByRole('heading', { name: 'Incidents', exact: true }).waitFor();
  await page.screenshot({ path: join(directory, 'operations.png'), animations: 'disabled' });

  const publicPage = await browser.newPage({ viewport: { width: 900, height: 470 }, colorScheme: 'light' });
  await publicPage.goto(origin + '/status/' + statusPage.result.slug);
  await publicPage.getByRole('heading', { name: 'Storefront status' }).waitFor();
  await publicPage.screenshot({ path: join(directory, 'status-page.png'), animations: 'disabled' });
  await publicPage.close();

  await page.goto(origin + '/jobs/' + jobs[1].id);
  await page.getByRole('button', { name: 'Show history' }).click();
  await page.getByRole('group', { name: /Recent check results/ }).getByRole('button', { name: /Failure/ }).last().click();
  await page.getByText(/HTTP 503/).first().waitFor();
  await page.getByRole('button', { name: 'Show timing charts' }).click();
  await page.getByRole('heading', { name: 'Scheduled start delay' }).waitFor();
  assert.match(await page.locator('.timing-coverage').first().textContent(), /UTC to /);
  await page.locator('.job-timings').screenshot({ path: join(directory, 'monitor.png'), animations: 'disabled' });

  await page.goto(origin + '/jobs/' + jobs[2].id);
  await page.getByRole('button', { name: 'Preview upcoming runs' }).click();
  await page.locator('#forecast-details time').first().waitFor();
  await page.getByRole('heading', { name: 'Send inventory digest', exact: true }).waitFor();
  await page.screenshot({ path: join(directory, 'schedule.png'), animations: 'disabled' });
  await page.getByRole('button', { name: 'Show history' }).click();
  const history = page.locator('.run-history');
  await history.locator('.run-history-list li').first().waitFor();
  await history.evaluate(element => element.scrollIntoView({ block: 'start' }));
  const bounds = await history.boundingBox();
  assert.ok(bounds);
  await page.screenshot({
    path: join(directory, 'run-history.png'), animations: 'disabled',
    clip: { x: bounds.x, y: 0, width: bounds.width, height: 389 },
  });
  console.log('Captured demo screenshots from Worker candidate ' + values.version + ' in ' + directory);
} finally {
  await browser?.close();
  await mf?.dispose();
}
