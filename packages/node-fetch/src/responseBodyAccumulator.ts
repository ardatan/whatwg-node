import { Transform } from 'node:stream';
import type { PonyfillResponse } from './Response.js';

export function isStreamingResponseContentType(
  contentType: string | string[] | undefined,
): boolean {
  const value = Array.isArray(contentType) ? contentType[0] : contentType;
  if (!value) {
    return false;
  }
  return value.includes('text/event-stream') || value.includes('multipart/');
}

/**
 * Tap the response body through a Transform so chunks are collected for `.json()` /
 * `.buffer()` without switching the body readable into flowing `'data'` mode (that would
 * drop bytes for `getReader()` / stream consumers).
 */
export function createBufferedBodyTransform(onFullBody: (buffer: Buffer) => void): Transform {
  const chunks: Buffer[] = [];
  return new Transform({
    transform(chunk: Buffer, _encoding, callback) {
      chunks.push(chunk);
      callback(null, chunk);
    },
    flush(callback) {
      if (chunks.length > 0) {
        const buffer = chunks.length === 1 ? chunks[0]! : Buffer.concat(chunks);
        onFullBody(buffer);
      }
      callback();
    },
  });
}

/**
 * @deprecated Use {@link createBufferedBodyTransform} in the pipe chain instead.
 * Listening with `'data'` misses early chunks if attached after pipe, and steals data from stream readers.
 */
export function attachBufferedBodyOnEnd(
  stream: NodeJS.ReadableStream,
  response: PonyfillResponse,
): void {
  const chunks: Buffer[] = [];
  stream.on('data', (chunk: Buffer) => {
    chunks.push(chunk);
  });
  stream.once('end', () => {
    if (chunks.length === 0) {
      return;
    }
    const buffer = chunks.length === 1 ? chunks[0] : Buffer.concat(chunks);
    response._applyTransportBuffer(buffer);
  });
}
