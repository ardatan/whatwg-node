import { STATUS_CODES } from 'node:http';
import { BodyPonyfillInit, PonyfillBody, PonyfillBodyOptions } from './Body.js';
import { PonyfillHeaders, PonyfillHeadersInit } from './Headers.js';

export type ResponsePonyfilInit = PonyfillBodyOptions &
  Omit<ResponseInit, 'headers'> & {
    url?: string | undefined;
    redirected?: boolean | undefined;
    headers?: PonyfillHeadersInit | undefined;
    type?: ResponseType | undefined;
  };

const JSON_CONTENT_TYPE = 'application/json; charset=utf-8';

export class PonyfillResponse<TJSON = any> extends PonyfillBody<TJSON> implements Response {
  headers: Headers;

  constructor(body?: BodyPonyfillInit | null | undefined, init?: ResponsePonyfilInit) {
    super(body || null, init);
    this.headers = new PonyfillHeaders(init?.headers);
    this.status = init?.status || 200;
    this.statusText = init?.statusText ?? STATUS_CODES[this.status] ?? 'OK';
    this.url = init?.url || '';
    this.redirected = init?.redirected || false;
    this.type = init?.type || 'default';

    this.handleContentLengthHeader();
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
    const headers = new PonyfillHeaders(init?.headers ?? {});
    if (headers.get('content-type') == null) {
      headers.set('content-type', JSON_CONTENT_TYPE);
    }
    if (headers.get('content-length') == null) {
      headers.set('content-length', Buffer.byteLength(bodyInit).toString());
    }
    // Read each member, because a spread leaves out the getters of an init like a native `Response`
    return new PonyfillResponse<T>(bodyInit, {
      status: init?.status,
      statusText: init?.statusText,
      url: init?.url,
      redirected: init?.redirected,
      type: init?.type,
      formDataLimits: init?.formDataLimits,
      signal: init?.signal,
      headers,
    } as ResponsePonyfilInit);
  }

  [Symbol.toStringTag] = 'Response';
}
