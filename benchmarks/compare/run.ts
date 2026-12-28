import { execFile } from 'node:child_process';
import { mkdirSync, writeFileSync } from 'node:fs';
import { cpus } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import type { ClientRequest } from './fetch/client.ts';
import { fetchScenarios } from './fetch/scenarios.ts';
import { mergeSlices, type BenchResults, type Sample, type SuiteName } from './gate.ts';
import { Child, stopAll } from './ipc.ts';
import { serverScenarios, uwsScenarios, type ServerScenario } from './server/scenarios.ts';
import type { ServerKind } from './server/target.ts';

const here = dirname(fileURLToPath(import.meta.url));
const headDir = resolve(here, '../..');
const baseDir = process.env.BENCH_BASE_DIR && resolve(process.env.BENCH_BASE_DIR);

const envNumber = (name: string, fallback: number) => Number(process.env[name] || fallback);
const warmupMs = envNumber('BENCH_WARMUP_MS', 1000);
const sliceMs = envNumber('BENCH_SLICE_MS', 100);

interface Contender {
  id: string;
  root?: string;
}

const ours: Contender[] = [
  { id: 'pr', root: headDir },
  ...(baseDir ? [{ id: 'base', root: baseDir }] : []),
];

interface Running {
  child: Child;
  /** Send load for a while. Warmup and measurement use the same path. */
  drive(durationMs: number): Promise<Sample>;
}

interface Suite {
  contenders: Contender[];
  scenarios: string[];
  rounds: number;
  /** Slices per contender in a round. As many as fit in a CI job of 15 minutes. */
  slices: number;
  /** Start a contender in a fresh process. */
  start(contender: Contender, scenario: string): Promise<Running>;
  stop?(): Promise<void>;
}

async function createFetchSuite(): Promise<Suite> {
  const upstream = new Child(new URL('./fetch/upstream.ts', import.meta.url), []);
  const { port } = await upstream.receive<{ port: number }>();
  const origin = `http://127.0.0.1:${port}`;
  return {
    contenders: [...ours, { id: 'undici' }, { id: 'native' }],
    scenarios: Object.keys(fetchScenarios),
    rounds: 8,
    slices: 30,
    async start({ id, root }, scenario) {
      const child = new Child(new URL('./fetch/client.ts', import.meta.url), [
        id,
        scenario,
        origin,
        root ?? '',
      ]);
      await child.receive();
      return {
        child,
        drive: durationMs => child.request<Sample>({ durationMs } satisfies ClientRequest),
      };
    },
    stop: () => upstream.stop(),
  };
}

const execFileAsync = promisify(execFile);
const oha = process.env.OHA_BIN || 'oha';

async function load(port: number, { request }: ServerScenario, durationMs: number) {
  const { stdout } = await execFileAsync(oha, [
    '--no-tui',
    ...['--output-format', 'json'],
    ...['-c', '64'],
    ...['-z', `${durationMs}ms`],
    ...['-m', request.method],
    ...(request.body ? ['-T', 'application/json', '-d', request.body] : []),
    `http://127.0.0.1:${port}/`,
  ]);
  const result = JSON.parse(stdout);
  const statuses = Object.keys(result.statusCodeDistribution);
  if (statuses.join() !== '200') {
    throw new Error(`Unexpected status codes: ${statuses.join() || 'none'}`);
  }
  // Every slice ends with one aborted request per connection. Anything else is a failure.
  const { 'aborted due to deadline': _aborted, ...errors } = result.errorDistribution;
  if (Object.keys(errors).length) {
    throw new Error(`Requests failed: ${JSON.stringify(errors)}`);
  }
  return {
    // summary.requestsPerSec also counts the aborted requests.
    rps: result.statusCodeDistribution['200'] / result.summary.total,
    p50: result.latencyPercentiles.p50 * 1000,
    p99: result.latencyPercentiles.p99 * 1000,
  };
}

/** A contender that sends something else is not doing the same work. */
async function verifyResponse(contender: string, scenario: ServerScenario, port: number) {
  const { request, expected } = scenario;
  const res = await fetch(`http://127.0.0.1:${port}/`, {
    method: request.method,
    ...(request.body
      ? { body: request.body, headers: { 'content-type': 'application/json' } }
      : {}),
  });
  if (res.status !== 200 || (await res.text()) !== expected) {
    throw new Error(`${contender} sent an unexpected response for ${scenario.name}`);
  }
}

async function startServer(kind: ServerKind, scenarioId: string, root = ''): Promise<Running> {
  const scenario = serverScenarios[scenarioId]!;
  const child = new Child(new URL('./server/target.ts', import.meta.url), [kind, scenarioId, root]);
  const { port } = await child.receive<{ port: number }>();
  await verifyResponse(kind, scenario, port);
  return {
    child,
    async drive(durationMs) {
      const before = await child.request<NodeJS.CpuUsage>({});
      const started = performance.now();
      const sample = await load(port, scenario, durationMs);
      const elapsedMs = performance.now() - started;
      // Also rejects when the server crashed after its last response.
      const after = await child.request<NodeJS.CpuUsage>({});
      const cpuMs = (after.user + after.system - before.user - before.system) / 1000;
      return { ...sample, cpu: cpuMs / elapsedMs };
    },
  };
}

async function createServerSuite(): Promise<Suite> {
  return {
    contenders: [...ours, { id: 'srvx' }],
    scenarios: Object.keys(serverScenarios),
    rounds: 9,
    slices: 40,
    start: ({ id, root }, scenario) => startServer(id === 'srvx' ? 'srvx' : 'node', scenario, root),
  };
}

async function createUWSSuite(): Promise<Suite> {
  if (!baseDir) {
    throw new Error('The uws suite only compares with the base. Set BENCH_BASE_DIR.');
  }
  return {
    contenders: ours,
    scenarios: Object.keys(uwsScenarios),
    rounds: 9,
    slices: 60,
    start: ({ root }, scenario) => startServer('uws', scenario, root),
  };
}

const createSuite = { fetch: createFetchSuite, server: createServerSuite, uws: createUWSSuite };
const suiteName = process.argv[2] as SuiteName;
if (!(suiteName in createSuite)) {
  throw new Error('Usage: node run.ts <fetch|server|uws>');
}
const suite = await createSuite[suiteName]();
const only = process.env.BENCH_SCENARIOS?.split(',');
const { contenders } = suite;
const rounds = envNumber('BENCH_ROUNDS', suite.rounds);
const slices = envNumber('BENCH_SLICES', suite.slices);
const scenarios = suite.scenarios.filter(id => !only || only.includes(id));

/**
 * The PR and the base always run next to each other, because that comparison has the
 * least room for noise. Every second turn is reversed, so neither of them gains from
 * running later while the JIT is still improving. The competitors move around them.
 */
function turnOrder(round: number, slice: number): number[] {
  const turn = round + (slice >> 1);
  const own = ours.map((_, i) => i);
  const others = contenders.slice(own.length).map((_, i, all) => {
    return own.length + ((turn + i) % all.length);
  });
  const before = turn % (others.length + 1);
  const order = [...others.slice(0, before), ...own, ...others.slice(before)];
  return slice % 2 ? order.reverse() : order;
}

/**
 * Every scenario and round gets new processes. JIT and heap state left by another
 * scenario split the 1 MB fetch results of two identical builds by up to 30%.
 * Within a round the contenders alternate in short slices, so a change of CPU speed
 * reaches all of them.
 */
async function measureRound(scenario: string, round: number): Promise<Sample[][]> {
  const running: Running[] = [];
  try {
    for (const contender of contenders) {
      running.push(await suite.start(contender, scenario));
    }
    for (const { drive } of running) {
      await drive(warmupMs);
    }
    const taken = running.map((): Sample[] => []);
    for (let slice = 0; slice < slices; slice++) {
      for (const position of turnOrder(round, slice)) {
        taken[position]!.push(await running[position]!.drive(sliceMs));
      }
    }
    return taken;
  } finally {
    await stopAll(running.map(({ child }) => child));
  }
}

const samples: BenchResults['samples'] = {};
try {
  for (let round = 0; round < rounds; round++) {
    for (const scenario of scenarios) {
      const taken = await measureRound(scenario, round);
      const line = contenders.map(({ id }, i) => {
        ((samples[scenario] ??= {})[id] ??= []).push(taken[i]!);
        const { rps, cpu } = mergeSlices(taken[i]!);
        return `${id} ${Math.round(rps)}/s (cpu ${cpu.toFixed(2)})`;
      });
      console.log(`[${round + 1}/${rounds}] ${scenario}: ${line.join(', ')}`);
    }
  }
} finally {
  await suite.stop?.();
}

const results: BenchResults = {
  suite: suiteName,
  node: process.version,
  cpu: `${cpus()[0]?.model.trim() || 'an unknown CPU'} (${cpus().length} CPUs)`,
  rounds,
  samples,
};
const out = resolve(process.env.BENCH_OUT || join(here, 'results', `${suiteName}.json`));
mkdirSync(dirname(out), { recursive: true });
writeFileSync(out, JSON.stringify(results, null, 2));
console.log(`Wrote ${out}`);
