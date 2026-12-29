import { lookup } from 'node:dns';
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
  let ca: string;
  let redirectClosed: Promise<unknown>;
  const tunnels = new Set<net.Socket>();

  beforeAll(async () => {
    origin = http.createServer((req, res) => {
      if (req.url === '/echo') {
        let body = '';
        req.on('data', chunk => (body += chunk));
        req.on('end', () => res.end(JSON.stringify({ body, headers: req.headers })));
      } else if (req.url === '/headers') {
        res.end(JSON.stringify(req.headers));
      } else if (req.url === '/redirect') {
        redirectClosed = once(res, 'close');
        res.writeHead(302, { location: '/' });
        res.write('never ends');
      } else {
        res.end('origin');
      }
    });
    originPort = await listen(origin);
    const { caCert, serviceKey, certificate } = await createEphemeralTlsCerts();
    ca = caCert;
    if (typeof tls.setDefaultCACertificates === 'function') {
      previousCa = tls.getCACertificates('default');
      tls.setDefaultCACertificates([...previousCa, caCert]);
    }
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

  async function withGlobalAgents(
    agents: { http?: http.Agent; https?: https.Agent },
    run: () => Promise<void>,
  ) {
    const previousHttp = http.globalAgent;
    const previousHttps = https.globalAgent;
    http.globalAgent = agents.http ?? previousHttp;
    https.globalAgent = agents.https ?? previousHttps;
    try {
      await run();
    } finally {
      agents.http?.destroy();
      agents.https?.destroy();
      http.globalAgent = previousHttp;
      https.globalAgent = previousHttps;
    }
  }

  it('does not send https requests through HTTP_PROXY', async () => {
    if (!previousCa) {
      return;
    }
    process.env.HTTP_PROXY = proxyUrl;
    expect(await get(secureUrl())).toBe('secure origin');
    expect(proxied).toEqual([]);
  });

  it('keeps the NO_PROXY list of each global agent', async () => {
    if (!previousCa) {
      return;
    }
    await withGlobalAgents(
      {
        http: new http.Agent({
          proxyEnv: { HTTP_PROXY: proxyUrl, NO_PROXY: 'localhost' },
        } as http.AgentOptions),
        https: new https.Agent({
          proxyEnv: { HTTPS_PROXY: proxyUrl, NO_PROXY: 'example.com' },
        } as https.AgentOptions),
      },
      async () => {
        expect(await get(`http://localhost:${originPort}/`)).toBe('origin');
        expect(await get(secureUrl())).toBe('secure origin');
        expect(proxied).toEqual([`CONNECT localhost:${securePort}`]);
      },
    );
  });

  it('uses the lookup function of the global agent', async () => {
    const hosts: string[] = [];
    const customLookup: typeof lookup = ((host: string, options: any, callback: any) => {
      hosts.push(host);
      return lookup(host, options, callback);
    }) as any;
    await withGlobalAgents(
      { http: new http.Agent({ lookup: customLookup } as http.AgentOptions) },
      async () => {
        expect(await get(`http://localhost:${originPort}/`)).toBe('origin');
        expect(hosts).toEqual(['localhost']);
      },
    );
  });

  it('uses the servername of the global https agent', async () => {
    const names: string[] = [];
    const onConnection = (socket: tls.TLSSocket) => names.push(String(socket.servername));
    secureOrigin.on('secureConnection', onConnection);
    try {
      await withGlobalAgents(
        { https: new https.Agent({ ca, servername: 'localhost' }) },
        async () => {
          expect(await get(`https://127.0.0.1:${securePort}/`)).toBe('secure origin');
          expect(names).toEqual(['localhost']);
        },
      );
    } finally {
      secureOrigin.off('secureConnection', onConnection);
    }
  });

  it('applies TLS options changed on the same global agent', async () => {
    const agent = new https.Agent({ ca });
    await withGlobalAgents({ https: agent }, async () => {
      expect(await get(secureUrl())).toBe('secure origin');
      const options = (agent as unknown as { options: tls.ConnectionOptions }).options;
      options.ca = (await createEphemeralTlsCerts()).caCert;
      await expect(get(secureUrl())).rejects.toThrow();
      options.ca = ca;
      expect(await get(secureUrl())).toBe('secure origin');
    });
  });

  it('turns URL credentials into an authorization header for that request only', async () => {
    const headers = { 'x-test': '1' };
    const response = await fetchPonyfill(`http://user:secret@127.0.0.1:${originPort}/headers`, {
      headers,
    });
    expect((await response.json()).authorization).toBe(
      `Basic ${Buffer.from('user:secret').toString('base64')}`,
    );
    expect(headers).toEqual({ 'x-test': '1' });
  });

  it('keeps an authorization header given in another case', async () => {
    const response = await fetchPonyfill(`http://user:secret@127.0.0.1:${originPort}/headers`, {
      headers: { Authorization: 'Bearer token' },
    });
    expect((await response.json()).authorization).toBe('Bearer token');
  });

  it('stops draining a redirect body when the request is aborted', async () => {
    const controller = new AbortController();
    const response = await fetchPonyfill(`${url()}redirect`, { signal: controller.signal });
    expect(await response.text()).toBe('origin');
    controller.abort();
    await redirectClosed;
  });

  it('sends a request with an Expect header through node:http', async () => {
    const response = await fetchPonyfill(`${url()}echo`, {
      method: 'POST',
      body: 'upload',
      headers: { Expect: '100-continue' },
    });
    const { body, headers } = await response.json();
    expect(body).toBe('upload');
    expect(headers.expect).toBe('100-continue');
  });

  it('sends raw headers that undici rejects through node:http', async () => {
    const raw = ['Host', 'localhost', 'Transfer-Encoding', 'chunked'];
    let calls = 0;
    const response = await fetchPonyfill(`${url()}echo`, {
      method: 'POST',
      body: 'upload',
      headersSerializer: () => {
        calls++;
        return raw;
      },
    });
    const { body, headers } = await response.json();
    expect(body).toBe('upload');
    expect(headers['transfer-encoding']).toBe('chunked');
    expect(calls).toBe(1);
    expect(raw).toEqual(['Host', 'localhost', 'Transfer-Encoding', 'chunked']);
  });
});
