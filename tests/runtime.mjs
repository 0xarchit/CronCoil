import { readFile, mkdir, readdir } from 'node:fs/promises';
import { dirname, resolve } from 'node:path';
import { spawnSync } from 'node:child_process';
import { DatabaseSync } from 'node:sqlite';
import { convertV4MiniflareOptions, Miniflare } from 'miniflare';

export const workerBundle = resolve('.wrangler/test-bundle');
export const owner = 'T1u1S3-_8G0u8kzz0HV3_b33TDoQwJ_41T6tF2Z2NLs';
export const key = Buffer.alloc(32, 41).toString('base64');
export const receiver = 'receiver.example.com';

export async function openDatabase(persist) {
  const directory = resolve(persist, 'do', '-Scheduler');
  const sqlite = (await readdir(directory)).find(file => /[\da-f]{64}\.sqlite$/.test(file));
  if (!sqlite) throw new Error('Scheduler SQLite file not found');
  return new DatabaseSync(resolve(directory, sqlite));
}

export async function bundleWorker() {
  const log = resolve('.wrangler/logs');
  await mkdir(log, { recursive: true });
  const run = spawnSync(process.execPath, [
    'node_modules/wrangler/bin/wrangler.js', 'deploy', '--dry-run', '--outdir', workerBundle,
  ], { stdio: 'inherit', env: { ...process.env, WRANGLER_LOG_PATH: log, WRANGLER_SEND_METRICS: 'false' } });
  if (run.status !== 0) throw run.error ?? new Error('Wrangler dry run failed');
}

export async function runtime({ persist, token = owner, encryptionKey = key, onFetch, onDns, onOutbound, onAlarm,
  bundle = workerBundle, bindings } = {}) {
  const js = resolve(bundle, 'index.js');
  const modules = [{ type: 'ESModule', path: js }];
  if (onAlarm) modules.unshift({
    type: 'ESModule', path: resolve(bundle, 'alarm-fixture.js'),
    contents: `
      import app, { Scheduler as CronCoilScheduler } from './index.js';
      export default app;
      export class Scheduler extends CronCoilScheduler {
        async alarm() {
          const observer = this.env.ALARM_OBSERVER;
          await observer.fetch('https://fixture.invalid/start');
          try { await super.alarm(); }
          finally { await observer.fetch('https://fixture.invalid/finish'); }
        }
      }
    `,
  });
  const { assets, compatibility_date } = JSON.parse(await readFile('wrangler.jsonc', 'utf8'));
  const options = convertV4MiniflareOptions({
    modulesRoot: dirname(js),
    modules,
    compatibilityDate: compatibility_date,
    durableObjects: { SCHEDULER: { className: 'Scheduler', useSQLite: true } },
    bindings: {
      ...bindings,
      ...(token === null ? {} : { CRONCOIL_OWNER_TOKEN: token }),
      ...(encryptionKey === null ? {} : { CRONCOIL_ENCRYPTION_KEY: encryptionKey }),
    },
    ...(onAlarm && { serviceBindings: { ALARM_OBSERVER: request => {
      onAlarm(new URL(request.url).pathname === '/start');
      return new Response(null, { status: 204 });
    } } }),
    assets: {
      directory: resolve(assets.directory), binding: assets.binding,
      assetConfig: { html_handling: assets.html_handling, not_found_handling: assets.not_found_handling },
      run_worker_first: assets.run_worker_first,
      routerConfig: { has_user_worker: true },
    },
    outboundService: async req => {
      onOutbound?.(req);
      const url = new URL(req.url);
      if (url.hostname === 'cloudflare-dns.com') {
        const host = url.searchParams.get('name');
        const type = Number(url.searchParams.get('type'));
        const override = await onDns?.(host, type);
        if (override) return override;
        return Response.json({ Status: 0, Answer: type === 1 ? [{
          type, data: host === 'blocked.example.com' ? '127.0.0.1' : '93.184.215.14',
        }] : [] });
      }
      if (onFetch) return onFetch(req);
      return new Response('Unexpected outbound request', { status: 500 });
    },
  });
  const mf = new Miniflare({ ...options, ...(persist ? { resourcePersistencePath: persist } : {}) });
  await mf.ready;
  return mf;
}

export async function putSettings(api, input) {
  const { result } = await api('settings');
  return api('settings', 'PUT', { ...input, revision: result.revision });
}

export function sessionClient(mf) {
  let cookie;
  let csrf;
  return async (path, method = 'GET', data, headers = {}) => {
    const origin = 'https://croncoil.example.com';
    const response = await mf.dispatchFetch(origin + '/api/v1/' + path, {
      method, headers: { origin, ...(cookie ? { cookie } : {}), ...(csrf ? { 'x-csrf-token': csrf } : {}),
        ...(data !== undefined ? { 'content-type': 'application/json' } : {}), ...headers },
      body: data === undefined ? undefined : JSON.stringify(data),
    });
    const result = await response.json();
    const setCookie = response.headers.get('set-cookie');
    if (setCookie) cookie = setCookie.split(';')[0];
    if (result?.csrf) csrf = result.csrf;
    return { status: response.status, result, cookie, setCookie };
  };
}
export async function eventually(fn, timeout = 10000) {
  const end = Date.now() + timeout;
  do {
    const result = await fn();
    if (result) return result;
    await new Promise(done => setTimeout(done, 75));
  } while (Date.now() < end);
  throw new Error('Timed out waiting for the scheduler');
}
