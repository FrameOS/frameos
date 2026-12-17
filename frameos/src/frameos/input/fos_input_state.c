/* The input state: fos_input_state.h. */
#include "fos_input_state.h"

#include <math.h>
#include <stdlib.h>
#include <string.h>

#include "fos_input_gen.h"
#include "fos_input_host.h"

#define CURSOR_HIDE_MS 5000
#define POINTERS_PER_DEVICE 16 /* driver_abi.nim PointersPerDevice */
#define MODIFIERS (FOS_INPUT_SHIFT | FOS_INPUT_CTRL | FOS_INPUT_ALT | FOS_INPUT_META)

const char *const fos_input_event_names[] = {FOS_INPUT_EVENT_NAMES};

const fos_input_field_t fos_input_fields[FOS_INPUT_READ_COUNT] = {
#define FIELD(name, key, member, kind) {key, FOS_INPUT_KIND_##kind, offsetof(fos_input_event_t, member)},
    FOS_INPUT_FIELDS(FIELD)
    FIELD(MOVE_X, "movementX", move_x, MOVE)
    FIELD(MOVE_Y, "movementY", move_y, MOVE)
#undef FIELD
};

const fos_input_event_t fos_input_nothing = {
    .pin = -1, .linux_code = -1, .duration_ms = -1, .at_ms = -1, .scale = 1.0,
    .label = "", .role = "", .action = "", .pointer_type = "", .code = "", .key = "",
    .edge = "", .direction = "", .text = "",
};

enum { EDGE_NONE, EDGE_LEFT, EDGE_RIGHT, EDGE_TOP, EDGE_BOTTOM };
static const char *const k_edge_name[] = {"", "left", "right", "top", "bottom"};
/* Away from the edge. */
static const char *const k_edge_direction[] = {"", "right", "left", "down", "up"};

/* Towards zero: a press and its release with one stamp (`atMs`) can come out a
 * part of a millisecond the wrong way round, and that is a hold of 0. */
static int ms_since(int64_t now, int64_t then)
{
    return (int)((now - then) / 1000000);
}

/* When the device saw it: its stamp on the host's clock, or `now` for one
 * that gives none. An ESP32 drains its queues between renders, so an edge can
 * be half a minute old by the time it is delivered. A time in the future is a
 * clock the producer does not share: it reads as now. */
static int64_t seen_at(int64_t at_ms, int64_t now)
{
    int64_t ago = now / 1000000 - at_ms;
    return at_ms >= 0 && ago > 0 ? now - ago * 1000000 : now;
}

static int clamp(int value, int size)
{
    int top = size > 0 ? size - 1 : 32767; /* no size yet: the wire's */
    return value < 0 ? 0 : value > top ? top : value;
}

static char *put(char *at, const char *end, const char *text)
{
    while (*text && at < end - 1) *at++ = *text++;
    *at = 0;
    return at;
}

/* ---------------------------------------------------------------- buttons */

static void emit_key(void *ctx, const fos_input_key_t *key, const char *action, int duration_ms)
{
    fos_input_event_t e = fos_input_nothing;
    e.event = FOS_INPUT_EVENT_BUTTON;
    e.origin = key->origin;
    e.has = FOS_INPUT_PIN | FOS_INPUT_LABEL | FOS_INPUT_ROLE | FOS_INPUT_ACTION;
    e.pin = key->pin;
    e.label = key->label;
    e.role = key->role;
    e.action = action;
    if (key->wake) e.has |= FOS_INPUT_WAKE, e.on = FOS_INPUT_WAKE;
    if (key->at_ms >= 0) e.has |= FOS_INPUT_AT_MS, e.at_ms = key->at_ms;
    if (duration_ms >= 0) e.has |= FOS_INPUT_DURATION_MS, e.duration_ms = duration_ms;
    fos_input_emit(ctx, &e);
}

/* The two keys held together, as one. */
static void emit_chord(fos_input_state_t *s, void *ctx, const char *action, int64_t now)
{
    fos_input_event_t e = fos_input_nothing;
    s->chord_done = true;
    e.event = FOS_INPUT_EVENT_BUTTON;
    e.origin = s->chord_origin;
    e.has = FOS_INPUT_PIN | FOS_INPUT_LABEL | FOS_INPUT_ROLE | FOS_INPUT_ACTION;
    e.label = s->chord_label;
    if (s->chord_back) e.role = "back";
    e.action = action;
    if (s->chord_at_ms >= 0) e.has |= FOS_INPUT_AT_MS, e.at_ms = s->chord_at_ms;
    e.duration_ms = ms_since(now, s->chord_at);
    if (e.duration_ms >= 0) e.has |= FOS_INPUT_DURATION_MS;
    fos_input_emit(ctx, &e);
}

static void drop_key(fos_input_state_t *s, int index)
{
    s->key_count--;
    memmove(&s->keys[index], &s->keys[index + 1], (s->key_count - index) * sizeof s->keys[0]);
}

/* Time passing for the buttons: a key held long enough is a longPress then,
 * while it is still down, so whoever holds it knows when to let go; a short
 * press whose double-press window closed is a press, a pair held back for a
 * third press the doublePress. */
static void tick_buttons(fos_input_state_t *s, void *ctx, int64_t now)
{
    if (s->chord_label[0] && !s->chord_done && ms_since(now, s->chord_at) >= FOS_INPUT_BUTTON_LONG_PRESS_MS)
        emit_chord(s, ctx, "longPress", now);
    for (int i = 0; i < s->key_count;) {
        fos_input_key_t *key = &s->keys[i];
        if (key->down) {
            /* Not the second down of a run, not half of two keys held
             * together, not a key the frame takes at the hold (its voice key). */
            int held = ms_since(now, key->down_at);
            if (!key->twice && !key->long_pressed && !key->chord && held >= FOS_INPUT_BUTTON_LONG_PRESS_MS &&
                !fos_input_bound(ctx, key->pin, key->label, key->role, "longPress")) {
                key->long_pressed = true;
                emit_key(ctx, key, "longPress", held);
            }
        } else if (ms_since(now, key->released_at) > FOS_INPUT_BUTTON_DOUBLE_PRESS_MS) {
            emit_key(ctx, key, key->third ? "doublePress" : "press", key->third ? -1 : key->duration_ms);
            drop_key(s, i);
            continue;
        }
        i++;
    }
}

/* Two keys held together are one key where a map binds a `back` press by role
 * (a board with no key of its own for Back), or names a pair by its label (the
 * Sticky's screen lock), which is that pair's and nothing else's. Anywhere
 * else a scene that wants two keys at once keeps them. "+" is a label no key
 * has. */
static bool start_chord(fos_input_state_t *s, void *ctx, const fos_input_event_t *in, int64_t at)
{
    for (int i = 0; i < s->key_count; i++) {
        fos_input_key_t *other = &s->keys[i];
        /* Held a long press already (a voice key the frame took): no pair. */
        if (!other->down || other->long_pressed || other->chord ||
            ms_since(at, other->down_at) >= FOS_INPUT_BUTTON_LONG_PRESS_MS)
            continue;
        bool back = fos_input_bound(ctx, -1, "+", "back", "press");
        if (!back && !fos_input_bound(ctx, -1, "+", "", "longPress")) return false;
        bool first = strcmp(other->label, in->label) < 0;
        char *end = s->chord_label + sizeof s->chord_label;
        char *to = put(s->chord_label, end, first ? other->label : in->label);
        put(put(to, end, "+"), end, first ? in->label : other->label);
        other->chord = true;
        s->chord_back = back;
        s->chord_at = at;
        s->chord_at_ms = in->at_ms;
        s->chord_origin = in->origin;
        s->chord_done = false;
        return true;
    }
    return false;
}

/* GPIO buttons, as two events (docs/events.md "Buttons"). An edge (a `level`,
 * 0 is down, or the action down / up) is a `gpio` at once, and fed to the
 * button layer, which makes of each press exactly one `button`. A `button`
 * that is no edge (HTTP, the cloud, a scene saying one was pressed) has
 * nothing to time and goes on as said; a `gpio` that names no edge moved no
 * line and is dropped. Every rule is timed from the edge's own stamp, and an
 * `up` that is `claimed` was the frame's own gesture: nothing is made of it. */
static void button(fos_input_state_t *s, void *ctx, const fos_input_event_t *in, int64_t now)
{
    fos_input_event_t e = *in;
    bool down = in->level == 0;
    e.has = FOS_INPUT_PIN | FOS_INPUT_LABEL | FOS_INPUT_ROLE | FOS_INPUT_ACTION | (in->on & FOS_INPUT_WAKE);
    if (in->at_ms >= 0) e.has |= FOS_INPUT_AT_MS;
    if (!(in->has & FOS_INPUT_LEVEL)) {
        down = !strcmp(in->action, "down");
        if (!down && strcmp(in->action, "up")) {
            if (in->event != FOS_INPUT_EVENT_BUTTON) return;
            if (!in->action[0]) e.action = "press";
            if (in->duration_ms >= 0) e.has |= FOS_INPUT_DURATION_MS;
            fos_input_emit(ctx, &e);
            return;
        }
    }
    int64_t at = seen_at(in->at_ms, now);
    tick_buttons(s, ctx, at); /* a tap whose window closed before this edge is a press first */
    /* A key is its pin and its label: the preview's have no pin. */
    int index = 0;
    while (index < s->key_count && (s->keys[index].pin != in->pin ||
                                    strncmp(s->keys[index].label, in->label, FOS_INPUT_LABEL_MAX - 1)))
        index++;
    bool known = index < s->key_count;
    e.event = FOS_INPUT_EVENT_GPIO;
    e.action = down ? "down" : "up";
    e.level = !down;
    e.has |= FOS_INPUT_LEVEL;
    if (down) {
        fos_input_emit(ctx, &e);
        /* A key still waiting out its window makes this down the double press
         * (or the triple, when its pair was held back for one); one still held
         * missed its up, and this down starts over. */
        fos_input_key_t key = {.down_at = at, .at_ms = in->at_ms, .pin = in->pin, .origin = in->origin, .down = true};
        bool twice = known && !s->keys[index].down;
        bool thrice = twice && s->keys[index].third;
        key.wake = (in->on & FOS_INPUT_WAKE) || (twice && s->keys[index].wake);
        if (known) drop_key(s, index);
        /* A third key joins two held together, unheard. */
        key.chord = s->chord_label[0] || (!twice && start_chord(s, ctx, in, at));
        key.twice = twice && !key.chord;
        /* The second down waits for a third only where a rule binds one. */
        key.third = key.twice && !thrice && fos_input_bound(ctx, in->pin, in->label, in->role, "triplePress");
        put(key.label, key.label + sizeof key.label, in->label);
        put(key.role, key.role + sizeof key.role, in->role);
        if (s->key_count == FOS_INPUT_KEYS_MAX) drop_key(s, 0);
        s->keys[s->key_count++] = key;
        if (key.twice && !key.third) emit_key(ctx, &key, thrice ? "triplePress" : "doublePress", -1);
        return;
    }
    e.has = (e.has & ~FOS_INPUT_WAKE) | (in->on & FOS_INPUT_CLAIMED);
    e.has |= FOS_INPUT_DURATION_MS;
    if (!known || !s->keys[index].down) {
        /* No down to measure from: the host's own count if it gave one. */
        if (e.duration_ms < 0) e.duration_ms = 0;
        fos_input_emit(ctx, &e);
        return;
    }
    fos_input_key_t key = s->keys[index];
    int held = e.duration_ms = ms_since(at, key.down_at);
    if (held < 0) e.has &= ~FOS_INPUT_DURATION_MS;
    fos_input_emit(ctx, &e);
    bool brief = held < FOS_INPUT_BUTTON_LONG_PRESS_MS;
    bool ends = !key.chord && !(in->on & FOS_INPUT_CLAIMED) && !key.long_pressed;
    if (ends && brief && (key.third || (!key.twice &&
        (fos_input_bound(ctx, in->pin, in->label, in->role, "doublePress") ||
         fos_input_bound(ctx, in->pin, in->label, in->role, "triplePress"))))) {
        /* It waits out its window: a press, or a held-back pair's doublePress. */
        s->keys[index].down = false;
        s->keys[index].released_at = at;
        s->keys[index].duration_ms = held;
        return;
    }
    drop_key(s, index);
    if (key.chord) {
        /* The first of two held together to come up is their press, unless
         * their hold was their long press. */
        if (!s->chord_done) emit_chord(s, ctx, "press", at);
        for (int i = 0; i < s->key_count; i++)
            if (s->keys[i].chord) return;
        s->chord_label[0] = 0;
    } else if (ends) {
        put(key.role, key.role + sizeof key.role, in->role);
        if (key.third)
            emit_key(ctx, &key, "doublePress", -1); /* its second press was held: no third comes */
        else if (!key.twice)
            /* A key no rule binds twice is a press now; one held with no tick
             * between (a host busy the whole hold) its long press. */
            emit_key(ctx, &key, brief ? "press" : "longPress", held);
    }
}

/* --------------------------------------------------------------- pointers */

static fos_input_pointer_t *find_pointer(fos_input_state_t *s, int id)
{
    for (int i = 0; i < s->pointer_count; i++)
        if (s->pointers[i].id == id) return &s->pointers[i];
    return NULL;
}

static fos_input_pointer_t *pointer_for(fos_input_state_t *s, int id, const char *type, uint8_t origin)
{
    fos_input_pointer_t *p = find_pointer(s, id);
    if (!p) {
        if (s->pointer_count < FOS_INPUT_POINTERS_MAX) {
            p = &s->pointers[s->pointer_count++];
        } else {
            for (int i = 0; i < s->pointer_count; i++) {
                fos_input_pointer_t *q = &s->pointers[i];
                if (q->id && (!p || q->down < p->down || (q->down == p->down && q->seen < p->seen))) p = q;
            }
        }
        memset(p, 0, sizeof *p);
        p->id = id;
        p->x = s->cursor_x;
        p->y = s->cursor_y;
        p->paired_with = -1;
        put(p->type, p->type + sizeof p->type, "mouse");
    }
    if (type[0] && type != p->type) put(p->type, p->type + sizeof p->type, type);
    p->origin = origin;
    return p;
}

static fos_input_pointer_t *pointer_of(fos_input_state_t *s, const fos_input_event_t *in)
{
    return pointer_for(s, in->pointer_id, in->pointer_type, in->origin);
}

/* Every pointer and gesture event: where, which pointer, what kind. */
static fos_input_event_t at_pointer(const fos_input_pointer_t *p, uint8_t event, uint8_t origin)
{
    fos_input_event_t e = fos_input_nothing;
    e.event = event;
    e.origin = origin;
    e.has = FOS_INPUT_X | FOS_INPUT_Y | FOS_INPUT_POINTER_ID | FOS_INPUT_POINTER_TYPE;
    e.x = p->x;
    e.y = p->y;
    e.pointer_id = p->id;
    e.pointer_type = p->type;
    return e;
}

/* A move, a press and a release also say which buttons are held and when they
 * were seen, so a reader that times a finger times the glass, not the queue. */
static fos_input_event_t at_press(const fos_input_pointer_t *p, uint8_t event, uint8_t origin)
{
    fos_input_event_t e = at_pointer(p, event, origin);
    e.has |= FOS_INPUT_BUTTONS | FOS_INPUT_AT_MS;
    e.buttons = p->buttons;
    e.at_ms = p->seen / 1000000;
    return e;
}

static void emit_simple(void *ctx, const fos_input_pointer_t *p, uint8_t event, uint8_t origin)
{
    fos_input_event_t e = at_pointer(p, event, origin);
    fos_input_emit(ctx, &e);
}

static void emit_long_press(void *ctx, fos_input_pointer_t *p, uint8_t origin, int held)
{
    fos_input_event_t e = at_pointer(p, FOS_INPUT_EVENT_LONG_PRESS, origin);
    e.has |= FOS_INPUT_DURATION_MS;
    e.duration_ms = held;
    p->has_last_tap = false;
    fos_input_emit(ctx, &e);
}

static void emit_swipe(void *ctx, const fos_input_pointer_t *p, uint8_t event, uint8_t origin, const char *direction)
{
    fos_input_event_t e = at_pointer(p, event, origin);
    e.has |= FOS_INPUT_DIRECTION | FOS_INPUT_START_X | FOS_INPUT_START_Y;
    if (event == FOS_INPUT_EVENT_EDGE_SWIPE) e.has |= FOS_INPUT_EDGE;
    e.edge = k_edge_name[p->edge];
    e.direction = direction;
    e.start_x = p->down_x;
    e.start_y = p->down_y;
    fos_input_emit(ctx, &e);
}

static void put_cursor_away(fos_input_state_t *s)
{
    if (s->cursor_shown) s->cursor_dirty = true;
    s->cursor_shown = false;
}

/* The pointer is here now, whichever event said so. The cursor follows every
 * pointer, so a mouse picked up after a touch goes on from the finger; only a
 * relative mouse shows it, and a finger or a pen puts it away. */
static void place(fos_input_state_t *s, fos_input_pointer_t *p, int x, int y)
{
    s->cursor_x = p->x = clamp(x, s->width);
    s->cursor_y = p->y = clamp(y, s->height);
    if (p->down && (abs(p->x - p->down_x) > FOS_INPUT_GESTURE_TAP_SLOP_PX ||
                    abs(p->y - p->down_y) > FOS_INPUT_GESTURE_TAP_SLOP_PX))
        p->moved = true;
    if (p->id) put_cursor_away(s);
}

/* The edge within reach of (x, y), the nearest one in a corner; none on a
 * screen too small to spare four edge widths across. On a round screen it is
 * the rim, named for the quarter it is in. */
static uint8_t edge_at(const fos_input_state_t *s, int x, int y)
{
    int best = FOS_INPUT_GESTURE_EDGE_PX;
    if (s->width < 4 * best || s->height < 4 * best) return EDGE_NONE;
    if (s->round) {
        if (fos_input_inside_round(s->width, s->height, x, y, best)) return EDGE_NONE;
        int dx = 2 * x + 1 - s->width, dy = 2 * y + 1 - s->height;
        if (abs(dx) > abs(dy)) return dx < 0 ? EDGE_LEFT : EDGE_RIGHT;
        return dy < 0 ? EDGE_TOP : EDGE_BOTTOM;
    }
    const int distance[] = {x, s->width - 1 - x, y, s->height - 1 - y};
    uint8_t edge = EDGE_NONE;
    for (int i = 0; i < 4; i++)
        if (distance[i] < best) best = distance[i], edge = EDGE_LEFT + i;
    return edge;
}

int fos_input_edge_swipe_px(bool sideways, int width, int height)
{
    int px = (sideways ? width : height) * FOS_INPUT_GESTURE_EDGE_SWIPE_PERCENT / 100;
    return px > FOS_INPUT_GESTURE_SWIPE_MIN_PX ? px : FOS_INPUT_GESTURE_SWIPE_MIN_PX;
}

/* The held edge press is the scene's after all: its pointerDown now. */
static void release_edge(void *ctx, fos_input_pointer_t *p)
{
    for (int i = 0; i < p->held_count; i++) {
        const fos_input_press_t *held = &p->held[i];
        fos_input_event_t e = at_press(p, FOS_INPUT_EVENT_POINTER_DOWN, held->origin);
        e.has |= FOS_INPUT_BUTTON | held->on;
        e.on = held->on;
        e.x = held->x;
        e.y = held->y;
        e.buttons = held->buttons;
        e.button = held->button;
        e.at_ms = held->at_ms;
        fos_input_emit(ctx, &e);
    }
    p->held_count = 0;
    p->edge = EDGE_NONE;
}

static void pointer_moved(fos_input_state_t *s, void *ctx, fos_input_pointer_t *p, int x, int y,
                          const fos_input_event_t *in, int64_t now, bool stamped)
{
    p->seen = now;
    place(s, p, x, y);
    if (p->down && p->edge_taken) return;
    /* Too slow to be the frame's swipe: a stroke drawn near the edge, the
     * scene's from here. A move with no stamp after a down with one cannot say
     * how long it took, and is not held to it. */
    if (p->down && p->edge && (stamped || !p->down_stamped) &&
        ms_since(now, p->down_at) > FOS_INPUT_GESTURE_EDGE_SWIPE_MS)
        release_edge(ctx, p);
    if (p->down && p->edge) {
        bool sideways = p->edge <= EDGE_RIGHT;
        int dx = p->x - p->down_x, dy = p->y - p->down_y;
        int inward = sideways ? dx : dy, along = abs(sideways ? dy : dx);
        if (p->edge == EDGE_RIGHT || p->edge == EDGE_BOTTOM) inward = -inward;
        if (inward >= fos_input_edge_swipe_px(sideways, s->width, s->height) && inward > along) {
            /* Away from the edge: the frame's, and none of it the scene's. */
            p->edge_taken = true;
            p->held_count = 0;
            emit_swipe(ctx, p, FOS_INPUT_EVENT_EDGE_SWIPE, in->origin, k_edge_direction[p->edge]);
            return;
        }
        if (along <= FOS_INPUT_GESTURE_TAP_SLOP_PX || along < inward) return; /* not yet one or the other */
        release_edge(ctx, p); /* along the edge: a drag that happens to start there */
    }
    fos_input_event_t e = at_press(p, FOS_INPUT_EVENT_POINTER_MOVE, in->origin);
    if (in->points_len >= 2) {
        e.has |= FOS_INPUT_POINTS;
        e.points = in->points;
        e.points_len = in->points_len;
    }
    fos_input_emit(ctx, &e);
}

/* A relative mouse: the host owns the position. One count is `scale` pixels,
 * what a fraction left carried to the next move. */
static void cursor_moved(fos_input_state_t *s, void *ctx, const fos_input_event_t *in, int64_t now)
{
    double scale = in->scale > 0.0 && isfinite(in->scale) ? in->scale : 1.0;
    /* Farther than any screen is across is its edge, not an int's. */
    double fx = fmax(-32767, fmin(32767, in->move_x * scale + s->carry_x));
    double fy = fmax(-32767, fmin(32767, in->move_y * scale + s->carry_y));
    int dx = (int)fx, dy = (int)fy;
    s->carry_x = fx - dx;
    s->carry_y = fy - dy;
    s->cursor_moved_at = now;
    s->cursor_shown = s->cursor_dirty = true;
    int x = clamp(s->cursor_x + dx, s->width), y = clamp(s->cursor_y + dy, s->height);
    pointer_moved(s, ctx, pointer_for(s, 0, "mouse", in->origin), x, y, &(fos_input_event_t){.origin = in->origin},
                  now, false);
}

/* A finger down while another (the scene's, unpaired) is held: a pair from
 * here. A third finger is no part of it. */
static void pair(fos_input_state_t *s, fos_input_pointer_t *p)
{
    if (p->paired_with >= 0 || p->pinched) return;
    for (int i = 0; i < s->pointer_count; i++) {
        fos_input_pointer_t *q = &s->pointers[i];
        if (q == p || !q->down || q->paired_with >= 0 || q->pinched || q->edge_taken || q->edge || q->buttons != 1)
            continue;
        q->paired_with = p->id, q->pair_x = q->x, q->pair_y = q->y;
        p->paired_with = q->id, p->pair_x = p->x, p->pair_y = p->y;
        return;
    }
}

/* The pair `p` is in ends; its other finger, NULL for none. */
static fos_input_pointer_t *unpair(fos_input_state_t *s, fos_input_pointer_t *p)
{
    fos_input_pointer_t *q = p->paired_with >= 0 ? find_pointer(s, p->paired_with) : NULL;
    p->paired_with = -1;
    if (!q || q->paired_with != p->id) return NULL;
    q->paired_with = -1;
    return q;
}

/* The modifier keys held, on a press and a tap: each only while it is down. */
static void add_modifiers(const fos_input_state_t *s, fos_input_event_t *e)
{
    if (s->shift) e->on |= FOS_INPUT_SHIFT;
    if (s->ctrl) e->on |= FOS_INPUT_CTRL;
    if (s->alt_left || s->alt_right) e->on |= FOS_INPUT_ALT;
    if (s->meta) e->on |= FOS_INPUT_META;
    e->has |= e->on;
}

static void pointer_down(fos_input_state_t *s, void *ctx, fos_input_pointer_t *p, const fos_input_event_t *in,
                         int64_t now)
{
    bool pressed = !p->down;
    p->seen = now;
    if (in->button >= 0 && in->button < 31) p->buttons |= 1 << in->button;
    if (pressed) {
        p->down = true;
        p->down_at = now;
        p->down_x = p->x;
        p->down_y = p->y;
        p->moved = p->long_pressed = p->edge_taken = false;
        p->held_count = 0;
        p->down_stamped = in->at_ms >= 0;
        /* The keyboard on the screen reaches the screen's edges: a finger on
         * its outer keys is typing, not swiping. Only the bottom edge, where
         * it is docked, stays one: a swipe up from there is the frame's. */
        p->on_keys = fos_input_on_keyboard(ctx, p->x, p->y);
        p->edge = strcmp(p->type, "mouse") ? edge_at(s, p->x, p->y) : EDGE_NONE;
        if (p->on_keys && p->edge != EDGE_BOTTOM) p->edge = EDGE_NONE;
    }
    if (p->edge_taken) return;
    fos_input_event_t e = at_press(p, FOS_INPUT_EVENT_POINTER_DOWN, in->origin);
    e.has |= FOS_INPUT_BUTTON;
    e.button = in->button;
    add_modifiers(s, &e);
    if ((pressed && p->edge) || p->held_count) {
        /* An edge press: the scene's only if it is no swipe. */
        if (p->held_count < FOS_INPUT_HELD_MAX)
            p->held[p->held_count++] = (fos_input_press_t){e.at_ms, e.x, e.y, e.buttons, e.button, e.on, e.origin};
        return;
    }
    fos_input_emit(ctx, &e);
    if (pressed && in->button == 0) pair(s, p);
}

static void pointer_up(fos_input_state_t *s, void *ctx, fos_input_pointer_t *p, const fos_input_event_t *in,
                       int64_t now)
{
    uint8_t origin = in->origin;
    p->seen = now;
    if (in->button >= 0 && in->button < 31) p->buttons &= ~(1 << in->button);
    if (p->edge_taken) {
        /* The frame's swipe: its release, and no gesture, go nowhere. */
        if (!p->buttons) p->down = p->edge_taken = p->has_last_tap = false;
        return;
    }
    if (p->edge) release_edge(ctx, p); /* lifted before it was a swipe */
    fos_input_event_t e = at_press(p, FOS_INPUT_EVENT_POINTER_UP, origin);
    e.has |= FOS_INPUT_BUTTON;
    e.button = in->button;
    fos_input_emit(ctx, &e);
    if (!p->down || p->buttons) return;
    p->down = false;
    if (in->button) return; /* a right click is not a tap */
    fos_input_pointer_t *mate = unpair(s, p);
    if (mate && (p->moved || mate->moved)) {
        double from = hypot(p->pair_x - mate->pair_x, p->pair_y - mate->pair_y);
        double to = hypot(p->x - mate->x, p->y - mate->y);
        e = at_pointer(p, FOS_INPUT_EVENT_PINCH, origin);
        e.has |= FOS_INPUT_START_X | FOS_INPUT_START_Y | FOS_INPUT_SCALE;
        e.x = (p->x + mate->x) / 2;
        e.y = (p->y + mate->y) / 2;
        e.start_x = (p->pair_x + mate->pair_x) / 2;
        e.start_y = (p->pair_y + mate->pair_y) / 2;
        e.scale = round(to / (from > 1.0 ? from : 1.0) * 1000) / 1000;
        fos_input_emit(ctx, &e);
        p->pinched = mate->pinched = true;
    }
    if (p->pinched) {
        p->pinched = p->has_last_tap = false; /* the pinch was its gesture */
        return;
    }
    if (p->long_pressed) return; /* delivered while held */
    int held = ms_since(now, p->down_at);
    /* A key of the keyboard on the screen is typed where the finger lifts,
     * however it rolled on the way. */
    if (!p->moved || (p->on_keys && fos_input_on_keyboard(ctx, p->x, p->y))) {
        if (held >= FOS_INPUT_GESTURE_LONG_PRESS_MS) {
            emit_long_press(ctx, p, origin, held);
        } else if (held <= FOS_INPUT_GESTURE_TAP_MS) {
            e = at_pointer(p, FOS_INPUT_EVENT_TAP, origin);
            add_modifiers(s, &e);
            fos_input_emit(ctx, &e);
            bool again = p->has_last_tap && ms_since(now, p->last_tap_at) <= FOS_INPUT_GESTURE_DOUBLE_TAP_MS &&
                         abs(p->x - p->last_tap_x) <= FOS_INPUT_GESTURE_TAP_SLOP_PX &&
                         abs(p->y - p->last_tap_y) <= FOS_INPUT_GESTURE_TAP_SLOP_PX;
            if (again) emit_simple(ctx, p, FOS_INPUT_EVENT_DOUBLE_TAP, origin);
            p->has_last_tap = !again;
            p->last_tap_at = now;
            p->last_tap_x = p->x;
            p->last_tap_y = p->y;
        }
        return;
    }
    p->has_last_tap = false;
    int dx = p->x - p->down_x, dy = p->y - p->down_y;
    if (abs(dx) >= FOS_INPUT_GESTURE_SWIPE_MIN_PX || abs(dy) >= FOS_INPUT_GESTURE_SWIPE_MIN_PX)
        emit_swipe(ctx, p, FOS_INPUT_EVENT_SWIPE, origin,
                   abs(dx) >= abs(dy) ? (dx > 0 ? "right" : "left") : (dy > 0 ? "down" : "up"));
}

static void pointer_cancel(fos_input_state_t *s, void *ctx, fos_input_pointer_t *p, uint8_t origin)
{
    /* An edge press the scene never heard has nothing to cancel. */
    if (!p->edge_taken && !p->edge && (p->down || p->buttons))
        emit_simple(ctx, p, FOS_INPUT_EVENT_POINTER_CANCEL, origin);
    p->edge = EDGE_NONE;
    p->held_count = 0;
    p->buttons = 0;
    p->down = p->edge_taken = p->has_last_tap = p->pinched = false;
    unpair(s, p); /* the other finger is one finger again */
}

void fos_input_cancel(fos_input_state_t *s, void *ctx, uint8_t origin, int device, bool mouse_too)
{
    for (int i = 0; i < s->pointer_count; i++) {
        fos_input_pointer_t *p = &s->pointers[i];
        if (!p->down && !p->buttons) continue;
        if (p->id ? device >= 0 && p->id / POINTERS_PER_DEVICE != device : !mouse_too) continue;
        pointer_cancel(s, ctx, p, origin);
    }
    if (device < 0)
        s->lost = false;
    else if (mouse_too)
        put_cursor_away(s); /* a mouse that went away takes its cursor along */
}

const fos_input_pointer_t *fos_input_locate(fos_input_state_t *s, const fos_input_event_t *in)
{
    fos_input_pointer_t *p = pointer_of(s, in);
    if ((in->has & FOS_INPUT_X) && (in->has & FOS_INPUT_Y)) place(s, p, in->x, in->y);
    return p;
}

static void pointer(fos_input_state_t *s, void *ctx, const fos_input_event_t *in, int64_t now)
{
    bool position = (in->has & FOS_INPUT_X) && (in->has & FOS_INPUT_Y);
    /* Timed as a button edge is: a release waits out the render its press
     * caused, and a 100 ms tap on a 1 s render was a long press timed from
     * its delivery. */
    int64_t at = seen_at(in->at_ms, now);
    if (in->event == FOS_INPUT_EVENT_POINTER_MOVE || in->event == FOS_INPUT_EVENT_MOUSE_MOVE) {
        fos_input_pointer_t *p = pointer_of(s, in);
        if (position)
            pointer_moved(s, ctx, p, in->x, in->y, in, at, in->at_ms >= 0);
        else
            pointer_moved(s, ctx, p, p->x, p->y, &(fos_input_event_t){.origin = in->origin}, now, false);
        return;
    }
    fos_input_pointer_t *p = (fos_input_pointer_t *)fos_input_locate(s, in);
    if (in->event == FOS_INPUT_EVENT_POINTER_DOWN || in->event == FOS_INPUT_EVENT_MOUSE_DOWN)
        pointer_down(s, ctx, p, in, at);
    else
        pointer_up(s, ctx, p, in, at);
}

/* ------------------------------------------------------------------- keys */

static void track_modifier(fos_input_state_t *s, const char *code, bool down)
{
    if (!strncmp(code, "Shift", 5)) s->shift = down;
    else if (!strncmp(code, "Control", 7)) s->ctrl = down;
    else if (!strcmp(code, "AltLeft")) s->alt_left = down;
    else if (!strcmp(code, "AltRight")) s->alt_right = down;
    else if (!strncmp(code, "Meta", 4)) s->meta = down;
    else if (down && !strcmp(code, "CapsLock")) s->caps_lock = !s->caps_lock;
}

static bool one_character(const char *text)
{
    unsigned char lead = text[0];
    size_t length = lead < 0xc0 ? 1 : lead < 0xe0 ? 2 : lead < 0xf0 ? 3 : 4;
    return lead && strlen(text) <= length;
}

/* A key, whoever said it: the `key` a sender gave ("" to map it through the
 * layout, and only then is a textInput made: a browser sends its own), and the
 * sender's own modifier flags (a preview's) or the ones kept here. */
static void key(fos_input_state_t *s, void *ctx, const fos_input_event_t *in)
{
    static const uint32_t k_flags[] = {FOS_INPUT_SHIFT, FOS_INPUT_CTRL, FOS_INPUT_ALT, FOS_INPUT_META};
    bool down = in->event == FOS_INPUT_EVENT_KEY_DOWN;
    bool own = in->has & MODIFIERS;
    const char *given = strncmp(in->key, "KEY_", 4) ? in->key : ""; /* the 2026.9.21 payload's Linux name */
    fos_input_event_t e = fos_input_nothing;
    e.event = in->event;
    e.origin = in->origin;
    e.has = FOS_INPUT_CODE | FOS_INPUT_KEY | MODIFIERS;
    e.code = in->code[0] ? in->code : "Unidentified";
    if (down) e.has |= FOS_INPUT_REPEAT, e.on = in->on & FOS_INPUT_REPEAT;
    /* A modifier key itself goes down and up whoever says so: a preview, which
     * sends its own flags with every key, holds shift for the pointer's
     * presses too. Caps lock is its own word then. */
    if (!e.on && (!own || strcmp(e.code, "CapsLock"))) track_modifier(s, e.code, down);
    const bool held[] = {s->shift, s->ctrl, s->alt_left || s->alt_right, s->meta};
    for (int i = 0; i < 4; i++)
        if (in->has & k_flags[i] ? in->on & k_flags[i] : held[i]) e.on |= k_flags[i];
    e.key = given[0] ? given : fos_input_key_text(ctx, e.code, e.on & FOS_INPUT_SHIFT, s->caps_lock, s->alt_right);
    if (in->linux_code >= 0) e.has |= FOS_INPUT_LINUX_CODE, e.linux_code = in->linux_code;
    fos_input_emit(ctx, &e);
    /* Left Alt is a shortcut, right Alt (AltGr) the layout's third level. */
    bool shortcut = own ? (e.on & FOS_INPUT_ALT) && !s->alt_right : s->alt_left;
    if (down && !given[0] && one_character(e.key) && !(e.on & (FOS_INPUT_CTRL | FOS_INPUT_META)) && !shortcut) {
        e.event = FOS_INPUT_EVENT_TEXT_INPUT;
        e.has = FOS_INPUT_TEXT;
        e.text = e.key;
        fos_input_emit(ctx, &e);
    }
}

/* ---------------------------------------------------------------- entries */

void fos_input_init(fos_input_state_t *s, int width, int height, bool round)
{
    memset(s, 0, sizeof *s);
    s->width = width;
    s->height = height;
    s->round = round;
    /* A cursor parked in a corner needs a full sweep of the desk before it is
     * anywhere useful: start at the centre. */
    s->cursor_x = width > 0 ? width / 2 : 0;
    s->cursor_y = height > 0 ? height / 2 : 0;
}

void fos_input_apply(fos_input_state_t *s, void *ctx, const fos_input_event_t *in, int64_t now)
{
    switch (in->event) {
    case FOS_INPUT_EVENT_POINTER_MOVE:
    case FOS_INPUT_EVENT_MOUSE_MOVE:
        /* One that says how far it went, not where it is: the cursor's. */
        if (in->relative && !in->pointer_id) {
            cursor_moved(s, ctx, in, now);
            break;
        }
        /* fall through */
    case FOS_INPUT_EVENT_POINTER_DOWN:
    case FOS_INPUT_EVENT_MOUSE_DOWN:
    case FOS_INPUT_EVENT_POINTER_UP:
    case FOS_INPUT_EVENT_MOUSE_UP:
        pointer(s, ctx, in, now);
        break;
    case FOS_INPUT_EVENT_POINTER_CANCEL:
        pointer_cancel(s, ctx, pointer_of(s, in), in->origin);
        break;
    case FOS_INPUT_EVENT_WHEEL: {
        if ((in->has & FOS_INPUT_X) && (in->has & FOS_INPUT_Y)) fos_input_locate(s, in);
        fos_input_event_t e = at_pointer(pointer_for(s, 0, "", in->origin), in->event, in->origin);
        e.has = FOS_INPUT_DELTA_X | FOS_INPUT_DELTA_Y | FOS_INPUT_X | FOS_INPUT_Y;
        e.delta_x = in->delta_x;
        e.delta_y = in->delta_y;
        fos_input_emit(ctx, &e);
        break;
    }
    case FOS_INPUT_EVENT_KEY_DOWN:
    case FOS_INPUT_EVENT_KEY_UP:
        key(s, ctx, in);
        break;
    case FOS_INPUT_EVENT_TEXT_INPUT: {
        fos_input_event_t e = *in;
        e.has = FOS_INPUT_TEXT;
        fos_input_emit(ctx, &e);
        break;
    }
    case FOS_INPUT_EVENT_GPIO:
    case FOS_INPUT_EVENT_BUTTON:
        button(s, ctx, in, now);
        break;
    }
}

/* Held, and nothing yet but a press: time makes a longPress of it. */
static bool may_long_press(const fos_input_pointer_t *p)
{
    return p->down && !p->edge_taken && !p->moved && !p->long_pressed && p->paired_with < 0 && !p->pinched;
}

bool fos_input_waits_on_time(const fos_input_state_t *s)
{
    for (int i = 0; i < s->pointer_count; i++)
        if (may_long_press(&s->pointers[i])) return true;
    for (int i = 0; i < s->key_count; i++) {
        const fos_input_key_t *key = &s->keys[i];
        if (!key->down || !(key->long_pressed || key->twice || (key->chord && s->chord_done))) return true;
    }
    return false;
}

void fos_input_tick(fos_input_state_t *s, void *ctx, int64_t now)
{
    for (int i = 0; i < s->pointer_count; i++) {
        fos_input_pointer_t *p = &s->pointers[i];
        int held = ms_since(now, p->down_at);
        if (!may_long_press(p) || held < FOS_INPUT_GESTURE_LONG_PRESS_MS) continue;
        if (p->edge) release_edge(ctx, p); /* held still at the edge: the scene's long press */
        p->long_pressed = true;
        emit_long_press(ctx, p, p->origin, held);
    }
    if (ms_since(now, s->cursor_moved_at) >= CURSOR_HIDE_MS) put_cursor_away(s);
    tick_buttons(s, ctx, now);
}

int fos_input_pointers_down(const fos_input_state_t *s)
{
    int count = 0;
    for (int i = 0; i < s->pointer_count; i++) count += s->pointers[i].down;
    return count;
}

int fos_input_keys_down(const fos_input_state_t *s)
{
    int count = 0;
    for (int i = 0; i < s->key_count; i++) count += s->keys[i].down;
    return count;
}
