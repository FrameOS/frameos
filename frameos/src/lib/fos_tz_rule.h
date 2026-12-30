/*
 * The POSIX TZ rule of a time zone, from the changes chrono holds for it
 * (lib/tz.nim `posixTzRule`, which is this file's Nim side): what an ESP32
 * hands newlib, so that QuickJS's Date and the schedule agree with the
 * zone's data. Compiled where a rule is asked for: the firmware (its CMake)
 * and the tests (lib/tz.nim). No allocation: the changes are values, the
 * rule is written into the caller's buffer. tests/fuzz_fos_tz_rule.c holds
 * it inside that buffer and the names.
 */
#pragma once

#include <stddef.h>
#include <stdint.h>

/* How much of a rule is kept, its NUL included: what the firmware hands
 * `setenv("TZ", ...)` (main/fos_tz.c TZ_RULE_MAX). */
#define FOS_TZ_RULE_MAX 64

/* One of a zone's changes (chrono's DstChange): when, in seconds since 1970,
 * the abbreviation from then on where it lies (no NUL asked for), and the
 * seconds east of UTC. */
typedef struct {
    double start;
    const char *name;
    ptrdiff_t name_len;
    int32_t offset;
} fos_tz_change_t;

/*
 * The rule for the change in force, `changes[0]`, and the one or two after
 * it (`count` 1 to 3): "STD-1DST,M3.5.0,M10.5.0/3" where the two after it
 * say the zone goes back and forth within the coming year, "STD-1"
 * otherwise. Written into `rule` with its NUL, cut at FOS_TZ_RULE_MAX - 1
 * characters.
 *
 * An empty rule where there is none to give: no change at all, an offset
 * with no magnitude in 32 bits, two offsets further apart than 32 bits hold,
 * or a change whose wall clock is no number or 100,000,000 days and more
 * after 1970 (where a JavaScript Date ends).
 */
void fos_tz_posix_rule(const fos_tz_change_t *changes, int count, char rule[FOS_TZ_RULE_MAX]);
