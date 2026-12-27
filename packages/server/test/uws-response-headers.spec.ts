import { afterEach, beforeEach, describe, expect, it, jest } from '@jest/globals';
import * as fetchAPI from '@whatwg-node/fetch';
import type { FetchAPI } from '../src/types.js';
import { sendResponseToUwsOpts, type UWSResponse } from '../src/uwebsockets.js';

// uWebSockets.js only runs on Node. The native Response of the other platforms validates headers.
const describeNode = globalThis.Deno || globalThis.Bun ? describe.skip : describe;

describeNode('uWebSockets.js response headers', () => {
  let errorSpy: ReturnType<typeof jest.spyOn>;
  beforeEach(() => {
    errorSpy = jest.spyOn(console, 'error').mockImplementation(() => {});
  });
  afterEach(() => {
    errorSpy.mockRestore();
  });

  function send(response: Response) {
    const calls: unknown[][] = [];
    const res = {
      cork: (callback: () => void) => callback(),
      writeStatus: (status: string) => calls.push(['status', status]),
      writeHeader: (key: string, value: string) => calls.push(['header', key, value]),
      end: (body?: unknown) => calls.push(['end', body]),
    } as unknown as UWSResponse;
    sendResponseToUwsOpts(res, response, new AbortController(), fetchAPI as unknown as FetchAPI);
    return calls;
  }

  it('writes valid headers', () => {
    const headers = new fetchAPI.Headers({ 'x-tab': 'a\tb', 'x-latin': 'caf\u00e9' });
    headers.append('set-cookie', 'a=1');
    headers.append('set-cookie', 'b=2');
    const calls = send(new fetchAPI.Response('ok', { status: 201, headers }));
    expect(calls[0]).toEqual(['status', '201 Created']);
    expect(calls).toEqual(
      expect.arrayContaining([
        ['header', 'x-tab', 'a\tb'],
        ['header', 'x-latin', 'caf\u00e9'],
        ['header', 'set-cookie', 'a=1'],
        ['header', 'set-cookie', 'b=2'],
      ]),
    );
    expect(calls.at(-1)).toEqual(['end', 'ok']);
    expect(errorSpy).not.toHaveBeenCalled();
  });

  for (const [name, init] of Object.entries<ResponseInit>({
    'a line break in a value': { headers: { 'x-echo': 'a\r\nx-other: b' } },
    'a line break in a cookie': { headers: { 'set-cookie': 'a=1\nx-other: b' } },
    'a null character in a value': { headers: { 'x-echo': 'a\0b' } },
    'a line break in a name': { headers: { 'x-echo: a\r\nx-other': 'b' } },
    'a space in a name': { headers: { 'x echo': 'b' } },
    'a line break in the status text': { statusText: 'OK\r\nx-other: b' },
  })) {
    it(`responds with 500 for ${name}`, () => {
      expect(send(new fetchAPI.Response('ok', init))).toEqual([
        ['status', '500 Internal Server Error'],
        ['end', undefined],
      ]);
      expect(errorSpy).toHaveBeenCalledTimes(1);
    });
  }

  it('cancels a streamed body that is not sent', () => {
    let cancelled = 0;
    const body = new fetchAPI.ReadableStream({
      pull(controller) {
        controller.enqueue(new Uint8Array(1));
      },
      cancel() {
        cancelled++;
      },
    });
    send(new fetchAPI.Response(body, { headers: { 'x-echo': 'a\nb' } }));
    expect(cancelled).toBe(1);
  });
});
