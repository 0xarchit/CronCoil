import { requestTimeoutBounds } from './model.ts';

let csrf = '';
export function setCsrf(value: string) { csrf = value; }
let sessionExpired: ((reason?: string) => void) | undefined;
export function onSessionExpired(handler?: (reason?: string) => void) { sessionExpired = handler; }
export class ApiFailure extends Error {
  status: number;
  code?: string;
  csrfRefreshed: boolean;
  constructor(status: number, message: string, code?: string, csrfRefreshed = false) {
    super(message);
    this.status = status;
    this.code = code;
    this.csrfRefreshed = csrfRefreshed;
  }
}
/** A stalled API call must never leave the dashboard loading forever (L24). */
export const requestTimeoutMs = 30_000;
export const timeoutMessage = 'CronCoil did not respond in time. Check your connection and try again.';
function withTimeout(signal?: AbortSignal, milliseconds = requestTimeoutMs) {
  const timeout = AbortSignal.timeout(milliseconds);
  return { signal: signal ? AbortSignal.any([signal, timeout]) : timeout, timedOut: () => timeout.aborted && !signal?.aborted };
}
let csrfRefresh: Promise<void> | undefined;
async function refreshCsrf() {
  const control = withTimeout();
  let response: Response;
  try { response = await fetch('/api/v1/session', { credentials: 'same-origin', signal: control.signal }); }
  catch {
    if (control.timedOut()) throw new ApiFailure(504, 'Could not refresh your session in time. Try saving again.', 'timeout');
    throw new ApiFailure(503, 'Could not refresh your session. Try saving again.');
  }
  if (response.status === 401) {
    const reason = 'Your session expired. Sign in again to continue.';
    sessionExpired?.(reason);
    throw new ApiFailure(401, reason, 'session');
  }
  const value = await response.json().catch(() => ({})) as { csrf?: string };
  if (!response.ok || typeof value.csrf !== 'string') {
    throw new ApiFailure(response.status || 503, 'Could not refresh your session. Try saving again.');
  }
  csrf = value.csrf;
}
export async function api<T>(path: string, method = 'GET', input?: unknown, signal?: AbortSignal): Promise<T> {
  const requestCsrf = csrf;
  // Allow the Worker to reach the upstream deadline and return its diagnostics.
  const jobTest = method === 'POST' && /^jobs(?:\/[^/]+)?\/test$/.test(path);
  const control = withTimeout(signal, jobTest ? requestTimeoutBounds.max + 5_000 : requestTimeoutMs);
  let response: Response;
  try {
    response = await fetch('/api/v1/' + path, { method, credentials: 'same-origin',
      headers: { ...(requestCsrf ? { 'x-csrf-token': requestCsrf } : {}), ...(input !== undefined ? { 'content-type': 'application/json' } : {}) },
      body: input === undefined ? undefined : JSON.stringify(input), signal: control.signal });
  } catch (error) {
    if (control.timedOut()) throw new ApiFailure(504, timeoutMessage, 'timeout');
    throw error;
  }
  const value = await response.json().catch(() => ({})) as { message?: string; code?: string };
  if (response.status === 401 && path !== 'login' && !signal?.aborted && requestCsrf === csrf) {
    sessionExpired?.('Your session expired. Sign in again to continue.');
  }
  if (response.status === 403 && value.code === 'csrf' && !signal?.aborted) {
    // Refresh the CSRF token for a session replaced by another tab without replaying the write (D08).
    if (requestCsrf === csrf) {
      csrfRefresh ??= refreshCsrf().finally(() => { csrfRefresh = undefined; });
      try { await csrfRefresh; }
      catch (error) { if (error instanceof ApiFailure && error.status === 401) throw error; }
    }
    const refreshed = csrf !== requestCsrf;
    throw new ApiFailure(403, refreshed
      ? 'Your session changed in another tab, so this change was not saved. Review the form and save again.'
      : 'Your session changed. Review the form and try again.', 'csrf', refreshed);
  }
  if (!response.ok) throw new ApiFailure(response.status, value.message ?? 'CronCoil is temporarily unavailable', value.code);
  return value as T;
}
export function message(error: unknown) { return error instanceof Error ? error.message : 'Something went wrong'; }
const validZones = new Map<string, string>();
/** Intl throws for an unknown persisted zone; render in UTC instead of breaking the page (L33). */
function safeZone(timezone: string) {
  const cached = validZones.get(timezone);
  if (cached) return cached;
  let zone = 'UTC';
  try { new Intl.DateTimeFormat('en', { timeZone: timezone }); zone = timezone; } catch { /* Fall back to UTC. */ }
  validZones.set(timezone, zone);
  return zone;
}
const displayDates = new Map<string, Intl.DateTimeFormat>();
export function when(value: number | null | undefined, timezone: string) {
  if (value == null) return '—';
  const zone = safeZone(timezone);
  let formatter = displayDates.get(zone);
  if (!formatter) {
    formatter = new Intl.DateTimeFormat('en-IN', { timeZone: zone, day: 'numeric', month: 'short',
      hour: '2-digit', minute: '2-digit', timeZoneName: 'short', hourCycle: 'h23' });
    displayDates.set(zone, formatter);
  }
  return formatter.format(value);
}
export function localTime(value: number | null, timezone: string) {
  if (value == null) return '';
  const parts = new Intl.DateTimeFormat('en-CA', { timeZone: safeZone(timezone), year: 'numeric', month: '2-digit',
    day: '2-digit', hour: '2-digit', minute: '2-digit', second: '2-digit', hourCycle: 'h23' }).formatToParts(value);
  const field = (type: Intl.DateTimeFormatPartTypes) => parts.find(part => part.type === type)!.value;
  return field('year') + '-' + field('month') + '-' + field('day') + 'T' + field('hour') + ':' + field('minute') + ':' + field('second');
}
export function parseLocal(value: string, timezone: string): number | null {
  if (!value) return null;
  const local = value.length === 16 ? value + ':00' : value;
  const target = Date.parse(local + 'Z');
  if (!Number.isFinite(target)) throw new Error('Enter a valid date and time');
  // Sample offsets either side of a possible DST transition, then verify candidates.
  const matches = new Set<number>();
  for (const shift of [-86400000, 0, 86400000]) {
    const sample = target + shift;
    const offset = Date.parse(localTime(sample, timezone) + 'Z') - sample;
    if (Date.parse(localTime(target - offset, timezone) + 'Z') === target) matches.add(target - offset);
  }
  if (!matches.size) throw new Error('This local time does not exist in ' + timezone);
  return Math.min(...matches);
}
