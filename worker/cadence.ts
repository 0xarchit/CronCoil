import { Cron } from 'croner';
import type { Schedule } from '../src/model';

const MINUTE_MS = 60_000;
const MAX_DATE = Date.UTC(2100, 0, 1);
// Probe one millisecond before the epoch so an expression matching the epoch itself is included.
const EPOCH = Date.UTC(2000, 0, 1) - 1;
const PROBES = 200;
const CACHE_LIMIT = 64;
const DAY_MS = 86_400_000;
// A 28-year window is one complete solar cycle: every weekday phase and leap/non-leap
// February combination appears, including DOM/DOW OR pairs at month, year and leap boundaries.
const SCAN_START = Date.UTC(2000, 0, 1);
const SCAN_END = Date.UTC(2028, 0, 1);
const MONTH_NAMES: Record<string, number> = {
  JAN: 1, FEB: 2, MAR: 3, APR: 4, MAY: 5, JUN: 6, JUL: 7, AUG: 8, SEP: 9, OCT: 10, NOV: 11, DEC: 12,
};
const DAY_NAMES: Record<string, number> = { SUN: 0, MON: 1, TUE: 2, WED: 3, THU: 4, FRI: 5, SAT: 6 };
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

/** Expands one numeric cron field. Names are only supplied for month and day-of-week. */
function fieldValues(field: string, min: number, max: number, names?: Record<string, number>): Set<number> {
  const values = new Set<number>();
  const resolve = (token: string) => {
    const named = names?.[token.toUpperCase()];
    if (named !== undefined) return named;
    const numeric = Number(token);
    if (!Number.isSafeInteger(numeric)) throw new Error('Invalid cron field');
    return numeric;
  };
  for (const part of field.split(',')) {
    const pieces = part.split('/');
    if (pieces.length > 2) throw new Error('Invalid cron step');
    const [range, stepText] = pieces;
    const step = stepText === undefined ? 1 : Number(stepText);
    if (!Number.isSafeInteger(step) || step < 1) throw new Error('Invalid cron step');
    let start: number;
    let end: number;
    if (range === '*') { start = min; end = max; }
    else if (range.includes('-')) {
      const [from, to] = range.split('-');
      if (to === undefined) throw new Error('Invalid cron range');
      start = resolve(from);
      end = resolve(to);
    } else {
      start = resolve(range);
      // Croner rejects a numeric prefix with a step, so a step only follows '*' or a range.
      end = stepText === undefined ? start : max;
    }
    for (let value = start; value <= end; value += step) if (value >= min && value <= max) values.add(value);
  }
  return values;
}

function prefixCadence(cron: Cron): number {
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

function probeCadence(pattern: string): number {
  // One Cron instance per validation, used to validate the expression (and as a fallback).
  const cron = new Cron(pattern, CRON_OPTIONS);
  try {
    const fields = pattern.split(' ');
    const minutes = fieldValues(fields[0], 0, 59);
    const hours = fieldValues(fields[1], 0, 23);
    const dom = fieldValues(fields[2], 1, 31);
    const months = fieldValues(fields[3], 1, 12, MONTH_NAMES);
    const dow = new Set([...fieldValues(fields[4], 0, 7, DAY_NAMES)].map(day => day === 7 ? 0 : day));
    const times = [...hours].flatMap(hour => [...minutes].map(minute => hour * 60 + minute)).sort((a, b) => a - b);
    if (!times.length) return Infinity;
    const firstTime = times[0];
    const lastTime = times[times.length - 1];
    let shortest = Infinity;
    for (let index = 1; index < times.length; index++) shortest = Math.min(shortest, times[index] - times[index - 1]);
    // Five-part cron has minute resolution, so 1 is the smallest possible gap.
    if (shortest === 1) return 1;
    // Croner treats a field as unrestricted only when its first list item is literally '*'.
    const starDOM = fields[2].split(',')[0] === '*';
    const starDOW = fields[4].split(',')[0] === '*';
    const matches = (date: Date) => {
      if (!months.has(date.getUTCMonth() + 1)) return false;
      const domMatch = dom.has(date.getUTCDate());
      const dowMatch = dow.has(date.getUTCDay());
      if (starDOM && starDOW) return true;
      if (starDOM) return dowMatch;
      if (starDOW) return domMatch;
      return domMatch || dowMatch; // domAndDow: false
    };
    // Walk one full solar cycle instead of a fixed occurrence prefix, so a rare
    // consecutive-day pair (23:59 -> 00:00) is never missed.
    let previousDay: number | null = null;
    let shortestDayGap = Infinity;
    const cursor = new Date(SCAN_START);
    for (let day = SCAN_START; day < SCAN_END; day += DAY_MS) {
      cursor.setTime(day);
      if (!matches(cursor)) continue;
      if (previousDay !== null) shortestDayGap = Math.min(shortestDayGap, (day - previousDay) / DAY_MS);
      previousDay = day;
      if (shortestDayGap === 1) break;
    }
    if (shortestDayGap !== Infinity) {
      shortest = Math.min(shortest, 1440 - lastTime + (shortestDayGap - 1) * 1440 + firstTime);
    }
    return shortest;
  } catch {
    // Defensive: an engine-valid pattern our field reader cannot model keeps the old bounded scan.
    return prefixCadence(cron);
  }
}

/**
 * Shortest nominal (local-calendar) gap, in minutes, between consecutive occurrences of a cron expression.
 *
 * The expression is evaluated on a fixed-offset UTC clock, which is exactly the local wall-clock sequence
 * the user wrote: no DST, so the verdict is the same in every timezone and season. The day pattern is
 * walked over one 28-year solar cycle (bounded and deterministic), and the time-of-day pattern is
 * combined with the shortest observed day gap. This covers DOM/DOW OR semantics, month and year ends,
 * leap years, named fields and day-of-week 7 wrapping instead of trusting a fixed occurrence prefix.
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
