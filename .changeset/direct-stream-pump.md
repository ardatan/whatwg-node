---
'@whatwg-node/node-fetch': patch
'@whatwg-node/server': patch
---

Write an unread ponyfill `ReadableStream` response body straight to the Node.js response instead of
piping it through a Node.js `Readable`.
