/*
 * Host tests for a frontlight's duties (main/fos_frontlight.c).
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
    uint16_t cool = 0, warm = 0;
    /* Off is off, whatever the warmth. */
    fos_frontlight_duties(0, 50, &cool, &warm);
    CHECK(cool == 0 && warm == 0);
    /* Full and neutral: both strings at full. */
    fos_frontlight_duties(100, 50, &cool, &warm);
    CHECK(cool == FOS_FRONTLIGHT_DUTY_MAX && warm == FOS_FRONTLIGHT_DUTY_MAX);
    /* The ends: one string alone. */
    fos_frontlight_duties(100, 0, &cool, &warm);
    CHECK(cool == FOS_FRONTLIGHT_DUTY_MAX && warm == 0);
    fos_frontlight_duties(100, 100, &cool, &warm);
    CHECK(cool == 0 && warm == FOS_FRONTLIGHT_DUTY_MAX);
    /* Three quarters warm: the warm string at the level, the cool at half. */
    fos_frontlight_duties(100, 75, &cool, &warm);
    CHECK(warm == FOS_FRONTLIGHT_DUTY_MAX && cool == 256);
    /* The square curve: a fifth is a twenty-fifth of the duty, and the
     * lowest step that is on is never 0. */
    fos_frontlight_duties(20, 50, &cool, &warm);
    CHECK(cool == 41 && warm == 41);
    fos_frontlight_duties(1, 50, &cool, &warm);
    CHECK(cool == 1 && warm == 1);
    /* Out of range is held to it. */
    fos_frontlight_duties(250, -5, &cool, &warm);
    CHECK(cool == FOS_FRONTLIGHT_DUTY_MAX && warm == 0);
    printf("%d checks, %d failures\n", checks, failures);
    return failures ? 1 : 0;
}
