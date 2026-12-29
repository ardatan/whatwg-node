---
'@whatwg-node/node-fetch': patch
'@whatwg-node/fetch': patch
---

Add an opt-in `undici` transport for Node.js. `node:http` stays the default.

Install `undici` 7 or later and set `WHATWG_NODE_ENABLE_UNDICI=1`, or set
`globalThis[Symbol.for('whatwg-node.enable-undici')] = true`, to send HTTP and HTTPS requests
through undici's low-level `dispatch` API. This path supports HTTP/2 and honors `HTTP_PROXY`,
`HTTPS_PROXY` and `NO_PROXY`. Requests with their own `agent`, and requests made while a custom
global agent is installed, still go through `node:http`.

On Node.js 24 and later, the undici bundled with Node.js is used when `undici` is not installed and
the global dispatcher of Node.js is compatible. If that global dispatcher is not a plain `Agent`, it
is reused as it is, so its own proxy and TLS settings apply.

Both transports now send `URLSearchParams` request bodies.
