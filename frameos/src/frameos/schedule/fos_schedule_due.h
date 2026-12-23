/*
 * When a schedule entry is due (docs/schedule.md): one rule, compiled by the
 * Linux runtime (scheduler.nim) and the ESP32 firmware (fos_schedule.c), and
 * held to docs/schedule-fixtures.json together with the TypeScript one
 * (frontend/src/utils/scheduleLoops.ts). Pure: no clock, no state.
 *
 * An entry is due the minute it starts. An entry of a loop has `every` above
 * 0 and is due `at` minutes after its start and each `every` minutes from
 * there, until another entry that shows a scene has started since. A loop of
 * three scenes ten minutes each is three entries of one start with `every` 30
 * and `at` 0, 10 and 20: whose turn it is comes off the clock alone, so a
 * reboot, a deep sleep or a new schedule has nothing to remember.
 */
#pragma once

#include <stdbool.h>
#include <stddef.h>
#include <stdint.h>

typedef struct {
    int32_t every;   /* minutes; 0 is an entry of its own */
    int32_t at;      /* minutes after the start: this entry's first turn */
    int8_t minute;   /* 0-59 */
    int8_t hour;     /* 0-23 */
    int8_t weekday;  /* 0 daily, 1-7 mon-sun, 8 weekdays, 9 weekends */
    bool shows;      /* it shows a scene, so it ends a loop before it */
} fos_schedule_when_t;

#define FOS_SCHEDULE_DAY 1440

/* Minutes since the entry last started; `now` is the minute of the week,
 * Monday 00:00 being 0. -1 for a weekday that is none. */
static inline int fos_schedule_age(const fos_schedule_when_t *when, int now)
{
    int day = now / FOS_SCHEDULE_DAY + 1; /* 1 Monday .. 7 Sunday */
    int age = now % FOS_SCHEDULE_DAY - (when->hour * 60 + when->minute);
    for (int back = 0; back <= 7; back++, age += FOS_SCHEDULE_DAY) {
        if (age >= 0 && (when->weekday == 0 || when->weekday == day ||
                         when->weekday == (day <= 5 ? 8 : 9))) {
            return age;
        }
        day = day == 1 ? 7 : day - 1;
    }
    return -1;
}

/* Is `when`, one of `count` entries `stride` bytes apart from `first`, due? */
static inline bool fos_schedule_due(const fos_schedule_when_t *when, const void *first,
                                    int count, size_t stride, int now)
{
    int age = fos_schedule_age(when, now);
    if (when->every <= 0) return age == 0;
    if (age < 0 || age % when->every != when->at) return false;
    for (int i = 0; i < count; i++) {
        const fos_schedule_when_t *other =
            (const fos_schedule_when_t *)(const void *)((const char *)first + (size_t)i * stride);
        /* unsigned: an entry that never starts (-1) ends nothing */
        if (other->shows && (unsigned)fos_schedule_age(other, now) < (unsigned)age) return false;
    }
    return true;
}
