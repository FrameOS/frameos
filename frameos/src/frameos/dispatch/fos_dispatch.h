/*
 * The rules of the scene event dispatcher (frameos/event_loop.nim), on every
 * host: the two lanes events wait in and the order they leave them, what a
 * full lane lets go of, which queued event a newer one replaces, whose answer
 * a waiting caller hears, when a render is owed; and what a person's input
 * comes to on a dark or a locked screen, when a locked screen shows its
 * marks, and when the pulls from the top add up to safe mode (docs/events.md,
 * docs/buttons.md "The screen lock", docs/scene-layouts.md "Safe mode").
 *
 * Pure: no clock (a rule that needs the time is handed it), no scene, no
 * JSON, no allocation. An event is the header below, which the Nim envelope
 * begins with: its name is a number (events_gen.nim's `EventId`), and what
 * else it carries (a payload, a target, a device's values) stays with the
 * Nim, which the rules ask for the few values they need. One file for the
 * Pi, the ESP32 and the browser preview; tests/test_event_loop.nim and the
 * `dispatcher` cases of docs/event-fixtures.json are its tests.
 */
#pragma once

#include <stdbool.h>
#include <stddef.h>
#include <stdint.h>

enum {
    FOS_EVENT_FROM_RENDER = 1 << 0,  /* dispatched by a render or a lifecycle run, or by a handler of such an event */
    FOS_EVENT_PREPROCESSED = 1 << 1, /* through the input state already (a tick's longPress) */
    FOS_EVENT_VALUES = 1 << 2,       /* what a device made, as values: no payload */
    FOS_EVENT_RELATIVE = 1 << 3,     /* such a move in a relative mouse's counts, */
    FOS_EVENT_POSITION = 1 << 4,     /* or at a position */
};

/* What the rules read of an event. A Nim `int` is as wide as a pointer. */
typedef struct fos_event {
    struct fos_event *next; /* behind it in its lane */
    uint64_t seq;           /* order of arrival at this loop */
    ptrdiff_t pointer_id;   /* a move's pointer: what `coalesce: latest` goes by */
    uint8_t id;             /* its place in the contract; the last id for a scene's own */
    uint8_t origin;
    uint8_t flags;          /* FOS_EVENT_* */
} fos_event_t;

typedef struct {
    fos_event_t *first, *last;
    int32_t count;
} fos_lane_t;

/* Keys and touches that turned a dark screen on, until they lift. A key is
 * its label, its pin or a keyboard's code, told from another by its first
 * FOS_DISPATCH_KEY_MAX - 1 bytes. One more than there is room for takes the
 * place of the oldest, whose release never came. */
#define FOS_DISPATCH_WAKING_MAX 12
#define FOS_DISPATCH_KEYS_MAX 8
#define FOS_DISPATCH_KEY_MAX 48

/* When a locked screen shows its marks, the tabs beside the keys that unlock
 * it and the padlock (the `screenLock` payload's `icons`, event_loop.nim's
 * `LockIcons`): with the lock's picture for as long as it is locked, for
 * FOS_DISPATCH_LOCK_HINT_MS after a key or a touch at the frame, or never. */
enum { FOS_LOCK_ICONS_ALWAYS, FOS_LOCK_ICONS_TOUCH, FOS_LOCK_ICONS_NEVER };
#define FOS_DISPATCH_LOCK_HINT_MS 4000

typedef struct {
    /* Two lanes. Input, what a person did, waits behind everything else, so
     * a reboot or a scene switch is never stuck behind a drag. Within a
     * lane, order of arrival. */
    fos_lane_t lane[2];
    uint64_t next_seq;
    uint64_t watch_seq; /* the event whose fate a caller wants to hear */
    int64_t last_pull;  /* ns */
    int64_t hint_until; /* until when the marks a key or a touch brought show (ns, 0 for none) */
    int32_t capacity;   /* of each lane */
    int32_t dropped;    /* events refused because a lane was full; the host reports and resets it */
    int32_t pulls;      /* down from the top edge in a row */
    int32_t host_runs;  /* the host's own runs of a scene in progress (its render, its init) */
    /* Set when a lane dropped pointer input: what is down gets a cancel at
     * the next drain. The input state's own flag (fos_input_state_t `lost`),
     * which a cancel of every pointer clears. */
    bool *lost;
    bool draining, render_wanted, from_render, watching, watched_ok;
    bool display_on; /* as far as the dispatcher asked for it */
    /* The glass dimmed because nobody used the frame (the host's: an ESP32's
     * dim_after_seconds, fos_client.c): a key or a touch at the frame
     * brightens it and is the screen's, as on a dark screen. The host says
     * when it is lit otherwise. */
    bool dimmed;
    bool locked;     /* the screen lock */
    bool lock_stale;  /* a picture was asked for since the lock's was drawn */
    bool hint_wanted; /* a render for the lock's marks alone (fos_dispatch_hint) */
    bool hint_owed;   /* those marks are not on the picture yet (fos_dispatch_take_marks) */
    uint8_t lock_icons; /* FOS_LOCK_ICONS_* */
    uint16_t lifted;     /* bits: the ones that came up in the input being delivered, */
    uint8_t keys_lifted; /* forgotten once it is */
    uint8_t noting;      /* what the gate last said wakes the screen: a key (1), a touch (2) */
    uint8_t waking_count, key_count;
    /* One more of each than is kept: the one after the last is the one at
     * the gate. */
    ptrdiff_t waking[FOS_DISPATCH_WAKING_MAX + 1];
    char keys[FOS_DISPATCH_KEYS_MAX + 1][FOS_DISPATCH_KEY_MAX];
} fos_dispatch_t;

void fos_dispatch_init(fos_dispatch_t *d, int capacity, bool *lost);
/* After a run that never came back (an out-of-memory abort). The lanes are
 * intact; what is in them is still delivered. */
void fos_dispatch_reset(fos_dispatch_t *d);

/* ------------------------------------------------------------------ lanes */

/* The queued event a newer one of the same name takes the place of
 * (`coalesce: latest`), or NULL: the newest of its lane, from the same
 * origin and about the same pointer. Two relative moves a device made
 * (FOS_EVENT_VALUES | FOS_EVENT_RELATIVE) add up whatever their pointer. */
fos_event_t *fos_dispatch_latest(const fos_dispatch_t *d, bool input, int id, int origin, int flags,
                                 ptrdiff_t pointer_id);
/* An event's place in line, and whether a render dispatched it (never what
 * time passing made, FOS_EVENT_PREPROCESSED). */
void fos_dispatch_stamp(fos_dispatch_t *d, fos_event_t *event);
/* Stamps an event and puts it at the end of its lane. Returns what the lane
 * let go of, for the caller to free: NULL, the event itself (the lane is
 * full: dropped and counted), or the newest queued move (a `pointerUp` or a
 * `pointerCancel` makes room that way, so a scene is never stuck "pressed").
 * `pointer`: a pointer's event, whose loss cancels what is down. */
fos_event_t *fos_dispatch_put(fos_dispatch_t *d, fos_event_t *event, bool input, bool pointer);
/* The next event to deliver, the main lane ahead of input, or NULL. */
fos_event_t *fos_dispatch_next(fos_dispatch_t *d);
/* It ran, and came to something or not. */
void fos_dispatch_done(fos_dispatch_t *d, const fos_event_t *event, bool ok);
/* Whether an event of `id` waits in the input lane. */
bool fos_dispatch_waits(const fos_dispatch_t *d, int id);
/* A caller wants to hear what becomes of the next event it puts: returns the
 * count of dropped events to hand back to fos_dispatch_watched, which is
 * false when that event came to nothing or was dropped. */
int fos_dispatch_watch(fos_dispatch_t *d);
bool fos_dispatch_watched(fos_dispatch_t *d, int dropped_before);
/* After a drain: whether the host is asked for a render, for a picture
 * somebody asked for or for a locked screen's marks alone. A picture asked
 * for is one a locked screen draws its lock's again for; its marks coming
 * up leave that picture as it is. */
bool fos_dispatch_take_render(fos_dispatch_t *d);

/* ------------------------------------------------------------------ input */

typedef enum {
    FOS_GATE_DELIVER, /* on to the maps and the scene */
    FOS_GATE_SKIP,    /* it goes nowhere */
    FOS_GATE_WAKE,    /* the screen turns on, and that is all it does */
    FOS_GATE_HINT,    /* it goes nowhere, and a locked screen's marks come up for it (fos_dispatch_hint) */
} fos_gate_t;

/* What the gate reads of an event, when a rule needs it (fos_dispatch_text,
 * fos_dispatch_number): event_loop.nim has the names. */
typedef enum {
    FOS_DISPATCH_LABEL,
    FOS_DISPATCH_CODE,
    FOS_DISPATCH_KEY,
    FOS_DISPATCH_ACTION,
    FOS_DISPATCH_PIN,
    FOS_DISPATCH_POINTER_ID,
} fos_dispatch_field_t;

/* Before the events one input came to are put through the gate, */
void fos_dispatch_gate_begin(fos_dispatch_t *d);
/* each of them: `id` its name, `at_frame` whether it was made at the frame
 * (a driver, or the console standing in for one) and not sent to it. A key
 * or a touch on a dark screen turns it on and goes nowhere else, nor does
 * the rest of that press; on a dimmed one, at the frame, the same, and the
 * screen is lit again; a locked screen lets through only what unlocks it,
 * and where its marks wait for a key or a touch, a finger down or a key's
 * press brings them. */
fos_gate_t fos_dispatch_gate(fos_dispatch_t *d, void *ctx, int id, bool at_frame);
/* The screen is on and lit, after FOS_GATE_WAKE: the key or touch that did
 * it is one to keep from the scene until it lifts. */
void fos_dispatch_woke(fos_dispatch_t *d);
/* and after them: what came up is forgotten. */
void fos_dispatch_gate_end(fos_dispatch_t *d);

/* ------------------------------------------------------------ the lock */

/* Locked, with its marks shown as `icons` says, or unlocked: a new lock or
 * none, so no marks are up and its picture is to be drawn. */
void fos_dispatch_lock(fos_dispatch_t *d, bool locked, int icons);
/* Somebody pressed or touched a locked frame that hides its marks until
 * then (FOS_GATE_HINT): they show for a while, so the frame says it is
 * locked and what opens it. One more press while they show only keeps them
 * longer. `now` in ns, as below. */
void fos_dispatch_hint(fos_dispatch_t *d, int64_t now);
/* How long the marks a key or a touch brought still show: when the lock's
 * picture is to be drawn again, without them. 0 or less when none are up. */
int64_t fos_dispatch_hint_left(const fos_dispatch_t *d, int64_t now);
/* Whether a locked screen's picture carries its marks now. */
bool fos_dispatch_marks_shown(const fos_dispatch_t *d, int64_t now);
/* A locked pass has its picture: whether the marks go on it. The ones a key
 * or a touch asked for count their time from here, not from the key: the
 * pass that brings them may have had the whole picture to draw first, and
 * marks whose time ran out before they were drawn were never seen. */
bool fos_dispatch_take_marks(fos_dispatch_t *d, int64_t now);

/* A swipe in from an edge, `top` or another: true when it is the last of the
 * pulls from the top that make safe mode. */
bool fos_dispatch_pull(fos_dispatch_t *d, bool top, int64_t now);
