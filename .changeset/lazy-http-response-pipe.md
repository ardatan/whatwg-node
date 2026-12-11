---
'@whatwg-node/node-fetch': patch
---

Defer piping HTTP response bodies until a consumer actually reads the body.
This avoids eager `PassThrough` buffering when callers only need status and
headers. Unread bodies are drained when the `Response` is collected without
being read.