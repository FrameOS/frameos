#include "fos_input.h"

#include <stdio.h>
#include <string.h>

#include "fos_json_guard.h"

const char *fos_input_name(const fos_input_t *input)
{
    if (input == NULL || input->event >= FOS_EVENT_SPEC_COUNT) return NULL;
    return FOS_EVENT_SPECS[input->event].name;
}

/* Appends to `buf` at `*used`, keeping count of what did not fit. */
#define PUT(...)                                                                          \
    do {                                                                                  \
        int w = snprintf(buf + *used, *used < len ? len - *used : 0, __VA_ARGS__);       \
        if (w < 0) return false;                                                          \
        *used += (size_t)w;                                                               \
    } while (0)

static bool put_text(char *buf, size_t len, size_t *used, const char *key, const char *text, size_t text_len)
{
    char escaped[2 * sizeof(((fos_input_t *)0)->label) + 8];
    char copy[sizeof(((fos_input_t *)0)->label) + 1];
    snprintf(copy, sizeof(copy), "%.*s", (int)text_len, text);
    fos_json_escape(copy, escaped, sizeof(escaped));
    PUT(",\"%s\":\"%s\"", key, escaped);
    return true;
}

static bool pointer_json(const fos_input_t *in, char *buf, size_t len, size_t *used)
{
    static const char *const types[] = {"mouse", "touch", "pen"};
    const char *type = in->pointer_type >= 0 && in->pointer_type < 3 ? types[in->pointer_type] : "mouse";
    bool press = in->event == FOS_EVENT_ID_POINTER_DOWN || in->event == FOS_EVENT_ID_POINTER_UP;
    if (in->flags & FOS_INPUT_POSITION) PUT(",\"x\":%ld,\"y\":%ld", (long)in->x, (long)in->y);
    PUT(",\"pointerId\":%ld,\"pointerType\":\"%s\"", (long)in->pointer_id, type);
    if (in->flags & FOS_INPUT_RELATIVE) PUT(",\"movementX\":%ld,\"movementY\":%ld", (long)in->x, (long)in->y);
    if (press) PUT(",\"button\":%ld", (long)in->button);
    if (in->event != FOS_EVENT_ID_POINTER_CANCEL) PUT(",\"buttons\":%ld", (long)in->buttons);
    if (in->flags & FOS_INPUT_STAMPED) PUT(",\"atMs\":%lld", (long long)in->at_ms);
    if (in->trail_len > 0) {
        PUT(",\"points\":[");
        size_t count = in->trail_len < FOS_INPUT_TRAIL_MAX ? in->trail_len : FOS_INPUT_TRAIL_MAX;
        for (size_t i = 0; i < 2 * count; i++) PUT(i ? ",%u" : "%u", in->trail[i]);
        PUT("]");
    }
    return true;
}

static bool key_json(const fos_input_t *in, char *buf, size_t len, size_t *used)
{
    PUT(",\"pin\":%ld", (long)in->code);
    if (!put_text(buf, len, used, "label", in->label, sizeof(in->label))) return false;
    if (in->role[0] && !put_text(buf, len, used, "role", in->role, sizeof(in->role))) {
        return false;
    }
    if (in->event == FOS_EVENT_ID_GPIO) {
        const char *action = in->action == 0 ? FOS_GPIO_ACTION_DOWN : FOS_GPIO_ACTION_UP;
        if (in->flags & FOS_INPUT_LEVEL) PUT(",\"level\":%d", in->action == 0 ? 0 : 1);
        PUT(",\"action\":\"%s\"", action);
        if (in->flags & FOS_INPUT_WAKE) PUT(",\"wake\":true");
        if (in->flags & FOS_INPUT_CLAIMED) PUT(",\"claimed\":true");
    } else {
        static const char *const actions[] = {FOS_BUTTON_ACTION_PRESS, FOS_BUTTON_ACTION_DOUBLE_PRESS,
                                              FOS_BUTTON_ACTION_TRIPLE_PRESS, FOS_BUTTON_ACTION_LONG_PRESS};
        if (in->action >= 0 && in->action < 4) PUT(",\"action\":\"%s\"", actions[in->action]);
        if (in->flags & FOS_INPUT_WAKE) PUT(",\"wake\":true");
    }
    if (in->flags & FOS_INPUT_STAMPED) PUT(",\"atMs\":%lld", (long long)in->at_ms);
    return true;
}

static bool body_json(const fos_input_t *in, char *buf, size_t len, size_t *used)
{
    switch (in->event) {
    case FOS_EVENT_ID_POINTER_DOWN:
    case FOS_EVENT_ID_POINTER_MOVE:
    case FOS_EVENT_ID_POINTER_UP:
    case FOS_EVENT_ID_POINTER_CANCEL:
        return pointer_json(in, buf, len, used);
    case FOS_EVENT_ID_WHEEL:
        PUT(",\"deltaX\":%ld,\"deltaY\":%ld", (long)in->x, (long)in->y);
        return true;
    case FOS_EVENT_ID_KEY_DOWN:
    case FOS_EVENT_ID_KEY_UP:
        PUT(",\"linuxCode\":%ld", (long)in->code);
        if (in->flags & FOS_INPUT_REPEAT) PUT(",\"repeat\":true");
        return true;
    case FOS_EVENT_ID_GPIO:
    case FOS_EVENT_ID_BUTTON:
        return key_json(in, buf, len, used);
    default:
        return true;
    }
}

int fos_input_json(const fos_input_t *input, char *buf, size_t len)
{
    if (input == NULL || buf == NULL || len < 3) return -1;
    size_t used = 0;
    size_t *at = &used;
    /* Every member is written with a comma in front; the first one's becomes
     * the brace. */
    if (!body_json(input, buf, len, at) || used + 2 > len) {
        buf[0] = '\0';
        return -1;
    }
    if (used == 0) {
        memcpy(buf, "{}", 3);
        return 2;
    }
    buf[0] = '{';
    buf[used++] = '}';
    buf[used] = '\0';
    return (int)used;
}
