import { connect } from 'cloudflare:sockets';
import { DestinationError, verifyDns } from './outbound';
import { isIpLiteral, type DirectProxy } from './proxy-config';

const encoder = new TextEncoder();
const decoder = new TextDecoder();
const MAX_HEADER_BYTES = 32 * 1024;

function concatBytes(a: Uint8Array, b: Uint8Array): Uint8Array {
  const out = new Uint8Array(a.length + b.length);
  out.set(a, 0);
  out.set(b, a.length);
  return out;
}

function findHeaderEnd(buf: Uint8Array): number {
  for (let i = 0; i <= buf.length - 4; i++) {
    if (buf[i] === 13 && buf[i + 1] === 10 && buf[i + 2] === 13 && buf[i + 3] === 10) return i;
  }
  return -1;
}

function findCrlf(buf: Uint8Array, start = 0): number {
  for (let i = start; i <= buf.length - 2; i++) {
    if (buf[i] === 13 && buf[i + 1] === 10) return i;
  }
  return -1;
}

async function readHeaders(
  reader: ReadableStreamDefaultReader<Uint8Array>,
  initial: Uint8Array,
  signal: AbortSignal,
): Promise<{ status: number; statusText: string; headers: Headers; rest: Uint8Array }> {
  let buf = initial;
  let end = findHeaderEnd(buf);
  while (end === -1) {
    if (signal.aborted) throw new Error('Request aborted');
    if (buf.length > MAX_HEADER_BYTES) throw new Error('HTTP response headers exceeded limit');
    const { value, done } = await reader.read();
    if (done) throw new Error('Unexpected EOF while reading HTTP response headers');
    buf = concatBytes(buf, value);
    end = findHeaderEnd(buf);
  }
  const headText = decoder.decode(buf.subarray(0, end));
  const rest = buf.subarray(end + 4);
  const lines = headText.split('\r\n');
  const statusLine = lines.shift() ?? '';
  const match = /^HTTP\/1\.[01]\s+(\d{3})(?:\s+(.*))?$/i.exec(statusLine);
  if (!match) throw new Error('Malformed HTTP response status line');
  const status = Number(match[1]);
  const statusText = (match[2] ?? '').trim();
  const headers = new Headers();
  for (const line of lines) {
    const colon = line.indexOf(':');
    if (colon <= 0) continue;
    headers.append(line.slice(0, colon).trim(), line.slice(colon + 1).trim());
  }
  return { status, statusText, headers, rest };
}

function createBodyStream(
  reader: ReadableStreamDefaultReader<Uint8Array>,
  rest: Uint8Array,
  headers: Headers,
  status: number,
  method: string,
  closeSocket: () => void,
  signal: AbortSignal,
): ReadableStream<Uint8Array> | null {
  if (method.toUpperCase() === 'HEAD' || status === 204 || status === 205 || status === 304 || (status >= 100 && status < 200)) {
    closeSocket();
    return null;
  }
  const transferEncoding = headers.get('transfer-encoding')?.toLowerCase() ?? '';
  const isChunked = transferEncoding.split(',').some(v => v.trim() === 'chunked');
  const contentLengthHeader = headers.get('content-length');
  const contentLength = !isChunked && contentLengthHeader !== null && /^\d+$/.test(contentLengthHeader.trim())
    ? Number(contentLengthHeader.trim()) : null;

  let buf = rest;
  let remaining = contentLength;
  let chunkNeed = -1; // -1: reading chunk size line, >=0: reading chunk data, -2: reading trailing CRLF after chunk data

  return new ReadableStream<Uint8Array>({
    async pull(controller) {
      try {
        if (signal.aborted) {
          closeSocket();
          controller.error(new Error('Request aborted'));
          return;
        }
        if (isChunked) {
          for (;;) {
            if (chunkNeed === -1) {
              const crlf = findCrlf(buf);
              if (crlf !== -1) {
                const sizeLine = decoder.decode(buf.subarray(0, crlf)).split(';', 1)[0].trim();
                const size = Number.parseInt(sizeLine, 16);
                if (!Number.isFinite(size) || size < 0) throw new Error('Invalid chunked encoding');
                buf = buf.subarray(crlf + 2);
                if (size === 0) {
                  closeSocket();
                  controller.close();
                  return;
                }
                chunkNeed = size;
                continue;
              }
            } else if (chunkNeed === -2) {
              if (buf.length >= 2) {
                buf = buf.subarray(2);
                chunkNeed = -1;
                continue;
              }
            } else if (buf.length > 0) {
              const take = Math.min(buf.length, chunkNeed);
              controller.enqueue(buf.subarray(0, take));
              buf = buf.subarray(take);
              chunkNeed -= take;
              if (chunkNeed === 0) chunkNeed = -2;
              return;
            }
            const { value, done } = await reader.read();
            if (done) throw new Error('Unexpected EOF in chunked response');
            buf = concatBytes(buf, value);
          }
        }

        if (remaining !== null) {
          if (remaining === 0) {
            closeSocket();
            controller.close();
            return;
          }
          if (buf.length > 0) {
            const take = Math.min(buf.length, remaining);
            controller.enqueue(buf.subarray(0, take));
            buf = buf.subarray(take);
            remaining -= take;
            if (remaining === 0) {
              closeSocket();
              controller.close();
            }
            return;
          }
          const { value, done } = await reader.read();
          if (done) throw new Error('Unexpected EOF before Content-Length');
          const take = Math.min(value.length, remaining);
          controller.enqueue(value.subarray(0, take));
          remaining -= take;
          if (remaining === 0) {
            closeSocket();
            controller.close();
          }
          return;
        }

        if (buf.length > 0) {
          const out = buf;
          buf = new Uint8Array(0);
          controller.enqueue(out);
          return;
        }
        const { value, done } = await reader.read();
        if (done) {
          closeSocket();
          controller.close();
          return;
        }
        controller.enqueue(value);
      } catch (error) {
        closeSocket();
        controller.error(error);
      }
    },
    cancel() {
      closeSocket();
    },
  });
}

function serializeRequest(
  targetUrl: URL,
  method: string,
  headers: Headers,
  bodyBytes: Uint8Array | null,
  absoluteForm: boolean,
  proxyAuthHeader: string | null,
): Uint8Array {
  const path = absoluteForm ? targetUrl.href : `${targetUrl.pathname}${targetUrl.search}`;
  const out = new Headers(headers);
  if (!out.has('host')) out.set('host', targetUrl.host);
  if (!out.has('accept-encoding')) out.set('accept-encoding', 'identity');
  out.set('connection', 'close');
  if (absoluteForm && proxyAuthHeader) out.set('proxy-authorization', proxyAuthHeader);
  if (bodyBytes && bodyBytes.length > 0 && !out.has('content-length')) {
    out.set('content-length', String(bodyBytes.length));
  }
  const lines = [`${method.toUpperCase()} ${path} HTTP/1.1`];
  out.forEach((value, key) => {
    if (/[\r\n]/.test(key) || /[\r\n]/.test(value)) return;
    lines.push(`${key}: ${value}`);
  });
  const head = encoder.encode(lines.join('\r\n') + '\r\n\r\n');
  return bodyBytes && bodyBytes.length > 0 ? concatBytes(head, bodyBytes) : head;
}

export async function directProxyFetch(
  targetUrl: URL,
  init: RequestInit & { signal: AbortSignal },
  proxy: DirectProxy,
): Promise<Response> {
  if (!isIpLiteral(proxy.host)) await verifyDns(proxy.host, init.signal);
  if (targetUrl.protocol === 'https:' && proxy.url.protocol === 'https:') {
    throw new DestinationError('HTTPS proxies do not support HTTPS targets; use an http:// proxy URL');
  }
  const isHttpsTarget = targetUrl.protocol === 'https:';
  const socket = connect(
    { hostname: proxy.host, port: proxy.port },
    { secureTransport: proxy.url.protocol === 'https:' ? 'on' : isHttpsTarget ? 'starttls' : 'off', allowHalfOpen: false },
  );
  const closeSocket = () => { socket.close().catch(() => {}); };
  const onAbort = () => closeSocket();
  init.signal.addEventListener('abort', onAbort, { once: true });

  try {
    let activeSocket = socket;
    let reader = activeSocket.readable.getReader();
    let rest: Uint8Array = new Uint8Array(0);

    if (isHttpsTarget) {
      const targetPort = targetUrl.port || '443';
      const authority = `${targetUrl.hostname}:${targetPort}`;
      const connectLines = [
        `CONNECT ${authority} HTTP/1.1`,
        `Host: ${authority}`,
      ];
      if (proxy.authHeader) connectLines.push(`Proxy-Authorization: ${proxy.authHeader}`);
      const writer = activeSocket.writable.getWriter();
      await writer.write(encoder.encode(connectLines.join('\r\n') + '\r\n\r\n'));
      writer.releaseLock();

      const tunnelRes = await readHeaders(reader, rest, init.signal);
      rest = tunnelRes.rest;
      if (tunnelRes.status < 200 || tunnelRes.status >= 300) {
        if (tunnelRes.status === 407 || tunnelRes.status === 403) {
          throw new DestinationError(`HTTP proxy rejected the connection (${tunnelRes.status})`);
        }
        throw new Error(`HTTP proxy tunnel failed (${tunnelRes.status})`);
      }
      reader.releaseLock();
      activeSocket = activeSocket.startTls({ expectedServerHostname: targetUrl.hostname });
      reader = activeSocket.readable.getReader();
    }

    const method = (init.method ?? 'GET').toUpperCase();
    const bodyBytes = typeof init.body === 'string'
      ? encoder.encode(init.body)
      : init.body instanceof Uint8Array
        ? init.body
        : init.body instanceof ArrayBuffer
          ? new Uint8Array(init.body)
          : null;
    const reqBytes = serializeRequest(
      targetUrl,
      method,
      new Headers(init.headers),
      bodyBytes,
      !isHttpsTarget,
      !isHttpsTarget ? proxy.authHeader : null,
    );
    const writer = activeSocket.writable.getWriter();
    await writer.write(reqBytes);
    writer.releaseLock();

    const parsed = await readHeaders(reader, rest, init.signal);
    const responseHeaders = new Headers(parsed.headers);
    responseHeaders.delete('transfer-encoding');
    responseHeaders.delete('connection');
    const stream = createBodyStream(reader, parsed.rest, parsed.headers, parsed.status, method, () => {
      init.signal.removeEventListener('abort', onAbort);
      activeSocket.close().catch(() => {});
    }, init.signal);
    return new Response(stream, {
      status: parsed.status,
      statusText: parsed.statusText,
      headers: responseHeaders,
    });
  } catch (error) {
    init.signal.removeEventListener('abort', onAbort);
    closeSocket();
    throw error;
  }
}
