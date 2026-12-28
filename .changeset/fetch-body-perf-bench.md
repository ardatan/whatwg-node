---
'@whatwg-node/node-fetch': patch
---

Fix response body truncation when buffering transport chunks on `node:http`: collect
the full body through a `Transform` tap (safe for stream readers), not a late `'data'`
listener. JSON consumers can still parse from the accumulated buffer when the body
was not read from the stream first.