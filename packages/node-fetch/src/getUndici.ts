import { createRequire } from 'node:module';
import path from 'node:path';
import type { Readable } from 'node:stream';
import { pathToFileURL } from 'node:url';
import type { Agent, Dispatcher } from 'undici';

export type UndiciInterceptors = {
  redirect: (opts?: { maxRedirections?: number }) => Dispatcher.DispatcherComposeInterceptor;
  decompress: (opts?: Record<string, unknown>) => Dispatcher.DispatcherComposeInterceptor;
  dns: (opts?: { maxTTL?: number; dualStack?: boolean }) => Dispatcher.DispatcherComposeInterceptor;
};

export type UndiciRequestResult = {
  statusCode: number;
  headers: Record<string, string | string[] | undefined>;
  body: Readable & {
    bytes(): Promise<Uint8Array>;
  };
};

export type UndiciRequestFn = (
  url: string | URL,
  options: Record<string, unknown> & { dispatcher?: Dispatcher },
) => Promise<UndiciRequestResult>;

export type UndiciModule = {
  Agent: typeof Agent;
  parseURL: (url: string | URL | object) => URL;
  interceptors: UndiciInterceptors;
  request: UndiciRequestFn;
};

const DISABLE_KEY = Symbol.for('whatwg-node.disable-undici');
export const ENABLE_UNDICI_TRANSPORT_KEY = Symbol.for('whatwg-node.enable-undici');

export function isUndiciTransportEnabled(): boolean {
  if ((globalThis as Record<symbol, unknown>)[DISABLE_KEY]) {
    return false;
  }
  if (process.env.WHATWG_NODE_DISABLE_UNDICI) {
    return false;
  }
  return (
    process.env.WHATWG_NODE_ENABLE_UNDICI === '1' ||
    (globalThis as Record<symbol, unknown>)[ENABLE_UNDICI_TRANSPORT_KEY] === true
  );
}
const LEGACY_DISPATCHER = Symbol.for('undici.globalDispatcher.1');

let cached: UndiciModule | null | undefined;

function createRequireFromCwd() {
  // Avoid `import.meta.url` so Jest's CJS transform keeps working.
  return createRequire(pathToFileURL(path.join(process.cwd(), '_')).href);
}

function loadInterceptors(require: NodeRequire, undiciRoot: string): UndiciInterceptors {
  return {
    redirect: require(path.join(undiciRoot, 'lib/interceptor/redirect.js')),
    decompress: require(path.join(undiciRoot, 'lib/interceptor/decompress.js')),
    dns: require(path.join(undiciRoot, 'lib/interceptor/dns.js')),
  };
}

/**
 * Prefer loading Agent/interceptors without executing `undici`'s index.js.
 * The package entry calls `setGlobalDispatcher` and overwrites
 * `Symbol.for('undici.globalDispatcher.1')`, which breaks Node's built-in `fetch`
 * when the bundled and npm undici versions disagree (e.g. content-length checks).
 */
function bindDispatcherRequest(require: NodeRequire, undiciRoot: string): UndiciRequestFn {
  const apiRequest = require(path.join(undiciRoot, 'lib/api/api-request.js')) as {
    (
      this: Dispatcher,
      opts: Record<string, unknown>,
      callback?: (err: Error | null, data: UndiciRequestResult) => void,
    ): Promise<UndiciRequestResult> | void;
  };
  const util = require(path.join(undiciRoot, 'lib/core/util.js')) as {
    parseURL: (url: string | URL | object) => URL;
  };
  return (url, options) => {
    const dispatcher = options.dispatcher;
    if (dispatcher == null) {
      return Promise.reject(new Error('undici dispatcher is required'));
    }
    const parsed = util.parseURL(url);
    const { dispatcher: _dispatcher, ...rest } = options;
    const opts = {
      ...rest,
      origin: parsed.origin,
      path: parsed.search ? `${parsed.pathname}${parsed.search}` : parsed.pathname,
      method: (rest.method as string | undefined) || (rest.body ? 'PUT' : 'GET'),
    };
    return new Promise((resolve, reject) => {
      apiRequest.call(dispatcher, opts, (err, data) => {
        if (err) {
          reject(err);
          return;
        }
        resolve(data!);
      });
    });
  };
}

function loadUndiciSideEffectFree(require: NodeRequire): UndiciModule {
  const undiciRoot = path.dirname(require.resolve('undici/package.json'));
  const AgentCtor = require(path.join(undiciRoot, 'lib/dispatcher/agent.js')) as typeof Agent;
  const util = require(path.join(undiciRoot, 'lib/core/util.js')) as {
    parseURL: (url: string | URL | object) => URL;
  };
  return {
    Agent: AgentCtor,
    parseURL: util.parseURL.bind(util),
    interceptors: loadInterceptors(require, undiciRoot),
    request: bindDispatcherRequest(require, undiciRoot),
  };
}

function loadUndiciWithRestore(require: NodeRequire): UndiciModule {
  const prevLegacy = (globalThis as Record<symbol, unknown>)[LEGACY_DISPATCHER];
  // Optional soft-require (same idea as the old libcurl path); not a hard dependency.
  // eslint-disable-next-line import/no-extraneous-dependencies -- optional runtime transport
  const undici = require('undici') as {
    Agent: typeof Agent;
    interceptors: UndiciInterceptors;
    request: UndiciRequestFn;
  };
  if (prevLegacy !== undefined) {
    (globalThis as Record<symbol, unknown>)[LEGACY_DISPATCHER] = prevLegacy;
  }
  return {
    Agent: undici.Agent,
    parseURL: (url: string | URL | object) =>
      typeof url === 'string' || url instanceof URL
        ? new URL(url as string | URL)
        : new URL(String(url)),
    interceptors: undici.interceptors,
    request: (url, options) => undici.request(url, options),
  };
}

function hasRequiredCapabilities(mod: UndiciModule): boolean {
  return typeof mod.interceptors?.decompress === 'function';
}

function loadUndici(): UndiciModule | null {
  if (cached !== undefined) {
    return cached;
  }
  // Bun / Deno already ship a solid native fetch; keep the optional undici
  // transport for Node only (mirrors the old libcurl skip on these runtimes).
  if (globalThis.Bun || globalThis.Deno) {
    cached = null;
    return cached;
  }
  try {
    const require = createRequireFromCwd();
    try {
      cached = loadUndiciSideEffectFree(require);
    } catch {
      cached = loadUndiciWithRestore(require);
    }
    if (cached != null && !hasRequiredCapabilities(cached)) {
      cached = null;
    }
  } catch {
    cached = null;
  }
  return cached;
}

/**
 * Loads optional `undici` when installed. Does not imply the transport is enabled;
 * use {@link isUndiciTransportEnabled} for that.
 *
 * Tests can force the `node:http` path with
 * `globalThis[Symbol.for('whatwg-node.disable-undici')] = true` or
 * `WHATWG_NODE_DISABLE_UNDICI=1` (used by WPT to keep expectation.json stable).
 */
export function getUndici(): UndiciModule | null {
  if ((globalThis as Record<symbol, unknown>)[DISABLE_KEY]) {
    return null;
  }
  if (process.env.WHATWG_NODE_DISABLE_UNDICI) {
    return null;
  }
  return loadUndici();
}

export type { Dispatcher };
