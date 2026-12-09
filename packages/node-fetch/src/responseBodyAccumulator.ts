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
 * While the response body streams, collect chunks so `.json()` / `.buffer()` can
 * skip re-reading the PassThrough when the consumer only consumes after `end`.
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
    const body = response as PonyfillResponse & { bodyUsed?: boolean; _buffer?: Buffer };
    if (body.bodyUsed) {
      return;
    }
    body._buffer = chunks.length === 1 ? chunks[0] : Buffer.concat(chunks);
  });
}
