import { createServer, request as httpRequest, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterEach, beforeEach, describe, expect, it } from '@jest/globals';
import { runTestsForEachFetchImpl } from '../../server/test/test-fetch.js';

describe('HTTP_PROXY / HTTPS_PROXY', () => {
  runTestsForEachFetchImpl((_, { fetchAPI: { fetch } }) => {
    let origin: Server;
    let proxy: Server;
    let originPort: number;
    let proxyPort: number;
    const prevHttpProxy = process.env.HTTP_PROXY;
    const prevHttpsProxy = process.env.HTTPS_PROXY;
    const prevNoProxy = process.env.NO_PROXY;

    beforeEach(async () => {
      origin = createServer((_req, res) => {
        res.end('origin');
      });
      proxy = createServer((req, res) => {
        const path = req.url ?? '/';
        const upstream = httpRequest(
          {
            host: '127.0.0.1',
            port: originPort,
            path,
            method: req.method,
            headers: { ...req.headers, host: `127.0.0.1:${originPort}` },
          },
          upstreamRes => {
            res.writeHead(upstreamRes.statusCode ?? 502, upstreamRes.headers);
            upstreamRes.pipe(res);
          },
        );
        upstream.on('error', () => {
          res.statusCode = 502;
          res.end();
        });
        req.pipe(upstream);
      });
      await new Promise<void>(resolve => origin.listen(0, '127.0.0.1', () => resolve()));
      originPort = (origin.address() as AddressInfo).port;
      await new Promise<void>(resolve => proxy.listen(0, '127.0.0.1', () => resolve()));
      proxyPort = (proxy.address() as AddressInfo).port;
      process.env.HTTP_PROXY = `http://127.0.0.1:${proxyPort}`;
      delete process.env.HTTPS_PROXY;
      process.env.NO_PROXY = '';
    });

    afterEach(async () => {
      if (prevHttpProxy === undefined) {
        delete process.env.HTTP_PROXY;
      } else {
        process.env.HTTP_PROXY = prevHttpProxy;
      }
      if (prevHttpsProxy === undefined) {
        delete process.env.HTTPS_PROXY;
      } else {
        process.env.HTTPS_PROXY = prevHttpsProxy;
      }
      if (prevNoProxy === undefined) {
        delete process.env.NO_PROXY;
      } else {
        process.env.NO_PROXY = prevNoProxy;
      }
      await new Promise<void>(resolve => proxy.close(() => resolve()));
      await new Promise<void>(resolve => origin.close(() => resolve()));
    });

    it('sends the request through the configured HTTP proxy', async () => {
      const response = await fetch(`http://127.0.0.1:${originPort}/test`);
      expect(response.status).toBe(200);
      expect(await response.text()).toBe('origin');
    });
  });
});
