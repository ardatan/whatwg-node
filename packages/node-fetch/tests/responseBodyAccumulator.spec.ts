import { once } from 'node:events';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { PassThrough } from 'node:stream';
import { afterAll, beforeAll, describe, expect, it } from '@jest/globals';
import { fetchPonyfill } from '../src/fetch.js';
import { PonyfillResponse } from '../src/Response.js';
import { attachBufferedBodyOnEnd } from '../src/responseBodyAccumulator.js';

describe('responseBodyAccumulator', () => {
  it('sets _buffer on end when body was not read from the stream', async () => {
    const stream = new PassThrough();
    const response = new PonyfillResponse(stream);
    const chunks = [Buffer.from('{"a":'), Buffer.from('1}')];
    attachBufferedBodyOnEnd(stream, response);
    for (const c of chunks) {
      stream.write(c);
    }
    stream.end();
    await new Promise<void>(resolve => stream.once('end', () => resolve()));
    expect(await response.json()).toEqual({ a: 1 });
  });
});

describe('fetchPonyfill node:http JSON', () => {
  let server: Server;
  let url: string;

  beforeAll(async () => {
    server = createServer((req, res) => {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ ping: 1 }));
    });
    await new Promise<void>(resolve => server.listen(0, resolve));
    url = `http://127.0.0.1:${(server.address() as AddressInfo).port}/`;
  });

  afterAll(async () => {
    server.closeAllConnections();
    await new Promise<void>(resolve => server.close(() => resolve()));
  });

  it('parses JSON from accumulated buffer', async () => {
    const res = await fetchPonyfill(url);
    expect(await res.json()).toEqual({ ping: 1 });
  });
});
