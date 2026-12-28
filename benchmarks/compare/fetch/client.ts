import type { Sample } from '../gate.ts';
import { announce, onRequest } from '../ipc.ts';
import { loadBuilt } from '../load.ts';
import { fetchScenarios, type FetchImplementation } from './scenarios.ts';

const [contender, scenarioId, origin, root] = process.argv.slice(2) as [
  string,
  string,
  string,
  string,
];
const scenario = fetchScenarios[scenarioId]!;

async function loadImplementation(): Promise<FetchImplementation> {
  switch (contender) {
    case 'native':
      return globalThis;
    case 'undici': {
      const { fetch, FormData } = await import('undici');
      // undici does not export a File class. It accepts the global one.
      return { fetch, FormData, File } as unknown as FetchImplementation;
    }
    default:
      return loadBuilt(root, 'packages/node-fetch/dist/esm/index.js');
  }
}

const api = await loadImplementation();

async function drive(durationMs: number) {
  const latencies: number[] = [];
  const start = performance.now();
  const deadline = start + durationMs;
  await Promise.all(
    Array.from({ length: scenario.concurrency }, async () => {
      let begin = performance.now();
      while (begin < deadline) {
        await scenario.run(api, origin);
        const end = performance.now();
        latencies.push(end - begin);
        begin = end;
      }
    }),
  );
  return { latencies, elapsedMs: performance.now() - start };
}

export interface ClientRequest {
  durationMs: number;
}

onRequest<ClientRequest>(async ({ durationMs }) => {
  const faultsBefore = process.resourceUsage().minorPageFault;
  const cpu = process.cpuUsage();
  const { latencies, elapsedMs } = await drive(durationMs);
  const { user, system } = process.cpuUsage(cpu);
  const faults = process.resourceUsage().minorPageFault - faultsBefore;
  latencies.sort((a, b) => a - b);
  const percentile = (p: number) => latencies[Math.floor((latencies.length - 1) * p)]!;
  return {
    rps: latencies.length / (elapsedMs / 1000),
    p50: percentile(0.5),
    p99: percentile(0.99),
    cpu: (user + system) / 1000 / elapsedMs,
    faults: faults / latencies.length,
  } satisfies Sample;
});

await scenario.verify?.(api, origin);
announce({ ready: true });
