#include "fos_power.h"

#include <string.h>

static uint8_t bump(uint8_t streak)
{
    return streak < 255 ? (uint8_t)(streak + 1) : streak;
}

void fos_power_decide(const fos_power_input_t *in, fos_power_state_t *state,
                      fos_power_decision_t *out)
{
    memset(out, 0, sizeof(*out));
    int mv = in->mv > 0 ? in->mv : 0;
    bool seen_cell = state->last_good_mv >= FOS_POWER_PRESENT_MV;

    if (mv >= FOS_POWER_PRESENT_MV) {
        state->low_streak = 0;
        bool implausible = seen_cell &&
                           mv < state->last_good_mv - FOS_POWER_GLITCH_DROP_MV;
        if (implausible) {
            /* Believe the drop only once it repeats: a single burst that
             * reads 0.6 V low is the ADC, not the cell. Until then the
             * decision runs on the last believed value. */
            state->drop_streak = bump(state->drop_streak);
            if (state->drop_streak >= FOS_POWER_CONFIRM_PASSES) {
                state->drop_streak = 0;
                state->last_good_mv = mv;
            } else {
                out->suspect = true;
            }
        } else {
            state->drop_streak = 0;
            state->last_good_mv = mv;
        }
        out->mv_used = state->last_good_mv;
        out->on_battery = true;
    } else {
        /* Below the presence threshold (or no reading at all). A cell that
         * was there a pass ago does not vanish for one burst; it is gone
         * once the reading repeats. */
        state->low_streak = bump(state->low_streak);
        state->drop_streak = 0;
        if (seen_cell && state->low_streak < FOS_POWER_CONFIRM_PASSES) {
            out->on_battery = true;
            out->suspect = true;
            out->mv_used = state->last_good_mv;
        } else {
            out->on_battery = false;
            out->mv_used = mv;
            if (state->low_streak >= FOS_POWER_CONFIRM_PASSES) {
                state->last_good_mv = 0; /* start over when a cell returns */
            }
        }
    }

    /* Critical: the believed value, two passes running. A suspect pass never
     * counts toward it (its own reading was just disbelieved), and a pass
     * without a cell cannot be critical. */
    bool critical_now = out->on_battery && !out->suspect &&
                        out->mv_used > 0 && out->mv_used <= FOS_POWER_CRITICAL_MV;
    if (critical_now) {
        state->critical_streak = bump(state->critical_streak);
    } else {
        state->critical_streak = 0;
    }
    out->critical = state->critical_streak >= FOS_POWER_CONFIRM_PASSES;
    if (critical_now && !out->critical) {
        out->suspect = true; /* first critical read: render, but say so */
    }

    /* The charger knows better than the divider. Input power present: the
     * cell is charging, so the frame is not on battery and cannot be
     * critical (the cell's streak keeps counting, for the day the plug comes
     * out). No input: on battery whatever the ADC said, a board without a
     * battery sense included — it is running, so it runs on the cell. */
    if (in->usb_power > 0) {
        out->on_battery = false;
        out->critical = false;
        if (critical_now) out->suspect = false;
    } else if (in->usb_power == 0) {
        out->on_battery = true;
    }

    /* A critical cell is a battery by definition, so deep_sleep_on_battery
     * sleeps on it even when the presence test above was lost — the whole
     * point of the critical branch is to stop spending the cell. A locked
     * screen sleeps on the cell as that setting does, whatever it says. */
    out->deep_sleep = in->deep_sleep || ((in->deep_sleep_on_battery || in->locked) &&
                                         (out->on_battery || out->critical));
}

bool fos_power_dimmed(uint32_t dim_after_s, int64_t idle_us)
{
    return dim_after_s > 0 && idle_us >= (int64_t)dim_after_s * 1000000;
}

int fos_power_brightness(int bright, uint32_t dim_after_s, int dim, int64_t idle_us)
{
    if (!fos_power_dimmed(dim_after_s, idle_us)) return bright;
    return dim < bright ? dim : bright;
}

uint32_t fos_power_dim_paced_ms(uint32_t due_ms, int64_t day_ms, uint32_t every_s)
{
    if (every_s == 0) return due_ms;
    int64_t every_ms = (int64_t)every_s * 1000;
    if (day_ms < 0) day_ms = 0;
    /* Where the scene's own time falls, no sooner than the next boundary. */
    int64_t boundary = (day_ms + due_ms) / every_ms * every_ms;
    int64_t next = (day_ms / every_ms + 1) * every_ms;
    if (boundary < next) boundary = next;
    return (uint32_t)(boundary - day_ms + FOS_DIM_PACE_LATE_MS);
}

bool fos_power_dims_off(int pct, int lit_pct, bool scene_here)
{
    return pct == 0 && lit_pct > 0 && scene_here;
}
