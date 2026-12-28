import { Cookie } from './types.js';

export interface ParseOptions {
  decode?: boolean;
}

const decode = decodeURIComponent;
const pairSplitRegExp = /; */;

// Try decoding a string using a decoding function.
function tryDecode(
  str: string,
  decode: ((encodedURIComponent: string) => string) | boolean,
): string {
  try {
    return typeof decode === 'boolean' ? decodeURIComponent(str) : decode(str);
  } catch (e) {
    return str;
  }
}

// Cookies only allow spaces and tabs around names and values. `trim()` also removes others, like a
// non-breaking space, which is part of the name for browsers.
function trimWhitespace(str: string): string {
  let start = 0;
  let end = str.length;
  while (start < end && (str[start] === ' ' || str[start] === '\t')) start++;
  while (end > start && (str[end - 1] === ' ' || str[end - 1] === '\t')) end--;
  return str.slice(start, end);
}

/**
 * Parse a cookie header.
 *
 * Parse the given cookie header string into an object
 * The object has the various cookies as keys(names) => values
 */
export function parse(str: string, options: ParseOptions = {}): Map<string, Cookie> {
  if (typeof str !== 'string') {
    throw new TypeError('argument str must be a string');
  }

  const map = new Map<string, Cookie>();
  const opt = options || {};
  const pairs = str.split(pairSplitRegExp);
  const dec = opt.decode || decode;

  for (let i = 0; i < pairs.length; i++) {
    const pair = pairs[i];
    const eqIdx = pair.indexOf('=');

    // skip things that don't look like key=value
    if (eqIdx < 0) {
      continue;
    }

    const key = trimWhitespace(pair.slice(0, eqIdx));
    let val = trimWhitespace(pair.slice(eqIdx + 1));

    // quoted values
    if (val[0] === '"') {
      val = val.slice(1, -1);
    }

    const cookiesPerKey = map.get(key);
    if (!cookiesPerKey) {
      map.set(key, { name: key, value: tryDecode(val, dec) });
    }
  }

  return map;
}
