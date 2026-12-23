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

uint8_t fos_ssd2677_count(unsigned value)
{
    /* Weights 1, 2, 4 ... 128 at these bits of the byte, cleared: SolarOS
     * calibrated the low six against BUSY, dmellok's grey partial demo the
     * whole byte. */
    static const uint8_t bits[] = {4, 7, 6, 1, 0, 3, 2, 5};
    uint8_t encoded = 0xFF;
    if (value > 255) value = 255;
    for (unsigned i = 0; i < 8; i++) {
        if (value & (1u << i)) encoded ^= (uint8_t)(1u << bits[i]);
    }
    return encoded;
}

bool fos_ssd2677_pulse_lut(uint8_t *out, unsigned frames, unsigned rest)
{
    if (!out || frames < 1 || frames > FOS_SSD2677_PULSE_MAX_FRAMES || rest > FOS_SSD2677_PULSE_MAX_REST) return false;
    memset(out, 0xFF, FOS_SSD2677_PULSE_LUT_BYTES);
    static const uint8_t header[] = {0x00, 0x78, 0x78, 0x78, 0x78, 0x2C, 0x08};
    memcpy(out, header, sizeof(header));
    /* Six tables of eight 11-byte groups: VCOM, the codes 00, 01, 10 and 11,
     * and the power mode. Only each table's first group runs: its repeat
     * count, the levels of its two halves (three phases each), the frames
     * of each phase and the halves' repeats. */
    for (unsigned group = 0; group < 8; group++) out[7u + group * 11u + 1u] = 0x7F;
    for (unsigned table = 0; table < 6; table++) {
        uint8_t *group = out + 7u + table * 88u;
        /* 00 and 11 follow VCOM, which holds them; 01 drives white, 10 black. */
        if (table == 0 || table == 1 || table == 4) group[1] = 0x7F;
        if (table == 2 || table == 3) group[1] = group[2] = table == 2 ? 0xD5 : 0xBA;
        if (rest == 0) {
            /* FreeInk's: the second half's last phase, one frame, the group
             * `frames` times: a pulse drives to its last frame. */
            group[0] = fos_ssd2677_count(frames);
            group[9] = group[10] = fos_ssd2677_count(1);
            continue;
        }
        /* The group once: its second phase drives `frames`, its last rests
         * `rest` with nothing driven (the levels' bits for it set: 0x02 is
         * the third phase's white, 0x40 its black). dmellok found on the
         * SSD1677 that a level driven in a table's last frame goes on being
         * driven while the voltages stay up, and pulses keep them up. */
        group[0] = fos_ssd2677_count(1);
        group[8] = fos_ssd2677_count(frames);
        group[9] = fos_ssd2677_count(rest);
        group[10] = fos_ssd2677_count(1);
        if (table == 2) group[2] |= 0x02;
        if (table == 3) group[2] |= 0x40;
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

/* ---- The grey partial (docs/epaper-waveforms.md "Grey partial") ----------
 *
 * Ported from dmellok's sticky-grey-partial-demo,
 * https://github.com/dmellok/sticky-grey-partial-demo (src/sticky_epd.c, from
 * the Tesserae firmware; GNU AGPL-3.0, as FrameOS: docs/licenses/
 * sticky-grey-partial-demo/): s26_build_table, s26_kind and the passes of
 * ssd2677_partial_grey. What FrameOS changed: the frame is the controller's
 * own way round (its rows from the bottom), a pixel's codes are made a row at
 * a time as they are sent instead of a byte a pixel beforehand, a frame may
 * be one bit a pixel (black and white, one pass), and the frames are the
 * waveform's options. */

void fos_ssd2677_grey_table(uint8_t *out, const uint8_t t[5], const char *const codes[4])
{
    static const uint8_t header[7] = {0xFF, 0xA5, 0xFA, 0xF0, 0xA5, 0xFF, 0xBF};
    static const uint8_t white_bit[3] = {5, 3, 1}, black_bit[3] = {2, 0, 6};
    memset(out, 0xFF, FOS_SSD2677_GREY_LUT_BYTES);
    memcpy(out, header, sizeof(header));
    out[7] = fos_ssd2677_count(1);
    for (int block = 0; block < 6; block++) {
        uint8_t *r = out + 8 + block * 88;
        const char *levels = (block >= 1 && block <= 4) ? codes[block - 1] : ".....";
        for (int i = 0; i < 5; i++) {
            const int half = i < 3 ? 0 : 1, phase = i < 3 ? i : i - 3;
            r[(half ? 6 : 2) + phase] = fos_ssd2677_count(t[i]);
            if (levels[i] == 'W' || levels[i] == 'k') r[half] &= (uint8_t)~(1u << white_bit[phase]);
            if (levels[i] == 'K' || levels[i] == 'k') r[half] &= (uint8_t)~(1u << black_bit[phase]);
        }
        r[5] = fos_ssd2677_count(1);
        r[9] = fos_ssd2677_count((t[3] || t[4]) ? 1 : 0);
        if (block < 5) r[7 * 11 + 10] = fos_ssd2677_count(1); /* the next block's first row runs once */
    }
    for (int row = 1; row < 8; row++) out[8 + 11 * row] = 0x7F; /* unused timeline rows, as the stock tables */
    out[FOS_SSD2677_GREY_LUT_BYTES - 1] = 0xB7;
}

int fos_ssd2677_grey_kind(unsigned was, unsigned now)
{
    if (was == now) return FOS_GREY_NONE;
    if (now == 0) return FOS_GREY_K;
    if (now == 3) return FOS_GREY_W;
    if (now == 2) return was == 0 ? FOS_GREY_W_L : was == 3 ? FOS_GREY_S_L : FOS_GREY_G_L;
    return was == 0 ? FOS_GREY_W_D : was == 3 ? FOS_GREY_S_D : FOS_GREY_G_D;
}

uint8_t fos_ssd2677_grey_code(int kind, int pass)
{
    if (pass == 1) {
        /* To black; to white, and a black that is to be grey; a grey that is
         * to be the other grey, whitened part of the way. */
        if (kind == FOS_GREY_K) return 1;
        if (kind == FOS_GREY_W || kind == FOS_GREY_W_L || kind == FOS_GREY_W_D) return 2;
        if (kind == FOS_GREY_G_L || kind == FOS_GREY_G_D) return 3;
        return 0;
    }
    /* From white, the light grey's pulse or the dark one's. */
    if (kind == FOS_GREY_W_L || kind == FOS_GREY_G_L || kind == FOS_GREY_S_L) return 1;
    if (kind == FOS_GREY_W_D || kind == FOS_GREY_G_D || kind == FOS_GREY_S_D) return 2;
    return 0;
}

unsigned fos_ssd2677_halftone(unsigned level, size_t x, size_t y)
{
    /* A 2x2 ordered pattern: the dark grey is one pixel in four white, the
     * light grey three. */
    static const uint8_t rank[2][2] = {{0, 2}, {3, 1}};
    if (level == 0 || level >= 3) return level;
    return rank[y & 1][x & 1] < (level == 1 ? 1u : 3u) ? 3u : 0u;
}

uint8_t fos_ssd2677_grey_drawn(uint8_t was, uint8_t now, size_t byte, size_t y)
{
    if (was == now) return now;
    uint8_t out = 0;
    for (unsigned k = 0; k < 4; k++) {
        unsigned shift = 6 - 2 * k, w = (was >> shift) & 3u, n = (now >> shift) & 3u;
        out |= (uint8_t)((n == w ? n : fos_ssd2677_halftone(n, byte * 4 + k, y)) << shift);
    }
    return out;
}

/* A pixel's level (0 black to 3 white) in a row of `bits` a pixel. */
static unsigned level_at(const uint8_t *row, int bits, size_t x)
{
    if (bits == 1) return (row[x >> 3] >> (7 - (x & 7))) & 1u ? 3u : 0u;
    return (row[x >> 2] >> (6 - 2 * (x & 3))) & 3u;
}

bool fos_ssd2677_grey_scan(const uint8_t *glass, const uint8_t *image, int bits, size_t width, size_t height,
                           bool halftone, fos_ssd2677_grey_box_t *box)
{
    const size_t row_bytes = width * (size_t)bits / 8, per_byte = 8u / (size_t)bits;
    size_t x0 = width, x1 = 0, y0 = height, y1 = 0;
    unsigned kinds = 0;
    for (size_t y = 0; y < height; y++) {
        const uint8_t *a = glass + y * row_bytes, *b = image + y * row_bytes;
        if (memcmp(a, b, row_bytes) == 0) continue;
        for (size_t i = 0; i < row_bytes; i++) {
            if (a[i] == b[i]) continue;
            for (size_t x = i * per_byte; x < (i + 1) * per_byte; x++) {
                unsigned was = level_at(a, bits, x), now = level_at(b, bits, x);
                if (halftone && now != was) now = fos_ssd2677_halftone(now, x, y);
                int kind = fos_ssd2677_grey_kind(was, now);
                if (kind == FOS_GREY_NONE) continue;
                kinds |= 1u << kind;
                if (x < x0) x0 = x;
                if (x + 1 > x1) x1 = x + 1;
            }
        }
        if (y < y0) y0 = y;
        y1 = y + 1;
    }
    if (!kinds) return false;
    /* Columns on whole eights, as the controller's window takes them. */
    box->x0 = x0 & ~(size_t)7;
    box->x1 = (x1 + 7) & ~(size_t)7;
    if (box->x1 > width) box->x1 = width;
    box->y0 = y0;
    box->y1 = y1;
    box->kinds = kinds;
    return true;
}

void fos_ssd2677_grey_row(const uint8_t *glass_row, const uint8_t *image_row, int bits, size_t x0, size_t x1, int pass,
                          size_t y, bool halftone, uint8_t *out)
{
    /* The codes of the sixteen (was, now) pairs. */
    uint8_t code[16];
    for (unsigned i = 0; i < 16; i++) code[i] = fos_ssd2677_grey_code(fos_ssd2677_grey_kind(i >> 2, i & 3), pass);
    const size_t per_byte = 8u / (size_t)bits;
    for (size_t x = x0; x < x1; x += 4) {
        uint8_t o = 0;
        /* Four pixels that stay as they were are a 0 (their byte the same:
         * one compare for a byte of four or eight). */
        size_t i = x / per_byte;
        if (glass_row[i] == image_row[i]) {
            *out++ = 0;
            continue;
        }
        for (size_t k = 0; k < 4; k++) {
            unsigned was = level_at(glass_row, bits, x + k), now = level_at(image_row, bits, x + k);
            if (halftone && now != was) now = fos_ssd2677_halftone(now, x + k, y);
            o = (uint8_t)((o << 2) | code[(was << 2) | now]);
        }
        *out++ = o;
    }
}

void fos_ssd2677_grey_times(int pass, int celsius, const unsigned frames[5], uint8_t t[5])
{
    unsigned black = frames[FOS_GREY_BLACK], white = frames[FOS_GREY_WHITE], whiten = frames[FOS_GREY_WHITEN];
    unsigned light = frames[FOS_GREY_LIGHT], dark = frames[FOS_GREY_DARK];
    /* Ink is slower in the cold, black most of all (the demo's bands, on one
     * unit warming from 11 to 23 C; below 14 C a prediction). */
    if (celsius < 14) {
        light += 1;
        dark += 2;
        black += 2;
        white += 2;
        whiten += 1;
    } else if (celsius < 18) {
        dark += 1;
    }
    if (whiten > black) whiten = black;
    if (white < black) white = black;
    if (dark < light) dark = light;
    if (white > 255) white = 255;
    memset(t, 0, 5);
    if (pass == 1) {
        t[0] = (uint8_t)whiten;
        t[1] = (uint8_t)(black - whiten);
        t[2] = (uint8_t)(white - black);
    } else {
        t[0] = 1;
        t[1] = (uint8_t)light;
        t[2] = (uint8_t)(dark - light);
    }
}

const char *const *fos_ssd2677_grey_levels(int pass)
{
    /* The levels of codes 0 to 3 over the five phases: W towards white, K
     * towards black, '.' nothing. The greys are full drives: a weaker one
     * gave greys that depended on how long the white had sat. */
    static const char *const ends[4] = {".....", "KK...", "WWW..", "W...."};
    static const char *const greys[4] = {".....", ".K...", ".KK..", "....."};
    return pass == 1 ? ends : greys;
}

bool fos_ssd2677_vcom_believed(unsigned code)
{
    return code >= FOS_SSD2677_VCOM_MIN && code <= FOS_SSD2677_VCOM_MAX;
}

uint8_t fos_ssd2677_vcom_setting(unsigned measured, unsigned offset)
{
    unsigned code = fos_ssd2677_vcom_believed(measured) ? measured + offset : FOS_SSD2677_VCOM_FALLBACK;
    if (code > 0x7F) code = 0x7F;
    return (uint8_t)(0x80 | code);
}
