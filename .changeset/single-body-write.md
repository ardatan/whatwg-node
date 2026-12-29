---
'@whatwg-node/server': patch
---

Send a string or binary response body with a single `end` call instead of `write` and `end`, and do
not create a stream for such a body after a request with a body.

If the client disconnects while a large body is being sent, the promise of the request listener now
settles. Before, it stayed pending.
