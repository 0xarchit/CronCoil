import { readFile, mkdir, readdir } from 'node:fs/promises';
import { dirname, resolve } from 'node:path';
import { spawnSync } from 'node:child_process';
import { createServer } from 'node:net';
import { DatabaseSync } from 'node:sqlite';
import { convertV4MiniflareOptions, Miniflare } from 'miniflare';

export const workerBundle = resolve('.wrangler/test-bundle');
export const owner = 'T1u1S3-_8G0u8kzz0HV3_b33TDoQwJ_41T6tF2Z2NLs';
export const key = Buffer.alloc(32, 41).toString('base64');
export const receiver = 'receiver.example.com';

// Chromium refuses to navigate to these ports (net/base/port_util.cc), and
// Miniflare's random port can collide with one, failing browser tests with
// ERR_UNSAFE_PORT. Let the OS pick a free port and skip restricted ones.
const restrictedPorts = new Set([
  1, 7, 9, 11, 13, 15, 17, 19, 20, 21, 22, 23, 25, 37, 42, 43, 53, 69, 77, 79,
  87, 95, 101, 102, 103, 104, 109, 110, 111, 113, 115, 117, 119, 123, 135, 137,
  139, 143, 161, 179, 389, 427, 465, 512, 513, 514, 515, 526, 530, 531, 532, 540,
  548, 554, 556, 563, 587, 601, 636, 989, 990, 993, 995, 1719, 1720, 1723, 2049,
  3659, 4045, 4190, 5060, 5061, 6000, 6566, 6665, 6666, 6667, 6668, 6669, 6679,
  6697, 10080,
]);

function freePort() {
  return new Promise((resolvePort, reject) => {
    const server = createServer();
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      const { port } = server.address();
      server.close(() => resolvePort(port));
    });
  });
}

async function safePort() {
  for (let attempt = 0; attempt < 10; attempt++) {
    const port = await freePort();
    if (!restrictedPorts.has(port)) return port;
  }
  throw new Error('Could not allocate a Chromium-safe port');
}

export async function openDatabase(persist) {
  const directory = resolve(persist, 'do', '-Scheduler');
  const sqlite = (await readdir(directory)).find(file => /[\da-f]{64}\.sqlite$/.test(file));
  if (!sqlite) throw new Error('Scheduler SQLite file not found');
  const db = new DatabaseSync(resolve(directory, sqlite));
  db.exec('PRAGMA busy_timeout = 5000;');
  return db;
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
  bundle = workerBundle, bindings, kvNamespaces } = {}) {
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
    ...(kvNamespaces && { kvNamespaces }),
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
  for (let attempt = 0; attempt < 3; attempt++) {
    const port = await safePort();
    const mf = new Miniflare({ ...options, port, ...(persist ? { resourcePersistencePath: persist } : {}) });
    try {
      await mf.ready;
      return mf;
    } catch (error) {
      await mf.dispose().catch(() => {});
      if (attempt < 2 && /EADDRINUSE|address already in use/i.test(String(error?.message ?? error))) continue;
      throw error;
    }
  }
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
    // Empty and 204 responses are valid API results; only parse a body when one exists.
    const text = await response.text();
    let result = null;
    if (text) {
      try { result = JSON.parse(text); } catch { result = text; }
    }
    const setCookie = response.headers.get('set-cookie');
    if (setCookie) cookie = setCookie.split(';')[0];
    if (result && typeof result === 'object' && result.csrf) csrf = result.csrf;
    return { status: response.status, result, cookie, setCookie };
  };
}
function describe(value) {
  if (value instanceof Error) return value.stack ?? value.message;
  if (typeof value === 'undefined') return 'undefined';
  try {
    const text = JSON.stringify(value);
    return text === undefined ? String(value) : text.length > 800 ? text.slice(0, 800) + '…' : text;
  } catch { return String(value); }
}
export async function eventually(fn, timeout = 10000) {
  const end = Date.now() + timeout;
  let last;
  let lastError;
  for (;;) {
    try {
      last = await fn();
      if (last) return last;
    } catch (error) {
      lastError = error;
    }
    if (Date.now() >= end) break;
    await new Promise(done => setTimeout(done, 75));
  }
  throw new Error('Timed out waiting for the scheduler after ' + timeout + 'ms; last value: ' + describe(last) +
    (lastError === undefined ? '' : '; last error: ' + describe(lastError)));
}
