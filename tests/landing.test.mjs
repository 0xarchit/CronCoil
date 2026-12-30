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

test('landing loader hands off to one fixed WebGL scene that persists while scrolling',
  { skip: !process.env.CRONCOIL_CHROME && 'Set CRONCOIL_CHROME to run the WebGL browser test', timeout: 30000 }, async t => {
    const staging = join(await mkdtemp(join(tmpdir(), 'croncoil-loader-test-')), 'site');
    await buildSite(staging, source);
    const server = createSiteServer(staging);
    server.listen(0, '127.0.0.1');
    await once(server, 'listening');
    t.after(() => server.close());
    const url = 'http://127.0.0.1:' + server.address().port;
    const browser = await chromium.launch({
      executablePath: process.env.CRONCOIL_CHROME,
      args: ['--use-angle=swiftshader', '--enable-unsafe-swiftshader'],
    });
    t.after(() => browser.close());

    const page = await browser.newPage({ viewport: { width: 1280, height: 800 }, deviceScaleFactor: 2 });
    page.setDefaultTimeout(8000);
    const shaderErrors = [];
    page.on('console', message => {
      if (message.type() === 'error' && message.text().includes('WebGLProgram')) shaderErrors.push(message.text());
    });
    await page.addInitScript(() => {
      const times = window.loaderTestTimes = {};
      window.backdropDraws = 0;
      window.railDraws = 0;
      const drawArrays = WebGL2RenderingContext.prototype.drawArrays;
      const drawElements = WebGL2RenderingContext.prototype.drawElements;
      WebGL2RenderingContext.prototype.drawArrays = function (...args) {
        if (this.canvas.id === 'coil-canvas') window.backdropDraws++;
        return drawArrays.apply(this, args);
      };
      WebGL2RenderingContext.prototype.drawElements = function (...args) {
        if (this.canvas.id === 'scroll-rail') window.railDraws++;
        return drawElements.apply(this, args);
      };
      new MutationObserver(() => {
        const now = performance.now();
        if (document.querySelector('#loader.art-ready')) times.art ??= now;
        if (document.documentElement?.classList.contains('is-ready')) times.ready ??= now;
      }).observe(document, { subtree: true, attributes: true, attributeFilter: ['class'] });
    });
    const controller = Promise.withResolvers();
    const three = Promise.withResolvers();
    const heroImage = Promise.withResolvers();
    for (const [pattern, gate] of [
      ['**/loader.mjs', controller],
      ['**/three.module.min.js', three],
      ['**/overview-demo.webp', heroImage],
    ]) {
      await page.route(pattern, async route => {
        await gate.promise;
        await route.continue();
      });
    }
    await page.goto(url, { waitUntil: 'commit' });
    await page.locator('.loader-intro').waitFor();
    assert.equal(await page.locator('html.is-loading').count(), 0);
    await page.locator('.loader-stroke path').evaluate(path => { path.dataset.original = 'true'; });
    assert.equal(await page.locator('.loader-stroke').evaluate(svg => getComputedStyle(svg).animationName), 'loader-spin');
    controller.resolve();
    await page.locator('html.is-loading').waitFor();
    assert.equal(await page.locator('#loader.art-ready').count(), 0);
    three.resolve();
    await page.locator('#loader.art-ready').waitFor();
    await page.setViewportSize({ width: 390, height: 844 });
    await page.waitForFunction(() => {
      const canvas = document.querySelector('#loader-canvas');
      return canvas && canvas.width > canvas.clientWidth * 1.5 && canvas.width * canvas.height <= 1000000;
    });
    await page.waitForFunction(() => document.querySelector('.loader-stroke path').getAttribute('d').includes(' h'));
    assert.equal(await page.locator('.loader-stroke path[data-original]').count(), 1);
    assert.equal(await page.locator('.loader-copy').evaluate(copy => getComputedStyle(copy).opacity), '1');
    const alignment = await page.evaluate(() => {
      const path = document.querySelector('.loader-stroke path');
      const track = document.querySelector('.loader-bar').getBoundingClientRect();
      const start = path.getPointAtLength(0);
      const end = path.getPointAtLength(path.getTotalLength());
      return [Math.abs(start.x - track.left), Math.abs(end.y - track.top - track.height / 2), end.x, track.right];
    });
    assert.ok(alignment[0] < 1 && alignment[1] < 1 && alignment[2] <= alignment[3], 'Progress alignment: ' + alignment.join(', '));
    assert.equal(await page.locator('html.is-ready').count(), 0);
    heroImage.resolve();
    await page.locator('html.is-ready').waitFor();
    const { art, ready } = await page.evaluate(() => window.loaderTestTimes);
    assert.ok(ready - art >= 1950, 'landing reveal waits for the post-render hold');
    assert.equal(await page.locator('#loader-canvas').count(), 0, 'release the loader WebGL canvas at reveal');
    assert.equal(await page.locator('.loader-canvas').evaluate(canvas => Boolean(canvas.getContext('2d'))), true);
    await page.waitForFunction(() => document.querySelector('.loader-percent').textContent === '100%');
    await page.locator('#loader').waitFor({ state: 'hidden' });

    const backdrop = page.locator('.scene-backdrop.is-live #coil-canvas');
    await backdrop.waitFor();
    await backdrop.evaluate(canvas => { canvas.dataset.background = 'original'; });
    const draws = await page.evaluate(() => window.backdropDraws);
    await page.locator('#story').evaluate(section => section.scrollIntoView({ behavior: 'instant' }));
    await page.waitForFunction(previous => window.scrollY > innerHeight && window.backdropDraws > previous, draws);
    const viewport = await backdrop.evaluate(canvas => {
      const { top, left, width, height } = canvas.getBoundingClientRect();
      return [top, left, width, height, getComputedStyle(canvas).pointerEvents];
    });
    assert.deepEqual(viewport, [0, 0, 390, 844, 'none']);
    const pixels = await backdrop.evaluate(canvas => [canvas.width, canvas.height]);
    assert.ok(pixels[0] > 390 * 1.5 && pixels[0] * pixels[1] <= 1300000);
    await page.waitForFunction(() => window.railDraws > 0);
    const railDraws = await page.evaluate(() => window.railDraws);
    await page.locator('canvas#scroll-rail').click({ position: { x: 10, y: 650 } });
    await page.waitForFunction(() => window.scrollY / (document.documentElement.scrollHeight - innerHeight) > 0.85);
    await page.waitForFunction(previous => window.railDraws > previous, railDraws);
    assert.equal(await page.locator('#coil-canvas[data-background="original"]').count(), 1);
    assert.deepEqual(shaderErrors, []);

    const fallback = await browser.newPage();
    await fallback.addInitScript(() => {
      const getContext = HTMLCanvasElement.prototype.getContext;
      HTMLCanvasElement.prototype.getContext = function (type, ...args) {
        return type.startsWith('webgl') ? null : getContext.call(this, type, ...args);
      };
    });
    await fallback.goto(url);
    await fallback.locator('html.is-ready').waitFor({ timeout: 4000 });
    await fallback.locator('#loader').waitFor({ state: 'hidden' });
    assert.equal(await fallback.locator('#loader.art-ready').count(), 0);
    assert.equal(await fallback.locator('.scene-backdrop.is-live').count(), 0);
  });

test('staged Pages landing shows the product, copies commands, and retains the run animation',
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
    assert.equal(await page.locator('.scene-backdrop.is-live').count(), 0);
    await page.getByRole('heading', { level: 1, name: /Schedule jobs.*Watch endpoints/ }).waitFor();
    const screenshot = page.getByRole('img', { name: /CronCoil Overview/ });
    await screenshot.waitFor();
    assert.equal(await screenshot.evaluate(image => image.complete && image.naturalWidth), 1440);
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
    assert.equal(await page.locator('.packet').evaluate(el => getComputedStyle(el).animationName), 'none');

    const staticPage = await browser.newPage({ viewport: { width: 320, height: 780 }, javaScriptEnabled: false });
    await staticPage.goto(url);
    assert.equal(await staticPage.getByRole('link', { name: 'View source' }).getAttribute('href'), source);
    assert.equal(await staticPage.getByRole('link', { name: 'Security' }).getAttribute('href'), source + '/security/policy');
    assert.equal(await staticPage.getByRole('button', { name: 'Copy command' }).count(), 0);
    await staticPage.getByText('Preview an update or choose a release', { exact: true }).click();
    await staticPage.getByText(/npx croncoil@latest update --worker croncoil --dry-run/).waitFor();
    assert.equal(await staticPage.evaluate(() => document.documentElement.scrollWidth), 320);

    const motion = await browser.newPage({ viewport: { width: 1440, height: 900 }, reducedMotion: 'no-preference' });
    await motion.goto(url);
    assert.equal(await motion.locator('#motion-toggle').count(), 0);
    for (const width of [390, 1920, 2560]) {
      await motion.setViewportSize({ width, height: 900 });
      const loop = await motion.locator('.ticker-track').evaluate(track => {
        const [first, second] = track.children;
        const animations = track.getAnimations({ subtree: true });
        const duration = animations[0].effect.getTiming().duration;
        for (const animation of animations) {
          animation.pause();
          animation.currentTime = duration - 1;
        }
        const before = second.firstElementChild.getBoundingClientRect().left;
        for (const animation of animations) animation.currentTime = duration;
        const after = first.firstElementChild.getBoundingClientRect().left;
        for (const animation of animations) animation.play();
        return {
          coversStrip: first.offsetWidth >= track.clientWidth && second.offsetWidth === first.offsetWidth,
          seam: Math.abs(before - after),
        };
      });
      assert.ok(loop.coversStrip && loop.seam < 1, 'marquee loops seamlessly at ' + width + 'px');
    }
    await motion.setViewportSize({ width: 1440, height: 900 });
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
      return packet.animationPlayState === 'running' && packet.animationIterationCount === 'infinite';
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

    const blocked = await browser.newPage({ viewport: { width: 390, height: 844 } });
    await blocked.addInitScript(() => {
      Object.defineProperty(navigator, 'clipboard', { value: { writeText: () => Promise.reject(new Error('Denied')) } });
    });
    await blocked.goto(url);
    await blocked.getByRole('button', { name: 'Copy command' }).click();
    await blocked.getByRole('status').filter({ hasText: 'Command selected' }).waitFor();
    assert.equal(await blocked.evaluate(() => window.getSelection().toString()), 'npx croncoil@latest deploy');
  });
