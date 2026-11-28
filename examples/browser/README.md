# Encore in the browser

With LLVM Clang, `llvm-ar` and `wasm-ld` available, run `encore build` in this
directory. The project target is set in `encore.toml`. Serve the resulting
site over HTTP.

```sh
python3 -m http.server 8000 --directory target/wasm32-unknown-unknown/dev/site
```

Open [localhost:8000](http://localhost:8000). The counter, form and event
handlers are written in Encore. Deploy the generated `site/` directory to a
static host.
