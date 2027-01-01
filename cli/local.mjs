import { spawn, spawnSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { createRequire } from 'node:module';
import { homedir, hostname, tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { link, mkdir, mkdtemp, open, readFile, readdir, rename, rm, writeFile } from 'node:fs/promises';
import { assetRouting, statusCacheExports } from './cloudflare.mjs';

const require = createRequire(import.meta.url);
const wranglerBin = () => join(dirname(require.resolve('wrangler/package.json')), 'bin', 'wrangler.js');
// Windows environment names are case-insensitive, so compare uppercase.
const blockedEnvNames = new Set(['WRANGLER_OUTPUT_FILE_PATH', 'WRANGLER_OUTPUT_FILE_DIRECTORY',
  'NODE_OPTIONS', 'CRONCOIL_CLOUDFLARE_BUILDS_TOKEN']);
export const safeEnv = env => Object.fromEntries(Object.entries(env).filter(([name]) =>
  !blockedEnvNames.has(name.toUpperCase())));
const activeTempDirs = new Set();
const activeChildren = new Set();
const activeLocks = new Map();
const subprocessOutputLimit = 64 * 1024;
const subprocessTimeoutMs = 120_000;
// Interactive children (the browser login) wait for the user; 0 disables the timer.
const interactiveTimeoutMs = 0;
const interactiveTimeoutEnv = 'CRONCOIL_INTERACTIVE_TIMEOUT_MS';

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

function childClosed(child) {
  if (child.exitCode !== null || child.signalCode !== null) return Promise.resolve();
  return new Promise(resolve => {
    const done = () => { child.off('close', done); child.off('exit', done); resolve(); };
    child.once('close', done);
    child.once('exit', done);
  });
}

function terminateChild(child) {
  try { child.kill('SIGTERM'); } catch { /* The child may already have exited. */ }
  const timer = setTimeout(() => {
    try { child.kill('SIGKILL'); } catch { /* The child may already have exited. */ }
  }, 1_000);
  timer.unref?.();
}

export async function cleanupCliResources() {
  const children = [...activeChildren];
  for (const child of children) terminateChild(child);
  if (children.length) {
    await Promise.race([
      Promise.all(children.map(childClosed)),
      new Promise(resolve => { const timer = setTimeout(resolve, 1_000); timer.unref?.(); }),
    ]);
    for (const child of activeChildren) {
      try { child.kill('SIGKILL'); } catch { /* The child may already have exited. */ }
    }
  }
  const dirs = [...activeTempDirs];
  activeTempDirs.clear();
  await Promise.all(dirs.map(directory => rm(directory, { recursive: true, force: true }).catch(() => {})));
  const locks = [...activeLocks];
  activeLocks.clear();
  await Promise.all(locks.map(([path, token]) => releaseLock(path, token).catch(() => {})));
}

export function installSignalHandlers() {
  let stopping = false;
  const handle = signal => {
    if (stopping) return;
    stopping = true;
    cleanupCliResources().finally(() => process.exit(signal === 'SIGINT' ? 130 : 143));
  };
  const onInterrupt = () => handle('SIGINT');
  const onTerminate = () => handle('SIGTERM');
  process.on('SIGINT', onInterrupt);
  process.on('SIGTERM', onTerminate);
  return () => {
    process.off('SIGINT', onInterrupt);
    process.off('SIGTERM', onTerminate);
  };
}

export function runProcess(command, args, options = {}) {
  const { cwd, env, interactive = false, timeoutMs = subprocessTimeoutMs,
    interactiveTimeout = interactiveTimeoutMs,
    outputLimit = subprocessOutputLimit, label = command } = options;
  // Interactive calls get their own (usually disabled) timer; ordinary children keep the strict bound.
  const effectiveTimeoutMs = interactive ? interactiveTimeout : timeoutMs;
  return new Promise((resolve, reject) => {
    let child;
    try {
      child = spawn(command, args, {
        cwd, env, windowsHide: true,
        stdio: interactive ? 'inherit' : ['ignore', 'pipe', 'pipe'],
      });
    } catch (error) {
      reject(error);
      return;
    }
    activeChildren.add(child);
    let settled = false;
    let timedOut = false;
    let overflow = false;
    let stdout = '';
    let stderr = '';
    let timer;
    const finish = (error, value) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      activeChildren.delete(child);
      if (error) reject(error);
      else resolve(value);
    };
    const collect = (kind, chunk) => {
      if (overflow) return;
      const next = (kind === 'stdout' ? stdout : stderr) + chunk.toString();
      if (next.length > outputLimit) {
        overflow = true;
        terminateChild(child);
        return;
      }
      if (kind === 'stdout') stdout = next;
      else stderr = next;
    };
    if (!interactive) {
      child.stdout?.on('data', chunk => collect('stdout', chunk));
      child.stderr?.on('data', chunk => collect('stderr', chunk));
    }
    if (Number.isFinite(effectiveTimeoutMs) && effectiveTimeoutMs > 0) {
      timer = setTimeout(() => {
        timedOut = true;
        terminateChild(child);
      }, effectiveTimeoutMs);
      timer.unref?.();
    }
    child.once('error', error => finish(error));
    child.once('close', (code, signal) => {
      if (timedOut) return finish(new Error(label + ' timed out after ' + Math.ceil(effectiveTimeoutMs / 1000) + 's'));
      if (overflow) return finish(new Error(label + ' output limit exceeded'));
      if (code === 0) return finish(null, stdout);
      const diagnostic = stderr.replace(/\u001b\[[0-9;]*m/g, '')
        .replace(/[\x00-\x08\x0b-\x1f\x7f]/g, ' ')
        .replace(/\s+/g, ' ').trim().slice(0, 300);
      finish(new Error(label + ' failed' + (code !== null ? ' (exit ' + code + ')' : signal ? ' (' + signal + ')' : '') +
        (diagnostic ? ': ' + diagnostic : '')));
    });
  });
}

function wrangler(args, { cwd, env, interactive = false }) {
  const configured = Number(env?.[interactiveTimeoutEnv]);
  return runProcess(process.execPath, [wranglerBin(), ...args], {
    cwd, env: { ...safeEnv(env), WRANGLER_SEND_METRICS: 'false' }, interactive,
    ...(interactive && Number.isFinite(configured) && configured > 0 ? { interactiveTimeout: configured } : {}),
    label: 'Wrangler ' + args[0],
  });
}

async function cleanupStaleTempDirectories() {
  let entries;
  try { entries = await readdir(tmpdir(), { withFileTypes: true }); }
  catch { return; }
  for (const entry of entries) {
    const match = /^croncoil-(\d+)-/.exec(entry.name);
    if (!entry.isDirectory() || !match) continue;
    const pid = Number(match[1]);
    if (!Number.isSafeInteger(pid) || pid <= 0 || pid === process.pid) continue;
    let alive = true;
    try { process.kill(pid, 0); }
    catch (error) { alive = error.code !== 'ESRCH'; }
    if (!alive) await rm(join(tmpdir(), entry.name), { recursive: true, force: true }).catch(() => {});
  }
}

export async function withTemp(run) {
  await cleanupStaleTempDirectories();
  const directory = await mkdtemp(join(tmpdir(), 'croncoil-' + process.pid + '-'));
  activeTempDirs.add(directory);
  try { return await run(directory); }
  finally {
    activeTempDirs.delete(directory);
    await rm(directory, { recursive: true, force: true });
  }
}

export async function authenticate(env, interactive, notify = () => {}) {
  if (env.CLOUDFLARE_API_TOKEN) return env.CLOUDFLARE_API_TOKEN;
  if (env.CLOUDFLARE_API_KEY || env.CLOUDFLARE_EMAIL) throw new Error('Use a scoped Cloudflare API token or Wrangler login');
  return withTemp(async cwd => {
    const options = { cwd, env };
    try { await wrangler(['whoami', '--json'], options); }
    catch {
      if (!interactive) throw new Error('Cloudflare login required. Run npx wrangler login first.');
      notify('Waiting for Cloudflare browser sign-in. Finish it in the browser; press Ctrl+C to cancel.');
      // Interactive login inherits the terminal and has no generic timeout, so a slow sign-in can finish.
      await wrangler(['login'], { ...options, interactive: true });
    }
    const credentials = JSON.parse(await wrangler(['auth', 'token', '--json'], options));
    if (typeof credentials?.token !== 'string' || !credentials.token) throw new Error('Cloudflare login did not provide a token');
    return credentials.token;
  });
}

export async function deployWithWrangler({ account, name, uuid, keys, bundle, token, env, dryRun = false,
  logArchive }) {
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
      ...(logArchive?.namespaceId && { kv_namespaces: [{ binding: 'CRONCOIL_LOG_ARCHIVE', id: logArchive.namespaceId }] }),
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

async function writeAtomically(path, value, { overwrite = true, mode = 0o600 } = {}) {
  const pending = path + '.' + randomUUID() + '.tmp';
  let handle;
  try {
    handle = await open(pending, 'wx', mode);
    await handle.writeFile(JSON.stringify(value, null, 2));
    await handle.sync();
    await handle.close();
    handle = undefined;
    if (overwrite) await rename(pending, path);
    else await link(pending, path);
  } finally {
    await handle?.close().catch(() => {});
    await rm(pending, { force: true }).catch(() => {});
  }
}

async function releaseLock(lockPath, token) {
  let current;
  try { current = JSON.parse(await readFile(lockPath, 'utf8')); }
  catch (error) { if (error.code === 'ENOENT') return; throw error; }
  if (current?.token !== token) return;
  await rm(lockPath, { force: true });
}

async function lockMetadata(lockPath) {
  let raw;
  try { raw = await readFile(lockPath, 'utf8'); }
  catch (error) { if (error.code === 'ENOENT') return undefined; throw error; }
  try { return JSON.parse(raw); } catch { return null; }
}

function staleLockReason(info) {
  if (!info || typeof info !== 'object' || typeof info.token !== 'string' || !Number.isSafeInteger(info.pid) ||
      info.pid <= 0 || typeof info.hostname !== 'string' || !Number.isFinite(info.createdAt)) {
    return { stale: false, detail: 'the lock has no recoverable owner metadata' };
  }
  if (info.hostname !== hostname()) return { stale: false, detail: 'the lock is owned by ' + info.hostname };
  let alive = true;
  try { process.kill(info.pid, 0); }
  catch (error) { alive = error.code !== 'ESRCH'; }
  if (alive) return { stale: false, detail: 'the lock owner PID ' + info.pid + ' is still running' };
  if (info.createdAt > Date.now() + 60_000) return { stale: false, detail: 'the lock timestamp is in the future' };
  return { stale: true, info };
}

export function localState(env) {
  const root = process.platform === 'win32' ? join(env.LOCALAPPDATA ?? join(homedir(), 'AppData', 'Local'), 'CronCoil') :
    join(env.XDG_CONFIG_HOME ?? join(homedir(), '.config'), 'croncoil');
  const configPath = join(root, 'config.json');
  async function read(path) {
    try { return JSON.parse(await readFile(path, 'utf8')); }
    catch (error) { if (error.code === 'ENOENT') return null; throw error; }
  }
  return {
    readRecord: (account, worker) => read(join(root, account, worker + '.json')),
    readConfig: () => read(configPath),
    async saveConfig(value) {
      await mkdir(root, { recursive: true, mode: 0o700 });
      await writeAtomically(configPath, value);
    },
    async lock(account, worker, run) {
      const directory = join(root, account);
      await mkdir(directory, { recursive: true, mode: 0o700 });
      const lockPath = join(directory, worker + '.lock');
      let token;
      for (let attempt = 0; attempt < 3 && !token; attempt++) {
        const candidateToken = randomUUID();
        const pending = lockPath + '.' + randomUUID() + '.tmp';
        let handle;
        let linked = false;
        try {
          handle = await open(pending, 'wx', 0o600);
          await handle.writeFile(JSON.stringify({
            version: 1, pid: process.pid, hostname: hostname(), createdAt: Date.now(), token: candidateToken,
          }));
          await handle.sync();
          await handle.close();
          handle = undefined;
          await link(pending, lockPath);
          linked = true;
          token = candidateToken;
        } catch (error) {
          if (error.code !== 'EEXIST') throw error;
        } finally {
          await handle?.close().catch(() => {});
          await rm(pending, { force: true }).catch(() => {});
        }
        if (linked) break;
        const existing = await lockMetadata(lockPath);
        if (existing === undefined) continue;
        const status = staleLockReason(existing);
        if (!status.stale) {
          throw new Error('Another operation owns ' + lockPath + ' (' + status.detail + '). Clear a stale lock only after verifying it stopped.');
        }
        const stalePath = lockPath + '.stale-' + randomUUID();
        try { await rename(lockPath, stalePath); }
        catch (error) { if (error.code === 'ENOENT') continue; throw error; }
        const moved = await lockMetadata(stalePath);
        if (moved?.token !== existing.token) {
          await link(stalePath, lockPath).catch(() => {});
          await rm(stalePath, { force: true }).catch(() => {});
          throw new Error('Another operation owns ' + lockPath + ' (the lock changed during stale recovery).');
        }
        await rm(stalePath, { force: true }).catch(() => {});
      }
      if (!token) throw new Error('Could not acquire ' + lockPath + '. Another operation may own it.');
      activeLocks.set(lockPath, token);
      const backup = join(directory, worker + '.secrets.json');
      const ownerBackup = join(directory, worker + '.owner-token.json');
      const recordPath = join(directory, worker + '.json');
      try {
        return await run({
          backup,
          readBackup: () => read(backup),
          saveBackup: value => writeAtomically(backup, value, { overwrite: false, mode: 0o600 }),
          replaceBackup: value => writeAtomically(backup, value),
          ownerBackup,
          readOwnerBackup: () => read(ownerBackup),
          saveOwnerBackup: value => writeAtomically(ownerBackup, value),
          quarantineBackup: async () => {
            const invalid = backup + '.invalid-' + Date.now();
            try { await rename(backup, invalid); return invalid; }
            catch (error) { if (error.code === 'ENOENT') return null; throw error; }
          },
          readRecord: () => read(recordPath),
          saveRecord: value => writeAtomically(recordPath, value, { overwrite: true, mode: 0o600 }),
        });
      } finally {
        activeLocks.delete(lockPath);
        await releaseLock(lockPath, token).catch(() => {});
      }
    },
  };
}
