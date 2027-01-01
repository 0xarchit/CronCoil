import assert from 'node:assert/strict';
import { access, mkdtemp } from 'node:fs/promises';
import { resolve } from 'node:path';
import { test } from 'node:test';
import { chromium } from 'playwright-core';
import { bundleWorker, eventually, openDatabase, owner, putSettings, receiver, runtime, sessionClient } from './runtime.mjs';

const executablePath = process.env.CRONCOIL_CHROME;

test('dashboard operations, row actions and retained ranges work on desktop and mobile',
  { skip: !executablePath, timeout: 60_000 }, async t => {
    await bundleWorker();
    const mf = await runtime({ onFetch: () => new Response(null, { status: 204 }) });
    t.after(() => mf.dispose());
    const api = sessionClient(mf);
    await api('login', 'POST', { token: owner });
    await api('settings', 'PUT', { ...(await api('settings')).result, allowlist: [receiver], timezone: 'Asia/Kolkata' });
    assert.equal((await api('jobs', 'POST', {
      name: 'Private checkout', tags: ['monitor'], enabled: false,
      schedule: { timezone: 'Asia/Kolkata', kind: { type: 'interval', minutes: 5 } }, request: { url: 'https://' + receiver + '/' },
    })).status, 201);
    const browser = await chromium.launch({ executablePath });
    t.after(() => browser.close());
    const page = await browser.newPage({ viewport: { width: 1440, height: 900 }, reducedMotion: 'reduce' });
    const errors = [];
    page.on('pageerror', error => errors.push(error.message));
    const origin = (await mf.ready).origin;
    await page.goto(origin);
    await page.getByLabel('Owner token', { exact: true }).fill(owner);
    await page.getByRole('button', { name: 'Sign in' }).click();
    const ranges = page.getByRole('group', { name: 'Execution activity range' });
    await ranges.getByRole('button', { name: '30d' }).click();
    await page.getByText('Last 30 UTC days · 7-day retention', { exact: true }).waitFor();
    await page.getByText(/History refreshed/).waitFor();
    await page.getByRole('link', { name: 'Jobs', exact: true }).click();
    const more = page.getByRole('button', { name: 'More actions for Private checkout' });
    await more.focus();
    await page.keyboard.press('Enter');
    const actions = page.getByRole('menu', { name: 'Actions for Private checkout' });
    await actions.getByRole('menuitem', { name: 'Duplicate' }).waitFor();
    await page.keyboard.press('Escape');
    await actions.waitFor({ state: 'hidden' });
    await eventually(() => more.evaluate(button => button === document.activeElement));
    await page.keyboard.press('ArrowDown');
    const resume = actions.getByRole('menuitem', { name: 'Resume' });
    await eventually(() => resume.evaluate(item => item === document.activeElement));
    await page.keyboard.press('End');
    const remove = actions.getByRole('menuitem', { name: 'Delete', exact: true });
    await eventually(() => remove.evaluate(item => item === document.activeElement));
    await page.keyboard.press('Enter');
    const deletion = page.getByRole('alertdialog', { name: 'Delete Private checkout?' });
    await deletion.waitFor();
    const cancel = deletion.getByRole('button', { name: 'Cancel', exact: true });
    await eventually(() => cancel.evaluate(button => button === document.activeElement));
    await page.keyboard.press('Escape');
    await deletion.waitFor({ state: 'hidden' });
    await eventually(() => more.evaluate(button => button === document.activeElement));
    await page.getByRole('link', { name: 'Settings', exact: true }).click();
    await page.getByLabel('Table density').selectOption('compact');
    await page.getByRole('link', { name: 'Jobs', exact: true }).click();
    await page.getByRole('table', { name: 'Scheduled jobs' }).waitFor();
    assert.ok(await page.locator('.shell').evaluate(el => el.classList.contains('compact-tables')));
    await page.getByRole('link', { name: 'Operations', exact: true }).click();
    await page.getByRole('heading', { name: 'Incidents' }).waitFor();
    assert.equal(await page.getByRole('heading', { name: 'Public status page' }).count(), 0);
    await page.getByRole('link', { name: 'Heartbeat Monitors', exact: true }).click();
    await page.getByRole('link', { name: 'Create heartbeat monitor' }).click();
    const heartbeatForm = page.getByRole('form', { name: 'Heartbeat monitor settings' });
    await heartbeatForm.getByLabel('Monitor name').fill('Nightly import');
    await heartbeatForm.getByRole('button', { name: 'Create heartbeat' }).click();
    const credential = page.getByRole('region', { name: 'New heartbeat credentials' });
    await credential.waitFor();
    const url = await credential.getByLabel('Heartbeat URL').inputValue();
    const token = await credential.getByLabel('Heartbeat token').inputValue();
    assert.equal((await page.request.post(url, { headers: { authorization: 'Bearer ' + token } })).status(), 204);
    await credential.getByRole('button', { name: 'Done' }).click();
    await page.getByRole('heading', { name: 'Nightly import', exact: true }).waitFor();
    await page.getByRole('heading', { name: 'Heartbeat history' }).waitFor();
    await page.getByRole('button', { name: 'Pause', exact: true }).click();
    const pause = page.getByRole('alertdialog');
    await pause.getByRole('button', { name: 'Pause monitor' }).click();
    await pause.waitFor({ state: 'hidden' });
    await page.getByRole('button', { name: 'Resume', exact: true }).click();
    await page.getByRole('button', { name: 'Pause', exact: true }).waitFor();
    const heartbeatPing = async value => (await page.request.post(url, { headers: { authorization: 'Bearer ' + value } })).status();
    await page.getByRole('button', { name: 'Rotate token', exact: true }).click();
    await page.getByRole('alertdialog').getByRole('button', { name: 'Rotate token', exact: true }).click();
    const rotated = await credential.getByLabel('Heartbeat token').inputValue();
    assert.equal(await heartbeatPing(token), 401);
    assert.equal(await heartbeatPing(rotated), 204);
    await credential.getByRole('button', { name: 'Done' }).click();
    await page.getByRole('button', { name: 'Revoke token', exact: true }).click({ timeout: 3000 });
    await page.getByRole('alertdialog').getByRole('button', { name: 'Cancel' }).click();
    await page.getByRole('alertdialog').waitFor({ state: 'hidden' });
    assert.equal(await heartbeatPing(rotated), 204);
    await page.getByRole('button', { name: 'Revoke token', exact: true }).click();
    await page.getByRole('alertdialog').getByRole('button', { name: 'Revoke token', exact: true }).click();
    await page.getByRole('alertdialog').waitFor({ state: 'hidden' });
    await page.getByText('Token revoked', { exact: true }).waitFor();
    assert.equal(await heartbeatPing(rotated), 401);
    await page.getByRole('button', { name: 'Generate token', exact: true }).click();
    await page.getByRole('alertdialog').getByRole('button', { name: 'Generate token', exact: true }).click();
    assert.equal(await heartbeatPing(await credential.getByLabel('Heartbeat token').inputValue()), 204);
    await credential.getByRole('button', { name: 'Done' }).click();
    for (const width of [390, 768, 1024, 1440]) {
      await page.setViewportSize({ width, height: 900 });
      assert.equal(await page.evaluate(() => document.documentElement.scrollWidth), width);
    }
    await page.setViewportSize({ width: 390, height: 844 });
    await page.goto(origin + '/jobs');
    await more.click();
    await actions.getByRole('menuitem', { name: 'Delete', exact: true }).click();
    await deletion.getByRole('button', { name: 'Delete job' }).click();
    await more.waitFor({ state: 'hidden' });
    assert.deepEqual(errors, []);
  });

test('two public pages share one job with independent labels, visibility, and component order',
  { skip: !executablePath, timeout: 60_000 }, async t => {
    await bundleWorker();
    const fetched = [];
    const mf = await runtime({ onFetch: request => {
      fetched.push(request.url);
      return new Response(null, { status: 204 });
    } });
    t.after(() => mf.dispose());
    const browser = await chromium.launch({ executablePath, headless: true });
    t.after(() => browser.close());
    const page = await browser.newPage({ viewport: { width: 390, height: 844 } });
    const approvals = [];
    page.on('request', request => {
      if (new URL(request.url()).pathname.endsWith('/approved-hosts')) approvals.push(request.postDataJSON());
    });
    await page.goto((await mf.ready).origin);
    await page.getByLabel('Owner token', { exact: true }).fill(owner);
    await page.getByRole('button', { name: 'Sign in' }).click();
    await page.getByRole('link', { name: 'New job', exact: true }).click();
    await page.getByLabel('Name', { exact: true }).fill('My first check');
    const requestUrl = 'https://' + receiver + '/health?private=fixture';
    await page.getByLabel('Request URL').fill(requestUrl);
    await page.getByRole('button', { name: 'Approve ' + receiver }).click();
    await page.getByRole('status').filter({ hasText: receiver + ' is approved.' }).waitFor();
    assert.deepEqual(approvals, [{ host: receiver }]);
    assert.equal(await page.getByLabel('Name', { exact: true }).inputValue(), 'My first check');
    assert.equal(await page.getByLabel('Tags').inputValue(), '');
    assert.equal(await page.getByLabel('Request URL').inputValue(), requestUrl);
    await page.getByRole('button', { name: 'Save job' }).click();
    await page.getByRole('heading', { name: 'My first check', exact: true }).waitFor();
    await page.getByRole('button', { name: 'Run now' }).click();
    await page.getByText('Run queued.').waitFor();
    const api = sessionClient(mf);
    await api('login', 'POST', { token: owner });
    const { result: [job] } = await api('jobs');
    await eventually(async () => (await api('jobs/' + job.id)).result.last === 'success');
    assert.deepEqual(fetched, [requestUrl]);
    const other = await api('jobs', 'POST', {
      name: 'Private worker name', enabled: false,
      schedule: { timezone: 'UTC', kind: { type: 'interval', minutes: 5 } },
      request: { url: 'https://' + receiver + '/worker' },
    });
    assert.equal(other.status, 201);
    async function create(title, slug) {
      const mobileMenu = page.getByRole('button', { name: 'Open navigation' });
      if (await mobileMenu.isVisible()) await mobileMenu.click();
      await page.getByRole('link', { name: 'Status Pages', exact: true }).click();
      await page.getByRole('link', { name: 'Create status page' }).click();
      await page.getByLabel('Page name').fill(title);
      await page.getByLabel('Public URL slug').fill(slug);
      await page.getByRole('button', { name: 'Create status page' }).click();
      await page.getByRole('heading', { name: title, exact: true }).waitFor();
    }
    async function add(source, name, group = '') {
      await page.getByRole('button', { name: 'Add component' }).click();
      const form = page.getByRole('form', { name: 'Component settings' });
      await form.getByRole('combobox', { name: 'Source', exact: true }).selectOption('job:' + source.id);
      await form.getByLabel('Public display name').fill(name);
      if (group) await form.getByLabel('Group').selectOption(group);
      await form.getByRole('button', { name: 'Save component' }).click();
      await form.waitFor({ state: 'hidden' });
    }
    const origin = (await mf.ready).origin;
    await page.route('**/api/v1/heartbeats', route => route.fulfill({
      status: 503, json: { message: 'Fixture heartbeat list unavailable' },
    }), { times: 1 });
    await create('Contest Sync', 'contest-sync');
    await page.getByRole('alert').filter({ hasText: 'Fixture heartbeat list unavailable' }).waitFor();
    assert.equal((await page.request.get(origin + '/status/contest-sync')).status(), 404);
    await page.getByLabel('Group name').fill('Infrastructure');
    await page.getByRole('button', { name: 'Add group' }).click();
    await page.getByRole('button', { name: 'Remove group' }).waitFor();
    await add(job, 'Frontend availability', 'Infrastructure');
    await add(other.result, 'API availability', 'Infrastructure');
    await page.getByRole('button', { name: 'Move API availability up' }).click();
    await page.getByText('Component order saved.').waitFor();
    await page.getByRole('button', { name: 'Publish', exact: true }).click();
    await page.getByRole('link', { name: 'Open public page' }).waitFor();
    const first = await (await page.request.get(origin + '/status/contest-sync')).text();
    assert.match(first, /Contest Sync/);
    assert.match(first, /Infrastructure/);
    assert.ok(first.indexOf('API availability') < first.indexOf('Frontend availability'));
    assert.doesNotMatch(first, /private=fixture|My first check|Private worker name/);

    assert.equal(await page.evaluate(() => document.documentElement.scrollWidth), 390);
    await page.setViewportSize({ width: 1280, height: 860 });
    await create('Personal infrastructure', 'personal-infra');
    await add(job, 'Shared frontend');
    await page.getByRole('button', { name: 'Publish', exact: true }).click();
    await page.getByRole('link', { name: 'Open public page' }).waitFor();
    const second = await (await page.request.get(origin + '/status/personal-infra')).text();
    assert.match(second, /Shared frontend/);
    assert.doesNotMatch(second, /Frontend availability|API availability/);
    const { result: jobs } = await api('jobs');
    assert.equal(jobs.length, 2);
    const unchanged = jobs.find(item => item.id === job.id);
    assert.deepEqual([unchanged.next, unchanged.revision], [job.next, job.revision]);
  });

test('Jobs stays idle until manually refreshed and history loads on demand', { skip: !executablePath, timeout: 30_000 }, async t => {
  await bundleWorker();
  const mf = await runtime({ onFetch: () => new Response(null, { status: 204 }) });
  t.after(() => mf.dispose());
  const api = sessionClient(mf);
  await api('login', 'POST', { token: owner });
  await api('settings', 'PUT', { ...(await api('settings')).result, allowlist: [receiver] });
  const { result: job } = await api('jobs', 'POST', {
    name: 'Refresh fixture', tags: ['monitor'], enabled: false, schedule: { timezone: 'UTC', kind: { type: 'interval', minutes: 5 } },
    request: { url: 'https://' + receiver + '/' },
  });
  const browser = await chromium.launch({ executablePath, headless: true });
  t.after(() => browser.close());
  const page = await browser.newPage();
  let jobsReads = 0;
  let historyReads = 0;
  page.on('request', request => {
    const path = new URL(request.url()).pathname;
    if (path === '/api/v1/jobs') jobsReads++;
    if (path.endsWith('/runs')) historyReads++;
  });
  await page.clock.install();
  await page.goto((await mf.ready).origin + '/jobs');
  await page.getByLabel('Owner token', { exact: true }).fill(owner);
  await page.getByRole('button', { name: 'Sign in' }).click();
  await page.getByRole('link', { name: 'Jobs', exact: true }).click();
  const row = page.getByRole('row', { name: /Refresh fixture/ });
  await row.waitFor();
  const readsBeforeNavigation = jobsReads;
  await page.getByRole('link', { name: 'Status Pages', exact: true }).click();
  await page.getByRole('heading', { name: 'Status Pages', exact: true }).waitFor();
  await page.getByRole('link', { name: 'Jobs', exact: true }).click();
  await row.waitFor();
  assert.equal(jobsReads, readsBeforeNavigation, 'Returning to Jobs reuses the fresh list');
  await page.evaluate(() => Object.defineProperty(document, 'hidden', { configurable: true, value: true }));
  await page.clock.runFor(31_000);
  assert.equal(jobsReads, readsBeforeNavigation, 'A hidden dashboard does not poll');
  await page.evaluate(() => { delete document.hidden; });
  await page.evaluate(() => document.dispatchEvent(new Event('visibilitychange')));
  await page.clock.runFor(31_000);
  assert.equal(jobsReads, readsBeforeNavigation, 'A visible dashboard does not poll after regaining focus');
  await page.route('**/api/v1/jobs', route => route.fulfill({ status: 503, json: { message: 'Test refresh failure' } }));
  await page.getByRole('button', { name: 'Refresh jobs' }).click();
  const stale = page.getByRole('status').filter({ hasText: 'Showing the last loaded data' });
  await stale.waitFor();
  assert.equal(await row.isVisible(), true);
  await page.unroute('**/api/v1/jobs');
  await stale.getByRole('button', { name: 'Retry' }).click();
  await stale.waitFor({ state: 'hidden' });
  assert.equal(await row.getByText('success', { exact: true }).count(), 0);
  await api('jobs/' + job.id + '/run', 'POST');
  await eventually(async () => (await api('jobs/' + job.id)).result.last === 'success');
  await page.getByRole('button', { name: 'Refresh jobs' }).click();
  await row.getByText('success', { exact: true }).waitFor({ timeout: 3000 });
  await page.getByRole('combobox', { name: 'Filter by last result' }).selectOption('failure');
  await page.getByRole('heading', { name: 'No matching jobs' }).waitFor();
  await page.getByRole('button', { name: 'Clear filters' }).click();
  await row.getByRole('link', { name: 'Edit Refresh fixture' }).waitFor();
  await row.getByRole('link', { name: 'Refresh fixture', exact: true }).click();
  await page.getByRole('heading', { name: 'Check history' }).waitFor();
  await page.getByText(/1 dispatched attempt.*0 retained attempt records/).waitFor({ timeout: 3500 });
  assert.equal(historyReads, 0, 'Opening a job does not load run history');
  await page.getByRole('button', { name: 'Show history' }).click();
  await page.getByText('There are no completed runs in the retained history for this filter.').waitFor();
  await page.getByLabel('Run source').selectOption('manual');
  const results = page.getByRole('group', { name: /Recent check results/ });
  await results.getByRole('button', { name: /Success/ }).click();
  await page.getByText('No attempt details were retained for this run.').waitFor();
  assert.equal(historyReads, 3);
  await page.getByRole('button', { name: 'Show timing charts' }).click();
  await page.getByText('No completed attempts with recorded duration.').waitFor();
  await page.getByText('No first scheduled attempts were retained.').waitFor();
  assert.equal(historyReads, 4, 'One timing fetch supplies both charts');
  const latencyRanges = page.getByRole('group', { name: 'Latency trend range' });
  assert.equal(await latencyRanges.getByRole('button', { pressed: true }).count(), 0, 'The trend stays unselected until requested');
  await latencyRanges.getByRole('button', { name: '7d' }).click();
  await page.getByText('No retained HTTP attempt latency samples in this range.').waitFor();
  await page.getByText(/1 retained finished run with response latency/).waitFor();
  assert.equal(historyReads, 5);
});

test('workspace preferences preserve concurrent saves and discard reverted drafts',
  { skip: !executablePath, timeout: 45_000 }, async t => {
    await bundleWorker();
    const mf = await runtime();
    t.after(() => mf.dispose());
    const api = sessionClient(mf);
    assert.equal((await api('login', 'POST', { token: owner })).status, 200);
    const { result: initial } = await api('settings');
    const browser = await chromium.launch({ executablePath });
    t.after(() => browser.close());
    const page = await browser.newPage();
    const origin = (await mf.ready).origin;
    await page.goto(origin + '/settings');
    await page.getByLabel('Owner token', { exact: true }).fill(owner);
    await page.getByRole('button', { name: 'Sign in' }).click();
    const settingsLink = page.getByRole('link', { name: 'Settings', exact: true });
    await settingsLink.click();
    const form = page.getByRole('form', { name: 'Workspace preferences' });
    const timezone = form.getByLabel('Default timezone');
    await timezone.fill('Europe/Paris');
    await timezone.fill(initial.timezone);
    await page.getByRole('link', { name: 'Jobs', exact: true }).click();
    await settingsLink.click();
    await timezone.waitFor();
    assert.equal(await timezone.inputValue(), initial.timezone, 'Reverted values are not brought back on navigation');

    await timezone.fill('Europe/Paris');
    await page.getByRole('link', { name: 'Jobs', exact: true }).click();
    const updated = await putSettings(api, { ...initial, retention: 14, allowlist: [receiver] });
    assert.equal(updated.status, 200);
    await settingsLink.click();
    await page.reload();
    await form.getByText(/This draft is based on older workspace settings/).waitFor({ timeout: 2200 });
    assert.equal(await timezone.inputValue(), 'Europe/Paris');
    assert.equal(await form.getByRole('button', { name: 'Save settings' }).isDisabled(), true);
    await form.getByRole('button', { name: 'Discard draft and reload' }).click();
    await form.getByLabel('Log retention (days)').waitFor();
    await page.waitForFunction(() => document.querySelector('.settings-preferences textarea')?.value === 'receiver.example.com');
    assert.equal(await form.getByLabel('Log retention (days)').inputValue(), '14');
    assert.equal(await timezone.inputValue(), initial.timezone);

    await timezone.fill('Invalid/Timezone');
    await form.getByRole('button', { name: 'Save settings' }).click();
    await page.getByRole('alert').filter({ hasText: /timezone/i }).waitFor();
    assert.equal((await api('settings')).result.revision, updated.result.revision);
    await timezone.fill('America/New_York');
    await form.getByLabel('Save Write Mode').uncheck();
    const beforeSave = await putSettings(api, { ...updated.result, maxJobs: 40 });
    await form.getByRole('button', { name: 'Save settings' }).click();
    await form.getByText(/This draft is based on older workspace settings/).waitFor();
    assert.equal(await timezone.inputValue(), 'America/New_York');
    assert.deepEqual((await api('settings')).result, beforeSave.result);
    await form.getByRole('button', { name: 'Discard draft and reload' }).click();
    await page.waitForFunction(() => [...document.querySelectorAll('.settings-preferences input[type=number]')].some(input => input.value === '40'));
    await timezone.fill('America/New_York');
    await form.getByLabel('Save Write Mode').uncheck();
    await form.getByRole('button', { name: 'Save settings' }).click();
    await page.getByText('Settings saved.', { exact: true }).waitFor();
    const { result: saved } = await api('settings');
    assert.deepEqual(saved, { ...beforeSave.result, timezone: 'America/New_York', saveWriteMode: false, revision: beforeSave.result.revision + 1 });
    await page.getByLabel('Table density').selectOption('compact');
    await page.reload();
    assert.equal(await page.getByLabel('Table density').inputValue(), 'compact');
    assert.deepEqual((await api('settings')).result, saved);
  });

test('notification destinations mask provider credentials, confirm removal, and retry older deliveries',
  { skip: !executablePath, timeout: 45_000 }, async t => {
    await bundleWorker();
    const outbound = [];
    const mf = await runtime({ onFetch: async request => {
      outbound.push({ url: new URL(request.url).pathname, payload: await request.json() });
      return new Response(null, { status: 204 });
    } });
    t.after(() => mf.dispose());
    const api = sessionClient(mf);
    assert.equal((await api('login', 'POST', { token: owner })).status, 200);
    assert.equal((await putSettings(api, { ...(await api('settings')).result, allowlist: ['api.telegram.org'] })).status, 200);
    const token = '123456:fixture-telegram-token';
    const chat = '-1001234567890';
    const destination = await api('notifications', 'POST', { name: 'Backup alerts', type: 'telegram', token, chat, topicId: 42 });
    assert.equal(destination.status, 201);
    assert.equal((await api('notifications/defaults', 'PUT', { notificationIds: [destination.result.id], events: ['failure'], threshold: 2 })).status, 200);
    const browser = await chromium.launch({ executablePath });
    t.after(() => browser.close());
    const page = await browser.newPage();
    const fixtureDelivery = number => ({ id: 'fixture-' + number, name: 'Delivery fixture ' + number,
      event: 'failure', tries: 1, finished: Date.now(), error: null });
    let failed = false;
    await page.route(url => url.pathname === '/api/v1/notifications/deliveries', route => {
      const cursor = new URL(route.request().url()).searchParams.get('cursor');
      if (cursor === 'second') {
        if (failed) return route.fulfill({ json: { deliveries: [fixtureDelivery(3)], next: null } });
        failed = true;
        return route.fulfill({ status: 503, json: { message: 'Temporary delivery history failure' } });
      }
      if (cursor === 'first') return route.fulfill({ json: { deliveries: [fixtureDelivery(2)], next: 'second' } });
      return route.fulfill({ json: { deliveries: [fixtureDelivery(1)], next: 'first' } });
    });
    await page.goto((await mf.ready).origin);
    await page.getByLabel('Owner token', { exact: true }).fill(owner);
    await page.getByRole('button', { name: 'Sign in' }).click();
    await page.getByRole('link', { name: 'Settings', exact: true }).click();
    const more = page.getByRole('button', { name: 'Load older deliveries' });
    await more.click();
    await page.getByText(/Delivery fixture 2/).waitFor();
    await more.click();
    const error = page.getByRole('alert').filter({ hasText: 'Temporary delivery history failure' });
    await error.getByRole('button', { name: 'Retry', exact: true }).click();
    await page.getByText(/Delivery fixture 3/).waitFor({ timeout: 3000 });
    await page.getByText(/Delivery fixture 2/).waitFor();

    await page.getByRole('button', { name: 'Edit Backup alerts' }).click();
    const editor = page.getByRole('form', { name: 'Edit notification destination' });
    assert.equal(await editor.getByLabel('Bot token').inputValue(), '');
    assert.equal(await editor.getByLabel('Chat ID').inputValue(), '');
    assert.equal(await editor.getByLabel('Topic ID (optional)').inputValue(), '42');
    await editor.getByLabel('Topic ID (optional)').fill('43');
    await editor.getByRole('button', { name: 'Save destination' }).click();
    await page.getByText('Destination saved.', { exact: true }).waitFor();
    await page.getByRole('button', { name: 'Send test to Backup alerts' }).click();
    await page.getByText('Test notification delivered.', { exact: true }).waitFor();
    assert.deepEqual(outbound, [{ url: '/bot' + token + '/sendMessage', payload: {
      chat_id: chat, text: 'CronCoil test notification', message_thread_id: 43,
    } }]);

    const remove = page.getByRole('button', { name: 'Remove Backup alerts' });
    await remove.click();
    const dialog = page.getByRole('alertdialog');
    await dialog.getByRole('button', { name: 'Cancel' }).click();
    assert.equal((await api('notifications')).result.targets.length, 1);
    await remove.click();
    await dialog.getByRole('button', { name: 'Remove destination' }).click();
    await page.getByText('Destination removed.', { exact: true }).waitFor();
    const { result } = await api('notifications');
    assert.deepEqual(result.targets, []);
    assert.deepEqual(result.defaults.notificationIds, []);
  });

test('settings reports the installed release and distinguishes a stale readiness report from a live check',
  { skip: !executablePath, timeout: 40_000 }, async t => {
    await bundleWorker();
    const mf = await runtime({ bindings: { CRONCOIL_INSTALL_ID: 'fixture-install', CRONCOIL_RELEASE: '0.3.8' } });
    t.after(() => mf.dispose());
    const browser = await chromium.launch({ executablePath });
    t.after(() => browser.close());
    const page = await browser.newPage();
    await page.goto((await mf.ready).origin + '/settings');
    await page.getByLabel('Owner token', { exact: true }).fill(owner);
    await page.getByRole('button', { name: 'Sign in' }).click();
    await page.getByRole('link', { name: 'Settings', exact: true }).click();
    const installation = page.getByRole('region', { name: 'Installation' });
    await installation.getByText('v0.3.8', { exact: true }).waitFor();
    assert.equal(await installation.getByRole('link', { name: 'Release notes' }).getAttribute('href'),
      'https://github.com/0xarchit/CronCoil/releases/tag/v0.3.8');
    const readiness = page.getByRole('region', { name: 'System readiness' });
    const check = readiness.getByRole('button', { name: /readiness check/ });
    await check.click();
    await readiness.getByText('Ready', { exact: true }).waitFor();
    await page.route('**/api/v1/readiness', route => route.fulfill({
      status: 503, json: { message: 'Scheduler is temporarily unavailable' },
    }), { times: 1 });
    await check.click();
    await readiness.getByRole('alert').filter({ hasText: /Scheduler is temporarily unavailable/ }).waitFor({ timeout: 2500 });
    await readiness.getByText(/Showing the last completed check/).waitFor();
    assert.equal(await readiness.getByText('Ready', { exact: true }).count(), 0);
    await readiness.getByRole('button', { name: 'Retry readiness check' }).click();
    await readiness.getByText('Ready', { exact: true }).waitFor();
    assert.equal(await readiness.getByRole('alert').count(), 0);
  });

test('production dashboard schedules an India-time job that executes with the browser closed',
  { skip: !executablePath && 'Set CRONCOIL_CHROME to run the Chromium smoke test', timeout: 90_000 }, async t => {
    await access(executablePath);
    await bundleWorker();
    const calls = [];
    const mf = await runtime({ onFetch: request => {
      calls.push(request.url);
      return Response.json({ ok: true });
    } });
    t.after(() => mf.dispose());
    const start = (await mf.ready).origin;
    let browser = await chromium.launch({ executablePath, headless: true });
    try {
      const context = await browser.newContext({ viewport: { width: 1440, height: 900 }, timezoneId: 'America/New_York', colorScheme: 'light' });
      const page = await context.newPage();
      const errors = [];
      page.on('pageerror', error => errors.push(error.message));
      await page.goto(start);
      await page.getByRole('heading', { name: 'Sign in to CronCoil' }).waitFor();
      assert.match(page.url(), /\/login$/);
      await page.getByLabel('Owner token', { exact: true }).fill(owner);
      await page.getByRole('button', { name: 'Sign in' }).click();
      const workspace = page.locator('.workspace');
      await page.getByRole('button', { name: 'Collapse sidebar' }).click();
      await page.locator('.sidebar').hover();
      await page.waitForFunction(() => {
        const sidebarEnd = document.querySelector('.sidebar').getBoundingClientRect().right;
        const workspaceStart = document.querySelector('.workspace').getBoundingClientRect().left;
        return sidebarEnd >= 210 && Math.abs(sidebarEnd - workspaceStart) < 1;
      });
      await workspace.hover({ position: { x: 350, y: 80 } });
      await page.waitForFunction(() => document.querySelector('.workspace').getBoundingClientRect().left === 64);
      await page.setViewportSize({ width: 390, height: 844 });
      const menu = page.getByRole('button', { name: 'Open navigation' });
      const drawer = page.getByRole('dialog', { name: 'Workspace navigation' });
      await menu.click();
      await drawer.getByRole('button', { name: 'Close navigation' }).focus();
      await page.keyboard.press('Escape');
      await drawer.waitFor({ state: 'hidden' });
      assert.equal(await menu.evaluate(button => button === document.activeElement), true);
      await menu.click();
      await drawer.getByRole('link', { name: 'Status Pages' }).click();
      await drawer.waitFor({ state: 'hidden' });
      await page.getByRole('heading', { name: 'Status Pages', exact: true }).waitFor();
      assert.equal(await page.locator('main').evaluate(main => main === document.activeElement), true);
      assert.equal(await page.evaluate(() => document.documentElement.scrollWidth), 390);
      await page.setViewportSize({ width: 1440, height: 900 });
      await page.getByRole('link', { name: 'Overview', exact: true }).click();
      await page.getByRole('heading', { name: 'Overview', exact: true }).waitFor();
      await page.getByRole('link', { name: 'Settings' }).click();
      assert.equal(await page.getByLabel('Default timezone').inputValue(), 'Asia/Kolkata');
      await page.getByLabel('Approved destination hosts').fill(receiver + '\napi.telegram.org');
      await page.getByRole('checkbox', { name: 'Save Write Mode', exact: false }).uncheck();
      await page.getByRole('button', { name: 'Save settings' }).click();
      await page.getByText('Settings saved.').waitFor();
      const notification = page.getByRole('form', { name: 'New notification destination' });
      await notification.getByLabel('Name', { exact: true }).fill('Telegram alerts');
      await notification.getByLabel('Provider').selectOption('telegram');
      await notification.getByLabel('Bot token').fill('123456:fixture-notification-token');
      await notification.getByLabel('Chat ID').fill('-1001234567890');
      await notification.getByRole('button', { name: 'Save destination' }).click();
      await page.getByRole('button', { name: 'Edit Telegram alerts' }).click();
      const editing = page.getByRole('form', { name: 'Edit notification destination' });
      await editing.getByRole('spinbutton', { name: /Topic ID/ }).fill('42');
      await editing.getByRole('button', { name: 'Save destination' }).click();
      const defaults = page.getByRole('form', { name: 'Default notifications' });
      await defaults.getByText('telegram · Topic 42').waitFor();
      await defaults.getByRole('checkbox', { name: /Telegram alerts/ }).check();
      await defaults.getByRole('button', { name: 'Save notification defaults' }).click();
      await page.getByText('Default notifications saved.', { exact: true }).waitFor();
      await page.getByRole('link', { name: 'Jobs', exact: true }).click();
      await page.getByRole('link', { name: 'New job' }).click();
      await page.getByLabel('Name', { exact: true }).fill('Scheduled from India');
      await page.getByLabel('Request URL').fill('https://' + receiver + '/india');
      await page.getByLabel('Request mode').selectOption('text');
      await page.getByRole('textbox', { name: /Ready text/ }).fill('"ok":true');
      assert.equal(await page.getByLabel('Notification policy').inputValue(), 'default');
      await page.getByText('Default destinations: Telegram alerts.').waitFor();
      await page.getByLabel('Schedule type').selectOption('random');
      assert.equal(await page.getByLabel('Minimum delay (minutes)').inputValue(), '7');
      assert.equal(await page.getByLabel('Maximum delay (minutes)').inputValue(), '10');
      await page.getByLabel('Schedule type').selectOption('once');
      const at = Date.now() + 12_000;
      const kolkata = new Date(at + (5 * 60 + 30) * 60000).toISOString().slice(0, 19);
      await page.getByLabel('Run at (Asia/Kolkata)').fill(kolkata);
      await page.getByRole('button', { name: 'Save job' }).click();
      await page.getByRole('heading', { name: 'Scheduled from India' }).waitFor();
      await page.getByRole('button', { name: 'Preview upcoming runs' }).click();
      await page.locator('#forecast-details time').waitFor();
      assert.ok(Math.abs(Date.parse(await page.locator('#forecast-details time').getAttribute('datetime')) - at) < 1000);
      assert.deepEqual(calls, []);
      const editUrl = page.url() + '/edit';
      const storageState = await context.storageState();
      await browser.close();
      // The one-time run is scheduled 12 s out, so the default 10 s deadline expires first.
      await eventually(() => calls.length === 1, 25_000);
      assert.deepEqual(calls, ['https://' + receiver + '/india']);
      browser = await chromium.launch({ executablePath, headless: true });
      const mobile = await browser.newPage({ storageState, viewport: { width: 390, height: 844 }, colorScheme: 'light' });
      const mobileRequests = [];
      mobile.on('request', request => mobileRequests.push(new URL(request.url()).pathname));
      mobile.on('pageerror', error => errors.push(error.message));
      await mobile.clock.install();
      const navigation = await mobile.goto(start + '/logs');
      assert.equal(navigation.headers()['cache-control'], 'no-store');
      await mobile.getByRole('button', { name: 'Scheduled from India' }).click();
      await mobile.getByText('Scheduling drift', { exact: true }).waitFor();
      await mobile.getByRole('combobox', { name: 'Filter by time' }).selectOption('24h');
      await mobile.getByRole('button', { name: 'Scheduled from India' }).waitFor();
      assert.equal(mobileRequests.includes('/api/v1/session'), false, 'The protected HTML bootstraps the session');
      assert.equal(await mobile.locator('#app').getAttribute('data-csrf'), null);
      assert.equal((await mobile.request.get(start + '/assets/croncoil-mark.svg')).status(), 200);
      assert.equal(await mobile.getByText('Ready', { exact: true }).count(), 1);
      assert.equal(await mobile.getByText('Time to readiness', { exact: true }).count(), 1);
      const logReads = () => mobileRequests.filter(path => path === '/api/v1/logs').length;
      const outcomes = mobile.getByRole('combobox', { name: 'Filter by outcome' });
      const nextLogs = () => mobile.waitForResponse(response => new URL(response.url()).pathname === '/api/v1/logs');
      await Promise.all([nextLogs(), outcomes.selectOption('success')]);
      const filteredReads = logReads();
      await mobile.clock.runFor(31_000);
      assert.equal(logReads(), filteredReads, 'A filtered log view does not repeat a potentially full scan');
      await Promise.all([nextLogs(), mobile.getByRole('button', { name: 'Refresh logs' }).click()]);
      await Promise.all([nextLogs(), outcomes.selectOption('')]);
      const unfilteredReads = logReads();
      await mobile.clock.runFor(31_000);
      assert.equal(logReads(), unfilteredReads, 'Unfiltered logs also stay idle');
      await mobile.getByRole('button', { name: 'Open navigation' }).click();
      await mobile.getByRole('button', { name: 'Dark mode' }).click();
      assert.equal(await mobile.locator('html').getAttribute('data-theme'), 'dark');
      assert.equal(await mobile.evaluate(() => document.documentElement.scrollWidth <= innerWidth), true);
      await mobile.keyboard.press('Escape');
      await mobile.getByRole('dialog').waitFor({ state: 'hidden' });
      assert.equal(await mobile.getByRole('button', { name: 'Open navigation' }).getAttribute('aria-expanded'), 'false');
      assert.equal(await mobile.evaluate(() => document.activeElement?.getAttribute('aria-label')), 'Open navigation');
      await mobile.getByRole('button', { name: 'Open navigation' }).click();
      await mobile.getByRole('link', { name: 'Jobs', exact: true }).click();
      await mobile.getByRole('searchbox', { name: 'Search jobs' }).fill('unmatched fixture');
      await mobile.getByRole('heading', { name: 'No matching jobs' }).waitFor();
      await mobile.getByRole('button', { name: 'Clear filters' }).click();
      const mobileAction = mobile.getByRole('button', { name: 'Run Scheduled from India now' });
      await mobileAction.waitFor();
      const actionBounds = await mobileAction.boundingBox();
      assert.ok(actionBounds && actionBounds.x + actionBounds.width <= 390);
      const jobsRequests = mobileRequests.filter(path => path === '/api/v1/jobs').length;
      await mobile.goBack();
      await mobile.getByRole('heading', { name: 'Logs', exact: true }).waitFor();
      await mobile.goForward();
      await mobileAction.waitFor();
      assert.equal(mobileRequests.filter(path => path === '/api/v1/jobs').length, jobsRequests);
      await mobile.goto(editUrl);
      await mobile.getByRole('navigation', { name: 'Job editor sections' }).getByRole('button', { name: 'Schedule' }).click();
      assert.equal(await mobile.evaluate(() => document.activeElement?.id), 'job-schedule');
      await mobile.getByLabel('Edit request').check();
      assert.equal(await mobile.getByRole('textbox', { name: /Ready text/ }).inputValue(), '');
      await mobile.getByRole('button', { name: 'Show saved text' }).click();
      await mobile.getByText('"ok":true', { exact: true }).waitFor();
      await mobile.getByRole('button', { name: 'Hide saved text' }).click();
      assert.equal(await mobile.getByText('"ok":true', { exact: true }).count(), 0);
      await mobile.getByLabel('Notification policy').selectOption('custom');
      await mobile.getByRole('checkbox', { name: /Telegram alerts/ }).check();
      await mobile.getByRole('button', { name: 'Save job' }).click();
      await mobile.getByText('Custom policy', { exact: true }).waitFor();
      await mobile.goto(start + '/jobs/new');
      await mobile.getByLabel('Name', { exact: true }).fill('Send inventory payload');
      await mobile.getByLabel('Request URL').fill('https://' + receiver + '/inventory');
      assert.equal(await mobile.getByLabel('Body format').count(), 0);
      await mobile.getByLabel('Method', { exact: true }).selectOption('POST');
      await mobile.getByLabel('Body format').selectOption('json');
      const payload = mobile.getByRole('textbox', { name: 'Request body' });
      await payload.fill('{"check":');
      await mobile.getByText('Enter valid JSON.', { exact: true }).waitFor();
      await mobile.getByRole('button', { name: 'Save job' }).click();
      assert.equal(await payload.evaluate(input => input === document.activeElement), true);
      await payload.fill('{"check":"😀"}');
      await mobile.getByText('14 / 24,000 UTF-16 code units', { exact: true }).waitFor();
      await mobile.getByRole('button', { name: 'Save job' }).click();
      await mobile.getByRole('heading', { name: 'Send inventory payload' }).waitFor();
      await mobile.getByRole('link', { name: 'Edit', exact: true }).click();
      await mobile.getByLabel('Edit request').check();
      assert.equal(await mobile.getByLabel('Body format').count(), 0);
      await mobile.getByLabel('Method', { exact: true }).selectOption('HEAD');
      await mobile.getByLabel('Remove any saved request body').check();
      await mobile.getByRole('button', { name: 'Save job' }).click();
      await mobile.getByText('HEAD · https://' + receiver, { exact: true }).waitFor();
      assert.deepEqual(errors, []);
    } finally { await browser.close(); }
  });

test('job timing fields reject out-of-range values before testing or saving', { skip: !executablePath, timeout: 60_000 }, async t => {
  await bundleWorker();
  let outbound = 0;
  const mf = await runtime({ onFetch: () => { outbound++; return new Response(null, { status: 204 }); } });
  t.after(() => mf.dispose());
  const api = sessionClient(mf);
  await api('login', 'POST', { token: owner });
  assert.equal((await putSettings(api, { ...(await api('settings')).result, allowlist: [receiver] })).status, 200);
  const browser = await chromium.launch({ executablePath });
  t.after(() => browser.close());
  const page = await browser.newPage();
  const submissions = [];
  page.on('request', req => {
    if (req.method() === 'POST' && /\/api\/v1\/jobs(?:\/test)?$/.test(req.url())) submissions.push(req.url());
  });
  await page.goto((await mf.ready).origin);
  await page.getByLabel('Owner token', { exact: true }).fill(owner);
  await page.getByRole('button', { name: 'Sign in' }).click();
  await page.getByRole('link', { name: 'New job', exact: true }).click();
  await page.getByLabel('Name', { exact: true }).fill('Bounded request');
  await page.getByLabel('Request URL').fill('https://' + receiver + '/bounded');
  const section = page.getByText('Timeout, retries and assertions', { exact: true });
  await section.click();
  const timeout = page.locator('#request-timeout');
  const retries = page.locator('#request-retries');
  const delay = page.locator('#request-delay');
  const testRequest = page.getByRole('button', { name: 'Test request', exact: true });
  const save = page.getByRole('button', { name: 'Save job', exact: true });
  await timeout.fill('100000000000000');
  await section.click();
  await testRequest.click();
  assert.equal(await timeout.isVisible(), true, 'invalid timing section opens on test');
  assert.equal(await timeout.evaluate(el => el === document.activeElement), true);
  assert.equal(await timeout.getAttribute('aria-invalid'), 'true');
  await timeout.fill('90000');
  await retries.fill('1.5');
  await testRequest.click();
  assert.equal(await retries.getAttribute('aria-invalid'), 'true');
  await retries.fill('3');
  await delay.fill('999');
  await section.click();
  await save.click();
  assert.equal(await delay.isVisible(), true, 'invalid timing section opens on native form validation');
  assert.equal(await delay.getAttribute('aria-invalid'), 'true');
  assert.deepEqual(submissions, []);
  assert.equal(outbound, 0);
  await delay.fill('3600000');
  const completed = page.waitForResponse(response => response.url().endsWith('/api/v1/jobs/test'));
  await testRequest.click();
  assert.equal((await completed).status(), 200);
  assert.equal(outbound, 1);
  await save.click();
  await page.getByRole('heading', { name: 'Bounded request', exact: true }).waitFor();
  const [job] = (await api('jobs')).result;
  const { request } = (await api('jobs/' + job.id)).result;
  assert.deepEqual([request.timeout, request.retries, request.delay], [90000, 3, 3600000]);
  const path = 'jobs/' + job.id;
  const saved = await api(path, 'PUT', { ...job, request: { timeout: 10000 } });
  assert.equal(saved.status, 200);
  const rejected = await api(path, 'PUT', { ...saved.result, request: { timeout: 180001 } });
  assert.equal(rejected.status, 400);
  assert.match(rejected.result.message, /timeout/i);
  const current = (await api(path)).result;
  assert.equal(current.request.timeout, 10000, 'a rejected edit preserves the saved timeout');
  assert.equal(current.revision, saved.result.revision);
});

test('request mode defaults, destination confirmation, and stale cached editors behave safely', { skip: !executablePath, timeout: 60_000 }, async t => {
  await bundleWorker();
  const other = 'other.example.com';
  const nextHost = 'next.example.com';
  const relay = 'relay.example.com';
  const mf = await runtime({ onFetch: () => new Response(null, { status: 204 }),
    bindings: { CRONCOIL_PROXY_RELAY_URL: `https://${relay}/forward`, CRONCOIL_PROXY_RELAY_TOKEN: 'fixture-token' } });
  t.after(() => mf.dispose());
  const api = sessionClient(mf);
  await api('login', 'POST', { token: owner });
  assert.equal((await putSettings(api, { ...(await api('settings')).result, allowlist: [receiver, other, relay] })).status, 200);
  const editable = job => ({
    name: job.name, description: job.description, tags: job.tags, enabled: job.enabled,
    schedule: job.schedule, missed: job.missed, notificationMode: job.notificationMode,
    notificationIds: job.notificationIds, events: job.events, threshold: job.threshold, revision: job.revision,
  });
  const create = async (name, request = {}, enabled = false) => {
    const response = await api('jobs', 'POST', {
      name, enabled, schedule: { timezone: 'UTC', kind: { type: 'interval', minutes: 5 } },
      request: { url: 'https://' + receiver + '/' + name.toLowerCase().replaceAll(' ', '-'), ...request },
    });
    assert.equal(response.status, 201, JSON.stringify(response.result));
    return response.result;
  };
  const cleanJob = await create('Clean cache');
  const dirtyJob = await create('Dirty cache');
  const browser = await chromium.launch({ executablePath, headless: true });
  t.after(() => browser.close());
  const page = await browser.newPage({ viewport: { width: 1440, height: 900 }, reducedMotion: 'reduce' });
  const errors = [];
  page.on('pageerror', error => errors.push(error.message));
  const origin = (await mf.ready).origin;
  async function openTimings() {
    const summary = page.getByText(/^(Timeout, retries and assertions|Timeout and cold-start retries)$/);
    const details = summary.locator('xpath=..');
    if (await details.getAttribute('open') === null) await summary.click();
  }
  await page.goto(origin + '/login');
  await page.getByLabel('Owner token', { exact: true }).fill(owner);
  await page.getByRole('button', { name: 'Sign in' }).click();

  await page.getByRole('link', { name: 'New job', exact: true }).click();
  await page.getByLabel('Name', { exact: true }).fill('Mode check');
  await page.getByLabel('Request URL').fill('https://' + receiver + '/mode-check');
  await page.getByLabel('Method', { exact: true }).selectOption('POST');
  assert.equal(await page.getByLabel('Retry count').inputValue(), '0');
  await page.getByLabel('Request mode').selectOption('text');
  assert.equal(await page.getByLabel('Retry count').inputValue(), '3');
  await page.getByLabel('Request mode').selectOption('');
  assert.equal(await page.getByLabel('Retry count').inputValue(), '0');
  assert.equal(await page.getByLabel('Method', { exact: true }).inputValue(), 'POST');
  await openTimings();
  await page.getByLabel('Retry count').fill('2');
  await page.getByLabel('Request mode').selectOption('text');
  assert.equal(await page.getByLabel('Retry count').inputValue(), '3');
  await page.getByLabel('Retry count').fill('1');
  await page.getByLabel('Request mode').selectOption('');
  assert.equal(await page.getByLabel('Retry count').inputValue(), '2');
  await openTimings();
  await page.getByLabel('Retry count').fill('0');
  const retryWrites = page.getByRole('checkbox', { name: 'Retry write requests on transient failures' });
  assert.equal(await retryWrites.isChecked(), false);
  await page.getByRole('button', { name: 'Save job' }).click();
  await page.getByRole('heading', { name: 'Mode check', exact: true }).waitFor();
  const modeJob = (await api('jobs')).result.find(job => job.name === 'Mode check');
  const modeDetail = (await api('jobs/' + modeJob.id)).result;
  assert.equal(modeDetail.request.method, 'POST');
  assert.equal(modeDetail.request.retries, 0);
  assert.equal(modeDetail.request.retryWrites, false);

  await page.goto(origin + '/jobs/' + cleanJob.id);
  await page.getByRole('heading', { name: 'Clean cache', exact: true }).waitFor();
  const updatedClean = (await api('jobs/' + cleanJob.id, 'PUT', {
    ...editable((await api('jobs/' + cleanJob.id)).result), description: 'Remote clean description',
  }));
  assert.equal(updatedClean.status, 200, JSON.stringify(updatedClean.result));
  let releaseClean;
  const cleanGate = new Promise(done => { releaseClean = done; });
  const cleanPattern = '**/api/v1/jobs/' + cleanJob.id;
  await page.route(cleanPattern, async route => {
    if (route.request().method() === 'GET') await cleanGate;
    await route.continue();
  });
  await page.getByRole('link', { name: 'Edit', exact: true }).click();
  const cleanResponse = page.waitForResponse(response => response.request().method() === 'GET' &&
    new URL(response.url()).pathname === '/api/v1/jobs/' + cleanJob.id);
  releaseClean();
  await cleanResponse;
  const cleanDescription = page.getByLabel('Description', { exact: true });
  await eventually(async () => await cleanDescription.inputValue() === 'Remote clean description');
  await page.unroute(cleanPattern);
  await page.getByLabel('Name', { exact: true }).fill('Clean saved');
  await page.getByRole('button', { name: 'Save job' }).click();
  await page.getByRole('heading', { name: 'Clean saved', exact: true }).waitFor();
  assert.equal((await api('jobs/' + cleanJob.id)).result.name, 'Clean saved');

  await page.goto(origin + '/jobs/' + dirtyJob.id + '/edit');
  const nameField = page.getByLabel('Name', { exact: true });
  await nameField.waitFor();
  assert.equal(await nameField.inputValue(), 'Dirty cache');
  const updatedDirty = await api('jobs/' + dirtyJob.id, 'PUT', {
    ...editable((await api('jobs/' + dirtyJob.id)).result), description: 'Remote dirty description',
  });
  assert.equal(updatedDirty.status, 200, JSON.stringify(updatedDirty.result));
  await page.getByRole('link', { name: 'Jobs', exact: true }).click();
  await page.getByRole('heading', { name: 'Jobs', exact: true }).waitFor();
  await page.goBack();
  await page.getByRole('heading', { name: 'Edit job', exact: true }).waitFor();
  await nameField.waitFor();
  assert.equal(await nameField.inputValue(), 'Dirty cache', 'The cached editor keeps its original draft');
  await nameField.fill('Local stale edit');
  await page.getByRole('button', { name: 'Save job' }).click();
  await page.getByRole('alert').filter({ hasText: 'Job changed. Reload before saving.' }).waitFor();
  const afterConflict = (await api('jobs/' + dirtyJob.id)).result;
  assert.equal(afterConflict.description, 'Remote dirty description');
  assert.equal(afterConflict.name, 'Dirty cache');

  const secretJob = await create('Destination change', {
    method: 'POST', auth: { type: 'bearer', token: 'synthetic-browser-secret' },
    headers: [['x-api-key', 'synthetic-browser-header']], body: { type: 'json', value: '{"check":true}' }, proxy: 'office',
  });
  await page.goto(origin + '/jobs/' + secretJob.id + '/edit');
  await page.getByLabel('Edit request', { exact: true }).check();
  await page.getByLabel('Request URL').fill('https://' + other + '/moved');
  const carry = page.getByRole('checkbox', { name: 'Keep saved request details for the new destination' });
  await carry.waitFor();
  assert.equal(await carry.isChecked(), false);
  await page.getByRole('button', { name: 'Save job' }).click();
  await page.getByText(other, { exact: false }).first().waitFor();
  const moved = (await api('jobs/' + secretJob.id)).result;
  assert.equal(moved.request.origin, 'https://' + other);
  assert.equal(moved.request.hasAuth, false, 'Hidden saved request fields are dropped without confirmation');

  const keptJob = await create('Confirmed change', {
    method: 'POST', auth: { type: 'bearer', token: 'synthetic-browser-secret' }, proxy: 'office',
  });
  await page.goto(origin + '/jobs/' + keptJob.id + '/edit');
  await page.getByLabel('Edit request', { exact: true }).check();
  await page.getByLabel('Request URL').fill('https://' + other + '/kept');
  await carry.check();
  await page.getByLabel('Request URL').fill('https://' + other + '/new-path');
  assert.equal(await carry.isChecked(), true, 'Path-only changes keep confirmation');
  await page.getByLabel('Request URL').fill('https://' + nextHost + '/kept');
  await page.getByRole('button', { name: 'Approve ' + nextHost, exact: true }).click();
  await page.getByText(`${nextHost} is approved.`, { exact: true }).waitFor();
  assert.ok((await api('settings')).result.allowlist.some(host => host === nextHost));
  const consentForDifferentHost = await carry.isChecked();
  await carry.check();
  await page.getByRole('button', { name: 'Save job' }).click();
  await eventually(async () => (await api('jobs/' + keptJob.id)).result.request.origin === 'https://' + nextHost);
  const kept = (await api('jobs/' + keptJob.id)).result.request;
  assert.equal(kept.hasAuth, true, 'Confirmed destination changes keep saved fields');
  assert.equal(kept.proxy, 'office');
  assert.deepEqual({ inheritedProxy: moved.request.proxy ?? null, consentForDifferentHost },
    { inheritedProxy: null, consentForDifferentHost: false });
  assert.deepEqual(errors, []);
});

test('status page edits omit incident history and incident forms accept second-precision times',
  { skip: !executablePath, timeout: 60_000 }, async t => {
    await bundleWorker();
    const persist = await mkdtemp(resolve('.wrangler', 'status-editor-'));
    let mf = await runtime({ persist, onFetch: () => new Response(null, { status: 204 }) });
    t.after(() => mf?.dispose());
    let api = sessionClient(mf);
    await api('login', 'POST', { token: owner });
    assert.equal((await putSettings(api, { ...(await api('settings')).result, allowlist: [receiver] })).status, 200);
    const { result: job } = await api('jobs', 'POST', {
      name: 'Status editor source', schedule: { timezone: 'UTC', kind: { type: 'interval', minutes: 5 } },
      request: { url: 'https://' + receiver + '/editor' },
    });
    const { result: managed } = await api('status-pages', 'POST', {
      title: 'Long history', slug: 'long-history', published: true,
      components: [{ sourceType: 'job', sourceId: job.id, label: 'Public editor source' }],
    });
    await mf.dispose();
    mf = undefined;
    const db = await openDatabase(persist);
    const now = Date.now();
    try {
      const insert = db.prepare('INSERT INTO status_incidents (id, page_id, started, resolved, config) VALUES (?, ?, ?, NULL, ?)');
      db.exec('BEGIN');
      for (let index = 0; index < 60; index++) {
        const id = crypto.randomUUID();
        const started = now - index * 1_000;
        insert.run(id, managed.id, started, JSON.stringify({
          id, title: 'Long history incident ' + index, description: 'Detail '.repeat(250),
          severity: 'minor', state: 'investigating', componentIds: [managed.components[0].id],
          startedAt: started, resolvedAt: null, revision: 1, updates: [],
        }));
      }
      db.exec('COMMIT');
    } finally { db.close(); }
    mf = await runtime({ persist, onFetch: () => new Response(null, { status: 204 }) });
    const browser = await chromium.launch({ executablePath, headless: true });
    t.after(() => browser.close());
    const page = await browser.newPage({ viewport: { width: 1280, height: 860 } });
    const writes = [];
    page.on('request', request => {
      const url = new URL(request.url());
      if (request.method() === 'PUT' && url.pathname === '/api/v1/status-pages/' + managed.id) writes.push(request.postDataJSON());
    });
    await page.goto((await mf.ready).origin);
    await page.getByLabel('Owner token', { exact: true }).fill(owner);
    await page.getByRole('button', { name: 'Sign in' }).click();
    await page.getByRole('link', { name: 'Status Pages', exact: true }).click();
    await page.getByRole('link', { name: 'Long history', exact: true }).click();
    await page.getByRole('heading', { name: 'Long history', exact: true }).waitFor();
    await page.getByRole('button', { name: 'Unpublish', exact: true }).click();
    await page.locator('.confirmation-submit').click();
    await page.getByText('Page unpublished.').waitFor();
    assert.equal(writes.length, 1);
    assert.equal(writes[0].published, false);
    assert.equal('incidents' in writes[0], false);
    assert.equal('componentHealth' in writes[0], false);
    assert.equal('incidentNext' in writes[0], false);
    assert.ok(Array.isArray(writes[0].components));
    await page.getByRole('button', { name: 'Publish', exact: true }).click();
    await page.getByText('Page published.').waitFor();
    await page.clock.install({ time: new Date('2026-12-20T10:20:30.000Z') });
    await page.getByRole('button', { name: 'Add incident' }).click();
    const started = page.getByLabel(/^Started/);
    assert.equal(await started.getAttribute('step'), '1');
    assert.equal(await started.evaluate(input => input.validity.valid), true);
    await page.getByRole('button', { name: 'Cancel', exact: true }).click();
    await page.getByRole('button', { name: 'Add component' }).click();
    const form = page.getByRole('form', { name: 'Component settings' });
    await form.getByRole('combobox', { name: 'Source', exact: true }).selectOption('job:' + job.id);
    assert.equal(await form.getByLabel('Public display name').inputValue(), '');
    await form.getByRole('button', { name: 'Cancel' }).click();
  });

test('maintenance uses workspace time and updates window status without a network refresh',
  { skip: !executablePath, timeout: 45_000 }, async t => {
    await bundleWorker();
    const mf = await runtime();
    t.after(() => mf.dispose());
    const api = sessionClient(mf);
    assert.equal((await api('login', 'POST', { token: owner })).status, 200);
    assert.equal((await putSettings(api, { ...(await api('settings')).result, timezone: 'Asia/Kolkata' })).status, 200);
    const heartbeat = await api('heartbeats', 'POST', { name: 'Backup heartbeat', interval: 15, grace: 3 });
    assert.equal(heartbeat.status, 201);
    const browser = await chromium.launch({ executablePath });
    t.after(() => browser.close());
    const page = await browser.newPage();
    let monitoringReads = 0;
    page.on('request', request => {
      if (request.method() === 'GET' && new URL(request.url()).pathname === '/api/v1/monitoring') monitoringReads++;
    });
    await page.clock.install();
    await page.goto((await mf.ready).origin);
    await page.getByLabel('Owner token', { exact: true }).fill(owner);
    await page.getByRole('button', { name: 'Sign in' }).click();
    await page.getByRole('link', { name: 'Operations', exact: true }).click();
    await page.getByText('Schedule maintenance', { exact: true }).click();
    const form = page.getByRole('form', { name: 'Schedule maintenance' });
    const start = Math.ceil(Date.now() / 60_000) * 60_000 + 120_000;
    const end = start + 180_000;
    const kolkata = instant => new Date(instant + 330 * 60_000).toISOString().slice(0, 16);
    await form.getByLabel('Window name').fill('Backup rollout');
    await form.getByLabel('Starts (Asia/Kolkata)').fill(kolkata(start));
    await form.getByLabel('Ends (Asia/Kolkata)').fill(kolkata(start));
    await form.getByLabel('Backup heartbeat').check();
    await form.getByRole('button', { name: 'Save window' }).click();
    await page.getByRole('alert').filter({ hasText: 'End must be after the start and in the future' }).waitFor();
    assert.equal(await form.getByLabel('Window name').inputValue(), 'Backup rollout');
    await form.getByLabel('Ends (Asia/Kolkata)').fill(kolkata(end));
    await form.getByRole('button', { name: 'Save window' }).click();
    const row = page.getByRole('listitem').filter({ hasText: 'Backup rollout' });
    await row.getByText('Scheduled', { exact: true }).waitFor();
    await row.getByText('Backup heartbeat', { exact: true }).waitFor();
    const { result } = await api('monitoring');
    const window = result.maintenance.find(item => item.name === 'Backup rollout');
    assert.deepEqual({ starts: window.starts, ends: window.ends, subjects: window.subjects },
      { starts: start, ends: end, subjects: [heartbeat.result.monitor.id] });
    const readsBeforeBoundaries = monitoringReads;
    await page.clock.fastForward(start - Date.now() + 2500);
    await row.getByText('Active', { exact: true }).waitFor({ timeout: 3000 });
    await page.clock.fastForward(end - start);
    await row.getByText('Ended', { exact: true }).waitFor();
    assert.equal(await row.getByRole('button', { name: 'Cancel window' }).count(), 0);
    assert.equal(monitoringReads, readsBeforeBoundaries);
  });

test('Operations retries the same incident page and acknowledges older incidents in place',
  { skip: !executablePath, timeout: 45_000 }, async t => {
    await bundleWorker();
    const persist = await mkdtemp(resolve('.wrangler', 'operations-browser-'));
    let mf = await runtime({ persist });
    t.after(() => mf?.dispose());
    const setup = sessionClient(mf);
    assert.equal((await setup('login', 'POST', { token: owner })).status, 200);
    await mf.dispose();
    mf = undefined;
    const db = await openDatabase(persist);
    const now = Date.now();
    try {
      const insert = db.prepare('INSERT INTO incidents (id, subject, name, opened, resolved, reason) VALUES (?, ?, ?, ?, ?, ?)');
      for (let i = 0; i < 51; i++) insert.run(crypto.randomUUID(), crypto.randomUUID(), 'Private incident ' + i, now - 60_000 + i, null, null);
      insert.run(crypto.randomUUID(), crypto.randomUUID(), 'Superseded fixture', now - 60_000, now - 1000, 'Superseded by a new job configuration');
    } finally { db.close(); }
    mf = await runtime({ persist });
    const browser = await chromium.launch({ executablePath });
    t.after(() => browser.close());
    const page = await browser.newPage({ viewport: { width: 1440, height: 900 } });
    await page.goto((await mf.ready).origin + '/operations');
    await page.getByLabel('Owner token', { exact: true }).fill(owner);
    await page.getByRole('button', { name: 'Sign in' }).click();
    await page.getByRole('link', { name: 'Operations', exact: true }).click();
    await page.setViewportSize({ width: 390, height: 844 });
    const older = page.getByRole('button', { name: 'Load older open incidents' });
    await older.waitFor();
    const isOlder = url => url.pathname === '/api/v1/incidents' && url.searchParams.has('cursor');
    await page.route(isOlder, route => route.fulfill({
      status: 503, json: { message: 'Temporary incident history failure' },
    }), { times: 1 });
    await older.click();
    await page.getByRole('alert').filter({ hasText: 'Temporary incident history failure' }).waitFor();
    await page.getByText('Private incident 50', { exact: true }).waitFor();
    await page.getByRole('button', { name: 'Retry history' }).click();
    const oldest = page.getByRole('listitem').filter({ has: page.getByText('Private incident 0', { exact: true }) });
    await oldest.waitFor({ timeout: 3000 });
    await oldest.getByRole('button', { name: 'Acknowledge' }).click();
    await oldest.getByText(/^Acknowledged /).waitFor();
    await page.getByText('Incident acknowledged.', { exact: true }).waitFor();
    assert.equal(await oldest.getByRole('button', { name: 'Acknowledge' }).count(), 0);
    assert.equal(await older.count(), 0);
    await page.getByRole('button', { name: 'Resolved (1)' }).click();
    await page.getByText('Superseded by a new job configuration', { exact: true }).waitFor();
    assert.equal(await page.evaluate(() => document.documentElement.scrollWidth), 390);
  });

test('monitoring editor and operations surface thresholds, heartbeat events, and transition history',
  { skip: !executablePath, timeout: 60_000 }, async t => {
    await bundleWorker();
    const mf = await runtime({ onFetch: request => {
      if (new URL(request.url).pathname === '/notify') return new Response(null, { status: 204 });
      return new Response(null, { status: 503 });
    } });
    t.after(() => mf.dispose());
    const api = sessionClient(mf);
    assert.equal((await api('login', 'POST', { token: owner })).status, 200);
    const { result: prefs } = await api('settings');
    assert.equal((await putSettings(api, { ...prefs, allowlist: [receiver] })).status, 200);
    const destination = await api('notifications', 'POST', {
      type: 'webhook', name: 'UI alerts', url: 'https://' + receiver + '/notify',
    });
    assert.equal(destination.status, 201);
    const jobResponse = await api('jobs', 'POST', {
      name: 'UI monitor job', enabled: false,
      schedule: { timezone: 'UTC', kind: { type: 'interval', minutes: 60 } },
      request: { url: 'https://' + receiver + '/job' },
      monitor: { enabled: true, failureThreshold: 1, recoveryThreshold: 2 },
    });
    assert.equal(jobResponse.status, 201);
    const job = jobResponse.result;
    assert.equal((await api('jobs/' + job.id + '/run', 'POST')).status, 202);
    await eventually(async () => (await api('jobs/' + job.id)).result.failures === 1 &&
      (await api('incidents?state=open')).result.counts.open === 1, 5000);
    const heartbeatResponse = await api('heartbeats', 'POST', {
      name: 'UI heartbeat', interval: 5, grace: 1, notificationMode: 'custom',
      notificationIds: [destination.result.id], notificationEvents: ['failure'],
    });
    assert.equal(heartbeatResponse.status, 201);
    const heartbeat = heartbeatResponse.result.monitor;
    const browser = await chromium.launch({ executablePath, headless: true });
    t.after(() => browser.close());
    const page = await browser.newPage({ viewport: { width: 1440, height: 900 }, reducedMotion: 'reduce' });
    const errors = [];
    page.on('pageerror', error => errors.push(error.message));
    const origin = (await mf.ready).origin;
    await page.goto(origin);
    await page.getByLabel('Owner token', { exact: true }).fill(owner);
    await page.getByRole('button', { name: 'Sign in' }).click();
    await page.getByRole('link', { name: 'Jobs', exact: true }).waitFor();
    await page.goto(origin + '/jobs/' + job.id + '/edit');
    await page.getByRole('navigation', { name: 'Job editor sections' }).getByRole('button', { name: 'Monitoring' }).click();
    const monitorEnabled = page.getByRole('checkbox', { name: 'Open private incidents and track monitor thresholds' });
    assert.equal(await monitorEnabled.isChecked(), true);
    assert.equal(await page.getByLabel('Failure threshold').inputValue(), '1');
    assert.equal(await page.getByLabel('Recovery threshold').inputValue(), '2');
    await page.getByText(/Scheduled and manual runs both count toward these thresholds/).waitFor();
    await monitorEnabled.uncheck();
    assert.equal(await page.getByLabel('Failure threshold').isDisabled(), true);
    assert.equal(await page.getByLabel('Recovery threshold').isDisabled(), true);
    assert.equal(await page.getByText(/Scheduled and manual runs both count toward these thresholds/).count(), 0);
    await monitorEnabled.check();
    await page.getByLabel('Recovery threshold').fill('3');
    await page.getByRole('button', { name: 'Save job' }).click();
    await page.getByRole('heading', { name: 'UI monitor job', exact: true }).waitFor();
    assert.equal((await api('jobs/' + job.id)).result.monitor.recoveryThreshold, 3);
    await page.getByRole('link', { name: 'Operations', exact: true }).click();
    await page.getByRole('heading', { name: 'Incidents', exact: true }).waitFor();
    await page.getByText(/Incident after 1 failure · resolves after 3 successes · explicit/).waitFor();
    await page.getByText(/UI monitor job failed/).waitFor();
    assert.equal(await page.getByRole('button', { name: 'Open (1)' }).getAttribute('aria-pressed'), 'true');
    await page.getByRole('button', { name: 'Resolved (0)' }).click();
    await page.getByText('No resolved incidents recorded.').waitFor();
    await page.getByRole('button', { name: 'Open (1)' }).click();
    await page.getByRole('button', { name: 'Acknowledge' }).click();
    await page.getByText('Incident acknowledged.').waitFor();
    await page.goto(origin + '/heartbeats/' + heartbeat.id + '/edit');
    const heartbeatForm = page.getByRole('form', { name: 'Heartbeat monitor settings' });
    await heartbeatForm.getByRole('checkbox', { name: 'Failure', exact: true }).waitFor();
    assert.equal(await heartbeatForm.getByRole('checkbox', { name: 'Failure', exact: true }).isChecked(), true);
    assert.equal(await heartbeatForm.getByRole('checkbox', { name: 'Recovery', exact: true }).isChecked(), false);
    await heartbeatForm.getByRole('checkbox', { name: 'Recovery', exact: true }).check();
    await heartbeatForm.getByRole('button', { name: 'Save monitor' }).click();
    await page.getByRole('heading', { name: 'UI heartbeat', exact: true }).waitFor();
    assert.deepEqual((await api('heartbeats/' + heartbeat.id)).result.monitor.notificationEvents.sort(),
      ['failure', 'recovery']);
    assert.deepEqual(errors, []);
  });
