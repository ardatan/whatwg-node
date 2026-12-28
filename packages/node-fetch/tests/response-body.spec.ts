import { Buffer } from 'node:buffer';
import { once } from 'node:events';
import { Agent, createServer, RequestListener, Server, ServerResponse } from 'node:http';
import { AddressInfo } from 'node:net';
import {
  getDefaultHighWaterMark,
  PassThrough,
  Readable,
  setDefaultHighWaterMark,
} from 'node:stream';
import { setTimeout } from 'node:timers/promises';
import { brotliCompressSync, gzipSync } from 'node:zlib';
import { afterEach, describe, expect, it } from '@jest/globals';
import { runTestsForEachFetchImpl } from '../../server/test/test-fetch';
import { forwardReadable } from '../src/utils';

const describeIf = (condition: boolean) => (condition ? describe : describe.skip);

// These depend on how the http client of Node reports aborts and reuses sockets.
describeIf(!globalThis.Bun && !globalThis.Deno)('Response body of an HTTP request', () => {
  runTestsForEachFetchImpl(
    (_, { fetchAPI }) => {
      const fetchPonyfill = fetchAPI.fetch;
      let server: Server | undefined;
      let agent: Agent | undefined;
      afterEach(async () => {
        agent?.destroy();
        agent = undefined;
        if (server) {
          server.closeAllConnections();
          server.close();
          await once(server, 'close');
          server = undefined;
        }
      });

      async function serve(listener: RequestListener) {
        server = createServer(listener).listen(0, '127.0.0.1');
        await once(server, 'listening');
        return `http://127.0.0.1:${(server.address() as AddressInfo).port}/`;
      }

      /** Sends one chunk and leaves the response open. */
      async function serveOpenResponse() {
        const responses: ServerResponse[] = [];
        const url = await serve((_req, res) => {
          responses.push(res);
          res.writeHead(200, { 'content-length': 1000 }).write('first');
        });
        return { url, responses };
      }

      async function readAll(body: AsyncIterable<Uint8Array> | null) {
        const chunks: Uint8Array[] = [];
        for await (const chunk of body!) {
          chunks.push(chunk);
        }
        return Buffer.concat(chunks);
      }

      const content = Buffer.alloc(1024 * 1024);
      for (let i = 0; i < content.length; i++) {
        content[i] = (i * 31 + (i >> 8)) & 0xff;
      }

      describe.each([
        ['uncompressed', undefined, content],
        ['gzip', 'gzip', gzipSync(content)],
        ['br', 'br', brotliCompressSync(content)],
      ])('%s', (_name, encoding, payload) => {
        const respond: RequestListener = (_req, res) => {
          res.writeHead(200, encoding ? { 'content-encoding': encoding } : {});
          for (let offset = 0; offset < payload.length; offset += 64 * 1024) {
            res.write(payload.subarray(offset, offset + 64 * 1024));
          }
          res.end();
        };

        it('delivers every byte to a stream reader', async () => {
          const response = await fetchPonyfill(await serve(respond));
          expect((await readAll(response.body)).equals(content)).toBe(true);
        });

        it('delivers every byte when the reader starts late', async () => {
          const response = await fetchPonyfill(await serve(respond));
          await setTimeout(50);
          expect((await readAll(response.body)).equals(content)).toBe(true);
        });

        it('delivers every byte to a slow reader', async () => {
          const response = await fetchPonyfill(await serve(respond));
          const chunks: Uint8Array[] = [];
          for await (const chunk of response.body!) {
            chunks.push(chunk);
            await setTimeout(2);
          }
          expect(Buffer.concat(chunks).equals(content)).toBe(true);
        });

        it('delivers every byte to arrayBuffer()', async () => {
          const response = await fetchPonyfill(await serve(respond));
          expect(Buffer.from(await response.arrayBuffer()).equals(content)).toBe(true);
        });
      });

      describe.each([
        ['immediately', 0],
        ['after some of them arrived', 50],
      ])('reading chunks that are sent one by one, %s', (_name, delay) => {
        const chunks = ['chunk0', 'chunk1', 'chunk2', 'chunk3', 'chunk4'];

        async function fetchChunks() {
          const url = await serve(async (_req, res) => {
            res.writeHead(200, { 'content-length': chunks.join('').length });
            for (const chunk of chunks) {
              res.write(chunk);
              await setTimeout(20);
            }
            res.end();
          });
          const response = await fetchPonyfill(url);
          if (delay) {
            await setTimeout(delay);
          }
          return response;
        }

        it('keeps all of them in the stream', async () => {
          const response = await fetchChunks();
          expect((await readAll(response.body)).toString()).toBe(chunks.join(''));
        });

        it('keeps all of them in text()', async () => {
          const response = await fetchChunks();
          expect(await response.text()).toBe(chunks.join(''));
        });

        it('keeps all of them in arrayBuffer()', async () => {
          const response = await fetchChunks();
          expect(Buffer.from(await response.arrayBuffer()).toString()).toBe(chunks.join(''));
        });
      });

      it('rejects when the request is aborted before the body is read', async () => {
        const { url } = await serveOpenResponse();
        const controller = new AbortController();
        const forStream = await fetchPonyfill(url, { signal: controller.signal });
        const forText = await fetchPonyfill(url, { signal: controller.signal });
        controller.abort();
        await expect(forText.text()).rejects.toMatchObject({ name: 'AbortError' });
        await expect(readAll(forStream.body)).rejects.toMatchObject({ name: 'AbortError' });
      });

      it('rejects when the request is aborted while the body is read', async () => {
        const { url } = await serveOpenResponse();
        const controller = new AbortController();
        const response = await fetchPonyfill(url, { signal: controller.signal });
        const reader = response.body!.getReader();
        expect(Buffer.from((await reader.read()).value!).toString()).toBe('first');
        const pending = reader.read();
        controller.abort();
        await expect(pending).rejects.toMatchObject({ name: 'AbortError' });
      });

      it('rejects when the server drops the connection in the middle of the body', async () => {
        const { url, responses } = await serveOpenResponse();
        const response = await fetchPonyfill(url);
        const reader = response.body!.getReader();
        expect(Buffer.from((await reader.read()).value!).toString()).toBe('first');
        const pending = reader.read();
        responses[0]!.destroy();
        await expect(pending).rejects.toMatchObject({ code: 'ECONNRESET' });
      });

      it('ends a pending read and closes the connection on cancel()', async () => {
        const { url, responses } = await serveOpenResponse();
        const response = await fetchPonyfill(url);
        const reader = response.body!.getReader();
        await reader.read();
        const pending = reader.read();
        const closed = once(responses[0]!, 'close');
        await reader.cancel();
        await expect(pending).resolves.toMatchObject({ done: true });
        await closed;
      });

      it.each([
        ['is not accessed', false],
        ['is accessed', true],
      ])('releases the socket when a small body %s and never read', async (_name, access) => {
        let connections = 0;
        const url = await serve((_req, res) => res.end('x'.repeat(60_000)));
        server!.on('connection', () => connections++);
        // With one socket, the next request waits forever if the previous one is not released.
        agent = new Agent({ keepAlive: true, maxSockets: 1 });
        for (let i = 0; i < 5; i++) {
          // @ts-expect-error custom node agent on ponyfill RequestInit
          const response = await fetchPonyfill(url, { agent });
          expect(access ? response.body : response).not.toBeNull();
        }
        expect(connections).toBe(1);
      });
    },
    { noUndici: !!process.env.LEAK_TEST },
  );
});

describe('forwardReadable', () => {
  it('stops the source while nobody reads, and resumes it for the reader', async () => {
    const chunk = Buffer.alloc(16 * 1024, 'x');
    const total = 64;
    let produced = 0;
    const source = new Readable({
      read() {
        this.push(produced++ < total ? chunk : null);
      },
    });
    const forwarded = forwardReadable(source, undefined);
    await setTimeout(20);
    expect(source.isPaused()).toBe(true);
    expect(forwarded.readableLength).toBe(2 * getDefaultHighWaterMark(false));
    expect(produced).toBeLessThan(total / 2);

    let size = 0;
    for await (const data of forwarded) {
      size += data.length;
    }
    expect(size).toBe(total * chunk.length);
  });

  it.each([16 * 1024, 64 * 1024])(
    'holds as much as a PassThrough when the default high water mark is %d',
    async highWaterMark => {
      const endless = () =>
        new Readable({
          read() {
            this.push(Buffer.alloc(1024));
          },
        });
      const previous = getDefaultHighWaterMark(false);
      setDefaultHighWaterMark(false, highWaterMark);
      try {
        const sources = [endless(), endless()] as const;
        const forwarded = forwardReadable(sources[0], undefined);
        const passThrough = sources[1].pipe(new PassThrough());
        await setTimeout(20);
        expect(forwarded.readableLength).toBe(
          passThrough.readableLength + passThrough.writableLength,
        );
        sources.forEach(source => source.destroy());
      } finally {
        setDefaultHighWaterMark(false, previous);
      }
    },
  );
});
