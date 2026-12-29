import http from 'node:http';
import https from 'node:https';
import { isIP } from 'node:net';
import tls from 'node:tls';
import type {
  DispatcherConstructor,
  UndiciDispatcher,
  UndiciDispatchOptions,
  UndiciHandler,
} from './getUndici.js';

interface ConnectOptions {
  hostname: string;
  port: string | number;
  servername?: string | null;
}

function stripBrackets(host: string): string {
  return host.startsWith('[') && host.endsWith(']') ? host.slice(1, -1) : host;
}

function normalizeHost(host: string): string {
  return stripBrackets(host.toLowerCase()).replace(/\.$/, '');
}

/** The default connection timeout of undici. */
const CONNECT_TIMEOUT = 10_000;

/**
 * Matches hosts the way the `EnvHttpProxyAgent` of undici 8 does. A `*.example.com` entry
 * covers only subdomains, as it does in the agents of Node.
 */
function createBypass(noProxy: string): (url: URL) => boolean {
  const entries = noProxy
    .split(/[,\s]/)
    .filter(Boolean)
    .map(entry => {
      const bracketed = /^\[(.+)\]:(\d+)$/.exec(entry);
      const withPort =
        bracketed ?? (entry.split(':').length === 2 ? /^(.+):(\d+)$/.exec(entry) : null);
      const host = withPort ? withPort[1]! : entry;
      return {
        host: normalizeHost(host.replace(/^\*?\./, '')),
        port: withPort ? Number(withPort[2]) : 0,
        wildcard: host.startsWith('*.'),
      };
    });
  return url => {
    const host = normalizeHost(url.hostname);
    const port = Number(url.port) || (url.protocol === 'https:' ? 443 : 80);
    return entries.some(entry => {
      if (entry.port && entry.port !== port) {
        return false;
      }
      if (entry.host === '*') {
        return true;
      }
      return (!entry.wildcard && host === entry.host) || host.endsWith(`.${entry.host}`);
    });
  };
}

function withHeaders(
  headers: Record<string, string> | string[],
  host: string,
  authorization: string | undefined,
): Record<string, string> | string[] {
  if (Array.isArray(headers)) {
    const result = authorization
      ? ['proxy-authorization', authorization, ...headers]
      : [...headers];
    if (!headers.some((name, i) => i % 2 === 0 && name.toLowerCase() === 'host')) {
      result.push('host', host);
    }
    return result;
  }
  const result: Record<string, string> = authorization
    ? { 'proxy-authorization': authorization, ...headers }
    : { ...headers };
  if (!Object.keys(headers).some(name => name.toLowerCase() === 'host')) {
    result.host = host;
  }
  return result;
}

/**
 * Proxy support for the undici bundled with Node, which does not expose its proxy agent.
 * `http:` requests are forwarded by the proxy and `https:` requests are tunneled with CONNECT.
 */
export function createBundledProxyDispatcher(
  Agent: DispatcherConstructor,
  options: Record<string, unknown> & { connect: Record<string, unknown> },
  proxy: string,
  noProxy: string,
): UndiciDispatcher {
  const proxyUrl = new URL(proxy);
  if (proxyUrl.protocol !== 'http:' && proxyUrl.protocol !== 'https:') {
    throw new TypeError(`Unsupported proxy protocol: ${proxyUrl.protocol}`);
  }
  const authorization =
    proxyUrl.username || proxyUrl.password
      ? `Basic ${Buffer.from(
          `${decodeURIComponent(proxyUrl.username)}:${decodeURIComponent(proxyUrl.password)}`,
        ).toString('base64')}`
      : undefined;
  const bypass = createBypass(noProxy);
  const direct = new Agent(options);
  // As in Node and undici, the connection to the proxy itself uses the default options.
  const { connect, localAddress: _localAddress, ...rest } = options;
  const pending = new Set<(error: Error) => void>();

  const forward = new Agent({ ...rest, allowH2: false });
  const tunnel = new Agent({
    ...rest,
    connect(
      { hostname, port, servername }: ConnectOptions,
      callback: (error: Error | null, socket?: tls.TLSSocket) => void,
    ) {
      const target = `${isIP(hostname) === 6 ? `[${hostname}]` : hostname}:${port || 443}`;
      const request = (proxyUrl.protocol === 'https:' ? https : http).request({
        host: stripBrackets(proxyUrl.hostname),
        port: proxyUrl.port || (proxyUrl.protocol === 'https:' ? 443 : 80),
        method: 'CONNECT',
        path: target,
        agent: false,
        headers: {
          host: target,
          ...(authorization ? { 'proxy-authorization': authorization } : {}),
        },
      });
      let secure: tls.TLSSocket | undefined;
      let settled = false;
      const settle = () => {
        settled = true;
        clearTimeout(timer);
        pending.delete(fail);
      };
      const fail = (error: Error) => {
        if (settled) {
          return;
        }
        settle();
        request.destroy();
        secure?.destroy();
        callback(error);
      };
      const timer = setTimeout(
        () => fail(new Error(`Connect Timeout Error (attempted address: ${target})`)),
        CONNECT_TIMEOUT,
      );
      timer.unref();
      pending.add(fail);
      request.on('error', fail);
      request.once('connect', (response, socket, head) => {
        if (settled) {
          socket.destroy();
          return;
        }
        if (response.statusCode !== 200) {
          socket.destroy();
          fail(new Error(`Proxy response (${response.statusCode}) !== 200 when HTTP Tunneling`));
          return;
        }
        if (head.length) {
          socket.unshift(head);
        }
        const name = servername || (connect.servername as string | undefined) || hostname;
        let tlsSocket: tls.TLSSocket;
        try {
          tlsSocket = tls.connect({
            ...(connect as tls.ConnectionOptions),
            socket,
            host: hostname,
            ...(isIP(name) ? {} : { servername: name }),
            ALPNProtocols: ['http/1.1', 'h2'],
          });
        } catch (error) {
          socket.destroy();
          fail(error as Error);
          return;
        }
        secure = tlsSocket;
        const onClose = () => fail(new Error(`Connection to ${target} closed during TLS`));
        tlsSocket.once('error', fail);
        tlsSocket.once('close', onClose);
        tlsSocket.once('secureConnect', () => {
          tlsSocket.off('error', fail);
          tlsSocket.off('close', onClose);
          if (settled) {
            return;
          }
          settle();
          tlsSocket.setNoDelay(true);
          callback(null, tlsSocket);
        });
      });
      request.end();
    },
  });
  const all = [direct, forward, tunnel];

  return {
    dispatch(request: UndiciDispatchOptions, handler: UndiciHandler) {
      const url = new URL(request.origin);
      if (bypass(url)) {
        return direct.dispatch(request, handler);
      }
      if (url.protocol === 'https:') {
        return tunnel.dispatch(request, handler);
      }
      return forward.dispatch(
        {
          ...request,
          origin: proxyUrl.origin,
          path: request.origin + request.path,
          servername: stripBrackets(proxyUrl.hostname),
          headers: withHeaders(request.headers, url.host, authorization),
        },
        handler,
      );
    },
    async close() {
      await Promise.all(all.map(d => d.close()));
    },
    async destroy() {
      for (const fail of pending) {
        fail(new Error('The proxy connection was closed'));
      }
      await Promise.all(all.map(d => d.destroy()));
    },
  };
}
