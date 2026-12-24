// QuickJS runtime factory for FrameOS embedded: PSRAM heap + bounded stack.
#pragma once

#ifdef __cplusplus
extern "C" {
#endif

#include <stdbool.h>
#include <stddef.h>
#include <stdint.h>

struct JSRuntime;

/* One scene's shared JS heap ceiling, drawn on by every runtime the scene
 * creates. Layout matches JsHeapBudget in frameos/src/frameos/js_runtime/
 * burrito.nim (two size_t: limit, then used); the Nim side owns the memory
 * for the process lifetime. limit_bytes 0 = no shared ceiling. */
typedef struct fos_js_heap_budget {
    size_t limit_bytes;
    size_t used_bytes;
} fos_js_heap_budget_t;

/* One runtime's account, its malloc state's opaque: the scene budget it draws
 * on (NULL for none) and the bytes its own allocations hold, kept step for
 * step with QuickJS's malloc_size so that reading it needs no walk of the
 * heap (JS_ComputeMemoryUsage, 3.9 KB of flash). Layout matches
 * JsRuntimeAccount in burrito.nim, which owns it and frees it only after
 * JS_FreeRuntime (the runtime's last free still reads it). */
typedef struct fos_js_runtime_account {
    fos_js_heap_budget_t *budget;
    size_t bytes;
} fos_js_runtime_account_t;

/* What refused the last allocation a runtime asked for, and its size; the
 * record is taken (the next call answers NONE). BY_LIMIT is the scene's own
 * ceilings (the runtime's memory limit, the shared budget), BY_HEAP a heap
 * with no free block that size. */
#define FOS_JS_REFUSED_NONE 0
#define FOS_JS_REFUSED_BY_LIMIT 1
#define FOS_JS_REFUSED_BY_HEAP 2
int fos_js_take_refusal(size_t *bytes);

/* fos_js_new_runtime, with that account (NULL for none). */
struct JSRuntime *fos_js_new_runtime_accounted(fos_js_runtime_account_t *account);

/* The heap size past which a runtime's next object allocation collects
 * (QuickJS has JS_SetGCThreshold alone; the component's CMakeLists.txt puts
 * this reader into its copy of quickjs.c). */
size_t fos_js_gc_threshold(struct JSRuntime *rt);

/* Whether a runtime whose contexts are gone still holds an object, which
 * JS_FreeRuntime asserts it does not (burrito.nim freeRuntime). */
int fos_js_still_held(struct JSRuntime *rt);

/* How far down the calling task's stack `rt` may go from now on: while it
 * compiles (nothing native runs under the parser), or while it runs. A new
 * runtime has the second; a compile asks for the first and puts it back
 * (burrito.nim compileStack). Never call it with JavaScript of `rt` running on
 * another task. */
void fos_js_stack_for(struct JSRuntime *rt, bool compile);

// Create a JSRuntime whose allocations go to PSRAM (8-bit capable SPIRAM,
// falling back to internal RAM when PSRAM is absent), with a memory limit
// and an interpreter stack limit sized for the render task. Must be called
// from the task that will run JS: its overflow check is that task's stack.
struct JSRuntime *fos_js_new_runtime(void);

/* The system runtime's heap (docs/system-apps.md): FOS_SYSTEM_HEAP_BYTES of
 * PSRAM reserved at boot (fos_system_heap_reserve, main.c, before any scene),
 * that the system runtime alone allocates from, spilling past it into PSRAM
 * as the scenes allocate while there is room. reserve answers whether the
 * arena is there (false on a board without PSRAM, where the system runtime
 * allocates as the scenes do); reset makes it whole again after an
 * out-of-memory abort dropped the runtime (runtime.nim
 * abandonMidCallSceneJs). */
#ifndef FOS_SYSTEM_HEAP_BYTES
#define FOS_SYSTEM_HEAP_BYTES (256 * 1024)
#endif
bool fos_system_heap_reserve(void);
void fos_system_heap_reset(void);
/* The arena as it stands, and what spilled past it into PSRAM (`heapinfo`):
 * false where none was reserved. */
typedef struct {
    size_t total, free_now, min_ever_free;
    size_t spilled, spilled_peak;
} fos_system_heap_info_t;
bool fos_system_heap_info(fos_system_heap_info_t *info);
struct JSRuntime *fos_js_new_runtime_system(fos_js_runtime_account_t *account);

/* Growing a block the heap must move: the IDF heap's realloc copies the old
 * contents while holding its spinlock, interrupts off on that core for the
 * whole copy — 1-2 ms for the 50-100 KB buffers a render grows. An RGB LCD's
 * scan-out refill cannot wait that long (lcd_st7701s_rgb.c: a band of stale
 * lines for one frame). With this on, a block of at least
 * FOS_HEAP_REALLOC_UNLOCKED_MIN bytes that grows is moved by malloc + copy +
 * free, the copy with interrupts on. It costs the in-place growth TLSF could
 * sometimes do (old and new are both held during the copy), so it is off
 * unless the panel is an LCD (frameos_nim_set_realloc_outside_lock). */
#define FOS_HEAP_REALLOC_UNLOCKED_MIN 4096
extern bool fos_heap_realloc_outside_lock;
/* heap_caps_realloc under that policy. */
void *fos_heap_realloc(void *ptr, size_t size, uint32_t caps);

#ifdef __cplusplus
}
#endif
