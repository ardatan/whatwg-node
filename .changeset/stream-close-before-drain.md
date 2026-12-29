---
'@whatwg-node/server': patch
---

Settle the promise of the request listener when the client disconnects while a native
`ReadableStream` or async iterable response body waits for the response to drain. Before, it stayed
pending.
