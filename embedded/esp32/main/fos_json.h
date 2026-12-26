#pragma once
/* What the shell asks of a cJSON object's field, one call each.
 *
 * Reading a field was three steps written out wherever one was read: find
 * the item, ask its kind, take its value. Each of these is those steps, with
 * cJSON's own calls, so an answer is what the written-out code gave: a
 * missing key, a NULL object and a value of another kind are all "not
 * there". Pure C over cJSON: a host test of a module that includes this
 * compiles the bodies with it (no ESP_PLATFORM), the firmware has them once,
 * in fos_json.c. */
#include <stdbool.h>

#include "cJSON.h"

#ifdef ESP_PLATFORM
#define FOS_JSON_FN
#else
#define FOS_JSON_FN static inline
#define FOS_JSON_BODIES
#endif

/* The field when it is an object, an array or a number, else NULL. */
FOS_JSON_FN cJSON *fos_json_object(const cJSON *object, const char *key);
FOS_JSON_FN cJSON *fos_json_array(const cJSON *object, const char *key);
FOS_JSON_FN cJSON *fos_json_number(const cJSON *object, const char *key);
/* The field's text when it is a string, else NULL. */
FOS_JSON_FN const char *fos_json_str(const cJSON *object, const char *key);
/* The field's number as an int (cJSON's valueint), `fallback` without one. */
FOS_JSON_FN int fos_json_int(const cJSON *object, const char *key, int fallback);
/* 1 for true, 0 for false, -1 when the field is neither. */
FOS_JSON_FN int fos_json_bool(const cJSON *object, const char *key);
/* Whether the field is true. */
FOS_JSON_FN bool fos_json_true(const cJSON *object, const char *key);
/* The field's number where it is one within lo..hi, compared as the doubles
 * they are (5.5 is in 5..100, 100.5 is not). */
FOS_JSON_FN bool fos_json_number_in(const cJSON *object, const char *key, int lo, int hi, double *out);

/* cJSON_AddNumberToObject for a whole number. cJSON's takes a double, and
 * making one of an integer is a call where the chip has no double FPU: here
 * that call is made once for each width, not at every place a number is
 * written. */
FOS_JSON_FN cJSON *fos_json_add_int(cJSON *object, const char *key, int value);
FOS_JSON_FN cJSON *fos_json_add_uint(cJSON *object, const char *key, unsigned long value);
FOS_JSON_FN cJSON *fos_json_add_i64(cJSON *object, const char *key, long long value);
/* cJSON_AddNumberToObject for a value of any number type. The value's own
 * type picks who makes the double, so what is written is what
 * cJSON_AddNumberToObject(object, key, value) writes; one that is a double
 * already goes to cJSON as it is. */
#define fos_json_add_number(object, key, value) \
    _Generic((value), \
        float: cJSON_AddNumberToObject, double: cJSON_AddNumberToObject, long double: cJSON_AddNumberToObject, \
        unsigned long long: cJSON_AddNumberToObject, \
        long long: fos_json_add_i64, long: fos_json_add_i64, \
        unsigned long: fos_json_add_uint, unsigned int: fos_json_add_uint, \
        default: fos_json_add_int)((object), (key), (value))

#ifdef FOS_JSON_BODIES
FOS_JSON_FN cJSON *fos_json_object(const cJSON *object, const char *key)
{
    cJSON *item = cJSON_GetObjectItem(object, key);
    return cJSON_IsObject(item) ? item : NULL;
}

FOS_JSON_FN cJSON *fos_json_array(const cJSON *object, const char *key)
{
    cJSON *item = cJSON_GetObjectItem(object, key);
    return cJSON_IsArray(item) ? item : NULL;
}

FOS_JSON_FN cJSON *fos_json_number(const cJSON *object, const char *key)
{
    cJSON *item = cJSON_GetObjectItem(object, key);
    return cJSON_IsNumber(item) ? item : NULL;
}

FOS_JSON_FN const char *fos_json_str(const cJSON *object, const char *key)
{
    const cJSON *item = cJSON_GetObjectItem(object, key);
    return cJSON_IsString(item) ? item->valuestring : NULL;
}

FOS_JSON_FN int fos_json_int(const cJSON *object, const char *key, int fallback)
{
    const cJSON *item = cJSON_GetObjectItem(object, key);
    return cJSON_IsNumber(item) ? item->valueint : fallback;
}

FOS_JSON_FN int fos_json_bool(const cJSON *object, const char *key)
{
    const cJSON *item = cJSON_GetObjectItem(object, key);
    return cJSON_IsBool(item) ? (cJSON_IsTrue(item) ? 1 : 0) : -1;
}

FOS_JSON_FN bool fos_json_true(const cJSON *object, const char *key)
{
    return cJSON_IsTrue(cJSON_GetObjectItem(object, key));
}

FOS_JSON_FN bool fos_json_number_in(const cJSON *object, const char *key, int lo, int hi, double *out)
{
    const cJSON *item = cJSON_GetObjectItem(object, key);
    if (!cJSON_IsNumber(item) || !(item->valuedouble >= lo) || !(item->valuedouble <= hi)) return false;
    *out = item->valuedouble;
    return true;
}

FOS_JSON_FN cJSON *fos_json_add_int(cJSON *object, const char *key, int value)
{
    return cJSON_AddNumberToObject(object, key, value);
}

FOS_JSON_FN cJSON *fos_json_add_uint(cJSON *object, const char *key, unsigned long value)
{
    return cJSON_AddNumberToObject(object, key, value);
}

FOS_JSON_FN cJSON *fos_json_add_i64(cJSON *object, const char *key, long long value)
{
    return cJSON_AddNumberToObject(object, key, value);
}
#endif
