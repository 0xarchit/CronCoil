import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { test } from 'node:test';
import { canaryRepositories, distributeRelease, proposeRelease, pushRelease, rolloutRepositories, selectCandidateRelease,
  selectPublishedRelease } from '../scripts/distribute-release.mjs';
import { git, prepareRelease, readRelease, releaseFile, upstream } from '../scripts/release-patch.mjs';

const gitText = (cwd, ...args) => git(cwd, args).toString().trim();
const initialMigration = { tag: 'v1', new_sqlite_classes: ['Scheduler'] };
const config = (name, newer = false) => ({
  name, compatibility_date: newer ? '2026-11-28' : '2026-11-27',
  durable_objects: { bindings: [{ name: 'SCHEDULER', class_name: 'Scheduler' }] },
  ...(newer ? { previews: { durable_objects: { bindings: [{ name: 'SCHEDULER', class_name: 'Scheduler' }] } } } : {}),
  migrations: [initialMigration, ...(newer ? [{ tag: 'v2', new_sqlite_classes: ['Extra'] }] : [])],
});

function write(cwd, file, text) {
  const path = join(cwd, file);
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, `${typeof text === 'string' ? text : JSON.stringify(text, null, 2)}\n`);
}

function commit(cwd, message) {
  gitText(cwd, 'add', '.');
  gitText(cwd, 'commit', '--quiet', '-m', message);
  return gitText(cwd, 'rev-parse', 'HEAD');
}

function fixture(t, { conflict = false, rename = false, importBetweenTags = false, newSecret = false } = {}) {
  const root = mkdtempSync(join(tmpdir(), 'croncoil-release-test-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const [source, installed] = ['upstream', 'installed'].map(name => {
    const cwd = join(root, name);
    mkdirSync(cwd);
    gitText(cwd, 'init', '--quiet', '-b', 'main');
    gitText(cwd, 'config', 'user.name', 'CronCoil test');
    gitText(cwd, 'config', 'user.email', 'test@example.com');
    gitText(cwd, 'config', 'core.autocrlf', 'false');
    write(cwd, releaseFile, { source: upstream, version: '0.9.0' });
    write(cwd, 'scheduler.txt', 'initial');
    return cwd;
  });
  write(source, 'wrangler.jsonc', config('croncoil'));
  write(source, '.github/workflows/test.yml', 'upstream workflow');
  const first = commit(source, 'Initial release');
  gitText(source, 'tag', 'v0.9.0');
  if (importBetweenTags) {
    write(source, 'scheduler.txt', 'upstream change already in the import');
    commit(source, 'Change on main while the release marker still says 0.9.0');
  }
  write(source, releaseFile, { source: upstream, version: '0.10.0' });
  write(source, 'scheduler.txt', 'upgraded');
  write(source, '.github/workflows/test.yml', 'updated upstream workflow');
  write(source, 'wrangler.jsonc', { ...config(rename ? 'new-name' : 'croncoil', true),
    ...(newSecret ? { secrets: { required: ['NEW_PRODUCTION_SECRET'] } } : {}) });
  const target = commit(source, 'Upgraded release');
  gitText(source, 'tag', 'v0.10.0');
  write(installed, 'wrangler.jsonc', config(rename ? 'croncoil' : 'my-worker'));
  write(installed, '.github/workflows/test.yml', 'installation workflow');
  if (importBetweenTags) write(installed, 'scheduler.txt', 'upstream change already in the import');
  else write(installed, 'local.txt', 'installation edit');
  if (conflict) write(installed, 'scheduler.txt', 'local edit');
  const base = commit(installed, 'Independent Cloudflare import');
  gitText(installed, 'fetch', '--tags', '--', source, 'refs/heads/main');
  return { source, installed, base, first, target };
}

test('release patches update independent imports and keep Worker config and local files', t => {
  const { installed, base, first, target } = fixture(t);
  assert.throws(() => gitText(installed, 'merge-base', base, first), { status: 1 });
  const author = { name: 'croncoil-updates[bot]', email: 'croncoil-updates@croncoil.invalid' };
  const candidate = prepareRelease(installed, base, target, '0.10.0', author);
  assert.equal(gitText(installed, 'rev-parse', `${candidate}^`), base);
  assert.equal(gitText(installed, 'show', '-s', '--format=%an <%ae>', candidate), `${author.name} <${author.email}>`);
  assert.equal(gitText(installed, 'show', `${candidate}:scheduler.txt`), 'upgraded');
  assert.equal(gitText(installed, 'show', `${candidate}:local.txt`), 'installation edit');
  assert.equal(gitText(installed, 'show', `${candidate}:.github/workflows/test.yml`), 'installation workflow');
  assert.deepEqual(JSON.parse(gitText(installed, 'show', `${candidate}:wrangler.jsonc`)), config('my-worker', true));
  assert.equal(readRelease(installed, candidate), '0.10.0');
  assert.equal(prepareRelease(installed, candidate, target, '0.10.0'), null);
  assert.equal(prepareRelease(installed, candidate, first, '0.9.0'), null);
  assert.equal(gitText(installed, 'rev-parse', 'HEAD'), base);
  assert.equal(gitText(installed, 'status', '--porcelain'), '');
});

test('conflicts, identity changes and new required secrets leave the installed tree alone', t => {
  for (const [options, error] of [
    [{ conflict: true }, /Local source changes conflict/],
    [{ rename: true }, /Worker identity/],
    [{ newSecret: true }, /new production secret/],
  ]) {
    const { installed, base, target } = fixture(t, options);
    assert.throws(() => prepareRelease(installed, base, target, '0.10.0'), error);
    assert.equal(gitText(installed, 'rev-parse', 'HEAD'), base);
    assert.equal(gitText(installed, 'status', '--porcelain'), '');
  }
});

test('an exact upstream import between tags advances from its actual source snapshot', t => {
  const { installed, base, target } = fixture(t, { importBetweenTags: true });
  const candidate = prepareRelease(installed, base, target, '0.10.0');
  assert.equal(gitText(installed, 'rev-parse', `${candidate}^`), base);
  assert.equal(gitText(installed, 'show', `${candidate}:scheduler.txt`), 'upgraded');
  assert.equal(gitText(installed, 'show', `${candidate}:.github/workflows/test.yml`), 'installation workflow');
  assert.deepEqual(JSON.parse(gitText(installed, 'show', `${candidate}:wrangler.jsonc`)), config('my-worker', true));
  assert.equal(readRelease(installed, candidate), '0.10.0');
});

test('release pushes publish a candidate without changing the production branch', t => {
  const { installed, base, target } = fixture(t);
  const remote = join(dirname(installed), 'remote.git');
  gitText(installed, 'clone', '--quiet', '--bare', '.', remote);
  const candidate = prepareRelease(installed, base, target, '0.10.0');
  write(installed, 'owner-edit.txt', 'created while an update was prepared');
  const newBase = commit(installed, 'Installation owner edit');
  gitText(installed, 'push', '--', remote, 'HEAD:refs/heads/main');
  pushRelease(installed, remote, base, candidate, '0.10.0');
  assert.equal(gitText(remote, 'rev-parse', 'refs/heads/main'), newBase);
  assert.equal(gitText(remote, 'rev-parse', 'refs/heads/croncoil/update-v0.10.0'), candidate);
  const reviewed = prepareRelease(installed, newBase, target, '0.10.0');
  assert.throws(() => pushRelease(installed, remote, newBase, reviewed, '0.10.0'));
  assert.equal(gitText(remote, 'rev-parse', 'refs/heads/main'), newBase);
});

test('release proposals are idempotent and leave an unmerged candidate off main', async t => {
  const { installed, base, target } = fixture(t);
  const remote = join(dirname(installed), 'remote.git');
  gitText(installed, 'clone', '--quiet', '--bare', '.', remote);
  const commit = prepareRelease(installed, base, target, '0.10.0');
  let published;
  let writes = 0;
  const options = {
    cwd: installed, remote, base, commit, version: '0.10.0', name: 'example/installation',
    bot: 'croncoil-updates[bot]', token: 'fixture',
    request: async (path, _token, { body } = {}) => {
      if (path.includes('?state=open&base=main&')) return [];
      if (!body) {
        assert.match(path, /\/pulls\?state=all&base=main&head=/);
        return published ? [{ user: { login: 'croncoil-updates[bot]' } }] : [];
      }
      writes++;
      assert.equal(body.head, 'croncoil/update-v0.10.0');
      assert.equal(body.base, 'main');
      assert.match(body.body, /Check CronCoil.*GitHub Actions/);
      assert.match(body.body, /previews.*installation update setup/);
      assert.equal(gitText(remote, 'rev-parse', 'refs/heads/' + body.head), commit);
      if (writes === 1) throw new Error('Pull request permission was denied');
      published = body;
    },
  };
  await assert.rejects(proposeRelease(options), /permission was denied/);
  assert.equal(await proposeRelease(options), 'updated');
  assert.equal(await proposeRelease(options), 'skipped');
  assert.equal(writes, 2);
  assert.equal(gitText(remote, 'rev-parse', 'refs/heads/main'), base);
});

test('a new release waits while an older App proposal is open', async () => {
  let requests = 0;
  const result = await proposeRelease({
    version: '0.10.0', name: 'example/installation', bot: 'croncoil-updates[bot]', token: 'fixture',
    request: async path => {
      requests++;
      if (path.includes('?state=all&')) return [];
      assert.match(path, /\?state=open&base=main&/);
      return [{ user: { login: 'croncoil-updates[bot]' }, head: { ref: 'croncoil/update-v0.9.1' } }];
    },
  });
  assert.equal(result, 'deferred');
  assert.equal(requests, 2);
});

test('distribution only writes opted-in CronCoil repositories and isolates failures', async () => {
  const repo = (id, name, fields = {}) => ({ id, full_name: `example/${name}`, private: true, default_branch: 'main', ...fields });
  const writeScopes = [];
  const published = [];
  const result = await distributeRelease({
    jwt: () => 'jwt', version: '0.2.0',
    request: async (path, token, options) => {
      if (path.startsWith('/app/installations?')) return [
        { id: 1, repository_selection: 'all' }, { id: 2, repository_selection: 'selected', suspended_at: 'date' },
        { id: 3, repository_selection: 'selected' },
      ];
      if (path.includes('/access_tokens')) {
        assert.equal(path, '/app/installations/3/access_tokens');
        assert.equal(token, 'jwt');
        assert.ok(options.body.permissions.contents);
        if (options.body.permissions.contents === 'read') return { token: 'read' };
        assert.equal(options.body.permissions.pull_requests, 'write');
        writeScopes.push(options.body.repository_ids);
        return { token: 'write' };
      }
      assert.equal(token, 'read');
      if (path.startsWith('/installation/repositories?')) return { repositories: [
        repo(4, 'public', { private: false }), repo(5, 'other'), repo(6, 'current'),
        repo(7, 'conflict'), repo(8, 'good'), repo(9, 'error'), repo(10, 'another-good'),
      ] };
      if (path.includes('/other/')) return null;
      const version = path.includes('/current/') ? '0.2.0' : '0.1.0';
      return { encoding: 'base64', content: Buffer.from(JSON.stringify({ source: upstream, version })).toString('base64') };
    },
    updateRepository: async (name, token) => {
      assert.equal(token, 'write');
      published.push(name);
      if (name.endsWith('/error')) throw new Error('GitHub rejected the write');
      return name.endsWith('/conflict') ? 'blocked' : 'updated';
    },
  });
  assert.deepEqual(writeScopes, [[7], [8], [9], [10]]);
  assert.deepEqual(published, ['example/conflict', 'example/good', 'example/error', 'example/another-good']);
  assert.deepEqual(result, { updated: 2, skipped: 3, deferred: 0, blocked: 1, failed: 1 });
});

test('catch-up selects the latest stable release and release events require a matching tag', () => {
  const release = { tag_name: 'v0.1.2', draft: false, prerelease: false };
  assert.deepEqual(selectPublishedRelease(release), { tag: 'v0.1.2', version: '0.1.2' });
  assert.deepEqual(selectPublishedRelease(release, 'v0.1.2'), { tag: 'v0.1.2', version: '0.1.2' });
  assert.equal(selectPublishedRelease(release, 'v0.1.1'), null);
  assert.equal(selectPublishedRelease({ ...release, draft: true }), null);
  assert.equal(selectPublishedRelease({ ...release, prerelease: true }), null);
  assert.throws(() => selectPublishedRelease({ ...release, tag_name: 'v0.1.2-rc.1' }), /stable/);
});

test('release events and unapproved commits can only reach configured canaries', async () => {
  const canaries = canaryRepositories('Owner/Canary, owner/CANARY');
  assert.deepEqual([...canaries], ['owner/canary']);
  assert.throws(() => canaryRepositories(''), /canary/);
  assert.throws(() => canaryRepositories('owner/not a repository'), /canary/);
  const disallowedRequest = () => assert.fail('Canary-only routing does not need to check fleet approval');
  const target = 'a'.repeat(40);
  assert.equal(await rolloutRepositories({ canaries, target, promotion: target, canaryOnly: true, request: disallowedRequest }), canaries);
  assert.equal(await rolloutRepositories({ canaries, target, promotion: 'b'.repeat(40), request: disallowedRequest }), canaries);

  const writes = [];
  await distributeRelease({
    jwt: () => 'jwt', version: '0.2.0', repositories: canaries,
    request: async (path, _token, options) => {
      if (path.startsWith('/app/installations?')) return [{ id: 10, repository_selection: 'selected' }];
      if (path.endsWith('/access_tokens')) {
        if (options.body.permissions.contents === 'read') return { token: 'read' };
        assert.deepEqual(options.body.repository_ids, [1]);
        return { token: 'write' };
      }
      if (path.startsWith('/installation/repositories?')) return { repositories: [
        { id: 1, full_name: 'Owner/Canary', private: true, default_branch: 'main' },
        { id: 2, full_name: 'Owner/Production', private: true, default_branch: 'main' },
      ] };
      assert.equal(path, '/repos/Owner/Canary/contents/croncoil-release.json?ref=main');
      return { encoding: 'base64', content: Buffer.from(JSON.stringify({ source: upstream, version: '0.1.0' })).toString('base64') };
    },
    updateRepository: async name => { writes.push(name); return 'updated'; },
  });
  assert.deepEqual(writes, ['Owner/Canary']);
});

test('a rehearsed candidate must identify a newer stable version on a release branch', () => {
  const latest = { version: '0.1.2' };
  assert.deepEqual(selectCandidateRelease('refs/heads/release/v0.1.3', latest), { tag: 'v0.1.3', version: '0.1.3' });
  assert.throws(() => selectCandidateRelease('refs/heads/main', latest), /release\/v/);
  assert.throws(() => selectCandidateRelease('refs/heads/release/v0.1.2', latest), /newer/);
  assert.throws(() => selectCandidateRelease('refs/heads/release/v0.1.3-rc', latest), /stable/);
});

test('fleet approval is tied to the exact commit and requires the release on canary main', async () => {
  const canaries = canaryRepositories('owner/canary');
  const target = 'a'.repeat(40);
  let installed = '0.1.0';
  const request = async (path, token, options) => {
    if (path === '/repos/owner/canary/installation') {
      assert.equal(token, 'jwt');
      return { id: 10, repository_selection: 'selected' };
    }
    if (path.endsWith('/access_tokens')) {
      assert.deepEqual(options.body, { permissions: { contents: 'read' }, repositories: ['canary'] });
      return { token: 'read' };
    }
    assert.equal(token, 'read');
    if (path === '/repos/owner/canary') return { id: 1, full_name: 'owner/canary', private: true, default_branch: 'main' };
    assert.equal(path, '/repos/owner/canary/contents/croncoil-release.json?ref=main');
    return { encoding: 'base64', content: Buffer.from(JSON.stringify({ source: upstream, version: installed })).toString('base64') };
  };
  const args = { jwt: () => 'jwt', request, canaries, target, promotion: target, version: '0.2.0' };
  await assert.rejects(rolloutRepositories(args), /Every canary/);
  installed = '0.2.0';
  assert.equal(await rolloutRepositories(args), null);
});
