/* The pointer and the keys over JSX UIs: fos_ui_events.h. */
#include "fos_ui_events.h"

#include <math.h>
#include <string.h>

#include "fos_input_gen.h"
#include "fos_ui_host.h"

typedef fos_ui_target_t T;
typedef fos_ui_region_t R;
typedef fos_ui_input_t I;
typedef fos_ui_event_t E;

/* A UI's regions, where its Nim seq keeps them. */
#define rs(t) ((const R *)((const fos_int *)(t)->regions.p + 1))

enum {
    CLICK = FOS_UE_CLICK,
    DOUBLE_CLICK = FOS_UE_DOUBLE_CLICK,
    LONG_PRESS = FOS_UE_LONG_PRESS,
    POINTER_DOWN = FOS_UE_POINTER_DOWN,
    POINTER_UP = FOS_UE_POINTER_UP,
    POINTER_MOVE = FOS_UE_POINTER_MOVE,
    SWIPE = FOS_UE_SWIPE,
    SCROLL = FOS_UE_SCROLL,
};
enum { KEY_BASE = FOS_UI_KEY_BASE, ACCENT_BASE = FOS_UI_ACCENT_BASE, SELECT_BASE = FOS_UI_SELECT_BASE };
enum { OPTION_BASE = FOS_UI_OPTION_BASE, LINK_OPEN = FOS_UI_LINK_OPEN, LINK_CLOSE = FOS_UI_LINK_CLOSE };
/* ui/keyboard.nim: the keys that are no character, its pages, a selection's menu. */
enum { K_SHIFT = 1, K_BACKSPACE, K_ENTER, K_LETTERS, K_SYMBOLS, K_MORE, K_CAPS_LOCK, K_TAB };
enum { PAGE_LETTERS, PAGE_SYMBOLS, PAGE_MORE, PAGE_NUMBERS };
enum { EDIT_CUT = 2, EDIT_COPY, EDIT_PASTE, EDIT_SELECT_ALL };

#define MS 1000000LL
#define TAP_SLOP FOS_INPUT_GESTURE_TAP_SLOP_PX
#define FLASH_MS 250       /* how long a key just typed stays lit after a render first shows it */
#define PRESS_LINGER_MS 150 /* how long a quick tap's press shows after a render first draws it */
/* Backspace held: one erase at the long press, then one every REPEAT_FIRST_MS,
 * every REPEAT_FAST_MS after REPEAT_FAST_AFTER of them. */
#define REPEAT_FIRST_MS 100
#define REPEAT_FAST_MS 50
#define REPEAT_FAST_AFTER 12
#define GLIDE_KEYS 1.5 /* how many of its key's widths a glide goes sideways at least */
#define GLIDE_MS 250    /* and in how long at most, from the press to the tap */
#define WHEEL_NOTCH_PX 72.0 /* a notch of the wheel: about three lines of text */

bool fos_ui_typed_keys;
bool fos_ui_wheel_scrolled;
extern bool fos_ui_quick_tap_lingers; /* ui/events.nim quickTapLingers */

/* ------------------------------------------------------------ small things */

#define minf fos_ui_minf
#define maxf fos_ui_maxf
#define clampf fos_ui_clampf

static double clampd(double x, double a, double b)
{
    return x < a ? a : x > b ? b : x;
}

static fos_int clampi(fos_int x, fos_int a, fos_int b)
{
    return x < a ? a : x > b ? b : x;
}

/* The place of `word` in a list of words, each ended by a 0 and the list by
 * one more; how many there are when it is none of them. */
static int word_in(const char *list, const char *word)
{
    int i = 0;
    for (; *list; list += strlen(list) + 1, i++)
        if (strcmp(list, word) == 0)
            break;
    return i;
}

static const char key_names[] =
    "ArrowLeft\0ArrowRight\0Home\0End\0ArrowUp\0ArrowDown\0Backspace\0Delete\0Enter\0Escape\0Tab\0";

int fos_ui_event_of(const char *name)
{
    return word_in("tap\0doubleTap\0longPress\0pointerDown\0pointerUp\0pointerMove\0swipe\0pinch\0"
                   "pointerCancel\0wheel\0keyDown\0textInput\0uiTimer\0button\0uiAction\0",
                   name);
}

int fos_ui_key_of(const char *name)
{
    return word_in(key_names, name);
}

const char *fos_ui_key_name(int key)
{
    const char *name = key_names;
    while (key-- > 0)
        name += strlen(name) + 1;
    return name;
}

/* ----------------------------------------------------------------- regions */

static bool scrolls(const R *r)
{
    return r->scroll_x > 0 || r->scroll_y > 0;
}

/* Under the point, where it shows (a box that scrolls cuts off the rest). */
static bool inside(const R *r, float lx, float ly)
{
    return lx >= r->visible[0] && ly >= r->visible[1] && lx < r->visible[2] && ly < r->visible[3];
}

/* Where a number below is a double (a literal with no `f`, a point as the
 * event had it), the rule was always worked out so: main's Nim did, and
 * the fuzzer that holds this file to it compares every bit of the state. */

/* The largest float that is not past `v`: a region's edges are floats, so a
 * point read as a double is on the side of each edge that this is. (The walks
 * of fos_ui_event that find what hears an event always compared the point as
 * the double it was read as; one float made once is the same answers without
 * a double compare per edge.) */
static __attribute__((noinline)) float below(double v)
{
    union {
        float f;
        uint32_t bits;
    } u = {(float)v};
    if ((double)u.f > v)
        u.bits += u.f > 0 ? -1 : 1;
    return u.f;
}

/* A `<Scene>` or `<yield />` at the point, in paint order: what the UI drew
 * under it is covered there, and hears nothing of the pointer. */
static bool over_scene(const R *r, float lx, float ly)
{
    return r->scene && inside(r, lx, ly);
}

/* A field that holds text: an <input> or a <textarea>, not a <select>. */
static bool types_in(const R *r)
{
    return r->field > 0 && r->field < 4;
}

/* An element Tab stops at; with a <select>'s list up, its options alone. */
bool fos_ui_stop(const R *r, bool list)
{
    const fos_int handler = r->handlers[CLICK] - 1;
    return list ? handler >= OPTION_BASE : r->field > 0 || (handler >= 0 && handler <= LINK_OPEN);
}

/* A box that scrolls up and down (not a field's text): the keys turn its pages. */
static bool pages(const R *r)
{
    return r->scroll_y > 0 && r->field == 0;
}

/* The canvas's pixels as the UI's own: at render scale 2 a UI laid out at half
 * the canvas's size is drawn twice as large. */
static float scale_of(const T *t)
{
    return t->scale > 0 ? t->scale : 1;
}

/* The last render's region for the element at `key`, -1 when it drew none. */
fos_int fos_ui_region_of(const T *t, fos_int key)
{
    for (fos_int i = 0; i < t->regions.len; i++)
        if (rs(t)[i].key == key && rs(t)[i].label_for == 0)
            return i;
    return -1;
}

/* Whether the region at `i` is inside the box that scrolls at `box`. */
static bool in_box(const T *t, fos_int i, fos_int box)
{
    const int32_t key = (int32_t)(rs(t)[box].key + 1);
    for (int n = 0; n < 64; n++) {
        const int32_t s = rs(t)[i].scroller;
        if (s == key)
            return true;
        if (s <= 0)
            break;
        i = fos_ui_region_of(t, s - 1);
        if (i < 0)
            break;
    }
    return false;
}

/* Whether Tab stops at region `i`: an element to press, or a box that
 * scrolls with nothing to press showing in it, whose pages the keys turn. */
static bool stops(const T *t, fos_int i, bool list)
{
    const R *r = &rs(t)[i];
    if (fos_ui_stop(r, list))
        return true;
    if (list || !pages(r))
        return false;
    for (fos_int j = i + 1; j < t->regions.len; j++)
        if (fos_ui_stop(&rs(t)[j], false) && in_box(t, j, i))
            return false;
    return true;
}

/* Something up that the frame's `back` puts away (fos_ui_close_for_back). */
bool fos_ui_back_closes(const T *t)
{
    return t->in.focus > 0 || t->in.open > 0 || t->in.link.len > 0;
}

/* Whether the keys have somewhere to go in the UI. */
static bool walkable(const T *t)
{
    if (t->in.ring > 0 || fos_ui_back_closes(t))
        return true;
    for (fos_int i = 0; i < t->regions.len; i++)
        if (stops(t, i, false))
            return true;
    return false;
}

static bool wants(const R *r, int event, bool slow)
{
    const fos_int *h = r->handlers;
    switch (event) {
    case FOS_UI_POINTER_MOVE:
        return r->hover || r->group || h[POINTER_MOVE] > 0 || scrolls(r);
    case FOS_UI_POINTER_DOWN:
        /* A field: a mouse pressed on it selects as it drags. */
        if (types_in(r))
            return true;
        /* fall through */
    case FOS_UI_POINTER_UP:
    case FOS_UI_POINTER_CANCEL:
        return r->active || r->hover || r->group || h[POINTER_DOWN] > 0 || h[POINTER_UP] > 0 ||
               h[POINTER_MOVE] > 0 || scrolls(r);
    case FOS_UI_TAP:
        return r->field > 0 || h[CLICK] > 0 || r->label_for > 0;
    case FOS_UI_LONG_PRESS:
        /* On a slow panel a hold on what only clicks is its click (fos_ui_event). */
        if (slow && h[CLICK] > 0)
            return true;
        /* fall through */
    case FOS_UI_DOUBLE_TAP:
        /* A field: the word there is selected, as on a phone. */
        return types_in(r) || r->label_for > 0 || h[event] > 0;
    case FOS_UI_WHEEL:
        return scrolls(r);
    default:
        return event <= FOS_UI_PINCH && h[event] > 0;
    }
}

bool fos_ui_timer_pending(const T *t)
{
    return t->in.flash > 0 || t->repeat_pointer >= 0 || t->press_linger || t->coasting > 0;
}

/* Whether the UI wants `event`: the dispatcher builds a pointer event only
 * for a scene that listens. A field with the keyboard wants keys, and a tap
 * anywhere (one elsewhere puts it away); a key's accents want the finger
 * that holds it, wherever it slides. */
bool fos_ui_listens(const T *t, int event)
{
    const I *in = &t->in;
    const bool follows = event == FOS_UI_POINTER_MOVE || event == FOS_UI_POINTER_UP || event == FOS_UI_POINTER_CANCEL;
    const bool keys = event == FOS_UI_KEY_DOWN;
    /* What a person could do at the screen, by voice: a UI that drew anything. */
    if (event == FOS_UI_ACTION)
        return t->regions.len > 0;
    if (in->focus > 0 && (event == FOS_UI_TAP || keys || event == FOS_UI_TEXT_INPUT))
        return true;
    if ((in->accents > 0 || t->select_pointer >= 0) && follows)
        return true;
    /* A key held lets go, the space bar may be dragged. */
    if (in->keyboard && (follows || event == FOS_UI_POINTER_DOWN) && event != FOS_UI_POINTER_MOVE)
        return true;
    if (t->space_pointer >= 0 && event == FOS_UI_POINTER_MOVE)
        return true;
    /* A selection's handle may be dragged. */
    if (in->handles && event == FOS_UI_POINTER_DOWN)
        return true;
    if (event == FOS_UI_TIMER && fos_ui_timer_pending(t))
        return true;
    /* Tab, Enter and Escape, and the frame's buttons as them. */
    if ((keys || event == FOS_UI_BUTTON) && walkable(t))
        return true;
    for (fos_int i = 0; i < t->regions.len; i++)
        if (wants(&rs(t)[i], event, in->slow))
            return true;
    return false;
}

/* Whether a pointer event at (x, y) over a `<Scene>` or `<yield />` the UI
 * embeds is the UI's instead: an element drawn over the scene there that
 * wants the event, or the UI holding this pointer's press. */
bool fos_ui_over_scene(const T *t, int event, float x, float y, fos_int pointer)
{
    /* A press it holds is its own; a new press goes by where it lands. */
    if (event != FOS_UI_POINTER_DOWN && fos_ui_capture_of(t, pointer) >= 0)
        return true;
    const float scale = scale_of(t), lx = (x - t->offset_x) / scale, ly = (y - t->offset_y) / scale;
    for (fos_int i = t->regions.len - 1; i >= 0; i--) {
        const R *r = &rs(t)[i];
        if (inside(r, lx, ly)) {
            if (r->scene)
                break;
            if (wants(r, event, t->in.slow))
                return true;
        }
    }
    return false;
}

/* Whether the region is one to press: a field, its label, or an element with
 * a handler a press on it runs. Not what only scrolls, swipes or hears keys:
 * a tap there does nothing, and must not click. */
bool fos_ui_takes(const R *r)
{
    if (r->field > 0 || r->label_for > 0)
        return true;
    for (int i = CLICK; i <= POINTER_MOVE; i++)
        if (r->handlers[i] > 0)
            return true;
    return false;
}

bool fos_ui_takes_press_at(const T *t, float x, float y)
{
    const float scale = scale_of(t), lx = (x - t->offset_x) / scale, ly = (y - t->offset_y) / scale;
    for (fos_int i = 0; i < t->regions.len; i++)
        if (inside(&rs(t)[i], lx, ly) && fos_ui_takes(&rs(t)[i]))
            return true;
    return false;
}

/* Whether the keyboard on the screen is under (x, y), as the last render drew
 * it: its outer keys reach the screen's edges, and a finger there is a key,
 * never an edge swipe. */
bool fos_ui_keyboard_at(const T *t, float x, float y)
{
    if (!t->in.keyboard)
        return false;
    const float scale = scale_of(t), lx = (x - t->offset_x) / scale, ly = (y - t->offset_y) / scale;
    for (fos_int i = 0; i < t->regions.len; i++)
        /* The keyboard's own box: its handler is the one between the keys. */
        if (rs(t)[i].handlers[CLICK] - 1 == KEY_BASE && inside(&rs(t)[i], lx, ly))
            return true;
    return false;
}

/* The UI with the keyboard on the screen up: where its focused field is in
 * the scene's canvas (x, y, w, h). False when it does not have it up. */
bool fos_ui_keyboard_field(const T *t, float field[4])
{
    if (!t->in.keyboard || t->in.focus <= 0)
        return false;
    const float scale = scale_of(t);
    memset(field, 0, 4 * sizeof(float));
    for (fos_int i = 0; i < t->regions.len; i++) {
        const R *r = &rs(t)[i];
        if (r->key == t->in.focus - 1) {
            field[0] = t->offset_x + r->x * scale;
            field[1] = t->offset_y + r->y * scale;
            field[2] = r->w * scale;
            field[3] = r->h * scale;
            break;
        }
    }
    return true;
}

/* Where in the element a point of the UI is, and how big the element is. */
static void hit_of(const R *r, double lx, double ly, float hit[4])
{
    hit[0] = (float)(lx - r->x);
    hit[1] = (float)(ly - r->y);
    hit[2] = r->w;
    hit[3] = r->h;
}

fos_int fos_ui_scene_at(const T *t, double x, double y, float hit[4])
{
    const float scale = scale_of(t);
    const double lx = (x - t->offset_x) / scale, ly = (y - t->offset_y) / scale;
    for (fos_int i = t->regions.len - 1; i >= 0; i--)
        if (over_scene(&rs(t)[i], below(lx), below(ly))) {
            hit_of(&rs(t)[i], lx, ly, hit);
            return i;
        }
    return -1;
}

fos_int fos_ui_cursor_at(const T *t, float x, float y, fos_int pointer, float local[2], bool *held)
{
    const float scale = scale_of(t), lx = (x - t->offset_x) / scale, ly = (y - t->offset_y) / scale;
    const fos_int key = fos_ui_capture_of(t, pointer);
    fos_int i = t->regions.len - 1;
    *held = key >= 0;
    if (*held)
        i = fos_ui_region_of(t, key);
    else
        while (i >= 0 && !inside(&rs(t)[i], lx, ly))
            i--;
    if (i >= 0) {
        local[0] = lx - rs(t)[i].x;
        local[1] = ly - rs(t)[i].y;
    }
    return i;
}

/* The key of the keyboard on the screen nearest the point, by its byte; -1
 * when none was drawn. A tap between the keys, or in the keyboard's margin at
 * the very edge of the screen, is the key beside it, as on a phone. */
static fos_int nearest_key(const T *t, float lx, float ly)
{
    fos_int key = -1;
    float best = INFINITY;
    for (fos_int i = 0; i < t->regions.len; i++) {
        const R *r = &rs(t)[i];
        const fos_int code = r->handlers[CLICK] - 1 - KEY_BASE;
        if (code <= 0 || code >= ACCENT_BASE - KEY_BASE)
            continue; /* not a key: the app's, the keyboard's own box, or an accent */
        const float dx = maxf(maxf(r->visible[0] - lx, lx - r->visible[2]), 0);
        const float dy = maxf(maxf(r->visible[1] - ly, ly - r->visible[3]), 0);
        const float d = dx * dx + dy * dy;
        if (d < best) {
            best = d;
            key = code;
        }
    }
    return key;
}

/* The accent whose x is nearest lx, by its number, while the finger is no
 * further from the row than the key it holds (above the row, or two rows
 * below it); -1 when it is, -2 when the last render drew no row. On a
 * letter's row (its symbol first), by how far the finger went from where it
 * held, from the symbol: as ui/layout.nim's `accentPopup`. */
static fos_int accent_near(const T *t, float lx, float ly)
{
    fos_int near = -2;
    float best = INFINITY, top = INFINITY, bottom = 0, x = lx;
    if (fos_ui_host_forms(t->in.accents, t->in.page) >= 256)
        for (fos_int i = 0; i < t->regions.len; i++) {
            const R *r = &rs(t)[i];
            if (r->handlers[CLICK] - 1 == ACCENT_BASE)
                x = lx - t->in.accent_from + r->x + r->w / 2;
        }
    for (fos_int i = 0; i < t->regions.len; i++) {
        const R *r = &rs(t)[i];
        const fos_int handler = r->handlers[CLICK] - 1;
        if (handler < ACCENT_BASE || handler >= SELECT_BASE)
            continue;
        top = minf(top, r->y);
        bottom = maxf(bottom, r->y + r->h);
        const float d = fabsf(x - (r->x + r->w / 2));
        if (d < best) {
            best = d;
            near = handler - ACCENT_BASE;
        }
    }
    if (near >= 0 && (ly < top - (bottom - top) || ly > bottom + 3 * (bottom - top)))
        near = -1;
    return near;
}

/* The key of the element holding the pointer's press, -1 for none. */
fos_int fos_ui_capture_of(const T *t, fos_int pointer)
{
    for (int i = 0; i < t->held; i++)
        if (t->captures[i].pointer == pointer)
            return t->captures[i].key;
    return -1;
}

static void release(T *t, fos_int pointer)
{
    int kept = 0;
    for (int i = 0; i < t->held; i++)
        if (t->captures[i].pointer != pointer)
            t->captures[kept++] = t->captures[i];
    t->held = (uint8_t)kept;
}

/* The topmost field, or element with a tap handler or one for `also`, under
 * the point; -1 for none, or a `<Scene>` drawn over it there. One walk for a
 * tap, a long press, a double tap and a mouse's press. */
static fos_int hit_at(const T *t, float lx, float ly, int also)
{
    for (fos_int i = t->regions.len - 1; i >= 0; i--) {
        const R *r = &rs(t)[i];
        if (over_scene(r, lx, ly))
            break;
        if ((r->field > 0 || r->handlers[CLICK] > 0 || r->handlers[also] > 0 || r->label_for > 0) &&
            inside(r, lx, ly)) {
            if (r->label_for == 0)
                return i;
            /* Around a field (look="field"): the field's. */
            const fos_int field = fos_ui_region_of(t, r->label_for - 1);
            if (field >= 0)
                return field;
        }
    }
    return -1;
}

bool fos_ui_under(const R *r, float lx, float ly, bool active)
{
    return (active ? r->active : r->hover || r->group) && inside(r, lx, ly);
}

/* The elements under the point are the ones hovered (pressed, with `active`)
 * from now on. True when those are not the ones it had. */
static bool over(T *t, float lx, float ly, bool active)
{
    const fos_nim_list_t *had = active ? &t->in.pressed : &t->in.hovered;
    const fos_int *keys = (const fos_int *)had->p + 1;
    fos_int n = 0;
    bool same = true;
    for (fos_int i = 0; i < t->regions.len; i++)
        if (fos_ui_under(&rs(t)[i], lx, ly, active)) {
            if (n >= had->len || keys[n] != rs(t)[i].key)
                same = false;
            n++;
        }
    if (same && n == had->len)
        return false;
    fos_ui_host_over(t, lx, ly, active);
    return true;
}

static void scrolled(const T *t, fos_int key, float at[2])
{
    fos_ui_host_scroll(&t->in, key, at);
}

/* A finger, the wheel or the keys scrolled the box at region `i`: its
 * onScroll hears where to. */
static void scrolled_by(T *t, fos_int i, bool unheard)
{
    if (rs(t)[i].handlers[SCROLL] > 0 && t->call.run)
        fos_ui_host_scrolled(t, i, unheard);
}

/* ------------------------------------------------------- a box let go */

/* `uiTimer`: a box let go a picture further on, once a layout drew the last,
 * heard by its onScroll when it moved. */
static bool coasted(T *t, int64_t now)
{
    if (t->coasting == 0 || !t->in.glide_drawn)
        return false;
    const fos_int key = t->coasting - 1, r = fos_ui_region_of(t, key);
    if (r < 0) {
        t->coasting = 0; /* the box is gone */
        return false;
    }
    const float ms = (float)(fos_int)((uintptr_t)(fos_int)(now / MS) - (uintptr_t)t->coast_at);
    float at[2];
    for (int a = 0; a < 2; a++)
        at[a] = fos_ui_glide_at(t->coast_from[a], t->coast_to[a], fos_ui_coast_share(ms, t->coast_for[a]));
    fos_ui_host_scroll_to(&t->in, key, at[0], at[1]);
    t->in.glide_drawn = false;
    t->input_only = true;
    scrolled_by(t, r, true);
    /* There, at its time or before it: whole pixels arrive a little early,
     * and one more picture would be this one again. */
    if (at[0] == t->coast_to[0] && at[1] == t->coast_to[1])
        t->coasting = 0;
    return true;
}

/* The finger lifted at `at` off the box it dragged, on a fast panel: moving,
 * the box goes on by its speed, from where it is, and the lift's own picture
 * is the glide's first. */
static void let_go(T *t, fos_int box, fos_int at, int64_t now)
{
    if ((fos_int)((uintptr_t)at - (uintptr_t)t->finger.at) > FOS_UI_STILL_MS)
        return; /* it had stopped */
    const R *r = &rs(t)[box];
    const float room[2] = {r->w, r->h}, most[2] = {r->scroll_x, r->scroll_y};
    scrolled(t, r->key, t->coast_from);
    bool goes = false;
    for (int a = 0; a < 2; a++) {
        t->coast_to[a] =
            fos_ui_stop_at(t->coast_from[a], fos_ui_fling_distance(t->finger.speed[a], room[a]), most[a]);
        if (t->coast_to[a] != t->coast_from[a])
            goes = true;
    }
    if (goes) {
        for (int a = 0; a < 2; a++)
            t->coast_for[a] = fos_ui_coast_ms(t->coast_to[a] - t->coast_from[a], t->finger.speed[a]);
        t->coasting = r->key + 1;
        t->coast_at = at; /* from the lift: one seen behind a render is partly gone */
        t->in.glide_drawn = true;
        coasted(t, now);
    }
}

/* ------------------------------------------------------------------ fields */

/* The bytes of the focused field's text that are selected, from and to; the
 * two are the caret for none. */
static void selected(const I *in, fos_int *a, fos_int *z)
{
    const fos_int caret = clampi(in->caret, 0, in->text.len);
    *a = *z = caret;
    if (in->sel > 0) {
        const fos_int other = clampi(in->sel - 1, 0, in->text.len);
        if (other < caret)
            *a = other;
        else
            *z = other;
    }
}

/* A tap on the field at region `i`: it has the keyboard, the caret where the
 * tap landed (the next layout knows the glyphs), and the keyboard on the
 * screen unless the frame has one of its own. `extend` (shift held, on the
 * field that has it): the selection runs from where the caret was to the tap. */
static void focus_field(T *t, const R *r, float lx, float ly, bool extend)
{
    I *in = &t->in;
    if (in->focus != r->key + 1) {
        in->focus = r->key + 1;
        fos_ui_host_do(t, FOS_UI_DO_FOCUS_TEXT, r->key, NULL);
        in->page = r->field == 3 ? PAGE_NUMBERS : PAGE_LETTERS;
        in->shift = 0;
        in->accents = 0;
        in->sel = 0;
        in->secret = true; /* until a layout says what it is: nothing copied before */
    } else if (!extend) {
        in->sel = 0;
    } else if (in->sel == 0) {
        in->sel = clampi(in->caret, 0, in->text.len) + 1;
    }
    in->anchor = in->word = in->handles = in->menu = false;
    in->caret = in->text.len;
    in->place = true;
    in->goal = false;
    in->line_step = 0;
    in->place_x = lx - r->x;
    in->place_y = ly - r->y;
    in->keyboard = !fos_ui_typed_keys;
    in->reveal = true;
    t->input_only = true;
}

/* The field focused as the keys do it: at its end. */
static void focus_end(T *t, const R *r)
{
    focus_field(t, r, r->x + r->w - 1, r->y + r->h / 2, false);
}

bool fos_ui_focus(T *t, fos_int key)
{
    const fos_int i = fos_ui_region_of(t, key);
    if (i < 0)
        return false;
    focus_end(t, rs(t) + i);
    return true;
}

/* Nothing has the keyboard: it goes away. */
static void blur_field(T *t)
{
    I *in = &t->in;
    in->focus = 0;
    in->keyboard = in->place = false;
    in->accents = 0;
    in->sel = 0;
    in->anchor = in->word = in->handles = in->menu = false;
    t->select_pointer = -1;
    t->input_only = true;
}

/* `back` while a field has the keyboard or a <select> its list, as on a
 * phone: the field lets go and the keyboard goes away, or the list closes. A
 * link's QR code goes first, then a selection made by touch or a key's
 * accents, the field keeping the keyboard. False when none was up. */
bool fos_ui_close_for_back(T *t)
{
    I *in = &t->in;
    if (!fos_ui_back_closes(t))
        return false;
    t->input_only = true;
    if (in->link.len > 0) {
        in->link.len = 0;
    } else if (in->handles || in->menu) {
        in->handles = in->menu = false;
        in->sel = 0;
    } else if (in->accents > 0) {
        in->accents = 0;
    } else {
        if (in->open > 0 && in->ring > 0)
            in->ring = in->open; /* the keys' ring back on the <select>, as Escape leaves it */
        in->open = 0;
        blur_field(t);
    }
    return true;
}

/* A tap on a link: the host opens it if it can (a browser tab), else its QR
 * code goes up over the UI for a phone to open it, the keyboard and any
 * <select>'s list put away first. */
static void open_link(T *t, fos_int key)
{
    if (fos_ui_host_do(t, FOS_UI_DO_LINK, key, NULL)) {
        if (t->in.focus > 0)
            blur_field(t);
        t->in.open = 0;
        t->input_only = true;
    }
}

/* Enter: a line in a <textarea>; elsewhere the field is done. `heard`: its
 * onKeyDown has had the key already (one typed on a keyboard). */
static void enter(T *t, bool heard)
{
    if (!heard)
        fos_ui_host_key(t, fos_ui_key_name(FOS_UI_KEY_ENTER));
    const fos_int r = fos_ui_region_of(t, t->in.focus - 1);
    if (r >= 0 && rs(t)[r].field == 2) {
        fos_ui_host_do(t, FOS_UI_DO_NEWLINE, 0, NULL);
    } else {
        /* What onKeyDown did (a form sent on Enter) is drawn by get(): letting
         * go of the field alone would only lay the last tree out again. */
        const bool asked = !t->input_only;
        blur_field(t);
        if (asked)
            t->input_only = false;
    }
}

/* The on-screen keyboard's Tab: the focus goes to the next field down the
 * tree (the one before with `back`: Tab held), around past the last, the
 * keyboard staying up. A <select> is passed over: its list is no place to
 * type. */
static void next_field(T *t, bool back)
{
    fos_int fields = 0, at = -1, i;
    for (i = 0; i < t->regions.len; i++)
        if (types_in(&rs(t)[i])) {
            if (rs(t)[i].key == t->in.focus - 1)
                at = fields;
            fields++;
        }
    if (fields == 0)
        return;
    fos_int next = at < 0 ? (back ? fields - 1 : 0) : (at + (back ? fields - 1 : 1)) % fields;
    for (i = 0;; i++)
        if (types_in(&rs(t)[i]) && next-- == 0)
            break;
    const fos_int key = rs(t)[i].key;
    t->in.ring = key + 1;
    if (key + 1 != t->in.focus)
        focus_end(t, &rs(t)[i]);
}

/* A key of the on-screen keyboard (ui/keyboard.nim): a character typed, or
 * what its byte stands for. */
static void press_key(T *t, fos_int code)
{
    I *in = &t->in;
    t->input_only = true;
    in->accents = 0;
    /* The key just typed stays lit for a moment once a render shows it, so a
     * quick tap says which key it was. Not on a slow panel (e-paper), where a
     * refresh to put the light out costs seconds. */
    if ((code >= 32 || code == K_BACKSPACE || code == K_ENTER) && !in->slow) {
        in->flash = code;
        in->flash_drawn = false;
        t->flash_seen = false;
    }
    if (code >= 32) {
        fos_ui_host_do(t, FOS_UI_DO_TYPE, code, NULL);
        return;
    }
    switch (code) {
    case K_SHIFT:
        in->shift = in->shift == 0;
        break;
    case K_CAPS_LOCK:
        in->shift = 2;
        break;
    case K_BACKSPACE:
        fos_ui_host_key(t, fos_ui_key_name(FOS_UI_KEY_BACKSPACE));
        fos_ui_host_do(t, FOS_UI_DO_ERASE, 0, NULL);
        break;
    case K_ENTER:
        enter(t, false);
        break;
    case K_TAB:
        next_field(t, false);
        break;
    case K_LETTERS:
    case K_SYMBOLS:
    case K_MORE:
        in->page = (uint8_t)(code - K_LETTERS);
        break;
    }
}

/* The key a tap went down on, typed before `code` (the one it lifts on) when
 * the two are characters 1.5 keys or more apart sideways, mostly sideways and
 * within 250 ms: two thumbs a touch controller took for one finger. A finger
 * that rolls goes up the keys, and one that slides to choose takes longer:
 * either types where it lifts. */
static void type_glided(T *t, fos_int code, const E *e, float lx, float ly)
{
    if (t->glide_pointer != e->pointer)
        return;
    t->glide_pointer = -1;
    const float dx = fabsf(lx - t->glide_x);
    if (code > ' ' && code < ACCENT_BASE - KEY_BASE && code != t->glide_code && dx >= t->glide_w * GLIDE_KEYS &&
        dx > 2 * fabsf(ly - t->glide_y) && e->now - t->glide_at <= GLIDE_MS * MS)
        press_key(t, t->glide_code);
}

/* A key held (`longPress`, while the finger is still down at `lx`): its
 * accents come up above it, the one nearest the finger's x lit, for that
 * finger to slide along and lift on, or to lift away from and tap one.
 * Backspace erases, and goes on erasing until the finger lifts (`uiTimer`). */
static void hold_key(T *t, fos_int code, const E *e, float lx)
{
    I *in = &t->in;
    if (code == K_TAB) {
        next_field(t, true);
    } else if (code == K_BACKSPACE) {
        press_key(t, code);
        if (in->slow)
            return; /* one: a refresh a character is seconds */
        t->repeat_pointer = e->pointer;
        t->repeat_code = code;
        t->repeats = 0;
        t->repeat_due = e->now + REPEAT_FIRST_MS * MS;
    } else if ((fos_ui_host_forms(code, in->page) & 255) != 0) {
        in->accents = code;
        in->accent_x = in->accent_from = lx;
        in->accent_lit = -1;
        in->pressed.len = 0;
        t->hold_pointer = e->pointer;
        t->input_only = true;
    }
}

/* An arrow, Home or End: the caret a rune, a line or to an end. A key on a
 * keyboard, or the space bar dragged. `extend` (shift held) selects from
 * where the caret was; without it a selection lets go, left or right of it
 * putting the caret at that end, as on a desktop. */
static void move_caret(T *t, int key, bool extend)
{
    I *in = &t->in;
    /* Any other key's keyDown (a letter: its text comes as `textInput` next)
     * leaves the selection alone, so the text typed replaces it. */
    if (key > FOS_UI_KEY_DOWN_ARROW)
        return;
    const bool sideways = key <= FOS_UI_KEY_RIGHT;
    const fos_int end = in->text.len;
    fos_int a, z, caret = clampi(in->caret, 0, end);
    selected(in, &a, &z);
    in->handles = in->menu = false;
    in->place = false;
    in->reveal = true;
    t->input_only = true;
    if (extend) {
        if (in->sel == 0)
            in->sel = caret + 1;
    } else if (in->sel > 0) {
        in->sel = 0;
        if (z > a && sideways) {
            in->caret = key == FOS_UI_KEY_LEFT ? a : z;
            in->goal = false;
            return;
        }
    }
    if (key >= FOS_UI_KEY_UP) {
        /* A line up or down in a <textarea>, by the next layout (it knows the
         * lines); the start or the end of an <input>, as in a browser. */
        const bool up = key == FOS_UI_KEY_UP;
        const fos_int r = fos_ui_region_of(t, in->focus - 1);
        if (r >= 0 && rs(t)[r].field == 2)
            in->line_step = up ? -1 : 1;
        else
            in->caret = up ? 0 : end;
        return;
    }
    in->caret = key == FOS_UI_KEY_HOME ? 0
                : key == FOS_UI_KEY_END ? end
                                        : fos_ui_host_step(in, caret, key == FOS_UI_KEY_RIGHT);
    in->goal = false;
}

/* The whole text selected, the caret at its end. */
static void select_all(T *t)
{
    I *in = &t->in;
    in->sel = 1;
    in->caret = in->text.len;
    in->place = in->anchor = false;
    t->input_only = true;
}

/* From now on `pointer` moves an end of the focused field's selection, `dx`,
 * `dy` from where it holds it; `kept` (a touch's, or shift's) keeps the other
 * end, else (a mouse's drag) it is where the press went down. */
static void follow(T *t, fos_int pointer, float dx, float dy, bool kept)
{
    t->select_pointer = pointer;
    t->select_kept = kept;
    t->select_dx = dx;
    t->select_dy = dy;
}

/* A tap on an item of a selection's menu (ui/keyboard.nim `editMenuTree`). A
 * tap on a handle (0, 1) is no action: dragging it is. */
static void edit_action(T *t, fos_int item)
{
    I *in = &t->in;
    switch (item) {
    case EDIT_CUT:
    case EDIT_COPY:
        fos_ui_host_do(t, FOS_UI_DO_COPY, item == EDIT_CUT, NULL);
        if (item == EDIT_COPY) {
            in->menu = false;
            t->input_only = true;
        }
        break;
    case EDIT_PASTE:
        fos_ui_host_do(t, FOS_UI_DO_PASTE, 0, NULL);
        break;
    case EDIT_SELECT_ALL:
        select_all(t);
        in->handles = in->menu = true;
        break;
    }
}

/* The space bar held and dragged, as on a phone: the caret follows the
 * finger, a rune per step across and a line per row up or down, as the arrow
 * keys would (the field's onKeyDown hears them). True when it moved. */
static bool space_drag(T *t, float lx, float ly, float slop)
{
    const float dx = lx - t->space_x, dy = ly - t->space_y;
    bool moved = false;
    /* No space bar was ever held: a pointer whose id is the "none" of
     * space_pointer (-1, from the HTTP API) is no drag of it. The steps below
     * would be a distance over nothing, without end. */
    if (t->space_step <= 0)
        return false;
    if (!t->space_dragging) {
        /* Sideways first: a thumb landing low on the bar and rolling up onto
         * the letters above is typing one of them, not moving the caret up a
         * line (which in an <input> is to its start). */
        if (fabsf(dx) <= slop || fabsf(dx) < fabsf(dy))
            return false;
        t->space_dragging = true;
    }
    const fos_int want[2] = {(fos_int)(dx / t->space_step), (fos_int)(dy / t->space_row)};
    fos_int *have = &t->space_cols;
    for (int a = 0; a < 2; a++, have = &t->space_rows)
        /* One line a layout: it knows where the lines are. */
        while (*have != want[a]) {
            const bool on = want[a] > *have;
            const int key = (a ? FOS_UI_KEY_UP : FOS_UI_KEY_LEFT) + on;
            *have += on ? 1 : -1;
            fos_ui_host_key(t, fos_ui_key_name(key));
            move_caret(t, key, false);
            moved = true;
            if (a)
                break;
        }
    return moved;
}

/* A key typed on a keyboard, into the focused field: `textInput` is the
 * text, `keyDown` everything else (and the field's onKeyDown). */
static void typed_key(T *t, const E *e)
{
    I *in = &t->in;
    fos_ui_typed_keys = true;
    if (in->keyboard) {
        in->keyboard = false; /* typed on: no keyboard on the screen */
        t->input_only = true;
    }
    if (e->kind == FOS_UI_TEXT_INPUT) {
        fos_ui_host_do(t, FOS_UI_DO_TEXT_INPUT, 0, e);
        return;
    }
    fos_ui_host_do(t, FOS_UI_DO_KEY_EVENT, 0, e);
    if ((e->ctrl || e->meta) && !e->alt) {
        /* Ctrl (or Cmd) and a letter: the letter as the layout has it, else
         * the key it is on (a layout that is not Latin). */
        char letter = 0;
        if (e->key[0] && !e->key[1])
            letter = e->key[0];
        else if (strlen(e->code) == 4 && memcmp(e->code, "Key", 3) == 0)
            letter = e->code[3];
        if (letter >= 'A' && letter <= 'Z')
            letter += 'a' - 'A';
        switch (letter) {
        case 'a':
            select_all(t);
            break;
        case 'c':
        case 'x':
            fos_ui_host_do(t, FOS_UI_DO_COPY, letter == 'x', NULL);
            break;
        case 'v':
            fos_ui_host_do(t, FOS_UI_DO_PASTE, 0, NULL);
            break;
        }
        return;
    }
    const int key = fos_ui_key_of(e->key);
    switch (key) {
    case FOS_UI_KEY_BACKSPACE:
    case FOS_UI_KEY_DELETE:
        fos_ui_host_do(t, FOS_UI_DO_ERASE, key == FOS_UI_KEY_DELETE, NULL);
        break;
    case FOS_UI_KEY_ENTER:
        enter(t, true);
        break;
    case FOS_UI_KEY_ESCAPE:
        blur_field(t);
        break;
    default:
        move_caret(t, key, e->shift);
    }
}

/* A wheel over the box that scrolls at region `i`. False when the box is at
 * its end that way, so the box around it scrolls instead, as in a browser. */
static bool wheel(T *t, fos_int i, const E *e)
{
    const R *r = &rs(t)[i];
    float from[2];
    scrolled(t, r->key, from);
    const double sx = clampd(from[0] + e->delta_x * WHEEL_NOTCH_PX, 0, r->scroll_x);
    const double sy = clampd(from[1] + e->delta_y * WHEEL_NOTCH_PX, 0, r->scroll_y);
    if (sx == from[0] && sy == from[1])
        return false;
    t->coasting = 0;
    fos_ui_host_scroll_to(&t->in, r->key, (float)sx, (float)sy);
    t->input_only = true;
    scrolled_by(t, i, false);
    fos_ui_wheel_scrolled = true;
    return true;
}

/* ------------------------------------------------------------------- timers */

/* Whether the UI has a timer due: the dispatcher's tick asks, and sends the
 * scene `uiTimer`. A key's light starts its time when a render has shown it.
 * A held key of a scene no longer showing lets go: its release went to
 * another scene; a box gliding there stops where it is. */
bool fos_ui_timer_due(T *t, bool mine, int64_t now)
{
    const I *in = &t->in;
    if (!mine) {
        t->repeat_pointer = -1;
        t->press_linger = false;
        t->coasting = 0;
        return false;
    }
    /* The glide's next picture, once a layout drew the last. */
    bool due = (t->coasting > 0 && in->glide_drawn) || (t->repeat_pointer >= 0 && now >= t->repeat_due);
    if (in->flash > 0 && in->flash_drawn) {
        if (!t->flash_seen) {
            t->flash_seen = true;
            t->flash_due = now + FLASH_MS * MS;
        } else if (now >= t->flash_due) {
            due = true;
        }
    }
    if (t->press_linger) {
        if (in->pressed_drawn && !t->press_seen) {
            t->press_seen = true;
            t->press_due = now + PRESS_LINGER_MS * MS;
        } else if (now >= t->press_due) {
            due = true;
        }
    }
    return due;
}

/* `uiTimer`: a key's light goes out, a held key types again, a box let go
 * glides on. True when the picture changed. */
bool fos_ui_time_passed(T *t, int64_t now)
{
    I *in = &t->in;
    bool changed = coasted(t, now);
    if (in->flash > 0 && t->flash_seen && now >= t->flash_due) {
        in->flash = 0;
        in->flash_drawn = false;
        t->flash_seen = false;
        t->input_only = true;
        changed = true;
    }
    if (t->press_linger && now >= t->press_due) {
        t->press_linger = t->press_seen = false;
        if (in->pressed.len > 0) {
            in->pressed.len = 0;
            t->input_only = true;
            changed = true;
        }
    }
    if (t->repeat_pointer >= 0 && now >= t->repeat_due) {
        if (in->focus == 0 || !in->keyboard) {
            t->repeat_pointer = -1;
        } else {
            t->repeats++;
            press_key(t, t->repeat_code);
            t->repeat_due = now + (t->repeats >= REPEAT_FAST_AFTER ? REPEAT_FAST_MS : REPEAT_FIRST_MS) * MS;
            changed = true;
        }
    }
    return changed;
}

/* -------------------------------------------------------------------- keys
 *
 * Tab, Enter and Escape, from a keyboard or the frame's buttons (docs/jsx-ui.md
 * "Keys"): Tab walks every element there is to press (a field, a <select>, an
 * onClick, a link), Shift+Tab back, around past either end; the element it is
 * on is ringed (`ring`, drawn by ui/layout.nim) and Enter presses it, opens
 * its list or gives it the keyboard; Escape closes a list, lets go of a field,
 * then takes the ring away. The UIs of a scene and of the layout it wears are
 * one walk, so there is one ring on the frame, never one in each. */

typedef struct {
    T *const *list;
    fos_int n;
    fos_int at;   /* the UI the ring, the keyboard or an open list is in; -1 for none */
    bool list_up; /* a <select>'s list is up: its options are all there is */
    bool back;
} walk_t;

typedef struct {
    fos_int ui, region;
} stop_t;

/* The element the walk is on in UI `i`, by its key; -1 for none. */
static fos_int here_of(const walk_t *w, fos_int i)
{
    const I *in = &w->list[i]->in;
    return i != w->at ? -1 : in->ring > 0 ? in->ring - 1 : in->focus - 1;
}

/* Whether region `j` of UI `i` is on the walk. The element ringed is,
 * whatever it is: a box whose page the keys turned is ringed with things to
 * press in it. */
static bool on_walk(const walk_t *w, fos_int i, fos_int j)
{
    const T *t = w->list[i];
    return (i == w->at && rs(t)[j].key == here_of(w, i)) || stops(t, j, w->list_up);
}

/* The walk's stops, one per element however many regions it drew: how many
 * there are, which one the ring is on (`current`, -1 for none) and where
 * stop number `want` is. */
static fos_int walk(const walk_t *w, fos_int want, stop_t *found, fos_int *current)
{
    fos_int count = 0;
    for (fos_int i = 0; i < w->n; i++) {
        const T *t = w->list[i];
        if (w->list_up && i != w->at)
            continue;
        for (fos_int j = 0; j < t->regions.len; j++) {
            const fos_int key = rs(t)[j].key;
            if (!on_walk(w, i, j))
                continue;
            fos_int p = 0;
            while (p < j && !(rs(t)[p].key == key && on_walk(w, i, p)))
                p++;
            if (p < j)
                continue; /* a region of an element it has */
            if (key == here_of(w, i))
                *current = count;
            if (count == want) {
                found->ui = i;
                found->region = j;
            }
            count++;
        }
    }
    return count;
}

/* The ring leaves every UI of the walk but `keep`, and a field there lets go. */
static void leave_others(const walk_t *w, fos_int keep)
{
    for (fos_int i = 0; i < w->n; i++) {
        T *o = w->list[i];
        if (i == keep)
            continue;
        if (o->in.ring > 0) {
            o->in.ring = 0;
            o->input_only = true;
        }
        if (o->in.focus > 0)
            blur_field(o);
    }
}

/* The box that scrolls up and down around the region at `i`; -1 for none. */
static fos_int scroller_of(const T *t, fos_int i)
{
    const int32_t s = rs(t)[i].scroller;
    return s > 0 ? fos_ui_region_of(t, s - 1) : -1;
}

/* The box that scrolls around the region at `i` (or that region, a box that
 * scrolls), the innermost with more to show down (up with `back`); -1 for
 * none. */
static fos_int page_box(const T *t, fos_int i, bool back)
{
    if (!pages(&rs(t)[i]))
        i = scroller_of(t, i);
    for (int n = 0; n < 64 && i >= 0; n++) {
        float at[2];
        scrolled(t, rs(t)[i].key, at);
        if (back ? at[1] > 0.5f : at[1] < rs(t)[i].scroll_y - 0.5)
            return i;
        i = scroller_of(t, i);
    }
    return -1;
}

/* `turn_page`'s and `enter_box`'s end: the ring on `ring` (a key + 1), the
 * box at region `s` scrolled to `scroll_y`, and the next layout told to ring
 * the first element its page shows from `start` on, in the box's own pixels
 * (the last before it with `back`: ui/layout.nim `turnPage`). */
static bool ring_box(T *t, fos_int s, fos_int ring, float scroll_y, float start, bool back)
{
    I *in = &t->in;
    if (in->focus > 0)
        blur_field(t);
    const fos_int key = rs(t)[s].key;
    float at[2];
    t->coasting = 0;
    in->ring = ring;
    scrolled(t, key, at);
    fos_ui_host_scroll_to(in, key, at[0], scroll_y);
    in->turn = key + 1;
    in->turn_back = back;
    in->turn_from = start;
    in->turn_steps = 0;
    t->input_only = true;
    scrolled_by(t, s, false);
    return true;
}

/* A frame's next (prev with `back`) on an element in a box that scrolls,
 * while the box has more that way: the element Tab would go to next is not
 * on the page (it is outside the box, cut off at its edge, or round past the
 * walk's end because what is past the edge has no regions), so the box
 * scrolls a page instead (its height less an eighth, so the reader keeps
 * their place), and the next layout rings the first element on it. At the
 * box's end Tab goes on as before. */
static bool turn_page(const walk_t *w, stop_t from, stop_t to, bool onward)
{
    T *t = w->list[from.ui];
    const bool back = w->back;
    const fos_int k = from.region, s = page_box(t, k, back);
    if (s < 0)
        return false;
    const R *box = &rs(t)[s], *c = &rs(t)[k];
    /* Round past the walk's end while the box has more that way: what it
     * holds beyond its edge has no regions (only what shows answers), so the
     * walk would go round without it. */
    if (to.ui == from.ui && to.region != s && in_box(t, to.region, s) && onward) {
        const R *n = &rs(t)[to.region];
        const bool top_shows = n->visible[1] <= n->y + 0.5, bottom_shows = n->visible[3] >= (float)(n->y + n->h) - 0.5;
        /* Taller than the box: whole it never shows, its near end is enough. */
        const bool tall = n->h > box->h;
        if (back ? top_shows || (tall && bottom_shows) : bottom_shows || (tall && top_shows))
            return false;
    }
    float at[2];
    scrolled(t, box->key, at);
    const float sy = at[1], page = maxf((float)(fos_int)(box->h * 0.875 + 0.5), 1);
    /* Where the ring was, in the box's own pixels: on the box itself, its
     * page's top edge (its bottom edge going back). */
    return ring_box(t, s, c->key + 1, back ? maxf(sy - page, 0) : minf(sy + page, box->scroll_y),
                    k == s ? (back ? sy + box->h : sy) : c->y - box->y + sy, back);
}

/* A frame's next (prev with `back`) that comes into a box that scrolls, from
 * outside it or round past the walk's end, while the box is scrolled away
 * from its start (its end): what it scrolled past has no regions, so the walk
 * would come in halfway down, and the rows above could never be rung again.
 * The box goes back to its start (its end) and the next layout rings its
 * first element (its last), as a browser's Tab into a list does. */
static bool enter_box(const walk_t *w, stop_t from, stop_t to, bool onward)
{
    T *t = w->list[to.ui];
    const bool back = w->back;
    const fos_int s = page_box(t, to.region, !back);
    if (s < 0)
        return false;
    if (from.ui == to.ui && (from.region == s || in_box(t, from.region, s)) && onward)
        return false; /* on through the box: `turn_page`'s */
    leave_others(w, to.ui);
    /* From past its far end: its first element (going back, its last) is the one. */
    const R *box = &rs(t)[s];
    return ring_box(t, s, box->key + 1, back ? box->scroll_y : 0, back ? box->h + box->scroll_y + 1 : -1, back);
}

/* Tab once: the ring to the next element of the UIs in the list (the one
 * before with `back`), from where it is, else from the focused field, else
 * from the top (or the bottom). Typed on a keyboard, a field it lands on
 * takes the keys too; a frame's button only rings it (Enter gives it the
 * keyboard), and turns the pages of a box that scrolls. `dry`: whether it
 * would, and nothing done. */
static bool tab_step(T *const *list, fos_int n, bool back, bool typed, bool dry)
{
    walk_t w = {list, n, -1, false, back};
    fos_int i;
    for (i = 0; i < n && list[i]->in.open <= 0; i++) {
    }
    if (i < n) {
        w.list_up = true;
    } else {
        for (i = 0; i < n && list[i]->in.ring <= 0 && list[i]->in.focus <= 0; i++) {
        }
    }
    if (i < n)
        w.at = i;
    fos_int current = -1;
    stop_t from = {0, 0}, to = {0, 0};
    const fos_int count = walk(&w, -1, &to, &current);
    if (count == 0 || dry)
        return count > 0;
    const bool pager = !typed && !w.list_up;
    if (pager)
        for (i = 0; i < n; i++) {
            I *in = &list[i]->in;
            if (in->turn > 0) {
                /* A page turned that no layout has shown yet: from where the
                 * ring lands on it, one more element on (back: one less). */
                if (in->turn_back == back)
                    in->turn_steps++;
                else if (in->turn_steps > 0)
                    in->turn_steps--;
                return true;
            }
        }
    const fos_int next = current < 0 ? (back ? count - 1 : 0) : (current + (back ? count - 1 : 1)) % count;
    walk(&w, next, &to, &i);
    if (pager && current >= 0) {
        const bool onward = back ? next < current : next > current;
        walk(&w, current, &from, &i);
        if (turn_page(&w, from, to, onward) || enter_box(&w, from, to, onward))
            return true;
    }
    leave_others(&w, to.ui);
    T *t = list[to.ui];
    I *in = &t->in;
    const R r = rs(t)[to.region]; /* as it is now: the field's onKeyDown is the app's own code */
    const fos_int key = r.key;
    if (typed && in->focus > 0)
        fos_ui_host_key(t, fos_ui_key_name(FOS_UI_KEY_TAB)); /* the field's onKeyDown hears it go */
    if (in->focus > 0 && in->focus != key + 1)
        blur_field(t);
    in->ring = key + 1;
    in->reveal = true;
    t->input_only = true;
    if (typed && !w.list_up && types_in(&r) && in->focus != key + 1)
        focus_end(t, &r);
    return true;
}

/* Whether the element at `r` does something pressed: a field, a link, an
 * onClick. */
static bool pressable(const T *t, const R *r)
{
    const fos_int handler = r->handlers[CLICK] - 1;
    return r->field > 0 || handler == LINK_OPEN || (handler >= 0 && handler < LINK_OPEN && t->call.run);
}

/* The element at region `i` pressed as a tap in its middle would (`pressable`
 * first): a <select>'s list opens, a field takes the keys, a link's card
 * comes, else its onClick runs, `key` in its event when a key pressed it (the
 * ring's Enter), else a touch (`uiAction`). A field holding the keys lets go
 * of them unless it is the one pressed. */
static void press(T *t, fos_int i, const char *key)
{
    I *in = &t->in;
    const R *r = &rs(t)[i];
    const fos_int handler = r->handlers[CLICK] - 1;
    if (types_in(r)) {
        focus_end(t, r);
        return;
    }
    if (in->focus > 0)
        blur_field(t);
    if (r->field == 4) {
        in->open = r->key + 1;
        in->fresh = true;
        in->ring = 0;
        t->input_only = true;
    } else if (handler == LINK_OPEN) {
        open_link(t, r->key);
    } else {
        fos_ui_host_tap(t, handler, i, (maxf(r->visible[0], r->x) + minf(r->visible[2], r->x + r->w)) / 2,
                        (maxf(r->visible[1], r->y) + minf(r->visible[3], r->y + r->h)) / 2, key);
        t->input_only = false; /* whatever the handler changed, get() shows it */
    }
}

/* Enter: a link's card goes; with a list up, the option ringed is picked and
 * the ring goes back to its <select>; a field with the keys is done (one
 * typed on a keyboard is the field's own, `typed_key`); else the element
 * ringed is pressed, as a tap in its middle would. */
static bool press_ring(T *const *list, fos_int n, bool typed, bool dry)
{
    fos_int u;
    for (u = 0; u < n; u++)
        if (list[u]->in.link.len > 0) {
            if (!dry) {
                list[u]->in.link.len = 0;
                list[u]->input_only = true;
            }
            return true;
        }
    for (u = 0; u < n; u++) {
        T *t = list[u];
        I *in = &t->in;
        if (in->open > 0) {
            const fos_int select = in->open, i = fos_ui_region_of(t, in->ring - 1);
            if (in->ring <= 0 || i < 0 || rs(t)[i].handlers[CLICK] - 1 < OPTION_BASE)
                return false;
            if (!dry) {
                fos_ui_host_do(t, FOS_UI_DO_OPTION, rs(t)[i].handlers[CLICK] - 1 - OPTION_BASE, NULL);
                in->ring = select;
            }
            return true;
        }
        if (in->focus > 0) {
            if (typed)
                return false;
            if (!dry)
                enter(t, false);
            return true;
        }
    }
    for (u = 0; u < n; u++) {
        T *t = list[u];
        I *in = &t->in;
        if (in->ring == 0)
            continue;
        const fos_int i = fos_ui_region_of(t, in->ring - 1);
        if (i < 0 || !pressable(t, &rs(t)[i]))
            return false;
        if (!dry)
            press(t, i, fos_ui_key_name(FOS_UI_KEY_ENTER));
        return true;
    }
    return false;
}

/* Escape: a link's card or a <select>'s list goes (the ring back on the
 * select), else a field lets go of the keys (one typed on a keyboard is the
 * field's own, `typed_key`), else the ring goes. */
static bool escape(T *const *list, fos_int n, bool typed, bool dry)
{
    for (int pass = 0; pass < 3; pass++)
        for (fos_int u = 0; u < n; u++) {
            T *t = list[u];
            I *in = &t->in;
            if (pass == 0 ? in->link.len > 0 || in->open > 0 : pass == 1 ? in->focus > 0 : in->ring > 0) {
                if (pass == 1 && typed)
                    return false;
                if (dry)
                    return true;
                t->input_only = true;
                if (pass == 0) {
                    if (in->open > 0)
                        in->ring = in->open;
                    in->open = 0;
                    in->link.len = 0;
                } else if (pass == 1) {
                    blur_field(t);
                } else {
                    in->ring = 0;
                    in->turn = 0;
                }
                return true;
            }
        }
    return false;
}

bool fos_ui_keys(T *const *list, fos_int n, int key, bool back, bool typed, bool dry)
{
    if (typed)
        fos_ui_typed_keys = true;
    return key == FOS_UI_KEY_TAB ? tab_step(list, n, back, typed, dry)
           : key == FOS_UI_KEY_ENTER ? press_ring(list, n, typed, dry)
                                     : key == FOS_UI_KEY_ESCAPE && escape(list, n, typed, dry);
}

/* ------------------------------------------------------------ by voice */

/* `uiAction` (docs/events.md, docs/voice-chat.md "Voice actions"): what a
 * person would do at the screen, to the element at region `i`. */
bool fos_ui_act(T *t, fos_int i, int what, bool text, bool submit, float by, const E *e)
{
    I *in = &t->in;
    const R *r = &rs(t)[i];
    if (what == FOS_UI_ACT_TYPE || what == FOS_UI_ACT_SET) {
        if (!types_in(r))
            return false;
        press(t, i, "");
        if (what == FOS_UI_ACT_SET) {
            in->sel = 1; /* all of it, which the text replaces */
            in->caret = in->text.len;
        }
        if (text || what == FOS_UI_ACT_SET)
            fos_ui_host_do(t, FOS_UI_DO_TEXT_INPUT, 0, e); /* the event's `text` */
        if (submit)
            enter(t, false);
        return true;
    }
    if (what == FOS_UI_ACT_SCROLL) {
        if (r->scroll_y <= 0 && r->scroll_x <= 0)
            return false;
        float at[2];
        scrolled(t, r->key, at);
        if (r->scroll_y > 0)
            at[1] = clampf(at[1] + by * r->h, 0, r->scroll_y);
        else
            at[0] = clampf(at[0] + by * r->w, 0, r->scroll_x);
        t->coasting = 0;
        fos_ui_host_scroll_to(in, r->key, at[0], at[1]);
        t->input_only = true;
        scrolled_by(t, i, false);
        return true;
    }
    if (!pressable(t, r))
        return false;
    press(t, i, "");
    return true;
}

/* A frame's button, by its role: next and down are Tab, prev and up
 * Shift+Tab, primary (a reTerminal's green key) Enter, back and menu (a way
 * out) Escape; `refresh`, which no label is given any more, Enter. A press is
 * one, a double press two and a triple press three, so every tap counts
 * however quickly they come, and a long press is the frame's event map's
 * (walk the scenes, talk), never a key. */
int fos_ui_button_key(const char *role, const char *action, bool *back, int *times)
{
    const int place = word_in("next\0down\0prev\0up\0primary\0refresh\0back\0menu\0", role);
    const int presses = *action ? word_in("press\0doublePress\0triplePress\0", action) + 1 : 1;
    *times = place < 8 && presses <= 3 ? presses : 0;
    *back = place == 2 || place == 3;
    return place < 4 ? FOS_UI_KEY_TAB : place < 6 ? FOS_UI_KEY_ENTER : place < 8 ? FOS_UI_KEY_ESCAPE : FOS_UI_KEY_NONE;
}

/* ---------------------------------------------------------------- dispatch */

/* Before the scene's UIs hear the event, every UI there is (`mine`: of that
 * scene): whether one holds this pointer's press, and a finger or a mouse
 * takes the keys' ring away on every UI (docs/jsx-ui.md "Keys"), as a
 * browser's focus ring goes after a click. True when a picture changed. */
bool fos_ui_before(T *t, E *e, bool mine)
{
    const int ev = e->kind;
    if (mine && (ev == FOS_UI_POINTER_MOVE || ev == FOS_UI_POINTER_UP || ev == FOS_UI_POINTER_CANCEL)) {
        const fos_int held = fos_ui_capture_of(t, e->pointer);
        /* The element holding the press went with a render (a press that
         * changed the screen: a record button held to talk): it lets go, as a
         * browser's does when the element holding the pointer leaves the page,
         * and the event goes where an unheld one would. */
        if (held >= 0 && fos_ui_region_of(t, held) < 0)
            release(t, e->pointer);
        else if (held >= 0)
            e->capturing = true;
    }
    if (e->placed && !e->keys_only && (ev == FOS_UI_POINTER_DOWN || ev == FOS_UI_TAP)) {
        t->in.turn = 0;
        if (t->in.ring > 0) {
            t->in.ring = 0;
            t->input_only = true;
            return mine;
        }
    }
    return false;
}

/* The pointer handler `handler` (its number + 1) of the element at region `i`. */
static void call(T *t, const E *e, fos_int handler, fos_int i, double lx, double ly)
{
    float hit[4];
    hit_of(&rs(t)[i], lx, ly, hit);
    t->declined = false;
    fos_ui_host_call(t, e, handler - 1, i, hit);
    t->input_only = false; /* whatever the handler changed, get() shows it */
}

/* Hands a pointer event, or a key for a field, to one UI of the scene it
 * went to. True when the frame should render again: a handler ran (whatever
 * it changed, the picture is the UI's), what the pointer is over or pressing
 * changed, a field's text or caret moved, or a box scrolled. */
bool fos_ui_event(T *t, E *e)
{
    I *in = &t->in;
    if (e->keys_only && !(in->keyboard && in->focus > 0))
        return false;
    const int ev = e->kind;
    /* The event as its handler kind. */
    int kind = ev <= FOS_UI_PINCH ? ev : -1;
    const bool placed = e->placed, down = ev == FOS_UI_POINTER_DOWN;
    const bool released = ev == FOS_UI_POINTER_UP || ev == FOS_UI_POINTER_CANCEL;
    const bool follows = released || ev == FOS_UI_POINTER_MOVE;
    const bool moves = ev == FOS_UI_POINTER_MOVE && placed;
    const fos_int pointer = e->pointer;
    bool result = false, moved = false;
    fos_int i;

    if (down)
        t->coasting = 0; /* a finger on it again stops a box let go where it shows */
    if (!t->dragging)
        for (i = 0; i < t->regions.len; i++)
            scrolled_by(t, i, true);
    if (ev == FOS_UI_KEY_DOWN || ev == FOS_UI_TEXT_INPUT) {
        if ((in->open > 0 || in->link.len > 0) && fos_ui_key_of(e->key) == FOS_UI_KEY_ESCAPE) {
            in->open = 0;
            in->link.len = 0;
            t->input_only = true;
        } else if (in->focus > 0) {
            typed_key(t, e);
        } else {
            return false;
        }
        return true;
    }
    const fos_int captured = follows ? fos_ui_capture_of(t, pointer) : -1;
    const float scale = scale_of(t);
    const double lx = (e->x - t->offset_x) / scale, ly = (e->y - t->offset_y) / scale;
    const float fx = (float)lx, fy = (float)ly;
    const float ix = below(lx), iy = below(ly); /* for the walks: see `below` */

    /* On a slow panel a hold on what only clicks is a click: no press shows
     * there, so people hold until something does, and a hold was a longPress
     * that clicked nothing. A fast panel keeps a phone's rule: a long press is
     * no click. What has its own onLongPress, a field (the word there is
     * selected) and the keyboard's keys (their accents) keep it. */
    if (kind == LONG_PRESS && placed && in->slow)
        for (i = t->regions.len - 1; i >= 0; i--) {
            const R *r = &rs(t)[i];
            const fos_int click = r->handlers[CLICK];
            if (over_scene(r, ix, iy))
                break;
            if (inside(r, ix, iy) && (r->handlers[LONG_PRESS] > 0 || click > 0 || r->field > 0)) {
                if (r->handlers[LONG_PRESS] == 0 && r->field == 0 && click > 0 && click - 1 < KEY_BASE)
                    kind = CLICK;
                break;
            }
        }

    /* A press on a box that scrolls drags it once it moves: from then on the
     * moves scroll it and press nothing. */
    if (t->drag_key >= 0 && t->drag_pointer == pointer && (follows || down)) {
        const fos_int r = fos_ui_region_of(t, t->drag_key);
        if (r < 0 || down) {
            t->drag_key = -1;
        } else if (moves) {
            const double dx = e->x - t->drag_x, dy = e->y - t->drag_y;
            const bool upright = fabs(dy) > fabs(dx);
            fos_int b = r;
            if (!t->dragging && (fabs(dx) > TAP_SLOP || fabs(dy) > TAP_SLOP) &&
                (upright ? rs(t)[r].scroll_y == 0 : rs(t)[r].scroll_x == 0)) {
                /* Along a way this box does not scroll (a code editor's lines
                 * that scroll sideways, in a page that scrolls down): the box
                 * around it that does, under where the press went down, as in
                 * a browser. */
                const float down_x = (t->drag_x - t->offset_x) / scale, down_y = (t->drag_y - t->offset_y) / scale;
                for (i = r - 1; i >= 0; i--) {
                    const R *o = &rs(t)[i];
                    if ((upright ? o->scroll_y > 0 : o->scroll_x > 0) && inside(o, down_x, down_y)) {
                        b = i;
                        t->drag_key = o->key;
                        break;
                    }
                }
            }
            const R *box = &rs(t)[b];
            if (!t->dragging &&
                ((box->scroll_x > 0 && fabs(dx) > TAP_SLOP) || (box->scroll_y > 0 && fabs(dy) > TAP_SLOP))) {
                t->dragging = true;
                in->pressed.len = 0;
            }
            if (t->dragging) {
                /* From where the box is now, by how far the finger moved since
                 * the last move: an app that moved it meanwhile (scrollTop, a
                 * code editor's lines measured above the screen) keeps what
                 * it did. The finger moved in the canvas's pixels; the box
                 * scrolls in the UI's. */
                float at[2], to[2];
                scrolled(t, box->key, at);
                to[0] = box->scroll_x > 0 ? (float)clampd(at[0] - dx / scale, 0, box->scroll_x) : at[0];
                to[1] = box->scroll_y > 0 ? (float)clampd(at[1] - dy / scale, 0, box->scroll_y) : at[1];
                fos_ui_host_scroll_to(in, box->key, to[0], to[1]);
                t->drag_x = (float)e->x;
                t->drag_y = (float)e->y;
                t->input_only = true;
                /* A slow panel shows where it got to when the finger lifts. */
                if (in->slow)
                    return false;
                /* How fast the box goes, for a glide when it lifts. */
                to[0] -= at[0];
                to[1] -= at[1];
                fos_ui_follow(&t->finger, to, e->at_ms);
                scrolled_by(t, b, false);
                return true;
            }
        } else if (released) {
            t->drag_key = -1;
            if (t->dragging) {
                t->dragging = false;
                t->dragged = true;
                if (in->slow)
                    scrolled_by(t, r, false);
                else if (ev == FOS_UI_POINTER_UP)
                    let_go(t, r, e->at_ms, e->now); /* a cancel throws nothing */
                result = true;
            }
        }
    }
    if (t->repeat_pointer == pointer && (released || down))
        t->repeat_pointer = -1; /* backspace let go */
    if (t->hold_pointer == pointer && (follows || down)) {
        /* The finger that holds a key, its accents up: the accent nearest its
         * x lights, wherever it is along the row, and lifting types it. Gone
         * far from the row, none is lit, and lifted there the row stays for a
         * tap. */
        if (down || in->accents == 0) {
            t->hold_pointer = -1;
        } else if (moves) {
            /* Not drawn yet (-2): the layout lights the one nearest the x. */
            const fos_int near = accent_near(t, fx, fy);
            in->accent_x = near == -1 ? -1 : fx;
            /* On every panel: only a touch screen slides, and a touch e-paper
             * draws its partial update in a fraction of a second. */
            if (near >= -1 && near != in->accent_lit)
                moved = true;
        } else if (released) {
            t->hold_pointer = -1;
            /* Lifted on the row's x, the accent there; far from it, or before
             * a render drew the row, the row stays for a tap. */
            const fos_int near = placed && ev == FOS_UI_POINTER_UP ? accent_near(t, fx, fy) : -1;
            in->accent_x = -1;
            if (near >= 0) {
                fos_ui_host_do(t, FOS_UI_DO_ACCENT, near, NULL);
                result = true;
            } else {
                moved = true;
            }
        }
    }
    if (t->select_pointer == pointer && (follows || down)) {
        /* A press that selects as it drags: the caret goes where the pointer
         * is, the other end stays where it went down (or where shift kept it). */
        const fos_int r = fos_ui_region_of(t, in->focus - 1);
        if (down || r < 0 || in->focus == 0) {
            t->select_pointer = -1;
        } else if (moves) {
            /* A mouse's drag (a touch keeps its end: select_kept). */
            if (!t->select_kept) {
                in->anchor = true;
                in->anchor_x = t->select_x;
                in->anchor_y = t->select_y;
            }
            in->place = true;
            in->place_x = (float)(lx - t->select_dx - rs(t)[r].x);
            in->place_y = (float)(ly - t->select_dy - rs(t)[r].y);
            t->input_only = true;
            /* A slow panel shows the selection once the pointer lets go. The
             * drag is the field's: nothing under it hears the move. */
            return result || !in->slow;
        } else if (released) {
            t->select_pointer = -1;
            if (in->handles)
                in->menu = true; /* let go: the menu comes back */
            moved = true;
        }
    }
    if (t->space_pointer == pointer && (follows || down)) {
        if (moves) {
            if (in->focus > 0 && space_drag(t, fx, fy, (float)TAP_SLOP / scale))
                moved = true;
        } else if (down || released) {
            if (released && t->space_dragging)
                t->swallow_tap = pointer; /* its tap types no space */
            t->space_pointer = -1;
        }
    }
    /* What the pointer is over or pressing is drawn (`hover:`, `active:`), but
     * not on a slow panel, as the scene switcher's and the keyboard's presses
     * are not: a render to show one is a refresh of seconds, and the tap's
     * own render waited behind it. The two lists are for drawing alone. */
    const bool shows_press = !in->slow;
    if (released) {
        release(t, pointer);
        if (in->pressed.len > 0) {
            if (shows_press && fos_ui_quick_tap_lingers && !in->pressed_drawn) {
                /* Lifted before any render drew the press (its two ends
                 * handled in one go behind a busy render): it shows with its
                 * answer, for a moment, or a quick tap would never look
                 * pressed. A render that never draws it lets go of it after
                 * a second all the same. */
                t->press_linger = true;
                t->press_seen = false;
                t->press_due = e->now + 1000 * MS;
            } else {
                in->pressed.len = 0;
            }
            moved = true;
        }
        /* A finger that lifts is not over anything any more. */
        if (e->touch && in->hovered.len > 0) {
            in->hovered.len = 0;
            moved = true;
        }
    }
    if (placed && (down || moves)) {
        if (shows_press && over(t, fx, fy, false))
            moved = true;
    }
    if (placed && down) {
        t->press_linger = false;
        if (shows_press && over(t, fx, fy, true)) {
            in->pressed_drawn = false;
            moved = true;
        }
        t->swallow_tap = -1;
        if (in->keyboard && in->focus > 0) {
            /* The space bar: held, the finger may drag the caret. And the
             * character it lands on, for a tap that lifts on another. */
            bool space = false, glide = false;
            t->glide_pointer = -1;
            for (i = 0; i < t->regions.len && !(space && glide); i++) {
                const R *r = &rs(t)[i];
                const fos_int code = r->handlers[CLICK] - 1 - KEY_BASE;
                if (code < ' ' || code >= ACCENT_BASE - KEY_BASE || !inside(r, ix, iy))
                    continue;
                if (code != ' ') {
                    if (!glide) {
                        glide = true;
                        t->glide_pointer = pointer;
                        t->glide_code = code;
                        t->glide_x = fx;
                        t->glide_y = fy;
                        t->glide_w = r->w;
                        t->glide_at = e->now;
                    }
                } else if (!space) {
                    space = true;
                    t->space_pointer = pointer;
                    t->space_x = fx;
                    t->space_y = fy;
                    const double step = r->h * 0.45;
                    t->space_step = (float)(step >= 4 ? step : 4);
                    t->space_row = maxf(r->h, 8);
                    t->space_cols = t->space_rows = 0;
                    t->space_dragging = false;
                }
            }
        }
        /* The innermost element that takes a press holds the pointer, unless
         * the innermost box that scrolls is that element or drawn over it
         * (inside it, or over it): then that box may be dragged. A menu takes
         * its presses, so the cover under it that closes it does not, and its
         * list still scrolls under a finger; a slider inside a list is drawn
         * over the list and stays the slider's. */
        release(t, pointer);
        t->dragged = false;
        fos_int takes = -1, box = -1;
        for (i = t->regions.len - 1; i >= 0 && (takes < 0 || box < 0); i--) {
            const R *r = &rs(t)[i];
            if (!inside(r, ix, iy))
                continue;
            if (r->scene)
                break;
            if (takes < 0 && (r->handlers[POINTER_DOWN] > 0 || r->handlers[POINTER_MOVE] > 0))
                takes = i;
            if (box < 0 && scrolls(r))
                box = i;
        }
        bool grabbed = false;
        if (in->handles && in->focus > 0) {
            /* A handle of a selection made by touch: the finger drags that
             * end, the other stays. The menu waits until it lets go. The
             * handles are drawn over all but the menu, which keeps clear of
             * them: the one under the finger is the topmost there. */
            const fos_int hit = hit_at(t, fx, fy, CLICK);
            const fos_int handle = hit >= 0 ? rs(t)[hit].handlers[CLICK] - 1 - SELECT_BASE : -1;
            if (handle == 0 || handle == 1) {
                const R *r = &rs(t)[hit];
                fos_int a, z;
                selected(in, &a, &z);
                in->sel = (handle == 0 ? z : a) + 1;
                in->caret = handle == 0 ? a : z;
                in->menu = false;
                /* The end is at the handle's middle, its line's middle at its top. */
                follow(t, pointer, (float)(lx - (r->x + r->w / 2)), (float)(ly - r->y), true);
                grabbed = true;
            }
        }
        if (!grabbed && !e->touch && e->primary) {
            /* A mouse (or a pen) on a field: it has the keyboard at once, the
             * caret where it went down, and a drag from there selects, as on
             * a desktop. Shift extends what was selected. */
            const fos_int hit = hit_at(t, fx, fy, POINTER_DOWN);
            if (hit >= 0 && types_in(&rs(t)[hit]) && in->open == 0) {
                const R *r = &rs(t)[hit];
                const bool extend = e->shift && in->focus == r->key + 1;
                focus_field(t, r, fx, fy, extend);
                follow(t, pointer, 0, 0, extend);
                t->select_x = (float)(lx - r->x);
                t->select_y = (float)(ly - r->y);
                grabbed = true;
            }
        }
        if (grabbed) {
            moved = true;
        } else if (takes >= 0 && box < takes) {
            if (t->held == FOS_UI_CAPTURES)
                release(t, t->captures[0].pointer);
            t->captures[t->held].pointer = pointer;
            t->captures[t->held++].key = rs(t)[takes].key;
        } else if (box >= 0) {
            t->drag_key = rs(t)[box].key;
            t->drag_pointer = pointer;
            t->drag_x = (float)e->x;
            t->drag_y = (float)e->y;
            t->dragging = false;
            memset(&t->finger, 0, sizeof t->finger);
            t->finger.at = e->at_ms;
        }
    }
    if (ev == FOS_UI_WHEEL && placed)
        for (i = t->regions.len - 1; i >= 0; i--)
            if (scrolls(&rs(t)[i]) && inside(&rs(t)[i], ix, iy) && wheel(t, i, e)) {
                result = true;
                break;
            }
    if (kind == SWIPE && t->dragged) {
        /* The swipe a drag made scrolled the box: nothing else hears it. */
        t->dragged = false;
        return result;
    }
    if (kind == LONG_PRESS && t->glide_pointer == pointer)
        t->glide_pointer = -1; /* a hold is no tap: the key it went down on is not typed with another */
    if (kind == CLICK && t->swallow_tap >= 0 && t->swallow_tap == pointer) {
        /* The tap a drag of the space bar made on its release: no space. */
        t->swallow_tap = -1;
        if (moved)
            t->input_only = true;
        return result || moved;
    }
    if (placed && (kind == CLICK || ((kind == LONG_PRESS || kind == DOUBLE_CLICK) && in->open == 0 && in->accents == 0))) {
        const fos_int hit = hit_at(t, fx, fy, kind);
        const R *r = hit >= 0 ? &rs(t)[hit] : NULL;
        const fos_int handler = r ? r->handlers[CLICK] - 1 : -1;
        if (kind != CLICK) {
            /* On a field, the word there: as on a phone. It has the keyboard,
             * the word is selected (by the next layout, which knows the
             * glyphs), with handles at its ends and its menu over it. On no
             * word, the menu alone, at the caret (Paste, Select all). */
            if (r && types_in(r)) {
                focus_field(t, r, fx, fy, false);
                in->word = in->handles = in->menu = true;
                if (kind == LONG_PRESS) {
                    /* Still down: a slide from here selects on to where it goes. */
                    follow(t, pointer, 0, 0, true);
                    if (t->drag_pointer == pointer)
                        t->drag_key = -1; /* no scroll of the box around it */
                }
                moved = true;
            }
        } else {
            /* A tap on a field gives it the keyboard; one anywhere else but
             * the keyboard takes it away, and then does what it does. */
            if (in->accents > 0 && (handler < ACCENT_BASE || handler >= SELECT_BASE)) {
                /* A key's accents are up: a tap on one picks it (below); one
                 * anywhere else puts the row away, and then does what it does. */
                in->accents = 0;
                moved = true;
            }
            if (in->open > 0) {
                /* The list is all there is to touch: around it, it closes. */
                if (!r) {
                    in->open = 0;
                    moved = true;
                }
            } else if (r && r->field == 4) {
                /* A <select>: its list opens (the keyboard goes first), the
                 * next layout knowing where the select is once it has gone. */
                if (in->focus > 0)
                    blur_field(t);
                in->open = r->key + 1;
                in->fresh = true;
                moved = true;
            } else if (r && r->field > 0) {
                /* Shift+click extends; a tap on an ESP32 has no shift to hold. */
                focus_field(t, r, fx, fy, e->shift && in->focus == r->key + 1);
                moved = true;
            } else if (in->focus > 0 && handler < KEY_BASE) {
                blur_field(t);
                moved = true;
            }
        }
    }
    if (moved) {
        t->input_only = true;
        result = true;
    }
    /* A held press lost without its release (docs/events.md "Pointer": the
     * input overflowed, the device went away, the browser lost the capture):
     * the element holding it hears it as its release, `type` "pointerCancel",
     * so a drag lets go. */
    if (captured >= 0 && ev == FOS_UI_POINTER_CANCEL)
        kind = POINTER_UP;
    if (!placed || e->handled || kind < 0 || !t->call.run)
        return result;
    if (e->capturing) {
        /* A held press: its moves and its release go to the element that took
         * it, inside its box or not, and to nothing else. */
        for (i = 0; captured >= 0 && i < t->regions.len; i++)
            if (rs(t)[i].key == captured) {
                const fos_int handler = rs(t)[i].handlers[kind];
                if (handler > 0) {
                    call(t, e, handler, i, lx, ly);
                    e->handled = true;
                    /* A pointer handler that returned false keeps what it did
                     * for the next render (a drawing app batching a stroke's
                     * points). */
                    if (!t->declined)
                        result = true;
                }
                break;
            }
        return result;
    }
    /* The innermost element with a handler for it: the last one painted. A
     * key of the on-screen keyboard is the field's to edit, not the app's. */
    for (i = t->regions.len - 1; i >= 0; i--) {
        const R *r = &rs(t)[i];
        if (!inside(r, ix, iy))
            continue;
        if (r->scene)
            break;
        const fos_int handler = r->handlers[kind] - 1;
        if (handler < 0)
            continue;
        e->handled = true;
        if (handler == LINK_OPEN) {
            /* Only a tap: a link has no other handler. */
            open_link(t, r->key);
        } else if (handler == LINK_CLOSE) {
            in->link.len = 0;
            t->input_only = true;
        } else if (handler >= OPTION_BASE) {
            fos_ui_host_do(t, FOS_UI_DO_OPTION, handler - OPTION_BASE, NULL);
        } else if (handler >= SELECT_BASE) {
            edit_action(t, handler - SELECT_BASE);
        } else if (handler >= ACCENT_BASE) {
            fos_ui_host_do(t, FOS_UI_DO_ACCENT, handler - ACCENT_BASE, NULL);
        } else if (handler >= KEY_BASE) {
            /* Between the keys or around them: the nearest key. The field
             * keeps the keyboard either way. */
            const fos_int code = handler > KEY_BASE ? handler - KEY_BASE : nearest_key(t, fx, fy);
            if (code <= 0)
                break;
            if (handler > KEY_BASE && kind == LONG_PRESS) {
                hold_key(t, code, e, fx);
            } else {
                type_glided(t, code, e, fx, fy);
                press_key(t, code);
            }
        } else {
            call(t, e, handler + 1, i, lx, ly);
            if (t->declined)
                break; /* no render for it: what it did shows with the next */
        }
        result = true;
        break;
    }
    return result;
}
