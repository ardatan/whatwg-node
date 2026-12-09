---
'@whatwg-node/node-fetch': minor
'@whatwg-node/fetch': minor
---

Add optional `undici` dispatch transport (Node only).

When `undici` is installed under Node, `@whatwg-node/node-fetch` uses undici's low-level
`dispatch` API with `Agent.compose(dns, redirect, decompress)` (not `undici.fetch` / `request`)
for HTTP(S), including HTTP/2. After auto-decompress, `Content-Encoding` / `Content-Length` are
removed so the headers match the decoded body (same on the `node:http` fallback).

Without `undici`, or on Bun / Deno, behavior uses `node:http` or the runtime's native fetch as
before.

An experimental `undici.request` + `body.bytes()` fast path (similar to Hive Gateway subgraph fetch)
is available when `WHATWG_NODE_UNDICI_BUFFERED=1` is set. On loopback benchmarks the default
`dispatch` + streaming `PonyfillResponse` path is faster for typical JSON at high concurrency; keep
the buffered mode opt-in until it wins on real workloads.
