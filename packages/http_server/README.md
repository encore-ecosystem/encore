# http_server

Use `sys@http_server` in a native Encore project. Register a `dyn Handler`
with `Router.add(method, path, handler)`. The handler receives a `Request` and
returns a `Response`. Use `Server.bind` to open a listener and `Server.run`
to serve routes, or `serve_one` when the application owns the accept loop.

`Request` exposes the method, path, query, body and case-insensitive header
lookup. `Response` has constructors for text and JSON and supports application
headers. A GET route also serves HEAD with the same headers and an empty body.

The server handles one request per connection. `ServerOptions` configures I/O
timeouts and the header and body size limits. Request bodies use
`Content-Length` framing. See [the full-stack example](../../examples/browser)
for routes that serve Wasm assets and a typed JSON API.
