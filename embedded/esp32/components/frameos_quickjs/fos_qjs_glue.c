// QuickJS runtime factory for FrameOS embedded.
//
// JS heaps are many small allocations — with CONFIG_SPIRAM_MALLOC_ALWAYSINTERNAL
// they would all land in scarce internal SRAM. These allocators send every
// QuickJS allocation to PSRAM explicitly (MALLOC_CAP_SPIRAM), falling back to
// any 8-bit-capable heap on PSRAM-less boards. Accounting mirrors quickjs.c's
// js_def_malloc so the malloc limit keeps working, and each runtime's account
// holds the same byte count (burrito.nim's heapBytes reads it).

#include <assert.h>
#include <stdbool.h>
#include <stddef.h>
#include <stdint.h>
#include <string.h>

#include "esp_heap_caps.h"
#include "freertos/FreeRTOS.h"
#include "freertos/task.h"
#include "multi_heap.h"
#include "quickjs/quickjs.h"
#include "fos_qjs_glue.h"

// Matches MALLOC_OVERHEAD in quickjs.c (not exported by the header).
#define FOS_JS_MALLOC_OVERHEAD 8

// 4MB JS heap cap: roomy for scene graphs + JSON, and keeps a runaway scene
// from starving pixie's framebuffers (8MB PSRAM total on the XIAO ESP32-S3).
#define FOS_JS_MEMORY_LIMIT (4 * 1024 * 1024)

// Where JavaScript stops, counted from the END of the render task's stack
// (40 KB, fos_client.c) and not from where its runtime was made, which is
// however far down the first scene's start was: 4 to 7 KB, measured. A scene in
// a layout starts 5 KB further down than the same scene alone. A fixed 20 KB from there refused to
// compile the Agenda sample in a layout ("SyntaxError: stack overflow",
// 2026.12.3, 144 bytes over) with 16 KB of the stack never used
// (docs/esp32-memory.md "Where JavaScript stops").
//
// Running: what the natives a script calls (a fetch's TLS, a picture drawn)
// have below it, as much as 2026.12.2 left them.
#define FOS_JS_STACK_RESERVE_RUN (13 * 1024)
// Compiling: the parser calls the allocator and nothing else.
#define FOS_JS_STACK_RESERVE_COMPILE (6 * 1024)

static void *fos_js_alloc(size_t size)
{
    void *ptr = heap_caps_malloc(size, MALLOC_CAP_SPIRAM | MALLOC_CAP_8BIT);
    if (ptr == NULL)
        ptr = heap_caps_malloc(size, MALLOC_CAP_8BIT);
    return ptr;
}

static size_t fos_js_usable_size(const void *ptr)
{
    if (ptr == NULL)
        return 0;
    return heap_caps_get_allocated_size((void *)ptr);
}

/* The runtime's account (fos_qjs_glue.h), handed in as the malloc state's
 * opaque by fos_js_new_runtime_accounted. Its budget is the scene-wide
 * ceiling shared by every runtime of one scene (its context plus one per JS
 * app node): the per-runtime malloc_limit still applies; this stops N
 * runtimes from claiming N × that limit of PSRAM. */
static inline fos_js_runtime_account_t *fos_js_account(JSMallocState *s)
{
    return (fos_js_runtime_account_t *)s->opaque;
}

static inline fos_js_heap_budget_t *fos_js_budget(JSMallocState *s)
{
    fos_js_runtime_account_t *a = fos_js_account(s);
    return a != NULL ? a->budget : NULL;
}

static inline bool fos_js_budget_allows(fos_js_heap_budget_t *b, size_t extra)
{
    return b == NULL || b->limit_bytes == 0 || b->used_bytes + extra <= b->limit_bytes;
}

static inline void fos_js_charge(JSMallocState *s, size_t bytes)
{
    fos_js_runtime_account_t *a = fos_js_account(s);
    s->malloc_size += bytes;
    if (a == NULL) return;
    a->bytes += bytes;
    if (a->budget != NULL) a->budget->used_bytes += bytes;
}

static inline void fos_js_release(JSMallocState *s, size_t bytes)
{
    fos_js_runtime_account_t *a = fos_js_account(s);
    s->malloc_size -= bytes;
    if (a == NULL) return;
    a->bytes -= bytes; /* in step with malloc_size, which the same calls built */
    fos_js_heap_budget_t *b = a->budget;
    if (b != NULL) b->used_bytes = b->used_bytes > bytes ? b->used_bytes - bytes : 0;
}

/* The last allocation a runtime was refused, and by what: QuickJS says "out
 * of memory" for a scene past its own ceilings and for a heap with no block
 * that size alike, and the second read as the first for a reTerminal E1004
 * whose map did not fit beside its canvas ("the scene's JS heap budget",
 * with 4 MB of budget unused: the hardware bench, 2026-11-18). */
static size_t s_refused_bytes;
static int s_refused_by = FOS_JS_REFUSED_NONE;

static void *fos_js_refuse(size_t size, int by)
{
    s_refused_bytes = size;
    s_refused_by = by;
    return NULL;
}

int fos_js_take_refusal(size_t *bytes)
{
    int by = s_refused_by;
    if (bytes != NULL) *bytes = s_refused_bytes;
    s_refused_by = FOS_JS_REFUSED_NONE;
    return by;
}

static void *fos_js_malloc(JSMallocState *s, size_t size)
{
    void *ptr;

    assert(size != 0);
    if (s->malloc_size + size > s->malloc_limit)
        return fos_js_refuse(size, FOS_JS_REFUSED_BY_LIMIT);
    if (!fos_js_budget_allows(fos_js_budget(s), size))
        return fos_js_refuse(size, FOS_JS_REFUSED_BY_LIMIT);
    ptr = fos_js_alloc(size);
    if (ptr == NULL)
        return fos_js_refuse(size, FOS_JS_REFUSED_BY_HEAP);
    s->malloc_count++;
    fos_js_charge(s, fos_js_usable_size(ptr) + FOS_JS_MALLOC_OVERHEAD);
    return ptr;
}

static void fos_js_free(JSMallocState *s, void *ptr)
{
    if (ptr == NULL)
        return;
    s->malloc_count--;
    fos_js_release(s, fos_js_usable_size(ptr) + FOS_JS_MALLOC_OVERHEAD);
    heap_caps_free(ptr);
}

bool fos_heap_realloc_outside_lock = false;

void *fos_heap_realloc(void *ptr, size_t size, uint32_t caps)
{
    if (!fos_heap_realloc_outside_lock || ptr == NULL || size < FOS_HEAP_REALLOC_UNLOCKED_MIN) {
        return heap_caps_realloc(ptr, size, caps);
    }
    size_t old_size = heap_caps_get_allocated_size(ptr);
    if (old_size == 0 || size <= old_size) return heap_caps_realloc(ptr, size, caps); /* shrinks never copy */
    void *next = heap_caps_malloc(size, caps);
    if (next == NULL) return NULL; /* the old block is untouched, as with realloc */
    memcpy(next, ptr, old_size);
    heap_caps_free(ptr);
    return next;
}

static void *fos_js_realloc(JSMallocState *s, void *ptr, size_t size)
{
    size_t old_size;
    void *new_ptr;

    if (ptr == NULL) {
        if (size == 0)
            return NULL;
        return fos_js_malloc(s, size);
    }
    old_size = fos_js_usable_size(ptr);
    if (size == 0) {
        fos_js_free(s, ptr);
        return NULL;
    }
    if (s->malloc_size + size - old_size > s->malloc_limit)
        return fos_js_refuse(size, FOS_JS_REFUSED_BY_LIMIT);
    if (size > old_size && !fos_js_budget_allows(fos_js_budget(s), size - old_size))
        return fos_js_refuse(size, FOS_JS_REFUSED_BY_LIMIT);

    // No heap_caps_realloc with caps fallback chain: realloc keeps the
    // original heap, which is what we want (stays in PSRAM).
    new_ptr = fos_heap_realloc(ptr, size, MALLOC_CAP_SPIRAM | MALLOC_CAP_8BIT);
    if (new_ptr == NULL)
        new_ptr = fos_heap_realloc(ptr, size, MALLOC_CAP_8BIT);
    if (new_ptr == NULL)
        return fos_js_refuse(size, FOS_JS_REFUSED_BY_HEAP);
    size_t new_size = fos_js_usable_size(new_ptr);
    if (new_size >= old_size)
        fos_js_charge(s, new_size - old_size);
    else
        fos_js_release(s, old_size - new_size);
    return new_ptr;
}

static const JSMallocFunctions fos_js_malloc_funcs = {
    .js_malloc = fos_js_malloc,
    .js_free = fos_js_free,
    .js_realloc = fos_js_realloc,
    .js_malloc_usable_size = fos_js_usable_size,
};

void fos_js_stack_for(struct JSRuntime *rt, bool compile)
{
    uintptr_t here = (uintptr_t)__builtin_frame_address(0);
    uintptr_t stop = (uintptr_t)pxTaskGetStackStart(NULL) +
                     (compile ? FOS_JS_STACK_RESERVE_COMPILE : FOS_JS_STACK_RESERVE_RUN);
    JS_UpdateStackTop(rt);
    JS_SetMaxStackSize(rt, here > stop ? here - stop : 1); /* 0 is no limit */
}

struct JSRuntime *fos_js_new_runtime_accounted(fos_js_runtime_account_t *account)
{
    JSRuntime *rt = JS_NewRuntime2(&fos_js_malloc_funcs, account);
    if (rt == NULL)
        return NULL;
    JS_SetMemoryLimit(rt, FOS_JS_MEMORY_LIMIT);
    fos_js_stack_for(rt, false);
    return rt;
}

struct JSRuntime *fos_js_new_runtime(void)
{
    return fos_js_new_runtime_accounted(NULL);
}

/* The system runtime's heap (docs/system-apps.md): an arena of PSRAM
 * reserved at boot, before any scene runs, that only the system runtime
 * allocates from. A scene that used up the rest of PSRAM, or its own JS heap,
 * leaves the frame's own apps (the scene switcher) their room. The arena is
 * the IDF's TLSF heap over one block (multi_heap_register), so the system
 * runtime's blocks never interleave with a scene's.
 *
 * The arena is a floor, not a ceiling: what does not fit in it (the switcher
 * over a set of 256 scenes) spills into PSRAM as the scenes allocate, while
 * there is room. Each spilled block carries a link (`sys_spill_t`), so the
 * runtime's blocks outside the arena are known too: after an out-of-memory
 * abort out of a system app (fos_system_heap_reset) they are freed and the
 * arena made whole again, because everything in either was that runtime's. */
static void *s_system_block;
static multi_heap_handle_t s_system_heap;

typedef struct sys_spill {
    struct sys_spill *next, *prev;
} sys_spill_t; /* 8 bytes: a block's alignment stays what the heap gave */
static sys_spill_t *s_spills;
static size_t s_spill_bytes, s_spill_peak;

bool fos_system_heap_reserve(void)
{
    if (s_system_heap != NULL)
        return true;
    s_system_block = heap_caps_malloc(FOS_SYSTEM_HEAP_BYTES, MALLOC_CAP_SPIRAM | MALLOC_CAP_8BIT);
    if (s_system_block != NULL)
        s_system_heap = multi_heap_register(s_system_block, FOS_SYSTEM_HEAP_BYTES);
    return s_system_heap != NULL;
}

void fos_system_heap_reset(void)
{
    while (s_spills != NULL) {
        sys_spill_t *spill = s_spills;
        s_spills = spill->next;
        heap_caps_free(spill);
    }
    s_spill_bytes = 0;
    if (s_system_block != NULL)
        s_system_heap = multi_heap_register(s_system_block, FOS_SYSTEM_HEAP_BYTES);
}

bool fos_system_heap_info(fos_system_heap_info_t *info)
{
    if (s_system_heap == NULL)
        return false;
    multi_heap_info_t heap;
    multi_heap_get_info(s_system_heap, &heap);
    info->total = FOS_SYSTEM_HEAP_BYTES;
    info->free_now = heap.total_free_bytes;
    info->min_ever_free = heap.minimum_free_bytes;
    info->spilled = s_spill_bytes;
    info->spilled_peak = s_spill_peak;
    return true;
}

static inline bool in_arena(const void *ptr)
{
    return (const uint8_t *)ptr >= (const uint8_t *)s_system_block &&
           (const uint8_t *)ptr < (const uint8_t *)s_system_block + FOS_SYSTEM_HEAP_BYTES;
}

static size_t fos_sys_usable_size(const void *ptr)
{
    if (ptr == NULL)
        return 0;
    if (in_arena(ptr))
        return multi_heap_get_allocated_size(s_system_heap, (void *)ptr);
    return heap_caps_get_allocated_size((sys_spill_t *)ptr - 1) - sizeof(sys_spill_t);
}

static void *sys_alloc(size_t size)
{
    void *ptr = multi_heap_malloc(s_system_heap, size);
    if (ptr != NULL)
        return ptr;
    sys_spill_t *spill = heap_caps_malloc(sizeof(sys_spill_t) + size, MALLOC_CAP_SPIRAM | MALLOC_CAP_8BIT);
    if (spill == NULL)
        return NULL;
    spill->prev = NULL;
    spill->next = s_spills;
    if (s_spills != NULL)
        s_spills->prev = spill;
    s_spills = spill;
    s_spill_bytes += heap_caps_get_allocated_size(spill);
    if (s_spill_bytes > s_spill_peak)
        s_spill_peak = s_spill_bytes;
    return spill + 1;
}

static void sys_release(void *ptr)
{
    if (in_arena(ptr)) {
        multi_heap_free(s_system_heap, ptr);
        return;
    }
    sys_spill_t *spill = (sys_spill_t *)ptr - 1;
    if (spill->prev != NULL)
        spill->prev->next = spill->next;
    else
        s_spills = spill->next;
    if (spill->next != NULL)
        spill->next->prev = spill->prev;
    s_spill_bytes -= heap_caps_get_allocated_size(spill);
    heap_caps_free(spill);
}

static void *fos_sys_malloc(JSMallocState *s, size_t size)
{
    if (s->malloc_size + size > s->malloc_limit)
        return fos_js_refuse(size, FOS_JS_REFUSED_BY_LIMIT);
    void *ptr = sys_alloc(size);
    if (ptr == NULL)
        return fos_js_refuse(size, FOS_JS_REFUSED_BY_HEAP);
    s->malloc_count++;
    fos_js_charge(s, fos_sys_usable_size(ptr) + FOS_JS_MALLOC_OVERHEAD);
    return ptr;
}

static void fos_sys_free(JSMallocState *s, void *ptr)
{
    if (ptr == NULL)
        return;
    s->malloc_count--;
    fos_js_release(s, fos_sys_usable_size(ptr) + FOS_JS_MALLOC_OVERHEAD);
    sys_release(ptr);
}

static void *fos_sys_realloc(JSMallocState *s, void *ptr, size_t size)
{
    if (ptr == NULL)
        return size == 0 ? NULL : fos_sys_malloc(s, size);
    if (size == 0) {
        fos_sys_free(s, ptr);
        return NULL;
    }
    size_t old_size = fos_sys_usable_size(ptr);
    if (s->malloc_size + size - old_size > s->malloc_limit)
        return fos_js_refuse(size, FOS_JS_REFUSED_BY_LIMIT);
    void *new_ptr = in_arena(ptr) ? multi_heap_realloc(s_system_heap, ptr, size) : NULL;
    if (new_ptr == NULL) {
        /* Out of the arena's room, or a spilled block: moved, by a new block
         * wherever there is one (a spilled block's links stay its own). */
        if (size <= old_size)
            return ptr;
        new_ptr = sys_alloc(size);
        if (new_ptr == NULL)
            return fos_js_refuse(size, FOS_JS_REFUSED_BY_HEAP);
        memcpy(new_ptr, ptr, old_size);
        sys_release(ptr);
    }
    size_t new_size = fos_sys_usable_size(new_ptr);
    if (new_size >= old_size)
        fos_js_charge(s, new_size - old_size);
    else
        fos_js_release(s, old_size - new_size);
    return new_ptr;
}

static const JSMallocFunctions fos_sys_malloc_funcs = {
    .js_malloc = fos_sys_malloc,
    .js_free = fos_sys_free,
    .js_realloc = fos_sys_realloc,
    .js_malloc_usable_size = fos_sys_usable_size,
};

struct JSRuntime *fos_js_new_runtime_system(fos_js_runtime_account_t *account)
{
    /* No arena (a board without PSRAM): the system runtime allocates as the
     * scenes do. */
    if (!fos_system_heap_reserve())
        return fos_js_new_runtime_accounted(account);
    JSRuntime *rt = JS_NewRuntime2(&fos_sys_malloc_funcs, account);
    if (rt == NULL)
        return NULL;
    /* The arena spills into PSRAM: a ceiling as a scene's runtime has. */
    JS_SetMemoryLimit(rt, FOS_JS_MEMORY_LIMIT);
    fos_js_stack_for(rt, false);
    return rt;
}
