/*
 * What the dispatcher knows about a person's input between events, on every
 * host: where each pointer is and what it holds, the cursor a relative mouse
 * moves, which modifier keys are down and which buttons are held. Out of that
 * it makes the events a scene hears: a pointerMove per motion report, a
 * textInput from a key, tap / doubleTap / longPress / swipe from a down and an
 * up, pinch from two fingers, an edgeSwipe, a button's gpio edges and the
 * press / doublePress / triplePress / longPress they add up to
 * (docs/events.md "Input", "Buttons").
 *
 * Pure: no clock (every entry point takes `now`), no queue, no scene, no
 * allocation. One file for the Pi, the ESP32 and the browser preview;
 * frameos/input_state.nim is its Nim side (JSON in and out, the panel's
 * geometry, the keyboard tables), tests/test_input_state.nim its tests.
 *
 * Positions are scene pixels, rotation and flip applied, in and out.
 */
#pragma once

#include <stdbool.h>
#include <stddef.h>
#include <stdint.h>

/* What an event says, in the order its JSON lists it: F(NAME, "key", member,
 * KIND). One list for an event read and an event made. */
#define FOS_INPUT_FIELDS(F) \
    F(PIN, "pin", pin, INT) \
    F(LABEL, "label", label, TEXT) \
    F(ROLE, "role", role, TEXT) \
    F(ACTION, "action", action, TEXT) \
    F(LEVEL, "level", level, INT) \
    F(WAKE, "wake", on, BOOL) \
    F(CLAIMED, "claimed", on, BOOL) \
    F(DELTA_X, "deltaX", delta_x, REAL) \
    F(DELTA_Y, "deltaY", delta_y, REAL) \
    F(X, "x", x, INT) \
    F(Y, "y", y, INT) \
    F(POINTER_ID, "pointerId", pointer_id, INT) \
    F(POINTER_TYPE, "pointerType", pointer_type, TEXT) \
    F(BUTTONS, "buttons", buttons, INT) \
    F(AT_MS, "atMs", at_ms, LONG) \
    F(BUTTON, "button", button, INT) \
    F(CODE, "code", code, TEXT) \
    F(KEY, "key", key, TEXT) \
    F(SHIFT, "shift", on, BOOL) \
    F(CTRL, "ctrl", on, BOOL) \
    F(ALT, "alt", on, BOOL) \
    F(META, "meta", on, BOOL) \
    F(REPEAT, "repeat", on, BOOL) \
    F(LINUX_CODE, "linuxCode", linux_code, INT) \
    F(POINTS, "points", points, POINTS) \
    F(DURATION_MS, "durationMs", duration_ms, INT) \
    F(EDGE, "edge", edge, TEXT) \
    F(DIRECTION, "direction", direction, TEXT) \
    F(START_X, "startX", start_x, INT) \
    F(START_Y, "startY", start_y, INT) \
    F(SCALE, "scale", scale, REAL) \
    F(TEXT, "text", text, TEXT)

typedef enum {
#define FOS_INPUT_AT(name, key, member, kind) FOS_INPUT_AT_##name,
    FOS_INPUT_FIELDS(FOS_INPUT_AT)
#undef FOS_INPUT_AT
    FOS_INPUT_FIELD_COUNT
} fos_input_field_at_t;

typedef enum {
#define FOS_INPUT_BIT(name, key, member, kind) FOS_INPUT_##name = 1u << FOS_INPUT_AT_##name,
    FOS_INPUT_FIELDS(FOS_INPUT_BIT)
#undef FOS_INPUT_BIT
} fos_input_bit_t;

typedef enum {
    FOS_INPUT_KIND_INT,
    FOS_INPUT_KIND_LONG,
    FOS_INPUT_KIND_REAL,
    FOS_INPUT_KIND_BOOL, /* its bit of `on` */
    FOS_INPUT_KIND_TEXT,
    FOS_INPUT_KIND_POINTS,
    FOS_INPUT_KIND_MOVE, /* read only: says the move is `relative` */
} fos_input_kind_t;

#define FOS_INPUT_READ_COUNT (FOS_INPUT_FIELD_COUNT + 2)

typedef struct {
    uint32_t has; /* FOS_INPUT_*: what it says */
    uint32_t on;  /* the true ones of its booleans */
    uint8_t event; /* FOS_INPUT_EVENT_*: its place in the contract */
    uint8_t origin; /* who said it, handed on as it came */
    bool relative; /* read: `move_x`, `move_y` are a relative mouse's counts, `scale` how many pixels one is */
    int32_t pin, level, x, y, pointer_id, buttons, button, linux_code, duration_ms, start_x, start_y, move_x, move_y;
    int32_t points_len; /* numbers in `points`: x, y, x, y, oldest first */
    int64_t at_ms;
    double delta_x, delta_y, scale;
    /* Never NULL; a made event's live for the call. */
    const char *label, *role, *action, *pointer_type, *code, *key, *edge, *direction, *text;
    const int32_t *points;
} fos_input_event_t;

typedef struct {
    const char *name;
    uint8_t kind;
    uint8_t offset;
} fos_input_field_t;

/* The fields above, then the two that are only ever read: movementX, movementY. */
extern const fos_input_field_t fos_input_fields[FOS_INPUT_READ_COUNT];
/* The contract's names of the events made, by `event`. */
extern const char *const fos_input_event_names[];
/* An event that says nothing: what a reader starts from. */
extern const fos_input_event_t fos_input_nothing;

/* Ten fingers, a pen and the mouse. A browser numbers every touch anew: the
 * pointer longest idle makes room (the mouse's, 0, never does). */
#ifndef FOS_INPUT_POINTERS_MAX
#define FOS_INPUT_POINTERS_MAX 12
#endif
/* Buttons held, or waiting for a second press. */
#ifndef FOS_INPUT_KEYS_MAX
#define FOS_INPUT_KEYS_MAX 8
#endif
#define FOS_INPUT_LABEL_MAX 48
#define FOS_INPUT_ROLE_MAX 16
#ifndef FOS_INPUT_HELD_MAX
#define FOS_INPUT_HELD_MAX 2 /* presses held back at an edge: a pen and its button */
#endif

typedef struct {
    int64_t at_ms;
    int32_t x, y, buttons, button;
    uint32_t on;
    uint8_t origin;
} fos_input_press_t;

typedef struct {
    int64_t down_at, seen, last_tap_at; /* ns */
    int32_t id, x, y, buttons, down_x, down_y, last_tap_x, last_tap_y;
    /* Two fingers down together are a pair, each from where it was when the
     * second went down. When the first lifts, a pair that moved is a pinch,
     * and neither finger makes a gesture of its own (`pinched`). */
    int32_t paired_with, pair_x, pair_y; /* -1: none */
    char type[12];
    uint8_t origin;
    /* A touch or pen press that began at an edge of the screen is held back
     * until it is an edgeSwipe (the frame's: `edge_taken`, and the scene hears
     * nothing of it) or not: then the press goes out, late. */
    uint8_t edge, held_count;
    bool down, moved /* left the tap slop */, long_pressed, has_last_tap, pinched;
    bool edge_taken, down_stamped, on_keys;
    fos_input_press_t held[FOS_INPUT_HELD_MAX];
} fos_input_pointer_t;

typedef struct {
    int64_t down_at, released_at; /* ns */
    int64_t at_ms;                /* the down's own stamp, -1 without one */
    int32_t pin, duration_ms;
    char label[FOS_INPUT_LABEL_MAX];
    char role[FOS_INPUT_ROLE_MAX];
    uint8_t origin;
    bool down;
    bool twice;        /* the second (or third) down of a run */
    bool third;        /* the second down, held back: a third may follow */
    bool long_pressed; /* its longPress came while it was held */
    bool wake;         /* began with the down that woke the device */
    bool chord;        /* held together with another key: nothing of its own */
} fos_input_key_t;

typedef struct {
    int32_t width, height; /* scene pixels */
    bool round;            /* only the inscribed circle takes touches */
    bool lost;             /* a queue dropped pointer input: what is down gets a cancel */
    /* Pointer 0, the one cursor every mouse moves. */
    bool cursor_shown, cursor_dirty;
    int32_t cursor_x, cursor_y;
    double carry_x, carry_y; /* what a fractional scale left of a move */
    int64_t cursor_moved_at;
    bool shift, ctrl, alt_left, alt_right, meta, caps_lock;
    /* Two keys held together: the frame's Back key, or a pair a map names. */
    bool chord_done, chord_back;
    uint8_t chord_origin;
    uint8_t pointer_count, key_count;
    int64_t chord_at, chord_at_ms;
    char chord_label[2 * FOS_INPUT_LABEL_MAX];
    fos_input_pointer_t pointers[FOS_INPUT_POINTERS_MAX];
    fos_input_key_t keys[FOS_INPUT_KEYS_MAX];
} fos_input_state_t;

void fos_input_init(fos_input_state_t *s, int width, int height, bool round);
/* One input event, from a device or a JSON payload: the events it means go to
 * fos_input_emit. `role` is resolved already (the label's default, the
 * rotation), x and y are scene pixels, `code` is the W3C one. */
void fos_input_apply(fos_input_state_t *s, void *ctx, const fos_input_event_t *in, int64_t now);
/* Time passing between events, never on one's way in: an edge seen earlier
 * (`at_ms`) advances the buttons to its own time. */
void fos_input_tick(fos_input_state_t *s, void *ctx, int64_t now);
/* Every pointer that is down lets go; `device` one device's alone (-1: all). */
void fos_input_cancel(fos_input_state_t *s, void *ctx, uint8_t origin, int device, bool mouse_too);
/* The pointer `in` is about, its position applied. */
const fos_input_pointer_t *fos_input_locate(fos_input_state_t *s, const fos_input_event_t *in);
/* Whether a tick soon has something to make: a key or a pointer on its way to
 * its longPress, a short press in its double-press window. Whoever pressed it
 * (a pin, a Bluetooth mouse, HTTP, the cloud, the console), and no longer once
 * the longPress is out: a pointer whose `up` never comes costs a host that
 * sleeps between ticks nothing. */
bool fos_input_waits_on_time(const fos_input_state_t *s);
int fos_input_pointers_down(const fos_input_state_t *s);
int fos_input_keys_down(const fos_input_state_t *s);
/* How far from its edge a held press must go to be the frame's swipe. */
int fos_input_edge_swipe_px(bool sideways, int width, int height);
