import { timingSafeEqual } from 'node:crypto';
import { lookup } from 'node:dns/promises';
import { createServer, request as httpRequest, validateHeaderName, validateHeaderValue } from 'node:http';
import { Agent, request as httpsRequest } from 'node:https';
import { connect } from 'node:tls';
import { pathToFileURL } from 'node:url';
import { destination, hostname, publicAddress } from '../worker/outbound.ts';

const methods = new Set(['GET', 'HEAD', 'POST', 'PUT', 'PATCH', 'DELETE', 'OPTIONS']);
const forbidden = /^(?:host|proxy-.*|connection|content-length|transfer-encoding|upgrade|te|trailer|keep-alive|forwarded|x-forwarded-.*|cf-.*|cookie|expect|accept-encoding)$/i;

function authorized(header, expected) {
  const value = Buffer.from(header || '');
  return value.length === expected.length && timingSafeEqual(value, expected);
}

function respond(res, status) {
  if (res.headersSent) res.destroy();
  else res.writeHead(status, { 'cache-control': 'no-store' }).end();
}

async function publicIP(host) {
  const address = host.replace(/^\[|\]$/g, '');
  if (publicAddress(address)) return address;
  if (hostname(host) !== host) throw new Error('Invalid hostname');
  const results = await lookup(host, { all: true });
  if (!results.length || results.some(value => !publicAddress(value.address))) throw new Error('Non-public address');
  return (results.find(value => value.family === 4) ?? results[0]).address;
}

function tunnel(proxy, address, authority, signal) {
  return new Promise((resolve, reject) => {
    const http = proxy.protocol === 'https:' ? httpsRequest : httpRequest;
    const headers = { host: authority };
    if (proxy.username || proxy.password) {
      const user = decodeURIComponent(proxy.username);
      const password = decodeURIComponent(proxy.password);
      headers['proxy-authorization'] = `Basic ${Buffer.from(`${user}:${password}`).toString('base64')}`;
    }
    const request = http({ hostname: address, port: proxy.port || (proxy.protocol === 'https:' ? 443 : 80),
      ...(proxy.protocol === 'https:' ? { servername: proxy.hostname } : {}),
      method: 'CONNECT', path: authority, headers, agent: false, signal });
    request.once('connect', (response, socket, head) => {
      if (response.statusCode !== 200 || head.length) {
        socket.destroy();
        reject(new Error('HTTP proxy declined the tunnel'));
      } else resolve(socket);
    });
    request.once('error', reject);
    request.end();
  });
}

async function input(req) {
  if (req.headers['content-type'] !== 'application/json') throw new Error('Invalid content type');
  const parts = [];
  let size = 0;
  for await (const part of req) {
    size += part.byteLength;
    if (size > 256 * 1024) throw new Error('Request too large');
    parts.push(part);
  }
  const value = JSON.parse(Buffer.concat(parts).toString());
  if (typeof value.url !== 'string' || typeof value.proxy !== 'string' || !methods.has(value.method) ||
      !Array.isArray(value.headers) || value.headers.length > 32 ||
      (value.body !== undefined && (typeof value.body !== 'string' || ['GET', 'HEAD'].includes(value.method)))) {
    throw new Error('Invalid proxy request');
  }
  const headers = Object.assign(Object.create(null), { 'accept-encoding': 'identity', connection: 'close' });
  for (const [key, val] of value.headers) {
    if (typeof key !== 'string' || typeof val !== 'string' || forbidden.test(key)) throw new Error('Invalid request header');
    validateHeaderName(key);
    validateHeaderValue(key, val);
    headers[key.toLowerCase()] = val;
  }
  if (value.body !== undefined) headers['content-length'] = Buffer.byteLength(value.body);
  return { ...value, headers };
}

export function proxyRelay({ token, hosts, proxies, resolvePublic = publicIP }) {
  if (!/^[\x21-\x7e]{32,512}$/.test(token ?? '') || !hosts.length) throw new Error('Configure a relay token and approved target hosts');
  const expected = Buffer.from(`Bearer ${token}`);
  const allowed = hosts.map(hostname);
  const transports = new Map(Object.entries(proxies).map(([name, value]) => {
    let url;
    try { url = new URL(value); } catch { throw new Error('Configure valid HTTP proxy URLs'); }
    if (!['http:', 'https:'].includes(url.protocol) || url.pathname !== '/' || url.search || url.hash ||
        !/^[a-z0-9][a-z0-9_-]{0,63}$/.test(name)) throw new Error('Configure named HTTP proxy URLs without paths or query parameters');
    return [name, url];
  }));
  if (!transports.size) throw new Error('Configure at least one HTTP proxy');

  return createServer({ requestTimeout: 35000, headersTimeout: 10000 }, async (req, res) => {
    if (req.method !== 'POST' || req.url !== '/forward') return respond(res, 404);
    if (!authorized(req.headers.authorization, expected)) return respond(res, 401);
    const controller = new AbortController();
    const signal = AbortSignal.any([controller.signal, AbortSignal.timeout(30000)]);
    res.once('close', () => controller.abort());
    let message, target, proxy, address, upstream;
    try {
      message = await input(req);
      target = destination(message.url, allowed, '');
      proxy = transports.get(message.proxy);
      if (!proxy) return respond(res, 404);
      [address, upstream] = await Promise.all([resolvePublic(proxy.hostname), resolvePublic(target.hostname)]);
    } catch { return respond(res, 400); }

    try {
      signal.throwIfAborted();
      const authority = upstream.includes(':') ? `[${upstream}]:443` : `${upstream}:443`;
      const socket = await tunnel(proxy, address, authority, signal);
      const secure = connect({ socket, servername: target.hostname, ALPNProtocols: ['http/1.1'], rejectUnauthorized: true });
      const agent = new Agent({ keepAlive: false });
      agent.createConnection = () => secure;
      res.once('close', () => agent.destroy());
      const request = httpsRequest(target, { method: message.method, headers: message.headers, agent, signal }, response => {
        const headers = { 'x-croncoil-proxy-result': 'upstream-v1', 'cache-control': 'no-store' };
        for (const name of ['content-type', 'content-encoding', 'location']) {
          if (response.headers[name]) headers[name] = response.headers[name];
        }
        response.once('error', () => res.destroy());
        res.writeHead(response.statusCode, headers);
        response.pipe(res);
      });
      request.once('error', () => respond(res, 502));
      request.end(message.body);
    } catch { respond(res, 502); }
  });
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const env = process.env;
  let proxies;
  try { proxies = JSON.parse(env.CRONCOIL_HTTP_PROXIES ?? '{}'); }
  catch { throw new Error('CRONCOIL_HTTP_PROXIES must contain a JSON object'); }
  if (!proxies || typeof proxies !== 'object' || Array.isArray(proxies)) {
    throw new Error('CRONCOIL_HTTP_PROXIES must contain a JSON object');
  }
  const relay = proxyRelay({ token: env.CRONCOIL_PROXY_RELAY_TOKEN,
    hosts: (env.CRONCOIL_PROXY_TARGETS ?? '').split(/[,\s]+/).filter(Boolean),
    proxies });
  relay.listen(Number(env.PORT ?? '8788'), '127.0.0.1', () => console.log('CronCoil proxy relay is listening on loopback.'));
}
