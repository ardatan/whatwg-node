import { Agent, createServer } from 'node:http';
import { AddressInfo } from 'node:net';
import { describe, expect, it } from '@jest/globals';
import { fetchPonyfill } from '../src/fetch.js';
import { PonyfillRequest } from '../src/Request.js';

const skipIf = (condition: boolean) => (condition ? it.skip : it);

describe('Request', () => {
  it('should normalize the method name', () => {
    const req = new PonyfillRequest('http://a', { method: 'get' });
    expect(req.method).toBe('GET');
  });

  skipIf(!!globalThis.Deno)(
    'should instatitate PonyfillRequest from a Request correctly',
    async () => {
      const req = new Request('http://a', {
        method: 'put',
        headers: { 'x-test': '1' },
        body: 'test',
      });

      const ponyReq = new PonyfillRequest(req);
      expect(ponyReq.method).toBe('PUT');
      expect(ponyReq.headers.get('x-test')).toBe('1');
      expect(await ponyReq.text()).toBe('test');
    },
  );

  it('should instatitate PonyfillRequest from another PonyfillRequest correctly', async () => {
    const firstPony = new PonyfillRequest('http://a', {
      method: 'put',
      headers: { 'x-test': '1' },
      body: 'test',
    });

    const secondPony = new PonyfillRequest(firstPony);
    expect(secondPony.method).toBe('PUT');
    expect(secondPony.headers.get('x-test')).toBe('1');
    expect(await secondPony.text()).toBe('test');
  });

  it('should keep the input request properties that init does not set', async () => {
    const createRequest = () =>
      new PonyfillRequest('http://a', {
        method: 'post',
        headers: { 'x-test': '1' },
        body: 'payload',
      });

    const copy = new PonyfillRequest(createRequest(), {});
    expect(copy.method).toBe('POST');
    expect(copy.headers.get('x-test')).toBe('1');
    expect(await copy.text()).toBe('payload');

    const withHeaders = new PonyfillRequest(createRequest(), { headers: { 'x-other': '2' } });
    expect(withHeaders.method).toBe('POST');
    expect(withHeaders.headers.get('x-test')).toBeNull();
    expect(withHeaders.headers.get('x-other')).toBe('2');
    expect(await withHeaders.text()).toBe('payload');
  });

  it('should keep the input request signal when init does not set one', () => {
    const controller = new AbortController();
    const original = new PonyfillRequest('http://a', { signal: controller.signal });
    const copy = new PonyfillRequest(original, { method: 'POST' });
    controller.abort();
    expect(copy.signal.aborted).toBe(true);
  });

  it('should use the members of a Request passed as init', () => {
    const inputController = new AbortController();
    const initController = new AbortController();
    const input = new PonyfillRequest('http://a', { signal: inputController.signal });
    const init = new PonyfillRequest('http://b', {
      method: 'PUT',
      signal: initController.signal,
    });
    const copy = new PonyfillRequest(input, init);
    expect(copy.method).toBe('PUT');
    initController.abort();
    expect(copy.signal.aborted).toBe(true);
  });

  it('should read init members defined as getters', () => {
    const input = new PonyfillRequest('http://a', { headers: { 'x-input': '1' } });
    const init = Object.create({
      get headers() {
        return { 'x-init': '2' };
      },
      get referrer() {
        return 'http://referrer/';
      },
    });
    const copy = new PonyfillRequest(input, init);
    expect(copy.headers.get('x-init')).toBe('2');
    expect(copy.headers.get('x-input')).toBeNull();
    expect(copy.referrer).toBe('http://referrer/');
  });

  it('should recompute Content-Length when init replaces the body', async () => {
    const original = new PonyfillRequest('http://a', { method: 'POST', body: 'payload' });
    const copy = new PonyfillRequest(original, { body: 'a much longer body' });
    expect(copy.headers.get('content-length')).toBe('18');
    expect(original.headers.get('content-length')).toBe('7');

    const server = createServer((req, res) => {
      const chunks: Buffer[] = [];
      req.on('data', chunk => chunks.push(chunk));
      req.on('end', () => res.end(Buffer.concat(chunks)));
    });
    await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
    try {
      const { port } = server.address() as AddressInfo;
      const sent = new PonyfillRequest(
        new PonyfillRequest(`http://127.0.0.1:${port}`, { method: 'POST', body: 'payload' }),
        { body: 'a much longer body' },
      );
      const res = await fetchPonyfill(sent);
      expect(await res.text()).toBe('a much longer body');
    } finally {
      server.close();
    }
  });

  it('should keep the input request body when init.body is null', async () => {
    const original = new PonyfillRequest('http://a', { method: 'POST', body: 'payload' });
    const copy = new PonyfillRequest(original, { body: null });
    expect(await copy.text()).toBe('payload');
  });

  it('should not inherit a body into a GET request', () => {
    const original = new PonyfillRequest('http://a', { method: 'POST', body: 'payload' });
    const copy = new PonyfillRequest(original, { method: 'GET' });
    expect(copy.body).toBeNull();
    expect(copy.headers.get('content-length')).toBeNull();
  });

  it('should not inherit a body when an empty method falls back to GET', () => {
    const original = new PonyfillRequest('http://a', { method: 'POST', body: 'payload' });
    const copy = new PonyfillRequest(original, { method: '' });
    expect(copy.method).toBe('GET');
    expect(copy.body).toBeNull();
    expect(copy.headers.get('content-length')).toBeNull();
  });

  it('should not share headers with the input request', () => {
    const original = new PonyfillRequest('http://a', { headers: { 'x-test': '1' } });
    const copy = new PonyfillRequest(original, { method: 'PUT' });
    copy.headers.set('x-other', '2');
    expect(original.headers.get('x-other')).toBeNull();
    expect(copy.headers.get('x-test')).toBe('1');
  });

  it('should read each init member only once', async () => {
    const original = new PonyfillRequest('http://a', { method: 'POST', body: 'payload' });
    const reads: Record<string, number> = {};
    const init: Record<string, unknown> = {};
    const members: Record<string, unknown> = {
      method: 'PUT',
      body: 'replacement',
      headers: { 'x-init': '1' },
      referrer: 'http://referrer/',
      referrerPolicy: 'origin',
      formDataLimits: { fields: 10 },
    };
    for (const key of [
      ...Object.keys(members),
      'agent',
      'cache',
      'credentials',
      'duplex',
      'headersSerializer',
      'integrity',
      'keepalive',
      'mode',
      'redirect',
      'signal',
    ]) {
      Object.defineProperty(init, key, {
        enumerable: true,
        get() {
          reads[key] = (reads[key] ?? 0) + 1;
          return reads[key] === 1 ? members[key] : undefined;
        },
      });
    }

    const copy = new PonyfillRequest(original, init);
    expect(copy.method).toBe('PUT');
    expect(copy.headers.get('x-init')).toBe('1');
    expect(copy.referrer).toBe('http://referrer/');
    expect(copy.referrerPolicy).toBe('origin');
    expect(await copy.text()).toBe('replacement');
    expect(Object.values(reads)).toEqual(Object.keys(init).map(() => 1));
  });

  it('should keep the formDataLimits of init', async () => {
    const original = new PonyfillRequest('http://a', {
      method: 'POST',
      body: 'a=1&b=2',
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
    });
    const copy = new PonyfillRequest(original, { formDataLimits: { fieldSize: 0 } });
    await expect(copy.formData()).rejects.toThrow('Field value size exceeded: 0 bytes');
  });

  it('should snapshot a header record that the caller can still change', () => {
    const record = { 'x-test': '1', 'set-cookie': ['a=1'] };
    const original = new PonyfillRequest('http://a', {
      headers: record as unknown as Record<string, string>,
    });
    const copy = new PonyfillRequest(original, {});
    record['x-test'] = '2';
    record['set-cookie'].push('b=2');
    expect(copy.headers.get('x-test')).toBe('1');
    expect(copy.headers.getSetCookie()).toEqual(['a=1']);
  });

  it('should snapshot a header sequence that the caller can still change', () => {
    const sequence: [string, string][] = [['x-test', '1']];
    const original = new PonyfillRequest('http://a', { headers: sequence });
    const copy = new PonyfillRequest(original, {});
    sequence[0][1] = '2';
    expect(copy.headers.get('x-test')).toBe('1');
  });

  it('should allow agent as RequestInfo and RequestInit', async () => {
    const agent = new Agent();
    const firstPony = new PonyfillRequest('http://a', {
      agent,
    });
    const secondPony = new PonyfillRequest(firstPony);
    expect(firstPony.agent).toBe(agent);
    expect(secondPony.agent).toBe(agent);
  });
});
