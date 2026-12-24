---
"@whatwg-node/node-fetch": patch
---

Escape CR, LF and `"` in multipart field names and filenames, and decode those sequences when parsing `FormData`. A Blob type with characters outside printable ASCII is sent as `application/octet-stream`.
