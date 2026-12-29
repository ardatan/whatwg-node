---
'@whatwg-node/node-fetch': patch
'@whatwg-node/server': patch
---

Build the URL, headers and abort signal of a Node.js request only when they are read. This applies
when the server uses the `Request` of `@whatwg-node/node-fetch`. Subclasses of it and other
`Request` implementations keep building them up front.

`headers` of a `Request` from `@whatwg-node/node-fetch` is now an accessor, as it is on the native
`Request`, so spreading a request no longer copies it. `contentType` and `contentLength` are
accessors too, so that reading them still gives the values from the headers.

The abort signal of an HTTP/2 request now aborts when the stream is reset.
