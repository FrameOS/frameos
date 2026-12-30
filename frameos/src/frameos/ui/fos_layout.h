/*
 * Where the boxes of a UI go (docs/jsx-ui.md "Layout"): a block, a flex
 * container, a grid of equal columns and `absolute` children, each element a
 * border box sized by its classes (fos_style.h) and by what it holds. One
 * file for the Pi, the ESP32 and the browser preview; ui/layout.nim is its
 * Nim side: the tree built from an app's JSX, text set in type, and the
 * display list written from the boxes this leaves on the nodes.
 *
 * The arithmetic runs over the nodes where they lie (ui/layout.nim UiNodeObj,
 * whose head is fos_ui_node_t field for field: the Nim asserts so). No
 * allocation and no string: a text's size, a picture's own size and the node
 * a new one was built in place of are asked of the host (fos_layout.c).
 */
#pragma once

#include <stdbool.h>
#include <stddef.h>
#include <stdint.h>

#include "fos_style.h"

typedef intptr_t fos_layout_int; /* Nim's `int` */

/* ui/layout.nim UiKind. */
enum { FOS_UK_BOX, FOS_UK_TEXT, FOS_UK_IMAGE, FOS_UK_SVG };

/* The answers a node keeps (ui/layout.nim KeptAnswers). */
#define FOS_LAYOUT_KEPT 5

/* A layout call's question (the room, and its fixed sides in the two low bits
 * of `stamp`), its answer, and the last layout pass that asked it (`stamp`
 * above them, over a bit that says it was worked out in that pass). A stamp
 * of 0 is none. */
typedef struct {
    float w, h;
    float size[2];
    uint32_t stamp;
} fos_layout_answer_t;

typedef struct fos_ui_node fos_ui_node_t;

/* A Nim seq[UiNode] where it lies in a node. */
typedef struct {
    fos_layout_int len;
    struct {
        fos_layout_int cap;
        fos_ui_node_t *data[];
    } *p;
} fos_ui_nodes_t;

/* The head of ui/layout.nim's UiNodeObj: what a layout reads of a node and
 * what it leaves there. */
struct fos_ui_node {
    uint8_t kind;  /* FOS_UK_* */
    uint8_t field; /* 1 an <input>, 2 a <textarea>, 3 a number input, 4 a <select>; 0 none */
    bool holds;    /* it is or holds a <Scene> / <yield />: it takes the room it gets */
    int8_t ask_n;  /* the questions asked of it in pass `ask_gen`; -1: more than it keeps */
    /* An item while its container lays it out: its `auto` margins (a bit a
     * side), whether a line starts with it, and whether its main size is
     * settled while the free space is shared out. */
    uint8_t autos;
    bool frozen;
    fos_box_t box;
    fos_text_t text;
    fos_ui_nodes_t children;
    fos_ui_node_t *was; /* the node of the last layout it was built in place of, until its first call */
    fos_layout_int key;
    float x, y; /* its border box, from its parent's */
    float size[2];
    fos_layout_answer_t answers[FOS_LAYOUT_KEPT]; /* the last worked out first: its children are placed for it */
    struct {
        int8_t fix;
        float w, h;
    } asked; /* the call it was asked for last, which they are placed for before it is drawn */
    uint32_t ask_gen, last_gen; /* the pass `ask_n` counts in, and the one answers[0] was worked out in */
    float margins[4];
    float fixed_main, fixed_cross, main, cross;
    float base, least; /* its flex base size (then its line's cross size, on the line's first), and its least */
    float max_x, max_y; /* a box that clips: how much of what it holds is out of sight */
};

enum { FOS_LAYOUT_FIX_W = 1, FOS_LAYOUT_FIX_H = 2, FOS_LAYOUT_FORCE = 4 };

/* A new layout pass: the answers a node keeps are told from this pass's. */
void fos_layout_begin(void);
/* `n`'s border-box size into `size`: `w` x `h` where FOS_LAYOUT_FIX_W / _H
 * say so, else the room it may take at most, sized to what it holds. Its
 * children are laid out and placed on the way. An answer it kept is given
 * again unless FOS_LAYOUT_FORCE. */
void fos_layout(fos_ui_node_t *n, float w, float h, int flags, float size[2]);
/* The children of `n` placed for the call it was asked for last: a call
 * answered by an answer it kept, but the first, left them where the first put
 * them. */
void fos_layout_placed(fos_ui_node_t *n);

#ifdef FOS_LAYOUT_COUNTS
extern fos_layout_int fos_layouts_made; /* the calls no kept answer answered (the tests) */
#endif
