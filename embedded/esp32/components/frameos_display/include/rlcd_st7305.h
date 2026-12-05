/*
 * The Waveshare ESP32-S3-RLCD-4.2's glass: a 4.2" 400x300 reflective LCD
 * (no backlight, black and white) behind a Sitronix ST7305, on the shared
 * EPD SPI module (write-only, D/C and reset, no busy line; the board's TE
 * pin, GPIO6, rides in the busy slot and is not read).
 *
 * Not a Waveshare e-paper: a hand-written entry in the runtime panel table
 * (generate_panel_table.py EXTRA_PANELS) with the same init/clear/display/
 * sleep shape. The controller scans its own RAM, so a picture shows as soon
 * as it is written (about 15 KB, 15 ms at the module's 8 MHz) and stays
 * while the board is powered. The init sequence and the RAM's layout are
 * Waveshare's (waveshareteam/ESP32-S3-RLCD-4.2, the examples' display_bsp.cpp,
 * Apache-2.0); untested here on the glass itself.
 */
#pragma once

#include <stdint.h>

#define FOS_RLCD_ST7305_WIDTH 400
#define FOS_RLCD_ST7305_HEIGHT 300

/* The controller out of reset and its panel set up, once a boot: the
 * display layer calls it before every picture, and a reset would blank the
 * glass each time. 0 when done. */
int fos_rlcd_st7305_init(void);
void fos_rlcd_st7305_clear(void);
/* buf: FOS_PIXEL_1BPP, row-major, MSB first, 50 bytes a row, 1 = white. */
void fos_rlcd_st7305_display(uint8_t *buf);
/* Keeps the picture: the display layer sleeps every panel after a refresh,
 * and an LCD's picture goes with its controller. */
void fos_rlcd_st7305_sleep(void);
