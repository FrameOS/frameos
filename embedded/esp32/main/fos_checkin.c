/* The cloud check-in's rules for a board without PSRAM. See the header. */
#include "fos_checkin.h"

bool fos_checkin_due(int64_t now_us, int64_t last_end_us, bool input_held)
{
    if (input_held) return false;
    if (last_end_us < 0) return true;
    return now_us - last_end_us >= FOS_CHECKIN_GAP_US;
}

bool fos_checkin_queue_through(int pending, int dispatched, bool busy)
{
    return pending >= 0 && dispatched >= pending && !busy;
}

fos_checkin_progress_t fos_checkin_progress(bool ready, int pending, int dispatched, bool busy,
                                            int64_t now_us, int64_t opened_us, int64_t last_verb_us)
{
    if (ready && fos_checkin_queue_through(pending, dispatched, busy) &&
        now_us - last_verb_us >= FOS_CHECKIN_SETTLE_US) {
        return FOS_CHECKIN_DRAINED;
    }
    if (now_us - opened_us >= FOS_CHECKIN_BUDGET_US) return FOS_CHECKIN_TIMED_OUT;
    return FOS_CHECKIN_WAITING;
}

uint32_t fos_checkin_back_in_seconds(uint32_t wait_seconds)
{
    const uint32_t gap = (uint32_t)(FOS_CHECKIN_GAP_US / 1000000LL);
    return wait_seconds < gap ? gap : wait_seconds;
}

bool fos_checkin_dial_memory_ok(bool in_turns, size_t free_internal, size_t largest_internal,
                                size_t free_psram, size_t psram_floor, size_t internal_floor,
                                size_t block_floor)
{
    if (in_turns) {
        return free_internal >= FOS_CHECKIN_MIN_INTERNAL_FREE &&
               largest_internal >= FOS_CHECKIN_MIN_INTERNAL_BLOCK;
    }
    return free_internal >= internal_floor && largest_internal >= block_floor &&
           free_psram >= psram_floor;
}
