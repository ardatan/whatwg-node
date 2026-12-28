import { readFileSync } from 'node:fs';
import { fetchScenarios } from './fetch/scenarios.ts';
import type { SuiteDefinition, SuiteName } from './gate.ts';
import { serverScenarios } from './server/scenarios.ts';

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
    knownBehind: ['get-large-streamed/undici'],
  },
  server: {
    title: '`@whatwg-node/server` vs srvx',
    subject: '@whatwg-node/server (this PR)',
    scenarios: serverScenarios,
    competitors: { srvx: `srvx ${devDependencies['srvx']}` },
    knownBehind: ['text/srvx', 'json/srvx', 'post-json/srvx', 'stream/srvx'],
  },
};
