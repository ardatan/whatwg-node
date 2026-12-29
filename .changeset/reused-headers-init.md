---
'@whatwg-node/node-fetch': patch
'@whatwg-node/server': patch
---

Do not write into the `headers` given to `fetch`, `Request`, `Response` and `Response.json`. The same
`headers` object or `Headers` instance can now be used for several calls. Before, `content-length` and
`content-type` of the first body stayed in it and were sent with the next body too.

Also fix `Headers` that are created from a record or another `Headers` instance:

- `set` replaces a name that the record has in another case, instead of keeping both values.
- Later changes of a native `Headers` instance are not visible in the copy.
- `has('set-cookie')` finds a cookie of the given record or instance.
