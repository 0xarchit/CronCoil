// Code Review 2 fixes: M9, M10, M11, L19, L20, L21, L22 and N5.
// Pure Node: fake APIs and short-lived subprocesses only, no Wrangler, network or Miniflare.
import assert from 'node:assert/strict';
import { copyFile, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { runProcess, safeEnv } from '../cli/local.mjs';
import { cloudflare } from '../cli/cloudflare.mjs';
import { pendingDeploymentLines, switchVersion, verifyPending } from '../cli/commands.mjs';
import { checkPublicNpm } from '../scripts/check-public-npm.mjs';
import { hasWindowsDeviceName } from '../scripts/serve-site.mjs';
import { parseJsonc } from '../scripts/jsonc.mjs';
import { npmPackCommand } from '../scripts/check-cli-package.mjs';

const account = 'a'.repeat(32);
const uuid = '878dd444-b203-4f32-bef1-033ac3abbcab';
const worker = { id: 'croncoil', tag: 'tag-a' };

// M9: interactive children (browser login) are not killed by the generic 120 s bound.
test('M9: interactive calls ignore the generic timeout but honor their own', async () => {
  const slow = ['-e', 'setTimeout(() => process.exit(0), 300)'];
  assert.equal(await runProcess(process.execPath, slow, { interactive: true, timeoutMs: 100 }), '');
  await assert.rejects(runProcess(process.execPath, slow, {
    interactive: true, interactiveTimeout: 100, label: 'login',
  }), /^Error: login timed out after 1s$/);
  await assert.rejects(runProcess(process.execPath, slow, { timeoutMs: 100, label: 'probe' }),
    /^Error: probe timed out after 1s$/);
});

// M10: preview probe only runs when the Worker already has version preview URLs.
test('M10: preview URL availability comes from the Worker subdomain settings', async () => {
  const previewFetcher = settings => async input => {
    assert.match(new URL(input).pathname, /\/workers\/scripts\/croncoil\/subdomain$/);
    return Response.json({ success: true, result: settings });
  };
  for (const [settings, expected] of [
    [{ enabled: true, previews_enabled: false }, false],
    [{ enabled: true, previews_enabled: true }, true],
    // Unknown (older API) keeps the legacy probe rather than skipping it.
    [{ enabled: true }, true],
  ]) {
    const api = cloudflare('token', previewFetcher(settings));
    assert.equal(await api.previewUrls(account, 'croncoil'), expected, JSON.stringify(settings));
  }
});

// M11: containment is checked before any rm, in both directions.
test('M11: buildSite deletes nothing when the output overlaps the site source', async t => {
  const root = await mkdtemp(join(tmpdir(), 'croncoil-build-site-fixes-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const scripts = join(root, 'scripts');
  const site = join(root, 'site');
  await mkdir(scripts, { recursive: true });
  await mkdir(site, { recursive: true });
  await copyFile(fileURLToPath(new URL('../scripts/build-site.mjs', import.meta.url)), join(scripts, 'build-site.mjs'));
  await copyFile(fileURLToPath(new URL('../site/setup.mjs', import.meta.url)), join(site, 'setup.mjs'));
  await writeFile(join(site, 'keep.txt'), 'keep');
  const { buildSite } = await import(pathToFileURL(join(scripts, 'build-site.mjs')).href);

  for (const output of [site, root, join(site, 'dist')]) {
    await assert.rejects(buildSite(output, 'https://github.com/0xarchit/CronCoil'),
      /output|source|site|inside|ancestor|contain|refus|dedicated|overlap|parent|safe|different/i);
    assert.equal(await readFile(join(site, 'keep.txt'), 'utf8'), 'keep');
  }
});

// L19: a recovered pending deployment is reported for the release it actually runs.
test('L19: deploy recovery never claims the selected release is verified when another runs', () => {
  const url = 'https://croncoil.example.workers.dev';
  assert.deepEqual(pendingDeploymentLines('0.3.0', '0.3.0', url), ['Deployment verified: ' + url + '/login']);
  const mismatch = pendingDeploymentLines('0.2.0', '0.3.0', url);
  assert.ok(!mismatch.some(line => /Deployment verified/.test(line)), mismatch.join('\n'));
  assert.match(mismatch.join('\n'), /0\.2\.0/);
  assert.match(mismatch.join('\n'), /update.*0\.3\.0|0\.3\.0.*update/i);
});

// L20/P1: a newer deployment of the same version is reported, never adopted.
test('L20: a re-promoted deployment is reported instead of adopted into the journal', async () => {
  const records = [];
  const active = { deploymentId: 'new-deployment', versionId: 'candidate', uuid };
  const api = {
    workers: async () => [worker],
    active: async () => active,
    dashboard: async () => 'https://croncoil.example.workers.dev',
  };
  const journal = { saveRecord: async record => records.push(record) };
  const io = { print: () => {}, stage: async (label, operation) => operation(), probe: async () => 'ready', wait: async () => {} };
  const saved = {
    uuid, tag: 'tag-a', url: 'https://croncoil.example.workers.dev', candidate: 'candidate',
    candidateRelease: '0.3.0', previous: 'baseline', promoted: 'old-deployment',
    rollbackCompatible: true, pendingVerification: true,
  };
  await assert.rejects(
    verifyPending({ api, account: { id: account }, io, journal, worker, baseline: { release: '0.3.0' }, saved }),
    error => error.code === 'concurrent_deployment' && /did not adopt/.test(error.message),
  );
  assert.equal(records.length, 1);
  assert.equal(records[0].promoted, 'old-deployment');
  assert.equal(records[0].pendingVerification, undefined);
  assert.equal(records[0].superseded, 'new-deployment');
  assert.equal(records[0].verifiedAt, undefined);
});

test('L20: a version match with a foreign install id is never treated as ownership', async () => {
  const api = {
    workers: async () => [worker],
    active: async () => ({ deploymentId: 'new-deployment', versionId: 'candidate', uuid: 'other-install' }),
    dashboard: async () => 'https://croncoil.example.workers.dev',
  };
  const journal = { saveRecord: async () => { throw new Error('must not journal'); } };
  const io = { stage: async (label, operation) => operation(), probe: async () => 'ready', wait: async () => {} };
  await assert.rejects(verifyPending({
    api, account: { id: account }, io, journal, worker, baseline: { release: '0.3.0' },
    saved: { uuid, tag: 'tag-a', url: 'https://croncoil.example.workers.dev', candidate: 'candidate',
      candidateRelease: '0.3.0', previous: 'baseline', promoted: 'old-deployment', pendingVerification: true },
  }), /Active deployment changed/);
});

test('L20: a failed live probe never rolls back a re-promoted deployment it did not create', async () => {
  const promotions = [];
  const active = { deploymentId: 'new-deployment', versionId: 'candidate', uuid };
  const api = {
    workers: async () => [worker],
    active: async () => active,
    dashboard: async () => 'https://croncoil.example.workers.dev',
    promote: async (id, name, versionId) => {
      promotions.push(versionId);
      return { id: 'rollback-deployment' };
    },
  };
  const journal = { saveRecord: async () => {} };
  const io = { print: () => {}, stage: async (label, operation) => operation(), probe: async () => 'failed', wait: async () => {} };
  await assert.rejects(verifyPending({
    api, account: { id: account }, io, journal, worker, baseline: { release: '0.3.0' },
    saved: { uuid, tag: 'tag-a', url: 'https://croncoil.example.workers.dev', candidate: 'candidate',
      candidateRelease: '0.3.0', previous: 'baseline', previousRelease: '0.2.0',
      promoted: 'old-deployment', rollbackCompatible: true, pendingVerification: true },
  }), error => error.code === 'concurrent_deployment');
  assert.deepEqual(promotions, []);
});

test('L20: a promotion reconciled from a lost reply is never auto-rolled-back', async () => {
  const promotions = [];
  const active = { deploymentId: 'reconciled-deployment', versionId: 'candidate', uuid };
  const api = {
    workers: async () => [worker],
    active: async () => active,
    dashboard: async () => 'https://croncoil.example.workers.dev',
    promote: async (id, name, versionId) => { promotions.push(versionId); return { id: 'rollback' }; },
  };
  const journal = { saveRecord: async () => {} };
  const io = { print: () => {}, stage: async (label, operation) => operation(), probe: async () => 'failed', wait: async () => {} };
  await assert.rejects(verifyPending({
    api, account: { id: account }, io, journal, worker, baseline: { release: '0.3.0' },
    saved: { uuid, tag: 'tag-a', url: 'https://croncoil.example.workers.dev', candidate: 'candidate',
      candidateRelease: '0.3.0', previous: 'baseline', previousRelease: '0.2.0', promoted: 'reconciled-deployment',
      promotionConfirmed: false, rollbackCompatible: true, pendingVerification: true },
  }), error => error.code === 'concurrent_deployment' && /not positively confirmed/.test(error.message));
  assert.deepEqual(promotions, []);
});

test('L20: an old-format journal without promotion confirmation never auto-rolls-back', async () => {
  const promotions = [];
  const active = { deploymentId: 'legacy-deployment', versionId: 'candidate', uuid };
  const api = {
    workers: async () => [worker],
    active: async () => active,
    dashboard: async () => 'https://croncoil.example.workers.dev',
    promote: async (id, name, versionId) => { promotions.push(versionId); return { id: 'rollback' }; },
  };
  const journal = { saveRecord: async () => {} };
  const io = { print: () => {}, stage: async (label, operation) => operation(), probe: async () => 'failed', wait: async () => {} };
  await assert.rejects(verifyPending({
    api, account: { id: account }, io, journal, worker, baseline: { release: '0.3.0' },
    saved: { uuid, tag: 'tag-a', url: 'https://croncoil.example.workers.dev', candidate: 'candidate',
      candidateRelease: '0.3.0', previous: 'baseline', previousRelease: '0.2.0', promoted: 'legacy-deployment',
      rollbackCompatible: true, pendingVerification: true },
  }), error => error.code === 'concurrent_deployment' && /not positively confirmed/.test(error.message));
  assert.deepEqual(promotions, []);
});

test('L20: a positively confirmed promotion still rolls back on a failed probe', async () => {
  const records = [];
  const promotions = [];
  let active = { deploymentId: 'candidate-deployment', versionId: 'candidate', uuid };
  const api = {
    workers: async () => [worker],
    active: async () => active,
    dashboard: async () => 'https://croncoil.example.workers.dev',
    promote: async (id, name, versionId) => {
      promotions.push(versionId);
      active = { deploymentId: 'baseline-deployment', versionId, uuid };
      return { id: 'baseline-deployment' };
    },
  };
  const journal = { saveRecord: async record => records.push(record) };
  const io = { print: () => {}, stage: async (label, operation) => operation(), probe: async () => 'failed', wait: async () => {} };
  await assert.rejects(verifyPending({
    api, account: { id: account }, io, journal, worker, baseline: { release: '0.3.0' },
    saved: { uuid, tag: 'tag-a', url: 'https://croncoil.example.workers.dev', candidate: 'candidate',
      candidateRelease: '0.3.0', previous: 'baseline', previousRelease: '0.2.0', promoted: 'candidate-deployment',
      promotionConfirmed: true, rollbackCompatible: true, pendingVerification: true },
  }), /Restored 0\.2\.0/);
  assert.deepEqual(promotions, ['baseline']);
  assert.ok(records.at(-1).rolledBackAt);
});

// L21: non-finite or non-positive wait settings must fail before polling.
test('L21: checkPublicNpm rejects invalid timeout and interval values', async () => {
  for (const option of ['timeoutMs', 'intervalMs']) {
    for (const value of [NaN, Infinity, -Infinity, 0, -5]) {
      let calls = 0;
      await assert.rejects(checkPublicNpm('1.2.3', {
        [option]: value,
        fetcher: async () => { calls += 1; return new Response(null, { status: 404 }); },
        sleep: async () => { calls += 1; },
        now: () => 0,
      }), /timeout|interval|finite|positive|number/i);
      assert.equal(calls, 0, option + '=' + value);
    }
  }
});

// L22: platform robustness in CLI and release scripts.
test('L22: safeEnv blocks sensitive names case-insensitively', () => {
  const filtered = safeEnv({
    node_options: '--inspect', NODE_OPTIONS: '--trace', Path: 'C:\\Windows',
    wrangler_output_file_path: 'a', Wrangler_Output_File_Directory: 'b',
    croncoil_cloudflare_builds_token: 'c', HOME: '/home/user',
  });
  assert.deepEqual(filtered, { Path: 'C:\\Windows', HOME: '/home/user' });
});

test('L22: Windows device names are rejected by the site server', () => {
  for (const path of ['/CON.html', '/nul', '/a/COM1.txt', '\\LPT9.log', '/con .html', '/aux.css']) {
    assert.equal(hasWindowsDeviceName(path), true, path);
  }
  for (const path of ['/index.html', '/console.html', '/com10.txt', '/a/conifer.css', '/printer.js']) {
    assert.equal(hasWindowsDeviceName(path), false, path);
  }
});

test('L22: parseJsonc accepts comments and trailing commas without touching strings', () => {
  const text = [
    '// leading comment',
    '{',
    '  "a": 1, /* block comment */',
    '  "b": [1, 2,],',
    '  "c": "// not a comment",',
    '  "d": "x,]",',
    '  "e": { "f": true, },',
    '}',
  ].join('\n');
  assert.deepEqual(parseJsonc(text), {
    a: 1, b: [1, 2], c: '// not a comment', d: 'x,]', e: { f: true },
  });
  assert.throws(() => parseJsonc('{ "a": }'), SyntaxError);
});

test('L22: check-cli-package falls back when npm_execpath is unset', () => {
  const throughNpm = npmPackCommand({ npm_execpath: 'C:\\npm\\npm-cli.js' }, 'win32');
  assert.equal(throughNpm.command, process.execPath);
  assert.deepEqual(throughNpm.args, ['C:\\npm\\npm-cli.js', 'pack']);
  const windowsFallback = npmPackCommand({}, 'win32');
  assert.equal(windowsFallback.command, 'npm.cmd');
  assert.deepEqual(windowsFallback.args, ['pack']);
  assert.equal(windowsFallback.shell, true);
  const unixFallback = npmPackCommand({}, 'linux');
  assert.equal(unixFallback.command, 'npm');
  assert.equal(unixFallback.shell, false);
});

// N5: the promotion is guarded by a fresh baseline read and the returned deployment id.
test('N5: switchVersion refuses to promote over a deployment that landed first', async () => {
  let promotions = 0;
  const api = {
    workers: async () => [worker],
    active: async () => ({ deploymentId: 'other-deployment', versionId: 'other-version', uuid }),
    promote: async () => { promotions += 1; return { id: 'promoted' }; },
  };
  await assert.rejects(switchVersion(api, account, worker, 'candidate', 'baseline-deployment'),
    error => error.code === 'concurrent_deployment' && /Active deployment changed/.test(error.message));
  assert.equal(promotions, 0);
});

test('N5: switchVersion verifies the deployment id Cloudflare reported', async () => {
  let active = { deploymentId: 'baseline-deployment', versionId: 'baseline', uuid };
  const api = {
    workers: async () => [worker],
    active: async () => active,
    promote: async () => {
      active = { deploymentId: 'someone-else', versionId: 'candidate', uuid };
      return { id: 'reported-deployment' };
    },
  };
  await assert.rejects(switchVersion(api, account, worker, 'candidate', 'baseline-deployment'),
    error => error.code === 'concurrent_deployment' && /reported deployment reported-deployment/.test(error.message));
});

test('N5: switchVersion succeeds and still reconciles a lost promotion reply', async () => {
  let active = { deploymentId: 'baseline-deployment', versionId: 'baseline', uuid };
  const api = {
    workers: async () => [worker],
    active: async () => active,
    promote: async () => {
      active = { deploymentId: 'promoted-deployment', versionId: 'candidate', uuid };
      return { id: 'promoted-deployment' };
    },
  };
  assert.deepEqual(await switchVersion(api, account, worker, 'candidate', 'baseline-deployment'),
    { deploymentId: 'promoted-deployment', confirmed: true });

  active = { deploymentId: 'baseline-deployment', versionId: 'baseline', uuid };
  const lost = {
    workers: async () => [worker],
    active: async () => active,
    promote: async () => {
      active = { deploymentId: 'promoted-deployment', versionId: 'candidate', uuid };
      throw new Error('response lost');
    },
  };
  // The lost reply is reconciled for progress but is explicitly unconfirmed.
  assert.deepEqual(await switchVersion(lost, account, worker, 'candidate', 'baseline-deployment'),
    { deploymentId: 'promoted-deployment', confirmed: false });
});
