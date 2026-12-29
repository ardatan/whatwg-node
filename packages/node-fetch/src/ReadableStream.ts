import { Buffer } from 'node:buffer';
import { once } from 'node:events';
import { Readable, type Writable } from 'node:stream';
import { finished } from 'node:stream/promises';
import { fakeRejectPromise, handleMaybePromise, isPromise } from '@whatwg-node/promise-helpers';
import { fakePromise } from './utils.js';
import { PonyfillWritableStream } from './WritableStream.js';

class PonyfillReadableStreamController<T> implements ReadableStreamDefaultController<T> {
  private chunks: Buffer[] = [];
  private flushed = false;
  _closed = false;

  constructor(
    public desiredSize: number,
    private readable: Readable,
  ) {}

  enqueue(chunk: any) {
    const buf = typeof chunk === 'string' ? Buffer.from(chunk) : chunk;
    if (!this.flushed) {
      this.chunks.push(buf);
    } else {
      this.readable.push(buf);
    }
  }

  close() {
    if (this.chunks.length > 0) {
      this._flush();
    }
    this.readable.push(null);
    this._closed = true;
  }

  error(error: Error) {
    if (this.chunks.length > 0) {
      this._flush();
    }
    this.readable.destroy(error);
  }

  _flush() {
    this.flushed = true;
    if (this.chunks.length > 0) {
      const concatenated = this.chunks.length > 1 ? Buffer.concat(this.chunks) : this.chunks[0];
      this.readable.push(concatenated);
      this.chunks = [];
    }
  }
}

/** Collects what one `start` or `pull` enqueues and writes it to a destination once that call ends. */
class DirectStreamController<T> implements ReadableStreamDefaultController<T> {
  chunk: Uint8Array | undefined;
  extra: Uint8Array[] | undefined;
  collecting = false;

  constructor(
    readonly desiredSize: number,
    private readonly pump: DirectStreamPump<T>,
  ) {}

  enqueue(chunk: any) {
    const buf = typeof chunk === 'string' ? Buffer.from(chunk) : chunk;
    if (!this.collecting) {
      this.pump.writeNow(buf);
    } else if (this.chunk === undefined) {
      this.chunk = buf;
    } else {
      (this.extra ||= []).push(buf);
    }
  }

  close() {
    this.pump.close(this);
  }

  error(error: Error) {
    this.pump.fail(this, error);
  }

  take(): Uint8Array | undefined {
    const { chunk, extra } = this;
    if (chunk === undefined) {
      return undefined;
    }
    this.chunk = undefined;
    if (extra === undefined) {
      return chunk;
    }
    this.extra = undefined;
    return Buffer.concat([chunk, ...extra]);
  }
}

interface DirectSourceState<T> {
  /** Unset once something started reading the source. */
  source: UnderlyingSource<T> | undefined;
  pump: DirectStreamPump<T> | undefined;
  /** The source closed itself, so destroying `readable` must not cancel it. */
  closed: boolean;
}

/** Writes an underlying source straight to a destination, without a Node `Readable` in between. */
class DirectStreamPump<T> {
  private ended = false;
  private idle = false;
  private waitingForDrain = false;
  private readonly pullController: DirectStreamController<T>;
  private startController: DirectStreamController<T> | undefined;

  constructor(
    private readonly source: UnderlyingSource<T>,
    private readonly readable: Readable,
    private readonly destination: Writable,
    private readonly state: DirectSourceState<T>,
  ) {
    this.pullController = new DirectStreamController(readable.readableHighWaterMark, this);
  }

  private readonly onDestinationClose = () => {
    this.stop();
    this.readable.destroy();
  };

  private readonly onReadableError = (err: Error) => {
    this.stop();
    if (!this.destination.destroyed) {
      this.destination.destroy(err instanceof Error ? err : undefined);
    }
  };

  // Someone else cancelled or destroyed the stream
  private readonly onReadableClose = () => {
    if (!this.ended) {
      this.stop();
      this.destination.end();
    }
  };

  private readonly onDrain = () => {
    this.waitingForDrain = false;
    this.pump();
  };

  private readonly onStarted = () => {
    this.afterStart();
  };

  private readonly onPulled = () => {
    if (this.afterPull()) {
      this.pump();
    }
  };

  start() {
    this.destination.once('close', this.onDestinationClose);
    this.readable.once('error', this.onReadableError);
    this.readable.once('close', this.onReadableClose);
    if (this.source.start == null) {
      this.pump();
      return;
    }
    const controller = (this.startController = new DirectStreamController(
      this.pullController.desiredSize,
      this,
    ));
    controller.collecting = true;
    const started$ = this.source.start(controller);
    if (isPromise(started$)) {
      started$.then(this.onStarted);
      return;
    }
    this.afterStart();
  }

  private afterStart() {
    const controller = this.startController!;
    controller.collecting = false;
    if (this.ended) {
      return;
    }
    const chunk = controller.take();
    if (chunk !== undefined && !this.write(chunk)) {
      this.waitForDrain();
      return;
    }
    this.pump();
  }

  private pump() {
    const controller = this.pullController;
    while (!this.ended) {
      controller.collecting = true;
      const pulled$ = this.source.pull?.(controller);
      if (pulled$ != null && isPromise(pulled$)) {
        pulled$.then(this.onPulled);
        return;
      }
      if (!this.afterPull()) {
        return;
      }
    }
  }

  /** Returns whether the next pull can start right away. */
  private afterPull(): boolean {
    const controller = this.pullController;
    controller.collecting = false;
    if (this.ended) {
      return false;
    }
    const chunk = controller.take();
    if (chunk === undefined) {
      // Like a Node `Readable`, wait for the source to enqueue something later
      this.idle = true;
      return false;
    }
    if (!this.write(chunk)) {
      this.waitForDrain();
      return false;
    }
    return true;
  }

  private write(chunk: Uint8Array): boolean {
    return this.destination.write(chunk);
  }

  writeNow(chunk: Uint8Array) {
    if (this.ended) {
      return;
    }
    const canWriteMore = this.write(chunk);
    if (this.idle) {
      this.idle = false;
      if (canWriteMore) {
        this.pump();
      } else {
        this.waitForDrain();
      }
    }
  }

  private waitForDrain() {
    this.waitingForDrain = true;
    this.destination.once('drain', this.onDrain);
  }

  close(controller: DirectStreamController<T>) {
    if (this.ended) {
      return;
    }
    this.stop();
    this.state.closed = true;
    const other = controller === this.pullController ? this.startController : this.pullController;
    const pending = other?.take();
    if (pending !== undefined) {
      this.write(pending);
    }
    const chunk = controller.take();
    if (chunk !== undefined) {
      this.destination.end(chunk);
    } else {
      this.destination.end();
    }
    this.readable.destroy();
  }

  fail(controller: DirectStreamController<T>, error: Error) {
    if (this.ended) {
      return;
    }
    const chunk = controller.take();
    if (chunk !== undefined) {
      this.write(chunk);
    }
    this.stop();
    // `onReadableError` destroys the destination
    this.readable.destroy(error);
    if (error == null && !this.destination.destroyed) {
      this.destination.destroy();
    }
  }

  private stop() {
    this.ended = true;
    this.idle = false;
    this.destination.removeListener('close', this.onDestinationClose);
    if (this.waitingForDrain) {
      this.waitingForDrain = false;
      this.destination.removeListener('drain', this.onDrain);
    }
  }
}

function isNodeReadable(obj: any): obj is Readable {
  return obj?.read != null;
}

function isReadableStream(obj: any): obj is ReadableStream {
  return obj?.getReader != null;
}

/** In-flight cancel(reason); keyed by underlying Readable (not stored on it). */
const pendingCancelReasons = new WeakMap<Readable, { value: any }>();
const noop = () => {};

function isExpectedCancelError(err: unknown, reason: unknown) {
  const code = (err as NodeJS.ErrnoException | undefined)?.code;
  return (
    Object.is(err, reason) ||
    code === 'ERR_STREAM_PREMATURE_CLOSE' ||
    (err as Error | undefined)?.message === 'Premature close'
  );
}

export class PonyfillReadableStream<T> implements ReadableStream<T> {
  readable: Readable;
  constructor(
    underlyingSource?:
      UnderlyingSource<T> | Readable | ReadableStream<T> | PonyfillReadableStream<T>,
  ) {
    if (underlyingSource instanceof PonyfillReadableStream && underlyingSource.readable != null) {
      this.readable = underlyingSource.readable;
    } else if (isNodeReadable(underlyingSource)) {
      this.readable = underlyingSource as Readable;
    } else if (isReadableStream(underlyingSource)) {
      this.readable = Readable.fromWeb(underlyingSource as Parameters<typeof Readable.fromWeb>[0]);
    } else {
      let started = false;
      let ongoing = false;
      const state: DirectSourceState<T> = {
        source: (underlyingSource ?? {}) as UnderlyingSource<T>,
        pump: undefined,
        closed: false,
      };
      this._directSource = state;
      const handleStart = (desiredSize: number) => {
        if (!started) {
          const controller = new PonyfillReadableStreamController<T>(desiredSize, this.readable);
          started = true;
          return handleMaybePromise(
            () => underlyingSource?.start?.(controller),
            () => {
              controller._flush();
              if (controller._closed) {
                return false;
              }
              return true;
            },
          );
        }
        return true;
      };
      const readImpl = (desiredSize: number) => {
        state.source = undefined;
        return handleMaybePromise(
          () => handleStart(desiredSize),
          shouldContinue => {
            if (!shouldContinue) {
              return;
            }
            const controller = new PonyfillReadableStreamController<T>(desiredSize, this.readable);
            return handleMaybePromise(
              () => underlyingSource?.pull?.(controller),
              () => {
                controller._flush();
                ongoing = false;
              },
            );
          },
        );
      };
      this.readable = new Readable({
        read(desiredSize) {
          if (ongoing || state.pump !== undefined) {
            return;
          }
          ongoing = true;
          return readImpl(desiredSize);
        },
        destroy(err, callback) {
          if (state.closed) {
            callback(err ?? null);
            return;
          }
          // cancel() sets a pending marker and destroy()s without an error for this path.
          // A racing destroy(otherErr) must still surface as a real failure.
          const pending = pendingCancelReasons.get(this);
          const fromCancel = pending != null && err == null;
          const cancelReason = fromCancel ? pending.value : undefined;
          if (fromCancel) {
            pendingCancelReasons.delete(this);
          }

          if (underlyingSource?.cancel) {
            try {
              const res$ = underlyingSource.cancel(fromCancel ? cancelReason : err);
              if (res$?.then) {
                return res$.then(
                  () => {
                    // Preserve real destroy(err) after the cancel hook runs.
                    callback(fromCancel ? null : (err ?? null));
                  },
                  cancelErr => {
                    callback(cancelErr);
                  },
                );
              }
            } catch (cancelErr: any) {
              callback(cancelErr);
              return;
            }
            callback(fromCancel ? null : (err ?? null));
            return;
          }
          // Explicit cancel must not surface as a stream failure
          if (fromCancel) {
            callback(null);
            return;
          }
          // No cancel hook: propagate destroy(err) so piped destinations observe the failure (#3011)
          callback(err ?? null);
        },
      });
    }
  }

  private _directSource: DirectSourceState<T> | undefined;

  /**
   * Writes the source of this stream straight to `destination`, as piping `readable` would.
   * Returns false and does nothing when something already uses the stream.
   * @internal
   */
  _pipeSourceTo<TArg>(destination: Writable, beforeStart: (arg: TArg) => void, arg: TArg): boolean {
    const state = this._directSource;
    const source = state?.source;
    const readable = this.readable;
    if (
      state === undefined ||
      source === undefined ||
      this.locked ||
      readable.destroyed ||
      readable.readableFlowing !== null ||
      readable.readableLength > 0 ||
      readable.listenerCount('readable') > 0 ||
      readable.listenerCount('close') > 0 ||
      readable.listenerCount('error') > 0 ||
      readable.listenerCount('end') > 0
    ) {
      return false;
    }
    beforeStart(arg);
    const pump = new DirectStreamPump(source, readable, destination, state);
    state.source = undefined;
    state.pump = pump;
    pump.start();
    return true;
  }

  cancel(reason?: any): Promise<void> {
    if (this.readable.destroyed) {
      const errored = this.readable.errored;
      if (errored != null) {
        return fakeRejectPromise(errored);
      }
      return fakePromise();
    }
    pendingCancelReasons.set(this.readable, { value: reason });
    const readable = this.readable;
    readable.once('error', noop);
    // End the Node stream cleanly before destroy() so a pending reader.read() /
    // asyncIterator.next() settles as `{ done: true }` (WHATWG ReadableStream
    // cancel), instead of rejecting with ERR_STREAM_PREMATURE_CLOSE. The cancel
    // reason still goes to underlyingSource.cancel via the WeakMap + destroy path.
    if (!readable.readableEnded) {
      readable.push(null);
    }
    // Always destroy without an error: cancel intent is in the WeakMap for aware streams.
    // For wrapped streams, pipeThrough forwards cancel(reason) to the source explicitly.
    const whenDone = finished(readable).then(
      () => undefined,
      err => {
        // Swallow intentional cancel artifacts: destroy(reason) on wrapped streams, and
        // ERR_STREAM_PREMATURE_CLOSE from destroy() before the readable is drained.
        // Still propagate cancel-hook failures and racing destroy(err) failures.
        if (isExpectedCancelError(err, reason)) {
          return undefined;
        }
        throw err;
      },
    );
    readable.destroy();
    return whenDone.finally(() => {
      readable.off('error', noop);
      pendingCancelReasons.delete(readable);
    });
  }

  locked = false;

  getReader(options: { mode: 'byob' }): ReadableStreamBYOBReader;
  getReader(): ReadableStreamDefaultReader<T>;
  getReader(_options?: ReadableStreamGetReaderOptions): ReadableStreamReader<T> {
    const iterator = this.readable[Symbol.asyncIterator]();
    this.locked = true;
    const thisReadable = this.readable;
    return {
      read() {
        return iterator.next() as Promise<ReadableStreamReadResult<T>>;
      },
      releaseLock: () => {
        if (iterator.return) {
          const retResult$ = iterator.return();
          if (retResult$.then) {
            retResult$.then(() => {
              this.locked = false;
            });
            return;
          }
        }
        this.locked = false;
      },
      cancel: (reason?: any) => {
        this.locked = false;
        // Route through stream cancel so pipeThrough's cancel forwarding still runs.
        return this.cancel(reason);
      },
      get closed() {
        return Promise.race([
          once(thisReadable, 'end'),
          once(thisReadable, 'error').then(err => Promise.reject(err)),
        ]) as Promise<any>;
      },
    };
  }

  [Symbol.asyncIterator](options?: ReadableStreamIteratorOptions): ReadableStreamAsyncIterator<T> {
    const preventCancel = options?.preventCancel === true;
    // Node's default async iterator destroys on return; honor preventCancel via destroyOnReturn.
    const iterator = (
      typeof this.readable.iterator === 'function'
        ? this.readable.iterator({ destroyOnReturn: !preventCancel })
        : this.readable[Symbol.asyncIterator]()
    ) as AsyncIterator<any>;
    const iterable = {
      [Symbol.asyncIterator]() {
        return this;
      },
      [Symbol.asyncDispose]: async () => {
        await iterator.return?.();
        if (!preventCancel && !this.readable.destroyed) {
          this.readable.destroy();
        }
      },
      next: () => iterator.next(),
      return: () => {
        if (!preventCancel && !this.readable.destroyed) {
          this.readable.destroy();
        }
        return iterator.return?.() || fakePromise({ done: true, value: undefined });
      },
      throw: (err: Error) => {
        if (!this.readable.destroyed) {
          this.readable.destroy(err);
        }
        return iterator.throw?.(err) || fakePromise({ done: true, value: undefined });
      },
    };
    return iterable as unknown as ReadableStreamAsyncIterator<T>;
  }

  values(options?: ReadableStreamIteratorOptions): ReadableStreamAsyncIterator<T> {
    return this[Symbol.asyncIterator](options);
  }

  tee(): [ReadableStream<T>, ReadableStream<T>] {
    throw new Error('Not implemented');
  }

  private async pipeToWriter(writer: WritableStreamDefaultWriter<T>): Promise<void> {
    try {
      for await (const chunk of this) {
        await writer.write(chunk);
      }
      await writer.close();
    } catch (err) {
      try {
        await writer.abort(err);
      } catch {
        // Ignore abort failures; still surface the original write/close error.
      }
      throw err;
    }
  }

  pipeTo(destination: WritableStream<T>): Promise<void> {
    if (isPonyfillWritableStream(destination)) {
      // Prefer `.pipe()` over `stream/promises.pipeline`: the promise pipeline allocates an
      // AbortController and aborts it on teardown (DOMException + stack), which dominates
      // per-request cost for short pipeThrough TransformStreams (e.g. body-size limiting).
      // Still mirror pipeline's premature-close behavior: dest/src `close` without a normal
      // `finish` / end must reject so canceling a TransformStream readable cannot hang pipeTo.
      const src = this.readable;
      const dest = destination.writable;
      return new Promise<void>((resolve, reject) => {
        let settled = false;
        let completed = false;
        const settle = (err?: unknown) => {
          if (settled) {
            return;
          }
          settled = true;
          src.off('error', onError);
          dest.off('error', onError);
          dest.off('finish', onFinish);
          src.off('close', onSrcClose);
          dest.off('close', onDestClose);
          if (err != null) {
            reject(err);
          } else {
            resolve();
          }
        };
        const prematureCloseError = () => {
          const err = new Error('Premature close') as NodeJS.ErrnoException;
          err.code = 'ERR_STREAM_PREMATURE_CLOSE';
          return err;
        };
        const onError = (err: Error) => {
          if (!src.destroyed) {
            src.once('error', noop);
            src.destroy(err);
          }
          if (!dest.destroyed) {
            dest.once('error', noop);
            dest.destroy(err);
          }
          settle(err);
        };
        const onFinish = () => {
          completed = true;
          settle();
        };
        const onSrcClose = () => {
          if (!completed && !src.readableEnded) {
            onError(prematureCloseError());
          }
        };
        const onDestClose = () => {
          if (!completed && !dest.writableFinished) {
            onError(prematureCloseError());
          }
        };
        src.once('error', onError);
        dest.once('error', onError);
        dest.once('finish', onFinish);
        src.once('close', onSrcClose);
        dest.once('close', onDestClose);
        src.pipe(dest, { end: true });
      });
    }
    const writer = destination.getWriter();
    return this.pipeToWriter(writer);
  }

  pipeThrough<T2>({
    writable,
    readable,
  }: {
    writable: WritableStream<T>;
    readable: ReadableStream<T2>;
  }): ReadableStream<T2> {
    const pipePromise = this.pipeTo(writable);
    pipePromise.catch(err => {
      if (!this.readable.destroyed) {
        this.readable.once('error', noop);
        this.readable.destroy(err);
      }
    });
    if (isPonyfillReadableStream(readable)) {
      const onError = (err: Error) => {
        if (!this.readable.destroyed) {
          this.readable.once('error', noop);
          this.readable.destroy(err);
        }
      };
      const onEnd = () => {
        if (!this.readable.destroyed && !this.readable.readableEnded) {
          this.readable.push(null);
        }
      };
      readable.readable.once('error', onError);
      readable.readable.once('finish', onEnd);
      readable.readable.once('close', onEnd);
      // finally() re-settles like the original promise; must catch or it becomes unhandled.
      pipePromise
        .finally(() => {
          readable.readable.off('error', onError);
          readable.readable.off('finish', onEnd);
          readable.readable.off('close', onEnd);
        })
        .catch(() => {});

      // Forward cancel(reason) to the source first (sequential) so a racing pipe
      // destroy(err) cannot overwrite the cancel reason with ERR_STREAM_PREMATURE_CLOSE.
      const outCancel = readable.cancel.bind(readable);
      readable.cancel = async (reason?: any) => {
        await this.cancel(reason);
        try {
          await outCancel(reason);
        } catch (err) {
          if (!isExpectedCancelError(err, reason)) {
            throw err;
          }
        }
      };
    }
    return readable;
  }

  static [Symbol.hasInstance](instance: unknown): instance is PonyfillReadableStream<unknown> {
    return isReadableStream(instance);
  }

  static from<T>(iterable: AsyncIterable<T> | Iterable<T>): PonyfillReadableStream<T> {
    return new PonyfillReadableStream(Readable.from(iterable));
  }

  [Symbol.toStringTag] = 'ReadableStream';
}

function isPonyfillReadableStream(obj: any): obj is PonyfillReadableStream<any> {
  return obj?.readable != null;
}

function isPonyfillWritableStream(obj: any): obj is PonyfillWritableStream {
  return obj?.writable != null;
}
