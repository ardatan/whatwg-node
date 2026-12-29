---
'@whatwg-node/node-fetch': patch
---

Create the default `content-type` and `content-length` headers of a `Response` without headers in a
record, so `@whatwg-node/server` can write them with a single `writeHead` call.
