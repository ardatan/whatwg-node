---
'@whatwg-node/node-fetch': patch
---

Defer piping HTTP response bodies until a consumer reads the body (or on the
next event-loop turn for keep-alive when the body may stay unread). This avoids
eager `PassThrough` buffering when callers only need status and headers. CI
benchmarks compare against `master` and fail when p95 latency regresses by more
than 10%.