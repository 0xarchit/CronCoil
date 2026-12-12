import { createHash } from 'node:crypto';

const repository = '0xarchit/CronCoil';
const api = 'https://api.github.com/repos/' + repository + '/releases/';
const downloads = 'https://github.com/' + repository + '/releases/download/';
const assetHosts = new Set(['release-assets.githubusercontent.com', 'objects.githubusercontent.com']);
const metadataLimit = 64 * 1024;
const bundleLimit = 32 * 1024 * 1024;

export const digest = bytes => createHash('sha256').update(bytes).digest('hex');
export const stableVersion = value => typeof value === 'string' && /^(0|[1-9]\d{0,7})\.(0|[1-9]\d{0,7})\.(0|[1-9]\d{0,7})$/.test(value);
export function compare(a, b) {
  if (!stableVersion(a) || !stableVersion(b)) throw new Error('Invalid stable version');
  const left = a.split('.').map(Number);
  const right = b.split('.').map(Number);
  return left[0] - right[0] || left[1] - right[1] || left[2] - right[2];
}

async function readBounded(response, limit) {
  if (!response.ok || !response.body) throw new Error('Release download failed (HTTP ' + response.status + ')');
  const reader = response.body.getReader();
  const chunks = [];
  let size = 0;
  try {
    for (;;) {
      const { value, done } = await reader.read();
      if (done) return Buffer.concat(chunks, size);
      size += value.length;
      if (size > limit) throw new Error('Release download exceeds its size limit');
      chunks.push(value);
    }
  } finally { await reader.cancel().catch(() => {}); }
}

export function checkBundle(bundle) {
  if (bundle?.schema !== 1 || !stableVersion(bundle.version) ||
      (bundle.statusEdgeCache !== undefined && typeof bundle.statusEdgeCache !== 'boolean') ||
      !/^\d{4}-\d{2}-\d{2}$/.test(bundle.compatibilityDate) || typeof bundle.module !== 'string' ||
      !bundle.module || !Array.isArray(bundle.assets) || !bundle.assets.length) throw new Error('Invalid release bundle');
  const names = new Set();
  for (const { path, content } of bundle.assets) {
    if (typeof path !== 'string' || !/^(?:[\w.-]+\/)*[\w.-]+$/.test(path) ||
        path.split('/').some(part => part === '.' || part === '..' || part.startsWith('.') ||
          part.endsWith('.') || /^(?:con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\.|$)/i.test(part)) ||
        names.has(path.toLowerCase()) || typeof content !== 'string' ||
        Buffer.from(content, 'base64').toString('base64') !== content) throw new Error('Invalid release asset');
    names.add(path.toLowerCase());
  }
  if (!bundle.assets.some(asset => asset.path === 'index.html')) throw new Error('Release bundle is missing the dashboard');
  return bundle;
}

export function checkReleaseMetadata(metadata, expectedVersion) {
  if (metadata?.schema !== 1) throw new Error('Unsupported CronCoil release metadata schema');
  const { version, minCli, minSource, rollbackCompatible, schedulerHealth = false } = metadata;
  if (version !== expectedVersion || ![version, minCli, minSource].every(stableVersion) ||
      compare(minSource, version) > 0 || typeof rollbackCompatible !== 'boolean' || typeof schedulerHealth !== 'boolean') {
    throw new Error('Invalid CronCoil release metadata');
  }
  return { version, minCli, minSource, rollbackCompatible, schedulerHealth };
}

function releaseAsset(release, name, limit) {
  const assets = Array.isArray(release.assets) ? release.assets.filter(asset => asset?.name === name) : [];
  const asset = assets?.[0];
  if (assets.length !== 1 || asset.state !== 'uploaded' || !Number.isSafeInteger(asset.size) ||
      asset.size <= 0 || asset.size > limit || !/^sha256:[a-f0-9]{64}$/.test(asset.digest ?? '')) {
    throw new Error('GitHub release ' + release.tag_name + ' is missing a verified ' + name + ' asset');
  }
  return { name, size: asset.size, digest: asset.digest, url: downloads + release.tag_name + '/' + name };
}

async function githubRelease(requested, fetcher, timeout) {
  if (requested !== undefined && !stableVersion(requested)) throw new Error('Use --release MAJOR.MINOR.PATCH');
  const response = await fetcher(api + (requested ? 'tags/v' + requested : 'latest'), {
    redirect: 'error', signal: AbortSignal.timeout(timeout), headers: { accept: 'application/vnd.github+json' },
  });
  if (response.status === 404) throw new Error(requested ? 'GitHub release v' + requested + ' was not found' : 'No stable CronCoil GitHub release was found');
  if (!response.ok && (response.status === 429 || response.headers.get('x-ratelimit-remaining') === '0')) {
    throw new Error('GitHub release lookup is rate limited. Try again later.');
  }
  const release = JSON.parse(await readBounded(response, 1024 * 1024));
  const version = typeof release?.tag_name === 'string' && release.tag_name.startsWith('v') && release.tag_name.slice(1);
  if (!stableVersion(version) || (requested && requested !== version) || release.immutable !== true ||
      release.draft !== false || release.prerelease !== false) {
    throw new Error('Choose a published, immutable CronCoil GitHub release');
  }
  return { version, metadata: releaseAsset(release, 'release.json', metadataLimit), bundle: releaseAsset(release, 'bundle.json', bundleLimit) };
}

async function downloadAsset(asset, fetcher) {
  const signal = AbortSignal.timeout(30_000);
  let response = await fetcher(asset.url, { redirect: 'manual', signal });
  if (response.status === 302) {
    await response.body?.cancel();
    const url = new URL(response.headers.get('location') ?? '', asset.url);
    if (url.protocol !== 'https:' || url.username || url.password || url.port || !assetHosts.has(url.hostname)) {
      throw new Error('Unexpected GitHub release asset redirect');
    }
    response = await fetcher(url, { redirect: 'error', signal });
  }
  const bytes = await readBounded(response, asset.size);
  if (bytes.length !== asset.size || 'sha256:' + digest(bytes) !== asset.digest) {
    throw new Error('GitHub release asset digest mismatch for ' + asset.name);
  }
  return bytes;
}

export async function latestReleaseVersion(fetcher = fetch) {
  return (await githubRelease(undefined, fetcher, 3_000)).version;
}

export async function loadRelease(requested, cliVersion, fetcher = fetch) {
  const release = await githubRelease(requested, fetcher, 30_000);
  const metadata = checkReleaseMetadata(JSON.parse(await downloadAsset(release.metadata, fetcher)), release.version);
  if (compare(cliVersion, metadata.minCli) < 0) {
    throw new Error('This Worker release needs CronCoil CLI ' + metadata.minCli + ' or newer. Run npx croncoil@latest.');
  }
  return { ...metadata, bundle: release.bundle };
}

export async function loadBundle(release, fetcher = fetch) {
  const bytes = await downloadAsset(release.bundle, fetcher);
  const bundle = checkBundle(JSON.parse(bytes));
  if (bundle.version !== release.version) throw new Error('Release bundle version mismatch');
  return bundle;
}
