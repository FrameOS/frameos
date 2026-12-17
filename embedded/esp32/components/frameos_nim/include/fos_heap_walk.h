#pragma once

#include <stddef.h>
#include <stdint.h>

#ifdef __cplusplus
extern "C" {
#endif

/* The largest block a task may get now.
 *
 * Of the PSRAM it is found by asking for blocks and giving them straight
 * back, some ten tries of a few microseconds, 4 KB short of it at most.
 * heap_caps_get_largest_free_block walks the heap with its lock held and
 * interrupts masked, and a task on the other core that allocates meanwhile
 * waits for the lock with its own masked: an RGB LCD's refill is on core 1
 * and can wait 0.9 ms (lcd_st7701s_rgb.c). With 17,000 blocks in the heap of
 * a SenseCAP Indicator a walk was 5 to 10 ms on core 0, every picture asks a
 * few times, and the Scene store's covers flickered the panel as they came
 * (2026-12-17). Another task that asks for nearly all there is in that moment
 * is refused, as it would be a moment later by the block that was asked about.
 *
 * Of the internal heap it is the walk (a few hundred blocks), on core 0: there
 * the largest block is what a TLS session or the Wi-Fi driver needs next. */
size_t fos_heap_largest_free_block(uint32_t caps);

#ifdef __cplusplus
}
#endif
