# `@whatwg-node/fetch`

A ponyfill package for the [Fetch Standard](https://fetch.spec.whatwg.org/). If your JavaScript
environment doesn't implement this standard natively, this package automatically ponyfills the
missing parts, and export them as a module; otherwise it exports the native ones without touching
the environment's internals. It also exports some additional standard APIs that are required by the
Fetch Standard.

## Installation

```bash
npm install @whatwg-node/fetch
```

## Why Fetch API and why this ponyfill in general?

If you are building a JavaScript library, and you want it to support all JavaScript environments not
only Node.js. Fetch API is the best choice for you. Because it's a standard, and it's implemented by
the most environments out there expect Node.js :). So you can use Fetch API in your library, and
your users can use it in their browsers, Deno, Bun, Cloudflare Works, and in Node.js.

> This is how we support all JavaScript environments in
> [GraphQL Yoga](https://the-guild.dev/graphql/yoga-server/docs/integrations/z-other-environments).
> In GraphQL Yoga, we don't care which JavaScript environment you prefer, we support all of them.

## Why we should still use these for Node.js even if it already implements them natively

### Differences from Node.js `fetch`

Even if newer Node.js already implements Fetch API and Data Text Encoding API natively, we still
recommend to use this package, because this package implements them for Node.js in more efficient
way.

- [See problems with the global fetch/undici in Node.js](https://github.com/nodejs/undici/issues/1203)
- - We offer a patched version of `node-fetch` that doesn't use `undici` and Node.js streams
    internally, so it's more efficient than the native one.
- [See problems with text encoding API in Node.js](https://github.com/nodejs/node/issues/39879)
- - We use [`Buffer`](https://nodejs.org/api/buffer.html) instead of the native one, because
    `Buffer` is faster than the native one unfortunately.
- `Body.formData()` is not implemented by Node.js, so we implement it with `busboy` internally. So
  you can consume incoming multipart(file uploads) requests with `.formData` in Node.js.
- `file:` protocol support... As in Bun, Deno and other similar Fetch implementations, undici's
  fetch doesn't support `file:` protocol. `@whatwg-node/fetch` allows you to support it in platform
  agnostic way.

### Opt-in `undici` transport in Node.js

On Node.js, requests go through `node:http` and `node:https` by default. You can opt in to
[`undici`](https://www.npmjs.com/package/undici) as the transport instead. The ponyfill keeps its
own `Request`, `Response` and streams and only uses undici's low-level `dispatch` API. This path
also supports HTTP/2.

Install `undici` 7 or later in your application:

```bash
npm install undici
```

Then enable the transport with an environment variable:

```bash
WHATWG_NODE_ENABLE_UNDICI=1 node app.js
```

Or enable it from code:

```ts
;(globalThis as Record<symbol, unknown>)[Symbol.for('whatwg-node.enable-undici')] = true
```

The undici transport sends `http:` requests through `HTTP_PROXY` and `https:` requests through
`HTTPS_PROXY`, and skips hosts listed in `NO_PROXY`. A `proxyEnv` set on the global agent of
`node:http` or `node:https` takes precedence for that protocol. Connection options of those global
agents, such as `ca`, `crl`, `servername` or `lookup`, are applied as well. They apply to the
connection to the target. As in Node.js, the connection to a proxy server uses the default settings.

On Node.js 24 and later, the undici bundled with Node.js is used when no `undici` 7 or later is
installed. If the global dispatcher of Node's `fetch` is a plain `Agent`, a separate `Agent` is
created with the same options as above. Proxy settings are then applied by this package, which only
supports `http:` and `https:` proxies. If the global dispatcher is anything else, for example the
proxy agent that `NODE_USE_ENV_PROXY` installs or a dispatcher set by the application, that shared
dispatcher is reused as it is. Its own proxy, TLS and timeout settings then apply, and it is never
closed by this package. A replacement set with `setGlobalDispatcher` is picked up by the next
request. When the global agent of `node:http` or `node:https` has connection options such as `crl`,
requests for that protocol go through `node:http` instead, so those options still apply.

`node:http` is still used when no `undici` 7 or later is installed and Node.js provides no
compatible bundled dispatcher, such as before Node.js 24 or when the global dispatcher comes from
`undici` 6. It is also used when a request has its own `agent` or an `Expect` header, when a raw
header array of a custom serializer contains a header undici rejects, and when the global agent of
`node:http` or `node:https` is a custom one.

This option has no effect where `@whatwg-node/fetch` returns the native `fetch`: on Bun and Deno, in
Next.js, and with `createFetch({ skipPonyfill: true })`.

### Handling file uploads with Fetch API

```ts
import { Request } from '@whatwg-node/fetch'

// See how you can handle file uploads with Fetch API
http.createServer(async (req, res) => {
  const request = new Request(req)
  const formData = await request.formData()
  const file = formData.get('file')
  // ...
})
```

> If you want to limit the size of the multipart form data, you can use `createFetch`. See the
> [API](#api) section for more details.

## API

The following are exported by this package:

### WHATWG Fetch Standard

- [fetch](https://developer.mozilla.org/en-US/docs/Web/API/WindowOrWorkerGlobalScope/fetch)
- [Request](https://developer.mozilla.org/en-US/docs/Web/API/Request)
- [Response](https://developer.mozilla.org/en-US/docs/Web/API/Response)
- [Headers](https://developer.mozilla.org/en-US/docs/Web/API/Headers)
- [FormData](https://developer.mozilla.org/en-US/docs/Web/API/FormData)
- [AbortController](https://developer.mozilla.org/en-US/docs/Web/API/AbortController)

### Web Streams API

- [ReadableStream](https://developer.mozilla.org/en-US/docs/Web/API/ReadableStream)
- [WritableStream](https://developer.mozilla.org/en-US/docs/Web/API/WritableStream)
- [TransformStream](https://developer.mozilla.org/en-US/docs/Web/API/TransformStream)

### URL Standard

- [URL](https://developer.mozilla.org/en-US/docs/Web/API/URL)
- [URLSearchParams](https://developer.mozilla.org/en-US/docs/Web/API/URLSearchParams)
- [URLPattern](https://developer.mozilla.org/en-US/docs/Web/API/URLPattern)

### Data Types

- [Blob](https://developer.mozilla.org/en-US/docs/Web/API/Blob)
- [File](https://developer.mozilla.org/en-US/docs/Web/API/File)

### Data Encoding/Decoding API

- [TextEncoder](https://developer.mozilla.org/en-US/docs/Web/API/TextEncoder)
- [TextDecoder](https://developer.mozilla.org/en-US/docs/Web/API/TextDecoder)
- [btoa](https://developer.mozilla.org/en-US/docs/Web/API/WindowOrWorkerGlobalScope/btoa)

### Create variations of the implementation

- `createFetch`

`createFetch` allows you to create an API with some specific flags that are not available in the
actual API.

#### Limit the multipart form data size

This is useful if you parse the multipart request bodies with `.formData()`.

```ts
import { createFetch } from '@whatwg-node/fetch'

const fetchAPI = createFetch({
  formDataLimits: {
    // Maximum allowed file size (in bytes)
    fileSize: 1000000,
    // Maximum allowed number of files
    files: 10,
    // Maximum allowed size of content (operations, variables etc...)
    fieldSize: 1000000,
    // Maximum allowed header size for form data
    headerSize: 1000000
  }
})

// See how you can handle file uploads with Fetch API
http.createServer(async (req, res) => {
  const request = new Request(req)
  const formData = await request.formData()
  const file = formData.get('file')
  // ...
})
```
