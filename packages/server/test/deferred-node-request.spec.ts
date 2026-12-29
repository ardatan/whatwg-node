import { createServer, request as httpRequest, type IncomingMessage } from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterEach, describe, expect, it } from '@jest/globals';
import { createFetch } from '@whatwg-node/fetch';
import { createDeferredPromise } from '@whatwg-node/promise-helpers';
import { createServerAdapter } from '../src/createServerAdapter.js';
import type { FetchAPI } from '../src/types.js';
import { normalizeNodeRequest } from '../src/utils.js';

const describeIf = (condition: boolean) => (condition ? describe : describe.skip);

type PonyfillRequestInternals = Request & {
  _url: string | undefined;
  _headers: Headers | undefined;
  _signal: AbortSignal | undefined;
  parsedUrl: URL;
  contentType: string | null;
  contentLength: number | null;
};

describeIf(!globalThis.Bun && !globalThis.Deno)('Deferred Node.js request fields', () => {
  const fetchAPI = createFetch({ skipPonyfill: false }) as FetchAPI;
  const cleanups: (() => void)[] = [];

  afterEach(() => {
    for (const cleanup of cleanups.splice(0)) {
      cleanup();
    }
  });

  async function serve(
    handler: (req: PonyfillRequestInternals, ctx: any) => Response | Promise<Response>,
    api: FetchAPI = fetchAPI,
  ) {
    const adapter = createServerAdapter(handler as any, { fetchAPI: api });
    const server = createServer(adapter as any);
    await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
    cleanups.push(() => {
      server.closeAllConnections();
      server.close();
    });
    return `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  }

  const ok = () => new fetchAPI.Response('ok');

  it('builds the URL, headers and signal only when they are read', async () => {
    let seen: PonyfillRequestInternals | undefined;
    const url = await serve(req => {
      seen = req;
      return ok();
    });
    await (await fetch(`${url}/path?a=1`, { headers: { 'x-test': '1' } })).text();

    const req = seen!;
    expect(req._url).toBeUndefined();
    expect(req._headers).toBeUndefined();
    expect(req._signal).toBeUndefined();

    expect(req.url).toBe(`${url}/path?a=1`);
    expect(req._url).toBe(`${url}/path?a=1`);
    expect(req.headers.get('x-test')).toBe('1');
    expect(req.headers).toBe(req.headers);
    expect(req.signal.aborted).toBe(false);
    expect(req.signal).toBe(req.signal);
  });

  it('parses the URL before the URL string was read', async () => {
    const url = await serve(req => new fetchAPI.Response(req.parsedUrl.pathname));
    expect(await (await fetch(`${url}/parsed`)).text()).toBe('/parsed');
  });

  it('copies an unread request into a new one', async () => {
    const url = await serve(async req => {
      const copy = new fetchAPI.Request(req);
      return fetchAPI.Response.json({
        url: copy.url,
        method: copy.method,
        header: copy.headers.get('x-test'),
        sameSignal: copy.signal === req.signal,
        body: await copy.text(),
      });
    });
    const res = await fetch(`${url}/copy`, {
      method: 'POST',
      headers: { 'x-test': 'yes' },
      body: 'hello',
    });
    expect(await res.json()).toEqual({
      url: `${url}/copy`,
      method: 'POST',
      header: 'yes',
      sameSignal: true,
      body: 'hello',
    });
  });

  it('reads the content type and length for blob()', async () => {
    const url = await serve(async req => {
      const blob = await req.blob();
      return fetchAPI.Response.json({
        type: blob.type,
        size: blob.size,
        contentType: req.contentType,
        contentLength: req.contentLength,
      });
    });
    const res = await fetch(url, {
      method: 'POST',
      headers: { 'content-type': 'text/csv' },
      body: 'a,b',
    });
    expect(await res.json()).toEqual({
      type: 'text/csv',
      size: 3,
      contentType: 'text/csv',
      contentLength: 3,
    });
  });

  it('returns the content type and length when they are read directly', async () => {
    const url = await serve(req => {
      const first = req.url.endsWith('/type') ? req.contentType : req.contentLength;
      return fetchAPI.Response.json({
        first,
        contentType: req.contentType,
        contentLength: req.contentLength,
      });
    });
    const init = { method: 'POST', headers: { 'content-type': 'text/csv' }, body: 'a,b' };
    expect(await (await fetch(`${url}/type`, init)).json()).toEqual({
      first: 'text/csv',
      contentType: 'text/csv',
      contentLength: 3,
    });
    expect(await (await fetch(`${url}/length`, init)).json()).toEqual({
      first: 3,
      contentType: 'text/csv',
      contentLength: 3,
    });
  });

  it('keeps a content type that was assigned before the headers were read', async () => {
    const url = await serve(req => {
      req.contentType = 'text/plain';
      req.headers.get('host');
      return new fetchAPI.Response(req.contentType);
    });
    const res = await fetch(url, {
      method: 'POST',
      headers: { 'content-type': 'text/csv' },
      body: 'a,b',
    });
    expect(await res.text()).toBe('text/plain');
  });

  it('reads the content type for formData()', async () => {
    const url = await serve(async req => {
      const form = await req.formData();
      return fetchAPI.Response.json({
        value: form.get('key'),
        hasSignal: req._signal != null,
      });
    });
    const res = await fetch(url, {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
      body: 'key=value',
    });
    expect(await res.json()).toEqual({ value: 'value', hasSignal: true });
  });

  it('keeps the content type when the headers are replaced before they were read', async () => {
    const url = await serve(req => {
      (req as { headers: Headers }).headers = new fetchAPI.Headers();
      return new fetchAPI.Response(req.contentType);
    });
    const res = await fetch(url, {
      method: 'POST',
      headers: { 'content-type': 'text/plain' },
      body: 'x',
    });
    expect(await res.text()).toBe('text/plain');
  });

  it('forwards an unread request with fetch()', async () => {
    const upstream = await serve(async req =>
      fetchAPI.Response.json({ header: req.headers.get('x-test'), body: await req.text() }),
    );
    const url = await serve(req => {
      const target = new fetchAPI.Request(`${upstream}/`, req);
      return fetchAPI.fetch(target);
    });
    const res = await fetch(url, { method: 'POST', headers: { 'x-test': 'fwd' }, body: 'data' });
    expect(await res.json()).toEqual({ header: 'fwd', body: 'data' });
  });

  it('aborts a forwarded request when the client leaves', async () => {
    const received$ = createDeferredPromise();
    const upstreamClosed$ = createDeferredPromise();
    const upstream = createServer((_req, res) => {
      res.once('close', () => upstreamClosed$.resolve());
      received$.resolve();
    });
    await new Promise<void>(resolve => upstream.listen(0, '127.0.0.1', resolve));
    cleanups.push(() => {
      upstream.closeAllConnections();
      upstream.close();
    });
    const failed$ = createDeferredPromise<unknown>();
    const url = await serve(async req => {
      req._url = `http://127.0.0.1:${(upstream.address() as AddressInfo).port}/`;
      try {
        return await fetchAPI.fetch(req);
      } catch (err) {
        failed$.resolve(err);
        return ok();
      }
    });
    const client = httpRequest(url);
    client.on('error', () => {});
    client.end();
    await received$.promise;
    client.destroy();
    await expect(failed$.promise).resolves.toBeDefined();
    await upstreamClosed$.promise;
  });

  it('returns an aborted signal when it is read after the client left', async () => {
    const started$ = createDeferredPromise();
    const result$ = createDeferredPromise<boolean>();
    const url = await serve(async (req, ctx) => {
      const closed$ = createDeferredPromise();
      ctx.res.once('close', () => closed$.resolve());
      started$.resolve();
      await closed$.promise;
      result$.resolve(req.signal.aborted);
      return ok();
    });
    const client = httpRequest(url);
    client.on('error', () => {});
    client.end();
    await started$.promise;
    client.destroy();
    expect(await result$.promise).toBe(true);
  });

  it('uses the native AbortController when the custom one is turned off', async () => {
    let signal: AbortSignal | undefined;
    const adapter = createServerAdapter(
      req => {
        signal = req.signal;
        return ok();
      },
      { fetchAPI, __useCustomAbortCtrl: false },
    );
    const server = createServer(adapter as any);
    await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
    cleanups.push(() => {
      server.closeAllConnections();
      server.close();
    });
    await (await fetch(`http://127.0.0.1:${(server.address() as AddressInfo).port}/`)).text();
    expect(Object.getPrototypeOf(signal)).toBe(AbortSignal.prototype);
    expect((signal as any).abort).toBeUndefined();
  });

  it('creates instances of a Request subclass', async () => {
    class SubRequest extends fetchAPI.Request {}
    let seen: Request | undefined;
    const url = await serve(
      req => {
        seen = req;
        return ok();
      },
      { ...fetchAPI, Request: SubRequest },
    );
    await (await fetch(`${url}/sub`, { method: 'POST', body: 'x' })).text();
    expect(seen).toBeInstanceOf(SubRequest);
    expect(seen!.url).toBe(`${url}/sub`);
    expect((seen as PonyfillRequestInternals)._signal).toBeDefined();
  });

  it('keeps the eager path for query parameters and parsed bodies', async () => {
    const requests: Request[] = [];
    const server = createServer(async (req: IncomingMessage, res) => {
      if (req.url === '/query') {
        requests.push(
          normalizeNodeRequest(Object.assign(req, { query: { a: '1' } }), fetchAPI, res, true),
        );
      } else {
        req.resume();
        requests.push(
          normalizeNodeRequest(Object.assign(req, { body: { a: 1 } }), fetchAPI, res, true),
        );
      }
      res.end();
    });
    await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
    cleanups.push(() => {
      server.closeAllConnections();
      server.close();
    });
    const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    await (await fetch(`${url}/query`)).text();
    await (await fetch(`${url}/body`, { method: 'POST', body: '{}' })).text();
    expect(requests[0]!.url).toBe(`${url}/query?a=1`);
    expect(await requests[1]!.json()).toEqual({ a: 1 });
  });
});
