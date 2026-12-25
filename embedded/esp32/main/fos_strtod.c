/*
 * strtod and atof, on QuickJS's js_atod.
 *
 * The linker routes every strtod here (-Wl,--wrap, main/CMakeLists.txt):
 * Nim's parseFloat, cJSON's numbers, the settings and the console. newlib's
 * own is 7.8 KB with the big-number arithmetic behind it (_strtod_l,
 * __gethex and mprec), and QuickJS's reader of a number is in the image
 * anyway: exact like newlib's, with its 216 bytes of scratch on the stack
 * and nothing from the heap.
 *
 * What a caller gets is what newlib gave: white space skipped, a sign, a
 * decimal or a hexadecimal number ("0x1.8p3"), "inf" / "infinity" and
 * "nan" / "nan(...)" in any case, the end at the first character that is no
 * part of the number (before an exponent with no digits: "1e" is 1 and
 * "e"), nothing read as 0 with the end at the start, and ERANGE for a
 * result that overflowed, came out subnormal or underflowed to zero.
 * No locale: the decimal point is a dot.
 *
 * Two things newlib did are not done:
 *   - js_atod reads the first 38 significant digits of a decimal number and
 *     works in 128 bits, so a number written longer than that, within its
 *     38th digit of the midpoint of two doubles, may round the other way.
 *     Every double printf writes, at any precision that reads back, is read
 *     exactly, and so is an exact midpoint (the test reads 200,000 of the
 *     first and 120,000 numbers at and beside the second).
 *   - a hexadecimal number with no digit before its point ("0x.8") is 0,
 *     ending at the x.
 *
 * Host test: main/tests/test_fos_strtod.c.
 */
#include <errno.h>
#include <math.h>
#include <stddef.h>
#include <stdint.h>
#include <string.h>

#include "quickjs/dtoa.h"

double __wrap_strtod(const char *str, char **end);

static int lower(int c)
{
    return (c >= 'A' && c <= 'Z') ? c + 32 : c;
}

static int digit_in(int c, int hex)
{
    if (c >= '0' && c <= '9') return 1;
    c = lower(c);
    return hex && c >= 'a' && c <= 'f';
}

/* How many of `word`'s letters `at` starts with, in any case. */
static size_t starts(const char *at, const char *word)
{
    size_t n = 0;
    while (word[n] != '\0' && lower((unsigned char)at[n]) == word[n]) n++;
    return word[n] == '\0' ? n : 0;
}

double __wrap_strtod(const char *str, char **end)
{
    const char *at = str;
    while (*at == ' ' || (*at >= '\t' && *at <= '\r')) at++;
    const char *number = at;
    int negative = *at == '-';
    if (*at == '-' || *at == '+') at++;

    double value = 0.0;
    const char *stop = str;
    size_t n;
    if ((n = starts(at, "inf")) != 0) {
        size_t whole = starts(at, "infinity");
        stop = at + (whole != 0 ? whole : n);
        value = negative ? -HUGE_VAL : HUGE_VAL;
    } else if ((n = starts(at, "nan")) != 0) {
        stop = at + n;
        if (*stop == '(') {
            const char *close = stop + 1;
            while (digit_in((unsigned char)*close, 1) || (lower((unsigned char)*close) >= 'g' && lower((unsigned char)*close) <= 'z') ||
                   *close == '_')
                close++;
            if (*close == ')') stop = close + 1;
        }
        value = NAN;
    } else {
        /* The number's own extent, as C spells one: js_atod reads the same
         * but gives up on an exponent with no digits, where C ends the
         * number before it. */
        int hex = at[0] == '0' && lower((unsigned char)at[1]) == 'x' && digit_in((unsigned char)at[2], 1);
        const char *p = at + (hex ? 2 : 0);
        int digits = 0, nonzero = 0;
        for (; digit_in((unsigned char)*p, hex); p++) digits++, nonzero |= *p != '0';
        if (*p == '.') {
            const char *q = p + 1;
            int more = 0;
            for (; digit_in((unsigned char)*q, hex); q++) more++, nonzero |= *q != '0';
            if (digits + more > 0) p = q, digits += more;
        }
        if (digits == 0) {
            if (end != NULL) *end = (char *)str;
            return 0.0;
        }
        int dangling = 0;
        if (lower((unsigned char)*p) == (hex ? 'p' : 'e')) {
            const char *q = p + 1;
            if (*q == '-' || *q == '+') q++;
            if (digit_in((unsigned char)*q, 0)) {
                while (digit_in((unsigned char)*q, 0)) q++;
                p = q;
            } else {
                dangling = 1;
            }
        }
        stop = p;

        JSATODTempMem scratch;
        if (!dangling) {
            value = js_atod(number, NULL, 0, 0, &scratch);
        } else {
            /* Rare: the mantissa alone, from a copy that ends where it does. */
            char copy[64];
            size_t length = (size_t)(stop - number);
            if (length >= sizeof(copy)) length = sizeof(copy) - 1;
            memcpy(copy, number, length);
            copy[length] = '\0';
            value = js_atod(copy, NULL, 0, 0, &scratch);
        }
        if (value != value) value = 0.0;
        double size = value < 0 ? -value : value;
        if (size == HUGE_VAL || (nonzero && size < 2.2250738585072014e-308)) errno = ERANGE;
    }
    if (end != NULL) *end = (char *)stop;
    return value;
}
