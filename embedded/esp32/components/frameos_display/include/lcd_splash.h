/*
 * The FrameOS mark on an RGB LCD while the frame boots, in place of a white
 * panel: drawn centered on black when the panel comes up, its three squares
 * then walking the brand colors one square along per third of a cycle, as
 * the Linux boot screen's do (status_screen.nim markSquareColorsAt), until
 * the first picture replaces it, with a line under it saying what the boot
 * is waiting for when that takes a while. Pure: it draws into a buffer, and
 * lcd_st7701s_rgb.c says which and when; main/tests/test_fos_lcd_splash.c
 * runs it on a laptop. The mark and the lines are deflated in the image: who
 * draws opens the splash first (it inflates into PSRAM) and closes it after.
 */
#pragma once

#include <stdbool.h>
#include <stdint.h>

/* What the frame is waiting for, the line under the mark (lcd_splash_runs.h,
 * in this order): what the boot waits for, and the one word the mark shows
 * after the boot, while a scene store writes flash (lcd_st7701s_rgb.c
 * fos_lcd_st7701s_updating_begin). That word is the first of the firmware
 * line, drawn clipped to its width (FOS_SPLASH_TEXT_UPDATING_W): no runs of
 * its own, since every byte of this image is paid for on every frame. */
typedef enum {
    FOS_LCD_SPLASH_NO_STATUS = 0,
    FOS_LCD_SPLASH_WIFI,     /* "Connecting to Wi-Fi" */
    FOS_LCD_SPLASH_UPDATE,   /* "Updating firmware" */
    FOS_LCD_SPLASH_STARTING, /* "Starting" */
    FOS_LCD_SPLASH_UPDATING, /* "Updating" */
} fos_lcd_splash_status_t;

/* One trip of the colors through the three squares, back to the logo. */
#define FOS_LCD_SPLASH_CYCLE_MS 3000u
/* How often the squares are drawn again: 20 frames a second. */
#define FOS_LCD_SPLASH_FRAME_MS 50u
/* A status shows once it has lasted this long, so a quick boot shows the
 * mark alone; a line already showing is replaced at once. */
#define FOS_LCD_SPLASH_STATUS_DELAY_MS 1000u

/* The squares' colors `t_ms` into the animation, bottom-left to top-right,
 * as 8-bit RGB: the brand colors at 0 and at every whole cycle. */
void fos_lcd_splash_square_colors(uint32_t t_ms, uint8_t colors[3][3]);

/* The mark and the lines as they are drawn, inflated into 6.3 KB of PSRAM:
 * opened by what is about to draw them and closed when that is done. NULL
 * where there was no room, and then every draw is of nothing. */
typedef struct fos_lcd_splash fos_lcd_splash_t;
fos_lcd_splash_t *fos_lcd_splash_open(void);
void fos_lcd_splash_close(fos_lcd_splash_t *splash);

/* Draws the mark centered on `fb`, a `width` x `height` frame of
 * little-endian RGB565 words, over black: the frame and the squares, or
 * with `squares_only` the squares alone (a frame of the animation, every
 * other pixel left as it is). A panel smaller than the mark gets nothing. */
/* The frame's rotation (0/90/180/270), before the first draw: the mark and
 * its line are drawn the way up the frame's pictures are. */
void fos_lcd_splash_set_rotation(int degrees);
void fos_lcd_splash_draw(const fos_lcd_splash_t *splash, uint16_t *fb, int width, int height, uint32_t t_ms,
                         bool squares_only);

/* Draws `status`'s line (FOS_LCD_SPLASH_UPDATING: the firmware line's first
 * word) centered under the mark, in gray on black, over whatever line was
 * there; FOS_LCD_SPLASH_NO_STATUS clears it. Nothing on a panel too small
 * for the mark and the line. */
void fos_lcd_splash_draw_status(const fos_lcd_splash_t *splash, uint16_t *fb, int width, int height,
                                fos_lcd_splash_status_t status);
