/* The rules of the scene event dispatcher: fos_dispatch.h. */
#include "fos_dispatch.h"

#include <string.h>

/* ../input's, by its name alone: every build has that folder on its include
 * path (input_state.nim, the firmware's CMake), and a Pi's cross build
 * compiles these files from one flat folder. */
#include "fos_input_gen.h"
#include "fos_dispatch_host.h"

void fos_dispatch_reset(fos_dispatch_t *d)
{
    d->draining = d->from_render = d->watching = false;
    d->host_runs = 0;
}

void fos_dispatch_init(fos_dispatch_t *d, int capacity, bool *lost)
{
    memset(d, 0, sizeof *d);
    d->capacity = capacity;
    d->lost = lost;
    d->display_on = true;
}

/* ------------------------------------------------------------------ lanes */

static bool is_move(const fos_event_t *event)
{
    return event->id == FOS_INPUT_EVENT_POINTER_MOVE || event->id == FOS_INPUT_EVENT_MOUSE_MOVE;
}

fos_event_t *fos_dispatch_latest(const fos_dispatch_t *d, bool input, int id, int origin, int flags,
                                 ptrdiff_t pointer_id)
{
    fos_event_t *last = d->lane[input].last;
    if (!last || last->id != id || last->origin != origin || ((last->flags ^ flags) & FOS_EVENT_VALUES)) return NULL;
    if (flags & FOS_EVENT_VALUES) {
        if (flags & last->flags & FOS_EVENT_RELATIVE) return last;
        if (!(flags & last->flags & FOS_EVENT_POSITION)) return NULL;
    }
    return last->pointer_id == pointer_id ? last : NULL;
}

void fos_dispatch_stamp(fos_dispatch_t *d, fos_event_t *event)
{
    event->seq = d->next_seq++;
    if (!(event->flags & FOS_EVENT_PREPROCESSED) && (d->host_runs > 0 || d->from_render))
        event->flags |= FOS_EVENT_FROM_RENDER;
}

fos_event_t *fos_dispatch_put(fos_dispatch_t *d, fos_event_t *event, bool input, bool pointer)
{
    fos_lane_t *lane = &d->lane[input];
    fos_event_t *gone = NULL;
    fos_dispatch_stamp(d, event);
    if (lane->count >= d->capacity) {
        fos_event_t *before = NULL, *prev = NULL;
        d->dropped++;
        /* The end of a pointer's life takes the place of the newest queued
         * move; with none to take, what is down gets a `pointerCancel` at the
         * next drain. */
        if (event->id == FOS_INPUT_EVENT_POINTER_UP || event->id == FOS_INPUT_EVENT_MOUSE_UP ||
            event->id == FOS_INPUT_EVENT_POINTER_CANCEL) {
            for (fos_event_t *at = lane->first; at; prev = at, at = at->next)
                if (is_move(at)) gone = at, before = prev;
            pointer = true;
        }
        if (!gone) {
            if (pointer) *d->lost = true;
            return event;
        }
        if (before) before->next = gone->next;
        else lane->first = gone->next;
        if (lane->last == gone) lane->last = before;
        lane->count--;
    }
    event->next = NULL;
    if (lane->last) lane->last->next = event;
    else lane->first = event;
    lane->last = event;
    lane->count++;
    return gone;
}

fos_event_t *fos_dispatch_next(fos_dispatch_t *d)
{
    fos_lane_t *lane = &d->lane[d->lane[0].first == NULL];
    fos_event_t *event = lane->first;
    if (!event) return NULL;
    lane->first = event->next;
    if (!lane->first) lane->last = NULL;
    lane->count--;
    d->from_render = (event->flags & FOS_EVENT_FROM_RENDER) != 0;
    return event;
}

void fos_dispatch_done(fos_dispatch_t *d, const fos_event_t *event, bool ok)
{
    if (d->watching && event->seq == d->watch_seq) d->watched_ok = ok;
    d->from_render = false;
}

bool fos_dispatch_waits(const fos_dispatch_t *d, int id)
{
    for (const fos_event_t *at = d->lane[1].first; at; at = at->next)
        if (at->id == id) return true;
    return false;
}

int fos_dispatch_watch(fos_dispatch_t *d)
{
    d->watching = d->watched_ok = true;
    d->watch_seq = d->next_seq;
    return d->dropped;
}

bool fos_dispatch_watched(fos_dispatch_t *d, int dropped_before)
{
    d->watching = false;
    return d->watched_ok && d->dropped == dropped_before;
}

bool fos_dispatch_take_render(fos_dispatch_t *d)
{
    bool due = d->render_wanted || d->hint_wanted;
    if (d->render_wanted) d->lock_stale = true;
    d->render_wanted = d->hint_wanted = false;
    return due;
}

/* ------------------------------------------------------------------ input */

enum { NOTE_KEY = 1, NOTE_TOUCH };

static char *put(char *at, const char *end, const char *text)
{
    while (*text && at < end - 1) *at++ = *text++;
    *at = 0;
    return at;
}

/* Which key a key event is about: its label, else its pin, else a keyboard's
 * code. */
static void key_of(void *ctx, char *key)
{
    const char *end = key + FOS_DISPATCH_KEY_MAX;
    const char *label = fos_dispatch_text(ctx, FOS_DISPATCH_LABEL);
    if (label && *label) {
        put(key, end, label);
        return;
    }
    ptrdiff_t pin = fos_dispatch_number(ctx, FOS_DISPATCH_PIN);
    if (pin >= 0) {
        char digits[24], *at = digits + sizeof digits;
        *--at = 0;
        do *--at = (char)('0' + pin % 10);
        while (pin /= 10);
        put(put(key, end, "#"), end, at);
        return;
    }
    const char *code = fos_dispatch_text(ctx, FOS_DISPATCH_CODE);
    if (!code) code = fos_dispatch_text(ctx, FOS_DISPATCH_KEY);
    put(put(key, end, "key:"), end, code ? code : "");
}

/* Whether a key event is about a key that woke the screen, or a pair of keys
 * one of which did (two keys together: "A+B"). */
static bool wakes_for(const fos_dispatch_t *d, const char *key)
{
    size_t length = strlen(key);
    for (int i = 0; i < d->key_count; i++) {
        const char *woke = d->keys[i];
        size_t n = strlen(woke);
        if (!strcmp(woke, key)) return true;
        if (length > n && ((key[n] == '+' && !strncmp(key, woke, n)) ||
                           (key[length - n - 1] == '+' && !strcmp(key + length - n, woke))))
            return true;
    }
    return false;
}

void fos_dispatch_gate_begin(fos_dispatch_t *d)
{
    d->lifted = d->keys_lifted = 0;
}

void fos_dispatch_gate_end(fos_dispatch_t *d)
{
    int kept = 0;
    for (int i = 0; i < d->waking_count; i++)
        if (!(d->lifted >> i & 1)) d->waking[kept++] = d->waking[i];
    d->waking_count = (uint8_t)kept;
    kept = 0;
    for (int i = 0; i < d->key_count; i++)
        if (!(d->keys_lifted >> i & 1)) memmove(d->keys[kept++], d->keys[i], FOS_DISPATCH_KEY_MAX);
    d->key_count = (uint8_t)kept;
    fos_dispatch_gate_begin(d);
}

fos_gate_t fos_dispatch_gate(fos_dispatch_t *d, void *ctx, int id, bool at_frame)
{
    d->noting = 0;
    /* Dark, or dimmed with somebody at the frame: what brightens a dimmed
     * glass goes nowhere else either, as nobody could see well what they
     * pressed, and the picture may be a minute old (dim_render_seconds). A
     * press sent to the frame acts as it always did. */
    bool unlit = !d->display_on || (d->dimmed && at_frame);
    if (id == FOS_INPUT_EVENT_GPIO || id == FOS_INPUT_EVENT_BUTTON || id == FOS_INPUT_EVENT_KEY_DOWN ||
        id == FOS_INPUT_EVENT_KEY_UP) {
        char *key = d->keys[d->key_count]; /* where it is kept, if it wakes the screen */
        const char *action = fos_dispatch_text(ctx, FOS_DISPATCH_ACTION);
        if (!action) action = "";
        key_of(ctx, key);
        bool woke = wakes_for(d, key);
        /* A key pressed on a dark screen turns it on and goes nowhere else,
         * as a touch does: the Screen key's press does not turn it off
         * again, a Home key held opens no scene list in the dark. Only a key
         * pressed at the frame: a press sent over the API acts as it always
         * did. */
        if (unlit && at_frame && !woke &&
            (id == FOS_INPUT_EVENT_KEY_DOWN || id == FOS_INPUT_EVENT_BUTTON ||
             (id == FOS_INPUT_EVENT_GPIO && !strcmp(action, "down")))) {
            /* Its up, press or hold follow; a `button` with no edges (a host
             * that sends presses) is all there is of it. */
            if (id != FOS_INPUT_EVENT_BUTTON) d->noting = NOTE_KEY;
            return FOS_GATE_WAKE;
        }
        if (woke) {
            if (id == FOS_INPUT_EVENT_KEY_UP || (id == FOS_INPUT_EVENT_GPIO && !strcmp(action, "up")))
                for (int i = 0; i < d->key_count; i++)
                    if (!strcmp(d->keys[i], key)) d->keys_lifted |= (uint8_t)(1 << i);
            return FOS_GATE_SKIP;
        }
    }
    /* A swipe in from an edge on a dark screen wakes it too, and is no swipe:
     * its pointerDown was held back for the swipe, so this is the first the
     * dispatcher hears of that touch, and the rest of it never comes. */
    if (unlit && id == FOS_INPUT_EVENT_EDGE_SWIPE) return FOS_GATE_WAKE;
    /* Locked: a key, a touch, a swipe or a shake at the frame goes nowhere
     * (sent over the API it acts as ever), but for the marks it brings up
     * where they wait for one: a finger down, or a key's press (a `button`,
     * which the keys let go of after the hold that locked it make none of). */
    if (d->locked && at_frame && !fos_dispatch_unlocks(ctx))
        return d->lock_icons == FOS_LOCK_ICONS_TOUCH &&
                       (id == FOS_INPUT_EVENT_POINTER_DOWN || id == FOS_INPUT_EVENT_KEY_DOWN ||
                        id == FOS_INPUT_EVENT_BUTTON)
                   ? FOS_GATE_HINT
                   : FOS_GATE_SKIP;
    ptrdiff_t pointer = fos_dispatch_number(ctx, FOS_DISPATCH_POINTER_ID);
    if (pointer >= 0) {
        /* A touch on a dark screen turns it on, and nothing of that touch
         * (its moves, its release, the tap it makes) reaches the scene:
         * nobody can see what they would be pressing. */
        if (unlit && id == FOS_INPUT_EVENT_POINTER_DOWN) {
            d->waking[d->waking_count] = pointer;
            d->noting = NOTE_TOUCH;
            return FOS_GATE_WAKE;
        }
        bool woke = false;
        for (int i = 0; i < d->waking_count; i++) {
            if (d->waking[i] != pointer) continue;
            woke = true;
            if (id == FOS_INPUT_EVENT_POINTER_UP || id == FOS_INPUT_EVENT_POINTER_CANCEL)
                d->lifted |= (uint16_t)(1 << i);
        }
        if (woke) return FOS_GATE_SKIP;
    }
    /* Anything else goes on, and leaves the dim as it is: an accelerometer's
     * motion lights no glass, and the host says when anything else did. */
    return FOS_GATE_DELIVER;
}

void fos_dispatch_woke(fos_dispatch_t *d)
{
    d->dimmed = false;
    /* What the gate wrote after the last one is one of them now; with no
     * room left the oldest goes, and the marks move with the rest. */
    if (d->noting == NOTE_KEY) {
        if (d->key_count < FOS_DISPATCH_KEYS_MAX) d->key_count++;
        else {
            memmove(d->keys[0], d->keys[1], sizeof d->keys - sizeof d->keys[0]);
            d->keys_lifted >>= 1;
        }
    } else if (d->noting == NOTE_TOUCH) {
        if (d->waking_count < FOS_DISPATCH_WAKING_MAX) d->waking_count++;
        else {
            memmove(&d->waking[0], &d->waking[1], sizeof d->waking - sizeof d->waking[0]);
            d->lifted >>= 1;
        }
    }
    d->noting = 0;
}

/* ------------------------------------------------------------ the lock */

#define HINT_NS ((int64_t)FOS_DISPATCH_LOCK_HINT_MS * 1000000)

void fos_dispatch_lock(fos_dispatch_t *d, bool locked, int icons)
{
    d->locked = locked;
    d->lock_icons = (uint8_t)icons;
    d->hint_until = 0;
    d->hint_owed = false;
    d->lock_stale = true;
}

int64_t fos_dispatch_hint_left(const fos_dispatch_t *d, int64_t now)
{
    return d->locked && d->lock_icons == FOS_LOCK_ICONS_TOUCH ? d->hint_until - now : 0;
}

bool fos_dispatch_marks_shown(const fos_dispatch_t *d, int64_t now)
{
    return d->locked && (d->lock_icons == FOS_LOCK_ICONS_ALWAYS || fos_dispatch_hint_left(d, now) > 0);
}

void fos_dispatch_hint(fos_dispatch_t *d, int64_t now)
{
    if (!fos_dispatch_marks_shown(d, now)) d->hint_wanted = d->hint_owed = true;
    d->hint_until = now + HINT_NS;
}

bool fos_dispatch_take_marks(fos_dispatch_t *d, int64_t now)
{
    if (d->hint_owed) {
        d->hint_owed = false;
        d->hint_until = now + HINT_NS;
    }
    return fos_dispatch_marks_shown(d, now);
}

bool fos_dispatch_pull(fos_dispatch_t *d, bool top, int64_t now)
{
    if (!top) {
        /* A swipe in from another edge is somebody finding their way round
         * (the settings opened, then closed from the bottom), not a frame
         * they cannot use. */
        d->pulls = 0;
        return false;
    }
    if (d->pulls > 0 && now - d->last_pull > (int64_t)FOS_INPUT_GESTURE_SAFE_MODE_GAP_MS * 1000000) d->pulls = 0;
    d->last_pull = now;
    if (++d->pulls < FOS_INPUT_GESTURE_SAFE_MODE_PULLS) return false;
    d->pulls = 0;
    return true;
}
