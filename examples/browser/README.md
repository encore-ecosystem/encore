# Encore in the browser and on the server

With LLVM Clang, `llvm-ar` and `wasm-ld` available, run `encore build` in this
directory. The target in `encore.toml` builds the frontend to WebAssembly.
Then build and run the native Encore server:

```sh
encore build
cd server
encore run
```

Open [localhost:8000](http://localhost:8000). The server serves `site/` and
handles `POST /api/greeting` with the `sys@http_server` router. Both sides
use the message types in `shared/` and `sys@json`. The browser uses
`await fetch_async(request)` to send the name and display the reply.
Editing or removing the form cancels its pending task.

The server accepts a site directory and port as positional arguments after
`encore run --`. Its default address is loopback port 8000.
