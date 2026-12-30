import { chain, getInstrumented } from '@envelop/instrumentation';
import { AsyncDisposableStack, DisposableSymbols } from '@whatwg-node/disposablestack';
import * as DefaultFetchAPI from '@whatwg-node/fetch';
import {
  handleMaybePromise,
  MaybePromise,
  fakePromise as toPromise,
  unfakePromise,
} from '@whatwg-node/promise-helpers';
import {
  Instrumentation,
  OnRequestHook,
  OnResponseHook,
  ServerAdapterPlugin,
} from './plugins/types.js';
import {
  FetchAPI,
  FetchEvent,
  ServerAdapter,
  ServerAdapterBaseObject,
  ServerAdapterObject,
  ServerAdapterRequestHandler,
  type ServerAdapterInitialContext,
} from './types.js';
import {
  cancelUnsentResponseBody,
  completeAssign,
  createCustomAbortControllerSignal,
  discardUnreadNodeRequestBody,
  ensureDisposableStackRegisteredForTerminateEvents,
  handleAbortSignalAndPromiseResponse,
  handleErrorFromRequestHandler,
  isFetchEvent,
  isNodeRequest,
  isolateObject,
  isPromise,
  isRequestInit,
  isServerResponse,
  iterateAsyncVoid,
  NodeRequest,
  NodeResponse,
  normalizeNodeRequest,
  sendNodeResponse,
} from './utils.js';
import {
  discardUnreadUWSRequestBody,
  fakePromise,
  getRequestFromUWSRequest,
  isUWSResponse,
  sendResponseToUwsOpts,
  type UWSRequest,
  type UWSResponse,
} from './uwebsockets.js';

type RequestContainer = { request: Request };

// Required for envs like nextjs edge runtime
function isRequestAccessible(serverContext: any): serverContext is RequestContainer {
  try {
    return !!serverContext?.request;
  } catch {
    return false;
  }
}

export interface ServerAdapterOptions<TServerContext> {
  plugins?: ServerAdapterPlugin<TServerContext>[];
  fetchAPI?: Partial<FetchAPI>;
  /**
   * Node.js only!
   *
   * If true, the server adapter will dispose itself when the process is terminated.
   * After the disposal finishes, the `SIGINT` or `SIGTERM` signal is raised again to end the
   * process, unless another listener for that signal was registered.
   * If false, you have to dispose the server adapter by using the `dispose` method,
   * or [Explicit Resource Management](https://www.typescriptlang.org/docs/handbook/release-notes/typescript-5-2.html)
   */
  disposeOnProcessTerminate?: boolean;

  // Internal flags for testing
  __useCustomAbortCtrl?: boolean;
  __useSingleWriteHead?: boolean;
}

const EMPTY_OBJECT = {};

const nativePromiseThen = Promise.prototype.then;

function noop() {}

function logUnexpectedRequestError(err: any) {
  console.error(`Unexpected error while handling request: ${err.message || err}`);
}

const nativeFetchAPI: FetchAPI = {
  fetch: globalThis.fetch,
  Request: globalThis.Request,
  Response: globalThis.Response,
  Headers: globalThis.Headers,
  FormData: globalThis.FormData,
  ReadableStream: globalThis.ReadableStream,
  WritableStream: globalThis.WritableStream,
  TransformStream: globalThis.TransformStream,
  CompressionStream: globalThis.CompressionStream,
  DecompressionStream: globalThis.DecompressionStream,
  TextDecoderStream: globalThis.TextDecoderStream,
  TextEncoderStream: globalThis.TextEncoderStream,
  Blob: globalThis.Blob,
  File: globalThis.File,
  btoa: globalThis.btoa,
  TextEncoder: globalThis.TextEncoder,
  TextDecoder: globalThis.TextDecoder,
  URLPattern: globalThis.URLPattern || DefaultFetchAPI.URLPattern,
  URL: globalThis.URL,
  URLSearchParams: globalThis.URLSearchParams,
};

function createServerAdapter<
  TServerContext = {},
  THandleRequest extends ServerAdapterRequestHandler<TServerContext> =
    ServerAdapterRequestHandler<TServerContext>,
>(
  serverAdapterRequestHandler: THandleRequest,
  options?: ServerAdapterOptions<TServerContext>,
): ServerAdapter<TServerContext, ServerAdapterBaseObject<TServerContext, THandleRequest>>;
function createServerAdapter<
  TServerContext,
  TBaseObject extends ServerAdapterBaseObject<TServerContext>,
>(
  serverAdapterBaseObject: TBaseObject,
  options?: ServerAdapterOptions<TServerContext>,
): ServerAdapter<TServerContext, TBaseObject>;
function createServerAdapter<
  TServerContext = {},
  THandleRequest extends ServerAdapterRequestHandler<TServerContext> =
    ServerAdapterRequestHandler<TServerContext>,
  TBaseObject extends ServerAdapterBaseObject<TServerContext, THandleRequest> =
    ServerAdapterBaseObject<TServerContext, THandleRequest>,
>(
  serverAdapterBaseObject: TBaseObject | THandleRequest,
  options?: ServerAdapterOptions<TServerContext>,
): ServerAdapter<TServerContext, TBaseObject> {
  const useSingleWriteHead =
    options?.__useSingleWriteHead == null ? true : options.__useSingleWriteHead;
  const expectedFetchAPI = {
    ...DefaultFetchAPI,
    ...options?.fetchAPI,
  };
  function pickRightFetchAPI(req: Request) {
    if (req.constructor === expectedFetchAPI.Request) {
      return expectedFetchAPI;
    }
    // Subclasses and Proxies (Next.js `NextRequest` / `proxyNextRequest`) are still
    // platform Requests. Constructor identity misses both; `instanceof` follows the
    // prototype chain, including a Proxy's getPrototypeOf. PonyfillRequest does not
    // extend the platform Request, and the constructor check above keeps exact
    // ponyfill instances on the ponyfill API.
    if (globalThis.Request != null && req instanceof globalThis.Request) {
      return nativeFetchAPI;
    }
    return expectedFetchAPI;
  }
  const givenHandleRequest =
    typeof serverAdapterBaseObject === 'function'
      ? serverAdapterBaseObject
      : serverAdapterBaseObject.handle;

  const onRequestHooks: OnRequestHook<TServerContext & ServerAdapterInitialContext>[] = [];
  const onResponseHooks: OnResponseHook<TServerContext & ServerAdapterInitialContext>[] = [];
  let instrumentation: Instrumentation | undefined;
  const waitUntilPromises = new Set<PromiseLike<unknown>>();
  let _disposableStack: AsyncDisposableStack | undefined;
  function ensureDisposableStack() {
    if (!_disposableStack) {
      _disposableStack = new AsyncDisposableStack();
      if (options?.disposeOnProcessTerminate) {
        ensureDisposableStackRegisteredForTerminateEvents(_disposableStack);
      }
      _disposableStack.defer(() => {
        if (waitUntilPromises.size > 0) {
          return Promise.allSettled(waitUntilPromises).then(
            () => {
              waitUntilPromises.clear();
            },
            () => {
              waitUntilPromises.clear();
            },
          );
        }
      });
    }
    return _disposableStack;
  }

  function waitUntil(maybePromise: MaybePromise<void>) {
    // Ensure that the disposable stack is created
    if (isPromise(maybePromise)) {
      ensureDisposableStack();
      waitUntilPromises.add(maybePromise);
      maybePromise.then(
        () => {
          waitUntilPromises.delete(maybePromise);
        },
        err => {
          console.error(`Unexpected error while waiting: ${err.message || err}`);
          waitUntilPromises.delete(maybePromise);
        },
      );
    }
  }

  if (options?.plugins != null) {
    for (const plugin of options.plugins) {
      if (plugin.instrumentation) {
        instrumentation = instrumentation
          ? chain(instrumentation, plugin.instrumentation)
          : plugin.instrumentation;
      }
      if (plugin.onRequest) {
        onRequestHooks.push(plugin.onRequest);
      }
      if (plugin.onResponse) {
        onResponseHooks.push(plugin.onResponse);
      }
      const disposeFn = plugin[DisposableSymbols.dispose];
      if (disposeFn) {
        ensureDisposableStack().defer(disposeFn);
      }
      const asyncDisposeFn = plugin[DisposableSymbols.asyncDispose];
      if (asyncDisposeFn) {
        ensureDisposableStack().defer(asyncDisposeFn);
      }
      if (plugin.onDispose) {
        ensureDisposableStack().defer(plugin.onDispose);
      }
    }
  }

  let handleRequest: ServerAdapterRequestHandler<TServerContext & ServerAdapterInitialContext> =
    onRequestHooks.length > 0 || onResponseHooks.length > 0
      ? function handleRequest(request, serverContext) {
          const fetchAPI = pickRightFetchAPI(request);
          let requestHandler: ServerAdapterRequestHandler<any> = givenHandleRequest;
          let response: Response | undefined;
          if (onRequestHooks.length === 0) {
            return handleEarlyResponse();
          }
          let url =
            (request as any)['parsedUrl'] ||
            (new Proxy(EMPTY_OBJECT as URL, {
              get(_target, prop, _receiver) {
                url = new fetchAPI.URL(request.url, 'http://localhost');
                return Reflect.get(url, prop, url);
              },
            }) as URL);
          function handleResponse(response: Response) {
            if (onResponseHooks.length === 0) {
              return response;
            }
            return handleMaybePromise(
              () =>
                iterateAsyncVoid(onResponseHooks, onResponseHook =>
                  onResponseHook({
                    request,
                    response,
                    serverContext,
                    setResponse(newResponse) {
                      response = newResponse;
                    },
                    fetchAPI,
                  }),
                ),
              () => response,
            );
          }
          function handleEarlyResponse() {
            if (!response) {
              return handleMaybePromise(
                () => requestHandler(request, serverContext, fetchAPI),
                handleResponse,
              );
            }
            return handleResponse(response);
          }
          return handleMaybePromise(
            () =>
              iterateAsyncVoid(onRequestHooks, (onRequestHook, stopEarly) =>
                onRequestHook({
                  request,
                  setRequest(newRequest) {
                    request = newRequest;
                  },
                  serverContext,
                  fetchAPI,
                  url,
                  requestHandler,
                  setRequestHandler(newRequestHandler) {
                    requestHandler = newRequestHandler;
                  },
                  endResponse(newResponse) {
                    response = newResponse;
                    if (newResponse) {
                      stopEarly();
                    }
                  },
                }),
              ),
            handleEarlyResponse,
          );
        }
      : function handleRequest(request, serverContext) {
          return givenHandleRequest(request, serverContext, pickRightFetchAPI(request));
        };

  if (instrumentation?.request) {
    const originalRequestHandler = handleRequest;
    handleRequest = (request, initialContext, fetchAPI) => {
      return getInstrumented({ request }).asyncFn(instrumentation.request, originalRequestHandler)(
        request,
        initialContext,
        fetchAPI,
      );
    };
  }

  // This is a case for Node, so expected Fetch API can be used
  const useCustomAbortCtrl =
    options?.__useCustomAbortCtrl == null
      ? expectedFetchAPI.Request !== globalThis.Request
      : options.__useCustomAbortCtrl;

  function handleNodeRequestAndResponse(
    nodeRequest: NodeRequest,
    nodeResponseOrContainer: NodeResponse | { raw: NodeResponse },
    ...ctx: Partial<TServerContext>[]
  ) {
    const nodeResponse: NodeResponse =
      (nodeResponseOrContainer as any).raw || nodeResponseOrContainer;
    const serverContext = ctx.length > 1 ? completeAssign(...ctx) : ctx[0] || {};
    // Ensure `waitUntil` is available in the server context
    if (!serverContext.waitUntil) {
      serverContext.waitUntil = waitUntil;
    }
    const request = normalizeNodeRequest(
      nodeRequest,
      expectedFetchAPI,
      nodeResponse,
      useCustomAbortCtrl,
    );
    return handleMaybePromise(
      () => handleRequest(request, serverContext, expectedFetchAPI),
      response => {
        // Framework integrations (Fastify/Koa/Hapi) send the Response themselves; still discard
        // unread Node request bytes so keep-alive is not blocked after early endResponse.
        discardUnreadNodeRequestBody(nodeRequest, response, request);
        return response;
      },
      err => {
        discardUnreadNodeRequestBody(nodeRequest);
        throw err;
      },
    );
  }

  function sendListenerResponse(
    nodeRequest: NodeRequest,
    nodeResponse: NodeResponse,
    response: Response,
  ): MaybePromise<void> {
    let sent$: Promise<void>;
    try {
      const sent = sendNodeResponse(response, nodeResponse, nodeRequest, useSingleWriteHead);
      if (!isPromise(sent)) {
        return;
      }
      sent$ = toPromise(sent).then(noop, logUnexpectedRequestError);
    } catch (err) {
      logUnexpectedRequestError(err);
      return;
    }
    return unfakePromise(sent$);
  }

  function sendListenerError(
    nodeRequest: NodeRequest,
    nodeResponse: NodeResponse,
    err: unknown,
  ): MaybePromise<void> {
    let response: Response;
    try {
      // For request listener case, the expected fetchAPI can be used
      response = handleErrorFromRequestHandler(err, expectedFetchAPI.Response);
    } catch (unexpected) {
      logUnexpectedRequestError(unexpected);
      return;
    }
    return sendListenerResponse(nodeRequest, nodeResponse, response);
  }

  function failListener(
    nodeRequest: NodeRequest,
    nodeResponse: NodeResponse,
    err: unknown,
  ): MaybePromise<void> {
    try {
      discardUnreadNodeRequestBody(nodeRequest);
    } catch (discardErr) {
      return sendListenerError(nodeRequest, nodeResponse, discardErr);
    }
    return sendListenerError(nodeRequest, nodeResponse, err);
  }

  function finishListener(
    nodeRequest: NodeRequest,
    nodeResponse: NodeResponse,
    request: Request,
    response: Response,
  ): MaybePromise<void> {
    try {
      discardUnreadNodeRequestBody(nodeRequest, response, request);
    } catch (err) {
      return sendListenerError(nodeRequest, nodeResponse, err);
    }
    return sendListenerResponse(nodeRequest, nodeResponse, response);
  }

  // Fake promises and other thenables keep the nested chain, because their `then` can return
  // a promise of its own that rejects after the callbacks ran
  function awaitThenableListener(
    nodeRequest: NodeRequest,
    nodeResponse: NodeResponse,
    request: Request,
    response$: Promise<Response>,
  ): MaybePromise<void> {
    const send = (response: Response) =>
      sendNodeResponse(response, nodeResponse, nodeRequest, useSingleWriteHead);
    return handleMaybePromise(
      () =>
        handleMaybePromise(
          () =>
            handleMaybePromise(
              () => response$,
              response => {
                discardUnreadNodeRequestBody(nodeRequest, response, request);
                return response;
              },
              err => {
                discardUnreadNodeRequestBody(nodeRequest);
                throw err;
              },
            ),
          send,
          // For request listener case, the expected fetchAPI can be used
          err => send(handleErrorFromRequestHandler(err, expectedFetchAPI.Response)),
        ),
      noop,
      logUnexpectedRequestError,
    );
  }

  function awaitListener(
    nodeRequest: NodeRequest,
    nodeResponse: NodeResponse,
    request: Request,
    response$: Promise<Response>,
  ): MaybePromise<void> {
    let native: boolean;
    try {
      native =
        Object.getPrototypeOf(response$) === Promise.prototype &&
        response$.then === nativePromiseThen;
    } catch {
      native = false;
    }
    if (!native) {
      return awaitThenableListener(nodeRequest, nodeResponse, request, response$);
    }
    return response$.then(
      response => finishListener(nodeRequest, nodeResponse, request, response),
      err => failListener(nodeRequest, nodeResponse, err),
    );
  }

  // Same steps as `handleNodeRequestAndResponse` followed by sending the response, in one chain.
  // Closures are only made when the handler returns a promise.
  function listenForRequest(
    nodeRequest: NodeRequest,
    nodeResponse: NodeResponse,
    ctx: Partial<TServerContext>[] | undefined,
  ): MaybePromise<void> {
    const serverContext: any = {
      req: nodeRequest,
      res: nodeResponse,
      waitUntil,
    };
    let request: Request;
    try {
      const responseForRequest: NodeResponse = (nodeResponse as any).raw || nodeResponse;
      if (ctx !== undefined) {
        completeAssign(serverContext, ...ctx);
        if (!serverContext.waitUntil) {
          serverContext.waitUntil = waitUntil;
        }
      }
      request = normalizeNodeRequest(
        nodeRequest,
        expectedFetchAPI,
        responseForRequest,
        useCustomAbortCtrl,
      );
    } catch (err) {
      return sendListenerError(nodeRequest, nodeResponse, err);
    }

    let response$: MaybePromise<Response>;
    let responseIsPromise: boolean;
    try {
      response$ = handleRequest(request, serverContext, expectedFetchAPI);
      responseIsPromise = isPromise(response$);
    } catch (err) {
      return failListener(nodeRequest, nodeResponse, err);
    }
    if (responseIsPromise) {
      return awaitListener(nodeRequest, nodeResponse, request, response$ as Promise<Response>);
    }
    return finishListener(nodeRequest, nodeResponse, request, response$ as Response);
  }

  function requestListener(
    nodeRequest: NodeRequest,
    nodeResponse: NodeResponse,
    ...ctx: Partial<TServerContext>[]
  ) {
    return listenForRequest(nodeRequest, nodeResponse, ctx.length > 0 ? ctx : undefined);
  }

  function handleUWS(res: UWSResponse, req: UWSRequest, ...ctx: Partial<TServerContext>[]) {
    const defaultServerContext = {
      res,
      req,
      waitUntil,
    };
    const filteredCtxParts = ctx.filter(partCtx => partCtx != null);
    const serverContext =
      filteredCtxParts.length > 0
        ? completeAssign(defaultServerContext, ...ctx)
        : defaultServerContext;

    const controller = useCustomAbortCtrl
      ? createCustomAbortControllerSignal()
      : new AbortController();
    const originalResEnd = res.end.bind(res);
    let resEnded = false;
    res.end = function (data: any) {
      resEnded = true;
      return originalResEnd(data);
    };
    const originalOnAborted = res.onAborted.bind(res);
    originalOnAborted(function () {
      controller.abort();
    });
    res.onAborted = function (cb: () => void) {
      controller.signal.addEventListener('abort', cb, { once: true });
    };
    // For this case, picking a different Fetch API is not needed
    const request = getRequestFromUWSRequest({
      req,
      res,
      fetchAPI: expectedFetchAPI,
      controller,
    });
    return handleMaybePromise(
      () =>
        handleMaybePromise(
          () => handleRequest(request, serverContext, expectedFetchAPI),
          response => response,
          err => handleErrorFromRequestHandler(err, expectedFetchAPI.Response),
        ),
      response => {
        if (!controller.signal.aborted && !resEnded) {
          // If the handler never touched the body, drop buffered upload chunks before writing
          // so long-lived / streaming responses do not retain an unread body in memory.
          discardUnreadUWSRequestBody(request);
          return handleMaybePromise(
            () => sendResponseToUwsOpts(res, response, controller, expectedFetchAPI),
            r => r,
            err => {
              console.error(`Unexpected error while handling request: ${err.message || err}`);
            },
          );
        }
        cancelUnsentResponseBody(response);
      },
    );
  }

  function handleEvent(event: FetchEvent, ...ctx: Partial<TServerContext>[]): void {
    if (!event.respondWith || !event.request) {
      throw new TypeError(`Expected FetchEvent, got ${event}`);
    }
    const filteredCtxParts = ctx.filter(partCtx => partCtx != null);
    const serverContext =
      filteredCtxParts.length > 0
        ? completeAssign({}, event, ...filteredCtxParts)
        : isolateObject(event);
    const response$ = handleRequest(event.request, serverContext, expectedFetchAPI);
    event.respondWith(response$);
  }

  function handleRequestWithWaitUntil(request: Request, ...ctx: Partial<TServerContext>[]) {
    const filteredCtxParts: any[] = ctx.filter(partCtx => partCtx != null);
    const serverContext =
      filteredCtxParts.length > 1
        ? completeAssign({}, ...filteredCtxParts)
        : isolateObject(
            filteredCtxParts[0],
            filteredCtxParts[0] == null || filteredCtxParts[0].waitUntil == null
              ? waitUntil
              : undefined,
          );
    return handleRequest(request, serverContext, expectedFetchAPI);
  }

  const fetchFn: ServerAdapterObject<TServerContext>['fetch'] = (
    input,
    ...maybeCtx: Partial<TServerContext>[]
  ) => {
    if (typeof input === 'string' || 'href' in input) {
      const [initOrCtx, ...restOfCtx] = maybeCtx;
      if (isRequestInit(initOrCtx)) {
        // For this case, it is not possible to get a native Request object
        // So it is ok to pick the expected one
        const request = new expectedFetchAPI.Request(input, initOrCtx);
        const res$ = handleRequestWithWaitUntil(request, ...restOfCtx);
        const signal = (initOrCtx as RequestInit).signal;
        if (signal) {
          return handleAbortSignalAndPromiseResponse(res$, signal);
        }
        return res$;
      }
      const request = new expectedFetchAPI.Request(input);
      return handleRequestWithWaitUntil(request, ...maybeCtx);
    }
    const res$ = handleRequestWithWaitUntil(input, ...maybeCtx);
    return handleAbortSignalAndPromiseResponse(res$, input.signal);
  };

  const dispatchRequest = (
    input:
      | Request
      | FetchEvent
      | NodeRequest
      | ({ request: Request } & Partial<TServerContext>)
      | UWSResponse,
    ...maybeCtx: Partial<TServerContext>[]
  ): MaybePromise<Response> | MaybePromise<void> => {
    // If it is a Node request
    const [initOrCtxOrRes, ...restOfCtx] = maybeCtx;

    if (isNodeRequest(input)) {
      if (!isServerResponse(initOrCtxOrRes)) {
        throw new TypeError(`Expected ServerResponse, got ${initOrCtxOrRes}`);
      }
      return requestListener(input, initOrCtxOrRes, ...restOfCtx);
    }

    if (isUWSResponse(input)) {
      return handleUWS(input, initOrCtxOrRes as any, ...restOfCtx);
    }

    if (isServerResponse(initOrCtxOrRes)) {
      throw new TypeError('Got Node response without Node request');
    }

    // Is input a container object over Request?
    if (isRequestAccessible(input)) {
      // Is it FetchEvent?
      if (isFetchEvent(input)) {
        return handleEvent(input, ...maybeCtx);
      }
      // In this input is also the context
      return handleRequestWithWaitUntil(input.request, input, ...maybeCtx);
    }

    // Or is it Request itself?
    // Then ctx is present and it is the context
    return fetchFn(input, ...maybeCtx);
  };

  // Node.js calls a listener with the request and the response only, which needs no argument arrays
  function genericRequestHandler(input: any): any {
    if (arguments.length === 2) {
      // eslint-disable-next-line prefer-rest-params
      const second = arguments[1];
      if (isNodeRequest(input) && isServerResponse(second)) {
        return listenForRequest(input, second, undefined);
      }
    }
    // eslint-disable-next-line prefer-rest-params
    return Reflect.apply(dispatchRequest, undefined, arguments);
  }

  const adapterObj: ServerAdapterObject<TServerContext> = {
    handleRequest: handleRequestWithWaitUntil,
    fetch: fetchFn,
    handleNodeRequestAndResponse,
    requestListener,
    handleEvent,
    handleUWS,
    handle: genericRequestHandler as ServerAdapterObject<TServerContext>['handle'],
    get disposableStack() {
      return ensureDisposableStack();
    },
    [DisposableSymbols.asyncDispose]() {
      if (_disposableStack && !_disposableStack.disposed) {
        return _disposableStack.disposeAsync();
      }
      return fakePromise();
    },
    dispose() {
      if (_disposableStack && !_disposableStack.disposed) {
        return _disposableStack.disposeAsync();
      }
      return fakePromise();
    },
    waitUntil,
  };

  const serverAdapter = new Proxy(genericRequestHandler, {
    // It should have all the attributes of the handler function and the server instance

    has: (_, prop) => {
      return (
        prop in adapterObj ||
        prop in genericRequestHandler ||
        (serverAdapterBaseObject && prop in serverAdapterBaseObject)
      );
    },
    get: (_, prop) => {
      // Somehow Deno and Node 24 don't like bound dispose functions
      if (globalThis.Deno || prop === Symbol.asyncDispose || prop === Symbol.dispose) {
        const adapterProp = Reflect.get(adapterObj, prop, adapterObj);
        if (adapterProp) {
          return adapterProp;
        }
      }
      const adapterProp = (adapterObj as any)[prop];
      if (adapterProp) {
        if (adapterProp.bind) {
          return adapterProp.bind(adapterObj);
        }
        return adapterProp;
      }
      const handleProp = (genericRequestHandler as any)[prop];
      if (handleProp) {
        if (handleProp.bind) {
          return handleProp.bind(genericRequestHandler);
        }
        return handleProp;
      }
      if (serverAdapterBaseObject) {
        const serverAdapterBaseObjectProp = (serverAdapterBaseObject as any)[prop];
        if (serverAdapterBaseObjectProp) {
          if (serverAdapterBaseObjectProp.bind) {
            return function (...args: any[]) {
              const returnedVal = (serverAdapterBaseObject as any)[prop](...args);
              if (returnedVal === serverAdapterBaseObject) {
                return serverAdapter;
              }
              return returnedVal;
            };
          }
          return serverAdapterBaseObjectProp;
        }
      }
    },
  });
  return serverAdapter as ServerAdapter<TServerContext, TBaseObject>;
}

export { createServerAdapter };
