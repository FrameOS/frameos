/* A block of pixel rows copied by DMA (pixie's blockCopier): a frame's copy
 * of a box that scrolls, its ring's rows into the panel buffer
 * (frameos/utils/svg_frames.nim drawScrollLayer).
 *
 * Measured on a SenseCAP Indicator (ESP32-S3, octal PSRAM, 2026-12-20):
 * 400 KB from PSRAM to PSRAM in 13.6 ms at a 64-byte burst, where the CPU's
 * memcpy took 22.7 ms; at a 16-byte burst 29.5 ms, and below 64 KB the DMA's
 * setup loses to the CPU. Sixty copies back to back left the RGB panel's
 * refills on time (no late refill, the worst 0.5 ms of its 0.9 ms slack).
 *
 * The render task alone calls it, and waits for the copy: nothing touches
 * the destination while the DMA writes it. ESP-IDF writes the source's
 * cache lines back before the transfer and drops the destination's, so a
 * line the CPU wrote and has not written back is never put over the copy.
 * Anything it does not take (internal RAM, a block not 64-byte aligned or
 * too small, a DMA that failed) the caller copies with memcpy. */
#include <stdbool.h>
#include <stddef.h>
#include <stdint.h>

#include "esp_async_memcpy.h"
#include "esp_attr.h"
#include "esp_memory_utils.h"
#include "freertos/FreeRTOS.h"
#include "freertos/semphr.h"

#define DMA_COPY_MIN_BYTES (64 * 1024)
#define DMA_COPY_ALIGN 64
#define DMA_COPY_BURST 64

static async_memcpy_handle_t s_mcp = NULL;
static SemaphoreHandle_t s_done = NULL;
static bool s_unavailable = false;

/* In IRAM: GDMA's interrupt is (CONFIG_GDMA_ISR_HANDLER_IN_IRAM), and a copy
 * may end while another task writes flash with the cache off. */
static bool IRAM_ATTR copied(async_memcpy_handle_t mcp, async_memcpy_event_t *event, void *arg)
{
    (void)mcp;
    (void)event;
    (void)arg;
    BaseType_t woke = pdFALSE;
    xSemaphoreGiveFromISR(s_done, &woke);
    return woke == pdTRUE;
}

bool fos_dma_copy(void *dst, const void *src, size_t bytes)
{
    if (s_unavailable || bytes < DMA_COPY_MIN_BYTES) return false;
    if ((((uintptr_t)dst | (uintptr_t)src | bytes) & (DMA_COPY_ALIGN - 1)) != 0) return false;
    if (!esp_ptr_external_ram(dst) || !esp_ptr_external_ram(src)) return false;
    if (s_mcp == NULL) {
        s_done = xSemaphoreCreateBinary();
        async_memcpy_config_t config = ASYNC_MEMCPY_DEFAULT_CONFIG();
        config.dma_burst_size = DMA_COPY_BURST;
        config.backlog = 4;
        if (s_done == NULL || esp_async_memcpy_install(&config, &s_mcp) != ESP_OK) {
            s_unavailable = true;
            s_mcp = NULL;
            return false;
        }
    }
    if (esp_async_memcpy(s_mcp, dst, (void *)src, bytes, copied, NULL) != ESP_OK) return false;
    /* 400 KB is 14 ms; a copy a second late is a DMA gone wrong. */
    if (xSemaphoreTake(s_done, pdMS_TO_TICKS(1000)) != pdTRUE) {
        s_unavailable = true;
        return false;
    }
    return true;
}
