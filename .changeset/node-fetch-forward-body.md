---
'@whatwg-node/node-fetch': patch
---

Read uncompressed response bodies faster. They now go through a single `Readable` instead of a
`PassThrough`, with the same amount of buffering.
