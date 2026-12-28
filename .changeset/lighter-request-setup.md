---
'@whatwg-node/server': patch
---

Do less work for each Node.js request: share the proxy handler of the abort signal between requests,
look up the listener limit of `node:events` once, and call the request handler without a chain of
temporary promises.
