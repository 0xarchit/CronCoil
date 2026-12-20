import { WorkerEntrypoint } from 'cloudflare:workers';
import type { Env } from './env';
import { validEncryptionKey, validToken } from './crypto';
import { publicSlug } from './status-pages';
import { renderStatus } from './status-page';
export { Scheduler } from './scheduler';

const noStore = { 'cache-control': 'no-store' };
const purgeHeader = 'x-croncoil-purge-status';
const statusTag = (slug: string) => 'croncoil-status-' + slug;

function secured(response: Response) {
  const result = new Response(response.body, response);
  result.headers.set('x-content-type-options', 'nosniff');
  result.headers.set('referrer-policy', 'no-referrer');
  result.headers.set('x-frame-options', 'DENY');
  result.headers.set('content-security-policy', "default-src 'self'; img-src 'self' data:; style-src 'self' 'unsafe-inline'; frame-ancestors 'none'; base-uri 'none'; form-action 'self'");
  return result;
}
async function publicStatus(req: Request, env: Env, cacheSlug?: string) {
  try {
    const scheduler = env.SCHEDULER.getByName('croncoil-installation');
    const response = await scheduler.fetch(req);
    if (!response.ok) return secured(new Response(null, { status: response.status, headers: noStore }));
    const html = req.method === 'HEAD' ? null : renderStatus(await response.json<Parameters<typeof renderStatus>[0]>());
    // An older Scheduler can still serve requests while a new Worker version rolls out.
    const cacheable = cacheSlug && response.headers.get('x-croncoil-status-cache') === 'ready';
    const result = secured(new Response(html, {
      headers: {
        'content-type': 'text/html; charset=utf-8',
        'cache-control': cacheSlug && !cacheable ? 'no-store' : 'public, max-age=0, must-revalidate',
        ...(cacheable && {
          'cloudflare-cdn-cache-control': 'public, max-age=15, must-revalidate',
          'cache-tag': statusTag(cacheSlug),
        }),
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
      const slugs = (await req.text()).split(',');
      if (slugs.length > 2 || !slugs.every(slug => publicSlug.test(slug))) return new Response(null, { status: 400, headers: noStore });
      const cache = this.ctx.cache;
      if (!cache) return new Response(null, { status: 204, headers: noStore });
      const options = {
        tags: slugs.map(statusTag), pathPrefixes: slugs.map(slug => '/status/' + slug),
      };
      // A cache miss may still be storing a response when the first purge arrives.
      this.ctx.waitUntil(new Promise<void>(resolve => setTimeout(resolve, 1000))
        .then(() => cache.purge(options)).catch(() => null));
      const purge = await cache.purge(options);
      return new Response(null, { status: purge.success ? 204 : 503, headers: noStore });
    }
    const slug = /^\/status\/([^/]+)$/.exec(path)?.[1];
    if (req.method !== 'GET' || !slug || !publicSlug.test(slug)) return new Response(null, { status: 404, headers: noStore });
    return publicStatus(req, this.env, slug);
  }
}

export default {
  async fetch(req, env, ctx) {
    const url = new URL(req.url);
    if (url.pathname === '/.well-known/croncoil') {
      if (req.method !== 'GET') return new Response(null, { status: 405, headers: { allow: 'GET' } });
      if (!env.CRONCOIL_INSTALL_ID || !env.CRONCOIL_RELEASE) {
        return new Response(null, { status: 404, headers: { 'cache-control': 'no-store' } });
      }
      const asset = await env.ASSETS.fetch(new Request(new URL('/index.html', url))).catch(() => null);
      await asset?.body?.cancel().catch(() => {});
      const dashboardReady = asset?.ok === true && validToken(env.CRONCOIL_OWNER_TOKEN) && validEncryptionKey(env.CRONCOIL_ENCRYPTION_KEY);
      const checkScheduler = url.searchParams.get('check') === 'scheduler';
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
      const request = new Request(url.origin + url.pathname, { method: req.method });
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
      if (!url.pathname.startsWith('/api/v1/')) return secured(new Response('Not found', { status: 404 }));
      const internal = new Request(req);
      internal.headers.delete('x-croncoil-client');
      const client = req.headers.get('cf-connecting-ip');
      if (client) internal.headers.set('x-croncoil-client', client);
      try {
        const result = secured(await scheduler.fetch(internal));
        const slugs = result.headers.get(purgeHeader);
        result.headers.delete(purgeHeader);
        if (result.ok && slugs) {
          const purge = await ctx.exports.PublicStatus.fetch(url.origin + '/status-cache/purge', {
            method: 'POST', body: slugs,
          }).catch(() => null);
          if (!purge?.ok) console.warn('Status page edge cache purge failed. Cached pages will expire.');
        }
        return result;
      }
      catch { return secured(Response.json({ code: 'unavailable', message: 'Scheduler is temporarily unavailable' },
        { status: 503, headers: { 'cache-control': 'no-store' } })); }
    }
    if (req.method !== 'GET' && req.method !== 'HEAD') return new Response(null, { status: 405 });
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
        if (!loginPath) return new Response('Scheduler is temporarily unavailable', { status: 503 });
      } else if (loginPath) {
        // A valid session visiting /login directly continues to the dashboard (M10).
        return new Response(null, { status: 302, headers: { location: '/', 'cache-control': 'no-store' } });
      } else if (req.method === 'GET') {
        csrf = (await session.json<{ csrf: string }>()).csrf;
      }
    } else if (!loginPath) {
      return new Response(null, { status: 302, headers: { location: '/login', 'cache-control': 'no-store' } });
    }
    const asset = await env.ASSETS.fetch(new Request(new URL('/index.html', url), req));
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
