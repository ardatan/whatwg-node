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

function toStringCompat(value: unknown): string {
  // ToString, unlike String(), throws on symbols.
  return `${value as string | number | bigint | boolean | object}`;
}

function assertIteratorResult(step: unknown): asserts step is IteratorResult<unknown> {
  if ((typeof step !== 'object' && typeof step !== 'function') || step === null) {
    throw new TypeError('Iterator result is not an object');
  }
}

function invokeIteratorReturn(
  iterator: Iterator<unknown>,
  value?: unknown,
): IteratorResult<unknown> | undefined {
  const returnMethod = iterator.return as unknown;
  if (returnMethod == null) {
    return undefined;
  }
  if (typeof returnMethod !== 'function') {
    throw new TypeError('Iterator return method is not callable');
  }
  const result = returnMethod.call(iterator, value);
  assertIteratorResult(result);
  return result;
}

function normalizeIteratorCount(count: number, method: string): number {
  // Unary plus matches ToNumber: bigints throw, numeric strings still coerce.
  const numericCount = +(count as unknown as number);
  if (Number.isNaN(numericCount)) {
    throw new RangeError(`Iterator.prototype.${method} count must not be NaN`);
  }
  const integerCount = Math.trunc(numericCount);
  if (integerCount < 0) {
    throw new RangeError(`Iterator.prototype.${method} count must be non-negative`);
  }
  return integerCount;
}

function createClosableIterator<T>(
  source: Iterator<unknown>,
  start: () => Iterator<T>,
): IterableIterator<T> {
  let iterator: Iterator<T> | undefined;
  let closed = false;
  let running = false;

  return {
    [Symbol.iterator]() {
      return this;
    },
    next(...args: [] | [unknown]) {
      if (running) {
        throw new TypeError('Generator is already running');
      }
      if (closed) {
        return { done: true, value: undefined };
      }
      running = true;
      try {
        iterator ??= start();
        return iterator.next(...args) as IteratorResult<T>;
      } finally {
        running = false;
      }
    },
    return(value?: unknown) {
      if (running) {
        throw new TypeError('Generator is already running');
      }
      if (!closed) {
        running = true;
        closed = true;
        try {
          if (iterator) {
            const result = invokeIteratorReturn(iterator, value);
            if (result) {
              return result as IteratorResult<T>;
            }
          } else {
            invokeIteratorReturn(source);
          }
        } finally {
          running = false;
        }
      }
      return { done: true, value: undefined as T };
    },
  };
}

export class PonyfillIteratorObject<T> implements IteratorObject<T, undefined, unknown> {
  [Symbol.toStringTag] = 'IteratorObject';
  constructor(
    private iterableIterator: IterableIterator<T>,
    className: string,
  ) {
    this[Symbol.toStringTag] = className;
  }

  map<U>(callbackfn: (value: T, index: number) => U): IteratorObject<U, undefined, unknown> {
    const source = this.iterableIterator;
    return new PonyfillIteratorObject(
      createClosableIterator(source, function* () {
        let index = 0;
        for (const value of source) {
          yield callbackfn(value, index++);
        }
        return undefined;
      }),
      this[Symbol.toStringTag],
    );
  }

  filter(callbackfn: (value: T, index: number) => boolean): IteratorObject<T, undefined, unknown> {
    const source = this.iterableIterator;
    return new PonyfillIteratorObject(
      createClosableIterator(source, function* () {
        let index = 0;
        for (const value of source) {
          if (callbackfn(value, index++)) {
            yield value;
          }
        }
        return undefined;
      }),
      this[Symbol.toStringTag],
    );
  }

  reduce(callbackfn: (previousValue: T, currentValue: T, currentIndex: number) => T): T;
  reduce(
    callbackfn: (previousValue: T, currentValue: T, currentIndex: number) => T,
    initialValue: T,
  ): T;

  reduce<U>(
    callbackfn: (previousValue: U, currentValue: T, currentIndex: number) => U,
    initialValue: U,
  ): U;

  reduce<U>(
    callbackfn: (previousValue: U, currentValue: T, currentIndex: number) => U,
    initialValue?: U,
  ) {
    if (typeof callbackfn !== 'function') {
      this.closeIteratorPreserving(
        new TypeError('Iterator.prototype.reduce callback must be a function'),
      );
    }
    let index = 0;
    let accumulator: U;
    if (arguments.length < 2) {
      const first = this.iterableIterator.next();
      assertIteratorResult(first);
      if (first.done) {
        throw new TypeError('Reduce of an empty iterator with no initial value');
      }
      accumulator = first.value as unknown as U;
      index = 1;
    } else {
      accumulator = initialValue as U;
    }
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

  take(limit: number): IteratorObject<T, undefined, unknown> {
    let integerLimit: number;
    try {
      integerLimit = normalizeIteratorCount(limit, 'take');
    } catch (error) {
      this.closeIteratorPreserving(error);
    }
    const source = this.iterableIterator;
    return new PonyfillIteratorObject(
      createClosableIterator(source, function* () {
        if (integerLimit === 0) {
          invokeIteratorReturn(source);
          return undefined;
        }
        let index = 0;
        for (const value of source) {
          yield value;
          if (++index >= integerLimit) {
            break;
          }
        }
        return undefined;
      }),
      this[Symbol.toStringTag],
    );
  }

  drop(count: number): IteratorObject<T, undefined, unknown> {
    let integerCount: number;
    try {
      integerCount = normalizeIteratorCount(count, 'drop');
    } catch (error) {
      this.closeIteratorPreserving(error);
    }
    const source = this.iterableIterator;
    return new PonyfillIteratorObject(
      createClosableIterator(source, function* () {
        let index = 0;
        for (const value of source) {
          if (index >= integerCount) {
            yield value;
          }
          index++;
        }
        return undefined;
      }),
      this[Symbol.toStringTag],
    );
  }

  flatMap<U>(
    callback: (
      value: T,
      index: number,
    ) => Iterator<U, unknown, undefined> | Iterable<U, unknown, undefined>,
  ): IteratorObject<U, undefined, unknown> {
    const source = this.iterableIterator;
    return new PonyfillIteratorObject(
      createClosableIterator(source, function* () {
        let index = 0;
        for (const value of source) {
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
      }),
      this[Symbol.toStringTag],
    );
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
      this.closeIteratorPreserving(
        new TypeError('Iterator.prototype.chunks chunkSize must be an integer'),
      );
    }
    if (chunkSize < 1 || chunkSize > 2 ** 32 - 1) {
      this.closeIteratorPreserving(
        new RangeError('Iterator.prototype.chunks chunkSize is out of range'),
      );
    }

    const source = this.iterableIterator;
    let finished = false;
    let running = false;
    const chunkIterator: IterableIterator<T[]> = {
      [Symbol.iterator]() {
        return this;
      },
      next() {
        if (running) {
          throw new TypeError('Generator is already running');
        }
        if (finished) {
          return { done: true, value: undefined };
        }
        running = true;
        try {
          const buffer: T[] = [];
          while (buffer.length < chunkSize) {
            let step: IteratorResult<T>;
            try {
              step = source.next();
              assertIteratorResult(step);
              if (step.done) {
                finished = true;
                if (buffer.length === 0) {
                  return { done: true, value: undefined };
                }
                return { done: false, value: buffer };
              }
              buffer.push(step.value);
            } catch (error) {
              finished = true;
              throw error;
            }
          }
          return { done: false, value: buffer };
        } finally {
          running = false;
        }
      },
      return() {
        if (running) {
          throw new TypeError('Generator is already running');
        }
        if (!finished) {
          running = true;
          finished = true;
          try {
            invokeIteratorReturn(source);
          } finally {
            running = false;
          }
        }
        return { done: true, value: undefined };
      },
    };

    return new PonyfillIteratorObject(chunkIterator, this[Symbol.toStringTag]);
  }

  join(separator?: string): string {
    let sep: string;
    if (separator === undefined) {
      sep = ',';
    } else {
      try {
        sep = toStringCompat(separator);
      } catch (error) {
        this.closeIteratorPreserving(error);
      }
    }

    let result = '';
    let first = true;
    while (true) {
      const step = this.iterableIterator.next();
      assertIteratorResult(step);
      if (step.done) {
        return result;
      }
      if (first) {
        first = false;
      } else {
        result += sep;
      }
      const value = step.value;
      if (value != null) {
        try {
          result += toStringCompat(value);
        } catch (error) {
          this.closeIteratorPreserving(error);
        }
      }
    }
  }

  includes(searchElement: T, skippedElements?: number): boolean {
    let toSkip = 0;
    if (skippedElements !== undefined) {
      if (
        skippedElements !== Infinity &&
        skippedElements !== -Infinity &&
        !Number.isInteger(skippedElements)
      ) {
        this.closeIteratorPreserving(
          new TypeError('Iterator.prototype.includes skippedElements must be an integer'),
        );
      }
      if (skippedElements < 0) {
        this.closeIteratorPreserving(
          new RangeError('Iterator.prototype.includes skippedElements must be non-negative'),
        );
      }
      if (Number.isFinite(skippedElements) && skippedElements > Number.MAX_SAFE_INTEGER) {
        this.closeIteratorPreserving(
          new RangeError('Iterator.prototype.includes skippedElements is out of range'),
        );
      }
      toSkip = skippedElements;
    }

    let skipped = 0;
    while (true) {
      const step = this.iterableIterator.next();
      assertIteratorResult(step);
      if (step.done) {
        return false;
      }
      const value = step.value;
      if (skipped < toSkip) {
        skipped++;
        continue;
      }
      if (isSameValueZero(value, searchElement)) {
        this.closeIterator();
        return true;
      }
    }
  }

  private closeIterator(): void {
    invokeIteratorReturn(this.iterableIterator);
  }

  private closeIteratorPreserving(error: unknown): never {
    try {
      this.closeIterator();
    } catch {
      // IteratorClose keeps the original throw completion.
    }
    throw error;
  }

  [DisposableSymbols.dispose](): void {
    this.return();
  }

  next(...[value]: [] | [unknown]): IteratorResult<T, undefined> {
    return this.iterableIterator.next(value);
  }

  return(value?: unknown): IteratorResult<T, undefined> {
    const result = invokeIteratorReturn(this.iterableIterator, value);
    if (result) {
      return result as IteratorResult<T, undefined>;
    }
    return { done: true, value: undefined };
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
