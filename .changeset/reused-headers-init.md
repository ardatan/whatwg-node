---
'@whatwg-node/node-fetch': patch
---

Do not write into the `headers` given to `fetch`, `Request`, `Response` and `Response.json`. The same
`headers` object or `Headers` instance can now be used for several calls. Before, `content-length` and
`content-type` of the first body stayed in it and were sent with the next body too.
