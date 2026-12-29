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

  src.once('error', (e: Error & { code?: string }) => {
    // if the readable stream (src) emits an error during pipe, the writable
    // destination (dest) is not closed automatically. that needs to be
    // done manually. the readable stream is closed when error is emitted,
    // so only the writable destination needs to be destroyed
    dest.destroy(signal?.aborted ? signal.reason || e : createTerminatedError(e));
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

/** The same error as the native `fetch` of Node for a body that ends too early. */
export function createTerminatedError(cause: Error & { code?: string }) {
  const error = new TypeError('terminated', { cause });
  // The native error has no code, but callers may already check for `ECONNRESET`.
  return cause.code ? Object.assign(error, { code: cause.code }) : error;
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
  src.once('error', (err: Error & { code?: string }) => {
    // The same errors as in `pipeThrough`
    dest.destroy(signal?.aborted ? signal.reason || err : createTerminatedError(err));
  });
  if (signal) {
    destroyOnAbort(src, signal);
  }
  return dest;
}
