import type { Cookie, CookieListItem } from './types.js';

// A semicolon ends an attribute, and control characters are not allowed in a cookie
// eslint-disable-next-line no-control-regex
const INVALID_CHARS_RE = /[;\0-\x08\n-\x1f\x7f]/;

export function assertValidCookie({ name, domain, path }: CookieListItem | Cookie) {
  if (name && (name.includes('=') || INVALID_CHARS_RE.test(name))) {
    throw new TypeError(`Cookie name contains invalid characters: ${JSON.stringify(name)}`);
  }
  if (domain && INVALID_CHARS_RE.test(domain)) {
    throw new TypeError(`Cookie domain contains invalid characters: ${JSON.stringify(domain)}`);
  }
  if (path && INVALID_CHARS_RE.test(path)) {
    throw new TypeError(`Cookie path contains invalid characters: ${JSON.stringify(path)}`);
  }
}
