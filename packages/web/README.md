# web

`sys@web` exposes DOM elements, input values, events and HTTP requests to Encore
programs built for `wasm32-unknown-unknown`. A site's `main` builds a tree
under `web::root()`. The browser calls registered Encore handlers as events
arrive. Use `Listener.cancel()` to unregister a handler. Removing a node
invalidates its handle and cancels listeners on its entire subtree.

See [the browser example](../../examples/browser) for a complete site.

## HTTP requests

`fetch(request, handler)` starts a browser request and returns a `FetchTask`.
Use `Request::get(url)` for a GET or `Request::post(url, body)` for a text POST.
`Request::new(method, url)`, `with_body` and `with_header` let you configure
other requests. Relative URLs resolve against the page.

A `dyn FetchHandler` receives `Result[Response, FetchError]` asynchronously.
`Response` contains the HTTP status and UTF-8 body. `Response.is_ok()` checks
for a 2xx status. Browser transport failures produce a `FetchError` with a
message. Call `FetchTask.cancel()` to abort and discard the handler.

## Browser tasks

Use `await fetch_async(request)` inside an `async fn`. Start a future that
returns `()` with `spawn_task(future)`. The browser schedules polls on its
event loop and wakes a suspended task when its request settles.
`Task.cancel()` drops the future and aborts requests still owned by that task.

`sys@json` can encode or decode a typed request on the browser target. Use the
resulting UTF-8 text as the request or response body.
