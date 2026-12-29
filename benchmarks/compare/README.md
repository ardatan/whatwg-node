# Benchmark comparison

Compares the built packages of this repository with their alternatives and with the base commit, and
fails a pull request when they fall behind.

| Suite    | Subject                                 | Compared with                                  | Load                                                      |
| -------- | --------------------------------------- | ---------------------------------------------- | --------------------------------------------------------- |
| `fetch`  | `@whatwg-node/node-fetch`               | `undici` from npm, Node's `globalThis.fetch`   | `fetch` calls to a `node:http` server                     |
| `server` | `@whatwg-node/server`                   | `srvx` with `FastResponse`, as its docs advise | [`oha`](https://github.com/hatoo/oha), the tool srvx uses |
| `uws`    | `@whatwg-node/server` on uWebSockets.js | only the base commit                           | `oha`                                                     |

`uws` has no competitor on purpose. It only shows whether our uWebSockets.js path gets slower.

## Run

```bash
npm run build
npm run bench:fetch --workspace=@benchmarks/compare
npm run bench:server --workspace=@benchmarks/compare                           # needs oha 1.17.0 on PATH or in OHA_BIN
BENCH_BASE_DIR=/path/to/base npm run bench:uws --workspace=@benchmarks/compare # needs oha and a base
npm run report --workspace=@benchmarks/compare -- fetch
```

Set `BENCH_BASE_DIR` to a second checkout that is installed and built to compare with it as well. To
try something quickly, use `BENCH_ROUNDS`, `BENCH_SLICES`, `BENCH_SLICE_MS`, `BENCH_WARMUP_MS` and
`BENCH_SCENARIOS` (comma separated ids). The report fails on scenarios that were left out.

## How it measures

- A round starts one new process per contender and scenario, and warms it up for a second.
- The contenders then take turns in 100 ms slices: 30 each per round for `fetch`, 40 for `server`
  and 60 for `uws`. The pull request and its base always run next to each other, and every second
  turn is reversed.
- In `fetch` no contender runs twice in a row. A process that has just run is about 5 to 17% faster
  in its next slice, and with the order of the other suites the pull request never gets such a
  slice.
- `fetch` samples also record the minor page faults per request in `faults`. The gate does not use
  them.
- In the two 1 MB `fetch` scenarios, every contender runs with glibc settings that keep freed
  memory. Otherwise glibc returns freed 64 KB chunks to the kernel, and the number of page faults
  that follows differs from process to process. That moved the ratio of two equal builds by more
  than 5% on some runners. The settings are the same for all contenders. They remove a cost that
  `@whatwg-node/node-fetch` pays more often than `undici` and native fetch in the streamed scenario,
  so that comparison shifts in our favor compared with the default allocator. Locally, the lead over
  `undici` there went from about 9 to 14% to about 20 to 21%.
- Slices with the same index are divided pairwise. The result is the median of the slices in a
  round, then the median of the rounds (8 for `fetch`, 9 for the others).
- Every scenario checks the response, so a contender cannot win by doing less.
- A server that crashes, resets connections or sends another status stops the run. No result is
  written.
- `fetch` and `server` handlers use the classes of their own library, for example `Response` and
  `ReadableStream` from `@whatwg-node/fetch`, or `FastResponse` from srvx.

## Gate

The gate only uses ratios from the same machine and round. It fails when the pull request is more
than 5% slower than

1. a competitor, or
2. its base commit, built and measured in the same run. Without this, `fetch` could lose most of its
   lead before the first rule notices.

The table also shows the base commit's ratio against each competitor. That column is for information
only. Both builds are measured against the same competitor samples, so a change between the two
ratios is the direct comparison with the base.

`knownBehind` in `suites.ts` lists the pairs where `master` was already slower on a GitHub runner:
`srvx` for GET plain text, GET JSON and POST JSON, `undici` for the streamed 1 MB response, and both
competitors for GET small JSON. They are shown as behind and only the second rule can fail them.

Results against a competitor differ between runners. GET small JSON was 14% faster than `undici` in
one run and 22% slower in another, while the base comparison stayed within 3% in both. The CPU is
the likely cause but this is not confirmed, so the report names it. Remove a pair from the list only
after it has stayed ahead on different runners, not after one good run.

## Noise margin

The margin is 5%. To see how far two equal builds can differ, compare a commit with itself: the
`base` rows of a pull request that does not touch `packages` show exactly that.

| Where                                   | Slices per round   | Comparisons | Root mean square | Largest |
| --------------------------------------- | ------------------ | ----------: | ---------------: | ------: |
| 4 vCPU VM, 3 `server` and 1 `fetch` run | 10 of 200 ms       |          17 |             1.2% |    2.1% |
| GitHub runner, `fetch` and `server`     | 10 of 200 ms       |           9 |             3.0% |    7.6% |
| GitHub runner, all suites               | 30 to 60 of 100 ms |          12 |             1.1% |    2.7% |

The first runner result was too noisy for a 5% margin. Nearly all of its noise came from differences
between slices and little from differences between processes, most likely because the CPU changes
speed within a few hundred milliseconds. That is why a round now has more and shorter slices. The
last row is a single run.

If the gate fails on equal builds, look at the raw samples in the workflow artifact and reduce the
noise. Do not rerun until it passes.
