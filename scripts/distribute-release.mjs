import { sign } from 'node:crypto';
import { pathToFileURL } from 'node:url';
import { compareVersions, git, prepareRelease, readRelease, releaseFile, upstream, versionParts } from './release-patch.mjs';

const api = 'https://api.github.com';
const repoName = /^[a-z0-9-]+\/[a-z0-9_.-]+$/i;
const gitHost = 'https://github.com/';
const pageSize = 100;

export function appJwt(id, privateKey, now = Math.floor(Date.now() / 1000)) {
  const encode = value => Buffer.from(JSON.stringify(value)).toString('base64url');
  const unsigned = `${encode({ alg: 'RS256', typ: 'JWT' })}.${encode({ iss: id, iat: now - 60, exp: now + 540 })}`;
  return `${unsigned}.${sign('RSA-SHA256', Buffer.from(unsigned), privateKey).toString('base64url')}`;
}

export function githubClient(fetchGitHub = fetch) {
  return async (path, token, { body, optional = false } = {}) => {
    const response = await fetchGitHub(api + path, {
      method: body ? 'POST' : 'GET',
      redirect: 'error',
      signal: AbortSignal.timeout(20_000),
      headers: {
        accept: 'application/vnd.github+json',
        authorization: `Bearer ${token}`,
        'x-github-api-version': '2022-11-28',
        ...(body ? { 'content-type': 'application/json' } : {}),
      },
      ...(body ? { body: JSON.stringify(body) } : {}),
    });
    if (optional && response.status === 404) return null;
    if (!response.ok) throw new Error(`GitHub API request failed with HTTP ${response.status}.`);
    return response.json();
  };
}

async function *pages(request, path, token, unpack = value => value) {
  for (let page = 1; ; page++) {
    const rows = unpack(await request(`${path}?per_page=${pageSize}&page=${page}`, typeof token === 'function' ? token() : token));
    yield* rows;
    if (rows.length < pageSize) return;
  }
}

async function installationToken(request, jwt, id, permissions, repositoryId) {
  const { token } = await request(`/app/installations/${id}/access_tokens`, jwt(), {
    body: { permissions, ...(repositoryId === undefined ? {} : { repository_ids: [repositoryId] }) },
  });
  return token;
}

export async function distributeRelease({ request, jwt, version, updateRepository }) {
  const result = { updated: 0, skipped: 0, blocked: 0, failed: 0 };
  for await (const installation of pages(request, '/app/installations', jwt)) {
    if (installation.repository_selection !== 'selected' || installation.suspended_at) continue;
    try {
      const readToken = await installationToken(request, jwt, installation.id, { contents: 'read' });
      const repositories = pages(request, '/installation/repositories', readToken, value => value.repositories);
      for await (const repo of repositories) {
        try {
          if (!repoName.test(repo.full_name) || !Number.isSafeInteger(repo.id) || !repo.private || repo.archived ||
            repo.disabled || repo.default_branch !== 'main' || repo.full_name.toLowerCase() === upstream.toLowerCase()) {
            result.skipped++;
            continue;
          }
          const marker = await request(`/repos/${repo.full_name}/contents/${releaseFile}?ref=main`, readToken, { optional: true });
          if (!marker || marker.encoding !== 'base64') {
            result.skipped++;
            continue;
          }
          const installed = JSON.parse(Buffer.from(marker.content, 'base64').toString());
          if (installed.source !== upstream || compareVersions(version, installed.version) <= 0) {
            result.skipped++;
            continue;
          }
          const writeToken = await installationToken(request, jwt, installation.id, { contents: 'write', pull_requests: 'write' }, repo.id);
          result[await updateRepository(repo.full_name, writeToken)]++;
        } catch {
          result.failed++;
        }
      }
    } catch {
      result.failed++;
    }
  }
  return result;
}

function authenticatedGit(token) {
  const authorization = Buffer.from(`x-access-token:${token}`).toString('base64');
  return { env: {
    GIT_CONFIG_COUNT: '3',
    GIT_CONFIG_KEY_0: `http.${gitHost}.extraHeader`,
    GIT_CONFIG_VALUE_0: `Authorization: Basic ${authorization}`,
    GIT_CONFIG_KEY_1: 'credential.helper',
    GIT_CONFIG_VALUE_1: '',
    GIT_CONFIG_KEY_2: 'http.followRedirects',
    GIT_CONFIG_VALUE_2: 'false',
    GIT_TERMINAL_PROMPT: '0',
    GIT_TRACE: '0',
    GIT_TRACE_CURL: '0',
    GIT_CURL_VERBOSE: '0',
    CRONCOIL_UPDATER_APP_PRIVATE_KEY: undefined,
  } };
}

function updater(cwd, target, version, request, jwt) {
  let author;
  return async (name, token) => {
    if (!author) {
      const { slug } = await request('/app', jwt());
      const bot = `${slug}[bot]`;
      const { id } = await request(`/users/${encodeURIComponent(bot)}`, token);
      if (!Number.isSafeInteger(id) || id <= 0) throw new Error('GitHub App bot has no valid user ID.');
      author = { name: bot, email: `${id}+${bot}@users.noreply.github.com` };
    }
    const remote = `${gitHost}${name}.git`;
    const auth = authenticatedGit(token);
    const branch = 'refs/heads/main';
    git(cwd, ['fetch', '--no-tags', '--no-recurse-submodules', '--', remote, branch], auth);
    const base = git(cwd, ['rev-parse', 'FETCH_HEAD^{commit}']).toString().trim();
    let commit;
    try {
      commit = prepareRelease(cwd, base, target, version, author);
    } catch {
      return 'blocked';
    }
    if (!commit) return 'skipped';
    return proposeRelease({ cwd, remote, base, commit, version, auth, request, name, token, bot: author.name });
  };
}

export function pushRelease(cwd, remote, base, commit, version, auth) {
  versionParts(version);
  const parent = git(cwd, ['rev-parse', `${commit}^`]).toString().trim();
  if (parent !== base) throw new Error('Release commit must extend the installed branch tip.');
  const head = 'croncoil/update-v' + version;
  const branch = 'refs/heads/' + head;
  const existing = git(cwd, ['ls-remote', '--refs', '--', remote, branch], auth).toString().trim().split('\t')[0];
  if (!existing) {
    git(cwd, ['push', `--force-with-lease=${branch}:`, '--', remote, `${commit}:${branch}`], auth);
  } else if (existing !== commit) {
    git(cwd, ['fetch', '--no-tags', '--no-recurse-submodules', '--', remote, branch], auth);
    const fetched = git(cwd, ['rev-parse', 'FETCH_HEAD']).toString().trim();
    const fingerprint = ref => git(cwd, ['rev-parse', `${ref}^`, `${ref}^{tree}`]).toString();
    if (fetched !== existing || fingerprint(fetched) !== fingerprint(commit)) {
      throw new Error('The release branch already contains different changes.');
    }
  }
  return head;
}

export async function proposeRelease({ cwd, remote, base, commit, version, auth, request, name, token, bot }) {
  const head = 'croncoil/update-v' + version;
  const pulls = `/repos/${name}/pulls`;
  const existing = await request(pulls + '?' + new URLSearchParams({
    state: 'all', base: 'main', head: name.split('/')[0] + ':' + head,
  }), token);
  if (existing.length) {
    if (existing.some(pull => pull.user?.login === bot)) return 'skipped';
    throw new Error('The update branch already has a pull request.');
  }
  pushRelease(cwd, remote, base, commit, version, auth);
  await request(pulls, token, { body: {
    head, base: 'main', title: 'Update CronCoil to v' + version,
    body: [
      'Review the merged changes and wait for **Check CronCoil** in GitHub Actions to pass before merging. Cloudflare deploys from `main`.',
      'If GitHub Actions has no checks or Cloudflare reports a missing `previews` block, follow the [installation update setup](https://github.com/0xarchit/CronCoil#update-an-installation-created-with-the-deploy-button).',
    ].join('\n\n'),
  } });
  return 'updated';
}

export function selectPublishedRelease(release, requestedTag) {
  const { tag_name: tag, draft, prerelease } = release;
  if (draft || prerelease || (requestedTag && tag !== requestedTag)) return null;
  if (!tag?.startsWith('v')) throw new Error('Expected a published vMAJOR.MINOR.PATCH release.');
  const version = tag.slice(1);
  versionParts(version);
  return { tag, version };
}

async function main() {
  const { CRONCOIL_UPDATER_APP_ID: id, CRONCOIL_UPDATER_APP_PRIVATE_KEY: privateKey,
    GITHUB_TOKEN: gitHubToken, RELEASE_TAG: requestedTag, RELEASE_SHA: sha } = process.env;
  if (!/^\d+$/.test(id ?? '') || !privateKey || !gitHubToken) throw new Error('The maintainer updater needs its GitHub App ID and private key.');
  if (Boolean(requestedTag) !== Boolean(sha)) throw new Error('A release event must provide both a tag and commit.');
  const request = githubClient();
  const release = selectPublishedRelease(await request(`/repos/${upstream}/releases/latest`, gitHubToken), requestedTag);
  if (!release) {
    console.log('Only the current published stable release is distributed.');
    return;
  }
  const { tag, version } = release;
  const cwd = process.cwd();
  const target = git(cwd, ['rev-parse', `refs/tags/${tag}^{commit}`]).toString().trim();
  if ((sha && target !== sha) || readRelease(cwd, target) !== version) throw new Error('Release tag, workflow commit, and version must agree.');
  const jwt = () => appJwt(id, privateKey);
  const result = await distributeRelease({ request, jwt, version, updateRepository: updater(cwd, target, version, request, jwt) });
  // Upstream Actions logs are public. Never print installation identities or raw Git errors from them.
  console.log(`Proposed ${result.updated}, skipped ${result.skipped}, blocked ${result.blocked}, failed ${result.failed}.`);
  if (result.blocked || result.failed) process.exitCode = 1;
}

if (process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url) {
  main().catch(() => {
    console.error('Release distribution could not start. Check the stable tag, official repository, and GitHub App credentials.');
    process.exitCode = 1;
  });
}
