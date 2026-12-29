import { createServer, get, type IncomingMessage, type RequestListener } from 'node:http';
import { connect, type AddressInfo } from 'node:net';
import type { Readable } from 'node:stream';
import { setTimeout } from 'node:timers/promises';
import { afterEach, describe, expect, it, jest } from '@jest/globals';
import { createDeferredPromise } from '@whatwg-node/promise-helpers';
import { runTestsForEachFetchImpl } from './test-fetch.js';

const describeIf = (condition: boolean) => (condition ? describe : describe.skip);
const bytes = (text: string) => new TextEncoder().encode(text);

// These tests look at how a stream is written to a `node:http` response
describeIf(!globalThis.Bun && !globalThis.Deno)('Streamed response bodies', () => {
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

  function request(port: number) {
    const response$ = createDeferredPromise<IncomingMessage>();
    const req = get({ port, host: 'localhost' }, res => response$.resolve(res));
    req.on('error', () => {});
    cleanups.push(() => req.destroy());
    return { req, response$: response$.promise };
  }

  async function readAll(res: IncomingMessage) {
    const chunks: Buffer[] = [];
    for await (const chunk of res) {
      chunks.push(chunk);
    }
    return Buffer.concat(chunks).toString();
  }

  runTestsForEachFetchImpl(
    (_, { fetchAPI, createServerAdapter }) => {
      function createStream(source: UnderlyingSource<Uint8Array>) {
        const stream = new fetchAPI.ReadableStream<Uint8Array>(source);
        const readable = (stream as unknown as { readable: Readable }).readable;
        return { stream, readable, pipe: jest.spyOn(readable, 'pipe') };
      }

      async function serve(stream: ReadableStream<Uint8Array>) {
        const adapter = createServerAdapter(() => new fetchAPI.Response(stream));
        return listen(adapter);
      }

      async function fetchBody(stream: ReadableStream<Uint8Array>) {
        const { response$ } = request(await serve(stream));
        return readAll(await response$);
      }

      it('writes a synchronous source without piping a Node stream', async () => {
        let sent = 0;
        const cancel = jest.fn((_reason?: unknown) => {});
        const { stream, pipe } = createStream({
          pull(controller) {
            if (sent < 3) {
              controller.enqueue(bytes(`chunk${sent++};`));
            } else {
              controller.close();
            }
          },
          cancel,
        });
        expect(await fetchBody(stream)).toBe('chunk0;chunk1;chunk2;');
        expect(pipe).not.toHaveBeenCalled();
        expect(stream.locked).toBe(false);
        await setTimeout(10);
        expect(cancel).not.toHaveBeenCalled();
      });

      it('waits for an asynchronous start and pull', async () => {
        const calls: string[] = [];
        let sent = 0;
        const { stream, pipe } = createStream({
          async start(controller) {
            calls.push('start');
            await setTimeout(5);
            controller.enqueue(bytes('start;'));
          },
          async pull(controller) {
            calls.push('pull');
            await setTimeout(5);
            if (sent < 2) {
              controller.enqueue(bytes(`pull${sent++};`));
            } else {
              controller.close();
            }
          },
        });
        expect(await fetchBody(stream)).toBe('start;pull0;pull1;');
        expect(calls).toEqual(['start', 'pull', 'pull', 'pull']);
        expect(pipe).not.toHaveBeenCalled();
      });

      it('sends several chunks of one call and does not pull after start closed', async () => {
        const pull = jest.fn(() => {});
        const { stream } = createStream({
          start(controller) {
            controller.enqueue(bytes('a'));
            controller.enqueue('b' as unknown as Uint8Array<ArrayBuffer>);
            controller.enqueue(Buffer.from('c'));
            controller.close();
          },
          pull,
        });
        expect(await fetchBody(stream)).toBe('abc');
        expect(pull).not.toHaveBeenCalled();
      });

      it('sends chunks that are enqueued outside of a pull', async () => {
        let startController!: ReadableStreamController<Uint8Array>;
        const pulls: ReadableStreamController<Uint8Array>[] = [];
        const { stream } = createStream({
          start(controller) {
            startController = controller;
          },
          pull(controller) {
            pulls.push(controller);
          },
        });
        const { response$ } = request(await serve(stream));
        await setTimeout(20);
        expect(pulls).toHaveLength(1);
        startController.enqueue(bytes('first;'));
        const res = await response$;
        const body$ = readAll(res);
        await setTimeout(20);
        // A chunk that arrives later starts the next pull
        expect(pulls).toHaveLength(2);
        pulls[1]!.enqueue(bytes('second;'));
        await setTimeout(20);
        expect(pulls).toHaveLength(3);
        startController.close();
        expect(await body$).toBe('first;second;');
      });

      it('sends chunks of the start controller while a pull is running', async () => {
        let startController!: ReadableStreamController<Uint8Array>;
        const finish$ = createDeferredPromise<void>();
        let pulls = 0;
        const { stream } = createStream({
          start(controller) {
            startController = controller;
          },
          async pull(controller) {
            pulls++;
            await finish$.promise;
            controller.enqueue(bytes('pulled'));
            controller.close();
          },
        });
        const { response$ } = request(await serve(stream));
        await setTimeout(20);
        startController.enqueue(bytes('early;'));
        const res = await response$;
        const first = await new Promise<Buffer>(resolve => res.once('data', resolve));
        expect(first.toString()).toBe('early;');
        expect(pulls).toBe(1);
        const rest$ = readAll(res);
        finish$.resolve();
        expect(await rest$).toBe('pulled');
      });

      it('stops pulling while the client does not read', async () => {
        const chunk = new Uint8Array(64 * 1024);
        let pulls = 0;
        const { stream } = createStream({
          pull(controller) {
            if (pulls++ < 512) {
              controller.enqueue(chunk);
            } else {
              controller.close();
            }
          },
        });
        const port = await serve(stream);
        const socket = connect(port, 'localhost');
        cleanups.push(() => socket.destroy());
        socket.on('error', () => {});
        socket.pause();
        socket.write('GET / HTTP/1.1\r\nhost: localhost\r\nconnection: close\r\n\r\n');
        await setTimeout(100);
        expect(pulls).toBeGreaterThan(0);
        expect(pulls).toBeLessThan(512);
        const closed$ = new Promise(resolve => socket.once('close', resolve));
        socket.resume();
        await closed$;
        expect(pulls).toBe(513);
      });

      it('cancels the source when the client leaves', async () => {
        const cancelled$ = createDeferredPromise<void>();
        const cancel = jest.fn(() => cancelled$.resolve());
        const { stream, pipe } = createStream({
          start(controller) {
            controller.enqueue(bytes('hello'));
          },
          cancel,
        });
        const { req, response$ } = request(await serve(stream));
        await response$;
        req.destroy();
        await cancelled$.promise;
        expect(cancel).toHaveBeenCalledTimes(1);
        expect(pipe).not.toHaveBeenCalled();
      });

      it('cancels the source when the client leaves while waiting for drain', async () => {
        const cancelled$ = createDeferredPromise<void>();
        const chunk = new Uint8Array(64 * 1024);
        const { stream } = createStream({
          pull(controller) {
            controller.enqueue(chunk);
          },
          cancel() {
            cancelled$.resolve();
          },
        });
        const socket = connect(await serve(stream), 'localhost');
        cleanups.push(() => socket.destroy());
        socket.on('error', () => {});
        socket.pause();
        socket.write('GET / HTTP/1.1\r\nhost: localhost\r\n\r\n');
        await setTimeout(50);
        socket.destroy();
        await cancelled$.promise;
      });

      it('ends the response when the stream is cancelled', async () => {
        const cancel = jest.fn((_reason?: unknown) => {});
        const { stream } = createStream({
          start(controller) {
            controller.enqueue(bytes('hello'));
          },
          cancel,
        });
        const { response$ } = request(await serve(stream));
        const res = await response$;
        const body$ = readAll(res);
        await stream.cancel('stop');
        expect(await body$).toBe('hello');
        expect(cancel).toHaveBeenCalledWith('stop');
      });

      for (const [name, source] of Object.entries<UnderlyingSource<Uint8Array>>({
        'in pull': {
          pull(controller) {
            controller.error(new Error('broken'));
          },
        },
        'after a chunk': {
          start(controller) {
            controller.enqueue(bytes('hello'));
            setTimeout(20).then(() => controller.error(new Error('broken')));
          },
        },
      })) {
        it(`destroys the response when the source fails ${name}`, async () => {
          const { stream } = createStream(source);
          const port = await serve(stream);
          const completed = await new Promise<boolean>(resolve => {
            const req = get({ port, host: 'localhost' }, res => {
              res.on('error', () => {});
              res.once('close', () => resolve(res.complete));
              res.resume();
            });
            req.on('error', () => resolve(false));
          });
          expect(completed).toBe(false);
        });
      }

      it('pipes a stream that was already read', async () => {
        let sent = 0;
        const { stream, readable, pipe } = createStream({
          pull(controller) {
            if (sent < 3) {
              controller.enqueue(bytes(`chunk${sent++};`));
            } else {
              controller.close();
            }
          },
        });
        expect(readable.read(7).toString()).toBe('chunk0;');
        expect(await fetchBody(stream)).toBe('chunk1;chunk2;');
        expect(pipe).toHaveBeenCalled();
      });

      it('pipes a stream that has a reader', async () => {
        const { stream, pipe } = createStream({
          start(controller) {
            controller.enqueue(bytes('hello'));
            controller.close();
          },
        });
        stream.getReader();
        expect(await fetchBody(stream)).toBe('hello');
        expect(pipe).toHaveBeenCalled();
        expect(stream.locked).toBe(true);
      });

      it('sends a Blob body', async () => {
        const adapter = createServerAdapter(
          () => new fetchAPI.Response(new fetchAPI.Blob(['hello ', 'blob'])),
        );
        const { response$ } = request(await listen(adapter));
        expect(await readAll(await response$)).toBe('hello blob');
      });
    },
    { noNativeFetch: true },
  );
});
