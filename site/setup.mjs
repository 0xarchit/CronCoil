export function normalizeRepository(input) {
  let url;
  try { url = new URL(input.trim()); } catch { return null; }
  if (url.origin !== 'https://github.com' || url.username || url.password || url.search || url.hash) return null;
  const parts = /^\/([a-z\d][a-z\d-]{0,38})\/([a-z\d._-]{1,100})\/?$/i.exec(url.pathname);
  if (!parts) return null;
  const repository = parts[2].replace(/\.git$/i, '');
  if (!repository || repository === '.' || repository === '..') return null;
  return 'https://github.com/' + parts[1] + '/' + repository;
}

export function cloudflareDeployUrl(source) {
  const repository = normalizeRepository(source);
  if (!repository) return null;
  const url = new URL('https://deploy.workers.cloudflare.com/');
  url.searchParams.set('url', repository);
  return url.href;
}

function secretBase64() {
  const bytes = crypto.getRandomValues(new Uint8Array(32));
  return btoa(String.fromCharCode(...bytes));
}

export function generateSecrets() {
  return {
    CRONCOIL_OWNER_TOKEN: secretBase64().replaceAll('+', '-').replaceAll('/', '_').replace(/=+$/, ''),
    CRONCOIL_ENCRYPTION_KEY: secretBase64(),
  };
}

export function dotenv(secrets) {
  return Object.entries(secrets).map(([name, value]) => name + '=' + value).join('\n') + '\n';
}
