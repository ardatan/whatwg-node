import { createServer, type RequestListener, type ServerResponse } from 'node:http';
import {
  connect as connectHttp2,
  constants as constantsHttp2,
  createServer as createHttp2Server,
} from 'node:http2';
import { connect, type AddressInfo } from 'node:net';
import { setTimeout } from 'node:timers/promises';
import { afterEach, describe, expect, it, jest } from '@jest/globals';
import { createFetch } from '@whatwg-node/fetch';
import { createDeferredPromise } from '@whatwg-node/promise-helpers';
import { createServerAdapter } from '../src/createServerAdapter.js';

const describeIf = (condition: boolean) => (condition ? describe : describe.skip);

// These tests depend on how `node:http` queues a response. Only the native `ReadableStream` is
// written with `write()` and waits for `drain`, the ponyfill one has a path of its own.
describeIf(!globalThis.Bun && !globalThis.Deno)('Backpressure of a native stream body', () => {
  const fetchAPI = createFetch({ skipPonyfill: true });
  const chunk = new Uint8Array(256 * 1024).fill(120);
  const cleanups: (() => void)[] = [];
  afterEach(() => {
    for (const cleanup of cleanups.splice(0)) {
      cleanup();
    }
  });

  function createStream(chunks = Infinity) {
    let sent = 0;
    const cancel = jest.fn((_reason?: unknown) => {});
    const stream = new fetchAPI.ReadableStream<Uint8Array>({
      pull(controller) {
        if (sent++ < chunks) {
          controller.enqueue(chunk);
        } else {
          controller.close();
        }
      },
      cancel,
    });
    return { stream, cancel };
  }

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
  function connectWithoutReading(port: number) {
    const socket = connect(port);
    cleanups.push(() => socket.destroy());
    socket.on('error', () => {});
    socket.pause();
    socket.write('GET / HTTP/1.1\r\nhost: localhost\r\n\r\n');
    return socket;
  }

  async function waitForDrainListener(response: { listenerCount(event: string): number }) {
    for (let i = 0; i < 200 && response.listenerCount('drain') === 0; i++) {
      await setTimeout(5);
    }
    expect(response.listenerCount('drain')).toBe(1);
  }

  async function startResponse(response: Response) {
    const adapter = createServerAdapter(() => response, { fetchAPI });
    const started = createDeferredPromise<{ res: ServerResponse; handled$: Promise<void> }>();
    const port = await listen((req, res) => {
      const handled$ = Promise.resolve(adapter(req, res) as unknown as Promise<void>);
      started.resolve({ res, handled$ });
    });
    const client = connectWithoutReading(port);
    const { res, handled$ } = await started.promise;
    let handled = false;
    handled$.then(() => {
      handled = true;
    });
    await waitForDrainListener(res);
    expect(handled).toBe(false);
    return { client, res, handled$ };
  }

  it('sends the whole body once the client reads it', async () => {
    const { stream, cancel } = createStream(64);
    const { client, res, handled$ } = await startResponse(new fetchAPI.Response(stream));
    const received = createDeferredPromise<number>();
    let bytes = 0;
    client.on('data', data => {
      bytes += data.length;
      if (bytes >= 64 * chunk.length) {
        received.resolve(bytes);
      }
    });
    client.resume();
    await handled$;
    expect(await received.promise).toBeGreaterThanOrEqual(64 * chunk.length);
    expect(res.listenerCount('drain')).toBe(0);
    expect(cancel).not.toHaveBeenCalled();
  });

  it('is handled and cancels the source when the client leaves', async () => {
    const { stream, cancel } = createStream();
    const { client, res, handled$ } = await startResponse(new fetchAPI.Response(stream));
    client.destroy();
    await handled$;
    expect(res.listenerCount('drain')).toBe(0);
    expect(cancel).toHaveBeenCalledTimes(1);
    expect(cancel).toHaveBeenCalledWith(expect.objectContaining({ code: 'ECONNRESET' }));
  });

  it('is handled when the response is destroyed before the next chunk arrives', async () => {
    const next = createDeferredPromise<void>();
    const cancel = jest.fn((_reason?: unknown) => {});
    const stream = new fetchAPI.ReadableStream<Uint8Array>(
      {
        async pull(controller) {
          await next.promise;
          controller.enqueue(chunk);
        },
        cancel,
      },
      { highWaterMark: 0 },
    );
    const adapter = createServerAdapter(() => new fetchAPI.Response(stream), { fetchAPI });
    const started = createDeferredPromise<{ res: ServerResponse; handled$: Promise<void> }>();
    const port = await listen((req, res) => {
      started.resolve({
        res,
        handled$: Promise.resolve(adapter(req, res) as unknown as Promise<void>),
      });
    });
    connectWithoutReading(port);
    const { res, handled$ } = await started.promise;
    // Destroying only the response does not make the request emit `error`
    res.detachSocket(res.socket!);
    res.destroy();
    expect(res.destroyed).toBe(true);
    next.resolve();
    await handled$;
    expect(res.listenerCount('drain')).toBe(0);
    expect(cancel).toHaveBeenCalledTimes(1);
  });

  it('is handled when the client leaves an async iterable body', async () => {
    const response = new fetchAPI.Response('unused');
    const body = {
      async *[Symbol.asyncIterator]() {
        while (true) {
          yield chunk;
        }
      },
    };
    Object.defineProperty(response, 'body', { value: body });
    const { client, res, handled$ } = await startResponse(response);
    client.destroy();
    await handled$;
    expect(res.listenerCount('drain')).toBe(0);
  });

  it('is handled and cancels the source when an HTTP/2 stream is reset', async () => {
    const { stream, cancel } = createStream();
    const adapter = createServerAdapter(() => new fetchAPI.Response(stream), { fetchAPI });
    const started = createDeferredPromise<{ handled$: Promise<void>; response: any }>();
    const server = createHttp2Server((req, res) => {
      started.resolve({
        response: res,
        handled$: Promise.resolve(adapter(req, res) as unknown as Promise<void>),
      });
    });
    await new Promise<void>(resolve => server.listen(0, resolve));
    const client = connectHttp2(`http://localhost:${(server.address() as AddressInfo).port}`);
    cleanups.push(() => {
      client.destroy();
      server.close();
    });
    const request = client.request({ ':path': '/' });
    request.on('error', () => {});
    const { response, handled$ } = await started.promise;
    await waitForDrainListener(response);
    request.close(constantsHttp2.NGHTTP2_CANCEL);
    await handled$;
    expect(response.listenerCount('drain')).toBe(0);
    expect(cancel).toHaveBeenCalledTimes(1);
  });
});
