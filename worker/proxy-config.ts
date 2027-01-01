import { DestinationError, hostname, publicAddress } from './outbound';

const encoder = new TextEncoder();
const BLOCKED_PORTS = new Set([25]);
const NAMED_PROXY = /^[a-z0-9][a-z0-9_-]{0,63}$/;

export type DirectProxy = {
  url: URL;
  host: string;
  port: number;
  authHeader: string | null;
};

export function isNamedProxy(value: string): boolean {
  return NAMED_PROXY.test(value);
}

export function isIpLiteral(host: string): boolean {
  const bare = host.startsWith('[') && host.endsWith(']') ? host.slice(1, -1) : host;
  return /^(\d{1,3}\.){3}\d{1,3}$/.test(bare) || bare.includes(':');
}

function normalizeProxyInput(raw: string): URL {
  const trimmed = raw.trim();
  if (/^https?:\/\//i.test(trimmed)) return new URL(trimmed);
  const parts = trimmed.split(':');
  if (parts.length === 2 || parts.length === 4) {
    const [host, port, user, pass] = parts;
    if (!host || !/^\d+$/.test(port)) throw new Error('Invalid proxy');
    const auth = parts.length === 4 ? `${encodeURIComponent(user)}:${encodeURIComponent(pass)}@` : '';
    return new URL(`http://${auth}${host}:${port}`);
  }
  throw new Error('Invalid proxy');
}

export function parseDirectProxy(raw: string, own = ''): DirectProxy {
  let url: URL;
  try { url = normalizeProxyInput(raw); }
  catch { throw new DestinationError('Use http://[user:pass@]host:port, host:port:user:pass, or a relay proxy name'); }
  if (!['http:', 'https:'].includes(url.protocol) || url.pathname !== '/' || url.search || url.hash) {
    throw new DestinationError('HTTP proxy URL must be http:// or https:// without a path or query');
  }
  const host = url.hostname.toLowerCase();
  if (!host) throw new DestinationError('HTTP proxy hostname is missing');
  if (own && host === own.toLowerCase()) throw new DestinationError('HTTP proxy cannot target this installation');
  const bare = host.startsWith('[') && host.endsWith(']') ? host.slice(1, -1) : host;
  if (isIpLiteral(host)) {
    if (!publicAddress(bare)) throw new DestinationError('HTTP proxy IP address is not public');
  } else if (hostname(host) !== host) {
    throw new DestinationError('Invalid HTTP proxy hostname');
  }
  const port = url.port ? Number(url.port) : (url.protocol === 'https:' ? 443 : 80);
  if (!Number.isInteger(port) || port < 1 || port > 65535 || BLOCKED_PORTS.has(port)) {
    throw new DestinationError('Invalid HTTP proxy port');
  }
  let authHeader: string | null = null;
  if (url.username || url.password) {
    const user = decodeURIComponent(url.username);
    const pass = decodeURIComponent(url.password);
    const bytes = encoder.encode(`${user}:${pass}`);
    let bin = '';
    for (let i = 0; i < bytes.length; i++) bin += String.fromCharCode(bytes[i]);
    authHeader = `Basic ${btoa(bin)}`;
  }
  return { url, host: bare, port, authHeader };
}
