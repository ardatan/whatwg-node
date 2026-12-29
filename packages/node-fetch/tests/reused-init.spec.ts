import { createServer, Server } from 'node:http';
import { AddressInfo } from 'node:net';
import { afterAll, afterEach, beforeAll, describe, expect, it } from '@jest/globals';
import { disableUndiciTransport, enableUndiciTransport } from '../../server/test/test-fetch.js';
import { fetchPonyfill } from '../src/fetch.js';
import { PonyfillHeaders } from '../src/Headers.js';
import { PonyfillRequest } from '../src/Request.js';
import { PonyfillResponse } from '../src/Response.js';

const skipIf = (condition: boolean) => (condition ? describe.skip : describe);

const headersFactories = {
  record: () => ({ 'x-test': '1' }),
  sequence: () => [['x-test', '1']] as [string, string][],
  PonyfillHeaders: () => new PonyfillHeaders({ 'x-test': '1' }),
  'native Headers': () => new Headers({ 'x-test': '1' }),
};

function toEntries(headers: HeadersInit) {
  return [...new Headers(headers as HeadersInit).entries()];
}

describe('headers used for several calls', () => {
  for (const [name, createHeaders] of Object.entries(headersFactories)) {
    describe(name, () => {
      it('sets content-length per Request', () => {
        const headers = createHeaders();
        const requests = ['hi', 'a longer body'].map(
          body => new PonyfillRequest('http://localhost', { method: 'POST', headers, body }),
        );
        expect(requests.map(req => req.headers.get('content-length'))).toEqual(['2', '13']);
        expect(requests.map(req => req.headers.get('x-test'))).toEqual(['1', '1']);
        expect(toEntries(headers as HeadersInit)).toEqual([['x-test', '1']]);
      });

      it('sets content-length per Response', () => {
        const headers = createHeaders();
        const responses = ['hi', 'a longer body'].map(
          body => new PonyfillResponse(body, { headers }),
        );
        expect(responses.map(res => res.headers.get('content-length'))).toEqual(['2', '13']);
        expect(toEntries(headers as HeadersInit)).toEqual([['x-test', '1']]);
      });

      it('sets content-length per Response.json', () => {
        const init = { status: 201, headers: createHeaders() };
        const responses = [{ a: 1 }, { a: 'longer' }].map(data =>
          PonyfillResponse.json(data, init),
        );
        expect(responses.map(res => res.headers.get('content-length'))).toEqual(['7', '14']);
        expect(responses.map(res => res.status)).toEqual([201, 201]);
        expect(toEntries(init.headers as HeadersInit)).toEqual([['x-test', '1']]);
      });
    });
  }

  it('does not add headers to an init without them in Response.json', () => {
    const init = { status: 201 };
    PonyfillResponse.json({ a: 1 }, init);
    expect(init).toEqual({ status: 201 });
  });

  it('reads the members of a native Response as the init of Response.json', () => {
    const init = new Response(null, {
      status: 404,
      statusText: 'Missing',
      headers: { 'x-test': '1' },
    });
    const response = PonyfillResponse.json({}, init as ResponseInit as { status: number });
    expect(response.status).toBe(404);
    expect(response.statusText).toBe('Missing');
    expect(response.headers.get('x-test')).toBe('1');
    expect([...init.headers]).toEqual([['x-test', '1']]);
  });

  it('keeps the null prototype of a record in Response.json', () => {
    const headers: Record<string, string> = Object.create(null);
    const response = PonyfillResponse.json({}, { headers });
    response.headers.set('__proto__', 'value');
    expect(response.headers.get('__proto__')).toBe('value');
    expect(Object.keys(headers)).toEqual([]);
  });

  it('respects a content-type in another case in Response.json', () => {
    const response = PonyfillResponse.json({}, { headers: { 'Content-Type': 'application/x' } });
    expect([...response.headers]).toEqual([
      ['content-length', '2'],
      ['content-type', 'application/x'],
    ]);
  });
});

// Deno and Bun do not use this HTTP client
skipIf(!!globalThis.Deno || !!globalThis.Bun)('headers used for several fetch calls', () =>
  fetchHeadersTests(false),
);
skipIf(!!globalThis.Deno || !!globalThis.Bun)('headers used for several fetch calls (undici)', () =>
  fetchHeadersTests(true),
);

function fetchHeadersTests(undici: boolean) {
  beforeAll(() => {
    if (undici) {
      enableUndiciTransport();
    }
  });
  afterAll(async () => {
    if (undici) {
      await disableUndiciTransport();
    }
  });
  let server: Server | undefined;
  afterEach(async () => {
    server?.closeAllConnections();
    await new Promise<void>(resolve => (server ? server.close(() => resolve()) : resolve()));
    server = undefined;
  });

  it('sends the raw headers of a custom serializer as they are', async () => {
    let rawHeaders: string[] = [];
    server = createServer((req, res) => {
      rawHeaders = req.rawHeaders;
      res.end('ok');
    });
    await new Promise<void>(resolve => server!.listen(0, '127.0.0.1', resolve));
    const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}/`;
    const serialized = ['Host', 'localhost', 'X-Test', '1', 'X-Test', '2'];

    const response = await fetchPonyfill(url, { headersSerializer: () => serialized });
    expect(await response.text()).toBe('ok');

    if (undici) {
      // undici writes its own `host` and `connection` headers first.
      expect(rawHeaders.slice(0, 2)).toEqual(['host', 'localhost']);
      expect(rawHeaders.slice(4, 8)).toEqual(serialized.slice(2));
    } else {
      expect(rawHeaders.slice(0, 6)).toEqual(serialized);
    }
    expect(rawHeaders).not.toContain('0');
    expect(serialized).toEqual(['Host', 'localhost', 'X-Test', '1', 'X-Test', '2']);
  });

  for (const [name, createHeaders] of Object.entries(headersFactories)) {
    it(`sends each body completely with ${name}`, async () => {
      const received: string[] = [];
      server = createServer((req, res) => {
        let body = '';
        req.on('data', chunk => (body += chunk));
        req.on('end', () => {
          received.push(`${req.method} ${req.url} ${req.headers['content-length']} ${body}`);
          res.end('ok');
        });
      });
      await new Promise<void>(resolve => server!.listen(0, '127.0.0.1', resolve));
      const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}/`;

      const headers = createHeaders();
      for (const body of ['hi', 'a longer body', 'x']) {
        const response = await fetchPonyfill(url, { method: 'POST', headers, body });
        expect(await response.text()).toBe('ok');
      }

      expect(received).toEqual(['POST / 2 hi', 'POST / 13 a longer body', 'POST / 1 x']);
      expect(toEntries(headers as HeadersInit)).toEqual([['x-test', '1']]);
    });
  }
}
