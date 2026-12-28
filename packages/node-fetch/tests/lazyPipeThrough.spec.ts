import { PassThrough, Readable } from 'node:stream';
import { describe, expect, it } from '@jest/globals';
import { lazyForwardReadable, lazyPipeThrough } from '../src/utils.js';

describe('lazyPipeThrough', () => {
  it('does not pipe until the body consumer attaches', async () => {
    const src = Readable.from(['a', 'b', 'c']);
    const dest = new PassThrough();
    let piped = false;
    src.pipe = ((...args: Parameters<Readable['pipe']>) => {
      piped = true;
      return Readable.prototype.pipe.apply(src, args);
    }) as typeof src.pipe;

    lazyPipeThrough({ src, dest });

    await new Promise(resolve => setImmediate(resolve));
    expect(piped).toBe(false);

    const reader = dest.iterator();
    const first = await reader.next();
    expect(piped).toBe(true);
    expect(first.done).toBe(false);
    expect(first.value?.toString()).toContain('a');
    await reader.return?.();
  });

  it('can start piping on the next event-loop turn for background drain', async () => {
    const src = new PassThrough();
    const dest = new PassThrough();
    let piped = false;
    src.pipe = ((...args: Parameters<PassThrough['pipe']>) => {
      piped = true;
      return PassThrough.prototype.pipe.apply(src, args);
    }) as typeof src.pipe;
    lazyPipeThrough({ src, dest, backgroundDrain: true });
    expect(piped).toBe(false);
    await new Promise(resolve => setImmediate(resolve));
    expect(piped).toBe(true);
  });

  it('aborts the source before piping when the signal is already aborted', async () => {
    const src = new PassThrough();
    const dest = new PassThrough();
    const controller = new AbortController();
    const errors: Error[] = [];
    src.on('error', err => errors.push(err));

    lazyPipeThrough({ src, dest, signal: controller.signal });
    controller.abort();

    await new Promise(resolve => setImmediate(resolve));
    expect(src.destroyed).toBe(true);
    expect(errors[0]?.name).toBe('AbortError');
  });
});

describe('lazyForwardReadable', () => {
  it('forwards the entire body when read to completion', async () => {
    const payload = Buffer.alloc(1024 * 1024, 0x61);
    const src = Readable.from([payload]);
    const body = lazyForwardReadable(src, undefined);
    const chunks: Buffer[] = [];
    for await (const chunk of body) {
      chunks.push(chunk as Buffer);
    }
    expect(Buffer.concat(chunks).equals(payload)).toBe(true);
  });

  it('does not attach to the source until the body is read', async () => {
    const src = Readable.from(['a', 'b', 'c']);
    let dataListener = false;
    src.on('newListener', event => {
      if (event === 'data') {
        dataListener = true;
      }
    });

    const body = lazyForwardReadable(src, undefined);

    await new Promise(resolve => setImmediate(resolve));
    expect(dataListener).toBe(false);

    const reader = body.iterator();
    const first = await reader.next();
    expect(dataListener).toBe(true);
    expect(first.value?.toString()).toContain('a');
    await reader.return?.();
  });
});