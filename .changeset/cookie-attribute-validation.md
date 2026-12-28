---
'@whatwg-node/cookie-store': patch
---

Reject a cookie `name`, `domain` or `path` with a semicolon or a control character, and a `name` with
an equals sign, with a `TypeError`. Before, the text after the semicolon became an attribute of the
cookie. Also remove only spaces and tabs around the names and values of a `Cookie` header, as
browsers do.
