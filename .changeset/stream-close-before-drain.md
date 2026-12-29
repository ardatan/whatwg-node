---
'@whatwg-node/server': patch
---

Settle the promise of the request listener when the client disconnects while a native
`ReadableStream` or async iterable response body is being sent. Before, it could stay pending. The
source of such a body is now released.
