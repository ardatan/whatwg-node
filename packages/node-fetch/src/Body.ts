/* eslint-disable @typescript-eslint/ban-ts-comment */
import { Buffer } from 'node:buffer';
import { randomUUID } from 'node:crypto';
import { addAbortSignal, Readable } from 'node:stream';
import { Busboy, BusboyFileStream } from '@fastify/busboy';
import { handleMaybePromise, MaybePromise } from '@whatwg-node/promise-helpers';
import { hasArrayBufferMethod, hasBufferMethod, hasBytesMethod, PonyfillBlob } from './Blob.js';
import { PonyfillFile } from './File.js';
import { getStreamFromFormData, PonyfillFormData, unescapeFormDataName } from './FormData.js';
import { PonyfillReadableStream } from './ReadableStream.js';
import { fakePromise, isArrayBufferView } from './utils.js';

enum BodyInitType {
  ReadableStream = 'ReadableStream',
  Blob = 'Blob',
  FormData = 'FormData',
  String = 'String',
  Readable = 'Readable',
  Buffer = 'Buffer',
  AsyncIterable = 'AsyncIterable',
}

export type BodyPonyfillInit =
  | XMLHttpRequestBodyInit
  | Readable
  | PonyfillReadableStream<Uint8Array>
  | AsyncIterable<Uint8Array>;

export interface FormDataLimits {
  /* Max field name size (in bytes). Default: 100. */
  fieldNameSize?: number;
  /* Max field value size (in bytes). Default: 1MB. */
  fieldSize?: number;
  /* Max number of fields. Default: Infinity. */
  fields?: number;
  /* For multipart forms, the max file size (in bytes). Default: Infinity. */
  fileSize?: number;
  /* For multipart forms, the max number of file fields. Default: Infinity. */
  files?: number;
  /* For multipart forms, the max number of parts (fields + files). Default: Infinity. */
  parts?: number;
  /* For multipart forms, the max number of header key-value pairs to parse. Default: 2000. */
  headerSize?: number;
}

export interface PonyfillBodyOptions {
  formDataLimits?: FormDataLimits;
  signal?: AbortSignal | undefined;
}

export class PonyfillBody<TJSON = any> implements Body {
  bodyUsed = false;
  protected _contentType: string | null = null;
  protected _contentLength: number | null = null;

  // Accessors, so that a Node.js request can fill these in when they are first read
  get contentType(): string | null {
    this._loadDeferredContentHeaders();
    return this._contentType;
  }

  set contentType(value: string | null) {
    this._loadDeferredContentHeaders();
    this._contentType = value;
  }

  get contentLength(): number | null {
    this._loadDeferredContentHeaders();
    return this._contentLength;
  }

  set contentLength(value: number | null) {
    this._loadDeferredContentHeaders();
    this._contentLength = value;
  }

  constructor(
    private bodyInit: BodyPonyfillInit | null,
    protected options: PonyfillBodyOptions = NO_OPTIONS,
  ) {
    this._signal = options.signal;
    // Fill the fields directly, so a body needs no intermediate object
    if (bodyInit == null) {
      return;
    }
    if (typeof bodyInit === 'string') {
      this.bodyType = BodyInitType.String;
      this._contentType = 'text/plain;charset=UTF-8';
      this._contentLength = Buffer.byteLength(bodyInit);
      return;
    }
    if (Buffer.isBuffer(bodyInit)) {
      this.bodyType = BodyInitType.Buffer;
      this._contentLength = bodyInit.length;
      this._buffer = bodyInit as Buffer<ArrayBuffer>;
      return;
    }
    if (isArrayBufferView(bodyInit)) {
      this.bodyType = BodyInitType.Buffer;
      this._contentLength = bodyInit.byteLength;
      this._buffer = Buffer.from(bodyInit.buffer, bodyInit.byteOffset, bodyInit.byteLength);
      return;
    }
    if (bodyInit instanceof PonyfillReadableStream && bodyInit.readable != null) {
      this.bodyType = BodyInitType.ReadableStream;
      return;
    }
    // A Blob comes first, and a Readable is never an ArrayBuffer
    if (bodyInit instanceof Readable && !isBlob(bodyInit)) {
      this.bodyType = BodyInitType.Readable;
      return;
    }
    this.initOtherBody(bodyInit);
  }

  private initOtherBody(bodyInit: BodyPonyfillInit) {
    if (isBlob(bodyInit)) {
      const blob = bodyInit as PonyfillBlob;
      this.bodyType = BodyInitType.Blob;
      this._contentType = bodyInit.type;
      this._contentLength = bodyInit.size;
      this._bodyFactory = () => blob.stream();
      return;
    }
    if (bodyInit instanceof ArrayBuffer) {
      this.bodyType = BodyInitType.Buffer;
      this._contentLength = bodyInit.byteLength;
      this._buffer = Buffer.from(bodyInit, undefined, bodyInit.byteLength);
      return;
    }
    if (isURLSearchParams(bodyInit)) {
      // Serialize once, so that it is read and sent like any other string body
      const text = bodyInit.toString();
      this.bodyInit = text;
      this.bodyType = BodyInitType.String;
      this._contentType = 'application/x-www-form-urlencoded;charset=UTF-8';
      this._contentLength = Buffer.byteLength(text);
      return;
    }
    if (isFormData(bodyInit)) {
      // It always has the same length, so a FormData body keeps its size when it is sent again
      const boundary = randomUUID();
      this.bodyType = BodyInitType.FormData;
      this._contentType = `multipart/form-data; boundary=${boundary}`;
      this._bodyFactory = () => getStreamFromFormData(bodyInit, boundary);
      return;
    }
    if (isReadableStream(bodyInit)) {
      this._bodyFactory = () => new PonyfillReadableStream(bodyInit);
      return;
    }
    if ((bodyInit as any)[Symbol.iterator] || (bodyInit as any)[Symbol.asyncIterator]) {
      this.bodyType = BodyInitType.AsyncIterable;
      this._bodyFactory = () =>
        new PonyfillReadableStream(Readable.from(bodyInit as AsyncIterable<Uint8Array>));
      return;
    }
    throw new Error('Unknown body type');
  }

  private bodyType?: BodyInitType | undefined;

  private _bodyFactory: (() => PonyfillReadableStream<Uint8Array> | null) | undefined;
  private _generatedBody: PonyfillReadableStream<Uint8Array> | null = null;
  private _bodyProxy: PonyfillReadableStream<Uint8Array<ArrayBuffer>> | null = null;
  private _bodyProxyReadable: Readable | null = null;
  private _buffer?: Buffer<ArrayBuffer> | undefined;
  _signal?: AbortSignal | undefined;

  /** Fills `contentType` and `contentLength` when they were left for later. */
  protected _loadDeferredContentHeaders() {}

  /** Creates `_signal` when it was left for later. */
  _loadDeferredSignal() {}

  private generateBody(): PonyfillReadableStream<Uint8Array> | null {
    if (this._generatedBody?.readable?.destroyed && this._buffer) {
      this._generatedBody.readable = Readable.from(this._buffer);
    }
    if (this._generatedBody) {
      return this._generatedBody;
    }
    const body = this._bodyFactory ? this._bodyFactory() : this.createBody();

    this._generatedBody = body;

    return body;
  }

  private createBody(): PonyfillReadableStream<Uint8Array> | null {
    switch (this.bodyType) {
      case BodyInitType.String:
        return new PonyfillReadableStream<Uint8Array>(
          Readable.from(Buffer.from(this.bodyInit as string, 'utf-8')),
        );
      case BodyInitType.Buffer:
        return new PonyfillReadableStream<Uint8Array>(Readable.from(this._buffer!));
      case BodyInitType.ReadableStream:
        return this.bodyInit as PonyfillReadableStream<Uint8Array>;
      case BodyInitType.Readable:
        return new PonyfillReadableStream<Uint8Array>(this.bodyInit as Readable);
      default:
        return null;
    }
  }

  protected handleContentLengthHeader(this: PonyfillBody & { headers: Headers }, forceSet = false) {
    const contentTypeInHeaders = this.headers.get('content-type');
    if (!contentTypeInHeaders) {
      if (this._contentType) {
        this.headers.set('content-type', this._contentType);
      }
    } else {
      this._contentType = contentTypeInHeaders;
    }

    const contentLengthInHeaders = this.headers.get('content-length');

    if (forceSet && this.bodyInit == null && !contentLengthInHeaders) {
      this._contentLength = 0;
      this.headers.set('content-length', '0');
    }

    if (!contentLengthInHeaders) {
      if (this._contentLength) {
        this.headers.set('content-length', this._contentLength.toString());
      }
    } else {
      this._contentLength = parseInt(contentLengthInHeaders, 10);
    }
  }

  public get body(): PonyfillReadableStream<Uint8Array<ArrayBuffer>> | null {
    const _body = this.generateBody();
    if (_body != null) {
      const ponyfillReadableStream = _body;
      const readable = _body.readable;
      // Reuse the Proxy while the underlying Node readable is unchanged;
      // recreating it on every `body` access allocates a new Proxy + trap.
      if (this._bodyProxy != null && this._bodyProxyReadable === readable) {
        return this._bodyProxy;
      }
      const proxy = new Proxy(_body.readable as any, {
        get(_, prop) {
          if (prop in ponyfillReadableStream) {
            const ponyfillReadableStreamProp: any = (ponyfillReadableStream as any)[prop];
            if (typeof ponyfillReadableStreamProp === 'function') {
              return ponyfillReadableStreamProp.bind(ponyfillReadableStream);
            }
            return ponyfillReadableStreamProp;
          }
          if (prop in readable) {
            const readableProp: any = (readable as any)[prop];
            if (typeof readableProp === 'function') {
              return readableProp.bind(readable);
            }
            return readableProp;
          }
        },
      }) as PonyfillReadableStream<Uint8Array<ArrayBuffer>>;
      this._bodyProxy = proxy;
      this._bodyProxyReadable = readable;
      return proxy;
    }
    return null;
  }

  _chunks: MaybePromise<Uint8Array<ArrayBuffer>[]> | null = null;

  _doCollectChunksFromReadableJob() {
    if (this.bodyType === BodyInitType.AsyncIterable) {
      if (Array.fromAsync) {
        return handleMaybePromise(
          () => Array.fromAsync(this.bodyInit as AsyncIterable<Uint8Array<ArrayBuffer>>),
          chunks => {
            this._chunks = chunks;
            return this._chunks;
          },
        );
      }
      const iterator = (this.bodyInit as AsyncIterable<Uint8Array<ArrayBuffer>>)[
        Symbol.asyncIterator
      ]();
      const chunks: Uint8Array<ArrayBuffer>[] = [];
      const collectValue = (): MaybePromise<Uint8Array<ArrayBuffer>[]> =>
        handleMaybePromise(
          () => iterator.next(),
          ({ value, done }) => {
            if (value) {
              chunks.push(value);
            }
            if (!done) {
              return collectValue();
            }
            this._chunks = chunks;
            return this._chunks;
          },
        );
      return collectValue();
    }
    const _body = this.generateBody();
    if (!_body) {
      this._chunks = [];
      return fakePromise(this._chunks);
    }
    if (_body.readable.destroyed) {
      // The stream emits its error only once, so a late read has to look it up.
      if (_body.readable.errored != null) {
        return Promise.reject(_body.readable.errored);
      }
      return fakePromise((this._chunks = []));
    }
    const chunks: Uint8Array<ArrayBuffer>[] = [];
    return new Promise<Uint8Array<ArrayBuffer>[]>((resolve, reject) => {
      _body.readable.on('data', chunk => {
        chunks.push(chunk);
      });
      _body.readable.once('error', reject);
      _body.readable.once('end', () => {
        resolve((this._chunks = chunks));
      });
    });
  }

  _collectChunksFromReadable() {
    if (this._chunks) {
      return fakePromise(this._chunks);
    }
    this._chunks ||= this._doCollectChunksFromReadableJob();
    return this._chunks;
  }

  _blob: PonyfillBlob | null = null;

  blob(): Promise<PonyfillBlob> {
    if (this._blob) {
      return fakePromise(this._blob);
    }
    this._loadDeferredContentHeaders();
    if (this.bodyType === BodyInitType.String) {
      this._text = this.bodyInit as string;
      this._blob = new PonyfillBlob([this._text], {
        type: this._contentType || 'text/plain;charset=UTF-8',
        size: this._contentLength,
      });
    }
    if (this.bodyType === BodyInitType.Blob) {
      this._blob = this.bodyInit as PonyfillBlob;
      return fakePromise(this._blob);
    }
    if (this._buffer) {
      this._blob = new PonyfillBlob([this._buffer], {
        type: this._contentType || '',
        size: this._contentLength,
      });
      return fakePromise(this._blob);
    }
    return fakePromise(
      handleMaybePromise(
        () => this._collectChunksFromReadable(),
        chunks => {
          this._blob = new PonyfillBlob(chunks, {
            type: this._contentType || '',
            size: this._contentLength,
          });
          return this._blob;
        },
      ),
    );
  }

  _formData: PonyfillFormData | null = null;

  formData(opts?: { formDataLimits: FormDataLimits }): Promise<PonyfillFormData> {
    if (this._formData) {
      return fakePromise(this._formData);
    }
    if (this.bodyType === BodyInitType.FormData) {
      this._formData = this.bodyInit as PonyfillFormData;
      return fakePromise(this._formData);
    }
    this._formData = new PonyfillFormData();
    const _body = this.generateBody();
    if (_body == null) {
      return fakePromise(this._formData);
    }
    const formDataLimits = {
      ...this.options.formDataLimits,
      ...opts?.formDataLimits,
    };
    this._loadDeferredContentHeaders();
    const decodeMultipartNames = isMultipartFormData(this._contentType);
    return new Promise((resolve, reject) => {
      const stream = this.body?.readable;
      if (!stream) {
        return reject(new Error('No stream available'));
      }
      const fail = (err: unknown) => {
        // Do not hand out the incomplete form on the next call
        this._formData = null;
        reject(err);
      };
      if (stream.errored != null) {
        return fail(stream.errored);
      }

      // form data file that is currently being processed, it's
      // important to keep track of it in case the stream ends early
      let currFile: BusboyFileStream | null = null;

      const bb = new Busboy({
        headers: {
          'content-length':
            typeof this._contentLength === 'number'
              ? this._contentLength.toString()
              : this._contentLength || '',
          'content-type': this._contentType || '',
        },
        limits: formDataLimits,
        defCharset: 'utf-8',
      });

      this._loadDeferredSignal();
      if (this._signal) {
        addAbortSignal(this._signal, bb);
      }

      // A file is ready only when its stream closes, which can be after later fields, so entries
      // keep the slot of their part and are appended once every earlier part is ready
      const entries: ((() => void) | undefined)[] = [];
      let appended = 0;
      const appendReadyEntries = () => {
        while (appended < entries.length && entries[appended]) {
          entries[appended++]!();
        }
      };
      let completed = false;
      const complete = (err: unknown) => {
        if (completed) return;
        completed = true;
        stream!.unpipe(bb);
        bb.destroy();
        if (currFile) {
          currFile.destroy();
          currFile = null;
        }
        // On an abort the parser can fail with its own AbortError before the stream does
        const interruption =
          stream.errored ?? (err && this._signal?.aborted ? this._signal.reason : null);
        if (interruption != null) {
          fail(interruption);
        } else if (err) {
          reject(err);
        } else {
          // no error occured, this is a successful end/complete/finish
          resolve(this._formData!);
        }
      };

      // we dont need to listen to the stream close event because bb will close or error when necessary
      // stream.on('close', complete);

      // stream can be aborted, for example
      stream.on('error', complete);

      bb.on('field', (name, value, fieldnameTruncated, valueTruncated) => {
        if (fieldnameTruncated) {
          return complete(
            new Error(`Field name size exceeded: ${formDataLimits?.fieldNameSize} bytes`),
          );
        }
        if (valueTruncated) {
          return complete(
            new Error(`Field value size exceeded: ${formDataLimits?.fieldSize} bytes`),
          );
        }
        entries.push(() =>
          this._formData!.append(decodeParsedFormDataName(name, decodeMultipartNames), value),
        );
        appendReadyEntries();
      });

      bb.on('file', (name, fileStream, filename, _transferEncoding, mimeType) => {
        currFile = fileStream;
        const index = entries.push(undefined) - 1;
        const chunks: BlobPart[] = [];
        fileStream.on('data', chunk => {
          chunks.push(chunk);
        });
        fileStream.on('error', complete);
        fileStream.on('limit', () => {
          complete(new Error(`File size limit exceeded: ${formDataLimits?.fileSize} bytes`));
        });
        fileStream.on('close', () => {
          if (fileStream.truncated) {
            complete(new Error(`File size limit exceeded: ${formDataLimits?.fileSize} bytes`));
          }
          currFile = null;
          const fileName =
            typeof filename === 'string'
              ? decodeParsedFormDataName(filename, decodeMultipartNames)
              : filename;
          const file = new PonyfillFile(chunks, fileName, { type: mimeType });
          entries[index] = () =>
            this._formData!.append(decodeParsedFormDataName(name, decodeMultipartNames), file);
          appendReadyEntries();
        });
      });

      bb.on('fieldsLimit', () => {
        complete(new Error(`Fields limit exceeded: ${formDataLimits?.fields}`));
      });
      bb.on('filesLimit', () => {
        complete(new Error(`Files limit exceeded: ${formDataLimits?.files}`));
      });
      bb.on('partsLimit', () => {
        complete(new Error(`Parts limit exceeded: ${formDataLimits?.parts}`));
      });
      bb.on('end', complete);
      bb.on('finish', complete);
      bb.on('close', complete);
      bb.on('error', complete);

      stream.pipe(bb);
    });
  }

  buffer(): Promise<Buffer<ArrayBuffer>> {
    if (this._buffer) {
      return fakePromise(this._buffer);
    }
    if (this._text) {
      this._buffer = Buffer.from(this._text, 'utf-8');
      return fakePromise(this._buffer);
    }
    if (this.bodyType === BodyInitType.String) {
      return this.text().then(text => {
        this._text = text;
        this._buffer = Buffer.from(text, 'utf-8');
        return this._buffer;
      });
    }
    if (this.bodyType === BodyInitType.Blob) {
      if (hasBufferMethod(this.bodyInit)) {
        return this.bodyInit.buffer().then(buf => {
          this._buffer = buf;
          return this._buffer;
        });
      }
      if (hasBytesMethod(this.bodyInit)) {
        return this.bodyInit.bytes().then(bytes => {
          this._buffer = Buffer.from(bytes);
          return this._buffer;
        });
      }
      if (hasArrayBufferMethod(this.bodyInit)) {
        return this.bodyInit.arrayBuffer().then(buf => {
          this._buffer = Buffer.from(buf, undefined, buf.byteLength);
          return this._buffer;
        });
      }
    }
    return fakePromise(
      handleMaybePromise(
        () => this._collectChunksFromReadable(),
        chunks => {
          if (chunks.length === 1) {
            this._buffer = chunks[0] as Buffer<ArrayBuffer>;
            return this._buffer;
          }
          this._buffer = Buffer.concat(chunks);
          return this._buffer;
        },
      ),
    );
  }

  bytes(): Promise<Uint8Array<ArrayBuffer>> {
    return this.buffer();
  }

  arrayBuffer(): Promise<ArrayBuffer> {
    // @ts-ignore - Mismatch between Buffer and ArrayBuffer
    return this.buffer();
  }

  _json: TJSON | null = null;

  json(): Promise<TJSON> {
    if (this._json) {
      return fakePromise(this._json);
    }
    return this.text().then(text => {
      try {
        this._json = JSON.parse(text);
      } catch (e) {
        if (e instanceof SyntaxError) {
          e.message += `, "${text}" is not valid JSON`;
        }
        throw e;
      }
      return this._json!;
    });
  }

  _text: string | null = null;

  text(): Promise<string> {
    if (this._text) {
      return fakePromise(this._text);
    }
    if (this.bodyType === BodyInitType.String) {
      this._text = this.bodyInit as string;
      return fakePromise(this._text);
    }
    return this.buffer().then(buffer => {
      // UTF-8 decode skips a leading byte order mark
      const start = buffer[0] === 0xef && buffer[1] === 0xbb && buffer[2] === 0xbf ? 3 : 0;
      this._text = buffer.toString('utf-8', start);
      return this._text;
    });
  }
}

const NO_OPTIONS: PonyfillBodyOptions = {};

function isMultipartFormData(contentType: string | null): boolean {
  return contentType?.split(';', 1)[0].trim().toLowerCase() === 'multipart/form-data';
}

function decodeParsedFormDataName(name: string, decodeMultipartNames: boolean): string {
  return decodeMultipartNames && typeof name === 'string' ? unescapeFormDataName(name) : name;
}

function isFormData(value: any): value is FormData {
  return value?.forEach != null;
}

function isBlob(value: any): value is Blob {
  return value?.stream != null && typeof value.stream === 'function';
}

function isURLSearchParams(value: any): value is URLSearchParams {
  return value?.sort != null;
}

function isReadableStream(value: any): value is ReadableStream {
  return value?.getReader != null;
}
