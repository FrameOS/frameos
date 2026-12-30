/* The canvas an ESP32 draws its scenes into, and what its panel takes of the
 * PSRAM: one implementation for every host (docs/esp32-memory.md "The canvas
 * rule"). The firmware compiles this file (components/frameos_display) and
 * decides its own canvas by it; the wasm runtime compiles it through
 * canvas_rule.nim and exports it (`frameos_wasm_canvas_*`,
 * `frameos_wasm_board_*`), which is where a control plane reads it. No plane
 * has a copy: docs/device-limits-fixtures.json is this file's test.
 *
 * Numbers in, numbers out. A panel's format is its fos_pixel_format_t number
 * (frameos_display.h, the planes' `pixelFormat`); a format this file does not
 * know (0: a plane that was not told) is a colour panel with four bits a
 * pixel, the largest of each. */
#ifndef FOS_CANVAS_RULE_H
#define FOS_CANVAS_RULE_H

#include <stdint.h>

#ifdef __cplusplus
extern "C" {
#endif

/* fos_pixel_format_t's numbers (frameos_display.c holds the two together). */
enum {
    FOS_FORMAT_BW = 1,
    FOS_FORMAT_BW_RED = 2,
    FOS_FORMAT_BW_YELLOW = 3,
    FOS_FORMAT_GREY4 = 4,
    FOS_FORMAT_BWYR = 5,
    FOS_FORMAT_7COLOR = 6,
    FOS_FORMAT_SPECTRA6 = 7,
    FOS_FORMAT_GREY16 = 8,
    FOS_FORMAT_RGB565 = 9,
};

/* Headroom beyond the canvas and the panel's buffers for the Nim heap,
 * QuickJS (capped at 4 MB but typically far less), pixie temporaries (fonts,
 * gradients) and allocator fragmentation. The 2026-08-14 probe on an 8 MB
 * module measured ~1.3 MB of non-canvas render peak. EmbeddedReserveBytes
 * (frameos/src/frameos/utils/memory.nim) is the same number. */
#define FOS_RENDER_PSRAM_RESERVE (1536u * 1024u)

/* Bytes of a panel's packed picture: rows of whole bytes. 0 with no size. */
uint32_t fos_panel_buffer_bytes(int width, int height, int format);

/* Bits per pixel of the scene canvas, decided by the panel: 4 (pixie's
 * sixteen-grey surface) for a sixteen-grey panel, 8 (its luma surface) for a
 * four-grey or black-and-white one, 16 (RGB 5/6/5) for every other, an LCD
 * and a colour e-paper alike. 0 with no size. The module's PSRAM no longer
 * decides (a colour e-paper drew in RGBX while two canvases fitted, until
 * 2026.11.13), so it is no argument here; the wasm exports still take it,
 * for the day it does again. */
int fos_canvas_bits(int width, int height, int format);

/* Bytes of that canvas: rows of whole bytes. */
uint32_t fos_canvas_bytes(int width, int height, int format);

/* Whether a canvas and a panel buffer apart would take more than half the
 * module's PSRAM: where they would, a colour panel's picture is packed
 * inside its canvas, and a panel that keeps a buffer all the same lends it
 * for a refresh without a copy (main.c). */
int fos_canvas_and_buffer_over_half(uint32_t canvas_bytes, uint32_t buffer_bytes, uint32_t psram_bytes);

/* Where the scene canvas and the panel's picture are one block of memory. */
enum {
    FOS_CANVAS_APART = 0,
    /* The canvas is the panel buffer: an unturned sixteen-grey panel's packed
     * picture is its 4-bit canvas byte for byte. */
    FOS_CANVAS_IS_PICTURE = 1,
    /* The picture is packed inside the canvas: a colour e-paper's 565 canvas
     * where the two apart would be over half the PSRAM, turned or not. */
    FOS_CANVAS_HOLDS_PICTURE = 2,
};
/* For a panel of `format` whose canvas and packed picture are that many
 * bytes (fos_canvas_bytes, fos_panel_buffer_bytes), on a module with
 * `psram_bytes`. `rotate`: the frame's rotation in degrees, below 0 where it
 * is not known or not fixed (auto-rotate, a firmware that keeps two blocks:
 * fos_canvas_rotation). Then they are apart. */
int fos_canvas_shares(int format, int rotate, uint32_t canvas_bytes, uint32_t buffer_bytes, uint32_t psram_bytes);

/* PSRAM the on-device renderer needs for a panel: its canvas, its packed
 * picture, the frame buffers an LCD scans beside it (3 on an RGB bus, 2 on
 * QSPI, 0 else) and the reserve above. */
uint32_t fos_render_psram_sum(uint32_t canvas_bytes, uint32_t buffer_bytes, uint32_t frame_buffers);

/* ---- For a runtime that stands in for a board (the wasm build), which is
 * told a panel's size and format and nothing a driver knows: no firmware
 * calls these, and the linker leaves them out of an image. ---- */

/* fos_canvas_shares for a panel by its size. */
int fos_board_shares_panel(int width, int height, uint32_t psram_bytes, int format, int rotate);

/* fos_render_psram_sum for a panel by its size, an RGB565 one taken for an
 * RGB LCD (a QSPI AMOLED keeps one buffer fewer: on the safe side). */
uint32_t fos_board_render_psram_bytes(int width, int height, int format);

/* The rotation to give fos_board_shares_panel for a frame at `rotate` that
 * runs FrameOS `year.month.patch` (0.0.0: not known): its own from the first
 * firmware that shares that panel's canvas, -1 before (the safe direction:
 * less memory than the frame may have). */
int fos_canvas_rotation(int format, int rotate, int year, int month, int patch);

/* The heap a board has for rendering: its PSRAM, less the panel's buffers
 * (none where the canvas holds the picture), the emergency reserve and the
 * arena of the frame's own screens, both taken at boot. The canvas, the
 * scenes' JavaScript and everything they draw come out of what is left. */
uint32_t fos_board_heap_bytes(int width, int height, uint32_t psram_bytes, int format, int rotate);

/* What a stand-in that keeps every picture in RGBX spends on the canvas and
 * the board does not: added to the heap above, it is the stand-in's ceiling. */
uint32_t fos_board_overhead_bytes(int width, int height, int format);

#ifdef __cplusplus
}
#endif

#endif
