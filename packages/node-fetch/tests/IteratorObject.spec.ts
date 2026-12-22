import { describe, expect, it } from '@jest/globals';
import { PonyfillFormData } from '../src/FormData.js';
import { PonyfillHeaders } from '../src/Headers.js';
import { PonyfillIteratorObject } from '../src/IteratorObject.js';

function iteratorFrom<T>(values: T[]): PonyfillIteratorObject<T> {
  return new PonyfillIteratorObject(values[Symbol.iterator](), 'IteratorObject');
}

describe('IteratorObject', () => {
  it('keeps existing iterator helpers working', () => {
    expect(
      iteratorFrom([1, 2, 3, 4])
        .map(value => value * 2)
        .toArray(),
    ).toEqual([2, 4, 6, 8]);
    expect(
      iteratorFrom([1, 2, 3, 4])
        .filter(value => value % 2 === 0)
        .toArray(),
    ).toEqual([2, 4]);
  });

  describe('chunks', () => {
    it('yields successive arrays and a trailing partial chunk', () => {
      expect(iteratorFrom([0, 1, 2, 3, 4, 5, 6, 7, 8, 9]).chunks(3).toArray()).toEqual([
        [0, 1, 2],
        [3, 4, 5],
        [6, 7, 8],
        [9],
      ]);
    });

    it('returns no chunks for an empty iterator', () => {
      expect(iteratorFrom<number>([]).chunks(2).toArray()).toEqual([]);
    });

    it('rejects a non-integer chunkSize', () => {
      expect(() => iteratorFrom([1, 2]).chunks(1.5)).toThrow(TypeError);
      expect(() => iteratorFrom([1, 2]).chunks(Number.NaN)).toThrow(TypeError);
    });

    it('rejects a chunkSize outside 1..2^32-1', () => {
      expect(() => iteratorFrom([1, 2]).chunks(0)).toThrow(RangeError);
      expect(() => iteratorFrom([1, 2]).chunks(-1)).toThrow(RangeError);
      expect(() => iteratorFrom([1, 2]).chunks(2 ** 32)).toThrow(RangeError);
    });

    it('closes the source when iteration stops early', () => {
      let closed = false;
      function* source() {
        try {
          yield 1;
          yield 2;
          yield 3;
        } finally {
          closed = true;
        }
      }
      const chunks = new PonyfillIteratorObject(source(), 'IteratorObject').chunks(2);
      expect(chunks.next().value).toEqual([1, 2]);
      chunks.return?.();
      expect(closed).toBe(true);
    });

    it('closes the source when disposed before the first chunk', () => {
      let closed = false;
      const source: IterableIterator<number> = {
        [Symbol.iterator]() {
          return this;
        },
        next() {
          return { done: false, value: 1 };
        },
        return() {
          closed = true;
          return { done: true, value: undefined };
        },
      };
      new PonyfillIteratorObject(source, 'IteratorObject').chunks(2).return?.();
      expect(closed).toBe(true);
    });

    it('keeps the validation error when closing the source throws', () => {
      const source: IterableIterator<number> = {
        [Symbol.iterator]() {
          return this;
        },
        next() {
          return { done: true, value: undefined };
        },
        return() {
          throw new Error('close failed');
        },
      };
      expect(() => new PonyfillIteratorObject(source, 'IteratorObject').chunks(0)).toThrow(
        RangeError,
      );
    });

    it('stays completed after a source pull throws', () => {
      let pulls = 0;
      const source: IterableIterator<number> = {
        [Symbol.iterator]() {
          return this;
        },
        next() {
          pulls++;
          if (pulls === 1) {
            throw new Error('pull failed');
          }
          return { done: false, value: pulls };
        },
      };
      const chunks = new PonyfillIteratorObject(source, 'IteratorObject').chunks(1);
      expect(() => chunks.next()).toThrow('pull failed');
      expect(chunks.next()).toEqual({ done: true, value: undefined });
      expect(pulls).toBe(1);
    });

    it('rejects reentrant closure before marking the chunk iterator finished', () => {
      let closed = false;
      const holder: { chunks?: PonyfillIteratorObject<number[]> } = {};
      function* source() {
        try {
          expect(() => holder.chunks?.return()).toThrow(TypeError);
          yield 1;
          yield 2;
        } finally {
          closed = true;
        }
      }
      const chunks = new PonyfillIteratorObject(source(), 'IteratorObject').chunks(1);
      holder.chunks = chunks as PonyfillIteratorObject<number[]>;
      expect(chunks.next().value).toEqual([1]);
      expect(closed).toBe(false);
      expect(chunks.next().value).toEqual([2]);
      chunks.return?.();
      expect(closed).toBe(true);
    });
  });

  describe('join', () => {
    it('joins values with a comma by default', () => {
      expect(iteratorFrom(['a', 'b', 'c']).join()).toBe('a,b,c');
    });

    it('joins values with the given separator', () => {
      expect(iteratorFrom(['a', 'b', 'c']).join(', ')).toBe('a, b, c');
    });

    it('treats null and undefined as empty strings', () => {
      expect(
        iteratorFrom(['a', null, undefined, 'b'] as Array<string | null | undefined>).join('-'),
      ).toBe('a---b');
    });

    it('returns an empty string for an empty iterator', () => {
      expect(iteratorFrom<string>([]).join()).toBe('');
    });

    it('throws when a value or separator cannot be converted with ToString', () => {
      expect(() => iteratorFrom([Symbol('x')] as unknown as string[]).join()).toThrow(TypeError);
      expect(() => iteratorFrom(['a']).join(Symbol('sep') as unknown as string)).toThrow(TypeError);
    });

    it('reads each iterator result value once', () => {
      let reads = 0;
      let nextCalls = 0;
      const source: IterableIterator<string> = {
        [Symbol.iterator]() {
          return this;
        },
        next() {
          nextCalls++;
          if (nextCalls > 1) {
            return { done: true, value: undefined };
          }
          return {
            done: false,
            get value() {
              reads++;
              return reads === 1 ? 'a' : 'b';
            },
          };
        },
        return() {
          return { done: true, value: undefined };
        },
      };
      expect(new PonyfillIteratorObject(source, 'IteratorObject').join()).toBe('a');
      expect(reads).toBe(1);
    });
  });

  describe('includes', () => {
    it('finds a value with SameValueZero comparison', () => {
      expect(iteratorFrom([1, 2, 3]).includes(2)).toBe(true);
      expect(iteratorFrom([1, 2, 3]).includes(4)).toBe(false);
      expect(iteratorFrom([Number.NaN]).includes(Number.NaN)).toBe(true);
      expect(iteratorFrom([0]).includes(-0)).toBe(true);
    });

    it('skips the given number of values before searching', () => {
      expect(iteratorFrom([1, 2, 3]).includes(1, 1)).toBe(false);
      expect(iteratorFrom([1, 2, 3]).includes(3, 1)).toBe(true);
    });

    it('returns false when every value is skipped', () => {
      expect(iteratorFrom([1, 2, 3]).includes(1, Infinity)).toBe(false);
    });

    it('rejects an invalid skippedElements value', () => {
      expect(() => iteratorFrom([1]).includes(1, 1.5)).toThrow(TypeError);
      expect(() => iteratorFrom([1]).includes(1, -1)).toThrow(RangeError);
    });

    it('closes the source once after a match', () => {
      let closes = 0;
      const source: IterableIterator<number> = {
        [Symbol.iterator]() {
          return this;
        },
        next() {
          return { done: false, value: 1 };
        },
        return() {
          closes++;
          if (closes > 1) {
            throw new Error('closed twice');
          }
          return { done: true, value: undefined };
        },
      };
      expect(new PonyfillIteratorObject(source, 'IteratorObject').includes(1)).toBe(true);
      expect(closes).toBe(1);
    });
  });

  it('exposes the new helpers on Headers and FormData iterators', () => {
    const headers = new PonyfillHeaders([
      ['x-a', '1'],
      ['x-b', '2'],
      ['x-c', '3'],
    ]);
    expect(headers.keys().join(',')).toBe('x-a,x-b,x-c');
    expect(headers.values().includes('2')).toBe(true);
    expect(headers.entries().chunks(2).toArray()).toEqual([
      [
        ['x-a', '1'],
        ['x-b', '2'],
      ],
      [['x-c', '3']],
    ]);

    const formData = new PonyfillFormData();
    formData.append('first', 'a');
    formData.append('second', 'b');
    expect(formData.keys().join('|')).toBe('first|second');
    expect(formData.values().includes('b')).toBe(true);
    expect(
      (formData[Symbol.iterator]() as PonyfillIteratorObject<[string, FormDataEntryValue]>).join(
        '|',
      ),
    ).toBe('first,a|second,b');
  });

  it('keeps the new helpers available after map', () => {
    expect(
      iteratorFrom(['a', 'b', 'c'])
        .map(value => value)
        .join('|'),
    ).toBe('a|b|c');
  });

  it('stops take before pulling a value beyond the limit', () => {
    let pulls = 0;
    let returns = 0;
    const source: IterableIterator<number> = {
      [Symbol.iterator]() {
        return this;
      },
      next() {
        pulls++;
        return { done: false, value: pulls };
      },
      return() {
        returns++;
        return { done: true, value: undefined };
      },
    };

    const taken = new PonyfillIteratorObject(source, 'IteratorObject').take(2);
    expect(taken.next().value).toBe(1);
    expect(taken.next().value).toBe(2);
    expect(pulls).toBe(2);
    expect(returns).toBe(0);
    expect(taken.next()).toEqual({ done: true, value: undefined });
    expect(pulls).toBe(2);
    expect(returns).toBe(1);

    pulls = 0;
    returns = 0;
    const empty = new PonyfillIteratorObject(source, 'IteratorObject').take(0);
    expect(empty.next()).toEqual({ done: true, value: undefined });
    expect(pulls).toBe(0);
    expect(returns).toBe(1);
  });

  it('rejects reentrant helper return without completing the iterator', () => {
    let closed = false;
    const holder: { mapped?: IteratorObject<number, undefined, unknown> } = {};
    function* source() {
      try {
        yield 1;
        yield 2;
      } finally {
        closed = true;
      }
    }
    const mapped = new PonyfillIteratorObject(source(), 'IteratorObject').map(value => {
      if (value === 1) {
        expect(() => holder.mapped?.return?.()).toThrow(TypeError);
      }
      return value;
    });
    holder.mapped = mapped;
    expect(mapped.next().value).toBe(1);
    expect(closed).toBe(false);
    expect(mapped.next().value).toBe(2);
    mapped.return?.();
    expect(closed).toBe(true);
  });

  it('reduces with and without an initial value', () => {
    expect(iteratorFrom([1, 2, 3]).reduce((total, value) => total + value)).toBe(6);
    expect(
      iteratorFrom([1, 2, 3])
        .map(value => value)
        .reduce((total, value) => total + value),
    ).toBe(6);
    expect(iteratorFrom<number>([]).reduce((total, value) => total + value, 0)).toBe(0);
    expect(() => iteratorFrom<number>([]).reduce((total, value) => total + value)).toThrow(
      TypeError,
    );

    const withInitial: number[] = [];
    iteratorFrom(['a', 'b']).reduce((_total, value, index) => {
      withInitial.push(index);
      return value;
    }, 'seed');
    expect(withInitial).toEqual([0, 1]);

    const withoutInitial: number[] = [];
    iteratorFrom(['a', 'b']).reduce((_total, value, index) => {
      withoutInitial.push(index);
      return value;
    });
    expect(withoutInitial).toEqual([1]);
  });

  it('normalizes take and drop counts', () => {
    expect(iteratorFrom([1, 2, 3]).take(1.5).toArray()).toEqual([1]);
    expect(iteratorFrom([1, 2, 3]).drop(1.5).toArray()).toEqual([2, 3]);
    expect(
      iteratorFrom([1, 2, 3])
        .map(value => value)
        .take(1.5)
        .toArray(),
    ).toEqual([1]);
    expect(() => iteratorFrom([1, 2, 3]).take(Number.NaN)).toThrow(RangeError);
    expect(() => iteratorFrom([1, 2, 3]).drop(-1)).toThrow(RangeError);
  });

  it('rejects a non-object iterator result', () => {
    const source = {
      [Symbol.iterator]() {
        return this;
      },
      next() {
        return 1 as unknown as IteratorResult<number>;
      },
    };
    expect(() => new PonyfillIteratorObject(source, 'IteratorObject').chunks(1).next()).toThrow(
      TypeError,
    );
    expect(() => new PonyfillIteratorObject(source, 'IteratorObject').join()).toThrow(TypeError);
    expect(() => new PonyfillIteratorObject(source, 'IteratorObject').includes(1)).toThrow(
      TypeError,
    );
  });

  it('reads a skipped includes value before continuing', () => {
    let reads = 0;
    let nextCalls = 0;
    const source = {
      [Symbol.iterator]() {
        return this;
      },
      next() {
        nextCalls++;
        if (nextCalls === 1) {
          return {
            done: false,
            get value() {
              reads++;
              throw new Error('value failed');
            },
          };
        }
        return { done: false, value: 2 };
      },
      return() {
        throw new Error('should not close');
      },
    } as IterableIterator<number>;
    expect(() => new PonyfillIteratorObject(source, 'IteratorObject').includes(2, 1)).toThrow(
      'value failed',
    );
    expect(reads).toBe(1);
  });

  it('reads the source return method once', () => {
    let reads = 0;
    let closed = 0;
    const source = {
      [Symbol.iterator]() {
        return this;
      },
      next() {
        return { done: false, value: 1 };
      },
      get return() {
        reads++;
        if (reads > 1) {
          return undefined;
        }
        return () => {
          closed++;
          return { done: true, value: undefined };
        };
      },
    } as IterableIterator<number>;
    new PonyfillIteratorObject(source, 'IteratorObject').return();
    expect(reads).toBe(1);
    expect(closed).toBe(1);
  });

  it('rejects bigint take and drop counts', () => {
    expect(() => iteratorFrom([1, 2]).take(1n as unknown as number)).toThrow(TypeError);
    expect(() => iteratorFrom([1, 2]).drop(1n as unknown as number)).toThrow(TypeError);
  });

  it('rejects a non-callable reducer before consuming a singleton iterator', () => {
    let pulls = 0;
    const source: IterableIterator<number> = {
      [Symbol.iterator]() {
        return this;
      },
      next() {
        pulls++;
        return { done: false, value: 1 };
      },
    };
    expect(() =>
      new PonyfillIteratorObject(source, 'IteratorObject').reduce(
        null as unknown as (previous: number, value: number) => number,
      ),
    ).toThrow(TypeError);
    expect(pulls).toBe(0);
  });

  it('rejects a present non-callable return method and a primitive close result', () => {
    const nonCallable = {
      [Symbol.iterator]() {
        return this;
      },
      next() {
        return { done: false, value: 1 };
      },
      return: 1,
    } as unknown as IterableIterator<number>;
    expect(() => new PonyfillIteratorObject(nonCallable, 'IteratorObject').includes(1)).toThrow(
      TypeError,
    );

    const primitiveClose = {
      [Symbol.iterator]() {
        return this;
      },
      next() {
        return { done: false, value: 1 };
      },
      return() {
        return 1 as unknown as IteratorResult<number>;
      },
    } as IterableIterator<number>;
    expect(() => new PonyfillIteratorObject(primitiveClose, 'IteratorObject').includes(1)).toThrow(
      TypeError,
    );
    expect(() =>
      new PonyfillIteratorObject(primitiveClose, 'IteratorObject').chunks(1).return?.(),
    ).toThrow(TypeError);
  });

  it('closes the source with a zero-argument return call', () => {
    const source: IterableIterator<number> = {
      [Symbol.iterator]() {
        return this;
      },
      next() {
        return { done: false, value: 1 };
      },
      return(...args: [] | [unknown]) {
        if (args.length !== 0) {
          throw new Error('return was called with arguments');
        }
        return { done: true, value: undefined };
      },
    };

    expect(new PonyfillIteratorObject(source, 'IteratorObject').includes(1)).toBe(true);
  });

  it('forwards an explicit return value to the source iterator', () => {
    let received: unknown;
    const source: IterableIterator<number> = {
      [Symbol.iterator]() {
        return this;
      },
      next() {
        return { done: false, value: 1 };
      },
      return(value?: unknown) {
        received = value;
        return { done: true, value };
      },
    };

    expect(new PonyfillIteratorObject(source, 'IteratorObject').return('stop')).toEqual({
      done: true,
      value: 'stop',
    });
    expect(received).toBe('stop');
  });

  it('reads next once when reduce seeds and continues', () => {
    let nextReads = 0;
    let pulls = 0;
    const source = {
      [Symbol.iterator]() {
        return this;
      },
      get next() {
        nextReads++;
        return () => {
          pulls++;
          if (pulls === 1) {
            return { done: false, value: 1 };
          }
          if (pulls === 2) {
            return { done: false, value: 2 };
          }
          return { done: true, value: undefined };
        };
      },
    } as IterableIterator<number>;

    expect(
      new PonyfillIteratorObject(source, 'IteratorObject').reduce((total, value) => total + value),
    ).toBe(3);
    expect(nextReads).toBe(1);
    expect(pulls).toBe(3);
  });

  it('rejects a non-callable mapper, filter, or flatMap callback before iteration', () => {
    const makeSource = () => {
      let pulls = 0;
      let closes = 0;
      const source: IterableIterator<number> = {
        [Symbol.iterator]() {
          return this;
        },
        next() {
          pulls++;
          return { done: true, value: undefined };
        },
        return() {
          closes++;
          return { done: true, value: undefined };
        },
      };
      return {
        source,
        pulls: () => pulls,
        closes: () => closes,
      };
    };

    const mapped = makeSource();
    expect(() =>
      new PonyfillIteratorObject(mapped.source, 'IteratorObject').map(
        null as unknown as (value: number) => number,
      ),
    ).toThrow(TypeError);
    expect(mapped.pulls()).toBe(0);
    expect(mapped.closes()).toBe(1);

    const filtered = makeSource();
    expect(() =>
      new PonyfillIteratorObject(filtered.source, 'IteratorObject').filter(
        null as unknown as (value: number) => boolean,
      ),
    ).toThrow(TypeError);
    expect(filtered.pulls()).toBe(0);
    expect(filtered.closes()).toBe(1);

    const flattened = makeSource();
    expect(() =>
      new PonyfillIteratorObject(flattened.source, 'IteratorObject').flatMap(
        null as unknown as (value: number) => Iterable<number>,
      ),
    ).toThrow(TypeError);
    expect(flattened.pulls()).toBe(0);
    expect(flattened.closes()).toBe(1);
  });

  it('leaves a Headers iterator resumable after an early loop exit', () => {
    const headers = new PonyfillHeaders([
      ['x-a', '1'],
      ['x-b', '2'],
    ]);
    const keys = headers.keys();
    const seen: string[] = [];
    // The early exit is the behavior under test; native Headers iterators stay resumable.
    // eslint-disable-next-line no-unreachable-loop
    for (const key of keys) {
      seen.push(key);
      break;
    }
    expect(seen).toEqual(['x-a']);
    expect(keys.return).toBeUndefined();
    expect(keys.next()).toEqual({ done: false, value: 'x-b' });

    const mapped = headers.keys().map(key => key);
    expect(mapped.next().value).toBe('x-a');
    mapped.return?.();
    expect(mapped.next()).toEqual({ done: true, value: undefined });
  });
});
