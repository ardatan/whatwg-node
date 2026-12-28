import { describe, expect, it } from '@jest/globals';
import { CookieStore } from '@whatwg-node/cookie-store';

describe('CookieStore', () => {
  it('rejects invalid cookies in set and does not store or report them', async () => {
    const store = new CookieStore('');
    let changes = 0;
    store.onchange = () => {
      changes++;
    };
    await expect(store.set('foo; Domain=example.com', 'bar')).rejects.toThrow(TypeError);
    await expect(
      store.set({
        name: 'foo',
        value: 'bar',
        domain: null,
        expires: null,
        path: '/a; Domain=example.com',
      }),
    ).rejects.toThrow('Cookie path contains invalid characters');
    await expect(
      store.set({ name: 'foo', value: 'bar', domain: 'example.com; HttpOnly', expires: null }),
    ).rejects.toThrow('Cookie domain contains invalid characters');
    expect(await store.getAll()).toEqual([]);
    expect(changes).toBe(0);
  });

  it('removes only spaces and tabs around a name and a value', async () => {
    const store = new CookieStore(' \tfoo \t= bar\t ; \u00a0foo=other; baz=\u00a0qux');
    expect(await store.getAll()).toEqual([
      { name: 'foo', value: 'bar' },
      { name: '\u00a0foo', value: 'other' },
      { name: 'baz', value: '\u00a0qux' },
    ]);
  });
});
