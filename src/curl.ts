import { requestTimeoutBounds, type RequestConfig } from './model.ts';
const curlMethods = ['GET', 'POST', 'PUT', 'PATCH', 'DELETE', 'HEAD', 'OPTIONS'] as const;

export interface ParsedCurl {
  method: RequestConfig['method'];
  url: string;
  headers: [string, string][];
  body: RequestConfig['body'];
  auth: RequestConfig['auth'];
  /** The Idempotency-Key header was present; the control generates the value. */
  idempotency?: boolean;
  follow?: boolean;
  timeout?: number;
  /** Adjustments made while importing. The caller should show these, never drop them. */
  warnings: string[];
}

// Mirrors the Worker's header policy (worker/headers.ts) so an imported draft can be saved.
const maxHeaders = 24;
const headerName = /^[!#$%&'*+.^_`|~0-9A-Za-z-]+$/;
const headerValue = /^[\t\x20-\x7e]*$/;
const transportReserved = /^(?:host|proxy-.*|connection|content-length|transfer-encoding|upgrade|te|trailer|keep-alive|forwarded|x-forwarded-.*|cf-.*|cookie|expect|accept-encoding)$/i;

// Flags that only affect cURL's own output or transport negotiation. They are reported, never fatal.
const ignoredFlags: Record<string, string> = {
  '--compressed': 'Response compression is handled automatically, so --compressed was ignored.',
  '-s': 'Silent mode (-s) only changes cURL output, so it was ignored.',
  '--silent': 'Silent mode (--silent) only changes cURL output, so it was ignored.',
  '-S': 'Show-error (-S) only changes cURL output, so it was ignored.',
  '--show-error': 'Show-error (--show-error) only changes cURL output, so it was ignored.',
  '-v': 'Verbose output (-v) only changes cURL output, so it was ignored.',
  '--verbose': 'Verbose output (--verbose) only changes cURL output, so it was ignored.',
  '--no-progress-meter': 'The progress meter is not used here, so --no-progress-meter was ignored.',
  '-k': 'CronCoil always verifies TLS certificates, so -k was ignored.',
  '--insecure': 'CronCoil always verifies TLS certificates, so --insecure was ignored.',
  '--http1.1': 'CronCoil negotiates HTTP itself, so --http1.1 was ignored.',
  '--http2': 'CronCoil negotiates HTTP itself, so --http2 was ignored.',
  '-g': 'CronCoil does not expand URL globs, so -g was ignored.',
  '--globoff': 'CronCoil does not expand URL globs, so --globoff was ignored.',
};

function headerError(name: string, value: string): string | null {
  if (!headerName.test(name) || name.length > 100) return 'Invalid request header name "' + name + '"';
  if (!headerValue.test(value) || value.length > 2048) return 'Invalid request header value for "' + name + '"';
  if (transportReserved.test(name)) return 'Request header "' + name + '" is controlled by the HTTP transport or proxy relay';
  return null;
}

/** Decode RFC 7617 Basic credentials, tolerating UTF-8 and missing padding. */
function decodeBasic(value: string): string | null {
  try {
    const normalized = value.replace(/\s+/g, '').replace(/-/g, '+').replace(/_/g, '/');
    const padded = normalized + '='.repeat((4 - normalized.length % 4) % 4);
    const binary = atob(padded);
    const bytes = Uint8Array.from(binary, character => character.charCodeAt(0));
    const utf8 = new TextDecoder().decode(bytes);
    // RFC 7617 credentials were historically ISO-8859-1; keep those bytes intact.
    return utf8.includes('\uFFFD') ? Array.from(binary, character => String.fromCharCode(character.charCodeAt(0))).join('') : utf8;
  } catch { return null; }
}

/** Tokenize a shell-like cURL string handling single quotes, double quotes, and backslash escapes. */
function tokenize(input: string): string[] {
  const cleaned = input.replace(/\\\r?\n/g, ' ');
  const tokens: string[] = [];
  let current = '';
  let quote: "'" | '"' | null = null;
  let hasToken = false;
  for (let i = 0; i < cleaned.length; i++) {
    const ch = cleaned[i];
    if (quote === "'") {
      if (ch === "'") quote = null;
      else current += ch;
      hasToken = true;
      continue;
    }
    if (quote === '"') {
      if (ch === '"') quote = null;
      else if (ch === '\\' && i + 1 < cleaned.length && ['"', '\\', '$', '`'].includes(cleaned[i + 1])) {
        current += cleaned[++i];
      } else current += ch;
      hasToken = true;
      continue;
    }
    if (ch === "'" || ch === '"') {
      quote = ch;
      hasToken = true;
    } else if (ch === '\\' && i + 1 < cleaned.length) {
      current += cleaned[++i];
      hasToken = true;
    } else if (/\s/.test(ch)) {
      if (hasToken) {
        tokens.push(current);
        current = '';
        hasToken = false;
      }
    } else {
      current += ch;
      hasToken = true;
    }
  }
  if (quote) throw new Error('Close the quoted value in the cURL command');
  if (hasToken) tokens.push(current);
  return tokens;
}

/** Parse a cURL command into CronCoil request fields. */
export function parseCurl(input: string): ParsedCurl {
  const tokens = tokenize(input.trim());
  if (!tokens.length) throw new Error('Paste a cURL command');
  let index = tokens[0].toLowerCase() === 'curl' ? 1 : 0;
  let rawUrl = '';
  let explicitMethod: string | undefined;
  const headers: [string, string][] = [];
  const dataParts: string[] = [];
  const warnings: string[] = [];
  let urlencoded = false;
  let idempotency = false;
  let auth: RequestConfig['auth'] = { type: 'none', token: '', username: '', password: '' };
  let follow: boolean | undefined;
  let timeout: number | undefined;
  const setUrl = (value: string) => {
    // cURL treats an empty positional argument as a no-op, not as a second URL.
    if (!value) return;
    if (rawUrl) throw new Error('Import one URL at a time');
    rawUrl = value;
  };

  const nextValue = (flag: string) => {
    if (index + 1 >= tokens.length) throw new Error(`Missing value after ${flag}`);
    return tokens[++index];
  };

  for (; index < tokens.length; index++) {
    const token = tokens[index];
    if (token === '-X' || token === '--request') {
      explicitMethod = nextValue(token).toUpperCase();
    } else if (token.startsWith('-X') && token.length > 2) {
      explicitMethod = token.slice(2).toUpperCase();
    } else if (token === '-H' || token === '--header') {
      const line = nextValue(token);
      if (line.startsWith('@')) throw new Error('Header files are not supported. Paste each header directly as -H \'Name: value\'.');
      const colon = line.indexOf(':');
      if (colon < 1) throw new Error('Header "' + line + '" needs a name and value, like -H \'Accept: application/json\'.');
      const key = line.slice(0, colon).trim();
      const value = line.slice(colon + 1).trim();
      const lower = key.toLowerCase();
      if (lower === 'authorization') {
        if (/^Bearer\s+/i.test(value)) {
          auth = { type: 'bearer', token: value.replace(/^Bearer\s+/i, ''), username: '', password: '' };
        } else if (/^Basic\s+/i.test(value)) {
          const decoded = decodeBasic(value.replace(/^Basic\s+/i, ''));
          if (decoded === null) throw new Error('The Basic authorization value is not valid base64. Use -u user:password or paste a valid value.');
          const separator = decoded.indexOf(':');
          auth = { type: 'basic', token: '', username: separator < 0 ? decoded : decoded.slice(0, separator),
            password: separator < 0 ? '' : decoded.slice(separator + 1) };
        } else {
          throw new Error('Only Bearer and Basic Authorization headers can be imported. Use the authentication controls for other schemes.');
        }
        warnings.push('The Authorization header was imported into the authentication controls.');
      } else if (lower === 'idempotency-key') {
        idempotency = true;
        warnings.push('The Idempotency-Key header was mapped to the "Send Idempotency-Key" control. CronCoil generates the key value.');
      } else {
        const invalid = headerError(key, value);
        if (invalid) throw new Error(invalid + '. Remove or adjust that header in the cURL command.');
        headers.push([key, value]);
      }
    } else if (token === '-d' || token === '--data' || token === '--data-raw' || token === '--data-binary' || token === '--data-ascii') {
      const value = nextValue(token);
      if (value.startsWith('@') && token !== '--data-raw') throw new Error('Paste the request body directly to import it');
      dataParts.push(value);
    } else if (token === '--data-urlencode') {
      urlencoded = true;
      const value = nextValue(token);
      const equal = value.indexOf('=');
      if (value.slice(0, equal === -1 ? undefined : equal).includes('@')) throw new Error('Paste form values directly to import them');
      dataParts.push(equal === -1 ? encodeURIComponent(value) : value.slice(0, equal + 1) + encodeURIComponent(value.slice(equal + 1)));
    } else if (token === '-u' || token === '--user') {
      const creds = nextValue(token);
      const colon = creds.indexOf(':');
      auth = {
        type: 'basic',
        token: '',
        username: colon >= 0 ? creds.slice(0, colon) : creds,
        password: colon >= 0 ? creds.slice(colon + 1) : '',
      };
    } else if (token === '--url') {
      setUrl(nextValue(token));
    } else if (token === '-L' || token === '--location') {
      follow = true;
    } else if (token === '-m' || token === '--max-time') {
      const seconds = Number(nextValue(token));
      if (Number.isFinite(seconds) && seconds > 0) {
        const milliseconds = Math.round(seconds * 1000);
        timeout = Math.min(Math.max(milliseconds, requestTimeoutBounds.min), requestTimeoutBounds.max);
        if (timeout !== milliseconds) warnings.push(`The imported timeout was adjusted to ${timeout} ms.`);
      }
    } else if (ignoredFlags[token]) {
      warnings.push(ignoredFlags[token]);
    } else if (!token.startsWith('-')) {
      setUrl(token);
    } else {
      throw new Error('Remove unsupported cURL options before importing (' + token + ').');
    }
  }

  if (!rawUrl) throw new Error('No URL found in cURL command');
  let parsedUrl: URL;
  try {
    parsedUrl = new URL(rawUrl);
  } catch {
    throw new Error('Enter a valid URL in the cURL command');
  }
  if (parsedUrl.protocol !== 'https:') throw new Error('CronCoil only accepts HTTPS request URLs. Change ' + parsedUrl.protocol + '// to https://.');
  if (parsedUrl.username || parsedUrl.password) throw new Error('URL credentials are not supported. Use the authentication controls instead.');
  if (parsedUrl.hash) {
    warnings.push('The URL fragment (' + parsedUrl.hash + ') was removed because CronCoil cannot send it.');
    parsedUrl.hash = '';
  }
  if (headers.length > maxHeaders) throw new Error('Too many headers. CronCoil accepts up to ' + maxHeaders + ' request headers.');

  const hasData = dataParts.length > 0;
  const rawBody = dataParts.join('&');
  const contentType = headers.find(([k]) => k.toLowerCase() === 'content-type')?.[1].toLowerCase() ?? '';
  let body: RequestConfig['body'] = { type: 'none', value: '' };
  if (hasData) {
    if (urlencoded || contentType.includes('application/x-www-form-urlencoded')) {
      body = { type: 'form', value: rawBody };
    } else if (contentType.includes('application/json')) {
      try {
        JSON.parse(rawBody);
        body = { type: 'json', value: rawBody };
      } catch {
        body = { type: 'text', value: rawBody };
        warnings.push('The body was marked application/json but is not valid JSON, so it was imported as plain text. Fix the JSON to send it as JSON.');
      }
    } else {
      try {
        JSON.parse(rawBody);
        body = { type: 'json', value: rawBody };
      } catch {
        body = { type: 'text', value: rawBody };
      }
    }
  }

  const candidateMethod = explicitMethod ?? (hasData ? 'POST' : 'GET');
  if (!(curlMethods as readonly string[]).includes(candidateMethod)) throw new Error('Choose a supported HTTP method');
  const method = candidateMethod as RequestConfig['method'];
  if (hasData && (method === 'GET' || method === 'HEAD')) {
    throw new Error(method + ' cannot send a body. Remove the data option or choose a different method.');
  }

  const importedHeaders = headers.filter(([k]) => {
    if (k.toLowerCase() !== 'content-type' || body.type === 'none') return true;
    warnings.push('The Content-Type header was not imported because the body format controls it.');
    return false;
  });

  return {
    method,
    url: parsedUrl.toString(),
    headers: importedHeaders,
    body,
    auth,
    ...(idempotency ? { idempotency } : {}),
    ...(follow !== undefined ? { follow } : {}),
    ...(timeout !== undefined ? { timeout } : {}),
    warnings,
  };
}
