#!/usr/bin/env bash
set -euo pipefail

ROOT="$(cd "$(dirname "$0")/../.." && pwd)"
cd "$ROOT"

SCENARIO="${SCENARIO:?SCENARIO is required}"
K6_JS="$ROOT/benchmarks/node-fetch/k6.js"
SUMMARY_MASTER="/tmp/node-fetch-k6-master-${SCENARIO}.json"
SUMMARY_PR="/tmp/node-fetch-k6-pr-${SCENARIO}.json"
SERVER_PID=""

cleanup() {
  if [[ -n "$SERVER_PID" ]] && kill -0 "$SERVER_PID" 2>/dev/null; then
    kill "$SERVER_PID" 2>/dev/null || true
    wait "$SERVER_PID" 2>/dev/null || true
  fi
}
trap cleanup EXIT

start_server() {
  if [[ -n "$SERVER_PID" ]] && kill -0 "$SERVER_PID" 2>/dev/null; then
    kill "$SERVER_PID" 2>/dev/null || true
    wait "$SERVER_PID" 2>/dev/null || true
    SERVER_PID=""
  fi
  npm run start:server --prefix benchmarks/node-fetch &
  SERVER_PID=$!
  curl --retry 30 --retry-delay 1 --retry-connrefused -sf "http://localhost:50001/activeHandles" >/dev/null
}

restore_node_fetch() {
  local ref="$1"
  git checkout "$ref" -- packages/node-fetch/src
}

PR_SHA="$(git rev-parse HEAD)"
git fetch origin master

echo "Running master baseline for scenario=${SCENARIO}..."
restore_node_fetch "origin/master"
start_server
env -u GITHUB_TOKEN -u GITHUB_PR -u MASTER_COMPARISON_TABLE \
  k6 run --summary-export "$SUMMARY_MASTER" "$K6_JS"
cleanup

MASTER_P95="$(node benchmarks/node-fetch/extract-k6-metric.mjs "$SUMMARY_MASTER")"
MASTER_AVG="$(node benchmarks/node-fetch/extract-k6-metric.mjs "$SUMMARY_MASTER" http_req_duration avg)"
MASTER_RPS="$(node benchmarks/node-fetch/extract-k6-metric.mjs "$SUMMARY_MASTER" http_reqs rate)"

echo "Master baseline: p(95)=${MASTER_P95}ms avg=${MASTER_AVG}ms rps=${MASTER_RPS}"

echo "Running PR benchmark..."
restore_node_fetch "$PR_SHA"
start_server

export MASTER_HTTP_REQ_DURATION_P95="$MASTER_P95"
export MASTER_HTTP_REQ_DURATION_AVG="$MASTER_AVG"
export MASTER_HTTP_REQS_RATE="$MASTER_RPS"
export MASTER_COMPARISON_TABLE="yes"

k6 run --summary-export "$SUMMARY_PR" "$K6_JS"
K6_EXIT=$?

PR_P95="$(node benchmarks/node-fetch/extract-k6-metric.mjs "$SUMMARY_PR")"
PR_AVG="$(node benchmarks/node-fetch/extract-k6-metric.mjs "$SUMMARY_PR" http_req_duration avg)"
PR_RPS="$(node benchmarks/node-fetch/extract-k6-metric.mjs "$SUMMARY_PR" http_reqs rate)"

MAX_ALLOWED_P95="$(node -e "console.log(${MASTER_P95} * 1.1)")"
echo "PR results: p(95)=${PR_P95}ms avg=${PR_AVG}ms rps=${PR_RPS}"
echo "Max allowed p(95) vs master (+10%): ${MAX_ALLOWED_P95}ms"

if node -e "process.exit(Number(${PR_P95}) > Number(${MAX_ALLOWED_P95}) ? 1 : 0)"; then
  echo "Performance regression: PR p(95) is more than 10% slower than master."
  exit 1
fi

exit "$K6_EXIT"