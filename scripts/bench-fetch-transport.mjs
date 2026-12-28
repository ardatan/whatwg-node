/**
 * Compare HTTP client transports (local dev benchmark).
 * Run: node --expose-gc ./node_modules/tsx/dist/cli.mjs scripts/bench-fetch-transport.mjs
 */
import { createServer } from 'node:http';
import { performance } from 'node:perf_hooks';
import { gzipSync } from 'node:zlib';
import { Agent, request } from 'undici';

const SMALL_JSON = JSON.stringify({ data: { user: { id: '1', name: 'Alice' }, items: [1, 2, 3] } });
const LARGE_JSON = JSON.stringify({
  items: Array.from({ length: 500 }, (_, i) => ({
    id: i,
    title: `item-${i}`,
    body: 'x'.repeat(380),
  })),
});

async function loadPonyfill() {
  const base = new URL('../packages/node-fetch/src/', import.meta.url);
  const { fetchPonyfill } = await import(new URL('fetch.ts', base).href);
  const { closeSharedUndiciAgent } = await import(new URL('fetchUndici.ts', base).href);
  return { fetchPonyfill, closeSharedUndiciAgent };
}

function median(nums) {
  const s = [...nums].sort((a, b) => a - b);
  const m = Math.floor(s.length / 2);
  return s.length % 2 ? s[m] : (s[m - 1] + s[m]) / 2;
}

function gc() {
  if (typeof globalThis.gc === 'function') globalThis.gc();
}

async function makeServer({ gzip = false, body = SMALL_JSON } = {}) {
  const payload = gzip ? gzipSync(Buffer.from(body)) : Buffer.from(body);
  const server = createServer((req, res) => {
    if (req.method !== 'POST') {
      res.writeHead(404);
      res.end();
      return;
    }
    const headers = { 'content-type': 'application/json' };
    if (gzip) headers['content-encoding'] = 'gzip';
    res.writeHead(200, headers);
    res.end(payload);
  });
  await new Promise(r => server.listen(0, '127.0.0.1', r));
  const { port } = server.address();
  const url = `http://127.0.0.1:${port}/graphql`;
  return { url, close: () => new Promise((r, j) => server.close(e => (e ? j(e) : r()))) };
}

async function runBatch(fn, { url, concurrency, iterations }) {
  const times = [];
  for (let i = 0; i < iterations; i++) {
    const t0 = performance.now();
    await Promise.all(Array.from({ length: concurrency }, () => fn(url)));
    times.push(performance.now() - t0);
  }
  return times;
}

function makeNodeHttpFetch(fetchPonyfill) {
  process.env.WHATWG_NODE_DISABLE_UNDICI = '1';
  globalThis[Symbol.for('whatwg-node.disable-undici')] = true;
  return async url => {
    const res = await fetchPonyfill(url, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: '{"query":"{x}"}',
    });
    await res.json();
  };
}

function makeUndiciPonyfillFetch(fetchPonyfill) {
  delete process.env.WHATWG_NODE_DISABLE_UNDICI;
  globalThis[Symbol.for('whatwg-node.disable-undici')] = false;
  process.env.WHATWG_NODE_ENABLE_UNDICI = '1';
  globalThis[Symbol.for('whatwg-node.enable-undici')] = true;
  return async url => {
    const res = await fetchPonyfill(url, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: '{"query":"{x}"}',
    });
    await res.json();
  };
}

function makeGatewayRequest(agent) {
  return async url => {
    const res = await request(url, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'accept-encoding': 'gzip, deflate, br',
      },
      body: '{"query":"{x}"}',
      dispatcher: agent,
    });
    const enc = res.headers['content-encoding'];
    let body = await res.body.bytes();
    if (enc === 'gzip') {
      const { gunzipSync } = await import('node:zlib');
      body = gunzipSync(body);
    }
    JSON.parse(Buffer.from(body).toString('utf8'));
  };
}

async function benchmarkScenario(name, serverOpts, concurrency, iterations, transports) {
  const { url, close } = await makeServer(serverOpts);
  const results = {};
  for (const [label, makeFn] of Object.entries(transports)) {
    const fn = makeFn();
    for (let i = 0; i < 30; i++) await fn(url);
    gc();
    const times = await runBatch(fn, { url, concurrency, iterations });
    const medMs = median(times);
    results[label] = { reqPerSec: (concurrency / medMs) * 1000 };
  }
  await close();
  return { name, concurrency, results };
}

async function main() {
  const label =
    process.env.BENCH_LABEL ??
    (process.env.WHATWG_NODE_UNDICI_BUFFERED ? 'after-buffered' : 'dispatch-only');
  const { fetchPonyfill, closeSharedUndiciAgent } = await loadPonyfill();
  const agent = new Agent({ connections: 128 });

  const transports = {
    'node:http': () => makeNodeHttpFetch(fetchPonyfill),
    'undici ponyfill': () => makeUndiciPonyfillFetch(fetchPonyfill),
    gateway: () => makeGatewayRequest(agent),
  };

  const scenarios = [
    { name: '240B plain', opts: { body: SMALL_JSON }, c: 50, n: 20 },
    { name: '240B gzip', opts: { body: SMALL_JSON, gzip: true }, c: 50, n: 20 },
    { name: '~195kB plain', opts: { body: LARGE_JSON }, c: 50, n: 10 },
  ];

  console.log(`[${label}] Node ${process.version}\n`);
  for (const sc of scenarios) {
    const r = await benchmarkScenario(sc.name, sc.opts, sc.c, sc.n, transports);
    const base = r.results['node:http'].reqPerSec;
    const line = Object.entries(r.results)
      .map(([k, v]) => {
        const pct = ((v.reqPerSec / base - 1) * 100).toFixed(1);
        return `${k}: ${v.reqPerSec.toFixed(0)}/s (${pct >= 0 ? '+' : ''}${pct}%)`;
      })
      .join(' | ');
    console.log(`[${sc.name} c=${sc.c}] ${line}`);
  }

  await closeSharedUndiciAgent();
  await agent.close();
}

main().catch(e => {
  console.error(e);
  process.exit(1);
});
