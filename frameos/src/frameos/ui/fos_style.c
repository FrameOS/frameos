/* Class names, read into styles: fos_style.h. */
#include "fos_style.h"

#include <string.h>

/* What only the host knows (tailwind.nim): any CSS color, the number of the
 * font family so named (underscores for its spaces). */
bool fos_style_css_color(const char *s, size_t len, fos_rgba_t *color);
intptr_t fos_style_family(const char *s, size_t len);

typedef struct {
    fos_box_t *box;
    fos_text_t *text;
    fos_moves_t *moves;
    float width, height;
} reader_t;

/* ------------------------------------------------------------------ data */

/* r, g, b of every family's eleven shades. */
#define C(rgb) (rgb) >> 16, (rgb) >> 8 & 255, (rgb) & 255
#define SHADES(a, b, c, d, e, f, g, h, i, j, k) C(a), C(b), C(c), C(d), C(e), C(f), C(g), C(h), C(i), C(j), C(k)
static const uint8_t k_palette[22 * 11 * 3] = {
    SHADES(0xf8fafc, 0xf1f5f9, 0xe2e8f0, 0xcbd5e1, 0x94a3b8, 0x64748b, 0x475569, 0x334155, 0x1e293b, 0x0f172a, 0x020617), /* slate */
    SHADES(0xf9fafb, 0xf3f4f6, 0xe5e7eb, 0xd1d5db, 0x9ca3af, 0x6b7280, 0x4b5563, 0x374151, 0x1f2937, 0x111827, 0x030712), /* gray */
    SHADES(0xfafafa, 0xf4f4f5, 0xe4e4e7, 0xd4d4d8, 0xa1a1aa, 0x71717a, 0x52525b, 0x3f3f46, 0x27272a, 0x18181b, 0x09090b), /* zinc */
    SHADES(0xfafafa, 0xf5f5f5, 0xe5e5e5, 0xd4d4d4, 0xa3a3a3, 0x737373, 0x525252, 0x404040, 0x262626, 0x171717, 0x0a0a0a), /* neutral */
    SHADES(0xfafaf9, 0xf5f5f4, 0xe7e5e4, 0xd6d3d1, 0xa8a29e, 0x78716c, 0x57534e, 0x44403c, 0x292524, 0x1c1917, 0x0c0a09), /* stone */
    SHADES(0xfef2f2, 0xfee2e2, 0xfecaca, 0xfca5a5, 0xf87171, 0xef4444, 0xdc2626, 0xb91c1c, 0x991b1b, 0x7f1d1d, 0x450a0a), /* red */
    SHADES(0xfff7ed, 0xffedd5, 0xfed7aa, 0xfdba74, 0xfb923c, 0xf97316, 0xea580c, 0xc2410c, 0x9a3412, 0x7c2d12, 0x431407), /* orange */
    SHADES(0xfffbeb, 0xfef3c7, 0xfde68a, 0xfcd34d, 0xfbbf24, 0xf59e0b, 0xd97706, 0xb45309, 0x92400e, 0x78350f, 0x451a03), /* amber */
    SHADES(0xfefce8, 0xfef9c3, 0xfef08a, 0xfde047, 0xfacc15, 0xeab308, 0xca8a04, 0xa16207, 0x854d0e, 0x713f12, 0x422006), /* yellow */
    SHADES(0xf7fee7, 0xecfccb, 0xd9f99d, 0xbef264, 0xa3e635, 0x84cc16, 0x65a30d, 0x4d7c0f, 0x3f6212, 0x365314, 0x1a2e05), /* lime */
    SHADES(0xf0fdf4, 0xdcfce7, 0xbbf7d0, 0x86efac, 0x4ade80, 0x22c55e, 0x16a34a, 0x15803d, 0x166534, 0x14532d, 0x052e16), /* green */
    SHADES(0xecfdf5, 0xd1fae5, 0xa7f3d0, 0x6ee7b7, 0x34d399, 0x10b981, 0x059669, 0x047857, 0x065f46, 0x064e3b, 0x022c22), /* emerald */
    SHADES(0xf0fdfa, 0xccfbf1, 0x99f6e4, 0x5eead4, 0x2dd4bf, 0x14b8a6, 0x0d9488, 0x0f766e, 0x115e59, 0x134e4a, 0x042f2e), /* teal */
    SHADES(0xecfeff, 0xcffafe, 0xa5f3fc, 0x67e8f9, 0x22d3ee, 0x06b6d4, 0x0891b2, 0x0e7490, 0x155e75, 0x164e63, 0x083344), /* cyan */
    SHADES(0xf0f9ff, 0xe0f2fe, 0xbae6fd, 0x7dd3fc, 0x38bdf8, 0x0ea5e9, 0x0284c7, 0x0369a1, 0x075985, 0x0c4a6e, 0x082f49), /* sky */
    SHADES(0xeff6ff, 0xdbeafe, 0xbfdbfe, 0x93c5fd, 0x60a5fa, 0x3b82f6, 0x2563eb, 0x1d4ed8, 0x1e40af, 0x1e3a8a, 0x172554), /* blue */
    SHADES(0xeef2ff, 0xe0e7ff, 0xc7d2fe, 0xa5b4fc, 0x818cf8, 0x6366f1, 0x4f46e5, 0x4338ca, 0x3730a3, 0x312e81, 0x1e1b4b), /* indigo */
    SHADES(0xf5f3ff, 0xede9fe, 0xddd6fe, 0xc4b5fd, 0xa78bfa, 0x8b5cf6, 0x7c3aed, 0x6d28d9, 0x5b21b6, 0x4c1d95, 0x2e1065), /* violet */
    SHADES(0xfaf5ff, 0xf3e8ff, 0xe9d5ff, 0xd8b4fe, 0xc084fc, 0xa855f7, 0x9333ea, 0x7e22ce, 0x6b21a8, 0x581c87, 0x3b0764), /* purple */
    SHADES(0xfdf4ff, 0xfae8ff, 0xf5d0fe, 0xf0abfc, 0xe879f9, 0xd946ef, 0xc026d3, 0xa21caf, 0x86198f, 0x701a75, 0x4a044e), /* fuchsia */
    SHADES(0xfdf2f8, 0xfce7f3, 0xfbcfe8, 0xf9a8d4, 0xf472b6, 0xec4899, 0xdb2777, 0xbe185d, 0x9d174d, 0x831843, 0x500724), /* pink */
    SHADES(0xfff1f2, 0xffe4e6, 0xfecdd3, 0xfda4af, 0xfb7185, 0xf43f5e, 0xe11d48, 0xbe123c, 0x9f1239, 0x881337, 0x4c0519), /* rose */
};
static const char k_families[] = "slate gray zinc neutral stone red orange amber yellow lime green emerald teal cyan sky "
                                 "blue indigo violet purple fuchsia pink rose ";
static const char k_shades[] = "50 100 200 300 400 500 600 700 800 900 950 ";

/* text-xs .. text-9xl: the size, and the line height that comes with it. */
static const char k_text_sizes[] = "xs sm base lg xl 2xl 3xl 4xl 5xl 6xl 7xl 8xl 9xl ";
static const uint8_t k_text_px[13][2] = {{12, 16}, {14, 20}, {16, 24}, {18, 28}, {20, 28}, {24, 32}, {30, 36},
                                         {36, 40}, {48, 48}, {60, 60}, {72, 72}, {96, 96}, {128, 128}};

static const char k_sides[] = "x y t r b l s e ";
static const uint8_t k_side_mask[] = {10, 5, 1, 2, 4, 8, 8, 2}; /* bits: top, right, bottom, left */
static const char k_corners[] = "t r b l tl tr br bl ";
static const uint8_t k_corner_mask[] = {3, 6, 12, 9, 1, 2, 4, 8}; /* bits: tl, tr, br, bl */

/* Classes whose value is one of `words`: its byte of `bytes`, the first of
 * them for a value that is none (KEEP: nothing changes). */
#define KEEP "\377"
#define PLACES "start center end stretch baseline auto normal between around evenly "
enum { DISPLAYS, PLACED, JUSTIFIED, WRAPPING, FITS, CURSORS };
static const struct {
    const char *words, *bytes;
} k_choice[] = {
    [DISPLAYS] = {"block flex grid ", "\0\0\1\2"},
    [PLACED] = {PLACES, "\0\1\2\3\4\1\0\0\0\0\0"},
    [JUSTIFIED] = {PLACES, "\0\0\1\2\0\0\0\0\3\4\5"},
    [WRAPPING] = {"nowrap ", "\0\1"},
    [FITS] = {"cover contain fill none scale-down ", "\2\2\1\0\0\1"},
    [CURSORS] = {"auto default pointer text move grab grabbing ew-resize ns-resize nwse-resize nesw-resize col-resize "
                 "row-resize e-resize w-resize n-resize s-resize ne-resize sw-resize nw-resize se-resize none ",
                 KEEP "\1\1\2\3\4\2\2\5\6\7\10\5\6\5\5\6\6\10\10\7\7\11"},
};

/* A class is its head (what stands before its first dash) and a value. A head
 * whose class is one field's is a row and no code:
 *   SET     the byte `arg`, whatever the value
 *   CHOICE  k_choice[arg]
 *   LENGTH  a length, to `arg` fields
 *   ONE     1, or 0 for a value that starts with 0
 * The rest are cases of apply_class. */
enum {
    SET, CHOICE, LENGTH, ONE,
    FLEX, GRID, GAP, SPACE, MIN, MAX, INSET, COL, ROUNDED, BORDER, BG, FROM, VIA, TO, OPACITY, TEXT, FONT, LEADING, LINE,
    NO, TRUNCATE, ASPECT, OVERFLOWS, CURSOR, STROKE, TRANSLATE, SCALE, ROTATE, TRANSITION, MS, EASE, ANIMATE, ORIGIN,
};
enum { VERTICAL = 4, SIGNED = 8 }; /* a LENGTH's, above its count */
#define OF_TEXT 0x8000             /* `at` is in the text style */
#define OF_MOVES 0x4000            /* `at` is in the motion */
#define IN_BOX(field) offsetof(fos_box_t, field)
#define IN_TEXT(field) (offsetof(fos_text_t, field) | OF_TEXT)
#define IN_MOVES(field) (offsetof(fos_moves_t, field) | OF_MOVES)
#define HEADS(H) \
    H("flex", FLEX) \
    H("inline", CHOICE, DISPLAYS, IN_BOX(display)) \
    H("grid", GRID) \
    H("block", SET, FOS_DISPLAY_BLOCK, IN_BOX(display)) \
    H("contents", SET, FOS_DISPLAY_BLOCK, IN_BOX(display)) \
    H("hidden", SET, FOS_DISPLAY_NONE, IN_BOX(display)) \
    H("items", CHOICE, PLACED, IN_BOX(items)) \
    H("self", CHOICE, PLACED, IN_BOX(self)) \
    H("justify", CHOICE, JUSTIFIED, IN_BOX(justify)) \
    H("grow", ONE, 0, IN_BOX(grow)) \
    H("shrink", ONE, 0, IN_BOX(shrink)) \
    H("basis", LENGTH, 1, IN_BOX(basis)) \
    H("absolute", SET, 1, IN_BOX(absolute)) \
    H("fixed", SET, 1, IN_BOX(absolute)) \
    H("relative", SET, 0, IN_BOX(absolute)) \
    H("static", SET, 0, IN_BOX(absolute)) \
    H("gap", GAP) \
    H("space", SPACE) \
    H("w", LENGTH, 1, IN_BOX(w)) \
    H("h", LENGTH, 1 | VERTICAL, IN_BOX(h)) \
    H("size", LENGTH, 2, IN_BOX(w)) \
    H("min", MIN) \
    H("max", MAX) \
    H("inset", INSET) \
    H("top", LENGTH, 1 | VERTICAL | SIGNED, IN_BOX(inset[0])) \
    H("right", LENGTH, 1 | SIGNED, IN_BOX(inset[1])) \
    H("bottom", LENGTH, 1 | VERTICAL | SIGNED, IN_BOX(inset[2])) \
    H("left", LENGTH, 1 | SIGNED, IN_BOX(inset[3])) \
    H("col", COL) \
    H("rounded", ROUNDED) \
    H("border", BORDER) \
    H("bg", BG) \
    H("from", FROM) \
    H("via", VIA) \
    H("to", TO) \
    H("opacity", OPACITY) \
    H("text", TEXT) \
    H("font", FONT) \
    H("leading", LEADING) \
    H("line", LINE) \
    H("italic", SET, 1, IN_TEXT(italic)) \
    H("not", SET, 0, IN_TEXT(italic)) \
    H("underline", SET, 1, IN_TEXT(underline)) \
    H("no", NO) \
    H("uppercase", SET, 1, IN_TEXT(text_case)) \
    H("lowercase", SET, 2, IN_TEXT(text_case)) \
    H("capitalize", SET, 3, IN_TEXT(text_case)) \
    H("normal", SET, 0, IN_TEXT(text_case)) \
    H("truncate", TRUNCATE) \
    H("whitespace", CHOICE, WRAPPING, IN_TEXT(nowrap)) \
    H("object", CHOICE, FITS, IN_BOX(fit)) \
    H("aspect", ASPECT) \
    H("overflow", OVERFLOWS) \
    H("cursor", CURSOR, CURSORS, IN_BOX(cursor)) \
    H("stroke", STROKE) \
    H("translate", TRANSLATE) \
    H("scale", SCALE) \
    H("rotate", ROTATE) \
    H("transition", TRANSITION) \
    H("duration", MS, 0, IN_MOVES(duration)) \
    H("delay", MS, 0, IN_MOVES(delay)) \
    H("ease", EASE) \
    H("animate", ANIMATE) \
    H("origin", ORIGIN)

#define WORD(name, ...) name " "
static const char k_heads[] = HEADS(WORD);
#define ROW(name, ...) {__VA_ARGS__},
static const struct {
    uint8_t op, arg;
    uint16_t at;
} k_head[] = {HEADS(ROW)};

/* ---------------------------------------------------------------- values */

/* Which of `list` (words, a space after each) s .. end is, or -1. One pass, no
 * calls: a class string new to the frame looks up four words a class. */
static int pick(const char *s, const char *end, const char *list)
{
    for (int index = 0; *list; index++) {
        const char *at = s;
        while (at < end && *at == *list) at++, list++;
        if (at == end && *list == ' ') return index;
        while (*list++ != ' ') {}
    }
    return -1;
}

/* The first `c` of s .. end, else its end. */
static const char *find(const char *s, const char *end, char c)
{
    while (s < end && *s != c) s++;
    return s;
}

/* Past `prefix`, or NULL when s .. end does not start with it. */
static const char *after(const char *s, const char *end, const char *prefix)
{
    for (; *prefix; s++, prefix++)
        if (s >= end || *s != *prefix) return NULL;
    return s;
}

bool fos_style_number(const char *s, const char *end, float *value)
{
    float whole = 0, scale = 1;
    bool negative = s < end && *s == '-', digits = false, fraction = false;
    for (s += negative; s < end; s++) {
        unsigned digit = (unsigned)(*s - '0');
        if (*s == '.' && !fraction) {
            fraction = true;
            continue;
        }
        if (digit > 9) return false;
        digits = true;
        if (fraction) {
            scale /= 10;
            whole += (float)digit * scale;
        } else {
            whole = whole * 10 + (float)digit;
        }
    }
    if (!digits) return false;
    *value = negative ? -whole : whole;
    return true;
}

static bool bracketed(const char *s, const char *end)
{
    return end - s > 2 && *s == '[' && end[-1] == ']';
}

/* `[...]`: 12px, 12, 1.5rem, 2em, 5vw, 5vh, 50%. */
static bool unit_length(const reader_t *c, const char *s, const char *end, fos_len_t *out)
{
    static const char k_units[] = "% px rem em vw vh ";
    if (!bracketed(s, end)) return false;
    s++, end--;
    const float factors[] = {1, 1, 16, 16, c->width / 100, c->height / 100, 1};
    const char *unit = k_units;
    int index = 0;
    for (; *unit; index++) {
        ptrdiff_t n = strchr(unit, ' ') - unit;
        if (end - s > n && !memcmp(end - n, unit, n)) {
            end -= n;
            break;
        }
        unit += n + 1;
    }
    float v;
    if (!fos_style_number(s, end, &v)) return false;
    out->kind = index ? FOS_LEN_PX : FOS_LEN_PCT;
    out->v = v * factors[index];
    return true;
}

/* A spacing or sizing value: the 4 px scale, px, full, screen, auto,
 * fractions and `[...]`. */
static bool length(const reader_t *c, const char *s, const char *end, bool vertical, fos_len_t *out)
{
    if (bracketed(s, end)) return unit_length(c, s, end, out);
    int word = pick(s, end, "px auto fit min max full screen ");
    fos_len_t l = {FOS_LEN_PX, 1};
    if (word == 5) {
        l = (fos_len_t){FOS_LEN_PCT, 100};
    } else if (word == 6) {
        l.v = vertical ? c->height : c->width;
    } else if (word > 0) {
        l = (fos_len_t){FOS_LEN_AUTO, 0};
    } else if (word < 0) {
        const char *slash = find(s, end, '/');
        float x, y;
        if (!fos_style_number(s, slash, &x)) return false;
        l.v = x * 4;
        if (slash < end) {
            if (!fos_style_number(slash + 1, end, &y) || y == 0) return false;
            l = (fos_len_t){FOS_LEN_PCT, x * 100 / y};
        }
    }
    *out = l;
    return true;
}

static bool is_px(bool read, const fos_len_t *l, float *v)
{
    if (!read || l->kind != FOS_LEN_PX) return false;
    *v = l->v;
    return true;
}

static bool px_length(const reader_t *c, const char *s, const char *end, float *v)
{
    fos_len_t l;
    return is_px(length(c, s, end, false, &l), &l, v);
}

static bool px_bracketed(const reader_t *c, const char *s, const char *end, float *v)
{
    fos_len_t l;
    return is_px(unit_length(c, s, end, &l), &l, v);
}

static float percent(float v)
{
    v /= 100;
    return v < 0 ? 0 : v > 1 ? 1 : v;
}

/* black, white, transparent, a palette color (red-500) or `[...]` (any CSS
 * color), each with an optional `/opacity` (red-500/50). */
static bool color(const char *s, const char *end, fos_rgba_t *out)
{
    fos_rgba_t c = {0, 0, 0, 255};
    float alpha = 1;
    if (end > s && end[-1] != ']') {
        const char *slash = end - 1;
        while (slash > s && *slash != '/') slash--;
        if (slash > s) {
            if (!fos_style_number(slash + 1, end, &alpha)) return false;
            alpha = percent(alpha);
            end = slash;
        }
    }
    if (bracketed(s, end)) {
        if (!fos_style_css_color(s + 1, end - s - 2, &c)) return false;
    } else {
        int plain = pick(s, end, "black white transparent ");
        if (plain == 1) {
            c.r = c.g = c.b = 255;
        } else if (plain == 2) {
            c.a = 0;
        } else if (plain < 0) {
            const char *dash = end - 1;
            while (dash > s && *dash != '-') dash--;
            int family = pick(s, dash, k_families), shade = pick(dash + 1, end, k_shades);
            if (family < 0 || shade < 0) return false;
            memcpy(&c, &k_palette[(family * 11 + shade) * 3], 3);
        }
    }
    c.a = (uint8_t)((float)c.a * alpha + 0.5f);
    *out = c;
    return true;
}

static void set_sides(float *sides, unsigned mask, float v)
{
    for (int i = 0; i < 4; i++)
        if (mask & 1u << i) sides[i] = v;
}

static void set_lengths(fos_len_t *sides, unsigned mask, fos_len_t l, bool negative)
{
    if (negative) l.v = -l.v;
    for (int i = 0; i < 4; i++)
        if (mask & 1u << i) sides[i] = l;
}

/* --------------------------------------------------------------- classes */

/* One class, s .. end, a leading `-` taken off already (`negative`). */
static void apply_class(const reader_t *c, const char *s, const char *end, bool negative)
{
    fos_box_t *box = c->box;
    fos_text_t *text = c->text;
    const char *head_end = find(s, end, '-');
    const char *r = head_end + (head_end < end); /* the value */
    const char *r_end = find(r, end, '-');       /* its own first word: `x` in gap-x-4, `t` in rounded-t-lg */
    const char *sub = r_end + (r_end < end);
    fos_len_t l;
    fos_rgba_t rgba;
    float v;
    int i;

    /* p-4, px-2, mt-1, m-auto: the side is the letter after p or m. */
    if ((*s == 'p' || *s == 'm') && head_end - s <= 2 && r < end) {
        unsigned mask = 15;
        if (head_end - s == 2) mask = (i = pick(s + 1, head_end, k_sides)) < 0 ? 0 : k_side_mask[i];
        if (!mask || !length(c, r, end, false, &l)) return;
        if (*s == 'm') set_lengths(box->margin, mask, l, negative);
        else if (l.kind == FOS_LEN_PX) set_sides(box->pad, mask, l.v);
        return;
    }
    i = pick(s, head_end, k_heads);
    if (i < 0) return;
    const unsigned op = k_head[i].op, arg = k_head[i].arg;
    char *at = k_head[i].at & OF_TEXT    ? (char *)text + (k_head[i].at & ~OF_TEXT)
               : k_head[i].at & OF_MOVES ? (char *)c->moves + (k_head[i].at & ~OF_MOVES)
                                         : (char *)box + k_head[i].at;
    fos_moves_t *moves = c->moves;
    switch (op) {
    case SET:
        *at = arg;
        return;
    case CURSOR: {
        /* cursor-resize, cursor-resize-[14px]: a frame that resizes from its
         * edges, the shape by where the pointer is (cursor_shape.edgeCursor). */
        const char *band = after(r, end, "resize");
        if (band && (band == end || *band == '-')) {
            v = 12;
            if (band < end && !px_length(c, band + 1, end, &v)) return;
            box->cursor = 255;
            box->cursor_band = v;
            return;
        }
    }
    /* fall through */
    case CHOICE: {
        char byte = k_choice[arg].bytes[1 + pick(r, end, k_choice[arg].words)];
        if (byte != KEEP[0]) *at = byte;
        return;
    }
    case LENGTH:
        if (length(c, r, end, arg & VERTICAL, &l))
            set_lengths((fos_len_t *)at, (1u << (arg & 3)) - 1, l, negative && arg & SIGNED);
        return;
    case ONE:
        *(float *)at = !(r < end && *r == '0');
        return;
    case FLEX:
        if (r == end) {
            box->display = FOS_DISPLAY_FLEX;
            return;
        }
        i = pick(r, end, "row col row-reverse col-reverse wrap nowrap 1 auto initial none ");
        if (i < 0) return;
        if (i < 4) {
            box->col = i & 1;
        } else if (i < 6) {
            box->wrap = i == 4;
        } else {
            /* flex-1 is `1 1 0%`: a percentage, so content-sized where the
             * container's size along the axis is not known. */
            box->grow = i < 8;
            box->shrink = i != 9;
            if (i < 8) box->basis = (fos_len_t){i == 6 ? FOS_LEN_PCT : FOS_LEN_AUTO, 0};
        }
        return;
    case GRID:
        if (r == end) box->display = FOS_DISPLAY_GRID;
        else if ((r = after(r, end, "cols-")) && fos_style_number(r, end, &v) && v >= 1)
            box->cols = (intptr_t)(v < 64 ? v : 64);
        return;
    case GAP:
    case SPACE:
        i = r_end < end && r_end - r == 1 ? pick(r, r_end, "x y ") : -1;
        if (i < 0 && op == SPACE) return;
        if (!px_length(c, i < 0 ? r : sub, end, &v)) return;
        if (i != 1) box->gap_x = v;
        if (i != 0) box->gap_y = v;
        return;
    case MIN:
    case MAX: {
        /* max-w-xs .. max-w-7xl, in rem. */
        static const char k_names[] = "xs sm md lg xl 2xl 3xl 4xl 5xl 6xl 7xl ";
        static const uint8_t k_rem[] = {20, 24, 28, 32, 36, 42, 48, 56, 64, 72, 80};
        int side = pick(r, r_end, "w h ");
        if (side < 0) return;
        i = op == MAX && !side ? pick(sub, end, k_names) : -1;
        if (i >= 0) l = (fos_len_t){FOS_LEN_PX, k_rem[i] * 16.0f};
        else if (!length(c, sub, end, side, &l)) return;
        (op == MIN ? &box->min_w : &box->max_w)[side] = l; /* the height's is next to it */
        return;
    }
    case INSET:
        i = r_end - r == 1 ? pick(r, r_end, "x y ") : -1;
        if (length(c, i < 0 ? r : sub, end, i == 1, &l))
            set_lengths(box->inset, i < 0 ? 15 : k_side_mask[i], l, negative);
        return;
    case COL:
        if (!(r = after(r, end, "span-"))) return;
        if (after(r, end, "full")) box->span = 1000;
        else if (fos_style_number(r, end, &v) && v >= 1) box->span = (intptr_t)(v < 1000 ? v : 1000);
        return;
    case ROUNDED: {
        static const char k_names[] = "none sm md lg xl 2xl 3xl full ";
        static const uint16_t k_px[] = {0, 2, 6, 8, 12, 16, 24, 9999};
        unsigned mask = 15;
        if ((i = pick(r, r_end, k_corners)) >= 0) mask = k_corner_mask[i], r = sub;
        if (r >= end) v = 4;
        else if ((i = pick(r, end, k_names)) >= 0) v = k_px[i];
        else if (!px_bracketed(c, r, end, &v)) return;
        set_sides(box->radius, mask, v);
        return;
    }
    case BORDER: {
        unsigned mask = 15;
        if ((i = pick(r, r_end, k_sides)) >= 0) {
            mask = k_side_mask[i];
            if (sub >= end) v = 1;
            else if (!fos_style_number(sub, end, &v)) return;
        } else if (r == end) {
            v = 1;
        } else if (!fos_style_number(r, end, &v) && !px_bracketed(c, r, end, &v)) {
            color(r, end, &box->border_color);
            return;
        }
        set_sides(box->border, mask, v);
        return;
    }
    case BG: {
        const char *to = after(r, end, "gradient-to-");
        if (!to) color(r, end, &box->bg);
        else if ((i = pick(to, end, "t tr r br b bl l tl ")) >= 0) box->gradient = i + 1;
        return;
    }
    case FROM:
        if (!color(r, end, &rgba)) return;
        box->grad_from = rgba;
        rgba.a = 0;
        if (!box->has_to) box->grad_to = rgba;
        return;
    case VIA:
        if (color(r, end, &box->grad_via)) box->has_via = true;
        return;
    case TO:
        if (color(r, end, &box->grad_to)) box->has_to = true;
        return;
    case OPACITY:
        if (fos_style_number(r, end, &v)) box->opacity = percent(v);
        return;
    case TEXT:
        if ((i = pick(r, end, k_text_sizes)) >= 0) {
            text->size = k_text_px[i][0];
            text->line_height = k_text_px[i][1];
        } else if ((i = pick(r, end, "left center right justify start end nowrap wrap ")) >= 0) {
            if (i >= 6) text->nowrap = i == 6;
            else text->align = "\0\1\2\0\0\2"[i];
        } else if (px_bracketed(c, r, end, &v)) {
            text->size = v;
            text->line_height = v * 1.5f;
        } else {
            color(r, end, &text->color);
        }
        return;
    case FONT:
        if ((i = pick(r, end, "thin extralight light normal medium semibold bold extrabold black ")) >= 0)
            text->weight = (i + 1) * 100;
        else if ((i = pick(r, end, "sans serif mono ")) >= 0) text->family = i;
        else if (bracketed(r, end)) text->family = fos_style_family(r + 1, end - r - 2);
        return;
    case LEADING: {
        static const float k_ratio[] = {1, 1.25f, 1.375f, 1.5f, 1.625f, 2};
        text->leading_px = false;
        if ((i = pick(r, end, "none tight snug normal relaxed loose ")) >= 0) text->leading = k_ratio[i];
        else if (bracketed(r, end) && fos_style_number(r + 1, end - 1, &v)) text->leading = v; /* a multiple, as in CSS */
        else if (px_length(c, r, end, &v)) text->leading = v, text->leading_px = true;
        return;
    }
    case LINE: {
        const char *clamp = after(r, end, "clamp-");
        if (clamp) text->lines = fos_style_number(clamp, end, &v) && v >= 1 ? (intptr_t)(v < 1000 ? v : 1000) : 0;
        else if (!pick(r, end, "through ")) text->strike = true;
        return;
    }
    case NO:
        text->underline = text->strike = false;
        return;
    case TRUNCATE:
        text->nowrap = true;
        text->lines = 1;
        return;
    case ASPECT: {
        static const float k_aspect[] = {1, 1, 16.0f / 9, 0};
        box->aspect = k_aspect[1 + pick(r, end, "square video auto ")];
        return;
    }
    case OVERFLOWS: {
        /* overflow-hidden, overflow-y-auto: x, y or both. */
        int axis = r_end - r == 1 ? pick(r, r_end, "x y ") : -1;
        uint8_t o = "\0\0\1\1\2\2"[1 + pick(axis < 0 ? r : sub, end, "visible hidden clip auto scroll ")];
        if (axis != 1) box->overflow_x = o;
        if (axis != 0) box->overflow_y = o;
        return;
    }
    case STROKE:
        if (fos_style_number(r, end, &v) || px_bracketed(c, r, end, &v)) text->stroke = v;
        else color(r, end, &text->stroke_color);
        return;
    case TRANSLATE:
        /* translate-x-4, -translate-y-1/2, translate-x-full, translate-y-[3px]:
           a percentage is of its own size, as CSS's. */
        if ((i = pick(r, r_end, "x y ")) < 0 || !length(c, sub, end, i == 1, &l)) return;
        if (negative) l.v = -l.v;
        moves->translate[i] = l;
        moves->any = 1;
        return;
    case SCALE: {
        /* scale-95, scale-x-110, scale-[1.7] */
        i = r_end - r == 1 ? pick(r, r_end, "x y ") : -1;
        const char *val = i < 0 ? r : sub;
        if (bracketed(val, end)) {
            if (!fos_style_number(val + 1, end - 1, &v)) return;
        } else if (fos_style_number(val, end, &v)) {
            v /= 100;
        } else {
            return;
        }
        if (negative) v = -v;
        if (i != 1) moves->scale[0] = v;
        if (i != 0) moves->scale[1] = v;
        moves->any = 1;
        return;
    }
    case ROTATE: {
        /* rotate-45, -rotate-90, rotate-[17deg] */
        const char *e = end;
        if (bracketed(r, end)) {
            r++, e--;
            if (e - r > 3 && !memcmp(e - 3, "deg", 3)) e -= 3;
        }
        if (!fos_style_number(r, e, &v)) return;
        moves->rotate = negative ? -v : v;
        moves->any = 1;
        return;
    }
    case TRANSITION:
        /* transition: colors, opacity and transform; 150 ms unless a
           duration says otherwise; -none stops easing. */
        i = r < end ? pick(r, end, "all colors opacity transform none ") : 0;
        if (r < end && i < 0) return;
        if (r >= end) i = 0;
        else i++;
        moves->transition = "\7\7\4\1\2\0"[i];
        if (moves->transition && !moves->duration) moves->duration = 150;
        moves->any = 1;
        return;
    case MS: {
        /* duration-300, delay-[2s]: in milliseconds, a minute at most. */
        const char *e = end;
        float unit = 1;
        if (bracketed(r, end)) {
            r++, e--;
            if (e - r > 2 && !memcmp(e - 2, "ms", 2)) e -= 2;
            else if (e - r > 1 && e[-1] == 's') e--, unit = 1000;
        }
        if (!fos_style_number(r, e, &v) || v < 0) return;
        v *= unit;
        *(uint16_t *)at = (uint16_t)(v > 60000 ? 60000 : v);
        return;
    }
    case EASE:
        if ((i = pick(r, end, "linear in out in-out ")) >= 0) moves->ease = (uint8_t)(i + 1);
        return;
    case ANIMATE:
        if ((i = pick(r, end, "none spin ping pulse bounce ")) >= 0) moves->animate = (uint8_t)i, moves->any = 1;
        return;
    case ORIGIN:
        /* origin-top-left ... origin-bottom-right: x and y in halves of its size. */
        if ((i = pick(r, end, "center top top-right right bottom-right bottom bottom-left left top-left ")) >= 0) {
            moves->origin[0] = (uint8_t)("\2\2\4\4\4\2\0\0\0"[i] * 25);
            moves->origin[1] = (uint8_t)("\2\0\0\2\4\4\4\2\0"[i] * 25);
        }
        return;
    }
}

static bool is_space(char c)
{
    return c == ' ' || (c >= '\t' && c <= '\r');
}

/* Whether the variant s .. end (`md`, `hover`) holds. */
static bool holds(const reader_t *c, const char *s, const char *end, unsigned states)
{
    static const uint16_t k_width[] = {640, 768, 1024, 1280, 1536};
    int i = pick(s, end, "sm md lg xl 2xl portrait landscape hover active group-hover focus placeholder ");
    if (i < 0) return false; /* dark: and the rest never apply on a frame */
    if (i < 5) return !(c->width < k_width[i]);
    if (i == 5) return !(c->width > c->height);
    if (i == 6) return !(c->width < c->height);
    return states >> (i - 7) & 1;
}

void fos_style_apply(fos_box_t *box, fos_text_t *text, fos_moves_t *moves, const char *classes, size_t len,
                     float width, float height, uint8_t states)
{
    const reader_t c = {box, text, moves, width, height};
    const char *s = classes, *end = classes + len;
    while (s < end) {
        if (is_space(*s)) {
            s++;
            continue;
        }
        const char *from = s, *colon = NULL;
        int depth = 0;
        for (; s < end && !is_space(*s); s++) {
            depth += (*s == '[') - (*s == ']');
            if (*s == ':' && !depth) colon = s;
        }
        bool on = true;
        while (colon && from < colon) {
            const char *stop = find(from, s, ':');
            on &= holds(&c, from, stop, states);
            from = stop + 1;
        }
        if (!on) continue;
        if (from < s && *from == '!') from++;
        bool negative = from + 1 < s && *from == '-';
        from += negative;
        if (from < s) apply_class(&c, from, s, negative);
    }
}

uint8_t fos_style_flags(const char *classes, size_t len)
{
    static const char *const k_words[] = {"group", "hover:", "active:", "focus:"};
    const char *end = classes + len;
    uint8_t flags = 0;
    for (const char *s = classes; s < end; s++) {
        for (int i = 0; i < 4; i++) {
            const char *stop = *s == *k_words[i] ? after(s, end, k_words[i]) : NULL; /* every byte comes by here */
            if (!stop) continue;
            char before = s == classes ? ' ' : s[-1];
            flags |= FOS_CLASS_POINTER;
            if (!i) {
                if (is_space(before) && (stop == end || is_space(*stop))) flags |= FOS_CLASS_GROUP;
            } else if (i < 3 && (is_space(before) || before == ':' || before == '!')) {
                flags |= FOS_CLASS_HOVER * i;
            }
        }
    }
    return flags;
}

void fos_style_init_box(fos_box_t *box)
{
    memset(box, 0, sizeof *box);
    for (int i = 0; i < 4; i++) box->margin[i].kind = FOS_LEN_PX; /* auto only when m-auto says so */
    box->shrink = box->opacity = 1;
    box->items = FOS_ALIGN_STRETCH;
    box->border_color = (fos_rgba_t){0xe5, 0xe7, 0xeb, 255}; /* gray-200, Tailwind's default */
}

void fos_style_init_moves(fos_moves_t *moves)
{
    memset(moves, 0, sizeof *moves);
    moves->scale[0] = moves->scale[1] = 1;
    moves->translate[0].kind = moves->translate[1].kind = FOS_LEN_PX;
    moves->origin[0] = moves->origin[1] = 50;
}

void fos_style_init_text(fos_text_t *text)
{
    memset(text, 0, sizeof *text);
    text->color.a = 255;
    text->size = 16;
    text->line_height = 24;
    text->leading = -1;
    text->weight = 400;
}
