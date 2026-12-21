/** Verify a CLI version is publicly visible on npm, not merely staged (C06). */
export async function checkPublicNpm(version, options = {}) {
  const {
    registry = 'https://registry.npmjs.org',
    fetcher = fetch,
    timeoutMs = 600_000,
    intervalMs = 15_000,
    sleep = ms => new Promise(done => setTimeout(done, ms)),
    now = () => Date.now(),
  } = options;
  if (!/^\d+\.\d+\.\d+$/.test(version)) throw new Error('Use a stable MAJOR.MINOR.PATCH version');
  for (const [name, value] of [['--timeout-ms', timeoutMs], ['--interval-ms', intervalMs]]) {
    if (typeof value !== 'number' || !Number.isFinite(value) || value <= 0) {
      throw new Error(name + ' must be a positive finite number of milliseconds');
    }
  }
  const endpoint = new URL('/croncoil/' + encodeURIComponent(version), registry.endsWith('/') ? registry : registry + '/');
  const deadline = now() + timeoutMs;
  let last = 'not checked';
  for (;;) {
    try {
      const response = await fetcher(endpoint, {
        headers: { accept: 'application/vnd.npm.install-v1+json, application/json' },
        redirect: 'error', signal: AbortSignal.timeout(10_000),
      });
      if (response.status === 200) {
        const body = await response.json().catch(() => null);
        if (body && typeof body === 'object' && body.version === version) return { visible: true, endpoint: endpoint.href };
        last = 'unexpected registry response';
      } else if (response.status === 404) {
        last = 'version is not public on npm yet';
      } else if (response.status === 429 || response.status >= 500) {
        last = 'registry returned HTTP ' + response.status;
      } else {
        throw new Error('npm registry rejected the visibility check (HTTP ' + response.status + ')');
      }
    } catch (error) {
      if (error instanceof Error && error.message.startsWith('npm registry rejected')) throw error;
      last = error instanceof Error ? error.message : 'registry unavailable';
    }
    if (now() >= deadline) {
      const error = new Error('Public npm visibility was not confirmed for croncoil@' + version + ': ' + last +
        '. Approve the staged package on npmjs.com, then rerun the gate.');
      error.code = 'npm_not_visible';
      throw error;
    }
    await sleep(intervalMs);
  }
}

if (process.argv[1] && process.argv[1].replace(/\\/g, '/').endsWith('/scripts/check-public-npm.mjs')) {
  const args = process.argv.slice(2);
  const read = flag => { const index = args.indexOf(flag); return index === -1 ? undefined : args[index + 1]; };
  const version = read('--version');
  if (!version) { console.error('Usage: node scripts/check-public-npm.mjs --version VERSION [--timeout-ms MS] [--interval-ms MS]'); process.exit(2); }
  try {
    const result = await checkPublicNpm(version, {
      timeoutMs: Number(read('--timeout-ms') ?? 600_000),
      intervalMs: Number(read('--interval-ms') ?? 15_000),
      registry: read('--registry') ?? 'https://registry.npmjs.org',
    });
    console.log('Public npm version confirmed: croncoil@' + version + ' (' + result.endpoint + ')');
  } catch (error) {
    console.error(error instanceof Error ? error.message : String(error));
    process.exit(1);
  }
}
