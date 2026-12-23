/*
 * The pointer and the keys over JSX UIs (docs/jsx-ui.md "Events", "Keys"):
 * what a tap, a press, a move, a key or a tick of the UI's timer does to the
 * elements the last render drew. One file for the Pi, the ESP32 and the
 * browser preview; ui/events.nim is its Nim side: which UIs there are, an
 * event's JSON, a field's text, and the handlers in an app's JavaScript.
 *
 * The rules run over plain values: a UI's regions (ui/layout.nim UiRegion),
 * what the pointer and the keyboard are doing (UiInput, which the layout
 * reads) and what this file keeps of a UI between events
 * (fos_ui_target_t). No allocation, and no JSON: what needs either is asked
 * of the host (fos_ui_host.h).
 */
#pragma once

#include <stdbool.h>
#include <stddef.h>
#include <stdint.h>

#include "fos_ui_glide.h"

/* ui/layout.nim UiEvent: the handlers an element can have. */
enum {
    FOS_UE_CLICK,
    FOS_UE_DOUBLE_CLICK,
    FOS_UE_LONG_PRESS,
    FOS_UE_POINTER_DOWN,
    FOS_UE_POINTER_UP,
    FOS_UE_POINTER_MOVE,
    FOS_UE_SWIPE,
    FOS_UE_PINCH,
    FOS_UE_CHANGE,
    FOS_UE_KEY_DOWN,
    FOS_UE_SCROLL,
    FOS_UE_COUNT
};

/* An event, by its name (fos_ui_event_of). Up to FOS_UI_PINCH it is the
 * UiEvent whose handlers it runs. */
enum {
    FOS_UI_TAP,
    FOS_UI_DOUBLE_TAP,
    FOS_UI_LONG_PRESS,
    FOS_UI_POINTER_DOWN,
    FOS_UI_POINTER_UP,
    FOS_UI_POINTER_MOVE,
    FOS_UI_SWIPE,
    FOS_UI_PINCH,
    FOS_UI_POINTER_CANCEL,
    FOS_UI_WHEEL,
    FOS_UI_KEY_DOWN,
    FOS_UI_TEXT_INPUT,
    FOS_UI_TIMER,
    FOS_UI_BUTTON,
    FOS_UI_ACTION,
    FOS_UI_OTHER
};

/* The keys the rules know by name (fos_ui_key_of). */
enum {
    FOS_UI_KEY_LEFT,
    FOS_UI_KEY_RIGHT,
    FOS_UI_KEY_HOME,
    FOS_UI_KEY_END,
    FOS_UI_KEY_UP,
    FOS_UI_KEY_DOWN_ARROW,
    FOS_UI_KEY_BACKSPACE,
    FOS_UI_KEY_DELETE,
    FOS_UI_KEY_ENTER,
    FOS_UI_KEY_ESCAPE,
    FOS_UI_KEY_TAB,
    FOS_UI_KEY_NONE
};

/* Handler numbers that are not an app's (ui/keyboard.nim, ui/layout.nim). */
#define FOS_UI_KEY_BASE (1 << 20)
#define FOS_UI_ACCENT_BASE (FOS_UI_KEY_BASE + 256)
#define FOS_UI_SELECT_BASE (FOS_UI_ACCENT_BASE + 192)
#define FOS_UI_OPTION_BASE (FOS_UI_KEY_BASE + 512)
#define FOS_UI_LINK_OPEN (FOS_UI_KEY_BASE / 2)
#define FOS_UI_LINK_CLOSE (FOS_UI_LINK_OPEN + 1)

/* ui/layout.nim UiRegion, field for field (ui/events.nim asserts so). */
typedef struct {
    float x, y, w, h;
    float visible[4];
    fos_int key;
    fos_int handlers[FOS_UE_COUNT];
    bool hover, active, group;
    uint8_t field;
    fos_int label_for;
    float scroll_x, scroll_y;
    int32_t scroller;
    bool scene;
    uint8_t cursor;
    float cursor_band;
} fos_ui_region_t;

/* A Nim seq or string where it lies in a Nim object. The rules read its
 * length, and empty it as Nim's own `setLen(0)` does: by its length alone. */
typedef struct {
    fos_int len;
    void *p;
} fos_nim_list_t;

/* ui/layout.nim UiInput, field for field (ui/events.nim asserts so). */
typedef struct {
    fos_nim_list_t hovered, pressed;
    fos_int focus, caret, sel;
    bool anchor;
    float anchor_x, anchor_y;
    bool secret, word, handles, menu;
    fos_nim_list_t text;
    bool place;
    float place_x, place_y;
    bool keyboard;
    uint8_t page;
    fos_int shift, accents;
    float accent_x, accent_from;
    fos_int accent_lit, flash;
    bool flash_drawn, pressed_drawn, glide_drawn, reveal, slow, paper, round;
    fos_nim_list_t scrolls;
    fos_int line_step;
    float goal_x;
    bool goal;
    fos_int open;
    bool fresh;
    fos_nim_list_t link;
    fos_int ring, turn;
    bool turn_back;
    float turn_from;
    fos_int turn_steps;
} fos_ui_input_t;

#define FOS_UI_CAPTURES 12

/* One UI: ui/events.nim's UiTarget, field for field as far as `captures`
 * (ui/events.nim asserts so; what follows there is Nim's alone). Times are the
 * host's monotonic clock in nanoseconds. */
typedef struct {
    fos_nim_list_t regions; /* the last render's fos_ui_region_t, in paint order */
    struct {
        void *run, *env;
    } call;                   /* the way into the app's handlers; `run` NULL for none */
    fos_ui_input_t in;        /* what the pointer and the keyboard are doing, for the next layout */
    float offset_x, offset_y; /* the UI's corner in the scene's canvas */
    float scale;              /* canvas pixels per layout pixel; 0 = 1 */
    bool input_only;          /* the pointer changed what it is over and no handler ran */
    bool declined;            /* the pointer handler just run returned false */
    /* A press on a box that scrolls: the pointer, the box, where the press
     * was last seen; `dragging` once it moved far enough to be a scroll. */
    bool dragging, dragged;
    fos_int drag_pointer, drag_key;
    float drag_x, drag_y;
    /* The finger dragging it, timed, and a box let go while it moved: its
     * key + 1 (0: none), the way it goes, how long each way takes, from when. */
    fos_ui_finger_t finger;
    fos_int coasting;
    float coast_from[2], coast_to[2], coast_for[2];
    fos_int coast_at;
    fos_int hold_pointer; /* the pointer whose hold opened a key's accents, -1 for none */
    /* A key held that types again (backspace). */
    fos_int repeat_pointer, repeat_code, repeats;
    int64_t repeat_due;
    /* The key just typed and a quick tap's press: lit until, once a render showed them. */
    int64_t flash_due, press_due;
    bool flash_seen, press_linger, press_seen;
    /* A finger that went down on the space bar. */
    bool space_dragging;
    fos_int space_pointer;
    float space_x, space_y, space_step, space_row;
    fos_int space_cols, space_rows;
    fos_int swallow_tap;
    /* The character key a finger went down on. */
    fos_int glide_pointer, glide_code;
    float glide_x, glide_y, glide_w;
    int64_t glide_at;
    /* A press that selects text in the focused field as it drags. */
    fos_int select_pointer;
    float select_x, select_y, select_dx, select_dy;
    bool select_kept;
    /* The presses held: each pointer and the key of the element holding it.
     * FOS_UI_CAPTURES at most, the oldest let go past it. */
    uint8_t held;
    struct {
        fos_int pointer, key;
    } captures[FOS_UI_CAPTURES];
} fos_ui_target_t;

/* An event as the rules read it. */
typedef struct {
    uint8_t kind; /* FOS_UI_* */
    bool placed;  /* it says where: x and y */
    bool touch;   /* a finger's */
    bool primary; /* button 0 */
    bool shift, ctrl, alt, meta;
    bool keys_only; /* a press on the frame's keyboard: for the UI whose field has it */
    /* Set while the scene's UIs hear it: one of them holds this pointer's
     * press; a handler ran. */
    bool capturing, handled;
    double x, y; /* in the scene's pixels: where a swipe or a pinch began, else where it is */
    double delta_x, delta_y; /* a wheel's notches */
    fos_int pointer;
    fos_int at_ms;         /* when the host saw it; 0 unsaid */
    int64_t now;
    const char *key, *code; /* a key's, "" for none */
    void *name, *payload;   /* the host's own: the event as a handler is handed it */
} fos_ui_event_t;

extern bool fos_ui_typed_keys;     /* a key was typed on a keyboard: fields need none on the screen */
extern bool fos_ui_wheel_scrolled; /* a wheel scrolled a box (set, never cleared, here) */

int fos_ui_event_of(const char *name);
int fos_ui_key_of(const char *name);
const char *fos_ui_key_name(int key); /* "" for FOS_UI_KEY_NONE */

/* One event for one UI of the scene it went to: fos_ui_before for every UI
 * there is (`mine`: of that scene) and then fos_ui_event for the scene's.
 * True when a new picture is due. */
bool fos_ui_before(fos_ui_target_t *t, fos_ui_event_t *e, bool mine);
bool fos_ui_event(fos_ui_target_t *t, fos_ui_event_t *e);
/* The UI's timer: whether one is running, whether it is due (`mine`: its
 * scene shows), and what its tick does. */
bool fos_ui_timer_pending(const fos_ui_target_t *t);
bool fos_ui_timer_due(fos_ui_target_t *t, bool mine, int64_t now);
bool fos_ui_time_passed(fos_ui_target_t *t, int64_t now);

/* Questions of what the last render drew. x, y are the scene's pixels. */
bool fos_ui_listens(const fos_ui_target_t *t, int event);
bool fos_ui_over_scene(const fos_ui_target_t *t, int event, float x, float y, fos_int pointer);
bool fos_ui_takes(const fos_ui_region_t *r);
bool fos_ui_takes_press_at(const fos_ui_target_t *t, float x, float y);
bool fos_ui_keyboard_at(const fos_ui_target_t *t, float x, float y);
bool fos_ui_keyboard_field(const fos_ui_target_t *t, float field[4]);
fos_int fos_ui_region_of(const fos_ui_target_t *t, fos_int key);
fos_int fos_ui_capture_of(const fos_ui_target_t *t, fos_int pointer);
/* An element Tab stops at; with a <select>'s list up, its options alone. */
bool fos_ui_stop(const fos_ui_region_t *r, bool list);
/* Whether the region is one the pointer at lx, ly (the UI's pixels) is over
 * (`hover:`, a group), or with `active` presses (`active:`). */
bool fos_ui_under(const fos_ui_region_t *r, float lx, float ly, bool active);
/* The topmost `<Scene>` at x, y, -1 for none, and where in it that is:
 * `hit` is localX, localY, width, height. */
fos_int fos_ui_scene_at(const fos_ui_target_t *t, double x, double y, float hit[4]);
/* The element whose mouse cursor shows at x, y: the one holding `pointer`'s
 * press (`held`), else the topmost there; -1 for none. `local`: where in it. */
fos_int fos_ui_cursor_at(const fos_ui_target_t *t, float x, float y, fos_int pointer, float local[2], bool *held);

/* The frame's `back`: whether something is up that it puts away, and that. */
bool fos_ui_back_closes(const fos_ui_target_t *t);
bool fos_ui_close_for_back(fos_ui_target_t *t);
/* A field that says `autoFocus` came up: it has the keyboard, as if tapped at its end. */
bool fos_ui_focus(fos_ui_target_t *t, fos_int key);

/* Tab (FOS_UI_KEY_TAB; `back`: Shift+Tab), Enter or Escape for the `n` UIs of
 * `list` as one. `typed`: on a keyboard. `dry`: whether it would, nothing
 * done. */
bool fos_ui_keys(fos_ui_target_t *const *list, fos_int n, int key, bool back, bool typed, bool dry);
/* `uiAction` (docs/events.md, by voice): the element at region `i` pressed as
 * a tap in its middle would (FOS_UI_ACT_TAP), a field given `e`'s `text` at
 * its end (FOS_UI_ACT_TYPE, `text`: there is some) or in place of what it
 * says (FOS_UI_ACT_SET), with Enter after it with `submit`, or a box scrolled
 * by `by` of its size (FOS_UI_ACT_SCROLL). True when the UI changed. */
enum { FOS_UI_ACT_TAP, FOS_UI_ACT_TYPE, FOS_UI_ACT_SET, FOS_UI_ACT_SCROLL };
bool fos_ui_act(fos_ui_target_t *t, fos_int i, int what, bool text, bool submit, float by, const fos_ui_event_t *e);
/* A frame's button as the keys: its key for fos_ui_keys (FOS_UI_KEY_NONE for a
 * role that is none), `back` and how many times; 0 times for one that is none. */
int fos_ui_button_key(const char *role, const char *action, bool *back, int *times);
