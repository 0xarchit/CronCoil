import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { access, mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { hostname, tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { test } from 'node:test';

const directory = process.env.CRONCOIL_TEST_CLI_DIR ?? new URL('../cli/', import.meta.url);
const moduleUrl = name => typeof directory === 'string' ? pathToFileURL(resolve(directory, name)) : new URL(name, directory);
const { run } = await import(moduleUrl('commands.mjs'));
const { cleanupCliResources, installSignalHandlers, localState, runProcess, withTemp } = await import(moduleUrl('local.mjs'));
const { digest } = await import(moduleUrl('release.mjs'));
const { stageOutput } = await import(moduleUrl('terminal.mjs'));
const account = 'a'.repeat(32), other = 'b'.repeat(32);
const uuid = '878dd444-b203-4f32-bef1-033ac3abbcab';
const candidate = '7f9de777-e211-49d4-a649-ea59d2c060a1';
const release = '0.3.0', original = '0.2.0';
const bundle = { schema: 1, version: release, compatibilityDate: '2026-11-27', module: 'export default {};',
  assets: [{ path: 'index.html', content: Buffer.from('test page').toString('base64') }] };
const metadata = { schema: 1, version: release, minCli: '0.2.2', minSource: original, rollbackCompatible: true };
const asset = (name, content) => ({ name, size: Buffer.byteLength(content), state: 'uploaded', digest: 'sha256:' + digest(content) });
const plain = text => ({ type: 'plain_text', text });
const bindings = (version, install = uuid, kvNamespace) => ({
  CRONCOIL_INSTALL_ID: plain(install), CRONCOIL_RELEASE: plain(version), ASSETS: { type: 'assets' },
  SCHEDULER: { type: 'durable_object_namespace', class_name: 'Scheduler', namespace_id: 'object-namespace' },
  CRONCOIL_OWNER_TOKEN: { type: 'secret_text' }, CRONCOIL_ENCRYPTION_KEY: { type: 'secret_text' },
  CRONCOIL_PROXY_RELAY_TOKEN: { type: 'secret_text' },
  ...(kvNamespace && { CRONCOIL_LOG_ARCHIVE: { type: 'kv_namespace', namespace_id: kvNamespace } }),
});

function fixture(opts = {}) {
  const blob = JSON.stringify({ ...bundle, statusEdgeCache: opts.statusEdgeCache });
  const writes = [], lines = [], probes = [], assetHashes = [], records = new Map(), backups = new Map(), quarantined = [];
  const ownerBackups = new Map();
  const namespaces = new Map([[account, [...(opts.kvNamespaces ?? [])]], [other, []]]);
  let config = structuredClone(opts.config ?? {});
  let createdNamespaces = 0;
  let firstArchive;
  let liveOwnerToken;
  const workers = new Map([[account, [{ id: 'croncoil', tag: 'tag-a' }]], [other, [{ id: 'croncoil', tag: 'tag-b' }]]]);
  if (opts.empty) workers.set(account, []);
  if (opts.multi) workers.get(account).push({ id: 'croncoil-test', tag: 'tag-test' });
  if (opts.unboundWorker) workers.get(account).unshift({ id: 'unbound-worker', tag: 'tag-unbound' });
  let current = 'baseline';
  let deployment = 'deployment-a';
  let uuidOnWorker = uuid;
  let stageCounter = 0;
  let lostReply = opts.lostReply;
  let externallySuperseded = false;
  const yes = value => Response.json({ success: true, result: value });
  const error = status => Response.json({ success: false, errors: [{ code: 1000 }] }, { status });
  const staged = new Map();
  const stagedExports = new Map();
  const state = {
    readRecord: async (id, name) => records.get(id + name),
    readConfig: async () => structuredClone(config),
    saveConfig: async value => { config = structuredClone(value); },
    lock: async (id, name, scope) => scope({
      backup: 'local-backup.json', readRecord: async () => records.get(id + name),
      readBackup: async () => {
        const value = backups.get(id + name);
        if (value === 'unreadable') throw new Error('EACCES');
        return value;
      },
      saveBackup: async value => backups.set(id + name, value),
      replaceBackup: async value => backups.set(id + name, value),
      ownerBackup: 'local-owner-token.json',
      readOwnerBackup: async () => ownerBackups.get(id + name),
      saveOwnerBackup: async value => ownerBackups.set(id + name, value),
      quarantineBackup: async () => {
        const value = backups.get(id + name);
        backups.delete(id + name);
        quarantined.push(value);
        return 'local-backup.invalid';
      },
      saveRecord: async value => records.set(id + name, value),
    }),
  };
  const dependencies = {
    env: {}, state, authenticate: async () => 'fixture-api-token',
    io: { interactive: false, print: line => lines.push(line), wait: async () => {} },
    async fetcher(input, init) {
      const url = new URL(input);
      const releaseMetadata = JSON.stringify({ ...metadata, ...opts.metadata });
      if (url.host === 'api.github.com') {
        assert.equal(opts.reset, undefined, 'owner rotation does not need a GitHub release');
        assert.equal(init.headers.authorization, undefined);
        const latestRequest = url.pathname === '/repos/0xarchit/CronCoil/releases/latest';
        if (!latestRequest && url.pathname !== '/repos/0xarchit/CronCoil/releases/tags/v' + release) return error(404);
        if (latestRequest && opts.noLatest) return error(503);
        return Response.json({ tag_name: 'v' + (latestRequest ? opts.latest ?? release : release),
          immutable: !opts.mutable, draft: false, prerelease: !!opts.prerelease,
          assets: [asset('release.json', releaseMetadata), ...(opts.missingBundle ? [] : [asset('bundle.json', blob)])] });
      }
      if (url.host === 'github.com') {
        assert.equal(init.headers, undefined);
        assert.match(url.pathname, /^\/0xarchit\/CronCoil\/releases\/download\/v0\.3\.0\/(release|bundle)\.json$/);
        if (url.pathname.endsWith('/release.json')) return new Response(opts.badMetadataDigest ? releaseMetadata.slice(0, -1) + ' ' : releaseMetadata);
        return Response.redirect(opts.untrustedRedirect ? 'https://untrusted.example/bundle.json' :
          'https://release-assets.githubusercontent.com/bundle.json');
      }
      if (url.host === 'release-assets.githubusercontent.com') {
        assert.equal(init.headers, undefined);
        return new Response(opts.badDigest ? blob.slice(0, -1) + ' ' : blob);
      }
      if (url.hostname.endsWith('.workers.dev')) {
        if (url.pathname === '/api/v1/login') {
          assert.equal(init.headers.origin, url.origin);
          assert.equal(init.headers.authorization, undefined);
          if (opts.reset.blockLogin) return new Response(null, { status: 503 });
          if (JSON.parse(init.body).token !== liveOwnerToken) return Response.json({ code: 'credentials' }, { status: 401 });
          return Response.json({ csrf: 'c'.repeat(43) });
        }
        const pending = [...staged.keys()].some(version => url.hostname.startsWith(version.slice(0, 8) + '-'));
        if (!pending && opts.protectedLive &&
            (init.headers?.['CF-Access-Client-Id'] !== 'fixture' ||
             init.headers?.['CF-Access-Client-Secret'] !== 'fixture')) {
          return new Response('<html>Cloudflare Access login</html>', {
            status: 200, headers: { 'content-type': 'text/html' },
          });
        }
        const newVersion = pending || staged.has(current) || current === 'first';
        if (!pending && newVersion && opts.externalOnLiveProbe && !externallySuperseded) {
          externallySuperseded = true;
          current = 'external';
          deployment = 'external-deployment';
          return Response.json({ product: 'croncoil', ready: false, version: release }, { status: 503 });
        }
        if (!pending && newVersion && opts.crashLive) {
          return new Response('<html>Internal Server Error</html>', {
            status: 500, headers: { 'content-type': 'text/html' },
          });
        }
        const deep = url.searchParams.get('check') === 'scheduler';
        probes.push({ pending, deep });
        const failed = pending ? opts.previewFails : newVersion && (opts.healthFails || deep && opts.schedulerFails);
        return Response.json({ product: 'croncoil', ready: !failed, version: newVersion ? release : original,
          ...(deep && !opts.omitSchedulerHealth && { schedulerReady: !failed }) },
          { status: failed ? 503 : 200 });
      }
      assert.equal(url.host, 'api.cloudflare.com');
      const path = url.pathname.replace('/client/v4', '');
      if (init.method === 'POST') writes.push(path);
      if (path.endsWith('/workers/assets/upload')) {
        assert.equal(init.headers.authorization, 'Bearer asset-jwt');
        assert.equal(url.searchParams.get('base64'), 'true');
        assert.ok(init.body instanceof FormData);
        const part = init.body.get(assetHashes[0]);
        assert.equal(part.type, 'text/html');
        assert.equal(await part.text(), bundle.assets[0].content);
        return opts.assetFails ? error(500) : yes({ jwt: 'asset-completion' });
      }
      assert.equal(init.headers.authorization, 'Bearer fixture-api-token');
      if (path === '/accounts') return yes([{ id: account, name: 'Personal' }, { id: other, name: 'Team' }]);
      const id = path.split('/')[2];
      if (/\/workers\/scripts$/.test(path)) return yes(workers.get(id));
      if (path.endsWith('/subdomain')) return yes({ enabled: true, subdomain: id === account ? 'personal' : 'team' });
      if (path.endsWith('/secrets') && init.method === 'PUT') {
        const pending = ownerBackups.get(account + 'croncoil').pending;
        assert.deepEqual(JSON.parse(init.body), {
          name: 'CRONCOIL_OWNER_TOKEN', type: 'secret_text', text: pending.token,
        });
        writes.push(path);
        if (opts.reset.undeployed) return Response.json({ success: false, errors: [{ code: 10215 }] }, { status: 400 });
        liveOwnerToken = pending.token;
        deployment = 'owner-rotation';
        if (opts.reset.lostReply) throw new Error('Response lost');
        return yes({ name: 'CRONCOIL_OWNER_TOKEN', type: 'secret_text' });
      }
      if (path.endsWith('/assets-upload-session')) {
        assetHashes.push(Object.values(JSON.parse(init.body).manifest)[0].hash);
        return yes({ jwt: 'asset-jwt', buckets: [assetHashes.slice(-1)] });
      }
      if (/^\/accounts\/[^/]+\/storage\/kv\/namespaces$/.test(path)) {
        if (init.method === 'GET') return yes(namespaces.get(id));
        if (init.method === 'POST') {
          const title = JSON.parse(init.body).title;
          assert.equal(typeof title, 'string');
          const namespace = { id: 'kv-namespace-' + (++createdNamespaces), title };
          namespaces.get(id).push(namespace);
          return yes(namespace);
        }
      }
      if (path.endsWith('/versions') && init.method === 'POST') {
        assert.ok(path.includes('/workers/workers/'));
        const payload = JSON.parse(init.body);
        assert.equal(payload.assets.jwt, 'asset-completion');
        assert.deepEqual(payload.exports, opts.statusEdgeCache ?
          { PublicStatus: { type: 'worker', cache: { enabled: true } } } : undefined);
        assert.equal(payload.modules[0].content_base64, Buffer.from(bundle.module).toString('base64'));
        assert.deepEqual(payload.bindings.find(item => item.name === 'CRONCOIL_ENCRYPTION_KEY'),
          { type: 'inherit', name: 'CRONCOIL_ENCRYPTION_KEY', version_id: 'baseline' });
        const version = stageCounter++ ? candidate.replace('7f9de777', '7f9de778') : candidate;
        const next = bindings(release, uuidOnWorker, opts.archiveNamespaceId);
        for (const item of payload.bindings) {
          if (item.name === 'CRONCOIL_LOG_ARCHIVE' && item.type === 'kv_namespace' && item.namespace_id) {
            next.CRONCOIL_LOG_ARCHIVE = { type: 'kv_namespace', namespace_id: item.namespace_id };
          }
        }
        if (opts.bindingChanged) next.SCHEDULER.namespace_id = 'other-namespace';
        staged.set(version, next);
        if (payload.exports) stagedExports.set(version, payload.exports);
        if (opts.concurrent) { deployment = 'external-deployment'; current = 'external'; }
        return yes({ id: version });
      }
      if (/\/versions\/[^/]+$/.test(path)) {
        if (path.includes('/unbound-worker/')) return yes({ compatibility_flags: [] });
        const version = path.split('/').at(-1);
        const source = staged.get(version) ?? bindings(version === 'first' ? release : opts.baselineRelease ?? original,
          uuidOnWorker, version === 'first' ? firstArchive : opts.archiveNamespaceId);
        if (opts.unmanaged) delete source.CRONCOIL_INSTALL_ID;
        return yes({
          bindings: Object.entries(source).map(([name, value]) => ({ name, ...value })),
          compatibility_flags: [],
          ...(stagedExports.has(version) ? { exports: stagedExports.get(version) } : {}),
        });
      }
      if (path.endsWith('/deployments')) {
        if (init.method === 'POST') {
          current = JSON.parse(init.body).versions[0].version_id;
          deployment = 'deployment-' + current;
          if (lostReply) { lostReply = false; throw new Error('Response lost'); }
          return yes({ id: deployment });
        }
        return yes({ deployments: [{ id: deployment, created_on: '2026-12-01T00:00:00Z',
          versions: opts.split ? [{ version_id: current, percentage: 50 }, { version_id: 'another', percentage: 50 }] :
            [{ version_id: current, percentage: 100 }] }] });
      }
      throw new Error('Unmocked URL ' + path);
    },
    async deployWorker(opts) {
      assert.equal(opts.account, account);
      assert.equal(opts.token, 'fixture-api-token');
      assert.equal(opts.bundle.version, release);
      assert.equal(Buffer.from(opts.keys.CRONCOIL_ENCRYPTION_KEY, 'base64').length, 32);
      writes.push('wrangler deploy');
      if (opts.logArchive?.namespaceId) firstArchive = opts.logArchive.namespaceId;
      workers.get(account).push({ id: opts.name, tag: 'new-tag' });
      uuidOnWorker = opts.uuid;
      current = 'first';
      if (dependencies.failFirstDeploy) throw new Error('Deploy response lost');
    },
  };
  return { dependencies, writes, lines, probes, records, backups, quarantined, ownerBackups, namespaces,
    config: () => config, active: () => current, setActive: (version, id = deployment) => { current = version; deployment = id; } };
}

const byAccount = ['--account', account, '--worker', 'croncoil'];
const deploy = ['deploy', ...byAccount, '--yes'];
const update = ['update', ...byAccount, '--expect-worker-tag', 'tag-a', '--yes'];
const reset = ['reset-token', ...byAccount, '--expect-worker-tag', 'tag-a', '--yes'];

test('owner reset saves before writing, changes only the owner secret, and preserves the encryption backup', async () => {
  const mock = fixture({ reset: { lostReply: true } });
  const key = Buffer.alloc(32, 33).toString('base64');
  mock.backups.set(account + 'croncoil', { CRONCOIL_OWNER_TOKEN: 'a'.repeat(43), CRONCOIL_ENCRYPTION_KEY: key });
  await run([...reset, '--dry-run'], mock.dependencies);
  assert.deepEqual(mock.writes, []);
  await run(reset, mock.dependencies);
  const token = mock.ownerBackups.get(account + 'croncoil').CRONCOIL_OWNER_TOKEN;
  assert.match(token, /^[\w-]{43}$/);
  assert.notEqual(token, 'a'.repeat(43));
  assert.deepEqual(mock.backups.get(account + 'croncoil'), { CRONCOIL_OWNER_TOKEN: token, CRONCOIL_ENCRYPTION_KEY: key });
  assert.equal(mock.writes.length, 1);
  assert.equal(mock.lines.some(line => line.includes(token)), false);
});

test('an unverified reset can recover without a second write or a previous credential backup', async () => {
  const options = { blockLogin: true };
  const mock = fixture({ reset: options });
  await assert.rejects(run(reset, mock.dependencies), /could not be verified/);
  const saved = mock.ownerBackups.get(account + 'croncoil');
  options.blockLogin = false;
  await run(reset, mock.dependencies);
  assert.equal(mock.writes.length, 1);
  assert.equal(mock.ownerBackups.get(account + 'croncoil').CRONCOIL_OWNER_TOKEN, saved.pending.token);
  assert.equal(mock.backups.size, 0);
});

test('owner reset diagnoses a rolled-back Worker and can retry after the deployment is resolved', async () => {
  const options = { undeployed: true };
  const mock = fixture({ reset: options });
  await assert.rejects(run(reset, mock.dependencies), /latest Worker version is not deployed/);
  assert.equal(mock.ownerBackups.get(account + 'croncoil').pending, undefined);
  options.undeployed = false;
  await run(reset, mock.dependencies);
  assert.match(mock.ownerBackups.get(account + 'croncoil').CRONCOIL_OWNER_TOKEN, /^[\w-]{43}$/);
  assert.equal(mock.writes.length, 2);
});

test('packed deploy uses an empty account, journals credentials, and verifies a lost deploy reply', async () => {
  const mock = fixture({ empty: true });
  let copyAttempts = 0;
  mock.dependencies.io.copyOwnerToken = () => { copyAttempts++; return true; };
  await run(['deploy', ...byAccount, '--dry-run'], mock.dependencies);
  assert.deepEqual(mock.writes, []);
  mock.dependencies.failFirstDeploy = true;
  await assert.rejects(run(deploy, mock.dependencies), /Deploy response lost/);
  assert.equal(mock.records.get(account + 'croncoil').pending, true);
  mock.dependencies.io.interactive = true;
  await run(deploy, mock.dependencies);
  assert.deepEqual(mock.writes, ['/accounts/' + account + '/storage/kv/namespaces', 'wrangler deploy']);
  assert.equal(mock.lines.at(-2), 'Credentials backup: local-backup.json');
  assert.match(mock.lines.at(-1), /star the repo/);
  assert.equal(mock.records.get(account + 'croncoil').tag, 'new-tag');
  assert.equal(copyAttempts, 0);
  await assert.rejects(run(deploy, mock.dependencies), /occupied/);
});

test('interactive deploy copies only the owner token after verification, including after recovery', async () => {
  for (const scenario of ['fresh', 'recovered', 'clipboard unavailable']) {
    const mock = fixture({ empty: true });
    const copied = [];
    Object.assign(mock.dependencies.io, {
      interactive: true, ask: async () => 'y',
      copyOwnerToken: token => {
        copied.push(token);
        return scenario !== 'clipboard unavailable';
      },
    });
    await run(['deploy', ...byAccount, '--dry-run'], mock.dependencies);
    assert.deepEqual(copied, []);
    if (scenario === 'recovered') {
      mock.dependencies.failFirstDeploy = true;
      await assert.rejects(run(['deploy', ...byAccount], mock.dependencies), /Deploy response lost/);
      assert.deepEqual(copied, []);
    }
    await run(['deploy', ...byAccount], mock.dependencies);
    const keys = mock.backups.get(account + 'croncoil');
    assert.deepEqual(copied, [keys.CRONCOIL_OWNER_TOKEN]);
    const output = mock.lines.join('\n');
    assert.ok(!output.includes(keys.CRONCOIL_OWNER_TOKEN));
    assert.ok(!output.includes(keys.CRONCOIL_ENCRYPTION_KEY));
    assert.equal(mock.lines.at(-3), 'Credentials backup: local-backup.json');
    assert.equal(mock.lines.at(-2), scenario === 'clipboard unavailable'
      ? 'Copy CRONCOIL_OWNER_TOKEN from the credentials backup to sign in.'
      : 'Dashboard login token copied to clipboard.');
  }
});

test('interactive deploy asks for the KV archive, saves the choice, and binds the created namespace', async () => {
  const mock = fixture({ empty: true });
  const prompts = [];
  Object.assign(mock.dependencies.io, {
    interactive: true,
    ask: async prompt => {
      prompts.push(prompt);
      return prompt.includes('Workers KV') ? 'y' : 'y';
    },
  });
  await run(['deploy', ...byAccount], mock.dependencies);
  assert.match(prompts[0], /Enable archived attempt logs in Workers KV\? \[Y\/n\]/);
  assert.match(prompts[1], /Continue\? \[y\/N\]/);
  assert.deepEqual(mock.namespaces.get(account), [
    { id: 'kv-namespace-1', title: 'croncoil-croncoil-log-archive' },
  ]);
  assert.ok(mock.writes.includes('/accounts/' + account + '/storage/kv/namespaces'));
  assert.ok(mock.writes.includes('wrangler deploy'));
  assert.deepEqual(mock.config(), { logArchive: true, version: 1 });
  assert.deepEqual(mock.records.get(account + 'croncoil').logArchive, {
    enabled: true, namespaceId: 'kv-namespace-1', namespaceTitle: 'croncoil-croncoil-log-archive',
  });
  assert.match(mock.lines.join('\n'), /Archived attempt logs use Workers KV namespace croncoil-croncoil-log-archive/);
});

test('saved archive preference drives later prompts and unattended deploys', async () => {
  for (const scenario of ['interactive default', 'saved unattended']) {
    const mock = fixture({ empty: true, config: { version: 1, logArchive: true } });
    if (scenario === 'interactive default') {
      const prompts = [];
      Object.assign(mock.dependencies.io, {
        interactive: true,
        ask: async prompt => {
          prompts.push(prompt);
          return prompt.includes('Workers KV') ? '' : 'y';
        },
      });
      await run(['deploy', ...byAccount], mock.dependencies);
      assert.match(prompts[0], /\[Y\/n\]/);
    } else {
      await run(deploy, mock.dependencies);
    }
    assert.equal(mock.namespaces.get(account).length, 1);
    assert.equal(mock.records.get(account + 'croncoil').logArchive.enabled, true);
  }

  const optOut = fixture({ empty: true, config: { version: 1, logArchive: false } });
  const optOutPrompts = [];
  Object.assign(optOut.dependencies.io, {
    interactive: true,
    ask: async prompt => {
      optOutPrompts.push(prompt);
      return prompt.includes('Workers KV') ? '' : 'y';
    },
  });
  await run(['deploy', ...byAccount], optOut.dependencies);
  assert.match(optOutPrompts[0], /\[y\/N\]/);
  assert.deepEqual(optOut.namespaces.get(account), []);
  assert.deepEqual(optOut.records.get(account + 'croncoil').logArchive, { enabled: false });

  const disabled = fixture({ empty: true, config: { version: 1, logArchive: true } });
  await run([...deploy, '--no-archive-kv'], disabled.dependencies);
  assert.deepEqual(disabled.namespaces.get(account), []);
  assert.ok(!disabled.writes.includes('/accounts/' + account + '/storage/kv/namespaces'));
  assert.deepEqual(disabled.config(), { logArchive: false, version: 1 });
  assert.deepEqual(disabled.records.get(account + 'croncoil').logArchive, { enabled: false });
});

test('update asks to enable the KV archive, creates a namespace, and records the binding', async () => {
  const mock = fixture();
  const prompts = [];
  Object.assign(mock.dependencies.io, {
    interactive: true,
    ask: async prompt => {
      prompts.push(prompt);
      return prompt.includes('Workers KV') ? 'y' : 'y';
    },
  });
  await run(['update', ...byAccount, '--expect-worker-tag', 'tag-a'], mock.dependencies);
  assert.match(prompts[0], /Enable archived attempt logs in Workers KV\?/);
  assert.match(prompts[1], /Continue\?/);
  assert.deepEqual(mock.namespaces.get(account), [
    { id: 'kv-namespace-1', title: 'croncoil-croncoil-log-archive' },
  ]);
  assert.ok(mock.writes.includes('/accounts/' + account + '/storage/kv/namespaces'));
  assert.equal(mock.active(), candidate);
  assert.deepEqual(mock.config(), { logArchive: true, version: 1 });
  assert.deepEqual(mock.records.get(account + 'croncoil').logArchive, {
    enabled: true, namespaceId: 'kv-namespace-1', namespaceTitle: 'croncoil-croncoil-log-archive',
  });
  assert.match(mock.lines.join('\n'), /Archived attempt logs use Workers KV namespace croncoil-croncoil-log-archive/);
});

test('update preserves an existing KV archive binding without creating another namespace', async () => {
  const mock = fixture({ archiveNamespaceId: 'existing-kv' });
  await run(update, mock.dependencies);
  assert.deepEqual(mock.namespaces.get(account), []);
  assert.ok(!mock.writes.includes('/accounts/' + account + '/storage/kv/namespaces'));
  assert.equal(mock.writes.length, 4);
  assert.equal(mock.active(), candidate);
  assert.deepEqual(mock.records.get(account + 'croncoil').logArchive, { enabled: true, namespaceId: 'existing-kv' });
  assert.deepEqual(mock.config(), { logArchive: true, version: 1 });
});

test('archive flags reject conflicting and token-reset usage', async () => {
  const mock = fixture();
  await assert.rejects(run([...deploy, '--archive-kv', '--no-archive-kv'], mock.dependencies),
    /only one of --archive-kv and --no-archive-kv/);
  await assert.rejects(run([...reset, '--archive-kv'], mock.dependencies),
    /Token resets do not change the log archive setting/);
  assert.deepEqual(mock.writes, []);
});

test('update can enable the KV archive on a Worker already on the selected release', async () => {
  const mock = fixture({ baselineRelease: release });
  await run([...update, '--archive-kv'], mock.dependencies);
  assert.equal(mock.active(), candidate);
  assert.deepEqual(mock.namespaces.get(account), [
    { id: 'kv-namespace-1', title: 'croncoil-croncoil-log-archive' },
  ]);
  assert.deepEqual(mock.records.get(account + 'croncoil').logArchive, {
    enabled: true, namespaceId: 'kv-namespace-1', namespaceTitle: 'croncoil-croncoil-log-archive',
  });
  assert.match(mock.lines.join('\n'), /Updated to 0\.3\.0/);
});

test('packed update uses the sign-in credential, preserves bindings, and reconciles a lost promotion reply', async () => {
  const mock = fixture({ lostReply: true });
  await run(update, mock.dependencies);
  assert.equal(mock.active(), candidate);
  assert.match(mock.lines.join('\n'), /candidate version while the current version stays live/);
  assert.match(mock.lines.join('\n'), /Updated to 0.3.0/);
  assert.equal(mock.writes.length, 5);
  await run(update, mock.dependencies);
  assert.equal(mock.writes.length, 5);
  assert.match(mock.lines.at(-2), /already on 0.3.0/);
});

test('a cache-enabled bundle configures only the public status entrypoint', async () => {
  const mock = fixture({ statusEdgeCache: true });
  await run(['update', '--account', account, '--worker', 'croncoil', '--expect-worker-tag', 'tag-a', '--yes'], mock.dependencies);
  assert.equal(mock.active(), candidate);
});

test('offline CLI dry run skips workers with no bindings and refuses stale identity', async () => {
  const mock = fixture({ multi: true, unboundWorker: true });
  const answers = ['1', '', '2'];
  mock.dependencies.io.interactive = true;
  mock.dependencies.io.ask = async () => answers.shift();
  const progress = [];
  mock.dependencies.io.stage = (label, operation) => operation(line => progress.push(line));
  await run(['update', '--dry-run'], mock.dependencies);
  assert.deepEqual(answers, []);
  assert.deepEqual(progress, ['Inspected 1/3 Workers.', 'Inspected 2/3 Workers.', 'Inspected 3/3 Workers.']);
  assert.ok(mock.lines.includes('Found 2 CronCoil installations among 3 Workers.'));
  assert.ok(mock.lines.includes('Worker: croncoil-test (tag-test)'));
  assert.ok(mock.lines.includes('Dashboard: https://croncoil-test.personal.workers.dev'));
  assert.doesNotMatch(mock.lines.join('\n'), /unbound-worker/);
  assert.deepEqual(mock.writes, []);
  await assert.rejects(run(['update', '--account', other, '--worker', 'croncoil', '--expect-worker-tag', 'tag-a', '--yes'],
    mock.dependencies), /identity/);
  mock.records.set(account + 'croncoil', { tag: 'deleted-worker', uuid });
  await assert.rejects(run(update, mock.dependencies), /Saved Worker identity/);
  assert.deepEqual(mock.writes, []);
});

test('typing a Worker name checks only that Worker and still verifies the installation', async () => {
  const mock = fixture({ multi: true, unboundWorker: true });
  const inspected = [];
  const { fetcher } = mock.dependencies;
  mock.dependencies.fetcher = (url, init) => {
    const path = new URL(url).pathname;
    if (path.endsWith('/deployments')) inspected.push(path.split('/').at(-2));
    return fetcher(url, init);
  };
  mock.dependencies.io.interactive = true;
  mock.dependencies.io.ask = async prompt => {
    assert.match(prompt, /Worker name.*press Enter/);
    return 'croncoil-test';
  };
  const dryRun = ['update', '--account', account, '--dry-run'];
  await run(dryRun, mock.dependencies);
  assert.deepEqual(inspected, ['croncoil-test']);
  assert.ok(mock.lines.includes('Worker: croncoil-test (tag-test)'));
  assert.ok(mock.lines.includes('Dashboard: https://croncoil-test.personal.workers.dev'));
  mock.dependencies.io.ask = async () => { throw new Error('Unexpected interactive prompt'); };
  await assert.rejects(run([...dryRun, '--worker', 'unbound-worker'], mock.dependencies), /not a managed CronCoil/);
  assert.deepEqual(inspected, ['croncoil-test', 'unbound-worker']);
  assert.deepEqual(mock.writes, []);
});

test('terminal stages clear before the next prompt and use plain output when redirected', async () => {
  const printed = [], frames = [];
  const io = { interactive: true, print: line => printed.push(line) };
  const stream = { isTTY: true, columns: 50, write: line => frames.push(line) };
  const signals = process.listenerCount('SIGINT');
  const show = stageOutput(io, stream, { NO_COLOR: '1' });
  await show('Starting', async update => {
    update('Finished');
    await new Promise(resolve => setTimeout(resolve, 150));
  });
  assert.equal(printed.at(-1), '[OK] Finished');
  assert.ok(frames.some(frame => frame.includes('Finished')));
  assert.match(frames.at(-1), /^\r +\r$/);
  await assert.rejects(show('Health check', async () => { throw new Error('Unavailable'); }), /Unavailable/);
  assert.equal(printed.at(-1), '[Failed] Health check');
  assert.equal(process.listenerCount('SIGINT'), signals);
  const count = frames.length;
  await stageOutput(io, { ...stream, isTTY: false }, {})('Writing a report', async () => {});
  assert.equal(printed.at(-1), 'Writing a report');
  assert.equal(frames.length, count);
  assert.ok([...frames, ...printed].every(line => !line.includes('\u001b')));
});

test('invalid GitHub releases, metadata, and installations fail before writes', async () => {
  for (const [options, reason] of [
    [{ mutable: true }, /immutable/], [{ prerelease: true }, /published, immutable/],
    [{ missingBundle: true }, /missing a verified bundle/],
    [{ metadata: { schema: 2 } }, /unsupported.*schema/i],
    [{ metadata: { minCli: '1.0.0' } }, /CLI 1\.0\.0 or newer/],
    [{ metadata: { minSource: '0.2.1' } }, /does not support/],
    [{ metadata: { version: '0.3.1' } }, /invalid.*metadata/i],
    [{ badMetadataDigest: true }, /digest mismatch for release\.json/],
    [{ badDigest: true }, /digest mismatch/],
    [{ untrustedRedirect: true }, /unexpected GitHub release asset redirect/i],
    [{ split: true }, /split/], [{ unmanaged: true }, /managed/],
  ]) {
    const mock = fixture(options);
    await assert.rejects(run(update, mock.dependencies), reason);
    assert.deepEqual(mock.writes, []);
  }
});

test('failed asset or binding checks, protected candidate health and concurrent changes block promotion', async () => {
  for (const [options, reason] of [
    [{ assetFails: true }, /HTTP 500/], [{ bindingChanged: true }, /binding/],
    [{ previewFails: true }, /Version URL/], [{ concurrent: true }, /Active deployment changed/],
  ]) {
    const mock = fixture(options);
    if (options.previewFails) Object.assign(mock.dependencies.env, { CF_ACCESS_CLIENT_ID: 'fixture', CF_ACCESS_CLIENT_SECRET: 'fixture' });
    await assert.rejects(run(update, mock.dependencies), reason);
    assert.ok(!mock.writes.some(path => path.endsWith('/deployments')));
    assert.equal(mock.active(), options.concurrent ? 'external' : 'baseline');
  }
});

test('confirmed live failure restores the previous version and permits another update', async () => {
  const options = { healthFails: true };
  const mock = fixture(options);
  await assert.rejects(run(update, mock.dependencies), /Restored 0.2.0/);
  assert.equal(mock.active(), 'baseline');
  options.healthFails = false;
  await run(update, mock.dependencies);
  assert.equal(mock.active(), candidate.replace('7f9de777', '7f9de778'));
});

test('scheduler readiness is checked on live traffic and a confirmed failure rolls back', async () => {
  const options = { metadata: { schedulerHealth: true }, schedulerFails: true };
  const mock = fixture(options);
  Object.assign(mock.dependencies.env, { CF_ACCESS_CLIENT_ID: 'fixture', CF_ACCESS_CLIENT_SECRET: 'fixture' });
  await assert.rejects(run(update, mock.dependencies), /Restored 0.2.0/);
  assert.equal(mock.active(), 'baseline');
  assert.deepEqual(mock.probes[0], { pending: true, deep: false });
  assert.ok(mock.probes.slice(1).every(probe => !probe.pending && probe.deep));

  options.schedulerFails = false;
  await run(update, mock.dependencies);
  assert.equal(mock.active(), candidate.replace('7f9de777', '7f9de778'));
});

test('a shallow reply cannot confirm a release that advertises scheduler readiness', async () => {
  const mock = fixture({ metadata: { schedulerHealth: true }, omitSchedulerHealth: true });
  await assert.rejects(run(update, mock.dependencies), /Live update could not be verified/);
  assert.equal(mock.active(), candidate);
});

test('a pinned Worker update uses its exact GitHub release regardless of Latest', async () => {
  for (const [options, latest] of [[{ latest: '0.4.0' }, '0.4.0'], [{ noLatest: true }, 'unavailable']]) {
    const mock = fixture({ ...options, metadata: { optionalField: true } });
    await run([...update, '--release', release], mock.dependencies);
    assert.equal(mock.active(), candidate);
    assert.ok(mock.lines.includes('Latest Worker release: ' + latest));
    assert.match(mock.lines.join('\n'), /Updated to 0\.3\.0/);
  }
  const mock = fixture();
  await assert.rejects(run([...update, '--release', '9.9.9'], mock.dependencies), /v9\.9\.9 was not found/);
  assert.deepEqual(mock.writes, []);
});
const fileExists = path => access(path).then(() => true, () => false);
const tempRoot = async t => {
  const root = await mkdtemp(join(tmpdir(), 'croncoil-cli-test-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  return { root, env: { LOCALAPPDATA: root, XDG_CONFIG_HOME: root } };
};

test('protected live health keeps a candidate pending until a rerun verifies it', async () => {
  const mock = fixture({ protectedLive: true });
  await assert.rejects(run(update, mock.dependencies), /unavailable or protected.*remains live pending verification/);
  assert.equal(mock.active(), candidate);
  let record = mock.records.get(account + 'croncoil');
  assert.equal(record.pendingVerification, true);
  assert.equal(record.candidate, candidate);
  assert.equal(record.previous, 'baseline');
  assert.ok(record.promoted);
  const writes = mock.writes.length;

  await run([...update, '--dry-run'], mock.dependencies);
  assert.match(mock.lines.at(-2), /Update verification is pending for 0\.3\.0/);
  assert.equal(mock.writes.length, writes);

  await assert.rejects(run(update, mock.dependencies), /remains live pending verification/);
  assert.equal(mock.active(), candidate);
  assert.equal(mock.writes.length, writes);

  Object.assign(mock.dependencies.env, { CF_ACCESS_CLIENT_ID: 'fixture', CF_ACCESS_CLIENT_SECRET: 'fixture' });
  await run(update, mock.dependencies);
  record = mock.records.get(account + 'croncoil');
  assert.equal(record.pendingVerification, undefined);
  assert.ok(record.verifiedAt);
  assert.equal(mock.active(), candidate);
  assert.equal(mock.writes.length, writes);
  assert.match(mock.lines.join('\n'), /Verified 0\.3\.0/);
  assert.match(mock.lines.at(-2), /already on 0\.3\.0/);
});

test('a crashing candidate is rolled back only with confirmed ownership and can be retried', async () => {
  const options = { crashLive: true };
  const mock = fixture(options);
  await assert.rejects(run(update, mock.dependencies), /candidate health check failed.*Restored 0\.2\.0/);
  assert.equal(mock.active(), 'baseline');
  let record = mock.records.get(account + 'croncoil');
  assert.equal(record.pendingVerification, undefined);
  assert.ok(record.rolledBackAt);

  options.crashLive = false;
  await run(update, mock.dependencies);
  assert.equal(mock.active(), candidate.replace('7f9de777', '7f9de778'));
  record = mock.records.get(account + 'croncoil');
  assert.ok(record.verifiedAt);
});

test('an externally superseded candidate is not rolled back during verification', async () => {
  const mock = fixture({ externalOnLiveProbe: true });
  await assert.rejects(run(update, mock.dependencies), /could not be rolled back safely/);
  assert.equal(mock.active(), 'external');
  assert.equal(mock.writes.filter(path => path.endsWith('/deployments')).length, 1);
  const record = mock.records.get(account + 'croncoil');
  assert.equal(record.pendingVerification, true);
  assert.equal(record.candidate, candidate);
});

test('a pending record for a superseded deployment is cleared before updating', async () => {
  const options = { protectedLive: true };
  const mock = fixture(options);
  await assert.rejects(run(update, mock.dependencies), /remains live pending verification/);
  mock.setActive('baseline');
  const writes = mock.writes.length;
  await run([...update, '--dry-run'], mock.dependencies);
  assert.equal(mock.writes.length, writes);
  assert.equal(mock.records.get(account + 'croncoil').pendingVerification, true);

  options.protectedLive = false;
  await run(update, mock.dependencies);
  const record = mock.records.get(account + 'croncoil');
  assert.equal(record.pendingVerification, undefined);
  assert.ok(record.verifiedAt);
  assert.match(mock.lines.join('\n'), /Updated to 0\.3\.0/);
  assert.equal(mock.active(), candidate.replace('7f9de777', '7f9de778'));
});

test('fresh deploy quarantines an unusable backup before generating credentials', async () => {
  const mock = fixture({ empty: true });
  mock.backups.set(account + 'croncoil', { CRONCOIL_OWNER_TOKEN: 'short', CRONCOIL_ENCRYPTION_KEY: 'bad' });
  await run(deploy, mock.dependencies);
  assert.equal(mock.quarantined.length, 1);
  assert.equal(mock.quarantined[0].CRONCOIL_OWNER_TOKEN, 'short');
  const keys = mock.backups.get(account + 'croncoil');
  assert.match(keys.CRONCOIL_OWNER_TOKEN, /^[\w-]{43}$/);
  assert.match(keys.CRONCOIL_ENCRYPTION_KEY, /^[A-Za-z0-9+/]{43}=$/);
  assert.equal(mock.records.get(account + 'croncoil').tag, 'new-tag');
});

test('pending recovery refuses to report a missing or corrupted credentials backup', async () => {
  for (const corruption of ['missing', 'invalid', 'unreadable']) {
    const mock = fixture({ empty: true });
    mock.dependencies.failFirstDeploy = true;
    await assert.rejects(run(deploy, mock.dependencies), /Deploy response lost/);
    assert.equal(mock.records.get(account + 'croncoil').pending, true);
    if (corruption === 'missing') mock.backups.delete(account + 'croncoil');
    else if (corruption === 'invalid') mock.backups.set(account + 'croncoil', {
      CRONCOIL_OWNER_TOKEN: 'short', CRONCOIL_ENCRYPTION_KEY: 'bad',
    });
    else mock.backups.set(account + 'croncoil', 'unreadable');

    const linesBefore = mock.lines.length;
    await assert.rejects(run(deploy, mock.dependencies), /missing or invalid.*cannot be recovered.*deploy again with a new Worker name/s);
    assert.equal(mock.lines.slice(linesBefore).some(line => /Deployment verified|Credentials backup:/.test(line)), false);
    assert.equal(mock.records.get(account + 'croncoil').pending, true);
    assert.equal(mock.records.get(account + 'croncoil').tag, undefined);
    assert.equal(mock.writes.filter(path => path === 'wrangler deploy').length, 1);

    mock.backups.set(account + 'croncoil', {
      CRONCOIL_OWNER_TOKEN: randomBytes(32).toString('base64url'),
      CRONCOIL_ENCRYPTION_KEY: Buffer.alloc(32, 7).toString('base64'),
    });
    await run(deploy, mock.dependencies);
    assert.equal(mock.records.get(account + 'croncoil').tag, 'new-tag');
    assert.equal(mock.lines.at(-2), 'Credentials backup: local-backup.json');
  }
});

test('local state writes backups and records atomically with owner-only files and quarantine', async t => {
  const { env } = await tempRoot(t);
  const state = localState(env);
  const id = 'a'.repeat(32);
  let backupPath, lockPath, recordPath;
  await state.lock(id, 'croncoil', async journal => {
    backupPath = journal.backup;
    recordPath = journal.backup.replace(/\.secrets\.json$/, '.json');
    lockPath = join(dirname(journal.backup), 'croncoil.lock');
    const lock = JSON.parse(await readFile(lockPath, 'utf8'));
    assert.deepEqual({ ...lock, token: undefined }, {
      version: 1, pid: process.pid, hostname: hostname(), createdAt: lock.createdAt, token: undefined,
    });
    assert.ok(Number.isFinite(lock.createdAt));
    assert.match(lock.token, /^[0-9a-f-]{36}$/);
    assert.equal(await journal.readBackup(), null);
    await journal.saveBackup({ CRONCOIL_OWNER_TOKEN: 'first' });
    assert.deepEqual(await journal.readBackup(), { CRONCOIL_OWNER_TOKEN: 'first' });
    await assert.rejects(journal.saveBackup({ CRONCOIL_OWNER_TOKEN: 'second' }), error => error.code === 'EEXIST');
    assert.deepEqual(await journal.readBackup(), { CRONCOIL_OWNER_TOKEN: 'first' });
    assert.equal(await journal.readRecord(), null);
    await journal.saveRecord({ version: 1 });
    await journal.saveRecord({ version: 2 });
    assert.deepEqual(await journal.readRecord(), { version: 2 });
    if (process.platform !== 'win32') {
      assert.equal((await stat(backupPath)).mode & 0o077, 0);
      assert.equal((await stat(recordPath)).mode & 0o077, 0);
    }
    await assert.rejects(state.lock(id, 'croncoil', async () => {}), /still running/);
    await writeFile(backupPath, '{corrupt');
    const moved = await journal.quarantineBackup();
    assert.match(moved, /\.secrets\.json\.invalid-\d+$/);
    assert.equal(await readFile(moved, 'utf8'), '{corrupt');
    assert.equal(await journal.readBackup(), null);
  });
  assert.equal(await fileExists(lockPath), false);
  assert.deepEqual(await state.readRecord(id, 'croncoil'), { version: 2 });
});

test('local state stores user config atomically with owner-only permissions', async t => {
  const { root, env } = await tempRoot(t);
  const state = localState(env);
  assert.equal(await state.readConfig(), null);
  await state.saveConfig({ version: 1, logArchive: true });
  assert.deepEqual(await state.readConfig(), { version: 1, logArchive: true });
  await state.saveConfig({ version: 1, logArchive: false });
  assert.deepEqual(await state.readConfig(), { version: 1, logArchive: false });
  const path = join(root, process.platform === 'win32' ? 'CronCoil' : 'croncoil', 'config.json');
  assert.equal(await fileExists(path), true);
  if (process.platform !== 'win32') assert.equal((await stat(path)).mode & 0o077, 0);
});

test('stale locks are recovered only for dead local owners with valid metadata', async t => {
  const { env } = await tempRoot(t);
  const state = localState(env);
  const id = 'b'.repeat(32);
  let lockPath;
  await state.lock(id, 'croncoil', async journal => {
    lockPath = join(dirname(journal.backup), 'croncoil.lock');
  });
  assert.equal(await fileExists(lockPath), false);
  const exited = spawn(process.execPath, ['-e', 'process.exit(0)']);
  await new Promise((resolve, reject) => {
    exited.once('error', reject);
    exited.once('exit', resolve);
  });
  const deadPid = exited.pid;
  const metadata = (extra = {}) => ({
    version: 1, pid: deadPid, hostname: hostname(), createdAt: Date.now(), token: 'dead-token', ...extra,
  });
  await writeFile(lockPath, JSON.stringify(metadata()));
  let recoveredToken;
  await state.lock(id, 'croncoil', async () => {
    const lock = JSON.parse(await readFile(lockPath, 'utf8'));
    recoveredToken = lock.token;
    assert.equal(lock.pid, process.pid);
  });
  assert.ok(recoveredToken && recoveredToken !== 'dead-token');
  assert.equal(await fileExists(lockPath), false);

  for (const [raw, reason] of [
    ['', /no recoverable owner metadata/],
    [JSON.stringify(metadata({ hostname: hostname() + '-other' })), /owned by/],
    [JSON.stringify(metadata({ pid: process.pid })), /still running/],
    [JSON.stringify(metadata({ createdAt: Date.now() + 3_600_000 })), /future/],
  ]) {
    await writeFile(lockPath, raw);
    await assert.rejects(state.lock(id, 'croncoil', async () => {}), reason);
    assert.equal(await readFile(lockPath, 'utf8'), raw);
  }
  await rm(lockPath, { force: true });
});

test('abrupt termination leaves a conservatively recoverable lock and stale temp directory', async t => {
  const { root, env } = await tempRoot(t);
  const id = 'c'.repeat(32);
  const helper = join(root, 'holder.mjs');
  await writeFile(helper, [
    `import { localState, withTemp } from ${JSON.stringify(moduleUrl('local.mjs').href)};`,
    `const state = localState(${JSON.stringify(env)});`,
    'await withTemp(async directory => {',
    `  await state.lock(${JSON.stringify(id)}, 'croncoil', async journal => {`,
    '    console.log(JSON.stringify({ directory, backup: journal.backup }));',
    '    setInterval(() => {}, 1000);',
    '    await new Promise(() => {});',
    '  });',
    '});',
  ].join('\n'));
  const child = spawn(process.execPath, [helper], { stdio: ['ignore', 'pipe', 'pipe'] });
  const stderr = [];
  child.stderr.on('data', chunk => stderr.push(chunk));
  const exited = new Promise(resolve => child.once('exit', (code, signal) => resolve({ code, signal })));
  const info = await new Promise((resolve, reject) => {
    let buffer = '';
    child.stdout.on('data', chunk => {
      buffer += chunk;
      const end = buffer.indexOf('\n');
      if (end >= 0) resolve(JSON.parse(buffer.slice(0, end)));
    });
    child.once('error', reject);
    exited.then(({ code }) => reject(new Error('holder exited early (' + code + '): ' + Buffer.concat(stderr))));
  });
  const lockPath = join(dirname(info.backup), 'croncoil.lock');
  assert.equal(await fileExists(lockPath), true);
  assert.equal(await fileExists(info.directory), true);
  child.kill('SIGKILL');
  await exited;
  assert.equal(await fileExists(lockPath), true);
  assert.equal(await fileExists(info.directory), true);

  const state = localState(env);
  await withTemp(async () => {
    assert.equal(await fileExists(info.directory), false);
    await state.lock(id, 'croncoil', async () => {
      const lock = JSON.parse(await readFile(lockPath, 'utf8'));
      assert.equal(lock.pid, process.pid);
      assert.notEqual(lock.token, 'dead-token');
    });
  });
  assert.equal(await fileExists(lockPath), false);
});

test('subprocesses are bounded and sanitized, and cleanup terminates active children', async () => {
  assert.equal(await runProcess(process.execPath, ['-e', 'process.stdout.write("hello")']), 'hello');
  await assert.rejects(runProcess(process.execPath, ['-e', 'process.exitCode = 3'], { label: 'probe' }),
    /^Error: probe failed \(exit 3\)$/);
  const noisy = await runProcess(process.execPath,
    ['-e', 'process.stderr.write("\\u001b[31mboom\\u001b[0m\\u0007"); process.exit(2)'], { label: 'probe' })
    .catch(error => error);
  assert.equal(noisy.message, 'probe failed (exit 2): boom');
  await assert.rejects(runProcess(process.execPath, ['-e', 'setInterval(() => {}, 1000)'],
    { timeoutMs: 200, label: 'slow' }), /^Error: slow timed out after 1s$/);
  await assert.rejects(runProcess(process.execPath,
    ['-e', 'process.stdout.write("x".repeat(4096)); setInterval(() => {}, 1000)'],
    { outputLimit: 1024, label: 'loud' }), /^Error: loud output limit exceeded$/);

  const idle = runProcess(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { label: 'idle' })
    .catch(error => error);
  await new Promise(resolve => setTimeout(resolve, 100));
  await cleanupCliResources();
  assert.match((await idle).message, /^idle failed/);
});

test('cleanup releases active locks and temporary directories after an interrupt', async t => {
  const { env } = await tempRoot(t);
  const state = localState(env);
  const id = 'd'.repeat(32);
  let tempDir, lockPath;
  await withTemp(async directory => {
    tempDir = directory;
    await state.lock(id, 'croncoil', async journal => {
      lockPath = join(dirname(journal.backup), 'croncoil.lock');
      await cleanupCliResources();
    });
  });
  assert.equal(await fileExists(tempDir), false);
  assert.equal(await fileExists(lockPath), false);
});

test('interrupting an animated stage lets finally run and restores the signal listener', async () => {
  const printed = [], frames = [];
  const io = { interactive: true, print: line => printed.push(line) };
  const stream = { isTTY: true, columns: 40, write: line => frames.push(line) };
  const listeners = process.listenerCount('SIGINT');
  const exitCode = process.exitCode;
  try {
    const show = stageOutput(io, stream, {});
    await show('Working', async () => {
      await new Promise(resolve => setTimeout(resolve, 20));
      process.emit('SIGINT');
      await new Promise(resolve => setTimeout(resolve, 20));
    });
  } finally {
    process.exitCode = exitCode;
  }
  assert.equal(process.listenerCount('SIGINT'), listeners);
  assert.equal(printed.at(-1), '[OK] Working');
  assert.match(frames.at(-1), /^\r +\r$/);
});

test('the installed interrupt handler cleans temporary state, locks, and exits with status 130', async t => {
  const { root, env } = await tempRoot(t);
  const id = 'e'.repeat(32);
  const helper = join(root, 'interrupt.mjs');
  await writeFile(helper, [
    `import { installSignalHandlers, localState, withTemp } from ${JSON.stringify(moduleUrl('local.mjs').href)};`,
    `const state = localState(${JSON.stringify(env)});`,
    'installSignalHandlers();',
    'await withTemp(async directory => {',
    `  await state.lock(${JSON.stringify(id)}, 'croncoil', async journal => {`,
    '    console.log(JSON.stringify({ directory, backup: journal.backup }));',
    "    setTimeout(() => process.emit('SIGINT'), 30);",
    '    await new Promise(() => {});',
    '  });',
    '});',
  ].join('\n'));
  const child = spawn(process.execPath, [helper], { stdio: ['ignore', 'pipe', 'pipe'] });
  const stderr = [];
  child.stderr.on('data', chunk => stderr.push(chunk));
  const exited = new Promise(resolve => child.once('exit', (code, signal) => resolve({ code, signal })));
  const info = await new Promise((resolve, reject) => {
    let buffer = '';
    child.stdout.on('data', chunk => {
      buffer += chunk;
      const end = buffer.indexOf('\n');
      if (end >= 0) resolve(JSON.parse(buffer.slice(0, end)));
    });
    child.once('error', reject);
    exited.then(({ code }) => reject(new Error('helper exited early (' + code + '): ' + Buffer.concat(stderr))));
  });
  const lockPath = join(dirname(info.backup), 'croncoil.lock');
  const result = await exited;
  assert.equal(result.code, 130, Buffer.concat(stderr).toString());
  assert.equal(await fileExists(lockPath), false);
  assert.equal(await fileExists(info.directory), false);
});
