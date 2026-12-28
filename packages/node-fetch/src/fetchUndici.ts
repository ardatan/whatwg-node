import { STATUS_CODES } from 'node:http';
import { PassThrough, Readable } from 'node:stream';
import zlib from 'node:zlib';
import type { Dispatcher } from 'undici';
import { fakeRejectPromise } from '@whatwg-node/promise-helpers';
import { getHttpsCheckServerIdentity } from './checkServerIdentity.js';
import { createEnvHttpProxyDispatcher } from './httpEnvProxy.js';
import { followHttpRedirect } from './httpRedirect.js';
import { getUndici } from './getUndici.js';
import { PonyfillRequest } from './Request.js';
import { PonyfillResponse } from './Response.js';
import { canUseBufferedUndiciRequest, fetchUndiciBuffered } from './fetchUndiciBuffered.js';
import {
  DEFAULT_ACCEPT_ENCODING,
  destroyOnAbort,
  getHeadersObj,
  isNodeReadable,
  shouldRedirect,
} from './utils.js';

let sharedAgent: Dispatcher | undefined;
const ephemeralAgents = new Set<Dispatcher>();
const pendingAgentTeardowns = new Set<Promise<void>>();

async function teardownDispatcher(dispatcher: Dispatcher): Promise<void> {
  try {
    await dispatcher.close();
  } catch {
    // ignore
  }
  try {
    await dispatcher.destroy();
  } catch {
    // ignore
  }
}

function trackTeardown(dispatcher: Dispatcher): Promise<void> {
  const job = teardownDispatcher(dispatcher).finally(() => {
    pendingAgentTeardowns.delete(job);
  });
  pendingAgentTeardowns.add(job);
  return job;
}

/** Close shared / ephemeral undici agents (leak tests / suite teardown). */
export async function closeSharedUndiciAgent(): Promise<void> {
  const agent = sharedAgent;
  sharedAgent = undefined;
  const pending = [...ephemeralAgents];
  ephemeralAgents.clear();

  for (const dispatcher of [agent, ...pending]) {
    if (dispatcher) {
      trackTeardown(dispatcher);
    }
  }
  await Promise.all([...pendingAgentTeardowns]);
}

function wrapDnsSkipBracketedIPv6(
  dnsInterceptor: Dispatcher.DispatcherComposeInterceptor,
): Dispatcher.DispatcherComposeInterceptor {
  // Node 25+ keeps brackets in URL.hostname for IPv6 (`[::1]`). undici's dns
  // interceptor uses `isIP(hostname)` which fails on bracketed forms and then
  // `dns.lookup('[::1]')` throws ENOTFOUND. Skip the interceptor for those hosts.
  return dispatch => {
    const withDns = dnsInterceptor(dispatch);
    return (opts, handler) => {
      if (opts.origin != null) {
        const origin = opts.origin instanceof URL ? opts.origin : new URL(String(opts.origin));
        if (origin.hostname.startsWith('[')) {
          return dispatch(opts, handler);
        }
      }
      return withDns(opts, handler);
    };
  };
}

function createComposedAgent(): Dispatcher {
  const undici = getUndici();
  if (!undici) {
    throw new Error('undici is not available');
  }
  // allowH2 defaults to true in undici; only override TLS identity when this
  // Node build still has the IPv6 IP-SAN regression (same as fetchNodeHttp).
  const checkServerIdentity = getHttpsCheckServerIdentity();
  const agentOpts: Record<string, unknown> = checkServerIdentity
    ? {
        connect: {
          checkServerIdentity,
        },
      }
    : {};
  if (process.env.LEAK_TEST) {
    // Prefer short-lived sockets so --detectLeaks does not retain keep-alive pools.
    agentOpts.connections = 1;
    agentOpts.pipelining = 0;
    agentOpts.keepAliveTimeout = 1;
    agentOpts.keepAliveMaxTimeout = 1;
  }
  const baseDispatcher = createEnvHttpProxyDispatcher(agentOpts) ?? new undici.Agent(agentOpts);
  // Fetch redirect semantics are applied in fetchUndici (shared with node:http).
  const decompress = undici.interceptors.decompress({ skipErrorResponses: false });
  if (process.env.LEAK_TEST) {
    return baseDispatcher.compose(decompress);
  }
  return baseDispatcher.compose(
    wrapDnsSkipBracketedIPv6(
      undici.interceptors.dns({
        maxTTL: 10 * 60 * 1000,
      }),
    ),
    decompress,
  );
}

function stripWireBodyHeaders(headers: Record<string, string | string[] | undefined>) {
  delete headers['content-encoding'];
  delete headers['content-length'];
}

function toFetchRejection(error: unknown): unknown {
  if (error instanceof Error && error.name === 'InvalidArgumentError') {
    return new TypeError(error.message, { cause: error });
  }
  return error;
}

function normalizeUndiciStreamError(error: unknown): Error {
  if (!(error instanceof Error)) {
    return new Error(String(error));
  }
  let current: Error | undefined = error;
  for (let depth = 0; depth < 5 && current; depth++) {
    const code = (current as NodeJS.ErrnoException).code;
    if (code === 'ECONNRESET') {
      const reset = new Error(current.message, { cause: error }) as NodeJS.ErrnoException;
      reset.code = 'ECONNRESET';
      return reset;
    }
    current = (current as Error & { cause?: Error }).cause;
  }
  if ((error as NodeJS.ErrnoException).code === 'UND_ERR_SOCKET') {
    const reset = new Error(error.message, { cause: error }) as NodeJS.ErrnoException;
    reset.code = 'ECONNRESET';
    return reset;
  }
  return error;
}

function toAbortError(reason: unknown, fallbackMessage: string): Error {
  if (reason instanceof Error && reason.name === 'AbortError') {
    return reason;
  }
  const message =
    reason instanceof Error && reason.message
      ? reason.message
      : fallbackMessage || 'The operation was aborted';
  const err = new Error(message);
  err.name = 'AbortError';
  return err;
}

function getAgent(): { dispatcher: Dispatcher; ephemeral: boolean } {
  // Leak tests use a fresh agent per request so pools are not retained in the
  // module-level singleton after the suite ends.
  if (process.env.LEAK_TEST) {
    const dispatcher = createComposedAgent();
    ephemeralAgents.add(dispatcher);
    return { dispatcher, ephemeral: true };
  }
  if (!sharedAgent) {
    sharedAgent = createComposedAgent();
  }
  return { dispatcher: sharedAgent, ephemeral: false };
}

/**
 * `interceptors.decompress` does not handle deflate-raw; keep a tiny fallback.
 */
function createDeflateRawFallback(contentEncoding: string | string[] | undefined) {
  const encoding = Array.isArray(contentEncoding)
    ? contentEncoding[0]
    : contentEncoding?.split(',')[0]?.trim();
  if (encoding === 'deflate-raw' || encoding === 'x-deflate-raw') {
    return zlib.createInflateRaw();
  }
  return undefined;
}

function getRequestBody(fetchRequest: PonyfillRequest): string | Buffer | Readable | null {
  if (fetchRequest['_buffer'] != null) {
    return fetchRequest['_buffer'] as Buffer;
  }
  if (fetchRequest['bodyType'] === 'String') {
    return fetchRequest['bodyInit'] as string;
  }
  if (fetchRequest.body == null) {
    return null;
  }
  return isNodeReadable(fetchRequest.body)
    ? (fetchRequest.body as Readable)
    : Readable.from(fetchRequest.body);
}

export function fetchUndici<TResponseJSON = any, TRequestJSON = any>(
  fetchRequest: PonyfillRequest<TRequestJSON>,
): Promise<PonyfillResponse<TResponseJSON>> {
  const undici = getUndici();
  if (!undici) {
    return fakeRejectPromise(new Error('undici is not available'));
  }

  const headersSerializer: typeof getHeadersObj =
    (fetchRequest.headersSerializer as any) || getHeadersObj;
  const headers = headersSerializer(fetchRequest.headers);
  headers['accept-encoding'] ||= DEFAULT_ACCEPT_ENCODING;
  if (headers['user-agent'] == null && headers['User-Agent'] == null) {
    headers['user-agent'] = 'node';
  }

  let signal: AbortSignal | undefined;
  if (fetchRequest._signal === null) {
    signal = undefined;
  } else if (fetchRequest._signal) {
    signal = fetchRequest._signal;
  }

  if (signal?.aborted) {
    return fakeRejectPromise(signal.reason ?? new Error('The operation was aborted.'));
  }

  let parsedUrl: URL;
  try {
    parsedUrl = fetchRequest.parsedUrl ?? undici.parseURL(fetchRequest.url);
  } catch (error) {
    return fakeRejectPromise(error);
  }
  const body = getRequestBody(fetchRequest);
  const { dispatcher, ephemeral } = getAgent();

  if (canUseBufferedUndiciRequest(fetchRequest, body)) {
    let released = false;
    const releaseEphemeralAgent = () => {
      if (!ephemeral || released) {
        return;
      }
      released = true;
      ephemeralAgents.delete(dispatcher);
      trackTeardown(dispatcher).catch(() => undefined);
    };
    return fetchUndiciBuffered(fetchRequest, {
      undici,
      headers,
      signal,
      body,
      dispatcher,
      releaseEphemeralAgent,
    });
  }

  return new Promise<PonyfillResponse<TResponseJSON>>((resolve, reject) => {
    let outputStream: PassThrough | undefined;
    let settled = false;
    let redirectHistory: URL[] | undefined;
    let responseEnded = false;
    let pendingRedirect: { location: string; statusCode: number } | undefined;
    let dispatchController: Dispatcher.DispatchController | undefined;
    let removeAbortListener: (() => void) | undefined;
    let released = false;

    function releaseEphemeralAgent() {
      if (!ephemeral || released) {
        return;
      }
      released = true;
      ephemeralAgents.delete(dispatcher);
      trackTeardown(dispatcher).catch(() => undefined);
    }

    function abortError(reason: unknown, fallbackMessage: string): Error {
      return toAbortError(reason, fallbackMessage);
    }

    function settleReject(error: unknown) {
      removeAbortListener?.();
      if (settled) {
        outputStream?.destroy(abortError(error, 'Request failed'));
        releaseEphemeralAgent();
        return;
      }
      settled = true;
      releaseEphemeralAgent();
      reject(error);
    }

    function settleResolve(response: PonyfillResponse<TResponseJSON>) {
      if (settled) {
        return;
      }
      settled = true;
      // Keep the abort listener until the body finishes so mid-stream
      // AbortSignal still tears down the undici connection / output stream.
      resolve(response);
    }

    if (signal) {
      const onAbort = () => {
        // Preserve AbortSignal.reason for the fetch rejection (WPT); undici
        // DispatchController.abort requires an Error instance.
        const reason = signal.reason ?? new Error('The operation was aborted.');
        removeAbortListener?.();
        dispatchController?.abort(abortError(reason, 'The operation was aborted.'));
        outputStream?.destroy(abortError(reason, 'The operation was aborted.'));
        settleReject(reason);
      };
      signal.addEventListener('abort', onAbort, { once: true });
      removeAbortListener = () => signal.removeEventListener('abort', onAbort);
    }

    try {
      dispatcher.dispatch(
        {
          origin: parsedUrl.origin,
          path: parsedUrl.search ? `${parsedUrl.pathname}${parsedUrl.search}` : parsedUrl.pathname,
          method: fetchRequest.method as Dispatcher.HttpMethod,
          headers,
          body: body ?? undefined,
          // @ts-expect-error undici reads maxRedirections from dispatch opts for redirect interceptor
          maxRedirections: 0,
        },
        {
          onRequestStart(controller, context) {
            dispatchController = controller;
            if (Array.isArray(context?.history)) {
              redirectHistory = context.history as URL[];
            }
            if (signal?.aborted) {
              controller.abort(abortError(signal.reason, 'The operation was aborted.'));
            }
          },
          onResponseStart(controller, statusCode, responseHeaders, statusMessage) {
            if (statusCode < 200) {
              return;
            }

            const locationHeader = responseHeaders.location;
            const location = Array.isArray(locationHeader) ? locationHeader[0] : locationHeader;

            if (
              fetchRequest.redirect === 'follow' &&
              location &&
              shouldRedirect(statusCode)
            ) {
              pendingRedirect = { location, statusCode };
              return;
            }

            if (fetchRequest.redirect === 'error' && location && shouldRedirect(statusCode)) {
              const redirectError = new TypeError('Redirects are not allowed');
              settleReject(redirectError);
              controller.abort(redirectError);
              return;
            }

            const rawDeflate = createDeflateRawFallback(responseHeaders['content-encoding']);
            outputStream = rawDeflate || new PassThrough();
            const responseHeadersOut = { ...responseHeaders } as Record<string, string>;
            if (rawDeflate) {
              stripWireBodyHeaders(responseHeadersOut);
            }

            // Response may already be resolved; still honor later aborts.
            if (signal?.aborted) {
              const reason = signal.reason ?? new Error('The operation was aborted.');
              controller.abort(abortError(reason, 'The operation was aborted.'));
              outputStream.destroy(abortError(reason, 'The operation was aborted.'));
              settleReject(reason);
              return;
            }

            if (signal) {
              destroyOnAbort(outputStream, signal);
            }
            outputStream.on('drain', () => {
              controller.resume();
            });
            outputStream.on('error', err => {
              controller.abort(normalizeUndiciStreamError(err));
            });
            outputStream.on('close', () => {
              if (!responseEnded && !outputStream!.readableEnded) {
                dispatchController?.abort(new Error('Response body closed'));
              }
              releaseEphemeralAgent();
            });
            let statusText = statusMessage || STATUS_CODES[statusCode];
            if (statusText == null) {
              statusText = '';
            }

            const redirected = (redirectHistory?.length ?? 0) > 1;
            const responseUrl =
              redirectHistory && redirectHistory.length > 0
                ? redirectHistory[redirectHistory.length - 1]!.href
                : fetchRequest.url;
            const response = new PonyfillResponse(outputStream, {
              status: statusCode,
              statusText,
              headers: rawDeflate ? responseHeadersOut : (responseHeaders as Record<string, string>),
              url: responseUrl,
              signal,
            });
            response.redirected = redirected;
            settleResolve(response);
          },
          onResponseData(controller, chunk) {
            if (pendingRedirect) {
              return;
            }
            if (!outputStream) {
              return;
            }
            if (!outputStream.write(chunk)) {
              controller.pause();
            }
          },
          onResponseEnd() {
            responseEnded = true;
            if (pendingRedirect) {
              removeAbortListener?.();
              const { location, statusCode: redirectStatus } = pendingRedirect;
              pendingRedirect = undefined;
              releaseEphemeralAgent();
              followHttpRedirect(fetchRequest, location, redirectStatus, fetchUndici)
                .then(settleResolve)
                .catch(err => settleReject(toFetchRejection(err)));
              return;
            }
            removeAbortListener?.();
            outputStream?.end();
            if (!outputStream) {
              releaseEphemeralAgent();
            }
          },
          onResponseError(_controller, error) {
            const rejection = normalizeUndiciStreamError(toFetchRejection(error) as Error);
            if (outputStream) {
              outputStream.destroy(rejection);
            } else {
              settleReject(rejection);
            }
          },
        },
      );
    } catch (error) {
      settleReject(error);
    }
  });
}
