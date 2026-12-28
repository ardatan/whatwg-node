import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { PassThrough } from 'node:stream';
import { setTimeout as delay } from 'node:timers/promises';
import { afterAll, beforeAll, describe, expect, it } from '@jest/globals';
import { fetchPonyfill } from '../src/fetch.js';
import { PonyfillResponse } from '../src/Response.js';
import { attachBufferedBodyOnEnd } from '../src/responseBodyAccumulator.js';

const MB = 1024 * 1024;
const CHUNK_64K = 64 * 1024;

function makeBytePayload(size: number): Buffer {
  const buf = Buffer.alloc(size);
  for (let i = 0; i < size; i++) {
    buf[i] = i & 0xff;
  }
  return buf;
}

async function startChunkedServer(
  chunks: Buffer[],
  opts: { contentLength?: number; delayBetweenChunksMs?: number } = {},
): Promise<{ url: string; close: () => Promise<void> }> {
  const server = createServer((_req, res) => {
    const headers: Record<string, string> = {
      'content-type': 'application/octet-stream',
    };
    if (opts.contentLength != null) {
      headers['content-length'] = String(opts.contentLength);
    }
    res.writeHead(200, headers);
    let i = 0;
    const writeNext = () => {
      if (i >= chunks.length) {
        res.end();
        return;
      }
      const ok = res.write(chunks[i]!);
      i++;
      if (!ok) {
        res.once('drain', writeNext);
      } else if (opts.delayBetweenChunksMs) {
        setTimeout(writeNext, opts.delayBetweenChunksMs);
      } else {
        setImmediate(writeNext);
      }
    };
    writeNext();
  });
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address() as AddressInfo;
  return {
    url: `http://127.0.0.1:${port}/`,
    close: () =>
      new Promise<void>((resolve, reject) => server.close(err => (err ? reject(err) : resolve()))),
  };
}

describe('transport buffer integrity (#3889)', () => {
  const payload1mb = makeBytePayload(MB);

  it('returns full 1 MB via arrayBuffer when read starts immediately', async () => {
    const chunks: Buffer[] = [];
    for (let off = 0; off < MB; off += CHUNK_64K) {
      chunks.push(payload1mb.subarray(off, off + CHUNK_64K));
    }
    const { url, close } = await startChunkedServer(chunks, { contentLength: MB });
    const res = await fetchPonyfill(url);
    const got = Buffer.from(await res.arrayBuffer());
    await close();
    expect(got.length).toBe(MB);
    expect(got.equals(payload1mb)).toBe(true);
  });

  it('returns full body when read is delayed 50ms', async () => {
    const parts = [
      Buffer.from('aaaa'),
      Buffer.from('bbbb'),
      Buffer.from('cccc'),
      Buffer.from('dddd'),
      Buffer.from('eeee'),
    ];
    const expected = Buffer.concat(parts);
    const { url, close } = await startChunkedServer(parts, {
      contentLength: expected.length,
      delayBetweenChunksMs: 0,
    });
    const res = await fetchPonyfill(url);
    await delay(50);
    const got = Buffer.from(await res.arrayBuffer());
    await close();
    expect(got.equals(expected)).toBe(true);
  });

  it('returns all five chunks when read is delayed', async () => {
    const parts = Array.from({ length: 5 }, (_, i) => Buffer.from(`chunk${i}`));
    const expected = Buffer.concat(parts);
    const { url, close } = await startChunkedServer(parts, { contentLength: expected.length });
    const res = await fetchPonyfill(url);
    await delay(50);
    const got = await res.text();
    await close();
    expect(got).toBe(parts.map(p => p.toString()).join(''));
  });

  it('streams correctly with a slow reader', async () => {
    const parts = [Buffer.from('x'), Buffer.from('y'), Buffer.from('z')];
    const { url, close } = await startChunkedServer(parts, { contentLength: 3 });
    const res = await fetchPonyfill(url);
    const reader = res.body!.getReader();
    let out = '';
    for (;;) {
      const { value, done } = await reader.read();
      if (done) {
        break;
      }
      out += new TextDecoder().decode(value);
      await delay(5);
    }
    await close();
    expect(out).toBe('xyz');
  });

  it('rejects arrayBuffer when aborted before first read', async () => {
    const { url, close } = await startChunkedServer([makeBytePayload(64 * 1024)], {
      contentLength: CHUNK_64K,
    });
    const controller = new AbortController();
    const res = await fetchPonyfill(url, { signal: controller.signal });
    res.body?.readable?.on('error', () => {});
    controller.abort();
    await close();
    await expect(res.arrayBuffer()).rejects.toBeDefined();
  });

  it('fails when collector is registered after piping (regression guard)', async () => {
    const stream = new PassThrough();
    const response = new PonyfillResponse(stream);
    const parts = [Buffer.from('first'), Buffer.from('second')];
    const src = new PassThrough();
    src.end(Buffer.concat(parts));
    src.pipe(stream);
    attachBufferedBodyOnEnd(stream, response);
    await delay(20);
    const fromBuffer = await response.arrayBuffer();
    const fromStream = Buffer.from(fromBuffer);
    // With wrong ordering, "first" is often missing; test documents desired behavior.
    expect(fromStream.toString()).toBe('firstsecond');
  });
});
