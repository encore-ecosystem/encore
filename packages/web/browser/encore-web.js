const root = document.getElementById("app");
const decoder = new TextDecoder("utf-8");
const encoder = new TextEncoder();
const elements = new Map([[1, root]]);
const ids = new WeakMap([[root, 1]]);
const listeners = new Map();
const listenersByElement = new Map();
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
                wasm.encore_web_dispatch(listener);
            };
            node.addEventListener(event, callback);
            listeners.set(listener, { node, event, callback });
            if (!listenersByElement.has(node)) listenersByElement.set(node, new Set());
            listenersByElement.get(node).add(listener);
        },
        cancel,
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
