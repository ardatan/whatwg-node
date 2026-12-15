/**
 * Compare fetch-client benchmark JSON (master vs PR), fail on >10% regression, update PR sticky comment.
 *
 * Usage: node scripts/ci-fetch-client-perf-gate.mjs master.json pr.json
 */
import { readFileSync } from 'node:fs';

const REGRESSION_LIMIT = 0.1; // fail if PR < 90% of master req/s
const COMMENT_KEY = 'fetch-client-perf-vs-master';

const masterFile = process.argv[2];
const prFile = process.argv[3];
if (!masterFile || !prFile) {
  console.error('Usage: ci-fetch-client-perf-gate.mjs <master.json> <pr.json>');
  process.exit(1);
}

const master = JSON.parse(readFileSync(masterFile, 'utf8'));
const pr = JSON.parse(readFileSync(prFile, 'utf8'));

const rows = [];
let failed = false;

for (const name of Object.keys(master.scenarios)) {
  const m = master.scenarios[name]?.reqPerSec;
  const p = pr.scenarios[name]?.reqPerSec;
  if (m == null || p == null) {
    console.error(`Missing scenario ${name}`);
    process.exit(1);
  }
  const ratio = p / m;
  const deltaPct = (ratio - 1) * 100;
  const pass = ratio >= 1 - REGRESSION_LIMIT;
  if (!pass) {
    failed = true;
  }
  rows.push({ name, master: m, pr: p, deltaPct, pass });
}

const table = [
  '| Scenario | master req/s | PR req/s | Δ vs master |',
  '| --- | ---: | ---: | ---: |',
  ...rows.map(r => {
    const sign = r.deltaPct >= 0 ? '+' : '';
    const icon = r.pass ? '✅' : '❌';
    return `| \`${r.name}\` | ${Math.round(r.master)} | ${Math.round(r.pr)} | ${icon} ${sign}${r.deltaPct.toFixed(1)}% |`;
  }),
].join('\n');

const body = [
  `<!-- commentKey:${COMMENT_KEY} -->`,
  '### Fetch client performance vs `master`',
  '',
  failed
    ? `**CI failed:** PR is more than ${REGRESSION_LIMIT * 100}% slower than \`master\` on at least one scenario (threshold: ≥${(1 - REGRESSION_LIMIT) * 100}% of master req/s).`
    : `**CI passed:** PR is within ${REGRESSION_LIMIT * 100}% of \`master\` on all scenarios.`,
  '',
  table,
  '',
  `<details><summary>Run metadata</summary>`,
  '',
  `- master Node: \`${master.node}\``,
  `- PR Node: \`${pr.node}\``,
  `- Gate: PR req/s must be ≥ **${(1 - REGRESSION_LIMIT) * 100}%** of master`,
  '',
  `</details>`,
].join('\n');

console.log(body);

const prNumber = process.env.GITHUB_PR || process.env.GITHUB_EVENT_PULL_REQUEST_NUMBER;
const token = process.env.GITHUB_TOKEN;
const repo = process.env.GITHUB_REPOSITORY || 'ardatan/whatwg-node';

if (token && prNumber) {
  await upsertComment({ token, repo, prNumber, body });
} else {
  console.log('No GITHUB_TOKEN/GITHUB_PR; skipping PR comment.');
}

if (failed) {
  process.exit(1);
}

async function upsertComment({ token, repo, prNumber, body }) {
  const [owner, name] = repo.split('/');
  const headers = {
    accept: 'application/vnd.github+json',
    authorization: `Bearer ${token}`,
    'content-type': 'application/json',
  };
  const listRes = await fetch(
    `https://api.github.com/repos/${owner}/${name}/issues/${prNumber}/comments`,
    { headers },
  );
  const comments = await listRes.json();
  const marker = `<!-- commentKey:${COMMENT_KEY} -->`;
  const existing = Array.isArray(comments) ? comments.find(c => c.body?.includes(marker)) : null;

  if (existing) {
    const res = await fetch(
      `https://api.github.com/repos/${owner}/${name}/issues/comments/${existing.id}`,
      { method: 'PATCH', headers, body: JSON.stringify({ body }) },
    );
    if (!res.ok) {
      console.error('Failed to update comment', res.status, await res.text());
    }
    return;
  }

  const res = await fetch(
    `https://api.github.com/repos/${owner}/${name}/issues/${prNumber}/comments`,
    {
      method: 'POST',
      headers,
      body: JSON.stringify({ body }),
    },
  );
  if (!res.ok) {
    console.error('Failed to create comment', res.status, await res.text());
  }
}
