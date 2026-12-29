import { inspect } from 'node:util';
import { PonyfillIteratorObject } from './IteratorObject.js';

export type PonyfillHeadersInit = [string, string][] | Record<string, string> | Headers;

export function isHeadersLike(headers: any): headers is Headers {
  return headers?.get && headers?.forEach;
}

/** A copy of a record that keeps a null prototype, so names like `__proto__` stay own properties. */
export function copyHeadersRecord(record: Record<string, string>): Record<string, string> {
  if (Object.getPrototypeOf(record) === null) {
    return Object.assign(Object.create(null), record);
  }
  return { ...record };
}

export class PonyfillHeaders implements Headers {
  private _map: Map<string, string> | undefined;
  // Created on the first lookup that has to search the record
  private objectNormalizedKeysOfHeadersInit: string[] | undefined;
  private objectOriginalKeysOfHeadersInit: string[] | undefined;
  private _setCookies?: string[] | undefined;
  private ownsHeadersInit = false;
  private sharesMap = false;

  constructor(private headersInit?: PonyfillHeadersInit) {
    if (headersInit instanceof PonyfillHeaders) {
      // Take over the state instead of wrapping the instance, so an unread record stays a record
      this.headersInit = headersInit.headersInit;
      this._map = headersInit._map;
      this._setCookies = headersInit._setCookies && [...headersInit._setCookies];
      // Both instances share the record and the map now, so the next write on either of them copies it
      headersInit.ownsHeadersInit = false;
      if (this._map) {
        this.sharesMap = headersInit.sharesMap = true;
      }
    } else if (!Array.isArray(headersInit) && isHeadersLike(headersInit)) {
      // Read it now, because the caller can still change it
      this.getMap();
    }
  }

  /**
   * Lets the next `set` write into the record without copying it. Only for a record that was made
   * for this instance and that nobody else holds.
   * @internal
   */
  _markHeadersInitOwned() {
    this.ownsHeadersInit = true;
  }

  /**
   * Detaches these headers from a record or sequence that the caller can still change.
   * @internal
   */
  _snapshotHeadersInit() {
    const headersInit = this.headersInit;
    if (this._map || headersInit == null || this.ownsHeadersInit) {
      return;
    }
    if (Array.isArray(headersInit) || isHeadersLike(headersInit)) {
      // The map holds copies of the names and values
      this.getMap();
      return;
    }
    const record = copyHeadersRecord(headersInit);
    for (const key in record) {
      const value: unknown = record[key];
      // A `set-cookie` value can be an array
      if (Array.isArray(value)) {
        record[key] = [...value] as unknown as string;
      }
    }
    this.headersInit = record;
    this.ownsHeadersInit = true;
  }

  // perf: we don't need to build `this.map` for Requests, as we can access the headers directly
  private _get(key: string) {
    const normalized = key.toLowerCase();
    if (normalized === 'set-cookie' && this._setCookies?.length) {
      return this._setCookies.join(', ');
    }
    // If the map is built, reuse it
    if (this._map) {
      const mapped = this._map.get(normalized);
      return mapped === undefined ? null : mapped;
    }

    // If the map is not built, try to get the value from the this.headersInit
    if (this.headersInit == null) {
      return null;
    }

    if (Array.isArray(this.headersInit)) {
      const found = this.headersInit.filter(
        ([headerKey]) => headerKey.toLowerCase() === normalized,
      );
      if (found.length === 0) {
        return null;
      }
      if (found.length === 1) {
        return found[0][1];
      }
      return found.map(([, value]) => value).join(', ');
    } else if (isHeadersLike(this.headersInit)) {
      return this.headersInit.get(normalized);
    } else {
      const initValue = this.headersInit[key] || this.headersInit[normalized];

      if (initValue != null) {
        return initValue;
      }

      let normalizedKeys = this.objectNormalizedKeysOfHeadersInit;
      let originalKeys = this.objectOriginalKeysOfHeadersInit;
      if (!normalizedKeys?.length || !originalKeys) {
        originalKeys = this.objectOriginalKeysOfHeadersInit = Object.keys(this.headersInit);
        normalizedKeys = this.objectNormalizedKeysOfHeadersInit = originalKeys.map(k =>
          k.toLowerCase(),
        );
      }
      const index = normalizedKeys.indexOf(normalized);
      if (index === -1) {
        return null;
      }
      const originalKey = originalKeys[index];
      return this.headersInit[originalKey];
    }
  }

  // perf: Build the map of headers lazily, only when we need to access all headers or write to it.
  // I could do a getter here, but I'm too lazy to type `getter`.
  private getMap() {
    if (!this._map) {
      this._setCookies ||= [];
      if (this.headersInit != null) {
        if (Array.isArray(this.headersInit)) {
          this._map = new Map();
          for (const [key, value] of this.headersInit) {
            const normalizedKey = key.toLowerCase();
            if (normalizedKey === 'set-cookie') {
              if (Array.isArray(value)) {
                this._setCookies.push(...value);
              } else if (value != null) {
                this._setCookies.push(value);
              }
              continue;
            }
            const existingValue = this._map.get(normalizedKey);
            this._map.set(
              normalizedKey,
              existingValue === undefined ? value : `${existingValue}, ${value}`,
            );
          }
        } else if (isHeadersLike(this.headersInit)) {
          this._map = new Map();
          this.headersInit.forEach((value, key) => {
            if (key === 'set-cookie') {
              this._setCookies ||= [];
              if (Array.isArray(value)) {
                this._setCookies.push(...value);
              } else if (value != null) {
                this._setCookies.push(value);
              }
              return;
            }
            this._map!.set(key, value);
          });
        } else {
          this._map = new Map();
          for (const initKey in this.headersInit) {
            const initValue = this.headersInit[initKey];
            if (initValue != null) {
              const normalizedKey = initKey.toLowerCase();
              if (normalizedKey === 'set-cookie') {
                this._setCookies ||= [];
                if (Array.isArray(initValue)) {
                  this._setCookies.push(...initValue);
                  continue;
                }
                this._setCookies.push(initValue);
                continue;
              }
              const existingValue = this._map.get(normalizedKey);
              this._map.set(
                normalizedKey,
                existingValue === undefined ? initValue : `${existingValue}, ${initValue}`,
              );
            }
          }
        }
      } else {
        this._map = new Map();
      }
    }

    return this._map;
  }

  private getWritableMap() {
    const map = this.getMap();
    if (this.sharesMap) {
      this.sharesMap = false;
      return (this._map = new Map(map));
    }
    return map;
  }

  // A sequence can repeat a name, so it is iterated through the map, which combines the values
  private buildMapForSequence() {
    if (!this._map && Array.isArray(this.headersInit)) {
      this.getMap();
    }
  }

  append(name: string, value: string): void {
    const key = name.toLowerCase();
    if (key === 'set-cookie') {
      // Materialize initializer cookies before mutating them.
      this.getMap();
      this._setCookies ||= [];
      this._setCookies.push(value);
      return;
    }
    const map = this.getWritableMap();
    const existingValue = map.get(key);
    const finalValue = existingValue === undefined ? value : `${existingValue}, ${value}`;
    map.set(key, finalValue);
  }

  get(name: string): string | null {
    const value = this._get(name);

    if (value == null) {
      return null;
    }

    return value.toString();
  }

  has(name: string): boolean {
    const key = name.toLowerCase();
    if (key === 'set-cookie') {
      return this.getSetCookie().length > 0;
    }
    return this._get(name) !== null;
  }

  set(name: string, value: string): void {
    const key = name.toLowerCase();
    if (key === 'set-cookie') {
      // Materialize initializer cookies before replacing them.
      this.getMap();
      this._setCookies = [value];
      return;
    }
    // A sequence can repeat a name, so it goes through the map
    if (!this._map && this.headersInit != null && !Array.isArray(this.headersInit)) {
      // `headersInit` belongs to the caller, who can use it again for another request or response.
      // A `Headers` instance is read into the map, a record is copied once before the first write.
      if (!isHeadersLike(this.headersInit)) {
        if (!this.ownsHeadersInit) {
          this.headersInit = copyHeadersRecord(this.headersInit);
          this.ownsHeadersInit = true;
        }
        // The record can have the same name in another case
        for (const existingKey in this.headersInit) {
          if (existingKey !== key && existingKey.toLowerCase() === key) {
            delete this.headersInit[existingKey];
          }
        }
        this.headersInit[key] = value;
        return;
      }
    }
    this.getWritableMap().set(key, value);
  }

  delete(name: string): void {
    const key = name.toLowerCase();
    if (key === 'set-cookie') {
      // Materialize initializer cookies before clearing them.
      this.getMap();
      this._setCookies = [];
      return;
    }
    this.getWritableMap().delete(key);
  }

  // Fetch iterates the result of "sort and combine": names ascending by byte order.
  private *sortedEntries(): IterableIterator<[string, string]> {
    this.buildMapForSequence();

    if (!this._map) {
      if (this.headersInit) {
        const names: string[] = [];
        const valuesByName = new Map<string, string[]>();
        const addValue = (name: string, value: string) => {
          let values = valuesByName.get(name);
          if (!values) {
            values = [];
            valuesByName.set(name, values);
            names.push(name);
          }
          values.push(value);
        };

        if (isHeadersLike(this.headersInit)) {
          this.headersInit.forEach((value, key) => {
            addValue(key.toLowerCase(), value);
          });
        } else {
          const record = this.headersInit as Record<string, string>;
          for (const key of Object.keys(record)) {
            const value = record[key];
            if (value != null) {
              addValue(key.toLowerCase(), value);
            }
          }
        }

        // Appended cookies can exist without building the map (keeps writeHead fast path).
        if (this._setCookies?.length) {
          for (const cookie of this._setCookies) {
            addValue('set-cookie', cookie);
          }
        }

        names.sort();
        for (const name of names) {
          // A forEach callback may build the map via delete/set; honor live state.
          // Cast: this block started with !_map, but mutations can assign it.
          const liveMap = this._map as Map<string, string> | undefined;
          if (liveMap) {
            if (name === 'set-cookie') {
              if (!this._setCookies?.length) {
                continue;
              }
              for (const cookie of this._setCookies) {
                yield ['set-cookie', cookie];
              }
              continue;
            }
            const live = liveMap.get(name);
            if (live === undefined) {
              continue;
            }
            yield [name, live];
            continue;
          }
          const values = valuesByName.get(name)!;
          if (name === 'set-cookie') {
            for (const value of values) {
              yield [name, value];
            }
          } else {
            yield [name, values.join(', ')];
          }
        }
        return;
      }
      // set-cookie may exist without a map (append/set on an empty Headers)
      if (this._setCookies?.length) {
        for (const cookie of this._setCookies) {
          yield ['set-cookie', cookie];
        }
      }
      return;
    }

    const names = [...this._map.keys()];
    if (this._setCookies?.length) {
      names.push('set-cookie');
    }
    names.sort();
    for (const name of names) {
      if (name === 'set-cookie') {
        if (!this._setCookies?.length) {
          continue;
        }
        for (const cookie of this._setCookies) {
          yield ['set-cookie', cookie];
        }
        continue;
      }
      const value = this._map.get(name);
      if (value === undefined) {
        continue;
      }
      yield [name, value];
    }
  }

  forEach(callback: (value: string, key: string, parent: Headers) => void): void {
    for (const [key, value] of this.sortedEntries()) {
      callback(value, key, this);
    }
  }

  *_keys(): IterableIterator<string> {
    for (const [key] of this.sortedEntries()) {
      yield key;
    }
  }

  keys(): HeadersIterator<string> {
    return new PonyfillIteratorObject(this._keys(), 'HeadersIterator');
  }

  *_values(): IterableIterator<string> {
    for (const [, value] of this.sortedEntries()) {
      yield value;
    }
  }

  values(): HeadersIterator<string> {
    return new PonyfillIteratorObject(this._values(), 'HeadersIterator');
  }

  *_entries(): IterableIterator<[string, string]> {
    yield* this.sortedEntries();
  }

  entries(): HeadersIterator<[string, string]> {
    return new PonyfillIteratorObject(this._entries(), 'HeadersIterator');
  }

  getSetCookie() {
    if (!this._setCookies) {
      this.getMap();
    }
    return this._setCookies!;
  }

  [Symbol.iterator](): HeadersIterator<[string, string]> {
    return this.entries();
  }

  [Symbol.for('nodejs.util.inspect.custom')]() {
    const record: Record<string, string[] | string> = {};
    this.forEach((value, key) => {
      if (key === 'set-cookie') {
        record['set-cookie'] = this._setCookies || [];
      } else {
        record[key] = value?.includes(',') ? value.split(',').map(el => el.trim()) : value;
      }
    });
    return `Headers ${inspect(record)}`;
  }
}
