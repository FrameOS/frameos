/*
 * Host tests for fos_strtod.c: its strtod reads what the C library's reads,
 * the value bit for bit and the end at the same character, for numbers as
 * they are written by hand, as JSON has them, as printf writes a double
 * (%.17g, %g, %e, %a), for random digit strings and for the edges of the
 * range; and errno is newlib's. No IDF, no mocks.
 *
 * Build and run (from the repository's root):
 *
 *   cc -std=c11 -O2 -w -D_GNU_SOURCE -c frameos/quickjs/dtoa.c -o /tmp/qjs_dtoa.o
 *   cc -std=c11 -O2 -w -D_GNU_SOURCE -c frameos/quickjs/cutils.c -o /tmp/qjs_cutils.o
 *   cc -std=c11 -Wall -Wextra -Werror -O2 -Iembedded/esp32/main -Iframeos \
 *      embedded/esp32/main/fos_strtod.c embedded/esp32/main/tests/test_fos_strtod.c \
 *      /tmp/qjs_dtoa.o /tmp/qjs_cutils.o -lm -o /tmp/test_fos_strtod && /tmp/test_fos_strtod
 *
 * (.github/workflows/e2e-docker.yml runs exactly that in CI.)
 */
#include <errno.h>
#include <math.h>
#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>

double __wrap_strtod(const char *str, char **end);

static int failures = 0;
static int checks = 0;

static uint64_t bits(double d)
{
    uint64_t u;
    memcpy(&u, &d, sizeof u);
    return u;
}

/* The same value (any NaN is a NaN) and the same end as the C library. */
static void same(const char *text)
{
    char *want_end = NULL, *got_end = NULL;
    double want = strtod(text, &want_end);
    double got = __wrap_strtod(text, &got_end);
    checks++;
    int value_ok = (want != want) ? (got != got) : bits(want) == bits(got);
    if (!value_ok || want_end != got_end) {
        failures++;
        if (failures <= 20)
            printf("FAIL \"%s\": want %.17g end %d, got %.17g end %d\n", text, want, (int)(want_end - text), got,
                   (int)(got_end - text));
    }
}

static void range(const char *text, int want_errno)
{
    errno = 0;
    (void)__wrap_strtod(text, NULL);
    checks++;
    if (errno != want_errno) {
        failures++;
        printf("FAIL \"%s\": errno %d, want %d\n", text, errno, want_errno);
    }
}

static uint64_t seed = 0x9E3779B97F4A7C15ull;
static uint64_t next(void)
{
    seed ^= seed << 13;
    seed ^= seed >> 7;
    seed ^= seed << 17;
    return seed;
}

int main(void)
{
    static const char *const written[] = {
        "0", "-0", "+0", "1", "-1", "42", "3.14", "-3.14", ".5", "-.5", "5.", "5.e3", "1e3", "1E3", "1e+3", "1e-3",
        "1.5e300", "1e308", "1.7976931348623157e308", "1.7976931348623159e308", "1e309", "-1e309", "2.2250738585072014e-308",
        "2.2250738585072011e-308", "4.9406564584124654e-324", "2.4703282292062328e-324", "2.4703282292062327e-324",
        "1e-400", "0e999999", "0.0000000000000000000000000000000000001", "123456789012345678901234567890",
        "0.1", "0.2", "0.3", "0.30000000000000004", "9007199254740993", "9007199254740992.5", "1.00000000000000011102230246251565404236316680908203125",
        "1.00000000000000011102230246251565404236316680908203124",
        "", " ", "abc", "-", "+", ".", "-.", "e5", ".e5", "1e", "1e+", "1e-", "1ex", "1.e", "1.5e+x", "12abc", "1.2.3", "1..2",
        "  12", "\t\n 7.5 rest", "  -  1", "+-1", "--1", "1,5", "1_000",
        "inf", "INF", "-inf", "+Infinity", "infinity", "infinit", "infx", "nan", "NAN", "-nan", "nan(123)", "nan(", "nan()x",
        "0x10", "0X1F", "0x1.8p3", "0x1p-2", "-0xA.8", "0x", "0xg", "0x1p", "0x1p+", "0x.", "1e5x", "0e", "00012.5000",
        "1e0000000000000000000000000000001", "1e-0000000000000000000000000000001", "100000000000000000000000000000000000000000e-40",
    };
    for (size_t i = 0; i < sizeof written / sizeof written[0]; i++) same(written[i]);

    /* What printf writes of a double, read back. */
    char text[512];
    for (int i = 0; i < 200000; i++) {
        uint64_t u = next();
        double d;
        memcpy(&d, &u, sizeof d);
        if (d != d || d - d != 0) continue;
        static const char *const formats[] = {"%.17g", "%g", "%.3e", "%a", "%.15g", "%.20e"};
        snprintf(text, sizeof text, formats[i % 6], d);
        same(text);
    }
    /* Digit strings as a hand or a feed writes them. */
    for (int i = 0; i < 200000; i++) {
        size_t n = 0;
        if (next() % 4 == 0) text[n++] = '-';
        int whole = (int)(next() % 25), part = (int)(next() % 25);
        for (int k = 0; k < whole; k++) text[n++] = (char)('0' + next() % 10);
        if (part > 0 || next() % 3 == 0) text[n++] = '.';
        for (int k = 0; k < part; k++) text[n++] = (char)('0' + next() % 10);
        if (next() % 2 == 0) n += (size_t)snprintf(text + n, sizeof text - n, "e%d", (int)(next() % 700) - 350);
        if (next() % 5 == 0) text[n++] = "x e.,p"[next() % 6];
        text[n] = '\0';
        same(text);
    }
    /* Halfway cases, written whole: the midpoint of two neighbouring
     * doubles (an odd number of 54 bits), as it is and divided by a power
     * of ten, and the numbers one in the last digit to each side of it.
     * Whole numbers alone make them, so every host makes the same ones. */
    for (int i = 0; i < 20000; i++) {
        uint64_t mid = ((next() & 0x000FFFFFFFFFFFFFull) | 0x0010000000000000ull) * 2 + 1;
        int shift = (int)(next() % 11), places = (int)(next() % 20);
        /* mid * 2^shift, at most 64 bits; then a point `places` digits in:
         * no longer a midpoint, and near none (a hand's number). */
        uint64_t whole = mid << shift;
        for (int side = -1; side <= 1; side++) {
            char digits[32];
            int count = snprintf(digits, sizeof digits, "%llu", (unsigned long long)(whole + (uint64_t)side));
            if (places == 0) snprintf(text, sizeof text, "%s", digits);
            else if (places < count) snprintf(text, sizeof text, "%.*s.%s", count - places, digits, digits + count - places);
            else snprintf(text, sizeof text, "0.%0*d%s", places - count, 0, digits);
            same(text);
            snprintf(text, sizeof text, "%se%d", digits, (int)(next() % 40) - 20);
            same(text);
        }
    }

    /* The one known difference (fos_strtod.c): 54 digits, one past a
     * midpoint in the last. The C library rounds up, js_atod kept 38 digits
     * and saw the midpoint. Held here so a change of it is seen. */
    checks++;
    if (__wrap_strtod("1.00000000000000011102230246251565404236316680908203126", NULL) != 1.0) {
        failures++;
        printf("FAIL: the 54-digit number past a midpoint reads another way now\n");
    }

    range("1", 0);
    range("1e308", 0);
    range("1e309", ERANGE);
    range("-1e309", ERANGE);
    range("1e-400", ERANGE);
    range("4.9406564584124654e-324", ERANGE); /* newlib: a subnormal result too */
    range("0", 0);
    range("0e-999", 0);
    range("inf", 0);
    range("abc", 0);

    printf("%d checks, %d failures\n", checks, failures);
    return failures == 0 ? 0 : 1;
}
