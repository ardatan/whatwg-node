import { createServer, type RequestListener, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterEach, describe, expect, it, jest } from '@jest/globals';
import { createDeferredPromise } from '@whatwg-node/promise-helpers';
import { runTestsForEachFetchImpl } from './test-fetch.js';

const describeIf = (condition: boolean) => (condition ? describe : describe.skip);

// These tests look at the events and errors of `node:http`
describeIf(!globalThis.Bun && !globalThis.Deno)('Node request listener', () => {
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
    return `http://localhost:${(server.address() as AddressInfo).port}`;
  }

  runTestsForEachFetchImpl((_, { fetchAPI, createServerAdapter }) => {
    it('stops listening for the end of the connection once the response is sent', async () => {
      const adapter = createServerAdapter(req => {
        // The ponyfill starts listening only once the signal is read
        expect(req.signal.aborted).toBe(false);
        return new fetchAPI.Response('Hello');
      });
      const counts$ = createDeferredPromise<{ before: number; during: number; after: number }>();
      const url = await listen((req, res) => {
        const before = res.listenerCount('close');
        let during = 0;
        const { end } = res;
        res.end = function (this: ServerResponse, ...args: any[]) {
          during = res.listenerCount('close');
          return (end as any).apply(this, args);
        } as any;
        adapter(req, res);
        res.once('finish', () => {
          counts$.resolve({ before, during, after: res.listenerCount('close') });
        });
      });
      await (await fetch(url)).text();
      const { before, during, after } = await counts$.promise;
      expect(during).toBeGreaterThan(before);
      expect(after).toBe(before);
    });

    it('does not abort the signal after a complete response', async () => {
      const closed$ = createDeferredPromise();
      let signal: AbortSignal | undefined;
      const adapter = createServerAdapter(req => {
        signal = req.signal;
        return new fetchAPI.Response('Hello');
      });
      const url = await listen((req, res) => {
        res.once('close', () => closed$.resolve());
        return adapter(req, res);
      });
      await (await fetch(url, { headers: { connection: 'close' } })).text();
      await closed$.promise;
      expect(signal!.aborted).toBe(false);
    });

    for (const [name, handler] of Object.entries({
      'throws while it runs': () => {
        // eslint-disable-next-line no-throw-literal
        throw null;
      },
      // eslint-disable-next-line prefer-promise-reject-errors
      rejects: () => Promise.reject(null),
    })) {
      it(`logs when the error of a handler that ${name} cannot be turned into a response`, async () => {
        const consoleError = jest.spyOn(console, 'error').mockImplementation(() => {});
        const adapter = createServerAdapter(handler as () => Response);
        const result$ = createDeferredPromise<unknown>();
        const url = await listen((req, res) => {
          Promise.resolve()
            .then(() => adapter(req, res))
            .then(result$.resolve, result$.reject);
          result$.promise.finally(() => res.destroy()).catch(() => {});
        });
        await fetch(url).catch(() => {});
        await expect(result$.promise).resolves.toBeUndefined();
        expect(consoleError).toHaveBeenCalledWith(
          expect.stringContaining('Unexpected error while handling request'),
        );
      });
    }

    it('logs an error that happens while the response is sent', async () => {
      const consoleError = jest.spyOn(console, 'error').mockImplementation(() => {});
      const adapter = createServerAdapter(() => new fetchAPI.Response('Hello'));
      const result$ = createDeferredPromise<unknown>();
      const url = await listen((req, res) => {
        const { writeHead } = res;
        res.writeHead = () => {
          res.writeHead = writeHead;
          throw new Error('cannot write the head');
        };
        Promise.resolve()
          .then(() => adapter(req, res))
          .then(result$.resolve, result$.reject);
        result$.promise.finally(() => res.destroy()).catch(() => {});
      });
      await fetch(url).catch(() => {});
      await expect(result$.promise).resolves.toBeUndefined();
      expect(consoleError).toHaveBeenCalledWith(
        'Unexpected error while handling request: cannot write the head',
      );
    });
  });
});
