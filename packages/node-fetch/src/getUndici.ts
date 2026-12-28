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

export interface UndiciDispatcher {
  dispatch(
    options: {
      origin: string;
      path: string;
      method: string;
      headers: Record<string, string>;
      body: string | Buffer | NodeJS.ReadableStream | null;
    },
    handler: UndiciHandler,
  ): boolean;
  close(): Promise<void>;
  destroy(): Promise<void>;
}

type DispatcherConstructor = new (options: Record<string, unknown>) => UndiciDispatcher;

export interface UndiciModule {
  Agent: DispatcherConstructor;
  EnvHttpProxyAgent: DispatcherConstructor;
}

export const ENABLE_UNDICI_TRANSPORT = Symbol.for('whatwg-node.enable-undici');

const enabledByEnv = globalThis.process?.env?.WHATWG_NODE_ENABLE_UNDICI === '1';

export function isUndiciTransportEnabled(): boolean {
  return enabledByEnv || (globalThis as Record<symbol, unknown>)[ENABLE_UNDICI_TRANSPORT] === true;
}

let cached: UndiciModule | null | undefined;

/**
 * `undici` is optional and belongs to the application, so it is looked up from the
 * working directory and from the entry script. Only the dispatchers are loaded:
 * the package entry would replace the global dispatcher of Node's own `fetch`.
 */
export function getUndici(): UndiciModule | null {
  if (cached !== undefined) {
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
  return cached;
}
