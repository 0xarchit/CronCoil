import { createServer } from 'node:http';
import { access, readFile } from 'node:fs/promises';
import { extname, resolve, sep } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const source = fileURLToPath(new URL('../site/', import.meta.url));
const threeBuild = fileURLToPath(new URL('../node_modules/three/build/', import.meta.url));
const vendor = new Map([
  ['/assets/vendor/three.module.min.js', 'three.module.min.js'],
  ['/assets/vendor/three.core.min.js', 'three.core.min.js'],
]);
const types = new Map([
  ['.html', 'text/html;charset=utf-8'],
  ['.css', 'text/css;charset=utf-8'],
  ['.mjs', 'text/javascript;charset=utf-8'],
  ['.js', 'text/javascript;charset=utf-8'],
  ['.svg', 'image/svg+xml'],
  ['.png', 'image/png'],
  ['.webp', 'image/webp'],
  ['.woff2', 'font/woff2'],
]);

export function createSiteServer(directory = source) {
  const root = resolve(directory);
  return createServer(async (request, response) => {
    if (request.method !== 'GET' && request.method !== 'HEAD') {
      response.writeHead(405, { allow: 'GET, HEAD' }).end();
      return;
    }
    try {
      const path = decodeURIComponent(new URL(request.url, 'http://localhost').pathname);
      let file = resolve(root, path === '/' ? 'index.html' : '.' + path);
      let allowed = root;
      const dependency = vendor.get(path);
      if (dependency) {
        try {
          await access(file);
        } catch {
          file = resolve(threeBuild, dependency);
          allowed = resolve(threeBuild);
        }
      }
      const type = types.get(extname(file));
      if (!file.startsWith(allowed + sep) || !type) throw new Error('File is outside the landing site.');
      const body = await readFile(file);
      response.writeHead(200, { 'content-type': type, 'cache-control': 'no-store' });
      response.end(request.method === 'HEAD' ? undefined : body);
    } catch {
      response.writeHead(404, { 'content-type': 'text/plain;charset=utf-8' }).end('Not found');
    }
  });
}

if (process.argv[1] && pathToFileURL(resolve(process.argv[1])).href === import.meta.url) {
  const port = Number(process.argv[2] ?? 4173);
  createSiteServer(process.argv[3]).listen(port, '127.0.0.1', () => {
    console.log('CronCoil landing page at http://127.0.0.1:' + port);
  });
}
