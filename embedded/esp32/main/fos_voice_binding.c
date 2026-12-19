#include "fos_voice_binding.h"

#include <ctype.h>
#include <stdbool.h>
#include <stdio.h>
#include <string.h>
#include <strings.h> /* strcasecmp: POSIX, not in <string.h> under strict C11 (glibc) */

#include "cJSON.h"

#include "fos_events_gen.h"

static void upper_copy(char *dst, const char *src, size_t len)
{
    size_t i = 0;
    for (; src[i] && i + 1 < len; i++) dst[i] = (char)toupper((unsigned char)src[i]);
    dst[i] = '\0';
}

static int label_index(char labels[][FOS_VOICE_BINDING_LABEL_LEN], size_t count, const char *label)
{
    for (size_t i = 0; i < count; i++) {
        if (strcasecmp(labels[i], label) == 0) return (int)i;
    }
    return -1;
}

/* The labels the first rule matching their `wanted` press binds to `emit`
 * (NULL: to anything at all). With `any_action`, a rule naming no action
 * matches every press, the wanted one included. */
static size_t bound_labels(const char *event_map_json, const char *wanted, bool any_action, const char *emit_name,
                           char labels[][FOS_VOICE_BINDING_LABEL_LEN], size_t max)
{
    if (!event_map_json || !event_map_json[0] || max == 0) return 0;
    cJSON *rules = cJSON_Parse(event_map_json);
    if (!cJSON_IsArray(rules)) {
        cJSON_Delete(rules);
        return 0;
    }
    /* The labels whose long press some earlier rule already took, voice or
     * not: the first matching rule wins, the rest never run. */
    char seen[16][FOS_VOICE_BINDING_LABEL_LEN];
    size_t seen_count = 0;
    size_t count = 0;
    const cJSON *rule;
    cJSON_ArrayForEach(rule, rules) {
        if (!cJSON_IsObject(rule)) continue;
        const cJSON *event = cJSON_GetObjectItem(rule, "event");
        if (!cJSON_IsString(event) || strcmp(event->valuestring, FOS_EVENT_BUTTON) != 0) continue;
        const cJSON *match = cJSON_GetObjectItem(rule, "match");
        if (!cJSON_IsObject(match)) continue;
        const cJSON *label = cJSON_GetObjectItem(match, "label");
        const cJSON *action = cJSON_GetObjectItem(match, "action");
        if (!cJSON_IsString(label) || !label->valuestring[0]) continue;
        /* A rule on this label's wanted press: with no `action` it matches
         * every press of the key, the wanted one included (where that counts). */
        if (cJSON_IsString(action) && strcmp(action->valuestring, wanted) != 0) continue;
        if (action != NULL && !cJSON_IsString(action)) continue;
        if (action == NULL && !any_action) continue;
        if (label_index(seen, seen_count, label->valuestring) >= 0) continue;
        if (seen_count < sizeof(seen) / sizeof(seen[0])) {
            upper_copy(seen[seen_count++], label->valuestring, FOS_VOICE_BINDING_LABEL_LEN);
        }
        const cJSON *emit = cJSON_GetObjectItem(rule, "emit");
        if (emit_name && (!cJSON_IsString(emit) || strcmp(emit->valuestring, emit_name) != 0)) continue;
        if (count < max) upper_copy(labels[count++], label->valuestring, FOS_VOICE_BINDING_LABEL_LEN);
    }
    cJSON_Delete(rules);
    return count;
}

size_t fos_voice_binding_labels(const char *event_map_json, char labels[][FOS_VOICE_BINDING_LABEL_LEN],
                                size_t max)
{
    return bound_labels(event_map_json, FOS_BUTTON_ACTION_LONG_PRESS, true, FOS_EVENT_VOICE_CHAT, labels, max);
}

size_t fos_voice_binding_triple_labels(const char *event_map_json, char labels[][FOS_VOICE_BINDING_LABEL_LEN],
                                       size_t max)
{
    return bound_labels(event_map_json, FOS_BUTTON_ACTION_TRIPLE_PRESS, false, NULL, labels, max);
}

size_t fos_voice_binding_double_labels(const char *event_map_json, char labels[][FOS_VOICE_BINDING_LABEL_LEN],
                                       size_t max)
{
    return bound_labels(event_map_json, FOS_BUTTON_ACTION_DOUBLE_PRESS, false, NULL, labels, max);
}

static const char *text_of(const cJSON *object, const char *key)
{
    const cJSON *item = cJSON_GetObjectItem(object, key);
    return cJSON_IsString(item) ? item->valuestring : "";
}

/* What a person does to fire `rule`, in a few words; false for a trigger
 * this does not put into words. */
static bool rule_words(const cJSON *rule, char *out, size_t out_len)
{
    const cJSON *match = cJSON_GetObjectItem(rule, "match");
    if (!cJSON_IsObject(match)) return false;
    const char *event = text_of(rule, "event");
    if (strcmp(event, FOS_EVENT_EDGE_SWIPE) == 0) {
        static const char *const edges[][2] = {
            {"top", "swipe down from the top"},
            {"bottom", "swipe up from the bottom"},
            {"left", "swipe in from the left edge"},
            {"right", "swipe in from the right edge"},
        };
        const char *edge = text_of(match, "edge");
        for (size_t i = 0; i < sizeof(edges) / sizeof(edges[0]); i++) {
            if (strcmp(edge, edges[i][0]) == 0) {
                snprintf(out, out_len, "%s", edges[i][1]);
                return true;
            }
        }
        return false;
    }
    if (strcmp(event, FOS_EVENT_BUTTON) != 0) return false;
    const char *label = text_of(match, "label");
    if (!label[0]) return false;
    if (strcasecmp(label, "AI") == 0) label = "Action";
    const char *action = text_of(match, "action");
    const char *verb = "press";
    const char *count = "";
    if (strcmp(action, FOS_BUTTON_ACTION_LONG_PRESS) == 0) {
        verb = "hold";
    } else if (strcmp(action, FOS_BUTTON_ACTION_DOUBLE_PRESS) == 0) {
        count = " twice";
    } else if (strcmp(action, FOS_BUTTON_ACTION_TRIPLE_PRESS) == 0) {
        count = " thrice";
    } else if (action[0] && strcmp(action, FOS_BUTTON_ACTION_PRESS) != 0) {
        return false;
    }
    snprintf(out, out_len, "%s the %s key%s", verb, label, count);
    return true;
}

fos_voice_page_way_t fos_voice_binding_page_way(const char *event_map_json, char *out, size_t out_len)
{
    if (out_len) out[0] = '\0';
    if (!event_map_json || !event_map_json[0] || out_len == 0) return FOS_VOICE_PAGE_NONE;
    cJSON *rules = cJSON_Parse(event_map_json);
    if (!cJSON_IsArray(rules)) {
        cJSON_Delete(rules);
        return FOS_VOICE_PAGE_NONE;
    }
    bool touch = false;
    const cJSON *rule;
    cJSON_ArrayForEach(rule, rules) {
        if (cJSON_IsObject(rule) && strcmp(text_of(rule, "event"), FOS_EVENT_BUTTON) != 0) touch = true;
    }
    fos_voice_page_way_t way = FOS_VOICE_PAGE_NONE;
    /* The panel first, then the list: each one's first rule put into words. */
    const char *const emits[] = {FOS_EVENT_SCENE_SETTINGS, FOS_EVENT_SCENE_SWITCHER};
    for (size_t e = 0; e < 2 && way == FOS_VOICE_PAGE_NONE; e++) {
        cJSON_ArrayForEach(rule, rules) {
            if (!cJSON_IsObject(rule) || strcmp(text_of(rule, "emit"), emits[e]) != 0) continue;
            if (!touch && strcmp(text_of(rule, "event"), FOS_EVENT_BUTTON) == 0) continue;
            if (!rule_words(rule, out, out_len)) continue;
            const cJSON *as = cJSON_GetObjectItem(rule, "as");
            way = e == 0 && strcmp(text_of(as, "page"), "frame") == 0 ? FOS_VOICE_PAGE_OPEN : FOS_VOICE_PAGE_GEAR;
            break;
        }
    }
    if (way == FOS_VOICE_PAGE_NONE) out[0] = '\0';
    cJSON_Delete(rules);
    return way;
}

/* A match value in its string form (values.nim eventFilterValue): a
 * string trimmed, a whole number spelled, true and false; false for a kind
 * the board does not compare (a fraction, an object). */
static bool filter_text(const cJSON *value, char *out, size_t out_len)
{
    if (cJSON_IsString(value)) {
        const char *at = value->valuestring;
        while (*at == ' ' || *at == '\t' || *at == '\n' || *at == '\r') at++;
        size_t len = strlen(at);
        while (len > 0 && (at[len - 1] == ' ' || at[len - 1] == '\t' || at[len - 1] == '\n' || at[len - 1] == '\r')) len--;
        if (len >= out_len) return false;
        memcpy(out, at, len);
        out[len] = '\0';
        return true;
    }
    if (cJSON_IsBool(value)) {
        snprintf(out, out_len, "%s", cJSON_IsTrue(value) ? "true" : "false");
        return true;
    }
    if (cJSON_IsNumber(value) && value->valuedouble == (double)(long long)value->valuedouble) {
        snprintf(out, out_len, "%lld", (long long)value->valuedouble);
        return true;
    }
    return false;
}

typedef enum { MATCH_NO, MATCH_YES, MATCH_UNKNOWN } match_t;

/* Does the `button` {label, role, pin, action} carry every value `match`
 * names? NO when one it can say differs, else UNKNOWN when it names what
 * the board cannot say. */
static match_t button_matches(const cJSON *match, const char *label, const char *role, int pin, const char *action)
{
    if (match == NULL) return MATCH_YES;
    if (!cJSON_IsObject(match)) return MATCH_NO;
    match_t result = MATCH_YES;
    const cJSON *item;
    cJSON_ArrayForEach(item, match) {
        char expected[48];
        if (!filter_text(item, expected, sizeof(expected))) {
            result = MATCH_UNKNOWN;
            continue;
        }
        if (!expected[0]) continue; /* an empty filter matches anything */
        const char *key = item->string;
        char said[16];
        const char *value;
        if (strcmp(key, "label") == 0) {
            value = label;
        } else if (strcmp(key, "action") == 0) {
            value = action;
        } else if (strcmp(key, "role") == 0) {
            /* A key the board gives no role gets the label's default on the
             * plane (docs/buttons.md): not the board's to say. */
            if (!role || !role[0]) {
                result = MATCH_UNKNOWN;
                continue;
            }
            value = role;
        } else if (strcmp(key, "pin") == 0 && pin >= 0) {
            snprintf(said, sizeof(said), "%d", pin);
            value = said;
        } else {
            result = MATCH_UNKNOWN;
            continue;
        }
        if (strcmp(value, expected) != 0) return MATCH_NO;
    }
    return result;
}

bool fos_voice_binding_volume(const char *event_map_json, const char *label, const char *role, int pin,
                              const char *action, fos_volume_binding_t *out)
{
    if (!event_map_json || !event_map_json[0] || !label || !action || !out) return false;
    cJSON *rules = cJSON_Parse(event_map_json);
    if (!cJSON_IsArray(rules)) {
        cJSON_Delete(rules);
        return false;
    }
    bool taken = false;
    int index = 0;
    const cJSON *rule;
    cJSON_ArrayForEach(rule, rules) {
        int at = index++;
        /* What is not a rule never matches (event_map.nim): an event name,
         * and an `as` object or an `emit`. */
        if (!cJSON_IsObject(rule) || strcmp(text_of(rule, "event"), FOS_EVENT_BUTTON) != 0) continue;
        const cJSON *as = cJSON_GetObjectItem(rule, "as");
        const char *emit = text_of(rule, "emit");
        if (!cJSON_IsObject(as) && !emit[0]) continue;
        match_t matched = button_matches(cJSON_GetObjectItem(rule, "match"), label, role, pin, action);
        if (matched == MATCH_NO) continue;
        /* The first rule that matches, or one that may: the plane's call. */
        if (matched == MATCH_UNKNOWN) break;
        static const char *const commands[] = {FOS_EVENT_VOLUME_UP, FOS_EVENT_VOLUME_DOWN, FOS_EVENT_SET_VOLUME,
                                               FOS_EVENT_TOGGLE_MUTE};
        for (size_t i = 0; i < sizeof(commands) / sizeof(commands[0]) && !taken; i++) {
            if (strcmp(emit, commands[i]) != 0) continue;
            char *printed = cJSON_IsObject(as) ? cJSON_PrintUnformatted(as) : NULL;
            const char *payload = printed ? printed : "{}";
            if (strlen(payload) < sizeof(out->as)) {
                snprintf(out->emit, sizeof(out->emit), "%s", emit);
                snprintf(out->as, sizeof(out->as), "%s", payload);
                out->rule = at;
                taken = true;
            }
            cJSON_free(printed);
        }
        break;
    }
    cJSON_Delete(rules);
    return taken;
}
