import { Cron } from 'croner';
import cronstrue from 'cronstrue';
import { defaultRequest, requestRetryDelayBounds, requestTimingInRange, type Assertion, type Schedule } from '../src/model.ts';

const MINUTE = 60_000;
const MAX_DATE = Date.UTC(2100, 0, 1);
const MAX_INTERVAL = 525_600;
const MONTHS = /^(?:JAN|FEB|MAR|APR|MAY|JUN|JUL|AUG|SEP|OCT|NOV|DEC)$/;
const WEEKDAYS = /^(?:SUN|MON|TUE|WED|THU|FRI|SAT)$/;
const MAX_STEPS = [60, 24, 31, 12, 7];

/** Normalizes and validates a five-field expression. Also shared with the cadence check. */
export function cronPattern(expression: string) {
  const fields = expression.trim().toUpperCase().split(/\s+/);
  if (expression.length > 120 || fields.length !== 5 || !fields.every((field, i) =>
    /^[0-9*,/-]+$/.test(field.replace(/[A-Z]+/g, name =>
      (i === 3 && MONTHS.test(name)) || (i === 4 && WEEKDAYS.test(name)) ? '1' : name)))) {
    throw new Error('Enter a standard five-field cron expression');
  }
  return fields.map((field, i) => field.replace(/\/(\d+)(?=,|$)/g, (_, digits: string) => {
    const step = Number(digits);
    if (step === 0 || step > 65535) throw new Error('Invalid cron expression');
    // A step wider than a field can only select the first value in its range.
    return '/' + Math.min(step, MAX_STEPS[i]);
  })).join(' ');
}

function onceDescription(at: number, timezone: string) {
  const values = Object.fromEntries(new Intl.DateTimeFormat('en-GB', {
    timeZone: timezone, year: 'numeric', month: '2-digit', day: '2-digit',
    hour: '2-digit', minute: '2-digit', hourCycle: 'h23', timeZoneName: 'short',
  }).formatToParts(at).map(({ type, value }) => [type, value]));
  return `Once on ${values.year}-${values.month}-${values.day} at ${values.hour}:${values.minute} ${values.timeZoneName}`;
}

function calculate(schedule: Schedule, after: number, count: number, latestAt?: number, randomDraw?: number, describe = true) {
  const { kind, timezone } = schedule;
  const start = schedule.start ?? 0;
  const end = schedule.end ?? MAX_DATE;
  if (start < 0 || end > MAX_DATE || start >= end || after < -1 || after > MAX_DATE) {
    throw new Error('Invalid schedule dates');
  }
  const floor = Math.max(after, start - 1);
  const limit = latestAt === undefined ? -1 : Math.min(latestAt, end - 1);
  const maxRuns = Math.min(count, 5);
  const next: number[] = [];
  let latest: number | null = null;
  let description = '';

  switch (kind.type) {
    case 'interval': {
      const { minutes, anchor } = kind;
      if (minutes < 1 || minutes > MAX_INTERVAL || anchor < 0 || anchor >= MAX_DATE) {
        throw new Error('Invalid interval or anchor');
      }
      const step = minutes * MINUTE;
      const first = anchor + Math.max(0, Math.floor((floor - anchor) / step) + 1) * step;
      for (let i = 0; i < maxRuns && first + i * step < end; i++) next.push(first + i * step);
      if (limit >= anchor) latest = anchor + Math.floor((limit - anchor) / step) * step;
      const [value, unit] = minutes % 1440 === 0 ? [minutes / 1440, 'day']
        : minutes % 60 === 0 ? [minutes / 60, 'hour'] : [minutes, 'minute'];
      description = `Every ${value} ${unit}${value === 1 ? '' : 's'}`;
      break;
    }
    case 'random': {
      const { minMinutes, maxMinutes } = kind;
      if (minMinutes < 1 || maxMinutes < minMinutes || maxMinutes > MAX_INTERVAL) {
        throw new Error('Invalid random interval range');
      }
      if (randomDraw !== undefined && maxRuns > 0) {
        if (!(randomDraw >= 0 && randomDraw < 1)) throw new Error('Invalid random draw');
        const base = Math.max(after, start);
        const last = Math.min(maxMinutes, Math.floor((end - 1 - base) / MINUTE));
        if (last >= minMinutes) {
          const picked = minMinutes + Math.floor(randomDraw * (last - minMinutes + 1));
          next.push(base + picked * MINUTE);
        }
      }
      description = `Every ${minMinutes}–${maxMinutes} minutes (random)`;
      break;
    }
    case 'once':
      if (kind.at < start || kind.at >= end) throw new Error('One-time run must be inside its schedule bounds');
      if (kind.at > floor && maxRuns > 0) next.push(kind.at);
      if (kind.at <= limit) latest = kind.at;
      if (describe) description = onceDescription(kind.at, timezone);
      break;
    case 'cron': {
      const pattern = cronPattern(kind.expression);
      let cron: Cron;
      try {
        // Without a callback Croner only calculates dates. Durable Object alarms trigger the jobs.
        cron = new Cron(pattern, { mode: '5-part', timezone, domAndDow: false, fixedTimeRule: 'single-value' });
      } catch {
        throw new Error('Invalid cron expression');
      }
      let cursor = floor;
      for (let i = 0; i < maxRuns && cursor < end - 1; i++) {
        const timestamp = cron.nextRun(new Date(cursor))?.getTime();
        if (timestamp === undefined || timestamp <= cursor || timestamp >= end) break;
        next.push(timestamp);
        cursor = timestamp;
      }
      if (limit >= start && limit > after) {
        // Search backwards from one second after the last eligible minute to include that minute.
        const reference = Math.floor(limit / MINUTE) * MINUTE + 1000;
        latest = cron.previousRuns(1, new Date(reference))[0]?.getTime() ?? null;
      }
      if (describe) {
        try { description = `${cronstrue.toString(pattern)} (${timezone})`; }
        catch { description = `${kind.expression} (${timezone})`; }
      }
      break;
    }
  }
  return { next, latest: latest !== null && latest >= start && latest > after && latest <= limit ? latest : null, description };
}

export function scheduleInfo(schedule: Schedule, after: number, count = 1, latestAt?: number, randomDraw?: number) {
  return calculate(schedule, after, count, latestAt, randomDraw);
}

export function nextSchedule(schedule: Schedule, after: number) {
  const draw = schedule.kind.type === 'random' ? Math.random() : undefined;
  return calculate(schedule, after, 1, undefined, draw, false).next[0] ?? null;
}

function jsonPointer(value: unknown, pointer: string): unknown {
  if (pointer === '') return value;
  if (!pointer.startsWith('/')) return undefined;
  for (const segment of pointer.slice(1).split('/')) {
    const key = segment.replaceAll('~1', '/').replaceAll('~0', '~');
    if (value === null || typeof value !== 'object' || !Object.hasOwn(value, key) ||
      (Array.isArray(value) && !/^(0|[1-9]\d*)$/.test(key))) return undefined;
    value = (value as Record<string, unknown>)[key];
  }
  return value;
}

function equalJson(actual: unknown, expected: unknown): boolean {
  // An explicit stack also bounds call stack use for deeply nested HTTP responses.
  const pending: [unknown, unknown][] = [[actual, expected]];
  while (pending.length) {
    const [left, right] = pending.pop()!;
    if (left === right) continue;
    if (left === null || right === null || typeof left !== 'object' || typeof right !== 'object' ||
      Array.isArray(left) !== Array.isArray(right)) return false;
    const a = left as Record<string, unknown>;
    const b = right as Record<string, unknown>;
    const keys = Object.keys(b);
    if (Object.keys(a).length !== keys.length) return false;
    for (const key of keys) {
      if (!Object.hasOwn(a, key)) return false;
      pending.push([a[key], b[key]]);
    }
  }
  return true;
}

export function assertions(body: string, rules: Assertion[]) {
  let parsed: unknown;
  let parsedBody = false;
  for (const [index, rule] of rules.entries()) {
    if (rule.type === 'contains') {
      if (!body.includes(rule.text)) return index + 1;
      continue;
    }
    if (!parsedBody) {
      try { parsed = JSON.parse(body); } catch { return index + 1; }
      parsedBody = true;
    }
    const actual = jsonPointer(parsed, rule.pointer);
    if (actual === undefined || (rule.type === 'equals' && !equalJson(actual, rule.value))) return index + 1;
  }
  return null;
}

export function backoff(delay: number, attempt: number, exponential: boolean) {
  const factor = exponential ? 2 ** Math.min(10, Math.max(0, attempt - 1)) : 1;
  const base = requestTimingInRange(delay, requestRetryDelayBounds) ? delay : defaultRequest.delay;
  return Math.min(requestRetryDelayBounds.max, base * factor);
}

/**
 * Delay before a job run is retried. A server-provided Retry-After wins over the configured
 * backoff, both stay under the one-hour cap, and upward-only jitter de-synchronizes jobs
 * without ever retrying earlier than the server asked (R16).
 */
export function retryDelay(delay: number, attempt: number, exponential: boolean,
    retryAfter?: number | null, random: () => number = Math.random) {
  const base = typeof retryAfter === 'number' && Number.isFinite(retryAfter) && retryAfter >= 0
    ? Math.min(retryAfter, requestRetryDelayBounds.max) : backoff(delay, attempt, exponential);
  return Math.min(requestRetryDelayBounds.max, Math.round(base * (1 + random() * 0.1)));
}
