/*
 * Host tests for the deep-sleep button-wake decisions (fos_wake.c). No IDF,
 * no mocks: the file is pure bit arithmetic on purpose, so a laptop compiler
 * can check it.
 *
 * Build and run (from embedded/esp32/):
 *
 *   cc -std=c11 -Wall -Wextra -Werror -O2 -Imain \
 *      main/fos_wake.c main/tests/test_fos_wake.c \
 *      -o /tmp/test_fos_wake && /tmp/test_fos_wake
 *
 * (backend/app/tasks/tests/test_esp32_wake.py does exactly that in CI.)
 *
 * The cases come from the boards this ships on: the Seeed reTerminal E10xx
 * keys on GPIO 3/4/5 (all RTC IOs on the S3), the TRMNL OG button on GPIO 2
 * (inside the C3's GPIO0-5 wake window), and the CrowPanel's five keys —
 * plus the two ways arming goes wrong: a pin the chip cannot wake from, and
 * a key still held down at the moment the frame goes to sleep.
 */
#include <stdio.h>

#include "fos_wake.h"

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

/* ESP32-S3: GPIO0-21 are RTC IOs. ESP32-C3: only GPIO0-5 wake from deep sleep. */
#define S3_RTC_MASK ((1ULL << 22) - 1)
#define C3_WAKE_MASK ((1ULL << 6) - 1)
#define BIT_(n) (1ULL << (n))

static void test_arms_every_rtc_capable_button(void)
{
    const int e10xx[] = {3, 4, 5};
    uint64_t skipped = 0xFF;
    uint64_t armed = fos_wake_button_mask(e10xx, 3, S3_RTC_MASK, 0, &skipped);
    CHECK(armed == (BIT_(3) | BIT_(4) | BIT_(5)), "E10xx keys must all arm: got 0x%llx",
          (unsigned long long)armed);
    CHECK(skipped == 0, "nothing skipped on the E10xx: got 0x%llx", (unsigned long long)skipped);

    const int trmnl[] = {2};
    armed = fos_wake_button_mask(trmnl, 1, C3_WAKE_MASK, 0, &skipped);
    CHECK(armed == BIT_(2), "TRMNL GPIO 2 is inside the C3 wake window");
    CHECK(skipped == 0, "C3 GPIO 2 must not be skipped");

    const int crowpanel[] = {2, 1, 4, 5, 6};
    armed = fos_wake_button_mask(crowpanel, 5, S3_RTC_MASK, 0, &skipped);
    CHECK(armed == (BIT_(1) | BIT_(2) | BIT_(4) | BIT_(5) | BIT_(6)),
          "CrowPanel keys all sit on RTC IOs: got 0x%llx", (unsigned long long)armed);
}

static void test_skips_pins_the_chip_cannot_wake_from(void)
{
    /* A button wired to GPIO 38 (an S3 digital-only pad) cannot be a wake
     * source; the frame must still arm the ones that can, and say which it
     * left out so the log explains why that key does nothing while asleep. */
    const int mixed[] = {3, 38};
    uint64_t skipped = 0;
    uint64_t armed = fos_wake_button_mask(mixed, 2, S3_RTC_MASK, 0, &skipped);
    CHECK(armed == BIT_(3), "GPIO 3 arms even when GPIO 38 cannot");
    CHECK(skipped == BIT_(38), "GPIO 38 is reported as skipped: got 0x%llx",
          (unsigned long long)skipped);

    /* C3: GPIO 9 (the BOOT button on many C3 boards) is outside 0-5. */
    const int c3_boot[] = {9};
    armed = fos_wake_button_mask(c3_boot, 1, C3_WAKE_MASK, 0, &skipped);
    CHECK(armed == 0, "C3 GPIO 9 cannot wake the chip");
    CHECK(skipped == BIT_(9), "and is reported as skipped");

    /* Garbage pins (unset slots, a corrupt spec) are neither armed nor
     * reported — there is no bit to report them under. */
    const int garbage[] = {-1, 64, 200};
    armed = fos_wake_button_mask(garbage, 3, S3_RTC_MASK, 0, &skipped);
    CHECK(armed == 0 && skipped == 0, "out-of-range pins are ignored outright");

    CHECK(fos_wake_button_mask(NULL, 0, S3_RTC_MASK, 0, NULL) == 0,
          "no buttons, nothing armed, NULL out pointer tolerated");
}

static void test_held_button_sits_the_sleep_out(void)
{
    /* Any-low wake + a key held at sleep time = an instant wake and a
     * render-sleep-render loop for as long as the finger stays. The held key
     * is skipped for this sleep only; the other keys still work. */
    const int e10xx[] = {3, 4, 5};
    uint64_t skipped = 0;
    uint64_t armed = fos_wake_button_mask(e10xx, 3, S3_RTC_MASK, BIT_(4), &skipped);
    CHECK(armed == (BIT_(3) | BIT_(5)), "held GPIO 4 must not arm: got 0x%llx",
          (unsigned long long)armed);
    CHECK(skipped == BIT_(4), "held GPIO 4 is reported as skipped");

    armed = fos_wake_button_mask(e10xx, 3, S3_RTC_MASK, BIT_(3) | BIT_(4) | BIT_(5), &skipped);
    CHECK(armed == 0, "every key held: nothing armed, the timer alone wakes the frame");
}

static void test_touch_wakes_only_a_controller_the_sleep_keeps_up(void)
{
    const uint64_t spi = FOS_WAKE_S3_VDD_SPI_PADS;
    /* The touch_pins of the boards in fos_board.c. The reTerminal Sticky's
     * GT911 is held by its supply switch (GPIO42) and reset (GPIO41), both
     * pads on VDD3P3_CPU, which deep sleep keeps: a finger wakes it. */
    CHECK(fos_wake_touch_plan(41, 42, spi) == FOS_WAKE_TOUCH_HELD, "the Sticky's GT911 stays up asleep");
    /* The E1003's resets on GPIO48, a pad on VDD_SPI: the sleep must keep
     * that supply up, or the reset falls and the controller lets go of its
     * line. */
    CHECK(fos_wake_touch_plan(48, -1, spi) == FOS_WAKE_TOUCH_VDD_SPI, "the E1003's GT911 needs VDD_SPI kept");
    CHECK(fos_wake_touch_plan(47, -1, spi) == FOS_WAKE_TOUCH_VDD_SPI, "GPIO47 is the same supply as 48");
    CHECK(fos_wake_touch_plan(-1, 33, spi) == FOS_WAKE_TOUCH_VDD_SPI, "a supply switch on a PSRAM pad too");
    CHECK(fos_wake_touch_plan(41, 48, spi) == FOS_WAKE_TOUCH_VDD_SPI, "one line on VDD_SPI is enough to need it");
    /* The AMOLED 1.75's CST9217 resets on GPIO40; the Sunton's GT911 on 38. */
    CHECK(fos_wake_touch_plan(40, -1, spi) == FOS_WAKE_TOUCH_HELD, "GPIO40 keeps its supply");
    CHECK(fos_wake_touch_plan(38, -1, spi) == FOS_WAKE_TOUCH_HELD, "GPIO38 keeps its supply");
    /* Nothing to hold: a controller wired to the rail with no reset line. */
    CHECK(fos_wake_touch_plan(-1, -1, spi) == FOS_WAKE_TOUCH_HELD, "no reset, no switch: nothing to lose");
    CHECK(fos_wake_touch_plan(64, -1, spi) == FOS_WAKE_TOUCH_NONE, "a pin past GPIO63 is no pad to hold");
    CHECK(fos_wake_touch_plan(48, 64, spi) == FOS_WAKE_TOUCH_NONE, "a line past GPIO63 wins over VDD_SPI");
    uint64_t pads = 0;
    for (int pin = 26; pin <= 37; pin++) pads |= BIT_(pin);
    pads |= BIT_(47) | BIT_(48);
    CHECK(FOS_WAKE_S3_VDD_SPI_PADS == pads, "GPIO26-37 and 47-48, nothing else: got 0x%llx",
          (unsigned long long)FOS_WAKE_S3_VDD_SPI_PADS);
}

static void test_wake_status_maps_back_to_a_button(void)
{
    const int e10xx[] = {3, 4, 5};
    CHECK(fos_wake_button_index(e10xx, 3, BIT_(4)) == 1, "GPIO 4 latched → LEFT (index 1)");
    CHECK(fos_wake_button_index(e10xx, 3, BIT_(5)) == 2, "GPIO 5 latched → RIGHT (index 2)");
    /* Two keys latched at once (a chord, or bounce across the sample): the
     * lowest GPIO wins, deterministically. */
    CHECK(fos_wake_button_index(e10xx, 3, BIT_(5) | BIT_(3)) == 0,
          "a multi-pin status resolves to the lowest configured pin");
    /* Order in the spec must not matter — the CrowPanel lists 2 before 1. */
    const int crowpanel[] = {2, 1, 4, 5, 6};
    CHECK(fos_wake_button_index(crowpanel, 5, BIT_(1) | BIT_(2)) == 1,
          "lowest pin wins regardless of spec order");
    /* A status naming a pin no button owns is not a button wake. */
    CHECK(fos_wake_button_index(e10xx, 3, BIT_(21)) == -1,
          "a foreign pin in the status is not a button");
    CHECK(fos_wake_button_index(e10xx, 3, 0) == -1, "an empty status is not a button");
    CHECK(fos_wake_button_index(NULL, 0, BIT_(3)) == -1, "no buttons configured");
}

static void test_an_edge_stamp_widens_against_the_render_tasks_clock(void)
{
    /* A tap 30 s into a render: the stamp is from the button task, the
     * reading from the render task when it drains the queue. */
    CHECK(fos_wake_edge_at_ms(1000, 31000) == 1000, "an edge from 30 s ago reads as then");
    CHECK(fos_wake_edge_at_ms(31000, 31000) == 31000, "an edge from this instant reads as now");
    /* The clock passed 2^32 ms (49.7 days of uptime) between the edge and
     * the drain: the 32-bit difference still says how long ago. */
    int64_t wrap = (int64_t)1 << 32;
    CHECK(fos_wake_edge_at_ms((uint32_t)(wrap - 500), wrap + 29500) == wrap - 500,
          "a stamp from before the wrap is 30 s old, not 49 days young");
    /* Deep into uptime, no wrap between the two readings. */
    int64_t late = wrap * 3 + 123456;
    CHECK(fos_wake_edge_at_ms((uint32_t)(late - 2000), late) == late - 2000,
          "a 2 s old edge after three wraps");
}

/* 2026, Europe/Brussels: CET (+60) until 29 March 01:00 UTC, CEST (+120)
 * until 25 October 01:00 UTC, CET after. */
#define EU_SPRING_2026 1774746000LL
#define EU_AUTUMN_2026 1792890000LL
static int offset_utc(int64_t t) { (void)t; return 0; }
static int offset_india(int64_t t) { (void)t; return 330; }
static int offset_brussels(int64_t t)
{
    return (t >= EU_SPRING_2026 && t < EU_AUTUMN_2026) ? 120 : 60;
}

static void test_wake_schedule_aligns_to_the_local_clock(void)
{
    const int64_t at_1015_utc = 1792318500LL; /* 2026-10-18 10:15:00 UTC */
    /* UTC: the boundaries the firmware always used. */
    CHECK(fos_wake_aligned_sleep_seconds(at_1015_utc, 3600, offset_utc) == 2700, "UTC hourly");
    CHECK(fos_wake_aligned_sleep_seconds(at_1015_utc, 300, offset_utc) == 300,
          "on a 5 min boundary the wake is a whole interval away, never 0");
    CHECK(fos_wake_aligned_sleep_seconds(at_1015_utc, 86400, offset_utc) == 49500, "UTC daily");
    CHECK(fos_wake_aligned_sleep_seconds(at_1015_utc, 3600, NULL) == 2700, "NULL offset = UTC");
    CHECK(fos_wake_aligned_sleep_seconds(at_1015_utc, 0, offset_utc) == 1, "interval 0 counts as 1");

    /* 15:45 in India (+5:30): the local hour is 15 min away, UTC's 45. */
    CHECK(fos_wake_aligned_sleep_seconds(at_1015_utc, 3600, offset_india) == 900,
          "IST hourly: got %u", fos_wake_aligned_sleep_seconds(at_1015_utc, 3600, offset_india));
    CHECK(fos_wake_aligned_sleep_seconds(at_1015_utc, 86400, offset_india) == 29700,
          "IST daily wakes at local midnight");

    /* 12:15 CEST: a daily frame wakes at local midnight, not 02:00. */
    CHECK(fos_wake_aligned_sleep_seconds(at_1015_utc, 86400, offset_brussels) == 42300,
          "Brussels daily: got %u", fos_wake_aligned_sleep_seconds(at_1015_utc, 86400, offset_brussels));
}

static void test_wake_schedule_across_a_dst_change(void)
{
    /* 00:30 CEST on 25 October; the clocks fall back at 03:00 CEST. The next
     * local midnight is 26 October 00:00 CET = 25 October 23:00 UTC. */
    int64_t now = 1792881000LL; /* 2026-10-24 22:30 UTC */
    uint32_t got = fos_wake_aligned_sleep_seconds(now, 86400, offset_brussels);
    CHECK(got == 88200, "daily across fall-back sleeps 24.5 h: got %u", got);

    /* 02:30 CEST, half an hour before the fall-back: the clock shows 02:00
     * CET at 01:00 UTC, which is the next top of the hour. */
    now = EU_AUTUMN_2026 - 1800;
    got = fos_wake_aligned_sleep_seconds(now, 3600, offset_brussels);
    CHECK(got == 1800, "hourly onto the repeated 02:00: got %u", got);

    /* 00:30 CET on 29 March; the clocks spring forward at 02:00 CET. The
     * next local midnight is 30 March 00:00 CEST = 29 March 22:00 UTC. */
    now = 1774740600LL; /* 2026-03-28 23:30 UTC */
    got = fos_wake_aligned_sleep_seconds(now, 86400, offset_brussels);
    CHECK(got == 81000, "daily across spring-forward sleeps 22.5 h: got %u", got);

    /* 01:30 CET: 02:00 never shows; 03:00 CEST does, at 01:00 UTC. */
    now = EU_SPRING_2026 - 1800;
    got = fos_wake_aligned_sleep_seconds(now, 3600, offset_brussels);
    CHECK(got == 1800, "hourly over the skipped hour: got %u", got);

    /* Short intervals right at the change stay short. */
    got = fos_wake_aligned_sleep_seconds(EU_AUTUMN_2026 - 60, 300, offset_brussels);
    CHECK(got == 60, "5 min interval at fall-back: got %u", got);
    got = fos_wake_aligned_sleep_seconds(EU_SPRING_2026 - 60, 300, offset_brussels);
    CHECK(got == 60, "5 min interval at spring-forward: got %u", got);
}

static void test_an_awake_wait_counts_the_milliseconds(void)
{
    const int64_t at_1015_ms = 1792318500LL * 1000; /* 2026-10-18 10:15:00.000 UTC */
    /* A one-second clock whose render ended 620 ms into a second renders at
     * the next one, 380 ms on, not a whole second later. */
    int64_t got = fos_wake_aligned_sleep_ms(at_1015_ms + 620, 1, offset_utc);
    CHECK(got == 380, "1 s, 620 ms in: got %lld", (long long)got);
    got = fos_wake_aligned_sleep_ms(at_1015_ms + 999, 1, offset_utc);
    CHECK(got == 1, "1 s, 999 ms in: got %lld", (long long)got);
    got = fos_wake_aligned_sleep_ms(at_1015_ms, 1, offset_utc);
    CHECK(got == 1000, "on the second, a whole one: got %lld", (long long)got);
    /* The boundaries are fos_wake_aligned_sleep_seconds's. */
    got = fos_wake_aligned_sleep_ms(at_1015_ms + 250, 3600, offset_utc);
    CHECK(got == 2700 * 1000 - 250, "hourly: got %lld", (long long)got);
    got = fos_wake_aligned_sleep_ms(at_1015_ms + 250, 3600, offset_india);
    CHECK(got == 900 * 1000 - 250, "IST hourly: got %lld", (long long)got);
    got = fos_wake_aligned_sleep_ms(-1500, 1, offset_utc);
    CHECK(got == 500, "before 1970 rounds down too: got %lld", (long long)got);
}

static void test_a_slice_never_waits_zero_ticks(void)
{
    /* 100 Hz, the firmware's: a 1000 ms slice the tick ended after 993 ms
     * leaves 7 ms, which must still be a wait. */
    CHECK(fos_wake_slice_ticks(7000, 1000, 10) == 1, "7 ms left is one tick");
    CHECK(fos_wake_slice_ticks(1, 1000, 10) == 1, "1 us left is one tick");
    CHECK(fos_wake_slice_ticks(0, 1000, 10) == 1, "nothing left is still one tick");
    CHECK(fos_wake_slice_ticks(-5000, 1000, 10) == 1, "past the deadline is one tick");
    CHECK(fos_wake_slice_ticks(993000, 1000, 10) == 100, "993 ms rounds up: got %u",
          fos_wake_slice_ticks(993000, 1000, 10));
    CHECK(fos_wake_slice_ticks(5000000, 1000, 10) == 100, "capped at the slice");
    CHECK(fos_wake_slice_ticks(5000000, 50, 10) == 5, "a busy button's 50 ms slice");
    CHECK(fos_wake_slice_ticks(7500, 1000, 1) == 8, "1000 Hz rounds up too");
    CHECK(fos_wake_slice_ticks(7500, 1000, 0) == 8, "a tick of 0 ms counts as 1");
}

static void test_idle_work_reads_only_the_bits_the_wait_is_for(void)
{
    /* fos_client.c's bits: the wait's, and START_RENDER_LOOP_BIT (BIT7), set
     * from boot on and never waited for here. */
    const uint32_t waited = 0x001 | 0x002 | 0x004 | 0x008 | 0x020 | 0x040 | 0x100;
    const uint32_t started = 0x080;
    CHECK(fos_wake_idle_work_due(true, started, waited, false),
          "the group's start bit is no event: the slice is drawn");
    CHECK(fos_wake_idle_work_due(true, 0, waited, false), "nothing came: the slice is drawn");
    CHECK(!fos_wake_idle_work_due(true, started | 0x002, waited, false), "an input event goes first");
    CHECK(!fos_wake_idle_work_due(true, 0x020, waited, false), "the scene's render ask goes first");
    CHECK(!fos_wake_idle_work_due(true, 0, waited, true), "a queued tap goes first");
    CHECK(!fos_wake_idle_work_due(false, 0, waited, false), "no work, no slice");
}

static void test_an_idle_loop_that_never_sleeps_rests(void)
{
    const int64_t t = 1000000;
    CHECK(!fos_wake_idle_rests(t, t), "it just slept");
    CHECK(!fos_wake_idle_rests(t + FOS_IDLE_REST_AFTER_US - 1, t), "not yet");
    CHECK(fos_wake_idle_rests(t + FOS_IDLE_REST_AFTER_US, t), "50 ms without a sleep rests a tick");
    CHECK(fos_wake_idle_rests(t + 30000000, t), "half a minute of passes rests too");
}

static void test_a_pass_longer_than_its_interval_rests_as_long(void)
{
    /* The schedule's wait stands while the frame keeps up. */
    CHECK(fos_wake_rest_ms(240000, 20000) == 240000, "a 20 s pass on a 5 min interval");
    /* The rainbow clock: a 60 s interval, a 260 s pass. The schedule asks for
     * the 1 ms minimum (the render is overdue); the frame rests 260 s. */
    CHECK(fos_wake_rest_ms(1, 260000) == 260000, "a 4.3 min pass on a 60 s interval: got %u",
          fos_wake_rest_ms(1, 260000));
    CHECK(fos_wake_rest_ms(-5000, 260000) == 260000, "an overdue schedule");
    CHECK(fos_wake_rest_ms(0, 0) == 1, "never a zero rest");
    CHECK(fos_wake_rest_ms((int64_t)UINT32_MAX + 5, 0) == UINT32_MAX, "clamped to the counter");
}

static void test_a_touch_board_never_waits_for_wifi_unless_nobody_tapped(void)
{
    /* A board with no touch panel: the classic boot (main.c waits for the
     * join, opens the hotspot when it fails or there is nothing to join). */
    fos_wake_wifi_t plan = fos_wake_wifi_plan(false, false, false, true);
    CHECK(!plan.on_screen && !plan.join_behind && !plan.wait_first && !plan.frame_page,
          "an e-paper board without touch waits as before");
    plan = fos_wake_wifi_plan(false, true, true, true);
    CHECK(!plan.on_screen && !plan.join_behind, "an LCD without touch too: it has no frame page to join on");
    plan = fos_wake_wifi_plan(false, false, false, false);
    CHECK(!plan.on_screen && !plan.frame_page, "no touch, nothing saved: the hotspot, not the frame page");

    /* The SenseCAP Indicator, the Sunton, the round AMOLED: an LCD draws at
     * once, whatever woke it. */
    plan = fos_wake_wifi_plan(true, true, false, true);
    CHECK(plan.on_screen && plan.join_behind && !plan.wait_first && !plan.frame_page,
          "a touch LCD joins behind its first picture");
    plan = fos_wake_wifi_plan(true, true, true, true);
    CHECK(plan.on_screen && plan.join_behind && !plan.wait_first, "a touch LCD on a timer wake too");

    /* The reTerminal Sticky and E1003: a tap, a key or a cold boot draws at
     * once; the timer wake nobody tapped waits for the join (a touch or a
     * key ends that wait in fos_client.c), and never for a hotspot. */
    plan = fos_wake_wifi_plan(true, false, false, true);
    CHECK(plan.on_screen && plan.join_behind && !plan.wait_first, "a tapped Sticky draws first");
    plan = fos_wake_wifi_plan(true, false, true, true);
    CHECK(plan.on_screen && plan.join_behind && plan.wait_first,
          "a Sticky's timer wake waits for the join, in the background");
    CHECK(plan.on_screen, "and opens no hotspot when the join does not come");

    /* Nothing saved: no join, the frame page when there is no scene. */
    plan = fos_wake_wifi_plan(true, true, false, false);
    CHECK(plan.on_screen && !plan.join_behind && !plan.wait_first && plan.frame_page,
          "a touch LCD with no network saved opens the frame page");
    plan = fos_wake_wifi_plan(true, false, false, false);
    CHECK(plan.frame_page, "a tapped Sticky with no network saved too");
    plan = fos_wake_wifi_plan(true, false, true, false);
    CHECK(plan.on_screen && !plan.frame_page && !plan.wait_first,
          "a timer wake has nobody to open the page for, and nothing to wait for");
}

static void test_the_radio_rests_on_the_cell(void)
{
    CHECK(fos_wake_radio_rests(true, false), "a frame that deep-sleeps, on USB too");
    CHECK(fos_wake_radio_rests(true, true), "and on its cell");
    CHECK(fos_wake_radio_rests(false, true), "a frame that stays awake, on its cell");
    CHECK(!fos_wake_radio_rests(false, false), "on USB it listens all the time");
}

static void test_an_access_point_that_refused_is_asked_again(void)
{
    CHECK(fos_wake_same_ap_again(202), "auth_fail: it held the link from before the sleep");
    CHECK(fos_wake_same_ap_again(203), "assoc_fail");
    CHECK(fos_wake_same_ap_again(6) && fos_wake_same_ap_again(7), "a frame out of turn");
    CHECK(!fos_wake_same_ap_again(201), "not found: scan");
    CHECK(!fos_wake_same_ap_again(200), "its beacons stopped: scan");
    CHECK(!fos_wake_same_ap_again(2), "no answer in time: scan");
    CHECK(!fos_wake_same_ap_again(15) && !fos_wake_same_ap_again(204), "a wrong password is not asked twice");
}

static void test_a_locked_frame_wakes_for_its_unlock_keys_alone(void)
{
    /* The reTerminal Sticky: AI on GPIO 4, UP and DOWN, its lock, on 5 and 6. */
    const int sticky[] = {4, 5, 6};
    const uint64_t lock_keys = BIT_(5) | BIT_(6);
    uint64_t armed = fos_wake_button_mask(sticky, 3, S3_RTC_MASK, 0, NULL);
    CHECK(fos_wake_locked_keys(&armed, lock_keys), "the keys that unlock can wake it");
    CHECK(armed == lock_keys, "and no other key does: got 0x%llx", (unsigned long long)armed);

    /* One of the two held down as it goes to sleep: the other wakes it. */
    armed = fos_wake_button_mask(sticky, 3, S3_RTC_MASK, BIT_(5), NULL);
    CHECK(fos_wake_locked_keys(&armed, lock_keys) && armed == BIT_(6), "one unlock key is enough to wake it");

    /* Both held (squeezed in a bag): no unlock key can be armed, and a frame
     * armed for them alone would sleep until its timer, a day away. It is
     * armed as an unlocked frame is. */
    armed = fos_wake_button_mask(sticky, 3, S3_RTC_MASK, lock_keys, NULL);
    CHECK(!fos_wake_locked_keys(&armed, lock_keys), "no unlock key to arm: armed as any frame");
    CHECK(armed == BIT_(4), "what else can wake it stays armed: got 0x%llx", (unsigned long long)armed);

    /* The keys that unlock are on no wake pin (GPIO 38 and 39 on an S3). */
    const int digital[] = {4, 38, 39};
    armed = fos_wake_button_mask(digital, 3, S3_RTC_MASK, 0, NULL);
    CHECK(!fos_wake_locked_keys(&armed, BIT_(38) | BIT_(39)) && armed == BIT_(4),
          "unlock keys the chip cannot wake from: armed as any frame");

    /* A lock that names no key (its marks come at a touch, a rule by role). */
    armed = BIT_(4) | BIT_(5) | BIT_(6);
    CHECK(!fos_wake_locked_keys(&armed, 0) && armed == (BIT_(4) | BIT_(5) | BIT_(6)), "no list: anything wakes it");
}

int main(void)
{
    test_arms_every_rtc_capable_button();
    test_skips_pins_the_chip_cannot_wake_from();
    test_held_button_sits_the_sleep_out();
    test_a_locked_frame_wakes_for_its_unlock_keys_alone();
    test_touch_wakes_only_a_controller_the_sleep_keeps_up();
    test_wake_status_maps_back_to_a_button();
    test_an_edge_stamp_widens_against_the_render_tasks_clock();
    test_wake_schedule_aligns_to_the_local_clock();
    test_wake_schedule_across_a_dst_change();
    test_an_awake_wait_counts_the_milliseconds();
    test_a_slice_never_waits_zero_ticks();
    test_idle_work_reads_only_the_bits_the_wait_is_for();
    test_an_idle_loop_that_never_sleeps_rests();
    test_a_pass_longer_than_its_interval_rests_as_long();
    test_a_touch_board_never_waits_for_wifi_unless_nobody_tapped();
    test_the_radio_rests_on_the_cell();
    test_an_access_point_that_refused_is_asked_again();
    printf("%s: %d checks, %d failures\n", g_failures ? "FAILED" : "ok",
           g_checks, g_failures);
    return g_failures == 0 ? 0 : 1;
}
