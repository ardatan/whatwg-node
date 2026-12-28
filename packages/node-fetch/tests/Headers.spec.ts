import { inspect } from 'node:util';
import { describe, expect, it } from '@jest/globals';
import { fetchPonyfill } from '../src/fetch.js';
import { PonyfillHeaders } from '../src/Headers.js';

describe('Headers', () => {
  const baseUrl = process.env.CI ? 'http://localhost:8888' : 'https://httpbin.org';
  it('be case-insensitive', () => {
    const headers = new PonyfillHeaders();
    headers.set('X-Header', 'foo');
    expect(headers.get('x-header')).toBe('foo');
    headers.append('x-HEADER', 'bar');
    expect(headers.get('X-HEADER')).toBe('foo, bar');
  });
  describe('performance optimizations', () => {
    it('should not create a map if the input is an object and only getter is used', () => {
      const headersInit = {
        'X-Header': 'foo',
      };
      const headers = new PonyfillHeaders(headersInit);
      headersInit['X-Header'] = 'bar';
      expect(headers.get('x-header')).toBe('bar');
    });
  });
  describe('does not write into the given init', () => {
    it('keeps a record unchanged', () => {
      const init: Record<string, string> = { 'X-Header': 'foo' };
      const headers = new PonyfillHeaders(init);
      headers.set('x-other', 'bar');
      expect(headers.get('x-other')).toBe('bar');
      expect(headers.get('x-header')).toBe('foo');
      expect(init).toEqual({ 'X-Header': 'foo' });
    });
    for (const [name, HeadersCtor] of [
      ['PonyfillHeaders', PonyfillHeaders],
      ['native Headers', globalThis.Headers],
    ] as const) {
      it(`keeps ${name} unchanged in both directions`, () => {
        const source = new HeadersCtor({ 'x-header': 'foo' });
        source.append('set-cookie', 'a=1');
        const copy = new PonyfillHeaders(source);
        copy.set('x-header', 'copy');
        copy.append('set-cookie', 'b=2');
        expect(source.get('x-header')).toBe('foo');
        expect(source.getSetCookie()).toEqual(['a=1']);
        source.set('x-header', 'source');
        expect(copy.get('x-header')).toBe('copy');
        expect(copy.getSetCookie()).toEqual(['a=1', 'b=2']);
      });
    }
    it('does not see later changes of a native Headers', () => {
      const source = new globalThis.Headers({ 'x-header': 'foo' });
      source.append('set-cookie', 'a=1');
      const copy = new PonyfillHeaders(source);
      source.set('x-header', 'changed');
      source.append('set-cookie', 'b=2');
      expect(copy.get('x-header')).toBe('foo');
      expect(copy.getSetCookie()).toEqual(['a=1']);
      expect([...copy]).toEqual([
        ['set-cookie', 'a=1'],
        ['x-header', 'foo'],
      ]);
    });
    it('separates two instances that share a map', () => {
      const source = new PonyfillHeaders();
      source.append('x-header', 'foo');
      source.append('x-other', 'bar');
      const first = new PonyfillHeaders(source);
      const second = new PonyfillHeaders(first);
      first.append('x-header', 'first');
      second.delete('x-other');
      source.set('x-header', 'source');
      expect([...source]).toEqual([
        ['x-header', 'source'],
        ['x-other', 'bar'],
      ]);
      expect([...first]).toEqual([
        ['x-header', 'foo, first'],
        ['x-other', 'bar'],
      ]);
      expect([...second]).toEqual([['x-header', 'foo']]);
    });
    it('separates two instances that share a record', () => {
      const source = new PonyfillHeaders({ 'x-header': 'foo' });
      source.set('x-header', 'owned');
      const copy = new PonyfillHeaders(source);
      source.set('x-header', 'source');
      copy.set('x-other', 'copy');
      expect(copy.get('x-header')).toBe('owned');
      expect(source.get('x-other')).toBeNull();
    });
  });
  it('replaces a name of a record in another case with set', () => {
    const init = { 'X-Header': 'old', 'x-HEADER': 'older', 'X-Other': 'kept' };
    const headers = new PonyfillHeaders(init);
    expect(headers.get('X-Header')).toBe('old');
    headers.set('X-Header', 'new');
    for (const name of ['X-Header', 'x-header', 'x-HEADER']) {
      expect(headers.get(name)).toBe('new');
    }
    expect([...headers]).toEqual([
      ['x-header', 'new'],
      ['x-other', 'kept'],
    ]);
    expect(init).toEqual({ 'X-Header': 'old', 'x-HEADER': 'older', 'X-Other': 'kept' });
  });
  it('keeps the null prototype of a copied record', () => {
    const init: Record<string, string> = Object.create(null);
    const headers = new PonyfillHeaders(init);
    headers.set('__proto__', 'value');
    expect(headers.get('__proto__')).toBe('value');
    expect(headers.has('constructor')).toBe(false);
    expect([...headers]).toEqual([['__proto__', 'value']]);
    const copy = new PonyfillHeaders(headers);
    copy.set('x-other', 'foo');
    expect(copy.get('__proto__')).toBe('value');
    expect(copy.has('constructor')).toBe(false);
    expect(Object.keys(init)).toEqual([]);
  });
  describe('has(set-cookie) before anything else is read', () => {
    const inits: Record<string, () => HeadersInit> = {
      record: () => ({ 'Set-Cookie': 'a=1' }),
      sequence: () => [['Set-Cookie', 'a=1']],
      PonyfillHeaders: () => new PonyfillHeaders({ 'set-cookie': 'a=1' }),
      'native Headers': () => new globalThis.Headers({ 'set-cookie': 'a=1' }),
    };
    for (const [name, createInit] of Object.entries(inits)) {
      it(`is true with ${name}`, () => {
        expect(new PonyfillHeaders(createInit() as Record<string, string>).has('set-cookie')).toBe(
          true,
        );
      });
    }
    it('is false without a cookie', () => {
      expect(new PonyfillHeaders().has('set-cookie')).toBe(false);
      expect(new PonyfillHeaders({ 'x-header': 'foo' }).has('set-cookie')).toBe(false);
    });
  });
  // TODO
  it.skip('should respect custom header serializer', async () => {
    const res = await fetchPonyfill(`${baseUrl}/headers`, {
      headersSerializer() {
        return ['X-Test: test', 'Accept: application/json'];
      },
    });
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body).toMatchObject({
      headers: {
        'X-Test': 'test',
        Accept: 'application/json',
      },
    });
  });
  it('should work with node.util.inspect', () => {
    const headers = new PonyfillHeaders();
    headers.set('X-Header', 'foo');
    expect(inspect(headers)).toBe("Headers { 'x-header': 'foo' }");
  });
  it('should iterate each set-cookie individually', () => {
    const headers = new PonyfillHeaders();
    headers.append('set-cookie', 'foo');
    headers.append('set-cookie', 'bar');
    const headerEntries: [string, string][] = [];
    headers.forEach((value, key) => {
      headerEntries.push([key, value]);
    });
    expect(headerEntries).toEqual([
      ['set-cookie', 'foo'],
      ['set-cookie', 'bar'],
    ]);
  });
  it('inspect correctly with null header values', () => {
    const headers = new PonyfillHeaders();
    headers.set('X-Header', null!);
    expect(inspect(headers)).toBe("Headers { 'x-header': null }");
  });
  describe('Set-Cookie', () => {
    it('handles values in the given map for get method', () => {
      const headers = new PonyfillHeaders([
        ['set-cookie', 'a=b'],
        ['set-cookie', 'c=d'],
      ]);
      expect(headers.get('Set-Cookie')).toBe('a=b, c=d');
    });
    it('handles values in the given map for getSetCookie method', () => {
      const headers = new PonyfillHeaders([
        ['set-cookie', 'a=b'],
        ['set-cookie', 'c=d'],
      ]);
      expect(headers.getSetCookie()).toEqual(['a=b', 'c=d']);
    });
  });
  describe('sequence with a repeated name', () => {
    const init = (): [string, string][] => [
      ['Link', '<a>'],
      ['link', '<b>'],
      ['x-single', 'c'],
    ];
    it('keeps every value when another header is changed', () => {
      const appended = new PonyfillHeaders(init());
      appended.append('x-other', 'd');
      expect(appended.get('link')).toBe('<a>, <b>');
      const deleted = new PonyfillHeaders(init());
      deleted.delete('x-single');
      expect(deleted.get('link')).toBe('<a>, <b>');
    });
    it('replaces every value on set', () => {
      const headers = new PonyfillHeaders(init());
      headers.set('LINK', '<c>');
      expect(headers.get('link')).toBe('<c>');
      expect([...headers]).toEqual([
        ['link', '<c>'],
        ['x-single', 'c'],
      ]);
    });
    it('iterates the combined values', () => {
      const headers = new PonyfillHeaders([
        ...init(),
        ['set-cookie', 'a=b'],
        ['Set-Cookie', 'c=d'],
      ]);
      const expected = [
        ['link', '<a>, <b>'],
        ['set-cookie', 'a=b'],
        ['set-cookie', 'c=d'],
        ['x-single', 'c'],
      ];
      expect([...headers.entries()]).toEqual(expected);
      expect([...headers.keys()]).toEqual(['link', 'set-cookie', 'set-cookie', 'x-single']);
      expect([...headers.values()]).toEqual(['<a>, <b>', 'a=b', 'c=d', 'c']);
      const forEachEntries: [string, string][] = [];
      headers.forEach((value, key) => {
        forEachEntries.push([key, value]);
      });
      expect(forEachEntries).toEqual(expected);
    });
    it('keeps empty values when combining and after iteration', () => {
      const combined = new PonyfillHeaders([
        ['link', ''],
        ['link', '<b>'],
      ]);
      expect(combined.get('link')).toBe(', <b>');
      expect([...combined]).toEqual([['link', ', <b>']]);
      expect(combined.get('link')).toBe(', <b>');

      const empty = new PonyfillHeaders([['x-empty', '']]);
      expect(empty.get('x-empty')).toBe('');
      expect(empty.has('x-empty')).toBe(true);
      expect([...empty]).toEqual([['x-empty', '']]);
      expect(empty.get('x-empty')).toBe('');
      expect(empty.has('x-empty')).toBe(true);
    });
    it('iterates combined values in sorted order', () => {
      const headers = new PonyfillHeaders([
        ['2', 'a'],
        ['1', 'b'],
        ['2', 'b'],
      ]);
      expect([...headers]).toEqual([
        ['1', 'b'],
        ['2', 'a, b'],
      ]);
    });
    it('iterates object-backed headers with appended cookies and case collisions', () => {
      const headers = new PonyfillHeaders({
        'X-Test': 'a',
        'x-test': 'b',
        z: '1',
      } as Record<string, string>);
      headers.append('set-cookie', 'a=1');
      headers.append('set-cookie', 'b=2');
      expect([...headers]).toEqual([
        ['set-cookie', 'a=1'],
        ['set-cookie', 'b=2'],
        ['x-test', 'a, b'],
        ['z', '1'],
      ]);
    });
    it('skips headers deleted during forEach', () => {
      const headers = new PonyfillHeaders([
        ['a', '1'],
        ['b', '2'],
        ['c', '3'],
      ]);
      const seen: string[] = [];
      headers.forEach((_value, key) => {
        seen.push(key);
        if (key === 'a') {
          headers.delete('c');
        }
      });
      expect(seen).toEqual(['a', 'b']);

      const fromObject = new PonyfillHeaders({ a: '1', b: '2', c: '3' });
      const seenFromObject: string[] = [];
      fromObject.forEach((_value, key) => {
        seenFromObject.push(key);
        if (key === 'a') {
          fromObject.delete('c');
        }
      });
      expect(seenFromObject).toEqual(['a', 'b']);
    });
    it('replaces and deletes object-initializer set-cookie values', () => {
      const replaced = new PonyfillHeaders({ 'set-cookie': 'a=1', x: '1' });
      replaced.set('set-cookie', 'b=2');
      expect(replaced.getSetCookie()).toEqual(['b=2']);
      expect([...replaced]).toEqual([
        ['set-cookie', 'b=2'],
        ['x', '1'],
      ]);

      const deleted = new PonyfillHeaders({ 'set-cookie': 'a=1', x: '1' });
      deleted.delete('set-cookie');
      expect(deleted.getSetCookie()).toEqual([]);
      expect([...deleted]).toEqual([['x', '1']]);
    });
    it('keeps set-cookie mutations after a later map build', () => {
      const replaced = new PonyfillHeaders([
        ['set-cookie', 'a=1'],
        ['set-cookie', 'b=2'],
        ['x', '1'],
      ]);
      replaced.set('set-cookie', 'c=3');
      expect(replaced.getSetCookie()).toEqual(['c=3']);
      expect([...replaced.entries()]).toEqual([
        ['set-cookie', 'c=3'],
        ['x', '1'],
      ]);

      const deleted = new PonyfillHeaders([
        ['set-cookie', 'a=1'],
        ['set-cookie', 'b=2'],
      ]);
      deleted.delete('set-cookie');
      expect(deleted.getSetCookie()).toEqual([]);
      expect([...deleted.entries()]).toEqual([]);

      const appended = new PonyfillHeaders([['set-cookie', 'a=1']]);
      appended.append('set-cookie', 'b=2');
      expect(appended.getSetCookie()).toEqual(['a=1', 'b=2']);
      expect([...appended.entries()]).toEqual([
        ['set-cookie', 'a=1'],
        ['set-cookie', 'b=2'],
      ]);
    });
  });
});
