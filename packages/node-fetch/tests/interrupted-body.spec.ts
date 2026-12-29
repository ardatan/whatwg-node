import { createServer, Server } from 'node:http';
import { AddressInfo } from 'node:net';
import { Readable } from 'node:stream';
import { setTimeout as sleep } from 'node:timers/promises';
import { createGzip } from 'node:zlib';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from '@jest/globals';
import { disableUndiciTransport, enableUndiciTransport } from '../../server/test/test-fetch.js';
import { fetchPonyfill } from '../src/fetch.js';
import { PonyfillResponse } from '../src/Response.js';

const FORM_DATA = '--b\r\nContent-Disposition: form-data; name="a"\r\n\r\n1\r\n--b--\r\n';

// What the native fetch of Node 26 rejects with
const TERMINATED = { name: 'TypeError', message: 'terminated' };

const readers: Record<string, (res: Response) => Promise<unknown>> = {
  text: res => res.text(),
  json: res => res.json(),
  arrayBuffer: res => res.arrayBuffer(),
  bytes: res => res.bytes(),
  blob: res => res.blob(),
  formData: res => res.formData(),
  async iteration(res) {
    for await (const _chunk of res.body as unknown as AsyncIterable<Uint8Array>) {
      // Only the end of the body matters here
    }
  },
  async getReader(res) {
    const reader = res.body!.getReader();
    while (!(await reader.read()).done) {
      // Only the end of the body matters here
    }
  },
};

/** A body that stays pending must fail its own test instead of running into the timeout. */
async function settle(promise: Promise<unknown>) {
  const timeout = new AbortController();
  const result = await Promise.race([
    promise.then(
      value => ({ value }),
      (error: any) => ({ error }),
    ),
    sleep(1000, 'pending' as const, { signal: timeout.signal }).catch(() => 'pending' as const),
  ]);
  timeout.abort();
  if (result === 'pending') {
    throw new Error('The body is still pending');
  }
  return result;
}

const fetch = fetchPonyfill as unknown as typeof globalThis.fetch;

describe('Interrupted response body', () => interruptedBodyTests(false));
(globalThis.Bun || globalThis.Deno ? describe.skip : describe)(
  'Interrupted response body (undici)',
  () => interruptedBodyTests(true),
);

function interruptedBodyTests(undici: boolean) {
  let server: Server;
  let origin: string;
  let dropConnection: () => void;
  const processErrors: unknown[] = [];
  const onProcessError = (error: unknown) => processErrors.push(error);

  beforeAll(async () => {
    if (undici) {
      enableUndiciTransport();
    }
    server = createServer((req, res) => {
      dropConnection = () => res.destroy();
      const headers = { 'content-type': 'multipart/form-data; boundary=b' };
      switch (req.url) {
        case '/content-length':
          res.writeHead(200, { ...headers, 'content-length': 5000 });
          res.write(FORM_DATA.slice(0, 40));
          break;
        case '/chunked':
          res.writeHead(200, headers);
          res.write(FORM_DATA.slice(0, 40));
          break;
        case '/headers-only':
          res.writeHead(200, { ...headers, 'content-length': 5000 });
          res.flushHeaders();
          break;
        case '/gzip': {
          res.writeHead(200, { ...headers, 'content-encoding': 'gzip' });
          const gzip = createGzip();
          gzip.pipe(res);
          gzip.write(FORM_DATA.slice(0, 40));
          gzip.flush();
          break;
        }
        case '/complete':
          res.writeHead(200, headers);
          res.end(FORM_DATA);
          break;
        default:
          res.writeHead(200).end();
      }
    });
    await new Promise<void>(resolve => server.listen(0, resolve));
    origin = `http://localhost:${(server.address() as AddressInfo).port}`;
  });
  afterAll(async () => {
    if (undici) {
      await disableUndiciTransport();
    }
    server.closeAllConnections();
    await new Promise(resolve => server.close(resolve));
  });
  beforeEach(() => {
    processErrors.length = 0;
    process.on('unhandledRejection', onProcessError);
    process.on('uncaughtException', onProcessError);
  });
  afterEach(() => {
    process.off('unhandledRejection', onProcessError);
    process.off('uncaughtException', onProcessError);
  });

  for (const [method, read] of Object.entries(readers)) {
    describe(method, () => {
      for (const path of ['/content-length', '/chunked', '/headers-only', '/gzip']) {
        it(`rejects after the connection was dropped (${path})`, async () => {
          const res = await fetch(origin + path);
          dropConnection();
          await sleep(30);
          expect(await settle(read(res))).toMatchObject({ error: TERMINATED });
        });
      }

      it('rejects when the connection is dropped during the read', async () => {
        const res = await fetch(`${origin}/content-length`);
        const result$ = settle(read(res));
        await sleep(10);
        dropConnection();
        const { error } = (await result$) as { error: any };
        expect(error).toMatchObject(TERMINATED);
        expect(error.cause.message).toEqual(expect.any(String));
      });

      it('rejects with an AbortError after an abort', async () => {
        const controller = new AbortController();
        const res = await fetch(`${origin}/content-length`, { signal: controller.signal });
        controller.abort();
        await sleep(30);
        const { error } = (await settle(read(res))) as { error: any };
        expect(error.name).toBe('AbortError');
        expect(error).toBe(controller.signal.reason);
      });

      for (const reason of [new RangeError('custom'), 'a string']) {
        it(`rejects with the reason of an abort (${typeof reason})`, async () => {
          const controller = new AbortController();
          const late = await fetch(`${origin}/content-length`, { signal: controller.signal });
          const during = await fetch(`${origin}/content-length`, { signal: controller.signal });
          const during$ = settle(read(during));
          await sleep(10);
          controller.abort(reason);
          await sleep(30);
          expect(await during$).toEqual({ error: reason });
          expect(await settle(read(late))).toEqual({ error: reason });
        });
      }

      it('rejects again on a second read', async () => {
        const res = await fetch(`${origin}/content-length`);
        dropConnection();
        await sleep(30);
        await settle(read(res));
        expect(await settle(read(res))).toMatchObject({ error: TERMINATED });
      });
    });
  }

  it('does not raise process errors when nobody reads the body', async () => {
    const controller = new AbortController();
    await fetch(`${origin}/content-length`);
    dropConnection();
    await fetch(`${origin}/gzip`);
    dropConnection();
    await fetch(`${origin}/content-length`, { signal: controller.signal });
    controller.abort('a string');
    await sleep(50);
    expect(processErrors).toEqual([]);
  });

  it('reads a complete body late', async () => {
    const res = await fetch(`${origin}/complete`);
    await sleep(30);
    expect(await res.text()).toBe(FORM_DATA);
  });

  it('reads an empty body late', async () => {
    const res = await fetch(`${origin}/empty`);
    await sleep(30);
    expect(await res.text()).toBe('');
  });

  it('keeps returning the data of a body that was read before the abort', async () => {
    const controller = new AbortController();
    const res = await fetch(`${origin}/complete`, { signal: controller.signal });
    expect(await res.text()).toBe(FORM_DATA);
    controller.abort();
    await sleep(10);
    expect(await res.text()).toBe(FORM_DATA);
    expect((await res.arrayBuffer()).byteLength).toBe(FORM_DATA.length);
  });

  it('keeps returning no data for a body that was consumed as a stream', async () => {
    const res = await fetch(`${origin}/complete`);
    await readers['iteration']!(res);
    expect(await res.text()).toBe('');
  });

  it('keeps returning no data for a cancelled body', async () => {
    const res = await fetch(`${origin}/content-length`);
    await res.body!.cancel();
    expect(await res.text()).toBe('');
  });

  it('keeps the error code of the connection', async () => {
    const res = await fetch(`${origin}/content-length`);
    dropConnection();
    await sleep(30);
    await expect(res.text()).rejects.toMatchObject({
      code: 'ECONNRESET',
      cause: { code: 'ECONNRESET' },
    });
  });

  it('rejects with the error of a stream given to a Response', async () => {
    const error = new Error('source failed');
    const readable = new Readable({ read() {} });
    const res = new PonyfillResponse(readable);
    readable.once('error', () => {});
    readable.destroy(error);
    await sleep(10);
    await expect(res.text()).rejects.toBe(error);
  });
}
