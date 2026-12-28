import { createServer, type Server } from 'node:http';
import { deflateRawSync } from 'node:zlib';
import type { AddressInfo } from 'node:net';
import { afterAll, beforeAll, describe, expect, it } from '@jest/globals';
import { fetchPonyfill } from '../src/fetch.js';
import { closeSharedUndiciAgent } from '../src/fetchUndici.js';

const describeUndici =
  process.env.WHATWG_NODE_DISABLE_UNDICI || globalThis.Bun ? describe.skip : describe;

const ENABLE_BUFFERED_KEY = Symbol.for('whatwg-node.enable-undici-buffered');

describeUndici('fetchUndiciBuffered (opt-in)', () => {
  let server: Server;
  let url: string;

  beforeAll(async () => {
    (globalThis as Record<symbol, unknown>)[ENABLE_BUFFERED_KEY] = true;
    server = createServer((req, res) => {
      if (req.url === '/json' && req.method === 'POST') {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ ok: true }));
        return;
      }
      res.writeHead(404);
      res.end();
    });
    await new Promise<void>(resolve => server.listen(0, resolve));
    url = `http://127.0.0.1:${(server.address() as AddressInfo).port}/json`;
  });

  afterAll(async () => {
    (globalThis as Record<symbol, unknown>)[ENABLE_BUFFERED_KEY] = false;
    server.closeAllConnections();
    await new Promise<void>(resolve => server.close(() => resolve()));
    await closeSharedUndiciAgent();
  });

  it('returns JSON for buffered undici.request path', async () => {
    const res = await fetchPonyfill(url, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: '{"q":1}',
    });
    expect(await res.json()).toEqual({ ok: true });
    expect(res.headers.get('content-encoding')).toBeNull();
    expect(res.redirected).toBe(false);
  });

  it('decodes deflate-raw JSON bodies', async () => {
    const deflateRawServer = createServer((_req, res) => {
      const payload = Buffer.from(JSON.stringify({ raw: true }));
      const compressed = deflateRawSync(payload);
      res.writeHead(200, {
        'content-type': 'application/json',
        'content-encoding': 'deflate-raw',
        'content-length': String(compressed.length),
      });
      res.end(compressed);
    });
    await new Promise<void>(resolve => deflateRawServer.listen(0, '127.0.0.1', resolve));
    const rawUrl = `http://127.0.0.1:${(deflateRawServer.address() as AddressInfo).port}/`;
    try {
      const res = await fetchPonyfill(rawUrl);
      expect(await res.json()).toEqual({ raw: true });
      expect(res.headers.get('content-encoding')).toBeNull();
    } finally {
      await new Promise<void>(resolve => deflateRawServer.close(() => resolve()));
    }
  });
});