/*
 * Experimental e-paper waveforms (docs/epaper-waveforms.md): what a panel
 * driver runs in place of its panel's own waveform when the frame picks one.
 * Shared by the Raspberry Pi and the ESP32 builds of the Waveshare drivers;
 * pure C over plain buffers, no bus access (the drivers do that), so the host
 * test (frameos/src/drivers/waveshare/tests/test_epd_waveform.c) runs it.
 *
 * Fastwave: SSD1681 / SSD1677 / SSD1683 waveform tables after the Fastwave
 * e-ink driver by Bootdsc, https://github.com/bootdsc/Fastwave-Eink-Driver
 * (Apache License 2.0). Spectra 6: the fast full refresh ("fast73", F1e) and
 * the checks of "E-paper LUT research" by Jonas Niesner,
 * https://github.com/jonasniesner/epaper-lut-research (code MIT, tables
 * CC BY-SA 4.0). See EPD_Waveform.c for what was taken and what changed.
 */
#ifndef EPD_WAVEFORM_H
#define EPD_WAVEFORM_H

#include <stddef.h>
#include <stdint.h>

#include "EPD_Waveform_gen.h"

/* The frame's choice, an EPD_WAVEFORM_* code; set before the driver's init.
 * Its options are the waveform's own again. */
void EPD_SetWaveform(int code);
int EPD_Waveform(void);

/* The frame's options for the waveform picked (docs/epaper-waveforms.md
 * "Options"): `name=value` pairs a space, a line, a comma or a semicolon apart, after
 * EPD_SetWaveform. What is not named keeps the waveform's own value, a name
 * nobody knows is passed over, and a value outside its option's bounds is
 * brought in. NULL or "" is the waveform's own. */
void EPD_SetWaveformOptions(const char *text);
/* An option's value now: EPD_WAVEFORM_OPT_* (0 for one out of range). */
int EPD_WaveformOption(int option);

/* Whether this refresh may run `code`'s waveform: the frame picked it and no
 * stock refresh is due. A stock refresh is due first after power-on and
 * after `stock_every` - 1 refreshes on the waveform (it clears the ghosts
 * they leave); with a `stock_quiet_ms` it is the host's to run in a quiet
 * moment (EPD_Waveform_StockOwed), and is due here only `stock_late`
 * refreshes later. The driver says what it ran with EPD_Waveform_Note. */
int EPD_Waveform_Take(int code);
/* After a refresh: 1 when it ran the experimental waveform, 0 when stock. */
void EPD_Waveform_Note(int custom);
/* Refreshes since the last stock one (-1: none yet). For logs and tests. */
int EPD_Waveform_SinceStock(void);
/* A stock refresh is owed and waits for a quiet: the quiet, in ms (0: none
 * is owed). Once the panel has had nothing new to draw for that long, the
 * host calls EPD_Waveform_StockNow and draws the picture on the glass again,
 * whole. */
int EPD_Waveform_StockOwed(void);
/* The next refresh is stock, whatever the count. */
void EPD_Waveform_StockNow(void);

/* ---- Fastwave (Bootdsc) -------------------------------------------------- */

#define EPD_FASTWAVE_SSD1681_BYTES 153 /* register 0x32, 1.54" V2 */
#define EPD_FASTWAVE_SSD1677_BYTES 105 /* register 0x32, 4.26" */
#define EPD_FASTWAVE_SSD1683_BYTES 227 /* registers 0x32 / 0xB2, 5.79" */

/* The rails each table runs at: Fastwave's, the controllers' power-on values
 * (VSH1 +15 V, VSH2 +5 V, VSL -15 V) with VCOM at -0.2 V, which cured the
 * whole-panel darkening a short waveform causes. */
#define EPD_FASTWAVE_VSH1 0x41
#define EPD_FASTWAVE_VSH2 0xA8
#define EPD_FASTWAVE_VSL 0x32
#define EPD_FASTWAVE_VCOM_SSD1681 0x08
#define EPD_FASTWAVE_VCOM_SSD1683 0x08
#define EPD_FASTWAVE_VCOM_SSD1677 0x30
#define EPD_FASTWAVE_VGH_SSD1677 0x17
#define EPD_FASTWAVE_EOPT_SSD1681 0x07

/* One update's table: only the two classes of pixel that change are driven
 * (white to black, black to white); the unchanged ones get no field at all. */
void EPD_Fastwave_SSD1681(uint8_t *out153);
void EPD_Fastwave_SSD1677(uint8_t *out105);
void EPD_Fastwave_SSD1683(uint8_t *out227);
/* Frames each table runs (busy = frames x the frame period). */
unsigned EPD_Fastwave_Frames_SSD1681(const uint8_t *lut153);
unsigned EPD_Fastwave_Frames_SSD1677(const uint8_t *lut105);
unsigned EPD_Fastwave_Frames_SSD1683(const uint8_t *lut227);

/* ---- Spectra 6 fast full refresh (Jonas Niesner) ------------------------- */

#define EPD_S6_TABLE_BYTES 800

enum {
    EPD_S6_OK = 0,
    EPD_S6_NO_TABLE,       /* nothing read, or no table where one should start */
    EPD_S6_STRUCTURE,      /* rows unlike the 7.3" sets the recipe was made from */
    EPD_S6_LUTC_SHORT,     /* the shared timeline ends before a slot does */
    EPD_S6_TOO_LONG,       /* a block over 20000 frames: a misread table */
    EPD_S6_CHARGE,         /* a slot's net charge over one strong-rail frame */
    EPD_S6_BORDER,         /* the border's slot would not be driven */
    EPD_S6_HANG,           /* eight zero bytes in a row: the controller hangs */
    EPD_S6_VCOM_SWING,     /* the shared timeline swings VCOM */
    EPD_S6_NOT_FASTER,     /* nothing to gain over the panel's own */
    EPD_S6_BAD_RAILS,      /* a rail or VCOM code outside what a set can hold */
};

const char *EPD_S6_Problem(int problem);

typedef struct {
    uint8_t pwr[6];         /* PWR (0x01) data: 3F 00 and the set's weak-rail codes */
    uint8_t vcom;           /* VDCS (0x82): the set's own VCOM code */
    unsigned stock_frames;  /* the refresh's length in frames, stock and fast */
    unsigned fast_frames;
    double worst_charge;    /* the largest |net charge| of a driven slot, in S-frames */
} EPD_S6_Info;

/* The fast full refresh from what the panel answered to a read of its live
 * table (register 0xA1 on the 7.3"): `raw` holds `len` bytes, the table at
 * byte 0 or after one byte of turnaround. On EPD_S6_OK `table` holds the
 * 800 bytes for register 0x20 and `info` what goes with them; anything else
 * leaves the refresh to the panel's own waveform. */
int EPD_S6_FastFromLive(const uint8_t *raw, size_t len, uint8_t *table, EPD_S6_Info *info);

/* The recipe and the checks on their own, for the tests. */
int EPD_S6_Fast73(const uint8_t *stock, uint8_t *out, int row0_drop);
int EPD_S6_Check(const uint8_t *table, const uint8_t pwr[6], uint8_t cdi, double *worst_charge);
unsigned EPD_S6_RefreshFrames(const uint8_t *table);

#endif
