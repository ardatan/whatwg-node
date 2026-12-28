import http, { STATUS_CODES } from 'node:http';
import https from 'node:https';
import { getDefaultHighWaterMark, Readable, type Transform } from 'node:stream';
import zlib from 'node:zlib';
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
} from './getUndici.js';
import type { PonyfillRequest } from './Request.js';
import { PonyfillResponse } from './Response.js';
import { PonyfillURL } from './URL.js';
import {
  DEFAULT_ACCEPT_ENCODING,
  getHeadersObj,
  isNodeReadable,
  pipeThrough,
  shouldRedirect,
} from './utils.js';

type ProxyEnv = Record<string, string | undefined>;

interface GlobalAgentOptions {
  proxyEnv?: ProxyEnv | undefined;
  ca?: unknown;
  cert?: unknown;
  key?: unknown;
  pfx?: unknown;
  passphrase?: string;
  rejectUnauthorized?: boolean;
  checkServerIdentity?: unknown;
  minVersion?: string;
  maxVersion?: string;
  ciphers?: string;
}

const TLS_OPTIONS = [
  'ca',
  'cert',
  'key',
  'pfx',
  'passphrase',
  'rejectUnauthorized',
  'checkServerIdentity',
  'minVersion',
  'maxVersion',
  'ciphers',
] as const;

interface GlobalAgent {
  constructor: unknown;
  options: GlobalAgentOptions;
  createConnection: unknown;
  addRequest: unknown;
}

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

function readProxy(env: ProxyEnv, name: string): string {
  return env[name.toLowerCase()] || env[name] || '';
}

function optionsOf(agent: http.Agent): GlobalAgentOptions {
  return (agent as unknown as GlobalAgent).options;
}

function proxyEnvOf(agent: http.Agent): ProxyEnv {
  return optionsOf(agent).proxyEnv ?? process.env;
}

let dispatcher: UndiciDispatcher | undefined;
const retired = new Set<UndiciDispatcher>();
let dispatcherKey = '';
let httpAgent: http.Agent | undefined;
let httpsAgent: https.Agent | undefined;

function getDispatcher(undici: UndiciModule): UndiciDispatcher {
  const httpEnv = proxyEnvOf(http.globalAgent);
  const httpsEnv = proxyEnvOf(https.globalAgent);
  const httpProxy = readProxy(httpEnv, 'HTTP_PROXY');
  const httpsProxy = readProxy(httpsEnv, 'HTTPS_PROXY') || readProxy(httpsEnv, 'HTTP_PROXY');
  const noProxy = readProxy(httpEnv, 'NO_PROXY') || readProxy(httpsEnv, 'NO_PROXY');
  const key = `${httpProxy}\n${httpsProxy}\n${noProxy}`;
  if (
    dispatcher &&
    key === dispatcherKey &&
    httpAgent === http.globalAgent &&
    httpsAgent === https.globalAgent
  ) {
    return dispatcher;
  }
  const previous = dispatcher;
  const globalOptions = optionsOf(https.globalAgent);
  const connect: Record<string, unknown> = {};
  const checkServerIdentity = getHttpsCheckServerIdentity();
  if (checkServerIdentity) {
    connect.checkServerIdentity = checkServerIdentity;
  }
  for (const option of TLS_OPTIONS) {
    if (globalOptions[option] != null) {
      connect[option] = globalOptions[option];
    }
  }
  const options: Record<string, unknown> = {
    connect,
    allowH2: true,
    // `node:http` has no such timeouts.
    headersTimeout: 0,
    bodyTimeout: 0,
  };
  dispatcher =
    httpProxy || httpsProxy
      ? new undici.EnvHttpProxyAgent({
          ...options,
          // Older undici versions do not apply `connect` to proxied requests.
          requestTls: connect,
          httpProxy,
          httpsProxy,
          noProxy,
        })
      : new undici.Agent(options);
  dispatcherKey = key;
  httpAgent = http.globalAgent;
  httpsAgent = https.globalAgent;
  if (previous) {
    retired.add(previous);
    previous.close().then(
      () => retired.delete(previous),
      () => retired.delete(previous),
    );
  }
  return dispatcher;
}

/** Closes every connection of the undici transport. */
export async function closeUndiciTransport(): Promise<void> {
  const all = [...retired];
  if (dispatcher) {
    all.push(dispatcher);
  }
  dispatcher = undefined;
  httpAgent = undefined;
  httpsAgent = undefined;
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
    return fetchRequest['bodyInit'] as string;
  }
  const body = fetchRequest.body;
  if (body == null) {
    return null;
  }
  return isNodeReadable(body) ? body : Readable.from(body);
}

function dropUnsupportedHeaders(headers: Record<string, string>) {
  for (const name of Object.keys(headers)) {
    const lower = name.toLowerCase();
    if (lower === 'transfer-encoding' || lower === 'keep-alive' || lower === 'upgrade') {
      delete headers[name];
    }
  }
}

export function fetchUndici<TResponseJSON = any, TRequestJSON = any>(
  undici: UndiciModule,
  fetchRequest: PonyfillRequest<TRequestJSON>,
): Promise<PonyfillResponse<TResponseJSON>> {
  return new Promise((resolve, reject) => {
    const signal = fetchRequest._signal || undefined;
    if (signal?.aborted) {
      reject(abortError(signal.reason));
      return;
    }
    const url = fetchRequest.parsedUrl;
    const headersSerializer: typeof getHeadersObj =
      (fetchRequest.headersSerializer as any) || getHeadersObj;
    const headers = headersSerializer(fetchRequest.headers);
    headers['accept-encoding'] ||= DEFAULT_ACCEPT_ENCODING;
    if (headers['user-agent'] == null && headers['User-Agent'] == null) {
      headers['user-agent'] = 'node';
    }
    if ((url.username || url.password) && headers['authorization'] == null) {
      const credentials = `${decodeURIComponent(url.username)}:${decodeURIComponent(url.password)}`;
      headers['authorization'] = `Basic ${Buffer.from(credentials).toString('base64')}`;
    }
    dropUnsupportedHeaders(headers);

    let controller: UndiciController | undefined;
    let source: Readable | undefined;
    let ended = false;

    const onAbort = () => {
      const error = abortError(signal!.reason);
      if (source) {
        const stream = source;
        // `node:http` also fails the body on a later tick.
        process.nextTick(() => stream.destroy(error));
        return;
      }
      reject(error);
      controller?.abort(error);
    };
    const release = () => signal?.removeEventListener('abort', onAbort);
    signal?.addEventListener('abort', onAbort, { once: true });

    try {
      getDispatcher(undici).dispatch(
        {
          origin: url.origin,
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
              if (fetchRequest.redirect === 'error') {
                release();
                reject(new TypeError('Redirects are not allowed'));
                return;
              }
              if (fetchRequest.redirect === 'follow') {
                release();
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
                  controller!.abort(error ?? new Error('Response body was closed'));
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
              pipeThrough({
                src: stream,
                dest: decompressor,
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
                source.destroy(toBodyError(error));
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
