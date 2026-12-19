import { timingSafeEqual } from 'node:crypto';
import { lookup } from 'node:dns/promises';
import { createServer, request as httpRequest } from 'node:http';
import { Agent, request as httpsRequest } from 'node:https';
import { Transform } from 'node:stream';
import { connect } from 'node:tls';
import { pathToFileURL } from 'node:url';
import { headerPolicyError } from '../worker/headers.ts';
import {
  destination, hostname, publicAddress, DestinationError,
  RELAY_ERRORS, RELAY_ERROR_HEADER, RELAY_LIMITS, RELAY_RESULT_HEADER, RELAY_RESULT_VALUE,
} from '../worker/outbound.ts';

const methods = new Set(['GET', 'HEAD', 'POST', 'PUT', 'PATCH', 'DELETE', 'OPTIONS']);

class InputError extends Error {}

function authorized(header, expected) {
  if (typeof header !== 'string') return false;
  const value = Buffer.from(header);
  return value.length === expected.length && timingSafeEqual(value, expected);
}

function respond(res, status, category) {
  if (res.writableEnded || res.destroyed) return;
  if (res.headersSent) {
    res.destroy();
    return;
  }
  const headers = { 'cache-control': 'no-store' };
  if (category) headers[RELAY_ERROR_HEADER] = category;
  if (status >= 400) headers.connection = 'close';
  res.writeHead(status, headers).end();
}

async function publicIP(host) {
  const address = host.replace(/^\[|\]$/g, '');
  if (publicAddress(address)) return address;
  if (hostname(host) !== host) throw new DestinationError('Invalid hostname');
  const results = await lookup(host, { all: true });
  if (!results.length || results.some(value => !publicAddress(value.address))) {
    throw new DestinationError('Non-public address');
  }
  return (results.find(value => value.family === 4) ?? results[0]).address;
}

function tunnel(proxy, address, authority, signal) {
  return new Promise((resolve, reject) => {
    if (signal.aborted) {
      reject(signal.reason instanceof Error ? signal.reason : new Error('Proxy tunnel aborted'));
      return;
    }
    const http = proxy.protocol === 'https:' ? httpsRequest : httpRequest;
    const headers = { host: authority };
    if (proxy.username || proxy.password) {
      const user = decodeURIComponent(proxy.username);
      const password = decodeURIComponent(proxy.password);
      headers['proxy-authorization'] = `Basic ${Buffer.from(`${user}:${password}`).toString('base64')}`;
    }
    let settled = false;
    let request;
    let socket;
    const cleanup = () => {
      signal.removeEventListener('abort', onAbort);
      request?.removeListener('connect', onConnect);
      request?.removeListener('response', onResponse);
    };
    const fail = error => {
      if (settled) return;
      settled = true;
      cleanup();
      socket?.destroy();
      request?.destroy();
      reject(error);
    };
    const onAbort = () => fail(signal.reason instanceof Error ? signal.reason : new Error('Proxy tunnel timed out'));
    const onResponse = response => {
      response.resume();
      fail(new Error('HTTP proxy declined the tunnel'));
    };
    const onError = error => fail(error);
    const onConnect = (response, connectSocket, head) => {
      if (settled) {
        connectSocket.destroy();
        return;
      }
      if (response.statusCode !== 200 || head.length) {
        connectSocket.destroy();
        fail(new Error('HTTP proxy declined the tunnel'));
        return;
      }
      settled = true;
      cleanup();
      socket = connectSocket;
      resolve(connectSocket);
    };
    try {
      request = http({ hostname: address, port: proxy.port || (proxy.protocol === 'https:' ? 443 : 80),
        ...(proxy.protocol === 'https:' ? { servername: proxy.hostname } : {}),
        method: 'CONNECT', path: authority, headers, agent: false, signal });
    } catch (error) {
      fail(error);
      return;
    }
    signal.addEventListener('abort', onAbort, { once: true });
    request.once('connect', onConnect);
    request.once('response', onResponse);
    request.on('error', onError);
    request.end();
  });
}

async function input(req, limits, maxHeaders) {
  const type = req.headers['content-type']?.split(';', 1)[0].trim().toLowerCase();
  if (type !== 'application/json') throw new InputError('Invalid content type');
  const parts = [];
  let size = 0;
  for await (const part of req) {
    size += part.byteLength;
    if (size > limits.requestBytes) throw new InputError('Request too large');
    parts.push(part);
  }
  let value;
  try { value = JSON.parse(Buffer.concat(parts).toString('utf8')); }
  catch { throw new InputError('Invalid JSON'); }
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new InputError('Invalid proxy request');
  const { url, proxy, method, headers: rawHeaders, body } = value;
  if (typeof url !== 'string' || url.length < 1 || url.length > 2048 ||
      typeof proxy !== 'string' || !/^[a-z0-9][a-z0-9_-]{0,63}$/.test(proxy) ||
      typeof method !== 'string' || !methods.has(method) ||
      !Array.isArray(rawHeaders) || rawHeaders.length > maxHeaders ||
      (body !== undefined && (typeof body !== 'string' || ['GET', 'HEAD'].includes(method) ||
        Buffer.byteLength(body) > limits.requestBytes))) {
    throw new InputError('Invalid proxy request');
  }
  const headers = Object.assign(Object.create(null), { 'accept-encoding': 'identity', connection: 'close' });
  const seen = new Set();
  for (const entry of rawHeaders) {
    if (!Array.isArray(entry) || entry.length !== 2 || typeof entry[0] !== 'string' || typeof entry[1] !== 'string') {
      throw new InputError('Invalid request header');
    }
    const [key, val] = entry;
    const error = headerPolicyError(key, val, false);
    if (error) throw new InputError(error);
    const lower = key.toLowerCase();
    if (seen.has(lower)) throw new InputError('Duplicate request header "' + key + '"');
    seen.add(lower);
    headers[lower] = val;
  }
  if (body !== undefined) headers['content-length'] = Buffer.byteLength(body);
  return { url, proxy, method, headers, body };
}

export function proxyRelay({ token, hosts, proxies, resolvePublic = publicIP, tlsConnect = connect, limits: overrides }) {
  if (!/^[\x21-\x7e]{32,512}$/.test(token ?? '') || !hosts.length) {
    throw new Error('Configure a relay token and approved target hosts');
  }
  const expected = Buffer.from(`Bearer ${token}`);
  const allowed = hosts.map(hostname);
  const transports = new Map(Object.entries(proxies).map(([name, value]) => {
    let url;
    try { url = new URL(value); } catch { throw new Error('Configure valid HTTP proxy URLs'); }
    if (!['http:', 'https:'].includes(url.protocol) || url.pathname !== '/' || url.search || url.hash ||
        !/^[a-z0-9][a-z0-9_-]{0,63}$/.test(name)) {
      throw new Error('Configure named HTTP proxy URLs without paths or query parameters');
    }
    return [name, url];
  }));
  if (!transports.size) throw new Error('Configure at least one HTTP proxy');
  const limits = { ...RELAY_LIMITS, ...(overrides ?? {}) };
  for (const key of Object.keys(RELAY_LIMITS)) {
    if (!Number.isSafeInteger(limits[key]) || limits[key] <= 0) {
      throw new Error('Configure positive integer relay limits');
    }
  }
  const maxHeaders = Math.min(limits.maxHeaders, RELAY_LIMITS.maxHeaders);
  const controllers = new Set();
  let active = 0;

  const server = createServer({
    requestTimeout: limits.requestTimeoutMs,
    headersTimeout: limits.headersTimeoutMs,
    keepAliveTimeout: 5000,
  }, async (req, res) => {
    res.on('error', () => {});
    if (req.method !== 'POST' || req.url !== '/forward') return respond(res, 404);
    if (!authorized(req.headers.authorization, expected)) return respond(res, 401, RELAY_ERRORS.unauthorized);
    if (active >= limits.concurrency) return respond(res, 503, RELAY_ERRORS.busy);
    active++;
    const controller = new AbortController();
    controllers.add(controller);
    let released = false;
    let timedOut = false;
    let timer;
    let upstreamRequest;
    let agent;
    let secure;
    let responseStream;
    let limiter;
    const cleanup = () => {
      controller.abort();
      clearTimeout(timer);
      responseStream?.destroy();
      limiter?.destroy();
      upstreamRequest?.destroy();
      agent?.destroy();
      secure?.destroy();
      controllers.delete(controller);
    };
    const release = () => {
      if (released) return;
      released = true;
      cleanup();
      active = Math.max(0, active - 1);
    };
    const onClose = () => {
      if (!res.writableEnded) controller.abort();
      release();
    };
    const onFinish = () => release();
    res.once('close', onClose);
    res.once('finish', onFinish);
    timer = setTimeout(() => {
      timedOut = true;
      controller.abort();
      respond(res, 504, RELAY_ERRORS.upstreamTimeout);
      if (!req.complete) req.resume();
    }, limits.timeoutMs);

    try {
      let message, target, proxy, address, upstreamAddress;
      try {
        message = await input(req, limits, maxHeaders);
      } catch {
        if (timedOut) return respond(res, 504, RELAY_ERRORS.upstreamTimeout);
        if (controller.signal.aborted) return;
        return respond(res, 400, RELAY_ERRORS.invalidRequest);
      }
      if (controller.signal.aborted) return;
      try { target = destination(message.url, allowed, ''); }
      catch { return respond(res, 400, RELAY_ERRORS.destinationDenied); }
      proxy = transports.get(message.proxy);
      if (!proxy) return respond(res, 404, RELAY_ERRORS.proxyNotFound);
      try {
        [address, upstreamAddress] = await Promise.all([
          resolvePublic(proxy.hostname), resolvePublic(target.hostname),
        ]);
      } catch (error) {
        if (timedOut) return respond(res, 504, RELAY_ERRORS.upstreamTimeout);
        if (controller.signal.aborted) return;
        if (error instanceof DestinationError) return respond(res, 400, RELAY_ERRORS.destinationDenied);
        return respond(res, 503, RELAY_ERRORS.resolverUnavailable);
      }
      if (controller.signal.aborted) return;
      try {
        const authority = upstreamAddress.includes(':') ? `[${upstreamAddress}]:443` : `${upstreamAddress}:443`;
        const socket = await tunnel(proxy, address, authority, controller.signal);
        socket.on('error', () => controller.abort());
        secure = socket;
        if (controller.signal.aborted) {
          socket.destroy();
          return;
        }
        const tls = tlsConnect({ socket, servername: target.hostname, ALPNProtocols: ['http/1.1'], rejectUnauthorized: true });
        secure = tls;
        tls.on('error', () => {
          if (released) return;
          controller.abort();
          respond(res, timedOut ? 504 : 502, timedOut ? RELAY_ERRORS.upstreamTimeout : RELAY_ERRORS.upstreamError);
        });
        agent = new Agent({ keepAlive: false });
        agent.createConnection = () => tls;
        upstreamRequest = httpsRequest(target, { method: message.method, headers: message.headers, agent,
          signal: controller.signal }, response => {
          responseStream = response;
          if (released || res.writableEnded || controller.signal.aborted) {
            response.destroy();
            return;
          }
          const declared = Number(response.headers['content-length']);
          if (Number.isFinite(declared) && declared > limits.responseBytes) {
            response.on('error', () => {});
            response.destroy();
            upstreamRequest?.destroy();
            respond(res, 502, RELAY_ERRORS.responseTooLarge);
            return;
          }
          const headers = { [RELAY_RESULT_HEADER]: RELAY_RESULT_VALUE, 'cache-control': 'no-store' };
          for (const name of ['content-type', 'content-encoding', 'location']) {
            const value = response.headers[name];
            if (value !== undefined) headers[name] = Array.isArray(value) ? value.join(', ') : value;
          }
          let bytes = 0;
          limiter = new Transform({
            transform(chunk, encoding, callback) {
              bytes += chunk.length;
              if (bytes > limits.responseBytes) {
                callback(new Error('Response too large'));
                return;
              }
              callback(null, chunk);
            },
          });
          limiter.once('error', () => {
            response.destroy();
            upstreamRequest?.destroy();
            if (!res.headersSent) respond(res, 502, RELAY_ERRORS.responseTooLarge);
            else res.destroy();
          });
          response.once('error', () => {
            if (!released && !res.writableEnded) res.destroy();
          });
          res.writeHead(response.statusCode, headers);
          response.pipe(limiter).pipe(res);
        });
        upstreamRequest.on('error', () => {
          if (released || res.writableEnded) return;
          if (timedOut) respond(res, 504, RELAY_ERRORS.upstreamTimeout);
          else if (!controller.signal.aborted) respond(res, 502, RELAY_ERRORS.upstreamError);
        });
        upstreamRequest.end(message.body);
      } catch {
        if (timedOut) return respond(res, 504, RELAY_ERRORS.upstreamTimeout);
        if (controller.signal.aborted) return;
        return respond(res, 502, RELAY_ERRORS.upstreamError);
      }
    } catch {
      if (timedOut) respond(res, 504, RELAY_ERRORS.upstreamTimeout);
      else if (!controller.signal.aborted && !released) respond(res, 502, RELAY_ERRORS.upstreamError);
    }
  });
  server.once('close', () => {
    for (const controller of controllers) controller.abort();
  });
  return server;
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
  const port = Number(env.PORT ?? '8788');
  if (!Number.isInteger(port) || port < 0 || port > 65535) throw new Error('PORT must be a valid port number');
  relay.listen(port, '127.0.0.1', () => console.log('CronCoil proxy relay is listening on loopback.'));
  let stopping = false;
  const shutdown = () => {
    if (stopping) return;
    stopping = true;
    relay.closeAllConnections?.();
    relay.close(() => process.exit(0));
  };
  process.once('SIGINT', shutdown);
  process.once('SIGTERM', shutdown);
}
