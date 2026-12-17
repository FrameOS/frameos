/*
 * Host tests for the reTerminal Sticky's SSD2677 glass: which answer is the
 * SSD2677, the waveform a temperature picks and its frame rate, and the
 * two-bit stream a row of the frame becomes
 * (components/frameos_display/epd_3in97_ssd2677_pack.c).
 *
 * Build and run (from embedded/esp32/):
 *
 *   cc -std=c11 -Wall -Wextra -Werror -O2 -Icomponents/frameos_display/include \
 *      components/frameos_display/epd_3in97_ssd2677_pack.c main/tests/test_fos_ssd2677.c \
 *      -o /tmp/test_fos_ssd2677 && /tmp/test_fos_ssd2677
 *
 * (backend/app/tasks/tests/test_esp32_ssd2677.py does exactly that in CI.)
 */
#include <stdio.h>
#include <string.h>

#include "epd_3in97_ssd2677.h"

static int checks = 0;
static int failures = 0;

#define CHECK(condition)                                                     \
    do {                                                                     \
        checks++;                                                            \
        if (!(condition)) {                                                  \
            failures++;                                                      \
            printf("FAIL %s:%d: %s\n", __FILE__, __LINE__, #condition);      \
        }                                                                    \
    } while (0)

static void test_the_revision(void)
{
    const uint8_t ssd2677[3] = {0x07, 0xFF, 0xFF};
    CHECK(fos_ssd2677_answered(ssd2677, 3));
    CHECK(fos_ssd2677_answered(ssd2677, 1));
    /* A silent line (pulled up), a line held low, an SSD1677 (it has no
     * such register): the board before the change. */
    const uint8_t silent[3] = {0xFF, 0xFF, 0xFF};
    const uint8_t low[3] = {0x00, 0x00, 0x00};
    const uint8_t other[3] = {0x01, 0x07, 0x07};
    CHECK(!fos_ssd2677_answered(silent, 3));
    CHECK(!fos_ssd2677_answered(low, 3));
    CHECK(!fos_ssd2677_answered(other, 3));
    CHECK(!fos_ssd2677_answered(ssd2677, 0));
}

static void test_the_verdict(void)
{
    const uint8_t ssd2677[3] = {0x07, 0x01, 0x01};
    const uint8_t silent[3] = {0xFF, 0xFF, 0xFF};
    const uint8_t low[3] = {0x00, 0x00, 0x00};
    /* The register's answer stands whatever BUSY does. */
    CHECK(fos_ssd2677_verdict(ssd2677, 3, 1));
    CHECK(fos_ssd2677_verdict(ssd2677, 3, 0));
    CHECK(fos_ssd2677_verdict(ssd2677, 3, -1));
    /* A register that says nothing: BUSY resting high is the SSD2677
     * (busy low), low the SSD1677, a line nobody drives the board before. */
    CHECK(fos_ssd2677_verdict(silent, 3, 1));
    CHECK(fos_ssd2677_verdict(low, 3, 1));
    CHECK(!fos_ssd2677_verdict(silent, 3, 0));
    CHECK(!fos_ssd2677_verdict(low, 3, 0));
    CHECK(!fos_ssd2677_verdict(silent, 3, -1));
    CHECK(!fos_ssd2677_verdict(ssd2677, 0, -1));
    CHECK(fos_ssd2677_verdict(ssd2677, 0, 1));
}

static void test_the_waveforms(void)
{
    /* A full refresh's steps. */
    CHECK(fos_ssd2677_waveform(-5, false) == 0xE8);
    CHECK(fos_ssd2677_waveform(10, false) == 0xE8);
    CHECK(fos_ssd2677_waveform(11, false) == 0xEB);
    CHECK(fos_ssd2677_waveform(20, false) == 0xEB);
    CHECK(fos_ssd2677_waveform(21, false) == 0xEE);
    CHECK(fos_ssd2677_waveform(25, false) == 0xEE);
    CHECK(fos_ssd2677_waveform(30, false) == 0xEE);
    CHECK(fos_ssd2677_waveform(31, false) == 0xF1);
    CHECK(fos_ssd2677_waveform(60, false) == 0xF1);
    /* A partial update's. */
    CHECK(fos_ssd2677_waveform(0, true) == 0x08);
    CHECK(fos_ssd2677_waveform(15, true) == 0x0F);
    CHECK(fos_ssd2677_waveform(25, true) == 0x19);
    CHECK(fos_ssd2677_waveform(45, true) == 0x23);
    /* The frame rate they run at: 85 Hz for a partial update, the factory's
     * own for a full refresh. */
    CHECK(fos_ssd2677_frame_rate(true) == 0x05);
    CHECK(fos_ssd2677_frame_rate(false) == 0x08);
}

static void test_a_full_row(void)
{
    /* White pixels are 11, black 00, the leftmost pixel in the high bits. */
    const uint8_t now[3] = {0xFF, 0x00, 0x80};
    uint8_t out[6];
    memset(out, 0x5A, sizeof(out));
    fos_ssd2677_pack_row(now, NULL, out, 3);
    CHECK(out[0] == 0xFF && out[1] == 0xFF);
    CHECK(out[2] == 0x00 && out[3] == 0x00);
    CHECK(out[4] == 0xC0 && out[5] == 0x00);
    const uint8_t edges[1] = {0x81};
    fos_ssd2677_pack_row(edges, NULL, out, 1);
    CHECK(out[0] == 0xC0 && out[1] == 0x03);
    const uint8_t alternate[1] = {0xA5}; /* 1010 0101 */
    fos_ssd2677_pack_row(alternate, NULL, out, 1);
    CHECK(out[0] == 0xCC && out[1] == 0x33);
}

static void test_a_partial_row(void)
{
    /* Each pixel's old bit over its new one: white to black is 10, black to
     * white 01, unchanged 11 or 00. */
    const uint8_t before[2] = {0xFF, 0x00};
    const uint8_t now[2] = {0x00, 0xFF};
    uint8_t out[4];
    fos_ssd2677_pack_row(now, before, out, 2);
    CHECK(out[0] == 0xAA && out[1] == 0xAA);
    CHECK(out[2] == 0x55 && out[3] == 0x55);
    const uint8_t same[1] = {0xF0};
    fos_ssd2677_pack_row(same, same, out, 1);
    CHECK(out[0] == 0xFF && out[1] == 0x00);
    /* One pixel turned black, the third from the left. */
    const uint8_t was[1] = {0xFF};
    const uint8_t is[1] = {0xDF};
    fos_ssd2677_pack_row(is, was, out, 1);
    CHECK(out[0] == 0xFB && out[1] == 0xFF); /* 11 11 10 11 */
}

static void test_the_pulse_table(void)
{
    uint8_t lut[FOS_SSD2677_PULSE_LUT_BYTES];
    CHECK(!fos_ssd2677_pulse_lut(lut, 0));
    CHECK(!fos_ssd2677_pulse_lut(lut, 33));
    CHECK(fos_ssd2677_pulse_lut(lut, FOS_SSD2677_PULSE_FRAMES));
    const uint8_t header[7] = {0x00, 0x78, 0x78, 0x78, 0x78, 0x2C, 0x08};
    CHECK(memcmp(lut, header, sizeof(header)) == 0);
    for (int table = 0; table < 6; table++) {
        const uint8_t *group = lut + 7 + table * 88;
        CHECK(group[0] == 0xBF); /* 4 frames */
        CHECK(group[9] == 0xEF && group[10] == 0xEF);
    }
    /* VCOM, 00 and 11 held; 01 to white, 10 to black; the power mode's
     * group as it was. */
    CHECK(lut[7 + 0 * 88 + 1] == 0x7F);
    CHECK(lut[7 + 1 * 88 + 1] == 0x7F);
    CHECK(lut[7 + 4 * 88 + 1] == 0x7F);
    CHECK(lut[7 + 2 * 88 + 1] == 0xD5 && lut[7 + 2 * 88 + 2] == 0xD5);
    CHECK(lut[7 + 3 * 88 + 1] == 0xBA && lut[7 + 3 * 88 + 2] == 0xBA);
    CHECK(lut[7 + 5 * 88 + 1] == 0xFF);
    /* The other groups of VCOM's table say "off" (0x7F), the rest is 0xFF. */
    CHECK(lut[7 + 1 * 11 + 1] == 0x7F && lut[7 + 7 * 11 + 1] == 0x7F);
    CHECK(lut[7 + 88 + 11] == 0xFF && lut[FOS_SSD2677_PULSE_LUT_BYTES - 1] == 0xFF);
    /* The counter's calibrated bit order: 1, 2, 4, 8, 16 and 32 frames. */
    const uint8_t counts[6] = {0xEF, 0x7F, 0xBF, 0xFD, 0xFE, 0xF7};
    for (int i = 0; i < 6; i++) {
        CHECK(fos_ssd2677_pulse_lut(lut, 1u << i));
        CHECK(lut[7] == counts[i]);
    }
}

static void test_the_pulses(void)
{
    /* 16 x 2 pixels, white. */
    uint8_t glass[4] = {0xFF, 0xFF, 0xFF, 0xFF};
    uint8_t target[4], left[FOS_SSD2677_PULSE_PLANES][4];
    fos_ssd2677_pulses_t p = {.target = target, .row_bytes = 2, .rows = 2};
    for (int b = 0; b < FOS_SSD2677_PULSE_PLANES; b++) p.left[b] = left[b];
    fos_ssd2677_pulses_reset(&p, glass);
    CHECK(!fos_ssd2677_pulses_owed(&p));
    /* The same picture again owes nothing. */
    CHECK(!fos_ssd2677_pulses_retarget(&p, glass, 8, 8, 0));
    CHECK(!fos_ssd2677_pulses_owed(&p));

    /* The fourth pixel of the second row turns black. */
    uint8_t black[4] = {0xFF, 0xFF, 0xEF, 0xFF};
    CHECK(fos_ssd2677_pulses_retarget(&p, black, 8, 8, 0));
    CHECK(fos_ssd2677_pulses_owed(&p));
    CHECK(fos_ssd2677_pulses_left(&p, 3, 1) == 8);
    CHECK(fos_ssd2677_pulses_left(&p, 2, 1) == 0);
    CHECK(p.x0 == 0 && p.x1 == 1 && p.y0 == 1 && p.y1 == 2);
    /* Its row: that pixel 10 (towards black), the rest 11 (held white). */
    uint8_t out[4];
    fos_ssd2677_pulses_row(&p, 1, 0, 2, out);
    CHECK(out[0] == 0xFE && out[1] == 0xFF); /* 11 11 11 10, 11 11 11 11 */
    CHECK(out[2] == 0xFF && out[3] == 0xFF);

    /* Pulses run: one fewer each. */
    for (int i = 0; i < 3; i++) fos_ssd2677_pulses_advance(&p);
    CHECK(fos_ssd2677_pulses_left(&p, 3, 1) == 5);
    CHECK(fos_ssd2677_pulses_owed(&p));
    /* The same picture keeps what is left. */
    CHECK(!fos_ssd2677_pulses_retarget(&p, black, 8, 8, 0));
    CHECK(fos_ssd2677_pulses_left(&p, 3, 1) == 5);

    /* Back to white before it got there: a whole budget the other way, 01. */
    CHECK(fos_ssd2677_pulses_retarget(&p, glass, 8, 8, 0));
    CHECK(fos_ssd2677_pulses_left(&p, 3, 1) == 8);
    fos_ssd2677_pulses_row(&p, 1, 0, 1, out);
    CHECK(out[0] == 0xFD && out[1] == 0xFF); /* 11 11 11 01 */

    /* A second pixel, the first row's last: the box takes both in. */
    uint8_t both[4] = {0xFF, 0xFE, 0xFF, 0xFF};
    CHECK(fos_ssd2677_pulses_retarget(&p, both, 8, 8, 0));
    CHECK(p.x0 == 0 && p.x1 == 2 && p.y0 == 0 && p.y1 == 2);
    CHECK(fos_ssd2677_pulses_left(&p, 15, 0) == 8);
    CHECK(fos_ssd2677_pulses_left(&p, 3, 1) == 8); /* turned back to white: still owed */
    for (int i = 0; i < 7; i++) fos_ssd2677_pulses_advance(&p);
    CHECK(fos_ssd2677_pulses_left(&p, 15, 0) == 1 && fos_ssd2677_pulses_left(&p, 3, 1) == 1);
    fos_ssd2677_pulses_advance(&p);
    CHECK(!fos_ssd2677_pulses_owed(&p));
    CHECK(fos_ssd2677_pulses_left(&p, 15, 0) == 0 && fos_ssd2677_pulses_left(&p, 3, 1) == 0);
    /* Nothing left: every pixel held at its target. */
    fos_ssd2677_pulses_row(&p, 0, 0, 2, out);
    CHECK(out[0] == 0xFF && out[1] == 0xFF && out[2] == 0xFF && out[3] == 0xFC); /* 11 11 11 00 */
    fos_ssd2677_pulses_advance(&p); /* nothing owed: nothing happens */
    CHECK(!fos_ssd2677_pulses_owed(&p));

    /* The box shrinks as pixels finish. (15, 0) turns white and back to
     * black, so its 2 become 5; (3, 1) keeps its 2. */
    fos_ssd2677_pulses_retarget(&p, black, 2, 2, 0);
    uint8_t later[4] = {0x7F, 0xFE, 0xEF, 0xFF};
    fos_ssd2677_pulses_retarget(&p, later, 5, 5, 0);
    CHECK(fos_ssd2677_pulses_left(&p, 0, 0) == 5 && fos_ssd2677_pulses_left(&p, 3, 1) == 2);
    CHECK(fos_ssd2677_pulses_left(&p, 15, 0) == 5);
    fos_ssd2677_pulses_advance(&p);
    fos_ssd2677_pulses_advance(&p);
    CHECK(fos_ssd2677_pulses_left(&p, 3, 1) == 0);
    CHECK(p.x0 == 0 && p.x1 == 2 && p.y0 == 0 && p.y1 == 1);
    /* Budgets are five bits: more is 31. */
    fos_ssd2677_pulses_retarget(&p, glass, 40, 40, 0);
    CHECK(fos_ssd2677_pulses_left(&p, 0, 0) == 31);

    /* White and black budgets apart: (0, 0) and (3, 1) turn black, 11
     * pulses, and back to white, 3. */
    fos_ssd2677_pulses_reset(&p, glass);
    uint8_t mixed[4] = {0x7F, 0xFF, 0xEF, 0xFF};
    fos_ssd2677_pulses_retarget(&p, mixed, 3, 11, 0);
    CHECK(fos_ssd2677_pulses_left(&p, 0, 0) == 11 && fos_ssd2677_pulses_left(&p, 3, 1) == 11);
    uint8_t back[4] = {0xFF, 0xFF, 0xFF, 0xFF};
    fos_ssd2677_pulses_retarget(&p, back, 3, 11, 0);
    CHECK(fos_ssd2677_pulses_left(&p, 0, 0) == 3 && fos_ssd2677_pulses_left(&p, 3, 1) == 3);

    /* After a full refresh every pixel is deep: its first change gets the
     * first count, either way, and is no longer deep; the next is usual.
     * A pixel that stays keeps its deep bit. */
    uint8_t deep[4];
    memset(deep, 0xFF, sizeof(deep));
    p.deep = deep;
    fos_ssd2677_pulses_reset(&p, glass);
    CHECK(fos_ssd2677_pulses_retarget(&p, mixed, 3, 11, 24));
    CHECK(fos_ssd2677_pulses_left(&p, 0, 0) == 24 && fos_ssd2677_pulses_left(&p, 3, 1) == 24);
    CHECK(fos_ssd2677_pulses_left(&p, 1, 0) == 0);
    CHECK(deep[0] == 0x7F && deep[1] == 0xFF && deep[2] == 0xEF && deep[3] == 0xFF);
    fos_ssd2677_pulses_retarget(&p, back, 3, 11, 24);
    CHECK(fos_ssd2677_pulses_left(&p, 0, 0) == 3 && fos_ssd2677_pulses_left(&p, 3, 1) == 3);
    /* (1, 0) turns black for the first time: deep still. */
    uint8_t second[4] = {0xBF, 0xFF, 0xFF, 0xFF};
    fos_ssd2677_pulses_retarget(&p, second, 3, 11, 24);
    CHECK(fos_ssd2677_pulses_left(&p, 1, 0) == 24 && deep[0] == 0x3F);
    /* A count over five bits is 31. */
    deep[3] = 0xFF;
    uint8_t last[4] = {0xBF, 0xFF, 0xFF, 0xFE};
    fos_ssd2677_pulses_retarget(&p, last, 3, 11, 50);
    CHECK(fos_ssd2677_pulses_left(&p, 15, 1) == 31);
    p.deep = NULL;
}

/* The whole stream of the next pulse, as the driver sends it. */
static void stream_of(const fos_ssd2677_pulses_t *p, uint8_t *out)
{
    for (size_t y = 0; y < p->rows; y++) fos_ssd2677_pulses_row(p, y, 0, p->row_bytes, out + y * 2 * p->row_bytes);
}

/* What the driver's reuse of the controller's RAM stands on: the next
 * pulse's stream is the last one's unless a target turned (retarget says so)
 * or a pixel finished (advance says so). */
static void test_the_stream_stays(void)
{
    uint8_t glass[4] = {0xFF, 0xFF, 0xFF, 0xFF};
    uint8_t target[4], left[FOS_SSD2677_PULSE_PLANES][4];
    fos_ssd2677_pulses_t p = {.target = target, .row_bytes = 2, .rows = 2};
    for (int b = 0; b < FOS_SSD2677_PULSE_PLANES; b++) p.left[b] = left[b];
    fos_ssd2677_pulses_reset(&p, glass);
    CHECK(!fos_ssd2677_pulses_advance(&p)); /* nothing owed: nothing finished */

    /* (0, 0) turns black with 3 pulses; then (3, 1) with 5, a pulse later. */
    uint8_t one[4] = {0x7F, 0xFF, 0xFF, 0xFF}, two[4] = {0x7F, 0xFF, 0xEF, 0xFF};
    uint8_t sent[8], now[8];
    CHECK(fos_ssd2677_pulses_retarget(&p, one, 3, 3, 0));
    stream_of(&p, sent);
    CHECK(!fos_ssd2677_pulses_advance(&p)); /* 2 left */
    stream_of(&p, now);
    CHECK(memcmp(sent, now, sizeof(now)) == 0);
    CHECK(fos_ssd2677_pulses_retarget(&p, two, 5, 5, 0));
    stream_of(&p, now);
    CHECK(memcmp(sent, now, sizeof(now)) != 0);
    memcpy(sent, now, sizeof(sent));
    CHECK(!fos_ssd2677_pulses_advance(&p)); /* 1 and 4 left */
    stream_of(&p, now);
    CHECK(memcmp(sent, now, sizeof(now)) == 0);
    /* (0, 0) finishes: it goes back to held, the stream is another. */
    CHECK(fos_ssd2677_pulses_advance(&p));
    CHECK(fos_ssd2677_pulses_left(&p, 0, 0) == 0 && fos_ssd2677_pulses_left(&p, 3, 1) == 3);
    stream_of(&p, now);
    CHECK(memcmp(sent, now, sizeof(now)) != 0);
    CHECK(now[0] == 0x3F); /* 00 11 11 11: held black */
    memcpy(sent, now, sizeof(sent));
    for (int i = 0; i < 2; i++) {
        CHECK(!fos_ssd2677_pulses_advance(&p));
        stream_of(&p, now);
        CHECK(memcmp(sent, now, sizeof(now)) == 0);
    }
    /* The last pixel's last pulse; then nothing is owed and nothing finishes. */
    CHECK(fos_ssd2677_pulses_advance(&p));
    CHECK(!fos_ssd2677_pulses_owed(&p));
    CHECK(!fos_ssd2677_pulses_advance(&p));
    /* The same picture again turns nothing: the stream stays. */
    stream_of(&p, sent);
    CHECK(!fos_ssd2677_pulses_retarget(&p, two, 5, 5, 0));
    stream_of(&p, now);
    CHECK(memcmp(sent, now, sizeof(now)) == 0);
}

int main(void)
{
    test_the_revision();
    test_the_verdict();
    test_the_waveforms();
    test_a_full_row();
    test_a_partial_row();
    test_the_pulse_table();
    test_the_pulses();
    test_the_stream_stays();
    printf("%d checks, %d failures\n", checks, failures);
    return failures ? 1 : 0;
}
