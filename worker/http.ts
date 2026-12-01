import type { Notification, RequestConfig } from '../src/model';
import { assertions } from './engine';
import { approvedFetch, boundedBody, DestinationError, DnsUnavailable } from './outbound';
import { statusRanges } from './validation';
import { base64 } from './crypto';

export interface Result {
  status: number | null;
  outcome: 'success' | 'failure' | 'interrupted' | 'cancelled';
  error: string | null;
  preview: string | null;
  retryable: boolean;
}
export function failed(error: string, retryable: boolean, outcome: Result['outcome'] = 'failure'): Result {
  return { status: null, outcome, error, preview: null, retryable };
}

export async function executeHttp(config: RequestConfig, run: string, hosts: string[], own: string,
  relay?: { endpoint: string; token: string }): Promise<Result> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), config.timeout);
  let status: number | null = null;
  try {
    const url = new URL(config.url);
    if (config.proxy && !relay) return failed('HTTP proxy relay is not configured', false);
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
      config.follow, hosts, own, config.proxy && relay ? { ...relay, name: config.proxy } : undefined);
    status = response.status;
    let error: string | null = statusRanges(config.expected).some(([low, high]) => status! >= low && status! <= high)
      ? null : 'Unexpected HTTP status';
    const previewEnabled = config.preview && credentialFree && !redirected;
    const marker = config.wake?.readyText;
    let preview: string | null = null;
    if (marker || config.assertions.length || previewEnabled) {
      const body = await boundedBody(response, marker || config.assertions.length ? 64 * 1024 : 3900);
      if (!error && marker && assertions(body.text, [{ type: 'contains', text: marker }])) {
        error = body.truncated ? 'Ready text not found within the first 64 KiB' : 'Ready text not found in the response';
      }
      if (!error && config.assertions.length) {
        const rule = body.truncated ? null : assertions(body.text, config.assertions);
        if (body.truncated) error = 'Response exceeded the assertion size limit';
        else if (rule) error = 'Response assertion ' + rule + ' failed';
      }
      if (previewEnabled) preview = redactPreview(body.text, url);
    } else await response.body?.cancel().catch(() => {});
    const retryable = !!error && (!config.wake || response.ok || status >= 500 || [408, 425, 429].includes(status));
    return { status, error, preview, outcome: error ? 'failure' : 'success', retryable };
  } catch (error) {
    const blocked = error instanceof DestinationError;
    return { ...failed(blocked || error instanceof DnsUnavailable ? error.message :
      controller.signal.aborted ? 'Request timed out' : 'HTTP request failed', !blocked),
      status };
  } finally { clearTimeout(timer); }
}
function redactPreview(body: string, url: URL) {
  const sanitized = body
    .replace(/(api[-_ ]?key|authorization|access[-_ ]?token|password|secret|cookie|token)["']?\s*[:=]\s*(?:"[^"\r\n]*"|'[^'\r\n]*'|[^\r\n,}\s]+)/gi, '$1=[redacted]')
    .replace(/\b(?:Basic|Bearer)\s+[A-Za-z0-9._~+/=-]+/gi, '[redacted]')
    .replace(/https?:\/\/[^\s"'<>]+/gi, '[url]');
  const path = url.pathname.length > 1 ? sanitized.split(url.pathname).join('[path]') : sanitized;
  return new TextDecoder().decode(new TextEncoder().encode(path).subarray(0, 4000));
}

export async function notify(config: Notification, message: string, hosts: string[], own: string) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 10000);
  try {
    const url = config.type === 'telegram' ? 'https://api.telegram.org/bot' + config.token + '/sendMessage' : config.url!;
    const payload = config.type === 'telegram' ? {
      chat_id: config.chat, text: message, message_thread_id: config.topicId ?? undefined,
    } :
      config.type === 'discord' ? { content: message, allowed_mentions: { parse: [] } } : { message };
    const { response } = await approvedFetch(url, { method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify(payload), signal: controller.signal }, false, hosts, own);
    await response.body?.cancel().catch(() => {});
    return { error: response.ok ? null : 'Notification returned HTTP ' + response.status };
  } catch {
    return { error: 'Notification could not be delivered' };
  } finally { clearTimeout(timer); }
}
