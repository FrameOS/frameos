/*
 * Host tests for the RGB LCD's boot splash (components/frameos_display/
 * lcd_splash.c): the mark's runs fill each row exactly, the mark lands in
 * the middle of the panel over black, its squares sit bottom-left to
 * top-right, an animation frame redraws the squares and nothing else, and
 * the status line under the mark replaces the one before and clears.
 *
 * Build and run (from embedded/esp32/):
 *
 *   cc -std=c11 -Wall -Wextra -Werror -Wno-misleading-indentation -O2 -Icomponents/frameos_display/include \
 *      -Icomponents/frameos_nim/include -I../../frameos/pixie/tests/tinfl \
 *      components/frameos_display/lcd_splash.c main/tests/test_fos_lcd_splash.c \
 *      ../../frameos/pixie/tests/tinfl/tinfl.c \
 *      -o /tmp/test_fos_lcd_splash && /tmp/test_fos_lcd_splash
 *
 * (backend/app/tasks/tests/test_esp32_lcd_splash.py does exactly that in CI.)
 */
#include <stdio.h>
#include <stdlib.h>
#include <string.h>

#include "fos_inflate_image.h"
#include "lcd_splash.h"
#include "lcd_splash_runs.h"
#include "miniz.h"

static int g_failures = 0;
static int g_checks = 0;

#define CHECK(cond, ...)                                                       \
    do {                                                                       \
        g_checks++;                                                            \
        if (!(cond)) {                                                         \
            g_failures++;                                                      \
            printf("FAIL %s:%d: ", __func__, __LINE__);                        \
            printf(__VA_ARGS__);                                               \
            printf("\n");                                                      \
        }                                                                      \
    } while (0)

#define PANEL 480

static uint16_t rgb565(const uint8_t rgb[3])
{
    return (uint16_t)(((rgb[0] >> 3) << 11) | ((rgb[1] >> 2) << 5) | (rgb[2] >> 3));
}

/* fos_inflate_image.c's, over the ROM's inflater as a host has it. */
static bool g_no_room = false;
uint8_t *fos_inflated_image(const uint8_t *in, size_t in_len, size_t out_len)
{
    if (g_no_room) return NULL;
    static tinfl_decompressor state;
    tinfl_init(&state);
    uint8_t *out = malloc(out_len);
    size_t in_size = in_len, out_size = out_len;
    tinfl_status status = tinfl_decompress(&state, in, &in_size, out, out, &out_size,
                                           TINFL_FLAG_USING_NON_WRAPPING_OUTPUT_BUF);
    if (status == TINFL_STATUS_DONE && out_size == out_len && in_size == in_len) return out;
    free(out);
    return NULL;
}

static fos_lcd_splash_t *g_splash;

/* The layer at (x, y) of the mark, decoded from the runs on its own. */
static int layer_at(int x, int y, int *alpha)
{
    int at = 0;
    for (int i = 0; i < FOS_SPLASH_MARK_RUN_COUNT; i++) {
        at += g_splash->mark_lengths[i];
        if (y * FOS_SPLASH_MARK_W + x < at) {
            *alpha = g_splash->mark_shades[i] & 31;
            return g_splash->mark_shades[i] >> 5;
        }
    }
    *alpha = 0;
    return -1;
}

static void test_every_row_is_the_marks_width(void)
{
    int bad = 0, x = 0, rows = 0;
    for (int i = 0; i < FOS_SPLASH_MARK_RUN_COUNT; i++) {
        int length = g_splash->mark_lengths[i];
        if (length == 0 || (g_splash->mark_shades[i] >> 5) > 4) bad++;
        x += length;
        if (x > FOS_SPLASH_MARK_W) bad++;
        if (x >= FOS_SPLASH_MARK_W) {
            x = 0;
            rows++;
        }
    }
    CHECK(bad == 0, "%d runs out of shape", bad);
    CHECK(x == 0 && rows == FOS_SPLASH_MARK_H, "the runs are %d rows and %d pixels", rows, x);
}

static void test_the_lines_runs_are_all_counted(void)
{
    int runs = 0, wide = 0;
    const uint8_t *run = g_splash->text_runs;
    for (int i = 0; i < FOS_SPLASH_TEXT_COUNT * FOS_SPLASH_TEXT_H; i++) {
        int x = 0;
        for (int k = 0; k < g_splash->text_counts[i]; k++) x += (run[runs + k] >> 5) + 1;
        if (x > FOS_SPLASH_TEXT_W[i / FOS_SPLASH_TEXT_H]) wide++;
        runs += g_splash->text_counts[i];
    }
    CHECK(runs == (int)sizeof(g_splash->text_runs), "%d runs counted", runs);
    CHECK(wide == 0, "%d rows wider than their line", wide);
}

/* No PSRAM for it: a black panel, and no crash. */
static void test_no_room_draws_nothing(void)
{
    static uint16_t fb[PANEL * PANEL];
    memset(fb, 0, sizeof(fb));
    g_no_room = true;
    fos_lcd_splash_t *none = fos_lcd_splash_open();
    g_no_room = false;
    CHECK(none == NULL, "no room is NULL");
    fos_lcd_splash_draw(none, fb, PANEL, PANEL, 0, false);
    fos_lcd_splash_draw_status(none, fb, PANEL, PANEL, FOS_LCD_SPLASH_WIFI);
    fos_lcd_splash_close(none);
    int drawn = 0;
    for (size_t i = 0; i < PANEL * PANEL; i++) drawn += fb[i] != 0;
    CHECK(drawn == 0, "%d pixels drawn", drawn);
}

static void test_the_mark_is_centered_on_black(void)
{
    static uint16_t fb[PANEL * PANEL];
    memset(fb, 0, sizeof(fb));
    fos_lcd_splash_draw(g_splash, fb, PANEL, PANEL, 0, false);
    int x0 = (PANEL - FOS_SPLASH_MARK_W) / 2, y0 = (PANEL - FOS_SPLASH_MARK_H) / 2;
    uint8_t brand[3][3];
    fos_lcd_splash_square_colors(0, brand);
    int wrong = 0, outside = 0, solid[5] = {0};
    for (int y = 0; y < PANEL; y++) {
        for (int x = 0; x < PANEL; x++) {
            uint16_t got = fb[y * PANEL + x];
            int mx = x - x0, my = y - y0;
            if (mx < 0 || my < 0 || mx >= FOS_SPLASH_MARK_W || my >= FOS_SPLASH_MARK_H) {
                if (got != 0) outside++;
                continue;
            }
            int alpha = 0;
            int layer = layer_at(mx, my, &alpha);
            if (layer == 0 && got != 0) wrong++;
            if (alpha == 31) {
                solid[layer]++;
                uint16_t want = layer == 1 ? 0xFFFF : rgb565(brand[layer - 2]);
                if (got != want) wrong++;
            }
        }
    }
    CHECK(outside == 0, "%d pixels drawn outside the mark", outside);
    CHECK(wrong == 0, "%d pixels not the layer's color", wrong);
    for (int layer = 1; layer <= 4; layer++) {
        CHECK(solid[layer] > 400, "layer %d has %d solid pixels", layer, solid[layer]);
    }
}

/* Where a square's solid pixels are on average, in mark pixels. */
static void square_center(int layer, int *cx, int *cy)
{
    long sx = 0, sy = 0, n = 0;
    for (int y = 0; y < FOS_SPLASH_MARK_H; y++) {
        for (int x = 0; x < FOS_SPLASH_MARK_W; x++) {
            int alpha = 0;
            if (layer_at(x, y, &alpha) == layer && alpha == 31) {
                sx += x;
                sy += y;
                n++;
            }
        }
    }
    *cx = n ? (int)(sx / n) : -1;
    *cy = n ? (int)(sy / n) : -1;
}

static void test_the_squares_climb_to_the_top_right(void)
{
    int x[3], y[3];
    for (int i = 0; i < 3; i++) square_center(2 + i, &x[i], &y[i]);
    CHECK(x[0] < x[1] && x[1] < x[2], "x %d %d %d", x[0], x[1], x[2]);
    CHECK(y[0] > y[1] && y[1] > y[2], "y %d %d %d", y[0], y[1], y[2]);
}

static void test_the_colors_walk_one_square_a_third(void)
{
    uint8_t at0[3][3], third[3][3], half_step[3][3], cycle[3][3];
    fos_lcd_splash_square_colors(0, at0);
    fos_lcd_splash_square_colors(FOS_LCD_SPLASH_CYCLE_MS / 3, third);
    fos_lcd_splash_square_colors(FOS_LCD_SPLASH_CYCLE_MS / 6, half_step);
    fos_lcd_splash_square_colors(FOS_LCD_SPLASH_CYCLE_MS, cycle);
    CHECK(at0[0][0] == 0x1c && at0[1][0] == 0x8b && at0[2][0] == 0xc8, "the logo's colors at 0");
    CHECK(memcmp(at0, cycle, sizeof(at0)) == 0, "a whole cycle is the logo again");
    /* A third on, each square has its upper neighbor's color. */
    CHECK(memcmp(third[0], at0[1], 3) == 0 && memcmp(third[1], at0[2], 3) == 0 &&
              memcmp(third[2], at0[0], 3) == 0,
          "a third on, the colors moved one square");
    /* Halfway there, halfway between. */
    CHECK(half_step[0][0] == (0x1c + 0x8b) / 2 || half_step[0][0] == (0x1c + 0x8b + 1) / 2,
          "half a step blends: %02x", half_step[0][0]);
}

static void test_a_frame_redraws_the_squares_alone(void)
{
    static uint16_t fb[PANEL * PANEL];
    for (size_t i = 0; i < PANEL * PANEL; i++) fb[i] = 0x1234; /* not anything the splash draws */
    fos_lcd_splash_draw(g_splash, fb, PANEL, PANEL, FOS_LCD_SPLASH_CYCLE_MS / 3, true);
    int x0 = (PANEL - FOS_SPLASH_MARK_W) / 2, y0 = (PANEL - FOS_SPLASH_MARK_H) / 2;
    uint8_t colors[3][3];
    fos_lcd_splash_square_colors(FOS_LCD_SPLASH_CYCLE_MS / 3, colors);
    int touched_frame = 0, touched_background = 0, squares_wrong = 0, squares = 0;
    for (int my = 0; my < FOS_SPLASH_MARK_H; my++) {
        for (int mx = 0; mx < FOS_SPLASH_MARK_W; mx++) {
            uint16_t got = fb[(y0 + my) * PANEL + x0 + mx];
            int alpha = 0;
            int layer = layer_at(mx, my, &alpha);
            if (layer == 0 && got != 0x1234) touched_background++;
            if (layer == 1 && got != 0x1234) touched_frame++;
            if (layer >= 2 && alpha == 31) {
                squares++;
                if (got != rgb565(colors[layer - 2])) squares_wrong++;
            }
        }
    }
    CHECK(touched_background == 0, "%d background pixels drawn", touched_background);
    CHECK(touched_frame == 0, "%d frame pixels drawn", touched_frame);
    CHECK(squares > 1200 && squares_wrong == 0, "%d of %d square pixels wrong", squares_wrong, squares);
}

static void test_a_panel_smaller_than_the_mark_gets_nothing(void)
{
    uint16_t small[64 * 64];
    memset(small, 0, sizeof(small));
    fos_lcd_splash_draw(g_splash, small, 64, 64, 0, false);
    int drawn = 0;
    for (size_t i = 0; i < 64 * 64; i++) drawn += small[i] != 0;
    CHECK(drawn == 0, "%d pixels drawn on a 64x64 panel", drawn);
    fos_lcd_splash_draw(g_splash, NULL, PANEL, PANEL, 0, false); /* no buffer: nothing, no crash */
}

/* Pixels in rows [y0, y1) that are not black. */
static int ink_in_rows(const uint16_t *fb, int y0, int y1)
{
    int ink = 0;
    for (int y = y0; y < y1; y++) {
        for (int x = 0; x < PANEL; x++) ink += fb[y * PANEL + x] != 0;
    }
    return ink;
}

static void test_a_status_line_sits_under_the_mark(void)
{
    static uint16_t fb[PANEL * PANEL];
    memset(fb, 0, sizeof(fb));
    fos_lcd_splash_draw(g_splash, fb, PANEL, PANEL, 0, false);
    int mark_bottom = (PANEL - FOS_SPLASH_MARK_H) / 2 + FOS_SPLASH_MARK_H;
    int mark_ink = ink_in_rows(fb, 0, mark_bottom);
    CHECK(ink_in_rows(fb, mark_bottom, PANEL) == 0, "nothing under the mark before a status");

    fos_lcd_splash_draw_status(g_splash, fb, PANEL, PANEL, FOS_LCD_SPLASH_WIFI);
    int wifi = ink_in_rows(fb, mark_bottom, PANEL);
    CHECK(wifi > 300, "\"Connecting to Wi-Fi\" has ink: %d", wifi);
    CHECK(ink_in_rows(fb, 0, mark_bottom) == mark_ink, "the line leaves the mark alone");
    /* Centered: as much ink left of the middle as right of it, roughly. */
    int left = 0, right = 0;
    for (int y = mark_bottom; y < PANEL; y++) {
        for (int x = 0; x < PANEL; x++) {
            if (fb[y * PANEL + x] == 0) continue;
            if (x < PANEL / 2) left++; else right++;
        }
    }
    CHECK(left > wifi / 3 && right > wifi / 3, "centered: %d left, %d right", left, right);
    /* Gray at full coverage, never brighter than the mark's white. */
    int bright = 0;
    for (int y = mark_bottom; y < PANEL; y++) {
        for (int x = 0; x < PANEL; x++) bright += fb[y * PANEL + x] == 0xFFFF;
    }
    CHECK(bright == 0, "%d white pixels in a gray line", bright);

    /* A shorter line replaces it whole, and none clears it. */
    fos_lcd_splash_draw_status(g_splash, fb, PANEL, PANEL, FOS_LCD_SPLASH_STARTING);
    int starting = ink_in_rows(fb, mark_bottom, PANEL);
    CHECK(starting > 100 && starting < wifi, "\"Starting\" alone: %d (Wi-Fi line %d)", starting, wifi);
    fos_lcd_splash_draw_status(g_splash, fb, PANEL, PANEL, FOS_LCD_SPLASH_NO_STATUS);
    CHECK(ink_in_rows(fb, mark_bottom, PANEL) == 0, "no status clears the line");
    CHECK(ink_in_rows(fb, 0, mark_bottom) == mark_ink, "and leaves the mark");
    fos_lcd_splash_draw_status(g_splash, fb, PANEL, PANEL, (fos_lcd_splash_status_t)99); /* not a line: cleared, no crash */
    CHECK(ink_in_rows(fb, mark_bottom, PANEL) == 0, "an unknown status draws nothing");
    CHECK(FOS_SPLASH_TEXT_COUNT == FOS_LCD_SPLASH_STARTING, "a line for every status but the word");

    /* "Updating" is the firmware line's first word: exactly the ink of its
     * first FOS_SPLASH_TEXT_UPDATING_W columns, centered on its own width. */
    fos_lcd_splash_draw_status(g_splash, fb, PANEL, PANEL, FOS_LCD_SPLASH_UPDATE);
    int firmware_x0 = (PANEL - FOS_SPLASH_TEXT_W[FOS_SPLASH_TEXT_UPDATING_LINE]) / 2;
    int word_in_line = 0;
    for (int y = mark_bottom; y < PANEL; y++) {
        for (int x = firmware_x0; x < firmware_x0 + FOS_SPLASH_TEXT_UPDATING_W; x++) word_in_line += fb[y * PANEL + x] != 0;
    }
    int firmware = ink_in_rows(fb, mark_bottom, PANEL);
    fos_lcd_splash_draw_status(g_splash, fb, PANEL, PANEL, FOS_LCD_SPLASH_UPDATING);
    int word = ink_in_rows(fb, mark_bottom, PANEL);
    CHECK(word > 100 && word < firmware, "\"Updating\" alone: %d (firmware line %d)", word, firmware);
    CHECK(word == word_in_line, "the word is the line's first columns: %d vs %d", word, word_in_line);
    int word_x0 = (PANEL - FOS_SPLASH_TEXT_UPDATING_W) / 2;
    int outside = 0;
    for (int y = mark_bottom; y < PANEL; y++) {
        for (int x = 0; x < PANEL; x++) {
            if ((x < word_x0 || x >= word_x0 + FOS_SPLASH_TEXT_UPDATING_W) && fb[y * PANEL + x] != 0) outside++;
        }
    }
    CHECK(outside == 0, "%d pixels of the word outside its centered box", outside);
}

/* A rotated frame's mark and line: each pixel the unrotated one's, turned as
 * the packers turn a picture (embedded_main.nim panelCoords), on a square
 * panel and on a wide one. */
static void test_a_rotated_frame_turns_the_mark(void)
{
    static const int sizes[2][2] = {{480, 480}, {800, 480}};
    for (int s = 0; s < 2; s++) {
        int pw = sizes[s][0], ph = sizes[s][1];
        for (int rotation = 90; rotation < 360; rotation += 90) {
            int sw = rotation == 180 ? pw : ph, sh = rotation == 180 ? ph : pw;
            uint16_t *flat = calloc((size_t)sw * sh, sizeof(uint16_t));
            uint16_t *panel = calloc((size_t)pw * ph, sizeof(uint16_t));
            fos_lcd_splash_set_rotation(0);
            fos_lcd_splash_draw(g_splash, flat, sw, sh, 1234, false);
            fos_lcd_splash_draw_status(g_splash, flat, sw, sh, FOS_LCD_SPLASH_STARTING);
            fos_lcd_splash_set_rotation(rotation);
            fos_lcd_splash_draw(g_splash, panel, pw, ph, 1234, false);
            fos_lcd_splash_draw_status(g_splash, panel, pw, ph, FOS_LCD_SPLASH_STARTING);
            int wrong = 0;
            for (int y = 0; y < sh; y++) {
                for (int x = 0; x < sw; x++) {
                    int px = rotation == 90 ? sh - 1 - y : rotation == 180 ? sw - 1 - x : y;
                    int py = rotation == 90 ? x : rotation == 180 ? sh - 1 - y : sw - 1 - x;
                    if (panel[py * pw + px] != flat[y * sw + x]) wrong++;
                }
            }
            CHECK(wrong == 0, "%dx%d at %d: %d pixels not where the turn puts them", pw, ph, rotation, wrong);
            free(flat);
            free(panel);
        }
    }
    fos_lcd_splash_set_rotation(0);
}

int main(void)
{
    g_splash = fos_lcd_splash_open();
    CHECK(g_splash != NULL, "the stream inflates to the struct, all of it");
    if (!g_splash) return 1;
    test_every_row_is_the_marks_width();
    test_the_lines_runs_are_all_counted();
    test_no_room_draws_nothing();
    test_the_mark_is_centered_on_black();
    test_the_squares_climb_to_the_top_right();
    test_the_colors_walk_one_square_a_third();
    test_a_frame_redraws_the_squares_alone();
    test_a_panel_smaller_than_the_mark_gets_nothing();
    test_a_status_line_sits_under_the_mark();
    test_a_rotated_frame_turns_the_mark();
    fos_lcd_splash_close(g_splash);
    printf("%s: %d checks, %d failures\n", g_failures ? "FAILED" : "ok", g_checks, g_failures);
    return g_failures == 0 ? 0 : 1;
}
