/*
 * Host tests for the pass-start power decision (fos_power.c). No IDF, no
 * mocks: the file is pure arithmetic on purpose, so a laptop compiler can
 * check it.
 *
 * Build and run (from embedded/esp32/):
 *
 *   cc -std=c11 -Wall -Wextra -Werror -O2 -Imain \
 *      main/fos_power.c main/tests/test_fos_power.c \
 *      -o /tmp/test_fos_power && /tmp/test_fos_power
 *
 * (backend/app/tasks/tests/test_esp32_power.py does exactly that in CI.)
 *
 * The cases replay a real log: a reTerminal E1004 on battery whose
 * pass-start ADC burst read "0 %" seconds before its post-render sample
 * read 3932 mV, and which then sat awake for nine hours because that one
 * reading both parked it in the critical sleep and told it there was no
 * cell to sleep on.
 */
#include <stdio.h>
#include <string.h>

#include "fos_power.h"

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

static fos_power_decision_t decide_with_charger(fos_power_state_t *state, int mv, bool on_battery_flag,
                                                int usb_power)
{
    fos_power_input_t in = {.mv = mv, .deep_sleep = false,
                            .deep_sleep_on_battery = on_battery_flag, .usb_power = usb_power};
    fos_power_decision_t out;
    fos_power_decide(&in, state, &out);
    return out;
}

static fos_power_decision_t decide(fos_power_state_t *state, int mv, bool on_battery_flag)
{
    return decide_with_charger(state, mv, on_battery_flag, -1);
}

static void test_charger_decides_the_power_source(void)
{
    /* A reTerminal on its desk, USB in, cell at 4.1 V: without the charger
     * the divider says "cell present" and the frame deep-sleeps between
     * renders (the E1004 did, 2026-08-26). With it: not on battery, awake. */
    fos_power_state_t state;
    memset(&state, 0, sizeof(state));
    fos_power_decision_t d = decide_with_charger(&state, 4100, true, 1);
    CHECK(!d.on_battery, "USB in: not on battery");
    CHECK(!d.deep_sleep, "...so deep_sleep_on_battery stays awake");
    CHECK(d.mv_used == 4100 && state.last_good_mv == 4100, "the cell is still tracked");
    /* The plug comes out: on battery at once, and the cell test agrees. */
    d = decide_with_charger(&state, 4080, true, 0);
    CHECK(d.on_battery && d.deep_sleep, "unplugged: on battery, sleeps");
    /* A board with a charger but no battery divider configured: the charger
     * alone says which way the frame runs. */
    fos_power_state_t bare;
    memset(&bare, 0, sizeof(bare));
    d = decide_with_charger(&bare, 0, true, 0);
    CHECK(d.on_battery && d.deep_sleep, "no reading, no USB: it runs on the cell");
    d = decide_with_charger(&bare, 0, true, 1);
    CHECK(!d.on_battery && !d.deep_sleep, "no reading, USB in: on the mains");
    /* A flat cell on the charger is charging, not critical: render as usual. */
    fos_power_state_t flat;
    memset(&flat, 0, sizeof(flat));
    decide_with_charger(&flat, 3100, true, 1);
    d = decide_with_charger(&flat, 3050, true, 1);
    CHECK(!d.critical && !d.suspect && !d.deep_sleep, "charging a flat cell: not critical");
    /* Unplug it and the streak it kept counting bites at once. */
    d = decide_with_charger(&flat, 3040, true, 0);
    CHECK(d.critical && d.deep_sleep, "unplugged flat cell: critical");
    /* -1 (no charger) is the old behaviour, untouched. */
    fos_power_state_t plain;
    memset(&plain, 0, sizeof(plain));
    d = decide_with_charger(&plain, 4100, true, -1);
    CHECK(d.on_battery && d.deep_sleep, "no charger: the cell test decides");
    /* The always-on flag still sleeps a frame on USB. */
    fos_power_input_t in = {.mv = 4100, .deep_sleep = true, .deep_sleep_on_battery = false, .usb_power = 1};
    fos_power_decide(&in, &plain, &d);
    CHECK(d.deep_sleep && !d.on_battery, "deep_sleep always: sleeps on USB too");
}

static void test_healthy_cell_sleeps_every_pass(void)
{
    fos_power_state_t state;
    memset(&state, 0, sizeof(state));
    const int readings[] = {4164, 4150, 4070, 4052, 4036};
    for (size_t i = 0; i < sizeof(readings) / sizeof(readings[0]); i++) {
        fos_power_decision_t d = decide(&state, readings[i], true);
        CHECK(d.on_battery, "pass %zu: %d mV is a cell", i, readings[i]);
        CHECK(d.deep_sleep, "pass %zu: deep_sleep_on_battery sleeps", i);
        CHECK(!d.critical && !d.suspect, "pass %zu: nothing odd about %d mV", i, readings[i]);
        CHECK(d.mv_used == readings[i], "pass %zu: believed as read", i);
    }
    CHECK(state.last_good_mv == 4036, "state carries the last believed reading");
}

static void test_one_glitch_does_not_switch_deep_sleep_off(void)
{
    /* The 2026-08-27 log: 4036 mV a pass ago, one burst reads far too low. */
    fos_power_state_t state;
    memset(&state, 0, sizeof(state));
    decide(&state, 4036, true);
    fos_power_decision_t d = decide(&state, 1900, true);
    CHECK(d.on_battery, "a cell seen a pass ago is still there through one bad burst");
    CHECK(d.deep_sleep, "...so the pass still deep sleeps");
    CHECK(d.suspect, "...and the log says the reading was disbelieved");
    CHECK(!d.critical, "a disbelieved reading is never critical");
    CHECK(d.mv_used == 4036, "the decision ran on the last believed value");
    /* A reading of exactly 0 (ADC returned nothing) is the same case. */
    fos_power_state_t again;
    memset(&again, 0, sizeof(again));
    decide(&again, 3932, true);
    d = decide(&again, 0, true);
    CHECK(d.on_battery && d.deep_sleep && d.suspect, "an empty read is a glitch too");
}

static void test_two_low_reads_mean_no_cell(void)
{
    fos_power_state_t state;
    memset(&state, 0, sizeof(state));
    decide(&state, 4000, true);
    decide(&state, 100, true);
    fos_power_decision_t d = decide(&state, 100, true);
    CHECK(!d.on_battery, "the second sub-threshold read is believed");
    CHECK(!d.deep_sleep, "deep_sleep_on_battery has nothing to sleep on");
    CHECK(!d.suspect, "nothing was overridden");
    CHECK(state.last_good_mv == 0, "the carried reading is cleared");
    /* The cell comes back: believed immediately (no drop to disbelieve). */
    d = decide(&state, 3900, true);
    CHECK(d.on_battery && d.deep_sleep && !d.suspect, "a returning cell counts at once");
}

static void test_never_seen_a_cell(void)
{
    fos_power_state_t state;
    memset(&state, 0, sizeof(state));
    fos_power_decision_t d = decide(&state, 0, true);
    CHECK(!d.on_battery && !d.deep_sleep && !d.critical && !d.suspect,
          "no sensing, no cell, no sleep, nothing suspect");
    fos_power_input_t always = {.mv = 0, .deep_sleep = true, .deep_sleep_on_battery = false};
    fos_power_decision_t out;
    fos_power_decide(&always, &state, &out);
    CHECK(out.deep_sleep, "deep_sleep=always sleeps without a battery");
}

static void test_critical_needs_two_passes_and_still_sleeps(void)
{
    fos_power_state_t state;
    memset(&state, 0, sizeof(state));
    decide(&state, 3400, true);
    fos_power_decision_t d = decide(&state, 3150, true);
    CHECK(!d.critical, "the first critical read renders normally");
    CHECK(d.suspect, "...but is flagged");
    CHECK(d.deep_sleep, "...and sleeps");
    d = decide(&state, 3120, true);
    CHECK(d.critical, "the second consecutive critical read is believed");
    CHECK(d.on_battery, "a 3.1 V cell is present");
    CHECK(d.deep_sleep, "the critical branch deep sleeps");
    /* Even when the presence test is lost the same pass (a cell so flat it
     * reads below 2.5 V twice), deep_sleep_on_battery still sleeps on
     * critical — the whole point is to stop spending the cell. */
    fos_power_state_t flat;
    memset(&flat, 0, sizeof(flat));
    decide(&flat, 3150, true);
    decide(&flat, 3100, true);
    d = decide(&flat, 3050, true);
    CHECK(d.critical && d.deep_sleep, "a flat cell keeps sleeping");
    /* A recovering reading clears the streak. */
    d = decide(&flat, 3900, true);
    CHECK(!d.critical, "charged again: not critical");
}

static void test_big_drop_is_believed_on_repeat(void)
{
    fos_power_state_t state;
    memset(&state, 0, sizeof(state));
    decide(&state, 4100, true);
    fos_power_decision_t d = decide(&state, 3300, true);
    CHECK(d.suspect && d.mv_used == 4100, "an 0.8 V drop in one pass is doubted first");
    CHECK(d.on_battery && d.deep_sleep, "...without changing the sleep decision");
    d = decide(&state, 3280, true);
    CHECK(!d.suspect && d.mv_used == 3280, "the repeat is believed");
    CHECK(state.last_good_mv == 3280, "and carried forward");
    /* A small drop is never doubted. */
    d = decide(&state, 3260, true);
    CHECK(!d.suspect, "20 mV between passes is ordinary");
}

static void test_a_locked_screen_sleeps_on_the_cell(void)
{
    /* The XTEINK X4 Pro set to stay connected (both settings off), locked
     * for the night on its cell: it stayed up, radio on, and was flat by
     * morning (2026-12-19). Locked, it sleeps; on USB the settings decide. */
    fos_power_state_t state;
    memset(&state, 0, sizeof(state));
    fos_power_input_t in = {.mv = 3900, .usb_power = 0, .locked = true};
    fos_power_decision_t d;
    fos_power_decide(&in, &state, &d);
    CHECK(d.on_battery && d.deep_sleep, "locked on the cell: sleeps whatever the settings say");
    in.locked = false;
    fos_power_decide(&in, &state, &d);
    CHECK(!d.deep_sleep, "unlocked, set to stay connected: awake");
    in.locked = true;
    in.usb_power = 1;
    fos_power_decide(&in, &state, &d);
    CHECK(!d.on_battery && !d.deep_sleep, "locked on USB, set to stay connected: awake");
    in.deep_sleep = true;
    fos_power_decide(&in, &state, &d);
    CHECK(d.deep_sleep, "locked on USB, set to always sleep: sleeps");
    /* A board with no charger to ask, a cell read: on battery by the cell test. */
    fos_power_state_t plain;
    memset(&plain, 0, sizeof(plain));
    fos_power_input_t bare = {.mv = 3900, .usb_power = -1, .locked = true};
    fos_power_decide(&bare, &plain, &d);
    CHECK(d.deep_sleep, "locked, no charger, a cell: sleeps");
    /* No cell and no charger: nothing says it runs on a battery. */
    fos_power_state_t mains;
    memset(&mains, 0, sizeof(mains));
    fos_power_input_t wall = {.mv = 0, .usb_power = -1, .locked = true};
    fos_power_decide(&wall, &mains, &d);
    CHECK(!d.deep_sleep, "locked, nothing on a battery: the settings decide");
}

static void test_idle_dims_the_glass(void)
{
    CHECK(fos_power_brightness(80, 0, 10, 999999999LL) == 80, "dim_after 0 never dims");
    CHECK(fos_power_brightness(80, 30, 10, 29999999LL) == 80, "bright until the 30 s are up");
    CHECK(fos_power_brightness(80, 30, 10, 30000000LL) == 10, "dimmed from then on");
    CHECK(fos_power_brightness(40, 30, 60, 60000000LL) == 40, "a dim level above full is full");
    CHECK(fos_power_brightness(100, 5, 0, 6000000LL) == 0, "dim 0 is dark");
}

static void test_dimmed_draws_on_the_clock(void)
{
    const uint32_t late = FOS_DIM_PACE_LATE_MS;
    CHECK(!fos_power_dimmed(0, 999999999LL), "dim_after 0 is never dimmed");
    CHECK(!fos_power_dimmed(15, 14999999LL) && fos_power_dimmed(15, 15000000LL), "dimmed once the 15 s are up");
    /* 12:00:37.400, a watch face that asks for the next second. */
    int64_t now = (12 * 3600 + 37) * 1000LL + 400;
    CHECK(fos_power_dim_paced_ms(600, now, 0) == 600, "0: as the scene asks");
    CHECK(fos_power_dim_paced_ms(600, now, 60) == 22600 + late, "60: at the next minute");
    CHECK(fos_power_dim_paced_ms(33, now, 60) == 22600 + late, "an animation's frame too");
    CHECK(fos_power_dim_paced_ms(22600, now, 60) == 22600 + late, "a scene due on the minute");
    /* At 12:00:59.500 a tick a second on is in the next minute, which is
     * drawn: not the one after. */
    int64_t late_in = (12 * 3600 + 59) * 1000LL + 500;
    CHECK(fos_power_dim_paced_ms(1000, late_in, 60) == 500 + late, "the minute a tick falls in");
    /* A scene that draws every minute stays on every minute. */
    int64_t on = 12 * 3600 * 1000LL + 60000 + late + 200;
    CHECK(fos_power_dim_paced_ms(60000, on, 60) == 60000 - late - 200 + late, "an interval of 60 s");
    /* Five minutes on: at the minute that falls in, 12:05. */
    CHECK(fos_power_dim_paced_ms(300000, now, 60) == 262600 + late, "a long interval keeps its length");
    CHECK(fos_power_dim_paced_ms(1000, now, 300) == 262600 + late, "300: on the five minutes");
    CHECK(fos_power_dim_paced_ms(1000, 86399500LL, 60) == 500 + late, "over midnight");
}

static void test_dim_to_zero_is_the_screen_off(void)
{
    CHECK(fos_power_dims_off(0, 60, true), "lit, dimmed to 0, the scene here: the screen goes off");
    CHECK(!fos_power_dims_off(10, 60, true), "dimmed to 10 stays a level");
    CHECK(!fos_power_dims_off(0, 0, true), "already at 0: nothing more to do");
    CHECK(!fos_power_dims_off(0, -1, true), "a glass whose level was never set (e-paper) never goes off");
    CHECK(!fos_power_dims_off(0, 60, false), "rendered on the server: 0 stays a level");
}

int main(void)
{
    test_idle_dims_the_glass();
    test_dim_to_zero_is_the_screen_off();
    test_dimmed_draws_on_the_clock();
    test_healthy_cell_sleeps_every_pass();
    test_one_glitch_does_not_switch_deep_sleep_off();
    test_two_low_reads_mean_no_cell();
    test_never_seen_a_cell();
    test_critical_needs_two_passes_and_still_sleeps();
    test_big_drop_is_believed_on_repeat();
    test_charger_decides_the_power_source();
    test_a_locked_screen_sleeps_on_the_cell();
    printf("%s: %d checks, %d failures\n", g_failures ? "FAILED" : "ok",
           g_checks, g_failures);
    return g_failures == 0 ? 0 : 1;
}
