// Code Review 2 UI fixes that can be exercised without a browser.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { api, localTime, requestTimeoutMs, when } from '../src/client.ts';
import { parseCurl } from '../src/curl.ts';
import { intervalInputFloor, restoredIntervalUnit } from '../src/editor.ts';
import { completedWithFailedRun, requestTimeoutBounds } from '../src/model.ts';

test('job request tests have time to receive the maximum upstream timeout result', async t => {
  const timer = t.mock.method(AbortSignal, 'timeout', () => new AbortController().signal);
  t.mock.method(globalThis, 'fetch', async () => Response.json({}));
  await api('jobs/test', 'POST', {});
  await api('jobs/fixture/test', 'POST', {});
  await api('jobs');
  assert.ok(timer.mock.calls[0].arguments[0] > requestTimeoutBounds.max);
  assert.equal(timer.mock.calls[1].arguments[0], timer.mock.calls[0].arguments[0]);
  assert.equal(timer.mock.calls[2].arguments[0], requestTimeoutMs);
});

test('Basic authorization headers are decoded into auth controls', () => {
  const parsed = parseCurl('curl -H "Authorization: Basic dXNlcjpwYXNz" https://api.example.com/');
  assert.deepEqual(parsed.auth, { type: 'basic', token: '', username: 'user', password: 'pass' });
  assert.ok(!parsed.headers.some(([name]) => name.toLowerCase() === 'authorization'));
  assert.ok(parsed.warnings.some(warning => /authorization/i.test(warning)));
});

test('Bearer authorization headers map to the bearer control', () => {
  const parsed = parseCurl('curl -H "Authorization: Bearer secret-token" https://api.example.com/');
  assert.deepEqual(parsed.auth, { type: 'bearer', token: 'secret-token', username: '', password: '' });
  assert.ok(!parsed.headers.some(([name]) => name.toLowerCase() === 'authorization'));
});

test('imports report every adjustment as a warning', () => {
  const parsed = parseCurl(`curl --compressed -H 'Content-Type: application/json' -d 'hello' 'https://api.example.com/x#section'`);
  assert.equal(parsed.url, 'https://api.example.com/x');
  assert.equal(parsed.body.type, 'text');
  assert.ok(Array.isArray(parsed.warnings));
  assert.ok(parsed.warnings.some(warning => /fragment/i.test(warning)), 'fragment removal is reported');
  assert.ok(parsed.warnings.some(warning => /compress|ignored/i.test(warning)), '--compressed is reported');
  assert.ok(parsed.warnings.some(warning => /json/i.test(warning)), 'JSON downgrade is reported');
});

test('Idempotency-Key maps to the control instead of a reserved header', () => {
  const parsed = parseCurl('curl -H "Idempotency-Key: paste-value" https://api.example.com/');
  assert.equal(parsed.idempotency, true);
  assert.ok(!parsed.headers.some(([name]) => name.toLowerCase() === 'idempotency-key'));
  assert.ok(parsed.warnings.some(warning => /idempotency/i.test(warning)));
});

test('empty positional arguments do not look like a second URL', () => {
  assert.equal(parseCurl("curl https://api.example.com/x ''").url, 'https://api.example.com/x');
});

test('unsaveable imports fail with an actionable message', () => {
  assert.throws(() => parseCurl('curl -H @headers.txt https://api.example.com/'), /header/i);
  assert.throws(() => parseCurl("curl -X GET -d 'hello' https://api.example.com/"), /body/i);
  assert.throws(() => parseCurl('curl -H "Cookie: session=1" https://api.example.com/'), /header/i);
  assert.throws(() => parseCurl('curl http://api.example.com/'), /HTTPS/i);
});

test('restored drafts only accept a known interval unit', () => {
  assert.equal(restoredIntervalUnit(1), 1);
  assert.equal(restoredIntervalUnit(60), 60);
  assert.equal(restoredIntervalUnit(1440), 1440);
  assert.equal(restoredIntervalUnit(7), 1);
  assert.equal(restoredIntervalUnit('60'), 1);
  assert.equal(restoredIntervalUnit(undefined), 1);
});

test('interval input floor honours the workspace minimum in display units', () => {
  assert.equal(intervalInputFloor(5, 1, false), 5);
  assert.equal(intervalInputFloor(5, 60, false), 1);
  assert.equal(intervalInputFloor(90, 60, false), 2);
  assert.equal(intervalInputFloor(1440, 1440, false), 1);
  // An unchanged legacy value stays editable, like the random-schedule exception.
  assert.equal(intervalInputFloor(5, 1, true), 1);
  assert.equal(intervalInputFloor(0, 1, false), 1);
});

test('an invalid persisted timezone falls back to UTC instead of throwing', () => {
  const value = Date.UTC(2026, 0, 2, 3, 4, 5);
  assert.equal(localTime(value, 'Not/AZone'), '2026-01-02T03:04:05');
  assert.doesNotThrow(() => when(value, 'Not/AZone'));
  assert.ok(when(value, 'Not/AZone').length > 0);
  assert.equal(localTime(value, 'Asia/Kolkata'), '2026-01-02T08:34:05');
});

test('a completed one-time job keeps its completed state and its failed result separate', () => {
  assert.equal(completedWithFailedRun({ state: 'completed', last: 'failure' }), true);
  assert.equal(completedWithFailedRun({ state: 'completed', last: 'interrupted' }), true);
  assert.equal(completedWithFailedRun({ state: 'completed', last: 'success' }), false);
  assert.equal(completedWithFailedRun({ state: 'completed', last: null }), false);
  assert.equal(completedWithFailedRun({ state: 'active', last: 'failure' }), false);
});
