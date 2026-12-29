import type { IncomingMessage, ServerResponse } from 'node:http';
import type { Http2ServerRequest, Http2ServerResponse } from 'node:http2';
import type { Socket } from 'node:net';
import type { Readable, Writable } from 'node:stream';
import {
  createDeferredPromise,
  fakePromise,
  handleMaybePromise,
  isPromise,
  MaybePromise,
} from '@whatwg-node/promise-helpers';
import type { FetchAPI, FetchEvent, WaitUntilFn } from './types.js';

export { isPromise, createDeferredPromise };

export function isAsyncIterable(body: any): body is AsyncIterable<any> {
  return (
    body != null && typeof body === 'object' && typeof body[Symbol.asyncIterator] === 'function'
  );
}

export interface NodeRequest {
  protocol?: string | undefined;
  hostname?: string | undefined;
  body?: any | undefined;
  url?: string | undefined;
  originalUrl?: string | undefined;
  method?: string | undefined;
  headers?: any | undefined;
  req?: IncomingMessage | Http2ServerRequest | undefined;
  raw?: IncomingMessage | Http2ServerRequest | undefined;
  socket?: Socket | undefined;
  query?: any | undefined;
  once?(event: string, listener: (...args: any[]) => void): void;
  aborted?: boolean | undefined;
}

export type NodeResponse = ServerResponse | Http2ServerResponse;

function getPort(nodeRequest: NodeRequest) {
  if (nodeRequest.socket?.localPort) {
    return nodeRequest.socket?.localPort;
  }
  const hostInHeader = nodeRequest.headers?.[':authority'] || nodeRequest.headers?.host;
  const portInHeader = hostInHeader?.split(':')?.[1];
  if (portInHeader) {
    return portInHeader;
  }
  return 80;
}

function getHostnameWithPort(nodeRequest: NodeRequest) {
  if (nodeRequest.headers?.[':authority']) {
    return nodeRequest.headers?.[':authority'];
  }
  if (nodeRequest.headers?.host) {
    return nodeRequest.headers?.host;
  }
  const port = getPort(nodeRequest);
  if (nodeRequest.hostname) {
    return nodeRequest.hostname + ':' + port;
  }
  const localIp = nodeRequest.socket?.localAddress;
  if (localIp && !localIp?.includes('::') && !localIp?.includes('ffff')) {
    return `${localIp}:${port}`;
  }
  return 'localhost';
}

function buildFullUrl(nodeRequest: NodeRequest) {
  const hostnameWithPort = getHostnameWithPort(nodeRequest);
  const protocol =
    nodeRequest.protocol || ((nodeRequest.socket as any)?.encrypted ? 'https' : 'http');
  const endpoint = nodeRequest.originalUrl || nodeRequest.url || '/graphql';

  return `${protocol}://${hostnameWithPort}${endpoint}`;
}

function isRequestBody(body: any): body is BodyInit {
  const stringTag = body[Symbol.toStringTag];
  if (
    typeof body === 'string' ||
    stringTag === 'Uint8Array' ||
    stringTag === 'Blob' ||
    stringTag === 'FormData' ||
    stringTag === 'URLSearchParams' ||
    isAsyncIterable(body)
  ) {
    return true;
  }
  return false;
}

function normalizeNodeHeaders(nodeRequest: NodeRequest): Record<string, string> {
  let normalizedHeaders: Record<string, string> = nodeRequest.headers;
  if (nodeRequest.headers?.[':method']) {
    normalizedHeaders = {};
    for (const key in nodeRequest.headers) {
      if (!key.startsWith(':')) {
        normalizedHeaders[key] = nodeRequest.headers[key];
      }
    }
  }
  return normalizedHeaders;
}

/** Only `@whatwg-node/node-fetch` has this factory, so other `Request` classes keep the eager path. */
const kCreateNodeRequest = Symbol.for('@whatwg-node/node-fetch/createNodeRequest');

interface NodeRequestHooks {
  url(nodeRequest: NodeRequest): string;
  headers(nodeRequest: NodeRequest): Record<string, string>;
  signal(nodeRequest: NodeRequest, nodeResponse: NodeResponse | undefined): AbortSignal;
}

type CreateNodeRequest = (
  method: string | undefined,
  body: unknown,
  hooks: NodeRequestHooks,
  nodeRequest: NodeRequest,
  nodeResponse: NodeResponse | undefined,
) => Request;

/** An HTTP/2 response also emits `finish` when its stream is reset. */
function isHttp2ResponseComplete(nodeResponse: Http2ServerResponse) {
  return nodeResponse.writableEnded && nodeResponse.writableFinished;
}

function watchHttp2Response(nodeResponse: Http2ServerResponse, closeEventListener: () => void) {
  if (nodeResponse.stream.destroyed) {
    if (!isHttp2ResponseComplete(nodeResponse)) {
      closeEventListener();
    }
    return;
  }
  nodeResponse.once('error', closeEventListener);
  nodeResponse.once('close', () => {
    if (!isHttp2ResponseComplete(nodeResponse)) {
      closeEventListener();
    }
  });
}

function createNodeRequestSignal(
  controller: AbortController,
  nodeRequest: NodeRequest,
  nodeResponse: NodeResponse | undefined,
): AbortSignal {
  if (nodeResponse?.once) {
    const rawRequest = nodeRequest.raw || nodeRequest.req || nodeRequest;
    const http2Response =
      nodeResponse.destroyed === undefined && (nodeResponse as Http2ServerResponse).stream
        ? (nodeResponse as Http2ServerResponse)
        : undefined;
    const closeEventListener = () => {
      if (!controller.signal.aborted) {
        Object.defineProperty(rawRequest, 'aborted', { value: true });
        controller.abort(
          (http2Response ? http2Response.stream.errored : nodeResponse.errored) ?? undefined,
        );
      }
    };
    if (http2Response) {
      watchHttp2Response(http2Response, closeEventListener);
      return controller.signal;
    }
    // The signal can be read after the response ended or the client left
    if (nodeResponse.errored) {
      closeEventListener();
    } else if (nodeResponse.writableFinished) {
      if (!nodeResponse.destroyed) {
        nodeResponse.once('error', closeEventListener);
      }
    } else if (nodeResponse.destroyed) {
      closeEventListener();
    } else {
      nodeResponse.once('error', closeEventListener);
      nodeResponse.once('close', closeEventListener);
      nodeResponse.once('finish', () => {
        nodeResponse.removeListener('close', closeEventListener);
      });
    }
  }
  return controller.signal;
}

function urlOfNodeRequest(nodeRequest: NodeRequest) {
  return buildFullUrl(nodeRequest.raw || nodeRequest.req || nodeRequest);
}

const customAbortNodeRequestHooks: NodeRequestHooks = {
  url: urlOfNodeRequest,
  headers: normalizeNodeHeaders,
  signal: (nodeRequest, nodeResponse) =>
    createNodeRequestSignal(createCustomAbortControllerSignal(), nodeRequest, nodeResponse),
};

const nativeAbortNodeRequestHooks: NodeRequestHooks = {
  url: urlOfNodeRequest,
  headers: normalizeNodeHeaders,
  signal: (nodeRequest, nodeResponse) =>
    createNodeRequestSignal(new AbortController(), nodeRequest, nodeResponse),
};

let lastRequestClass: unknown;
let lastCreateNodeRequest: CreateNodeRequest | undefined;

export function normalizeNodeRequest(
  nodeRequest: NodeRequest,
  fetchAPI: FetchAPI,
  nodeResponse?: NodeResponse,
  __useCustomAbortCtrl?: boolean,
): Request {
  const rawRequest = nodeRequest.raw || nodeRequest.req || nodeRequest;
  if (fetchAPI.Request !== lastRequestClass) {
    lastRequestClass = fetchAPI.Request;
    // A subclass inherits the factory, which would create an instance of its parent
    lastCreateNodeRequest = Object.hasOwn(fetchAPI.Request, kCreateNodeRequest)
      ? (fetchAPI.Request as any)[kCreateNodeRequest]
      : undefined;
  }
  const createNodeRequest = lastCreateNodeRequest;
  if (createNodeRequest !== undefined && !nodeRequest.query) {
    const hooks = __useCustomAbortCtrl ? customAbortNodeRequestHooks : nativeAbortNodeRequestHooks;
    const method = nodeRequest.method;
    if (method === 'GET' || method === 'HEAD') {
      return createNodeRequest(method, null, hooks, nodeRequest, nodeResponse);
    }
    const parsedBody = nodeRequest.body;
    if (parsedBody == null || Object.keys(parsedBody).length === 0) {
      return createNodeRequest(method, rawRequest, hooks, nodeRequest, nodeResponse);
    }
  }
  let fullUrl = buildFullUrl(rawRequest);
  if (nodeRequest.query) {
    const url = new fetchAPI.URL(fullUrl);
    for (const key in nodeRequest.query) {
      url.searchParams.set(key, nodeRequest.query[key]);
    }
    fullUrl = url.toString();
  }

  const normalizedHeaders = normalizeNodeHeaders(nodeRequest);
  const signal = createNodeRequestSignal(
    __useCustomAbortCtrl ? createCustomAbortControllerSignal() : new AbortController(),
    nodeRequest,
    nodeResponse,
  );

  if (nodeRequest.method === 'GET' || nodeRequest.method === 'HEAD') {
    return new fetchAPI.Request(fullUrl, {
      method: nodeRequest.method,
      headers: normalizedHeaders,
      signal,
    });
  }

  /**
   * Some Node server frameworks like Serverless Express sends a dummy object with body but as a Buffer not string
   * so we do those checks to see is there something we can use directly as BodyInit
   * because the presence of body means the request stream is already consumed and,
   * rawRequest cannot be used as BodyInit/ReadableStream by Fetch API in this case.
   */
  const maybeParsedBody = nodeRequest.body;
  if (maybeParsedBody != null && Object.keys(maybeParsedBody).length > 0) {
    if (isRequestBody(maybeParsedBody)) {
      return new fetchAPI.Request(fullUrl, {
        method: nodeRequest.method || 'GET',
        headers: normalizedHeaders,
        body: maybeParsedBody,
        signal,
      });
    }
    const request = new fetchAPI.Request(fullUrl, {
      method: nodeRequest.method || 'GET',
      headers: normalizedHeaders,
      signal,
    });
    if (!request.headers.get('content-type')?.includes('json')) {
      request.headers.set('content-type', 'application/json; charset=utf-8');
    }
    return new Proxy(request, {
      get(_target, prop: keyof Request, receiver) {
        switch (prop) {
          case 'json':
            return () => fakePromise(maybeParsedBody);
          case 'text':
            return () => fakePromise(JSON.stringify(maybeParsedBody));
          default: {
            const val: any = Reflect.get(request, prop, request);
            if (typeof val === 'function') {
              return function requestMethodWrapper(this: Request, ...args: any[]) {
                return val.apply(this === receiver ? request : this, args);
              };
            }

            return val;
          }
        }
      },
    });
  }

  // Native undici Request pauses an unused IncomingMessage, which stalls TLS uploads when the
  // body is never read. Only wrap on encrypted sockets (HTTPS): plain HTTP already drains via
  // resume().
  if (
    fetchAPI.Request === globalThis.Request &&
    isReadable(rawRequest) &&
    Boolean((rawRequest as any).socket?.encrypted)
  ) {
    return new fetchAPI.Request(fullUrl, {
      method: nodeRequest.method,
      headers: normalizedHeaders,
      signal,
      body: createNativeNodeRequestBodyStream(rawRequest as IncomingMessage, fetchAPI),
      // @ts-expect-error duplex is required for streamed bodies in some runtimes
      duplex: 'half',
    });
  }

  // perf: instead of spreading the object, we can just pass it as is and it performs better
  return new fetchAPI.Request(fullUrl, {
    method: nodeRequest.method,
    headers: normalizedHeaders,
    signal,
    // @ts-expect-error - AsyncIterable is supported as body
    body: rawRequest,
    duplex: 'half',
  });
}

/** Drain helpers for HTTPS bodies wrapped by {@link createNativeNodeRequestBodyStream}. */
const nativeHttpsRequestBodyDrainByIncoming = new WeakMap<object, () => void>();

/**
 * Adapter from Node `IncomingMessage` to a WHATWG `ReadableStream` for the platform Request.
 *
 * Listeners attach on first pull (not in start) so an unread body does not pin the socket.
 * Discard drains via {@link nativeHttpsRequestBodyDrainByIncoming} — not `body.cancel()` —
 * so we never leave a floating cancel promise retaining the Request graph.
 */
function createNativeNodeRequestBodyStream(
  rawRequest: IncomingMessage,
  fetchAPI: FetchAPI,
): ReadableStream<Uint8Array> {
  let closed = false;
  let attached = false;
  let detach: (() => void) | undefined;

  const drain = () => {
    closed = true;
    detach?.();
    nativeHttpsRequestBodyDrainByIncoming.delete(rawRequest as object);
    if (
      typeof rawRequest.resume === 'function' &&
      !rawRequest.readableEnded &&
      !rawRequest.destroyed
    ) {
      rawRequest.resume();
    }
  };
  nativeHttpsRequestBodyDrainByIncoming.set(rawRequest as object, drain);

  return new fetchAPI.ReadableStream<Uint8Array>({
    pull(controller) {
      if (closed) {
        return;
      }
      if (!attached) {
        attached = true;
        const onData = (chunk: Buffer | Uint8Array) => {
          if (closed) {
            return;
          }
          try {
            controller.enqueue(chunk);
          } catch {
            drain();
            return;
          }
          if (controller.desiredSize != null && controller.desiredSize <= 0) {
            rawRequest.pause();
          }
        };
        const onEnd = () => {
          if (closed) {
            return;
          }
          closed = true;
          detach?.();
          nativeHttpsRequestBodyDrainByIncoming.delete(rawRequest as object);
          try {
            controller.close();
          } catch {
            // already closed/errored
          }
        };
        const onError = (err: Error) => {
          if (closed) {
            return;
          }
          closed = true;
          detach?.();
          nativeHttpsRequestBodyDrainByIncoming.delete(rawRequest as object);
          try {
            controller.error(err);
          } catch {
            // already closed/errored
          }
        };
        detach = () => {
          rawRequest.off('data', onData);
          rawRequest.off('end', onEnd);
          rawRequest.off('error', onError);
          detach = undefined;
        };
        rawRequest.on('data', onData);
        rawRequest.on('end', onEnd);
        rawRequest.on('error', onError);
      }
      if (!rawRequest.readableEnded && !rawRequest.destroyed) {
        rawRequest.resume();
      }
    },
    cancel() {
      drain();
    },
  });
}

export function isReadable(stream: any): stream is Readable {
  return stream != null && stream.read != null;
}

export function isNodeRequest(request: any): request is NodeRequest {
  return isReadable(request);
}

export function isServerResponse(stream: any): stream is NodeResponse {
  // Check all used functions are defined
  return (
    stream != null &&
    stream.setHeader != null &&
    stream.end != null &&
    stream.once != null &&
    stream.write != null
  );
}

export function isReadableStream(stream: any): stream is ReadableStream {
  return stream != null && stream.getReader != null;
}

export function isFetchEvent(event: any): event is FetchEvent {
  return event != null && event.request != null && event.respondWith != null;
}

function configureSocket(rawRequest: NodeRequest) {
  rawRequest?.socket?.setTimeout?.(0);
  rawRequest?.socket?.setNoDelay?.(true);
  rawRequest?.socket?.setKeepAlive?.(true);
}

/**
 * Discard an unread Node request body after we have decided to respond.
 *
 * Without this, keep-alive connections can stall (or buffer the full body until the response
 * finishes) when plugins short-circuit via `endResponse` without consuming `request.body`.
 * Resuming the underlying `IncomingMessage` puts it into flowing mode so Node drains remaining
 * bytes without destroying the socket (see Node.js `IncomingMessage` docs).
 *
 * We intentionally do not call `Request.body.cancel()`: ponyfill cancel destroys the
 * `IncomingMessage` (RST keep-alive), and native cancel can retain the Request graph via a
 * floating promise under Jest `--detectLeaks`. HTTPS wrappers register a sync drain instead.
 *
 * GET/HEAD are skipped: there is no body to drain, and resuming those messages can interfere
 * with native fetch abort → response-body `cancel()` on some Node/TLS paths.
 *
 * When `response` is provided and its body is backed by the same IncomingMessage (e.g.
 * `new Response(request.body)`), we skip resume so piping the response is not racing a drain.
 *
 * Pass the Fetch `Request` when available: native `Response(request.body)` keeps a ReadableStream
 * wrapper (not the IncomingMessage), so identity must be checked via `request.body === response.body`.
 */
const nodeRequestBodyHeldByResponse = new WeakSet<object>();

export function discardUnreadNodeRequestBody(
  nodeRequest: NodeRequest,
  response?: Response,
  fetchRequest?: Request,
) {
  const rawRequest = (nodeRequest.raw || nodeRequest.req || nodeRequest) as
    IncomingMessage | Http2ServerRequest;
  const method = ((rawRequest as IncomingMessage).method || nodeRequest.method || '').toUpperCase();
  if (method === 'GET' || method === 'HEAD' || !rawRequest) {
    return;
  }
  // Nothing is left to drain, so there is no need to look at either body
  if (
    typeof (rawRequest as IncomingMessage).resume !== 'function' ||
    (rawRequest as IncomingMessage).readableEnded ||
    (rawRequest as IncomingMessage).destroyed
  ) {
    return;
  }
  if (nodeRequestBodyHeldByResponse.has(rawRequest as object)) {
    return;
  }
  if (responseUsesNodeRequestBody(response, rawRequest as IncomingMessage, fetchRequest)) {
    nodeRequestBodyHeldByResponse.add(rawRequest as object);
    return;
  }
  const drainHttpsWrapper = nativeHttpsRequestBodyDrainByIncoming.get(rawRequest as object);
  if (drainHttpsWrapper) {
    drainHttpsWrapper();
    return;
  }
  (rawRequest as IncomingMessage).resume();
}

/** The ponyfill keeps a string or binary body as it is, so there is no source behind it. */
function isBufferedByPonyfill(response: Response): boolean {
  const { bodyType, _buffer } = response as { bodyType?: string; _buffer?: Uint8Array };
  return bodyType === 'String' || _buffer != null;
}

function responseUsesNodeRequestBody(
  response: Response | undefined,
  rawRequest: IncomingMessage,
  fetchRequest?: Request,
): boolean {
  // Reading `body` of a buffered response would build a stream only for the checks below
  if (!response || isBufferedByPonyfill(response)) {
    return false;
  }
  // Native + ponyfill: `new Response(request.body)` — same stream instance on both sides.
  if (fetchRequest?.body != null && response.body != null && fetchRequest.body === response.body) {
    return true;
  }
  const bodyInit = (response as { bodyInit?: unknown }).bodyInit;
  if (bodyInit === rawRequest) {
    return true;
  }
  if (bodyInit != null && isReadable(bodyInit) && bodyInit === rawRequest) {
    return true;
  }
  const body = response.body as { readable?: Readable } | Readable | null;
  if (!body) {
    return false;
  }
  if (isReadable(body) && body === rawRequest) {
    return true;
  }
  const readable = (body as { readable?: Readable }).readable;
  if (readable != null && isReadable(readable)) {
    return readable === rawRequest;
  }
  return false;
}

function endResponse(serverResponse: NodeResponse) {
  // @ts-expect-error Avoid arguments adaptor trampoline https://v8.dev/blog/adaptor-frame
  serverResponse.end(null, null, null);
}

/**
 * Send a whole body with one `end` call, so Node can write the head and the body together.
 * A body that is larger than what the socket takes at once stays queued. The returned promise
 * then waits until it is flushed, or until the client leaves.
 */
function endResponseWithBody(
  serverResponse: NodeResponse,
  body: string | Uint8Array,
): Promise<void> | undefined {
  serverResponse.end(body);
  const isQueued = serverResponse.writableLength >= serverResponse.writableHighWaterMark;
  if (!isQueued || serverResponse.destroyed) {
    return;
  }
  return new Promise(resolve => {
    const done = () => {
      serverResponse.removeListener('finish', done);
      serverResponse.removeListener('close', done);
      resolve();
    };
    serverResponse.once('finish', done);
    serverResponse.once('close', done);
  });
}

function sendAsyncIterable(serverResponse: NodeResponse, asyncIterable: AsyncIterable<Uint8Array>) {
  let closed = false;
  let done = false;
  let settle: (() => void) | undefined;
  const closeEventListener = () => {
    if (closed) {
      return;
    }
    closed = true;
    if (done) {
      return;
    }
    // Let the source clean up. An async generator queues this behind a pending `next()`, so its
    // cleanup only runs once that `next()` settles.
    handleMaybePromise(
      () => iterator.return?.(),
      () => {},
      () => {},
    );
    settle?.();
  };
  serverResponse.once('error', closeEventListener);
  serverResponse.once('close', closeEventListener);

  serverResponse.once('finish', () => {
    // An HTTP/2 response also emits `finish` when its stream is reset before the body is done
    if (!done) {
      return;
    }
    serverResponse.removeListener('close', closeEventListener);
    serverResponse.removeListener('error', closeEventListener);
  });
  const iterator = asyncIterable[Symbol.asyncIterator]();
  const pumped$ = pumpToWritable(
    () => iterator.next(),
    serverResponse,
    () => closed,
    closeEventListener,
  );
  if (!isPromise(pumped$)) {
    done = true;
    return;
  }
  // `next()` may never resolve, so settle once the response closes
  return new Promise<void>((resolve, reject) => {
    if (closed) {
      resolve();
    }
    settle = resolve;
    pumped$.then(
      () => {
        done = true;
        resolve();
      },
      err => {
        done = true;
        reject(err);
      },
    );
  });
}

interface PumpSourceResult<T> {
  done?: boolean;
  value?: T;
}

type PumpSource<T> = () => MaybePromise<PumpSourceResult<T>>;

function endDest(dest: Writable) {
  // @ts-expect-error Avoid arguments adaptor trampoline https://v8.dev/blog/adaptor-frame
  dest.end(null, null, null);
}

function pumpToWritable<
  TDest extends NodeResponse,
  TValue extends Parameters<Writable['write']>[0],
  TSource extends PumpSource<TValue>,
>(source: TSource, dest: TDest, isClosed?: () => boolean, onClosed?: () => void) {
  const pump = (): MaybePromise<void> =>
    handleMaybePromise(source, sourceResult => {
      if (isClosed?.() || sourceResult.done) {
        return endDest(dest);
      }
      return handleMaybePromise(
        () => safeWrite(sourceResult.value, dest),
        closed => {
          if (closed) {
            onClosed?.();
            return endDest(dest);
          }
          return isClosed?.() ? endDest(dest) : pump();
        },
      );
    });
  return pump();
}

/** An HTTP/2 response has no `destroyed` of its own, so its stream is checked. */
function isResponseClosed(response: NodeResponse) {
  return response.destroyed ?? (response as Http2ServerResponse).stream?.destroyed;
}

/**
 * Write a chunk. When the response is full, wait until it drains and resolve with `false`, or
 * resolve with `true` when the response closes first, because `drain` never comes then.
 */
function safeWrite(
  chunk: Parameters<Writable['write']>[0],
  destination: NodeResponse,
): Promise<boolean> | true | undefined {
  const result = (destination as Writable).write(chunk);
  if (!result) {
    if (isResponseClosed(destination)) {
      return true;
    }
    return new Promise(resolve => {
      const onDrain = () => {
        destination.removeListener('close', onClose);
        resolve(false);
      };
      const onClose = () => {
        destination.removeListener('drain', onDrain);
        resolve(true);
      };
      destination.once('drain', onDrain);
      destination.once('close', onClose);
    });
  }
}

/**
 * Cancel the body of a response that will not be sent, because the client left before it was ready.
 * Nothing reads the body then, so this is the only signal its source gets to release what it holds.
 */
export function cancelUnsentResponseBody(fetchResponse: Response | undefined) {
  if (!fetchResponse || isBufferedByPonyfill(fetchResponse)) {
    return;
  }
  const fetchBody = fetchResponse.body;
  if (isReadable(fetchBody)) {
    fetchBody.destroy();
  } else if (isReadableStream(fetchBody) && !fetchBody.locked) {
    // Ignore cancel() failures (e.g. stream already closed/errored)
    handleMaybePromise(
      () => fetchBody.cancel(),
      () => {},
      () => {},
    );
  }
}

export function sendNodeResponse(
  fetchResponse: Response,
  serverResponse: NodeResponse,
  nodeRequest: NodeRequest,
  __useSingleWriteHead: boolean,
) {
  // Defense in depth when callers use sendNodeResponse without going through
  // handleNodeRequestAndResponse (e.g. after a custom handleRequest). Safe if already discarded.
  // Skip when the response body is the request stream (e.g. `new Response(request.body)`).
  discardUnreadNodeRequestBody(nodeRequest, fetchResponse);

  if (serverResponse.closed || serverResponse.destroyed || serverResponse.writableEnded) {
    cancelUnsentResponseBody(fetchResponse);
    return;
  }
  if (!fetchResponse) {
    serverResponse.statusCode = 404;
    endResponse(serverResponse);
    return;
  }
  if (
    __useSingleWriteHead &&
    // @ts-expect-error - headersInit is a private property
    fetchResponse.headers?.headersInit &&
    // @ts-expect-error - headersInit is a private property
    !Array.isArray(fetchResponse.headers.headersInit) &&
    // @ts-expect-error - headersInit is a private property
    !fetchResponse.headers.headersInit.get &&
    // @ts-expect-error - map is a private property
    !fetchResponse.headers._map &&
    // @ts-expect-error - _setCookies is a private property
    !fetchResponse.headers._setCookies?.length
  ) {
    // @ts-expect-error - writeHead accepts headers object
    serverResponse.writeHead(
      fetchResponse.status,
      fetchResponse.statusText,
      // @ts-expect-error - headersInit is a private property
      fetchResponse.headers.headersInit,
    );
  } else {
    // @ts-expect-error - setHeaders exist
    if (serverResponse.setHeaders) {
      // @ts-expect-error - writeHead bad typings
      serverResponse.setHeaders(fetchResponse.headers);
    } else {
      let setCookiesSet = false;
      fetchResponse.headers.forEach((value, key) => {
        if (key === 'set-cookie') {
          if (setCookiesSet) {
            return;
          }
          setCookiesSet = true;
          const setCookies = fetchResponse.headers.getSetCookie?.();
          if (setCookies) {
            serverResponse.setHeader('set-cookie', setCookies);
            return;
          }
        }
        serverResponse.setHeader(key, value);
      });
    }
    // @ts-expect-error - writeHead bad typings
    serverResponse.writeHead(fetchResponse.status, fetchResponse.statusText);
  }

  // @ts-expect-error - Handle the case where the response is a string
  if (fetchResponse['bodyType'] === 'String') {
    const bodyString: string =
      // @ts-expect-error - bodyInit is a private property
      fetchResponse['bodyInit'];
    return endResponseWithBody(serverResponse, bodyString);
  }

  // Optimizations for node-fetch
  const bufOfRes: Buffer =
    // @ts-expect-error - _buffer is a private property
    fetchResponse._buffer;
  if (bufOfRes) {
    return endResponseWithBody(serverResponse, bufOfRes);
  }

  // A ponyfill stream that nothing read yet can write its source straight to the response
  const ponyfillBody = (
    fetchResponse as {
      generateBody?: () => {
        _pipeSourceTo?: (
          destination: NodeResponse,
          beforeStart: (nodeRequest: NodeRequest) => void,
          nodeRequest: NodeRequest,
        ) => boolean;
      } | null;
    }
  ).generateBody?.();
  if (
    ponyfillBody?._pipeSourceTo &&
    ponyfillBody._pipeSourceTo(serverResponse, configureSocket, nodeRequest)
  ) {
    return;
  }

  // Other fetch implementations
  const fetchBody = fetchResponse.body;
  if (fetchBody == null) {
    endResponse(serverResponse);
    return;
  }

  if (
    // @ts-expect-error - Uint8Array is a valid body type
    fetchBody[Symbol.toStringTag] === 'Uint8Array'
  ) {
    return endResponseWithBody(serverResponse, fetchBody as unknown as Uint8Array);
  }

  configureSocket(nodeRequest);

  if (isReadable(fetchBody)) {
    serverResponse.once('close', () => {
      fetchBody.destroy();
    });
    // Node's pipe() does not destroy the destination when the source errors (#3011)
    fetchBody.once('error', err => {
      if (!serverResponse.destroyed) {
        serverResponse.destroy(err instanceof Error ? err : undefined);
      }
    });
    fetchBody.pipe(serverResponse, {
      end: true,
    });
    return;
  }

  if (isReadableStream(fetchBody)) {
    return sendReadableStream(nodeRequest, serverResponse, fetchBody);
  }

  if (isAsyncIterable(fetchBody)) {
    return sendAsyncIterable(serverResponse, fetchBody);
  }
}

function sendReadableStream(
  nodeRequest: NodeRequest,
  serverResponse: NodeResponse,
  readableStream: ReadableStream<Uint8Array>,
) {
  const reader = readableStream.getReader();
  nodeRequest?.once?.('error', err => {
    // Ignore cancel() failures (e.g. stream already closed/errored)
    reader.cancel(err).catch(() => {});
  });
  const cancelOnClose = () => {
    // Ignore cancel() failures (e.g. stream already closed/errored)
    reader
      .cancel((nodeRequest as IncomingMessage | undefined)?.errored ?? undefined)
      .catch(() => {});
  };
  // An HTTP/2 request does not emit `error` when its stream is reset. Cancelling ends a pending read.
  if (serverResponse.destroyed === undefined) {
    serverResponse.once('close', cancelOnClose);
  }
  return handleMaybePromise(
    () => pumpToWritable(() => reader.read(), serverResponse, undefined, cancelOnClose),
    () => {},
    err => {
      // Body aborted/errored: destroy Node response so the client socket closes (RST)
      if (!serverResponse.destroyed) {
        serverResponse.destroy(err instanceof Error ? err : undefined);
      }
    },
  );
}

export function isRequestInit(val: unknown): val is RequestInit {
  return (
    val != null &&
    typeof val === 'object' &&
    ('body' in val ||
      'cache' in val ||
      'credentials' in val ||
      'headers' in val ||
      'integrity' in val ||
      'keepalive' in val ||
      'method' in val ||
      'mode' in val ||
      'redirect' in val ||
      'referrer' in val ||
      'referrerPolicy' in val ||
      'signal' in val ||
      'window' in val)
  );
}

// from https://developer.mozilla.org/en-US/docs/Web/JavaScript/Reference/Global_Objects/Object/assign#copying_accessors
export function completeAssign(...args: any[]) {
  const [target, ...sources] = args.filter(arg => arg != null && typeof arg === 'object');
  sources.forEach(source => {
    // modified Object.keys to Object.getOwnPropertyNames
    // because Object.keys only returns enumerable properties
    const descriptors: any = Object.getOwnPropertyNames(source).reduce((descriptors: any, key) => {
      const descriptor = Object.getOwnPropertyDescriptor(source, key);
      if (descriptor) {
        descriptors[key] = Object.getOwnPropertyDescriptor(source, key);
      }
      return descriptors;
    }, {});

    // By default, Object.assign copies enumerable Symbols, too
    Object.getOwnPropertySymbols(source).forEach(sym => {
      const descriptor = Object.getOwnPropertyDescriptor(source, sym);
      if (descriptor?.enumerable) {
        descriptors[sym] = descriptor;
      }
    });

    Object.defineProperties(target, descriptors);
  });
  return target;
}

export { iterateAsyncVoid } from '@whatwg-node/promise-helpers';

export function handleErrorFromRequestHandler(error: any, ResponseCtor: typeof Response) {
  return new ResponseCtor(error.stack || error.message || error.toString(), {
    status: error.status || 500,
  });
}

export function isolateObject<TIsolatedObject extends object>(
  originalCtx: TIsolatedObject,
  waitUntilFn?: WaitUntilFn,
): TIsolatedObject {
  if (originalCtx == null) {
    if (waitUntilFn == null) {
      return {} as TIsolatedObject;
    }
    return {
      waitUntil: waitUntilFn,
    } as TIsolatedObject;
  }
  return completeAssign(
    Object.create(originalCtx),
    {
      waitUntil: waitUntilFn,
    },
    originalCtx,
  );
}

export function handleAbortSignalAndPromiseResponse(
  response$: MaybePromise<Response>,
  abortSignal: AbortSignal,
) {
  if (abortSignal?.aborted) {
    throw abortSignal.reason;
  }
  if (isPromise(response$) && abortSignal) {
    const deferred$ = createDeferredPromise<Response>();
    function abortSignalFetchErrorHandler() {
      deferred$.reject(abortSignal.reason);
    }
    abortSignal.addEventListener('abort', abortSignalFetchErrorHandler, { once: true });
    response$
      .then(function fetchSuccessHandler(res) {
        deferred$.resolve(res);
      })
      .catch(function fetchErrorHandler(err) {
        deferred$.reject(err);
      })
      .finally(() => {
        abortSignal.removeEventListener('abort', abortSignalFetchErrorHandler);
      });
    return deferred$.promise;
  }
  return response$;
}

export const decompressedResponseMap = new WeakMap<Response, Response>();

const supportedEncodingsByFetchAPI = new WeakMap<FetchAPI, CompressionFormat[]>();

export function getSupportedEncodings(fetchAPI: FetchAPI) {
  let supportedEncodings = supportedEncodingsByFetchAPI.get(fetchAPI);
  if (!supportedEncodings) {
    const possibleEncodings = [
      'deflate',
      'gzip',
      'deflate-raw',
      'br',
      'zstd',
    ] as CompressionFormat[];
    if ((fetchAPI.DecompressionStream as any)?.['supportedFormats']) {
      supportedEncodings = (fetchAPI.DecompressionStream as any)[
        'supportedFormats'
      ] as CompressionFormat[];
    } else {
      supportedEncodings = possibleEncodings.filter(encoding => {
        // deflate-raw is not supported in Node.js >v20
        if (
          globalThis.process?.version?.startsWith('v2') &&
          fetchAPI.DecompressionStream === globalThis.DecompressionStream &&
          encoding === 'deflate-raw'
        ) {
          return false;
        }
        try {
          // eslint-disable-next-line no-new
          new fetchAPI.DecompressionStream(encoding);
          return true;
        } catch {
          return false;
        }
      });
    }

    supportedEncodingsByFetchAPI.set(fetchAPI, supportedEncodings);
  }
  return supportedEncodings;
}

export function handleResponseDecompression(response: Response, fetchAPI: FetchAPI) {
  const contentEncodingHeader = response?.headers.get('content-encoding');
  if (!contentEncodingHeader || contentEncodingHeader === 'none') {
    return response;
  }
  if (!response?.body) {
    return response;
  }
  let decompressedResponse = decompressedResponseMap.get(response);
  if (!decompressedResponse || decompressedResponse.bodyUsed) {
    let decompressedBody = response.body;
    const contentEncodings = contentEncodingHeader.split(',').map(encoding => encoding.trim());
    if (
      !contentEncodings.every(encoding =>
        getSupportedEncodings(fetchAPI).includes(encoding as CompressionFormat),
      )
    ) {
      return new fetchAPI.Response(`Unsupported 'Content-Encoding': ${contentEncodingHeader}`, {
        status: 415,
        statusText: 'Unsupported Media Type',
      });
    }
    for (const contentEncoding of contentEncodings) {
      decompressedBody = decompressedBody.pipeThrough(
        new fetchAPI.DecompressionStream(contentEncoding as CompressionFormat),
      );
    }
    decompressedResponse = new fetchAPI.Response(decompressedBody, response);
    decompressedResponseMap.set(response, decompressedResponse);
  }
  return decompressedResponse;
}

const terminateEvents = ['SIGINT', 'exit', 'SIGTERM'] as const;
const disposableStacks = new Set<AsyncDisposableStack>();

let eventListenerRegistered = false;

function ensureEventListenerForDisposableStacks() {
  if (eventListenerRegistered) {
    return;
  }
  eventListenerRegistered = true;
  for (const event of terminateEvents) {
    globalThis.process.once(event, function terminateHandler() {
      return Promise.allSettled(
        [...disposableStacks].map(stack => !stack.disposed && stack.disposeAsync()),
      );
    });
  }
}

export function ensureDisposableStackRegisteredForTerminateEvents(
  disposableStack: AsyncDisposableStack,
) {
  if (globalThis.process) {
    ensureEventListenerForDisposableStacks();
    if (!disposableStacks.has(disposableStack)) {
      disposableStacks.add(disposableStack);
      disposableStack.defer(() => {
        disposableStacks.delete(disposableStack);
      });
    }
  }
}

let kMaxEventTargetListeners: symbol | null | undefined;

/** Looked up once, and not before a signal is needed, because other runtimes import this file. */
function getMaxEventTargetListenersKey(): symbol | null {
  if (kMaxEventTargetListeners === undefined) {
    const nodeEvents: any = globalThis.process?.getBuiltinModule?.('node:events');
    kMaxEventTargetListeners = (nodeEvents?.kMaxEventTargetListeners as symbol) ?? null;
  }
  return kMaxEventTargetListeners;
}

class CustomAbortControllerSignal extends EventTarget implements AbortSignal, AbortController {
  aborted = false;
  private _onabort: ((this: AbortSignal, ev: Event) => any) | null = null;
  _reason: any;

  constructor() {
    super();
    const maxListenersKey = getMaxEventTargetListenersKey();
    if (maxListenersKey) {
      // See https://github.com/nodejs/node/pull/55816/files#diff-03bd4f07a1006cb0daaddced702858751b20f5ab7681cb0719c1b1d80d6ca05cR31
      (this as any)[maxListenersKey] = 0;
    }
  }

  throwIfAborted(): void {
    if (this._nativeCtrl?.signal?.throwIfAborted) {
      return this._nativeCtrl.signal.throwIfAborted();
    }
    if (this.aborted) {
      throw this._reason;
    }
  }

  private _nativeCtrl?: AbortController;

  ensureNativeCtrl() {
    if (!this._nativeCtrl) {
      const isAborted = this.aborted;
      this._nativeCtrl = new AbortController();
      if (isAborted) {
        this._nativeCtrl.abort(this._reason);
      }
    }
    return this._nativeCtrl;
  }

  abort(reason?: any) {
    if (this._nativeCtrl?.abort) {
      return this._nativeCtrl?.abort(reason);
    }
    this._reason = reason || new DOMException('This operation was aborted', 'AbortError');
    this.aborted = true;
    this.dispatchEvent(new Event('abort'));
  }

  get signal(): AbortSignal {
    if (this._nativeCtrl?.signal) {
      return this._nativeCtrl.signal;
    }
    return this;
  }

  get reason(): any {
    if (this._nativeCtrl?.signal) {
      return this._nativeCtrl.signal.reason;
    }
    return this._reason;
  }

  get onabort() {
    if (this._onabort) {
      return this._onabort;
    }
    return this._onabort;
  }

  set onabort(value) {
    if (this._nativeCtrl?.signal) {
      this._nativeCtrl.signal.onabort = value;
      return;
    }
    if (this._onabort) {
      this.removeEventListener('abort', this._onabort);
    }
    this._onabort = value;
    if (value) {
      this.addEventListener('abort', value);
    }
  }
}

function isDependantSignalsKey(prop: string | symbol) {
  return typeof prop === 'symbol' && !!prop.description?.includes('kDependantSignals');
}

const customAbortControllerSignalHandler: ProxyHandler<CustomAbortControllerSignal> = {
  get(target, prop, receiver) {
    if (isDependantSignalsKey(prop)) {
      const nativeCtrl = target.ensureNativeCtrl();
      return Reflect.get(nativeCtrl.signal, prop, nativeCtrl.signal);
    }
    return Reflect.get(target, prop, receiver);
  },
  set(target, prop, value, receiver) {
    if (isDependantSignalsKey(prop)) {
      const nativeCtrl = target.ensureNativeCtrl();
      return Reflect.set(nativeCtrl.signal, prop, value, nativeCtrl.signal);
    }
    return Reflect.set(target, prop, value, receiver);
  },
  getPrototypeOf() {
    return AbortSignal.prototype;
  },
};

export function createCustomAbortControllerSignal() {
  if (globalThis.Bun || globalThis.Deno) {
    return new AbortController();
  }
  return new Proxy(new CustomAbortControllerSignal(), customAbortControllerSignalHandler);
}
