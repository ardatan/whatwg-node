import {
  ClientHttp2Session,
  connect as connectHttp2,
  constants as constantsHttp2,
  createServer,
  Http2Server,
} from 'node:http2';
import { AddressInfo } from 'node:net';
import { afterEach, describe, expect, it, jest } from '@jest/globals';
import { createDeferredPromise } from '@whatwg-node/promise-helpers';
import { runTestsForEachFetchImpl } from './test-fetch';

const describeIf = (condition: boolean) => (condition ? describe : describe.skip);

// HTTP2 is not supported fully on Deno
describeIf(!globalThis.Deno)('http2', () => {
  let server: Http2Server;
  let client: ClientHttp2Session;

  afterEach(async () => {
    if (client) {
      await new Promise<void>(resolve => client.close(resolve));
    }
    if (server) {
      await new Promise<any>(resolve => server.close(resolve));
    }
  });

  runTestsForEachFetchImpl((_, { fetchAPI, createServerAdapter }) => {
    it('should support http2 and respond as expected', async () => {
      const handleRequest = jest.fn(async (request: Request) => {
        return Response.json(
          {
            body: await request.json(),
            headers: Object.fromEntries(request.headers),
            method: request.method,
            url: request.url,
          },
          {
            headers: {
              'x-is-this-http2': 'yes',
              'content-type': 'text/plain;charset=UTF-8',
            },
            status: 418,
          },
        );
      });
      const adapter = createServerAdapter(handleRequest);

      server = createServer(adapter);
      await new Promise<void>(resolve => server.listen(0, resolve));

      const port = (server.address() as AddressInfo).port;

      // Node's fetch API does not support HTTP/2, we use the http2 module directly instead

      client = connectHttp2(`http://localhost:${port}`);

      const req = client.request({
        [constantsHttp2.HTTP2_HEADER_METHOD]: 'POST',
        [constantsHttp2.HTTP2_HEADER_PATH]: '/hi',
        [constantsHttp2.HTTP2_HEADER_CONTENT_TYPE]: 'application/json',
      });

      req.write(JSON.stringify({ hello: 'world' }));
      req.end();

      const receivedNodeRequest = await new Promise<{
        headers: Record<string, string | string[] | undefined>;
        data: string;
        status?: number | undefined;
      }>((resolve, reject) => {
        req.once(
          'response',
          ({
            date, // omit date from snapshot
            ...headers
          }) => {
            let data = '';
            req.on('data', chunk => {
              data += chunk;
            });
            req.on('end', () => {
              resolve({
                headers,
                data: JSON.parse(data),
                status: headers[':status'],
              });
            });
          },
        );
        req.once('error', reject);
      });

      expect(receivedNodeRequest).toMatchObject({
        data: {
          body: {
            hello: 'world',
          },
          method: 'POST',
          url: expect.stringMatching(/^http:\/\/localhost:\d+\/hi$/),
          headers: {
            'content-type': 'application/json',
          },
        },
        headers: {
          ':status': 418,
          'content-type': 'text/plain;charset=UTF-8',
          'x-is-this-http2': 'yes',
        },
        status: 418,
      });

      await new Promise<void>(resolve => req.end(resolve));
    });

    async function connect(adapter: any) {
      server = createServer(adapter);
      await new Promise<void>(resolve => server.listen(0, resolve));
      client = connectHttp2(`http://localhost:${(server.address() as AddressInfo).port}`);
      return client;
    }

    for (const readEarly of [true, false]) {
      it(`aborts a signal read ${readEarly ? 'before' : 'after'} the stream is reset`, async () => {
        const started$ = createDeferredPromise();
        const aborted$ = createDeferredPromise<boolean>();
        const session = await connect(
          createServerAdapter(async (request, ctx: any) => {
            const early = readEarly ? request.signal : undefined;
            const closed$ = createDeferredPromise();
            ctx.res.once('close', () => closed$.resolve());
            started$.resolve();
            await closed$.promise;
            aborted$.resolve((early ?? request.signal).aborted);
            return new fetchAPI.Response('late');
          }),
        );
        const req = session.request({ [constantsHttp2.HTTP2_HEADER_PATH]: '/' });
        req.on('error', () => {});
        req.end();
        await started$.promise;
        req.close(constantsHttp2.NGHTTP2_CANCEL);
        expect(await aborted$.promise).toBe(true);
      });

      it(`does not abort a signal read ${readEarly ? 'before' : 'after'} a complete response`, async () => {
        const closed$ = createDeferredPromise<boolean>();
        const session = await connect(
          createServerAdapter((request, ctx: any) => {
            const early = readEarly ? request.signal : undefined;
            ctx.res.once('close', () => {
              // After the listeners of the signal
              setImmediate(() => closed$.resolve((early ?? request.signal).aborted));
            });
            return new fetchAPI.Response('ok');
          }),
        );
        const req = session.request({ [constantsHttp2.HTTP2_HEADER_PATH]: '/' });
        req.resume();
        req.end();
        expect(await closed$.promise).toBe(false);
      });
    }
  });
});
