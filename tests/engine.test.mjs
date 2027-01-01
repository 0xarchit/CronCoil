import test from 'node:test';
import assert from 'node:assert/strict';
import { assertions, backoff, nextSchedule, scheduleInfo } from '../worker/engine.ts';

const minute = 60_000;
const date = iso => Date.parse(iso);
const schedule = (kind, timezone = 'UTC', start = null, end = null) => ({ kind, timezone, start, end });
const cron = (expression, timezone, start, end) => schedule({ type: 'cron', expression }, timezone, start, end);

test('cron preview uses Kolkata time and supplies an English description', () => {
  const result = scheduleInfo(cron('15 9 * * MON-FRI', 'Asia/Kolkata'), date('2026-11-27T09:00:00Z'), 5);
  assert.deepEqual(result.next, [30, 1, 2, 3, 4].map((day, i) =>
    date(`2026-${i === 0 ? '11' : '12'}-${String(day).padStart(2, '0')}T03:45:00Z`)));
  assert.match(result.description, /Monday through Friday.*Asia\/Kolkata/);
});

test('cron retains standard syntax and day-of-month or weekday matching', () => {
  const after = date('2026-01-02T00:00:00Z');
  assert.equal(nextSchedule(cron('0 12 3 * MON', 'America/New_York'), after), date('2026-01-03T17:00:00Z'));
  assert.equal(nextSchedule(cron('0 12 * * 7', 'UTC'), after), date('2026-01-04T12:00:00Z'));
  assert.equal(nextSchedule(cron('*/100 * * * *', 'UTC'), after), after + 60 * minute);
  for (const expression of ['* * * * * *', '@daily', '0 0 L * *', '0 0 * * MON#1', '0 0 * * 8', '0 0 * JANJAN *', '*/0 * * * *']) {
    assert.throws(() => scheduleInfo(cron(expression, 'UTC'), after), /cron expression/);
  }
});

test('cron handles fixed-time DST gaps and folds and finds the last eligible minute', () => {
  const spring = cron('30 2 * * *', 'America/New_York');
  const fall = cron('30 1 * * *', 'America/New_York');
  const gap = date('2026-03-08T07:00:00Z');
  const fold = date('2026-11-01T05:30:00Z');
  assert.deepEqual(scheduleInfo(spring, date('2026-03-08T00:00:00Z'), 2).next, [gap, date('2026-03-09T06:30:00Z')]);
  assert.equal(nextSchedule(spring, gap - 30_000), gap);
  assert.equal(nextSchedule(spring, gap), date('2026-03-09T06:30:00Z'));
  assert.equal(scheduleInfo(spring, gap - 30_000, 0, gap).latest, gap);
  assert.deepEqual(scheduleInfo(fall, date('2026-11-01T00:00:00Z'), 2).next, [fold, date('2026-11-02T06:30:00Z')]);
  assert.equal(scheduleInfo(cron('*/5 * * * *', 'UTC'), 0, 0, 10 * minute).latest, 10 * minute);
  assert.equal(scheduleInfo(cron('*/5 * * * *', 'UTC', 5 * minute, 10 * minute), 0, 0, 10 * minute).latest, 5 * minute);
});

test('fixed, random and one-time schedules honor inclusive starts and exclusive ends', () => {
  const interval = schedule({ type: 'interval', minutes: 2, anchor: minute }, 'UTC', 2 * minute, 7 * minute);
  assert.deepEqual(scheduleInfo(interval, 0, 5, 400_000).next, [3 * minute, 5 * minute]);
  assert.equal(scheduleInfo(interval, 0, 0, 400_000).latest, 5 * minute);

  const random = schedule({ type: 'random', minMinutes: 7, maxMinutes: 10 }, 'Asia/Kolkata', 120_000, 1_000_000);
  for (const [draw, minutes] of [[0, 7], [0.26, 8], [0.51, 9], [0.999, 10]]) {
    assert.deepEqual(scheduleInfo(random, 60_000, 5, undefined, draw).next, [120_000 + minutes * minute]);
  }
  assert.deepEqual(scheduleInfo(random, 60_000, 5).next, []);
  assert.deepEqual(scheduleInfo(random, 500_000, 1, undefined, 0.999).next, [980_000]);
  assert.deepEqual(scheduleInfo(random, 580_000, 1, undefined, 0).next, []);

  const once = schedule({ type: 'once', at: minute }, 'Asia/Kolkata', minute, 2 * minute);
  assert.deepEqual(scheduleInfo(once, 0, 5).next, [minute]);
  assert.equal(nextSchedule(once, minute), null);
  assert.throws(() => nextSchedule({ ...once, end: minute }, 0), /schedule bounds|schedule dates/);
});

test('response assertions check structural equality, escaped keys and missing values', () => {
  const body = '{"a/b":{"~key":[{"y":2,"x":1},null]}}';
  assert.equal(assertions(body, [
    { type: 'contains', text: 'a/b' },
    { type: 'equals', pointer: '/a~1b/~0key/0', value: { x: 1, y: 2 } },
    { type: 'exists', pointer: '/a~1b/~0key/1' },
    { type: 'equals', pointer: '/a~1b/~0key/1', value: null },
    { type: 'exists', pointer: '/a~1b/~0key/01' },
  ]), 5);
  assert.equal(assertions('{}', [{ type: 'exists', pointer: '/constructor' }]), 1);
  assert.equal(assertions('ready even without JSON', [
    { type: 'contains', text: 'ready' }, { type: 'exists', pointer: '' },
  ]), 2);
});

test('retry backoff keeps fixed delays and clamps exponential delays', () => {
  assert.equal(backoff(30_000, 3, true), 120_000);
  assert.equal(backoff(30_000, 3, false), 30_000);
  assert.equal(backoff(30_000, 20, true), 3_600_000);
  assert.equal(backoff(Number.NaN, 1, false), 30_000);
  assert.equal(backoff(500, 1, false), 30_000);
});
