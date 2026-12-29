import { execFile } from 'node:child_process';
import { once } from 'node:events';
import http from 'node:http';
import https from 'node:https';
import { createRequire } from 'node:module';
import net, { type AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { promisify } from 'node:util';
import {
  afterAll,
  afterEach,
  beforeAll,
  beforeEach,
  describe,
  expect,
  it,
  jest,
} from '@jest/globals';
import { disableUndiciTransport } from '../../server/test/test-fetch';
import { createEphemeralTlsCerts } from '../../server/test/test-tls-certs';
import { closeUndiciTransport, fetchUndici } from '../src/fetchUndici';
import { getBundledUndici, type UndiciDispatcher, type UndiciTransport } from '../src/getUndici';
import { PonyfillRequest } from '../src/Request';

const execFileAsync = promisify(execFile);
const describeIf = (condition: boolean) => (condition ? describe : describe.skip);

const SLOT = Symbol.for('undici.globalDispatcher.2');
const LEGACY_SLOT = Symbol.for('undici.globalDispatcher.1');
const globals = globalThis as Record<symbol, any>;
const nodeMajor = Number.parseInt(process.versions.node, 10);
const PROXY_VARS = [
  'HTTP_PROXY',
  'http_proxy',
  'HTTPS_PROXY',
  'https_proxy',
  'NO_PROXY',
  'no_proxy',
];

async function listen(server: net.Server): Promise<number> {
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  return (server.address() as AddressInfo).port;
}

async function close(server: http.Server | https.Server) {
  server.closeAllConnections();
  server.close();
  await once(server, 'close');
}

describeIf(!globalThis.Bun && !globalThis.Deno)('bundled undici', () => {
  const savedEnv = Object.fromEntries(PROXY_VARS.map(name => [name, process.env[name]]));
  let savedSlot: any;
  let previousSlot: unknown;
  let previousLegacySlot: unknown;
  let origin: http.Server;
  let secureOrigin: https.Server;
  let proxy: http.Server;
  let originPort: number;
  let securePort: number;
  let proxyUrl: string;
  let proxied: string[] = [];
  let ca: string;
  const tunnels = new Set<net.Socket>();

  beforeAll(async () => {
    previousSlot = globals[SLOT];
    previousLegacySlot = globals[LEGACY_SLOT];
    // Jest does not expose the slots of Node, so an Agent of the same kind stands in.
    const Agent = createRequire(join(process.cwd(), 'noop.js'))('undici/lib/dispatcher/agent.js');
    savedSlot = new Agent();
    globals[SLOT] = savedSlot;
    origin = http.createServer((_req, res) => res.end('origin'));
    originPort = await listen(origin);
    const { caCert, serviceKey, certificate } = await createEphemeralTlsCerts();
    ca = caCert;
    secureOrigin = https.createServer({ key: serviceKey, cert: certificate }, (_req, res) =>
      res.end('secure origin'),
    );
    securePort = await listen(secureOrigin);
    proxy = http.createServer((req, res) => {
      if (!URL.canParse(req.url!)) {
        res.writeHead(400).end();
        return;
      }
      const target = new URL(req.url!);
      proxied.push(target.href);
      const upstream = http.request(
        { host: '127.0.0.1', port: target.port, path: target.pathname, agent: false },
        response => {
          res.writeHead(response.statusCode!, response.headers);
          response.pipe(res);
        },
      );
      upstream.on('error', () => res.destroy());
      req.pipe(upstream);
    });
    proxy.on('connect', (req, client: net.Socket, head) => {
      proxied.push(`CONNECT ${req.url}`);
      const upstream = net.connect(Number(req.url!.split(':').pop()), '127.0.0.1', () => {
        client.write('HTTP/1.1 200 Connection Established\r\n\r\n');
        upstream.write(head);
        upstream.pipe(client);
        client.pipe(upstream);
      });
      for (const socket of [client, upstream]) {
        tunnels.add(socket);
        socket.on('error', () => socket.destroy());
        socket.on('close', () => {
          tunnels.delete(socket);
          client.destroy();
          upstream.destroy();
        });
      }
    });
    proxyUrl = `http://127.0.0.1:${await listen(proxy)}`;
  });

  beforeEach(() => {
    proxied = [];
    for (const name of PROXY_VARS) {
      delete process.env[name];
    }
  });

  afterEach(async () => {
    globals[SLOT] = savedSlot;
    globals[LEGACY_SLOT] = previousLegacySlot;
    await closeUndiciTransport();
  });

  afterAll(async () => {
    globals[SLOT] = previousSlot;
    await savedSlot.destroy();
    await disableUndiciTransport();
    for (const name of PROXY_VARS) {
      if (savedEnv[name] === undefined) {
        delete process.env[name];
      } else {
        process.env[name] = savedEnv[name];
      }
    }
    for (const socket of tunnels) {
      socket.destroy();
    }
    await Promise.all([close(proxy), close(origin), close(secureOrigin)]);
  });

  const url = () => `http://127.0.0.1:${originPort}/`;
  const secureUrl = () => `https://localhost:${securePort}/`;
  const get = async (undici: UndiciTransport, target: string) =>
    (await fetchUndici(undici, new PonyfillRequest(target))).text();

  /** Runs the loader in a plain Node process without an installed undici. */
  async function loadInChild(): Promise<unknown> {
    const script = `
      const { getUndici } = await import(process.env.GET_UNDICI);
      const undici = getUndici();
      const global = globalThis[Symbol.for('undici.globalDispatcher.2')] ??
        globalThis[Symbol.for('undici.globalDispatcher.1')];
      console.log(JSON.stringify(undici && {
        agent: undici.Agent?.name,
        proxyAgent: undici.EnvHttpProxyAgent != null,
        fromGlobal: undici.Agent === global.constructor,
      }));
    `;
    const { stdout } = await execFileAsync(
      process.execPath,
      ['--no-warnings', '--input-type=module', '-e', script],
      {
        cwd: tmpdir(),
        env: {
          ...process.env,
          NODE_USE_ENV_PROXY: '',
          NODE_OPTIONS: '',
          GET_UNDICI: pathToFileURL(join(__dirname, '../src/getUndici.ts')).href,
        },
      },
    );
    return JSON.parse(stdout);
  }

  if (nodeMajor < 24) {
    it('is not used before Node 24', async () => {
      expect(getBundledUndici()).toBeNull();
      expect(await loadInChild()).toBeNull();
    });
    return;
  }

  it('is loaded when no undici is installed', async () => {
    expect(await loadInChild()).toEqual({ agent: 'Agent', proxyAgent: false, fromGlobal: true });
  });

  it('creates an own Agent from the global dispatcher', async () => {
    const undici = getBundledUndici();
    expect(undici).toEqual({ Agent: savedSlot.constructor });
    expect(await get(undici!, url())).toBe('origin');
    await closeUndiciTransport();
    expect(savedSlot.destroyed).toBe(false);
  });

  it('applies the options of the global https agent', async () => {
    const previous = https.globalAgent;
    https.globalAgent = new https.Agent({ ca });
    try {
      expect(await get(getBundledUndici()!, secureUrl())).toBe('secure origin');
    } finally {
      https.globalAgent.destroy();
      https.globalAgent = previous;
    }
  });

  it('reads the legacy slot when the current one is empty', () => {
    globals[SLOT] = undefined;
    globals[LEGACY_SLOT] = savedSlot;
    expect(getBundledUndici()).toEqual({ Agent: (savedSlot as any).constructor });
  });

  it('rejects an undici 6 dispatcher', () => {
    const dispatcher = Object.create(savedSlot);
    dispatcher.interceptors = {};
    globals[SLOT] = dispatcher;
    expect(getBundledUndici()).toBeNull();
  });

  it('reuses another global dispatcher without closing it', async () => {
    const Agent = savedSlot.constructor;
    const agent: UndiciDispatcher = new Agent();
    const shared = {
      dispatch: jest.fn(agent.dispatch.bind(agent)),
      close: jest.fn(async () => {}),
      destroy: jest.fn(async () => {}),
    };
    globals[SLOT] = shared;
    try {
      const undici = getBundledUndici()!;
      expect(undici).toEqual({ shared });
      expect(await get(undici, url())).toBe('origin');
      expect(shared.dispatch).toHaveBeenCalledTimes(1);
      await closeUndiciTransport();
      expect(shared.close).not.toHaveBeenCalled();
      expect(shared.destroy).not.toHaveBeenCalled();
    } finally {
      await agent.destroy();
    }
  });

  it('follows a replacement of the global dispatcher', async () => {
    const Agent = savedSlot.constructor;
    const agent: UndiciDispatcher = new Agent();
    const createShared = () => ({
      dispatch: jest.fn(agent.dispatch.bind(agent)),
      close: jest.fn(async () => {}),
      destroy: jest.fn(async () => {}),
    });
    const first = createShared();
    const second = createShared();
    globals[SLOT] = first;
    const cwd = jest.spyOn(process, 'cwd').mockReturnValue(tmpdir());
    const entry = process.argv[1];
    process.argv[1] = join(tmpdir(), 'app.js');
    let loader!: typeof import('../src/getUndici');
    try {
      jest.isolateModules(() => {
        // eslint-disable-next-line @typescript-eslint/no-require-imports
        loader = require('../src/getUndici');
      });
      const initial = loader.getUndici()!;
      expect(initial).toEqual({ shared: first });
      expect(await get(initial, url())).toBe('origin');
      expect(loader.getUndici()).toBe(initial);

      globals[SLOT] = second;
      expect(await get(loader.getUndici()!, url())).toBe('origin');
      expect(first.dispatch).toHaveBeenCalledTimes(1);
      expect(second.dispatch).toHaveBeenCalledTimes(1);

      globals[SLOT] = Object.assign(Object.create(savedSlot), { interceptors: {} });
      expect(loader.getUndici()).toBeNull();

      globals[SLOT] = savedSlot;
      expect(loader.getUndici()).toEqual({ Agent });
    } finally {
      cwd.mockRestore();
      process.argv[1] = entry!;
      await agent.destroy();
    }
  });

  it('leaves requests to node:http when the shared dispatcher cannot apply agent options', async () => {
    const shared = {
      dispatch: jest.fn(() => true),
      close: jest.fn(async () => {}),
      destroy: jest.fn(async () => {}),
    };
    globals[SLOT] = shared;
    const previous = https.globalAgent;
    https.globalAgent = new https.Agent({ ca });
    try {
      expect(await get(getBundledUndici()!, secureUrl())).toBe('secure origin');
      expect(shared.dispatch).not.toHaveBeenCalled();
    } finally {
      https.globalAgent.destroy();
      https.globalAgent = previous;
    }
  });

  it('sends http requests through HTTP_PROXY', async () => {
    process.env.HTTP_PROXY = proxyUrl;
    expect(await get(getBundledUndici()!, url())).toBe('origin');
    expect(proxied).toEqual([url()]);
  });

  it('sends https requests through HTTPS_PROXY', async () => {
    const previous = https.globalAgent;
    https.globalAgent = new https.Agent({ ca });
    process.env.HTTPS_PROXY = proxyUrl;
    try {
      expect(await get(getBundledUndici()!, secureUrl())).toBe('secure origin');
      expect(proxied).toEqual([`CONNECT localhost:${securePort}`]);
    } finally {
      https.globalAgent.destroy();
      https.globalAgent = previous;
    }
  });

  it('gives up on a proxy that does not answer CONNECT', async () => {
    const silent = net.createServer(socket => {
      tunnels.add(socket);
      socket.on('error', () => socket.destroy());
      socket.on('close', () => tunnels.delete(socket));
    });
    const silentPort = await listen(silent);
    process.env.HTTPS_PROXY = `http://127.0.0.1:${silentPort}`;
    const realSetTimeout = globalThis.setTimeout;
    const spy = jest
      .spyOn(globalThis, 'setTimeout')
      .mockImplementation(((callback: () => void, delay?: number, ...args: unknown[]) =>
        realSetTimeout(callback, delay === 10_000 ? 50 : delay, ...args)) as any);
    try {
      await expect(get(getBundledUndici()!, secureUrl())).rejects.toThrow('Connect Timeout Error');
    } finally {
      spy.mockRestore();
      for (const socket of tunnels) {
        socket.destroy();
      }
      silent.close();
      await once(silent, 'close');
    }
  });

  it('skips the proxy for hosts in NO_PROXY', async () => {
    process.env.HTTP_PROXY = proxyUrl;
    process.env.NO_PROXY = 'example.com,127.0.0.1';
    expect(await get(getBundledUndici()!, url())).toBe('origin');
    expect(proxied).toEqual([]);
  });
});
