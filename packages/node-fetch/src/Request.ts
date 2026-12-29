import { Agent as HTTPAgent } from 'node:http';
import { Agent as HTTPSAgent } from 'node:https';
import { BodyPonyfillInit, PonyfillBody, PonyfillBodyOptions } from './Body.js';
import { PonyfillHeaders, PonyfillHeadersInit } from './Headers.js';
import { PonyfillURL } from './URL.js';

function isRequest(input: any): input is PonyfillRequest {
  return input[Symbol.toStringTag] === 'Request';
}

export type RequestPonyfillInit = PonyfillBodyOptions &
  Omit<RequestInit, 'body' | 'headers'> & {
    body?: BodyPonyfillInit | null | undefined;
    duplex?: 'half' | 'full' | undefined;
    headers?: PonyfillHeadersInit | undefined;
    headersSerializer?: HeadersSerializer | undefined;
    agent?: HTTPAgent | HTTPSAgent | false | undefined;
  };

type HeadersSerializer = (
  headers: Headers,
  onContentLength?: (contentLength: string) => void,
) => string[];

function isURL(obj: any): obj is URL {
  return obj?.href != null;
}

/**
 * The agents of Node have an own `protocol` property and only support that protocol. Other agents,
 * for example proxy agents, resolve the protocol per request, and `https-proxy-agent` does not
 * extend the `Agent` of `node:https`. So only leave out an agent that is known not to fit.
 */
function isAgentForProtocol(agent: HTTPAgent | HTTPSAgent, protocol: string): boolean {
  // Node requires this method and rejects any other object
  if (typeof (agent as { addRequest?: unknown }).addRequest !== 'function') {
    return false;
  }
  const agentProtocol: unknown = Object.getOwnPropertyDescriptor(agent, 'protocol')?.value;
  return agentProtocol == null || agentProtocol === protocol;
}

/**
 * `@whatwg-node/server` looks this key up on the `Request` class it was given. A global symbol
 * lets both packages find it without depending on each other.
 */
const kCreateNodeRequest = Symbol.for('@whatwg-node/node-fetch/createNodeRequest');

/** Builds the parts of a Node.js request when something reads them. */
interface NodeRequestHooks {
  url(nodeRequest: any): string;
  headers(nodeRequest: any): PonyfillHeadersInit;
  signal(nodeRequest: any, nodeResponse: any): AbortSignal;
}

/**
 * Kept in the `options` of `Body`. Adding fields to `PonyfillRequest` instead slows down every
 * request, also those of uWebSockets.js.
 */
class NodeRequestState {
  constructor(
    public hooks: NodeRequestHooks,
    public nodeRequest: unknown,
    public nodeResponse: unknown,
  ) {}
}

// Marks a construction from `kCreateNodeRequest`. The body and the state are handed over in
// module variables, so that no other init object is created for each request.
const NODE_REQUEST_INPUT = {} as unknown as RequestInfo;
let nodeRequestBody: BodyPonyfillInit | null = null;
let nodeRequestState: NodeRequestState | undefined;

const inheritedRequestInitKeys = [
  'agent',
  'cache',
  'credentials',
  'duplex',
  'headersSerializer',
  'integrity',
  'keepalive',
  'method',
  'mode',
  'redirect',
  'signal',
] as const;

export class PonyfillRequest<TJSON = any> extends PonyfillBody<TJSON> implements Request {
  constructor(input: RequestInfo | URL, options?: RequestPonyfillInit) {
    let _url: string | undefined;
    let _parsedUrl: URL | undefined;
    let bodyInit: BodyPonyfillInit | null = null;
    let requestInit: RequestPonyfillInit | undefined;

    if (typeof input === 'string') {
      _url = input;
    } else if (input === NODE_REQUEST_INPUT) {
      bodyInit = nodeRequestBody;
      requestInit = nodeRequestState as unknown as RequestPonyfillInit;
      nodeRequestBody = null;
      nodeRequestState = undefined;
    } else if (isURL(input)) {
      _parsedUrl = input;
    } else if (isRequest(input)) {
      if (input._parsedUrl) {
        _parsedUrl = input._parsedUrl;
      } else if (input._url) {
        _url = input._url;
      } else {
        _url = input.url;
      }
      // The copy takes the signal over through `Body`, so it has to exist now
      input._loadDeferredSignal?.();
      bodyInit = input.body;
      requestInit = input;
    }

    if (options != null) {
      if (requestInit) {
        // Members that `init` leaves out keep the input request's values
        const inputRequest = requestInit as Record<string, unknown>;
        // Read each member once below, so a getter cannot give two different values
        const mergedInit: Record<string, unknown> = { formDataLimits: options.formDataLimits };
        const initMembers = options as Record<string, unknown>;
        for (const key of inheritedRequestInitKeys) {
          // Read through property access so members defined as getters (e.g. on a Request) count
          const value = initMembers[key];
          if (value !== undefined) {
            mergedInit[key] = value;
          } else if (key === 'signal' && input instanceof PonyfillRequest) {
            // Avoid the `signal` getter, which would create a signal on the input request
            mergedInit[key] = input._signal;
          } else {
            mergedInit[key] = inputRequest[key];
          }
        }
        mergedInit['referrer'] = options.referrer;
        mergedInit['referrerPolicy'] = options.referrerPolicy;
        const inputBody = bodyInit;
        const initBody = options.body;
        const method = (mergedInit['method'] as string | undefined)?.toUpperCase() || 'GET';
        if (initBody != null) {
          bodyInit = initBody;
        } else if (method === 'GET' || method === 'HEAD') {
          bodyInit = null;
        }
        const initHeaders = options.headers;
        if (initHeaders !== undefined) {
          mergedInit['headers'] = initHeaders;
        } else {
          const headers = new PonyfillHeaders(inputRequest['headers'] as PonyfillHeadersInit);
          headers._snapshotHeadersInit();
          // The input's Content-Length describes its body, not a replaced or dropped one
          if (bodyInit !== inputBody) {
            headers.delete('content-length');
          }
          mergedInit['headers'] = headers;
        }
        requestInit = mergedInit as RequestPonyfillInit;
      } else {
        bodyInit = options.body || null;
        requestInit = options;
      }
    }

    super(bodyInit, requestInit);

    this._url = _url;
    this._parsedUrl = _parsedUrl;

    this.cache = requestInit?.cache || 'default';
    this.credentials = requestInit?.credentials || 'same-origin';
    if (input !== NODE_REQUEST_INPUT) {
      this._headers = new PonyfillHeaders(requestInit?.headers);
    }
    this.integrity = requestInit?.integrity || '';
    this.keepalive = requestInit?.keepalive != null ? requestInit?.keepalive : false;

    this.method = requestInit?.method?.toUpperCase() || 'GET';
    this.mode = requestInit?.mode || 'cors';
    this.redirect = requestInit?.redirect || 'follow';
    this.referrer = requestInit?.referrer || 'about:client';
    this.referrerPolicy = requestInit?.referrerPolicy || 'no-referrer';
    this.headersSerializer = requestInit?.headersSerializer;
    this.duplex = requestInit?.duplex || 'half';

    this.destination = 'document';
    this.priority = 'auto';

    if (this.method !== 'GET' && this.method !== 'HEAD') {
      this.handleContentLengthHeader(true);
    }

    if (requestInit?.agent != null) {
      if (requestInit.agent === false) {
        this.agent = false;
      } else if (isAgentForProtocol(requestInit.agent, this.parsedUrl.protocol)) {
        this.agent = requestInit.agent;
      }
    }
  }

  headersSerializer?: HeadersSerializer | undefined;
  cache: RequestCache;
  credentials: RequestCredentials;
  destination: RequestDestination;
  private _headers: Headers | undefined;
  integrity: string;
  keepalive: boolean;
  method: string;
  mode: RequestMode;
  priority: 'auto' | 'high' | 'low';
  redirect: RequestRedirect;
  referrer: string;
  referrerPolicy: ReferrerPolicy;
  _url: string | undefined;

  get signal(): AbortSignal {
    if (this._signal == null) {
      this._loadDeferredSignal();
    }
    this._signal ||= new AbortController().signal;
    return this._signal;
  }

  get url(): string {
    if (this._url == null) {
      if (this._parsedUrl) {
        this._url = this._parsedUrl.toString();
      } else if (this.options instanceof NodeRequestState) {
        this._url = this.options.hooks.url(this.options.nodeRequest);
      } else {
        throw new TypeError('Invalid URL');
      }
    }
    return this._url;
  }

  _parsedUrl: URL | undefined;
  get parsedUrl(): URL {
    if (this._parsedUrl == null) {
      if (this._url == null && this.options instanceof NodeRequestState) {
        this._url = this.options.hooks.url(this.options.nodeRequest);
      }
      if (this._url != null) {
        this._parsedUrl = new PonyfillURL(this._url, 'http://localhost');
      } else {
        throw new TypeError('Invalid URL');
      }
    }
    return this._parsedUrl;
  }

  duplex: 'half' | 'full';

  agent: HTTPAgent | HTTPSAgent | false | undefined;

  clone(): PonyfillRequest<TJSON> {
    return this;
  }

  /** Creates a request whose URL, headers and signal are built on first use. */
  static [kCreateNodeRequest](
    method: string | undefined,
    body: BodyPonyfillInit | null,
    hooks: NodeRequestHooks,
    nodeRequest: unknown,
    nodeResponse: unknown,
  ): PonyfillRequest {
    nodeRequestBody = body;
    nodeRequestState = new NodeRequestState(hooks, nodeRequest, nodeResponse);
    const request = new PonyfillRequest(NODE_REQUEST_INPUT);
    request.method = method?.toUpperCase() || 'GET';
    return request;
  }

  get headers(): Headers {
    return this._headers === undefined ? this._loadDeferredHeaders() : this._headers;
  }

  set headers(headers: Headers) {
    // Keep the content type and length the request had before its headers are replaced
    this._loadDeferredContentHeaders();
    this._headers = headers;
  }

  private _loadDeferredHeaders(): Headers {
    const state = this.options as unknown as NodeRequestState;
    const headers = new PonyfillHeaders(state.hooks.headers(state.nodeRequest));
    this._headers = headers;
    if (this.method !== 'GET' && this.method !== 'HEAD') {
      this.handleContentLengthHeader(true);
    }
    return headers;
  }

  protected override _loadDeferredContentHeaders() {
    if (this._headers === undefined && this.method !== 'GET' && this.method !== 'HEAD') {
      this._loadDeferredHeaders();
    }
  }

  override _loadDeferredSignal() {
    const state = this.options;
    if (this._signal == null && state instanceof NodeRequestState) {
      this._signal = state.hooks.signal(state.nodeRequest, state.nodeResponse);
      state.nodeResponse = undefined;
    }
  }

  [Symbol.toStringTag] = 'Request';
}
