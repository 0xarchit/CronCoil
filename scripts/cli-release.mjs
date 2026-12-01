import { sign, createPrivateKey } from 'node:crypto';
import { mkdir, readdir, readFile, writeFile } from 'node:fs/promises';
import { resolve, join } from 'node:path';
import { spawnSync } from 'node:child_process';
import { parseArgs } from 'node:util';
import { checkBundle, digest, compare, stableVersion } from '../cli/release.mjs';
import { assetRouting } from '../cli/cloudflare.mjs';
import { deployWithWrangler } from '../cli/local.mjs';

const { values, positionals: [command] } = parseArgs({ allowPositionals: true, options: {
  version: { type: 'string' }, out: { type: 'string', default: '.wrangler/cli-release' },
  'bundle-url': { type: 'string' }, 'min-cli': { type: 'string' }, 'min-source': { type: 'string' },
  expires: { type: 'string' }, 'key-file': { type: 'string' }, 'rollback-compatible': { type: 'boolean' },
  paused: { type: 'boolean' },
} });
const directory = resolve(values.out);

async function assets(directory, prefix = '') {
  const files = [];
  const entries = await readdir(directory, { withFileTypes: true });
  for (const entry of entries.sort((a, b) => a.name.localeCompare(b.name, 'en'))) {
    const path = join(directory, entry.name);
    const name = prefix + entry.name;
    if (entry.isDirectory()) files.push(...await assets(path, name + '/'));
    else if (entry.isFile()) files.push({ path: name, content: (await readFile(path)).toString('base64') });
    else throw new Error('Release assets must be regular files');
  }
  return files;
}

if (command === 'bundle') {
  if (!stableVersion(values.version)) throw new Error('Supply --version MAJOR.MINOR.PATCH');
  const config = JSON.parse(await readFile('wrangler.jsonc', 'utf8'));
  for (const [key, value] of Object.entries(assetRouting)) {
    if (JSON.stringify(config.assets[key]) !== JSON.stringify(value)) throw new Error('CLI asset routing differs from Wrangler config');
  }
  if (JSON.stringify(config.migrations) !== JSON.stringify([{ tag: 'v1', new_sqlite_classes: ['Scheduler'] }])) {
    throw new Error('A Scheduler class migration needs a separate release procedure');
  }
  const output = join(directory, 'worker');
  await mkdir(output, { recursive: true });
  const result = spawnSync(process.execPath, ['node_modules/wrangler/bin/wrangler.js', 'deploy', '--dry-run', '--outdir', output], {
    env: { ...process.env, WRANGLER_SEND_METRICS: 'false' }, stdio: 'inherit',
  });
  if (result.error || result.status !== 0) throw result.error ?? new Error('Worker dry run failed');
  const bundle = checkBundle({ schema: 1, version: values.version, compatibilityDate: config.compatibility_date,
    module: await readFile(join(output, 'index.js'), 'utf8'), assets: await assets(config.assets.directory) });
  const env = Object.fromEntries(Object.entries(process.env).filter(([name]) => !name.startsWith('CLOUDFLARE_')));
  await deployWithWrangler({ account: '0'.repeat(32), name: 'croncoil-dry-run',
    uuid: '00000000-0000-4000-8000-000000000000', keys: {
      CRONCOIL_OWNER_TOKEN: Buffer.alloc(32, 1).toString('base64url'),
      CRONCOIL_ENCRYPTION_KEY: Buffer.alloc(32, 2).toString('base64'),
    }, bundle, env, dryRun: true });
  const bytes = JSON.stringify(bundle);
  await writeFile(join(directory, 'bundle.json'), bytes);
  console.log('CronCoil ' + bundle.version + ' bundle SHA-256 ' + digest(bytes));
} else if (command === 'manifest') {
  const expires = Date.parse(values.expires);
  if (!values['key-file'] || !Number.isFinite(expires) || expires <= Date.now()) {
    throw new Error('Supply --key-file and a future --expires timestamp');
  }
  const key = createPrivateKey(await readFile(values['key-file']));
  if (key.asymmetricKeyType !== 'ed25519') throw new Error('The release key must be Ed25519');
  const manifest = { schema: 1, expiresAt: new Date(expires).toISOString() };
  if (values.paused) manifest.paused = true;
  else {
    const bytes = await readFile(join(directory, 'bundle.json'));
    const bundle = checkBundle(JSON.parse(bytes));
    const url = new URL(values['bundle-url']);
    if (url.protocol !== 'https:' || url.username || url.password || url.hash) throw new Error('Supply an HTTPS bundle URL');
    const minCli = values['min-cli'], minSource = values['min-source'];
    if (![minCli, minSource].every(stableVersion) || compare(minSource, bundle.version) > 0) {
      throw new Error('Supply valid --min-cli and --min-source versions');
    }
    Object.assign(manifest, { version: bundle.version, minCli, minSource, sha256: digest(bytes),
      bundleUrl: url.href, rollbackCompatible: Boolean(values['rollback-compatible']) });
  }
  const payload = Buffer.from(JSON.stringify(manifest));
  await mkdir(directory, { recursive: true });
  await writeFile(join(directory, 'stable.json'), JSON.stringify({
    payload: payload.toString('base64'), signature: sign(null, payload, key).toString('base64'),
  }));
} else throw new Error('Supply bundle or manifest');
