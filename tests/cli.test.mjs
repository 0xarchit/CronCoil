import assert from 'node:assert/strict';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { test } from 'node:test';

const directory = process.env.CRONCOIL_TEST_CLI_DIR ?? new URL('../cli/', import.meta.url);
const moduleUrl = name => typeof directory === 'string' ? pathToFileURL(resolve(directory, name)) : new URL(name, directory);
const { run } = await import(moduleUrl('commands.mjs'));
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
const bindings = (version, install = uuid) => ({
  CRONCOIL_INSTALL_ID: plain(install), CRONCOIL_RELEASE: plain(version), ASSETS: { type: 'assets' },
  SCHEDULER: { type: 'durable_object_namespace', class_name: 'Scheduler', namespace_id: 'object-namespace' },
  CRONCOIL_OWNER_TOKEN: { type: 'secret_text' }, CRONCOIL_ENCRYPTION_KEY: { type: 'secret_text' },
  CRONCOIL_PROXY_RELAY_TOKEN: { type: 'secret_text' },
});

function fixture(opts = {}) {
  const blob = JSON.stringify({ ...bundle, statusEdgeCache: opts.statusEdgeCache });
  const writes = [], lines = [], probes = [], assetHashes = [], records = new Map(), backups = new Map();
  const workers = new Map([[account, [{ id: 'croncoil', tag: 'tag-a' }]], [other, [{ id: 'croncoil', tag: 'tag-b' }]]]);
  if (opts.empty) workers.set(account, []);
  if (opts.multi) workers.get(account).push({ id: 'croncoil-test', tag: 'tag-test' });
  if (opts.unboundWorker) workers.get(account).unshift({ id: 'unbound-worker', tag: 'tag-unbound' });
  let current = 'baseline';
  let deployment = 'deployment-a';
  let uuidOnWorker = uuid;
  let stageCounter = 0;
  let lostReply = opts.lostReply;
  const yes = value => Response.json({ success: true, result: value });
  const error = status => Response.json({ success: false, errors: [{ code: 1000 }] }, { status });
  const staged = new Map();
  const state = {
    readRecord: async (id, name) => records.get(id + name),
    lock: async (id, name, scope) => scope({
      backup: 'local-backup.json', readRecord: async () => records.get(id + name),
      readBackup: async () => backups.get(id + name), saveBackup: async value => backups.set(id + name, value),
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
        const pending = [...staged.keys()].some(version => url.hostname.startsWith(version.slice(0, 8) + '-'));
        const newVersion = pending || staged.has(current) || current === 'first';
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
      if (path.endsWith('/assets-upload-session')) {
        assetHashes.push(Object.values(JSON.parse(init.body).manifest)[0].hash);
        return yes({ jwt: 'asset-jwt', buckets: [assetHashes.slice(-1)] });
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
        const next = bindings(release);
        if (opts.bindingChanged) next.SCHEDULER.namespace_id = 'other-namespace';
        staged.set(version, next);
        if (opts.concurrent) { deployment = 'external-deployment'; current = 'external'; }
        return yes({ id: version });
      }
      if (/\/versions\/[^/]+$/.test(path)) {
        if (path.includes('/unbound-worker/')) return yes({ compatibility_flags: [] });
        const version = path.split('/').at(-1);
        const source = staged.get(version) ?? bindings(version === 'first' ? release : original, uuidOnWorker);
        if (opts.unmanaged) delete source.CRONCOIL_INSTALL_ID;
        return yes({ bindings: Object.entries(source).map(([name, value]) => ({ name, ...value })), compatibility_flags: [] });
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
      workers.get(account).push({ id: opts.name, tag: 'new-tag' });
      uuidOnWorker = opts.uuid;
      current = 'first';
      if (dependencies.failFirstDeploy) throw new Error('Deploy response lost');
    },
  };
  return { dependencies, writes, lines, probes, records, backups, active: () => current };
}

const byAccount = ['--account', account, '--worker', 'croncoil'];
const deploy = ['deploy', ...byAccount, '--yes'];
const update = ['update', ...byAccount, '--expect-worker-tag', 'tag-a', '--yes'];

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
  assert.deepEqual(mock.writes, ['wrangler deploy']);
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

test('packed update uses the sign-in credential, preserves bindings, and reconciles a lost promotion reply', async () => {
  const mock = fixture({ lostReply: true });
  await run(update, mock.dependencies);
  assert.equal(mock.active(), candidate);
  assert.match(mock.lines.join('\n'), /candidate version while the current version stays live/);
  assert.match(mock.lines.join('\n'), /Updated to 0.3.0/);
  assert.equal(mock.writes.length, 4);
  await run(update, mock.dependencies);
  assert.equal(mock.writes.length, 4);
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
