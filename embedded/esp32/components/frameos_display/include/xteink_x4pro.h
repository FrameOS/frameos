/*
 * The XTEINK X4 Pro's 4.26" 800x480 glass, whose controller depends on the
 * batch: a Solomon SSD1677 (Waveshare's EPD_4in26 drives it), an UltraChip
 * UC8179 or an UltraChip UC8279. The two UltraChip ones address the glass
 * as 800x600 (480 gates seen) and refresh from the panel's OTP waveforms:
 * GC for a full refresh from a white old plane, DU for a partial update
 * against the picture on the glass. Ported from FreeInk's Uc8179Driver.cpp
 * and Uc8279X4Driver.cpp (Free-Ink/freeink-sdk, the X4 Pro's stock firmware
 * read back).
 *
 * EPD_4in26_X4PRO is the panel that asks the glass which it is: before the
 * SPI bus starts, fos_display_init bit-bangs the controller's status (FLG,
 * 0x71) and revision (VER, 0x70) off its bidirectional data line, twice,
 * as FreeInk's XteinkDetect.cpp does, and runs the panel that answered
 * (EPD_4in26, EPD_4in26_UC8179 or EPD_4in26_UC8279). Nothing that answers
 * as an UltraChip part is the SSD1677. The verdict is kept through deep
 * sleep. Where it is wrong, `set panel` names the controller.
 */
#pragma once

#include <stdbool.h>
#include <stdint.h>

#define FOS_X4PRO_AUTO_PANEL "EPD_4in26_X4PRO"

typedef enum {
    FOS_X4PRO_SSD1677 = 0,
    FOS_X4PRO_UC8179 = 1,
    FOS_X4PRO_UC8279 = 2,
} fos_x4pro_controller_t;

/* The panel table's name for each controller. */
const char *fos_x4pro_panel_name(fos_x4pro_controller_t controller);

/* Pure (main/tests/test_fos_x4pro_detect.c). One probe pass answered as an
 * UltraChip controller: a status that is neither stuck (0x00 / 0xFF) nor
 * busy (bit 0 is BUSY_N, 1 when idle), and a revision that is not one level
 * read five times (a floating line). */
bool fos_x4pro_pass_matches(const uint8_t ver[5], uint8_t flg);
/* The revision is a stock one: 00 00 and a known UC8179 / UC8279 id. */
bool fos_x4pro_stock_id(const uint8_t ver[5]);
/* How long the second pass holds reset low, in ms: 50 once the first
 * answered (the stock reset), 1 otherwise (FreeInk's). */
int fos_x4pro_second_reset_ms(const uint8_t ver1[5], uint8_t flg1);
/* The controller two passes say. Confirmed when both answered with the same
 * revision, or when they agree on a stock id; anything else is the SSD1677.
 * A confirmed part with an unknown id is a UC8179 (FreeInk's default). */
fos_x4pro_controller_t fos_x4pro_verdict(const uint8_t ver1[5], uint8_t flg1, const uint8_t ver2[5],
                                         uint8_t flg2);

#ifdef ESP_PLATFORM
/* Probe the glass on these pins (before the SPI bus owns them) and say
 * which controller it has; the pins are let go after. A wake from deep
 * sleep answers what the boot before found. */
fos_x4pro_controller_t fos_x4pro_detect(int sck, int mosi, int cs, int dc, int rst, int busy);

/* The table's slots for the UltraChip panels. */
int fos_x4pro_uc8179_init(void);
int fos_x4pro_uc8279_init(void);
void fos_x4pro_uc_clear(void);
void fos_x4pro_uc_display(uint8_t *image);
void fos_x4pro_uc_sleep(void);
/* Their partial waveform (PARTIAL_PANELS). */
void fos_x4pro_uc8179_partial_init(void);
void fos_x4pro_uc8279_partial_init(void);
void fos_x4pro_uc_partial_show(uint8_t *image, uint8_t *previous);
void fos_x4pro_uc_rest(void);
/* The SSD1677 batches, as the auto panel's own slots (an auto panel that
 * was never resolved, which fos_display_init does not leave). */
int fos_x4pro_ssd1677_init(void);
#endif
