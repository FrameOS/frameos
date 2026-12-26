#pragma once
/* A depth pre-scan for untrusted JSON before it reaches cJSON.
 *
 * cJSON recurses once per nested array/object and only stops at
 * CJSON_NESTING_LIMIT (1000). The tasks that parse peer-supplied JSON here
 * run on 8-10 KB stacks (the WebSocket task, esp_http_server, the console),
 * so a few hundred `[` from an authenticated peer is a stack overflow and a
 * reset, not a parse error. This walks the text once, string-aware, and
 * reports whether the nesting stays within `max_depth`. Pure C: compiled
 * into the host tests as well as the firmware. */
#include <stdbool.h>
#include <stddef.h>

/* The depth any FrameOS payload legitimately reaches is well under this;
 * scenes.json nests apps → config → arrays about ten deep. cJSON itself is
 * built to stop here too (CJSON_NESTING_LIMIT in the project's
 * CMakeLists.txt, checked against this in fos_json_guard.c): a parse with no
 * scan in front of it fails at this depth instead of running out of stack.
 * The scan stays where a refusal has its own answer, or saves an allocation. */
#define FOS_JSON_MAX_DEPTH 32

/* True when `len` bytes of `text` never nest deeper than `max_depth`
 * (quotes and escapes honoured, so brackets inside strings do not count).
 * A NULL text is "ok": there is nothing to overflow on. */
bool fos_json_depth_ok(const char *text, size_t len, int max_depth);

/* True when `len` bytes of `text`, white space aside, open with `[` and close
 * with `]`, or open with `{` and close with `}`: a payload cut short (its
 * last byte lost on a serial line) or with a stray byte in front fails it,
 * at the cost of two scans for space, not a parse. */
bool fos_json_whole(const char *text, size_t len);

/* `src` as the inside of a JSON string into `out` (`out_len` bytes, always
 * terminated): a quote and a backslash escaped, newline, return and tab as
 * their two-character escapes, other control bytes as six. A character that
 * does not fit ends it, never half an escape. A NULL `src` is "". */
void fos_json_escape(const char *src, char *out, size_t out_len);

/* One log line of the firmware's own, handed to frameos_nim_log_hook:
 * {"event":"<event>","source":"esp32"<fields>}, where `fields` is a printf
 * format for what follows the two (",\"ms\":%d"). The line's frame is written
 * here and in no caller's format. What goes into a string is the caller's to
 * escape. A line is whole up to FOS_LOG_EVENT_MAX bytes of fields. */
#define FOS_LOG_EVENT_MAX 1024
void fos_log_event(const char *event, const char *fields, ...) __attribute__((format(printf, 2, 3)));
/* The same with no fields: {"event":"<event>","source":"esp32"}. */
#define fos_log_bare(event) fos_log_event(event, "%s", "")
