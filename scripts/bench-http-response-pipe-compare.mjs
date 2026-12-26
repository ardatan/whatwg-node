#!/usr/bin/env node
/**
 * Compare header-only vs body fetch cost against origin/master (±10% gate).
 */
import { execSync } from 'node:child_process';

const root = execSync('git rev-parse --show-toplevel', { encoding: 'utf8' }).trim();
process.chdir(root);

const prSha = execSync('git rev-parse HEAD', { encoding: 'utf8' }).trim();
execSync('git fetch origin master', { stdio: 'inherit' });

function benchRef(ref) {
  execSync(`git checkout ${ref} -- packages/node-fetch/src`, { stdio: 'inherit' });
  return JSON.parse(
    execSync('npx tsx scripts/bench-http-response-pipe-once.mjs', {
      encoding: 'utf8',
      env: { ...process.env, BENCH_ITERATIONS: process.env.BENCH_ITERATIONS || '2500' },
    }),
  );
}

console.log('Benchmarking origin/master node-fetch/src...');
const master = benchRef('origin/master');

console.log('Benchmarking PR node-fetch/src...');
const pr = benchRef(prSha);

const scenarios = ['noConsumeBody', 'consumeBody'];
console.log('\n| scenario | metric | master (ms) | PR (ms) | Δ vs master |');
console.log('| --- | --- | ---: | ---: | ---: |');
let failed = false;
for (const scenario of scenarios) {
  for (const metric of ['mean', 'p95']) {
    const masterValue = master[scenario][metric];
    const prValue = pr[scenario][metric];
    const deltaPct = ((prValue / masterValue - 1) * 100).toFixed(1);
    console.log(
      `| ${scenario} | ${metric} | ${masterValue.toFixed(3)} | ${prValue.toFixed(3)} | ${deltaPct}% |`,
    );
    if (prValue > masterValue * 1.1) {
      failed = true;
      console.error(
        `${scenario}.${metric}: PR is more than 10% slower than master (${prValue} > ${masterValue * 1.1})`,
      );
    }
  }
}

if (failed) {
  process.exit(1);
}
