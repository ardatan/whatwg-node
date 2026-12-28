import { STATUS_CODES } from 'node:http';
import { pipeline, Readable, type Readable as ReadableType } from 'node:stream';
import zlib from 'node:zlib';
import type { Dispatcher } from 'undici';
import { fakeRejectPromise } from '@whatwg-node/promise-helpers';
import type { BodyPonyfillInit } from './Body.js';
import type { UndiciModule } from './getUndici.js';
import { followHttpRedirect } from './httpRedirect.js';
import { PonyfillRequest } from './Request.js';
import { PonyfillResponse } from './Response.js';
import { shouldRedirect } from './utils.js';

const ENABLE_BUFFERED_KEY = Symbol.for('whatwg-node.enable-undici-buffered');

function isStreamedContentType(contentType: string | undefined): boolean {
  if (!contentType) {
    return false;
  }
  const base = contentType.split(';')[0]?.trim().toLowerCase() ?? '';
  return base === 'text/event-stream' || base.startsWith('multipart/');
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

function inflateBufferedBytes(bytes: Buffer, contentEncoding: string | undefined): Promise<Buffer> {
  const dec = decompressor(contentEncoding);
  if (!dec) {
    return Promise.resolve(bytes);
  }
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    Readable.from(bytes)
      .pipe(dec)
      .on('data', chunk => chunks.push(chunk as Buffer))
      .on('end', () => resolve(Buffer.concat(chunks)))
      .on('error', reject);
  });
}

function redirectMeta(
  fetchRequestUrl: string,
  res: { context?: { history?: URL[] } },
): { redirected: boolean; url: string } {
  const history = res.context?.history;
  const redirected = (history?.length ?? 0) > 1;
  const url = history?.length ? history[history.length - 1]!.href : fetchRequestUrl;
  return { redirected, url };
}

function headerValue(
  headers: Record<string, string | string[] | undefined>,
  name: string,
): string | undefined {
  const v = headers[name];
  return Array.isArray(v) ? v[0] : v;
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
      maxRedirections: 0,
    })
    .then(async res => {
      const status = res.statusCode;
      const resHeaders = { ...res.headers };
      const contentType = headerValue(resHeaders, 'content-type');
      const contentEncoding = headerValue(resHeaders, 'content-encoding');
      const location = headerValue(resHeaders, 'location');

      if (fetchRequest.redirect === 'follow' && location && shouldRedirect(status)) {
        res.body.resume();
        releaseEphemeralAgent();
        return followHttpRedirect(fetchRequest, location, status, req =>
          import('./fetchUndici.js').then(m => m.fetchUndici(req)),
        );
      }

      const { redirected, url: responseUrl } = redirectMeta(
        requestUrl,
        res as { context?: { history?: URL[] } },
      );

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
          url: responseUrl,
          signal,
        });
        response.redirected = redirected;
        releaseEphemeralAgent();
        return response;
      }

      let responseBody: Buffer | ReadableType | null;
      if (isStreamedContentType(contentType)) {
        const stream = decompressor(contentEncoding);
        if (stream) {
          stripWireBodyHeaders(resHeaders);
          responseBody = pipeline(res.body, stream, () => {}) as unknown as ReadableType;
        } else {
          responseBody = res.body as ReadableType;
        }
      } else {
        let bytes: Buffer = Buffer.from(await res.body.bytes());
        if (contentEncoding === 'deflate-raw' || contentEncoding === 'x-deflate-raw') {
          bytes = await inflateBufferedBytes(bytes, contentEncoding);
        }
        responseBody = bytes as Buffer<ArrayBuffer>;
        stripWireBodyHeaders(resHeaders);
      }

      const response = new PonyfillResponse(responseBody as BodyPonyfillInit, {
        status,
        statusText: STATUS_CODES[status] ?? '',
        headers: resHeaders as Record<string, string>,
        url: responseUrl,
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
      if (error instanceof Error && error.name === 'InvalidArgumentError') {
        throw new TypeError(error.message, { cause: error });
      }
      throw error;
    });
}
