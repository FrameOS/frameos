/* A color profile's arithmetic: fos_asset_colors.h. */
#include "fos_asset_colors.h"

#include <math.h>
#include <stdlib.h>

/* The loops a fit puts every pixel through are compiled for speed in an image
 * compiled for size, with the attribute hot_loop.nim gives the Nim's: -O2,
 * and by name the five passes the image's cold code is built without
 * (FOS_COLD_OPTIONS), which a command line's `-fno-` would take from an
 * `optimize("O2")` too. What they call is inlined whatever either is compiled
 * for. */
#ifdef ESP_PLATFORM
#define FOS_HOT \
    __attribute__((optimize("O2", "forward-propagate", "tree-tail-merge", "move-loop-invariants", "caller-saves", \
                            "tree-dominator-opts")))
#else
#define FOS_HOT
#endif
#define FOS_INLINED static inline __attribute__((always_inline))
/* And one copy of what GCC would write out at each call, where that is for size. */
#ifdef __OPTIMIZE_SIZE__
#define FOS_ONCE __attribute__((noinline))
#else
#define FOS_ONCE
#endif

/* ------------------------------------------------- the rows of a rectangle */

#define EXPAND5(v) (uint8_t)(((v) << 3) | ((v) >> 2))
#define EXPAND6(v) (uint8_t)(((v) << 2) | ((v) >> 4))
#define EIGHT(expand, v) \
    expand(v), expand(v + 1), expand(v + 2), expand(v + 3), expand(v + 4), expand(v + 5), expand(v + 6), expand(v + 7)
const uint8_t fos_colors_expand5[32] = {EIGHT(EXPAND5, 0), EIGHT(EXPAND5, 8), EIGHT(EXPAND5, 16), EIGHT(EXPAND5, 24)};
const uint8_t fos_colors_expand6[64] = {
    EIGHT(EXPAND6, 0),  EIGHT(EXPAND6, 8),  EIGHT(EXPAND6, 16), EIGHT(EXPAND6, 24),
    EIGHT(EXPAND6, 32), EIGHT(EXPAND6, 40), EIGHT(EXPAND6, 48), EIGHT(EXPAND6, 56),
};

FOS_HOT void fos_colors_histogram_rows_565(void *ctx, int32_t worker, int32_t first, int32_t last)
{
    const fos_fit_rows_t *job = ctx;
    const uint16_t *px = job->pixels;
    ptrdiff_t *histogram = job->histograms[worker];
    ptrdiff_t row;
    for (row = first; row < last; row++) {
        ptrdiff_t at = job->base + job->step * row, end = at + job->width;
        if (worker == 0 && job->breathe) job->breathe();
        for (; at < end; at++) {
            unsigned p = px[at];
            histogram[fos_colors_bin(fos_colors_expand5[p >> 11], fos_colors_expand6[(p >> 5) & 63],
                                     fos_colors_expand5[p & 31])]++;
        }
    }
}

FOS_HOT void fos_colors_histogram_rows_rgbx(void *ctx, int32_t worker, int32_t first, int32_t last)
{
    const fos_fit_rows_t *job = ctx;
    const uint8_t *px = job->pixels;
    ptrdiff_t *histogram = job->histograms[worker];
    ptrdiff_t row;
    for (row = first; row < last; row++) {
        ptrdiff_t at = job->base + job->step * row, end = at + job->width;
        if (worker == 0 && job->breathe) job->breathe();
        for (; at < end; at++) histogram[fos_colors_bin(px[at * 4], px[at * 4 + 1], px[at * 4 + 2])]++;
    }
}

FOS_HOT void fos_colors_lut_rows_565(void *ctx, int32_t worker, int32_t first, int32_t last)
{
    const fos_fit_rows_t *job = ctx;
    uint16_t *px = job->pixels;
    const uint16_t (*t5)[32] = job->t5;
    const uint16_t (*t6)[64] = job->t6;
    bool dither = job->dither;
    ptrdiff_t row;
    for (row = first; row < last; row++) {
        ptrdiff_t at = job->base + job->step * row, end = at + job->width;
        if (worker == 0 && job->breathe) job->breathe();
        for (; at < end; at++) {
            unsigned p = px[at];
            /* The cell pixie's dithered pack gives this index. */
            unsigned cell = dither ? ((uint32_t)at * UINT32_C(0x9E3779B1)) >> 28 : 0;
            px[at] = (uint16_t)((t5[cell][p >> 11] << 11) | (t6[cell][(p >> 5) & 63] << 5) | t5[cell][p & 31]);
        }
    }
}

FOS_HOT void fos_colors_lut_rows_rgbx(void *ctx, int32_t worker, int32_t first, int32_t last)
{
    const fos_fit_rows_t *job = ctx;
    uint8_t *px = job->pixels;
    const uint8_t *lut = job->lut;
    ptrdiff_t row;
    for (row = first; row < last; row++) {
        ptrdiff_t at = job->base + job->step * row, end = at + job->width;
        if (worker == 0 && job->breathe) job->breathe();
        for (; at < end; at++) {
            px[at * 4] = lut[px[at * 4]];
            px[at * 4 + 1] = lut[px[at * 4 + 1]];
            px[at * 4 + 2] = lut[px[at * 4 + 2]];
        }
    }
}

/* ----------------------------------------------------- a fitted photo's rows */

FOS_HOT void fos_colors_load_row(const void *pixels, bool rgb565, ptrdiff_t width, const uint8_t lut[256],
                                 uint32_t *colors)
{
    ptrdiff_t x;
    if (rgb565) {
        const uint16_t *px = pixels;
        for (x = 0; x < width; x++) {
            unsigned p = px[x];
            colors[x] = (uint32_t)lut[fos_colors_expand5[p >> 11]] |
                        ((uint32_t)lut[fos_colors_expand6[(p >> 5) & 63]] << 8) |
                        ((uint32_t)lut[fos_colors_expand5[p & 31]] << 16);
        }
    } else {
        const uint8_t *px = pixels;
        uint32_t last = 0; /* no halo beside a pixel one sees through */
        for (x = 0; x < width; x++, px += 4) {
            if (px[3] == 255) last = (uint32_t)lut[px[0]] | ((uint32_t)lut[px[1]] << 8) | ((uint32_t)lut[px[2]] << 16);
            colors[x] = last;
        }
    }
}

FOS_INLINED int clamped(int value, int lo, int hi)
{
    return value < lo ? lo : value > hi ? hi : value;
}

/* A Gaussian of 2 pixels, near enough, by running sums. */
FOS_HOT void fos_colors_blur_row(const uint8_t *lumas, uint8_t *blurred, ptrdiff_t width)
{
#define AT(i) ((int)lumas[clamped((int)(i), 0, (int)width - 1)])
    int ahead = 0, behind = 0, sum = 0, i;
    ptrdiff_t x;
    if (width <= 0) return;
    for (i = 1; i <= 5; i++) ahead += AT(i);
    for (i = -4; i <= 0; i++) behind += AT(i);
    for (i = -4; i <= 4; i++) sum += AT(i) * (5 - abs(i));
    for (x = 0; x < width; x++) {
        blurred[x] = (uint8_t)((sum * 41943 + (1 << 19)) >> 20); /* a 25th */
        sum += ahead - behind;
        if (x >= 4 && x < width - 6) {
            ahead += lumas[x + 6] - lumas[x + 1];
            behind += lumas[x + 1] - lumas[x - 4];
        } else {
            ahead += AT(x + 6) - AT(x + 1);
            behind += AT(x + 1) - AT(x - 4);
        }
    }
#undef AT
}

FOS_HOT void fos_colors_sum_rows(int16_t *sums, int16_t *ahead, int16_t *behind, const uint8_t *enters,
                                 const uint8_t *middle, const uint8_t *leaves, const uint8_t *next, ptrdiff_t width)
{
    ptrdiff_t x;
    for (x = 0; x < width; x++) {
        ahead[x] += (int16_t)(enters[x] - middle[x]);
        sums[x] += (int16_t)(ahead[x] - behind[x]);
        behind[x] += (int16_t)(next[x] - leaves[x]);
    }
}

/* 24 levels at most: the dither of six inks lost a tenth to a fifth of the
 * contrast of leaves and grass, and this is that much. Skin (how much of it:
 * the color's top byte) in the shade gets twice as much, or a small face
 * there had no eyes; the brighter the skin, the less, for it gets rough:
 * about as much as leaves where it is as bright as the fit leaves skin (160),
 * none from 200 up. */
FOS_HOT void fos_colors_sharpen_row(uint32_t *colors, const uint8_t *lumas, const int16_t *sums, ptrdiff_t width)
{
    ptrdiff_t x;
    for (x = 0; x < width; x++) {
        uint32_t color = colors[x];
        int skin = (int)(color >> 24);
        int shade = clamped(200 - lumas[x], 0, 64); /* all of it from 136 down */
        int off = clamped(25 * lumas[x] - sums[x], -1200, 1200) * (255 - skin + ((skin * shade) >> 5));
        int add = (off * 41 + (1 << 18)) >> 19; /* a 12750th */
        /* Nothing to add where a picture is smooth, and that is known before
         * the channels are worked out: said likely, or GCC works them out
         * first for every pixel. */
        if (__builtin_expect(add == 0, 1)) continue;
#define CHANNEL(shift) ((uint32_t)clamped((int)((color >> (shift)) & 255) + add, 0, 255) << (shift))
        colors[x] = CHANNEL(0) | CHANNEL(8) | CHANNEL(16);
#undef CHANNEL
    }
}

/* ----------------------------------------------------------------- doubles */

/* From here on it is floating point (nothing above has any). Every sum and
 * product is rounded by itself, as the editor's port rounds it and the parity
 * vectors have it: no multiply-add is fused where a processor has one (an
 * aarch64 Pi, an Android frame). In the file and not on a command line, so it
 * holds however a host compiles this. It stands after the loops because GCC's
 * pragma is an `optimize` of its own for every function after it, which the
 * loops' `optimize("O2")` does not always win against (a loop with an array
 * parameter was compiled for size). */
#if defined(__clang__)
#pragma STDC FP_CONTRACT OFF
#elif defined(__GNUC__)
#pragma GCC optimize("fp-contract=off")
#endif

/* An ESP32 has no doubles: comparing two is a call. The questions below are
 * read off the bits, and say of every double there is (a NaN, an infinity and
 * -0.0 among them) what the comparison in their comment says. */
#define INFINITY_BITS UINT64_C(0x7ff0000000000000)
#define ONE_BITS UINT64_C(0x3ff0000000000000)
#define LEVELS_BITS UINT64_C(0x406fe00000000000) /* 255.0 */

static inline uint64_t bits_of(double v)
{
    union {
        double d;
        uint64_t bits;
    } as = {v};
    return as.bits;
}

/* `v != 0.0`: any bit but the sign. */
static inline bool nonzero(double v)
{
    return (bits_of(v) << 1) != 0;
}

static bool any_nonzero(const double *v, int count)
{
    while (count-- > 0)
        if (nonzero(*v++)) return true;
    return false;
}

/* `v < 0.0 ? 0.0 : 1.0 < v ? 1.0 : v`, which leaves a NaN and -0.0 as they
 * are. */
static double clamp01(double v)
{
    uint64_t bits = bits_of(v);
    if ((bits << 1) > (INFINITY_BITS << 1)) return v;
    if (bits >> 63) return (bits << 1) ? 0.0 : v;
    return bits > ONE_BITS ? 1.0 : v;
}

/* Nim's max and min of two floats: the first where the second is no number. */
static inline double max_of(double x, double y)
{
    return (y <= x || y != y) ? x : y;
}

static inline double min_of(double x, double y)
{
    return (x <= y || y != y) ? x : y;
}

FOS_ONCE double fos_colors_luminance(double r, double g, double b)
{
    return ((0.21 * r) + (0.72 * g)) + (0.07 * b);
}

/* `max(0.0, min(255.0, round(v * 255.0)))` as a byte: 255 for a NaN, as that
 * min makes it. */
static uint8_t level_of(double v)
{
    double level = round(v * 255.0);
    uint64_t bits = bits_of(level);
    if ((bits << 1) > (INFINITY_BITS << 1)) return 255;
    if (bits >> 63) return 0;
    if (bits >= LEVELS_BITS) return 255;
    return (uint8_t)level;
}

/* ------------------------------------------------------------ the sliders */

#define DOUBLES(type) (sizeof(type) / sizeof(double))
_Static_assert(offsetof(fos_color_profile_t, saturation) == 4 * sizeof(double) &&
                   offsetof(fos_color_profile_t, shadows) == 5 * sizeof(double) && DOUBLES(fos_tone_range_t) == 4 &&
                   DOUBLES(fos_hue_range_t) == 3 && DOUBLES(fos_color_profile_t) == 5 + 3 * 4 + 8 * 3,
               "a color profile is 41 doubles, saturation the fifth");

bool fos_colors_has_adjustments(const fos_color_profile_t *profile)
{
    return any_nonzero((const double *)profile, DOUBLES(fos_color_profile_t));
}

bool fos_colors_is_linear(const fos_color_profile_t *profile)
{
    /* Saturation, the tints and the hues: all that follows the end points. */
    return !any_nonzero((const double *)profile + 4, DOUBLES(fos_color_profile_t) - 4);
}

/* 1 / 6, 1 / 3 and 2 / 3, as the doubles they are. */
#define SIXTH 0.16666666666666666
#define THIRD 0.3333333333333333
#define TWO_THIRDS 0.6666666666666666

/* Hue in degrees, saturation and lightness 0 .. 1. */
static void rgb_to_hsl(const double c[3], double hsl[3])
{
    double r = c[0], g = c[1], b = c[2];
    double max_c = max_of(r, max_of(g, b));
    double min_c = min_of(r, min_of(g, b));
    double delta = max_c - min_c;
    double h;
    hsl[0] = hsl[1] = 0.0;
    hsl[2] = (max_c + min_c) / 2.0;
    if (delta <= 0.0) return;
    hsl[1] = 0.5 < hsl[2] ? delta / ((2.0 - max_c) - min_c) : delta / (max_c + min_c);
    if (max_c == r) h = ((g - b) / delta) + (g < b ? 6.0 : 0.0);
    else if (max_c == g) h = ((b - r) / delta) + 2.0;
    else h = ((r - g) / delta) + 4.0;
    h = h * 60.0;
    if (360.0 <= h) h = h - 360.0;
    hsl[0] = h;
}

static double hue_to_rgb(double p, double q, double t)
{
    if (t < 0.0) t = t + 1.0;
    if (1.0 < t) t = t - 1.0;
    if (t < SIXTH) return p + (((q - p) * 6.0) * t);
    if (t < 0.5) return q;
    if (t < TWO_THIRDS) return p + (((q - p) * (TWO_THIRDS - t)) * 6.0);
    return p;
}

static void hsl_to_rgb(double h, double s, double l, double c[3])
{
    double q, p, hk;
    if (s <= 0.0) {
        c[0] = c[1] = c[2] = l;
        return;
    }
    q = l < 0.5 ? l * (1.0 + s) : (l + s) - (l * s);
    p = (2.0 * l) - q;
    hk = h / 360.0;
    c[0] = hue_to_rgb(p, q, hk + THIRD);
    c[1] = hue_to_rgb(p, q, hk);
    c[2] = hue_to_rgb(p, q, hk - THIRD);
}

/* The hue ranges' centres, and the first again a turn on. */
static const double k_hue_centres[9] = {0.0, 30.0, 60.0, 120.0, 180.0, 240.0, 280.0, 320.0, 360.0};

/* A hue between two centres is partly both, and the two weights sum to one. */
static void hue_weights(double hue, double weights[8])
{
    double h = fmod(hue, 360.0);
    int i;
    if (h < 0.0) h = h + 360.0;
    for (i = 0; i < 8; i++) {
        double c0 = k_hue_centres[i], c1 = k_hue_centres[i + 1];
        if (c0 <= h && h < c1) {
            double t = (h - c0) / (c1 - c0);
            weights[i] = 1.0 - t;
            weights[i == 7 ? 0 : i + 1] = t;
            return;
        }
    }
}

/* In the order a photographer reasons in: exposure, the end points, contrast,
 * the tonal tints, saturation, then the hues. adjust.ts mirrors it line for
 * line. */
void fos_colors_adjust(const fos_color_profile_t *profile, double c[3])
{
    int k;
    if (nonzero(profile->exposure)) {
        double gain = pow(2.0, profile->exposure);
        for (k = 0; k < 3; k++) c[k] = c[k] * gain;
    }
    if (nonzero(profile->blacks) || nonzero(profile->whites)) {
        double black = (-profile->blacks / 100.0) * FOS_COLORS_END_POINT_RANGE;
        double white = 1.0 - ((profile->whites / 100.0) * FOS_COLORS_END_POINT_RANGE);
        double span = max_of(white - black, 0.2);
        for (k = 0; k < 3; k++) c[k] = (c[k] - black) / span;
    }
    if (nonzero(profile->contrast)) {
        double factor = max_of(1.0 + (profile->contrast / 100.0), 0.0);
        for (k = 0; k < 3; k++) c[k] = ((c[k] - 0.5) * factor) + 0.5;
    }
    for (k = 0; k < 3; k++) c[k] = clamp01(c[k]);
    /* Shadows, midtones, highlights: by how dark or bright the pixel is.
     * Without any there is nothing but the clamp above again. */
    if (any_nonzero((const double *)&profile->shadows, 3 * DOUBLES(fos_tone_range_t))) {
        double lum = fos_colors_luminance(c[0], c[1], c[2]);
        double weights[3];
        const fos_tone_range_t *tone = &profile->shadows;
        int range;
        weights[0] = (1.0 - lum) * (1.0 - lum);
        weights[2] = lum * lum;
        weights[1] = (1.0 - weights[0]) - weights[2];
        for (range = 0; range < 3; range++, tone++) {
            double weight = weights[range], lift;
            if (!any_nonzero((const double *)tone, DOUBLES(fos_tone_range_t))) continue;
            lift = ((weight * tone->luminance) / 100.0) * 0.5;
            for (k = 0; k < 3; k++) c[k] = c[k] + (lift + (((weight * tone->rgb[k]) / 100.0) * 0.35));
        }
        for (k = 0; k < 3; k++) c[k] = clamp01(c[k]);
    }
    if (nonzero(profile->saturation)) {
        double lum = fos_colors_luminance(c[0], c[1], c[2]);
        double factor = max_of(1.0 + (profile->saturation / 100.0), 0.0);
        for (k = 0; k < 3; k++) c[k] = clamp01(lum + ((c[k] - lum) * factor));
    }
    if (any_nonzero((const double *)profile->hues, 8 * DOUBLES(fos_hue_range_t))) {
        double hsl[3];
        rgb_to_hsl(c, hsl);
        if (!(hsl[1] <= 0.001)) {
            double weights[8] = {0.0, 0.0, 0.0, 0.0, 0.0, 0.0, 0.0, 0.0};
            double hue_shift = 0.0, sat_scale = 0.0, lum_shift = 0.0;
            int i;
            hue_weights(hsl[0], weights);
            for (i = 0; i < 8; i++) {
                const fos_hue_range_t *range = &profile->hues[i];
                double weight = weights[i];
                if (!nonzero(weight)) continue;
                hue_shift = hue_shift + (weight * range->hue);
                sat_scale = sat_scale + ((weight * range->saturation) / 100.0);
                lum_shift = lum_shift + ((weight * range->luminance) / 100.0);
            }
            /* Luminance moves only colored pixels: a grey has no hue to belong to. */
            hsl_to_rgb(hsl[0] + hue_shift, clamp01(hsl[1] * max_of(1.0 + sat_scale, 0.0)),
                       clamp01(hsl[2] + ((lum_shift * 0.3) * hsl[1])), c);
            for (k = 0; k < 3; k++) c[k] = clamp01(c[k]);
        }
    }
}

void fos_colors_adjust_bytes(const fos_color_profile_t *profile, uint8_t rgb[3])
{
    double c[3];
    int k;
    for (k = 0; k < 3; k++) c[k] = (double)rgb[k] / 255.0;
    fos_colors_adjust(profile, c);
    for (k = 0; k < 3; k++) rgb[k] = level_of(c[k]);
}

void fos_colors_linear_lut(const fos_color_profile_t *profile, uint8_t lut[256])
{
    int level;
    for (level = 0; level < 256; level++) {
        double c[3];
        c[0] = c[1] = c[2] = (double)level / 255.0;
        fos_colors_adjust(profile, c);
        lut[level] = level_of(c[0]);
    }
}

/* ---------------------------------------------------------- the histogram */

/* Out of line: the float sum's rounding error can put a sum ending in .50 on
 * either side, and the bins are the float sum's. */
__attribute__((noinline)) int fos_colors_tie_bin(int r, int g, int b)
{
    ptrdiff_t bin = (ptrdiff_t)round(fos_colors_luminance((double)r, (double)g, (double)b));
    return bin < 0 ? 0 : bin > 255 ? 255 : (int)bin;
}

/* --------------------------------------------------------- the end points */

/* The bins are one picture's: their sum is its pixels. */
void fos_colors_levels(const ptrdiff_t histogram[256], ptrdiff_t total, ptrdiff_t levels[2])
{
    ptrdiff_t lo_count = (ptrdiff_t)((double)total * 0.005);
    ptrdiff_t hi_count = (ptrdiff_t)((double)total * 0.995);
    ptrdiff_t seen = 0;
    bool lo_found = false;
    int level;
    levels[0] = 0;
    levels[1] = 255;
    for (level = 0; level < 256; level++) {
        seen += histogram[level];
        if (!lo_found && seen > lo_count) {
            levels[0] = level;
            lo_found = true;
        }
        if (seen >= hi_count) {
            levels[1] = level;
            break;
        }
    }
}

void fos_colors_palette_range(const ptrdiff_t *palette, ptrdiff_t count, double range[2])
{
    double lo = 1.0, hi = 0.0;
    for (; count > 0; count--, palette += 3) {
        double lum;
        if (palette[0] >= 999) continue; /* a Spectra's skipped index */
        lum = fos_colors_luminance((double)palette[0], (double)palette[1], (double)palette[2]) / 255.0;
        lo = min_of(lo, lum);
        hi = max_of(hi, lum);
    }
    if (hi <= lo) {
        lo = 0.0;
        hi = 1.0;
    }
    range[0] = lo;
    range[1] = hi;
}

static double slider_of(double value)
{
    return max_of(-100.0, min_of(100.0, round(value)));
}

bool fos_colors_end_points(const ptrdiff_t histogram[256], ptrdiff_t total, const double range[2], double ends[2])
{
    ptrdiff_t levels[2];
    double src_lo, src_hi, scale, span, black, white;
    fos_colors_levels(histogram, total, levels);
    if (levels[1] - levels[0] < 3) return false;
    src_lo = (double)levels[0] / 255.0;
    src_hi = (double)levels[1] / 255.0;
    scale = (range[1] - range[0]) / (src_hi - src_lo);
    span = 1.0 / scale;
    black = src_lo - (range[0] / scale);
    white = black + span;
    ends[0] = slider_of(((1.0 - white) / FOS_COLORS_END_POINT_RANGE) * 100.0);
    ends[1] = slider_of((-black / FOS_COLORS_END_POINT_RANGE) * 100.0);
    return true;
}
