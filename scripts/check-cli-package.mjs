import { cp, copyFile, mkdir, mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { spawnSync } from 'node:child_process';

const root = await mkdtemp(join(tmpdir(), 'croncoil-pack-'));
function run(command, args, env = process.env, cwd = process.cwd()) {
  const result = spawnSync(command, args, { env, cwd, encoding: 'utf8' });
  if (result.error || result.status !== 0) throw result.error ?? new Error(result.stdout + result.stderr);
  return result.stdout;
}
try {
  const staging = join(root, 'src');
  await cp('cli', staging, { recursive: true, filter: path => !path.split(/[\\/]/).includes('node_modules') });
  await copyFile('LICENSE', join(staging, 'LICENSE'));
  const report = JSON.parse(run(process.execPath, [process.env.npm_execpath, 'pack', staging,
    '--ignore-scripts', '--json', '--pack-destination', root]));
  const [packed] = Array.isArray(report) ? report : Object.values(report);
  for (const file of ['LICENSE', 'README.md', 'bin.mjs', 'commands.mjs', 'release.mjs']) {
    if (!packed.files.some(entry => entry.path === file)) throw new Error('Packed CLI is missing ' + file);
  }
  run('tar', ['-xf', join(root, packed.filename), '-C', root]);
  const packageDir = join(root, 'package');
  const help = run(process.execPath, [join(packageDir, 'bin.mjs'), '--help'], process.env, root);
  if (!help.includes('npx croncoil@latest deploy') || !help.includes('star the repo')) throw new Error('Packed CLI help is incomplete');
  console.log(run(process.execPath, ['--test', resolve('tests/cli.test.mjs')], {
    ...process.env, CRONCOIL_TEST_CLI_DIR: packageDir,
  }, root).trim());
  const output = resolve('.wrangler/cli-release');
  await mkdir(output, { recursive: true });
  await copyFile(join(root, packed.filename), join(output, packed.filename));
  console.log('Verified tarball: ' + join(output, packed.filename));
} finally {
  await rm(root, { recursive: true, force: true });
}
