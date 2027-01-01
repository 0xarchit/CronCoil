// Code Review 2, M6: the cURL importer must produce drafts that the Worker can
// actually save, or explain exactly what to change. Warnings are surfaced through
// whichever field the importer exposes, so the helper below stays tolerant of the
// final shape while still requiring that adjustments are reported, not silent.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { parseCurl } from '../src/curl.ts';

function warningText(parsed) {
  const value = parsed?.warnings ?? parsed?.warning ?? parsed?.notices ?? parsed?.messages;
  if (value == null) return '';
  return (Array.isArray(value) ? value : [value])
    .map(item => typeof item === 'string' ? item : item?.message ?? item?.text ?? '')
    .filter(Boolean).join('\n');
}

function expectWarning(parsed, pattern) {
  assert.match(warningText(parsed), pattern, 'expected an import warning matching ' + pattern);
}

test('cURL timeout import preserves supported values and reports adjustments at both bounds', () => {
  const command = seconds => parseCurl(`curl --max-time ${seconds} https://api.example.com/`);
  assert.equal(command(0.1).timeout, 100);
  assert.equal(command(30).timeout, 30_000);
  assert.equal(command(0.05).timeout, 100);
  expectWarning(command(0.05), /timeout.*100 ms/i);
  assert.equal(command(90).timeout, 90_000);
  assert.equal(command(181).timeout, 180_000);
  expectWarning(command(181), /timeout.*180000 ms/i);
});

test('Authorization headers map to auth controls instead of reserved headers', () => {
  const bearer = parseCurl('curl -H "Authorization: Bearer secret-tok" https://api.example.com/');
  assert.deepEqual(bearer.auth, { type: 'bearer', token: 'secret-tok', username: '', password: '' });
  assert.ok(!bearer.headers.some(([name]) => name.toLowerCase() === 'authorization'));

  let basic;
  try {
    basic = parseCurl('curl -H "Authorization: Basic dXNlcjpwYXNz" https://api.example.com/');
  } catch (error) {
    // An actionable refusal is acceptable; a silent reserved header is not.
    assert.match(error.message, /basic|authorization|auth/i);
    return;
  }
  assert.equal(basic.auth.type, 'basic');
  assert.equal(basic.auth.username, 'user');
  assert.equal(basic.auth.password, 'pass');
  assert.ok(!basic.headers.some(([name]) => name.toLowerCase() === 'authorization'));
});

test('no-op transport flags are imported with a warning instead of an exception', () => {
  for (const [flag, pattern] of [
    ['--compressed', /compress|encoding|ignored|no.?op|no effect|unnecessary/i],
    ['-s', /silent|ignored|no.?op|no effect|unnecessary/i],
  ]) {
    const parsed = parseCurl('curl ' + flag + ' https://api.example.com/data');
    assert.equal(parsed.url, 'https://api.example.com/data');
    expectWarning(parsed, pattern);
  }
});

test('header files are rejected with an actionable error instead of silently dropped', () => {
  for (const command of [
    'curl -H @headers.txt https://api.example.com/',
    'curl --header @headers.txt https://api.example.com/',
  ]) {
    assert.throws(() => parseCurl(command), /header/i);
  }
});

test('bodies on GET and HEAD are rejected with an actionable error', () => {
  for (const method of ['GET', 'HEAD']) {
    assert.throws(() => parseCurl(`curl -X ${method} -d 'hello' https://api.example.com/`), /body/i);
  }
});

test('transport and configuration reserved headers are rejected with an actionable error', () => {
  for (const [name, value] of [
    ['Host', 'evil.example'],
    ['Cookie', 'session=1'],
    ['Content-Length', '5'],
    ['X-Forwarded-For', '203.0.113.7'],
  ]) {
    assert.throws(() => parseCurl(`curl -H '${name}: ${value}' https://api.example.com/`), /header/i);
  }
});

test('URL fragments are stripped with a warning', () => {
  const parsed = parseCurl('curl https://api.example.com/x#section');
  assert.equal(parsed.url, 'https://api.example.com/x');
  expectWarning(parsed, /fragment|hash|#/i);
});

test('an invalid application/json body is rejected or imported as text with a warning', () => {
  const command = `curl -H 'Content-Type: application/json' -d 'hello' https://api.example.com/`;
  let parsed;
  try {
    parsed = parseCurl(command);
  } catch (error) {
    assert.match(error.message, /json|body/i);
    return;
  }
  assert.equal(parsed.body.type, 'text');
  expectWarning(parsed, /json|text|body/i);
});

test('a valid JSON body keeps the json body type', () => {
  const parsed = parseCurl(`curl -H 'Content-Type: application/json' -d '{"ok":true}' https://api.example.com/`);
  assert.deepEqual(parsed.body, { type: 'json', value: '{"ok":true}' });
});
