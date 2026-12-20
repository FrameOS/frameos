/*
 * What a class string says: Tailwind names read into the structs the UI layout
 * measures and draws by (docs/jsx-ui.md). One file for the Pi, the ESP32 and
 * the browser preview; ui/tailwind.nim is its Nim side, whose Box and Text are
 * these structs (it asserts so, field by field).
 *
 * No allocation, no state: the strings are read in place.
 */
#pragma once

#include <stdbool.h>
#include <stddef.h>
#include <stdint.h>

typedef struct {
    uint8_t r, g, b, a;
} fos_rgba_t;

enum { FOS_LEN_AUTO, FOS_LEN_PX, FOS_LEN_PCT };

typedef struct {
    uint8_t kind;
    float v;
} fos_len_t;

enum { FOS_DISPLAY_BLOCK, FOS_DISPLAY_FLEX, FOS_DISPLAY_GRID, FOS_DISPLAY_NONE };
enum { FOS_ALIGN_AUTO, FOS_ALIGN_START, FOS_ALIGN_CENTER, FOS_ALIGN_END, FOS_ALIGN_STRETCH };

/* What an element's classes say about its own box. Not inherited. Sides are
 * top, right, bottom, left; corners top-left, top-right, bottom-right,
 * bottom-left. */
typedef struct {
    uint8_t display; /* FOS_DISPLAY_* */
    bool col, wrap, absolute;
    uint8_t items, self, justify; /* FOS_ALIGN_*, and tailwind.nim Justify */
    float grow, shrink;
    fos_len_t basis, w, h, min_w, min_h, max_w, max_h;
    float pad[4];
    fos_len_t margin[4], inset[4];
    float gap_x, gap_y;
    fos_rgba_t bg;
    intptr_t gradient; /* 0 none, else 1..8: t, tr, r, br, b, bl, l, tl */
    fos_rgba_t grad_from, grad_via, grad_to;
    bool has_via, has_to;
    float border[4];
    fos_rgba_t border_color;
    float radius[4];
    float opacity;
    intptr_t cols, span;
    float aspect;
    uint8_t fit, overflow_x, overflow_y; /* tailwind.nim Fit, Overflow */
    uint8_t cursor;                      /* cursor_shape.nim cursorCode, or CursorEdges */
    float cursor_band;
} fos_box_t;

/* Motion (docs/jsx-ui.md "Motion"): a transform about its center, which of
 * its values ease into a new one and how, and what it does by itself. Apart
 * from the box, which every node of a UI keeps: few elements have any. */
typedef struct {
    fos_len_t translate[2];   /* x, y: px, or % of its own size */
    float scale[2];           /* x, y: 1 none */
    float rotate;             /* degrees, clockwise */
    uint8_t transition;       /* FOS_TRANSITION_* bits */
    uint8_t ease;             /* FOS_EASE_* */
    uint8_t animate;          /* FOS_ANIMATE_* */
    uint8_t any;              /* a transform, transition or animate class set something */
    uint16_t duration, delay; /* ms */
    uint8_t origin[2];        /* where the transform turns and scales about: x, y, % of its size */
} fos_moves_t;
enum { FOS_TRANSITION_OPACITY = 1, FOS_TRANSITION_TRANSFORM = 2, FOS_TRANSITION_COLORS = 4 };
enum { FOS_EASE_DEFAULT, FOS_EASE_LINEAR, FOS_EASE_IN, FOS_EASE_OUT, FOS_EASE_IN_OUT };
enum { FOS_ANIMATE_NONE, FOS_ANIMATE_SPIN, FOS_ANIMATE_PING, FOS_ANIMATE_PULSE, FOS_ANIMATE_BOUNCE };

/* The text style. Inherited: a child starts from its parent's. */
typedef struct {
    fos_rgba_t color;
    float size, line_height;
    float leading; /* < 0 unset */
    bool leading_px;
    intptr_t weight;
    bool italic, underline, strike, nowrap;
    uint8_t align, text_case; /* pixie's HorizontalAlignment, TextCase */
    intptr_t family, lines;
    float stroke;
    fos_rgba_t stroke_color;
} fos_text_t;

void fos_style_init_box(fos_box_t *box);
void fos_style_init_text(fos_text_t *text);
void fos_style_init_moves(fos_moves_t *moves);
/* The `len` bytes at `classes` applied left to right, so a later class wins.
 * `width` x `height` is the image's size (vw, vh, screen, the breakpoints);
 * `states` the UiStates the element is in, a bit each. */
void fos_style_apply(fos_box_t *box, fos_text_t *text, fos_moves_t *moves, const char *classes, size_t len,
                     float width, float height, uint8_t states);

/* What a class string asks of the pointer. */
enum {
    FOS_CLASS_POINTER = 1, /* hover:, active:, focus: or group anywhere: the pointer or a focus changes it */
    FOS_CLASS_HOVER = 2,   /* hover: of its own, not group-hover: */
    FOS_CLASS_ACTIVE = 4,
    FOS_CLASS_GROUP = 8, /* the class `group` */
};
uint8_t fos_style_flags(const char *classes, size_t len);

/* A plain decimal number, all of s .. end: "4", "0.5", "-2". No exponents. */
bool fos_style_number(const char *s, const char *end, float *value);
