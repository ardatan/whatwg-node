import { Buffer } from 'node:buffer';
import { setTimeout } from 'node:timers/promises';
import { describe, expect, it } from '@jest/globals';
import { createDeferredPromise } from '@whatwg-node/promise-helpers';
import { PonyfillReadableStream } from '../src/ReadableStream.js';
import { PonyfillTextEncoderStream } from '../src/TextEncoderDecoderStream.js';
import { PonyfillTransformStream } from '../src/TransformStream.js';

describe('ReadableStream', () => {
  it('pull queueing', async () => {
    let cnt = 0;
    const readableStream = new PonyfillReadableStream({
      async pull(controller) {
        controller.enqueue(
          Buffer.from(
            JSON.stringify({
              cnt,
            }),
          ),
        );
        cnt++;
        if (cnt > 3) {
          controller.close();
        }
        await setTimeout(300);
      },
    });
    const reader = readableStream.getReader();
    let chunksStr = '';
    while (true) {
      const { value, done } = await reader.read();
      if (done) {
        break;
      }
      chunksStr += (value as Buffer).toString('utf-8');
    }
    expect(chunksStr).toBe(`{"cnt":0}{"cnt":1}{"cnt":2}{"cnt":3}`);
  });
  it('should send data from start and push lazily', async () => {
    let startController: ReadableStreamController<Uint8Array<ArrayBuffer>> | undefined;
    const pulls: { enqueueAndFinish(chunk: string): void }[] = [];
    const rs = new PonyfillReadableStream<Uint8Array<ArrayBuffer>>({
      start(controller) {
        startController = controller;
      },
      pull(controller) {
        const { promise, resolve } = createDeferredPromise();
        pulls.push({
          enqueueAndFinish(chunk) {
            controller.enqueue(Buffer.from(chunk));
            resolve();
          },
        });
        return promise;
      },
    });
    const reader = rs.getReader();
    /** Wait for a chunk first, then produce it, so each chunk is read on its own. */
    async function readWhile(produce: () => void) {
      const result$ = reader.read();
      produce();
      const { value } = await result$;
      return Buffer.from(value!).toString('utf-8');
    }

    for (let pullCount = 0; pullCount < 4; pullCount++) {
      for (let i = 0; i < 3; i++) {
        const chunk = `pull ${pullCount} is running, chunk ${i} from start`;
        expect(await readWhile(() => startController!.enqueue(Buffer.from(chunk)))).toBe(chunk);
        // Reading does not start another pull while one is running
        expect(pulls).toHaveLength(pullCount + 1);
      }
      const chunk = `chunk from pull ${pullCount}`;
      expect(await readWhile(() => pulls[pullCount]!.enqueueAndFinish(chunk))).toBe(chunk);
    }
    await reader.cancel();
  });
  it('should send data from start without pull lazily', async () => {
    let interval: any;
    const rs = new PonyfillReadableStream({
      start(controller) {
        let startCount = 0;
        interval = setInterval(() => {
          controller.enqueue(Buffer.from(`startCount: ${startCount++}`));
        }, 300);
      },
      cancel() {
        clearInterval(interval);
      },
    });
    const reader = rs.getReader();
    const chunks = [];
    while (true) {
      const { value } = await reader.read();
      const valueStr = Buffer.from(value as Buffer).toString('utf-8');
      chunks.push(valueStr);
      if (valueStr === 'startCount: 5') {
        await reader.cancel();
        break;
      }
    }
    expect(chunks).toEqual([
      'startCount: 0',
      'startCount: 1',
      'startCount: 2',
      'startCount: 3',
      'startCount: 4',
      'startCount: 5',
    ]);
  });

  it('values({ preventCancel: true }) does not destroy the stream on break', async () => {
    const makeStream = () => {
      let i = 0;
      return new PonyfillReadableStream({
        async pull(controller) {
          await Promise.resolve();
          if (i < 3) {
            controller.enqueue(Buffer.from(String(i++)));
          } else {
            controller.close();
          }
        },
      });
    };

    const keptOpen = makeStream();
    const keptIterator = keptOpen.values({ preventCancel: true });
    await keptIterator.next();
    await keptIterator.return?.();
    expect(keptOpen.readable.destroyed).toBe(false);

    const rest: string[] = [];
    for await (const chunk of keptOpen.values()) {
      rest.push(Buffer.from(chunk as Buffer).toString('utf-8'));
    }
    expect(rest.length).toBeGreaterThan(0);

    const cancelled = makeStream();
    const cancelledIterator = cancelled.values();
    await cancelledIterator.next();
    await cancelledIterator.return?.();
    expect(cancelled.readable.destroyed).toBe(true);
  });

  it('pipeTo rejects when the destination write fails', async () => {
    const rs = new PonyfillReadableStream({
      start(controller) {
        controller.enqueue(Buffer.from('hi'));
        controller.close();
      },
    });
    const ws = new WritableStream({
      write() {
        throw new Error('write failed');
      },
    });

    await expect(rs.pipeTo(ws)).rejects.toThrow('write failed');
  });

  it('cancel(reason) resolves without treating the reason as a stream failure', async () => {
    let cancelledWith: unknown;
    const rs = new PonyfillReadableStream({
      start(controller) {
        controller.enqueue(Buffer.from('x'));
      },
      cancel(reason) {
        cancelledWith = reason;
      },
    });

    await expect(rs.cancel(new Error('stop'))).resolves.toBeUndefined();
    expect(cancelledWith).toBeInstanceOf(Error);
    expect((cancelledWith as Error).message).toBe('stop');
  });

  it('reader.cancel(reason) fulfills a pending read() as done (WHATWG)', async () => {
    let cancelledWith: unknown;
    const rs = new PonyfillReadableStream({
      start() {
        // hang until cancel
      },
      cancel(reason) {
        cancelledWith = reason;
      },
    });
    const reader = rs.getReader();
    const pendingRead = reader.read();
    const reason = new Error('Oops!');
    queueMicrotask(() => {
      reader.cancel(reason).catch(() => undefined);
    });
    await expect(pendingRead).resolves.toEqual({ done: true, value: undefined });
    expect(cancelledWith).toBe(reason);
  });

  it('stream.cancel(reason) fulfills a pending read() as done, not Premature close', async () => {
    let cancelledWith: unknown;
    const rs = new PonyfillReadableStream({
      start() {},
      cancel(reason) {
        cancelledWith = reason;
      },
    });
    const reader = rs.getReader();
    const pendingRead = reader.read();
    const reason = new Error('Oops!');
    queueMicrotask(() => {
      rs.cancel(reason).catch(() => undefined);
    });
    await expect(pendingRead).resolves.toEqual({ done: true, value: undefined });
    expect(cancelledWith).toBe(reason);
  });

  it('cancel(reason) resolves when there is no cancel hook', async () => {
    const rs = new PonyfillReadableStream({
      start(controller) {
        controller.enqueue(Buffer.from('x'));
      },
    });

    await expect(rs.cancel(new Error('stop'))).resolves.toBeUndefined();
  });

  it('destroy(err) is not swallowed when it races with cancel()', async () => {
    const rs = new PonyfillReadableStream({
      start(controller) {
        controller.enqueue(Buffer.from('x'));
      },
    });

    // Prevent Node from converting an unhandled 'error' into a thrown exception.
    rs.readable.on('error', () => {});
    const origDestroy = rs.readable.destroy.bind(rs.readable);
    // After cancel marks intent, force destroy(err) so a real failure races the cancel path.
    rs.readable.destroy = ((err?: Error | null) => {
      if (err == null) {
        return origDestroy(new Error('boom'));
      }
      return origDestroy(err);
    }) as typeof rs.readable.destroy;

    await expect(rs.cancel(new Error('stop'))).rejects.toMatchObject({ message: 'boom' });
    expect(rs.readable.errored).toMatchObject({ message: 'boom' });
  });

  it('destroy(err) is preserved when cancel hook fulfills during the race', async () => {
    const rs = new PonyfillReadableStream({
      start(controller) {
        controller.enqueue(Buffer.from('x'));
      },
      cancel() {
        return Promise.resolve();
      },
    });

    rs.readable.on('error', () => {});
    const origDestroy = rs.readable.destroy.bind(rs.readable);
    rs.readable.destroy = ((err?: Error | null) => {
      if (err == null) {
        return origDestroy(new Error('boom'));
      }
      return origDestroy(err);
    }) as typeof rs.readable.destroy;

    await expect(rs.cancel(new Error('stop'))).rejects.toMatchObject({ message: 'boom' });
    expect(rs.readable.errored).toMatchObject({ message: 'boom' });
  });

  it('cancel() rejects with the stored error when the stream is already errored', async () => {
    const rs = new PonyfillReadableStream({
      start(controller) {
        controller.enqueue(Buffer.from('x'));
      },
    });
    rs.readable.on('error', () => {});
    rs.readable.destroy(new Error('already failed'));
    try {
      await rs.cancel(new Error('stop'));
      throw new Error('expected cancel to reject');
    } catch (err) {
      expect(err).toMatchObject({ message: 'already failed' });
    }
  });

  it('cancel() rejects when underlyingSource.cancel fails', async () => {
    const rs = new PonyfillReadableStream({
      start(controller) {
        controller.enqueue(Buffer.from('x'));
      },
      cancel() {
        return Promise.reject(new Error('cancel hook failed'));
      },
    });
    rs.readable.on('error', () => {});
    await expect(rs.cancel(new Error('stop'))).rejects.toMatchObject({
      message: 'cancel hook failed',
    });
  });

  it('pipeTo rejects when a piped TransformStream readable is canceled', async () => {
    const rs = new PonyfillReadableStream({
      start(controller) {
        controller.enqueue(Buffer.from('x'));
      },
    });
    const ts = new PonyfillTransformStream({
      transform(chunk, controller) {
        controller.enqueue(chunk);
      },
    });
    const pipePromise = rs.pipeTo(ts.writable);
    // Ignore unhandled rejection if cancel races ahead of the assertion.
    pipePromise.catch(() => {});
    await ts.readable.cancel(new Error('stop'));
    await expect(pipePromise).rejects.toMatchObject({
      code: 'ERR_STREAM_PREMATURE_CLOSE',
    });
  });

  it('getReader().cancel(reason) reaches underlyingSource.cancel via pipeThrough', async () => {
    let cancelledWith: unknown;
    const source = new PonyfillReadableStream({
      start() {},
      cancel(reason) {
        cancelledWith = reason;
      },
    });
    const expectedError = new Error('reader cancel');
    const piped = source.pipeThrough(new PonyfillTextEncoderStream());
    await piped.getReader().cancel(expectedError);
    expect(cancelledWith).toBe(expectedError);
  });

  it('pipeThrough cancel preserves downstream cancel failures', async () => {
    const source = new PonyfillReadableStream({
      start() {},
    });
    const downstreamError = new Error('downstream cancel failed');
    const piped = source.pipeThrough({
      writable: new WritableStream(),
      readable: new PonyfillReadableStream({
        cancel() {
          return Promise.reject(downstreamError);
        },
      }),
    });

    await expect(piped.cancel(new Error('reader cancel'))).rejects.toBe(downstreamError);
  });
});
