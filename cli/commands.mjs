import { randomBytes, randomUUID } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { createInterface } from 'node:readline/promises';
import { setTimeout as delay } from 'node:timers/promises';
import { parseArgs } from 'node:util';
import { checkBindings, cloudflare, installId } from './cloudflare.mjs';
import { authenticate, copyOwnerToken, deployWithWrangler, localState } from './local.mjs';
import { compare, latestReleaseVersion, loadBundle, loadRelease, stableVersion } from './release.mjs';
import { stageOutput } from './terminal.mjs';

const version = JSON.parse(await readFile(new URL('./package.json', import.meta.url))).version;
const accountId = /^[a-f0-9]{32}$/i;
const workerName = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/;
const ownerTokenPattern = /^[\w-]{43}$/;
const repo = 'https://github.com/0xarchit/CronCoil';
const links = 'Setup and troubleshooting: ' + repo + '#readme\nIf CronCoil helps you, star the repo: ' + repo;
const wordmark = '+--------------------------+\n| CronCoil   / /   Workers |\n+--------------------------+';
const help = [
  'CronCoil CLI',
  '  npx croncoil@latest deploy     Create a Worker in your Cloudflare account.',
  '  npx croncoil@latest update     Update a Worker installed by the CLI.',
  '  npx croncoil@latest update --worker croncoil --dry-run  Review a named Worker.',
  '',
  'Use Node.js 24 and enable a workers.dev subdomain in Cloudflare.',
  'Wrangler opens Cloudflare sign-in when needed. Keep the credentials backup from deploy.',
  'Interactive deploy copies the dashboard login token when a clipboard is available.',
  'For updates, enter the Worker name or press Enter to search the selected account.',
  'Manage the Worker through CronCoil CLI and keep it separate from Git deployments.',
  '',
  'Options:',
  '  --account ID                  Select a Cloudflare account ID.',
  '  --worker NAME                 Select a Worker by name.',
  '  --expect-worker-tag TAG       Pin the Worker identity for unattended updates.',
  '  --yes                         Confirm with explicit account and Worker options.',
  '  --release VERSION             Choose a published Worker version, e.g. 0.2.3.',
  '  --version                     Print the CLI version.',
  '',
  links,
].join('\n');

function output() {
  return {
    interactive: Boolean(process.stdin.isTTY && process.stdout.isTTY),
    print: console.log,
    copyOwnerToken,
    async ask(prompt) {
      const reader = createInterface({ input: process.stdin, output: process.stdout });
      try { return (await reader.question(prompt)).trim(); }
      finally { reader.close(); }
    },
  };
}

async function choose(rows, label, describe, io) {
  if (!rows.length) throw new Error('No eligible ' + label + ' found');
  if (rows.length === 1) return rows[0];
  if (!io.interactive) throw new Error('Select a ' + label + ' explicitly');
  rows.forEach((row, index) => io.print(String(index + 1) + '. ' + describe(row)));
  const selected = Number(await io.ask('Choose ' + label + ': '));
  if (!Number.isInteger(selected) || selected < 1 || selected > rows.length) throw new Error('Invalid ' + label + ' selection');
  return rows[selected - 1];
}

async function confirm(io, yes) {
  if (yes) return;
  if (!io.interactive) throw new Error('Confirmation requires a terminal or explicit --yes options');
  if ((await io.ask('Continue? [y/N] ')).toLowerCase() !== 'y') throw new Error('Cancelled');
}

export async function health(fetcher, url, release, headers, checkScheduler = false) {
  try {
    const endpoint = new URL('/.well-known/croncoil', url);
    if (checkScheduler) endpoint.searchParams.set('check', 'scheduler');
    const response = await fetcher(endpoint, {
      headers, redirect: 'error', cache: 'no-store', signal: AbortSignal.timeout(5_000),
    });
    const status = await response.json();
    if (status?.product !== 'croncoil' || status.version !== release) return 'unknown';
    if (response.status === 503 && status.ready === false) return 'failed';
    return response.ok && status.ready === true && (!checkScheduler || status.schedulerReady === true) ? 'ready' : 'unknown';
  } catch { return 'unknown'; }
}

async function probe(io, origin, release, { headers, checkScheduler } = {}) {
  let last = 'unknown';
  for (let attempt = 0; attempt < 5; attempt++) {
    last = await io.probe(origin, release, headers, checkScheduler);
    if (last === 'ready') return last;
    if (attempt < 4) await io.wait(1_500 * (attempt + 1));
  }
  return last;
}

async function current(api, account, name, tag) {
  const worker = (await api.workers(account)).find(item => item.id === name);
  if (!worker || worker.tag !== tag) throw new Error('Worker identity changed. Stop and reselect the target.');
  return api.active(account, worker);
}

async function switchVersion(api, account, worker, versionId) {
  try {
    const promoted = await api.promote(account, worker.id, versionId);
    if (promoted?.id) return promoted.id;
  }
  catch {
    // A failed reply can follow a successful switch. Reconcile through a read.
  }
  const state = await current(api, account, worker.id, worker.tag);
  if (state?.versionId !== versionId) throw new Error('Could not confirm deployment. Inspect the active Cloudflare deployment before retrying.');
  return state.deploymentId;
}

function requireKnownIdentity(record, worker, active) {
  if (!worker.tag || (record && (worker.tag !== record.tag || active.uuid !== record.uuid))) {
    throw new Error('Saved Worker identity no longer matches this installation');
  }
}

function showTarget(io, account, worker, release, installed, url) {
  io.print('Account: ' + account.name + ' (' + account.id + ')');
  io.print('Worker: ' + worker.id + (worker.tag ? ' (' + worker.tag + ')' : ''));
  if (installed) io.print('Installed Worker release: ' + installed);
  io.print('Selected Worker release: ' + release);
  if (url) io.print('Dashboard: ' + url);
}

async function reportCredentials(io, options, journal) {
  io.print('Credentials backup: ' + journal.backup);
  if (!io.interactive || options.yes) return;
  let copied = false;
  try {
    const token = (await journal.readBackup())?.CRONCOIL_OWNER_TOKEN;
    if (typeof token === 'string' && ownerTokenPattern.test(token)) copied = io.copyOwnerToken(token);
  } catch {
    // A clipboard or backup read failure does not undo a verified deployment.
  }
  io.print(copied ? 'Dashboard login token copied to clipboard.'
    : 'Copy CRONCOIL_OWNER_TOKEN from the credentials backup to sign in.');
}

async function deploy(options, ctx) {
  const { api, account, io, state, release, getBundle, deployWorker } = ctx;
  const name = options.worker ?? ((io.interactive ? await io.ask('Worker name [croncoil]: ') : '') || 'croncoil');
  if (!workerName.test(name)) throw new Error('Use a lowercase Worker name with letters, digits or hyphens');
  const lookup = async () => (await api.workers(account.id)).find(worker => worker.id === name);
  const existing = await lookup();
  const url = await api.dashboard(account.id, name, !existing);
  showTarget(io, account, { id: name }, release.version, null, url);
  if (options['dry-run']) {
    if (existing) throw new Error('Worker name is occupied');
    io.print('Dry run complete. This name is available.');
    return;
  }
  await state.lock(account.id, name, async journal => {
    const record = await journal.readRecord();
    const occupied = await lookup();
    if (occupied) {
      const active = await api.active(account.id, occupied);
      if (!record?.pending || !occupied.tag || !active?.managed || active.uuid !== record.uuid) {
        throw new Error('Worker name is occupied. Choose a different name or use update.');
      }
      checkBindings(active.bindings);
      await io.stage('Verifying the pending Worker dashboard.', async () => {
        if (await probe(io, url, active.release, { checkScheduler: active.release === release.version && release.schedulerHealth }) !== 'ready') {
          throw new Error('Pending deployment exists. Its health check did not pass.');
        }
      });
      await journal.saveRecord({ uuid: active.uuid, tag: occupied.tag, url });
      io.print('Deployment verified: ' + url + '/login');
      await reportCredentials(io, options, journal);
      return;
    }
    if (record && !record.pending) throw new Error('A previous installation used this name. Choose a new Worker name.');
    await confirm(io, options.yes);
    const bundle = await io.stage('Downloading and verifying CronCoil ' + release.version + '.', getBundle);
    const uuid = record?.uuid ?? randomUUID();
    let keys = await journal.readBackup();
    if (!keys) {
      if (record) throw new Error('Pending deployment credentials backup is missing');
      keys = { CRONCOIL_OWNER_TOKEN: randomBytes(32).toString('base64url'), CRONCOIL_ENCRYPTION_KEY: randomBytes(32).toString('base64') };
      await journal.saveBackup(keys);
    }
    if (!ownerTokenPattern.test(keys.CRONCOIL_OWNER_TOKEN ?? '') ||
        !/^[A-Za-z0-9+/]{43}=$/.test(keys.CRONCOIL_ENCRYPTION_KEY ?? '')) {
      throw new Error('Saved credentials backup is invalid');
    }
    await journal.saveRecord({ pending: true, uuid, url });
    io.print('Save these credentials in your password manager: ' + journal.backup);
    if (await lookup()) throw new Error('Worker name became occupied before deployment');
    await io.stage('Deploying the Worker, assets, and scheduler with Wrangler.', () =>
      deployWorker({ account: account.id, name, uuid, keys, bundle, token: ctx.token, env: ctx.env }));
    const created = await io.stage('Checking the deployed Worker and dashboard.', async () => {
      const worker = await lookup();
      const active = worker && await api.active(account.id, worker);
      if (!worker?.tag || active?.uuid !== uuid || active.release !== release.version ||
          await probe(io, url, active.release, { checkScheduler: release.schedulerHealth }) !== 'ready') {
        throw new Error('Deployment was submitted. Run deploy again with the same account and name to verify it.');
      }
      checkBindings(active.bindings);
      return worker;
    });
    await journal.saveRecord({ uuid, tag: created.tag, url });
    io.print('Deployed: ' + url + '/login');
    await reportCredentials(io, options, journal);
  });
}

async function update(options, ctx) {
  const { api, account, io, state, release, getBundle } = ctx;
  const name = options.worker ?? (io.interactive ? await io.ask('Worker name (press Enter to find CronCoil Workers): ') : '');
  if (name && !workerName.test(name)) throw new Error('Use a lowercase Worker name with letters, digits or hyphens');
  const workers = await io.stage('Reading Workers in the selected account.', () => api.workers(account.id));
  let worker;
  if (name) worker = workers.find(item => item.id === name);
  else {
    const installs = await io.stage('Inspecting 0/' + workers.length + ' Workers for CronCoil.', async progress => {
      let inspected = 0;
      const found = [];
      const batchSize = 4;
      for (let i = 0; i < workers.length; i += batchSize) {
        const batch = await Promise.all(workers.slice(i, i + batchSize).map(async item => {
          const active = await api.active(account.id, item);
          progress('Inspected ' + (++inspected) + '/' + workers.length + ' Workers.');
          return active?.managed ? { ...item, release: active.release } : null;
        }));
        found.push(...batch.filter(Boolean));
      }
      return found;
    });
    io.print('Found ' + installs.length + ' CronCoil installation' + (installs.length === 1 ? '' : 's') + ' among ' + workers.length + ' Workers.');
    worker = await choose(installs, 'Worker', item => item.id + ' (' + item.release + ', ' + item.tag?.slice(-8) + ')', io);
  }
  if (!worker || !worker.tag || (options['expect-worker-tag'] && worker.tag !== options['expect-worker-tag'])) {
    throw new Error('Worker was not found or its identity does not match');
  }
  const baseline = await api.active(account.id, worker);
  if (baseline?.split) throw new Error('Resolve split production traffic before updating');
  if (!baseline?.managed || !installId.test(baseline.uuid)) throw new Error('This Worker is not a managed CronCoil CLI installation');
  checkBindings(baseline.bindings);
  requireKnownIdentity(await state.readRecord(account.id, worker.id), worker, baseline);
  const versionOrder = compare(baseline.release, release.version);
  if (versionOrder > 0 && options.release) throw new Error('Selected release is older than the installed Worker (' + baseline.release + ')');
  if (versionOrder >= 0) {
    showTarget(io, account, worker, release.version, baseline.release);
    io.print(worker.id + ' is already on ' + baseline.release + '.');
    return;
  }
  if (compare(baseline.release, release.minSource) < 0) throw new Error('This release does not support updating from ' + baseline.release);
  const url = await api.dashboard(account.id, worker.id);
  showTarget(io, account, worker, release.version, baseline.release, url);
  if (options['dry-run']) {
    io.print('Dry run complete. This Worker is eligible for the selected release.');
    return;
  }
  await state.lock(account.id, worker.id, async journal => {
    requireKnownIdentity(await journal.readRecord(), worker, baseline);
    await confirm(io, options.yes);
    const bundle = await io.stage('Downloading and verifying CronCoil ' + release.version + '.', getBundle);
    async function requireBaseline() {
      const latest = await current(api, account.id, worker.id, worker.tag);
      if (latest?.deploymentId !== baseline.deploymentId || latest.versionId !== baseline.versionId ||
          latest.uuid !== baseline.uuid) throw new Error('Active deployment changed. Run update again to review the new baseline.');
    }
    await requireBaseline();
    const candidate = await io.stage('Uploading a candidate version while the current version stays live.', () => api.stage(account.id, worker, baseline, bundle));
    const { bindings, flags } = await api.version(account.id, worker.id, candidate);
    checkBindings(bindings, baseline);
    if (bindings.CRONCOIL_RELEASE?.text !== release.version ||
        JSON.stringify([...flags].sort()) !== JSON.stringify([...baseline.flags].sort())) {
      throw new Error('Candidate release or runtime flags do not match the update');
    }
    const access = ctx.env.CF_ACCESS_CLIENT_ID && ctx.env.CF_ACCESS_CLIENT_SECRET;
    if (access && /^[a-f0-9]{8}-/i.test(candidate)) {
      const preview = new URL(url);
      preview.hostname = candidate.slice(0, 8) + '-' + preview.hostname;
      const previewStatus = await probe(io, preview, release.version, { headers: {
        'CF-Access-Client-Id': ctx.env.CF_ACCESS_CLIENT_ID,
        'CF-Access-Client-Secret': ctx.env.CF_ACCESS_CLIENT_SECRET,
      } });
      if (previewStatus !== 'ready') throw new Error('Protected Version URL health check failed');
    }
    await requireBaseline();
    await journal.saveRecord({ uuid: baseline.uuid, tag: worker.tag, url, previous: baseline.versionId, candidate });
    const promoted = await io.stage('Candidate checks passed. Switching production traffic.', () => switchVersion(api, account.id, worker, candidate));
    const live = await io.stage(release.schedulerHealth ? 'Checking the live dashboard and scheduler.' : 'Checking the live dashboard.',
      () => probe(io, url, release.version, { checkScheduler: release.schedulerHealth }), result => result === 'ready');
    const active = await current(api, account.id, worker.id, worker.tag);
    if (live === 'ready' && active?.versionId === candidate) {
      io.print('Updated to ' + release.version + ': ' + url);
      return;
    }
    if (live === 'failed' && active?.versionId === candidate && active.deploymentId === promoted && release.rollbackCompatible) {
      const rollback = await switchVersion(api, account.id, worker, baseline.versionId);
      const restored = await current(api, account.id, worker.id, worker.tag);
      if (restored?.versionId === baseline.versionId && restored.deploymentId === rollback) {
        throw new Error('Candidate health check failed. Restored ' + baseline.release + '.');
      }
    }
    throw new Error('Live update could not be verified. Inspect Cloudflare Deployments. Previous version: ' + baseline.versionId);
  });
}

export async function run(args, overrides = {}) {
  const { values: options, positionals } = parseArgs({ args, allowPositionals: true, options: {
    account: { type: 'string' }, worker: { type: 'string' }, 'expect-worker-tag': { type: 'string' },
    release: { type: 'string' }, 'dry-run': { type: 'boolean' }, yes: { type: 'boolean' },
    help: { type: 'boolean', short: 'h' }, version: { type: 'boolean', short: 'v' },
  } });
  const io = { ...output(), ...overrides.io };
  if (options.version) return io.print(version);
  if (options.help || !positionals.length) return io.print(help);
  const [command] = positionals;
  if (positionals.length !== 1 || !['deploy', 'update'].includes(command)) throw new Error(help);
  const env = overrides.env ?? process.env;
  const requested = options.account ?? env.CLOUDFLARE_ACCOUNT_ID;
  if ((options.account && env.CLOUDFLARE_ACCOUNT_ID && options.account !== env.CLOUDFLARE_ACCOUNT_ID) ||
      (requested !== undefined && !accountId.test(requested))) throw new Error('Cloudflare account ID is invalid or conflicts with the environment');
  if (options.worker !== undefined && !workerName.test(options.worker)) throw new Error('Invalid Worker name');
  if ((options.yes || !io.interactive) && !options['dry-run'] &&
      (!options.account || !options.worker || !options.yes || (command === 'update' && !options['expect-worker-tag']))) {
    throw new Error('Unattended writes require --account, --worker, --yes and, for update, --expect-worker-tag');
  }
  if (options.release !== undefined && !stableVersion(options.release)) throw new Error('Use --release MAJOR.MINOR.PATCH');
  const fetcher = overrides.fetcher ?? fetch;
  io.stage ??= stageOutput({ ...io, interactive: io.interactive && !options.yes }, process.stdout, env);
  if (io.interactive && !options.yes) io.print(wordmark);
  io.print('CronCoil CLI ' + version);
  const [release, latest] = await io.stage('Checking GitHub for the selected Worker release.', () => Promise.all([
    loadRelease(options.release, version, fetcher),
    options.release ? latestReleaseVersion(fetcher).catch(() => null) : null,
  ]));
  io.print('Latest Worker release: ' + (options.release ? latest ?? 'unavailable' : release.version));
  io.print('Checking Cloudflare access and available accounts.');
  const token = await (overrides.authenticate ?? authenticate)(env, io.interactive && !options['dry-run']);
  const api = cloudflare(token, fetcher);
  const accounts = await io.stage('Reading available Cloudflare accounts.', () => api.accounts());
  const account = requested ? accounts.find(row => row.id === requested) :
    await choose(accounts, 'account', row => row.name + ' (' + row.id.slice(-8) + ')', io);
  if (!account || !accountId.test(account.id)) throw new Error('Cloudflare account was not found or is inaccessible');
  io.probe ??= (...probeArgs) => health(fetcher, ...probeArgs);
  io.wait ??= delay;
  const ctx = { api, account, io, state: overrides.state ?? localState(env), release, env, token,
    getBundle: () => loadBundle(release, fetcher), deployWorker: overrides.deployWorker ?? deployWithWrangler };
  await (command === 'deploy' ? deploy : update)(options, ctx);
  io.print(links);
}
