---
'@whatwg-node/node-fetch': patch
---

Improve `node:http` response body handling for JSON consumers: accumulate response
chunks while streaming so `.json()` can parse from a buffer without re-reading the
PassThrough, and parse JSON directly when a buffer is already available.