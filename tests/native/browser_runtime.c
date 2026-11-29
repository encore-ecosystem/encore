#include <stddef.h>
#include <stdint.h>
#include "runtime_abi.h"
#include "runtime_browser.h"

extern size_t encore_word_bits(void);

int test_runtime(void) {
    if (encore_word_bits() != 32) return 1;
    unsigned char *first = calloc(16, 2);
    unsigned char *second = malloc(32);
    if (!first || !second || (uintptr_t)first % _Alignof(max_align_t)) return 2;
    for (size_t index = 0; index < 32; index++) if (first[index]) return 3;
    uintptr_t initial = (uintptr_t)first;
    free(second);
    free(first);
    first = malloc(64);
    if ((uintptr_t)first != initial) return 4;
    first[0] = 73;
    unsigned char *large = realloc(first, 256 * 1024);
    if (!large || large[0] != 73) return 5;
    if (realloc(large, SIZE_MAX) || large[0] != 73 || calloc(SIZE_MAX, 2)) return 6;
    size_t pages = __builtin_wasm_memory_size(0);
    free(large);
    large = malloc(256 * 1024);
    if (!large || __builtin_wasm_memory_size(0) != pages) return 7;
    free(large);
    encore_str value = encore_str_from_buffer("Encore", 6);
    int result = encore_str_size(value) == 6 ? 0 : 8;
    encore_str_drop(value);
    return result;
}
