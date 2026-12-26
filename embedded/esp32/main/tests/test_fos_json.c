/*
 * Host tests for fos_json.h: each helper is held to the cJSON calls it
 * stands for, written out here as they were at every place that read or
 * wrote a field, over every kind of value a field can have.
 *
 * Build and run (from embedded/esp32/, with ESP-IDF's cJSON):
 *
 *   cc -std=c11 -Wall -Wextra -Werror -O2 -Imain -I$IDF_PATH/components/json/cJSON \
 *      $IDF_PATH/components/json/cJSON/cJSON.c main/tests/test_fos_json.c \
 *      -lm -o /tmp/test_fos_json && /tmp/test_fos_json
 *
 * (backend/app/tasks/tests/test_esp32_json.py does exactly that where there
 * is an ESP-IDF checkout.)
 */
#include <limits.h>
#include <stdint.h>
#include <stdio.h>
#include <string.h>
#include <time.h>

#include "fos_json.h"

static int g_failures = 0;
static int g_checks = 0;

#define CHECK(cond, ...)                                                       \
    do {                                                                       \
        g_checks++;                                                            \
        if (!(cond)) {                                                         \
            g_failures++;                                                      \
            printf("FAIL %s:%d: ", __func__, __LINE__);                        \
            printf(__VA_ARGS__);                                               \
            printf("\n");                                                      \
        }                                                                      \
    } while (0)

/* A field `k` of every kind, no field, and what is no object at all. */
static const char *const DOCS[] = {
    "{}",
    "{\"other\":1}",
    "{\"k\":null}",
    "{\"k\":true}",
    "{\"k\":false}",
    "{\"k\":0}",
    "{\"k\":1}",
    "{\"k\":-1}",
    "{\"k\":4.999}",
    "{\"k\":5}",
    "{\"k\":5.5}",
    "{\"k\":100}",
    "{\"k\":100.5}",
    "{\"k\":65535}",
    "{\"k\":65536}",
    "{\"k\":2147483647}",
    "{\"k\":2147483648}",
    "{\"k\":-2147483649}",
    "{\"k\":1e300}",
    "{\"k\":-1e300}",
    "{\"k\":\"\"}",
    "{\"k\":\"text\"}",
    "{\"k\":\"5\"}",
    "{\"k\":[]}",
    "{\"k\":[1,2]}",
    "{\"k\":{}}",
    "{\"k\":{\"k\":7}}",
    "{\"K\":\"another case\"}",
    "[1,2]",
    "[{\"k\":1}]",
    "\"k\"",
    "7",
    "true",
    "null",
};
#define DOC_COUNT (sizeof(DOCS) / sizeof(DOCS[0]))

static void test_reads(void)
{
    static const int ranges[][2] = {{5, 100}, {0, 100}, {1, 65535}, {-100, 100}, {0, 0}, {10, 5}};
    /* One more turn than there are documents: the last is no object, NULL. */
    for (size_t i = 0; i <= DOC_COUNT; i++) {
        const char *text = i < DOC_COUNT ? DOCS[i] : "(NULL)";
        cJSON *doc = i < DOC_COUNT ? cJSON_Parse(DOCS[i]) : NULL;
        CHECK(i == DOC_COUNT || doc != NULL, "%s does not parse", text);
        cJSON *item = cJSON_GetObjectItem(doc, "k");

        CHECK(fos_json_object(doc, "k") == (cJSON_IsObject(item) ? item : NULL), "object of %s", text);
        CHECK(fos_json_array(doc, "k") == (cJSON_IsArray(item) ? item : NULL), "array of %s", text);
        CHECK(fos_json_number(doc, "k") == (cJSON_IsNumber(item) ? item : NULL), "number of %s", text);
        CHECK(fos_json_str(doc, "k") == (cJSON_IsString(item) ? item->valuestring : NULL), "str of %s", text);
        CHECK(fos_json_str(doc, "k") == cJSON_GetStringValue(item), "str as cJSON_GetStringValue of %s", text);
        CHECK(fos_json_true(doc, "k") == (bool)cJSON_IsTrue(item), "true of %s", text);
        CHECK(fos_json_bool(doc, "k") == (cJSON_IsBool(item) ? (cJSON_IsTrue(item) ? 1 : 0) : -1), "bool of %s",
              text);
        const int fallbacks[] = {-1, 0, 600};
        for (size_t f = 0; f < 3; f++) {
            CHECK(fos_json_int(doc, "k", fallbacks[f]) == (cJSON_IsNumber(item) ? item->valueint : fallbacks[f]),
                  "int of %s, fallback %d", text, fallbacks[f]);
        }
        for (size_t r = 0; r < sizeof(ranges) / sizeof(ranges[0]); r++) {
            const int lo = ranges[r][0], hi = ranges[r][1];
            const bool in = cJSON_IsNumber(item) && item->valuedouble >= lo && item->valuedouble <= hi;
            double out = -12345.5;
            CHECK(fos_json_number_in(doc, "k", lo, hi, &out) == in, "%s in %d..%d", text, lo, hi);
            CHECK(out == (in ? item->valuedouble : -12345.5), "%s in %d..%d: the value", text, lo, hi);
        }
        /* A key that is not there, in every document. */
        CHECK(fos_json_object(doc, "absent") == NULL && fos_json_array(doc, "absent") == NULL &&
                  fos_json_number(doc, "absent") == NULL && fos_json_str(doc, "absent") == NULL &&
                  !fos_json_true(doc, "absent") && fos_json_bool(doc, "absent") == -1 &&
                  fos_json_int(doc, "absent", 42) == 42,
              "an absent key of %s", text);
        cJSON_Delete(doc);
    }
}

/* What cJSON_AddNumberToObject writes for the value as a double, and what the
 * helper wrote. */
static bool same_text(cJSON *with_helper, double value)
{
    cJSON *plain = cJSON_CreateObject();
    cJSON_AddNumberToObject(plain, "n", value);
    char *a = cJSON_PrintUnformatted(with_helper);
    char *b = cJSON_PrintUnformatted(plain);
    const cJSON *x = cJSON_GetObjectItem(with_helper, "n");
    const cJSON *y = cJSON_GetObjectItem(plain, "n");
    bool same = a != NULL && b != NULL && strcmp(a, b) == 0 && x != NULL && y != NULL &&
                x->valuedouble == y->valuedouble && x->valueint == y->valueint;
    if (!same) printf("  helper %s, cJSON %s\n", a ? a : "(null)", b ? b : "(null)");
    cJSON_free(a);
    cJSON_free(b);
    cJSON_Delete(plain);
    cJSON_Delete(with_helper);
    return same;
}

/* fos_json_add_number(object, "n", value) against cJSON's own with the value
 * as the double C makes of it. */
#define CHECK_ADD(value)                                                       \
    do {                                                                       \
        cJSON *object = cJSON_CreateObject();                                  \
        CHECK(fos_json_add_number(object, "n", value) != NULL, "add " #value); \
        CHECK(same_text(object, (double)(value)), "the number of " #value);    \
    } while (0)

static void test_writes(void)
{
    const int ints[] = {INT_MIN, -65536, -1, 0, 1, 22, 400, 8443, 65535, INT_MAX};
    for (size_t i = 0; i < sizeof(ints) / sizeof(ints[0]); i++) CHECK_ADD(ints[i]);
    const uint32_t words[] = {0, 1, 2147483647u, 2147483648u, 4294967295u};
    for (size_t i = 0; i < sizeof(words) / sizeof(words[0]); i++) CHECK_ADD(words[i]);
    const size_t sizes[] = {0, 4096, 3604480, (size_t)3 << 30, (size_t)-1};
    for (size_t i = 0; i < sizeof(sizes) / sizeof(sizes[0]); i++) CHECK_ADD(sizes[i]);
    const int64_t longs[] = {INT64_MIN, -9007199254740993LL, -4294967296LL, -1, 0, 1766700000LL,
                             4294967296LL, 9007199254740993LL, INT64_MAX};
    for (size_t i = 0; i < sizeof(longs) / sizeof(longs[0]); i++) CHECK_ADD(longs[i]);
    const long plain_longs[] = {LONG_MIN, -1, 0, 524288, LONG_MAX};
    for (size_t i = 0; i < sizeof(plain_longs) / sizeof(plain_longs[0]); i++) CHECK_ADD(plain_longs[i]);
    const uint64_t big[] = {0, 4294967296ULL, 9223372036854775808ULL, UINT64_MAX};
    for (size_t i = 0; i < sizeof(big) / sizeof(big[0]); i++) CHECK_ADD(big[i]);

    /* The narrow types the shell's structs hold, each at its ends. */
    const uint8_t u8 = 255;
    const int8_t i8 = -128;
    const uint16_t u16 = 65535;
    const int16_t i16 = -32768;
    const bool flag = true;
    const time_t when = (time_t)1766700000;
    CHECK_ADD(u8);
    CHECK_ADD(i8);
    CHECK_ADD(u16);
    CHECK_ADD(i16);
    CHECK_ADD(flag);
    CHECK_ADD(when);
    CHECK_ADD(u16 ? u16 : 8443);
    CHECK_ADD(flag ? when : 0);
    /* What is a double already goes to cJSON as it is. */
    const float half = 0.5f;
    const double scale = 1250 / 1000.0;
    CHECK_ADD(half);
    CHECK_ADD(scale);
    CHECK_ADD(1e300);

    /* Each width by its own name, and a parent that is not there. */
    cJSON *object = cJSON_CreateObject();
    CHECK(fos_json_add_int(object, "n", -7) != NULL, "add_int");
    CHECK(same_text(object, -7.0), "add_int's number");
    object = cJSON_CreateObject();
    CHECK(fos_json_add_uint(object, "n", 4294967295UL) != NULL, "add_uint");
    CHECK(same_text(object, 4294967295.0), "add_uint's number");
    object = cJSON_CreateObject();
    CHECK(fos_json_add_i64(object, "n", -4294967297LL) != NULL, "add_i64");
    CHECK(same_text(object, -4294967297.0), "add_i64's number");
    CHECK(fos_json_add_number(NULL, "n", 1) == NULL, "no object to add to");
}

int main(void)
{
    test_reads();
    test_writes();
    printf("%s: %d checks, %d failures\n", g_failures ? "FAILED" : "ok", g_checks, g_failures);
    return g_failures ? 1 : 0;
}
