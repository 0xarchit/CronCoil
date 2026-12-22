import { Cron, CronPattern } from 'croner';
// @ts-ignore Node requires the explicit .ts extension when this module runs directly.
import { cronPattern } from './engine.ts';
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
const CRON_OPTIONS = { mode: '5-part', timezone: 'UTC', domAndDow: false, fixedTimeRule: 'single-value' } as const;

/** Bounded, expression-keyed and intentionally never persisted: it only saves recomputation per isolate. */
const cadenceCache = new Map<string, number>();

export const CADENCE_CACHE_LIMIT = CACHE_LIMIT;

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
    // Croner's own pattern parser is what the scheduler runs, so names (JAN-DEC, SUN-SAT),
    // wrap-around ranges (FRI-SUN is 5-7, then 7 aliases 0), comma lists, steps and DOW
    // 7 -> 0 are expanded identically instead of being re-implemented here.
    const fields = new CronPattern(pattern, 'UTC', { mode: '5-part', fixedTimeRule: 'single-value' });
    if (fields.useAndLogic || fields.lastDayOfMonth || fields.lastWeekday || fields.nearestWeekdays.some(day => day)) {
      throw new Error('Unsupported day modifier');
    }
    const times: number[] = [];
    for (let hour = 0; hour < fields.hour.length; hour++) {
      if (!fields.hour[hour]) continue;
      for (let minute = 0; minute < fields.minute.length; minute++) {
        if (fields.minute[minute]) times.push(hour * 60 + minute);
      }
    }
    times.sort((a, b) => a - b);
    if (!times.length) return Infinity;
    const firstTime = times[0];
    const lastTime = times[times.length - 1];
    let shortest = Infinity;
    for (let index = 1; index < times.length; index++) shortest = Math.min(shortest, times[index] - times[index - 1]);
    // Five-part cron has minute resolution, so 1 is the smallest possible gap.
    if (shortest === 1) return 1;
    const matches = (date: Date) => {
      if (!fields.month[date.getUTCMonth()]) return false;
      const domMatch = !!fields.day[date.getUTCDate() - 1];
      const dowMatch = !!fields.dayOfWeek[date.getUTCDay()];
      if (fields.starDOM && fields.starDOW) return true;
      if (fields.starDOM) return dowMatch;
      if (fields.starDOW) return domMatch;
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
    // Defensive: a pattern with unsupported day modifiers keeps the old bounded scan.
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
