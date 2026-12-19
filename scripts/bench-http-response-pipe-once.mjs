#!/usr/bin/env node
import { createServer } from 'node:http';
import { performance } from 'node:perf_hooks';
import { fetchPonyfill } from '../packages/node-fetch/src/fetch.ts';

const payload = JSON.stringify({ ok: true, data: 'x'.repeat(16 * 1024) });
const iterations = Number(process.env.BENCH_ITERATIONS || 3000);
const warmup = Number(process.env.BENCH_WARMUP || 300);

function listen() {
  const server = createServer((req, res) => {
    res.writeHead(200, {
      'content-type': 'application/json',
      'content-length': Buffer.byteLength(payload),
    });
    res.end(payload);
  });
  return new Promise(resolve => {
    server.listen(0, '127.0.0.1', () => {
      const { port } = server.address();
      resolve({
        url: `http://127.0.0.1:${port}/`,
        close: () =>
          new Promise((done, reject) => server.close(err => (err ? reject(err) : done()))),
      });
    });
  });
}

async function measure(scenario, url) {
  const samples = [];
  const run = async () => {
    const start = performance.now();
    const response = await fetchPonyfill(url);
    if (!response.ok) {
      throw new Error(`unexpected status ${response.status}`);
    }
    if (scenario === 'consumeBody') {
      await response.json();
    }
    samples.push(performance.now() - start);
  };

  for (let i = 0; i < warmup; i++) {
    await run();
  }
  samples.length = 0;
  for (let i = 0; i < iterations; i++) {
    await run();
  }
  samples.sort((a, b) => a - b);
  const mean = samples.reduce((sum, n) => sum + n, 0) / samples.length;
  const p95 = samples[Math.floor(samples.length * 0.95) - 1];
  return { mean, p95 };
}

const target = await listen();
try {
  const noConsumeBody = await measure('noConsumeBody', target.url);
  const consumeBody = await measure('consumeBody', target.url);
  process.stdout.write(JSON.stringify({ noConsumeBody, consumeBody }));
} finally {
  await target.close();
}
