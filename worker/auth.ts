import { hash, matches, randomToken, validEncryptionKey, validToken } from './crypto';
import type { Env } from './env';
import { Store } from './storage';
import { ApiError, object } from './validation';

const COOKIE = '__Host-croncoil';
const SESSION_MS = 12 * 60 * 60 * 1000;
export function cookie(value: string, seconds: number) {
  return COOKIE + '=' + value + '; Path=/; Secure; HttpOnly; SameSite=Strict; Max-Age=' + seconds;
}
function sessionToken(req: Request) {
  return req.headers.get('cookie')?.split(';').map(part => part.trim()).find(part => part.startsWith(COOKIE + '='))?.slice(COOKIE.length + 1);
}
export function sameOrigin(req: Request) {
  if (req.headers.get('origin') !== new URL(req.url).origin) {
    throw new ApiError(403, 'origin', 'Request origin is not allowed');
  }
}
export class Auth {
  constructor(private db: Store, private env: Env) {}
  async login(input: unknown, now: number) {
    const owner = this.env.CRONCOIL_OWNER_TOKEN;
    if (!validToken(owner)) {
      throw new ApiError(503, 'setup', 'Set CRONCOIL_OWNER_TOKEN to a 43–128 character URL-safe token in Workers Variables and Secrets');
    }
    if (!validEncryptionKey(this.env.CRONCOIL_ENCRYPTION_KEY)) {
      throw new ApiError(503, 'setup', 'Set CRONCOIL_ENCRYPTION_KEY to 32 bytes encoded as Base64 in Workers Variables and Secrets');
    }
    const { token } = object(input);
    const minute = Math.floor(now / 60000);
    const limit = this.db.get('loginLimit', { minute: -1, count: 0 });
    if (limit.minute === minute && limit.count >= 12) throw new ApiError(429, 'rate_limit', 'Try signing in again in one minute');
    if (!validToken(token) || !await matches(token, owner)) {
      const current = this.db.get('loginLimit', { minute: -1, count: 0 });
      if (current.minute !== minute || current.count < 12) {
        this.db.set('loginLimit', { minute, count: current.minute === minute ? current.count + 1 : 1 });
      }
      throw new ApiError(401, 'credentials', 'Owner token is incorrect');
    }
    const session = randomToken();
    const csrf = randomToken();
    const [digest, generation] = await Promise.all([hash(session), hash(owner)]);
    const expires = now + SESSION_MS;
    this.db.storage.transactionSync(() => {
      this.db.write('DELETE FROM sessions WHERE expires <= ? OR generation <> ?', now, generation);
      this.db.write('DELETE FROM sessions WHERE digest IN (SELECT digest FROM sessions ORDER BY expires DESC LIMIT -1 OFFSET 19)');
      this.db.write('INSERT INTO sessions VALUES (?, ?, ?, ?)', digest, csrf, generation, expires);
    });
    return { csrf, expires, cookie: cookie(session, SESSION_MS / 1000) };
  }
  async session(req: Request, mutation: boolean) {
    const token = sessionToken(req);
    if (!validToken(token) || !validToken(this.env.CRONCOIL_OWNER_TOKEN)) throw new ApiError(401, 'session', 'Sign in to CronCoil');
    const [digest, generation] = await Promise.all([hash(token), hash(this.env.CRONCOIL_OWNER_TOKEN)]);
    const row = this.db.one<{ csrf: string; expires: number }>(
      'SELECT csrf, expires FROM sessions WHERE digest = ? AND generation = ? AND expires > ?', digest, generation, Date.now());
    if (!row) throw new ApiError(401, 'session', 'Your session expired. Sign in again.');
    if (mutation && req.headers.get('x-csrf-token') !== row.csrf) throw new ApiError(403, 'csrf', 'Invalid CSRF token');
    return { ...row, digest };
  }
}
