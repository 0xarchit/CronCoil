import { execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { isDeepStrictEqual } from 'node:util';

export const upstream = '0xarchit/CronCoil';
export const releaseFile = 'croncoil-release.json';
const stable = /^(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)$/;
const sourcePaths = ['.', ':(exclude).github/workflows/**', ':(exclude)wrangler.jsonc'];

export function versionParts(version) {
  const match = typeof version === 'string' && stable.exec(version);
  if (!match || match[0] !== version) throw new Error('Expected a stable MAJOR.MINOR.PATCH release version.');
  return match.slice(1).map(BigInt);
}

export function compareVersions(left, right) {
  const a = versionParts(left);
  const b = versionParts(right);
  const first = a.findIndex((part, index) => part !== b[index]);
  return first === -1 ? 0 : a[first] > b[first] ? 1 : -1;
}

export function git(cwd, args, { env = {}, input } = {}) {
  return execFileSync('git', args, {
    cwd, input, env: { ...process.env, ...env }, stdio: ['pipe', 'pipe', 'pipe'],
    maxBuffer: 32 * 1024 * 1024, timeout: 90_000,
  });
}

function gitText(cwd, args, options) {
  return git(cwd, args, options).toString().trim();
}

export function readRelease(cwd, ref) {
  const release = JSON.parse(gitText(cwd, ['show', `${ref}:${releaseFile}`]));
  if (release.source !== upstream) throw new Error('Repository does not declare the official CronCoil release source.');
  versionParts(release.version);
  return release.version;
}

function mergeWrangler(cwd, base, from, to, index) {
  const file = 'wrangler.jsonc';
  const oldText = gitText(cwd, ['show', `${from}:${file}`]);
  const newText = gitText(cwd, ['show', `${to}:${file}`]);
  if (oldText === newText) return;
  let local;
  try {
    local = JSON.parse(gitText(cwd, ['show', `${base}:${file}`]));
  } catch {
    throw new Error('The customized wrangler.jsonc needs manual review for this release.');
  }
  const old = new Map(Object.entries(JSON.parse(oldText)));
  const next = new Map(Object.entries(JSON.parse(newText)));
  const merged = new Map(Object.entries(local));
  for (const setting of new Set([...old.keys(), ...next.keys()])) {
    if (isDeepStrictEqual(old.get(setting), next.get(setting)) || isDeepStrictEqual(merged.get(setting), next.get(setting))) continue;
    if (!isDeepStrictEqual(old.get(setting), merged.get(setting))) {
      throw new Error('A local Wrangler setting conflicts with the release.');
    }
    if (next.has(setting)) merged.set(setting, next.get(setting));
    else merged.delete(setting);
  }
  const config = Object.fromEntries(merged);
  const applied = local.migrations ?? [];
  if (config.name !== local.name || config.account_id !== local.account_id || !isDeepStrictEqual(config.durable_objects, local.durable_objects) ||
      !isDeepStrictEqual((config.migrations ?? []).slice(0, applied.length), applied)) {
    throw new Error('This release changes the Worker identity, Durable Object bindings, or an existing migration.');
  }
  if ((config.secrets?.required ?? []).some(name => !(local.secrets?.required ?? []).includes(name))) {
    throw new Error('The release needs a new production secret. Set it up and apply this release manually.');
  }
  if (isDeepStrictEqual(config, local)) return;
  const blob = gitText(cwd, ['hash-object', '-w', '--stdin'], { input: `${JSON.stringify(config, null, 2)}\n` });
  gitText(cwd, ['update-index', '--cacheinfo', `100644,${blob},${file}`], index);
}

function matchingImport(cwd, base, from, target, installed) {
  // The deploy button can import main between release tags and give it independent Git history.
  const commits = gitText(cwd, ['rev-list', '--first-parent', '--ancestry-path', `${from}..${target}`]);
  for (const commit of commits.split('\n').filter(Boolean)) {
    try {
      git(cwd, ['diff', '--quiet', '--no-ext-diff', '--no-textconv', commit, base, '--', ...sourcePaths]);
    } catch (error) {
      if (error.status === 1) continue;
      throw error;
    }
    if (readRelease(cwd, commit) === installed) return commit;
  }
  return null;
}

function applyReleasePatch(cwd, base, from, target, index) {
  const patch = git(cwd, ['diff', '--binary', '--full-index', '--no-ext-diff', '--no-textconv', from, target, '--', ...sourcePaths]);
  git(cwd, ['read-tree', '--reset', base], index);
  git(cwd, ['apply', '--cached', '--3way', '--whitespace=nowarn'], { ...index, input: patch });
}

export function prepareRelease(cwd, base, target, version, author = { name: 'CronCoil Updates', email: 'updates@croncoil.invalid' }) {
  if (readRelease(cwd, target) !== version) throw new Error('The release tag must match croncoil-release.json.');
  const installed = readRelease(cwd, base);
  if (compareVersions(version, installed) <= 0) return null;
  const from = `refs/tags/v${installed}^{commit}`;
  if (readRelease(cwd, from) !== installed) throw new Error('The installed version has no matching upstream baseline.');
  try {
    git(cwd, ['merge-base', '--is-ancestor', from, target]);
  } catch {
    throw new Error('The installed release is outside the ancestry of the target release.');
  }
  const directory = mkdtempSync(join(tmpdir(), 'croncoil-release-index-'));
  try {
    const index = { env: { GIT_INDEX_FILE: join(directory, 'index') } };
    try {
      applyReleasePatch(cwd, base, from, target, index);
    } catch {
      const snapshot = matchingImport(cwd, base, from, target, installed);
      if (!snapshot) throw new Error('Local source changes conflict with the release.');
      applyReleasePatch(cwd, base, snapshot, target, index);
    }
    mergeWrangler(cwd, base, from, target, index);
    const tree = gitText(cwd, ['write-tree'], index);
    if (readRelease(cwd, tree) !== version) throw new Error('Prepared tree did not record the target release.');
    return gitText(cwd, ['-c', `user.name=${author.name}`, '-c', `user.email=${author.email}`,
      'commit-tree', tree, '-p', base, '-m', `chore: update CronCoil to v${version}`]);
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
}
