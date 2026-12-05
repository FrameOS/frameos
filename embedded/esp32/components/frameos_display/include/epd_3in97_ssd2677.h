/*
 * The reTerminal Sticky's 3.97" 800x480 glass with a Solomon SSD2677, the
 * controller Seeed moved the Sticky to in November 2026 (PCN20261111-001;
 * the boards before it have an SSD1677, which EPD_3in97 drives). The SSD2677
 * takes UltraChip-style commands: one stream of two bits a pixel (DTM1,
 * 0x10) carries a full refresh's picture (00 black, 11 white) or a partial
 * update's old and new pixel (old in the high bit), and it refreshes on its
 * OTP waveforms, picked by a temperature forced into it (0xE6). A partial
 * update runs its waveform at a fixed 85 Hz (0x30), a full refresh at the
 * factory's rate. BUSY is low while it works. Its command sequences are Seeed's for this panel, as the
 * Sticky's stock firmware, limengdu/reTerminal_Sticky_Bunny
 * (components/seeed_epaper/driver/ssd2677.c) and ESPHome's epaper_spi
 * SSD2677 model send them.
 *
 * EPD_3in97 asks the glass which it has: before the SPI bus starts,
 * fos_display_init powers the panel, resets it and reads its revision
 * (0x70) off the bidirectional data line; 0x07 is the SSD2677. A register
 * that says nothing (a silent line reads ff, the read pulls it up) leaves it
 * to the level BUSY rests at after the reset, as ESPHome's and SolarOS's
 * Sticky drivers tell them apart: high is the SSD2677, low or a line nobody
 * drives stays EPD_3in97. The verdict is kept through deep sleep. Where it
 * is wrong, `set panel EPD_3in97_SSD2677` (or `EPD_3in97`) names the
 * controller.
 */
#pragma once

#include <stdbool.h>
#include <stddef.h>
#include <stdint.h>

#define FOS_SSD2677_PANEL "EPD_3in97_SSD2677"
#define FOS_SSD2677_ID 0x07

/* Pure (main/tests/test_fos_ssd2677.c). */
/* What the revision register answered is the SSD2677. */
bool fos_ssd2677_answered(const uint8_t *rev, int len);
/* The probe's verdict: the SSD2677 if the revision register answered so,
 * else if BUSY rests high after the reset (`busy_idle`: 1 high, 0 low, -1
 * not driven or not steady). */
bool fos_ssd2677_verdict(const uint8_t *rev, int len, int busy_idle);
/* The OTP waveform for a refresh at `celsius`: Seeed's steps for this
 * panel, a full refresh's or a partial update's. */
uint8_t fos_ssd2677_waveform(int celsius, bool partial);
/* The frame rate the waveform runs at (0x30): a partial update's fixed
 * 85 Hz, a full refresh's factory rate. */
uint8_t fos_ssd2677_frame_rate(bool partial);
/* One row of the two-bit stream from `bytes` bytes of the frame (1 bit a
 * pixel, 1 white, the leftmost pixel in the high bit) into 2 * `bytes`:
 * each pixel's `before` bit over its `now` bit, or `now` twice when
 * `before` is NULL (a full refresh). */
void fos_ssd2677_pack_row(const uint8_t *now, const uint8_t *before, uint8_t *out, size_t bytes);

#ifdef ESP_PLATFORM
/* Power the panel (`pwr`, the Sticky's EP_PWR_EN), reset it and ask on
 * these pins (before the SPI bus owns them) whether it is an SSD2677; the
 * pins are let go after, the power left on. A wake from deep sleep answers
 * what the boot before found. */
bool fos_ssd2677_detect(int sck, int mosi, int cs, int dc, int rst, int busy, int pwr);
/* The waveform is chosen by the board's temperature (its SHT40), 25 C
 * without one. */
void fos_ssd2677_set_temperature_source(bool (*read_celsius)(int *celsius));

/* The panel table's slots (generate_panel_table.py). */
int fos_ssd2677_init(void);
void fos_ssd2677_clear(void);
void fos_ssd2677_display(uint8_t *image);
void fos_ssd2677_sleep(void);
/* Its partial waveform (PARTIAL_PANELS). */
void fos_ssd2677_partial_init(void);
void fos_ssd2677_partial_show(uint8_t *image, uint8_t *previous);
void fos_ssd2677_rest(void);
#endif
