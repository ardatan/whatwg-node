import { Buffer } from 'node:buffer';
import { Readable } from 'node:stream';
import { describe, expect, it } from '@jest/globals';
import { PonyfillBlob } from '../src/Blob.js';
import { PonyfillBody } from '../src/Body.js';
import { PonyfillFormData } from '../src/FormData.js';
import { PonyfillHeaders } from '../src/Headers.js';
import { PonyfillReadableStream } from '../src/ReadableStream.js';
import { PonyfillResponse } from '../src/Response.js';

async function readStream(body: PonyfillBody) {
  const chunks: Buffer[] = [];
  for await (const chunk of body.body!) {
    chunks.push(Buffer.from(chunk));
  }
  return Buffer.concat(chunks).toString();
}

describe('Body setup', () => {
  const cases: [string, () => any, string | undefined, string | null, number | null][] = [
    ['string', () => 'hé', 'String', 'text/plain;charset=UTF-8', 3],
    ['Buffer', () => Buffer.from('hé'), 'Buffer', null, 3],
    ['Uint8Array', () => new Uint8Array(Buffer.from('hé')), 'Buffer', null, 3],
    ['ArrayBuffer', () => new Uint8Array(Buffer.from('hé')).buffer, 'Buffer', null, 3],
    ['Readable', () => Readable.from([Buffer.from('hé')]), 'Readable', null, null],
    [
      'ReadableStream',
      () => new PonyfillReadableStream(Readable.from([Buffer.from('hé')])),
      'ReadableStream',
      null,
      null,
    ],
    ['Blob', () => new PonyfillBlob(['hé'], { type: 'text/x' }), 'Blob', 'text/x', 3],
  ];

  for (const [name, create, type, contentType, contentLength] of cases) {
    it(`describes a ${name} body`, async () => {
      const body = new PonyfillBody(create());
      expect(body['bodyType']).toBe(type);
      expect(body.contentType).toBe(contentType);
      expect(body.contentLength).toBe(contentLength);
      expect(await readStream(body)).toBe('hé');
    });
  }

  it('has no stream without a body', () => {
    const body = new PonyfillBody(null);
    expect(body['bodyType']).toBeUndefined();
    expect(body.contentType).toBeNull();
    expect(body.contentLength).toBeNull();
    expect(body.body).toBeNull();
  });

  it('keeps the offset of a view', async () => {
    const view = new Uint8Array(Buffer.from('xhéy')).subarray(1, 4);
    expect(await readStream(new PonyfillBody(view))).toBe('hé');
  });

  it('treats a Readable that looks like a Blob as a Blob', () => {
    const readable = Object.assign(Readable.from([]), {
      stream: () => new PonyfillReadableStream(Readable.from([])),
      type: 'text/x',
      size: 0,
    });
    const body = new PonyfillBody(readable);
    expect(body['bodyType']).toBe('Blob');
    expect(body.contentType).toBe('text/x');
  });

  it('treats a Readable that looks like a view as a buffer', () => {
    const bytes = Buffer.from('abc');
    const readable = Object.assign(Readable.from([]), {
      buffer: bytes.buffer,
      byteLength: bytes.byteLength,
      byteOffset: bytes.byteOffset,
    });
    expect(new PonyfillBody(readable)['bodyType']).toBe('Buffer');
  });

  it('describes form and iterable bodies', async () => {
    const params = new PonyfillBody(new URLSearchParams({ a: '1' }));
    expect(params.contentType).toBe('application/x-www-form-urlencoded;charset=UTF-8');
    expect(await readStream(params)).toBe('a=1');

    const form = new PonyfillFormData();
    form.set('a', '1');
    const formBody = new PonyfillBody(form);
    expect(formBody['bodyType']).toBe('FormData');
    expect(formBody.contentType).toMatch(/^multipart\/form-data; boundary=/);

    async function* chunks() {
      yield Buffer.from('abc');
    }
    const iterable = new PonyfillBody(chunks());
    expect(iterable['bodyType']).toBe('AsyncIterable');
    expect(await iterable.text()).toBe('abc');
  });

  it('rejects an unknown body type', () => {
    expect(() => new PonyfillBody({} as any)).toThrow('Unknown body type');
  });

  it('reads form data without options', async () => {
    const form = new PonyfillFormData();
    form.set('a', '1');
    const response = new PonyfillResponse(form);
    const parsed = await new PonyfillResponse(await response.arrayBuffer(), {
      headers: { 'content-type': response.headers.get('content-type')! },
    }).formData();
    expect(parsed.get('a')).toBe('1');
  });
});

describe('Headers lookup in a record', () => {
  it('finds names in another case and reports missing ones', () => {
    const headers = new PonyfillHeaders({ 'X-One': '1', 'x-two': '2' });
    expect(headers.get('x-two')).toBe('2');
    expect(headers.get('x-one')).toBe('1');
    expect(headers.get('X-ONE')).toBe('1');
    expect(headers.get('x-three')).toBeNull();
    expect(headers.has('x-three')).toBe(false);
  });

  it('sees a name added to an empty record after a lookup', () => {
    const record: Record<string, string> = {};
    const headers = new PonyfillHeaders(record);
    expect(headers.get('x-one')).toBeNull();
    record['X-One'] = '1';
    expect(headers.get('x-one')).toBe('1');
  });
});

describe('Response.json', () => {
  it('sets the JSON headers and the default status', async () => {
    const response = PonyfillResponse.json({ a: 'é' });
    expect(response.status).toBe(200);
    expect(response.statusText).toBe('OK');
    expect(response.ok).toBe(true);
    expect(response.url).toBe('');
    expect(response.redirected).toBe(false);
    expect(response.type).toBe('default');
    expect(response.contentType).toBe('application/json; charset=utf-8');
    expect(response.contentLength).toBe(10);
    expect([...response.headers]).toEqual([
      ['content-length', '10'],
      ['content-type', 'application/json; charset=utf-8'],
    ]);
    expect(await response.json()).toEqual({ a: 'é' });
  });

  it('gives each response its own headers', () => {
    const first = PonyfillResponse.json({ a: 1 });
    const second = PonyfillResponse.json({ a: 22 });
    first.headers.set('content-type', 'text/plain');
    expect(second.headers.get('content-type')).toBe('application/json; charset=utf-8');
    expect(second.headers.get('content-length')).toBe('8');
  });

  it('keeps a copy of its headers separate', () => {
    const response = PonyfillResponse.json({ a: 1 });
    const copy = new PonyfillHeaders(response.headers);
    response.headers.set('content-type', 'text/plain');
    copy.set('content-length', '0');
    expect(copy.get('content-type')).toBe('application/json; charset=utf-8');
    expect(response.headers.get('content-length')).toBe('7');
    expect(response.headers.get('content-type')).toBe('text/plain');
  });

  it('keeps an empty init on the usual path', () => {
    const response = PonyfillResponse.json(null, {});
    expect(response.headers.get('content-type')).toBe('application/json; charset=utf-8');
    expect(response.headers.get('content-length')).toBe('4');
    expect(new PonyfillResponse('a', {}).headers.get('content-type')).toBe(
      'text/plain;charset=UTF-8',
    );
  });

  it('still rejects a value that has no JSON form', () => {
    expect(() => PonyfillResponse.json(undefined)).toThrow('must be of type string');
  });
});
