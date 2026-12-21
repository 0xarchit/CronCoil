import { copyFile, cp, lstat, mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { basename, dirname, resolve, sep } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { normalizeRepository } from '../site/setup.mjs';

const source = fileURLToPath(new URL('../site/', import.meta.url));
const threeBuild = fileURLToPath(new URL('../node_modules/three/build/', import.meta.url));
// Windows paths compare case-insensitively; resolve() does not normalize case.
const canonical = path => process.platform === 'win32' ? path.toLowerCase() : path;

export async function buildSite(output, repositoryUrl) {
  const repository = normalizeRepository(repositoryUrl);
  if (!repository) throw new Error('The Pages build requires a valid public GitHub repository URL.');
  const directory = resolve(output);
  const siteSource = resolve(source);
  // Validate before mkdir/rm: the output must never be the source itself, an ancestor of it, or inside it.
  if (canonical(directory) === canonical(siteSource) || canonical(siteSource).startsWith(canonical(directory) + sep)) {
    throw new Error('Refusing to build the landing page into ' + directory +
      ': it is the site source or contains it. Choose a dedicated output directory.');
  }
  if (canonical(directory).startsWith(canonical(siteSource) + sep)) {
    throw new Error('Refusing to build the landing page into ' + directory +
      ': the output must not be inside the site source. Choose a dedicated output directory.');
  }
  await mkdir(dirname(directory), { recursive: true });
  // Reusing an output directory must not fail or leave stale files from a previous build.
  await rm(directory, { recursive: true, force: true });
  await mkdir(directory, { recursive: true });
  await cp(source, directory, {
    recursive: true,
    async filter(path) {
      const entry = await lstat(path);
      if (basename(path).startsWith('.')) return false;
      return entry.isDirectory() || (entry.isFile() && /\.(?:html|css|m?js|svg|png|webp|woff2)$/i.test(path));
    },
  });
  const index = resolve(directory, 'index.html');
  const html = await readFile(index, 'utf8');
  const repoLinks = /href="https:\/\/github\.com\/0xarchit\/CronCoil(?=["#/])/g;
  if (!repoLinks.test(html)) throw new Error('Missing repository links in site/index.html.');
  await writeFile(index, html.replace(repoLinks, 'href="' + repository));
  // three.js stays a package dependency; only its two runtime modules ship with the static site.
  const vendor = resolve(directory, 'assets/vendor');
  await mkdir(vendor, { recursive: true });
  for (const file of ['three.module.min.js', 'three.core.min.js']) {
    await copyFile(resolve(threeBuild, file), resolve(vendor, file));
  }
}

if (process.argv[1] && pathToFileURL(resolve(process.argv[1])).href === import.meta.url) {
  const { GITHUB_SERVER_URL = 'https://github.com', GITHUB_REPOSITORY = '' } = process.env;
  const output = process.argv[2] ?? '.wrangler/pages-preview';
  await buildSite(output, GITHUB_SERVER_URL + '/' + GITHUB_REPOSITORY);
  console.log('Landing page staged at ' + output);
}
