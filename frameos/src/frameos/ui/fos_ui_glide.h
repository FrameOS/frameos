/*
 * A box that scrolls, let go: the motion after the finger (docs/jsx-ui.md
 * "Scrolling and clipping", "A box let go"). Arithmetic alone, in a header:
 * fos_ui_events.c keeps the state and paces it on the UI's timer, and
 * ui/glide.nim hands the same functions to their tests.
 *
 * On a fast panel (an LCD, a Pi's screen) a drag that ends moving goes on a
 * little and slows to a stop: from how fast the finger went over its last
 * moves (fos_ui_follow), for as far as fos_ui_fling_distance says, never more
 * than the box shows. It leaves the finger at the finger's own speed and
 * slows evenly (fos_ui_coast_ms, fos_ui_coast_share), so the lift is no jolt:
 * a glide that set off faster than the finger went, or a picture that stood
 * still at the lift, showed as a jerk where it should flow on. Each of its
 * pictures is a whole pixel on from the last (fos_ui_glide_at,
 * fos_ui_stop_at): everything in the box keeps the fraction of a pixel it
 * had, and pixie draws a shape or a letter it drew at that fraction before
 * from what it kept. At a new fraction every picture, the Scene switcher's
 * tiles and their names were drawn afresh each one, 300-400 ms a picture on
 * the ESP-Mosaico where the drag's took 100 (2026-12-03). A slow panel
 * (e-paper) does not glide: nothing moved under the finger there, and the box
 * shows where it got to when the finger lifts, in one picture.
 */
#pragma once

#include <math.h>
#include <stdint.h>

typedef intptr_t fos_int; /* Nim's `int` */

#define FOS_UI_STILL_MS 80     /* a finger that has not moved for this long before it lifts had stopped */
#define FOS_UI_FLING_MS 300.0f /* how far a box goes on: as far as the finger would have in this long */
/* Moves closer together than this are timed together: apart they say nothing
 * of a speed (an ESP32's coalesced reports, a test's sent all at once). */
#define FOS_UI_MIN_SPAN_MS 8
#define FOS_UI_MIN_SPEED 0.2f /* slower than this (pixels a millisecond) is no fling */

/* A finger dragging a box, timed (fos_ui_follow) for the box's speed when it
 * lifts. */
typedef struct {
    float speed[2]; /* the box's pixels a millisecond: across, down */
    float moved[2]; /* how far it went since it was last timed */
    /* When it was last timed: ms on the host's monotonic clock, which on a
     * 32-bit board wraps after 24 days (only the difference of two is read). */
    fos_int at;
} fos_ui_finger_t;

/* As Nim's min, max and clamp read their numbers, one that is no number too. */
static inline float fos_ui_minf(float x, float y)
{
    return x <= y || y != y ? x : y;
}

static inline float fos_ui_maxf(float x, float y)
{
    return y <= x || y != y ? x : y;
}

static inline float fos_ui_clampf(float x, float a, float b)
{
    return x < a ? a : x > b ? b : x;
}

/* The box moved `by` under the finger at `at`. Its speed is mostly that of
 * its last moves and a little of the ones before, so a slow start does not
 * slow a quick end. */
static inline void fos_ui_follow(fos_ui_finger_t *f, const float by[2], fos_int at)
{
    const fos_int ms = (fos_int)((uintptr_t)at - (uintptr_t)f->at);
    f->moved[0] = f->moved[0] + by[0];
    f->moved[1] = f->moved[1] + by[1];
    if (ms >= FOS_UI_MIN_SPAN_MS) {
        const float k = 0.6f / (float)ms;
        f->speed[0] = f->speed[0] * 0.4f + f->moved[0] * k;
        f->speed[1] = f->speed[1] * 0.4f + f->moved[1] * k;
        f->moved[0] = 0;
        f->moved[1] = 0;
        f->at = at;
    }
}

/* How much farther a box goes, at `speed` (pixels a millisecond, the box's
 * way), at most `room` (what it shows that way) either way. */
static inline float fos_ui_fling_distance(float speed, float room)
{
    if (fabsf(speed) < FOS_UI_MIN_SPEED)
        return 0;
    return fos_ui_clampf(speed * FOS_UI_FLING_MS, -room, room);
}

/* Where a box at `at` (scrolled that way, 0 to `most`) let go stops, `way`
 * (fos_ui_fling_distance) on: on a whole pixel, unless an end of the box stops
 * it first. No way, it stays where it is. */
static inline float fos_ui_stop_at(float at, float way, float most)
{
    if (way == 0)
        return at;
    const float to = at + way;
    if (to <= 0)
        return 0;
    if (to >= most)
        return most;
    return fos_ui_clampf(roundf(to), 0, most);
}

/* How long a box let go takes to go `way` (pixels, as far as the box lets it)
 * from `speed` (pixels a millisecond, the same way): slowing evenly from the
 * finger's speed to none takes twice as long as the way at that speed.
 * Uncapped, FOS_UI_FLING_MS's way is twice FOS_UI_FLING_MS; a box that stops
 * it sooner (its end, what it shows) slows harder, so it still leaves the
 * finger at the finger's speed. */
static inline float fos_ui_coast_ms(float way, float speed)
{
    if (way == 0 || speed == 0)
        return 0;
    return fos_ui_maxf(2 * way / speed, 0);
}

/* The share of its way a box let go has gone `ms` after the lift, the glide
 * `coast` ms long (fos_ui_coast_ms): at the finger's speed at first, slower
 * evenly to the stop, all of it at `coast`. */
static inline float fos_ui_coast_share(float ms, float coast)
{
    if (coast <= 0 || ms >= coast)
        return 1;
    const float u = 1 - fos_ui_maxf(ms, 0) / coast;
    return 1 - u * u;
}

/* Where a box let go from `start` towards `stop` (fos_ui_stop_at) is, `share`
 * of the way there (fos_ui_coast_share): on a whole pixel, never back past
 * `start` or on past `stop`, and at `stop` at the end. */
static inline float fos_ui_glide_at(float start, float stop, float share)
{
    if (share >= 1)
        return stop;
    return fos_ui_clampf(roundf(start + (stop - start) * share), fos_ui_minf(start, stop),
                         fos_ui_maxf(start, stop));
}
