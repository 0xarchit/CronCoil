import { WorkerEntrypoint } from 'cloudflare:workers';
import type { Env } from './env';
import { validEncryptionKey, validToken } from './crypto';
import { boundedBody } from './outbound';
import { publicSlug } from './status-pages';
import { renderStatus } from './status-page';
export { Scheduler } from './scheduler';

const noStore = { 'cache-control': 'no-store' };
const purgeHeader = 'x-croncoil-purge-status';
const statusTag = (slug: string) => 'croncoil-status-' + slug;

// Best-effort abuse damping for public paths that can reach the single Scheduler Durable Object.
// Counters live in this isolate's memory only (a Map of timestamps), so they reset on deploy or
// eviction and are not shared between colos: this smooths bursts, it is not an authorization
// control. The Durable Object keeps the authoritative per-subject limits. cf-connecting-ip is
// managed by the Cloudflare edge, but is client-controlled behind another proxy or in local
// development (R8), so it only keys a bucket here and never grants trust.
const rateWindow = 60_000;
const rateLimits = { status: 60, readiness: 30, heartbeat: 120 } as const;
type RateBucket = keyof typeof rateLimits;
const rateBuckets = new Map<string, number[]>();
function clientKey(req: Request) {
  return req.headers.get('cf-connecting-ip') ?? 'unavailable';
}
function rateLimited(bucket: RateBucket, client: string, now = Date.now()) {
  const key = bucket + ':' + client;
  const recent = (rateBuckets.get(key) ?? []).filter(at => now - at < rateWindow);
  if (recent.length >= rateLimits[bucket]) {
    rateBuckets.set(key, recent);
    return true;
  }
  recent.push(now);
  // Re-insert so the first Map entry is the least recently used bucket when the cap is reached.
  rateBuckets.delete(key);
  rateBuckets.set(key, recent);
  if (rateBuckets.size > 2048) {
    const oldest = rateBuckets.keys().next().value;
    if (oldest !== undefined) rateBuckets.delete(oldest);
  }
  return false;
}
function rateLimitResponse(retryAfter = '60') {
  return new Response(null, { status: 429, headers: { ...noStore, 'retry-after': retryAfter } });
}

function secured(response: Response) {
  const result = new Response(response.body, response);
  result.headers.set('x-content-type-options', 'nosniff');
  result.headers.set('referrer-policy', 'no-referrer');
  result.headers.set('x-frame-options', 'DENY');
  result.headers.set('content-security-policy', "default-src 'self'; img-src 'self' data:; style-src 'self' 'unsafe-inline'; frame-ancestors 'none'; base-uri 'none'; form-action 'self'");
  return result;
}
async function publicStatus(req: Request, env: Env, cacheSlug?: string) {
  const head = req.method === 'HEAD';
  // This runs after the PublicStatus cache lookup, so only cache misses and uncached HEAD
  // requests are counted. Keying by client (not slug) keeps rotating slugs from minting buckets.
  if (rateLimited('status', clientKey(req))) {
    return secured(rateLimitResponse());
  }
  try {
    const scheduler = env.SCHEDULER.getByName('croncoil-installation');
    const response = await scheduler.fetch(req);
    if (!response.ok) return secured(new Response(null, { status: response.status, headers: noStore }));
    // HEAD needs the status and headers only; rendering is skipped.
    const html = head ? null : renderStatus(await response.json<Parameters<typeof renderStatus>[0]>());
    // An older Scheduler can still serve requests while a new Worker version rolls out.
    const cacheable = !head && !!cacheSlug && response.headers.get('x-croncoil-status-cache') === 'ready';
    const tag = cacheable && cacheSlug ? statusTag(cacheSlug) : undefined;
    const result = secured(new Response(html, {
      headers: {
        'content-type': 'text/html; charset=utf-8',
        // HEAD is never stored: a cached HEAD could otherwise shadow the GET body, and an
        // untagged HEAD would disagree with the tagged GET entry.
        'cache-control': head ? 'no-store' : cacheSlug && !cacheable ? 'no-store' : 'public, max-age=0, must-revalidate',
        ...(tag ? {
          'cloudflare-cdn-cache-control': 'public, max-age=15, must-revalidate',
          'cache-tag': tag,
        } : {}),
      },
    }));
    result.headers.set('content-security-policy', "default-src 'none'; img-src 'self' https:; style-src 'unsafe-inline'; frame-ancestors 'none'; base-uri 'none'");
    return result;
  } catch {
    return secured(new Response('Status temporarily unavailable', { status: 503, headers: noStore }));
  }
}

export class PublicStatus extends WorkerEntrypoint<Env> {
  async fetch(req: Request) {
    const path = new URL(req.url).pathname;
    if (req.method === 'POST' && path === '/status-cache/purge') {
      const input = await boundedBody(req, 256);
      const slugs = input.text.split(',');
      if (input.truncated || slugs.length > 2 || !slugs.every(slug => publicSlug.test(slug))) {
        return new Response(null, { status: input.truncated ? 413 : 400, headers: noStore });
      }
      const cache = this.ctx.cache;
      if (!cache) return new Response(null, { status: 204, headers: noStore });
      // Purge by exact tag. A path prefix such as /status/foo also evicts /status/foobar, and every
      // cacheable entry is stored with its tag, so the tag alone is both precise and sufficient.
      const options = { tags: slugs.map(statusTag) };
      // A cache miss may still be storing a response when the first purge arrives.
      this.ctx.waitUntil(new Promise<void>(resolve => setTimeout(resolve, 1000))
        .then(() => cache.purge(options)).catch(() => null));
      const purge = await cache.purge(options);
      return new Response(null, { status: purge.success ? 204 : 503, headers: noStore });
    }
    const slug = /^\/status\/([^/]+)$/.exec(path)?.[1];
    if ((req.method !== 'GET' && req.method !== 'HEAD') || !slug || !publicSlug.test(slug)) {
      return new Response(null, { status: 404, headers: noStore });
    }
    return publicStatus(req, this.env, slug);
  }
}

export default {
  async fetch(req, env, ctx) {
    const url = new URL(req.url);
    if (url.pathname === '/.well-known/croncoil') {
      if (req.method !== 'GET') return new Response(null, { status: 405, headers: { ...noStore, allow: 'GET' } });
      if (!env.CRONCOIL_INSTALL_ID || !env.CRONCOIL_RELEASE) {
        return new Response(null, { status: 404, headers: { 'cache-control': 'no-store' } });
      }
      const checkScheduler = url.searchParams.get('check') === 'scheduler';
      // The readiness RPC stays the existing cheap one-row/decrypt check; the limiter only decides
      // whether it runs. Repeated probes otherwise reach the Scheduler DO unauthenticated.
      if (checkScheduler && rateLimited('readiness', clientKey(req))) return secured(rateLimitResponse());
      const asset = await env.ASSETS.fetch(new Request(new URL('/index.html', url))).catch(() => null);
      await asset?.body?.cancel().catch(() => {});
      const dashboardReady = asset?.ok === true && validToken(env.CRONCOIL_OWNER_TOKEN) && validEncryptionKey(env.CRONCOIL_ENCRYPTION_KEY);
      let schedulerReady = false;
      if (dashboardReady && checkScheduler) {
        try { schedulerReady = await env.SCHEDULER.getByName('croncoil-installation').readiness(); }
        catch { /* Keep the public response free of internal storage or migration details. */ }
      }
      const ready = dashboardReady && (!checkScheduler || schedulerReady);
      return secured(Response.json({
        product: 'croncoil', version: env.CRONCOIL_RELEASE, ready, ...(checkScheduler && { schedulerReady }),
      }, { status: ready ? 200 : 503, headers: { 'cache-control': 'no-store' } }));
    }
    const status = /^\/status\/([^/]+)$/.exec(url.pathname);
    if (status) {
      if (!publicSlug.test(status[1])) return secured(new Response('Not found', { status: 404, headers: noStore }));
      if (req.method !== 'GET' && req.method !== 'HEAD') return secured(new Response(null, { status: 405, headers: { ...noStore, allow: 'GET, HEAD' } }));
      // Forward only the edge client address so the entrypoint's limiter buckets per client.
      const client = req.headers.get('cf-connecting-ip');
      const request = new Request(url.origin + url.pathname, {
        method: req.method, ...(client ? { headers: { 'cf-connecting-ip': client } } : {}),
      });
      // The Workers Cache can serve a warmed GET for HEAD before the entrypoint runs.
      if (req.method === 'HEAD') return publicStatus(request, env);
      try {
        const response = await ctx.exports.PublicStatus.fetch(request);
        const result = new Response(response.body, response);
        result.headers.delete('cache-tag');
        result.headers.delete('cloudflare-cdn-cache-control');
        return result;
      } catch { return publicStatus(request, env); }
    }
    const scheduler = env.SCHEDULER.getByName('croncoil-installation');
    if (url.pathname.startsWith('/api/')) {
      if (!url.pathname.startsWith('/api/v1/')) return secured(new Response('Not found', { status: 404, headers: noStore }));
      const client = req.headers.get('cf-connecting-ip');
      // Heartbeat pings reach the Scheduler DO on every request, so damp them before forwarding.
      if (/^\/api\/v1\/heartbeat\/[^/]+(?:\/(?:start|success|fail))?$/.test(url.pathname) &&
          rateLimited('heartbeat', client ?? 'unavailable')) {
        return secured(Response.json({ code: 'rate_limit', message: 'Too many heartbeat attempts. Try again in one minute.' },
          { status: 429, headers: { ...noStore, 'retry-after': '60' } }));
      }
      const internal = new Request(req);
      internal.headers.delete('x-croncoil-client');
      if (client) internal.headers.set('x-croncoil-client', client);
      try {
        const result = secured(await scheduler.fetch(internal));
        const slugs = result.headers.get(purgeHeader);
        result.headers.delete(purgeHeader);
        if (result.ok && slugs) {
          // Purging is best effort: a committed mutation keeps its response even when the cache
          // entrypoint is unavailable (including a synchronous throw from a missing export).
          try {
            const purge = await ctx.exports.PublicStatus.fetch(url.origin + '/status-cache/purge', {
              method: 'POST', body: slugs,
            }).catch(() => null);
            if (!purge?.ok) console.warn('Status page edge cache purge failed. Cached pages will expire.');
          } catch {
            console.warn('Status page edge cache purge failed. Cached pages will expire.');
          }
        }
        return result;
      }
      catch { return secured(Response.json({ code: 'unavailable', message: 'Scheduler is temporarily unavailable' },
        { status: 503, headers: { 'cache-control': 'no-store' } })); }
    }
    if (req.method !== 'GET' && req.method !== 'HEAD') {
      return new Response(null, { status: 405, headers: { ...noStore, allow: 'GET, HEAD' } });
    }
    let csrf: string | undefined;
    const loginPath = url.pathname === '/login' || url.pathname === '/login/';
    const hasCookie = req.headers.get('cookie')?.split(';').map(value => value.trim()).some(value =>
      value.startsWith('__Host-croncoil=') && validToken(value.slice('__Host-croncoil='.length)));
    if (hasCookie) {
      const check = new URL('/api/v1/session', url);
      const session = await scheduler.fetch(new Request(check, {
        method: req.method, headers: { cookie: req.headers.get('cookie')! },
      })).catch(() => null);
      if (session?.status === 401) {
        if (!loginPath) return new Response(null, { status: 302, headers: { location: '/login', 'cache-control': 'no-store' } });
      } else if (!session?.ok) {
        if (!loginPath) return new Response('Scheduler is temporarily unavailable', { status: 503, headers: noStore });
      } else if (loginPath) {
        // A valid session visiting /login directly continues to the dashboard (M10).
        return new Response(null, { status: 302, headers: { location: '/', 'cache-control': 'no-store' } });
      } else if (req.method === 'GET') {
        csrf = (await session.json<{ csrf: string }>()).csrf;
      }
    } else if (!loginPath) {
      return new Response(null, { status: 302, headers: { location: '/login', 'cache-control': 'no-store' } });
    }
    // Construct the asset request explicitly: inheriting a GET/HEAD body from `req` is rejected by
    // the Fetch spec and would turn a harmless request into an uncaught TypeError.
    const asset = await env.ASSETS.fetch(new Request(new URL('/index.html', url), {
      method: req.method, headers: req.headers,
    }));
    const result = secured(asset);
    result.headers.set('cache-control', 'no-store');
    const release = env.CRONCOIL_RELEASE;
    if (req.method !== 'GET' || (!csrf && !release) || !result.ok) return result;
    const sessionCsrf = csrf;
    return new HTMLRewriter().on('#app', {
      element(element) {
        if (sessionCsrf) element.setAttribute('data-csrf', sessionCsrf);
        if (release) element.setAttribute('data-release', release);
      },
    }).transform(result);
  },
} satisfies ExportedHandler<Env>;
