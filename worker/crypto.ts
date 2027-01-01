import { requestTimeoutBounds, requestTimingInRange, type RequestConfig } from '../src/model';

const encoder = new TextEncoder();
const LEGACY_REQUEST_TIMEOUT = 30_000;
export function base64(bytes: Uint8Array) {
  let raw = '';
  for (const value of bytes) raw += String.fromCharCode(value);
  return btoa(raw);
}
function unbase64(value: string) { return Uint8Array.from(atob(value), byte => byte.charCodeAt(0)); }
function encryptionKeyBytes(secret: unknown) {
  if (typeof secret !== 'string') return null;
  try {
    const bytes = unbase64(secret);
    return bytes.length === 32 ? bytes : null;
  } catch {
    return null;
  }
}
export function validEncryptionKey(secret: unknown) { return encryptionKeyBytes(secret) !== null; }
export function randomToken() { return base64(crypto.getRandomValues(new Uint8Array(32))).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, ''); }
export function validToken(value: unknown): value is string { return typeof value === 'string' && /^[\w-]{43,128}$/.test(value); }
async function digest(value: string) { return crypto.subtle.digest('SHA-256', encoder.encode(value)); }
export async function hash(value: string) { return base64(new Uint8Array(await digest(value))); }
export async function matches(value: string, known: string) {
  const [left, right] = await Promise.all([digest(value), digest(known)]);
  const subtle = crypto.subtle as SubtleCrypto & { timingSafeEqual(a: ArrayBuffer, b: ArrayBuffer): boolean };
  return subtle.timingSafeEqual(left, right);
}
async function encryptionKey(secret: string) {
  const bytes = encryptionKeyBytes(secret);
  if (!bytes) throw new Error('Encryption secret must contain 32 base64-encoded bytes');
  return crypto.subtle.importKey('raw', bytes, 'AES-GCM', false, ['encrypt', 'decrypt']);
}
export async function encrypt(value: unknown, secret: string) {
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const cipher = await crypto.subtle.encrypt({ name: 'AES-GCM', iv },
    await encryptionKey(secret), encoder.encode(JSON.stringify(value)));
  return base64(iv) + '.' + base64(new Uint8Array(cipher));
}
export async function decrypt<T>(payload: string, secret: string): Promise<T> {
  const [iv, cipher] = payload.split('.');
  const plaintext = await crypto.subtle.decrypt({ name: 'AES-GCM', iv: unbase64(iv) },
    await encryptionKey(secret), unbase64(cipher));
  return JSON.parse(new TextDecoder().decode(plaintext));
}
export function encryptRequest(config: RequestConfig, secret: string) {
  // Previous Workers can still validate and run the request during a rollback.
  return encrypt(config.timeout > LEGACY_REQUEST_TIMEOUT
    ? { ...config, timeout: LEGACY_REQUEST_TIMEOUT, extendedTimeout: config.timeout }
    : config, secret);
}
export async function decryptRequest(payload: string, secret: string): Promise<RequestConfig> {
  const { extendedTimeout, ...config } = await decrypt<RequestConfig & { extendedTimeout?: number }>(payload, secret);
  if (config.timeout === LEGACY_REQUEST_TIMEOUT && requestTimingInRange(extendedTimeout, requestTimeoutBounds) &&
      extendedTimeout > LEGACY_REQUEST_TIMEOUT) config.timeout = extendedTimeout;
  return config;
}
export async function verifyEncryptionKey(secret: string) {
  try {
    const payload = await encrypt({ ready: true }, secret);
    const value = await decrypt<{ ready?: boolean }>(payload, secret);
    return value?.ready === true;
  } catch {
    return false;
  }
}
