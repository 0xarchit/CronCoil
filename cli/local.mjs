import { spawn, spawnSync } from 'node:child_process';
import { createRequire } from 'node:module';
import { homedir, tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { mkdir, mkdtemp, open, readFile, rename, rm, writeFile } from 'node:fs/promises';
import { assetRouting, statusCacheExports } from './cloudflare.mjs';

const require = createRequire(import.meta.url);
const wranglerBin = () => join(dirname(require.resolve('wrangler/package.json')), 'bin', 'wrangler.js');
const safeEnv = env => Object.fromEntries(Object.entries(env).filter(([name]) =>
  !['WRANGLER_OUTPUT_FILE_PATH', 'WRANGLER_OUTPUT_FILE_DIRECTORY', 'NODE_OPTIONS', 'CRONCOIL_CLOUDFLARE_BUILDS_TOKEN'].includes(name)));

export function copyOwnerToken(token) {
  const writers = {
    win32: [[join(process.env.SystemRoot ?? 'C:\\Windows', 'System32', 'clip.exe')]],
    darwin: [['/usr/bin/pbcopy']],
    linux: [['wl-copy'], ['xclip', '-selection', 'clipboard'], ['xsel', '--clipboard', '--input']],
  };
  return (writers[process.platform] ?? []).some(([command, ...args]) =>
    spawnSync(command, args, {
      input: token, stdio: ['pipe', 'ignore', 'ignore'], windowsHide: true, timeout: 2_000,
    }).status === 0);
}

function wrangler(args, { cwd, env, interactive = false }) {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [wranglerBin(), ...args], {
      cwd, env: { ...safeEnv(env), WRANGLER_SEND_METRICS: 'false' },
      stdio: interactive ? 'inherit' : ['ignore', 'pipe', 'pipe'],
    });
    let output = '';
    child.stdout?.on('data', chunk => { output += chunk; });
    child.stderr?.resume();
    child.once('error', reject);
    child.once('close', code => code === 0 ? resolve(output) : reject(new Error('Wrangler ' + args[0] + ' failed')));
  });
}

export async function withTemp(run) {
  const dir = await mkdtemp(join(tmpdir(), 'croncoil-'));
  try { return await run(dir); }
  finally { await rm(dir, { recursive: true, force: true }); }
}

export async function authenticate(env, interactive) {
  if (env.CLOUDFLARE_API_TOKEN) return env.CLOUDFLARE_API_TOKEN;
  if (env.CLOUDFLARE_API_KEY || env.CLOUDFLARE_EMAIL) throw new Error('Use a scoped Cloudflare API token or Wrangler login');
  return withTemp(async cwd => {
    const options = { cwd, env };
    try { await wrangler(['whoami', '--json'], options); }
    catch {
      if (!interactive) throw new Error('Cloudflare login required. Run npx wrangler login first.');
      await wrangler(['login'], { ...options, interactive: true });
    }
    const credentials = JSON.parse(await wrangler(['auth', 'token', '--json'], options));
    if (typeof credentials?.token !== 'string' || !credentials.token) throw new Error('Cloudflare login did not provide a token');
    return credentials.token;
  });
}

export async function deployWithWrangler({ account, name, uuid, keys, bundle, token, env, dryRun = false }) {
  await withTemp(async cwd => {
    await writeFile(join(cwd, 'index.js'), bundle.module);
    for (const asset of bundle.assets) {
      const target = join(cwd, 'assets', ...asset.path.split('/'));
      await mkdir(dirname(target), { recursive: true });
      await writeFile(target, Buffer.from(asset.content, 'base64'));
    }
    await writeFile(join(cwd, 'wrangler.json'), JSON.stringify({
      account_id: account, name, main: 'index.js', compatibility_date: bundle.compatibilityDate,
      workers_dev: true, preview_urls: false,
      ...(bundle.statusEdgeCache && { exports: statusCacheExports }),
      vars: { CRONCOIL_INSTALL_ID: uuid, CRONCOIL_RELEASE: bundle.version },
      assets: { directory: './assets', binding: 'ASSETS', ...assetRouting },
      durable_objects: { bindings: [{ name: 'SCHEDULER', class_name: 'Scheduler' }] },
      migrations: [{ tag: 'v1', new_sqlite_classes: ['Scheduler'] }],
    }));
    await writeFile(join(cwd, 'secrets.json'), JSON.stringify(keys), { mode: 0o600 });
    await wrangler(['deploy', '--no-bundle', '--config', 'wrangler.json', '--secrets-file', 'secrets.json',
      ...(dryRun ? ['--dry-run'] : [])], {
      cwd, env: { ...env, CLOUDFLARE_ACCOUNT_ID: account, CLOUDFLARE_API_TOKEN: token ?? '' },
    });
  });
}

export function localState(env) {
  const root = process.platform === 'win32' ? join(env.LOCALAPPDATA ?? join(homedir(), 'AppData', 'Local'), 'CronCoil') :
    join(env.XDG_CONFIG_HOME ?? join(homedir(), '.config'), 'croncoil');
  async function read(path) {
    try { return JSON.parse(await readFile(path, 'utf8')); }
    catch (error) { if (error.code === 'ENOENT') return null; throw error; }
  }
  return {
    readRecord: (account, worker) => read(join(root, account, worker + '.json')),
    async lock(account, worker, run) {
      const directory = join(root, account);
      await mkdir(directory, { recursive: true, mode: 0o700 });
      const lockPath = join(directory, worker + '.lock');
      let lock;
      try { lock = await open(lockPath, 'wx', 0o600); }
      catch (error) {
        if (error.code === 'EEXIST') throw new Error('Another operation owns ' + lockPath + '. Clear a stale lock only after verifying it stopped.');
        throw error;
      }
      const backup = join(directory, worker + '.secrets.json');
      const recordPath = join(directory, worker + '.json');
      try {
        return await run({
          backup,
          readBackup: () => read(backup),
          saveBackup: value => writeFile(backup, JSON.stringify(value, null, 2), { flag: 'wx', mode: 0o600 }),
          readRecord: () => read(recordPath),
          saveRecord: async value => {
            const pending = recordPath + '.tmp';
            await writeFile(pending, JSON.stringify(value, null, 2), { mode: 0o600 });
            await rename(pending, recordPath);
          },
        });
      } finally {
        await lock.close();
        await rm(lockPath, { force: true });
      }
    },
  };
}
