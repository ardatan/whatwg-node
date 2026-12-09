import { STATUS_CODES } from 'node:http';
import { pipeline, type Readable } from 'node:stream';
import zlib from 'node:zlib';
import type { Dispatcher } from 'undici';
import { fakeRejectPromise } from '@whatwg-node/promise-helpers';
import type { UndiciModule } from './getUndici.js';
import { PonyfillRequest } from './Request.js';
import { PonyfillResponse } from './Response.js';
import { shouldRedirect } from './utils.js';

const ENABLE_BUFFERED_KEY = Symbol.for('whatwg-node.enable-undici-buffered');

function isStreamedContentType(contentType: string | undefined): boolean {
  return (
    !!contentType &&
    (contentType.includes('text/event-stream') || contentType.includes('multipart/'))
  );
}

function decompressor(encoding: string | undefined) {
  switch (encoding) {
    case 'x-gzip':
    case 'gzip':
      return zlib.createGunzip();
    case 'x-deflate':
    case 'deflate':
      return zlib.createInflate();
    case 'x-deflate-raw':
    case 'deflate-raw':
      return zlib.createInflateRaw();
    case 'br':
      return zlib.createBrotliDecompress();
    case 'zstd':
      return zlib.createZstdDecompress?.();
  }
  return undefined;
}

function stripWireBodyHeaders(headers: Record<string, string | string[] | undefined>) {
  delete headers['content-encoding'];
  delete headers['content-length'];
}

function headerValue(headers: Record<string, string | string[] | undefined>, name: string): string | undefined {
  const v = headers[name];
  return Array.isArray(v) ? v[0] : v;
}

function maxRedirectionsFor(redirect: RequestRedirect | undefined): number {
  return redirect === 'follow' ? 20 : 0;
}

export function canUseBufferedUndiciRequest(
  fetchRequest: PonyfillRequest,
  body: string | Buffer | Readable | null,
): body is string | Buffer | null {
  const enabled =
    (globalThis as Record<symbol, unknown>)[ENABLE_BUFFERED_KEY] === true ||
    process.env.WHATWG_NODE_UNDICI_BUFFERED === '1';
  if (!enabled || process.env.LEAK_TEST) {
    return false;
  }
  if (body != null && typeof body !== 'string' && !Buffer.isBuffer(body)) {
    return false;
  }
  const url = fetchRequest.parsedUrl?.href ?? fetchRequest.url;
  return url.startsWith('http:') || url.startsWith('https:');
}

export function fetchUndiciBuffered<TResponseJSON = any, TRequestJSON = any>(
  fetchRequest: PonyfillRequest<TRequestJSON>,
  ctx: {
    undici: UndiciModule;
    headers: Record<string, string>;
    signal: AbortSignal | undefined;
    body: string | Buffer | null;
    dispatcher: Dispatcher;
    releaseEphemeralAgent: () => void;
  },
): Promise<PonyfillResponse<TResponseJSON>> {
  const { undici, headers, signal, body, dispatcher, releaseEphemeralAgent } = ctx;

  if (signal?.aborted) {
    return fakeRejectPromise(signal.reason ?? new Error('The operation was aborted.'));
  }

  const requestUrl = fetchRequest.parsedUrl?.href ?? fetchRequest.url;
  const method = fetchRequest.method as Dispatcher.HttpMethod;

  return undici
    .request(requestUrl, {
      method,
      headers,
      body: body ?? undefined,
      signal,
      dispatcher,
      maxRedirections: maxRedirectionsFor(fetchRequest.redirect),
    })
    .then(async res => {
      const status = res.statusCode;
      const resHeaders = { ...res.headers };
      const contentType = headerValue(resHeaders, 'content-type');
      const contentEncoding = headerValue(resHeaders, 'content-encoding');
      const location = headerValue(resHeaders, 'location');
      const redirected =
        Array.isArray((res as { context?: { history?: unknown[] } }).context?.history) &&
        ((res as { context?: { history?: unknown[] } }).context?.history?.length ?? 0) > 0;

      if (fetchRequest.redirect === 'error' && location && shouldRedirect(status)) {
        res.body.resume();
        throw new TypeError('Redirects are not allowed');
      }

      if (status === 204 || status === 205 || status === 304 || method === 'HEAD') {
        res.body.resume();
        const response = new PonyfillResponse(null, {
          status,
          statusText: STATUS_CODES[status] ?? '',
          headers: resHeaders as Record<string, string>,
          url: fetchRequest.url,
          signal,
        });
        response.redirected = redirected;
        releaseEphemeralAgent();
        return response;
      }

      let responseBody: Buffer | Readable | null;
      if (isStreamedContentType(contentType)) {
        const stream = decompressor(contentEncoding);
        responseBody = stream ? pipeline(res.body, stream, () => {}) : (res.body as Readable);
      } else {
        const bytes = await res.body.bytes();
        responseBody = Buffer.from(bytes);
        stripWireBodyHeaders(resHeaders);
      }

      const response = new PonyfillResponse(responseBody, {
        status,
        statusText: STATUS_CODES[status] ?? '',
        headers: resHeaders as Record<string, string>,
        url: fetchRequest.url,
        signal,
      });
      response.redirected = redirected;
      releaseEphemeralAgent();
      return response;
    })
    .catch(error => {
      releaseEphemeralAgent();
      if (signal?.aborted) {
        throw signal.reason ?? error;
      }
      throw error;
    });
}