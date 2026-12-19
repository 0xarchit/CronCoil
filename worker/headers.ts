// Shared request-header policy for Worker configuration validation and the bundled HTTP proxy relay.
export const MAX_CONFIG_HEADERS = 24;
export const MAX_HEADER_NAME = 100;
export const MAX_HEADER_VALUE = 2048;

const headerName = /^[!#$%&'*+.^_`|~0-9A-Za-z-]+$/;
const headerValue = /^[\t\x20-\x7e]*$/;
// Headers reserved by the transport, proxy routing, or the relay itself.
const transportReserved = /^(?:host|proxy-.*|connection|content-length|transfer-encoding|upgrade|te|trailer|keep-alive|forwarded|x-forwarded-.*|cf-.*|cookie|expect|accept-encoding)$/i;
// Worker request controls own these headers instead of user-supplied header tuples.
const configurationReserved = /^(?:authorization|idempotency-key)$/i;

export function headerPolicyError(name: string, value: string, configured = true): string | null {
  if (!headerName.test(name) || name.length > MAX_HEADER_NAME) return 'Invalid request header name';
  if (!headerValue.test(value) || value.length > MAX_HEADER_VALUE) return 'Invalid request header value';
  if (transportReserved.test(name)) {
    return 'Request header "' + name + '" is controlled by the HTTP transport or proxy relay';
  }
  if (configured && configurationReserved.test(name)) {
    return 'Configure request header "' + name + '" with the authentication or idempotency controls instead';
  }
  return null;
}
