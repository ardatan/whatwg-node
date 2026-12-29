import { Blob as NodeBlob } from 'node:buffer';
import { describe, expect, it } from '@jest/globals';
import { PonyfillBlob } from '../src/Blob.js';
import { PonyfillFile } from '../src/File.js';
import { PonyfillFormData } from '../src/FormData.js';
import { PonyfillRequest } from '../src/Request.js';
import { PonyfillResponse } from '../src/Response.js';
import { PonyfillURLSearchParams } from '../src/URLSearchParams.js';

describe('Form Data', () => {
  it('Consume empty URLSearchParams as PonyfillFormData', async () => {
    const res = new PonyfillResponse(new PonyfillURLSearchParams());
    const fd = await res.formData();

    expect(fd).toBeInstanceOf(PonyfillFormData);
  });

  it('Consume empty URLSearchParams as PonyfillFormData', async () => {
    const req = new PonyfillRequest('about:blank', {
      method: 'POST',
      body: new PonyfillURLSearchParams(),
    });
    const fd = await req.formData();

    expect(fd).toBeInstanceOf(PonyfillFormData);
  });

  it('Consume empty PonyfillResponse.formData() as PonyfillFormData', async () => {
    const res = new PonyfillResponse(new PonyfillFormData());
    const fd = await res.formData();

    expect(fd).toBeInstanceOf(PonyfillFormData);
  });

  it('Consume empty PonyfillRequest.formData() as PonyfillFormData', async () => {
    const req = new PonyfillRequest('about:blank', {
      method: 'POST',
      body: new PonyfillFormData(),
    });
    const fd = await req.formData();

    expect(fd).toBeInstanceOf(PonyfillFormData);
  });

  it('Consume URLSearchParams with entries as PonyfillFormData', async () => {
    const res = new PonyfillResponse(new PonyfillURLSearchParams({ foo: 'bar' }));
    const fd = await res.formData();

    expect(fd.get('foo')).toBe('bar');
  });

  it('should return a length for empty form-data', async () => {
    const form = new PonyfillFormData();
    const ab = await new PonyfillRequest('http://a', {
      method: 'post',
      body: form,
    }).bytes();

    expect(ab.byteLength >= 15).toBe(true);
  });

  it("should add a PonyfillBlob field's size to the PonyfillFormData length", async () => {
    const form = new PonyfillFormData();
    const string = 'Hello, world!';
    form.set('field', string);
    const fd = await new PonyfillRequest('about:blank', { method: 'POST', body: form }).formData();
    expect(fd.get('field')).toBe(string);
  });

  it('should return a length for a PonyfillBlob field', async () => {
    const form = new PonyfillFormData();
    const blob = new PonyfillBlob(['Hello, world!'], { type: 'text/plain' });
    form.set('PonyfillBlob', blob);

    const fd = await new PonyfillResponse(form).formData();

    expect((fd.get('PonyfillBlob') as Blob).size).toBe(13);
  });

  it('should parse fields correctly', async () => {
    const formData = new PonyfillFormData();
    formData.append('greetings', 'Hello world!');
    formData.append('bye', 'Goodbye world!');
    const request = new PonyfillRequest('http://localhost:8080', {
      method: 'POST',
      body: formData,
    });
    const formdata = await request.formData();
    expect(formdata.get('greetings')).toBe('Hello world!');
    expect(formdata.get('bye')).toBe('Goodbye world!');
  });
  it('should parse and receive text files correctly', async () => {
    const formData = new PonyfillFormData();
    const greetingsFile = new PonyfillFile(['Hello world!'], 'greetings.txt', {
      type: 'text/plain',
    });
    const byeFile = new PonyfillFile(['Goodbye world!'], 'bye.txt', { type: 'text/plain' });
    formData.append('greetings', greetingsFile);
    formData.append('bye', byeFile);
    const request = new PonyfillRequest('http://localhost:8080', {
      method: 'POST',
      body: formData,
    });
    const formdata = await request.formData();
    const receivedGreetingsFile = formdata.get('greetings') as File;
    const receivedGreetingsText = await receivedGreetingsFile.text();
    expect(receivedGreetingsText).toBe('Hello world!');
    const receivedByeFile = formdata.get('bye') as File;
    const receivedByeText = await receivedByeFile.text();
    expect(receivedByeText).toBe('Goodbye world!');
  });
  it('should handle file limits', async () => {
    const formData = new PonyfillFormData();
    const greetingsFile = new PonyfillFile(['Hello world!'], 'greetings.txt', {
      type: 'text/plain',
    });
    formData.append('greetings', greetingsFile);
    const proxyRequest = new PonyfillRequest('http://localhost:8080', {
      method: 'POST',
      body: formData,
      formDataLimits: {
        fileSize: 1,
      },
    });
    const formDataInText = await proxyRequest.text();
    const contentType = proxyRequest.headers.get('content-type')!;
    const requestWillParse = new PonyfillRequest('http://localhost:8080', {
      method: 'POST',
      body: formDataInText,
      headers: {
        'content-type': contentType,
      },
      formDataLimits: {
        fileSize: 1,
      },
    });
    const err = await requestWillParse.formData().catch(e => e);
    expect(err).toBeInstanceOf(Error);
    expect(err).toHaveProperty('message', 'File size limit exceeded: 1 bytes');
  });
  it('encodes FormData with a fixed-length boundary', async () => {
    const formData = new PonyfillFormData();
    formData.append('name', 'value');
    const first = new PonyfillRequest('http://localhost:8080', {
      method: 'POST',
      body: formData,
    });
    const second = new PonyfillRequest('http://localhost:8080', {
      method: 'POST',
      body: formData,
    });
    const firstText = await first.text();
    const secondText = await second.text();
    const firstBoundary = first.headers.get('content-type')?.split('boundary=')[1];
    const secondBoundary = second.headers.get('content-type')?.split('boundary=')[1];

    expect(firstBoundary).toHaveLength(36);
    expect(secondBoundary).toHaveLength(36);
    expect(firstBoundary).not.toBe(secondBoundary);
    expect(Buffer.byteLength(firstText)).toBe(Buffer.byteLength(secondText));
  });
  it('support native Blob', async () => {
    const formData = new PonyfillFormData();
    const blob = new NodeBlob(['Hello world!'], { type: 'text/plain' });
    formData.append('greetings', blob as any);
    const request = new PonyfillRequest('http://localhost:8080', {
      method: 'POST',
      body: formData,
    });
    const requestText = await request.text();
    expect(requestText).toContain(`Content-Disposition: form-data; name="greetings"`);
    expect(requestText).toContain(`Content-Type: text/plain`);
    expect(requestText).toContain(`Hello world!`);
  });
  if (globalThis.File) {
    it('support native File', async () => {
      const formData = new PonyfillFormData();
      const file = new globalThis.File(['Hello world!'], 'greetings.txt', { type: 'text/plain' });
      formData.append('greetings', file as any);
      const request = new PonyfillRequest('http://localhost:8080', {
        method: 'POST',
        body: formData,
      });
      const requestText = await request.text();
      expect(requestText).toContain(`Content-Disposition: form-data; name="greetings"`);
      expect(requestText).toContain(`Content-Type: text/plain`);
      expect(requestText).toContain(`Hello world!`);
    });
  }

  it('escapes CR, LF and quotes in multipart field names and filenames', async () => {
    const formData = new PonyfillFormData();
    formData.append('say "hello"\r\nagain', 'value');
    formData.append(
      'upload',
      new PonyfillFile(['file-body'], 'a"b\r\nc.txt', { type: 'text/plain' }),
    );
    const request = new PonyfillRequest('http://localhost:8080', {
      method: 'POST',
      body: formData,
    });
    const requestText = await request.text();

    expect(requestText).toContain(
      'Content-Disposition: form-data; name="say %22hello%22%0D%0Aagain"',
    );
    expect(requestText).toContain(
      'Content-Disposition: form-data; name="upload"; filename="a%22b%0D%0Ac.txt"',
    );
    expect(requestText).not.toContain('name="say "hello""');
    expect(requestText).not.toContain('filename="a"b');
  });

  it('round-trips escaped field names and filenames through formData()', async () => {
    const formData = new PonyfillFormData();
    const fieldName = 'say "hello"';
    const fileName = 'a"b.txt';
    formData.append(fieldName, 'value');
    formData.append('upload', new PonyfillFile(['file-body'], fileName, { type: 'text/plain' }));

    const serialized = new PonyfillRequest('http://localhost:8080', {
      method: 'POST',
      body: formData,
    });
    const parsed = await new PonyfillRequest('http://localhost:8080', {
      method: 'POST',
      body: await serialized.text(),
      headers: {
        'content-type': serialized.headers.get('content-type')!,
      },
    }).formData();

    expect(parsed.get(fieldName)).toBe('value');
    const file = parsed.get('upload') as File;
    expect(file.name).toBe(fileName);
    expect(await file.text()).toBe('file-body');
  });

  it('decodes %22, %0D and %0A in parsed multipart names', async () => {
    const body =
      '--B\r\n' +
      'Content-Disposition: form-data; name="say%20%22hi%22"\r\n' +
      '\r\n' +
      'value\r\n' +
      '--B\r\n' +
      'Content-Disposition: form-data; name="upload"; filename="a%22b%0D%0Ac.txt"\r\n' +
      'Content-Type: text/plain\r\n' +
      '\r\n' +
      'file-body\r\n' +
      '--B--\r\n';
    const parsed = await new PonyfillRequest('http://localhost:8080', {
      method: 'POST',
      body,
      headers: {
        'content-type': 'multipart/form-data; boundary=B',
      },
    }).formData();

    // `%20` is left as-is: multipart names only reverse CR, LF and quote escapes.
    expect(parsed.get('say%20"hi"')).toBe('value');
    const file = parsed.get('upload') as File;
    expect(file.name).toBe('a"b\r\nc.txt');
    expect(await file.text()).toBe('file-body');
  });

  it('parses a multipart file part that has no filename', async () => {
    const body =
      '--B\r\n' +
      'Content-Disposition: form-data; name="upload"\r\n' +
      'Content-Type: application/octet-stream\r\n' +
      '\r\n' +
      'file-body\r\n' +
      '--B--\r\n';
    const parsed = await new PonyfillRequest('http://localhost:8080', {
      method: 'POST',
      body,
      headers: {
        'content-type': 'multipart/form-data; boundary=B',
      },
    }).formData();

    const file = parsed.get('upload') as File;
    expect(file).toBeTruthy();
    expect(await file.text()).toBe('file-body');
  });

  it('parses a multipart field that has no name', async () => {
    const body = '--B\r\nContent-Disposition: form-data\r\n\r\nfield-body\r\n--B--\r\n';
    const parsed = await new PonyfillRequest('http://localhost:8080', {
      method: 'POST',
      body,
      headers: {
        'content-type': 'multipart/form-data; boundary=B',
      },
    }).formData();

    expect([...parsed.values()]).toContain('field-body');
  });

  it('parses a multipart file that has no field name', async () => {
    const body =
      '--B\r\n' +
      'Content-Disposition: form-data; filename="a.txt"\r\n' +
      'Content-Type: text/plain\r\n' +
      '\r\n' +
      'file-body\r\n' +
      '--B--\r\n';
    const parsed = await new PonyfillRequest('http://localhost:8080', {
      method: 'POST',
      body,
      headers: {
        'content-type': 'multipart/form-data; boundary=B',
      },
    }).formData();

    const file = [...parsed.values()][0] as File;
    expect(file.name).toBe('a.txt');
    expect(await file.text()).toBe('file-body');
  });

  it('does not decode percent sequences in urlencoded field names', async () => {
    const params = new PonyfillURLSearchParams();
    params.append('a%22b', 'one');
    params.append('a"b', 'two');
    const parsed = await new PonyfillRequest('http://localhost:8080', {
      method: 'POST',
      body: params,
    }).formData();

    expect(parsed.get('a%22b')).toBe('one');
    expect(parsed.get('a"b')).toBe('two');
  });

  async function serializeFormData(formData: PonyfillFormData) {
    const serialized = new PonyfillRequest('http://localhost:8080', {
      method: 'POST',
      body: formData,
    });
    return {
      body: await serialized.text(),
      contentType: serialized.headers.get('content-type')!,
    };
  }

  async function parseSerializedFormData(
    body: string,
    contentType: string,
    parser: 'package' | 'node',
  ) {
    if (parser === 'node') {
      return new Response(body, {
        headers: {
          'content-type': contentType,
        },
      }).formData();
    }

    return new PonyfillRequest('http://localhost:8080', {
      method: 'POST',
      body,
      headers: {
        'content-type': contentType,
      },
    }).formData();
  }

  function expectSingleRole(parsed: FormData) {
    expect(parsed.getAll('role')).toEqual(['member']);
  }

  // Node's FormData parser decodes %22, %0D and %0A. Bun and Deno leave those sequences encoded.
  const nativeParserDecodesMultipartNames =
    typeof (globalThis as { Bun?: unknown }).Bun === 'undefined' &&
    typeof (globalThis as { Deno?: unknown }).Deno === 'undefined';

  function expectDecodedName(parser: 'package' | 'node') {
    return parser === 'package' || nativeParserDecodesMultipartNames;
  }

  it.each(['package', 'node'] as const)(
    'keeps a sibling field unchanged when a filename contains quotes or line breaks (%s parser)',
    async parser => {
      const fileName = 'a"\r\nContent-Disposition: form-data; name="role';
      const formData = new PonyfillFormData();
      formData.append('role', 'member');
      formData.append('avatar', new PonyfillFile(['admin'], fileName, { type: 'text/plain' }));

      const serialized = await serializeFormData(formData);
      const dispositionLines = serialized.body
        .split('\r\n')
        .filter(line => line.startsWith('Content-Disposition:'));

      expect(dispositionLines).toEqual([
        'Content-Disposition: form-data; name="role"',
        'Content-Disposition: form-data; name="avatar"; filename="a%22%0D%0AContent-Disposition: form-data; name=%22role"',
      ]);

      const parsed = await parseSerializedFormData(serialized.body, serialized.contentType, parser);
      expectSingleRole(parsed);
      const file = parsed.get('avatar') as File | null;
      // Deno's parser keeps the sibling field, but does not recover this file
      // under the original field name when the escaped filename contains a quote.
      if (parser === 'package' || file) {
        expect(file).toBeTruthy();
        if (expectDecodedName(parser)) {
          expect(file!.name).toBe(fileName);
        }
        expect(await file!.text()).toBe('admin');
      }
    },
  );

  it.each(['package', 'node'] as const)(
    'keeps a sibling field unchanged when a filename contains only a quote (%s parser)',
    async parser => {
      const formData = new PonyfillFormData();
      formData.append('role', 'member');
      formData.append('avatar', new PonyfillFile(['file-body'], 'a"b.txt', { type: 'text/plain' }));

      const serialized = await serializeFormData(formData);
      expect(serialized.body).toContain('filename="a%22b.txt"');
      expect(serialized.body).not.toContain('filename="a"b.txt"');

      const parsed = await parseSerializedFormData(serialized.body, serialized.contentType, parser);
      expectSingleRole(parsed);
      const file = parsed.get('avatar') as File;
      if (expectDecodedName(parser)) {
        expect(file.name).toBe('a"b.txt');
      }
      expect(await file.text()).toBe('file-body');
    },
  );

  it.each(['package', 'node'] as const)(
    'keeps a sibling field unchanged when a field name contains a line break (%s parser)',
    async parser => {
      const formData = new PonyfillFormData();
      formData.append('role', 'member');
      formData.append('note\r\nContent-Disposition: form-data; name="role', 'admin');

      const serialized = await serializeFormData(formData);
      const dispositionLines = serialized.body
        .split('\r\n')
        .filter(line => line.startsWith('Content-Disposition:'));

      expect(dispositionLines).toEqual([
        'Content-Disposition: form-data; name="role"',
        'Content-Disposition: form-data; name="note%0D%0AContent-Disposition: form-data; name=%22role"',
      ]);

      const parsed = await parseSerializedFormData(serialized.body, serialized.contentType, parser);
      expectSingleRole(parsed);
      if (expectDecodedName(parser)) {
        expect(parsed.get('note\r\nContent-Disposition: form-data; name="role')).toBe('admin');
      }
    },
  );

  it.each(['package', 'node'] as const)(
    'keeps a sibling field unchanged when a file content type contains a line break (%s parser)',
    async parser => {
      const formData = new PonyfillFormData();
      formData.append('role', 'member');
      formData.append(
        'avatar',
        new PonyfillFile(['admin'], 'avatar.txt', {
          type: 'text/plain\r\nContent-Disposition: form-data; name="role"\r\n\r\nadmin',
        }),
      );

      const serialized = await serializeFormData(formData);
      expect(serialized.body).toContain('Content-Type: application/octet-stream');
      expect(serialized.body).not.toContain(
        'Content-Disposition: form-data; name="role"\r\n\r\nadmin',
      );

      const parsed = await parseSerializedFormData(serialized.body, serialized.contentType, parser);
      expectSingleRole(parsed);
      const file = parsed.get('avatar') as File;
      expect(await file.text()).toBe('admin');
    },
  );

  it('replaces a Blob type with characters outside printable ASCII', async () => {
    const formData = new PonyfillFormData();
    formData.append(
      'upload',
      new PonyfillFile(['file-body'], 'note.txt', { type: 'text/plain\r\nX-Extra: yes' }),
    );
    const requestText = await new PonyfillRequest('http://localhost:8080', {
      method: 'POST',
      body: formData,
    }).text();

    expect(requestText).toContain('Content-Type: application/octet-stream');
    expect(requestText).not.toContain('X-Extra: yes');
  });

  it('keeps every value of a repeated urlencoded field', async () => {
    const req = new PonyfillRequest('http://a', {
      method: 'POST',
      body: 'tag=a&tag=b&tag=c',
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
    });
    expect((await req.formData()).getAll('tag')).toEqual(['a', 'b', 'c']);
  });

  it('keeps every value of a repeated multipart field and file', async () => {
    const formData = new PonyfillFormData();
    formData.append('tag', 'a');
    formData.append('tag', 'b');
    formData.append('file', new PonyfillFile(['1'], 'one.txt'));
    formData.append('file', new PonyfillFile(['2'], 'two.txt'));
    const encoded = new PonyfillResponse(formData);
    const parsed = await new PonyfillResponse(await encoded.arrayBuffer(), {
      headers: { 'content-type': encoded.headers.get('content-type')! },
    }).formData();
    expect(parsed.getAll('tag')).toEqual(['a', 'b']);
    expect(parsed.getAll('file').map(file => (file as File).name)).toEqual(['one.txt', 'two.txt']);
  });

  it('keeps multipart entries with the same name in part order', async () => {
    const boundary = 'boundary';
    const body = [
      `--${boundary}`,
      'Content-Disposition: form-data; name="entry"; filename="first.txt"',
      'Content-Type: text/plain',
      '',
      'file',
      `--${boundary}`,
      'Content-Disposition: form-data; name="entry"',
      '',
      'text',
      `--${boundary}--`,
      '',
    ].join('\r\n');
    const parsed = await new PonyfillResponse(body, {
      headers: { 'content-type': `multipart/form-data; boundary=${boundary}` },
    }).formData();
    const entries = parsed.getAll('entry');
    expect(entries.map(entry => (typeof entry === 'string' ? entry : entry.name))).toEqual([
      'first.txt',
      'text',
    ]);
  });

  it('keeps interleaved form fields in input order', async () => {
    const parsed = await new PonyfillRequest('http://a', {
      method: 'POST',
      body: 'a=1&b=2&a=3',
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
    }).formData();
    expect([...parsed]).toEqual([
      ['a', '1'],
      ['b', '2'],
      ['a', '3'],
    ]);
    expect([...parsed.entries()]).toEqual([...parsed]);
    expect([...parsed.keys()]).toEqual(['a', 'b', 'a']);
    expect([...parsed.values()]).toEqual(['1', '2', '3']);
    expect(parsed.getAll('a')).toEqual(['1', '3']);

    const serialized = await new PonyfillResponse(parsed).text();
    expect([...serialized.matchAll(/name="(\w+)"/g)].map(match => match[1])).toEqual([
      'a',
      'b',
      'a',
    ]);
  });

  it('keeps the entry order when setting and deleting fields', () => {
    const formData = new PonyfillFormData();
    formData.append('a', '1');
    formData.append('b', '2');
    formData.append('a', '3');
    formData.append('c', '4');
    formData.set('a', '5');
    formData.set('d', '6');
    formData.delete('c');
    expect([...formData]).toEqual([
      ['a', '5'],
      ['b', '2'],
      ['d', '6'],
    ]);
    expect(formData.getAll('a')).toEqual(['5']);
  });

  it('does not change the form when the result of getAll() is changed', () => {
    const formData = new PonyfillFormData();
    formData.append('tag', 'b');
    formData.append('tag', 'a');
    formData.getAll('tag').sort();
    expect(formData.get('tag')).toBe('b');
    expect(formData.getAll('tag')).toEqual(['b', 'a']);
    expect([...formData.values()]).toEqual(['b', 'a']);
  });

  it('leaves the form unchanged when append() fails', () => {
    const formData = new PonyfillFormData();
    const frozen = Object.freeze(new PonyfillFile(['x'], 'x.txt'));
    expect(() => formData.append('x', frozen)).toThrow(TypeError);
    expect(formData.has('x')).toBe(false);
    formData.set('x', 'ok');
    expect(formData.get('x')).toBe('ok');
    expect([...formData]).toEqual([['x', 'ok']]);
  });

  it('reads a URLSearchParams body as text', async () => {
    const res = new PonyfillResponse(new PonyfillURLSearchParams({ a: '1 2' }));
    expect(await res.text()).toBe('a=1+2');
    expect(
      await new PonyfillResponse(new PonyfillURLSearchParams({ b: '3' }))
        .blob()
        .then(blob => blob.text()),
    ).toBe('b=3');
    expect(
      new PonyfillRequest('http://a', {
        method: 'POST',
        body: new PonyfillURLSearchParams({ a: '1 2' }),
      }).headers.get('content-length'),
    ).toBe('5');
  });
});
