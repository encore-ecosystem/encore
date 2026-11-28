#include <stddef.h>
#include <stdint.h>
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

encore_str encore_web_value(uint32_t element) {
    size_t size = browser_value_size(element);
    if (!size) return encore_empty_str();
    if (size == SIZE_MAX) abort();
    char *bytes = malloc(size + 1);
    if (!bytes) abort();
    browser_value_copy(element, bytes, size);
    bytes[size] = 0;
    return encore_from_owned_buffer(bytes, size);
}

void encore_web_listen(uint32_t element, uint32_t event, uint32_t listener) {
    browser_listen(element, event, listener);
}

void encore_web_cancel(uint32_t listener) { browser_cancel(listener); }
