import { once } from 'node:events';
import http from 'node:http';
import https from 'node:https';
import net, { type AddressInfo } from 'node:net';
import tls from 'node:tls';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from '@jest/globals';
import { disableUndiciTransport, enableUndiciTransport } from '../../server/test/test-fetch';
import { createEphemeralTlsCerts } from '../../server/test/test-tls-certs';
import { fetchPonyfill } from '../src/fetch';
import { closeUndiciTransport } from '../src/fetchUndici';
import { ENABLE_UNDICI_TRANSPORT } from '../src/getUndici';

const describeIf = (condition: boolean) => (condition ? describe : describe.skip);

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

async function close(server: net.Server) {
  (server as http.Server).closeAllConnections?.();
  server.close();
  await once(server, 'close');
}

describeIf(!globalThis.Bun && !globalThis.Deno)('undici transport', () => {
  const saved = Object.fromEntries(PROXY_VARS.map(name => [name, process.env[name]]));
  let origin: http.Server;
  let secureOrigin: https.Server;
  let proxy: http.Server;
  let originPort: number;
  let securePort: number;
  let proxyUrl: string;
  let proxied: string[] = [];
  let previousCa: string[] | undefined;
  const tunnels = new Set<net.Socket>();

  beforeAll(async () => {
    origin = http.createServer((_req, res) => res.end('origin'));
    originPort = await listen(origin);
    const { caCert, serviceKey, certificate } = await createEphemeralTlsCerts();
    if (typeof tls.setDefaultCACertificates === 'function') {
      previousCa = tls.getCACertificates('default');
      tls.setDefaultCACertificates([...previousCa, caCert]);
    }
    secureOrigin = https.createServer({ key: serviceKey, cert: certificate }, (_req, res) =>
      res.end('secure origin'),
    );
    securePort = await listen(secureOrigin);

    proxy = http.createServer((req, res) => {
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
      const port = Number(req.url!.split(':').pop());
      const upstream = net.connect(port, '127.0.0.1', () => {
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
    enableUndiciTransport();
  });

  afterEach(async () => {
    delete (globalThis as Record<symbol, unknown>)[ENABLE_UNDICI_TRANSPORT];
    await closeUndiciTransport();
    http.globalAgent.destroy();
    https.globalAgent.destroy();
  });

  afterAll(async () => {
    await disableUndiciTransport();
    for (const name of PROXY_VARS) {
      if (saved[name] === undefined) {
        delete process.env[name];
      } else {
        process.env[name] = saved[name];
      }
    }
    if (previousCa) {
      tls.setDefaultCACertificates(previousCa);
    }
    for (const socket of tunnels) {
      socket.destroy();
    }
    await Promise.all([close(proxy), close(origin), close(secureOrigin)]);
  });

  const url = () => `http://127.0.0.1:${originPort}/`;
  const secureUrl = () => `https://localhost:${securePort}/`;
  const get = async (target: string) => (await fetchPonyfill(target)).text();

  it('is off by default and leaves node:http as it is', async () => {
    delete (globalThis as Record<symbol, unknown>)[ENABLE_UNDICI_TRANSPORT];
    process.env.HTTP_PROXY = proxyUrl;
    expect(await get(url())).toBe('origin');
    expect(proxied).toEqual([]);
  });

  it('sends http requests through HTTP_PROXY', async () => {
    process.env.HTTP_PROXY = proxyUrl;
    expect(await get(url())).toBe('origin');
    expect(proxied).toEqual([url()]);
  });

  it('sends https requests through HTTPS_PROXY', async () => {
    if (!previousCa) {
      return;
    }
    process.env.HTTPS_PROXY = proxyUrl;
    expect(await get(secureUrl())).toBe('secure origin');
    expect(proxied).toEqual([`CONNECT localhost:${securePort}`]);
  });

  it('skips the proxy for hosts in NO_PROXY', async () => {
    process.env.HTTP_PROXY = proxyUrl;
    process.env.NO_PROXY = '127.0.0.1';
    expect(await get(url())).toBe('origin');
    expect(proxied).toEqual([]);
  });

  it('follows a proxy set on the global agent of node:http', async () => {
    const previous = http.globalAgent;
    http.globalAgent = new http.Agent({
      keepAlive: true,
      proxyEnv: { HTTP_PROXY: proxyUrl },
    } as http.AgentOptions);
    try {
      expect(await get(url())).toBe('origin');
      expect(proxied).toEqual([url()]);
    } finally {
      http.globalAgent.destroy();
      http.globalAgent = previous;
    }
  });

  it('leaves requests to node:http when the global agent is a custom one', async () => {
    const previous = http.globalAgent;
    let used = 0;
    class CustomAgent extends http.Agent {
      override createConnection(...args: Parameters<http.Agent['createConnection']>) {
        used++;
        return super.createConnection(...args);
      }
    }
    http.globalAgent = new CustomAgent({ keepAlive: true });
    try {
      expect(await get(url())).toBe('origin');
      expect(used).toBe(1);
    } finally {
      http.globalAgent.destroy();
      http.globalAgent = previous;
    }
  });

  it('leaves requests with their own agent to node:http', async () => {
    process.env.HTTP_PROXY = proxyUrl;
    const agent = new http.Agent();
    const response = await fetchPonyfill(url(), { agent });
    expect(await response.text()).toBe('origin');
    expect(proxied).toEqual([]);
    agent.destroy();
  });
});
