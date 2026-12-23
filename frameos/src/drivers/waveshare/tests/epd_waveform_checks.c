/*
 * Checks of EPD_Waveform.c (docs/epaper-waveforms.md), run by
 * test_epd_waveform.nim beside it (the Nim shards), or alone:
 *
 *   cc -std=c11 -Wall -Wextra -Werror -DEPD_WAVEFORM_CHECKS_MAIN \
 *      -I frameos/src/drivers/waveshare/ePaper \
 *      frameos/src/drivers/waveshare/ePaper/EPD_Waveform.c \
 *      frameos/src/drivers/waveshare/tests/epd_waveform_checks.c -o t && ./t
 *
 * The Spectra 6 tables here are made up from the documented byte format
 * (docs/epaper-waveforms.md "The Spectra 6 table"): the row structure the
 * recipe expects, no real panel's waveform.
 */
#include <stdio.h>
#include <string.h>

#include "EPD_Waveform.h"

static int s_checks = 0, s_failures = 0;

#define CHECK(cond)                                                       \
    do {                                                                  \
        s_checks++;                                                       \
        if (!(cond)) {                                                    \
            s_failures++;                                                 \
            printf("FAIL %s:%d: %s\n", __FILE__, __LINE__, #cond);        \
        }                                                                 \
    } while (0)

/* ---- a table builder from the format ------------------------------------- */

static const unsigned char k_weight[8] = {16, 8, 64, 32, 1, 128, 4, 2};

static unsigned char enc(unsigned v)
{
    unsigned char x = 0xFF;
    for (int b = 0; b < 8; b++) {
        if (v & k_weight[b]) x = (unsigned char)(x & ~(1u << b));
    }
    return x;
}

enum { L0 = 0, LS = 1, LW = 2, LSW = 3, LK = 4, LSK = 5, LWK = 6 };

typedef struct {
    unsigned m, ra, rb;
    int level[6];
    unsigned tp[6];
} row_t;

/* (byte, bit) of S, W, K for each phase. */
static const int k_level_bits[6][3][2] = {
    {{0, 2}, {0, 5}, {0, 3}}, {{0, 1}, {0, 0}, {0, 6}}, {{0, 4}, {0, 7}, {4, 5}},
    {{1, 2}, {1, 5}, {1, 3}}, {{1, 1}, {1, 0}, {1, 6}}, {{1, 4}, {1, 7}, {8, 5}},
};
static const int k_tp_byte[6] = {2, 3, 4, 6, 7, 8};

static void put_row(unsigned char *b, const row_t *r)
{
    memset(b, 0xFF, 10);
    for (int p = 0; p < 6; p++) {
        unsigned char t = enc(r->tp[p]);
        int byte = k_tp_byte[p];
        if (byte == 4 || byte == 8) t |= 0x20; /* bit 5 is a level bit there */
        b[byte] = t;
    }
    for (int p = 0; p < 6; p++) {
        for (int i = 0; i < 3; i++) {
            if (r->level[p] & (1 << i)) {
                b[k_level_bits[p][i][0]] = (unsigned char)(b[k_level_bits[p][i][0]] & ~(1u << k_level_bits[p][i][1]));
            }
        }
    }
    b[5] = enc(r->ra);
    b[9] = enc(r->rb);
}

typedef struct {
    row_t rows[9][8];
    int count[9];
} spec_t;

static size_t block_offset(int k) { return k == 0 ? 8u : 96u + 88u * (size_t)(k - 1); }

static void build(const spec_t *s, unsigned char *e)
{
    unsigned codes[6] = {0x1E, 0x18, 0x23, 0x3E, 0x0F, 0x03};
    e[0] = 0xFF;
    for (int i = 0; i < 6; i++) e[1 + i] = enc(codes[i]);
    for (int k = 0; k < 9; k++) {
        size_t o = block_offset(k);
        for (int r = 0; r < 8; r++) {
            unsigned char *b = e + o + 11 * r;
            if (r < s->count[k]) {
                put_row(b, &s->rows[k][r]);
            } else {
                memset(b, 0xFF, 10);
            }
            unsigned m = r < s->count[k] ? s->rows[k][r].m : 0;
            if (r == 0) e[o - 1] = enc(m); /* the M of row 0 sits before the block */
            if (r > 0) e[o + 11 * r - 1] = enc(m);
        }
    }
    e[799] = 0xFF;
}

static row_t row(unsigned m, unsigned ra, unsigned rb, int l0, unsigned t0, int l1, unsigned t1, int l2, unsigned t2,
                 int l3, unsigned t3, int l4, unsigned t4, int l5, unsigned t5)
{
    row_t r = {m, ra, rb, {l0, l1, l2, l3, l4, l5}, {t0, t1, t2, t3, t4, t5}};
    return r;
}

/* What the 7.3" stock sets look like, made up: row 0 a 6-frame lead and an
 * S10/K10 pair 11 times, row 1 an S2/K2 shake 40 times, then forming rows.
 * Every block 466 frames. */
static void stock_like(spec_t *s, int with_shake)
{
    memset(s, 0, sizeof(*s));
    row_t lead = row(1, 1, 11, L0, 1, L0, 5, L0, 0, LS, 10, LK, 10, L0, 0);
    row_t shake = row(1, with_shake, 0, LS, 2, LK, 2, L0, 0, L0, 0, L0, 0, L0, 0);
    row_t form = row(1, 1, 0, LK, 30, L0, 20, LS, 30, L0, 0, L0, 0, L0, 0);
    /* weak rails, balanced: SK 40 x 6.0 V against SW 26 x 9.19 V */
    row_t weak = row(1, 1, 0, LSK, 40, L0, 14, LSW, 26, L0, 0, L0, 0, L0, 0);
    int slots[6] = {0, 1, 2, 3, 5, 6};
    for (int i = 0; i < 6; i++) {
        int k = 1 + slots[i];
        s->rows[k][0] = lead;
        s->rows[k][1] = shake;
        s->rows[k][2] = slots[i] == 2 ? weak : form;
        s->count[k] = 3;
    }
    s->rows[0][0] = row(1, 1, 11, L0, 6, L0, 0, L0, 0, L0, 10, L0, 10, L0, 0);
    s->rows[0][1] = row(1, with_shake, 0, L0, 2, L0, 2, L0, 0, L0, 0, L0, 0, L0, 0);
    s->rows[0][2] = row(1, 1, 0, L0, 80, L0, 0, L0, 0, L0, 0, L0, 0, L0, 0);
    s->count[0] = 3;
}

/* What fast73 with row0_drop 4 makes of it: the pair 7 times, no shake. */
static void fast_like(spec_t *s)
{
    stock_like(s, 40);
    for (int k = 0; k < 9; k++) {
        if (!s->count[k]) continue;
        s->rows[k][0].rb = 7;
        s->rows[k][1] = s->rows[k][2];
        s->count[k] = 2;
    }
}

/* ---- tests ---------------------------------------------------------------- */

static void test_generated_table(void)
{
    CHECK(EPD_WaveformCode("stock") == EPD_WAVEFORM_STOCK);
    CHECK(EPD_WaveformCode("fastwave") == EPD_WAVEFORM_FASTWAVE);
    CHECK(EPD_WaveformCode("spectra6-fast") == EPD_WAVEFORM_SPECTRA6_FAST);
    CHECK(EPD_WaveformCode("nope") == -1);
    CHECK(strcmp(EPD_WaveformId(EPD_WAVEFORM_FASTWAVE), "fastwave") == 0);
    CHECK(EPD_WaveformsForPanel(NULL) == 1u);
    CHECK(EPD_WaveformsForPanel("EPD_7in5_V2") == 1u);
    CHECK(EPD_WaveformDefaultForPanel(NULL) == EPD_WAVEFORM_STOCK);
    CHECK(EPD_WaveformDefaultForPanel("EPD_3in97") == EPD_WAVEFORM_STOCK);
    CHECK(EPD_WaveformDefaultForPanel("EPD_4in26") == EPD_WAVEFORM_STOCK);
    CHECK(EPD_WaveformDefaultForPanel("EPD_3in97_SSD2677") == EPD_WAVEFORM_GREY_PARTIAL);
    CHECK(EPD_WaveformDefaultForPanel("EPD_3in97_SSD2677_4G") == EPD_WAVEFORM_GREY_PARTIAL);
    CHECK(EPD_WaveformsForPanel("EPD_7in3e") == (1u | (1u << EPD_WAVEFORM_SPECTRA6_FAST)));
    CHECK(EPD_WaveformsForPanel("EPD_5in79_BW") == (1u | (1u << EPD_WAVEFORM_FASTWAVE)));
    EPD_SetWaveform(EPD_WAVEFORM_STOCK);
    CHECK(EPD_WaveformOption(EPD_WAVEFORM_OPT_STOCK_EVERY) == 0);
}

static int option(int which)
{
    return EPD_WaveformOption(which);
}

/* With no quiet to wait for, the stock refresh takes the place of an update:
 * every `stock_every`-th refresh is it. */
static void test_stock_every(void)
{
    EPD_SetWaveform(EPD_WAVEFORM_FASTWAVE);
    EPD_SetWaveformOptions("stock_quiet_ms=0");
    CHECK(EPD_Waveform() == EPD_WAVEFORM_FASTWAVE);
    CHECK(EPD_Waveform_SinceStock() == -1);
    CHECK(!EPD_Waveform_Take(EPD_WAVEFORM_FASTWAVE)); /* the first refresh is stock */
    CHECK(!EPD_Waveform_StockOwed());                 /* and nobody else's to run */
    EPD_Waveform_Note(0);
    int every = option(EPD_WAVEFORM_OPT_STOCK_EVERY);
    CHECK(every == 10);
    for (int i = 0; i < every - 1; i++) {
        CHECK(EPD_Waveform_Take(EPD_WAVEFORM_FASTWAVE));
        CHECK(!EPD_Waveform_Take(EPD_WAVEFORM_SPECTRA6_FAST)); /* not the one picked */
        EPD_Waveform_Note(1);
    }
    CHECK(EPD_Waveform_SinceStock() == every - 1);
    CHECK(!EPD_Waveform_Take(EPD_WAVEFORM_FASTWAVE)); /* the stock refresh it owes */
    CHECK(!EPD_Waveform_StockOwed());
    EPD_Waveform_Note(0);
    CHECK(EPD_Waveform_Take(EPD_WAVEFORM_FASTWAVE));
    /* The frame's own number: 100 is 99 and then a stock one. */
    EPD_SetWaveformOptions("stock_quiet_ms=0 stock_every=100");
    for (int i = 0; i < 99; i++) {
        CHECK(EPD_Waveform_Take(EPD_WAVEFORM_FASTWAVE));
        EPD_Waveform_Note(1);
    }
    CHECK(!EPD_Waveform_Take(EPD_WAVEFORM_FASTWAVE));
    EPD_Waveform_Note(0);
    EPD_SetWaveform(EPD_WAVEFORM_STOCK);
    CHECK(!EPD_Waveform_Take(EPD_WAVEFORM_FASTWAVE));
    EPD_SetWaveform(99);
    CHECK(EPD_Waveform() == EPD_WAVEFORM_STOCK);
}

/* With a quiet to wait for (Fastwave's own: a second), the stock refresh is
 * owed after `stock_every` - 1 and is the host's to run; updates stay on the
 * waveform `stock_late` more, and then one of them is the stock refresh. */
static void test_stock_in_a_quiet(void)
{
    EPD_SetWaveform(EPD_WAVEFORM_FASTWAVE);
    EPD_Waveform_Note(0);
    CHECK(option(EPD_WAVEFORM_OPT_STOCK_QUIET_MS) == 1000 && option(EPD_WAVEFORM_OPT_STOCK_LATE) == 20);
    for (int i = 0; i < 9; i++) {
        CHECK(!EPD_Waveform_StockOwed());
        CHECK(EPD_Waveform_Take(EPD_WAVEFORM_FASTWAVE));
        EPD_Waveform_Note(1);
    }
    for (int i = 0; i < 20; i++) {
        CHECK(EPD_Waveform_StockOwed() == 1000); /* the quiet it waits for */
        CHECK(EPD_Waveform_Take(EPD_WAVEFORM_FASTWAVE)); /* an update is not answered with a flash */
        EPD_Waveform_Note(1);
    }
    CHECK(EPD_Waveform_StockOwed());
    CHECK(!EPD_Waveform_Take(EPD_WAVEFORM_FASTWAVE)); /* never quiet: this one is it */
    EPD_Waveform_Note(0);
    CHECK(!EPD_Waveform_StockOwed());
    /* The host found its quiet: the next refresh is stock, once. */
    for (int i = 0; i < 9; i++) EPD_Waveform_Note(1);
    CHECK(EPD_Waveform_StockOwed() && EPD_Waveform_Take(EPD_WAVEFORM_FASTWAVE));
    EPD_Waveform_StockNow();
    CHECK(!EPD_Waveform_Take(EPD_WAVEFORM_FASTWAVE));
    EPD_Waveform_Note(0);
    CHECK(!EPD_Waveform_StockOwed() && EPD_Waveform_Take(EPD_WAVEFORM_FASTWAVE));
    /* Asked for before any is owed, it is a stock refresh all the same. */
    EPD_Waveform_StockNow();
    CHECK(!EPD_Waveform_Take(EPD_WAVEFORM_FASTWAVE));
    EPD_Waveform_Note(0);
    CHECK(EPD_Waveform_Take(EPD_WAVEFORM_FASTWAVE));
    /* Spectra 6's own waits for nothing: a color refresh is no answer to a
     * tap, and the same picture twice would be two of them. */
    EPD_SetWaveform(EPD_WAVEFORM_SPECTRA6_FAST);
    for (int i = 0; i < 9; i++) EPD_Waveform_Note(1);
    CHECK(!EPD_Waveform_StockOwed() && !EPD_Waveform_Take(EPD_WAVEFORM_SPECTRA6_FAST));
    /* The panel's own owes nothing, and neither does a waveform whose ghosts
     * the display layer counts. */
    EPD_SetWaveform(EPD_WAVEFORM_STOCK);
    CHECK(!EPD_Waveform_StockOwed());
    EPD_SetWaveform(EPD_WAVEFORM_PULSE);
    CHECK(!EPD_Waveform_StockOwed());
    EPD_Waveform_Note(0);
}

static void test_options(void)
{
    EPD_SetWaveform(EPD_WAVEFORM_FASTWAVE);
    CHECK(option(EPD_WAVEFORM_OPT_STOCK_EVERY) == 10 && option(EPD_WAVEFORM_OPT_FASTWAVE_DRIVE) == 0);
    CHECK(option(EPD_WAVEFORM_OPT_FASTWAVE_SETTLE) == 1);
    EPD_SetWaveformOptions("stock_every=100 stock_quiet_ms=2500");
    CHECK(option(EPD_WAVEFORM_OPT_STOCK_EVERY) == 100 && option(EPD_WAVEFORM_OPT_STOCK_QUIET_MS) == 2500);
    CHECK(option(EPD_WAVEFORM_OPT_STOCK_LATE) == 20); /* not named: its own */
    /* Commas, semicolons and spaces; a name nobody knows; a value outside
     * its bounds brought in; what is no number passed over. */
    EPD_SetWaveformOptions(" stock_every=5000,stock_late=7;;nobody=3 fastwave_drive=x9 fastwave_settle= "
                           "stock_quiet_ms=12ms ,pulse_frames=0");
    CHECK(option(EPD_WAVEFORM_OPT_STOCK_EVERY) == 1000);
    CHECK(option(EPD_WAVEFORM_OPT_STOCK_LATE) == 7);
    CHECK(option(EPD_WAVEFORM_OPT_FASTWAVE_DRIVE) == 0);
    CHECK(option(EPD_WAVEFORM_OPT_FASTWAVE_SETTLE) == 1);
    CHECK(option(EPD_WAVEFORM_OPT_STOCK_QUIET_MS) == 1000);
    CHECK(option(EPD_WAVEFORM_OPT_PULSE_FRAMES) == 1);
    /* Every text starts from the waveform's own. */
    EPD_SetWaveformOptions("stock_late=3");
    CHECK(option(EPD_WAVEFORM_OPT_STOCK_EVERY) == 10 && option(EPD_WAVEFORM_OPT_STOCK_LATE) == 3);
    /* A line each, as a field of several lines gives them. */
    EPD_SetWaveformOptions("stock_every=50\nstock_late=4\r\n\tfastwave_drive=6\n");
    CHECK(option(EPD_WAVEFORM_OPT_STOCK_EVERY) == 50 && option(EPD_WAVEFORM_OPT_STOCK_LATE) == 4);
    CHECK(option(EPD_WAVEFORM_OPT_FASTWAVE_DRIVE) == 6);
    EPD_SetWaveformOptions(NULL);
    CHECK(option(EPD_WAVEFORM_OPT_STOCK_LATE) == 20);
    /* A word with no value, the start of a name, a number with no end. */
    EPD_SetWaveformOptions("stock_every stock=4 stock_every_=5 stock_every=99999999999999999999 stock_late=");
    CHECK(option(EPD_WAVEFORM_OPT_STOCK_EVERY) == 1000 && option(EPD_WAVEFORM_OPT_STOCK_LATE) == 20);
    EPD_SetWaveformOptions("=5 = stock_every=1");
    CHECK(option(EPD_WAVEFORM_OPT_STOCK_EVERY) == 2); /* never a stock refresh never */
    EPD_SetWaveformOptions("");
    CHECK(option(EPD_WAVEFORM_OPT_STOCK_EVERY) == 10);
    CHECK(option(-1) == 0 && option(EPD_WAVEFORM_OPT_COUNT) == 0);

    /* Another waveform: its own values, whatever the last one was set to. */
    EPD_SetWaveformOptions("stock_every=77");
    EPD_SetWaveform(EPD_WAVEFORM_PULSE);
    CHECK(option(EPD_WAVEFORM_OPT_STOCK_EVERY) == 0);
    CHECK(option(EPD_WAVEFORM_OPT_PULSE_WHITE) == 12 && option(EPD_WAVEFORM_OPT_PULSE_BLACK) == 12);
    CHECK(option(EPD_WAVEFORM_OPT_PULSE_FIRST) == 24 && option(EPD_WAVEFORM_OPT_PULSE_FRAMES) == 4);
    EPD_SetWaveformOptions("pulse_white=8 pulse_first=99");
    CHECK(option(EPD_WAVEFORM_OPT_PULSE_WHITE) == 8 && option(EPD_WAVEFORM_OPT_PULSE_FIRST) == 31);
    EPD_SetWaveform(EPD_WAVEFORM_SPECTRA6_FAST);
    CHECK(option(EPD_WAVEFORM_OPT_SPECTRA_DROP) == 4 && option(EPD_WAVEFORM_OPT_STOCK_QUIET_MS) == 0);

    /* Fastwave's tables take the drive and the settle. */
    EPD_SetWaveform(EPD_WAVEFORM_FASTWAVE);
    EPD_SetWaveformOptions("fastwave_drive=5 fastwave_settle=2");
    unsigned char a[EPD_FASTWAVE_SSD1681_BYTES], b[EPD_FASTWAVE_SSD1677_BYTES], c[EPD_FASTWAVE_SSD1683_BYTES];
    EPD_Fastwave_SSD1681(a);
    CHECK(a[61] == 5 && a[63] == 2 && EPD_Fastwave_Frames_SSD1681(a) == 7);
    EPD_Fastwave_SSD1677(b);
    CHECK(b[50] == 5 && b[51] == 2 && EPD_Fastwave_Frames_SSD1677(b) == 7);
    EPD_Fastwave_SSD1683(c);
    CHECK(c[86] == 0x45 && c[87] == 0x02 && c[128] == 0x85 && EPD_Fastwave_Frames_SSD1683(c) == 7);
    EPD_SetWaveformOptions(NULL);
}

static void test_fastwave_tables(void)
{
    EPD_SetWaveform(EPD_WAVEFORM_FASTWAVE); /* its own drive and settle */
    unsigned char a[EPD_FASTWAVE_SSD1681_BYTES];
    EPD_Fastwave_SSD1681(a);
    CHECK(a[3 * 12] == 0x20); /* white to black: VSL in phase B */
    CHECK(a[2 * 12] == 0x10); /* black to white: VSH1 in phase B */
    CHECK(a[0] == 0 && a[12] == 0 && a[48] == 0); /* LUTC, WW, BB never driven */
    CHECK(a[61] == 8 && a[63] == 1 && a[66] == 0);
    CHECK(a[144] == 0x44 && a[149] == 0x44);
    CHECK(EPD_Fastwave_Frames_SSD1681(a) == 9);

    unsigned char b[EPD_FASTWAVE_SSD1677_BYTES];
    EPD_Fastwave_SSD1677(b);
    CHECK(b[10] == 0x80 && b[20] == 0x40);
    CHECK(b[0] == 0 && b[30] == 0 && b[40] == 0);
    CHECK(b[50] == 12 && b[51] == 1 && b[54] == 1);
    CHECK(b[100] == 0x88 && b[104] == 0x88);
    CHECK(EPD_Fastwave_Frames_SSD1677(b) == 13);

    unsigned char c[EPD_FASTWAVE_SSD1683_BYTES];
    EPD_Fastwave_SSD1683(c);
    CHECK(c[84] == 1 && c[85] == 0 && c[86] == 0x4A && c[87] == 0x01 && c[89] == 1 && c[90] == 1);
    CHECK(c[126] == 1 && c[128] == 0x8A);
    CHECK(c[0] == 0 && c[42] == 0 && c[168] == 0);
    CHECK(c[224] == 0x05);
    CHECK(EPD_Fastwave_Frames_SSD1683(c) == 11);
}

static void test_s6_recipe(void)
{
    static spec_t spec;
    static unsigned char stock[800], fast[800], expect[800];
    stock_like(&spec, 40);
    build(&spec, stock);
    fast_like(&spec);
    build(&spec, expect);

    CHECK(EPD_S6_RefreshFrames(stock) == 466);
    CHECK(EPD_S6_Fast73(stock, fast, 4) == EPD_S6_OK);
    CHECK(memcmp(fast, expect, 800) == 0);
    CHECK(EPD_S6_RefreshFrames(fast) == 226);

    unsigned char pwr[6] = {0x3F, 0x00, 0x1E, 0x18, 0x23, 0x3E};
    double worst = -1;
    CHECK(EPD_S6_Check(stock, pwr, 0x3F, &worst) == EPD_S6_OK);
    CHECK(worst >= 0 && worst < 0.1); /* the weak slot: |40 x 6.0 - 26 x 9.19| / 15 */
    CHECK(EPD_S6_Check(fast, pwr, 0x3F, &worst) == EPD_S6_OK);

    /* row0_drop 5 (F1d): one more pair out */
    CHECK(EPD_S6_Fast73(stock, fast, 5) == EPD_S6_OK);
    CHECK(EPD_S6_RefreshFrames(fast) == 206);
}

static void test_s6_from_live(void)
{
    EPD_SetWaveform(EPD_WAVEFORM_SPECTRA6_FAST); /* its own drop: the recipe's 4 */
    static spec_t spec;
    static unsigned char raw[801], table[800], expect[800];
    stock_like(&spec, 40);
    build(&spec, raw);
    raw[800] = 0x00;
    fast_like(&spec);
    build(&spec, expect);

    EPD_S6_Info info;
    memset(&info, 0, sizeof(info));
    CHECK(EPD_S6_FastFromLive(raw, sizeof(raw), table, &info) == EPD_S6_OK);
    CHECK(memcmp(table, expect, 800) == 0);
    unsigned char pwr[6] = {0x3F, 0x00, 0x1E, 0x18, 0x23, 0x3E};
    CHECK(memcmp(info.pwr, pwr, 6) == 0);
    CHECK(info.vcom == 0x0F);
    CHECK(info.stock_frames == 466 && info.fast_frames == 226);

    /* one byte of turnaround before the table */
    static unsigned char shifted[801];
    shifted[0] = 0x00;
    stock_like(&spec, 40);
    build(&spec, shifted + 1);
    CHECK(EPD_S6_FastFromLive(shifted, sizeof(shifted), table, &info) == EPD_S6_OK);
    CHECK(memcmp(table, expect, 800) == 0);

    /* nothing answered */
    static unsigned char zeros[801], ones[801];
    memset(ones, 0xFF, sizeof(ones));
    CHECK(EPD_S6_FastFromLive(zeros, sizeof(zeros), table, &info) == EPD_S6_NO_TABLE);
    CHECK(EPD_S6_FastFromLive(ones, sizeof(ones), table, &info) == EPD_S6_BAD_RAILS);
    CHECK(EPD_S6_FastFromLive(raw, 10, table, &info) == EPD_S6_NO_TABLE);
}

static void test_s6_refusals(void)
{
    static spec_t spec;
    static unsigned char e[800], out[800];
    unsigned char pwr[6] = {0x3F, 0x00, 0x1E, 0x18, 0x23, 0x3E};
    EPD_S6_Info info;

    /* no shake in row 1: not the structure the recipe edits */
    stock_like(&spec, 1);
    build(&spec, e);
    CHECK(EPD_S6_Fast73(e, out, 4) == EPD_S6_STRUCTURE);
    CHECK(EPD_S6_FastFromLive(e, 800, out, &info) == EPD_S6_STRUCTURE);

    /* fewer pairs in row 0 than the recipe takes out */
    stock_like(&spec, 40);
    for (int k = 1; k < 9; k++) spec.rows[k][0].rb = 3;
    build(&spec, e);
    CHECK(EPD_S6_Fast73(e, out, 4) == EPD_S6_STRUCTURE);

    /* a weak slot out of balance: SW 20 frames against SK 40 */
    stock_like(&spec, 40);
    spec.rows[3][2].tp[2] = 20;
    spec.rows[3][2].tp[1] = 20;
    build(&spec, e);
    CHECK(EPD_S6_Check(e, pwr, 0x3F, NULL) == EPD_S6_CHARGE);
    CHECK(EPD_S6_FastFromLive(e, 800, out, &info) == EPD_S6_CHARGE);

    /* the border's slot (1 under CDI 3F) empty */
    stock_like(&spec, 40);
    spec.count[2] = 0;
    build(&spec, e);
    CHECK(EPD_S6_Check(e, pwr, 0x3F, NULL) == EPD_S6_BORDER);
    CHECK(EPD_S6_Check(e, pwr, 0x1F, NULL) == EPD_S6_OK); /* border on slot 0 */

    /* eight zero bytes */
    stock_like(&spec, 40);
    build(&spec, e);
    memset(e + 460, 0x00, 8); /* inside slot 4 row 1, whose M (byte 458) stays 0 */
    CHECK(EPD_S6_Check(e, pwr, 0x3F, NULL) == EPD_S6_HANG);

    /* a VCOM bit in the shared timeline */
    build(&spec, e);
    e[8] = (unsigned char)(e[8] & ~(1u << 2));
    CHECK(EPD_S6_Check(e, pwr, 0x3F, NULL) == EPD_S6_VCOM_SWING);

    /* a block far too long: a misread */
    stock_like(&spec, 40);
    spec.rows[4][2] = row(200, 200, 0, LK, 100, L0, 0, LS, 100, L0, 0, L0, 0, L0, 0);
    build(&spec, e);
    CHECK(EPD_S6_Check(e, pwr, 0x3F, NULL) == EPD_S6_TOO_LONG);

    CHECK(strcmp(EPD_S6_Problem(EPD_S6_CHARGE), "charge out of balance") == 0);
    CHECK(strcmp(EPD_S6_Problem(EPD_S6_OK), "ok") == 0);
    CHECK(strcmp(EPD_S6_Problem(EPD_S6_BAD_RAILS), "rails outside the stock range") == 0);
    CHECK(strcmp(EPD_S6_Problem(EPD_S6_BAD_RAILS + 1), "unknown") == 0);
    CHECK(strcmp(EPD_S6_Problem(-1), "unknown") == 0);
}

/* Every check; the number that failed (each printed). */
int epd_waveform_checks(void)
{
    s_checks = 0;
    s_failures = 0;
    test_generated_table();
    test_stock_every();
    test_stock_in_a_quiet();
    test_options();
    test_fastwave_tables();
    test_s6_recipe();
    test_s6_from_live();
    test_s6_refusals();
    printf("%d checks, %d failures\n", s_checks, s_failures);
    return s_failures;
}

#ifdef EPD_WAVEFORM_CHECKS_MAIN
int main(void)
{
    return epd_waveform_checks() ? 1 : 0;
}
#endif
