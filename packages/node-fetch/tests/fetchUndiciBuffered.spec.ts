import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterAll, beforeAll, describe, expect, it } from '@jest/globals';
import { fetchPonyfill } from '../src/fetch.js';
import { closeSharedUndiciAgent } from '../src/fetchUndici.js';

const describeUndici =
  process.env.WHATWG_NODE_DISABLE_UNDICI || globalThis.Bun ? describe.skip : describe;

describeUndici('fetchUndiciBuffered (opt-in)', () => {
  let server: Server;
  let url: string;

  beforeAll(async () => {
    globalThis[Symbol.for('whatwg-node.enable-undici-buffered')] = true;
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
    globalThis[Symbol.for('whatwg-node.enable-undici-buffered')] = false;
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
  });
});