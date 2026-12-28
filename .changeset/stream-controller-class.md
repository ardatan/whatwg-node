---
'@whatwg-node/node-fetch': patch
---

Make `ReadableStream` cheaper for sources that produce many chunks. The controller that each `pull`
receives is now an instance of a class instead of a new object with its own functions and getter.
