import { randomBytes, randomUUID } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { createInterface } from 'node:readline/promises';
import { setTimeout as delay } from 'node:timers/promises';
import { parseArgs } from 'node:util';
import { checkBindings, checkCandidateExports, cloudflare, installId } from './cloudflare.mjs';
import { authenticate, copyOwnerToken, deployWithWrangler, installSignalHandlers, localState } from './local.mjs';
import { compare, latestReleaseVersion, loadBundle, loadRelease, stableVersion } from './release.mjs';
import { stageOutput } from './terminal.mjs';

const version = JSON.parse(await readFile(new URL('./package.json', import.meta.url))).version;
const accountId = /^[a-f0-9]{32}$/i;
const workerName = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/;
const ownerTokenPattern = /^[\w-]{43}$/;
const repo = 'https://github.com/0xarchit/CronCoil';
const links = 'Setup and troubleshooting: ' + repo + '#readme\nIf CronCoil helps you, star the repo: ' + repo;
const wordmark = [
  '       .-------.',
  "     .-'       '-.",
  '    /   .-----.   \\',
  '   |   /       \\   |    CronCoil',
  '   |  |   o--.  |  |    HTTP scheduler for Cloudflare Workers',
  '    \\  \\     /  /',
  "     '-.'----'.-'",
  "        '----'",
  '',
].join('\n');
const help = [
  'CronCoil CLI',
  '  npx croncoil@latest deploy     Create a Worker in your Cloudflare account.',
  '  npx croncoil@latest update     Update a Worker installed by the CLI.',
  '  npx croncoil@latest reset-token --worker croncoil  Reset the dashboard login token.',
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
  '  --expect-worker-tag TAG       Pin the Worker identity for unattended updates and token resets.',
  '  --yes                         Confirm with explicit account and Worker options.',
  '  --release VERSION             Choose a published Worker version, e.g. 0.2.3.',
  '  --archive-kv                  Archive expired attempt logs in Workers KV when deploying or updating.',
  '  --no-archive-kv               Disable archived attempt logs when deploying or updating.',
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

const logArchiveTitle = name => 'croncoil-' + name + '-log-archive';
function logArchiveBinding(bindings) {
  const binding = bindings?.CRONCOIL_LOG_ARCHIVE;
  if (binding?.type !== 'kv_namespace') return null;
  const namespaceId = binding.namespace_id ?? binding.id;
  return typeof namespaceId === 'string' && namespaceId ? { namespaceId } : null;
}
function logArchiveRecord(archive) {
  return archive?.namespaceId
    ? { enabled: true, namespaceId: archive.namespaceId, ...(archive.namespaceTitle && { namespaceTitle: archive.namespaceTitle }) }
    : { enabled: false };
}
async function readUserConfig(state) {
  try {
    const value = state.readConfig ? await state.readConfig() : null;
    return value && typeof value === 'object' && !Array.isArray(value) ? value : {};
  } catch { return {}; }
}
async function saveUserConfig(state, changes) {
  if (!state.saveConfig) return;
  await state.saveConfig({ ...(await readUserConfig(state)), ...changes, version: 1 });
}
function yesNoAnswer(answer, fallback, label) {
  const value = String(answer ?? '').trim().toLowerCase();
  if (!value) return fallback;
  if (value === 'y' || value === 'yes') return true;
  if (value === 'n' || value === 'no') return false;
  throw new Error('Answer y or n for ' + label);
}
async function chooseLogArchive({ state, io, options, name, bound }) {
  if (options['archive-kv'] && options['no-archive-kv']) {
    throw new Error('Use only one of --archive-kv and --no-archive-kv');
  }
  if (bound) {
    if (options['no-archive-kv']) {
      throw new Error('This Worker already has a log archive KV binding; the CLI preserves existing bindings.');
    }
    await saveUserConfig(state, { logArchive: true });
    return { enabled: true, namespaceId: bound.namespaceId, bound: true };
  }
  const config = await readUserConfig(state);
  const defaultYes = config.logArchive !== false;
  let enabled;
  if (options['archive-kv']) enabled = true;
  else if (options['no-archive-kv']) enabled = false;
  else if (options['dry-run']) enabled = defaultYes;
  else if (io.interactive && !options.yes) {
    enabled = yesNoAnswer(
      await io.ask('Enable archived attempt logs in Workers KV? [' + (defaultYes ? 'Y/n' : 'y/N') + '] '),
      defaultYes, 'archived attempt logs');
  } else enabled = defaultYes;
  if (!options['dry-run']) await saveUserConfig(state, { logArchive: enabled });
  return { enabled, bound: false, namespaceTitle: logArchiveTitle(name) };
}
async function resolveLogArchiveNamespace(api, io, account, name, archive) {
  if (!archive.enabled || archive.bound) return archive;
  return io.stage('Preparing the Workers KV namespace for archived attempt logs.', async () => {
    const title = archive.namespaceTitle ?? logArchiveTitle(name);
    const existing = (await api.kvNamespaces(account)).find(item => item?.title === title && typeof item.id === 'string' && item.id);
    if (existing) return { ...archive, namespaceId: existing.id, namespaceTitle: title };
    const created = await api.createKvNamespace(account, title);
    if (typeof created?.id !== 'string' || !created.id) throw new Error('Cloudflare did not return a KV namespace ID');
    return { ...archive, namespaceId: created.id, namespaceTitle: created.title ?? title };
  });
}
function archiveBindings(archive) {
  return archive.enabled && !archive.bound
    ? [{ name: 'CRONCOIL_LOG_ARCHIVE', type: 'kv_namespace', namespace_id: archive.namespaceId }]
    : [];
}
function checkArchiveBinding(bindings, archive, message) {
  if (!archive?.enabled) return;
  const bound = logArchiveBinding(bindings);
  if (!bound || (archive.namespaceId && bound.namespaceId !== archive.namespaceId)) {
    throw new Error(message);
  }
}

function accessHeaders(env) {
  return env.CF_ACCESS_CLIENT_ID && env.CF_ACCESS_CLIENT_SECRET
    ? { 'CF-Access-Client-Id': env.CF_ACCESS_CLIENT_ID, 'CF-Access-Client-Secret': env.CF_ACCESS_CLIENT_SECRET }
    : undefined;
}
const validBackup = keys => !!keys && typeof keys === 'object' && !Array.isArray(keys) &&
  ownerTokenPattern.test(keys.CRONCOIL_OWNER_TOKEN ?? '') &&
  /^[A-Za-z0-9+/]{43}=$/.test(keys.CRONCOIL_ENCRYPTION_KEY ?? '');
const backupManualInstructions = keysPath =>
  'Restore CRONCOIL_OWNER_TOKEN and CRONCOIL_ENCRYPTION_KEY from your saved copy of ' + keysPath +
  '. If no copy exists, those credentials cannot be recovered; deploy again with a new Worker name.';
async function loadBackup(journal) {
  let raw;
  try { raw = await journal.readBackup(); }
  catch { return { keys: null, problem: 'invalid' }; }
  if (raw == null) return { keys: null, problem: 'missing' };
  return validBackup(raw) ? { keys: raw, problem: null } : { keys: null, problem: 'invalid' };
}

export async function health(fetcher, url, release, headers, checkScheduler = false) {
  let response, status = null;
  try {
    const endpoint = new URL('/.well-known/croncoil', url);
    if (checkScheduler) endpoint.searchParams.set('check', 'scheduler');
    response = await fetcher(endpoint, {
      headers, redirect: 'error', cache: 'no-store', signal: AbortSignal.timeout(5_000),
    });
  } catch {
    return 'unavailable';
  }
  if (response.status === 401 || response.status === 402 || response.status === 403 || response.status === 429 ||
      (response.status >= 300 && response.status < 400)) return 'unavailable';
  try { status = await response.json(); } catch { status = null; }
  if (!status || typeof status !== 'object' || Array.isArray(status)) {
    return response.status >= 500 ? 'failed' : 'unavailable';
  }
  if (status.product !== 'croncoil') {
    if ('product' in status) return 'incompatible';
    return response.status >= 500 ? 'failed' : 'unavailable';
  }
  if (status.version !== release) return 'incompatible';
  if (status.ready === false) return 'failed';
  if (status.ready !== true) return 'unknown';
  if (!response.ok) return 'failed';
  if (!checkScheduler) return 'ready';
  if (status.schedulerReady === true) return 'ready';
  return typeof status.schedulerReady === 'boolean' ? 'incompatible' : 'unknown';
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

export class DeploymentConflictError extends Error {
  constructor(message, details = {}) {
    super(message);
    this.name = 'DeploymentConflictError';
    this.code = 'concurrent_deployment';
    Object.assign(this, details);
  }
}

export async function switchVersion(api, account, worker, versionId, expectedDeployment) {
  // Re-read immediately before the POST so a deployment that landed after the
  // baseline check is not silently overwritten.
  if (expectedDeployment) {
    const before = await current(api, account, worker.id, worker.tag);
    if (before?.deploymentId !== expectedDeployment) {
      throw new DeploymentConflictError('Active deployment changed to ' + (before?.deploymentId ?? 'none') +
        ' before switching (expected ' + expectedDeployment + '). Another deployment may be in progress; review Cloudflare Deployments and run update again.',
        { expected: expectedDeployment, active: before?.deploymentId ?? null });
    }
  }
  let promotedId;
  try {
    const promoted = await api.promote(account, worker.id, versionId);
    promotedId = promoted?.id;
  }
  catch {
    // A failed reply can follow a successful switch. Reconcile through a read.
  }
  const state = await current(api, account, worker.id, worker.tag);
  if (state?.versionId !== versionId) {
    throw new DeploymentConflictError('Could not confirm deployment: the active version is ' +
      (state?.versionId ?? 'unknown') + ', not the requested ' + versionId + '. Inspect Cloudflare Deployments before retrying.',
      { requested: versionId, promoted: promotedId ?? null, active: state?.versionId ?? null });
  }
  // A successful reply is not enough: confirm the deployment it named is the one now active.
  if (promotedId && state.deploymentId !== promotedId) {
    throw new DeploymentConflictError('Cloudflare reported deployment ' + promotedId + ' but ' + state.deploymentId +
      ' is active now. Another deployment may have superseded this switch; inspect Cloudflare Deployments.',
      { requested: versionId, promoted: promotedId, active: state.deploymentId });
  }
  // A lost reply can only be reconciled from state; that does not prove the active
  // deployment is the one this process created, so callers must not auto-rollback it.
  return { deploymentId: state.deploymentId, confirmed: Boolean(promotedId) };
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

// A recovered pending deployment is only "verified" for the release it actually runs.
export function pendingDeploymentLines(activeRelease, selectedRelease, url) {
  if (activeRelease === selectedRelease) return ['Deployment verified: ' + url + '/login'];
  return [
    'Pending Worker verified: ' + url + '/login is running ' + activeRelease + '.',
    'The selected release ' + selectedRelease + ' is not installed yet. Run update to install it.',
  ];
}

async function reportCredentials(io, options, journal) {
  const stored = await loadBackup(journal);
  if (!stored.keys) {
    io.print('Credentials backup is missing or invalid: ' + journal.backup);
    io.print(backupManualInstructions(journal.backup));
    return false;
  }
  io.print('Credentials backup: ' + journal.backup);
  if (!io.interactive || options.yes) return true;
  let copied = false;
  try {
    copied = io.copyOwnerToken(stored.keys.CRONCOIL_OWNER_TOKEN);
  } catch {
    // A clipboard or backup read failure does not undo a verified deployment.
  }
  io.print(copied ? 'Dashboard login token copied to clipboard.'
    : 'Copy CRONCOIL_OWNER_TOKEN from the credentials backup to sign in.');
  return true;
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
      const activeArchive = logArchiveBinding(active.bindings);
      if (record.logArchive?.enabled && (!activeArchive ||
          (record.logArchive.namespaceId && activeArchive.namespaceId !== record.logArchive.namespaceId))) {
        throw new Error('Pending deployment is missing the log archive KV binding.');
      }
      const archiveRecord = record.logArchive ?? (activeArchive ? logArchiveRecord({ enabled: true, ...activeArchive }) : undefined);
      await io.stage('Verifying the pending Worker dashboard.', async () => {
        if (await probe(io, url, active.release, { headers: accessHeaders(ctx.env),
          checkScheduler: active.release === release.version && release.schedulerHealth }) !== 'ready') {
          throw new Error('Pending deployment exists. Its health check did not pass.');
        }
      });
      const stored = await loadBackup(journal);
      if (!stored.keys) {
        throw new Error('Pending deployment exists, but its credentials backup is missing or invalid at ' +
          journal.backup + '. ' + backupManualInstructions(journal.backup));
      }
      await journal.saveRecord({ uuid: active.uuid, tag: occupied.tag, url, ...(archiveRecord && { logArchive: archiveRecord }) });
      for (const line of pendingDeploymentLines(active.release, release.version, url)) io.print(line);
      await reportCredentials(io, options, journal);
      return;
    }
    if (record && !record.pending) throw new Error('A previous installation used this name. Choose a new Worker name.');
    const archiveChoice = await chooseLogArchive({ state, io, options, name });
    await confirm(io, options.yes);
    const bundle = await io.stage('Downloading and verifying CronCoil ' + release.version + '.', getBundle);
    const uuid = record?.uuid ?? randomUUID();
    let backupState = await loadBackup(journal);
    let keys = backupState.keys;
    if (!keys) {
      if (record) {
        throw new Error('Pending deployment credentials backup is missing or invalid at ' + journal.backup + '. ' +
          backupManualInstructions(journal.backup));
      }
      if (backupState.problem === 'invalid' && journal.quarantineBackup) await journal.quarantineBackup();
      keys = { CRONCOIL_OWNER_TOKEN: randomBytes(32).toString('base64url'), CRONCOIL_ENCRYPTION_KEY: randomBytes(32).toString('base64') };
      await journal.saveBackup(keys);
      backupState = await loadBackup(journal);
      if (!backupState.keys) {
        throw new Error('Credentials backup could not be verified at ' + journal.backup + '. ' +
          backupManualInstructions(journal.backup));
      }
      keys = backupState.keys;
    }
    const archive = await resolveLogArchiveNamespace(api, io, account.id, name, archiveChoice);
    const archiveRecord = logArchiveRecord(archive);
    await journal.saveRecord({ pending: true, uuid, url, logArchive: archiveRecord });
    io.print('Save these credentials in your password manager: ' + journal.backup);
    if (await lookup()) throw new Error('Worker name became occupied before deployment');
    await io.stage('Deploying the Worker, assets, and scheduler with Wrangler.', () =>
      deployWorker({ account: account.id, name, uuid, keys, bundle, token: ctx.token, env: ctx.env,
        ...(archive.namespaceId && { logArchive: { namespaceId: archive.namespaceId, namespaceTitle: archive.namespaceTitle } }) }));
    const created = await io.stage('Checking the deployed Worker and dashboard.', async () => {
      const worker = await lookup();
      const active = worker && await api.active(account.id, worker);
      if (!worker?.tag || active?.uuid !== uuid || active.release !== release.version ||
          await probe(io, url, active.release, { headers: accessHeaders(ctx.env),
            checkScheduler: release.schedulerHealth }) !== 'ready') {
        throw new Error('Deployment was submitted. Run deploy again with the same account and name to verify it.');
      }
      checkBindings(active.bindings);
      checkArchiveBinding(active.bindings, archiveRecord, 'Deployed Worker is missing the log archive KV binding.');
      return worker;
    });
    const verified = await loadBackup(journal);
    if (!verified.keys) {
      throw new Error('Deployment is active, but its credentials backup is missing or invalid at ' + journal.backup + '. ' +
        backupManualInstructions(journal.backup));
    }
    await journal.saveRecord({ uuid, tag: created.tag, url, logArchive: archiveRecord });
    if (archiveRecord.enabled) io.print('Archived attempt logs use Workers KV namespace ' + archive.namespaceTitle + '.');
    io.print('Deployed: ' + url + '/login');
    await reportCredentials(io, options, journal);
  });
}

export async function verifyPending({ api, account, io, journal, worker, baseline, saved, headers }) {
  const url = saved.url ?? await api.dashboard(account.id, worker.id);
  const candidate = saved.candidate;
  const expectedRelease = saved.candidateRelease ?? baseline.release;
  const checkScheduler = saved.schedulerHealth === true;
  const activeBefore = await current(api, account.id, worker.id, worker.tag);
  // A version match alone never proves ownership: the install id must match too.
  if (activeBefore?.versionId !== candidate || activeBefore.uuid !== saved.uuid) {
    throw new Error('Active deployment changed before pending verification could run. Run update again to review the new baseline.');
  }
  const live = await io.stage(checkScheduler ? 'Rechecking the pending live dashboard and scheduler.' : 'Rechecking the pending live dashboard.',
    () => probe(io, url, expectedRelease, { headers, checkScheduler }), result => result === 'ready');
  const active = await current(api, account.id, worker.id, worker.tag);
  const ownsActive = active?.versionId === candidate && active.uuid === saved.uuid;
  // The recorded deployment id is the only proof that this process created the
  // active deployment. A newer deployment of the same version is never adopted.
  const ownsRecordedDeployment = ownsActive && !!saved.promoted && active.deploymentId === saved.promoted;
  if (ownsActive && !ownsRecordedDeployment) {
    await journal.saveRecord({ ...saved, pendingVerification: undefined,
      superseded: active.deploymentId, supersededAt: Date.now(),
      conflict: { expected: saved.promoted ?? null, active: active.deploymentId, at: Date.now() } });
    throw new DeploymentConflictError('Another deployment (' + active.deploymentId + ') of ' + candidate +
      ' is active, not the recorded ' + (saved.promoted ?? 'unknown') + '. The CLI did not adopt it and will not roll it back. ' +
      'Inspect Cloudflare Deployments; if the newer deployment is intended, run update again.',
      { requested: candidate, expected: saved.promoted ?? null, active: active.deploymentId });
  }
  if (live === 'ready' && ownsRecordedDeployment) {
    await journal.saveRecord({ uuid: saved.uuid, tag: saved.tag, url, previous: saved.previous,
      candidate, promoted: saved.promoted, verifiedAt: Date.now(),
      ...(saved.logArchive && { logArchive: saved.logArchive }) });
    io.print('Verified ' + expectedRelease + ': ' + url);
    return;
  }
  if (live === 'ready') {
    throw new Error('Pending update could not be confirmed because the active deployment changed. Inspect Cloudflare Deployments.');
  }
  if (live === 'failed' || live === 'incompatible') {
    if (ownsRecordedDeployment && saved.promotionConfirmed !== true) {
      throw new DeploymentConflictError('Candidate ' + candidate + ' is active but its promotion was not positively ' +
        'confirmed, so automatic rollback was refused. Inspect Cloudflare Deployments and roll back manually if needed. ' +
        'Previous version: ' + (saved.previous ?? 'unknown') + '.',
        { requested: candidate, expected: saved.promoted ?? null, active: active.deploymentId });
    }
    if (ownsRecordedDeployment && saved.rollbackCompatible && saved.previous) {
      const rollback = await switchVersion(api, account.id, worker, saved.previous, saved.promoted);
      const restored = await current(api, account.id, worker.id, worker.tag);
      if (rollback.confirmed && restored?.versionId === saved.previous && restored.deploymentId === rollback.deploymentId) {
        await journal.saveRecord({ uuid: saved.uuid, tag: saved.tag, url, previous: saved.previous, candidate, rolledBackAt: Date.now(),
          ...(saved.baselineLogArchive && { logArchive: saved.baselineLogArchive }) });
        throw new Error('Live update could not be verified: ' +
          (live === 'incompatible' ? 'the candidate is incompatible' : 'candidate health check failed') +
          '. Restored ' + (saved.previousRelease ?? saved.previous) + '.');
      }
      throw new Error('Rollback could not be verified. Inspect Cloudflare Deployments. Previous version: ' + saved.previous);
    }
    throw new Error('Pending live update could not be rolled back safely (' +
      (ownsRecordedDeployment ? 'rollback compatibility is not confirmed' : 'candidate deployment ownership is not confirmed') +
      '). Inspect Cloudflare Deployments. Previous version: ' + (saved.previous ?? 'unknown'));
  }
  if (live === 'unavailable') {
    throw new Error('Pending update could not be verified: the health endpoint was unavailable or protected by Cloudflare Access (transport uncertainty). ' +
      'Candidate ' + candidate + ' remains live pending verification; rerun update to recheck. Previous version: ' +
      (saved.previous ?? 'unknown') + '.');
  }
  if (live === 'unknown') {
    throw new Error('Pending update could not be verified: the health reply was inconclusive and did not confirm scheduler readiness. ' +
      'Candidate ' + candidate + ' remains live pending verification; rerun update to recheck. Previous version: ' +
      (saved.previous ?? 'unknown') + '.');
  }
  throw new Error('Pending update could not be verified (' + live + '). Candidate ' + candidate +
    ' could not be rolled back safely; inspect Cloudflare Deployments. Previous version: ' +
    (saved.previous ?? 'unknown') + '.');
}

async function update(options, ctx) {
  const { api, account, io, state, release, getBundle } = ctx;
  const name = options.worker ?? (io.interactive ? await io.ask('Worker name (press Enter to find CronCoil Workers): ') : '');
  if (name && !workerName.test(name)) throw new Error('Use a lowercase Worker name with letters, digits or hyphens');
  const workers = await io.stage('Reading Workers in the selected account.', () => api.workers(account.id));
  let worker;
  if (name) worker = workers.find(item => item.id === name);
  else {
    const skipped = [];
    const installs = await io.stage('Inspecting 0/' + workers.length + ' Workers for CronCoil.', async progress => {
      let inspected = 0;
      const found = [];
      const batchSize = 4;
      for (let i = 0; i < workers.length; i += batchSize) {
        const batch = await Promise.all(workers.slice(i, i + batchSize).map(async item => {
          const position = ++inspected;
          try {
            const active = await api.active(account.id, item);
            return active?.managed ? { ...item, release: active.release } : null;
          } catch (error) {
            // One unrelated Worker error must not abort discovery for other installations.
            skipped.push(item.id);
            return null;
          } finally {
            progress('Inspected ' + position + '/' + workers.length + ' Workers.');
          }
        }));
        found.push(...batch.filter(Boolean));
      }
      return found;
    });
    if (skipped.length) io.print('Skipped ' + skipped.length + ' Worker' + (skipped.length === 1 ? '' : 's') + ' that could not be inspected.');
    if (!installs.length && skipped.length) throw new Error('No CronCoil installation could be inspected in this account');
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
  const boundArchive = logArchiveBinding(baseline.bindings);
  const baselineLogArchive = boundArchive ? logArchiveRecord({ enabled: true, ...boundArchive }) : { enabled: false };
  const record = await state.readRecord(account.id, worker.id);
  requireKnownIdentity(record, worker, baseline);
  const headers = accessHeaders(ctx.env);
  const versionOrder = compare(baseline.release, release.version);
  if (record?.pendingVerification && record.candidate === baseline.versionId) {
    if (options['dry-run']) {
      io.print('Update verification is pending for ' + baseline.release + '. Run update without --dry-run to recheck the live Worker.');
      return;
    }
    await state.lock(account.id, worker.id, async journal => {
      const saved = await journal.readRecord();
      requireKnownIdentity(saved, worker, baseline);
      if (!saved?.pendingVerification || saved.candidate !== baseline.versionId) {
        throw new Error('Update journal changed. Run update again.');
      }
      await verifyPending({ api, account, io, journal, worker, baseline, saved, headers });
    });
    if (versionOrder >= 0) {
      io.print(worker.id + ' is already on ' + baseline.release + '.');
      return;
    }
  } else if (record?.pendingVerification) {
    if (!options['dry-run']) {
      await state.lock(account.id, worker.id, async journal => {
        const saved = await journal.readRecord();
        requireKnownIdentity(saved, worker, baseline);
        if (saved?.pendingVerification && saved.candidate !== baseline.versionId) {
          const { pendingVerification, promoted, ...rest } = saved;
          await journal.saveRecord({ ...rest, superseded: baseline.versionId, supersededAt: Date.now() });
        }
      });
    }
  }
  if (versionOrder > 0 && options.release) throw new Error('Selected release is older than the installed Worker (' + baseline.release + ')');
  if (versionOrder > 0) {
    showTarget(io, account, worker, release.version, baseline.release);
    io.print(worker.id + ' is already on ' + baseline.release + '.');
    return;
  }
  if (versionOrder === 0) {
    const config = await readUserConfig(state);
    const mayEnable = !boundArchive && !options['dry-run'] &&
      (options['archive-kv'] || (!options['no-archive-kv'] && config.logArchive !== false) ||
        (io.interactive && !options.yes));
    if (!mayEnable) {
      showTarget(io, account, worker, release.version, baseline.release);
      io.print(worker.id + ' is already on ' + baseline.release + '.');
      return;
    }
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
    const archiveChoice = await chooseLogArchive({ state, io, options, name: worker.id, bound: boundArchive });
    if (versionOrder === 0 && !archiveChoice.enabled) {
      io.print(worker.id + ' is already on ' + baseline.release + '.');
      return;
    }
    await confirm(io, options.yes);
    const bundle = await io.stage('Downloading and verifying CronCoil ' + release.version + '.', getBundle);
    const archive = await resolveLogArchiveNamespace(api, io, account.id, worker.id, archiveChoice);
    const archiveRecord = logArchiveRecord(archive);
    async function requireBaseline() {
      const latest = await current(api, account.id, worker.id, worker.tag);
      if (latest?.deploymentId !== baseline.deploymentId || latest.versionId !== baseline.versionId ||
          latest.uuid !== baseline.uuid) throw new Error('Active deployment changed. Run update again to review the new baseline.');
    }
    await requireBaseline();
    const candidate = await io.stage('Uploading a candidate version while the current version stays live.',
      () => api.stage(account.id, worker, baseline, bundle, archiveBindings(archive)));
    const { bindings, flags, exports } = await api.version(account.id, worker.id, candidate);
    checkBindings(bindings, baseline);
    checkArchiveBinding(bindings, archiveRecord, 'Candidate is missing the log archive KV binding');
    checkCandidateExports(exports, bundle);
    if (bindings.CRONCOIL_RELEASE?.text !== release.version ||
        JSON.stringify([...flags].sort()) !== JSON.stringify([...baseline.flags].sort())) {
      throw new Error('Candidate release or runtime flags do not match the update');
    }
    if (headers && /^[a-f0-9]{8}-/i.test(candidate)) {
      // Never enable preview URLs just for the probe: only use them when the Worker already has them.
      const previews = await api.previewUrls(account.id, worker.id);
      if (!previews) {
        io.print('Version preview URLs are disabled for this Worker; skipping the protected preview probe. ' +
          'The live Access-authenticated health check still runs after promotion.');
      } else {
        const preview = new URL(url);
        preview.hostname = candidate.slice(0, 8) + '-' + preview.hostname;
        const previewStatus = await probe(io, preview, release.version, { headers });
        if (previewStatus !== 'ready') throw new Error('Protected Version URL health check failed');
      }
    }
    await requireBaseline();
    const pendingRecord = {
      uuid: baseline.uuid, tag: worker.tag, url,
      previous: baseline.versionId, previousRelease: baseline.release,
      baselineDeployment: baseline.deploymentId,
      candidate, candidateRelease: release.version,
      schedulerHealth: release.schedulerHealth, rollbackCompatible: release.rollbackCompatible,
      logArchive: archiveRecord, baselineLogArchive,
      pendingVerification: true,
    };
    await journal.saveRecord(pendingRecord);
    let promoted;
    let promotionConfirmed = false;
    try {
      const promotion = await io.stage('Candidate checks passed. Switching production traffic.',
        () => switchVersion(api, account.id, worker, candidate, baseline.deploymentId));
      promoted = promotion.deploymentId;
      promotionConfirmed = promotion.confirmed;
    } catch (error) {
      if (error?.code === 'concurrent_deployment') {
        await journal.saveRecord({ ...pendingRecord, conflict: {
          expected: baseline.deploymentId, active: error.active ?? null, promoted: error.promoted ?? null, at: Date.now(),
        } });
      }
      throw error;
    }
    // Only a reply plus a matching post-promotion read proves ownership. Older
    // journals have no field at all and must be treated as unconfirmed.
    await journal.saveRecord({ ...pendingRecord, promoted, promotionConfirmed });
    const live = await io.stage(release.schedulerHealth ? 'Checking the live dashboard and scheduler.' : 'Checking the live dashboard.',
      () => probe(io, url, release.version, { headers, checkScheduler: release.schedulerHealth }), result => result === 'ready');
    const active = await current(api, account.id, worker.id, worker.tag);
    if (live === 'ready' && active?.versionId === candidate && active.uuid === baseline.uuid &&
        active.deploymentId === promoted) {
      await journal.saveRecord({ uuid: baseline.uuid, tag: worker.tag, url, previous: baseline.versionId, candidate,
        verifiedAt: Date.now(), logArchive: archiveRecord });
      if (archiveRecord.enabled && !archive.bound) io.print('Archived attempt logs use Workers KV namespace ' + archive.namespaceTitle + '.');
      io.print('Updated to ' + release.version + ': ' + url);
      return;
    }
    if ((live === 'failed' || live === 'incompatible') && active?.versionId === candidate &&
        active.uuid === baseline.uuid && active.deploymentId === promoted && !promotionConfirmed) {
      throw new DeploymentConflictError('Live update failed but the promotion reply was lost, so ownership of ' +
        promoted + ' is unconfirmed and automatic rollback was refused. Inspect Cloudflare Deployments. ' +
        'Previous version: ' + baseline.versionId + '.',
        { requested: candidate, expected: promoted, active: active.deploymentId });
    }
    if ((live === 'failed' || live === 'incompatible') && active?.versionId === candidate &&
        active.uuid === baseline.uuid && active.deploymentId === promoted && release.rollbackCompatible) {
      const rollback = await switchVersion(api, account.id, worker, baseline.versionId, promoted);
      const restored = await current(api, account.id, worker.id, worker.tag);
      if (rollback.confirmed && restored?.versionId === baseline.versionId && restored.deploymentId === rollback.deploymentId) {
        await journal.saveRecord({ uuid: baseline.uuid, tag: worker.tag, url, previous: baseline.versionId, candidate,
          rolledBackAt: Date.now(), logArchive: baselineLogArchive });
        throw new Error('Live update could not be verified: ' +
          (live === 'incompatible' ? 'the candidate is incompatible' : 'candidate health check failed') +
          '. Restored ' + baseline.release + '.');
      }
      throw new Error('Rollback could not be verified. Inspect Cloudflare Deployments. Previous version: ' + baseline.versionId);
    }
    if (live === 'failed' || live === 'incompatible') {
      throw new Error('Live update could not be verified (' + live + '). Candidate ' + candidate +
        ' could not be rolled back safely; inspect Cloudflare Deployments. Previous version: ' + baseline.versionId + '.');
    }
    if (live === 'unavailable') {
      throw new Error('Live update could not be verified: the health endpoint was unavailable or protected by Cloudflare Access (transport uncertainty). ' +
        'Candidate ' + candidate + ' remains live pending verification; rerun update to recheck. Previous version: ' + baseline.versionId + '.');
    }
    if (live === 'unknown') {
      throw new Error('Live update could not be verified: the health reply was inconclusive and did not confirm scheduler readiness. ' +
        'Candidate ' + candidate + ' remains live pending verification; rerun update to recheck. Previous version: ' + baseline.versionId + '.');
    }
    throw new Error('Live update could not be verified: the active deployment response did not match the candidate. Inspect Cloudflare Deployments. Previous version: ' +
      baseline.versionId + '.');
  });
}

async function resetToken(options, { api, account, io, state, env, fetcher }) {
  const name = options.worker;
  const worker = (await api.workers(account.id)).find(item => item.id === name);
  if (!worker?.tag || (options['expect-worker-tag'] && worker.tag !== options['expect-worker-tag'])) {
    throw new Error('Worker was not found or its identity does not match');
  }
  const url = await api.dashboard(account.id, name);
  await state.lock(account.id, name, async journal => {
    const baseline = await current(api, account.id, name, worker.tag);
    if (baseline?.split) throw new Error('Resolve split production traffic before resetting the owner token');
    if (!baseline?.managed) throw new Error('This Worker is not a managed CronCoil CLI installation');
    checkBindings(baseline.bindings);
    const record = await journal.readRecord();
    requireKnownIdentity(record, worker, baseline);
    if (record?.pending || record?.pendingVerification) throw new Error('Finish the pending deploy or update before resetting the owner token');

    io.print('Account: ' + account.name + ' (' + account.id + ')');
    io.print('Worker: ' + name + ' (' + worker.tag + ')');
    io.print('Dashboard: ' + url + '/login');
    if (options['dry-run']) {
      io.print('Dry run complete. The owner token is unchanged.');
      return;
    }

    const saved = await journal.readOwnerBackup();
    const pending = saved?.pending;
    if (saved && (saved.uuid !== baseline.uuid || saved.tag !== worker.tag ||
        (pending && (!ownerTokenPattern.test(pending.token ?? '') || typeof pending.deployment !== 'string')))) {
      throw new Error('Saved owner-token recovery data does not match this Worker: ' + journal.ownerBackup);
    }
    io.print(pending ? 'A previous reset is pending. This run will verify or retry the same token.'
      : 'Resetting the dashboard token signs out existing sessions.');
    await confirm(io, options.yes);
    const token = pending?.token ?? randomBytes(32).toString('base64url');
    const identity = { uuid: baseline.uuid, tag: worker.tag };

    async function login() {
      try {
        const response = await fetcher(url + '/api/v1/login', {
          method: 'POST', redirect: 'error', signal: AbortSignal.timeout(5000),
          headers: { ...accessHeaders(env), origin: url, 'content-type': 'application/json' },
          body: JSON.stringify({ token }),
        });
        const data = await response.json();
        return response.status === 200 && ownerTokenPattern.test(data?.csrf ?? '') ? 'verified'
          : response.status === 401 && data?.code === 'credentials' ? 'rejected' : 'unknown';
      } catch { return 'unknown'; }
    }

    const recovery = () => new Error('The owner-token reset could not be verified. Rerun reset-token for the same Worker to recover. Backup: ' + journal.ownerBackup);
    const previous = pending ? await login() : null;
    if (previous !== 'verified') {
      if (pending && (previous !== 'rejected' || pending.deployment !== baseline.deploymentId)) throw recovery();
      await journal.saveOwnerBackup({ ...saved, ...identity, pending: { token, deployment: baseline.deploymentId } });
      io.print('Owner-token recovery file: ' + journal.ownerBackup);
      const before = await current(api, account.id, name, worker.tag);
      if (!before?.managed || before.uuid !== baseline.uuid || before.deploymentId !== baseline.deploymentId) throw recovery();
      await io.stage('Updating the owner token in Cloudflare.', async () => {
        let failed = false;
        try { await api.putOwnerToken(account.id, name, token); }
        catch (error) {
          if (error?.codes?.some(code => code === 10214 || code === 10215)) {
            // Cloudflare rejected the write because it would deploy a different version.
            await journal.saveOwnerBackup({ ...saved, ...identity, pending: undefined });
            throw new Error('The latest Worker version is not deployed. Review Cloudflare Deployments before retrying the token reset.');
          }
          failed = true;
          if (error?.codes?.length) io.print('Cloudflare secret write error codes: ' + error.codes.join(', '));
        }
        for (let attempt = 0; attempt < 4; attempt++) {
          if (attempt) await io.wait(1000);
          if (await login() === 'verified') return;
        }
        if (failed) io.print('Cloudflare did not confirm the secret write.');
        throw recovery();
      });
    }
    const active = await current(api, account.id, name, worker.tag);
    if (!active?.managed || active.uuid !== baseline.uuid || active.release !== baseline.release) throw recovery();
    checkBindings(active.bindings, baseline);
    const { keys } = await loadBackup(journal);
    if (keys) await journal.replaceBackup({ ...keys, CRONCOIL_OWNER_TOKEN: token });
    await journal.saveOwnerBackup({ ...identity, CRONCOIL_OWNER_TOKEN: token });
    io.print('Owner token reset: ' + url + '/login');
    io.print('Save the replacement token from: ' + (keys ? journal.backup : journal.ownerBackup));
    if (io.interactive && !options.yes) {
      try { if (io.copyOwnerToken(token)) io.print('Dashboard login token copied to clipboard.'); } catch {}
    }
  });
}

export async function run(args, overrides = {}) {
  const { values: options, positionals } = parseArgs({ args, allowPositionals: true, options: {
    account: { type: 'string' }, worker: { type: 'string' }, 'expect-worker-tag': { type: 'string' },
    release: { type: 'string' }, 'dry-run': { type: 'boolean' }, yes: { type: 'boolean' },
    'archive-kv': { type: 'boolean' }, 'no-archive-kv': { type: 'boolean' },
    help: { type: 'boolean', short: 'h' }, version: { type: 'boolean', short: 'v' },
  } });
  const io = { ...output(), ...overrides.io };
  if (options.version) return io.print(version);
  io.print(wordmark);
  if (options.help || !positionals.length) return io.print(help);
  const [command] = positionals;
  if (positionals.length !== 1 || !['deploy', 'update', 'reset-token'].includes(command)) throw new Error(help);
  const env = overrides.env ?? process.env;
  const requested = options.account ?? env.CLOUDFLARE_ACCOUNT_ID;
  if ((options.account && env.CLOUDFLARE_ACCOUNT_ID && options.account !== env.CLOUDFLARE_ACCOUNT_ID) ||
      (requested !== undefined && !accountId.test(requested))) throw new Error('Cloudflare account ID is invalid or conflicts with the environment');
  if (options.worker !== undefined && !workerName.test(options.worker)) throw new Error('Invalid Worker name');
  if (command === 'reset-token' && (!options.worker || options.release !== undefined)) {
    throw new Error('Use reset-token --worker NAME. Token resets do not take a release version.');
  }
  if (options['archive-kv'] && options['no-archive-kv']) {
    throw new Error('Use only one of --archive-kv and --no-archive-kv');
  }
  if (command === 'reset-token' && (options['archive-kv'] || options['no-archive-kv'])) {
    throw new Error('Token resets do not change the log archive setting.');
  }
  if ((options.yes || !io.interactive) && !options['dry-run'] &&
      (!options.account || !options.worker || !options.yes || (command !== 'deploy' && !options['expect-worker-tag']))) {
    throw new Error('Unattended writes require --account, --worker, --yes and, for updates or token resets, --expect-worker-tag');
  }
  if (options.release !== undefined && !stableVersion(options.release)) throw new Error('Use --release MAJOR.MINOR.PATCH');
  const fetcher = overrides.fetcher ?? fetch;
  const removeSignalHandlers = installSignalHandlers();
  try {
    io.stage ??= stageOutput({ ...io, interactive: io.interactive && !options.yes }, process.stdout, env);
    io.print('CronCoil CLI ' + version);
    let release;
    if (command !== 'reset-token') {
      const [selected, latest] = await io.stage('Checking GitHub for the selected Worker release.', () => Promise.all([
        loadRelease(options.release, version, fetcher),
        options.release ? latestReleaseVersion(fetcher).catch(() => null) : null,
      ]));
      release = selected;
      io.print('Latest Worker release: ' + (options.release ? latest ?? 'unavailable' : release.version));
    }
    io.print('Checking Cloudflare access and available accounts.');
    const token = await (overrides.authenticate ?? authenticate)(env, io.interactive && !options['dry-run'],
      message => io.print(message));
    const api = cloudflare(token, fetcher);
    const accounts = await io.stage('Reading available Cloudflare accounts.', () => api.accounts());
    const account = requested ? accounts.find(row => row.id === requested) :
      await choose(accounts, 'account', row => row.name + ' (' + row.id.slice(-8) + ')', io);
    if (!account || !accountId.test(account.id)) throw new Error('Cloudflare account was not found or is inaccessible');
    io.probe ??= (...probeArgs) => health(fetcher, ...probeArgs);
    io.wait ??= delay;
    const ctx = { api, account, io, state: overrides.state ?? localState(env), release, env, token, fetcher,
      getBundle: () => loadBundle(release, fetcher), deployWorker: overrides.deployWorker ?? deployWithWrangler };
    await (command === 'reset-token' ? resetToken : command === 'deploy' ? deploy : update)(options, ctx);
    io.print(links);
  } finally {
    removeSignalHandlers();
  }
}
