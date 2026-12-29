import { ClientRequest, createServer, Agent as HTTPAgent, Server } from 'node:http';
import { createServer as createHttpsServer, Agent as HTTPSAgent } from 'node:https';
import { AddressInfo, connect, Socket } from 'node:net';
import { connect as tlsConnect } from 'node:tls';
import { afterAll, afterEach, beforeAll, describe, expect, it } from '@jest/globals';
import { createEphemeralTlsCerts, EphemeralTlsCerts } from '../../server/test/test-tls-certs.js';
import { fetchPonyfill } from '../src/fetch.js';
import { PonyfillRequest } from '../src/Request.js';

/** Like `agent-base`: resolves the protocol per request, so there is no own `protocol` property. */
class ProxyAgent extends HTTPAgent {
  constructor(
    private proxyPort: number,
    private tls: { ca: string } | false,
  ) {
    super();
  }

  get protocol() {
    return undefined;
  }

  set protocol(_value) {}

  // @ts-expect-error - not in the types of Node
  override addRequest(req: ClientRequest, options: { host: string; port: number }) {
    const socket = connect(this.proxyPort, '127.0.0.1');
    socket.on('error', err => req.destroy(err));
    if (!this.tls) {
      req.onSocket(socket);
      return;
    }
    socket.write(`CONNECT ${options.host}:${options.port} HTTP/1.1\r\n\r\n`);
    socket.once('data', () => {
      req.onSocket(
        // @ts-expect-error - `protocol` is in the options of the request
        options.protocol === 'https:'
          ? tlsConnect({ socket, ca: (this.tls as { ca: string }).ca, servername: 'localhost' })
          : socket,
      );
    });
  }
}

describe('agent of a Request', () => {
  const httpAgent = new HTTPAgent();
  const httpsAgent = new HTTPSAgent();
  const customAgent = new ProxyAgent(1, false);
  // `agent-base` 6 does not extend the agent of Node
  const standaloneAgent = { addRequest() {} } as unknown as HTTPAgent;

  for (const url of ['http://localhost', 'https://localhost', 'HTTPS://localhost']) {
    const isHttps = url.toLowerCase().startsWith('https:');
    it(`keeps the agents that fit for ${url}`, () => {
      const agentOf = (agent: HTTPAgent) => new PonyfillRequest(url, { agent }).agent;
      expect(agentOf(httpAgent)).toBe(isHttps ? undefined : httpAgent);
      expect(agentOf(httpsAgent)).toBe(isHttps ? httpsAgent : undefined);
      expect(agentOf(customAgent)).toBe(customAgent);
      expect(agentOf(standaloneAgent)).toBe(standaloneAgent);
      expect(agentOf({} as HTTPAgent)).toBeUndefined();
    });
  }
});

// Deno and Bun do not use this HTTP client
const describeNode = globalThis.Deno || globalThis.Bun ? describe.skip : describe;
describeNode('proxy agent', () => {
  let certs: EphemeralTlsCerts;
  let servers: Server[] = [];
  let sockets: Socket[] = [];
  const listen = async (server: Server) => {
    servers.push(server);
    server.on('connection', socket => sockets.push(socket));
    await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
    return (server.address() as AddressInfo).port;
  };
  beforeAll(async () => {
    certs = await createEphemeralTlsCerts();
  });
  afterEach(async () => {
    sockets.forEach(socket => socket.destroy());
    await Promise.all(servers.map(server => new Promise(resolve => server.close(resolve))));
    servers = [];
    sockets = [];
  });
  afterAll(() => new Promise(resolve => setTimeout(resolve, 20)));

  async function startProxy() {
    const targets: string[] = [];
    const proxy = createServer();
    proxy.on('connect', (req, socket: Socket) => {
      targets.push(req.url!);
      const upstream = connect(Number(req.url!.split(':')[1]), '127.0.0.1', () => {
        socket.write('HTTP/1.1 200 OK\r\n\r\n');
        socket.pipe(upstream).pipe(socket);
      });
      sockets.push(upstream);
      upstream.on('error', () => socket.destroy());
      socket.on('error', () => upstream.destroy());
    });
    return { targets, port: await listen(proxy) };
  }

  it('is used for https, also after a redirect from http', async () => {
    const httpsPort = await listen(
      createHttpsServer({ key: certs.serviceKey, cert: certs.certificate }, (_req, res) =>
        res.end('secure'),
      ),
    );
    const httpPort = await listen(
      createServer((_req, res) => {
        res.writeHead(302, { location: `https://localhost:${httpsPort}/` });
        res.end();
      }),
    );
    const proxy = await startProxy();
    const agent = new ProxyAgent(proxy.port, { ca: certs.caCert });

    const direct = await fetchPonyfill(`https://localhost:${httpsPort}/`, { agent });
    expect(await direct.text()).toBe('secure');
    expect(proxy.targets).toEqual([`localhost:${httpsPort}`]);

    const redirected = await fetchPonyfill(`http://localhost:${httpPort}/`, { agent });
    expect(await redirected.text()).toBe('secure');
    expect(proxy.targets.slice(1)).toEqual([`localhost:${httpPort}`, `localhost:${httpsPort}`]);
  });

  it('rejects https if the agent returns a plain socket, before it sends the request', async () => {
    let received = '';
    const server = createServer();
    server.on('connection', socket => socket.on('data', chunk => (received += chunk)));
    const agent = new ProxyAgent(await listen(server), false);

    await expect(
      fetchPonyfill('https://localhost/', { agent, headers: { 'x-test': '1' } }),
    ).rejects.toThrow('The given agent does not support https');
    await new Promise(resolve => setTimeout(resolve, 50));
    expect(received).toBe('');
  });

  it('returns the error response of a proxy that refuses the tunnel', async () => {
    class RefusedAgent extends ProxyAgent {
      override addRequest(req: ClientRequest) {
        const socket = new Socket({ writable: false } as object);
        req.once('socket', () => {
          socket.push('HTTP/1.1 502 Bad Gateway\r\nContent-Length: 7\r\n\r\nrefused');
          socket.push(null);
        });
        req.onSocket(socket);
      }
    }
    const response = await fetchPonyfill('https://localhost/', {
      agent: new RefusedAgent(1, false),
    });
    expect(response.status).toBe(502);
    expect(await response.text()).toBe('refused');
  });
});
