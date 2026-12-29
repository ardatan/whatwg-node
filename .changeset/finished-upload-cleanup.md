---
'@whatwg-node/server': patch
---

Skip the body checks of the request cleanup when a Node.js request has already ended or been
destroyed.
