import { createRequire } from 'node:module';
import { dirname, join, resolve } from 'node:path';

export interface UndiciController {
  abort(reason: Error): void;
  pause(): void;
  resume(): void;
}

export type UndiciHeaders = Record<string, string | string[] | undefined>;

export interface UndiciHandler {
  onRequestStart(controller: UndiciController): void;
  onResponseStart(
    controller: UndiciController,
    statusCode: number,
    headers: UndiciHeaders,
    statusMessage?: string,
  ): void;
  onResponseData(controller: UndiciController, chunk: Buffer): void;
  onResponseEnd(controller: UndiciController): void;
  onResponseError(controller: UndiciController, error: Error): void;
}

export interface UndiciDispatchOptions {
  origin: string;
  servername?: string | undefined;
  path: string;
  method: string;
  headers: Record<string, string> | string[];
  body: string | Buffer | NodeJS.ReadableStream | null;
}

export interface UndiciDispatcher {
  dispatch(options: UndiciDispatchOptions, handler: UndiciHandler): boolean;
  close(): Promise<void>;
  destroy(): Promise<void>;
}

export type DispatcherConstructor = new (options: Record<string, unknown>) => UndiciDispatcher;

export interface UndiciModule {
  Agent: DispatcherConstructor;
  /** Missing for the undici bundled with Node. */
  EnvHttpProxyAgent?: DispatcherConstructor;
}

/** The global dispatcher of Node's own `fetch`, which belongs to the application. */
export interface SharedUndiciDispatcher {
  shared: UndiciDispatcher;
}

export type UndiciTransport = UndiciModule | SharedUndiciDispatcher;

export const ENABLE_UNDICI_TRANSPORT = Symbol.for('whatwg-node.enable-undici');

const enabledByEnv = globalThis.process?.env?.WHATWG_NODE_ENABLE_UNDICI === '1';

export function isUndiciTransportEnabled(): boolean {
  return enabledByEnv || (globalThis as Record<symbol, unknown>)[ENABLE_UNDICI_TRANSPORT] === true;
}

let cached: UndiciTransport | null | undefined;
let followsGlobalDispatcher = false;
let globalDispatcher: unknown;

/**
 * `undici` is optional and belongs to the application, so it is looked up from the
 * working directory and from the entry script. Only the dispatchers are loaded:
 * the package entry would replace the global dispatcher of Node's own `fetch`.
 */
export function getUndici(): UndiciTransport | null {
  if (cached !== undefined) {
    if (followsGlobalDispatcher && readGlobalDispatcher() !== globalDispatcher) {
      cached = loadBundledUndici();
    }
    return cached;
  }
  cached = null;
  if (globalThis.Bun || globalThis.Deno) {
    return cached;
  }
  const bases = [join(process.cwd(), 'noop.js')];
  if (process.argv[1]) {
    bases.push(resolve(process.argv[1]));
  }
  for (const base of bases) {
    try {
      const load = createRequire(base);
      const manifest = load.resolve('undici/package.json');
      // Earlier versions use another handler API.
      if (Number.parseInt(load(manifest).version, 10) < 7) {
        continue;
      }
      const root = dirname(manifest);
      // The proxy agent tunnels with `connect()`, which the package entry adds.
      const Dispatcher = load(join(root, 'lib/dispatcher/dispatcher.js'));
      if (Dispatcher.prototype.connect == null) {
        Object.assign(Dispatcher.prototype, load(join(root, 'lib/api/index.js')));
      }
      cached = {
        Agent: load(join(root, 'lib/dispatcher/agent.js')),
        EnvHttpProxyAgent: load(join(root, 'lib/dispatcher/env-http-proxy-agent.js')),
      };
      break;
    } catch {
      // Not installed there, or a version without these modules.
    }
  }
  if (cached === null) {
    followsGlobalDispatcher = true;
    cached = loadBundledUndici();
  }
  return cached;
}

const GLOBAL_DISPATCHER = Symbol.for('undici.globalDispatcher.2');
// On Node 26 this slot holds a wrapper that only speaks HTTP/1.1.
const LEGACY_GLOBAL_DISPATCHER = Symbol.for('undici.globalDispatcher.1');

function readGlobalDispatcher(): unknown {
  const globals = globalThis as Record<symbol, unknown>;
  return globals[GLOBAL_DISPATCHER] ?? globals[LEGACY_GLOBAL_DISPATCHER];
}

function loadBundledUndici(): UndiciTransport | null {
  const undici = getBundledUndici();
  globalDispatcher = readGlobalDispatcher();
  return undici;
}

/** The undici that Node 24 and later ship, reached through the global dispatcher. */
export function getBundledUndici(): UndiciTransport | null {
  const nodeMajor = Number.parseInt(process.versions.node, 10);
  const undiciMajor = Number.parseInt(process.versions.undici ?? '', 10);
  if (!(nodeMajor >= 24) || !(undiciMajor >= 7)) {
    return null;
  }
  // Reading this global loads the bundled undici and fills the slots.
  if (typeof globalThis.Headers !== 'function') {
    return null;
  }
  const dispatcher = readGlobalDispatcher() as
    (UndiciDispatcher & { constructor: DispatcherConstructor }) | undefined;
  // undici 6 uses another handler API and is the only one with this property.
  if (typeof dispatcher?.dispatch !== 'function' || 'interceptors' in dispatcher) {
    return null;
  }
  if (dispatcher.constructor?.name === 'Agent') {
    return { Agent: dispatcher.constructor };
  }
  return { shared: dispatcher };
}
