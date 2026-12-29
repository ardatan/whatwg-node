import { createServer, type RequestListener } from 'node:http';
import { connect, type AddressInfo, type Socket } from 'node:net';
import { setTimeout } from 'node:timers/promises';
import { afterEach, describe, expect, it, jest } from '@jest/globals';
import { createDeferredPromise } from '@whatwg-node/promise-helpers';
import { runTestsForEachFetchImpl } from './test-fetch.js';

const describeIf = (condition: boolean) => (condition ? describe : describe.skip);

// These tests depend on how `node:http` queues a response
describeIf(!globalThis.Bun && !globalThis.Deno)('Buffered response bodies', () => {
  const cleanups: (() => void)[] = [];
  afterEach(() => {
    for (const cleanup of cleanups.splice(0)) {
      cleanup();
    }
  });

  async function listen(listener: RequestListener) {
    const server = createServer(listener);
    await new Promise<void>(resolve => server.listen(0, resolve));
    cleanups.push(() => {
      server.closeAllConnections();
      server.close();
    });
    return (server.address() as AddressInfo).port;
  }

  /** A client that sends a request and does not read the response. */
  function connectWithoutReading(port: number): Socket {
    const socket = connect(port);
    cleanups.push(() => socket.destroy());
    socket.on('error', () => {});
    socket.pause();
    socket.write('GET / HTTP/1.1\r\nhost: localhost\r\n\r\n');
    return socket;
  }

  runTestsForEachFetchImpl(
    (_, { fetchAPI, createServerAdapter }) => {
      const bodies = {
        string: 'Hello, Wörld!',
        Buffer: Buffer.from('Hello, Wörld!'),
        Uint8Array: new TextEncoder().encode('Hello, Wörld!'),
      };
      for (const [name, body] of Object.entries(bodies)) {
        it(`sends a ${name} with a single call`, async () => {
          const adapter = createServerAdapter(() => new fetchAPI.Response(body));
          const calls: string[] = [];
          const port = await listen((req, res) => {
            for (const method of ['write', 'end'] as const) {
              const original = res[method].bind(res) as (...args: any[]) => any;
              res[method] = ((...args: any[]) => {
                calls.push(method);
                return original(...args);
              }) as any;
            }
            return adapter(req, res);
          });
          const response = await fetch(`http://localhost:${port}`);
          expect(await response.text()).toBe('Hello, Wörld!');
          expect(response.headers.get('content-length')).toBe('14');
          expect(calls).toEqual(['end']);
        });
      }

      it('writes the default headers of a string with a single writeHead call', async () => {
        const adapter = createServerAdapter(() => new fetchAPI.Response('Hello'));
        const written: unknown[] = [];
        const port = await listen((req, res) => {
          const { writeHead } = res;
          res.writeHead = function (this: typeof res, ...args: any[]) {
            written.push(args[2]);
            return (writeHead as any).apply(this, args);
          } as any;
          return adapter(req, res);
        });
        const response = await fetch(`http://localhost:${port}`);
        expect(await response.text()).toBe('Hello');
        expect(response.headers.get('content-type')).toBe('text/plain;charset=UTF-8');
        expect(written).toEqual([
          { 'content-type': 'text/plain;charset=UTF-8', 'content-length': '5' },
        ]);
      });

      it('sends no body for HEAD', async () => {
        const adapter = createServerAdapter(() => new fetchAPI.Response('Hello'));
        const response = await fetch(`http://localhost:${await listen(adapter)}`, {
          method: 'HEAD',
        });
        expect(response.headers.get('content-length')).toBe('5');
        expect(await response.text()).toBe('');
      });

      describe('larger than the socket takes at once', () => {
        const largeBody = 'x'.repeat(32 * 1024 * 1024);

        async function startLargeResponse() {
          const adapter = createServerAdapter(() => new fetchAPI.Response(largeBody));
          const started = createDeferredPromise<{ handled$: Promise<void> }>();
          const port = await listen((req, res) => {
            const handled$ = Promise.resolve(adapter(req, res) as unknown as Promise<void>);
            started.resolve({ handled$ });
          });
          const client = connectWithoutReading(port);
          const { handled$ } = await started.promise;
          let handled = false;
          handled$.then(() => {
            handled = true;
          });
          await setTimeout(100);
          expect(handled).toBe(false);
          return { client, handled$ };
        }

        it('is handled once the client has read it', async () => {
          const { client, handled$ } = await startLargeResponse();
          client.resume();
          await handled$;
        });

        it('is handled when the client leaves', async () => {
          const { client, handled$ } = await startLargeResponse();
          client.destroy();
          await handled$;
        });
      });

      it('does not create a stream for the response of a POST request', async () => {
        const response = fetchAPI.Response.json({ ok: true });
        const getBody = jest.spyOn(response, 'body', 'get');
        const adapter = createServerAdapter(async req => {
          await req.json();
          return response;
        });
        const result = await fetch(`http://localhost:${await listen(adapter)}`, {
          method: 'POST',
          body: '{}',
        });
        expect(await result.json()).toEqual({ ok: true });
        expect(getBody).not.toHaveBeenCalled();
      });
    },
    // The native Response exposes its body only as a stream
    { noNativeFetch: true },
  );
});
