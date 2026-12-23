/*
 * The pass-start power decision: does this pass deep sleep, and is the cell
 * critical? Pure arithmetic on purpose — no IDF, no ADC — so
 * main/tests/test_fos_power.c can argue with it on a laptop. fos_client.c
 * feeds it the pass's battery reading plus the state it keeps in RTC memory
 * across deep sleeps, and writes the updated state back.
 *
 * Why a decision needs state at all: the battery read is one 16-sample ADC
 * burst, and a single burst has been seen reporting 0 % on a cell that read
 * 3932 mV seventy seconds later (E1004, 2026-08-27). Before this module that
 * one reading did two things at once — it parked the frame in the six-hour
 * "critical" sleep, and, because a sub-2.5 V reading also means "no cell",
 * it switched deep sleep OFF for the pass, so the "protect the cell" branch
 * sat awake with the radio on for nine hours. Now:
 *
 *  - a cell that has been seen stays "present" through one implausible
 *    reading (two consecutive sub-threshold reads clear it);
 *  - "critical" needs two consecutive passes of critical readings;
 *  - a critical cell IS a battery, so deep_sleep_on_battery sleeps on it
 *    whatever the presence test said;
 *  - a locked screen on the cell sleeps as deep_sleep_on_battery would, set
 *    or not.
 */
#pragma once

#include <stdbool.h>
#include <stdint.h>

/* A cell reading at least this many mV counts as "running on battery" for
 * deep_sleep_on_battery. Without a charger to ask it is the best power-source
 * signal we have (a plugged-in, charging frame passes it too, and deep
 * sleeps). A board whose charger answers over I2C (the reTerminal E-series'
 * SY6974B, fos_charger.c) hands in `usb_power` instead, and the cell test
 * only decides whether there is a cell to run down. */
#define FOS_POWER_PRESENT_MV 2500
/* Below this the cell is nearly empty (about 3 % on fos_battery.c's
 * discharge curve): skip the render + panel refresh and sleep long, so a low
 * battery cannot keep cycling the display down to a damaging voltage. */
#define FOS_POWER_CRITICAL_MV 3200
/* A reading this far below the last believed one, inside one pass interval,
 * is a sensor glitch until it repeats: a resting Li-ion cell does not lose
 * 0.6 V between two wakes. */
#define FOS_POWER_GLITCH_DROP_MV 600
/* Consecutive passes a doubtful reading has to repeat before it is believed:
 * for "no cell", for "critical", and for a large drop. */
#define FOS_POWER_CONFIRM_PASSES 2

/* What survives between passes (RTC memory on the device: zeroed on a
 * power-on reset, kept through deep sleep). All zero = never read a cell. */
typedef struct {
    int last_good_mv;         /* last believed reading, 0 = none yet */
    uint8_t low_streak;       /* consecutive passes reading below PRESENT */
    uint8_t critical_streak;  /* consecutive passes reading below CRITICAL */
    uint8_t drop_streak;      /* consecutive passes with an implausible drop */
} fos_power_state_t;

typedef struct {
    int mv;                       /* this pass's reading; 0 = no reading */
    bool deep_sleep;              /* config: always deep sleep */
    bool deep_sleep_on_battery;   /* config: deep sleep while a cell is present */
    /* The charger's word on the input: -1 = no charger to ask (the cell
     * test decides), 0 = no USB / adapter power (running on the cell, even
     * without a battery reading), 1 = powered from the input (never "on
     * battery", never critical: the cell is charging). */
    int usb_power;
    /* The screen is locked (docs/buttons.md "The screen lock"): put away, so
     * on the cell it sleeps whatever the two settings say. A frame left to
     * stay connected that was locked ran its cell flat overnight (the XTEINK
     * X4 Pro, 2026-12-19). On USB the settings decide, as before. */
    bool locked;
} fos_power_input_t;

typedef struct {
    int mv_used;        /* the millivolts the decision believed */
    bool on_battery;    /* running on the cell (deep_sleep_on_battery's test):
                         * the charger says no input, or without one, a cell is present */
    bool critical;      /* skip the render, sleep FOS_BATTERY_CRITICAL_SLEEP_SEC */
    bool deep_sleep;    /* this pass ends in esp_deep_sleep */
    bool suspect;       /* the reading was overridden or is awaiting confirmation */
} fos_power_decision_t;

/* Decide the pass from the reading and the carried state; `state` is
 * updated in place for the next pass. `in` may carry mv == 0 for a frame
 * without battery sensing: then on_battery and critical are false, and only
 * `deep_sleep` (the always-on flag) can sleep. */
void fos_power_decide(const fos_power_input_t *in, fos_power_state_t *state,
                      fos_power_decision_t *out);

/* The glass's brightness now, in percent (the frame settings `brightness`,
 * `dim_after_seconds`, `dim_brightness`): `bright` until `dim_after_s` passed
 * without input (`idle_us` since the last touch, press or turn, or since boot
 * before the first), `dim` from then on; never dimmer than it would be dimmed
 * and never brighter than `bright`. `dim_after_s` 0 never dims. */
int fos_power_brightness(int bright, uint32_t dim_after_s, int dim, int64_t idle_us);

/* Dimmed: `dim_after_s` (above 0) passed without input, `idle_us` counted as
 * fos_power_brightness counts it. */
bool fos_power_dimmed(uint32_t dim_after_s, int64_t idle_us);

/* A frame set to draw on the clock while dimmed (the setting
 * `dim_render_seconds`, `every_s` above 0): the milliseconds from now to its
 * next render. That is the whole `every_s` of the local day (the minute, for
 * 60) that the scene's own next render, `due_ms` from now, falls in, and never
 * one that has begun: a watch face that ticks every second draws at the next
 * minute, one that asks for five minutes at the minute five minutes on, and
 * the picture never stays more than `every_s` behind. FOS_DIM_PACE_LATE_MS
 * past the boundary, so a clock drawn then reads the new minute. `day_ms` is
 * the time of day now, in milliseconds since local midnight. */
#define FOS_DIM_PACE_LATE_MS 100
uint32_t fos_power_dim_paced_ms(uint32_t due_ms, int64_t day_ms, uint32_t every_s);

/* Dimmed to 0 is the screen off, as `turnOff` turns it off: true when the
 * level now (`pct`, fos_power_brightness) is 0, the glass is lit at a level
 * the client set (`lit_pct` above 0: a display whose level the firmware sets,
 * never e-paper) and the scene runs on this frame (`scene_here`), whose
 * dispatcher then keeps the screen dark, draws nothing and lets the touch or
 * key that wakes it only wake it. Rendered on the server, 0 stays a level. */
bool fos_power_dims_off(int pct, int lit_pct, bool scene_here);
