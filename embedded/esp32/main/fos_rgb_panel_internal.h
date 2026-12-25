/*
 * The RGB LCD driver's own record goes in internal RAM.
 *
 * Forced into esp_lcd_panel_rgb.c alone (-include, the project's
 * CMakeLists.txt). ESP-IDF allocates its esp_rgb_panel_t (about 350 bytes:
 * the frame buffers' addresses, which one is shown, how far down it the
 * refill is) with MALLOC_CAP_DEFAULT, which on a board with PSRAM is PSRAM,
 * among the scenes' data. The LCD's refill interrupt reads it for every ten
 * rows, some 2,700 times a second. ESP-IDF puts it in internal RAM only under
 * CONFIG_LCD_RGB_ISR_IRAM_SAFE, which cannot be had here: that interrupt
 * would run with the cache off, and the frame buffers are behind the cache.
 *
 * A SenseCAP Indicator panicked once in that interrupt (2026-12-24, in a
 * soak): it copied from 0x00070f88, an address made of this record. What put
 * it there was not found and it was not seen again; in internal RAM the
 * record is out of reach of a stray write among the scenes' data and of
 * anything the cache does.
 */
#pragma once

#ifndef __ASSEMBLER__
#include "esp_heap_caps.h"

static inline void *fos_rgb_panel_calloc(size_t n, size_t size, uint32_t caps)
{
    void *record = caps == MALLOC_CAP_DEFAULT ? heap_caps_calloc(n, size, MALLOC_CAP_INTERNAL | MALLOC_CAP_8BIT) : NULL;
    return record != NULL ? record : heap_caps_calloc(n, size, caps);
}
#define heap_caps_calloc(n, size, caps) fos_rgb_panel_calloc(n, size, caps)
#endif
