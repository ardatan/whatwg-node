import { once } from 'node:events';
import { getDefaultHighWaterMark, Readable, Writable } from 'node:stream';
import { PonyfillCompressionFormat } from './CompressionStream';

function isHeadersInstance(obj: any): obj is Headers {
  return obj?.forEach != null;
}

export function getHeadersObj(headers: Headers): Record<string, string> {
  if (headers == null || !isHeadersInstance(headers)) {
    return headers as any;
  }
  // @ts-expect-error - `headersInit` is not a public property
  if (headers.headersInit && !headers._map && !isHeadersInstance(headers.headersInit)) {
    // @ts-expect-error - `headersInit` is not a public property
    return headers.headersInit;
  }
  return Object.fromEntries(headers.entries());
}

export function defaultHeadersSerializer(
  headers: Headers,
  onContentLength?: (value: string) => void,
): string[] {
  const headerArray: string[] = [];
  headers.forEach((value, key) => {
    if (onContentLength && key === 'content-length') {
      onContentLength(value);
    }
    headerArray.push(`${key}: ${value}`);
  });
  return headerArray;
}

export { fakePromise } from '@whatwg-node/promise-helpers';

export function isArrayBufferView(obj: any): obj is ArrayBufferView {
  return obj != null && obj.buffer != null && obj.byteLength != null && obj.byteOffset != null;
}

export function isNodeReadable(obj: any): obj is Readable {
  return obj != null && obj.pipe != null;
}

export function isIterable(value: any): value is Iterable<unknown> {
  return value?.[Symbol.iterator] != null;
}

export function shouldRedirect(status?: number): boolean {
  return status === 301 || status === 302 || status === 303 || status === 307 || status === 308;
}

export function pipeThrough({
  src,
  dest,
  signal,
  onError,
}: {
  src: Readable;
  dest: Writable;
  signal?: AbortSignal | undefined;
  onError?: ((e: Error) => void) | undefined;
}) {
  if (onError) {
    // listen for errors on the destination stream if necessary. if the readable
    // stream (src) emits an error, the writable destination (dest) will be
    // destroyed with that error (see below)
    dest.once('error', onError);
  }

  src.once('error', (e: Error) => {
    // if the readable stream (src) emits an error during pipe, the writable
    // destination (dest) is not closed automatically. that needs to be
    // done manually. the readable stream is closed when error is emitted,
    // so only the writable destination needs to be destroyed
    dest.destroy(e);
  });

  dest.once('close', () => {
    // if the writable destination (dest) is closed, the readable stream (src)
    // is not closed automatically. that needs to be done manually
    if (!src.destroyed) {
      src.destroy();
    }
  });

  if (signal) {
    destroyOnAbort(src, signal);
  }

  src.pipe(dest, { end: true /* already default */ });
}

/** Faster than `addAbortSignal(signal, src)` and `finished(src, cleanup)` of `node:stream`. */
export function destroyOnAbort(src: Readable, signal: AbortSignal) {
  const srcRef = new WeakRef(src);
  const signalRef = new WeakRef(signal);
  function cleanup() {
    signalRef.deref()?.removeEventListener('abort', onAbort);
    srcRef.deref()?.removeListener('end', cleanup);
    srcRef.deref()?.removeListener('error', cleanup);
    srcRef.deref()?.removeListener('close', cleanup);
  }
  function onAbort() {
    srcRef.deref()?.destroy(new AbortError());
    cleanup();
  }
  signal.addEventListener('abort', onAbort, { once: true });
  src.once('end', cleanup);
  src.once('error', cleanup);
  src.once('close', cleanup);
}

export function endStream(stream: { end: (...args: any[]) => void }) {
  // Avoid arguments adaptor trampoline https://v8.dev/blog/adaptor-frame
  return stream.end(null, null, null);
}

export function safeWrite<TWritable extends Writable>(
  chunk: Parameters<TWritable['write']>[0],
  stream: TWritable,
) {
  const result = stream.write(chunk);
  if (!result) {
    return once(stream, 'drain');
  }
}

// https://github.com/nodejs/node/blob/f692878dec6354c0a82241f224906981861bc840/lib/internal/errors.js#L961-L973
class AbortError extends Error {
  constructor(message = 'The operation was aborted', options = undefined) {
    super(message, options);
    this.name = 'AbortError';
  }
}

export const DEFAULT_ACCEPT_ENCODING = getSupportedFormats().join(', ');

export function getSupportedFormats(): PonyfillCompressionFormat[] {
  const baseFormats = ['gzip', 'deflate', 'br'] as PonyfillCompressionFormat[];
  if (!globalThis.process?.versions?.node?.startsWith('2')) {
    baseFormats.push('deflate-raw');
  }
  baseFormats.push('zstd');
  return baseFormats;
}

/**
 * Like piping into a `PassThrough`, but without the cost of its writable side and
 * transform. `src` starts to flow right away here too, so a small body that is never
 * read still releases its socket.
 */
export function forwardReadable(src: Readable, signal: AbortSignal | undefined): Readable {
  const dest = new Readable({
    // Each side of a `PassThrough` holds the default, which is lower on Windows and can be
    // changed by the process.
    highWaterMark: 2 * getDefaultHighWaterMark(false),
    read() {
      src.resume();
    },
    destroy(err, callback) {
      if (!src.destroyed) {
        src.destroy();
      }
      callback(err);
    },
  });
  src.on('data', (chunk: Buffer) => {
    if (!dest.push(chunk)) {
      src.pause();
    }
  });
  src.once('end', () => dest.push(null));
  src.once('error', err => dest.destroy(err));
  if (signal) {
    destroyOnAbort(src, signal);
  }
  return dest;
}

function deferBodyReadUntilConsumer(body: Readable, start: () => void, backgroundDrain?: boolean) {
  if (backgroundDrain) {
    setImmediate(start);
  }

  const onNewListener = (event: string | symbol) => {
    if (event === 'data' || event === 'readable' || event === 'pipe') {
      start();
      body.off('newListener', onNewListener);
    }
  };
  body.on('newListener', onNewListener);

  if (typeof body.iterator === 'function') {
    const underlyingIterator = body.iterator.bind(body);
    body.iterator = (...args: Parameters<typeof body.iterator>) => {
      start();
      return underlyingIterator(...args);
    };
  }

  const underlyingAsyncIterator = body[Symbol.asyncIterator]?.bind(body);
  if (underlyingAsyncIterator) {
    body[Symbol.asyncIterator] = () => {
      start();
      return underlyingAsyncIterator();
    };
  }
}

function wireForwardReadable(src: Readable, dest: Readable) {
  src.on('data', (chunk: Buffer) => {
    if (!dest.push(chunk)) {
      src.pause();
    }
  });
  src.once('end', () => dest.push(null));
  src.once('error', err => dest.destroy(err));
}

/**
 * Like {@link forwardReadable}, but defers wiring `src` until something reads the body.
 * Abort still applies immediately on `src`.
 */
export function lazyForwardReadable(
  src: Readable,
  signal: AbortSignal | undefined,
  {
    backgroundDrain = false,
    onStart,
  }: {
    backgroundDrain?: boolean | undefined;
    onStart?: (() => void) | undefined;
  } = {},
): Readable {
  let wired = false;
  const start = () => {
    if (wired) {
      return;
    }
    wired = true;
    onStart?.();
    wireForwardReadable(src, dest);
  };

  const dest = new Readable({
    highWaterMark: 2 * getDefaultHighWaterMark(false),
    read() {
      start();
      src.resume();
    },
    destroy(err, callback) {
      if (!src.destroyed) {
        src.destroy();
      }
      callback(err);
    },
  });

  if (signal) {
    destroyOnAbort(src, signal);
  }
  deferBodyReadUntilConsumer(dest, start, backgroundDrain);
  return dest;
}

/**
 * Like {@link pipeThrough}, but defers `src.pipe(dest)` until the response body
 * is actually read. Avoids eager decompress work when callers only need status/headers.
 */
export function lazyPipeThrough({
  src,
  dest,
  signal,
  onError,
  onStart,
  backgroundDrain = false,
}: {
  src: Readable;
  dest: Writable & Readable;
  signal?: AbortSignal | undefined;
  onError?: ((e: Error) => void) | undefined;
  onStart?: (() => void) | undefined;
  backgroundDrain?: boolean | undefined;
}) {
  let piped = false;
  const startPipe = () => {
    if (piped) {
      return;
    }
    piped = true;
    onStart?.();
    pipeThrough({ src, dest, onError });
  };

  if (signal) {
    destroyOnAbort(src, signal);
  }
  deferBodyReadUntilConsumer(dest, startPipe, backgroundDrain);
}
