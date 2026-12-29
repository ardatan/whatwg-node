import { describe, expect, it } from '@jest/globals';
import { PonyfillBlob } from '../src/Blob.js';
import { PonyfillHeaders } from '../src/Headers.js';
import { PonyfillResponse } from '../src/Response.js';

const internals = (response: PonyfillResponse) =>
  response.headers as unknown as {
    headersInit?: Record<string, string>;
    ownsHeadersInit: boolean;
    _map?: Map<string, string>;
  };

describe('default headers of a Response', () => {
  it('keeps the default headers of a string body in a record', () => {
    const response = new PonyfillResponse('Hello, Wörld!');
    expect([...response.headers.entries()]).toEqual([
      ['content-length', '14'],
      ['content-type', 'text/plain;charset=UTF-8'],
    ]);
    expect(internals(response).headersInit).toEqual({
      'content-type': 'text/plain;charset=UTF-8',
      'content-length': '14',
    });
    expect(internals(response)._map).toBeUndefined();
    expect(response.contentType).toBe('text/plain;charset=UTF-8');
    expect(response.contentLength).toBe(14);
  });

  it('uses the type and size of a Blob', () => {
    const response = new PonyfillResponse(new PonyfillBlob(['abc'], { type: 'text/csv' }));
    expect(internals(response).headersInit).toEqual({
      'content-type': 'text/csv',
      'content-length': '3',
    });
  });

  it('applies when the init has no headers', () => {
    const response = new PonyfillResponse('abc', { status: 201 });
    expect(response.status).toBe(201);
    expect(response.statusText).toBe('Created');
    expect(internals(response).headersInit).toEqual({
      'content-type': 'text/plain;charset=UTF-8',
      'content-length': '3',
    });
  });

  it('writes later changes into its own record', () => {
    const response = new PonyfillResponse('abc');
    const record = internals(response).headersInit;
    response.headers.set('Content-Type', 'text/html');
    response.headers.set('x-test', '1');
    expect(internals(response).headersInit).toBe(record);
    expect(record).toEqual({
      'content-type': 'text/html',
      'content-length': '3',
      'x-test': '1',
    });
  });

  it('does not share changes with a copy of its headers', () => {
    const response = new PonyfillResponse('abc');
    const copy = new PonyfillHeaders(response.headers);
    copy.set('content-type', 'text/html');
    response.headers.set('x-test', '1');
    expect(response.headers.get('content-type')).toBe('text/plain;charset=UTF-8');
    expect(copy.get('content-type')).toBe('text/html');
    expect(copy.get('x-test')).toBeNull();
  });

  it('gives each response its own headers', () => {
    const first = new PonyfillResponse('a');
    const second = new PonyfillResponse('abc');
    first.headers.set('content-type', 'text/html');
    expect(second.headers.get('content-type')).toBe('text/plain;charset=UTF-8');
    expect(second.headers.get('content-length')).toBe('3');
  });

  it('supports appending and deleting', () => {
    const response = new PonyfillResponse('abc');
    response.headers.append('x-test', '1');
    response.headers.append('x-test', '2');
    response.headers.delete('content-length');
    expect([...response.headers.entries()]).toEqual([
      ['content-type', 'text/plain;charset=UTF-8'],
      ['x-test', '1, 2'],
    ]);
  });

  it('keeps the given headers', () => {
    const response = new PonyfillResponse('abc', { headers: { 'Content-Type': 'text/html' } });
    expect(response.headers.get('content-type')).toBe('text/html');
    expect(response.headers.get('content-length')).toBe('3');
    expect(response.contentType).toBe('text/html');
  });

  it('sets only the headers a body has', () => {
    expect([...new PonyfillResponse(new Uint8Array([1, 2])).headers.entries()]).toEqual([
      ['content-length', '2'],
    ]);
    expect([...new PonyfillResponse(null).headers.entries()]).toEqual([]);
  });
});
