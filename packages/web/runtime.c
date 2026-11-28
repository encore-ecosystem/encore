#include <stddef.h>
#include <stdint.h>
#include <stdbool.h>
#include "runtime_abi.h"
#include "runtime_browser.h"

#define WEB_IMPORT(symbol) __attribute__((import_module("encore_web"), import_name(symbol)))

WEB_IMPORT("root") extern uint32_t browser_root(void);
WEB_IMPORT("element") extern uint32_t browser_element(const char *tag, size_t size);
WEB_IMPORT("append") extern void browser_append(uint32_t parent, uint32_t child);
WEB_IMPORT("remove") extern void browser_remove(uint32_t element);
WEB_IMPORT("text") extern void browser_text(uint32_t element, const char *text, size_t size);
WEB_IMPORT("attribute") extern void browser_attribute(uint32_t element, const char *name,
        size_t name_size, const char *value, size_t value_size);
WEB_IMPORT("value_size") extern size_t browser_value_size(uint32_t element);
WEB_IMPORT("value_copy") extern void browser_value_copy(uint32_t element, char *destination, size_t size);
WEB_IMPORT("listen") extern void browser_listen(uint32_t element, uint32_t event, uint32_t listener);
WEB_IMPORT("cancel") extern void browser_cancel(uint32_t listener);
WEB_IMPORT("fetch_prepare") extern void browser_fetch_prepare(uint32_t id,
        const char *method, size_t method_size, const char *url, size_t url_size,
        const char *body, size_t body_size, uint32_t has_body, size_t owner);
WEB_IMPORT("fetch_header") extern void browser_fetch_header(uint32_t id,
        const char *name, size_t name_size, const char *value, size_t value_size);
WEB_IMPORT("fetch_start") extern void browser_fetch_start(uint32_t id);
WEB_IMPORT("fetch_abort") extern void browser_fetch_abort(uint32_t id);
WEB_IMPORT("fetch_status") extern uint32_t browser_fetch_status(uint32_t id);
WEB_IMPORT("fetch_body_size") extern size_t browser_fetch_body_size(uint32_t id);
WEB_IMPORT("fetch_body_copy") extern void browser_fetch_body_copy(uint32_t id, char *destination, size_t size);
WEB_IMPORT("fetch_ready") extern uint32_t browser_fetch_ready(uint32_t id);
WEB_IMPORT("task_start") extern void browser_task_start(uint32_t id);
WEB_IMPORT("task_stop") extern void browser_task_stop(uint32_t id);
WEB_IMPORT("task_wake") extern void browser_task_wake(size_t token);
WEB_IMPORT("task_active") extern uint32_t browser_task_active(size_t token);

extern uint32_t main(void);
extern void __wasm_call_ctors(void);

uint32_t encore_web_start(void) {
    __wasm_call_ctors();
    return main();
}

uint32_t encore_web_root(void) { return browser_root(); }
uint32_t encore_web_element(encore_str tag) { return browser_element(encore_str_data(tag), encore_str_size(tag)); }
void encore_web_append(uint32_t parent, uint32_t child) { browser_append(parent, child); }
void encore_web_remove(uint32_t element) { browser_remove(element); }

void encore_web_set_text(uint32_t element, encore_str value) {
    browser_text(element, encore_str_data(value), encore_str_size(value));
}

void encore_web_set_attribute(uint32_t element, encore_str name, encore_str value) {
    browser_attribute(element, encore_str_data(name), encore_str_size(name),
            encore_str_data(value), encore_str_size(value));
}

static encore_str copy_browser_text(uint32_t id, size_t size,
        void (*copy)(uint32_t, char *, size_t)) {
    if (!size) return encore_empty_str();
    if (size == SIZE_MAX) abort();
    char *bytes = malloc(size + 1);
    if (!bytes) abort();
    copy(id, bytes, size);
    bytes[size] = 0;
    return encore_from_owned_buffer(bytes, size);
}

encore_str encore_web_value(uint32_t element) {
    return copy_browser_text(element, browser_value_size(element), browser_value_copy);
}

void encore_web_listen(uint32_t element, uint32_t event, uint32_t listener) {
    browser_listen(element, event, listener);
}

void encore_web_cancel(uint32_t listener) { browser_cancel(listener); }

void encore_web_fetch_prepare(uint32_t id, encore_str method, encore_str url, encore_str body,
        uint32_t has_body, size_t owner) {
    browser_fetch_prepare(id, encore_str_data(method), encore_str_size(method),
            encore_str_data(url), encore_str_size(url), encore_str_data(body), encore_str_size(body), has_body, owner);
}

void encore_web_fetch_header(uint32_t id, encore_str name, encore_str value) {
    browser_fetch_header(id, encore_str_data(name), encore_str_size(name),
            encore_str_data(value), encore_str_size(value));
}

void encore_web_fetch_start(uint32_t id) { browser_fetch_start(id); }
void encore_web_fetch_abort(uint32_t id) { browser_fetch_abort(id); }
uint32_t encore_web_fetch_status(uint32_t id) { return browser_fetch_status(id); }
uint32_t encore_web_fetch_ready(uint32_t id) { return browser_fetch_ready(id); }

encore_str encore_web_fetch_body(uint32_t id) {
    return copy_browser_text(id, browser_fetch_body_size(id), browser_fetch_body_copy);
}

void encore_web_task_start(uint32_t id) { browser_task_start(id); }
void encore_web_task_stop(uint32_t id) { browser_task_stop(id); }

// Browser wakers are monotonically allocated IDs. A copied waker cannot
// recreate a retired task or outlive any native storage, since it owns none.
bool encore_async_waker_retain(size_t token) { return browser_task_active(token) != 0; }
void encore_async_waker_retain_owned(size_t token) { (void)token; }
void encore_async_waker_release(size_t token) { (void)token; }
void encore_async_waker_wake(size_t token) { browser_task_wake(token); }
