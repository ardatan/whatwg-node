/**
 * Loopback fetch client benchmark (node-fetch ponyfill / node:http).
 * Usage: REPO_ROOT=$PWD node ./node_modules/tsx/dist/cli.mjs scripts/run-fetch-client-benchmark.mjs [--out file.json]
 */
import { writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import path from 'node:path';
import { performance } from 'node:perf_hooks';
import { pathToFileURL } from 'node:url';

const repoRoot = path.resolve(process.env.REPO_ROOT || process.cwd());
const outArgIdx = process.argv.indexOf('--out');
const outFile = outArgIdx >= 0 ? process.argv[outArgIdx + 1] : null;

const PAYLOAD = JSON.stringify({ data: { ok: true, n: 42 } });

function median(nums) {
  const s = [...nums].sort((a, b) => a - b);
  const m = Math.floor(s.length / 2);
  return s.length % 2 ? s[m] : (s[m - 1] + s[m]) / 2;
}

async function makeServer() {
  const server = createServer((req, res) => {
    if (req.method === 'POST' && req.url === '/json') {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(PAYLOAD);
      return;
    }
    res.writeHead(404);
    res.end();
  });
  await new Promise(r => server.listen(0, '127.0.0.1', r));
  const { port } = server.address();
  return {
    url: `http://127.0.0.1:${port}/json`,
    close: () => new Promise((res, rej) => server.close(e => (e ? rej(e) : res()))),
  };
}

async function loadFetch() {
  const base = pathToFileURL(path.join(repoRoot, 'packages/node-fetch/src/fetch.ts')).href;
  const { fetchPonyfill } = await import(base);
  process.env.WHATWG_NODE_DISABLE_UNDICI = '1';
  globalThis[Symbol.for('whatwg-node.disable-undici')] = true;
  return fetchPonyfill;
}

async function benchConsumeJson(fetchPonyfill, url, { concurrency, iterations }) {
  const fn = async () => {
    const res = await fetchPonyfill(url, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: '{"query":"{x}"}',
    });
    await res.json();
  };
  for (let i = 0; i < 40; i++) await fn();
  const times = [];
  for (let i = 0; i < iterations; i++) {
    const t0 = performance.now();
    await Promise.all(Array.from({ length: concurrency }, () => fn()));
    times.push(performance.now() - t0);
  }
  const medMs = median(times);
  const totalReqs = concurrency * iterations;
  return { reqPerSec: (totalReqs / medMs) * 1000, concurrency, iterations, batchMs: medMs };
}

async function main() {
  const fetchPonyfill = await loadFetch();
  const { url, close } = await makeServer();
  const result = {
    node: process.version,
    repoRoot,
    scenarios: {
      consumeJson: await benchConsumeJson(fetchPonyfill, url, { concurrency: 50, iterations: 20 }),
    },
  };
  await close();
  const json = JSON.stringify(result, null, 2);
  if (outFile) {
    writeFileSync(outFile, json);
  }
  console.log(json);
}

main().catch(err => {
  console.error(err);
  process.exit(1);
});
