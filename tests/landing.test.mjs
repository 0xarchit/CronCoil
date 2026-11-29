import assert from 'node:assert/strict';
import { mkdtemp, readFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { once } from 'node:events';
import { test } from 'node:test';
import { parseEnv } from 'node:util';
import { chromium } from 'playwright-core';
import { cloudflareDeployUrl, dotenv, generateSecrets, normalizeRepository } from '../site/setup.mjs';
import { buildSite } from '../scripts/build-site.mjs';
import { createSiteServer } from '../scripts/serve-site.mjs';

const source = 'https://github.com/example/croncoil';

test('Cloudflare deploy template declares every required secret with a blank value', async () => {
  const [example, config] = await Promise.all([
    readFile(new URL('../.dev.vars.example', import.meta.url), 'utf8'),
    readFile(new URL('../wrangler.jsonc', import.meta.url), 'utf8'),
  ]);
  const names = JSON.parse(config).secrets.required;
  assert.deepEqual({ ...parseEnv(example) }, Object.fromEntries(names.map(name => [name, ''])));
});

test('deploy setup accepts repository roots and builds a link containing only the repository', () => {
  assert.equal(normalizeRepository(source + '.git/'), source);
  for (const invalid of [
    'http://github.com/example/croncoil', source + '/issues', source + '?token=fixture',
    source + '#fragment', 'https://github.com.example.org/example/croncoil',
    'https://owner:pass@github.com/example/croncoil',
  ]) assert.equal(cloudflareDeployUrl(invalid), null);
  const link = new URL(cloudflareDeployUrl(source));
  assert.equal(link.origin, 'https://deploy.workers.cloudflare.com');
  assert.deepEqual([...link.searchParams], [['url', source]]);
});

test('deploy setup generates independent 256-bit values in the accepted env formats', () => {
  const secrets = generateSecrets();
  assert.ok(/^[\w-]{43}$/.test(secrets.CRONCOIL_OWNER_TOKEN));
  assert.ok(/^[a-z\d+/]{43}=$/i.test(secrets.CRONCOIL_ENCRYPTION_KEY));
  const owner = Buffer.from(secrets.CRONCOIL_OWNER_TOKEN, 'base64url');
  const encryption = Buffer.from(secrets.CRONCOIL_ENCRYPTION_KEY, 'base64');
  assert.equal(owner.length, 32);
  assert.equal(encryption.length, 32);
  assert.ok(!owner.equals(encryption));
  assert.ok(/^CRONCOIL_OWNER_TOKEN=.+\nCRONCOIL_ENCRYPTION_KEY=.+\n$/.test(dotenv(secrets)));
});

test('the optional update link only appears with a valid maintainer App slug', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'croncoil-pages-updates-'));
  const plain = join(directory, 'plain');
  const enabled = join(directory, 'enabled');
  await buildSite(plain, source);
  await buildSite(enabled, source, { updateAppSlug: 'croncoil-updates' });
  assert.match(await readFile(join(plain, 'index.html'), 'utf8'), /data-updates hidden/);
  const html = await readFile(join(enabled, 'index.html'), 'utf8');
  assert.doesNotMatch(html, /data-updates hidden/);
  assert.match(html, /href="https:\/\/github\.com\/apps\/croncoil-updates\/installations\/new"/);
  await assert.rejects(buildSite(join(directory, 'invalid'), source, { updateAppSlug: '../elsewhere' }), /Invalid GitHub App slug/);
});

test('staged Pages landing renders, generates masked secrets, and keeps them out of requests',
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
    const page = await browser.newPage({ viewport: { width: 390, height: 844 }, reducedMotion: 'reduce' });
    const requests = [];
    const errors = [];
    page.on('request', request => requests.push(request.url()));
    page.on('pageerror', error => errors.push(error.message));
    await page.goto(url);
    await page.getByRole('button', { name: 'Generate secrets' }).click();
    assert.ok(/^[\w-]{43}$/.test(await page.locator('#owner').inputValue()));
    assert.equal(await page.locator('#owner').getAttribute('type'), 'password');
    assert.equal(await page.locator('#source').isVisible(), false);
    assert.equal(await page.getByRole('link', { name: 'Deploy to Cloudflare' }).getAttribute('href'), cloudflareDeployUrl(source));
    await page.getByRole('button', { name: 'Show values' }).click();
    assert.equal(await page.locator('#encryption').getAttribute('type'), 'text');
    await page.getByRole('button', { name: 'Hide values' }).click();
    assert.equal(await page.locator('#encryption').getAttribute('type'), 'password');
    const download = page.waitForEvent('download');
    await page.getByRole('button', { name: 'Download .env' }).click();
    assert.equal((await download).suggestedFilename(), 'croncoil.env');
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
