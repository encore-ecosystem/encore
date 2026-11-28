import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { cpSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const repository = fileURLToPath(new URL("..", import.meta.url));
const compiler = resolve(process.argv[2] ?? "target/stage3/encore");
const require = createRequire(resolve(process.argv[3] ?? "target/browser-test-tools", "package.json"));
const { chromium } = require("playwright");
const target = "wasm32-unknown-unknown";
const scratch = mkdtempSync(join(tmpdir(), "encore-browser-"));
const project = join(scratch, "site project");
const profile = join(project, "target", target, "dev");
const site = join(profile, "site");
const core = join(repository, "packages", "core");
const env = {
    ...process.env,
    ENCORE_CORE_DIR: core,
    ENCORE_REGISTRY_CACHE: join(scratch, "registry"),
    ENCORE_INDEX_URL: "http://127.0.0.1:9/index",
};

function command(program, args, { expectedError, ...options } = {}) {
    const result = spawnSync(program, args, { encoding: "utf8", timeout: 240000, env, ...options });
    if (result.error) throw result.error;
    const output = result.stdout + result.stderr;
    if (expectedError) {
        assert.notEqual(result.status, 0, output);
        assert.match(output, expectedError);
    } else {
        assert.equal(result.status, 0, output);
    }
    return output;
}

function build(args = [], options) {
    command(compiler, ["build", "--jobs", "2", ...args], { cwd: project, ...options });
}

async function verifyRuntime() {
    const object = join(scratch, "runtime.wasm");
    command(env.ENCORE_CC ?? "clang", [
        "--target=" + target, "-ffreestanding", "-DENCORE_BROWSER", "-I" + core,
        "-Wall", "-Wextra", "-Werror", "-O2", "-nostdlib", "-Wl,--no-entry,--export=test_runtime",
        join(core, "runtime.c"), join(repository, "tests", "native", "browser_runtime.c"), "-o", object,
    ]);
    const { instance } = await WebAssembly.instantiate(readFileSync(object), {
        encore_web: { log: () => {} },
    });
    assert.equal(instance.exports.test_runtime(), 0);
}

async function verifyPage() {
    const types = new Map([
        ["index.html", "text/html; charset=utf-8"],
        ["encore-web.js", "text/javascript; charset=utf-8"],
        ["app.wasm", "application/wasm"],
        ["style.css", "text/css; charset=utf-8"],
    ]);
    const server = createServer((request, response) => {
        const file = request.url === "/preview/" ? "index.html" : request.url?.slice("/preview/".length);
        if (!request.url?.startsWith("/preview/") || !types.has(file)) {
            response.writeHead(404).end();
            return;
        }
        response.setHeader("Content-Type", types.get(file));
        response.end(readFileSync(join(site, file)));
    });
    await new Promise(resolveListen => server.listen(0, "127.0.0.1", resolveListen));
    let browser;
    try {
        browser = await chromium.launch();
        const page = await browser.newPage();
        const errors = [];
        page.on("pageerror", error => errors.push(String(error)));
        page.on("console", message => {
            if (message.type() === "error") errors.push(message.text());
        });
        const url = "http://127.0.0.1:" + server.address().port + "/preview/";
        await page.goto(url);
        await page.locator("#increment").waitFor({ timeout: 15000 });
        assert.equal(await page.locator("h1").innerText(), "Encore in the browser");
        await page.click("#increment");
        await page.click("#increment");
        assert.equal(await page.locator("#count").innerText(), "Count: 2");
        await page.click("#pause");
        await page.click("#increment");
        assert.equal(await page.locator("#count").innerText(), "Count: 2");
        const name = "你好, Ана 🌍";
        await page.fill("#name", name);
        assert.equal(await page.locator("#preview").innerText(), name);
        await page.click("button[type=submit]");
        assert.equal(await page.locator("#preview").innerText(), "Hello, " + name + "!");
        assert.equal(page.url(), url);
        const detached = await page.locator("#name").elementHandle();
        await page.click("#remove-form");
        assert.equal(await page.locator("#greeting").count(), 0);
        await detached.evaluate(input => input.dispatchEvent(new Event("input")));
        assert.deepEqual(errors, []);
    } finally {
        if (browser) await browser.close();
        await new Promise(resolveClose => server.close(resolveClose));
    }
}

try {
    cpSync(join(repository, "examples", "browser"), project, {
        recursive: true,
        filter: path => !path.endsWith("/target") && !path.endsWith("/encore.lock"),
    });
    assert.match(command(compiler, ["target", "list"]), /wasm32-unknown-unknown/);
    const info = command(compiler, ["target", "show", target]);
    assert.match(info, /Family:\s+wasm/);
    assert.match(info, /Pointer width:\s+32/);

    await verifyRuntime();
    build();
    const wasm = readFileSync(join(site, "app.wasm"));
    const module = new WebAssembly.Module(wasm);
    assert(WebAssembly.Module.imports(module).every(item => item.module === "encore_web"));
    assert.deepEqual(WebAssembly.Module.exports(module).map(item => item.name).sort(), [
        "encore_web_dispatch", "encore_web_forget", "encore_web_start", "memory",
    ]);
    await verifyPage();

    const binary = join(profile, "browser_example.wasm");
    const builtAt = statSync(binary).mtimeMs;
    const css = join(project, "web", "style.css");
    writeFileSync(css, "body { color: navy; }\n");
    build();
    assert.equal(statSync(binary).mtimeMs, builtAt);
    assert.equal(readFileSync(join(site, "style.css"), "utf8"), readFileSync(css, "utf8"));
    rmSync(css);
    build();
    assert.throws(() => statSync(join(site, "style.css")), { code: "ENOENT" });
    assert(!readFileSync(join(site, "index.html"), "utf8").includes("style.css"));

    build(["--target", "host"], { expectedError: /sys@web requires the wasm32-unknown-unknown browser target/ });
    const manifest = join(project, "encore.toml");
    const original = readFileSync(manifest, "utf8");
    writeFileSync(manifest, original.replace('"sys@web"', '"sys@std"'));
    build([], { expectedError: /native APIs are unsupported for the browser target/ });
    writeFileSync(manifest, original.replace(/^target = .*\n/m, ""));
    build(["--target", target]);
    assert.deepEqual(readFileSync(join(site, "app.wasm")), wasm);

    const linker = join(scratch, "clang-without-lld");
    writeFileSync(linker, "#!/bin/sh\nexit 1\n", { mode: 0o755 });
    build(["--target", target], {
        env: { ...env, ENCORE_LINKER: linker, PATH: scratch },
        expectedError: /browser target requires wasm-ld/,
    });
    console.log("Browser site, wasm32 runtime, target selection and cached asset rebuild verified.");
} finally {
    rmSync(scratch, { recursive: true, force: true });
}
