/* Is libm's public name the same number as the function under it?
 *
 * newlib's `pow`, `sqrt`, `log` and the like are wrappers: each calls
 * `__ieee754_pow` (and so on), then looks at the argument and the result
 * again to set errno. The ESP32-S3 image links the names straight to the
 * functions (CMakeLists.txt, FOS_LIBM_NAMES), which is right only while a
 * wrapper changes nothing but errno. This program asks newlib itself: every
 * name of that list against the function under it, on the values where a
 * wrapper has a branch (zeros, ones, infinities, NaN, the ends of a domain,
 * where exp overflows and underflows, integers odd and even, subnormals) and
 * on random ones.
 *
 * It is no host test: the answer is the toolchain's newlib's, so it is built
 * with the firmware's compiler and run under ESP-IDF's QEMU (the firmware
 * job's QEMU leg does, ci_build_image.sh):
 *
 *   xtensa-esp32s3-elf-gcc -O2 -fno-builtin -specs=sim.elf.specs \
 *       -specs=sys.qemu.specs libm_names.c -o libm_names.elf -lm
 *   qemu-system-xtensa -machine esp32s3 -nographic -semihosting \
 *       -kernel libm_names.elf
 *
 * The last line it prints is `libm_names: ... different 0` when the names
 * may be linked that way. Two results that are both NaN count as the same
 * number: `log`, `log10` and `sqrt` of minus infinity are a NaN of the other
 * sign under the wrapper, which no caller can tell (QuickJS keeps one NaN,
 * and the formatter writes no sign for one).
 *
 * -DFOS_LIBM_RANDOM=2000000 is the long run (40 million pairs, five minutes).
 */
#include <math.h>
#include <stdint.h>
#include <stdio.h>
#include <string.h>

/* The list. test_esp32_libm_names.py holds it to CMakeLists.txt's. */
#define FOS_LIBM_DOUBLE_1(X) X(acos) X(asin) X(acosh) X(atanh) X(cosh) X(sinh) X(exp) X(log) X(log10) X(sqrt)
#define FOS_LIBM_DOUBLE_2(X) X(pow) X(fmod) X(hypot) X(atan2)
#define FOS_LIBM_FLOAT_1(X) X(acosf) X(asinf) X(expf)
#define FOS_LIBM_FLOAT_2(X) X(atan2f)

#ifndef FOS_LIBM_RANDOM
#define FOS_LIBM_RANDOM 20000
#endif

#define DECLARE_D1(name) double __ieee754_##name(double);
#define DECLARE_D2(name) double __ieee754_##name(double, double);
#define DECLARE_F1(name) float __ieee754_##name(float);
#define DECLARE_F2(name) float __ieee754_##name(float, float);
FOS_LIBM_DOUBLE_1(DECLARE_D1)
FOS_LIBM_DOUBLE_2(DECLARE_D2)
FOS_LIBM_FLOAT_1(DECLARE_F1)
FOS_LIBM_FLOAT_2(DECLARE_F2)

static uint64_t bits(double v) {
    uint64_t b;
    memcpy(&b, &v, 8);
    return b;
}
static uint32_t bitsf(float v) {
    uint32_t b;
    memcpy(&b, &v, 4);
    return b;
}
static double from(uint64_t b) {
    double v;
    memcpy(&v, &b, 8);
    return v;
}
static float fromf(uint32_t b) {
    float v;
    memcpy(&v, &b, 4);
    return v;
}

static uint64_t seed = 0x9E3779B97F4A7C15ull;
static uint64_t rnd(void) {
    seed ^= seed << 13;
    seed ^= seed >> 7;
    seed ^= seed << 17;
    return seed;
}

/* Where a wrapper has a branch, and around it. */
static const double special[] = {
    0.0, -0.0, 4.9406564584124654e-324, -4.9406564584124654e-324, 2.2250738585072014e-308, -2.2250738585072014e-308,
    1e-310, -1e-310, 1e-300, -1e-300, 1e-20, -1e-20, 1e-5, -1e-5, 0.25, -0.25, 0.3, -0.3, 0.5, -0.5,
    0.99999999999999989, -0.99999999999999989, 1.0, -1.0, 1.0000000000000002, -1.0000000000000002, 1.5, -1.5, 2.0, -2.0,
    2.5, -2.5, 3.0, -3.0, 3.141592653589793, -3.141592653589793, 10.0, -10.0, 100.0, -100.0, 1023.0, 1024.0, 1025.0,
    -1023.0, -1024.0, -1025.0, 709.0, 709.78271289338397, 709.78271289338409, 710.0, -708.0, -745.13321910194111,
    -745.13321910194122, -746.0, 1074.0, -1074.0, -1075.0, 2147483647.0, -2147483648.0, 4294967295.0, 4294967296.0,
    9007199254740991.0, 9007199254740992.0, 9007199254740993.0, -9007199254740991.0, 1e22, -1e22, 1e100, -1e100, 1e300,
    -1e300, 1.7976931348623157e308, -1.7976931348623157e308, 1.0 / 0.0, -1.0 / 0.0, 0.0 / 0.0};
#define SPECIALS (sizeof(special) / sizeof(special[0]))

static double pick(int i) {
    switch (i % 5) {
        case 0: return from(rnd());                                          /* any bits at all */
        case 1: return (double)(int64_t)(rnd() % 2001) - 1000.0;             /* small integers */
        case 2: return ((double)(rnd() % 2000001) - 1000000.0) / 1000.0;     /* thousandths */
        case 3: return ((double)(rnd() >> 11) / 9007199254740992.0) * 2 - 1; /* inside (-1, 1) */
        default: return ((double)(rnd() >> 11) / 9007199254740992.0) * 1500 - 750;
    }
}
static float pickf(int i) { return (i & 1) ? fromf((uint32_t)rnd()) : (float)pick(i); }

static long same, different;

static void hold(const char *name, double x, double y, double named, double under) {
    if (bits(named) == bits(under) || (named != named && under != under)) {
        same++;
    } else if (different++ < 40) {
        printf("libm_names: %s(%.17g, %.17g) is %.17g, the function under it %.17g\n", name, x, y, named, under);
    }
}
static void holdf(const char *name, float x, float y, float named, float under) {
    if (bitsf(named) == bitsf(under) || (named != named && under != under)) {
        same++;
    } else if (different++ < 40) {
        printf("libm_names: %s(%.9g, %.9g) is %.9g, the function under it %.9g\n", name, (double)x, (double)y, (double)named,
               (double)under);
    }
}

#define RUN_D1(name)                                                                                    \
    for (unsigned i = 0; i < SPECIALS; i++) hold(#name, special[i], 0, name(special[i]), __ieee754_##name(special[i])); \
    for (int i = 0; i < FOS_LIBM_RANDOM; i++) {                                                         \
        double x = pick(i);                                                                             \
        hold(#name, x, 0, name(x), __ieee754_##name(x));                                                \
    }
#define RUN_D2(name)                                                                                    \
    for (unsigned i = 0; i < SPECIALS; i++)                                                             \
        for (unsigned j = 0; j < SPECIALS; j++)                                                         \
            hold(#name, special[i], special[j], name(special[i], special[j]), __ieee754_##name(special[i], special[j])); \
    for (int i = 0; i < FOS_LIBM_RANDOM; i++) {                                                         \
        double x = pick(i), y = pick((int)(rnd() % 5));                                                 \
        hold(#name, x, y, name(x, y), __ieee754_##name(x, y));                                          \
    }                                                                                                   \
    for (int i = 0; i < FOS_LIBM_RANDOM / 4; i++) {                                                     \
        double x = special[rnd() % SPECIALS], y = pick(i);                                              \
        hold(#name, x, y, name(x, y), __ieee754_##name(x, y));                                          \
        hold(#name, y, x, name(y, x), __ieee754_##name(y, x));                                          \
    }
#define RUN_F1(name)                                                                                    \
    for (unsigned i = 0; i < SPECIALS; i++) {                                                           \
        float x = (float)special[i];                                                                    \
        holdf(#name, x, 0, name(x), __ieee754_##name(x));                                               \
    }                                                                                                   \
    for (int i = 0; i < FOS_LIBM_RANDOM; i++) {                                                         \
        float x = pickf(i);                                                                             \
        holdf(#name, x, 0, name(x), __ieee754_##name(x));                                               \
    }
#define RUN_F2(name)                                                                                    \
    for (unsigned i = 0; i < SPECIALS; i++)                                                             \
        for (unsigned j = 0; j < SPECIALS; j++) {                                                       \
            float x = (float)special[i], y = (float)special[j];                                         \
            holdf(#name, x, y, name(x, y), __ieee754_##name(x, y));                                     \
        }                                                                                               \
    for (int i = 0; i < FOS_LIBM_RANDOM; i++) {                                                         \
        float x = pickf(i), y = pickf(i >> 1);                                                          \
        holdf(#name, x, y, name(x, y), __ieee754_##name(x, y));                                         \
    }

int main(void) {
    FOS_LIBM_DOUBLE_1(RUN_D1)
    FOS_LIBM_DOUBLE_2(RUN_D2)
    FOS_LIBM_FLOAT_1(RUN_F1)
    FOS_LIBM_FLOAT_2(RUN_F2)
    printf("libm_names: same %ld, different %ld\n", same, different);
    return different != 0;
}
