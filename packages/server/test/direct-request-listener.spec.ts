import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterEach, describe, expect, it, jest } from '@jest/globals';
import {
  createDeferredPromise,
  fakePromise,
  fakeRejectPromise,
} from '@whatwg-node/promise-helpers';
import { runTestsForEachFetchImpl } from './test-fetch.js';

const describeIf = (condition: boolean) => (condition ? describe : describe.skip);

type Listener = (req: IncomingMessage, res: ServerResponse) => unknown;

function thenable<T>(
  then: (resolve: (value: T) => unknown, reject: (reason: unknown) => unknown) => unknown,
): PromiseLike<T> {
  return { then } as PromiseLike<T>;
}

describeIf(!globalThis.Bun && !globalThis.Deno)('Direct Node request listener', () => {
  const cleanups: (() => void)[] = [];
  afterEach(() => {
    for (const cleanup of cleanups.splice(0)) {
      cleanup();
    }
  });

  /** Sends one request and returns what the client saw and what the listener returned. */
  async function call(listener: Listener, method = 'GET') {
    const returned$ = createDeferredPromise<{ sync: boolean; value: unknown }>();
    // The failure is rethrown by the `await` below
    returned$.promise.catch(() => {});
    const server = createServer((req, res) => {
      const fail = (err: unknown) => {
        returned$.reject(err);
        res.destroy();
      };
      let returned: unknown;
      try {
        returned = listener(req, res);
      } catch (err) {
        fail(err);
        return;
      }
      const sync = returned === undefined;
      Promise.resolve(returned).then(value => {
        returned$.resolve({ sync, value });
        if (!res.writableEnded) {
          res.destroy();
        }
      }, fail);
    });
    await new Promise<void>(resolve => server.listen(0, resolve));
    cleanups.push(() => {
      server.closeAllConnections();
      server.close();
    });
    const url = `http://localhost:${(server.address() as AddressInfo).port}`;
    let status = 0;
    let body = '';
    try {
      const response = await fetch(url, method === 'POST' ? { method, body: '{}' } : { method });
      status = response.status;
      body = await response.text();
    } catch {
      // The listener sent nothing
    }
    return { status, body, returned: await returned$.promise };
  }

  runTestsForEachFetchImpl((implementation, { fetchAPI, createServerAdapter }) => {
    // Native responses are streamed, so sending them always returns a promise
    const returnedAs = (sync: boolean) => ({
      sync: implementation === 'node-http' && sync,
      value: undefined,
    });
    const ok = () => new fetchAPI.Response('Hello');
    const failure = () => new Error('handler failed');

    const entries: [string, (adapter: any) => Listener][] = [
      ['adapter(req, res)', adapter => (req, res) => adapter(req, res)],
      ['adapter.handle(req, res)', adapter => (req, res) => adapter.handle(req, res)],
      [
        'adapter.requestListener(req, res)',
        adapter => (req, res) => adapter.requestListener(req, res),
      ],
      ['adapter(req, res, ctx)', adapter => (req, res) => adapter(req, res, {})],
    ];

    for (const [index, [entryName, entry]] of entries.entries()) {
      describe(entryName, () => {
        const successes: [string, () => unknown, boolean][] = [
          ['a response', ok, true],
          ['a promise', () => Promise.resolve(ok()), false],
          ['a fake promise', () => fakePromise(ok()), true],
          [
            'a thenable that settles later',
            () => thenable((res, rej) => Promise.resolve(ok()).then(res, rej)),
            false,
          ],
          ['a thenable that settles at once', () => thenable(res => res(ok())), true],
        ];
        for (const [name, handler, sync] of index === 0 ? successes : successes.slice(1, 2)) {
          it(`sends ${name}`, async () => {
            const adapter = createServerAdapter(handler as () => Response);
            const result = await call(entry(adapter));
            expect(result).toEqual({
              status: 200,
              body: 'Hello',
              returned: returnedAs(sync),
            });
          });
        }

        const failures: [string, () => unknown, boolean][] = [
          [
            'a thrown error',
            () => {
              throw failure();
            },
            true,
          ],
          ['a rejected promise', () => Promise.reject(failure()), false],
          ['a rejected fake promise', () => fakeRejectPromise(failure()), true],
          [
            'a thenable that rejects later',
            () => thenable((res, rej) => Promise.reject(failure()).then(res, rej)),
            false,
          ],
          ['a thenable that rejects at once', () => thenable((_res, rej) => rej(failure())), true],
          [
            'a thenable whose chain rejects after fulfilling',
            () =>
              thenable(res => {
                res(ok());
                return Promise.reject(failure());
              }),
            false,
          ],
          [
            'a thenable whose then throws',
            () =>
              thenable(() => {
                throw failure();
              }),
            true,
          ],
          [
            'a result whose then getter throws',
            () => ({
              get then() {
                throw failure();
              },
            }),
            true,
          ],
        ];
        for (const [name, handler, sync] of index === 0 ? failures : failures.slice(1, 2)) {
          it(`answers 500 for ${name}`, async () => {
            const adapter = createServerAdapter(handler as () => Response);
            const result = await call(entry(adapter), 'POST');
            expect(result.status).toBe(500);
            expect(result.body).toContain('handler failed');
            expect(result.returned).toEqual(returnedAs(sync));
          });
        }

        if (index > 0) {
          return;
        }

        it('logs a rejected promise whose error cannot become a response', async () => {
          const consoleError = jest.spyOn(console, 'error').mockImplementation(() => {});
          // eslint-disable-next-line prefer-promise-reject-errors
          const rejectNull = (): Promise<Response> => Promise.reject(null);
          const adapter = createServerAdapter(rejectNull);
          const result = await call(entry(adapter));
          expect(result.returned).toEqual({ sync: false, value: undefined });
          expect(consoleError).toHaveBeenCalledWith(
            expect.stringContaining('Unexpected error while handling request'),
          );
        });

        it('logs an error while an awaited response is sent', async () => {
          const consoleError = jest.spyOn(console, 'error').mockImplementation(() => {});
          const listener = entry(createServerAdapter(() => Promise.resolve(ok())));
          const result = await call((req, res) => {
            res.writeHead = () => {
              throw new Error('cannot write the head');
            };
            return listener(req, res);
          });
          expect(result.returned).toEqual({ sync: false, value: undefined });
          expect(consoleError).toHaveBeenCalledWith(
            'Unexpected error while handling request: cannot write the head',
          );
        });
      });
    }

    it('passes the request, the response and waitUntil in the context', async () => {
      let seen: any;
      let pair: unknown[] = [];
      const adapter = createServerAdapter((_req, ctx) => {
        seen = ctx;
        return ok();
      });
      await call((req, res) => {
        pair = [req, res];
        return adapter(req, res);
      });
      expect(seen.req).toBe(pair[0]);
      expect(seen.res).toBe(pair[1]);
      expect(typeof seen.waitUntil).toBe('function');
    });

    it('adds extra context and keeps waitUntil', async () => {
      let seen: any;
      const adapter = createServerAdapter((_req, ctx) => {
        seen = ctx;
        return ok();
      });
      await call((req, res) => adapter(req, res, { extra: 1, waitUntil: undefined } as any));
      expect(seen.extra).toBe(1);
      expect(typeof seen.waitUntil).toBe('function');
    });

    it('answers 500 when the request cannot be created', async () => {
      const handler = jest.fn(ok);
      const adapter = createServerAdapter(handler);
      const result = await call((req, res) => {
        Object.defineProperty(req, 'query', {
          get() {
            throw new Error('no request');
          },
        });
        return adapter(req, res);
      });
      expect(handler).not.toHaveBeenCalled();
      expect(result.status).toBe(500);
      expect(result.body).toContain('no request');
    });
  });
});
