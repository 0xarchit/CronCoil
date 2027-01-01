import { acceptsBody, defaultRequest, defaultSettings, effectiveRetryWrites, maxScheduleIntervalMinutes, methods, requestBodyLimit, requestRetryCountBounds, requestRetryDelayBounds, requestTimeoutBounds, wakeDefaults, type Assertion, type JobInput, type JobMonitorSettings, type NotificationPolicy, type RequestConfig, type Schedule, type Settings } from '../src/model';
import { meetsMinimumInterval } from './cadence';
import { MAX_ALLOWLIST_HOSTS } from './limits';
import { scheduleInfo } from './engine';
import { headerPolicyError, MAX_CONFIG_HEADERS } from './headers';
import { destination, hostname } from './outbound';
import { isNamedProxy, parseDirectProxy } from './proxy-config';

// Cron schedules use nominal local-calendar cadence; interval/random use elapsed time (worker/cadence.ts).
export { meetsMinimumInterval };
export class ApiError extends Error {
  constructor(public status: number, public code: string, message: string) { super(message); }
}
export function invalid(message: string): never { throw new ApiError(400, 'validation', message); }
export function object(input: unknown): Record<string, unknown> {
  if (!input || typeof input !== 'object' || Array.isArray(input)) invalid('Expected an object');
  return input as Record<string, unknown>;
}
export function string(value: unknown, label: string, max = 256, min = 0): string {
  if (typeof value !== 'string' || value.length > max || value.length < min) invalid(label + ' is invalid');
  return value;
}
export function integer(value: unknown, label: string, min: number, max: number): number {
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < min || value > max) {
    invalid(label + ' must be between ' + min + ' and ' + max);
  }
  return value;
}
function choice<T extends string>(value: unknown, options: readonly T[], label: string): T {
  if (!options.includes(value as T)) invalid(label + ' is invalid');
  return value as T;
}
function list(value: unknown, max: number): unknown[] {
  if (!Array.isArray(value) || value.length > max) invalid('Invalid list or too many entries');
  return value;
}
function date(value: unknown) {
  return value == null ? null : integer(value, 'Date', 0, 4102444800000);
}
export function readSchedule(value: unknown, now: number, min = 1, old?: Schedule): Schedule {
  const input = object(value);
  const kind = object(input.kind);
  const type = choice(kind.type, ['interval', 'random', 'cron', 'once'], 'Schedule type');
  const start = date(input.start);
  const timezone = string(input.timezone, 'Timezone', 64, 1);
  if (!/^[A-Za-z]/.test(timezone)) invalid('Use a named timezone');
  try { new Intl.DateTimeFormat('en', { timeZone: timezone }); }
  catch { invalid('Invalid timezone'); }
  const requestedAnchor = type === 'interval' && Number.isSafeInteger(kind.anchor) &&
    (kind.anchor as number) > 0 && (kind.anchor as number) < 4102444800000 ? kind.anchor as number : undefined;
  const schedule: Schedule = {
    kind: type === 'interval' ? {
      type, minutes: integer(kind.minutes, 'Interval in minutes', min, maxScheduleIntervalMinutes),
      anchor: start ?? (old?.kind.type === 'interval' && old.kind.minutes === kind.minutes && old.start === start
        ? old.kind.anchor : requestedAnchor ?? now + Number(kind.minutes) * 60000),
    } : type === 'random' ? {
      type, minMinutes: integer(kind.minMinutes, 'Minimum delay (minutes)', min, maxScheduleIntervalMinutes),
      maxMinutes: integer(kind.maxMinutes, 'Maximum delay (minutes)', Number(kind.minMinutes), maxScheduleIntervalMinutes),
    } : type === 'cron' ? { type, expression: string(kind.expression, 'Cron', 120, 1).trim() }
      : { type, at: date(kind.at) ?? invalid('Set the one-time execution date') },
    timezone, start, end: date(input.end),
  };
  try { scheduleInfo(schedule, now, 5); }
  catch (error) { invalid(error instanceof Error ? error.message : 'Invalid schedule'); }
  if (type === 'cron' && min > 1 && !meetsMinimumInterval(schedule, min, now)) {
    invalid(`Cron schedule runs more often than the ${min}-minute installation minimum`);
  }
  return schedule;
}

export function statusRanges(value: string): [number, number][] {
  return value.split(',').map(part => {
    const match = /^([1-5]\d\d)(?:-([1-5]\d\d))?$/.exec(part.trim());
    if (!match || Number(match[1]) > Number(match[2] ?? match[1])) invalid('Use statuses like 200, 204, 300-399');
    return [Number(match[1]), Number(match[2] ?? match[1])];
  });
}

export function readRequest(input: unknown, current: RequestConfig | undefined, hosts: string[], own: string): RequestConfig {
  const fields = object(input);
  if ('confirmDestinationChange' in fields && typeof fields.confirmDestinationChange !== 'boolean') {
    invalid('Invalid destination confirmation');
  }
  const merged = { ...defaultRequest, ...current, ...fields };
  const url = string(merged.url, 'Request URL', 2048, 1);
  try { destination(url, hosts, own); } catch { invalid('Use an approved public HTTPS host on port 443'); }
  // Hidden saved request material stays with the destination it was configured for.
  let destinationChanged = false;
  if (current?.url) {
    try { destinationChanged = new URL(url).origin !== new URL(current.url).origin; }
    catch { destinationChanged = true; }
  }
  const carry = !destinationChanged || fields.confirmDestinationChange === true;
  const wakeInput = 'wake' in fields ? fields.wake : carry ? current?.wake : null;
  let wake: RequestConfig['wake'] = null;
  if (wakeInput != null) {
    const check = object(wakeInput);
    const marker = 'readyText' in check ? check.readyText : carry ? current?.wake?.readyText : undefined;
    const readyText = marker === null ? null : string(marker, 'Ready text', 1024, 1).trim();
    if (readyText === '') invalid('Enter the text that signals readiness');
    wake = { readyText };
  }
  const value = { ...defaultRequest, ...current, ...(wake && !current?.wake ? wakeDefaults : {}), ...fields, wake };
  if (!carry) {
    if (!('headers' in fields)) value.headers = [];
    if (!('query' in fields)) value.query = [];
    if (!('body' in fields)) value.body = { ...defaultRequest.body };
    if (!('auth' in fields)) value.auth = { ...defaultRequest.auth };
    if (!('assertions' in fields)) value.assertions = [];
    // Proxy routing belongs to the destination too; an explicitly provided proxy still wins.
    if (!('proxy' in fields)) value.proxy = null;
  }
  const rawProxy = value.proxy == null ? null : string(value.proxy, 'HTTP proxy', 512, 1);
  let proxy: string | null = null;
  if (rawProxy !== null) {
    if (isNamedProxy(rawProxy)) proxy = rawProxy;
    else {
      try { proxy = parseDirectProxy(rawProxy, own).url.href; }
      catch (error) { invalid(error instanceof Error ? error.message : 'Invalid HTTP proxy'); }
    }
  }
  const headers = list(value.headers, MAX_CONFIG_HEADERS).map(item => {
    const [rawKey, rawValue] = list(item, 2);
    const key = string(rawKey, 'Header name', 100, 1);
    const val = string(rawValue, 'Header value', 2048);
    const error = headerPolicyError(key, val, true);
    if (error) invalid(error);
    return [key, val] as [string, string];
  });
  const query = list(value.query, 24).map(item => {
    const [key, val] = list(item, 2);
    return [string(key, 'Query name', 256, 1), string(val, 'Query value', 2048)] as [string, string];
  });
  const method = choice(value.method, methods, 'HTTP method');
  if (wake && method !== 'GET') invalid('Wake & Verify uses GET');
  if ('retryWrites' in fields && typeof fields.retryWrites !== 'boolean') {
    invalid('Retry write requests must be true or false');
  }
  const retryWrites = typeof fields.retryWrites === 'boolean' ? fields.retryWrites :
    current ? effectiveRetryWrites(current) : false;
  const bodyInput = object(value.body);
  const body = { type: choice(bodyInput.type, ['none', 'json', 'text', 'form'], 'Body type'),
    value: string(bodyInput.value, 'Body', requestBodyLimit) };
  if (body.type !== 'none' && !acceptsBody(method)) invalid('GET and HEAD cannot have a body');
  if (body.type === 'json') {
    try { JSON.parse(body.value); } catch { invalid('Request body contains invalid JSON'); }
  }
  const authInput = object(value.auth);
  const authType = choice(authInput.type, ['none', 'basic', 'bearer'], 'Authentication');
  const auth = { type: authType, token: '', username: '', password: '' };
  if (auth.type === 'bearer') {
    auth.token = string(authInput.token, 'Bearer token', 2048, 1);
    if (!/^[\x21-\x7e]+$/.test(auth.token)) invalid('Invalid Bearer token');
  }
  if (auth.type === 'basic') {
    auth.username = string(authInput.username, 'Username', 128, 1);
    auth.password = string(authInput.password, 'Password', 2048);
    if (/[:\x00-\x1f\x7f]/.test(auth.username)) invalid('Invalid Basic authentication username');
  }
  const expected = wake ? defaultRequest.expected : string(value.expected, 'Expected statuses', 80, 1);
  statusRanges(expected);
  const rules = list(wake ? [] : value.assertions, 12).map((item): Assertion => {
    const rule = object(item);
    const type = choice(rule.type, ['contains', 'exists', 'equals'], 'Assertion');
    if (type === 'contains') return { type, text: string(rule.text, 'Expected text', 1024, 1) };
    const pointer = string(rule.pointer, 'JSON pointer', 256);
    if (!/^(?:\/(?:[^~]|~[01])*)?$/.test(pointer)) invalid('Invalid JSON Pointer');
    if (type === 'exists') return { type, pointer };
    if (!('value' in rule) || JSON.stringify(rule.value).length > 4096) invalid('Invalid JSON assertion value');
    return { type, pointer, value: rule.value };
  });
  // Flags are strict on input; carried legacy values are coerced to booleans.
  const flag = (name: 'follow' | 'waitForBody' | 'exponential' | 'idempotency' | 'preview', label: string) => {
    if (name in fields) {
      if (typeof fields[name] !== 'boolean') invalid(label + ' must be true or false');
      return fields[name] as boolean;
    }
    return value[name] === true;
  };
  return { method, url, headers, query, body, auth, expected, assertions: rules, wake, ...(proxy ? { proxy } : {}),
    timeout: integer(value.timeout, 'Timeout in milliseconds', requestTimeoutBounds.min, requestTimeoutBounds.max),
    follow: flag('follow', 'Follow redirects'), ...(flag('waitForBody', 'Wait for complete response') ? { waitForBody: true } : {}),
    retries: integer(value.retries, 'Retry count', requestRetryCountBounds.min, requestRetryCountBounds.max),
    delay: integer(value.delay, 'Retry delay', requestRetryDelayBounds.min, requestRetryDelayBounds.max), exponential: flag('exponential', 'Exponential retry'),
    idempotency: flag('idempotency', 'Idempotency key'), preview: flag('preview', 'Preview response'), retryWrites };
}
export function readNotificationPolicy(input: Record<string, unknown>, defaultEvents: NotificationPolicy['events'] = []): NotificationPolicy {
  return {
    notificationIds: [...new Set(list(input.notificationIds ?? [], 8).map(id => string(id, 'Notification ID', 36)))],
    events: [...new Set(list(input.events ?? defaultEvents, 3).map(event => choice(event, ['failure', 'repeated', 'recovery'] as const, 'Event')))],
    threshold: integer(input.threshold ?? 3, 'Failure threshold', 2, 50),
  };
}
export function readMonitorPolicy(value: unknown): JobMonitorSettings | undefined {
  if (value === undefined) return undefined;
  const input = object(value);
  if (typeof input.enabled !== 'boolean') invalid('Select a valid monitoring setting');
  return {
    enabled: input.enabled,
    failureThreshold: integer(input.failureThreshold ?? 2, 'Monitor failure threshold', 1, 50),
    recoveryThreshold: integer(input.recoveryThreshold ?? 1, 'Monitor recovery threshold', 1, 50),
  };
}
export function readJob(input: Record<string, unknown>, settings: Settings, now: number, old?: Schedule): Omit<JobInput, 'request'> {
  const policy = readNotificationPolicy(input, ['failure']);
  if ('enabled' in input && typeof input.enabled !== 'boolean') invalid('Select a valid enabled value');
  const monitor = readMonitorPolicy(input.monitor);
  return {
    name: string(input.name, 'Name', 100, 1).trim() || invalid('Enter a job name'),
    description: string(input.description ?? '', 'Description', 1000),
    tags: [...new Set(list(input.tags ?? [], 10).map(tag => string(tag, 'Tag', 32).trim()).filter(Boolean))],
    enabled: input.enabled !== false,
    schedule: readSchedule(input.schedule, now, settings.minInterval, old),
    missed: choice(input.missed ?? 'skip', ['skip', 'latest'], 'Missed-run policy'),
    ...(monitor ? { monitor } : {}),
    ...policy,
    notificationMode: choice(input.notificationMode ?? (policy.notificationIds.length ? 'custom' : 'default'),
      ['default', 'custom', 'off'], 'Notification mode'),
  };
}
export function readHostname(input: unknown) {
  try { return hostname(string(input, 'Hostname', 253, 1)); }
  catch { invalid('Enter an exact public hostname'); }
}

export function readSettings(
  input: unknown,
  saveWriteMode = defaultSettings.saveWriteMode,
  notifyErrorLogs = defaultSettings.notifyErrorLogs,
): Settings {
  const v = object(input);
  const timezone = string(v.timezone, 'Default timezone', 64, 1);
  readSchedule({ timezone, kind: { type: 'interval', minutes: 1 } }, Date.now());
  if ('saveWriteMode' in v) {
    if (typeof v.saveWriteMode !== 'boolean') invalid('Select a valid Save Write Mode setting');
    saveWriteMode = v.saveWriteMode;
  }
  if ('notifyErrorLogs' in v) {
    if (typeof v.notifyErrorLogs !== 'boolean') invalid('Select a valid notification error logs setting');
    notifyErrorLogs = v.notifyErrorLogs;
  }
  return { timezone, allowlist: [...new Set(list(v.allowlist, MAX_ALLOWLIST_HOSTS).map(readHostname))], retention: integer(v.retention, 'Retention days', 1, 30),
    maxJobs: integer(v.maxJobs, 'Maximum jobs', 1, 100), concurrency: integer(v.concurrency, 'Concurrency', 1, 5),
    dailyAttempts: integer(v.dailyAttempts, 'Daily attempt cap', 1, 5000),
    minInterval: integer(v.minInterval, 'Minimum interval', 1, 1440), saveWriteMode, notifyErrorLogs };
}
