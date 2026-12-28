# Benchmark comparison

Compares the built packages of this repository with their alternatives, and fails a pull request
when they fall behind.

| Suite    | Subject                   | Compared with                                  | Load                                                      |
| -------- | ------------------------- | ---------------------------------------------- | --------------------------------------------------------- |
| `fetch`  | `@whatwg-node/node-fetch` | `undici` from npm, Node's `globalThis.fetch`   | `fetch` calls to a `node:http` server                     |
| `server` | `@whatwg-node/server`     | `srvx` with `FastResponse`, as its docs advise | [`oha`](https://github.com/hatoo/oha), the tool srvx uses |

## Run

```bash
npm run build
npm run bench:fetch --workspace=@benchmarks/compare
npm run bench:server --workspace=@benchmarks/compare # needs oha 1.17.0 on PATH or in OHA_BIN
npm run report --workspace=@benchmarks/compare -- fetch
```

Set `BENCH_BASE_DIR` to a second checkout that is installed and built to compare with it as well. To
try something quickly, use `BENCH_ROUNDS`, `BENCH_SLICES`, `BENCH_SLICE_MS`, `BENCH_WARMUP_MS` and
`BENCH_SCENARIOS` (comma separated ids). The report fails on scenarios that were left out.

## How it measures

- A round starts one new process per contender and scenario, and warms it up for a second.
- The contenders then take turns in ten 200 ms slices each. The order rotates.
- Slices that ran next to each other are divided pairwise. The result is the median of the slices in
  a round, then the median of the rounds (8 for `fetch`, 9 for `server`).
- Every scenario checks the response, so a contender cannot win by doing less.
- `fetch` and `server` handlers use the classes of their own library, for example `Response` and
  `ReadableStream` from `@whatwg-node/fetch`, or `FastResponse` from srvx.

## Gate

The gate only uses ratios from the same machine and round. It fails when the pull request is more
than 5% slower than

1. a competitor, or
2. its base commit, built and measured in the same run. Without this, `fetch` could lose most of its
   lead before the first rule notices.

`knownBehind` in `suites.ts` lists the pairs where `master` was already slower when the gate was
added. They are shown as behind and only the second rule can fail them. Remove a pair once it is
ahead. The report says when that is the case.

## Noise margin

The margin comes from comparing two builds of the same commit, on Node 26 on a 4 vCPU VM: three
`server` runs and one `fetch` run, 17 comparisons. The results were off by 1.2% (root mean square)
and 2.1% at most. 5% is about four times the first number.

That is a small sample, and `fetch` rests on a single run. The first run on a GitHub runner was
noisier: 3.0% (root mean square) and 7.6% at most over 9 comparisons of equal builds. So 5% can fail
a pull request that changes nothing, and the value still has to be settled.

The comment shows the range over the rounds, and the raw samples are in the workflow artifact. Use
them to check the margin: a pull request that does not touch `packages` compares two equal builds.
