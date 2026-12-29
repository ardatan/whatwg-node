---
'@whatwg-node/server': patch
---

End the process after `disposeOnProcessTerminate` disposes the adapter on `SIGINT` or `SIGTERM`,
unless another listener handles that signal.
