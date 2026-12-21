import { Cron } from 'croner';
import type { Schedule } from '../src/model';

const MINUTE_MS = 60_000;
const MAX_DATE = Date.UTC(2100, 0, 1);
// Probe one millisecond before the epoch so an expression matching the epoch itself is included.
const EPOCH = Date.UTC(2000, 0, 1) - 1;
const PROBES = 200;
const CACHE_LIMIT = 64;
const MONTHS = /^(?:JAN|FEB|MAR|APR|MAY|JUN|JUL|AUG|SEP|OCT|NOV|DEC)$/;
const WEEKDAYS = /^(?:SUN|MON|TUE|WED|THU|FRI|SAT)$/;
const MAX_STEPS = [60, 24, 31, 12, 7];
const CRON_OPTIONS = { mode: '5-part', timezone: 'UTC', domAndDow: false, fixedTimeRule: 'single-value' } as const;

/** Bounded, expression-keyed and intentionally never persisted: it only saves recomputation per isolate. */
const cadenceCache = new Map<string, number>();

export const CADENCE_CACHE_LIMIT = CACHE_LIMIT;

/**
 * Normalizes a five-field expression exactly like `cronPattern` in worker/engine.ts.
 * It is duplicated here so this module imports croner only and stays directly importable from Node tests.
 */
function cronPattern(expression: string): string {
  const fields = expression.trim().toUpperCase().split(/\s+/);
  if (expression.length > 120 || fields.length !== 5 || !fields.every((field, i) =>
    /^[0-9*,/-]+$/.test(field.replace(/[A-Z]+/g, name =>
      (i === 3 && MONTHS.test(name)) || (i === 4 && WEEKDAYS.test(name)) ? '1' : name)))) {
    throw new Error('Enter a standard five-field cron expression');
  }
  return fields.map((field, i) => field.replace(/\/(\d+)(?=,|$)/g, (_, digits: string) => {
    const step = Number(digits);
    if (step === 0 || step > 65535) throw new Error('Invalid cron expression');
    return '/' + Math.min(step, MAX_STEPS[i]);
  })).join(' ');
}

/** True when the expression is a runnable five-field cron. Keeps stored schedules from reaching croner later. */
export function validCronExpression(expression: string): boolean {
  try {
    const pattern = cronPattern(expression);
    // A cached cadence proves the normalized pattern parsed without constructing another Cron.
    if (!cadenceCache.has(pattern)) new Cron(pattern, CRON_OPTIONS);
    return true;
  } catch {
    return false;
  }
}

function probeCadence(pattern: string): number {
  // One Cron instance per validation: every probe below reuses it.
  const cron = new Cron(pattern, CRON_OPTIONS);
  let cursor = EPOCH;
  let previous: number | null = null;
  let shortest = Infinity;
  for (let probes = 0; probes < PROBES; probes++) {
    const next = cron.nextRun(new Date(cursor))?.getTime();
    if (next === undefined || next <= cursor || next >= MAX_DATE) break;
    if (previous !== null) shortest = Math.min(shortest, (next - previous) / MINUTE_MS);
    previous = next;
    cursor = next;
  }
  return shortest;
}

/**
 * Shortest nominal (local-calendar) gap, in minutes, between consecutive occurrences of a cron expression.
 *
 * The expression is evaluated on a fixed-offset UTC clock, which is exactly the local wall-clock sequence
 * the user wrote: no DST, so the verdict is the same in every timezone and season. Up to 200 occurrences
 * are probed from a fixed epoch and capped at year 2100.
 *
 * Residual: this is a nominal cadence. Actual elapsed spacing can still be one DST shift shorter at
 * spring-forward (for example 23 h between two daily runs in a DST zone). That is documented and accepted;
 * interval and random schedules are judged by elapsed time instead.
 */
export function cronCadence(expression: string): number {
  const pattern = cronPattern(expression);
  const cached = cadenceCache.get(pattern);
  if (cached !== undefined) return cached;
  const cadence = probeCadence(pattern);
  if (cadenceCache.size >= CACHE_LIMIT) cadenceCache.clear();
  cadenceCache.set(pattern, cadence);
  return cadence;
}

/** Test/diagnostic hook for the bounded cache. */
export function cadenceCacheSize(): number {
  return cadenceCache.size;
}

export function meetsMinimumInterval(schedule: Schedule, minimum: number, _now = Date.now()) {
  const { kind } = schedule;
  if (kind.type === 'interval') return kind.minutes >= minimum;
  if (kind.type === 'random') return kind.minMinutes >= minimum;
  if (kind.type !== 'cron' || minimum <= 1) return true;
  // start/end/now bound when a job may run, not how often the expression fires.
  try { return cronCadence(kind.expression) >= minimum; } catch { return false; }
}
