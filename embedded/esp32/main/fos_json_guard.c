#include "fos_json_guard.h"

#include <stdarg.h>
#include <stdio.h>
#include <string.h>

/* frameos_nim.h, which a host test of this file does without. */
void frameos_nim_log_hook(const char *msg);

/* In the firmware cJSON is compiled with this limit (CMakeLists.txt): a
 * build that lost the definition, or moved one number alone, stops here. */
#ifdef ESP_PLATFORM
#ifndef CJSON_NESTING_LIMIT
#error "CJSON_NESTING_LIMIT is not set for this build: see embedded/esp32/CMakeLists.txt"
#endif
_Static_assert(CJSON_NESTING_LIMIT == FOS_JSON_MAX_DEPTH, "cJSON's nesting limit is FOS_JSON_MAX_DEPTH");
#endif

bool fos_json_depth_ok(const char *text, size_t len, int max_depth)
{
    if (text == NULL) return true;
    int depth = 0;
    bool in_string = false;
    bool escaped = false;
    for (size_t i = 0; i < len && text[i] != '\0'; i++) {
        char c = text[i];
        if (in_string) {
            if (escaped) {
                escaped = false;
            } else if (c == '\\') {
                escaped = true;
            } else if (c == '"') {
                in_string = false;
            }
            continue;
        }
        switch (c) {
        case '"':
            in_string = true;
            break;
        case '[':
        case '{':
            if (++depth > max_depth) return false;
            break;
        case ']':
        case '}':
            if (depth > 0) depth--;
            break;
        default:
            break;
        }
    }
    return true;
}

static bool json_space(char c)
{
    return c == ' ' || c == '\n' || c == '\r' || c == '\t';
}

bool fos_json_whole(const char *text, size_t len)
{
    if (text == NULL) return false;
    size_t first = 0;
    while (first < len && json_space(text[first])) first++;
    size_t last = len;
    while (last > first && json_space(text[last - 1])) last--;
    if (last - first < 2) return false;
    char open = text[first], close = text[last - 1];
    return (open == '[' && close == ']') || (open == '{' && close == '}');
}

void fos_json_escape(const char *src, char *out, size_t out_len)
{
    if (!out || out_len == 0) return;
    out[0] = '\0';
    if (!src) return;

    size_t used = 0;
    for (const unsigned char *p = (const unsigned char *)src; *p && used + 1 < out_len; p++) {
        unsigned char c = *p;
        if (c == '"' || c == '\\') {
            if (used + 2 >= out_len) break;
            out[used++] = '\\';
            out[used++] = (char)c;
        } else if (c == '\n' || c == '\r' || c == '\t') {
            if (used + 2 >= out_len) break;
            out[used++] = '\\';
            out[used++] = c == '\n' ? 'n' : (c == '\r' ? 'r' : 't');
        } else if (c < 0x20) {
            if (used + 6 >= out_len) break;
            int written = snprintf(out + used, out_len - used, "\\u%04x", (unsigned)c);
            if (written != 6) break;
            used += 6;
        } else {
            out[used++] = (char)c;
        }
    }
    out[used] = '\0';
}

/* The fields are measured, then written into a line of that size: the
 * caller's stack holds the line it logs and no more, where every caller had
 * a buffer for its longest. */
void fos_log_event(const char *event, const char *fields, ...)
{
    va_list ap;
    va_start(ap, fields);
    int more = vsnprintf(NULL, 0, fields, ap);
    va_end(ap);
    if (more < 0) more = 0;
    if (more > FOS_LOG_EVENT_MAX) more = FOS_LOG_EVENT_MAX;
    char line[strlen(event) + (size_t)more + 32];
    int head = sprintf(line, "{\"event\":\"%s\",\"source\":\"esp32\"", event);
    va_start(ap, fields);
    int said = vsnprintf(line + head, (size_t)more + 1, fields, ap);
    va_end(ap);
    /* What a second reading of the same arguments gave, should it be shorter. */
    if (said < more) more = said < 0 ? 0 : said;
    strcpy(line + head + more, "}");
    frameos_nim_log_hook(line);
}
