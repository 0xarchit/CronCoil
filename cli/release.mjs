import { createHash, createPublicKey, verify } from 'node:crypto';

export const digest = bytes => createHash('sha256').update(bytes).digest('hex');
export const stableVersion = value => typeof value === 'string' && /^(0|[1-9]\d{0,7})\.(0|[1-9]\d{0,7})\.(0|[1-9]\d{0,7})$/.test(value);
export function compare(a, b) {
  if (!stableVersion(a) || !stableVersion(b)) throw new Error('Invalid stable version');
  const left = a.split('.').map(Number);
  const right = b.split('.').map(Number);
  return left[0] - right[0] || left[1] - right[1] || left[2] - right[2];
}

function https(value) {
  const url = new URL(value);
  if (url.protocol !== 'https:' || url.username || url.password || url.hash) throw new Error('Release URLs must use HTTPS');
  return url;
}

async function readBounded(fetcher, url, limit) {
  const response = await fetcher(url, { redirect: 'error', cache: 'no-store', signal: AbortSignal.timeout(30_000) });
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

export async function loadManifest(config, cliVersion, fetcher = fetch, now = Date.now()) {
  if (!config.manifestUrl || !config.publicKey) throw new Error('Stable release source is not configured for this CLI build');
  const url = https(config.manifestUrl);
  const envelope = JSON.parse(await readBounded(fetcher, url, 64 * 1024));
  const payload = Buffer.from(envelope.payload, 'base64');
  const key = createPublicKey(config.publicKey);
  if (key.asymmetricKeyType !== 'ed25519' || !verify(null, payload, key, Buffer.from(envelope.signature, 'base64'))) {
    throw new Error('Invalid CronCoil release signature');
  }
  const manifest = JSON.parse(payload);
  const expires = Date.parse(manifest.expiresAt);
  if (manifest.schema !== 1 || !Number.isFinite(expires) || expires <= now) throw new Error('Release manifest is invalid or expired');
  if (manifest.paused === true) throw new Error('CronCoil stable releases are paused');
  const { version, minCli, minSource, sha256, bundleUrl, rollbackCompatible } = manifest;
  if (![version, minCli, minSource].every(stableVersion) || compare(minSource, version) > 0 ||
      !/^[a-f0-9]{64}$/.test(sha256) || typeof rollbackCompatible !== 'boolean') throw new Error('Invalid release manifest');
  if (compare(cliVersion, minCli) < 0) throw new Error('This release needs a newer CronCoil CLI. Run npx croncoil@latest.');
  return { ...manifest, bundleUrl: https(new URL(bundleUrl)).href };
}

export async function loadBundle(manifest, fetcher = fetch) {
  const bytes = await readBounded(fetcher, https(manifest.bundleUrl), 32 * 1024 * 1024);
  if (digest(bytes) !== manifest.sha256) throw new Error('Release bundle digest mismatch');
  const bundle = checkBundle(JSON.parse(bytes));
  if (bundle.version !== manifest.version) throw new Error('Release bundle version mismatch');
  return bundle;
}
