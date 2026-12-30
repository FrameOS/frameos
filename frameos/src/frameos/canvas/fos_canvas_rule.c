/* The canvas rule: fos_canvas_rule.h says what each function answers. Plain
 * arithmetic over numbers, no allocation, nothing of a host: the firmware
 * links the first half, which goes by the sizes its driver has, and the wasm
 * runtime all of it. */
#include "fos_canvas_rule.h"

/* A colour panel's picture is packed into its canvas only where the canvas
 * and a panel buffer apart would take more than this share of the PSRAM: the
 * canvas is the display's for the whole refresh, so the next render waits
 * for the glass (bench 2026-11-21: 37.9 s from a render's start to its
 * picture on an E1002 that packed in place). */
#define PACK_IN_CANVAS_PSRAM_SHARE_DIVISOR 2u

/* How a format packs a row, by fos_pixel_format_t: the pixels a byte holds
 * as a power of two, and in the high nibble the planes less one. Two planes
 * of one bit for the three-colour panels, sixteen bits a pixel as two bytes
 * of one pixel each; a format past the table is four bits a pixel. */
#define PACKS(shift, planes) ((uint8_t)((shift) | (((planes)-1) << 4)))
static const uint8_t k_packs[] = {
    PACKS(1, 1), /* not known */
    PACKS(3, 1), /* FOS_FORMAT_BW */
    PACKS(3, 2), /* FOS_FORMAT_BW_RED */
    PACKS(3, 2), /* FOS_FORMAT_BW_YELLOW */
    PACKS(2, 1), /* FOS_FORMAT_GREY4 */
    PACKS(2, 1), /* FOS_FORMAT_BWYR */
    PACKS(1, 1), /* FOS_FORMAT_7COLOR */
    PACKS(1, 1), /* FOS_FORMAT_SPECTRA6 */
    PACKS(1, 1), /* FOS_FORMAT_GREY16 */
    PACKS(0, 2), /* FOS_FORMAT_RGB565 */
};

uint32_t fos_panel_buffer_bytes(int width, int height, int format)
{
    uint32_t packs = (uint32_t)format < sizeof(k_packs) ? k_packs[format] : PACKS(1, 1);
    uint32_t shift = packs & 15u;
    if (width <= 0 || height <= 0) return 0;
    return ((((uint32_t)width + (1u << shift) - 1u) >> shift) * (uint32_t)height) << (packs >> 4);
}

int fos_canvas_bits(int width, int height, int format)
{
    if (width <= 0 || height <= 0) return 0;
    if (format == FOS_FORMAT_GREY16) return 4;
    if (format == FOS_FORMAT_BW || format == FOS_FORMAT_GREY4) return 8;
    return 16;
}

uint32_t fos_canvas_bytes(int width, int height, int format)
{
    /* Rows of whole bytes: a 4-bit canvas of an odd width is padded. */
    return ((uint32_t)width * (uint32_t)fos_canvas_bits(width, height, format) + 7u) / 8u * (uint32_t)height;
}

int fos_canvas_and_buffer_over_half(uint32_t canvas_bytes, uint32_t buffer_bytes, uint32_t psram_bytes)
{
    return canvas_bytes + buffer_bytes > psram_bytes / PACK_IN_CANVAS_PSRAM_SHARE_DIVISOR;
}

static int is_palette(int format)
{
    return format == FOS_FORMAT_BWYR || format == FOS_FORMAT_7COLOR || format == FOS_FORMAT_SPECTRA6;
}

int fos_canvas_shares(int format, int rotate, uint32_t canvas_bytes, uint32_t buffer_bytes, uint32_t psram_bytes)
{
    if (rotate < 0) return FOS_CANVAS_APART;
    /* A turned frame packs with a turn, so it keeps a canvas of its own. */
    if (format == FOS_FORMAT_GREY16) return rotate == 0 ? FOS_CANVAS_IS_PICTURE : FOS_CANVAS_APART;
    /* The dither has read every canvas row it writes over, so the picture
     * goes in the canvas's first bytes (a turned frame's: packed there and
     * turned into its last). A colour panel's canvas is 565 (fos_canvas_bits),
     * which has the room. */
    return is_palette(format) && fos_canvas_and_buffer_over_half(canvas_bytes, buffer_bytes, psram_bytes)
               ? FOS_CANVAS_HOLDS_PICTURE
               : FOS_CANVAS_APART;
}

uint32_t fos_render_psram_sum(uint32_t canvas_bytes, uint32_t buffer_bytes, uint32_t frame_buffers)
{
    return canvas_bytes + (1u + frame_buffers) * buffer_bytes + FOS_RENDER_PSRAM_RESERVE;
}

/* ------------------------------------------------------- a board stood in for */

int fos_board_shares_panel(int width, int height, uint32_t psram_bytes, int format, int rotate)
{
    if (width <= 0 || height <= 0) return FOS_CANVAS_APART;
    return fos_canvas_shares(format, rotate, fos_canvas_bytes(width, height, format),
                             fos_panel_buffer_bytes(width, height, format), psram_bytes);
}

/* What a caller that knows a panel's format and not its bus takes it for:
 * every RGB565 panel an RGB LCD, which scans three frame buffers. A QSPI
 * AMOLED keeps two, so this is one too many for it, on the safe side. */
static uint32_t frame_buffers_by_format(int format)
{
    return format == FOS_FORMAT_RGB565 ? 3u : 0u;
}

uint32_t fos_board_render_psram_bytes(int width, int height, int format)
{
    return fos_render_psram_sum(fos_canvas_bytes(width, height, format), fos_panel_buffer_bytes(width, height, format),
                                frame_buffers_by_format(format));
}

/* FOS_NIM_EMERGENCY_RESERVE_BYTES (frameos_nim_glue.c): armed at boot,
 * outside the render budget. */
#define BOARD_EMERGENCY_RESERVE_BYTES (1024u * 1024u)
/* FOS_SYSTEM_HEAP_BYTES (fos_qjs_glue.h): the arena the frame's own screens
 * run in, reserved at boot (docs/system-apps.md). No scene gets any of it. */
#define BOARD_SYSTEM_HEAP_BYTES (256u * 1024u)
/* No board is modelled with less than this for its renders. */
#define BOARD_HEAP_FLOOR_BYTES (512u * 1024u)

/* The first FrameOS whose sixteen-grey canvas is the panel buffer itself,
 * the first that packs a colour panel's picture into its 565 canvas, and the
 * first that does so on a frame turned sideways or upside down too. Older
 * firmware keeps the two apart. A change to what fos_canvas_shares answers
 * adds the release it ships in here. */
static const uint16_t k_shares_since[3][3] = {
    {2026, 11, 6},
    {2026, 11, 10},
    {2026, 12, 6},
};

int fos_canvas_rotation(int format, int rotate, int year, int month, int patch)
{
    const uint16_t *since = k_shares_since[!is_palette(format) ? 0 : rotate == 0 ? 1 : 2];
    int running[3] = {year, month, patch};
    if (rotate < 0) return -1;
    for (int i = 0; i < 3; i++) {
        if (running[i] != since[i]) return running[i] > since[i] ? rotate : -1;
    }
    return rotate;
}

static uint32_t board_pixels(int width, int height)
{
    return (uint32_t)(width < 1 ? 1 : width) * (uint32_t)(height < 1 ? 1 : height);
}

uint32_t fos_board_heap_bytes(int width, int height, uint32_t psram_bytes, int format, int rotate)
{
    uint32_t pixels = board_pixels(width, height);
    uint32_t taken = BOARD_EMERGENCY_RESERVE_BYTES + BOARD_SYSTEM_HEAP_BYTES;
    if (fos_board_shares_panel(width, height, psram_bytes, format, rotate) == FOS_CANVAS_APART) {
        /* The packed picture: an RGB565 LCD's with the frame buffers it
         * scans, and four bits a pixel for any e-paper, which is more than a
         * black-and-white or four-colour panel's own (fos_panel_buffer_bytes)
         * and what every plane's copy of this sum charged. */
        taken += format == FOS_FORMAT_RGB565 ? pixels * 2u * (1u + frame_buffers_by_format(format))
                                             : (pixels + 1u) / 2u;
    }
    return psram_bytes > taken + BOARD_HEAP_FLOOR_BYTES ? psram_bytes - taken : BOARD_HEAP_FLOOR_BYTES;
}

uint32_t fos_board_overhead_bytes(int width, int height, int format)
{
    uint32_t pixels = board_pixels(width, height);
    uint32_t bits = (uint32_t)fos_canvas_bits(width < 1 ? 1 : width, height < 1 ? 1 : height, format);
    return pixels * 4u - (pixels * bits + 7u) / 8u;
}
