import { inspect } from 'node:util';
import { DisposableSymbols } from '@whatwg-node/disposablestack';
import { isIterable } from './utils.js';

function isSameValueZero<T>(left: T, right: T): boolean {
  return (
    left === right ||
    (typeof left === 'number' &&
      typeof right === 'number' &&
      Number.isNaN(left) &&
      Number.isNaN(right))
  );
}

export class PonyfillIteratorObject<T> implements IteratorObject<T, undefined, unknown> {
  [Symbol.toStringTag] = 'IteratorObject';
  constructor(
    private iterableIterator: IterableIterator<T>,
    className: string,
  ) {
    this[Symbol.toStringTag] = className;
  }

  *map<U>(callbackfn: (value: T, index: number) => U) {
    let index = 0;
    for (const value of this.iterableIterator) {
      yield callbackfn(value, index++);
    }
    return undefined;
  }

  *filter(callbackfn: (value: T, index: number) => boolean) {
    let index = 0;
    for (const value of this.iterableIterator) {
      if (callbackfn(value, index++)) {
        yield value;
      }
    }
    return undefined;
  }

  reduce<U>(
    callbackfn: (previousValue: U, currentValue: T, currentIndex: number) => U,
    initialValue?: U,
  ) {
    let index = 0;
    let accumulator = initialValue as U;
    for (const value of this.iterableIterator) {
      accumulator = callbackfn(accumulator, value, index++);
    }
    return accumulator;
  }

  forEach(callbackfn: (value: T, index: number) => void): void {
    let index = 0;
    for (const value of this.iterableIterator) {
      callbackfn(value, index++);
    }
  }

  *take(limit: number) {
    let index = 0;
    for (const value of this.iterableIterator) {
      if (index >= limit) {
        break;
      }
      yield value;
      index++;
    }
    return undefined;
  }

  *drop(count: number): IteratorObject<T, undefined, unknown> {
    let index = 0;
    for (const value of this.iterableIterator) {
      if (index >= count) {
        yield value;
      }
      index++;
    }
    return undefined;
  }

  *flatMap<U>(
    callback: (
      value: T,
      index: number,
    ) => Iterator<U, unknown, undefined> | Iterable<U, unknown, undefined>,
  ): IteratorObject<U, undefined, unknown> {
    let index = 0;
    for (const value of this.iterableIterator) {
      const iteratorOrIterable = callback(value, index++);
      if (isIterable(iteratorOrIterable)) {
        for (const innerValue of iteratorOrIterable) {
          yield innerValue;
        }
      } else {
        for (const innerValue of {
          [Symbol.iterator]: () => iteratorOrIterable,
        }) {
          yield innerValue;
        }
      }
    }
    return undefined;
  }

  some(predicate: (value: T, index: number) => unknown): boolean {
    let index = 0;
    for (const value of this.iterableIterator) {
      if (predicate(value, index++)) {
        return true;
      }
    }
    return false;
  }

  every(predicate: (value: T, index: number) => unknown): boolean {
    let index = 0;
    for (const value of this.iterableIterator) {
      if (!predicate(value, index++)) {
        return false;
      }
    }
    return true;
  }

  find(predicate: (value: T, index: number) => unknown): T | undefined {
    let index = 0;
    for (const value of this.iterableIterator) {
      if (predicate(value, index++)) {
        return value;
      }
    }
    return undefined;
  }

  toArray(): T[] {
    return Array.from(this.iterableIterator);
  }

  chunks(chunkSize: number): IteratorObject<T[], undefined, unknown> {
    if (!Number.isInteger(chunkSize)) {
      this.closeIterator();
      throw new TypeError('Iterator.prototype.chunks chunkSize must be an integer');
    }
    if (chunkSize < 1 || chunkSize > 2 ** 32 - 1) {
      this.closeIterator();
      throw new RangeError('Iterator.prototype.chunks chunkSize is out of range');
    }
    const iterableIterator = this.iterableIterator;
    function* chunkIterator(): Generator<T[], undefined, unknown> {
      let buffer: T[] = [];
      for (const value of iterableIterator) {
        buffer.push(value);
        if (buffer.length === chunkSize) {
          yield buffer;
          buffer = [];
        }
      }
      if (buffer.length > 0) {
        yield buffer;
      }
      return undefined;
    }
    return new PonyfillIteratorObject(chunkIterator(), this[Symbol.toStringTag]);
  }

  join(separator?: string): string {
    let sep: string;
    try {
      sep = separator === undefined ? ',' : String(separator);
    } catch (error) {
      this.closeIterator();
      throw error;
    }
    let result = '';
    let first = true;
    for (const value of this.iterableIterator) {
      if (first) {
        first = false;
      } else {
        result += sep;
      }
      if (value != null) {
        try {
          result += String(value);
        } catch (error) {
          this.closeIterator();
          throw error;
        }
      }
    }
    return result;
  }

  includes(searchElement: T, skippedElements?: number): boolean {
    let toSkip = 0;
    if (skippedElements !== undefined) {
      if (
        skippedElements !== Infinity &&
        skippedElements !== -Infinity &&
        !Number.isInteger(skippedElements)
      ) {
        this.closeIterator();
        throw new TypeError('Iterator.prototype.includes skippedElements must be an integer');
      }
      if (skippedElements < 0) {
        this.closeIterator();
        throw new RangeError('Iterator.prototype.includes skippedElements must be non-negative');
      }
      if (Number.isFinite(skippedElements) && skippedElements > Number.MAX_SAFE_INTEGER) {
        this.closeIterator();
        throw new RangeError('Iterator.prototype.includes skippedElements is out of range');
      }
      toSkip = skippedElements;
    }
    let skipped = 0;
    for (const value of this.iterableIterator) {
      if (skipped < toSkip) {
        skipped++;
        continue;
      }
      if (isSameValueZero(value, searchElement)) {
        this.closeIterator();
        return true;
      }
    }
    return false;
  }

  private closeIterator(): void {
    this.iterableIterator.return?.();
  }

  [DisposableSymbols.dispose](): void {
    this.iterableIterator.return?.();
  }

  next(...[value]: [] | [unknown]): IteratorResult<T, undefined> {
    return this.iterableIterator.next(value);
  }

  [Symbol.iterator](): URLSearchParamsIterator<T> {
    return this;
  }

  [Symbol.for('nodejs.util.inspect.custom')]() {
    const record: Record<string, string[] | string> = {};
    this.forEach((value, key) => {
      const inspectedValue = inspect(value);
      record[key] = inspectedValue.includes(',')
        ? inspectedValue.split(',').map(el => el.trim())
        : inspectedValue;
    });
    return `${this[Symbol.toStringTag]} ${inspect(record)}`;
  }
}
