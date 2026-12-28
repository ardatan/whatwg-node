import { STATUS_CODES } from 'node:http';
import { PassThrough, Readable } from 'node:stream';
import zlib from 'node:zlib';
import type { Dispatcher } from 'undici';
import { fakeRejectPromise } from '@whatwg-node/promise-helpers';
import { getHttpsCheckServerIdentity } from './checkServerIdentity.js';
import { getUndici } from './getUndici.js';
import { PonyfillRequest } from './Request.js';
import { PonyfillResponse } from './Response.js';
import { canUseBufferedUndiciRequest, fetchUndiciBuffered } from './fetchUndiciBuffered.js';
import { DEFAULT_ACCEPT_ENCODING, getHeadersObj, isNodeReadable, shouldRedirect } from './utils.js';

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
  const agent = new undici.Agent(agentOpts);
  // dns → redirect → decompress → agent. Per-request `maxRedirections` overrides
  // redirect (0 = manual/error passthrough, >0 = follow).
  // Skip dns under LEAK_TEST: maxTTL:0 races with null addr records, and the
  // cache timers can pin the Jest isolate under --detectLeaks.
  const decompress = undici.interceptors.decompress({ skipErrorResponses: false });
  if (process.env.LEAK_TEST) {
    return agent.compose(undici.interceptors.redirect(), decompress);
  }
  return agent.compose(
    wrapDnsSkipBracketedIPv6(
      undici.interceptors.dns({
        maxTTL: 10 * 60 * 1000,
      }),
    ),
    undici.interceptors.redirect(),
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

function maxRedirectionsFor(redirect: RequestRedirect | undefined): number {
  // Fetch `follow` mirrors common undici/fetch defaults (20).
  return redirect === 'follow' ? 20 : 0;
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

  let requestUrl: string;
  let parsedUrl: URL;
  try {
    requestUrl = fetchRequest.parsedUrl || fetchRequest.url;
    parsedUrl = undici.parseURL(requestUrl);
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
      if (reason instanceof Error) {
        return reason;
      }
      if (typeof reason === 'string' && reason) {
        return new Error(reason);
      }
      return new Error(fallbackMessage);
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
          // @ts-expect-error undici redirect interceptor reads this from dispatch opts
          maxRedirections: maxRedirectionsFor(fetchRequest.redirect),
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

            // maxRedirections: 0 leaves 3xx to us for Fetch redirect: 'error' | 'manual'.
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

            outputStream.on('drain', () => {
              controller.resume();
            });
            outputStream.on('error', err => {
              controller.abort(abortError(err, 'Response stream error'));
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
            if (!outputStream) {
              return;
            }
            if (!outputStream.write(chunk)) {
              controller.pause();
            }
          },
          onResponseEnd() {
            responseEnded = true;
            removeAbortListener?.();
            outputStream?.end();
            if (!outputStream) {
              releaseEphemeralAgent();
            }
          },
          onResponseError(_controller, error) {
            settleReject(toFetchRejection(error));
            outputStream?.destroy(error);
          },
        },
      );
    } catch (error) {
      settleReject(error);
    }
  });
}
