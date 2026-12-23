---
'@whatwg-node/server': patch
---

Cancel the response body when the client disconnects before the response is ready to be sent.
Previously the adapter dropped such a response without reading or cancelling its body, so the source
of a streaming body (for example an incremental GraphQL result) was never told to release its
resources.
