// @ts-check

import http from 'k6/http';
import { Trend } from 'k6/metrics';
import { textSummary } from '../textSummary.js';
import { githubComment } from './lib.js';

const scenario = __ENV.SCENARIO;
if (!scenario) {
  throw new Error('SCENARIO env var not defined, see scenarios.ts for available scenarios');
}

const warmupIterations = 200;
const activeHandlesSampleDelay = '5s';

const masterP95 = Number(__ENV.MASTER_HTTP_REQ_DURATION_P95);
const regressionThreshold =
  Number.isFinite(masterP95) && masterP95 > 0 ? masterP95 * 1.1 : undefined;

/** @type{Record<string, string[]>} */
const thresholds = {
  active_handles: ['max<250'], // active handles must be below 250
};
if (regressionThreshold != null) {
  thresholds.http_req_duration = [`p(95)<${regressionThreshold}`];
}

/** @type{import('k6/options').Options} */
export const options = {
  thresholds,
  scenarios: {
    [scenario]: {
      exec: 'runScenario',
      executor: 'constant-vus',
      vus: 100,
      duration: '30s',
      gracefulStop: '5s',
    },
    activeHandlesSampler: {
      exec: 'sampleActiveHandles',
      executor: 'constant-arrival-rate',
      rate: 1,
      timeUnit: '1s',
      duration: '25s',
      startTime: activeHandlesSampleDelay,
      preAllocatedVUs: 1,
      maxVUs: 1,
    },
  },
};

const activeHandles = new Trend('active_handles');

export function setup() {
  for (let i = 0; i < warmupIterations; i++) {
    const res = http.get(`http://localhost:50001/scenarios/${scenario}`);
    if (res.status !== 200) {
      throw new Error(`Warmup request failed with status ${res.status}`);
    }
  }
}

export function runScenario() {
  http.get(`http://localhost:50001/scenarios/${scenario}`);
}

export function sampleActiveHandles() {
  const res = http.get('http://localhost:50001/activeHandles');
  activeHandles.add(parseInt(String(res.body), 10));
}

export function handleSummary(data) {
  if (__ENV.GITHUB_TOKEN) {
    githubComment(data, {
      token: __ENV.GITHUB_TOKEN,
      commit: __ENV.GITHUB_SHA,
      pr: __ENV.GITHUB_PR,
      org: 'ardatan',
      repo: 'whatwg-node',
      commentKey: `@benchmarks/node-fetch+${scenario}`,
      renderTitle({ passes }) {
        return passes
          ? `✅ \`@benchmarks/node-fetch\` results (${scenario})`
          : `❌ \`@benchmarks/node-fetch\` failed (${scenario})`;
      },
      renderMessage({ passes, checks, thresholds }) {
        const result = [];

        if (__ENV.MASTER_COMPARISON_TABLE === 'yes') {
          const masterP95 = __ENV.MASTER_HTTP_REQ_DURATION_P95;
          const masterAvg = __ENV.MASTER_HTTP_REQ_DURATION_AVG;
          const masterRps = __ENV.MASTER_HTTP_REQS_RATE;
          const prP95 = data.metrics?.http_req_duration?.values?.['p(95)'];
          const prAvg = data.metrics?.http_req_duration?.values?.avg;
          const prRps = data.metrics?.http_reqs?.values?.rate;
          const maxP95 = masterP95 != null ? (Number(masterP95) * 1.1).toFixed(2) : null;
          result.push('| | master | PR | Δ vs master |');
          result.push('| --- | ---: | ---: | ---: |');
          if (masterP95 != null && prP95 != null) {
            const delta = ((prP95 / Number(masterP95) - 1) * 100).toFixed(1);
            result.push(
              `| p(95) (ms) | ${Number(masterP95).toFixed(2)} | ${prP95.toFixed(2)} | ${delta}% |`,
            );
          }
          if (masterAvg != null && prAvg != null) {
            const delta = ((prAvg / Number(masterAvg) - 1) * 100).toFixed(1);
            result.push(
              `| avg (ms) | ${Number(masterAvg).toFixed(2)} | ${prAvg.toFixed(2)} | ${delta}% |`,
            );
          }
          if (masterRps != null && prRps != null) {
            const delta = ((prRps / Number(masterRps) - 1) * 100).toFixed(1);
            result.push(
              `| req/s | ${Number(masterRps).toFixed(2)} | ${prRps.toFixed(2)} | ${delta}% |`,
            );
          }
          if (maxP95 != null) {
            result.push('');
            result.push(
              `Regression gate: PR p(95) must stay within **+10%** of master (≤ ${maxP95} ms).`,
            );
          }
        }

        if (thresholds.failures) {
          result.push(`**Performance regression detected**`);
        }

        if (checks.failures) {
          result.push('**Failed assertions detected**');
        }

        if (!passes) {
          result.push(
            `> If the performance regression is expected, please increase the failing threshold.`,
          );
        }

        return result.join('\n');
      },
    });
  }
  return {
    stdout: textSummary(data, { indent: ' ', enableColors: true }),
  };
}
