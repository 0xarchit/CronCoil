import { extname } from 'node:path';
import { digest, stableVersion } from './release.mjs';

const apiRoot = 'https://api.cloudflare.com/client/v4';
const accountsPath = id => '/accounts/' + encodeURIComponent(id);
const workerPath = (id, name) => accountsPath(id) + '/workers/scripts/' + encodeURIComponent(name);
const ownerSecrets = ['CRONCOIL_OWNER_TOKEN', 'CRONCOIL_ENCRYPTION_KEY'];
const contentTypes = {
  '.html': 'text/html', '.css': 'text/css', '.js': 'text/javascript',
  '.svg': 'image/svg+xml', '.png': 'image/png', '.json': 'application/json',
};
const label = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/;
export const installId = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i;
export const assetRouting = {
  html_handling: 'none', not_found_handling: 'single-page-application', run_worker_first: ['/*', '!/assets/*'],
};

class ApiError extends Error {
  constructor(status, codes) {
    super('Cloudflare API failed (HTTP ' + status + (codes.length ? ', codes ' + codes.join(', ') : '') + ')');
    this.status = status;
  }
}

function bindingMap(version) {
  const bindings = version?.resources?.bindings ?? version?.bindings;
  if (version && bindings === undefined) return {};
  if (!bindings || typeof bindings !== 'object') throw new Error('Cloudflare did not report version bindings');
  return Array.isArray(bindings) ? Object.fromEntries(bindings.map(binding => [binding.name, binding])) : bindings;
}

export function cloudflare(token, fetcher = fetch, buildsToken = token) {
  async function request(path, { method = 'GET', body, bearer = token } = {}) {
    const form = body instanceof FormData;
    const response = await fetcher(apiRoot + path, {
      method, redirect: 'error', signal: AbortSignal.timeout(30_000),
      headers: { authorization: 'Bearer ' + bearer, ...(body && !form ? { 'content-type': 'application/json' } : {}) },
      body: body === undefined || form ? body : JSON.stringify(body),
    });
    const data = await response.json().catch(() => null);
    if (!response.ok || data?.success !== true) {
      const codes = Array.isArray(data?.errors) ? data.errors.map(error => error.code).filter(Number.isInteger) : [];
      throw new ApiError(response.status, codes);
    }
    return data;
  }
  const result = async (...args) => (await request(...args)).result;

  async function list(path) {
    const rows = [];
    for (let page = 1; ; page++) {
      const data = await request(path + '?per_page=50&page=' + page);
      if (!Array.isArray(data.result)) throw new Error('Invalid Cloudflare list response');
      rows.push(...data.result);
      if (page >= (data.result_info?.total_pages ?? Math.ceil((data.result_info?.total_count ?? rows.length) / 50))) return rows;
    }
  }
  const workers = id => list(accountsPath(id) + '/workers/scripts');
  const versionsPath = (id, name) => accountsPath(id) + '/workers/workers/' + encodeURIComponent(name) + '/versions';
  const version = async (id, name, versionId) => {
    const data = await result(versionsPath(id, name) + '/' + encodeURIComponent(versionId));
    return { bindings: bindingMap(data), flags: data.compatibility_flags ?? [] };
  };

  async function active(id, worker) {
    const data = await result(workerPath(id, worker.id) + '/deployments');
    if (!Array.isArray(data?.deployments)) throw new Error('Cloudflare did not report deployments');
    const deployment = [...data.deployments].sort((a, b) => Date.parse(b.created_on) - Date.parse(a.created_on))[0];
    if (!deployment) return null;
    if (deployment.versions?.length !== 1 || deployment.versions[0]?.percentage !== 100) return { split: true };
    const versionId = deployment.versions[0].version_id;
    if (!deployment.id || !versionId) throw new Error('Cloudflare did not report active deployment identity');
    const details = await version(id, worker.id, versionId);
    const uuid = details.bindings.CRONCOIL_INSTALL_ID?.text;
    const release = details.bindings.CRONCOIL_RELEASE?.text;
    return { ...details, deploymentId: deployment.id, versionId, uuid, release,
      managed: installId.test(uuid ?? '') && stableVersion(release) };
  }

  async function assertUnlinked(id, worker) {
    let triggers;
    try {
      triggers = await result(accountsPath(id) + '/builds/workers/' + encodeURIComponent(worker.tag) + '/triggers',
        { bearer: buildsToken });
    } catch (error) {
      if (error.status === 401 || error.status === 403) {
        throw new Error('Cloudflare denied Workers Builds access (HTTP ' + error.status +
          '). Set CRONCOIL_CLOUDFLARE_BUILDS_TOKEN to a user-owned token with Workers CI Read for this account.', { cause: error });
      }
      throw error;
    }
    if (!Array.isArray(triggers)) throw new Error('Cloudflare did not report Workers Builds triggers');
    if (triggers.length) throw new Error('This Worker is linked to Workers Builds. Review it before adopting it for CLI updates.');
  }

  async function dashboard(id, name, creating = false) {
    const subdomain = await result(accountsPath(id) + '/workers/subdomain');
    if (!label.test(subdomain?.subdomain ?? '') || !label.test(name)) throw new Error('Enable a workers.dev account subdomain first');
    if (!creating) {
      const settings = await result(workerPath(id, name) + '/subdomain');
      if (settings?.enabled !== true) throw new Error('This CLI requires an enabled workers.dev URL for the live check');
    }
    return 'https://' + name + '.' + subdomain.subdomain + '.workers.dev';
  }

  async function upAssets(id, name, assets) {
    const manifest = {};
    const content = new Map();
    for (const asset of assets) {
      const hash = digest(asset.content + extname(asset.path).slice(1)).slice(0, 32);
      manifest['/' + asset.path] = { hash, size: Buffer.from(asset.content, 'base64').length };
      content.set(hash, asset);
    }
    const session = await result(workerPath(id, name) + '/assets-upload-session', { method: 'POST', body: { manifest } });
    if (!session?.jwt || !Array.isArray(session.buckets)) throw new Error('Invalid asset upload session');
    if (!session.buckets.length) return session.jwt;
    for (const bucket of session.buckets) {
      const form = new FormData();
      for (const hash of bucket) {
        if (!content.has(hash)) throw new Error('Cloudflare asked for an unknown asset');
        const asset = content.get(hash);
        form.append(hash, new Blob([asset.content], { type: contentTypes[extname(asset.path)] ?? 'application/octet-stream' }), hash);
      }
      const response = await request(accountsPath(id) + '/workers/assets/upload?base64=true', {
        method: 'POST', body: form, bearer: session.jwt,
      });
      if (response.result?.jwt) return response.result.jwt;
    }
    throw new Error('Asset upload did not complete');
  }

  async function stage(id, worker, baseline, bundle) {
    const jwt = await upAssets(id, worker.id, bundle.assets);
    const bindings = Object.keys(baseline.bindings).filter(name => name !== 'CRONCOIL_RELEASE' && name !== 'ASSETS')
      .map(name => ({ name, type: 'inherit', version_id: baseline.versionId }));
    bindings.push({ name: 'CRONCOIL_RELEASE', type: 'plain_text', text: bundle.version }, { name: 'ASSETS', type: 'assets' });
    const candidate = await result(versionsPath(id, worker.id), {
      method: 'POST',
      body: {
        main_module: 'index.js', compatibility_date: bundle.compatibilityDate, compatibility_flags: baseline.flags,
        bindings, assets: { jwt, config: assetRouting },
        modules: [{ name: 'index.js', content_type: 'application/javascript+module',
          content_base64: Buffer.from(bundle.module).toString('base64') }],
        annotations: { 'workers/tag': 'croncoil-' + bundle.version },
      },
    });
    if (!candidate?.id) throw new Error('Cloudflare did not return a candidate version ID');
    return candidate.id;
  }

  async function promote(id, name, versionId) {
    return result(workerPath(id, name) + '/deployments', {
      method: 'POST', body: { strategy: 'percentage', versions: [{ version_id: versionId, percentage: 100 }] },
    });
  }

  return { accounts: () => list('/accounts'), workers, active, assertUnlinked, dashboard, version, stage, promote };
}

export function checkBindings(bindings, baseline) {
  const scheduler = bindings.SCHEDULER;
  if (scheduler?.type !== 'durable_object_namespace' || scheduler.class_name !== 'Scheduler' ||
      !scheduler.namespace_id || bindings.ASSETS?.type !== 'assets' ||
      !ownerSecrets.every(name => bindings[name]?.type === 'secret_text')) {
    throw new Error('Worker is missing required CronCoil bindings');
  }
  if (!baseline) return;
  for (const [name, previous] of Object.entries(baseline.bindings)) {
    const current = bindings[name];
    if (current?.type !== previous.type ||
        ['namespace_id', 'class_name', 'script_name', 'environment', 'id', 'bucket_name', 'database_id']
          .some(key => current[key] !== previous[key]) ||
        (name !== 'CRONCOIL_RELEASE' && previous.type === 'plain_text' && current.text !== previous.text)) {
      throw new Error('Candidate changed an existing Worker binding: ' + name);
    }
  }
}
