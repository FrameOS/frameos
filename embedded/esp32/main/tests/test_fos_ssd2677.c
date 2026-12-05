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

int main(void)
{
    test_the_revision();
    test_the_verdict();
    test_the_waveforms();
    test_a_full_row();
    test_a_partial_row();
    printf("%d checks, %d failures\n", checks, failures);
    return failures ? 1 : 0;
}
