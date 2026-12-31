/*
 * The rules of a frame's link to its cloud provider that belong to no host
 * (docs/cloud-frames.md): one file for the ESP32's client
 * (embedded/esp32/main/fos_cloud.c) and the Linux runtime's
 * (frameos/cloud/hub_client.nim and its neighbours, through
 * cloud/link_rules.nim). A header, as schedule/fos_schedule_due.h is: each
 * rule is small, and what is compiled stands with its one caller on either
 * host. (fos_cloud_link.c beside it is the runtime's alone, so that a cross
 * build finds this file.)
 *
 * Values in, a decision out. No socket, no JSON tree, no allocation, no
 * clock, no log line and no global: a host has the transport, the storage,
 * the words it logs and what a verb does, and asks here what the protocol
 * says. A number that differs by host (how long a redial waits) is the
 * host's argument, never a branch here.
 *
 * Host tests: embedded/esp32/main/tests/test_fos_cloud_link.c (with a fuzz
 * of the one reader of bytes the frame did not make) and the Linux runtime's
 * cloud/tests/test_cloud_link_rules.nim.
 */
#pragma once

#include <stdbool.h>
#include <stddef.h>
#include <stdint.h>
#include <string.h>

#ifdef __cplusplus
extern "C" {
#endif

/* --------------------------------------------------------------- redial
 *
 * The management socket is dialed again after a doubling window: the delay
 * is drawn uniformly from the window's upper half, so a fleet that lost the
 * provider in the same second does not come back in step. The window
 * outlives the client it was advanced on and goes back to the minimum only
 * when the host says the link has settled (`fos_cloud_redial_reset`): a
 * provider that closes every attempt would otherwise be dialed at the
 * minimum for ever.
 *
 * One failed attempt can end more than once (an error, then a disconnect):
 * its end is counted once, until `fos_cloud_redial_attempt` says the next
 * one began. */
typedef struct fos_cloud_redial {
    uint32_t window_ms; /* the next delay is drawn from [window / 2, window] */
    uint8_t rejections; /* authentication rejections in a row */
    bool counted;       /* this attempt's end has had its delay */
} fos_cloud_redial_t;

/* The window back at `min_ms`. The rejections in a row are not touched. */
static inline void fos_cloud_redial_reset(fos_cloud_redial_t *redial, uint32_t min_ms)
{
    redial->window_ms = min_ms;
    redial->counted = false;
}

/* A new attempt began (or the last one's final event has been seen). */
static inline void fos_cloud_redial_attempt(fos_cloud_redial_t *redial)
{
    redial->counted = false;
}

/* An attempt ended: how long to wait before the next, and the window
 * doubled up to `max_ms`. `random` is any 32 random bits. 0 when this
 * attempt's end was counted already (a delay is never 0 otherwise: a window
 * is at least 2 ms). */
static inline uint32_t fos_cloud_redial_delay(fos_cloud_redial_t *redial, uint32_t max_ms,
                                              uint32_t random)
{
    if (redial->counted) return 0;
    redial->counted = true;
    const uint32_t half = redial->window_ms / 2;
    const uint32_t delay = half + random % (half + 1);
    if (redial->window_ms < max_ms) {
        redial->window_ms = redial->window_ms > max_ms / 2 ? max_ms : redial->window_ms * 2;
    }
    return delay;
}

/* ------------------------------------------- authentication rejections
 *
 * A revoked or unknown frame is rejected the same way at every dial, so the
 * rejections in a row are counted and at the third the device demotes itself
 * to standalone ("Device-side state and demotion"). Two signals of the
 * socket count: the upgrade answered 401 or 403, and a close with 4401.
 * 4408 (a challenge not answered in the provider's window) never does: a
 * frame busy with a refresh must be able to miss it. */
#define FOS_CLOUD_REJECTIONS_MAX 3
#define FOS_CLOUD_CLOSE_REJECTED 4401

/* The HTTP status of a refused upgrade: is it a rejection of the token? */
static inline bool fos_cloud_dial_rejected(int http_status)
{
    return http_status == 401 || http_status == 403;
}

/* The close code of a socket: is it a rejection? */
static inline bool fos_cloud_close_rejected(int close_code)
{
    return close_code == FOS_CLOUD_CLOSE_REJECTED;
}

/* One more rejection in a row. True when the link is to be demoted. */
static inline bool fos_cloud_rejected(fos_cloud_redial_t *redial)
{
    if (redial->rejections < 0xFF) redial->rejections++;
    return redial->rejections >= FOS_CLOUD_REJECTIONS_MAX;
}

/* The provider took the frame's credentials: the row is over. */
static inline void fos_cloud_accepted(fos_cloud_redial_t *redial)
{
    redial->rejections = 0;
}

/* ------------------------------------------------------------ challenge
 *
 * The provider's nonce is at least 32 random bytes, counted after the
 * base64 is decoded ("Session start"), and nothing longer than 256 is
 * signed. A nonce outside that is not answered. */
#define FOS_CLOUD_NONCE_MIN 32
#define FOS_CLOUD_NONCE_MAX 256
static inline bool fos_cloud_nonce_ok(size_t decoded_len)
{
    return decoded_len >= FOS_CLOUD_NONCE_MIN && decoded_len <= FOS_CLOUD_NONCE_MAX;
}

/* -------------------------------------- a message nothing could parse
 *
 * The top-level `id` of a message, read off its bytes with no tree: a
 * message too large to hold or too broken to parse is still answered
 * (`message_too_large`, `invalid_json`), so the provider's durable command
 * fails now and does not wait out its timeout. Only a key of the outermost
 * object counts: an `id` inside a scene is never the message's.
 *
 * One cursor over the message's bytes: `at` only moves forward and is read
 * only while it is before `end`. Structure alone is followed (quotes,
 * escapes, brackets); nothing is a number or a string until it is the id. */
typedef struct fos_cloud_cursor {
    const char *at;
    const char *end;
} fos_cloud_cursor_t;

static inline bool fos_cloud_left(const fos_cloud_cursor_t *c)
{
    return c->at < c->end;
}

static inline void fos_cloud_skip_space(fos_cloud_cursor_t *c, bool commas)
{
    while (fos_cloud_left(c) && ((unsigned char)*c->at <= ' ' || (commas && *c->at == ','))) c->at++;
}

/* The inside of a string, from after its opening quote to after its closing
 * one. False when the bytes ran out first. */
static inline bool fos_cloud_skip_string(fos_cloud_cursor_t *c)
{
    while (fos_cloud_left(c) && *c->at != '"') {
        if (*c->at == '\\' && c->end - c->at > 1) c->at++;
        c->at++;
    }
    if (!fos_cloud_left(c)) return false;
    c->at++;
    return true;
}

/* One value that is no string: an object or an array to its closing bracket,
 * anything else to the next delimiter. */
static inline void fos_cloud_skip_value(fos_cloud_cursor_t *c)
{
    if (!fos_cloud_left(c)) return;
    if (*c->at == '{' || *c->at == '[') {
        size_t depth = 0;
        bool in_string = false;
        while (fos_cloud_left(c)) {
            const char k = *c->at;
            if (in_string) {
                if (k == '\\' && c->end - c->at > 1) c->at++;
                else if (k == '"') in_string = false;
            } else if (k == '"') {
                in_string = true;
            } else if (k == '{' || k == '[') {
                depth++;
            } else if (k == '}' || k == ']') {
                if (--depth == 0) {
                    c->at++;
                    return;
                }
            }
            c->at++;
        }
        return;
    }
    while (fos_cloud_left(c) && *c->at != ',' && *c->at != '}' && *c->at != ']') c->at++;
}

/* `data` is `len` bytes the frame did not make, with no terminator asked
 * for; every read is of a byte before `data + len`. The id is copied into
 * `out` (`out_len` bytes, terminated): a string without its quotes, or a
 * number as its text with `*is_number` set. False, and `out` empty, when
 * there is none, when it is cut short, when it does not fit, or when it is a
 * string with an escape in it (no id the protocol makes has one). */
static inline bool fos_cloud_message_id(const char *data, size_t len, char *out, size_t out_len,
                                        bool *is_number)
{
    *is_number = false;
    if (out == NULL || out_len == 0) return false;
    out[0] = '\0';
    if (data == NULL) return false;

    fos_cloud_cursor_t c = { data, data + len };
    fos_cloud_skip_space(&c, false);
    if (!fos_cloud_left(&c) || *c.at != '{') return false;
    c.at++;

    while (fos_cloud_left(&c)) {
        fos_cloud_skip_space(&c, true);
        if (!fos_cloud_left(&c) || *c.at != '"') return false; /* the end, or no key: give up */
        const char *key = ++c.at;
        if (!fos_cloud_skip_string(&c)) return false;
        const size_t key_len = (size_t)(c.at - key) - 1;
        fos_cloud_skip_space(&c, false);
        if (!fos_cloud_left(&c) || *c.at != ':') return false;
        c.at++;
        fos_cloud_skip_space(&c, false);
        if (!fos_cloud_left(&c)) return false;

        const char *value = c.at;
        const bool quoted = *value == '"';
        bool closed = false;
        if (quoted) {
            c.at++;
            closed = fos_cloud_skip_string(&c);
        } else {
            fos_cloud_skip_value(&c);
        }
        if (key_len != 2 || key[0] != 'i' || key[1] != 'd') continue;

        size_t value_len = (size_t)(c.at - value);
        if (quoted) {
            /* A string id has both its quotes: one cut short is a message
             * cut short, and half an id is no id. */
            if (!closed) return false;
            value++;
            value_len -= 2;
        } else {
            /* The scan stopped at the delimiter, not at the space before it. */
            while (value_len > 0 && (unsigned char)value[value_len - 1] <= ' ') value_len--;
        }
        if (value_len == 0 || value_len >= out_len) return false;
        for (size_t k = 0; k < value_len; k++) {
            const unsigned char v = (unsigned char)value[k];
            /* No id the protocol makes has an escape or a control byte; a
             * number is the characters a number is written in. */
            if (quoted ? (v == '\\' || v < ' ')
                       : !((v >= '0' && v <= '9') || v == '-' || v == '+' || v == '.' || (v | 0x20) == 'e')) {
                return false;
            }
        }
        *is_number = !quoted;
        memcpy(out, value, value_len);
        out[value_len] = '\0';
        return true;
    }
    return false;
}

/* ----------------------------------------------- answers of the provider
 *
 * What an HTTP status of the provider's enrollment and device-flow routes
 * means for the request that got it. */
typedef enum fos_cloud_answer {
    FOS_CLOUD_ANSWER_OK = 0,  /* 200: the body is the answer */
    FOS_CLOUD_ANSWER_AGAIN,   /* nothing was decided: ask again later */
    FOS_CLOUD_ANSWER_REFUSED, /* decided, and not in the frame's favour */
} fos_cloud_answer_t;

/* `POST /api/frames/enroll`. A claim token is refused for good by a 400
 * alone (unknown, expired, spent, a bad key): every other status leaves the
 * token's budget as it was, a 403 for the account's quota among them, so the
 * same token is tried again. A link token (the device flow's bearer,
 * `link_token`) is as dead at any 4xx but a 429. 0 is no answer at all. */
static inline fos_cloud_answer_t fos_cloud_enroll_answer(int http_status, bool link_token)
{
    if (http_status == 200) return FOS_CLOUD_ANSWER_OK;
    if (http_status == 400 ||
        (link_token && http_status > 400 && http_status < 500 && http_status != 429)) {
        return FOS_CLOUD_ANSWER_REFUSED;
    }
    return FOS_CLOUD_ANSWER_AGAIN;
}

/* `POST /api/device/poll`. Not approved yet (428), no answer (0), told to
 * slow down (429) or a server in trouble (5xx): the code stays up and its
 * window decides. Anything else is the provider's no (denied, expired). */
static inline fos_cloud_answer_t fos_cloud_poll_answer(int http_status)
{
    if (http_status == 200) return FOS_CLOUD_ANSWER_OK;
    if (http_status == 0 || http_status == 428 || http_status == 429 || http_status >= 500) {
        return FOS_CLOUD_ANSWER_AGAIN;
    }
    return FOS_CLOUD_ANSWER_REFUSED;
}

/* The seconds between two polls: the provider's `interval` where it is 1 to
 * 60, else 5. (An int: a host that read a wider number hands in one held to
 * an int's range, never one cut to it.) */
static inline uint32_t fos_cloud_poll_interval_s(int asked)
{
    return asked >= 1 && asked <= 60 ? (uint32_t)asked : 5;
}

#ifdef __cplusplus
}
#endif
