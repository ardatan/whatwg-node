import type { BodyPonyfillInit } from './Body.js';
import { PonyfillHeaders } from './Headers.js';
import { PonyfillRequest, RequestPonyfillInit } from './Request.js';
import type { PonyfillResponse } from './Response.js';
import { PonyfillURL } from './URL.js';

// https://fetch.spec.whatwg.org/#http-redirect-fetch step 7
export const MAX_REDIRECTS = 20;
const redirectCounts = new WeakMap<PonyfillRequest, number>();

// https://fetch.spec.whatwg.org/#cors-non-wildcard-request-header-name
const CROSS_ORIGIN_REMOVED_HEADERS = [
  'authorization',
  'proxy-authorization',
  'cookie',
  'cookie2',
  'host',
] as const;

const REQUEST_BODY_HEADERS = [
  'content-encoding',
  'content-language',
  'content-location',
  'content-type',
  'content-length',
] as const;

function shouldRewriteRedirectMethod(statusCode: number | undefined, method: string): boolean {
  return (
    ((statusCode === 301 || statusCode === 302) && method === 'POST') ||
    (statusCode === 303 && method !== 'GET' && method !== 'HEAD')
  );
}

function headersForRedirect(source: Headers, omit: ReadonlySet<string>): PonyfillHeaders {
  const headers = new PonyfillHeaders();
  source.forEach((value, key) => {
    if (!omit.has(key.toLowerCase())) {
      headers.append(key, value);
    }
  });
  return headers;
}

const REPLAYABLE_BODY_TYPES = new Set(['String', 'Blob', 'FormData']);

function replayableRedirectBody(fetchRequest: PonyfillRequest): {
  body: BodyPonyfillInit | null;
  dropContentType: boolean;
} {
  const bodyInit = fetchRequest['bodyInit'] as BodyPonyfillInit | null | undefined;
  const bodyType = fetchRequest['bodyType'] as string | undefined;
  const buffer = fetchRequest['_buffer'] as Buffer | undefined;
  if (bodyInit == null && buffer == null) {
    return { body: null, dropContentType: false };
  }
  if (buffer != null) {
    return { body: buffer as BodyPonyfillInit, dropContentType: false };
  }
  if (bodyType != null && REPLAYABLE_BODY_TYPES.has(bodyType)) {
    return { body: bodyInit ?? null, dropContentType: bodyType === 'FormData' };
  }
  throw new TypeError('Request body cannot be replayed across redirects');
}

export function createRedirectRequest<TRequestJSON>(
  fetchRequest: PonyfillRequest<TRequestJSON>,
  redirectedUrl: URL,
  statusCode: number | undefined,
): PonyfillRequest<TRequestJSON> {
  const crossOrigin = redirectedUrl.origin !== fetchRequest.parsedUrl.origin;
  if (
    crossOrigin &&
    fetchRequest.mode === 'cors' &&
    (redirectedUrl.username !== '' || redirectedUrl.password !== '')
  ) {
    throw new TypeError('URL cannot contain credentials for request mode "cors"');
  }
  const rewriteMethod = shouldRewriteRedirectMethod(statusCode, fetchRequest.method);
  const replayed = rewriteMethod
    ? { body: null, dropContentType: false }
    : replayableRedirectBody(fetchRequest);

  const omit = new Set<string>();
  if (crossOrigin) {
    for (const headerName of CROSS_ORIGIN_REMOVED_HEADERS) {
      omit.add(headerName);
    }
  }
  if (rewriteMethod) {
    for (const headerName of REQUEST_BODY_HEADERS) {
      omit.add(headerName);
    }
  }
  if (replayed.dropContentType) {
    omit.add('content-type');
  }
  const headers = headersForRedirect(fetchRequest.headers, omit);

  const redirectInit: RequestPonyfillInit = {
    method: rewriteMethod ? 'GET' : fetchRequest.method,
    headers,
    body: replayed.body,
    redirect: fetchRequest.redirect,
    credentials: fetchRequest.credentials,
    mode: fetchRequest.mode,
    cache: fetchRequest.cache,
    integrity: fetchRequest.integrity,
    keepalive: fetchRequest.keepalive,
    referrer: fetchRequest.referrer,
    referrerPolicy: fetchRequest.referrerPolicy,
    duplex: fetchRequest.duplex,
    ...(fetchRequest.headersSerializer
      ? { headersSerializer: fetchRequest.headersSerializer }
      : {}),
    ...(fetchRequest.agent != null ? { agent: fetchRequest.agent } : {}),
    ...(fetchRequest._signal ? { signal: fetchRequest._signal } : {}),
  };

  return new PonyfillRequest(redirectedUrl, redirectInit);
}

export function followHttpRedirect<TResponseJSON = unknown, TRequestJSON = unknown>(
  fetchRequest: PonyfillRequest<TRequestJSON>,
  location: string,
  statusCode: number | undefined,
  fetchImpl: (request: PonyfillRequest<TRequestJSON>) => Promise<PonyfillResponse<TResponseJSON>>,
): Promise<PonyfillResponse<TResponseJSON>> {
  const redirectCount = redirectCounts.get(fetchRequest) ?? 0;
  if (redirectCount >= MAX_REDIRECTS) {
    const redirectError = new TypeError(
      `Fetch failed: Maximum number of redirects (${MAX_REDIRECTS}) reached`,
    );
    (redirectError as TypeError & { code: string }).code = 'TooManyRedirects';
    return Promise.reject(redirectError);
  }
  let redirectedUrl: URL;
  try {
    redirectedUrl = new PonyfillURL(location, fetchRequest.parsedUrl || fetchRequest.url);
  } catch (error) {
    return Promise.reject(error);
  }
  let redirectRequest: PonyfillRequest<TRequestJSON>;
  try {
    redirectRequest = createRedirectRequest(fetchRequest, redirectedUrl, statusCode);
  } catch (error) {
    return Promise.reject(error);
  }
  redirectCounts.set(redirectRequest, redirectCount + 1);
  return fetchImpl(redirectRequest).then(redirectResponse => {
    redirectResponse.redirected = true;
    return redirectResponse;
  });
}
