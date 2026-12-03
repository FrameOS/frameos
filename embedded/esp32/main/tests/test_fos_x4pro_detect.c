/*
 * Host tests for which controller an XTEINK X4 Pro's glass has, from what
 * the two probe passes read (components/frameos_display/xteink_x4pro_detect.c;
 * FreeInk's XteinkDetect.cpp is the model).
 *
 * Build and run (from embedded/esp32/):
 *
 *   cc -std=c11 -Wall -Wextra -Werror -O2 -Icomponents/frameos_display/include \
 *      components/frameos_display/xteink_x4pro_detect.c main/tests/test_fos_x4pro_detect.c \
 *      -o /tmp/test_fos_x4pro_detect && /tmp/test_fos_x4pro_detect
 *
 * (backend/app/tasks/tests/test_esp32_x4pro.py does exactly that in CI.)
 */
#include <stdio.h>
#include <string.h>

#include "xteink_x4pro.h"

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

static void test_an_ultrachip_answers(void)
{
    /* Idle status (BUSY_N 1), a revision that varies. */
    const uint8_t uc8279[5] = {0x00, 0x00, 0x67, 0x12, 0x34};
    CHECK(fos_x4pro_pass_matches(uc8279, 0x13));
    /* Stuck lines and a busy controller are no answer. */
    CHECK(!fos_x4pro_pass_matches(uc8279, 0x00));
    CHECK(!fos_x4pro_pass_matches(uc8279, 0xFF));
    CHECK(!fos_x4pro_pass_matches(uc8279, 0x12));
    /* A floating data line reads one level five times. */
    const uint8_t floating[5] = {0xFF, 0xFF, 0xFF, 0xFF, 0xFF};
    CHECK(!fos_x4pro_pass_matches(floating, 0x13));
}

static void test_stock_ids(void)
{
    const uint8_t uc8179[5] = {0x00, 0x00, 0x40, 0x00, 0x00};
    const uint8_t uc8279[5] = {0x00, 0x00, 0x69, 0x00, 0x00};
    const uint8_t unknown[5] = {0x00, 0x00, 0x55, 0x00, 0x00};
    const uint8_t not_zero[5] = {0x01, 0x00, 0x40, 0x00, 0x00};
    CHECK(fos_x4pro_stock_id(uc8179));
    CHECK(fos_x4pro_stock_id(uc8279));
    CHECK(!fos_x4pro_stock_id(unknown));
    CHECK(!fos_x4pro_stock_id(not_zero));
}

static void test_the_second_reset(void)
{
    const uint8_t answered[5] = {0x00, 0x00, 0x67, 0x12, 0x34};
    const uint8_t stock_busy[5] = {0x00, 0x00, 0x01, 0x00, 0x00};
    const uint8_t silent[5] = {0xFF, 0xFF, 0xFF, 0xFF, 0xFF};
    CHECK(fos_x4pro_second_reset_ms(answered, 0x13) == 50);
    /* A stock id behind a busy status still gets the stock reset. */
    CHECK(fos_x4pro_second_reset_ms(stock_busy, 0x00) == 50);
    CHECK(fos_x4pro_second_reset_ms(silent, 0xFF) == 1);
}

static void test_the_verdict(void)
{
    const uint8_t uc8279[5] = {0x00, 0x00, 0x67, 0x12, 0x34};
    const uint8_t uc8179[5] = {0x00, 0x00, 0x40, 0x56, 0x78};
    const uint8_t other_uc[5] = {0x00, 0x00, 0x55, 0x56, 0x78};
    const uint8_t silent[5] = {0xFF, 0xFF, 0xFF, 0xFF, 0xFF};
    const uint8_t zeros[5] = {0x00, 0x00, 0x00, 0x00, 0x00};
    /* Two passes that agree. */
    CHECK(fos_x4pro_verdict(uc8279, 0x13, uc8279, 0x13) == FOS_X4PRO_UC8279);
    CHECK(fos_x4pro_verdict(uc8179, 0x13, uc8179, 0x13) == FOS_X4PRO_UC8179);
    /* A confirmed UltraChip part of no known id: FreeInk's UC8179. */
    CHECK(fos_x4pro_verdict(other_uc, 0x13, other_uc, 0x13) == FOS_X4PRO_UC8179);
    /* Passes that disagree are no answer: the SSD1677. */
    CHECK(fos_x4pro_verdict(uc8279, 0x13, uc8179, 0x13) == FOS_X4PRO_SSD1677);
    /* One pass that answered is not enough without a stock id. */
    CHECK(fos_x4pro_verdict(other_uc, 0x13, other_uc, 0x00) == FOS_X4PRO_SSD1677);
    /* A stock id read the same twice is, whatever the status said. */
    const uint8_t stock[5] = {0x00, 0x00, 0x02, 0x00, 0x00};
    CHECK(fos_x4pro_verdict(stock, 0x00, stock, 0xFF) == FOS_X4PRO_UC8279);
    /* An SSD1677 does not answer these commands. */
    CHECK(fos_x4pro_verdict(silent, 0xFF, silent, 0xFF) == FOS_X4PRO_SSD1677);
    CHECK(fos_x4pro_verdict(zeros, 0x00, zeros, 0x00) == FOS_X4PRO_SSD1677);
}

static void test_panel_names(void)
{
    CHECK(strcmp(fos_x4pro_panel_name(FOS_X4PRO_SSD1677), "EPD_4in26") == 0);
    CHECK(strcmp(fos_x4pro_panel_name(FOS_X4PRO_UC8179), "EPD_4in26_UC8179") == 0);
    CHECK(strcmp(fos_x4pro_panel_name(FOS_X4PRO_UC8279), "EPD_4in26_UC8279") == 0);
}

int main(void)
{
    test_an_ultrachip_answers();
    test_stock_ids();
    test_the_second_reset();
    test_the_verdict();
    test_panel_names();
    printf("%d checks, %d failures\n", checks, failures);
    return failures ? 1 : 0;
}
