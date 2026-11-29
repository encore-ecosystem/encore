const root = document.getElementById("app");
const decoder = new TextDecoder("utf-8");
const encoder = new TextEncoder();
const elements = new Map([[1, root]]);
const ids = new WeakMap([[root, 1]]);
const listeners = new Map();
const listenersByElement = new Map();
const requests = new Map();
const tasks = new Map();
const eventTypes = ["click", "input", "submit"];
let nextElement = 2;
let wasm;

function element(id) {
    const node = elements.get(id >>> 0);
    if (!node) throw new Error("Invalid Encore DOM element");
    return node;
}

function bytes(pointer, length) {
    return new Uint8Array(wasm.memory.buffer, pointer >>> 0, length >>> 0);
}

function text(pointer, length) {
    return decoder.decode(bytes(pointer, length));
}

function inputValue(id) {
    const node = element(id);
    if (typeof node.value !== "string") throw new Error("Element has no input value");
    return encoder.encode(node.value);
}

function cancel(id) {
    id >>>= 0;
    const listener = listeners.get(id);
    if (!listener) return;
    const { node, event, callback } = listener;
    node.removeEventListener(event, callback);
    listeners.delete(id);
    const subscriptions = listenersByElement.get(node);
    subscriptions.delete(id);
    if (subscriptions.size === 0) listenersByElement.delete(node);
}

function forgetSubtree(node) {
    const pending = [node];
    while (pending.length > 0) {
        const current = pending.pop();
        for (const child of current.children) pending.push(child);
        for (const id of listenersByElement.get(current) ?? []) {
            cancel(id);
            wasm.encore_web_forget(id);
        }
        elements.delete(ids.get(current));
        ids.delete(current);
    }
}

function scheduleTask(id) {
    const task = tasks.get(id);
    if (!task || task.queued) return;
    task.queued = true;
    queueMicrotask(() => {
        if (tasks.get(id) !== task) return;
        task.queued = false;
        wasm.encore_web_dispatch(id, 2);
    });
}

function forgetRequest(id) {
    const request = requests.get(id);
    if (!request) return;
    requests.delete(id);
    tasks.get(request.owner)?.requests.delete(id);
    return request;
}

function abortRequest(id) {
    forgetRequest(id)?.controller.abort();
}

async function performFetch(id, request) {
    let status = 0;
    let payload;
    try {
        const { url, method, headers, body, controller } = request;
        const response = await fetch(url, { method, headers, body, signal: controller.signal });
        payload = encoder.encode(await response.text());
        status = response.status;
    } catch (error) {
        payload = encoder.encode(error?.message ?? String(error));
    }
    if (requests.get(id) !== request) return;

    request.result = { status, payload };
    if (request.owner !== 0) {
        scheduleTask(request.owner);
        return;
    }
    try {
        wasm.encore_web_dispatch(id, 1);
    } finally {
        forgetRequest(id);
    }
}

function floatText(value, precision) {
    if (Object.is(value, -0)) return "-0";
    if (Number.isNaN(value)) return "nan";
    if (!Number.isFinite(value)) return value < 0 ? "-inf" : "inf";
    const [mantissa, exponent] = value.toPrecision(precision).split("e");
    const trimmed = mantissa.includes(".") ? mantissa.replace(/0+$/, "").replace(/\.$/, "") : mantissa;
    return exponent === undefined ? trimmed : trimmed + "e" + exponent;
}

const imports = {
    encore_web: {
        root: () => 1,
        element(pointer, length) {
            if (nextElement > 0xffff_ffff) throw new Error("Encore DOM identifier limit reached");
            const node = document.createElement(text(pointer, length));
            const id = nextElement++;
            elements.set(id, node);
            ids.set(node, id);
            return id;
        },
        append(parent, child) {
            const node = element(child);
            if (node === root) throw new Error("Cannot move the Encore app root");
            element(parent).appendChild(node);
        },
        remove(id) {
            const node = element(id);
            if (node === root) throw new Error("Cannot remove the Encore app root");
            forgetSubtree(node);
            node.remove();
        },
        text(id, pointer, length) {
            const node = element(id);
            for (const child of node.children) forgetSubtree(child);
            node.textContent = text(pointer, length);
        },
        attribute(id, name, nameLength, value, valueLength) {
            const attribute = text(name, nameLength);
            if (attribute.toLowerCase().startsWith("on")) {
                throw new Error("Use Element.on() to register Encore event handlers");
            }
            element(id).setAttribute(attribute, text(value, valueLength));
        },
        value_size: id => inputValue(id).length,
        value_copy(id, pointer, length) {
            bytes(pointer, length).set(inputValue(id));
        },
        listen(id, kind, listener) {
            listener >>>= 0;
            const node = element(id);
            const event = eventTypes[kind];
            if (!event) throw new Error("Unknown Encore DOM event");
            const callback = eventObject => {
                if (event === "submit") eventObject.preventDefault();
                wasm.encore_web_dispatch(listener, 0);
            };
            node.addEventListener(event, callback);
            listeners.set(listener, { node, event, callback });
            if (!listenersByElement.has(node)) listenersByElement.set(node, new Set());
            listenersByElement.get(node).add(listener);
        },
        cancel,
        fetch_prepare(id, method, methodLength, url, urlLength, body, bodyLength, hasBody, owner) {
            id >>>= 0;
            owner >>>= 0;
            const task = tasks.get(owner);
            if (owner !== 0 && !task) return;
            requests.set(id, {
                method: text(method, methodLength),
                url: text(url, urlLength),
                body: hasBody ? text(body, bodyLength) : undefined,
                headers: [],
                controller: new AbortController(),
                owner,
                result: undefined,
            });
            task?.requests.add(id);
        },
        fetch_header(id, name, nameLength, value, valueLength) {
            requests.get(id >>> 0)?.headers.push([text(name, nameLength), text(value, valueLength)]);
        },
        fetch_start(id) {
            id >>>= 0;
            const request = requests.get(id);
            if (!request) return;
            queueMicrotask(() => {
                if (requests.get(id) === request) void performFetch(id, request);
            });
        },
        fetch_abort: id => abortRequest(id >>> 0),
        fetch_ready(id) {
            const request = requests.get(id >>> 0);
            return request ? (request.result ? 1 : 0) : 2;
        },
        fetch_status: id => requests.get(id >>> 0).result.status,
        fetch_body_size: id => requests.get(id >>> 0).result.payload.length,
        fetch_body_copy(id, pointer, length) {
            bytes(pointer, length).set(requests.get(id >>> 0).result.payload);
        },
        task_start(id) {
            id >>>= 0;
            tasks.set(id, { queued: false, requests: new Set() });
            scheduleTask(id);
        },
        task_stop(id) {
            id >>>= 0;
            const task = tasks.get(id);
            if (!task) return;
            tasks.delete(id);
            for (const request of task.requests) abortRequest(request);
        },
        task_active: id => tasks.has(id >>> 0) ? 1 : 0,
        task_wake: id => scheduleTask(id >>> 0),
        parse_float: (pointer, length) => Number(text(pointer, length)),
        format_float(value, precision, pointer) {
            const result = encoder.encode(floatText(value, precision));
            bytes(pointer, result.length).set(result);
            return result.length;
        },
        log(channel, pointer, length) {
            const message = text(pointer, length);
            if (channel === 2) console.error(message);
            else console.log(message);
        },
    },
};

try {
    const response = await fetch(new URL("./app.wasm", import.meta.url));
    if (!response.ok) throw new Error(`Unable to load app.wasm (HTTP ${response.status})`);
    const { instance } = await WebAssembly.instantiate(await response.arrayBuffer(), imports);
    wasm = instance.exports;
    const status = wasm.encore_web_start() >>> 0;
    if (status !== 0) throw new Error(`Encore main returned ${status}`);
} catch (error) {
    const output = document.getElementById("encore-error");
    output.textContent = error.message;
    output.hidden = false;
    console.error(error);
}
