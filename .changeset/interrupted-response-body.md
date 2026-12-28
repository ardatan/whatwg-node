---
'@whatwg-node/node-fetch': patch
---

Reject the body of an interrupted response when it is read late.

When the connection dropped or the request was aborted before the body was read, `text()`,
`arrayBuffer()`, `bytes()` and `blob()` succeeded without data, `json()` threw a `SyntaxError`, and
`formData()` never settled after a dropped connection. All of them reject now. This also applies to
a `Request` or `Response` created from a Node.js stream that has failed.

The errors are now the same as in the native `fetch` of Node.js, also when the interruption happens
during the read:

- A dropped connection rejects with `TypeError: terminated` instead of `Error: aborted`. The original
  error is the `cause`, and `code` is still `ECONNRESET`.
- An abort rejects with `signal.reason`. By default that is a `DOMException` named `AbortError`.
  Before, a custom reason was ignored.
