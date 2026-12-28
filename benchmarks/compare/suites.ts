import { readFileSync } from 'node:fs';
import { fetchScenarios } from './fetch/scenarios.ts';
import type { SuiteDefinition, SuiteName } from './gate.ts';
import { serverScenarios, uwsScenarios } from './server/scenarios.ts';

const { devDependencies } = JSON.parse(
  readFileSync(new URL('./package.json', import.meta.url), 'utf8'),
) as { devDependencies: Record<string, string> };

export const suites: Record<SuiteName, SuiteDefinition> = {
  fetch: {
    title: '`@whatwg-node/node-fetch` vs undici and native fetch',
    subject: '@whatwg-node/node-fetch (this PR)',
    scenarios: fetchScenarios,
    competitors: {
      undici: `undici ${devDependencies['undici']}`,
      native: 'Node `globalThis.fetch`',
    },
    // GET small JSON was ahead on one GitHub runner and behind on another.
    knownBehind: ['get-json/undici', 'get-json/native', 'get-large-streamed/undici'],
  },
  server: {
    title: '`@whatwg-node/server` vs srvx',
    subject: '@whatwg-node/server (this PR)',
    scenarios: serverScenarios,
    competitors: { srvx: `srvx ${devDependencies['srvx']}` },
    knownBehind: ['text/srvx', 'json/srvx', 'post-json/srvx', 'stream/srvx'],
  },
  uws: {
    title: '`@whatwg-node/server` on uWebSockets.js',
    note: 'Compared with the base commit only. This table shows whether our uWebSockets.js path gets slower, it has no competitor.',
    subject: '@whatwg-node/server on uWebSockets.js (this PR)',
    scenarios: uwsScenarios,
    competitors: {},
    knownBehind: [],
  },
};
