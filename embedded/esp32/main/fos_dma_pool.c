// The internal memory kept for DMA (CONFIG_SPIRAM_MALLOC_RESERVE_INTERNAL, 64 KB)
// is no malloc()'s. ESP-IDF 5.5.7 gave its region MALLOC_CAP_DEFAULT, so a
// malloc() that found the rest of the internal RAM full took from it before it
// went to PSRAM, and the pool was no reserve any more: a SenseCAP Indicator's
// lowest internal RAM was 20 KB with a still scene up, and 23 to 25 KB with the
// pool as here (37 to 39 KB on 5.5.4, whose own libraries take less). This is ESP-IDF's function with the caps it had until 5.5.6: DMA first,
// then whoever asks for internal RAM by name, never malloc(). What fos_mem.h
// and the README say of "internal free" stands on that. ESP-IDF's own call of
// it, in its main task before app_main, comes here (--wrap, main/CMakeLists.txt,
// which refuses an ESP-IDF that calls something else).
#include "sdkconfig.h"

#if CONFIG_SPIRAM

#include <stddef.h>
#include <stdint.h>

#include "esp_err.h"
#include "esp_heap_caps.h"
#include "esp_heap_caps_init.h"

esp_err_t __wrap_esp_psram_extram_reserve_dma_pool(size_t size);

esp_err_t __wrap_esp_psram_extram_reserve_dma_pool(size_t size)
{
    // In as many pieces as the free internal RAM comes in.
    while (size > 0) {
        size_t piece = heap_caps_get_largest_free_block(MALLOC_CAP_DMA | MALLOC_CAP_INTERNAL);
        if (piece > size) piece = size;
        uint8_t *block = piece ? heap_caps_malloc(piece, MALLOC_CAP_DMA | MALLOC_CAP_INTERNAL) : NULL;
        if (!block) return ESP_ERR_NO_MEM;
        const uint32_t caps[] = {0, MALLOC_CAP_DMA | MALLOC_CAP_INTERNAL, MALLOC_CAP_8BIT | MALLOC_CAP_32BIT};
        esp_err_t err = heap_caps_add_region_with_caps(caps, (intptr_t)block, (intptr_t)block + piece - 1);
        if (err != ESP_OK) return err;
        size -= piece;
    }
    return ESP_OK;
}

#endif
