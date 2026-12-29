import { STATUS_CODES } from 'node:http';
import { BodyPonyfillInit, PonyfillBody, PonyfillBodyOptions } from './Body.js';
import {
  copyHeadersRecord,
  isHeadersLike,
  PonyfillHeaders,
  PonyfillHeadersInit,
} from './Headers.js';

export type ResponsePonyfilInit = PonyfillBodyOptions &
  Omit<ResponseInit, 'headers'> & {
    url?: string | undefined;
    redirected?: boolean | undefined;
    headers?: PonyfillHeadersInit | undefined;
    type?: ResponseType | undefined;
  };

const JSON_CONTENT_TYPE = 'application/json; charset=utf-8';

/** Marks a response made by `Response.json` without an init. Compared by identity. */
const JSON_RESPONSE_INIT: ResponsePonyfilInit = Object.freeze({});

/** New headers with the JSON headers added, so the given init stays unchanged. */
function withJsonHeaders(
  headersInit: PonyfillHeadersInit | undefined,
  contentLength: string,
): PonyfillHeadersInit {
  if (headersInit == null) {
    return {
      'content-type': JSON_CONTENT_TYPE,
      'content-length': contentLength,
    };
  }
  if (Array.isArray(headersInit) || isHeadersLike(headersInit)) {
    const headers = new PonyfillHeaders(headersInit);
    if (headers.get('content-type') == null) {
      headers.set('content-type', JSON_CONTENT_TYPE);
    }
    if (headers.get('content-length') == null) {
      headers.set('content-length', contentLength);
    }
    return headers;
  }
  const record = copyHeadersRecord(headersInit);
  let hasContentType = record['content-type'] != null;
  let hasContentLength = record['content-length'] != null;
  if (!hasContentType || !hasContentLength) {
    for (const key in record) {
      if (record[key] != null) {
        const normalized = key.toLowerCase();
        if (normalized === 'content-type') {
          hasContentType = true;
        } else if (normalized === 'content-length') {
          hasContentLength = true;
        }
      }
    }
    if (!hasContentType) {
      record['content-type'] = JSON_CONTENT_TYPE;
    }
    if (!hasContentLength) {
      record['content-length'] = contentLength;
    }
  }
  return record;
}

export class PonyfillResponse<TJSON = any> extends PonyfillBody<TJSON> implements Response {
  headers: Headers;

  constructor(body?: BodyPonyfillInit | null | undefined, init?: ResponsePonyfilInit) {
    super(body || null, init);
    if (init === JSON_RESPONSE_INIT) {
      // The default headers below then carry the JSON type and the length that is already known
      this._contentType = JSON_CONTENT_TYPE;
    }
    const headersInit = init?.headers;
    if (headersInit == null && this._contentType && this._contentLength) {
      // A record of default headers, which `@whatwg-node/server` writes with a single `writeHead`
      const headers = new PonyfillHeaders({
        'content-type': this._contentType,
        'content-length': this._contentLength.toString(),
      });
      headers._markHeadersInitOwned();
      this.headers = headers;
    } else {
      this.headers = new PonyfillHeaders(headersInit);
      this.handleContentLengthHeader();
    }
    this.status = init?.status || 200;
    this.statusText = init?.statusText ?? STATUS_CODES[this.status] ?? 'OK';
    this.url = init?.url || '';
    this.redirected = init?.redirected || false;
    this.type = init?.type || 'default';
  }

  get ok() {
    return this.status >= 200 && this.status < 300;
  }

  status: number;
  statusText: string;
  url: string;
  redirected: boolean;

  type: ResponseType;

  clone() {
    return this;
  }

  static error() {
    return new PonyfillResponse(null, {
      status: 500,
      statusText: 'Internal Server Error',
    });
  }

  static redirect(url: string, status = 302) {
    let location = url;
    // A relative URL has no base here, so it stays as the Location value.
    // An absolute URL that cannot be parsed is still a TypeError.
    if (/^[a-zA-Z][a-zA-Z\d+.-]*:/.test(url)) {
      try {
        location = new URL(url).href;
      } catch (cause) {
        throw new TypeError(`Failed to parse URL from ${url}`, { cause });
      }
    }
    if (status !== 301 && status !== 302 && status !== 303 && status !== 307 && status !== 308) {
      throw new RangeError(`Invalid status code ${status}`);
    }
    return new PonyfillResponse(null, {
      headers: {
        location,
      },
      status,
      statusText: '',
    });
  }

  static json<T = any>(data: T, init?: ResponsePonyfilInit) {
    const bodyInit = JSON.stringify(data);
    if (!init && bodyInit != null) {
      return new PonyfillResponse<T>(bodyInit, JSON_RESPONSE_INIT);
    }
    const contentLength = Buffer.byteLength(bodyInit).toString();
    if (!init) {
      return new PonyfillResponse<T>(bodyInit, {
        headers: {
          'content-type': JSON_CONTENT_TYPE,
          'content-length': contentLength,
        },
      });
    }
    // Read each member, because a spread leaves out the getters of an init like a native `Response`
    return new PonyfillResponse<T>(bodyInit, {
      status: init.status,
      statusText: init.statusText,
      url: init.url,
      redirected: init.redirected,
      type: init.type,
      formDataLimits: init.formDataLimits,
      signal: init.signal,
      headers: withJsonHeaders(init.headers, contentLength),
    } as ResponsePonyfilInit);
  }

  [Symbol.toStringTag] = 'Response';
}
