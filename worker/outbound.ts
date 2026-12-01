import ipaddr from 'ipaddr.js';

export class DestinationError extends Error {}
export class DnsUnavailable extends Error {}

export function hostname(input: string): string {
  const host = input.toLowerCase().replace(/\.$/, '');
  if (host.length > 253 || ipaddr.isValid(host) || !host.includes('.') ||
      !host.split('.').every(label => /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/.test(label)) ||
      /\.(?:localhost|local|internal|lan|test|example|invalid|onion|home|arpa|corp)$/i.test(host)) {
    throw new DestinationError('Only public DNS hostnames are allowed');
  }
  return host;
}
export function destination(input: string | URL, allowlist: string[], own: string): URL {
  let url: URL;
  try { url = new URL(input); } catch { throw new DestinationError('Invalid destination URL'); }
  if (url.protocol !== 'https:' || url.port || url.username || url.password || url.hash ||
      url.hostname !== hostname(url.hostname) || url.hostname === own || !allowlist.includes(url.hostname)) {
    throw new DestinationError('Destination is blocked by the approved-host policy');
  }
  return url;
}
export async function boundedBody(response: Response | Request, limit: number) {
  const reader = response.body?.getReader();
  if (!reader) return { text: '', truncated: false };
  const buffer = new Uint8Array(limit);
  let size = 0;
  try {
    for (;;) {
      const chunk = await reader.read();
      if (chunk.done) return { text: new TextDecoder().decode(buffer.subarray(0, size)), truncated: false };
      const remaining = limit - size;
      buffer.set(chunk.value.subarray(0, remaining), size);
      if (chunk.value.length > remaining) {
        await reader.cancel().catch(() => {});
        return { text: new TextDecoder().decode(buffer), truncated: true };
      }
      size += chunk.value.length;
    }
  } finally { reader.releaseLock(); }
}

export function publicAddress(address: string): boolean {
  if (!ipaddr.isValid(address)) return false;
  const parsed = ipaddr.process(address);
  return parsed.range() === 'unicast' && (parsed.kind() === 'ipv4' ||
    (parsed.toByteArray()[0] & 0xe0) === 0x20);
}

async function verifyDns(host: string, signal: AbortSignal) {
  let addresses = 0;
  for (const type of [1, 28]) {
    const answer = await fetch('https://cloudflare-dns.com/dns-query?name=' + encodeURIComponent(host) + '&type=' + type,
      { headers: { accept: 'application/dns-json' }, redirect: 'manual', signal });
    const payload = await boundedBody(answer, 12000);
    if (answer.status === 429 || answer.status >= 500) throw new DnsUnavailable('DNS resolver temporarily unavailable');
    if (!answer.ok || payload.truncated) throw new DestinationError('DNS verification failed');
    let dns: { Status: number; TC?: boolean; Answer?: { type: number; data: string }[] };
    try { dns = JSON.parse(payload.text); } catch { throw new DestinationError('DNS verification failed'); }
    if (dns?.Status === 2) throw new DnsUnavailable('DNS resolver temporarily unavailable');
    if (dns?.Status !== 0 || dns.TC || (dns.Answer && !Array.isArray(dns.Answer))) {
      throw new DestinationError('Destination DNS could not be verified');
    }
    for (const record of dns.Answer ?? []) {
      if ((record.type === 1 || record.type === 28)) {
        if (!publicAddress(record.data)) throw new DestinationError('Destination resolves to a blocked address');
        addresses++;
      } else if (record.type === 5) hostname(record.data);
    }
  }
  if (!addresses) throw new DestinationError('Destination has no public address');
}

export async function approvedFetch(
  input: string | URL, init: RequestInit & { signal: AbortSignal }, follow: boolean,
  hosts: string[], own: string,
  proxy?: { name: string; endpoint: string; token: string },
) {
  let url = destination(input, hosts, own);
  const endpoint = proxy && destination(proxy.endpoint, hosts, own);
  for (let hop = 0; ; hop++) {
    await verifyDns((endpoint ?? url).hostname, init.signal);
    const response = proxy && endpoint ? await fetch(endpoint.href, {
      method: 'POST', redirect: 'manual', signal: init.signal,
      headers: { authorization: `Bearer ${proxy.token}`, 'content-type': 'application/json' },
      body: JSON.stringify({ proxy: proxy.name, url: url.href, method: init.method,
        headers: [...new Headers(init.headers)], body: init.body }),
    }) : await fetch(url.href, { ...init, redirect: 'manual' });
    if (proxy && response.headers.get('x-croncoil-proxy-result') !== 'upstream-v1') {
      await response.body?.cancel().catch(() => {});
      if ([400, 401, 403, 404].includes(response.status)) throw new DestinationError('HTTP proxy relay refused the request');
      throw new Error('HTTP proxy relay could not reach the destination');
    }
    const location = response.headers.get('location');
    if (!follow || !location || ![301, 302, 303, 307, 308].includes(response.status)) return { response, redirected: hop > 0 };
    await response.body?.cancel().catch(() => {});
    if (hop >= 2) throw new DestinationError('Redirect limit reached');
    let next: URL;
    try { next = destination(new URL(location, url), hosts, own); }
    catch { throw new DestinationError('Redirect destination is blocked'); }
    if (next.origin !== url.origin) throw new DestinationError('Cross-origin redirects are blocked');
    if (response.status === 303 && init.method !== 'HEAD' ||
        (response.status === 301 || response.status === 302) && init.method === 'POST') {
      const headers = new Headers(init.headers);
      headers.delete('content-type');
      init = { ...init, headers, method: 'GET', body: undefined };
    }
    url = next;
  }
}
