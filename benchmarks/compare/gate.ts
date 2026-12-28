/**
 * Pure benchmark gate. Two rules, both on ratios of samples taken on the same
 * machine in the same round, never on absolute numbers:
 *
 * 1. The PR must not be slower than a competitor (undici and native fetch, or srvx).
 * 2. The PR must not be slower than its base commit. Rule 1 alone would let a large
 *    lead shrink to nothing before anything fails.
 *
 * "Slower" means that the median ratio is below `1 - margin`.
 */

export interface Sample {
  /** Completed requests per second. */
  rps: number;
  /** Latency percentiles in milliseconds. */
  p50: number;
  p99: number;
  /** CPU cores used by the measured process. */
  cpu: number;
}

export type SuiteName = 'fetch' | 'server' | 'uws';

export interface BenchResults {
  suite: SuiteName;
  node: string;
  /** Model and number of CPUs. Shown because ratios against a competitor differ between runners. */
  cpu: string;
  rounds: number;
  /** Scenario id, then contender id, then round, then slice. */
  samples: Record<string, Record<string, Sample[][]>>;
}

export interface SuiteDefinition {
  title: string;
  /** Row label of the PR's own build. */
  subject: string;
  scenarios: Record<string, { name: string }>;
  /** Shown below the title. */
  note?: string;
  /** Contender id to row label. Empty when the suite only compares with the base. */
  competitors: Record<string, string>;
  /**
   * `scenario/competitor` pairs where master was already slower on a GitHub runner when
   * the pair was added. They are reported as behind, but only rule 2 can fail them.
   * Remove a pair once it stays ahead on different runners, so that rule 1 protects it.
   */
  knownBehind: readonly string[];
}

export type Status = 'pass' | 'behind' | 'known-behind' | 'regression' | 'shrank';

export interface Comparison {
  scenario: string;
  against: string;
  /** Median over the rounds of PR throughput divided by the other's throughput. */
  ratio: number;
  min: number;
  max: number;
  /** For a competitor: the base commit's ratio against it in the same run. */
  baseRatio?: number;
  status: Status;
}

export interface GateResult {
  comparisons: Comparison[];
  failures: string[];
  /** Pairs in `knownBehind` where the PR was ahead by more than the margin in this run. */
  aheadInThisRun: string[];
}

export const BASE = 'base';
export const SUBJECT = 'pr';

/** See "Noise margin" in README.md for the measurements behind this value. */
export const NOISE_MARGIN = 0.05;

/** Different suites share scenario ids, so a wrong file could otherwise pass as this suite. */
export function parseResults(json: string, suite: SuiteName): BenchResults {
  const results = JSON.parse(json) as BenchResults;
  if (results.suite !== suite) {
    throw new Error(`Expected results of the ${suite} suite, received ${results.suite}`);
  }
  return results;
}

export function median(values: number[]): number {
  if (!values.length) {
    return Number.NaN;
  }
  const sorted = [...values].sort((a, b) => a - b);
  const mid = sorted.length >> 1;
  return sorted.length % 2 ? sorted[mid]! : (sorted[mid - 1]! + sorted[mid]!) / 2;
}

export function mergeSlices(slices: Sample[]): Sample {
  const of = (key: keyof Sample) => median(slices.map(slice => slice[key]));
  return { rps: of('rps'), p50: of('p50'), p99: of('p99'), cpu: of('cpu') };
}

/**
 * Slices with the same index ran next to each other. Dividing them pairwise cancels
 * CPU speed changes that are longer than a slice.
 */
function pairedRatio(own: Sample[], other: Sample[]): number {
  return median(own.map((slice, i) => slice.rps / other[i]!.rps));
}

/**
 * Whether every slice of every round has a usable partner. This has to be checked before
 * a median is taken, because a median can hide the slices that are missing.
 */
function isComplete(own: Sample[][], other: Sample[][] | undefined): other is Sample[][] {
  const usable = ({ rps }: Sample) => Number.isFinite(rps) && rps > 0;
  return (
    own.length === other?.length &&
    own.every((slices, round) => {
      const others = other[round]!;
      return (
        slices.length > 0 &&
        slices.length === others.length &&
        slices.every(usable) &&
        others.every(usable)
      );
    })
  );
}

const percent = (ratio: number) => `${ratio >= 1 ? '+' : ''}${((ratio - 1) * 100).toFixed(1)}%`;

export function evaluate(
  results: BenchResults,
  suite: SuiteDefinition,
  baseLabel = 'base',
  /** Fail when the base was not measured, instead of skipping that comparison. */
  requireBase = false,
): GateResult {
  const comparisons: Comparison[] = [];
  const failures: string[] = [];
  const aheadInThisRun: string[] = [];

  for (const [scenario, { name }] of Object.entries(suite.scenarios)) {
    const byContender = results.samples[scenario];
    const own = byContender?.[SUBJECT];
    if (!own?.length) {
      failures.push(`${name}: no result for this PR`);
      continue;
    }
    if (own.length !== results.rounds) {
      failures.push(`${name}: ${own.length} of ${results.rounds} rounds measured`);
      continue;
    }
    const others = [
      ...(requireBase || byContender![BASE] ? [BASE] : []),
      ...Object.keys(suite.competitors),
    ];
    if (!others.length) {
      failures.push(`${name}: nothing to compare with`);
    }
    for (const against of others) {
      const other = byContender![against];
      if (!isComplete(own, other)) {
        failures.push(
          `${name}: incomplete comparison with ${suite.competitors[against] ?? baseLabel}`,
        );
        continue;
      }
      const ratios = own.map((slices, round) => pairedRatio(slices, other[round]!));
      const ratio = median(ratios);
      const slower = ratio < 1 - NOISE_MARGIN;
      const pair = `${scenario}/${against}`;
      const known = suite.knownBehind.includes(pair);
      let status: Status = 'pass';
      if (against === BASE) {
        if (slower) {
          status = 'regression';
          failures.push(`${name}: ${percent(ratio)} throughput vs ${baseLabel}`);
        }
      } else if (known && ratio < 1) {
        status = 'known-behind';
      } else if (slower) {
        status = 'behind';
        failures.push(`${name}: ${percent(ratio)} throughput vs ${suite.competitors[against]}`);
      }
      if (known && ratio > 1 + NOISE_MARGIN) {
        aheadInThisRun.push(pair);
      }
      let baseRatio: number | undefined;
      const base = byContender![BASE];
      if (against !== BASE && base) {
        if (isComplete(base, other)) {
          baseRatio = median(base.map((slices, round) => pairedRatio(slices, other[round]!)));
          // Catches a shrinking lead, and a competitor that gets faster than our code follows.
          if (ratio < baseRatio * (1 - NOISE_MARGIN)) {
            failures.push(
              `${name}: ratio vs ${suite.competitors[against]} ${ratio.toFixed(2)}×, ${baseLabel} ${baseRatio.toFixed(2)}×`,
            );
            if (status === 'pass') {
              status = 'shrank';
            }
          }
        } else if (requireBase) {
          failures.push(
            `${name}: incomplete comparison of ${baseLabel} with ${suite.competitors[against]}`,
          );
        }
      }
      comparisons.push({
        scenario,
        against,
        ratio,
        min: Math.min(...ratios),
        max: Math.max(...ratios),
        ...(baseRatio == null ? {} : { baseRatio }),
        status,
      });
    }
  }
  return { comparisons, failures, aheadInThisRun };
}

const STATUS_CELL: Record<Status, string> = {
  pass: '✅',
  behind: '❌ behind',
  regression: '❌ regression',
  shrank: '❌ lead shrank',
  'known-behind': '⚠️ behind (known)',
};

const formatCount = (value: number) => Math.round(value).toLocaleString('en-US');
const formatMs = (value: number) => `${value.toFixed(2)} ms`;

export function renderMarkdown(
  results: BenchResults,
  suite: SuiteDefinition,
  gate: GateResult,
  baseLabel = 'base',
): string {
  const against = (scenario: string, id: string) =>
    gate.comparisons.find(c => c.scenario === scenario && c.against === id);
  const hasBase = gate.comparisons.some(c => c.against === BASE);
  const margin = `${Math.round(NOISE_MARGIN * 100)}%`;

  const lines = [`### 📊 ${suite.title}`, ''];
  if (suite.note) {
    lines.push(`_${suite.note}_`, '');
  }
  if (gate.failures.length) {
    lines.push('**❌ Gate failed**', '', ...gate.failures.map(failure => `- ${failure}`));
  } else {
    lines.push('**✅ Gate passed**');
  }
  const knownBehind = gate.comparisons.filter(c => c.status === 'known-behind').length;
  if (knownBehind) {
    lines.push(
      '',
      `**⚠️ Still slower than a competitor in ${knownBehind} known ${knownBehind === 1 ? 'comparison' : 'comparisons'}**`,
    );
  }
  if (Object.keys(suite.competitors).length) {
    lines.push('');
  }
  for (const [id, label] of Object.entries(suite.competitors)) {
    const pairs = gate.comparisons.filter(c => c.against === id);
    const ahead = pairs.filter(c => c.ratio >= 1).length;
    lines.push(`- vs ${label}: faster in **${ahead} of ${pairs.length}** scenarios`);
  }

  lines.push(
    '',
    ...(hasBase
      ? [
          '| Scenario | Implementation | Req/s | p50 | p99 | This PR vs it | Base vs it | Range over rounds | Gate |',
          '|---|---|---:|---:|---:|---:|---:|---:|---|',
        ]
      : [
          '| Scenario | Implementation | Req/s | p50 | p99 | This PR vs it | Range over rounds | Gate |',
          '|---|---|---:|---:|---:|---:|---:|---|',
        ]),
  );
  for (const [scenario, { name }] of Object.entries(suite.scenarios)) {
    const rows: [string, string][] = [
      [SUBJECT, `**${suite.subject}**`],
      ...(hasBase ? [[BASE, baseLabel] as [string, string]] : []),
      ...Object.entries(suite.competitors),
    ];
    rows.forEach(([id, label], index) => {
      const rounds = results.samples[scenario]?.[id]?.map(mergeSlices) ?? [];
      const cell = (key: keyof Sample, format: (value: number) => string) =>
        rounds.length ? format(median(rounds.map(sample => sample[key]))) : 'n/a';
      const comparison = against(scenario, id);
      lines.push(
        `| ${[
          index === 0 ? name : '',
          label,
          cell('rps', formatCount),
          cell('p50', formatMs),
          cell('p99', formatMs),
          comparison ? `**${percent(comparison.ratio)}**` : '',
          ...(hasBase
            ? [comparison?.baseRatio == null ? '' : `**${percent(comparison.baseRatio)}**`]
            : []),
          comparison ? `${percent(comparison.min)} to ${percent(comparison.max)}` : '',
          comparison ? STATUS_CELL[comparison.status] : '',
        ].join(' | ')} |`,
      );
    });
  }

  lines.push(
    '',
    `_"This PR vs it" is the median over ${results.rounds} rounds of the throughput ratio within a round. Above 0% means this PR is faster. Node ${results.node} on ${results.cpu}, rotated order._`,
    '',
    `_Gate: fail when this PR is more than ${margin} slower than ${[
      ...(hasBase ? [baseLabel] : []),
      ...Object.values(suite.competitors),
    ].join(' or ')}. ${margin} is the noise margin, see \`benchmarks/compare/README.md\`._`,
    ...(hasBase && Object.keys(suite.competitors).length
      ? [
          '',
          `_It also fails when the ratio of this PR against ${Object.values(suite.competitors).join(' or ')} is more than ${margin} worse than the ratio of ${baseLabel} in this run. This includes pairs in \`knownBehind\`._`,
        ]
      : []),
  );
  if (!hasBase) {
    lines.push(
      '',
      '_No base build was measured, so a regression that still beats the others is not detected._',
    );
  }
  if (knownBehind) {
    lines.push(
      '',
      `_⚠️ behind (known): \`master\` was already slower here on a GitHub runner when the pair was listed. These rows do not fail only because they are behind. They do fail when this PR is more than ${margin} slower than its base, or when its lead shrank by more than ${margin} since ${baseLabel}._`,
    );
  }
  if (gate.aheadInThisRun.length) {
    lines.push(
      '',
      `_Ahead in this run: ${gate.aheadInThisRun.map(pair => `\`${pair}\``).join(', ')}. Results against a competitor differ between runners, so one run is not a reason to remove a pair from \`knownBehind\`. Remove it after it has stayed ahead on different runners._`,
    );
  }
  return `${lines.join('\n')}\n`;
}
