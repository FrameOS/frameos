/*
 * Experimental e-paper waveforms (docs/epaper-waveforms.md, EPD_Waveform.h).
 *
 * Fastwave
 * --------
 * The three table builders port the Fastwave e-ink driver by Bootdsc,
 * https://github.com/bootdsc/Fastwave-Eink-Driver (Copyright 2026 Bootdsc,
 * Apache License 2.0; its LICENSE and NOTICE are in
 * docs/licenses/fastwave/), files ports/ssd1681-154/firmware/wave1681.cpp,
 * ports/ssd1677-seeed-426/firmware/wave1677.cpp and
 * ports/ssd1683-crowpanel-579/firmware/waveform.cpp at commit c7d20ee.
 * What FrameOS changed: the builders take two parameters, the frame's
 * options for the drive and the settle frames, and are the port's defaults
 * otherwise; the SSD1681 drives 8 frames where
 * the port streams video at 5, because a frame shows stills and Fastwave
 * measured that glass's contrast flat from 8 frames on; the dumps, probes,
 * grey ramps and video top-ups are left out.
 *
 * Spectra 6
 * ---------
 * The table codec, the "fast73" recipe (F1e: row0_drop 4) and the checks
 * port tools/epdlut/s6.py, recipe.py, charge.py and lint.py of "E-paper LUT
 * research" by Jonas Niesner, https://github.com/jonasniesner/epaper-lut-research
 * (code MIT, Copyright (c) 2026 Jonas Niesner, documentation CC BY 4.0: its
 * LICENSE and FrameOS's NOTICE are in docs/licenses/epaper-lut-research/) at
 * commit af89926. No table of that repository is used: a table this code
 * builds is derived from the panel's own and is never stored or sent
 * anywhere. What FrameOS changed:
 * the recipe runs on the panel, on the table the panel loaded for its
 * temperature (read back at every init), and the lint's failures that matter
 * for one upload refuse it (the refresh is then stock): block length, the
 * charge gate at the PWR rails written, the border slot, the hang patterns and
 * a VCOM swing in the shared timeline.
 */
#include "EPD_Waveform.h"

#include <string.h>

#ifdef ESP_PLATFORM
#include "esp_attr.h"
/* A sleeping ESP32 counts its fast refreshes across deep sleep. */
#define EPD_WAVEFORM_KEEP RTC_NOINIT_ATTR
#else
#define EPD_WAVEFORM_KEEP
#endif

/* ---- The choice and the stock refresh it owes ---------------------------- */

#define EPD_WAVEFORM_KEEP_MAGIC 0x57A7E5u

static int s_code = EPD_WAVEFORM_STOCK;
static EPD_WAVEFORM_KEEP uint32_t s_keep_magic;
static EPD_WAVEFORM_KEEP int32_t s_since_stock;
static uint8_t s_stock_now; /* EPD_Waveform_StockNow, until a refresh ran */

/* The options: what the frame's text may name, and what each is now. */
static const struct {
    const char *name;
    uint16_t least, most;
} k_options[EPD_WAVEFORM_OPT_COUNT] = {EPD_WAVEFORM_OPTION_ROWS};
static const uint16_t k_own[EPD_WAVEFORM_COUNT][EPD_WAVEFORM_OPT_COUNT] = {EPD_WAVEFORM_OPTION_OWN};
static uint16_t s_options[EPD_WAVEFORM_OPT_COUNT];

void EPD_SetWaveform(int code)
{
    s_code = (code >= 0 && code < EPD_WAVEFORM_COUNT) ? code : EPD_WAVEFORM_STOCK;
    memcpy(s_options, k_own[s_code], sizeof(s_options));
}

int EPD_Waveform(void)
{
    return s_code;
}

/* What stands between two pairs: a space, a line's end, a comma, a semicolon. */
static int option_gap(char c)
{
    unsigned char u = (unsigned char)c;
    return (u > 0 && u <= ' ') || c == ',' || c == ';';
}

void EPD_SetWaveformOptions(const char *text)
{
    memcpy(s_options, k_own[s_code], sizeof(s_options));
    while (text != NULL && *text) {
        while (option_gap(*text)) text++;
        const char *name = text;
        while (*text && *text != '=' && !option_gap(*text)) text++;
        size_t len = (size_t)(text - name);
        if (*text != '=') continue; /* a word and no value */
        text++;
        /* Digits to the word's end, or it is no number. */
        unsigned long value = 0;
        int digits = 0;
        for (; *text && !option_gap(*text); text++) {
            if (*text < '0' || *text > '9') digits = -1000;
            else if (value < 100000) value = value * 10 + (unsigned long)(*text - '0');
            digits++;
        }
        if (digits <= 0) continue;
        for (int i = 0; i < EPD_WAVEFORM_OPT_COUNT; i++) {
            if (strlen(k_options[i].name) != len || memcmp(k_options[i].name, name, len) != 0) continue;
            if (value < k_options[i].least) value = k_options[i].least;
            if (value > k_options[i].most) value = k_options[i].most;
            s_options[i] = (uint16_t)value;
        }
    }
}

int EPD_WaveformOption(int option)
{
    return option >= 0 && option < EPD_WAVEFORM_OPT_COUNT ? s_options[option] : 0;
}

int EPD_Waveform_SinceStock(void)
{
    if (s_keep_magic != EPD_WAVEFORM_KEEP_MAGIC || s_since_stock < 0 || s_since_stock > 4000) return -1;
    return (int)s_since_stock;
}

/* Refreshes on the waveform before a stock one is owed: 0 when none is (a
 * waveform with no such option, or the first refresh since power-on). */
static int stock_after(void)
{
    int every = s_options[EPD_WAVEFORM_OPT_STOCK_EVERY];
    return s_code == EPD_WAVEFORM_STOCK || every < 2 ? 0 : every - 1;
}

int EPD_Waveform_Take(int code)
{
    if (code == EPD_WAVEFORM_STOCK || s_code != code || s_stock_now) return 0;
    int after = stock_after();
    int since = EPD_Waveform_SinceStock();
    if (after == 0 || since < 0) return 0;
    /* Waiting for a quiet, the stock refresh is the host's to run: updates
     * stay on the waveform a while longer. */
    if (s_options[EPD_WAVEFORM_OPT_STOCK_QUIET_MS]) after += s_options[EPD_WAVEFORM_OPT_STOCK_LATE];
    return since < after;
}

int EPD_Waveform_StockOwed(void)
{
    int after = stock_after();
    return after > 0 && EPD_Waveform_SinceStock() >= after ? s_options[EPD_WAVEFORM_OPT_STOCK_QUIET_MS] : 0;
}

void EPD_Waveform_StockNow(void)
{
    s_stock_now = 1;
}

void EPD_Waveform_Note(int custom)
{
    int since = EPD_Waveform_SinceStock();
    s_since_stock = custom ? (since < 0 ? 1 : since + 1) : 0;
    s_keep_magic = EPD_WAVEFORM_KEEP_MAGIC;
    s_stock_now = 0;
}

/* ---- Fastwave (Bootdsc, Apache-2.0) -------------------------------------- */

/* Frames a changing pixel is driven and then rested: the frame's options,
 * the table's own drive count where the option is 0. */
static uint8_t fw_drive(uint8_t own)
{
    int drive = s_options[EPD_WAVEFORM_OPT_FASTWAVE_DRIVE];
    return (uint8_t)(drive > 0 ? drive : own);
}

static uint8_t fw_settle(void)
{
    return (uint8_t)s_options[EPD_WAVEFORM_OPT_FASTWAVE_SETTLE];
}

/* VS level codes, 2 bits a phase. */
enum { FW_VSS = 0, FW_VSH1 = 1, FW_VSL = 2, FW_VSH2 = 3 };

static uint8_t fw_vs(uint8_t a, uint8_t b, uint8_t c, uint8_t d)
{
    return (uint8_t)(((a & 3u) << 6) | ((b & 3u) << 4) | ((c & 3u) << 2) | (d & 3u));
}

/* wave1681.cpp: VS 0..59 (5 blocks x 12 groups), TP 60..143 (12 groups x
 * [TPA TPB SRAB TPC TPD SRCD RP], every repeat n+1), FR 144..149. Blocks 2
 * (ends white) and 3 (ends black) are the changing classes; group 0 runs the
 * drive in phase B and a VSS settle in phase C. 100 Hz frames. */
#define FW1681_DRIVE 8
#define FW1681_FR 0x04

void EPD_Fastwave_SSD1681(uint8_t *out)
{
    memset(out, 0, EPD_FASTWAVE_SSD1681_BYTES);
    out[3 * 12 + 0] = fw_vs(FW_VSS, FW_VSL, FW_VSS, FW_VSS);  /* white to black */
    out[2 * 12 + 0] = fw_vs(FW_VSS, FW_VSH1, FW_VSS, FW_VSS); /* black to white */
    uint8_t *g = out + 60;
    g[0] = 0;             /* TPA: no opposite-polarity kick */
    g[1] = fw_drive(FW1681_DRIVE); /* TPB */
    g[2] = 0;             /* SRAB: once */
    g[3] = fw_settle();   /* TPC */
    g[4] = 0;             /* TPD */
    g[5] = 0;             /* SRCD: once */
    g[6] = 0;             /* RP: once */
    for (int i = 0; i < 6; i++) out[144 + i] = (uint8_t)(FW1681_FR | (FW1681_FR << 4));
}

unsigned EPD_Fastwave_Frames_SSD1681(const uint8_t *lut)
{
    unsigned total = 0;
    for (int i = 0; i < 12; i++) {
        const uint8_t *g = lut + 60 + i * 7;
        total += (g[6] + 1u) * ((g[2] + 1u) * (unsigned)(g[0] + g[1]) + (g[5] + 1u) * (unsigned)(g[3] + g[4]));
    }
    return total;
}

/* wave1677.cpp: VS 0..49 (5 LUTs x 10 groups), TP 50..99 (10 groups x
 * [TPA TPB TPC TPD RP], RP a plain count), FR 100..104. LUT1 drives toward
 * black on VSL, LUT2 toward white on VSH1 (the port's `invert`, measured on
 * the glass); 12 drive frames, one settle, at the 0x88 frame rate. */
#define FW1677_DRIVE 12
#define FW1677_RP 1
#define FW1677_FR 0x88

void EPD_Fastwave_SSD1677(uint8_t *out)
{
    memset(out, 0, EPD_FASTWAVE_SSD1677_BYTES);
    out[1 * 10 + 0] = fw_vs(FW_VSL, FW_VSS, FW_VSS, FW_VSS);
    out[2 * 10 + 0] = fw_vs(FW_VSH1, FW_VSS, FW_VSS, FW_VSS);
    uint8_t *g = out + 50;
    g[0] = fw_drive(FW1677_DRIVE);
    g[1] = fw_settle();
    g[2] = 0;
    g[3] = 0;
    g[4] = FW1677_RP;
    memset(out + 100, FW1677_FR, 5);
}

unsigned EPD_Fastwave_Frames_SSD1677(const uint8_t *lut)
{
    unsigned total = 0;
    for (int i = 0; i < 10; i++) {
        const uint8_t *g = lut + 50 + i * 5;
        total += (unsigned)(g[0] + g[1] + g[2] + g[3]) * g[4];
    }
    return total;
}

/* waveform.cpp: five blocks of 42 bytes (LUTC, WW, BW, WB, BB), six groups of
 * [RP A B C D SRab SRcd], a phase (VS << 6) | frames; byte 224 the frame
 * rate. BW (ends white) and WB (ends black) drive 10 frames and settle one at
 * 125 Hz; WW and BB stay empty, so unchanged pixels get no field. */
#define FW1683_DRIVE 10
#define FW1683_FR 0x05

static uint8_t fw1683_phase(uint8_t vs, uint8_t tp)
{
    return (uint8_t)(((vs & 3u) << 6) | (tp > 63 ? 63 : tp));
}

void EPD_Fastwave_SSD1683(uint8_t *out)
{
    memset(out, 0, EPD_FASTWAVE_SSD1683_BYTES);
    static const struct {
        uint8_t block, target;
    } lut[2] = {{2, FW_VSH1}, {3, FW_VSL}};
    for (int i = 0; i < 2; i++) {
        uint8_t *g = out + lut[i].block * 42;
        g[0] = 1; /* RP */
        g[1] = 0; /* A: no kick */
        g[2] = fw1683_phase(lut[i].target, fw_drive(FW1683_DRIVE));
        g[3] = fw1683_phase(FW_VSS, fw_settle());
        g[4] = 0;
        g[5] = 1; /* SRab */
        g[6] = 1; /* SRcd */
    }
    out[224] = FW1683_FR;
}

unsigned EPD_Fastwave_Frames_SSD1683(const uint8_t *lut)
{
    unsigned worst = 0;
    for (int b = 0; b < 5; b++) {
        unsigned total = 0;
        for (int i = 0; i < 6; i++) {
            const uint8_t *g = lut + b * 42 + i * 7;
            unsigned ab = (unsigned)((g[1] & 0x3F) + (g[2] & 0x3F)) * g[5];
            unsigned cd = (unsigned)((g[3] & 0x3F) + (g[4] & 0x3F)) * g[6];
            total += g[0] * (ab + cd);
        }
        if (total > worst) worst = total;
    }
    return worst;
}

/* ---- Spectra 6 (Jonas Niesner, MIT) -------------------------------------- */

/* s6.py: header 0..7 (byte 0 FF, 1..4 weak-rail codes, 5 VCOM, 6 rate, 7 the
 * M of LUTC row 0), the LUTC block at 8, slot k at 96 + 88 k: 8 rows of 11
 * bytes [b0 b1 levels | A1 A2 A3 | RA | B1 B2 B3 | RB | M of the next row].
 * Bytes are active low and scrambled: value = 1 b4 + 2 b7 + 4 b6 + 8 b1 +
 * 16 b0 + 32 b3 + 64 b2 + 128 b5 (bk = bit k cleared); in A3 and B3 bit 5 is
 * a level bit. A row runs M x [RA x (A1 A2 A3) then RB x (B1 B2 B3)]. */

#define S6_BLOCKS 9 /* LUTC, then slots 0..7 */
#define S6_MAX_FRAMES 20000u

/* The weight of each bit of a byte (bit index -> value). */
static const uint8_t k_s6_weight[8] = {16, 8, 64, 32, 1, 128, 4, 2};
static const uint8_t k_s6_tp_byte[6] = {2, 3, 4, 6, 7, 8};
/* (byte, bit) of the S, W and K level bits of each phase. */
static const uint8_t k_s6_level_bits[6][3][2] = {
    {{0, 2}, {0, 5}, {0, 3}}, {{0, 1}, {0, 0}, {0, 6}}, {{0, 4}, {0, 7}, {4, 5}},
    {{1, 2}, {1, 5}, {1, 3}}, {{1, 1}, {1, 0}, {1, 6}}, {{1, 4}, {1, 7}, {8, 5}},
};
enum { S6_S = 1, S6_W = 2, S6_K = 4 };

typedef struct {
    uint8_t b[10]; /* the row's bytes but the last */
    uint8_t m;     /* its M, decoded */
} s6_row;

typedef struct {
    uint8_t header[8];
    s6_row rows[S6_BLOCKS][8];
    uint8_t last; /* byte 799, after slot 7 */
} s6_table;

static unsigned s6_val(uint8_t x, int skip5)
{
    unsigned v = (uint8_t)~x, out = 0;
    for (int b = 0; b < 8; b++) {
        if (skip5 && b == 5) continue;
        if (v & (1u << b)) out += k_s6_weight[b];
    }
    return out;
}

static uint8_t s6_enc(unsigned v)
{
    uint8_t x = 0xFF;
    for (int b = 0; b < 8; b++) {
        if (v & k_s6_weight[b]) x = (uint8_t)(x & ~(1u << b));
    }
    return x;
}

static size_t s6_block_offset(int block)
{
    return block == 0 ? 8u : 96u + 88u * (size_t)(block - 1);
}

static unsigned s6_tp(const s6_row *r, int phase)
{
    int byte = k_s6_tp_byte[phase];
    return s6_val(r->b[byte], byte == 4 || byte == 8);
}

static int s6_level(const s6_row *r, int phase)
{
    int mask = 0;
    for (int i = 0; i < 3; i++) {
        uint8_t byte = k_s6_level_bits[phase][i][0], bit = k_s6_level_bits[phase][i][1];
        if (!((r->b[byte] >> bit) & 1u)) mask |= 1 << i;
    }
    return mask;
}

static unsigned s6_row_ra(const s6_row *r) { return s6_val(r->b[5], 0); }
static unsigned s6_row_rb(const s6_row *r) { return s6_val(r->b[9], 0); }

static unsigned long s6_row_frames(const s6_row *r)
{
    unsigned long a = s6_tp(r, 0) + s6_tp(r, 1) + s6_tp(r, 2);
    unsigned long b = s6_tp(r, 3) + s6_tp(r, 4) + s6_tp(r, 5);
    return (unsigned long)r->m * (s6_row_ra(r) * a + s6_row_rb(r) * b);
}

static unsigned long s6_block_frames(const s6_table *t, int block)
{
    unsigned long total = 0;
    for (int r = 0; r < 8; r++) total += s6_row_frames(&t->rows[block][r]);
    return total;
}

static void s6_decode(const uint8_t *e, s6_table *t)
{
    memcpy(t->header, e, 8);
    for (int k = 0; k < S6_BLOCKS; k++) {
        size_t o = s6_block_offset(k);
        for (int r = 0; r < 8; r++) {
            memcpy(t->rows[k][r].b, e + o + 11 * r, 10);
            t->rows[k][r].m = (uint8_t)s6_val(e[o + 11 * r - 1], 0);
        }
    }
    t->last = e[799];
}

/* finalize(): every M source is written again from the rows. */
static void s6_encode(const s6_table *t, uint8_t *e)
{
    memcpy(e, t->header, 8);
    e[7] = s6_enc(t->rows[0][0].m);
    for (int k = 0; k < S6_BLOCKS; k++) {
        size_t o = s6_block_offset(k);
        for (int r = 0; r < 8; r++) {
            memcpy(e + o + 11 * r, t->rows[k][r].b, 10);
            uint8_t next;
            if (r < 7) {
                next = s6_enc(t->rows[k][r + 1].m);
            } else {
                next = k + 1 < S6_BLOCKS ? s6_enc(t->rows[k + 1][0].m) : t->last;
            }
            e[o + 11 * r + 10] = next;
        }
    }
}

/* set_block(): the rows that run, in order, then empty ones. */
static void s6_compact(s6_row *rows)
{
    s6_row kept[8];
    int n = 0;
    for (int r = 0; r < 8; r++) {
        if (rows[r].m && s6_row_frames(&rows[r])) kept[n++] = rows[r];
    }
    for (int r = n; r < 8; r++) {
        memset(kept[r].b, 0xFF, sizeof(kept[r].b));
        kept[r].m = 0;
    }
    memcpy(rows, kept, sizeof(kept));
}

/* check_73_structure(): row 0 a lead pulse and S/K pairs repeated RB times,
 * row 1 a short S/K pair repeated RA times, in every slot an image uses. */
static int s6_structure_ok(const s6_table *t, int row0_drop)
{
    static const int slots[6] = {0, 1, 2, 3, 5, 6};
    for (int i = 0; i < 6; i++) {
        const s6_row *r0 = &t->rows[1 + slots[i]][0];
        const s6_row *r1 = &t->rows[1 + slots[i]][1];
        for (int p = 3; p < 6; p++) {
            int lv = s6_level(r0, p);
            if (s6_tp(r0, p) && lv != S6_S && lv != S6_K) return 0;
        }
        if ((int)s6_row_rb(r0) < row0_drop) return 0;
        for (int p = 0; p < 3; p++) {
            int lv = s6_level(r1, p);
            if (s6_tp(r1, p) && lv != S6_S && lv != S6_K) return 0;
        }
        if (s6_row_ra(r1) <= 1) return 0;
    }
    return 1;
}

unsigned EPD_S6_RefreshFrames(const uint8_t *e)
{
    s6_table t;
    s6_decode(e, &t);
    unsigned long worst = 0;
    for (int k = 0; k < S6_BLOCKS; k++) {
        unsigned long f = s6_block_frames(&t, k);
        if (f > worst) worst = f;
    }
    return worst > 0xFFFFFFFFul ? 0xFFFFFFFFu : (unsigned)worst;
}

/* fast73(): the row-1 shake gone (RA 0) and `row0_drop` of row 0's S/K pairs,
 * in every block, the LUTC included, so the shared timeline still covers
 * every slot. */
int EPD_S6_Fast73(const uint8_t *stock, uint8_t *out, int row0_drop)
{
    s6_table t;
    s6_decode(stock, &t);
    if (!s6_structure_ok(&t, row0_drop)) return EPD_S6_STRUCTURE;
    for (int k = 0; k < S6_BLOCKS; k++) {
        s6_row *rows = t.rows[k];
        if (rows[1].m && s6_row_frames(&rows[1])) rows[1].b[5] = s6_enc(0);
        unsigned rb = s6_row_rb(&rows[0]);
        rows[0].b[9] = s6_enc(rb > (unsigned)row0_drop ? rb - (unsigned)row0_drop : 0);
        s6_compact(rows);
    }
    s6_encode(&t, out);
    s6_table d;
    s6_decode(out, &d);
    unsigned long lutc = s6_block_frames(&d, 0);
    for (int k = 1; k < S6_BLOCKS; k++) {
        if (s6_block_frames(&d, k) > lutc) return EPD_S6_LUTC_SHORT;
    }
    return EPD_S6_OK;
}

/* charge.py level_volts(): S = VSL, W = VSL_LV, SW = VSL_LV2, K = VSH,
 * SK = VSH_LV, WK = VSH_LV2, none and all three (floating) 0; the weak rails
 * from PWR data bytes 2..5 (VSH_LV, VSL_LV, VSH_LV2, VSL_LV2). */
static void s6_level_volts(const uint8_t pwr[6], double volts[8])
{
    volts[0] = 0.0;
    volts[S6_S] = -15.0;
    volts[S6_W] = -(3.0 + 0.1 * pwr[3]);
    volts[S6_S | S6_W] = -(3.04 + 0.0992 * pwr[5]);
    volts[S6_K] = 15.0;
    volts[S6_S | S6_K] = 3.0 + 0.1 * pwr[2];
    volts[S6_W | S6_K] = 3.0 + 0.1 * pwr[4];
    volts[S6_S | S6_W | S6_K] = 0.0;
}

/* Net charge of a block in "S-frames" (frames at the strong negative rail). */
static double s6_block_charge(const s6_table *t, int block, const double volts[8])
{
    double q = 0.0;
    for (int r = 0; r < 8; r++) {
        const s6_row *row = &t->rows[block][r];
        double a = 0.0, b = 0.0;
        for (int p = 0; p < 3; p++) a += volts[s6_level(row, p)] * s6_tp(row, p);
        for (int p = 3; p < 6; p++) b += volts[s6_level(row, p)] * s6_tp(row, p);
        q += (double)row->m * (s6_row_ra(row) * a + s6_row_rb(row) * b);
    }
    return q / volts[S6_S];
}

int EPD_S6_Check(const uint8_t *e, const uint8_t pwr[6], uint8_t cdi, double *worst_charge)
{
    s6_table t;
    s6_decode(e, &t);
    unsigned long frames[S6_BLOCKS];
    for (int k = 0; k < S6_BLOCKS; k++) {
        frames[k] = s6_block_frames(&t, k);
        if (frames[k] > S6_MAX_FRAMES) return EPD_S6_TOO_LONG;
    }
    int zeros = 0, header_zero = 1;
    for (int i = 0; i < EPD_S6_TABLE_BYTES; i++) {
        zeros = e[i] ? 0 : zeros + 1;
        if (zeros >= 8) return EPD_S6_HANG;
        if (i < 8 && e[i]) header_zero = 0;
    }
    if (header_zero) return EPD_S6_HANG;
    for (int r = 0; r < 8; r++) {
        size_t o = 8 + 11 * (size_t)r;
        if ((e[o] | 0x90) != 0xFF || (e[o + 1] | 0x10) != 0xFF) return EPD_S6_VCOM_SWING;
    }
    int border = (cdi >> 5) & 7;
    if (border != 7 && frames[1 + border] == 0) return EPD_S6_BORDER;
    double volts[8];
    s6_level_volts(pwr, volts);
    double worst = 0.0;
    for (int k = 0; k < 8; k++) {
        if (!frames[1 + k]) continue;
        double q = s6_block_charge(&t, 1 + k, volts);
        if (q < 0) q = -q;
        if (q > worst) worst = q;
    }
    if (worst_charge) *worst_charge = worst;
    /* |q| <= 1 S-frame, as the lint rounds it (three decimals). */
    if (worst >= 1.0005) return EPD_S6_CHARGE;
    return EPD_S6_OK;
}

/* The weak rails stay under the strong ones (|V| = 3.0 + 0.1 x code <= 15 V)
 * and VCOM is a code the register holds. */
static int s6_rails_ok(const uint8_t pwr[6], uint8_t vcom)
{
    for (int i = 2; i < 6; i++) {
        if (pwr[i] > 0x78) return 0;
    }
    return vcom > 0 && vcom <= 0x3F;
}

int EPD_S6_FastFromLive(const uint8_t *raw, size_t len, uint8_t *table, EPD_S6_Info *info)
{
    int problem = EPD_S6_NO_TABLE;
    if (raw == NULL || table == NULL) return problem;
    for (size_t off = 0; off <= 1 && off + EPD_S6_TABLE_BYTES <= len; off++) {
        const uint8_t *e = raw + off;
        if (e[0] != 0xFF) continue;
        uint8_t pwr[6] = {0x3F, 0x00, 0, 0, 0, 0};
        for (int i = 0; i < 4; i++) pwr[2 + i] = (uint8_t)s6_val(e[1 + i], 0);
        uint8_t vcom = (uint8_t)s6_val(e[5], 0);
        if (!s6_rails_ok(pwr, vcom)) {
            problem = EPD_S6_BAD_RAILS;
            continue;
        }
        /* The recipe takes out balanced S/K pairs only, so the gate on what
         * it made holds the source to the same balance. */
        double worst = 0.0;
        int p = EPD_S6_Fast73(e, table, s_options[EPD_WAVEFORM_OPT_SPECTRA_DROP]);
        if (p == EPD_S6_OK) p = EPD_S6_Check(table, pwr, 0x3F, &worst);
        unsigned stock_frames = EPD_S6_RefreshFrames(e);
        unsigned fast_frames = p == EPD_S6_OK ? EPD_S6_RefreshFrames(table) : 0;
        if (p == EPD_S6_OK && fast_frames >= stock_frames) p = EPD_S6_NOT_FASTER;
        if (p != EPD_S6_OK) {
            problem = p;
            continue;
        }
        if (info) {
            memcpy(info->pwr, pwr, sizeof(pwr));
            info->vcom = vcom;
            info->stock_frames = stock_frames;
            info->fast_frames = fast_frames;
            info->worst_charge = worst;
        }
        return EPD_S6_OK;
    }
    return problem;
}

const char *EPD_S6_Problem(int problem)
{
    /* One string, the names in the enum's order (a switch of returns is
     * twice the flash). */
    static const char names[] = "ok\0"
                                "no table read\0"
                                "table unlike the sets the recipe was made from\0"
                                "shared timeline shorter than a slot\0"
                                "block over 20000 frames\0"
                                "charge out of balance\0"
                                "border slot empty\0"
                                "hang pattern\0"
                                "VCOM swing\0"
                                "not faster than stock\0"
                                "rails outside the stock range\0"
                                "unknown";
    if (problem < EPD_S6_OK || problem > EPD_S6_BAD_RAILS) problem = EPD_S6_BAD_RAILS + 1;
    const char *name = names;
    while (problem-- > 0) name += strlen(name) + 1;
    return name;
}
