# web

`sys@web` exposes DOM elements, input values and event handlers to Encore
programs built for `wasm32-unknown-unknown`. A site's `main` builds a tree
under `web::root()`. The browser calls registered Encore handlers as events
arrive. Use `Listener.cancel()` to unregister a handler. Removing a node
invalidates its handle and cancels listeners on its entire subtree.

See [the browser example](../../examples/browser) for a complete site.
