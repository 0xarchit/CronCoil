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
