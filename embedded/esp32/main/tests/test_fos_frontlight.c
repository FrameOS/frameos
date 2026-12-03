/*
 * Host tests for a frontlight's duty (main/fos_frontlight.c).
 *
 * Build and run (from embedded/esp32/):
 *
 *   cc -std=c11 -Wall -Wextra -Werror -O2 -Imain main/fos_frontlight.c \
 *      main/tests/test_fos_frontlight.c -o /tmp/test_fos_frontlight && /tmp/test_fos_frontlight
 *
 * (backend/app/tasks/tests/test_esp32_x4pro.py does exactly that in CI.)
 */
#include <stdio.h>

#include "fos_frontlight.h"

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

int main(void)
{
    /* Off is off, full is full. */
    CHECK(fos_frontlight_duty(0) == 0);
    CHECK(fos_frontlight_duty(100) == FOS_FRONTLIGHT_DUTY_MAX);
    /* The square curve: a fifth is a twenty-fifth of the duty, half a
     * quarter, and the lowest step that is on is never 0. */
    CHECK(fos_frontlight_duty(20) == 41);
    CHECK(fos_frontlight_duty(50) == 256);
    CHECK(fos_frontlight_duty(1) == 1);
    /* Out of range is held to it. */
    CHECK(fos_frontlight_duty(250) == FOS_FRONTLIGHT_DUTY_MAX);
    CHECK(fos_frontlight_duty(-5) == 0);
    printf("%d checks, %d failures\n", checks, failures);
    return failures ? 1 : 0;
}
