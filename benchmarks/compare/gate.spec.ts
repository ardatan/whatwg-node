import { describe, expect, it } from '@jest/globals';
import {
  evaluate,
  NOISE_MARGIN,
  parseResults,
  renderMarkdown,
  type BenchResults,
  type Sample,
  type SuiteDefinition,
} from './gate.ts';

const suite: SuiteDefinition = {
  title: 'ours vs rival',
  subject: 'ours',
  scenarios: { json: { name: 'GET JSON' } },
  competitors: { rival: 'rival 1.0.0' },
  knownBehind: [],
};

const sample = (rps: number): Sample => ({ rps, p50: 1, p99: 2, cpu: 1 });

/** One round per number, with three equal slices each. */
const rounds = (...values: number[]) => values.map(rps => [sample(rps), sample(rps), sample(rps)]);

const results = (samples: Record<string, Sample[][]>): BenchResults => ({
  suite: 'fetch',
  node: 'v26.0.0',
  cpu: 'Test CPU (4 CPUs)',
  rounds: samples['pr']?.length ?? 0,
  samples: { json: samples },
});

const justInside = 1000 * (1 - NOISE_MARGIN) + 1;
const justOutside = 1000 * (1 - NOISE_MARGIN) - 1;

describe('benchmark gate', () => {
  it('passes when the PR beats the competitor and matches the base', () => {
    const gate = evaluate(
      results({
        pr: rounds(1500, 1500, 1500),
        base: rounds(1500, 1500, 1500),
        rival: rounds(1000, 1000, 1000),
      }),
      suite,
    );
    expect(gate.failures).toEqual([]);
    expect(gate.comparisons.map(c => c.status)).toEqual(['pass', 'pass']);
  });

  it('fails only when the PR is behind the competitor by more than the margin', () => {
    const against = (rps: number) =>
      evaluate(results({ pr: rounds(rps, rps, rps), rival: rounds(1000, 1000, 1000) }), suite)
        .failures;
    expect(against(justInside)).toEqual([]);
    expect(against(justOutside)).toHaveLength(1);
  });

  it('fails a regression that still beats the competitor', () => {
    const gate = evaluate(
      results({
        pr: rounds(1500, 1500, 1500),
        base: rounds(2000, 2000, 2000),
        rival: rounds(1000, 1000, 1000),
      }),
      suite,
      '`master`',
    );
    // The lead against the rival shrank as well, from 2.00× to 1.50×.
    expect(gate.failures).toEqual([
      'GET JSON: -25.0% throughput vs `master`',
      'GET JSON: ratio vs rival 1.0.0 1.50×, `master` 2.00×',
    ]);
  });

  it('uses the median round, so one bad round does not fail the gate', () => {
    const gate = evaluate(
      results({ pr: rounds(1000, 100, 1000), rival: rounds(1000, 1000, 1000) }),
      suite,
    );
    expect(gate.failures).toEqual([]);
  });

  it('compares slices pairwise, so a CPU speed change shared by a pair cancels out', () => {
    const gate = evaluate(
      results({
        pr: [[sample(1000), sample(2000), sample(2000)]],
        rival: [[sample(1000), sample(1000), sample(2000)]],
      }),
      suite,
    );
    expect(gate.comparisons[0]!.ratio).toBe(1);
  });

  describe('shrinking lead', () => {
    // The base leads the rival by 1.50×, and still beats the PR in the base comparison.
    const lead = (pr: number) =>
      results({
        pr: rounds(pr, pr, pr),
        base: rounds(1500, 1500, 1500),
        rival: rounds(1000, 1000, 1000),
      });

    it('fails when the lead shrank by more than the margin, although the PR still wins', () => {
      const gate = evaluate(lead(1400), suite, '`master`');
      // At 1400 the PR is also 6.7% slower than the base itself.
      expect(gate.failures).toEqual([
        'GET JSON: -6.7% throughput vs `master`',
        'GET JSON: ratio vs rival 1.0.0 1.40×, `master` 1.50×',
      ]);
      expect(renderMarkdown(lead(1400), suite, gate, '`master`')).toContain('❌ lead shrank');
    });

    it('passes a stable lead, down to exactly the margin', () => {
      expect(evaluate(lead(1500), suite, '`master`').failures).toEqual([]);
      expect(evaluate(lead(1500 * (1 - NOISE_MARGIN)), suite, '`master`').failures).toEqual([]);
    });

    it('shows the ratio of the PR and of the base against the rival', () => {
      const data = lead(1500);
      const markdown = renderMarkdown(data, suite, evaluate(data, suite, '`master`'), '`master`');
      expect(markdown).toContain('| This PR vs it | Base vs it |');
      expect(markdown).toContain('| **+50.0%** | **+50.0%** |');
    });

    it('fails a known pair whose gap to the rival grew', () => {
      const known = { ...suite, knownBehind: ['json/rival'] };
      const gate = evaluate(
        results({
          pr: rounds(600, 600, 600),
          base: rounds(700, 700, 700),
          rival: rounds(1000, 1000, 1000),
        }),
        known,
      );
      // At 600 the PR is also slower than the base itself.
      expect(gate.failures).toEqual([
        'GET JSON: -14.3% throughput vs base',
        'GET JSON: ratio vs rival 1.0.0 0.60×, base 0.70×',
      ]);
    });
  });

  describe('known behind', () => {
    const known = { ...suite, knownBehind: ['json/rival'] };

    it('reports the gap without failing', () => {
      const data = results({
        pr: rounds(700, 700, 700),
        base: rounds(700, 700, 700),
        rival: rounds(1000, 1000, 1000),
      });
      const gate = evaluate(data, known);
      expect(gate.failures).toEqual([]);
      const markdown = renderMarkdown(data, known, gate);
      expect(markdown).toContain('**-30.0%**');
      expect(markdown).toContain('⚠️ behind (known)');
      expect(markdown).toContain('faster in **0 of 1**');
    });

    it('still fails when the PR falls behind its base', () => {
      const gate = evaluate(
        results({
          pr: rounds(500, 500, 500),
          base: rounds(700, 700, 700),
          rival: rounds(1000, 1000, 1000),
        }),
        known,
      );
      // The base comparison, and the gap to the rival, which grew from 0.70× to 0.50×.
      expect(gate.failures).toEqual([
        'GET JSON: -28.6% throughput vs base',
        'GET JSON: ratio vs rival 1.0.0 0.50×, base 0.70×',
      ]);
    });

    it('does not take one run ahead as a reason to remove the pair', () => {
      const data = results({ pr: rounds(1500, 1500, 1500), rival: rounds(1000, 1000, 1000) });
      const gate = evaluate(data, known);
      expect(gate.failures).toEqual([]);
      expect(gate.aheadInThisRun).toEqual(['json/rival']);
      const markdown = renderMarkdown(data, known, gate);
      expect(markdown).toContain('Ahead in this run: `json/rival`');
      expect(markdown).toContain('one run is not a reason to remove');
    });
  });

  it('names the CPU, because results differ between runners', () => {
    const data = results({ pr: rounds(1500), rival: rounds(1000) });
    expect(renderMarkdown(data, suite, evaluate(data, suite))).toContain('Test CPU (4 CPUs)');
  });

  it.each([
    ['a slice is missing', [[sample(1000), sample(1000)]]],
    ['a slice has no throughput', [[sample(1000), sample(1000), sample(0)]]],
    ['a slice is not a number', [[sample(1000), sample(1000), sample(Number.NaN)]]],
    ['there is an extra round', rounds(1000, 1000)],
    ['a round is empty', [[]]],
  ])('fails when %s, although the median would hide it', (_, base) => {
    const data = results({ pr: rounds(1000), base, rival: rounds(1000) });
    expect(evaluate(data, suite, '`master`', true).failures).toEqual([
      'GET JSON: incomplete comparison with `master`',
      'GET JSON: incomplete comparison of `master` with rival 1.0.0',
    ]);
  });

  it('fails on missing results instead of passing them', () => {
    expect(evaluate(results({}), suite).failures).toHaveLength(1);
    expect(evaluate(results({ pr: rounds(1000) }), suite).failures).toHaveLength(1);
    expect(
      evaluate(results({ pr: rounds(1000, 1000), rival: rounds(1000) }), suite).failures,
    ).toHaveLength(1);
  });

  it('fails without base results when they are required', () => {
    const data = results({ pr: rounds(700), rival: rounds(1000) });
    const known = { ...suite, knownBehind: ['json/rival'] };
    expect(evaluate(data, known, '`master`').failures).toEqual([]);
    expect(evaluate(data, known, '`master`', true).failures).toEqual([
      'GET JSON: incomplete comparison with `master`',
    ]);
  });

  describe('suite without competitors', () => {
    const baseOnly = { ...suite, competitors: {}, note: 'Compared with the base only.' };

    it('fails only on a regression against the base', () => {
      const against = (rps: number) =>
        evaluate(results({ pr: rounds(rps), base: rounds(1000) }), baseOnly).failures;
      expect(against(justInside)).toEqual([]);
      expect(against(justOutside)).toHaveLength(1);
    });

    it('fails when there is no base either', () => {
      expect(evaluate(results({ pr: rounds(1000) }), baseOnly).failures).toEqual([
        'GET JSON: nothing to compare with',
      ]);
    });

    it('says what it is compared with', () => {
      const data = results({ pr: rounds(1000), base: rounds(1000) });
      const markdown = renderMarkdown(
        data,
        baseOnly,
        evaluate(data, baseOnly, '`master`'),
        '`master`',
      );
      expect(markdown).toContain('_Compared with the base only._');
      expect(markdown).toContain('slower than `master`.');
    });
  });

  it('fails when every contender misses the same round', () => {
    const data = results({ pr: rounds(1000, 1000), rival: rounds(1000, 1000) });
    expect(evaluate({ ...data, rounds: 3 }, suite).failures).toEqual([
      'GET JSON: 2 of 3 rounds measured',
    ]);
  });

  it('rejects the results of another suite', () => {
    const json = JSON.stringify(results({}));
    expect(parseResults(json, 'fetch').suite).toBe('fetch');
    expect(() => parseResults(json, 'uws')).toThrow('Expected results of the uws suite');
  });

  it('says that nothing was compared with the base when it was not measured', () => {
    const data = results({ pr: rounds(1500), rival: rounds(1000) });
    expect(renderMarkdown(data, suite, evaluate(data, suite))).toContain('No base build');
  });
});
