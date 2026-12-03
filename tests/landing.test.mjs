import assert from 'node:assert/strict';
import { mkdtemp, readFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { once } from 'node:events';
import { test } from 'node:test';
import { parseEnv } from 'node:util';
import { chromium } from 'playwright-core';
import { normalizeRepository } from '../site/setup.mjs';
import { buildSite } from '../scripts/build-site.mjs';
import { createSiteServer } from '../scripts/serve-site.mjs';

const source = 'https://github.com/example/croncoil';

test('local development example lists every required Worker secret with a blank value', async () => {
  const [example, config] = await Promise.all([
    readFile(new URL('../.dev.vars.example', import.meta.url), 'utf8'),
    readFile(new URL('../wrangler.jsonc', import.meta.url), 'utf8'),
  ]);
  const names = JSON.parse(config).secrets.required;
  assert.deepEqual({ ...parseEnv(example) }, Object.fromEntries(names.map(name => [name, ''])));
});

test('Pages source link accepts only GitHub repository roots', () => {
  assert.equal(normalizeRepository(source + '.git/'), source);
  for (const invalid of [
    'http://github.com/example/croncoil', source + '/issues', source + '?token=fixture',
    source + '#fragment', 'https://github.com.example.org/example/croncoil',
    'https://owner:pass@github.com/example/croncoil',
  ]) assert.equal(normalizeRepository(invalid), null);
});

test('staged Pages landing copies the CLI deploy command and preserves the run animation',
  { skip: !process.env.CRONCOIL_CHROME && 'Set CRONCOIL_CHROME to run the landing browser test', timeout: 20000 }, async t => {
    const staging = join(await mkdtemp(join(tmpdir(), 'croncoil-pages-test-')), 'site');
    await buildSite(staging, source);
    const server = createSiteServer(staging);
    server.listen(0, '127.0.0.1');
    await once(server, 'listening');
    t.after(() => server.close());
    const url = 'http://127.0.0.1:' + server.address().port;
    const browser = await chromium.launch({ executablePath: process.env.CRONCOIL_CHROME, headless: true });
    t.after(() => browser.close());
    const page = await browser.newPage({ viewport: { width: 390, height: 844 }, reducedMotion: 'reduce',
      permissions: ['clipboard-read', 'clipboard-write'] });
    const requests = [];
    const errors = [];
    page.on('request', request => requests.push(request.url()));
    page.on('pageerror', error => errors.push(error.message));
    await page.goto(url);
    assert.equal(await page.locator('#deploy-command').textContent(), 'npx croncoil@latest deploy');
    assert.equal(await page.getByRole('link', { name: 'View source' }).getAttribute('href'), source);
    assert.equal(await page.locator('a[href*="deploy.workers.cloudflare.com"]').count(), 0);
    await page.getByRole('button', { name: 'Copy command' }).click();
    await page.getByText('Command copied.').waitFor();
    assert.equal(await page.evaluate(() => navigator.clipboard.readText()), 'npx croncoil@latest deploy');
    assert.ok(requests.every(request => new URL(request).origin === url));
    assert.deepEqual(errors, []);
    assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), true);
    assert.equal(await page.locator('#motion-toggle').count(), 0);
    assert.equal(await page.locator('.second-hand').evaluate(el => getComputedStyle(el).animationName), 'none');

    const motion = await browser.newPage({ viewport: { width: 1440, height: 900 }, reducedMotion: 'no-preference' });
    await motion.goto(url);
    await motion.waitForFunction(() => {
      const style = getComputedStyle(document.querySelector('.second-hand'));
      return style.animationPlayState === 'running' && style.animationIterationCount === 'infinite';
    });
    assert.equal(await motion.locator('#motion-toggle').count(), 0);
    const centerChapter = async index => {
      await motion.locator('.chapters li').nth(index).evaluate(chapter => {
        chapter.scrollIntoView({ block: 'center', behavior: 'instant' });
      });
      await motion.locator('.trace-panel[data-stage="' + index + '"]').waitFor();
    };
    await centerChapter(1);
    const alarmPosition = await motion.locator('#run-job').getAttribute('transform');
    const alarmTrail = Number(await motion.locator('#run-trail').getAttribute('stroke-dashoffset'));
    await motion.waitForFunction(() => {
      const packet = getComputedStyle(document.querySelector('.packet'));
      const hand = getComputedStyle(document.querySelector('.second-hand'));
      return packet.animationPlayState === 'running' && hand.animationPlayState === 'paused';
    });
    await centerChapter(3);
    const recordPosition = await motion.locator('#run-job').getAttribute('transform');
    assert.notEqual(recordPosition, alarmPosition);
    assert.ok(Number(await motion.locator('#run-trail').getAttribute('stroke-dashoffset')) < alarmTrail);
    await centerChapter(1);
    assert.ok(Number(await motion.locator('#run-trail').getAttribute('stroke-dashoffset')) > .5);
    await motion.setViewportSize({ width: 390, height: 844 });
    await centerChapter(2);
    assert.match(await motion.locator('#trace-caption').textContent(), /Verify/);
    assert.equal(await motion.evaluate(() => document.documentElement.scrollWidth <= innerWidth), true);
  });
