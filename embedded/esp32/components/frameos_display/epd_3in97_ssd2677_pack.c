/* The SSD2677's verdict, waveforms and pixel stream, and the pulse
 * waveform's table and pulse counts (epd_3in97_ssd2677.h). Pure: the host
 * tests build it as it is. */
#include "epd_3in97_ssd2677.h"

#include <string.h>

bool fos_ssd2677_answered(const uint8_t *rev, int len)
{
    return len > 0 && rev[0] == FOS_SSD2677_ID;
}

bool fos_ssd2677_verdict(const uint8_t *rev, int len, int busy_idle)
{
    /* The register's answer is the stronger witness: noise does not read
     * 07. Without it the line BUSY rests at decides, as ESPHome's and
     * SolarOS's Sticky drivers do: the SSD2677 holds it high when idle (its
     * busy is low), the SSD1677 low. A line nobody drives decides nothing. */
    if (fos_ssd2677_answered(rev, len)) return true;
    return busy_idle == 1;
}

uint8_t fos_ssd2677_waveform(int celsius, bool partial)
{
    /* Seeed's sample code for this panel ("3D97 V2"): EPD_Slow_Display_1BIT
     * and dis_partial_img. */
    static const uint8_t full[4] = {0xE8, 0xEB, 0xEE, 0xF1};
    static const uint8_t quick[4] = {0x08, 0x0F, 0x19, 0x23};
    int step = celsius <= 10 ? 0 : celsius <= 20 ? 1 : celsius <= 30 ? 2 : 3;
    return partial ? quick[step] : full[step];
}

uint8_t fos_ssd2677_frame_rate(bool partial)
{
    /* The datasheet (rev 1.0, p. 20): 1 to 5 are a fixed 25, 50, 65, 75 and
     * 85 Hz, 8 the factory's own rate. SolarOS (nilseuropa/solar_os) runs its
     * fast partials at 85 Hz on the factory waveform and leaves full
     * refreshes alone; on a Sticky a partial took 364 ms instead of 413. */
    return partial ? 0x05 : 0x08;
}

/* Each bit of `b` on the even bit of its pair: bit 7 to bit 14, bit 0 to
 * bit 0. */
static uint16_t spread(uint8_t b)
{
    uint16_t x = b;
    x = (uint16_t)((x | (x << 4)) & 0x0F0F);
    x = (uint16_t)((x | (x << 2)) & 0x3333);
    x = (uint16_t)((x | (x << 1)) & 0x5555);
    return x;
}

void fos_ssd2677_pack_row(const uint8_t *now, const uint8_t *before, uint8_t *out, size_t bytes)
{
    for (size_t i = 0; i < bytes; i++) {
        uint16_t pairs = (uint16_t)((spread(before ? before[i] : now[i]) << 1) | spread(now[i]));
        out[2 * i] = (uint8_t)(pairs >> 8);
        out[2 * i + 1] = (uint8_t)pairs;
    }
}

/* ---- The pulse waveform (docs/epaper-waveforms.md "Pulse") ---------------
 *
 * Ported from SolarOS by nilseuropa, https://github.com/nilseuropa/solar_os
 * (Copyright 2026 nilseuropa, Apache License 2.0: its LICENSE and FrameOS's
 * NOTICE are in docs/licenses/solar_os/), src/drivers/epd_ssd2677_waveform.c
 * and the pixel budget of src/drivers/epd_pixel_budget.h and
 * doc/developer/epd-pixel-budget.md, at commit 1276700. SolarOS took the
 * waveform's transport (its header bytes and drive selectors) from FreeInk's
 * SDK, https://github.com/Free-Ink/freeink-sdk (Copyright (c) 2026 FreeInk,
 * MIT License: docs/licenses/freeink/), at commit f1e1d2b,
 * libs/display/FreeInkDisplay/src/lut/Ssd2677Luts.h.
 * What FrameOS changed: the budget is five bit planes over FrameOS's frame
 * (1 bit a pixel, the top row first), eight pixels a byte per operation,
 * instead of SolarOS's tiles; a pixel's first change after a full refresh
 * has a budget of its own; no inversion. */

/* The table's frame count: the counter's bits 0..5 at transport bits 4, 7,
 * 6, 1, 0 and 3, inverted (SolarOS calibrated it against BUSY). */
static uint8_t pulse_count(unsigned value)
{
    static const uint8_t bits[] = {4, 7, 6, 1, 0, 3};
    uint8_t encoded = 0xFF;
    for (unsigned i = 0; i < 6; i++) {
        if (value & (1u << i)) encoded ^= (uint8_t)(1u << bits[i]);
    }
    return encoded;
}

bool fos_ssd2677_pulse_lut(uint8_t *out, unsigned frames)
{
    if (!out || frames < 1 || frames > FOS_SSD2677_PULSE_MAX_FRAMES) return false;
    memset(out, 0xFF, FOS_SSD2677_PULSE_LUT_BYTES);
    static const uint8_t header[] = {0x00, 0x78, 0x78, 0x78, 0x78, 0x2C, 0x08};
    memcpy(out, header, sizeof(header));
    /* Six tables of eight 11-byte groups: VCOM, the codes 00, 01, 10 and 11,
     * and the power mode. Only each table's first group runs. */
    for (unsigned group = 0; group < 8; group++) out[7u + group * 11u + 1u] = 0x7F;
    for (unsigned table = 0; table < 6; table++) {
        uint8_t *group = out + 7u + table * 88u;
        group[0] = pulse_count(frames);
        /* 00 and 11 follow VCOM, which holds them; 01 drives white, 10 black. */
        if (table == 0 || table == 1 || table == 4) group[1] = 0x7F;
        if (table == 2 || table == 3) group[1] = group[2] = table == 2 ? 0xD5 : 0xBA;
        group[9] = group[10] = 0xEF;
    }
    return true;
}

void fos_ssd2677_pulses_reset(fos_ssd2677_pulses_t *p, const uint8_t *glass)
{
    size_t n = p->row_bytes * p->rows;
    memcpy(p->target, glass, n);
    for (int b = 0; b < FOS_SSD2677_PULSE_PLANES; b++) memset(p->left[b], 0, n);
    p->x0 = p->x1 = p->y0 = p->y1 = 0;
}

bool fos_ssd2677_pulses_owed(const fos_ssd2677_pulses_t *p)
{
    return p->y0 < p->y1;
}

/* The box of what has pulses left takes in byte column x of row y. */
static void grow(fos_ssd2677_pulses_t *p, size_t x, size_t y)
{
    if (p->y0 >= p->y1) {
        p->x0 = x;
        p->x1 = x + 1;
        p->y0 = y;
        p->y1 = y + 1;
        return;
    }
    if (x < p->x0) p->x0 = x;
    if (x + 1 > p->x1) p->x1 = x + 1;
    if (y < p->y0) p->y0 = y;
    if (y + 1 > p->y1) p->y1 = y + 1;
}

static uint8_t pending(const fos_ssd2677_pulses_t *p, size_t i)
{
    uint8_t any = 0;
    for (int b = 0; b < FOS_SSD2677_PULSE_PLANES; b++) any |= p->left[b][i];
    return any;
}

bool fos_ssd2677_pulses_retarget(fos_ssd2677_pulses_t *p, const uint8_t *image, unsigned white, unsigned black,
                                 unsigned first)
{
    if (white > FOS_SSD2677_PULSE_MAX_DRIVES) white = FOS_SSD2677_PULSE_MAX_DRIVES;
    if (black > FOS_SSD2677_PULSE_MAX_DRIVES) black = FOS_SSD2677_PULSE_MAX_DRIVES;
    if (first > FOS_SSD2677_PULSE_MAX_DRIVES) first = FOS_SSD2677_PULSE_MAX_DRIVES;
    bool turned_any = false;
    for (size_t y = 0; y < p->rows; y++) {
        size_t row = y * p->row_bytes;
        for (size_t x = 0; x < p->row_bytes; x++) {
            size_t i = row + x;
            /* A pixel whose target turns gets a whole budget towards it (the
             * white one, the black one, or the first after a full refresh);
             * one whose target stays keeps what it had left. */
            uint8_t turned = (uint8_t)(image[i] ^ p->target[i]);
            if (!turned) continue;
            p->target[i] = image[i];
            uint8_t deep = p->deep ? (uint8_t)(p->deep[i] & turned) : 0;
            if (deep) p->deep[i] = (uint8_t)(p->deep[i] & (uint8_t)~deep);
            uint8_t usual = (uint8_t)(turned & (uint8_t)~deep);
            uint8_t to_white = (uint8_t)(usual & image[i]), to_black = (uint8_t)(usual & (uint8_t)~image[i]);
            for (int b = 0; b < FOS_SSD2677_PULSE_PLANES; b++) {
                uint8_t keep = (uint8_t)(p->left[b][i] & (uint8_t)~turned);
                uint8_t fresh = (uint8_t)((((white >> b) & 1u) ? to_white : 0) | (((black >> b) & 1u) ? to_black : 0) |
                                          (((first >> b) & 1u) ? deep : 0));
                p->left[b][i] = (uint8_t)(keep | fresh);
            }
            if (pending(p, i)) grow(p, x, y);
            turned_any = true;
        }
    }
    return turned_any;
}

bool fos_ssd2677_pulses_advance(fos_ssd2677_pulses_t *p)
{
    if (p->y0 >= p->y1) return false;
    size_t x0 = p->x0, x1 = p->x1, y0 = p->y0, y1 = p->y1;
    uint8_t finished = 0;
    p->x0 = p->x1 = p->y0 = p->y1 = 0;
    for (size_t y = y0; y < y1; y++) {
        size_t row = y * p->row_bytes;
        for (size_t x = x0; x < x1; x++) {
            size_t i = row + x;
            /* One less for every pixel with any left: a subtraction over the
             * planes, the borrow running up from the lowest. */
            uint8_t had = pending(p, i), borrow = had;
            for (int b = 0; b < FOS_SSD2677_PULSE_PLANES && borrow; b++) {
                uint8_t bit = p->left[b][i];
                p->left[b][i] = (uint8_t)(bit ^ borrow);
                borrow = (uint8_t)(borrow & (uint8_t)~bit);
            }
            uint8_t has = pending(p, i);
            if (has) grow(p, x, y);
            finished |= (uint8_t)(had & (uint8_t)~has);
        }
    }
    return finished != 0;
}

unsigned fos_ssd2677_pulses_left(const fos_ssd2677_pulses_t *p, size_t x, size_t y)
{
    size_t i = y * p->row_bytes + x / 8;
    uint8_t bit = (uint8_t)(0x80u >> (x % 8));
    unsigned n = 0;
    for (int b = 0; b < FOS_SSD2677_PULSE_PLANES; b++) {
        if (p->left[b][i] & bit) n |= 1u << b;
    }
    return n;
}

void fos_ssd2677_pulses_row(const fos_ssd2677_pulses_t *p, size_t y, size_t x0, size_t x1, uint8_t *out)
{
    size_t row = y * p->row_bytes;
    for (size_t x = x0; x < x1; x++) {
        /* A pixel with pulses left goes as a change from the other color to
         * its target (01 to white, 10 to black); any other as its target
         * twice, which holds it. */
        uint8_t now = p->target[row + x];
        uint8_t before = (uint8_t)(now ^ pending(p, row + x));
        fos_ssd2677_pack_row(&now, &before, out + 2 * (x - x0), 1);
    }
}
