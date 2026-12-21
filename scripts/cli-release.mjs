import { mkdir, readdir, readFile, writeFile } from 'node:fs/promises';
import { resolve, join } from 'node:path';
import { spawnSync } from 'node:child_process';
import { parseArgs } from 'node:util';
import { checkBundle, checkReleaseMetadata, compare, digest } from '../cli/release.mjs';
import { assetRouting, statusCacheExports } from '../cli/cloudflare.mjs';
import { deployWithWrangler } from '../cli/local.mjs';
import { parseJsonc } from './jsonc.mjs';

const { values, positionals: [command] } = parseArgs({ allowPositionals: true, options: {
  version: { type: 'string' }, out: { type: 'string', default: '.wrangler/cli-release' },
  'min-cli': { type: 'string' }, 'min-source': { type: 'string' }, 'rollback-compatible': { type: 'boolean' },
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
  const cli = JSON.parse(await readFile(new URL('../cli/package.json', import.meta.url), 'utf8'));
  const metadata = { schema: 1, version: values.version, minCli: values['min-cli'] ?? cli.version,
    minSource: values['min-source'] ?? values.version, rollbackCompatible: Boolean(values['rollback-compatible']),
    schedulerHealth: true };
  checkReleaseMetadata(metadata, values.version);
  const config = parseJsonc(await readFile('wrangler.jsonc', 'utf8'));
  const statusEdgeCache = config.exports?.PublicStatus?.cache?.enabled === true;
  if (statusEdgeCache && (JSON.stringify(config.exports) !== JSON.stringify(statusCacheExports) || config.cache?.enabled)) {
    throw new Error('CLI status cache configuration differs from Wrangler config');
  }
  if (statusEdgeCache && compare(metadata.minCli, '0.2.6') < 0) {
    throw new Error('Public status edge caching requires CLI 0.2.6 or later');
  }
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
    ...(statusEdgeCache && { statusEdgeCache }),
    module: await readFile(join(output, 'index.js'), 'utf8'), assets: await assets(config.assets.directory) });
  const env = Object.fromEntries(Object.entries(process.env).filter(([name]) => !name.startsWith('CLOUDFLARE_')));
  await deployWithWrangler({ account: '0'.repeat(32), name: 'croncoil-dry-run',
    uuid: '00000000-0000-4000-8000-000000000000', keys: {
      CRONCOIL_OWNER_TOKEN: Buffer.alloc(32, 1).toString('base64url'),
      CRONCOIL_ENCRYPTION_KEY: Buffer.alloc(32, 2).toString('base64'),
    }, bundle, env, dryRun: true });
  const bytes = JSON.stringify(bundle);
  await writeFile(join(directory, 'bundle.json'), bytes);
  await writeFile(join(directory, 'release.json'), JSON.stringify(metadata, null, 2) + '\n');
  console.log('CronCoil ' + bundle.version + ' bundle SHA-256 ' + digest(bytes));
} else throw new Error('Supply bundle --version MAJOR.MINOR.PATCH');
