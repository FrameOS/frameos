/*
 * Read-only data kept deflated in the image and inflated into PSRAM at boot
 * (docs/esp32-image-size.md "Rodata in PSRAM"): the linker places FrameOS's
 * own rodata (`.flash.ovl`) at a virtual address of its own past the image's
 * rodata, the image carries it deflated (`.flash.ovl_blob`, right after
 * `.flash.rodata`), and this maps PSRAM pages at that address and inflates
 * into them before anything of FrameOS runs: CORE init, right after IDF adds
 * PSRAM to the heap (priority 103) and before the console and stdio (110+).
 *
 * Nothing this file reads may be in the overlay: its own rodata stays in
 * flash (the linker script leaves fos_overlay.c, fos_printf.c, fos_sscanf.c
 * and QuickJS's cutils.c / dtoa.c out, because IDF's logging reaches them
 * through the printf wraps before this runs).
 */
#include "sdkconfig.h"
#if CONFIG_IDF_TARGET_ESP32S3 && CONFIG_SPIRAM && CONFIG_ESPTOOLPY_FLASHSIZE_8MB
#include <stdint.h>
#include <stdlib.h>
#include <string.h>

#include "esp_attr.h"
#include "esp_err.h"
#include "esp_heap_caps.h"
#include "esp_mmu_map.h"
#include "esp_private/startup_internal.h"
#include "esp_rom_sys.h"
#include "esp_timer.h"
#include "hal/mmu_hal.h"
#include "esp32s3/rom/cache.h"
#include "miniz.h"
#ifdef FOS_OVERLAY_VERIFY
#include "esp_rom_crc.h"
#endif

extern const uint8_t _fos_ovl_start[], _fos_ovl_end[];
/* A u32 length, then a zlib stream (tools/rodata_overlay.py pack). */
extern const uint8_t _fos_ovl_blob[];

#define OVL_PAGE 0x10000u
#define OVL_LINE 64u

/* For a console command or a metric (not wired yet: the boot line says them). */
uint32_t fos_overlay_inflate_us;
uint32_t fos_overlay_psram_bytes;

/* Pulls this object out of libmain (main/CMakeLists.txt `-u`). */
const int fos_overlay_linked = 1;

static void ovl_fail(const char *what)
{
    esp_rom_printf("E fos_overlay: %s; the image's rodata cannot be read\n", what);
    abort();
}

ESP_SYSTEM_INIT_FN(fos_overlay_init, CORE, BIT(0), 106)
{
    const uint32_t vstart = (uint32_t)_fos_ovl_start;
    const size_t len = (size_t)(_fos_ovl_end - _fos_ovl_start);
    uint32_t blob_len;
    memcpy(&blob_len, _fos_ovl_blob, sizeof(blob_len));
    if (blob_len == 0 || blob_len > len) ovl_fail("no deflated copy (was the image packed?)");
    if (len == 0) return ESP_OK;
    if (vstart & (OVL_PAGE - 1)) ovl_fail("overlay not page aligned");
    const int64_t t0 = esp_timer_get_time();

    /* Whole cache lines and one line of space after them, so that the heap's
     * next block shares no line with what is written through the overlay's
     * own addresses (the two are aliases of the same PSRAM). */
    const size_t take = ((len + OVL_LINE - 1) & ~(OVL_LINE - 1)) + OVL_LINE;
    uint8_t *block = heap_caps_aligned_alloc(OVL_PAGE, take, MALLOC_CAP_SPIRAM);
    if (!block) ovl_fail("no PSRAM");
    esp_paddr_t paddr = 0;
    mmu_target_t target = 0;
    if (esp_mmu_vaddr_to_paddr(block, &paddr, &target) != ESP_OK || target != MMU_TARGET_PSRAM0) {
        ovl_fail("PSRAM block has no physical address");
    }
    const uint32_t span = (uint32_t)((len + OVL_PAGE - 1) & ~(OVL_PAGE - 1));
    uint32_t mapped = 0;
    mmu_hal_map_region(0, MMU_TARGET_PSRAM0, vstart, paddr, span, &mapped);
    if (mapped != span) ovl_fail("map");
    Cache_Invalidate_Addr(vstart, span);

    tinfl_decompressor *inflater = heap_caps_malloc(sizeof(*inflater), MALLOC_CAP_INTERNAL);
    if (!inflater) ovl_fail("no RAM for the inflater");
    tinfl_init(inflater);
    size_t in_len = blob_len, out_len = len;
    const tinfl_status st = tinfl_decompress(inflater, _fos_ovl_blob + 4, &in_len,
                                             (uint8_t *)vstart, (uint8_t *)vstart, &out_len,
                                             TINFL_FLAG_PARSE_ZLIB_HEADER | TINFL_FLAG_USING_NON_WRAPPING_OUTPUT_BUF);
    heap_caps_free(inflater);
    if (st != TINFL_STATUS_DONE || out_len != len) ovl_fail("inflate");
    Cache_WriteBack_Addr(vstart, span);

    fos_overlay_inflate_us = (uint32_t)(esp_timer_get_time() - t0);
    fos_overlay_psram_bytes = (uint32_t)take;
#ifdef FOS_OVERLAY_VERIFY
    /* Debug builds: read it back from PSRAM, not the cache. */
    Cache_Invalidate_Addr(vstart, span);
    esp_rom_printf("I fos_overlay: crc32 %08x\n", (unsigned)esp_rom_crc32_le(0, (const uint8_t *)vstart, len));
#endif
    esp_rom_printf("I fos_overlay: %u B of rodata from %u B in %u us\n",
                   (unsigned)len, (unsigned)blob_len, (unsigned)fos_overlay_inflate_us);
    return ESP_OK;
}
#endif /* the 8 MB S3 image */
