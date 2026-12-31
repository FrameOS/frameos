/*
 * fos_tz_rule.c on changes nobody checked: names of any bytes and any
 * length, offsets and times at both ends of what their types hold, NaN and
 * the infinities. There is no second rule to compare with. What is held:
 *
 *   - the rule is written inside its 64 bytes, its NUL among them: it stands
 *     in an allocation of exactly that size, and so does every name, where
 *     AddressSanitizer sees a byte written or read past the end;
 *   - a rule is made of the letters, digits and marks a POSIX rule has, and
 *     one that was not cut at 63 characters has POSIX's form: a name of
 *     three letters or more or an offset in angle brackets, an offset, and
 *     for daylight time a second name, its offset where it is not an hour
 *     ahead, and two dates of a month, a week of 1 to 5, a weekday of 0 to
 *     6 and a time of day;
 *   - no change at all gives no rule;
 *   - the same changes held elsewhere, among other bytes, give the same
 *     rule.
 *
 *   cc -O1 -g -fsanitize=address,undefined -fno-sanitize-recover=all -I.. \
 *      ../fos_tz_rule.c fuzz_fos_tz_rule.c -lm -o fuzz_fos_tz_rule
 *   ./fuzz_fos_tz_rule [rounds [seed [round]]]
 *
 * backend/app/tasks/tests/test_fos_tz_rule_fuzz.py builds it so and runs it
 * for a few seconds on every pull request. After a change to the rule, run
 * it for longer by hand, with other seeds. A round is made from the seed and
 * its number alone: the third argument runs that one round again.
 *
 * WHICH rule a zone's changes give is held by lib/tests/test_tz_slice.nim.
 */
#include <float.h>
#include <math.h>
#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>

#include "fos_tz_rule.h"

#define COUNT(list) ((uint32_t)(sizeof(list) / sizeof((list)[0])))
#define PICK(list) ((list)[upto(COUNT(list) - 1)])

/* ---------------------------------------------------------------- random */

static uint64_t s_random;

static uint64_t next(void)
{
    uint64_t z = (s_random += 0x9E3779B97F4A7C15ull);
    z = (z ^ (z >> 30)) * 0xBF58476D1CE4E5B9ull;
    z = (z ^ (z >> 27)) * 0x94D049BB133111EBull;
    return z ^ (z >> 31);
}

/* 0 to `most`, both among them. */
static uint32_t upto(uint32_t most)
{
    return (uint32_t)(next() % ((uint64_t)most + 1));
}

/* 0 to 1. */
static double part(void)
{
    return (double)(next() >> 11) / 9007199254740992.0;
}

/* ------------------------------------------------- what is being asked now */

static uint64_t s_seed = 1, s_round;
static fos_tz_change_t s_changes[3];
static int s_count;

static void where(void)
{
    printf("seed %llu, round %llu (the third argument runs it alone)\n", (unsigned long long)s_seed,
           (unsigned long long)s_round);
    for (int i = 0; i < s_count; i++) {
        printf("  start %.17g offset %ld name (%ld bytes)", s_changes[i].start, (long)s_changes[i].offset,
               (long)s_changes[i].name_len);
        for (ptrdiff_t n = 0; n < s_changes[i].name_len && n < 100; n++) printf(" %02X", (uint8_t)s_changes[i].name[n]);
        printf("\n");
    }
    fflush(stdout);
}

static void fail(const char *what, const char *rule)
{
    printf("FAILED: %s\n", what);
    if (rule) printf("  the rule: \"%.64s\"\n", rule);
    where();
    exit(1);
}

#if defined(__SANITIZE_ADDRESS__)
#define FUZZ_ASAN 1
#elif defined(__has_feature)
#if __has_feature(address_sanitizer)
#define FUZZ_ASAN 1
#endif
#endif
#ifdef FUZZ_ASAN
/* The sanitizer's report says where in the C. This says for which changes. */
void __sanitizer_set_death_callback(void (*callback)(void));
#endif

/* --------------------------------------------------------------- changes */

static const int32_t k_offsets[] = {
    0,     1,     -1,     59,     60,    -60,   899,   900,        3599,       3600,           -3600,     7200, 12600,
    19800, 20700, -34200, 43200,  50400, 86399, 86400, -86400,     359999,     360000,         INT32_MAX, INT32_MAX - 1,
    INT32_MIN, INT32_MIN + 1, INT32_MIN + 59, INT32_MIN + 60, INT32_MAX - 3599, 1073741824, -1073741824,
};

static int32_t any_offset(void)
{
    switch (upto(3)) {
    case 0: return ((int32_t)upto(112) - 56) * 900; /* a quarter of an hour, to fourteen hours */
    case 1: return PICK(k_offsets);
    case 2: return (int32_t)upto(200000) - 100000;
    default: return (int32_t)(uint32_t)next();
    }
}

static double any_time(void)
{
    static const double edges[] = {
        0.0,           -0.0,           1e-9,           -1e-9,          86399.999999999, 86400.0,         -86400.0,
        -62167132800.0, -62167132801.0, -62167046400.0, 8639999999999.0, 8640000000000.0, 8640000000001.0, 8.64e15,
        2147483647.0,  2147483648.0,   -2147483649.0,  4294967296.0,   9.2233720368547758e18, -9.2233720368547758e18,
        1.8446744073709552e19, DBL_MAX, -DBL_MAX, DBL_MIN,
    };
    switch (upto(7)) {
    case 0: return PICK(edges);
    case 1: return upto(2) == 0 ? NAN : upto(1) ? INFINITY : -INFINITY;
    case 2: return (part() - 0.5) * 1.3e11; /* two thousand years either side of 1970 */
    case 3: return (part() - 0.5) * 2e13;   /* about the end of the days there is a date for */
    case 4: { /* about a midnight */
        static const double steps[] = {1.0, 1e-3, 1e-9, 1e-12, 60.0, 3600.0};
        const double day = (double)upto(100000) * 86400.0, by = (double)((int32_t)upto(4) - 2);
        return day + by * PICK(steps);
    }
    default: return 1.6e9 + part() * 4e8; /* these years */
    }
}

/* A name in an allocation of exactly its length: no NUL after it, and the
 * sanitizer's red zone where one would be. */
static void any_name(fos_tz_change_t *change)
{
    static const char *const words[] = {"CET", "CEST", "GMT", "UTC", "EST", "AEDT", "+04", "-0330", "+0530", "", "Z", "ab",
                                        "ABc", "A1C", "<x>", "\xC3\xA9t\xC3\xA9", "CET ", " CET", "C,T", "NZDT"};
    char text[96];
    uint32_t len = 0, i;
    switch (upto(5)) {
    case 0: { /* letters, to past the 63 a rule holds */
        static const uint8_t lengths[] = {3, 3, 4, 5, 8, 20, 30, 31, 32, 60, 62, 63, 64, 78, 96};
        len = PICK(lengths);
        for (i = 0; i < len; i++) text[i] = (char)((upto(1) ? 'A' : 'a') + upto(25));
        if (upto(5) == 0) text[upto(len - 1)] = (char)upto(255);
        break;
    }
    case 1: /* any bytes */
        len = upto(12);
        for (i = 0; i < len; i++) text[i] = (char)upto(255);
        break;
    default: {
        const char *word = PICK(words);
        len = (uint32_t)strlen(word);
        memcpy(text, word, len);
    }
    }
    char *name = malloc(len ? len : 1);
    if (!name) fail("no memory for a name", NULL);
    if (len) memcpy(name, text, len);
    change->name = name;
    change->name_len = (ptrdiff_t)len;
}

/* Up to three changes: a zone that goes back and forth as tzdata's do, or
 * any three. */
static void any_changes(void)
{
    static const uint8_t counts[] = {0, 1, 1, 2, 3, 3, 3, 3, 3, 3};
    static const int32_t aheads[] = {3600, 3600, 3600, 3600, 1800, 7200, -3600, 900, 1};
    static const double steps[] = {0.0, 1.0, -1.0, 370.0 * 86400.0, 370.0 * 86400.0 + 1.0, 3600.0, 1e15};
    s_count = PICK(counts);
    /* Tidy: the first and the third change of one offset, the second of
     * another, which is what makes a rule with daylight time. */
    const int tidy = upto(2) != 0;
    double at = any_time();
    const int32_t first = any_offset();
    const int64_t ahead = (int64_t)first + PICK(aheads);
    const int32_t other = upto(3) && ahead >= INT32_MIN && ahead <= INT32_MAX ? (int32_t)ahead : any_offset();
    for (int i = 0; i < s_count; i++) {
        s_changes[i].start = at;
        s_changes[i].offset = tidy ? (i == 1 ? other : first) : any_offset();
        any_name(&s_changes[i]);
        switch (upto(5)) {
        case 0: at = any_time(); break;
        case 1: at += part() * 800.0 * 86400.0; break; /* to past the 370 days of a year's rule */
        case 2: at += PICK(steps); break;
        default: at += (150.0 + part() * 70.0) * 86400.0; /* half a year */
        }
    }
}

/* ---------------------------------------------------------------- checks */

static uint64_t s_asked, s_none, s_plain, s_daylight, s_cut;

static const char *name_of(const char *p)
{
    int n = 0;
    if (*p == '<') {
        p++;
        if (*p != '+' && *p != '-') return NULL;
        for (p++; *p >= '0' && *p <= '9'; p++) n++;
        return n >= 2 && *p == '>' ? p + 1 : NULL;
    }
    for (; (*p >= 'A' && *p <= 'Z') || (*p >= 'a' && *p <= 'z'); p++) n++;
    return n >= 3 ? p : NULL;
}

/* A number of `least` digits or more, `most` at the most. */
static const char *number_of(const char *p, int least, uint32_t most)
{
    uint64_t value = 0;
    int n = 0;
    if (!p) return NULL;
    for (; *p >= '0' && *p <= '9' && n < 12; p++, n++) value = value * 10 + (uint64_t)(*p - '0');
    return n >= least && value <= most ? p : NULL;
}

/* Hours, or hours and two digits of minutes. */
static const char *clock_of(const char *p, uint32_t most_hours)
{
    p = number_of(p, 1, most_hours);
    if (p && *p == ':') {
        const char *end = number_of(p + 1, 2, 59);
        return end == p + 3 ? end : NULL;
    }
    return p;
}

static const char *offset_of(const char *p)
{
    if (*p == '-') p++;
    return clock_of(p, UINT32_MAX / 3600);
}

static const char *date_of(const char *p)
{
    if (!p || p[0] != ',' || p[1] != 'M') return NULL;
    p = number_of(p + 2, 1, 12); /* 0 for a change before the year 0, as chrono has it */
    if (!p || *p != '.') return NULL;
    p = number_of(p + 1, 1, 5);
    if (!p || p[-1] == '0' || *p != '.') return NULL;
    p = number_of(p + 1, 1, 6);
    if (p && *p == '/') p = clock_of(p + 1, 23);
    return p;
}

static int posix(const char *rule)
{
    const char *p = name_of(rule);
    if (!p) return 0;
    p = offset_of(p);
    if (!p) return 0;
    if (!*p) return 1;
    p = name_of(p);
    if (!p) return 0;
    if (*p != ',') p = offset_of(p);
    p = date_of(date_of(p));
    return p && !*p;
}

static void check(void)
{
    /* The changes, the names and the rule each in an allocation of exactly
     * their size. A read of a change that is not there (the second and third
     * of fewer than three) is the sanitizer's to find too. */
    fos_tz_change_t *changes = malloc(s_count ? (size_t)s_count * sizeof(*changes) : 1);
    char *rule = malloc(FOS_TZ_RULE_MAX);
    if (!changes || !rule) fail("no memory for the changes", NULL);
    if (s_count) memcpy(changes, s_changes, (size_t)s_count * sizeof(*changes));
    memset(rule, 0x55, FOS_TZ_RULE_MAX);
    fos_tz_posix_rule(changes, s_count, rule);
    const char *end = memchr(rule, 0, FOS_TZ_RULE_MAX);
    if (!end) fail("a rule with no end in its 64 bytes", NULL);
    const size_t len = (size_t)(end - rule);

    for (size_t i = 0; i < len; i++) {
        const char c = rule[i];
        if (!((c >= 'A' && c <= 'Z') || (c >= 'a' && c <= 'z') || (c >= '0' && c <= '9') || (c && strchr("<>+-,./:", c))))
            fail("a character no POSIX rule has", rule);
    }
    if (s_count == 0 && len) fail("a rule from no change at all", rule);
    if (len && len < FOS_TZ_RULE_MAX - 1 && !posix(rule)) fail("a rule that is not of POSIX's form", rule);

    /* The same changes in a table of three, their names among other bytes,
     * the rule with bytes after it that must stay as they are. */
    fos_tz_change_t others[3];
    char *held[3] = {NULL, NULL, NULL};
    char wide[FOS_TZ_RULE_MAX + 16];
    memset(others, 0, sizeof(others));
    for (int i = 0; i < s_count; i++) {
        const uint32_t before = upto(6), after = 1 + upto(6);
        const size_t n = (size_t)s_changes[i].name_len;
        held[i] = malloc(before + n + after);
        if (!held[i]) fail("no memory for a name", NULL);
        for (size_t k = 0; k < before + n + after; k++) held[i][k] = (char)next();
        if (n) memcpy(held[i] + before, s_changes[i].name, n);
        others[i] = s_changes[i];
        others[i].name = held[i] + before;
    }
    memset(wide, 0x5A, sizeof(wide));
    fos_tz_posix_rule(others, s_count, wide);
    for (size_t i = FOS_TZ_RULE_MAX; i < sizeof(wide); i++)
        if (wide[i] != 0x5A) fail("a byte written after the rule's 64", rule);
    if (!memchr(wide, 0, FOS_TZ_RULE_MAX) || strcmp(wide, rule)) fail("other bytes around the names changed the rule", rule);

    s_asked++;
    if (!len) s_none++;
    else if (len == FOS_TZ_RULE_MAX - 1) s_cut++;
    else if (strchr(rule, ',')) s_daylight++;
    else s_plain++;
    for (int i = 0; i < s_count; i++) free(held[i]);
    free(rule);
    free(changes);
}

static void one(uint64_t round)
{
    s_round = round;
    s_random = s_seed * 0x9E3779B97F4A7C15ull + round;
    next();
    any_changes();
    check();
    for (int i = 0; i < s_count; i++) free((void *)s_changes[i].name);
    s_count = 0;
}

int main(int argc, char **argv)
{
    const uint64_t rounds = argc > 1 ? strtoull(argv[1], NULL, 10) : 1000000;
    if (argc > 2) s_seed = strtoull(argv[2], NULL, 10);
#ifdef FUZZ_ASAN
    __sanitizer_set_death_callback(where);
#endif
    if (argc > 3) {
        one(strtoull(argv[3], NULL, 10));
    } else {
        for (uint64_t round = 0; round < rounds; round++) one(round);
    }
    printf("seed %llu: %llu asked, %llu rules of one name, %llu with daylight time, %llu cut at 63, %llu none\n",
           (unsigned long long)s_seed, (unsigned long long)s_asked, (unsigned long long)s_plain,
           (unsigned long long)s_daylight, (unsigned long long)s_cut, (unsigned long long)s_none);
    /* A run that never made a rule of some kind tested nothing of it. */
    if (argc <= 3 && rounds >= 20000 && !(s_plain && s_daylight && s_cut && s_none)) {
        printf("FAILED: the changes made here no longer reach every kind of rule\n");
        return 1;
    }
    printf("OK: every rule inside its 64 bytes\n");
    return 0;
}
