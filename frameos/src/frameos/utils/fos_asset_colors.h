/*
 * A photo's color profile and the frame's automatic fit, as arithmetic
 * (docs/asset-color-profiles.md): the sliders applied to a pixel, the table a
 * linear profile is, the histogram of a drawn rectangle and the Whites and
 * Blacks it gives, and the rows of a fitted photo (its table, the blur and the
 * sharpening). One file for the Pi, the ESP32 and the browser preview;
 * utils/asset_colors.nim is its Nim side: the sidecar's JSON, the panel's
 * palette, which rectangle is fitted, and what pixie packs.
 *
 * The editor's preview is its mirror (frontend/src/utils/assetColors/adjust.ts)
 * and test_asset_colors.nim holds the two to the same bytes: every sum and
 * product here is a double's, in the order written, never fused.
 *
 * No allocation, no state. A Nim `int` is a ptrdiff_t.
 */
#pragma once

#include <stdbool.h>
#include <stddef.h>
#include <stdint.h>

/* -100 .. 100 each: the range lifted or dropped, and pushed towards red,
 * green and blue. */
typedef struct {
    double luminance, rgb[3];
} fos_tone_range_t;

/* Degrees, then a saturation scale and a luminance shift of -100 .. 100. */
typedef struct {
    double hue, saturation, luminance;
} fos_hue_range_t;

/* The numbers of an AssetColorProfile (asset_colors.nim), which starts with
 * them field for field: doubles and nothing else. */
typedef struct {
    double exposure, contrast, whites, blacks, saturation;
    fos_tone_range_t shadows, midtones, highlights;
    fos_hue_range_t hues[8]; /* red, orange, yellow, green, aqua, blue, purple, magenta */
} fos_color_profile_t;

/* How far an end point travels at 100 (asset_colors.nim EndPointRange). */
#define FOS_COLORS_END_POINT_RANGE 0.4

/* ------------------------------------------------------------ the sliders */

/* Whether applying the profile could change a pixel. */
bool fos_colors_has_adjustments(const fos_color_profile_t *profile);
/* Only exposure, the end points and contrast: one table for every channel. */
bool fos_colors_is_linear(const fos_color_profile_t *profile);
/* One pixel, channels 0 .. 1 in and out. */
void fos_colors_adjust(const fos_color_profile_t *profile, double rgb[3]);
/* The same on a pixel's three bytes, as a canvas has them. */
void fos_colors_adjust_bytes(const fos_color_profile_t *profile, uint8_t rgb[3]);
/* The 256 levels a linear profile makes of 0 .. 255. */
void fos_colors_linear_lut(const fos_color_profile_t *profile, uint8_t lut[256]);

/* ---------------------------------------------------------- the histogram */

/* The grey weights the dither uses: 0.21 r + 0.72 g + 0.07 b. */
double fos_colors_luminance(double r, double g, double b);
/* A sum ending in .50, decided by the float sum. */
int fos_colors_tie_bin(int r, int g, int b);

/* round(luminance(r, g, b)) of 0 .. 255 channels, in integers: the weights
 * are whole hundredths, so the sum is exact. One color in a hundred is a tie. */
static inline int fos_colors_bin(int r, int g, int b)
{
    int hundredths = 21 * r + 72 * g + 7 * b;
    return __builtin_expect(hundredths % 100 != 50, 1) ? (hundredths + 50) / 100 : fos_colors_tie_bin(r, g, b);
}

/* What an RGB565 pixel's 5- and 6-bit levels are as bytes (pixie's
 * rgb565ToRgbx): tables, for the loops over pixels. */
extern const uint8_t fos_colors_expand5[32], fos_colors_expand6[64];

/* A rectangle of a canvas, for the row jobs below (pixie's RowsProc: rows
 * [first, last) on worker 0 or 1; fos_rows.c on an ESP32). */
typedef struct {
    void *pixels;                 /* RGB565 words, or r g b a bytes */
    ptrdiff_t base, step, width;  /* row r starts at pixel base + step * r */
    ptrdiff_t (*histograms)[256]; /* one a worker, added to */
    const uint8_t *lut;           /* 256 levels: the RGBX rows */
    const uint16_t (*t5)[32];     /* what the pack stores for each 5-bit level, a dither cell each */
    const uint16_t (*t6)[64];     /* and for each 6-bit level */
    bool dither;                  /* sixteen cells, by the pixel's index; else the first */
    void (*breathe)(void);        /* called a row, on worker 0; may be NULL */
} fos_fit_rows_t;

void fos_colors_histogram_rows_565(void *job, int32_t worker, int32_t first, int32_t last);
void fos_colors_histogram_rows_rgbx(void *job, int32_t worker, int32_t first, int32_t last);
void fos_colors_lut_rows_565(void *job, int32_t worker, int32_t first, int32_t last);
void fos_colors_lut_rows_rgbx(void *job, int32_t worker, int32_t first, int32_t last);

/* --------------------------------------------------------- the end points */

/* The levels below which 0.5 % and 99.5 % of `total` pixels lie. */
void fos_colors_levels(const ptrdiff_t histogram[256], ptrdiff_t total, ptrdiff_t levels[2]);
/* The darkest and brightest luminance, 0 .. 1, of `count` colors (r, g, b
 * each; one whose r is 999 or more is no color). */
void fos_colors_palette_range(const ptrdiff_t *palette, ptrdiff_t count, double range[2]);
/* The Whites and Blacks that take a histogram's levels to `range`. False for
 * a flat rectangle. */
bool fos_colors_end_points(const ptrdiff_t histogram[256], ptrdiff_t total, const double range[2], double ends[2]);

/* ----------------------------------------------------- a fitted photo's rows */

/* A row through the table, red in the low byte. An RGBX pixel one sees
 * through takes the last one's color. */
void fos_colors_load_row(const void *pixels, bool rgb565, ptrdiff_t width, const uint8_t lut[256], uint32_t *colors);
/* Each pixel's mean with four to each side, weighted 1 2 3 4 5 4 3 2 1. */
void fos_colors_blur_row(const uint8_t *lumas, uint8_t *blurred, ptrdiff_t width);
/* The same sums down the rows: from row y's to y + 1's. */
void fos_colors_sum_rows(int16_t *sums, int16_t *ahead, int16_t *behind, const uint8_t *enters,
                         const uint8_t *middle, const uint8_t *leaves, const uint8_t *next, ptrdiff_t width);
/* Half of what a pixel differs from its surroundings by, added to it. */
void fos_colors_sharpen_row(uint32_t *colors, const uint8_t *lumas, const int16_t *sums, ptrdiff_t width);
