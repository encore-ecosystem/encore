import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { cpSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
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

async function verifyBrowserJson(browser, address) {
    const jsonProject = join(scratch, "browser json");
    cpSync(join(repository, "tests", "fixtures", "browser_json"), jsonProject, { recursive: true });
    command(compiler, ["build", "--jobs", "2"], { cwd: jsonProject });
    const jsonSite = join(jsonProject, "target", target, "dev", "site");
    const contentTypes = {
        "index.html": "text/html; charset=utf-8",
        "encore-web.js": "text/javascript; charset=utf-8",
        "app.wasm": "application/wasm",
    };
    const page = await browser.newPage();
    try {
        await page.route(address + "/json-check/**", route => {
            const file = new URL(route.request().url()).pathname.split("/").pop();
            if (!Object.hasOwn(contentTypes, file)) return route.abort();
            return route.fulfill({ path: join(jsonSite, file), contentType: contentTypes[file] });
        });
        await page.goto(address + "/json-check/index.html");
        await page.locator("#app").filter({ hasText: "JSON and async round trip passed" }).waitFor();
    } finally {
        await page.close();
    }
}

async function verifyPage() {
    const directory = join(project, "server");
    command(compiler, ["build", "--jobs", "2"], { cwd: directory });
    const server = spawn(join(directory, "target", "dev", "browser_server"), [site, "0"], {
        env, stdio: ["ignore", "pipe", "pipe"],
    });
    let stderr = "";
    server.stderr.setEncoding("utf8").on("data", chunk => { stderr += chunk; });
    const closed = new Promise(resolveClose => server.once("close", resolveClose));
    let browser;
    try {
        const address = await new Promise((resolveAddress, reject) => {
            const timer = setTimeout(() => reject(new Error("Server startup timed out: " + stderr)), 15000);
            server.once("error", error => { clearTimeout(timer); reject(error); });
            server.once("close", code => {
                clearTimeout(timer);
                reject(new Error("Server exited (" + code + "): " + stderr));
            });
            let stdout = "";
            server.stdout.setEncoding("utf8").on("data", chunk => {
                stdout += chunk;
                const listening = stdout.match(/^Listening on (http:\/\/127\.0\.0\.1:\d+)\n/m);
                if (listening) {
                    clearTimeout(timer);
                    resolveAddress(listening[1]);
                }
            });
        });
        browser = await chromium.launch();
        const page = await browser.newPage();
        const errors = [];
        page.on("pageerror", error => errors.push(String(error)));
        const url = address + "/";
        const api = address + "/api/greeting";
        const input = page.locator("#name");
        const preview = page.locator("#preview");
        const submit = page.locator("button[type=submit]");
        const wrongMethod = await fetch(api);
        assert.equal(wrongMethod.status, 405);
        assert.equal(wrongMethod.headers.get("allow"), "POST");
        const head = await fetch(address + "/app.wasm?version=1", { method: "HEAD" });
        assert.equal(head.status, 200);
        assert.equal(head.headers.get("content-type"), "application/wasm");
        assert.equal(Number(head.headers.get("content-length")), statSync(join(site, "app.wasm")).size);
        assert.equal((await head.arrayBuffer()).byteLength, 0);
        const malformed = await fetch(api, { method: "POST", body: '{"name":42}' });
        assert.equal(malformed.status, 400);
        assert.deepEqual(await malformed.json(), { message: "Expected a JSON object with a name" });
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
        await input.fill(name);
        assert.equal(await preview.innerText(), name);
        const [greeting] = await Promise.all([
            page.waitForResponse(response => response.url() === api),
            submit.click(),
        ]);
        assert.equal(greeting.status(), 200);
        assert.equal(greeting.request().method(), "POST");
        assert.deepEqual(greeting.request().postDataJSON(), { name });
        assert.match(greeting.request().headers()["content-type"], /^application\/json/);
        assert.deepEqual(await greeting.json(), { message: "Hello, " + name + "!" });
        await preview.filter({ hasText: "Hello, " + name + "!" }).waitFor();
        assert.equal(page.url(), url);

        await input.fill("");
        await submit.click();
        await preview.filter({ hasText: "HTTP 400: Name is required" }).waitFor();

        await page.route(api, route => route.abort());
        await input.fill("Offline");
        await submit.click();
        await preview.filter({ hasText: /^Request failed:/ }).waitFor();
        await page.unroute(api);

        let releaseResponse;
        const delayed = new Promise(resolveResponse => { releaseResponse = resolveResponse; });
        await page.route(api, () => delayed);
        try {
            await Promise.all([page.waitForEvent("request", request => request.url() === api), submit.click()]);
            const cancelled = page.waitForEvent("requestfailed", request => request.url() === api);
            await input.fill("Latest input");
            assert.match((await cancelled).failure().errorText, /ERR_ABORTED/);
            assert.equal(await preview.innerText(), "Latest input");
        } finally {
            releaseResponse();
            await page.unroute(api);
        }

        const detached = await input.elementHandle();
        await page.click("#remove-form");
        assert.equal(await page.locator("#greeting").count(), 0);
        await detached.evaluate(input => input.dispatchEvent(new Event("input")));
        assert.deepEqual(errors, []);
        await verifyBrowserJson(browser, address);
    } finally {
        if (browser) await browser.close();
        server.kill();
        await closed;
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
    console.log("Browser JSON, task wake and cancellation, HTTP routes and cached assets verified.");
} finally {
    rmSync(scratch, { recursive: true, force: true });
}
