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

/** Matches hosts the way the `EnvHttpProxyAgent` of undici does. */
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
  const { connect, localAddress: _localAddress, ...rest } = options;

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
      request.once('error', callback);
      request.once('connect', (response, socket, head) => {
        if (response.statusCode !== 200) {
          socket.destroy();
          callback(
            new Error(`Proxy response (${response.statusCode}) !== 200 when HTTP Tunneling`),
          );
          return;
        }
        if (head.length) {
          socket.unshift(head);
        }
        const name = servername || (connect.servername as string | undefined) || hostname;
        const secure = tls.connect({
          ...(connect as tls.ConnectionOptions),
          socket,
          host: hostname,
          ...(isIP(name) ? {} : { servername: name }),
          ALPNProtocols: ['http/1.1', 'h2'],
        });
        const onError = (error: Error) => callback(error);
        secure.once('error', onError);
        secure.once('secureConnect', () => {
          secure.off('error', onError);
          secure.setNoDelay(true);
          callback(null, secure);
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
      await Promise.all(all.map(d => d.destroy()));
    },
  };
}
