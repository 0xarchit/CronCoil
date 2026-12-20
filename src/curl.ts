import type { RequestConfig } from './model';
const curlMethods = ['GET', 'POST', 'PUT', 'PATCH', 'DELETE', 'HEAD', 'OPTIONS'] as const;

export interface ParsedCurl {
  method: RequestConfig['method'];
  url: string;
  headers: [string, string][];
  query: [string, string][];
  body: RequestConfig['body'];
  auth: RequestConfig['auth'];
  follow?: boolean;
  timeout?: number;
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
  let urlencoded = false;
  let auth: RequestConfig['auth'] = { type: 'none', token: '', username: '', password: '' };
  let follow: boolean | undefined;
  let timeout: number | undefined;
  const setUrl = (value: string) => {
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
      const colon = line.indexOf(':');
      if (colon > 0) {
        const key = line.slice(0, colon).trim();
        const value = line.slice(colon + 1).trim();
        if (key.toLowerCase() === 'authorization' && /^Bearer\s+/i.test(value)) {
          auth = { type: 'bearer', token: value.replace(/^Bearer\s+/i, ''), username: '', password: '' };
        } else {
          headers.push([key, value]);
        }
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
      if (Number.isFinite(seconds) && seconds > 0) timeout = Math.min(Math.max(Math.round(seconds * 1000), 1000), 25000);
    } else if (!token.startsWith('-')) {
      setUrl(token);
    } else {
      throw new Error('Remove unsupported cURL options before importing');
    }
  }

  if (!rawUrl) throw new Error('No URL found in cURL command');
  let parsedUrl: URL;
  try {
    parsedUrl = new URL(rawUrl);
  } catch {
    throw new Error('Enter a valid URL in the cURL command');
  }
  const query: [string, string][] = [];
  for (const [k, v] of parsedUrl.searchParams.entries()) query.push([k, v]);
  parsedUrl.search = '';

  const rawBody = dataParts.join('&');
  const contentType = headers.find(([k]) => k.toLowerCase() === 'content-type')?.[1].toLowerCase() ?? '';
  let body: RequestConfig['body'] = { type: 'none', value: '' };
  if (rawBody) {
    if (urlencoded || contentType.includes('application/x-www-form-urlencoded')) {
      body = { type: 'form', value: rawBody };
    } else if (contentType.includes('application/json')) {
      body = { type: 'json', value: rawBody };
    } else {
      try {
        JSON.parse(rawBody);
        body = { type: 'json', value: rawBody };
      } catch {
        body = { type: 'text', value: rawBody };
      }
    }
  }

  const candidateMethod = explicitMethod ?? (rawBody ? 'POST' : 'GET');
  if (!(curlMethods as readonly string[]).includes(candidateMethod)) throw new Error('Choose a supported HTTP method');
  const method = candidateMethod as RequestConfig['method'];

  return {
    method,
    url: parsedUrl.toString(),
    headers: headers.filter(([k]) => k.toLowerCase() !== 'content-type' || body.type === 'none'),
    query,
    body,
    auth,
    ...(follow !== undefined ? { follow } : {}),
    ...(timeout !== undefined ? { timeout } : {}),
  };
}
