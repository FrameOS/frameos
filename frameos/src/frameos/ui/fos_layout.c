/* Where the boxes of a UI go: fos_layout.h. */
#include "fos_layout.h"

#include <math.h>

/* A size is the same float on every host: no multiply and add fused into one
 * rounding (GCC does by default where the chip can: an ESP32-S3, a 64-bit
 * Pi), so a board lays out what the host's tests and the browser's preview
 * lay out. */
#if defined(__clang__)
#pragma STDC FP_CONTRACT OFF
#elif defined(__GNUC__)
#pragma GCC optimize("fp-contract=off")
#endif

typedef fos_ui_node_t N;
typedef fos_box_t B;
typedef fos_len_t L;
typedef fos_layout_answer_t A;
typedef fos_layout_int fos_int;
typedef struct {
    float x, y;
} V;

/* What the layout asks of its host (ui/layout.nim, which defines them with
 * its own names for the same types). */
/* A text set in type `width` wide at most: its lines' size. */
void fos_layout_host_text(N *n, float width, float size[2]);
/* A text's narrowest: its longest word, all of it when it does not wrap. */
float fos_layout_host_least_text(N *n);
/* How wide a text's lines are as it was last set; false when it was not. */
bool fos_layout_host_set_width(N *n, float *width);
/* A picture's own size; an <svg>'s width and height, else its viewBox's. */
void fos_layout_host_intrinsic(N *n, float size[2]);
/* The node `n` was built in place of is let go (`was`, a Nim ref). */
void fos_layout_host_let_go(N *n);
/* Whether two boxes lay out alike: the same but for how they are painted (a
 * background, a border's color, corners, opacity, the cursor), which a
 * parent's layout of them never reads. */
bool fos_layout_host_box_same(const B *a, const B *b);

#define UNBOUNDED 1e9f
enum { FIX_W = FOS_LAYOUT_FIX_W, FIX_H = FOS_LAYOUT_FIX_H, FORCE = FOS_LAYOUT_FORCE };
enum { LINE = 16 }; /* in `autos`, above a bit a side: a line starts with this item */
enum { JU_START, JU_CENTER, JU_END, JU_BETWEEN, JU_AROUND, JU_EVENLY }; /* ui/tailwind.nim Justify */
enum { OV_VISIBLE, OV_HIDDEN, OV_SCROLL };                              /* ... Overflow */

/* A layout's number, for what a node was asked in it. A thread's own where
 * the runtime has threads, as the rest of a layout's state is. */
#if defined(ESP_PLATFORM) || defined(__EMSCRIPTEN__)
static uint32_t layout_pass;
#else
static __thread uint32_t layout_pass;
#endif

#ifdef FOS_LAYOUT_COUNTS
fos_layout_int fos_layouts_made;
#endif

static V answer(N *n, float w, float h, int flags);

/* Nim's min and max of two floats: the first where the second is no number. */
static float maxf(float x, float y)
{
    return y <= x || y != y ? x : y;
}

static float minf(float x, float y)
{
    return x <= y || y != y ? x : y;
}

/* Pixels, a percentage of `base`, or -1 for auto (and for a percentage of a
 * size that is not known, which CSS also treats as auto). */
static float resolve(const L *l, float base)
{
    if (l->kind == FOS_LEN_PX)
        return l->v;
    if (l->kind == FOS_LEN_PCT && base >= 0)
        return l->v * base / 100;
    return -1;
}

static float pad_x(const B *b)
{
    return b->pad[1] + b->pad[3] + b->border[1] + b->border[3];
}

static float pad_y(const B *b)
{
    return b->pad[0] + b->pad[2] + b->border[0] + b->border[2];
}

static bool in_flow(const N *c)
{
    return !c->box.absolute && c->box.display != FOS_DISPLAY_NONE;
}

/* overflow-hidden, a scroller, or text cut to its lines (truncate,
 * line-clamp-N, which are overflow: hidden in Tailwind too). */
static bool clips(const N *n)
{
    return n->box.overflow_x != OV_VISIBLE || n->box.overflow_y != OV_VISIBLE || n->text.lines > 0;
}

static N **kids(const N *n)
{
    return n->children.p->data; /* only read where children.len > 0 */
}

/* A box's lengths along an axis: w and h, min_w and min_h, max_w and max_h
 * lie one after the other. */
enum { SIZE, LEAST = 2, MOST = 4 };
_Static_assert(offsetof(B, max_h) - offsetof(B, w) == 5 * sizeof(L), "fos_box_t: w .. max_h apart");
static const L *len_of(const B *b, int which, bool across)
{
    return (const L *)((const char *)b + offsetof(B, w)) + which + (across ? 0 : 1);
}

static bool stretches(const B *parent, const N *c, int cs, int ce)
{
    const int align = c->box.self != FOS_ALIGN_AUTO ? c->box.self : parent->items;
    return align == FOS_ALIGN_STRETCH && c->fixed_cross < 0 && !(c->autos & (1 << cs | 1 << ce));
}

/* CSS's min-content width: the narrowest `n` is with nothing sticking out of
 * it, text at its longest word. What clips counts for nothing: a `truncate`
 * name in a row item cuts as it did, where a browser would want `min-w-0` on
 * the item. */
static float min_content_w(N *n)
{
    const B *b = &n->box;
    const float own = resolve(&b->w, -1);
    if (own >= 0)
        return own;
    if (clips(n) || n->kind > FOS_UK_TEXT)
        return 0;
    float result = 0;
    if (n->kind == FOS_UK_TEXT) {
        result = fos_layout_host_least_text(n);
    } else {
        const bool row = b->display == FOS_DISPLAY_FLEX && !b->col;
        fos_int count = 0;
        for (fos_int i = 0; i < n->children.len; i++) {
            N *c = kids(n)[i];
            if (!in_flow(c))
                continue;
            float w = min_content_w(c);
            w += maxf(resolve(&c->box.margin[1], -1), 0);
            w += maxf(resolve(&c->box.margin[3], -1), 0);
            result = row ? result + w : maxf(result, w);
            count++;
        }
        if (row && count > 1)
            result += b->gap_x * (float)(count - 1);
    }
    return result + pad_x(b);
}

/* An item's main size within its max-* and, above all, its least (CSS: the
 * min wins). */
static float fit(const N *c, float v, bool row, float main_avail)
{
    const float most = resolve(len_of(&c->box, MOST, row), main_avail);
    return maxf(most >= 0 ? minf(v, most) : v, c->least);
}

/* A <Scene> or <yield /> that says no size (it grows, layout.nim). */
static bool fills(const N *c)
{
    return c->kind == FOS_UK_IMAGE && c->holds && c->box.grow > 0 && c->fixed_main < 0 && c->box.aspect <= 0;
}

/* The item after the line that starts at `s`. */
static fos_int line_end(const N *n, fos_int s)
{
    fos_int e = s + 1;
    while (e < n->children.len && !(in_flow(kids(n)[e]) && (kids(n)[e]->autos & LINE)))
        e++;
    return e;
}

/* A block (a column that stretches its children), a flex container or a
 * grid: equal columns are a wrapping row whose items are as wide as the
 * columns they span, each row as tall as its tallest item. Places the in-flow
 * children and returns the size of what they take. */
static V layout_flex(N *n, float inner_w, float inner_h, bool def_w, bool def_h)
{
    const B *b = &n->box;
    const fos_int len = n->children.len;
    const bool grid = b->display == FOS_DISPLAY_GRID;
    const fos_int cols = b->cols > 1 ? b->cols : 1;
    float col_w = (inner_w - b->gap_x * (float)(cols - 1)) / (float)cols;
    if (grid && !def_w) {
        /* A grid sized to what it holds: columns as wide as its widest item. */
        float widest = 0;
        for (fos_int i = 0; i < len; i++) {
            N *c = kids(n)[i];
            if (in_flow(c) && c->box.span <= 1) {
                const float own = resolve(&c->box.w, -1);
                widest = maxf(widest, own >= 0 ? own : answer(c, maxf(col_w, 0), UNBOUNDED, 0).x);
            }
        }
        col_w = minf(col_w, widest);
    }
    const bool row = grid || (b->display == FOS_DISPLAY_FLEX && !b->col);
    /* A block stacks its children at their own heights: nothing grows or
     * shrinks, and a child's height is only definite when it is set. But a
     * <Scene> has no height of its own: it takes what a set height leaves. */
    const bool flexing = b->display != FOS_DISPLAY_BLOCK;
    const float gap_main = row ? b->gap_x : b->gap_y;
    const float gap_cross = row ? b->gap_y : b->gap_x;
    const float main_avail = row ? inner_w : inner_h;
    const bool main_def = row ? def_w : def_h;
    const float cross_avail = row ? inner_h : inner_w;
    const bool cross_def = row ? def_h : def_w;
    /* The sides along each axis: main start and end, cross start and end. */
    const int ms = row ? 3 : 0, me = row ? 1 : 2, cs = row ? 0 : 3, ce = row ? 2 : 1;
    float used = 0;
    fos_int first = -1, column = -1, lines = 0;
    /* Each item's margins and base size, and where the lines break. */
    for (fos_int i = 0; i < len; i++) {
        N *c = kids(n)[i];
        if (!in_flow(c))
            continue;
        const B *cb = &c->box;
        c->autos = 0;
        for (int side = 0; side < 4; side++) {
            /* Percentages of the width on every side, as in CSS. */
            c->margins[side] = 0;
            if (cb->margin[side].kind == FOS_LEN_AUTO)
                c->autos |= 1 << side;
            else
                c->margins[side] = resolve(&cb->margin[side], inner_w);
        }
        const float cross_margin = c->margins[cs] + c->margins[ce];
        c->fixed_main = resolve(len_of(cb, SIZE, row), main_def ? main_avail : -1);
        c->fixed_cross = resolve(len_of(cb, SIZE, !row), cross_def || !row ? cross_avail : -1);
        if (c->fixed_main >= 0) {
            const float most = resolve(len_of(cb, MOST, row), main_avail);
            if (most >= 0)
                c->fixed_main = minf(c->fixed_main, most);
            const float least = resolve(len_of(cb, LEAST, row), main_avail);
            if (least >= 0)
                c->fixed_main = maxf(c->fixed_main, least);
        }
        const fos_int span = cb->span < 1 ? 1 : cb->span > cols ? cols : cb->span;
        if (grid)
            c->fixed_main = maxf(col_w * (float)span + b->gap_x * (float)(span - 1), 0);
        float basis = grid ? -1 : resolve(&cb->basis, main_def ? main_avail : -1);
        if (basis < 0)
            basis = c->fixed_main;
        bool measured = false;
        if (row) {
            if (basis < 0) {
                const bool fix_c = c->fixed_cross >= 0;
                basis = answer(c, maxf(main_avail - c->margins[ms] - c->margins[me], 0),
                               fix_c ? c->fixed_cross : cross_avail - cross_margin, fix_c ? FIX_H : 0)
                            .x;
            }
        } else {
            /* A column needs an item's width before its height: stretched to
             * the column's when it has one, else its own until the widest is
             * known. */
            c->cross = c->fixed_cross >= 0                      ? c->fixed_cross
                       : cross_def && stretches(b, c, cs, ce) ? maxf(cross_avail - cross_margin, 0)
                                                              : answer(c, maxf(cross_avail - cross_margin, 0), UNBOUNDED, 0).x;
            if (basis < 0) {
                basis = answer(c, c->cross, UNBOUNDED, FIX_W).y;
                measured = true;
            }
        }
        c->main = basis;
        /* The least it may be: its `min-*`, else CSS's automatic minimum,
         * what it holds (the longest word in a row) unless it clips. A
         * picture scales, and a box holding a <Scene> takes the room it
         * gets, so they have none; one with a set size keeps it unless a
         * `min-*` says how far it may shrink (frozen below). */
        const L *least = len_of(cb, LEAST, row);
        c->least = maxf(resolve(least, main_avail), 0);
        if (flexing && least->kind == FOS_LEN_AUTO && c->fixed_main < 0 && c->kind < FOS_UK_IMAGE && !c->holds &&
            (!clips(c) || (!row && (c->field == 1 || c->field == 3 || c->field == 4)))) {
            c->least = row ? minf(min_content_w(c), main_avail) : measured ? basis : answer(c, c->cross, UNBOUNDED, FIX_W).y;
            const float most = resolve(len_of(cb, MOST, row), main_avail);
            if (most >= 0)
                c->least = minf(c->least, most);
        }
        const float size = basis + c->margins[ms] + c->margins[me];
        /* A grid row ends after its columns; a wrapping line where room
         * ends. (Compared as doubles, as the hundredth is one.) */
        const float reach = used + gap_main + size;
        const bool breaks = grid ? column + span > cols : b->wrap && (double)main_avail + 0.01 < (double)reach;
        if (first < 0 || breaks) {
            if (first < 0)
                first = i;
            c->autos |= LINE;
            lines++;
            used = size;
            column = span;
        } else {
            used += gap_main + size;
            column += span;
        }
    }
    if (first < 0)
        return (V){0, 0};
    for (fos_int s = first, e; s < len; s = e) {
        /* CSS's flexible lengths: each item from its base size, the free
         * space shared by grow (or shrink, by its size), and an item that
         * would go past its least or most frozen there and the rest shared
         * again. */
        e = line_end(n, s);
        float sum = 0;
        fos_int count = 0;
        bool filled = false; /* a block with a <Scene> that takes what the others leave */
        for (fos_int i = s; i < e && !flexing && main_def; i++)
            filled = filled || (in_flow(kids(n)[i]) && fills(kids(n)[i]));
        for (fos_int i = s; i < e; i++) {
            N *c = kids(n)[i];
            if (in_flow(c)) {
                c->base = c->main;
                c->main = fit(c, c->main, row, main_avail);
                /* The others leave what they are placed at below, their own
                 * height, whatever a flex-1 or a min-h says. */
                if (filled && c->fixed_main < 0 && !fills(c))
                    c->main = answer(c, c->cross, c->main, FIX_W).y;
                sum += c->main + c->margins[ms] + c->margins[me];
                count++;
            }
        }
        const float gaps = gap_main * (float)(count - 1);
        const float room = main_def ? main_avail : minf(main_avail, sum + gaps);
        const bool growing = sum + gaps < room;
        for (fos_int i = s; i < e; i++) {
            N *c = kids(n)[i];
            c->frozen = !(flexing || (main_def && growing && fills(c))) || (growing ? c->box.grow <= 0 || c->base > c->main
                                             : c->box.shrink <= 0 || c->base < c->main ||
                                                   (c->fixed_main >= 0 && len_of(&c->box, LEAST, row)->kind == FOS_LEN_AUTO));
        }
        for (fos_int pass = 0; pass <= count; pass++) {
            float free = room - gaps;
            float factors = 0, violation = 0;
            for (fos_int i = s; i < e; i++) {
                const N *c = kids(n)[i];
                if (in_flow(c)) {
                    free -= c->margins[ms] + c->margins[me] + (c->frozen ? c->main : c->base);
                    if (!c->frozen)
                        factors += growing ? c->box.grow : c->box.shrink * c->base;
                }
            }
            if (factors <= 0)
                break;
            for (fos_int i = s; i < e; i++) {
                N *c = kids(n)[i];
                if (in_flow(c) && !c->frozen) {
                    c->main = c->base + free * (growing ? c->box.grow : c->box.shrink * c->base) / factors;
                    violation += fit(c, c->main, row, main_avail) - c->main;
                }
            }
            const bool done = (double)fabsf(violation) < 0.01;
            for (fos_int i = s; i < e; i++) {
                N *c = kids(n)[i];
                if (in_flow(c) && !c->frozen) {
                    const float f = fit(c, c->main, row, main_avail);
                    if (done || (f != c->main && (violation > 0) == (f > c->main))) {
                        c->main = f;
                        c->frozen = true;
                    }
                }
            }
            if (done)
                break;
        }
        float tallest = 0;
        for (fos_int i = s; i < e; i++) {
            N *c = kids(n)[i];
            if (!in_flow(c))
                continue;
            if (!c->frozen)
                c->main = fit(c, c->main, row, main_avail);
            const float cross_margin = c->margins[cs] + c->margins[ce];
            if (row)
                c->cross = c->fixed_cross >= 0 ? c->fixed_cross
                                               : answer(c, c->main, maxf(cross_avail - cross_margin, 0), FIX_W).y;
            tallest = maxf(tallest, c->cross + cross_margin);
        }
        /* The line's cross size: the container's when it has one and this is
         * its only line, else its tallest item's. Kept on the line's first
         * item, whose base size has done its work. */
        kids(n)[s]->base = lines == 1 && cross_def ? cross_avail : tallest;
    }
    if (lines > 1 && cross_def) {
        /* Wrapped lines and grid rows share out a set height (align-content's
         * default, stretch). */
        float taken = gap_cross * (float)(lines - 1);
        for (fos_int s = first; s < len; s = line_end(n, s))
            taken += kids(n)[s]->base;
        if (cross_avail > taken)
            for (fos_int s = first; s < len; s = line_end(n, s))
                kids(n)[s]->base += (cross_avail - taken) / (float)lines;
    }
    /* Place the items, from the content box's corner. */
    const float origin_x = b->border[3] + b->pad[3];
    const float origin_y = b->border[0] + b->pad[0];
    float cross_pos = 0, main_used = 0;
    for (fos_int s = first, e; s < len; s = e) {
        e = line_end(n, s);
        const float line_cross = kids(n)[s]->base;
        fos_int count = 0, auto_count = 0;
        used = 0;
        for (fos_int i = s; i < e; i++) {
            const N *c = kids(n)[i];
            if (in_flow(c)) {
                used += c->main + c->margins[ms] + c->margins[me];
                count++;
                auto_count += (c->autos >> ms & 1) + (c->autos >> me & 1);
            }
        }
        used += gap_main * (float)(count - 1);
        main_used = maxf(main_used, used);
        float leftover = main_def ? main_avail - used : 0;
        float pos = 0, between = gap_main, auto_share = 0;
        if (auto_count > 0) {
            auto_share = maxf(leftover, 0) / (float)auto_count;
            leftover = 0;
        }
        const float items = (float)count;
        const int justify = b->justify;
        if (justify == JU_CENTER) {
            pos = leftover / 2;
        } else if (justify == JU_END) {
            pos = leftover;
        } else if (leftover > 0) {
            if (justify == JU_BETWEEN) {
                if (count > 1)
                    between += leftover / (items - 1);
            } else if (justify == JU_AROUND) {
                between += leftover / items;
                pos = leftover / items / 2;
            } else if (justify == JU_EVENLY) {
                between += leftover / (items + 1);
                pos = leftover / (items + 1);
            }
        }
        for (fos_int i = s; i < e; i++) {
            N *c = kids(n)[i];
            if (!in_flow(c))
                continue;
            const float cross_margin = c->margins[cs] + c->margins[ce];
            if (stretches(b, c, cs, ce))
                c->cross = maxf(line_cross - cross_margin, 0);
            const V size = row ? answer(c, c->main, c->cross, FIX_W | FIX_H)
                               : answer(c, c->cross, c->main,
                                        flexing || c->fixed_main >= 0 || (main_def && c->main > 0 && fills(c)) ? FIX_W | FIX_H : FIX_W);
            c->size[0] = size.x;
            c->size[1] = size.y;
            const bool auto_start = c->autos >> cs & 1, auto_end = c->autos >> ce & 1;
            const int align = c->box.self != FOS_ALIGN_AUTO ? c->box.self : b->items;
            pos += c->margins[ms] + (c->autos >> ms & 1 ? auto_share : 0);
            const float left = line_cross - (row ? size.y : size.x) - cross_margin;
            const float offset = auto_start && auto_end                                ? left / 2
                                 : auto_start                                          ? left
                                 : auto_end                                            ? 0
                                 : align == FOS_ALIGN_CENTER                           ? left / 2
                                 : align == FOS_ALIGN_END                              ? left
                                                                                       : 0;
            const float cross_at = cross_pos + c->margins[cs] + offset;
            c->x = origin_x + (row ? pos : cross_at);
            c->y = origin_y + (row ? cross_at : pos);
            pos += (row ? size.x : size.y) + c->margins[me] + (c->autos >> me & 1 ? auto_share : 0) + between;
        }
        cross_pos += line_cross + gap_cross;
    }
    const float main_size = main_def ? main_avail : main_used;
    const float cross_size = cross_pos - gap_cross;
    return row ? (V){main_size, cross_size} : (V){cross_size, main_size};
}

/* Set or auto by its kind, not its sign: `left-[-40px]` (a window hanging off
 * the desktop) and `-top-1` (a badge over a corner) are offsets too. */
static bool given(const L *l, float base)
{
    return l->kind == FOS_LEN_PX || (l->kind == FOS_LEN_PCT && base >= 0);
}

/* `absolute` children, against the padding box. */
static void layout_absolute(N *n, V size)
{
    const B *b = &n->box;
    const float pw = size.x - b->border[1] - b->border[3];
    const float ph = size.y - b->border[0] - b->border[2];
    for (fos_int i = 0; i < n->children.len; i++) {
        N *c = kids(n)[i];
        if (!c->box.absolute || c->box.display == FOS_DISPLAY_NONE)
            continue;
        const L *inset = c->box.inset;
        const float left = resolve(&inset[3], pw), right = resolve(&inset[1], pw);
        const float top = resolve(&inset[0], ph), bottom = resolve(&inset[2], ph);
        const bool has_left = given(&inset[3], pw), has_right = given(&inset[1], pw);
        const bool has_top = given(&inset[0], ph), has_bottom = given(&inset[2], ph);
        float w = resolve(&c->box.w, pw);
        float h = resolve(&c->box.h, ph);
        if (w < 0 && has_left && has_right)
            w = maxf(pw - left - right, 0);
        if (h < 0 && has_top && has_bottom)
            h = maxf(ph - top - bottom, 0);
        const V s = answer(c, w >= 0 ? w : maxf(pw, 0), h >= 0 ? h : UNBOUNDED, (w >= 0 ? FIX_W : 0) | (h >= 0 ? FIX_H : 0));
        c->size[0] = s.x;
        c->size[1] = s.y;
        c->x = b->border[3] + (has_left ? left : has_right ? pw - right - s.x : b->pad[3]);
        c->y = b->border[0] + (has_top ? top : has_bottom ? ph - bottom - s.y : b->pad[0]);
    }
}

/* An answer's stamp: its fixed sides in the two low bits, then whether it was
 * worked out in the pass it is stamped with (MADE; not: asked again in it and
 * answered as kept), and the pass above. */
#define MADE 4u
#define PASS_SHIFT 3

/* An answer's fixed sides; -1 for none kept. */
static int fix_of(const A *a)
{
    return a->stamp == 0 ? -1 : (int)(a->stamp & 3);
}

/* Asked again in `pass` and answered as kept: no longer worked out in the
 * pass it is stamped with. */
static void stamp(A *a, uint32_t pass)
{
    a->stamp = pass << PASS_SHIFT | (a->stamp & 3);
}

static uint32_t pass_of(const A *a)
{
    return a->stamp >> PASS_SHIFT;
}

/* Where the answer to that question is among those `n` keeps, or -1. */
static int kept(const N *n, int key, float w, float h)
{
    for (int i = 0; i < FOS_LAYOUT_KEPT; i++) {
        const A *a = &n->answers[i];
        if (a->stamp != 0 && (int)(a->stamp & 3) == key && a->w == w && a->h == h)
            return i;
    }
    return -1;
}

/* One more question asked of `n` in this layout pass: -1 once it is more
 * than the answers it keeps, when no boundary can tell what it was asked. */
static void note_ask(N *n)
{
    if (n->ask_gen != layout_pass) {
        n->ask_gen = layout_pass;
        n->ask_n = 0;
    }
    if (n->ask_n >= 0)
        n->ask_n = n->ask_n >= FOS_LAYOUT_KEPT ? -1 : n->ask_n + 1;
}

/* The relayout boundary. `n` was built in place of `was` from what `was` was
 * built from but its children. Each child that is not the same node as
 * before stands where it stood when its box lays out as the old one's did
 * and it answers every question the old one was asked in the pass that
 * placed them (`was->last_gen`) as it did: then every answer `was` worked
 * out in that pass is the answer of `n` too, its children placed as they
 * were, and nothing above or beside a changed child is laid out again (a key
 * pressed in a keypad lays out the key, not its row, its column and the
 * page). Otherwise `n` keeps no answer and is laid out. */
static void takes_last_answers(N *n, const N *was)
{
    const uint32_t pass = was->last_gen;
    const fos_int len = n->children.len;
    const bool row = n->box.display == FOS_DISPLAY_GRID || (n->box.display == FOS_DISPLAY_FLEX && !n->box.col);
    if (n->kind != FOS_UK_BOX || len != was->children.len || n->holds || pass == 0)
        return;
    for (fos_int i = 0; i < len; i++) {
        N *c = kids(n)[i];
        const N *o = kids(was)[i];
        if (c == o)
            continue;
        if (c->kind != o->kind || c->key != o->key || o->ask_n <= 0 || o->ask_gen != pass || c->holds ||
            !fos_layout_host_box_same(&c->box, &o->box))
            return;
        /* The narrowest it gets is no answer, and a row shrinks it that far:
         * what it holds may say another (a box in it that clips now, or no
         * longer; a text of the same width with a longer word). */
        if (row && min_content_w(c) != min_content_w((N *)o))
            return;
        /* Asked in the order the old one worked them out, oldest first: the
         * last is the one it was placed for, and a focused field notes where
         * its caret is as it is laid out. */
        for (int k = FOS_LAYOUT_KEPT - 1; k >= 0; k--) {
            const A a = o->answers[k];
            if (pass_of(&a) == pass) {
                const V size = answer(c, a.w, a.h, (int)(a.stamp & 3));
                if (size.x != a.size[0] || size.y != a.size[1])
                    return;
            }
        }
    }
    for (fos_int i = 0; i < len; i++) {
        N *c = kids(n)[i];
        const N *o = kids(was)[i];
        if (c != o) {
            c->x = o->x;
            c->y = o->y;
            c->size[0] = o->size[0];
            c->size[1] = o->size[1];
            c->asked = o->asked; /* placed for that before it is drawn (fos_layout_placed) */
        } else if (c->ask_gen == pass) {
            /* Kept: what it was asked in that pass it would be asked in this one. */
            for (int k = 0; k < FOS_LAYOUT_KEPT; k++)
                if (pass_of(&c->answers[k]) == pass)
                    stamp(&c->answers[k], layout_pass);
            c->ask_gen = layout_pass;
        }
    }
    /* The answers worked out in that pass, now this one's: its children are
     * checked for them. One it only kept in that pass (asked again, the
     * answer of an earlier pass) asked its children nothing in it, so nothing
     * above checked them for it: a box measured before its row lost what it
     * held, placed again since, kept the width it measured then. */
    int count = 0;
    for (int k = 0; k < FOS_LAYOUT_KEPT; k++)
        if (pass_of(&was->answers[k]) == pass && was->answers[k].stamp & MADE) {
            n->answers[k] = was->answers[k];
            stamp(&n->answers[k], layout_pass);
            n->answers[k].stamp |= MADE;
            count++;
        }
    n->ask_gen = layout_pass;
    n->ask_n = was->ask_n < 0 || was->ask_gen != pass ? -1 : count;
    n->last_gen = layout_pass;
    n->max_x = was->max_x;
    n->max_y = was->max_y;
}

/* A layout call's answer, worked out or kept. */
static V answer(N *n, float w, float h, int flags)
{
    const int key = flags & (FIX_W | FIX_H);
    const bool fix_w = flags & FIX_W, fix_h = flags & FIX_H;
    n->asked.fix = key;
    n->asked.w = w;
    n->asked.h = h;
    int at = kept(n, key, w, h);
    if (n->was && (flags & FORCE || at < 0)) {
        takes_last_answers(n, n->was);
        fos_layout_host_let_go(n);
        at = kept(n, key, w, h);
    }
    if (!(flags & FORCE) && at >= 0) {
        /* Its children are placed for the first; for the others, before it
         * is drawn (fos_layout_placed). */
        A *a = &n->answers[at];
        if (pass_of(a) != layout_pass) {
            stamp(a, layout_pass);
            note_ask(n);
        }
        return (V){a->size[0], a->size[1]};
    }
#ifdef FOS_LAYOUT_COUNTS
    fos_layouts_made++;
#endif
    const B *b = &n->box;
    const float px = pad_x(b), py = pad_y(b);
    V content = {0, 0};
    float asked[2];
    if (n->kind == FOS_UK_TEXT) {
        fos_layout_host_text(n, maxf(w - px, 0), asked);
        content = (V){asked[0], asked[1]};
    } else if (n->kind != FOS_UK_BOX) {
        fos_layout_host_intrinsic(n, asked);
        const V own = {asked[0], asked[1]};
        const float aspect = b->aspect > 0 ? b->aspect : own.y > 0 ? own.x / own.y : 1;
        if (fix_w && !fix_h) {
            content = (V){w - px, (w - px) / aspect};
        } else if (fix_h && !fix_w) {
            content = (V){(h - py) * aspect, h - py};
        } else if (!fix_w) {
            const float width = minf(own.x, maxf(w - px, 0));
            content = (V){width, width / aspect};
        }
    } else {
        /* A box that scrolls lays its children out at their own heights,
         * however tall (nothing shrinks to fit it), and is no taller than it
         * may be. */
        const bool clips_y = b->overflow_y == OV_SCROLL;
        const float inner_w = maxf(w - px, 0);
        const float inner_h = h >= UNBOUNDED || clips_y ? UNBOUNDED : maxf(h - py, 0);
        content = layout_flex(n, inner_w, inner_h, fix_w, fix_h && !clips_y);
        if (clips_y && !fix_h && h < UNBOUNDED)
            content.y = minf(content.y, maxf(h - py, 0));
    }
    V result;
    result.x = fix_w ? w : minf(content.x + px, maxf(w, 0));
    result.y = fix_h ? h : content.y + py;
    if (n->kind == FOS_UK_BOX) {
        if (b->aspect > 0 && fix_w != fix_h) {
            if (fix_w)
                result.y = result.x / b->aspect;
            else
                result.x = result.y * b->aspect;
        }
        layout_absolute(n, result);
        if (b->overflow_x != OV_VISIBLE || b->overflow_y != OV_VISIBLE) {
            /* How much of what it holds is out of sight, its padding included. */
            float right = 0, bottom = 0;
            for (fos_int i = 0; i < n->children.len; i++) {
                N *c = kids(n)[i];
                if (c->box.display == FOS_DISPLAY_NONE)
                    continue;
                right = maxf(right, c->x + c->size[0]);
                bottom = maxf(bottom, c->y + c->size[1]);
                float reach;
                /* Lines that do not wrap reach past the box they were set in
                 * (a field's code): as wide as the longest. */
                if (c->kind == FOS_UK_TEXT && c->text.nowrap && fos_layout_host_set_width(c, &reach))
                    right = maxf(right, c->x + pad_x(&c->box) + reach);
            }
            n->max_x = maxf(right + b->pad[1] + b->border[1] - result.x, 0);
            n->max_y = maxf(bottom + b->pad[2] + b->border[2] - result.y, 0);
        }
    }
    /* Kept, the first, and stamped with this pass: the answers stamped with
     * it are what it was asked in it, for the relayout boundary of the next
     * (takes_last_answers). It replaces the answer to the same question, else
     * the oldest asked in an earlier pass, else the last (this pass asked
     * more than it keeps: note_ask has said so). */
    A a = {w, h, {result.x, result.y}, layout_pass << PASS_SHIFT | (uint32_t)key};
    at = kept(n, key, w, h);
    if (at < 0 || pass_of(&n->answers[at]) != layout_pass)
        note_ask(n);
    if (a.stamp == 0) /* before any pass, no side fixed: it reads as no answer, and is the answer to none */
        at = -1;
    else
        a.stamp |= MADE;
    if (at < 0) {
        at = FOS_LAYOUT_KEPT - 1;
        for (int i = FOS_LAYOUT_KEPT - 1; i >= 0; i--)
            if (pass_of(&n->answers[i]) != layout_pass) {
                at = i;
                break;
            }
    }
    for (; at > 0; at--)
        n->answers[at] = n->answers[at - 1];
    n->answers[0] = a;
    n->last_gen = layout_pass;
    return result;
}

void fos_layout_begin(void)
{
    layout_pass++;
}

void fos_layout(N *n, float w, float h, int flags, float size[2])
{
    const V s = answer(n, w, h, flags);
    size[0] = s.x;
    size[1] = s.y;
}

void fos_layout_placed(N *n)
{
    const A *a = &n->answers[0];
    if (n->kind == FOS_UK_BOX && !(n->asked.fix == fix_of(a) && n->asked.w == a->w && n->asked.h == a->h))
        answer(n, n->asked.w, n->asked.h, (n->asked.fix & 3) | FORCE);
}
