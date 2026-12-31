// Code Review 2 browser checks. They skip unless CRONCOIL_CHROME points at Chromium,
// matching the existing browser suite.
import assert from 'node:assert/strict';
import { access } from 'node:fs/promises';
import { test } from 'node:test';
import { chromium } from 'playwright-core';
import { bundleWorker, eventually, owner, receiver, runtime, sessionClient } from './runtime.mjs';

const executablePath = process.env.CRONCOIL_CHROME;
const skip = !executablePath && 'Set CRONCOIL_CHROME to run the browser tests';

async function open(browser, origin, viewport = { width: 1440, height: 900 }) {
  const page = await browser.newPage({ viewport, reducedMotion: 'reduce' });
  await page.goto(origin);
  await page.getByLabel('Owner token', { exact: true }).fill(owner);
  await page.getByRole('button', { name: 'Sign in' }).click();
  await page.getByRole('heading', { name: 'Overview', exact: true }).waitFor();
  return page;
}

function fixture(api, name, request = {}) {
  return api('jobs', 'POST', {
    name, enabled: false,
    schedule: { timezone: 'UTC', kind: { type: 'interval', minutes: 5 } },
    request: { url: 'https://' + receiver + '/fixture', ...request },
  });
}

test('the editor draft restores the interval unit instead of turning hours into minutes',
  { skip, timeout: 60_000 }, async t => {
    await access(executablePath);
    await bundleWorker();
    const mf = await runtime({ onFetch: () => new Response(null, { status: 204 }) });
    t.after(() => mf.dispose());
    const api = sessionClient(mf);
    await api('login', 'POST', { token: owner });
    await api('settings', 'PUT', { ...(await api('settings')).result, allowlist: [receiver] });
    const browser = await chromium.launch({ executablePath, headless: true });
    t.after(() => browser.close());
    const page = await open(browser, (await mf.ready).origin);

    await page.getByRole('link', { name: 'New job', exact: true }).click();
    await page.setViewportSize({ width: 390, height: 844 });
    const requestHeading = await page.getByRole('heading', { name: 'HTTP request' }).boundingBox();
    const importCurl = await page.getByRole('button', { name: 'Import cURL' }).boundingBox();
    assert.equal(importCurl.x, requestHeading.x);
    assert.ok(importCurl.y >= requestHeading.y + requestHeading.height);
    await page.getByLabel('Name', { exact: true }).fill('Draft interval');
    await page.getByLabel('Request URL').fill('https://' + receiver + '/draft');
    const interval = page.getByRole('spinbutton', { name: 'Interval', exact: true });
    await interval.fill('2');
    await page.getByLabel('Unit').selectOption('60');
    assert.equal(await interval.getAttribute('max'), '8760');
    await page.getByLabel('Unit').selectOption('1440');
    assert.equal(await interval.getAttribute('max'), '365');
    await page.getByLabel('Unit').selectOption('60');
    await page.waitForFunction(() => Object.keys(sessionStorage).some(key => key.startsWith('croncoil-draft:job-editor:')));

    await page.reload();
    await page.getByText('Restored unsaved changes from this tab.').waitFor();
    assert.equal(await interval.inputValue(), '2');
    assert.equal(await page.getByLabel('Unit').inputValue(), '60');
    await page.getByLabel('Schedule type').selectOption('random');
    await page.getByLabel('Timezone').fill('UTC');
    const expires = page.getByLabel('Expires (UTC)', { exact: true });
    await expires.fill(new Date(Date.now() + 60_000).toISOString().slice(0, 19));
    const closedWindow = page.getByText('No random run fits before expiry.', { exact: false });
    await closedWindow.waitFor();
    await expires.fill(new Date(Date.now() + 20 * 60_000).toISOString().slice(0, 19));
    await closedWindow.waitFor({ state: 'detached' });
    await page.getByText('CronCoil picks and saves the next delay after each scheduled run.').waitFor();
  });

test('a test result clears on request edits and a collapsed required field is revealed and focused',
  { skip, timeout: 60_000 }, async t => {
    await access(executablePath);
    await bundleWorker();
    const mf = await runtime({ onFetch: () => new Response(null, { status: 204 }) });
    t.after(() => mf.dispose());
    const api = sessionClient(mf);
    await api('login', 'POST', { token: owner });
    await api('settings', 'PUT', { ...(await api('settings')).result, allowlist: [receiver] });
    const browser = await chromium.launch({ executablePath, headless: true });
    t.after(() => browser.close());
    const page = await open(browser, (await mf.ready).origin);

    await page.getByRole('link', { name: 'New job', exact: true }).click();
    await page.getByLabel('Name', { exact: true }).fill('Focused validation');
    await page.getByLabel('Request URL').fill('https://' + receiver + '/first');
    await page.getByRole('button', { name: 'Test request' }).click();
    const result = page.getByText('Test succeeded');
    await result.waitFor();

    await page.getByLabel('Request URL').fill('https://' + receiver + '/second');
    await result.waitFor({ state: 'detached' });

    const intercepted = Promise.withResolvers();
    const release = Promise.withResolvers();
    await page.route('**/api/v1/jobs/test', async route => {
      const response = await route.fetch();
      intercepted.resolve();
      await release.promise;
      await route.fulfill({ response });
    }, { times: 1 });
    await page.getByRole('button', { name: 'Test request', exact: true }).click();
    try {
      await intercepted.promise;
      await page.getByLabel('Request URL').fill('https://' + receiver + '/third');
    } finally { release.resolve(); }
    await eventually(() => page.getByRole('button', { name: 'Test request', exact: true }).isEnabled());
    assert.equal(await result.count(), 0);

    await page.getByText('Authentication', { exact: true }).click();
    await page.getByLabel('Authentication type').selectOption('bearer');
    await page.getByText('Authentication', { exact: true }).click();
    await page.getByRole('button', { name: 'Save job' }).click();
    const token = page.getByRole('textbox', { name: 'Bearer token', exact: true });
    await eventually(() => token.evaluate(input => input === document.activeElement));
    assert.equal(await token.evaluate(input => input.closest('details')?.open), true);
  });

test('cURL import preserves the raw query, path, headers and payload through save and test',
  { skip, timeout: 60_000 }, async t => {
    await access(executablePath);
    await bundleWorker();
    const received = [];
    const mf = await runtime({ onFetch: async req => {
      received.push({ url: req.url, method: req.method, header: req.headers.get('x-example'),
        auth: req.headers.get('authorization'), body: await req.text() });
      return new Response(null, { status: 204 });
    } });
    t.after(() => mf.dispose());
    const api = sessionClient(mf);
    await api('login', 'POST', { token: owner });
    await api('settings', 'PUT', { ...(await api('settings')).result, allowlist: [receiver] });
    const browser = await chromium.launch({ executablePath, headless: true });
    t.after(() => browser.close());
    const origin = (await mf.ready).origin;
    const page = await open(browser, origin);
    await page.getByRole('link', { name: 'New job', exact: true }).click();
    await page.getByLabel('Name', { exact: true }).fill('cURL fixture');
    await page.getByLabel('Enable schedule').uncheck();
    await page.getByRole('button', { name: 'Import cURL' }).click();
    const url = 'https://' + receiver + '/docs/v1?part%3Done=%20a%20&part=two&part=three';
    const body = '{"message":"hello 🌱"}';
    await page.getByLabel('Paste cURL command').fill(`curl '${url}' -H 'X-Example: round-trip' -H 'Content-Type: application/json' -u 'fixture:password' -d '${body}'`);
    await page.getByRole('button', { name: 'Apply cURL' }).click();
    await page.getByRole('button', { name: 'Test request', exact: true }).click();
    await page.getByText('Test succeeded').waitFor();
    const expected = { url, method: 'POST', header: 'round-trip', auth: 'Basic ' + Buffer.from('fixture:password').toString('base64'), body };
    assert.deepEqual(received, [expected]);

    await page.getByRole('button', { name: 'Save job' }).click();
    await page.getByRole('heading', { name: 'cURL fixture', exact: true }).waitFor();
    await page.goto(page.url() + '/edit');
    await page.getByRole('button', { name: 'Test request', exact: true }).click();
    await page.getByText('Test succeeded').waitFor();
    assert.deepEqual(received, [expected, expected]);
    const [job] = (await api('jobs')).result;
    assert.equal((await api(`jobs/${job.id}/runs`)).result.rows.length, 0);
  });

test('jobs show one accessible select-all at desktop and mobile widths',
  { skip, timeout: 60_000 }, async t => {
    await access(executablePath);
    await bundleWorker();
    const mf = await runtime({ onFetch: () => new Response(null, { status: 204 }) });
    t.after(() => mf.dispose());
    const api = sessionClient(mf);
    await api('login', 'POST', { token: owner });
    await api('settings', 'PUT', { ...(await api('settings')).result, allowlist: [receiver] });
    assert.equal((await fixture(api, 'Mobile selection')).status, 201);
    const browser = await chromium.launch({ executablePath, headless: true });
    t.after(() => browser.close());
    const origin = (await mf.ready).origin;
    const page = await open(browser, origin);

    await page.goto(origin + '/jobs');
    await page.getByRole('table', { name: 'Scheduled jobs' }).waitFor();
    const header = page.locator('thead .header-select');
    const toolbar = page.locator('.toolbar-select-all input');
    const selectAll = page.getByRole('checkbox', { name: 'Select all visible jobs', exact: true });
    assert.equal(await header.isVisible(), true);
    assert.equal(await toolbar.isVisible(), false);
    assert.equal(await selectAll.count(), 1);

    await page.setViewportSize({ width: 320, height: 844 });
    assert.equal(await header.evaluate(input => getComputedStyle(input).visibility), 'hidden');
    assert.equal(await header.evaluate(input => { input.focus(); return input === document.activeElement; }), false);
    assert.equal(await toolbar.isVisible(), true);
    assert.equal(await selectAll.count(), 1);
    const row = page.getByRole('row').filter({ hasText: 'Mobile selection' });
    const checkbox = await row.getByRole('checkbox').boundingBox();
    const name = await row.getByRole('link', { name: 'Mobile selection', exact: true }).boundingBox();
    assert.ok(checkbox.x + checkbox.width <= name.x && Math.abs(checkbox.y - name.y) < 8);
    await toolbar.check();
    await page.getByRole('region', { name: 'Bulk job actions' }).waitFor();
    await page.getByText('1 selected', { exact: true }).waitFor();
  });

test('bulk deletion uses a dashboard confirmation and preserves selection on cancel',
  { skip, timeout: 60_000 }, async t => {
    await access(executablePath);
    await bundleWorker();
    const mf = await runtime();
    t.after(() => mf.dispose());
    const api = sessionClient(mf);
    await api('login', 'POST', { token: owner });
    await api('settings', 'PUT', { ...(await api('settings')).result, allowlist: [receiver] });
    for (const name of ['Bulk example A', 'Bulk example B']) assert.equal((await fixture(api, name)).status, 201);
    const browser = await chromium.launch({ executablePath, headless: true });
    t.after(() => browser.close());
    const origin = (await mf.ready).origin;
    const page = await open(browser, origin, { width: 390, height: 844 });
    const nativeDialogs = [];
    page.on('dialog', async dialog => { nativeDialogs.push(dialog.type()); await dialog.dismiss(); });
    await page.goto(origin + '/jobs');
    await page.getByRole('checkbox', { name: 'Select all visible jobs' }).check();
    const bulk = page.getByRole('region', { name: 'Bulk job actions' });
    const button = bulk.getByRole('button', { name: 'Delete', exact: true });
    const dialog = page.getByRole('alertdialog', { name: 'Delete 2 selected jobs?' });
    await button.click();
    assert.deepEqual(nativeDialogs, []);
    await dialog.waitFor();
    const cancel = dialog.getByRole('button', { name: 'Cancel', exact: true });
    await eventually(() => cancel.evaluate(element => element === document.activeElement));
    await page.keyboard.press('Escape');
    await dialog.waitFor({ state: 'hidden' });
    await eventually(() => button.evaluate(element => element === document.activeElement));
    await bulk.getByText('2 selected', { exact: true }).waitFor();
    assert.equal((await api('jobs')).result.length, 2);
    await button.click();
    await dialog.getByRole('button', { name: 'Delete jobs' }).click();
    await dialog.waitFor({ state: 'hidden' });
    await page.getByRole('heading', { name: 'No jobs yet' }).waitFor();
    assert.equal((await api('jobs')).result.length, 0);
  });

test('webhook trigger credentials can be copied, dismissed, rotated, and revoked',
  { skip, timeout: 60_000 }, async t => {
    await access(executablePath);
    await bundleWorker();
    const mf = await runtime({ onFetch: () => new Response(null, { status: 204 }) });
    t.after(() => mf.dispose());
    const api = sessionClient(mf);
    await api('login', 'POST', { token: owner });
    await api('settings', 'PUT', { ...(await api('settings')).result, allowlist: [receiver], saveWriteMode: false });
    const created = await fixture(api, 'Webhook example');
    assert.equal(created.status, 201);
    const id = created.result.id;
    const browser = await chromium.launch({ executablePath, headless: true });
    t.after(() => browser.close());
    const origin = (await mf.ready).origin;
    const page = await open(browser, origin, { width: 390, height: 844 });
    await page.addInitScript(() => {
      let copied = '';
      Object.defineProperty(navigator, 'clipboard', { value: {
        writeText: async value => { copied = value; }, readText: async () => copied,
      } });
    });
    await page.goto(origin + '/jobs/' + id);
    await page.getByRole('button', { name: 'Generate trigger token' }).click();
    const tokenInput = page.getByLabel('Trigger token', { exact: true });
    const urlInput = page.getByLabel('Trigger URL', { exact: true });
    const token = await tokenInput.inputValue();
    const url = await urlInput.inputValue();
    const trigger = async value => (await page.request.post(url, { headers: { authorization: `Bearer ${value}` } })).status();
    await page.getByRole('button', { name: 'Copy trigger URL' }).click({ timeout: 3500 });
    await eventually(async () => (await page.evaluate(() => navigator.clipboard.readText())) === url);
    await page.getByRole('button', { name: 'Copy trigger token' }).click();
    await eventually(async () => (await page.evaluate(() => navigator.clipboard.readText())) === token);
    await page.getByRole('button', { name: 'Done', exact: true }).click();
    await tokenInput.waitFor({ state: 'detached' });
    assert.equal(await trigger(token), 202, 'A paused schedule still accepts an explicit webhook');
    await eventually(async () => (await api('jobs/' + id)).result.last === 'success');

    const rotate = page.getByRole('button', { name: 'Rotate trigger token' });
    await rotate.click();
    const rotation = page.getByRole('alertdialog', { name: 'Rotate trigger token?' });
    await rotation.getByRole('button', { name: 'Cancel', exact: true }).click();
    await rotation.waitFor({ state: 'hidden' });
    assert.equal(await trigger(token), 202, 'Cancelling rotation preserves the current token');
    await eventually(async () => (await api('jobs/' + id + '/runs')).result.rows.length === 2);
    await rotate.click();
    await rotation.getByRole('button', { name: 'Rotate token', exact: true }).click();
    const replacement = await tokenInput.inputValue();
    assert.ok(replacement !== token);
    assert.equal(await trigger(token), 401);
    assert.equal(await trigger(replacement), 202);
    await eventually(async () => (await api('jobs/' + id + '/runs')).result.rows.length === 3);
    // Navigate within the app so a stale component state would reveal the token again.
    await page.getByRole('link', { name: 'Jobs', exact: true }).click();
    await page.getByRole('link', { name: 'Webhook example', exact: true }).click();
    await page.getByRole('heading', { name: 'Webhook example', exact: true }).waitFor();
    assert.equal(await tokenInput.count(), 0);
    await page.getByRole('button', { name: 'Show history' }).click();
    await page.getByText('Webhook', { exact: true }).first().waitFor();
    await page.getByText('GET · webhook · attempt 1', { exact: true }).first().waitFor();

    await page.getByRole('button', { name: 'Revoke trigger token' }).click();
    const revocation = page.getByRole('alertdialog', { name: 'Revoke trigger token?' });
    await revocation.getByRole('button', { name: 'Revoke token', exact: true }).click();
    await page.getByRole('button', { name: 'Generate trigger token' }).waitFor();
    assert.equal(await trigger(replacement), 401);
    const lastToken = await api(`jobs/${id}/trigger-token`, 'POST');
    assert.equal(lastToken.status, 200);
    assert.equal((await api(`jobs/${id}`, 'DELETE')).status, 200);
    assert.equal(await trigger(lastToken.result.token), 401);
  });

test('workspace export starts a real download', { skip, timeout: 60_000 }, async t => {
  await access(executablePath);
  await bundleWorker();
  const mf = await runtime({ onFetch: () => new Response(null, { status: 204 }) });
  t.after(() => mf.dispose());
  const api = sessionClient(mf);
  await api('login', 'POST', { token: owner });
  const browser = await chromium.launch({ executablePath, headless: true });
  t.after(() => browser.close());
  const page = await open(browser, (await mf.ready).origin);

  await page.getByRole('link', { name: 'Settings', exact: true }).click();
  const button = page.getByRole('button', { name: 'Export workspace JSON' });
  await button.waitFor();
  const [download] = await Promise.all([page.waitForEvent('download'), button.click()]);
  assert.equal(download.suggestedFilename(), 'croncoil-export.json');
  await page.getByText('Workspace exported.').waitFor();
});

test('a log job name opens the retained history of a deleted job',
  { skip, timeout: 60_000 }, async t => {
    await access(executablePath);
    await bundleWorker();
    const mf = await runtime({ onFetch: () => new Response(null, { status: 204 }) });
    t.after(() => mf.dispose());
    const api = sessionClient(mf);
    await api('login', 'POST', { token: owner });
    // Save Write Mode drops successful attempt rows, but the Logs page needs one for the deleted-job link.
    await api('settings', 'PUT', { ...(await api('settings')).result, allowlist: [receiver], saveWriteMode: false });
    const created = await fixture(api, 'Deleted log source');
    const id = created.result.id;
    assert.equal((await api('jobs/' + id + '/run', 'POST')).status, 202);
    await eventually(async () => (await api('jobs/' + id)).result.last === 'success');
    const attempt = (await api('logs?job=' + id)).result.rows[0];
    assert.equal((await api('jobs/' + id, 'DELETE')).status, 200);
    const browser = await chromium.launch({ executablePath, headless: true });
    t.after(() => browser.close());
    const origin = (await mf.ready).origin;
    const page = await open(browser, origin);

    await page.goto(origin + '/logs?' + new URLSearchParams({ job: id, outcome: 'running', attempt: attempt.id }));
    await page.getByRole('button', { name: 'Hide attempt details for Deleted log source' }).waitFor({ timeout: 3500 });
    await page.getByText(attempt.run_id, { exact: true }).waitFor();
    await page.getByRole('link', { name: 'Show job attempts', exact: true }).click();
    assert.equal(new URL(page.url()).searchParams.get('attempt'), null);
    await page.getByRole('link', { name: 'Deleted log source', exact: true }).click();
    await page.waitForURL('**/jobs/' + id + '/history');
    await page.getByRole('heading', { name: 'Retained history', exact: true }).waitFor();
    await page.getByRole('heading', { name: 'Run history', exact: true }).waitFor();
  });
