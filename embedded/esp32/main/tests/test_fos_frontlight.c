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

/* The cool string's duty and the warm one's. */
static int both(int level, int warmth, int cool, int warm)
{
    return fos_frontlight_duty(level, warmth, 0) == cool && fos_frontlight_duty(level, warmth, 1) == warm;
}

int main(void)
{
    const int max = FOS_FRONTLIGHT_DUTY_MAX;
    /* Off is off; full and neutral is both strings full. */
    CHECK(both(0, 50, 0, 0));
    CHECK(both(100, 50, max, max));
    /* The ends of the warmth are one string alone. */
    CHECK(both(100, 0, max, 0));
    CHECK(both(100, 100, 0, max));
    /* Between the middle and an end, that end's string stays at the level
     * and the other dims: at 75 the cool one is at half, a quarter of the
     * duty on the square curve. */
    CHECK(both(100, 75, 256, max));
    CHECK(both(100, 25, max, 256));
    /* The square curve: a fifth is a twenty-fifth of the duty, and the
     * lowest step that is on is never 0. */
    CHECK(both(20, 50, 41, 41));
    CHECK(both(1, 50, 1, 1));
    /* Out of range is held to it. */
    CHECK(both(250, -5, max, 0));
    CHECK(both(-5, 250, 0, 0));
    /* A key turns it off from any level, and on again at the one it had;
     * one that was never on comes on at half. */
    CHECK(fos_frontlight_toggled(10, 10) == 0);
    CHECK(fos_frontlight_toggled(0, 10) == 10);
    CHECK(fos_frontlight_toggled(0, 0) == 50);
    printf("%d checks, %d failures\n", checks, failures);
    return failures ? 1 : 0;
}
