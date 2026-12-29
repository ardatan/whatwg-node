import {
  createServer,
  get,
  type IncomingMessage,
  type RequestListener,
  type ServerResponse,
} from 'node:http';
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

  function createIterableResponse(body: AsyncIterable<Uint8Array>) {
    const response = new fetchAPI.Response('unused');
    Object.defineProperty(response, 'body', { value: body });
    return response;
  }

  async function startIterable(body: AsyncIterable<Uint8Array>) {
    const adapter = createServerAdapter(() => createIterableResponse(body), { fetchAPI });
    const started = createDeferredPromise<{ res: ServerResponse; handled$: Promise<void> }>();
    const port = await listen((req, res) => {
      started.resolve({
        res,
        handled$: Promise.resolve(adapter(req, res) as unknown as Promise<void>),
      });
    });
    const client = connectWithoutReading(port);
    return { client, ...(await started.promise) };
  }

  it('sends the whole body once the client reads it', async () => {
    const { stream, cancel } = createStream(64);
    const adapter = createServerAdapter(() => new fetchAPI.Response(stream), { fetchAPI });
    const started = createDeferredPromise<{ res: ServerResponse; handled$: Promise<void> }>();
    const port = await listen((req, res) => {
      started.resolve({
        res,
        handled$: Promise.resolve(adapter(req, res) as unknown as Promise<void>),
      });
    });
    const response$ = createDeferredPromise<IncomingMessage>();
    const request = get({ port, host: 'localhost' }, incoming => {
      incoming.pause();
      response$.resolve(incoming);
    });
    cleanups.push(() => request.destroy());
    const incoming = await response$.promise;
    const { res, handled$ } = await started.promise;
    await waitForDrainListener(res);
    const chunks: Buffer[] = [];
    incoming.on('data', data => chunks.push(data));
    const ended = new Promise(resolve => incoming.once('end', resolve));
    incoming.resume();
    await handled$;
    await ended;
    const body = Buffer.concat(chunks);
    expect(body.length).toBe(64 * chunk.length);
    expect(body.equals(Buffer.alloc(64 * chunk.length, 120))).toBe(true);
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

  it('is handled and releases an async iterable body when the client leaves', async () => {
    let released = false;
    const body = {
      async *[Symbol.asyncIterator]() {
        try {
          while (true) {
            yield chunk;
          }
        } finally {
          released = true;
        }
      },
    };
    const { client, res, handled$ } = await startResponse(createIterableResponse(body));
    client.destroy();
    await handled$;
    expect(res.listenerCount('drain')).toBe(0);
    expect(released).toBe(true);
  });

  it('is handled and releases an async iterable body that waits for its next chunk', async () => {
    const next = createDeferredPromise<void>();
    const waiting = createDeferredPromise<void>();
    let released = false;
    const body = {
      async *[Symbol.asyncIterator]() {
        try {
          yield new Uint8Array([120]);
          waiting.resolve();
          await next.promise;
          yield new Uint8Array([120]);
        } finally {
          released = true;
        }
      },
    };
    const { client, res, handled$ } = await startIterable(body);
    await waiting.promise;
    const write = jest.spyOn(res, 'write');
    client.destroy();
    await handled$;
    next.resolve();
    await setTimeout(20);
    expect(released).toBe(true);
    expect(write).not.toHaveBeenCalled();
  });

  it('ignores a failing cleanup of an async iterable body', async () => {
    const cleanup = jest.fn(() => Promise.reject(new Error('cleanup failed')));
    const body = {
      [Symbol.asyncIterator]: () => ({
        next: async () => ({ done: false, value: chunk }),
        return: cleanup,
      }),
    };
    const { client, handled$ } = await startResponse(createIterableResponse(body));
    client.destroy();
    await handled$;
    expect(cleanup).toHaveBeenCalledTimes(1);
  });

  it('does not release an async iterable body that was sent in full', async () => {
    let sent = false;
    const cleanup = jest.fn(async (): Promise<IteratorResult<Uint8Array>> => ({
      done: true,
      value: undefined,
    }));
    const body = {
      [Symbol.asyncIterator]: () => ({
        next: async (): Promise<IteratorResult<Uint8Array>> => {
          if (sent) {
            return { done: true, value: undefined };
          }
          sent = true;
          return { done: false, value: chunk };
        },
        return: cleanup,
      }),
    };
    const adapter = createServerAdapter(() => createIterableResponse(body), { fetchAPI });
    const closed = createDeferredPromise<void>();
    const port = await listen((req, res) => {
      res.once('close', () => closed.resolve());
      return adapter(req, res);
    });
    const response = await fetch(`http://localhost:${port}`, {
      headers: { connection: 'close' },
    });
    expect((await response.arrayBuffer()).byteLength).toBe(chunk.length);
    await closed.promise;
    expect(cleanup).not.toHaveBeenCalled();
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

  it('cancels a source that waits for its next chunk when an HTTP/2 stream is reset', async () => {
    const cancel = jest.fn((_reason?: unknown) => {});
    const stream = new fetchAPI.ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(new Uint8Array([120]));
      },
      cancel,
    });
    const adapter = createServerAdapter(() => new fetchAPI.Response(stream), { fetchAPI });
    const started = createDeferredPromise<{ handled$: Promise<void> }>();
    const server = createHttp2Server((req, res) => {
      started.resolve({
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
    const { handled$ } = await started.promise;
    await new Promise(resolve => request.once('data', resolve));
    request.close(constantsHttp2.NGHTTP2_CANCEL);
    await handled$;
    expect(cancel).toHaveBeenCalledTimes(1);
  });

  it('is handled when an HTTP/2 stream is reset while an async iterable waits for its next chunk', async () => {
    const next = createDeferredPromise<void>();
    let released = false;
    const body = {
      async *[Symbol.asyncIterator]() {
        try {
          yield new Uint8Array([120]);
          await next.promise;
          yield new Uint8Array([120]);
        } finally {
          released = true;
        }
      },
    };
    const adapter = createServerAdapter(() => createIterableResponse(body), { fetchAPI });
    const started = createDeferredPromise<{ handled$: Promise<void> }>();
    const server = createHttp2Server((req, res) => {
      started.resolve({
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
    const { handled$ } = await started.promise;
    await new Promise(resolve => request.once('data', resolve));
    request.close(constantsHttp2.NGHTTP2_CANCEL);
    await handled$;
    next.resolve();
    await setTimeout(20);
    expect(released).toBe(true);
  });
});
