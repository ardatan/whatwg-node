import type { Agent } from 'node:http';
import { createRequire } from 'node:module';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { HttpProxyAgent } from 'http-proxy-agent';
import { HttpsProxyAgent } from 'https-proxy-agent';
import type { Dispatcher } from 'undici';
import type { PonyfillRequest } from './Request.js';

const DEFAULT_PORTS: Record<string, number> = {
  'http:': 80,
  'https:': 443,
};

function createRequireFromCwd() {
  return createRequire(pathToFileURL(path.join(process.cwd(), '_')).href);
}

function parseNoProxyEntries(): string[] | null {
  const noProxy = process.env.no_proxy ?? process.env.NO_PROXY;
  if (noProxy == null || noProxy === '') {
    return null;
  }
  return noProxy
    .split(',')
    .map(part => part.trim().toLowerCase())
    .filter(Boolean);
}

function hostMatchesNoProxy(hostname: string, port: number, entries: string[] | null): boolean {
  if (!entries) {
    return false;
  }
  const host = hostname.toLowerCase();
  for (const entry of entries) {
    if (entry === '*') {
      return true;
    }
    const [patternHost, patternPort] = entry.includes(':') ? entry.split(':', 2) : [entry, ''];
    if (patternPort && Number.parseInt(patternPort, 10) !== port) {
      continue;
    }
    const pattern = patternHost.startsWith('.') ? patternHost.slice(1) : patternHost;
    if (host === pattern || host.endsWith(`.${pattern}`)) {
      return true;
    }
  }
  return false;
}

export function getProxyUrlForUrl(url: URL): string | undefined {
  const entries = parseNoProxyEntries();
  const hostname = url.hostname.replace(/^\[(.+)\]$/, '$1').toLowerCase();
  const port = Number.parseInt(url.port, 10) || DEFAULT_PORTS[url.protocol] || 0;
  if (hostMatchesNoProxy(hostname, port, entries)) {
    return undefined;
  }
  if (url.protocol === 'https:') {
    return (
      process.env.https_proxy ??
      process.env.HTTPS_PROXY ??
      process.env.http_proxy ??
      process.env.HTTP_PROXY
    );
  }
  return process.env.http_proxy ?? process.env.HTTP_PROXY;
}

export function resolveNodeHttpAgent(fetchRequest: PonyfillRequest): Agent | false | undefined {
  if (fetchRequest.agent != null) {
    return fetchRequest.agent;
  }
  const url = fetchRequest.parsedUrl;
  if (!url) {
    return undefined;
  }
  const proxyUrl = getProxyUrlForUrl(url);
  if (proxyUrl) {
    const AgentCtor = url.protocol === 'https:' ? HttpsProxyAgent : HttpProxyAgent;
    return new AgentCtor(proxyUrl) as unknown as Agent;
  }
  return undefined;
}

export function shouldUseEnvHttpProxyDispatcher(fetchRequest: PonyfillRequest): boolean {
  if (fetchRequest.agent != null) {
    return false;
  }
  const url = fetchRequest.parsedUrl;
  if (!url) {
    return false;
  }
  return getProxyUrlForUrl(url) != null;
}

type EnvHttpProxyAgentCtor = new (opts?: Record<string, unknown>) => Dispatcher;

export function createEnvHttpProxyDispatcher(
  agentOpts: Record<string, unknown>,
): Dispatcher | null {
  try {
    const require = createRequireFromCwd();
    const undiciRoot = path.dirname(require.resolve('undici/package.json'));
    const EnvHttpProxyAgent = require(
      path.join(undiciRoot, 'lib/dispatcher/env-http-proxy-agent.js'),
    ) as EnvHttpProxyAgentCtor;
    return new EnvHttpProxyAgent(agentOpts);
  } catch {
    return null;
  }
}
