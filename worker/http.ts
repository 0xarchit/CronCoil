import { defaultRequest, effectiveRetryWrites, requestTimeoutBounds, requestTimingInRange, writeRequestMethod, type Notification, type RequestConfig, type WebhookEventPayload } from '../src/model';
import { assertions } from './engine';
import { directProxyFetch } from './direct-proxy';
import { isNamedProxy, parseDirectProxy } from './proxy-config';
import { approvedFetch, boundedBody, DestinationError, DnsUnavailable } from './outbound';
import { statusRanges } from './validation';
import { base64 } from './crypto';

const PREVIEW_LIMIT = 1024;
const PREVIEW_READ_LIMIT = 4096;
const CREDENTIAL_KEY = /^(?:proxy-authorization|authorization|set-cookie|cookie|x-api-key|x-auth-token|api[-_ ]?key|access[-_ ]?token|refresh[-_ ]?token|id[-_ ]?token|auth[-_ ]?token|(?:client[-_ ]?)?token|pass(?:word|wd|phrase)?|secret|credential|session(?:id)?|signature|private[-_ ]?key)$/i;
function transientStatus(status: number) {
  return status >= 500 || status === 408 || status === 425 || status === 429;
}

export interface Result {
  status: number | null;
  outcome: 'success' | 'failure' | 'interrupted' | 'cancelled';
  error: string | null;
  preview: string | null;
  retryable: boolean;
  /** Server-directed retry delay in milliseconds, when the response carried Retry-After. */
  retryAfter?: number | null;
}
/** Retry-After in milliseconds: delta-seconds or an HTTP date. The caller applies the cap. */
function retryAfterMs(response: Response): number | null {
  const value = response.headers.get('retry-after')?.trim();
  if (!value) return null;
  if (/^\d+$/.test(value)) {
    const seconds = Number(value);
    return Number.isFinite(seconds) ? seconds * 1000 : null;
  }
  const at = Date.parse(value);
  return Number.isFinite(at) ? Math.max(0, at - Date.now()) : null;
}
export function failed(error: string, retryable: boolean, outcome: Result['outcome'] = 'failure'): Result {
  return { status: null, outcome, error, preview: null, retryable };
}
export function httpTimeout(config: Pick<RequestConfig, 'timeout'>) {
  return requestTimingInRange(config.timeout, requestTimeoutBounds) ? config.timeout : defaultRequest.timeout;
}

function addSecret(found: Set<string>, value: string | null | undefined) {
  if (typeof value === 'string' && value.length >= 4) found.add(value);
}
function jsonSecrets(value: unknown, found: Set<string>) {
  if (Array.isArray(value)) { for (const item of value) jsonSecrets(item, found); return; }
  if (!value || typeof value !== 'object') return;
  for (const [key, item] of Object.entries(value)) {
    if (CREDENTIAL_KEY.test(key.trim()) && (typeof item === 'string' || typeof item === 'number')) addSecret(found, String(item));
    else jsonSecrets(item, found);
  }
}
function secretValues(config: RequestConfig, url: URL): string[] {
  const found = new Set<string>();
  if (config.auth.type === 'bearer') addSecret(found, config.auth.token);
  if (config.auth.type === 'basic') {
    addSecret(found, config.auth.username);
    addSecret(found, config.auth.password);
    if (config.auth.username && config.auth.password) {
      addSecret(found, base64(new TextEncoder().encode(config.auth.username + ':' + config.auth.password)));
    }
  }
  for (const [key, value] of config.headers) if (CREDENTIAL_KEY.test(key.trim())) addSecret(found, value);
  for (const [key, value] of url.searchParams) if (CREDENTIAL_KEY.test(key.trim())) addSecret(found, value);
  for (const [key, value] of config.query) if (CREDENTIAL_KEY.test(key.trim())) addSecret(found, value);
  if (config.body.type === 'json') {
    try { jsonSecrets(JSON.parse(config.body.value), found); } catch { /* Invalid bodies are rejected while saving. */ }
  }
  if (config.body.type === 'form') {
    try {
      for (const [key, value] of new URLSearchParams(config.body.value)) if (CREDENTIAL_KEY.test(key.trim())) addSecret(found, value);
    } catch { /* Invalid forms are rejected while saving. */ }
  }
  // Path segments can carry credentials on webhook-style destinations.
  for (const raw of url.pathname.split('/')) {
    if (!raw) continue;
    addSecret(found, raw);
    try { addSecret(found, decodeURIComponent(raw)); } catch { /* Keep the raw segment. */ }
  }
  return [...found].sort((left, right) => right.length - left.length);
}
function redactPreview(body: string, url: URL, config: RequestConfig) {
  let sanitized = body;
  const variants = new Set<string>();
  for (const secret of secretValues(config, url)) {
    variants.add(secret);
    variants.add(encodeURIComponent(secret));
    variants.add(new URLSearchParams([['value', secret]]).toString().slice('value='.length));
    variants.add(JSON.stringify(secret).slice(1, -1));
  }
  for (const variant of [...variants].filter(value => value.length >= 4).sort((left, right) => right.length - left.length)) {
    sanitized = sanitized.split(variant).join('[redacted]');
  }
  sanitized = sanitized
    .replace(/\b(?:Basic|Bearer)\s+[A-Za-z0-9._~+/=-]+/gi, '[redacted]')
    .replace(/(["']?(?:proxy-authorization|authorization|set-cookie|cookie|x-api-key|x-auth-token|api[-_ ]?key|access[-_ ]?token|refresh[-_ ]?token|id[-_ ]?token|auth[-_ ]?token|(?:client[-_ ]?)?token|pass(?:word|wd|phrase)?|secret|credential|session(?:id)?|signature|private[-_ ]?key)["']?\s*[:=]\s*)(?:"(?:[^"\\]|\\.)*"|'(?:[^'\\]|\\.)*'|\[redacted\]|[^\s&,;}\]\r\n]+)/gi, '$1[redacted]')
    .replace(/https?:\/\/[^\s"'<>]+/gi, '[url]');
  for (const value of new Set([url.pathname, (() => { try { return decodeURIComponent(url.pathname); } catch { return url.pathname; } })()])) {
    if (value.length > 1) sanitized = sanitized.split(value).join('[path]');
  }
  return new TextDecoder().decode(new TextEncoder().encode(sanitized).subarray(0, PREVIEW_LIMIT));
}

export async function executeHttp(config: RequestConfig, run: string, hosts: string[], own: string,
  relay?: { endpoint: string; token: string }): Promise<Result> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), httpTimeout(config));
  const write = writeRequestMethod(config.method);
  const writeRetry = effectiveRetryWrites(config);
  const allowed = (retryable: boolean) => retryable && (!write || writeRetry);
  let status: number | null = null;
  try {
    const url = new URL(config.url);
    const namedProxy = !!config.proxy && isNamedProxy(config.proxy);
    if (namedProxy && !relay) return failed('HTTP proxy relay is not configured', false);
    const relayProxy = namedProxy && relay ? { ...relay, name: config.proxy! } : undefined;
    const directProxy = config.proxy && !namedProxy ? parseDirectProxy(config.proxy, own) : undefined;
    const credentialFree = !config.headers.length && !config.query.length && !url.search &&
      config.auth.type === 'none' && config.body.type === 'none' && !config.proxy;
    for (const [key, val] of config.query) url.searchParams.append(key, val);
    const headers = new Headers(config.headers);
    if (config.auth.type === 'bearer') headers.set('authorization', 'Bearer ' + config.auth.token);
    if (config.auth.type === 'basic') headers.set('authorization', 'Basic ' +
      base64(new TextEncoder().encode(config.auth.username + ':' + config.auth.password)));
    if (config.idempotency) headers.set('idempotency-key', run);
    const types = { json: 'application/json', text: 'text/plain; charset=utf-8', form: 'application/x-www-form-urlencoded' };
    const body = config.body.type === 'none' ? undefined : config.body.type === 'form'
      ? new URLSearchParams(config.body.value).toString() : config.body.value;
    if (config.body.type !== 'none' && !headers.has('content-type')) headers.set('content-type', types[config.body.type]);
    const { response, redirected } = await approvedFetch(url, { method: config.method, headers, body, signal: controller.signal,
      ...(config.wake ? { cache: 'no-store' as const } : {}) },
      config.follow, hosts, own, relayProxy, directProxy ? (u, i) => directProxyFetch(u, i, directProxy) : undefined);
    status = response.status;
    const accepted = statusRanges(config.expected).some(([low, high]) => status! >= low && status! <= high);
    let error: string | null = accepted ? null : 'Unexpected HTTP status';
    const previewEnabled = config.preview && credentialFree && !redirected;
    const marker = config.wake?.readyText;
    const needsBody = accepted && (!!marker || config.assertions.length > 0);
    const drain = accepted && config.waitForBody === true;
    let preview: string | null = null;
    if (needsBody || previewEnabled || drain) {
      // A diagnostic preview is best effort once the HTTP status is known.
      const limit = needsBody ? 64 * 1024 : previewEnabled ? PREVIEW_READ_LIMIT : 0;
      const body = await boundedBody(response, limit, { drain, signal: controller.signal }).catch(error => {
        if (needsBody || drain) throw error;
        return null;
      });
      if (body && !error && marker && assertions(body.text, [{ type: 'contains', text: marker }])) {
        error = body.truncated ? 'Ready text not found within the first 64 KiB' : 'Ready text not found in the response';
      }
      if (body && !error && config.assertions.length) {
        const rule = body.truncated ? null : assertions(body.text, config.assertions);
        if (body.truncated) error = 'Response exceeded the assertion size limit';
        else if (rule) error = 'Response assertion ' + rule + ' failed';
      }
      if (body && previewEnabled) preview = redactPreview(body.text, url, config);
    } else await response.body?.cancel().catch(() => {});
    let retryable = false;
    if (error) {
      if (config.wake) {
        // Readiness probes are GET requests; retry cold-start responses and transient statuses.
        retryable = status !== null && (response.ok || transientStatus(status));
      } else if (status === null) {
        retryable = true;
      } else if (accepted) {
        // Failed assertions are deterministic for ordinary requests.
        retryable = false;
      } else {
        retryable = transientStatus(status);
      }
      retryable = allowed(retryable);
    }
    return { status, error, preview, outcome: error ? 'failure' : 'success', retryable,
      retryAfter: retryable ? retryAfterMs(response) : null };
  } catch (error) {
    const blocked = error instanceof DestinationError;
    const retryable = allowed(!blocked);
    return { ...failed(blocked || error instanceof DnsUnavailable ? error.message :
      controller.signal.aborted ? (status !== null && config.waitForBody ? 'Response body timed out' : 'Request timed out') : 'HTTP request failed', retryable),
      status };
  } finally { clearTimeout(timer); }
}

export async function notify(config: Notification, message: string, hosts: string[], own: string,
    context?: WebhookEventPayload) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 10000);
  try {
    const url = config.type === 'telegram' ? 'https://api.telegram.org/bot' + config.token + '/sendMessage' : config.url!;
    const payload = config.type === 'telegram' ? {
      chat_id: config.chat, text: message, message_thread_id: config.topicId ?? undefined,
    } :
      config.type === 'discord' ? { content: message, allowed_mentions: { parse: [] } } :
        { message, ...(context ?? {}) };
    const { response } = await approvedFetch(url, { method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify(payload), signal: controller.signal }, false, hosts, own);
    await response.body?.cancel().catch(() => {});
    return { error: response.ok ? null : 'Notification returned HTTP ' + response.status };
  } catch (error) {
    if (controller.signal.aborted) return { error: 'Notification timed out' };
    if (error instanceof DestinationError || error instanceof DnsUnavailable) return { error: error.message };
    return { error: 'Notification could not be delivered' };
  } finally { clearTimeout(timer); }
}
