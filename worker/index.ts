import type { Env } from './env';
import { validEncryptionKey, validToken } from './crypto';
import { publicSlug } from './status-pages';
import { renderStatus } from './status-page';
export { Scheduler } from './scheduler';

function secured(response: Response) {
  const result = new Response(response.body, response);
  result.headers.set('x-content-type-options', 'nosniff');
  result.headers.set('referrer-policy', 'no-referrer');
  result.headers.set('x-frame-options', 'DENY');
  result.headers.set('content-security-policy', "default-src 'self'; img-src 'self' data:; style-src 'self' 'unsafe-inline'; frame-ancestors 'none'; base-uri 'none'; form-action 'self'");
  return result;
}
export default {
  async fetch(req, env) {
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
    const scheduler = env.SCHEDULER.getByName('croncoil-installation');
    const status = /^\/status\/([^/]+)$/.exec(url.pathname);
    if (status) {
      const headers = { 'cache-control': 'no-store' };
      if (!publicSlug.test(status[1])) return secured(new Response('Not found', { status: 404, headers }));
      if (req.method !== 'GET' && req.method !== 'HEAD') return secured(new Response(null, { status: 405, headers: { ...headers, allow: 'GET, HEAD' } }));
      try {
        const response = await scheduler.fetch(new Request(url.origin + url.pathname, { method: req.method }));
        if (!response.ok) return secured(new Response(null, { status: response.status, headers }));
        const html = req.method === 'HEAD' ? null : renderStatus(await response.json<Parameters<typeof renderStatus>[0]>());
        const result = secured(new Response(html, {
          headers: { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'public, max-age=0, must-revalidate' },
        }));
        result.headers.set('content-security-policy', "default-src 'none'; img-src 'self' https:; style-src 'unsafe-inline'; frame-ancestors 'none'; base-uri 'none'");
        return result;
      } catch { return secured(new Response('Status temporarily unavailable', { status: 503, headers })); }
    }
    if (url.pathname.startsWith('/api/')) {
      if (!url.pathname.startsWith('/api/v1/')) return secured(new Response('Not found', { status: 404 }));
      const internal = new Request(req);
      internal.headers.delete('x-croncoil-client');
      const client = req.headers.get('cf-connecting-ip');
      if (client) internal.headers.set('x-croncoil-client', client);
      try { return secured(await scheduler.fetch(internal)); }
      catch { return secured(Response.json({ code: 'unavailable', message: 'Scheduler is temporarily unavailable' },
        { status: 503, headers: { 'cache-control': 'no-store' } })); }
    }
    if (req.method !== 'GET' && req.method !== 'HEAD') return new Response(null, { status: 405 });
    let csrf: string | undefined;
    if (url.pathname !== '/login' && url.pathname !== '/login/') {
      const hasCookie = req.headers.get('cookie')?.split(';').map(value => value.trim()).some(value =>
        value.startsWith('__Host-croncoil=') && validToken(value.slice('__Host-croncoil='.length)));
      if (!hasCookie) return new Response(null, { status: 302, headers: { location: '/login', 'cache-control': 'no-store' } });
      const check = new URL('/api/v1/session', url);
      const session = await scheduler.fetch(new Request(check, {
        method: req.method, headers: { cookie: req.headers.get('cookie')! },
      })).catch(() => null);
      if (session?.status === 401) return new Response(null, { status: 302, headers: { location: '/login', 'cache-control': 'no-store' } });
      if (!session?.ok) return new Response('Scheduler is temporarily unavailable', { status: 503 });
      if (req.method === 'GET') csrf = (await session.json<{ csrf: string }>()).csrf;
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
