---
'@whatwg-node/node-fetch': patch
---

Allocate less when creating requests and responses. `Body` sets up its fields without an intermediate
object, `Headers` lists the names of a record only when a lookup needs them, and `Response.json`
without an init reuses the body length it already knows.
