---
'@whatwg-node/node-fetch': patch
---

Use a custom `agent` for `https:` URLs even if it does not extend the `Agent` of `node:https`. Proxy
agents like `HttpsProxyAgent` were ignored there, and the request went out without the proxy. An
agent that only supports `http:` and returns a plain socket now rejects an `https:` request.
