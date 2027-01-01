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
export const statusCacheExports = {
  PublicStatus: { type: 'worker', cache: { enabled: true } },
};

function bindingMap(version) {
  const bindings = version?.resources?.bindings ?? version?.bindings;
  if (version && bindings === undefined) return {};
  if (!bindings || typeof bindings !== 'object') throw new Error('Cloudflare did not report version bindings');
  return Array.isArray(bindings) ? Object.fromEntries(bindings.map(binding => [binding.name, binding])) : bindings;
}

export function cloudflare(token, fetcher = fetch) {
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
      throw Object.assign(new Error('Cloudflare API failed (HTTP ' + response.status +
        (codes.length ? ', codes ' + codes.join(', ') : '') + ')'), { codes });
    }
    return data;
  }
  const result = async (...args) => (await request(...args)).result;

  async function list(path) {
    const perPage = 50;
    const maxPages = 100;
    const rows = [];
    const seen = new Set();
    for (let page = 1; page <= maxPages; page++) {
      const data = await request(path + '?per_page=' + perPage + '&page=' + page);
      if (!Array.isArray(data.result)) throw new Error('Invalid Cloudflare list response');
      const batch = data.result;
      if (batch.length) {
        const signature = batch.map(item => item && typeof item === 'object' && 'id' in item
          ? String(item.id) : JSON.stringify(item)).join('\u0000');
        // Stop if the API ignores paging or repeats a page; avoid duplicating rows.
        if (seen.has(signature)) return rows;
        seen.add(signature);
        rows.push(...batch);
      }
      const totalPages = Number(data.result_info?.total_pages);
      const totalCount = Number(data.result_info?.total_count);
      if (Number.isInteger(totalPages) && totalPages > 0) {
        if (page >= totalPages) return rows;
      } else if (Number.isFinite(totalCount) && totalCount >= 0) {
        if (rows.length >= totalCount || batch.length < perPage) return rows;
      } else if (batch.length < perPage) {
        // Missing pagination metadata: a short page is the terminal page.
        return rows;
      }
      if (!batch.length) return rows;
    }
    throw new Error('Cloudflare list pagination exceeded ' + maxPages + ' pages');
  }
  const workers = id => list(accountsPath(id) + '/workers/scripts');
  const kvNamespacesPath = id => accountsPath(id) + '/storage/kv/namespaces';
  const kvNamespaces = id => list(kvNamespacesPath(id));
  const createKvNamespace = (id, title) => result(kvNamespacesPath(id), {
    method: 'POST', body: { title },
  });
  const versionsPath = (id, name) => accountsPath(id) + '/workers/workers/' + encodeURIComponent(name) + '/versions';
  function exportMap(data) {
    const exports = data?.exports ?? data?.resources?.exports;
    if (exports === undefined) return {};
    if (!exports || typeof exports !== 'object' || Array.isArray(exports)) {
      throw new Error('Cloudflare did not report version exports');
    }
    return exports;
  }
  const version = async (id, name, versionId) => {
    const data = await result(versionsPath(id, name) + '/' + encodeURIComponent(versionId));
    return { bindings: bindingMap(data), flags: data.compatibility_flags ?? [], exports: exportMap(data) };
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

  const workerSubdomain = (id, name) => result(workerPath(id, name) + '/subdomain');

  async function dashboard(id, name, creating = false) {
    const subdomain = await result(accountsPath(id) + '/workers/subdomain');
    if (!label.test(subdomain?.subdomain ?? '') || !label.test(name)) throw new Error('Enable a workers.dev account subdomain first');
    if (!creating) {
      const settings = await workerSubdomain(id, name);
      if (settings?.enabled !== true) throw new Error('This CLI requires an enabled workers.dev URL for the live check');
    }
    return 'https://' + name + '.' + subdomain.subdomain + '.workers.dev';
  }

  async function previewUrls(id, name) {
    const settings = await workerSubdomain(id, name);
    // Wrangler writes previews_enabled: false for preview_urls: false. Only an
    // explicit false proves they are unavailable; keep the legacy probe otherwise.
    return settings?.previews_enabled !== false;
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

  async function stage(id, worker, baseline, bundle, additions = []) {
    const jwt = await upAssets(id, worker.id, bundle.assets);
    const bindings = Object.keys(baseline.bindings).filter(name => name !== 'CRONCOIL_RELEASE' && name !== 'ASSETS')
      .map(name => ({ name, type: 'inherit', version_id: baseline.versionId }));
    for (const binding of additions) {
      if (!bindings.some(item => item.name === binding.name)) bindings.push(binding);
    }
    bindings.push({ name: 'CRONCOIL_RELEASE', type: 'plain_text', text: bundle.version }, { name: 'ASSETS', type: 'assets' });
    const candidate = await result(versionsPath(id, worker.id), {
      method: 'POST',
      body: {
        main_module: 'index.js', compatibility_date: bundle.compatibilityDate, compatibility_flags: baseline.flags,
        bindings, assets: { jwt, config: assetRouting },
        ...(bundle.statusEdgeCache && { exports: statusCacheExports }),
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

  const putOwnerToken = (id, name, token) => result(workerPath(id, name) + '/secrets', {
    method: 'PUT', body: { name: 'CRONCOIL_OWNER_TOKEN', type: 'secret_text', text: token },
  });
  return { accounts: () => list('/accounts'), workers, active, dashboard, previewUrls, version, stage, promote, putOwnerToken,
    kvNamespaces, createKvNamespace };
}

function normalizedExports(exports) {
  if (!exports || typeof exports !== 'object' || Array.isArray(exports)) return {};
  return Object.fromEntries(Object.entries(exports).sort(([left], [right]) => left.localeCompare(right)).map(([name, value]) => {
    const config = value && typeof value === 'object' ? value : {};
    const cache = config.cache;
    return [name, { type: typeof config.type === 'string' ? config.type : 'worker',
      cacheEnabled: cache === true || (!!cache && typeof cache === 'object' && cache.enabled === true) }];
  }));
}

export function checkCandidateExports(exports, bundle) {
  const actual = normalizedExports(exports);
  const expectedNames = bundle?.statusEdgeCache === true ? ['PublicStatus'] : [];
  for (const name of Object.keys(actual)) {
    if (!expectedNames.includes(name)) throw new Error('Candidate Worker reported an unexpected export: ' + name);
  }
  const status = actual.PublicStatus;
  if (bundle?.statusEdgeCache === true) {
    if (!status || status.type !== 'worker' || !status.cacheEnabled) {
      throw new Error('Candidate Worker is missing the required public status cache export');
    }
  }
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
