---
'@whatwg-node/server': patch
---

Handle Node.js requests with fewer closures and promise steps. The request listener now creates the
request, calls the handler and sends the response in one chain.
