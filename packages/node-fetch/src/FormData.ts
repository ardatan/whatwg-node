import { Buffer } from 'node:buffer';
import { PonyfillBlob } from './Blob.js';
import { PonyfillFile } from './File.js';
import { PonyfillIteratorObject } from './IteratorObject.js';
import { PonyfillReadableStream } from './ReadableStream.js';

export class PonyfillFormData implements FormData {
  private map = new Map<string, FormDataEntryValue[]>();
  // Entries in the order they were added, which iteration follows
  private list: [string, FormDataEntryValue][] = [];

  append(name: string, value: string): void;
  append(name: string, value: PonyfillBlob, fileName?: string): void;
  append(name: string, value: PonyfillBlob | string, fileName?: string): void {
    // Normalize first, so that a value that throws leaves the form unchanged
    const entry: FormDataEntryValue = isBlob(value)
      ? getNormalizedFile(name, value, fileName)
      : value;
    let values = this.map.get(name);
    if (!values) {
      values = [];
      this.map.set(name, values);
    }
    values.push(entry);
    this.list.push([name, entry]);
  }

  delete(name: string): void {
    if (this.map.delete(name)) {
      this.list = this.list.filter(entry => entry[0] !== name);
    }
  }

  get(name: string): FormDataEntryValue | null {
    const values = this.map.get(name);
    return values ? values[0] : null;
  }

  getAll(name: string): FormDataEntryValue[] {
    // A copy, so that changing the result does not change the form
    return this.map.get(name)?.slice() ?? [];
  }

  has(name: string): boolean {
    return this.map.has(name);
  }

  set(name: string, value: string): void;
  set(name: string, value: PonyfillBlob, fileName?: string): void;
  set(name: string, value: PonyfillBlob | string, fileName?: string): void {
    const entry: FormDataEntryValue = isBlob(value)
      ? getNormalizedFile(name, value, fileName)
      : value;
    if (this.map.has(name)) {
      // The first entry of this name is replaced in place and the others are removed
      let replaced = false;
      this.list = this.list.filter(item => {
        if (item[0] !== name) {
          return true;
        }
        if (replaced) {
          return false;
        }
        item[1] = entry;
        replaced = true;
        return true;
      });
    } else {
      this.list.push([name, entry]);
    }
    this.map.set(name, [entry]);
  }

  [Symbol.iterator](): FormDataIterator<[string, FormDataEntryValue]> {
    return this._entries();
  }

  *_entries(): FormDataIterator<[string, FormDataEntryValue]> {
    for (let i = 0; i < this.list.length; i++) {
      const [key, value] = this.list[i];
      yield [key, value];
    }
  }

  entries(): FormDataIterator<[string, FormDataEntryValue]> {
    return new PonyfillIteratorObject(this._entries(), 'FormDataIterator');
  }

  *_keys(): IterableIterator<string> {
    for (let i = 0; i < this.list.length; i++) {
      yield this.list[i][0];
    }
  }

  keys(): FormDataIterator<string> {
    return new PonyfillIteratorObject(this._keys(), 'FormDataIterator');
  }

  *_values(): IterableIterator<FormDataEntryValue> {
    for (let i = 0; i < this.list.length; i++) {
      yield this.list[i][1];
    }
  }

  values(): FormDataIterator<FormDataEntryValue> {
    return new PonyfillIteratorObject(this._values(), 'FormDataIterator');
  }

  forEach(callback: (value: FormDataEntryValue, key: string, parent: this) => void): void {
    for (const [key, value] of this) {
      callback(value, key, this);
    }
  }
}

/**
 * HTML `multipart/form-data` replaces CR, LF and `"` in field names and filenames.
 * https://html.spec.whatwg.org/multipage/form-control-infrastructure.html#multipart-form-data
 */
export function escapeFormDataName(name: string): string {
  return name.replace(/\n/g, '%0A').replace(/\r/g, '%0D').replace(/"/g, '%22');
}

/** Reverse the `%0A`, `%0D` and `%22` escapes written by {@link escapeFormDataName}. */
export function unescapeFormDataName(name: string): string {
  return name.replace(/%0A/gi, '\n').replace(/%0D/gi, '\r').replace(/%22/g, '"');
}

/** Field names normalize bare CR/LF to CRLF before escaping, matching the HTML form encoding steps. */
function escapeFormDataFieldName(name: string): string {
  return escapeFormDataName(name.replace(/\r?\n|\r/g, '\r\n'));
}

/**
 * File API drops a Blob type that contains characters outside U+0020 to U+007E.
 * An empty or dropped type is written as `application/octet-stream`.
 */
function getMultipartContentType(type: string | undefined): string {
  if (!type) {
    return 'application/octet-stream';
  }
  for (let i = 0; i < type.length; i++) {
    const code = type.charCodeAt(i);
    if (code < 0x20 || code > 0x7e) {
      return 'application/octet-stream';
    }
  }
  return type;
}

export function getStreamFromFormData(
  formData: FormData,
  boundary = '---',
): PonyfillReadableStream<Uint8Array> {
  let entriesIterator: FormDataIterator<[string, FormDataEntryValue]>;
  let sentInitialHeader = false;
  let currentAsyncIterator: AsyncIterator<Uint8Array> | undefined;
  let hasBefore = false;
  function handleNextEntry(controller: ReadableStreamController<Buffer>) {
    const { done, value } = entriesIterator.next();
    if (done) {
      controller.enqueue(Buffer.from(`\r\n--${boundary}--\r\n`));
      return controller.close();
    }
    if (hasBefore) {
      controller.enqueue(Buffer.from(`\r\n--${boundary}\r\n`));
    }
    if (value) {
      const [key, blobOrString] = value;
      if (typeof blobOrString === 'string') {
        controller.enqueue(
          Buffer.from(
            `Content-Disposition: form-data; name="${escapeFormDataFieldName(key)}"\r\n\r\n`,
          ),
        );
        controller.enqueue(Buffer.from(blobOrString));
      } else {
        let filenamePart = '';
        if (blobOrString.name) {
          filenamePart = `; filename="${escapeFormDataName(blobOrString.name)}"`;
        }
        controller.enqueue(
          Buffer.from(
            `Content-Disposition: form-data; name="${escapeFormDataFieldName(key)}"${filenamePart}\r\n`,
          ),
        );
        controller.enqueue(
          Buffer.from(`Content-Type: ${getMultipartContentType(blobOrString.type)}\r\n\r\n`),
        );
        const entryStream = blobOrString.stream();
        currentAsyncIterator = entryStream[Symbol.asyncIterator]();
      }
      hasBefore = true;
    }
  }
  return new PonyfillReadableStream<Buffer>({
    start: () => {
      entriesIterator = formData.entries();
    },
    pull: controller => {
      if (!sentInitialHeader) {
        sentInitialHeader = true;
        return controller.enqueue(Buffer.from(`--${boundary}\r\n`));
      }
      if (currentAsyncIterator) {
        return currentAsyncIterator.next().then(({ done, value }) => {
          if (done) {
            currentAsyncIterator = undefined;
          }
          if (value) {
            return controller.enqueue(value);
          } else {
            return handleNextEntry(controller);
          }
        });
      }
      return handleNextEntry(controller);
    },
    cancel: err => {
      entriesIterator?.return?.(err);
      currentAsyncIterator?.return?.(err);
    },
  });
}

function getNormalizedFile(name: string, blob: PonyfillBlob, fileName?: string) {
  Object.defineProperty(blob as PonyfillFile, 'name', {
    configurable: true,
    enumerable: true,
    value: fileName || blob.name || name,
  });
  return blob as PonyfillFile;
}

function isBlob(value: any): value is PonyfillBlob {
  return value?.arrayBuffer != null;
}
