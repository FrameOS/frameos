/*
 * Host tests for the cloud check-in of a board without PSRAM
 * (fos_checkin.c, docs/cloud-frames.md "A board without PSRAM"). Pure: no IDF.
 *
 * Build and run (from the repository root):
 *
 *   cc -std=c11 -Wall -Wextra -Werror -O2 -Iembedded/esp32/main \
 *      embedded/esp32/main/fos_checkin.c embedded/esp32/main/tests/test_fos_checkin.c \
 *      -o /tmp/test_fos_checkin && /tmp/test_fos_checkin
 *
 * (the ESP32 job of .github/workflows/e2e-docker.yml and
 * backend/app/tasks/tests/test_esp32_checkin.py run exactly that.)
 */
#include <stdio.h>

#include "fos_checkin.h"

static int g_failures = 0;
static int g_checks = 0;

#define CHECK(cond, ...)                                                       \
    do {                                                                       \
        g_checks++;                                                            \
        if (!(cond)) {                                                         \
            g_failures++;                                                      \
            printf("FAIL %s:%d: ", __func__, __LINE__);                        \
            printf(__VA_ARGS__);                                               \
            printf("\n");                                                      \
        }                                                                      \
    } while (0)

#define S(n) ((int64_t)(n) * 1000000LL)
#define MS(n) ((int64_t)(n) * 1000LL)

static void test_due(void)
{
    CHECK(fos_checkin_due(S(5), -1, false), "the boot's first pass checks in");
    CHECK(!fos_checkin_due(S(5), -1, true), "not while someone presses or taps");
    CHECK(!fos_checkin_due(S(100), S(50), false), "not within a minute of the last");
    CHECK(!fos_checkin_due(S(109), S(50), false), "59 s is still within the gap");
    CHECK(fos_checkin_due(S(110), S(50), false), "a minute after the last, again");
    CHECK(!fos_checkin_due(S(500), S(50), true), "a hold puts off even an overdue one");
}

static void test_progress(void)
{
    const int64_t opened = S(10);
    CHECK(fos_checkin_progress(false, -1, 0, false, S(12), opened, 0) == FOS_CHECKIN_WAITING,
          "no ready frame yet: waiting");
    CHECK(fos_checkin_progress(true, 0, 0, false, S(13), opened, S(13) - MS(200)) == FOS_CHECKIN_WAITING,
          "nothing queued, but the settle after ready has not passed");
    CHECK(fos_checkin_progress(true, 0, 0, false, S(13), opened, S(13) - MS(1500)) == FOS_CHECKIN_DRAINED,
          "nothing queued and quiet for the settle: drained");
    CHECK(fos_checkin_progress(true, 3, 2, false, S(15), opened, S(12)) == FOS_CHECKIN_WAITING,
          "two of three queued verbs handled: waiting");
    CHECK(fos_checkin_progress(true, 3, 3, false, S(15), opened, S(15) - MS(100)) == FOS_CHECKIN_WAITING,
          "the last verb just came: settle first");
    CHECK(fos_checkin_progress(true, 3, 4, false, S(17), opened, S(15)) == FOS_CHECKIN_DRAINED,
          "a verb sent while open counts too: drained once quiet");
    CHECK(fos_checkin_progress(true, 1, 1, true, S(20), opened, S(12)) == FOS_CHECKIN_WAITING,
          "a scene payload's ack still owed: the socket stays");
    CHECK(fos_checkin_progress(true, -1, 0, false, S(20), opened, S(12)) == FOS_CHECKIN_WAITING,
          "ready without a count is not drained");
    CHECK(fos_checkin_progress(false, -1, 0, false, opened + FOS_CHECKIN_BUDGET_US, opened, 0) ==
              FOS_CHECKIN_TIMED_OUT,
          "a hub that never answers: the budget ends it");
    CHECK(fos_checkin_progress(true, 1, 1, true, opened + FOS_CHECKIN_BUDGET_US + 1, opened, S(11)) ==
              FOS_CHECKIN_TIMED_OUT,
          "work owed past the budget: closed anyway, the next pull goes first");
    CHECK(fos_checkin_progress(true, 0, 0, false, opened + FOS_CHECKIN_BUDGET_US, opened, S(11)) ==
              FOS_CHECKIN_DRAINED,
          "drained wins over the budget at the same moment");
}

static void test_queue_through(void)
{
    CHECK(!fos_checkin_queue_through(-1, 0, false), "no ready frame: not through");
    CHECK(fos_checkin_queue_through(0, 0, false), "nothing queued: through");
    CHECK(!fos_checkin_queue_through(3, 1, false), "a switch first, two more behind it");
    CHECK(fos_checkin_queue_through(3, 3, false), "all three handled");
    CHECK(!fos_checkin_queue_through(3, 3, true), "an SD reply still streaming");
}

static void test_back_in(void)
{
    CHECK(fos_checkin_back_in_seconds(0) == 60, "a pass that comes straight round: the gap");
    CHECK(fos_checkin_back_in_seconds(30) == 60, "under the gap: the gap");
    CHECK(fos_checkin_back_in_seconds(300) == 300, "the plan's five minutes as they are");
    CHECK(fos_checkin_back_in_seconds(86400) == 86400, "a day as it is");
}

static void test_dial_memory(void)
{
    const size_t psram_floor = 128 * 1024, internal_floor = 24 * 1024, block_floor = 12 * 1024;
    CHECK(!fos_checkin_dial_memory_ok(false, 90 * 1024, 40 * 1024, 0, psram_floor, internal_floor, block_floor),
          "a PSRAM board with its PSRAM gone does not dial");
    CHECK(fos_checkin_dial_memory_ok(false, 30 * 1024, 14 * 1024, 4 << 20, psram_floor, internal_floor,
                                     block_floor),
          "a PSRAM board dials on its own floors");
    CHECK(fos_checkin_dial_memory_ok(true, 73 * 1024, 37 * 1024, 0, psram_floor, internal_floor, block_floor),
          "a classic ESP32 at #1217's idle numbers dials: no PSRAM asked of it");
    CHECK(!fos_checkin_dial_memory_ok(true, 40 * 1024, 37 * 1024, 0, psram_floor, internal_floor, block_floor),
          "too little internal RAM for a handshake on that heap");
    CHECK(!fos_checkin_dial_memory_ok(true, 73 * 1024, 16 * 1024, 0, psram_floor, internal_floor, block_floor),
          "no block for a 16 KB record");
}

int main(void)
{
    test_due();
    test_progress();
    test_queue_through();
    test_back_in();
    test_dial_memory();
    printf("%d checks, %d failures\n", g_checks, g_failures);
    return g_failures == 0 ? 0 : 1;
}
