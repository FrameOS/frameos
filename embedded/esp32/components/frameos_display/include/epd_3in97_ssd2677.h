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

/* ---- The pulse waveform (experimental: docs/epaper-waveforms.md "Pulse") --
 *
 * SolarOS's (nilseuropa/solar_os, after FreeInk's SDK): a waveform in the
 * controller's RAM (0x20) that drives a pixel only part of the way, 4 frames
 * at 85 Hz, about 60 ms. A pixel whose target turns gets a dozen such pulses
 * towards it, one per pulse the glass runs; a new picture retargets between
 * pulses, so a moving thing shows at the pulse rate and settles behind. A
 * pulse sends only the rectangle where pulses are left (0x83), each pixel
 * there as 01 (towards white), 10 (towards black) or held. */
#define FOS_SSD2677_PULSE_LUT_BYTES 535
#define FOS_SSD2677_PULSE_FRAMES 4
/* Pulses a change gets (SolarOS gives 8: they ghosted on the owner's Sticky,
 * 12 did not, 2026-12-05), and a pixel's first change after a full refresh,
 * whose factory waveform drove it further than pulses go. */
#define FOS_SSD2677_PULSE_DRIVES 12
#define FOS_SSD2677_PULSE_FIRST 24
#define FOS_SSD2677_PULSE_PLANES 5
#define FOS_SSD2677_PULSE_MAX_DRIVES ((1u << FOS_SSD2677_PULSE_PLANES) - 1u)
#define FOS_SSD2677_PULSE_MAX_FRAMES 32

/* The 535 bytes for 0x20, a pulse of `frames` (1 to 32) frames. */
bool fos_ssd2677_pulse_lut(uint8_t *out, unsigned frames);

/* Where each pixel is driven to and how many pulses it has left, in five bit
 * planes of the frame's layout (a byte is eight pixels, the leftmost in the
 * high bit). The box (byte columns x0..x1, rows y0..y1, ends excluded) holds
 * every pixel with pulses left; empty when y0 >= y1. `deep`, if any: the
 * pixels that have not changed since the last full refresh. */
typedef struct {
    uint8_t *target;
    uint8_t *left[FOS_SSD2677_PULSE_PLANES];
    uint8_t *deep;
    size_t row_bytes, rows;
    size_t x0, x1, y0, y1;
} fos_ssd2677_pulses_t;

/* The glass shows `glass`, and nothing is owed. */
void fos_ssd2677_pulses_reset(fos_ssd2677_pulses_t *p, const uint8_t *glass);
/* A new picture: each pixel whose target turns gets pulses towards it,
 * `white` turned white (a 1 in the picture), `black` turned black, `first`
 * either way if it was deep; each at most FOS_SSD2677_PULSE_MAX_DRIVES. True
 * when any target turned. */
bool fos_ssd2677_pulses_retarget(fos_ssd2677_pulses_t *p, const uint8_t *image, unsigned white, unsigned black,
                                 unsigned first);
/* A pulse ran to its end: every pixel that had pulses left has one fewer.
 * True when one of them has none left now: only then, or at a retarget, does
 * the next pulse's stream differ from the last one's, so the controller can
 * run it again from its own RAM (SolarOS: the mask is sent when it changed). */
bool fos_ssd2677_pulses_advance(fos_ssd2677_pulses_t *p);
bool fos_ssd2677_pulses_owed(const fos_ssd2677_pulses_t *p);
/* Pulses left for the pixel at (x, y). For the tests. */
unsigned fos_ssd2677_pulses_left(const fos_ssd2677_pulses_t *p, size_t x, size_t y);
/* The next pulse's stream for row `y`, byte columns x0..x1 (end excluded):
 * 2 * (x1 - x0) bytes. */
void fos_ssd2677_pulses_row(const fos_ssd2677_pulses_t *p, size_t y, size_t x0, size_t x1, uint8_t *out);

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

/* The pulse waveform, where the frame picked it (EPD_Waveform(), read at
 * the partial init): whether partial updates pulse, whether pulses are owed
 * (the glass has not reached the last picture), and the next one, with the
 * bus held, started and not waited for unless one runs still. */
bool fos_ssd2677_pulsing(void);
/* The controller did not take a pulse or did not end it (asked once: it is
 * forgotten here). That pulse was not counted and none follows: the glass is
 * between two pictures until the panel's own full refresh, after which
 * pulses go on, unless it was the third in a row: then partial updates are
 * the panel's own until the frame starts again. */
bool fos_ssd2677_pulse_failed(void);
/* The pulse profile: pulses a change gets towards white, towards black and
 * as a pixel's first after a full refresh (each 1 to
 * FOS_SSD2677_PULSE_MAX_DRIVES), and frames a pulse (1 to
 * FOS_SSD2677_PULSE_MAX_FRAMES: the waveform is loaded again at the next
 * update). The frame's waveform options at the display's init
 * (`pulse_white`, `pulse_black`, `pulse_first`, `pulse_frames`,
 * docs/epaper-waveforms.md "Options"); the console's `pulse` writes it for
 * the bench, until the next boot. */
enum { FOS_PULSE_WHITE, FOS_PULSE_BLACK, FOS_PULSE_FIRST, FOS_PULSE_FRAMES };
extern volatile uint8_t fos_ssd2677_pulse_profile[4];
/* The profile from EPD_WaveformOption, after EPD_SetWaveformOptions. */
void fos_ssd2677_pulse_profile_from_options(void);
bool fos_ssd2677_pulses_due(void);
void fos_ssd2677_pulse_step(void);
/* Every pulse owed, waited for: before the panel is put away. */
void fos_ssd2677_pulse_drain(void);
#endif
