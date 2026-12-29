import http, { STATUS_CODES } from 'node:http';
import https from 'node:https';
import { getDefaultHighWaterMark, Readable, type Transform } from 'node:stream';
import zlib from 'node:zlib';
import { createBundledProxyDispatcher } from './bundledUndiciProxy.js';
import { getHttpsCheckServerIdentity } from './checkServerIdentity.js';
import {
  createRedirectRequest,
  fetchNodeHttp,
  MAX_REDIRECTS,
  redirectCounts,
} from './fetchNodeHttp.js';
import type {
  UndiciController,
  UndiciDispatcher,
  UndiciHeaders,
  UndiciModule,
  UndiciTransport,
} from './getUndici.js';
import { copyHeadersRecord } from './Headers.js';
import type { PonyfillRequest } from './Request.js';
import { PonyfillResponse } from './Response.js';
import { PonyfillURL } from './URL.js';
import {
  createTerminatedError,
  DEFAULT_ACCEPT_ENCODING,
  getHeadersObj,
  isNodeReadable,
  pipeThrough,
  shouldRedirect,
} from './utils.js';

type ProxyEnv = Record<string, string | undefined>;

type GlobalAgentOptions = Record<string, unknown> & { proxyEnv?: ProxyEnv | undefined };

interface GlobalAgent {
  constructor: unknown;
  options: GlobalAgentOptions;
  createConnection: unknown;
  addRequest: unknown;
}

/**
 * Options that configure the pool of a Node agent. Every other option is passed on to the
 * connections, as Node does, so settings such as `crl`, `lookup` or `servername` still apply.
 */
const POOL_OPTIONS = new Set([
  'keepAlive',
  'keepAliveMsecs',
  'keepAliveInitialDelay',
  'maxSockets',
  'maxTotalSockets',
  'maxFreeSockets',
  'scheduling',
  'timeout',
  'defaultPort',
  'protocol',
  'proxyEnv',
  'path',
  'noDelay',
  'agentKeepAliveTimeoutBuffer',
]);

/**
 * A replaced global agent, such as a proxy agent from another library, can only be
 * honored by `node:http` itself.
 */
export function hasCustomGlobalAgent(protocol: string): boolean {
  const secure = protocol === 'https:';
  const Agent: unknown = secure ? https.Agent : http.Agent;
  const agent = (secure ? https.globalAgent : http.globalAgent) as unknown as GlobalAgent;
  const prototype = (Agent as { prototype: GlobalAgent }).prototype;
  return (
    agent.constructor !== Agent ||
    agent.createConnection !== prototype.createConnection ||
    agent.addRequest !== prototype.addRequest
  );
}

function hasConnectionOptions(protocol: string): boolean {
  const agent = protocol === 'https:' ? https.globalAgent : http.globalAgent;
  const options = (agent as unknown as GlobalAgent).options;
  for (const name in options) {
    if (options[name] != null && !POOL_OPTIONS.has(name)) {
      return true;
    }
  }
  return false;
}

function readProxy(env: ProxyEnv, name: string): string {
  return env[name.toLowerCase()] || env[name] || '';
}

interface Transport {
  undici: UndiciModule;
  dispatcher: UndiciDispatcher;
  agent: http.Agent;
  proxy: string;
  noProxy: string;
  /** The options of the agent when the dispatcher was built. */
  options: [string, unknown][];
  servername: string | undefined;
}

// Each protocol follows its own global agent, as in Node.
const transports: Record<'http:' | 'https:', Transport | undefined> = {
  'http:': undefined,
  'https:': undefined,
};
const retired = new Set<UndiciDispatcher>();

function sameOption(current: unknown, previous: unknown): boolean {
  if (Array.isArray(current) && Array.isArray(previous)) {
    return current.length === previous.length && current.every((v, i) => v === previous[i]);
  }
  return current === previous;
}

function hasSameOptions(current: GlobalAgentOptions, previous: [string, unknown][]): boolean {
  let i = 0;
  for (const name in current) {
    const entry = previous[i++];
    if (entry === undefined || entry[0] !== name || !sameOption(current[name], entry[1])) {
      return false;
    }
  }
  return i === previous.length;
}

function getTransport(undici: UndiciModule, protocol: 'http:' | 'https:'): Transport {
  const secure = protocol === 'https:';
  const agent = secure ? https.globalAgent : http.globalAgent;
  const agentOptions = (agent as unknown as GlobalAgent).options;
  const env = agentOptions.proxyEnv ?? process.env;
  const proxy = readProxy(env, secure ? 'HTTPS_PROXY' : 'HTTP_PROXY');
  const noProxy = proxy ? readProxy(env, 'NO_PROXY') : '';
  const previous = transports[protocol];
  if (
    previous &&
    previous.undici === undici &&
    previous.agent === agent &&
    previous.proxy === proxy &&
    previous.noProxy === noProxy &&
    hasSameOptions(agentOptions, previous.options)
  ) {
    return previous;
  }

  const connect: Record<string, unknown> = {};
  const checkServerIdentity = secure ? getHttpsCheckServerIdentity() : undefined;
  if (checkServerIdentity) {
    connect.checkServerIdentity = checkServerIdentity;
  }
  const snapshot: [string, unknown][] = [];
  for (const name in agentOptions) {
    const value = agentOptions[name];
    snapshot.push([name, Array.isArray(value) ? value.slice() : value]);
    if (value != null && !POOL_OPTIONS.has(name)) {
      connect[name] = value;
    }
  }
  const options: Record<string, unknown> & { connect: Record<string, unknown> } = {
    connect,
    allowH2: true,
    // `node:http` has no such timeouts.
    headersTimeout: 0,
    bodyTimeout: 0,
  };
  if (connect.localAddress != null) {
    options.localAddress = connect.localAddress;
  }
  const dispatcher = !proxy
    ? new undici.Agent(options)
    : !undici.EnvHttpProxyAgent
      ? createBundledProxyDispatcher(undici.Agent, options, proxy, noProxy)
      : new undici.EnvHttpProxyAgent({
          ...options,
          // Older undici versions do not apply `connect` to proxied requests.
          requestTls: connect,
          httpProxy: secure ? '' : proxy,
          httpsProxy: secure ? proxy : '',
          noProxy,
        });
  const transport: Transport = {
    undici,
    dispatcher,
    agent,
    proxy,
    noProxy,
    options: snapshot,
    servername: typeof connect.servername === 'string' ? connect.servername : undefined,
  };
  transports[protocol] = transport;
  if (previous) {
    const old = previous.dispatcher;
    retired.add(old);
    old.close().then(
      () => retired.delete(old),
      () => retired.delete(old),
    );
  }
  return transport;
}

/** Closes every connection of the undici transport. */
export async function closeUndiciTransport(): Promise<void> {
  const all = [...retired];
  for (const protocol of ['http:', 'https:'] as const) {
    const transport = transports[protocol];
    if (transport) {
      all.push(transport.dispatcher);
      transports[protocol] = undefined;
    }
  }
  retired.clear();
  await Promise.all(all.map(d => d.destroy()));
}

function createDecompressor(encoding: string | undefined): Transform | undefined {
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
      return zlib.createZstdDecompress();
  }
  return undefined;
}

function abortError(reason: unknown): Error {
  const error = new Error('The operation was aborted', { cause: reason });
  error.name = 'AbortError';
  return error;
}

function toRequestError(error: Error): Error {
  if (error.name === 'InvalidArgumentError') {
    return new TypeError(error.message, { cause: error });
  }
  return error;
}

function toBodyError(error: Error): Error {
  const code = (error as NodeJS.ErrnoException).code;
  if (code === 'UND_ERR_SOCKET' || code === 'ECONNRESET') {
    const reset: NodeJS.ErrnoException = new Error('aborted', { cause: error });
    reset.code = 'ECONNRESET';
    return reset;
  }
  return error;
}

function getRequestBody(fetchRequest: PonyfillRequest): string | Buffer | Readable | null {
  if (fetchRequest['_buffer'] != null) {
    return fetchRequest['_buffer'];
  }
  if (fetchRequest['bodyType'] === 'String') {
    // Also covers `URLSearchParams`
    return String(fetchRequest['bodyInit']);
  }
  const body = fetchRequest.body;
  if (body == null) {
    return null;
  }
  return isNodeReadable(body) ? body : Readable.from(body);
}

function isUnsupportedHeader(name: string): boolean {
  return name === 'transfer-encoding' || name === 'keep-alive' || name === 'upgrade';
}

/** Returns `null` when the headers need `node:http`. */
function getRequestHeaders(
  fetchRequest: PonyfillRequest,
  serialized: Record<string, string> | string[],
): Record<string, string> | string[] | null {
  if (Array.isArray(serialized)) {
    // Raw headers of a custom serializer, sent as they are like on `node:http`
    for (let i = 0; i < serialized.length; i += 2) {
      const lower = String(serialized[i]).toLowerCase();
      if (lower === 'expect' || isUnsupportedHeader(lower)) {
        return null;
      }
    }
    return serialized;
  }
  // Copied, because the headers added here must not end up in the headers the caller passed
  const headers = copyHeadersRecord(serialized);
  headers['accept-encoding'] ||= DEFAULT_ACCEPT_ENCODING;
  if (headers['user-agent'] == null && headers['User-Agent'] == null) {
    headers['user-agent'] = 'node';
  }
  let hasAuthorization = false;
  for (const name in headers) {
    const lower = name.toLowerCase();
    if (lower === 'expect') {
      return null;
    } else if (isUnsupportedHeader(lower)) {
      delete headers[name];
    } else if (lower === 'authorization' && headers[name] != null) {
      hasAuthorization = true;
    }
  }
  const url = fetchRequest.parsedUrl;
  if ((url.username || url.password) && !hasAuthorization) {
    const credentials = `${decodeURIComponent(url.username)}:${decodeURIComponent(url.password)}`;
    headers['authorization'] = `Basic ${Buffer.from(credentials).toString('base64')}`;
  }
  return headers;
}

/** Sends the request with `node:http`, reusing the headers that were already serialized. */
function fetchNodeHttpWithHeaders<TResponseJSON, TRequestJSON>(
  fetchRequest: PonyfillRequest<TRequestJSON>,
  serialized: Record<string, string> | string[],
): Promise<PonyfillResponse<TResponseJSON>> {
  const serializer = fetchRequest.headersSerializer;
  fetchRequest.headersSerializer = (() => {
    // Redirects serialize their own headers.
    fetchRequest.headersSerializer = serializer;
    return serialized;
  }) as any;
  try {
    return fetchNodeHttp(fetchRequest);
  } finally {
    fetchRequest.headersSerializer = serializer;
  }
}

export function fetchUndici<TResponseJSON = any, TRequestJSON = any>(
  undici: UndiciTransport,
  fetchRequest: PonyfillRequest<TRequestJSON>,
): Promise<PonyfillResponse<TResponseJSON>> {
  if ('shared' in undici && hasConnectionOptions(fetchRequest.parsedUrl.protocol)) {
    // The shared dispatcher cannot apply options such as `crl` of the global agent.
    return fetchNodeHttp(fetchRequest);
  }
  return new Promise((resolve, reject) => {
    const signal = fetchRequest._signal || undefined;
    if (signal?.aborted) {
      reject(abortError(signal.reason));
      return;
    }
    const url = fetchRequest.parsedUrl;
    const headersSerializer: typeof getHeadersObj =
      (fetchRequest.headersSerializer as any) || getHeadersObj;
    const serialized: Record<string, string> | string[] = headersSerializer(fetchRequest.headers);
    const headers = getRequestHeaders(fetchRequest, serialized);
    if (headers === null) {
      resolve(fetchNodeHttpWithHeaders(fetchRequest, serialized));
      return;
    }

    let controller: UndiciController | undefined;
    let source: Readable | undefined;
    let ended = false;
    let decompressed = false;
    const bodyError = (error: Error) => {
      if (decompressed) {
        // `pipeThrough` maps the error itself.
        return error;
      }
      return signal?.aborted ? signal.reason || error : createTerminatedError(error);
    };

    const onAbort = () => {
      const error = abortError(signal!.reason);
      if (source) {
        const stream = source;
        // `node:http` also fails the body on a later tick.
        process.nextTick(() => stream.destroy(bodyError(error)));
        return;
      }
      reject(error);
      controller?.abort(error);
    };
    const release = () => signal?.removeEventListener('abort', onAbort);
    signal?.addEventListener('abort', onAbort, { once: true });

    try {
      const { dispatcher, servername } =
        'shared' in undici
          ? { dispatcher: undici.shared, servername: undefined }
          : getTransport(undici, url.protocol as 'http:' | 'https:');
      dispatcher.dispatch(
        {
          origin: url.origin,
          servername,
          path: url.pathname + url.search,
          method: fetchRequest.method,
          headers,
          body: getRequestBody(fetchRequest),
        },
        {
          onRequestStart(c) {
            controller = c;
            if (signal?.aborted) {
              c.abort(abortError(signal.reason));
            }
          },
          onResponseStart(c, statusCode, responseHeaders: UndiciHeaders, statusMessage) {
            controller = c;
            if (statusCode < 200) {
              return;
            }
            const location = Array.isArray(responseHeaders.location)
              ? responseHeaders.location[0]
              : responseHeaders.location;
            if (location && shouldRedirect(statusCode)) {
              // The abort listener stays until this body is drained, as on `node:http`.
              if (fetchRequest.redirect === 'error') {
                reject(new TypeError('Redirects are not allowed'));
                return;
              }
              if (fetchRequest.redirect === 'follow') {
                try {
                  const redirectCount = redirectCounts.get(fetchRequest) ?? 0;
                  if (redirectCount >= MAX_REDIRECTS) {
                    const redirectError = new TypeError(
                      `Fetch failed: Maximum number of redirects (${MAX_REDIRECTS}) reached`,
                    );
                    (redirectError as TypeError & { code: string }).code = 'TooManyRedirects';
                    throw redirectError;
                  }
                  const redirectedUrl = new PonyfillURL(location, url);
                  const next = createRedirectRequest(fetchRequest, redirectedUrl, statusCode);
                  redirectCounts.set(next, redirectCount + 1);
                  const protocol = redirectedUrl.protocol;
                  if (protocol !== 'http:' && protocol !== 'https:') {
                    throw new TypeError(`Unsupported protocol: ${protocol}`);
                  }
                  const nextResponse$ = hasCustomGlobalAgent(protocol)
                    ? fetchNodeHttp<TResponseJSON, TRequestJSON>(next)
                    : fetchUndici<TResponseJSON, TRequestJSON>(undici, next);
                  resolve(
                    nextResponse$.then(response => {
                      response.redirected = true;
                      return response;
                    }),
                  );
                } catch (error) {
                  reject(error);
                }
                return;
              }
            }

            const stream = new Readable({
              highWaterMark: 2 * getDefaultHighWaterMark(false),
              read() {
                controller!.resume();
              },
              destroy(error, callback) {
                release();
                if (!ended) {
                  ended = true;
                  controller!.abort(
                    error instanceof Error ? error : new Error('Response body was closed'),
                  );
                }
                callback(error);
              },
            });
            source = stream;
            const encoding = responseHeaders['content-encoding'];
            const decompressor = createDecompressor(
              Array.isArray(encoding) ? encoding[0] : encoding,
            );
            if (decompressor) {
              decompressed = true;
              pipeThrough({
                src: stream,
                dest: decompressor,
                signal,
                onError: e => {
                  if (!stream.destroyed) {
                    stream.destroy(e);
                  }
                },
              });
            } else {
              // Nobody may be reading yet when the connection fails.
              stream.on('error', () => {});
            }
            resolve(
              new PonyfillResponse(decompressor ?? stream, {
                status: statusCode,
                statusText: statusMessage || STATUS_CODES[statusCode] || '',
                headers: responseHeaders as Record<string, string>,
                url: fetchRequest.url,
                signal,
              }),
            );
          },
          onResponseData(c, chunk) {
            if (source && !ended && !source.push(chunk)) {
              c.pause();
            }
          },
          onResponseEnd() {
            ended = true;
            release();
            source?.push(null);
          },
          onResponseError(_c, error) {
            release();
            if (source) {
              if (!ended) {
                ended = true;
                source.destroy(bodyError(toBodyError(error)));
              }
              return;
            }
            reject(toRequestError(error));
          },
        },
      );
    } catch (error) {
      release();
      reject(toRequestError(error as Error));
    }
  });
}
