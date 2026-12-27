---
'@whatwg-node/node-fetch': patch
---

Create the boundary of a `multipart/form-data` body with `crypto.randomUUID()` instead of
`Math.random()`. The length of the boundary stays the same for every body.
