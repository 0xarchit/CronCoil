import { cp, lstat, mkdir, readFile, writeFile } from 'node:fs/promises';
import { basename, dirname, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { normalizeRepository } from '../site/setup.mjs';

const source = fileURLToPath(new URL('../site/', import.meta.url));

export async function buildSite(output, repositoryUrl, { updateAppSlug = '' } = {}) {
  const repository = normalizeRepository(repositoryUrl);
  if (!repository) throw new Error('The Pages build requires a valid public GitHub repository URL.');
  if (updateAppSlug && !/^[a-z\d]+(?:-[a-z\d]+)*$/.test(updateAppSlug)) throw new Error('Invalid GitHub App slug for automatic updates.');
  const directory = resolve(output);
  await mkdir(dirname(directory), { recursive: true });
  await mkdir(directory);
  await cp(source, directory, {
    recursive: true,
    async filter(path) {
      const entry = await lstat(path);
      if (basename(path).startsWith('.')) return false;
      return entry.isDirectory() || (entry.isFile() && /\.(?:html|css|m?js|svg|png|webp|woff2)$/i.test(path));
    },
  });
  const index = resolve(directory, 'index.html');
  let html = await readFile(index, 'utf8');
  if (!html.includes('data-repository=""')) throw new Error('Missing repository placeholder in site/index.html.');
  html = html.replace('data-repository=""', 'data-repository="' + repository + '"');
  if (updateAppSlug) {
    html = html.replace('data-updates hidden', 'data-updates')
      .replace('href="#automatic-updates" data-install-updates', `href="https://github.com/apps/${updateAppSlug}/installations/new" data-install-updates`);
  }
  await writeFile(index, html);
}

if (process.argv[1] && pathToFileURL(resolve(process.argv[1])).href === import.meta.url) {
  const { GITHUB_SERVER_URL = 'https://github.com', GITHUB_REPOSITORY = '' } = process.env;
  const output = process.argv[2] ?? '.wrangler/pages-preview';
  await buildSite(output, GITHUB_SERVER_URL + '/' + GITHUB_REPOSITORY, { updateAppSlug: process.env.CRONCOIL_UPDATER_APP_SLUG });
  console.log('Landing page staged at ' + output);
}
