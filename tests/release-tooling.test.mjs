// Code Review 2, M9 / M11 / L21 / L22. These are behavioral tests of the shipped
// modules and scripts; the subprocesses are short-lived and fully injected so the
// file stays fast and never touches Wrangler or the network.
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { access, copyFile, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { runProcess } from '../cli/local.mjs';
import { checkPublicNpm } from '../scripts/check-public-npm.mjs';

const exists = path => access(path).then(() => true, () => false);

function waitForExit(child, timeoutMs = 20_000) {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      child.kill('SIGKILL');
      reject(new Error('subprocess did not exit within ' + timeoutMs + 'ms'));
    }, timeoutMs);
    timer.unref?.();
    child.once('error', error => { clearTimeout(timer); reject(error); });
    child.once('exit', (code, signal) => { clearTimeout(timer); resolve({ code, signal }); });
  });
}

test('interactive subprocesses are not killed by the generic timeout', async () => {
  const child = ['-e', 'setTimeout(() => process.exit(0), 400)'];
  // A 400 ms child with an injected 150 ms timeout: interactive calls must wait for
  // the user (login), while ordinary calls keep the strict bound.
  assert.equal(await runProcess(process.execPath, child, { interactive: true, timeoutMs: 150, label: 'login' }), '');
  await assert.rejects(runProcess(process.execPath, child, { timeoutMs: 150, label: 'probe' }), /timed out/);
});

test('buildSite refuses an output path that is the site source or contains it', async t => {
  // Run a copy of the real script against a throwaway site tree, so the assertion
  // can observe "nothing was deleted" even on the unfixed code.
  const root = await mkdtemp(join(tmpdir(), 'croncoil-build-site-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const scripts = join(root, 'scripts');
  const site = join(root, 'site');
  await mkdir(scripts, { recursive: true });
  await mkdir(site, { recursive: true });
  await copyFile(fileURLToPath(new URL('../scripts/build-site.mjs', import.meta.url)), join(scripts, 'build-site.mjs'));
  await copyFile(fileURLToPath(new URL('../site/setup.mjs', import.meta.url)), join(site, 'setup.mjs'));
  await writeFile(join(site, 'index.html'), '<a href="https://github.com/0xarchit/CronCoil">repo</a>');
  await writeFile(join(site, 'keep.txt'), 'keep');
  const { buildSite } = await import(pathToFileURL(join(scripts, 'build-site.mjs')).href);

  const refusal = error => {
    assert.doesNotMatch(error.message, /ENOENT|EBUSY|EPERM|EACCES|ERR_FS_CP|no such file/i);
    assert.match(error.message, /output|source|site|inside|ancestor|contain|refus|dedicated|must not|overlap|parent|safe|different/i);
    return true;
  };
  for (const output of [site, root]) {
    await assert.rejects(buildSite(output, 'https://github.com/0xarchit/CronCoil'), refusal);
    assert.equal(await readFile(join(site, 'keep.txt'), 'utf8'), 'keep');
  }

  // A dedicated output directory still builds.
  const three = join(root, 'node_modules', 'three', 'build');
  await mkdir(three, { recursive: true });
  await writeFile(join(three, 'three.module.min.js'), 'export const three = 1;');
  await writeFile(join(three, 'three.core.min.js'), 'export const core = 1;');
  const dist = join(root, 'dist');
  await buildSite(dist, 'https://github.com/0xarchit/CronCoil');
  assert.equal(await exists(join(dist, 'index.html')), true);
  assert.equal(await exists(join(dist, 'assets', 'vendor', 'three.module.min.js')), true);
});

test('check-public-npm rejects non-finite or non-positive wait settings before polling', async () => {
  for (const option of ['timeoutMs', 'intervalMs']) {
    for (const value of [NaN, Infinity, -Infinity, 0, -1]) {
      let calls = 0;
      const guard = async () => {
        calls += 1;
        if (calls > 3) throw new Error('wait loop guard: the check did not stop');
        return new Response(null, { status: 404 });
      };
      await assert.rejects(
        checkPublicNpm('1.2.3', { [option]: value, fetcher: guard, sleep: guard, now: () => 0 }),
        /timeout|interval|duration|wait|finite|positive|number/i,
        option + '=' + value + ' must be rejected',
      );
      assert.equal(calls, 0, option + '=' + value + ' must be rejected before polling');
    }
  }
});

test('the check-public-npm CLI rejects invalid wait flags instead of looping', async () => {
  const script = fileURLToPath(new URL('../scripts/check-public-npm.mjs', import.meta.url));
  for (const [flag, value] of [['--timeout-ms', 'nope'], ['--interval-ms', '0']]) {
    // A closed local port keeps the registry poll offline; on the unfixed code the
    // child never exits, so the bounded wait kills it and the test fails.
    const child = spawn(process.execPath, [script, '--version', '1.2.3', flag, value, '--registry', 'http://127.0.0.1:9'], {
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    const chunks = [];
    child.stdout.on('data', chunk => chunks.push(chunk));
    child.stderr.on('data', chunk => chunks.push(chunk));
    const result = await waitForExit(child, 5_000);
    assert.notEqual(result.code, 0);
    assert.match(Buffer.concat(chunks).toString(), /timeout|interval|positive|finite|number/i);
  }
});

test('check-public-npm still resolves once the version is visible', async () => {
  let clock = 0;
  const result = await checkPublicNpm('1.2.3', {
    timeoutMs: 1_000,
    intervalMs: 10,
    now: () => (clock += 20),
    fetcher: async () => new Response(JSON.stringify({ version: '1.2.3' }), { status: 200 }),
    sleep: async () => {},
  });
  assert.equal(result.visible, true);
});

test('cli-release reads wrangler.jsonc with comments and trailing commas', async t => {
  const root = await mkdtemp(join(tmpdir(), 'croncoil-cli-release-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const config = await readFile(new URL('../wrangler.jsonc', import.meta.url), 'utf8');
  const jsonc = '// The release config is JSONC, not strict JSON.\n' +
    config.replace(/^(\s*)"migrations":.*$/m, '$1"migrations": [],');
  assert.match(jsonc, /"migrations": \[\],/);
  await writeFile(join(root, 'wrangler.jsonc'), jsonc);

  const script = fileURLToPath(new URL('../scripts/cli-release.mjs', import.meta.url));
  const child = spawn(process.execPath, [script, 'bundle', '--version', '0.3.0', '--out', join(root, 'out')], {
    cwd: root, stdio: ['ignore', 'pipe', 'pipe'],
  });
  const chunks = [];
  child.stdout.on('data', chunk => chunks.push(chunk));
  child.stderr.on('data', chunk => chunks.push(chunk));
  const result = await waitForExit(child);
  const output = Buffer.concat(chunks).toString();

  // Parsing must succeed and the script must reach the semantic migration check,
  // never a JSON syntax error.
  assert.doesNotMatch(output, /SyntaxError|Unexpected token|Expected property name|is not valid JSON|JSON at position/i);
  assert.match(output, /Scheduler class migration/);
  assert.notEqual(result.code, 0);
});
