import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { announce } from '../ipc.ts';
import { LARGE_CHUNK, LARGE_CHUNKS, SMALL_JSON } from './scenarios.ts';

const jsonHeaders = (body: string) => ({
  'content-type': 'application/json',
  'content-length': Buffer.byteLength(body),
});

const server = createServer((req, res) => {
  switch (req.url) {
    case '/json':
      res.writeHead(200, jsonHeaders(SMALL_JSON)).end(SMALL_JSON);
      return;
    case '/large': {
      res.writeHead(200, { 'content-type': 'application/octet-stream' });
      let sent = 0;
      const write = () => {
        while (sent < LARGE_CHUNKS) {
          sent++;
          if (!res.write(LARGE_CHUNK)) {
            res.once('drain', write);
            return;
          }
        }
        res.end();
      };
      write();
      return;
    }
    case '/upload': {
      let received = 0;
      req.on('data', (chunk: Buffer) => {
        received += chunk.length;
      });
      req.on('end', () => {
        const body = JSON.stringify({ received });
        res.writeHead(200, jsonHeaders(body)).end(body);
      });
      return;
    }
    case '/echo':
      res.writeHead(200, { 'content-type': req.headers['content-type'] });
      req.pipe(res);
      return;
    default:
      res.writeHead(404).end();
  }
});

server.listen(0, '127.0.0.1', () => {
  announce({ port: (server.address() as AddressInfo).port });
});
