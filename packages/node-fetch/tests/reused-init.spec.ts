import { createServer, Server } from 'node:http';
import { AddressInfo } from 'node:net';
import { afterEach, describe, expect, it } from '@jest/globals';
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

  it('respects a content-type in another case in Response.json', () => {
    const response = PonyfillResponse.json({}, { headers: { 'Content-Type': 'application/x' } });
    expect([...response.headers]).toEqual([
      ['content-length', '2'],
      ['content-type', 'application/x'],
    ]);
  });
});

// Deno and Bun do not use this HTTP client
skipIf(!!globalThis.Deno || !!globalThis.Bun)('headers used for several fetch calls', () => {
  let server: Server | undefined;
  afterEach(async () => {
    server?.closeAllConnections();
    await new Promise<void>(resolve => (server ? server.close(() => resolve()) : resolve()));
    server = undefined;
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
});
