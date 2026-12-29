---
'@whatwg-node/server': patch
---

Check the status text and the headers of a response before they are written to uWebSockets.js, like
`node:http` does. A response with a control character in them, for example a line break, is now
answered with `500` and logged.
