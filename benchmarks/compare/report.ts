/**
 * Render the results of `run.ts` as Markdown and exit with 1 when the gate fails.
 *
 * Env: BASE_LABEL, REQUIRE_BASE, HEAD_SHA, RUN_URL, GITHUB_STEP_SUMMARY (all optional).
 */
import { appendFileSync, readFileSync, writeFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { evaluate, renderMarkdown, type BenchResults, type SuiteName } from './gate.ts';
import { suites } from './suites.ts';

const name = process.argv[2] as SuiteName;
const suite = suites[name];
if (!suite) {
  throw new Error('Usage: node report.ts <fetch|server|uws> [results.json] [body.md]');
}
const defaultPath = (extension: string) =>
  fileURLToPath(new URL(`./results/${name}.${extension}`, import.meta.url));
const input = process.argv[3] ?? defaultPath('json');
const output = process.argv[4] ?? defaultPath('md');

const results = JSON.parse(readFileSync(input, 'utf8')) as BenchResults;
const baseLabel = process.env['BASE_LABEL'] || 'base';
const gate = evaluate(results, suite, baseLabel, process.env['REQUIRE_BASE'] === 'true');

const { HEAD_SHA, RUN_URL, GITHUB_STEP_SUMMARY } = process.env;
const source = [
  HEAD_SHA && `Commit \`${HEAD_SHA.slice(0, 7)}\``,
  RUN_URL && `[workflow run](${RUN_URL})`,
].filter(Boolean);
const body =
  renderMarkdown(results, suite, gate, baseLabel) +
  (source.length ? `\n${source.join(' · ')}\n` : '');

writeFileSync(output, body);
if (GITHUB_STEP_SUMMARY) {
  appendFileSync(GITHUB_STEP_SUMMARY, body);
}
console.log(body);
if (gate.failures.length) {
  console.error(`Benchmark gate failed:\n${gate.failures.join('\n')}`);
  process.exitCode = 1;
}
