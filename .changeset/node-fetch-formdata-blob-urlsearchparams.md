---
'@whatwg-node/node-fetch': patch
---

Fix three differences from native `fetch`:

- `formData()` keeps every value of a repeated field or file instead of only the last one.
- `FormData` iterates and serializes its entries in the order they were added, and `getAll()`
  returns a new array.
- Reading a `Blob` made from another `Blob` no longer throws a `ReferenceError`.
- A `URLSearchParams` body is serialized once, so `text()` returns a string, `blob()` and
  `buffer()` read its content, and a request with a non-empty body gets a `Content-Length`.
