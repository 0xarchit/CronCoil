import { cp, copyFile, mkdir, mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { spawnSync } from 'node:child_process';
import { pathToFileURL } from 'node:url';

// npm_execpath is set when the script runs through npm, but not when it is run directly.
export function npmPackCommand(env = process.env, platform = process.platform) {
  if (env.npm_execpath) return { command: process.execPath, args: [env.npm_execpath, 'pack'], shell: false };
  return { command: platform === 'win32' ? 'npm.cmd' : 'npm', args: ['pack'], shell: platform === 'win32' };
}

function run(command, args, env = process.env, cwd = process.cwd(), shell = false) {
  const result = spawnSync(command, args, { env, cwd, encoding: 'utf8', shell });
  if (result.error || result.status !== 0) throw result.error ?? new Error(result.stdout + result.stderr);
  return result.stdout;
}

async function main() {
  const root = await mkdtemp(join(tmpdir(), 'croncoil-pack-'));
  try {
    const staging = join(root, 'src');
    await cp('cli', staging, { recursive: true, filter: path => !path.split(/[\\/]/).includes('node_modules') });
    await copyFile('LICENSE', join(staging, 'LICENSE'));
    const pack = npmPackCommand();
    const report = JSON.parse(run(pack.command, [...pack.args, staging,
      '--ignore-scripts', '--json', '--pack-destination', root], process.env, process.cwd(), pack.shell));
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
}

if (process.argv[1] && pathToFileURL(resolve(process.argv[1])).href === import.meta.url) await main();
