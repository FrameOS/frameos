#include "pk_cloud_session.h"

#include <stdarg.h>
#include <stdio.h>
#include <string.h>

#include "fos_cloud_link.h"
#include "monocypher-ed25519.h"
#include "monocypher.h"
#include "pk_base64.h"
#include "pk_cloud_contract.h"
#include "pk_json.h"

// ------------------------------------------------------------- writing

typedef struct {
    char *out;
    size_t cap;
    size_t len;
    bool full;
} writer_t;

static void writer_init(writer_t *w, char *out, size_t cap)
{
    w->out = out;
    w->cap = cap;
    w->len = 0;
    w->full = out == NULL || cap == 0;
    if (!w->full) out[0] = '\0';
}

static void put_bytes(writer_t *w, const char *text, size_t len)
{
    if (w->full) return;
    if (w->len + len + 1 > w->cap) {
        w->full = true;
        return;
    }
    memcpy(w->out + w->len, text, len);
    w->len += len;
    w->out[w->len] = '\0';
}

static void put(writer_t *w, const char *text)
{
    put_bytes(w, text, strlen(text));
}

static void putf(writer_t *w, const char *fmt, ...) __attribute__((format(printf, 2, 3)));
static void putf(writer_t *w, const char *fmt, ...)
{
    char text[96];
    va_list args;
    va_start(args, fmt);
    int len = vsnprintf(text, sizeof(text), fmt, args);
    va_end(args);
    if (len < 0 || (size_t)len >= sizeof(text)) {
        w->full = true;
        return;
    }
    put_bytes(w, text, (size_t)len);
}

// A JSON string, quotes and all.
static void put_string(writer_t *w, const char *text)
{
    if (w->full) return;
    if (text == NULL) text = "";
    size_t need = pk_json_escaped_len(text) + 2;
    if (w->len + need + 1 > w->cap) {
        w->full = true;
        return;
    }
    w->out[w->len++] = '"';
    w->len += pk_json_escape(text, w->out + w->len, w->cap - w->len);
    w->out[w->len++] = '"';
    w->out[w->len] = '\0';
}

static size_t writer_done(writer_t *w)
{
    if (w->full) {
        if (w->out && w->cap) w->out[0] = '\0';
        return 0;
    }
    return w->len;
}

// The board's `hardware` report (the ESP32's keys, fos_cloud.c
// add_hardware_json, as far as a Pico has the thing): what the plane draws
// for, and that it has to.
static void put_hardware(writer_t *w, const pk_cloud_device_t *device)
{
    put(w, "\"hardware\":{\"platform\":");
    put_string(w, device->platform);
    put(w, ",\"device\":");
    put_string(w, device->panel);
    put(w, ",\"panel\":");
    put_string(w, device->panel);
    putf(w, ",\"width\":%d,\"height\":%d", device->width, device->height);
    if (device->width > 0) putf(w, ",\"pixelFormat\":%d", device->pixel_format);
    if (device->preset && device->preset[0]) {
        put(w, ",\"hardwarePreset\":");
        put_string(w, device->preset);
    }
    // No renderer on the board: its plane draws, always.
    put(w, ",\"localRenderSupported\":false,\"renderMode\":\"remote\"");
    putf(w, ",\"rotate\":%d,\"rtc\":%s", device->rotate, device->rtc ? "true" : "false");
    // A backend set here owns the content: every content verb is refused
    // `backend_managed`, and its origin tells the cloud why.
    if (device->backend && device->backend[0]) {
        put(w, ",\"backend\":");
        put_string(w, device->backend);
    }
    put(w, "}");
}

void pk_cloud_public_key(const uint8_t seed[32], char out[PK_CLOUD_PUBLIC_KEY_B64_LEN])
{
    uint8_t secret_key[64];
    uint8_t public_key[32];
    uint8_t copy[32];
    memcpy(copy, seed, sizeof(copy)); // key_pair wipes what it is given
    crypto_ed25519_key_pair(secret_key, public_key, copy);
    crypto_wipe(secret_key, sizeof(secret_key));
    pk_base64_encode(public_key, sizeof(public_key), out, PK_CLOUD_PUBLIC_KEY_B64_LEN);
}

size_t pk_cloud_build_enroll(char *out, size_t cap, const pk_cloud_device_t *device,
                             const char *claim_token, const uint8_t seed[32])
{
    char public_key[PK_CLOUD_PUBLIC_KEY_B64_LEN];
    pk_cloud_public_key(seed, public_key);
    writer_t w;
    writer_init(&w, out, cap);
    put(&w, "{\"claim_token\":");
    put_string(&w, claim_token);
    put(&w, ",\"public_key\":");
    put_string(&w, public_key);
    put(&w, ",");
    put_hardware(&w, device);
    put(&w, ",\"frameos_version\":");
    put_string(&w, device->version);
    if (device->name && device->name[0]) {
        put(&w, ",\"name\":");
        put_string(&w, device->name);
    }
    put(&w, "}");
    return writer_done(&w);
}

// The hello's fields, which a `state` carries too. No scene, no state and
// no checksum: the plane runs this board's scenes and holds all three.
static void put_state_fields(writer_t *w, const pk_cloud_device_t *device)
{
    put(w, "\"frameos_version\":");
    put_string(w, device->version);
    put(w, ",");
    put_hardware(w, device);
}

size_t pk_cloud_build_hello(char *out, size_t cap, const pk_cloud_device_t *device)
{
    writer_t w;
    writer_init(&w, out, cap);
    put(&w, "{\"type\":\"hello\",");
    put_state_fields(&w, device);
    put(&w, "}");
    return writer_done(&w);
}

size_t pk_cloud_build_sleep(char *out, size_t cap, uint32_t wake_in_seconds, uint32_t next_render_at,
                            const char *reason)
{
    writer_t w;
    writer_init(&w, out, cap);
    putf(&w, "{\"type\":\"sleep\",\"wake_in_seconds\":%lu", (unsigned long)wake_in_seconds);
    if (next_render_at > 0) putf(&w, ",\"next_render_at\":%lu", (unsigned long)next_render_at);
    put(&w, ",\"reason\":");
    put_string(&w, reason);
    put(&w, "}");
    return writer_done(&w);
}

size_t pk_cloud_build_metrics(char *out, size_t cap, const char *metrics)
{
    size_t len = metrics ? strlen(metrics) : 0;
    if (len < 2 || metrics[0] != '{' || !pk_json_valid(metrics, len)) return 0;
    writer_t w;
    writer_init(&w, out, cap);
    put(&w, "{\"type\":\"metrics\",\"metrics\":");
    put_bytes(&w, metrics, len);
    put(&w, "}");
    return writer_done(&w);
}

// ------------------------------------------------------------- reading

static bool text_field(const char *body, size_t len, const char *key, char *out, size_t cap)
{
    pk_json_slice_t value;
    out[0] = '\0';
    return pk_json_find(body, len, key, &value) && pk_json_as_string(value, out, cap) && out[0] != '\0';
}

// What goes into a header or a URL as it is: printable, no space, and with
// `strict` only what an id is written in.
static bool plain_text(const char *text, bool strict)
{
    for (const unsigned char *p = (const unsigned char *)text; *p; p++) {
        if (*p <= ' ' || *p >= 0x7F) return false;
        bool word = (*p >= 'a' && *p <= 'z') || (*p >= 'A' && *p <= 'Z') || (*p >= '0' && *p <= '9') ||
                    *p == '-' || *p == '_';
        if (strict && !word) return false;
    }
    return true;
}

bool pk_cloud_read_enrollment(const char *body, size_t len, pk_cloud_enrollment_t *out)
{
    memset(out, 0, sizeof(*out));
    if (body == NULL || !pk_json_valid(body, len)) return false;
    // A provider may answer 200 with anything: every field is absent until
    // it is there, whole, and fits. The token is a header's value from here
    // on and the id a piece of a path, so neither may hold what would end
    // the one or the other.
    if (!text_field(body, len, "access_token", out->access_token, sizeof(out->access_token)) ||
        !plain_text(out->access_token, false) ||
        !text_field(body, len, "frame_id", out->frame_id, sizeof(out->frame_id)) ||
        !plain_text(out->frame_id, true)) {
        memset(out, 0, sizeof(*out));
        return false;
    }
    // Optional both: the store falls back to the documented path, and the
    // caller checks the URL against the transport rule before keeping it.
    if (!text_field(body, len, "ws_path", out->ws_path, sizeof(out->ws_path)) || out->ws_path[0] != '/' ||
        !plain_text(out->ws_path, false)) {
        out->ws_path[0] = '\0';
    }
    if (!text_field(body, len, "ws_url", out->ws_url, sizeof(out->ws_url)) || !plain_text(out->ws_url, false)) {
        out->ws_url[0] = '\0';
    }
    return true;
}

// The message's `id` as it was written (a string with its quotes, or a
// number), to be written back the same.
static void put_id(writer_t *w, pk_json_slice_t id)
{
    if (id.start == NULL || id.len == 0 || id.len > 96) return;
    put(w, "\"id\":");
    put_bytes(w, id.start, id.len);
    put(w, ",");
}

static size_t build_ack(char *out, size_t cap, pk_json_slice_t id, const char *error)
{
    writer_t w;
    writer_init(&w, out, cap);
    put(&w, "{");
    put_id(&w, id);
    put(&w, "\"type\":\"ack\",\"ok\":");
    put(&w, error ? "false" : "true");
    if (error) {
        put(&w, ",\"error\":");
        put_string(&w, error);
    }
    put(&w, "}");
    return writer_done(&w);
}

// The answer to a message nothing could read: by the id the shared reader
// finds in its bytes, so the provider's command fails now.
size_t pk_cloud_build_refusal(const char *message, size_t len, const char *error, char *out, size_t cap)
{
    char id[80];
    bool is_number = false;
    if (!fos_cloud_message_id(message, len, id, sizeof(id), &is_number)) return 0;
    writer_t w;
    writer_init(&w, out, cap);
    put(&w, "{\"id\":");
    if (is_number) put(&w, id);
    else put_string(&w, id);
    put(&w, ",\"type\":\"ack\",\"ok\":false,\"error\":");
    put_string(&w, error);
    put(&w, "}");
    return writer_done(&w);
}

// challenge -> auth: the nonce's bytes, signed with the key enrollment
// registered, which proves the key beyond the bearer token.
static size_t answer_challenge(const char *message, size_t len, const uint8_t seed[32], char *out,
                               size_t cap)
{
    pk_json_slice_t nonce_slice;
    static char nonce_text[PK_BASE64_ENCODED_LEN(FOS_CLOUD_NONCE_MAX) + 8];
    static uint8_t nonce[FOS_CLOUD_NONCE_MAX];
    size_t nonce_len = 0;
    // Not answered when it is no base64 or not the bytes the contract says:
    // the provider's window closes the socket, which is no rejection.
    if (!pk_json_find(message, len, "nonce", &nonce_slice) ||
        !pk_json_as_string(nonce_slice, nonce_text, sizeof(nonce_text)) ||
        !pk_base64_decode_strict(nonce_text, strlen(nonce_text), nonce, sizeof(nonce), &nonce_len) ||
        !fos_cloud_nonce_ok(nonce_len)) {
        return 0;
    }
    uint8_t secret_key[64];
    uint8_t public_key[32];
    uint8_t copy[32];
    uint8_t signature[64];
    memcpy(copy, seed, sizeof(copy));
    crypto_ed25519_key_pair(secret_key, public_key, copy);
    crypto_ed25519_sign(signature, secret_key, nonce, nonce_len);
    crypto_wipe(secret_key, sizeof(secret_key));

    char signature_text[PK_BASE64_ENCODED_LEN(sizeof(signature)) + 1];
    pk_base64_encode(signature, sizeof(signature), signature_text, sizeof(signature_text));
    writer_t w;
    writer_init(&w, out, cap);
    put(&w, "{\"type\":\"auth\",\"signature\":");
    put_string(&w, signature_text);
    put(&w, "}");
    return writer_done(&w);
}

static bool scope_listed(const char *message, size_t len, const char *scope)
{
    pk_json_slice_t scopes, item;
    pk_json_iter_t it;
    char text[48];
    if (!pk_json_find(message, len, "scopes", &scopes) || !pk_json_iter(scopes, &it)) return false;
    while (pk_json_next(&it, NULL, &item)) {
        if (pk_json_as_string(item, text, sizeof(text)) && strcmp(text, scope) == 0) return true;
    }
    return false;
}

// The settings of a push the contract took, onto the config. The keys the
// plane alone reads (the zone, the palette, the colors, the button map, the
// scale) are not the board's to keep: its next picture is drawn with them.
static void apply_settings(pk_json_slice_t settings, pk_config_t *config, pk_cloud_outcome_t *outcome)
{
    pk_json_iter_t it;
    pk_json_slice_t key, value;
    pk_config_t before = *config;
    pk_json_iter(settings, &it);
    while (pk_json_next(&it, &key, &value)) {
        bool flag = false;
        long number = 0;
        if (pk_json_key_is(key, "name")) {
            // The contract takes 256 characters and the board shows 63: what
            // fits, cut between characters.
            static char name[320];
            if (pk_json_as_string(value, name, sizeof(name))) {
                size_t keep = strlen(name);
                if (keep >= sizeof(config->name)) {
                    keep = sizeof(config->name) - 1;
                    while (keep > 0 && ((unsigned char)name[keep] & 0xC0) == 0x80) keep--;
                }
                memset(config->name, 0, sizeof(config->name));
                memcpy(config->name, name, keep);
            }
        } else if (pk_json_key_is(key, "rotate")) {
            if (pk_json_as_long(value, &number)) config->rotate_quarters = (uint8_t)((number / 90) & 3);
            outcome->render = true;
        } else if (pk_json_key_is(key, "deep_sleep")) {
            if (pk_json_as_bool(value, &flag)) config->deep_sleep = flag ? 1 : 0;
        } else if (pk_json_key_is(key, "deep_sleep_on_battery")) {
            if (pk_json_as_bool(value, &flag)) config->deep_sleep_on_battery = flag ? 1 : 0;
        } else if (pk_json_key_is(key, "debug")) {
            if (pk_json_as_bool(value, &flag)) config->debug = flag ? 1 : 0;
        } else {
            outcome->render = true;
        }
    }
    outcome->changed = memcmp(&before, config, sizeof(before)) != 0;
}

static size_t build_state(char *out, size_t cap, pk_json_slice_t id, const pk_cloud_device_t *device)
{
    writer_t w;
    writer_init(&w, out, cap);
    put(&w, "{");
    put_id(&w, id);
    put(&w, "\"type\":\"state\",");
    put_state_fields(&w, device);
    put(&w, "}");
    return writer_done(&w);
}

size_t pk_cloud_handle(const char *message, size_t len, bool truncated, pk_config_t *config,
                       const pk_cloud_device_t *device, const uint8_t seed[32], char *reply,
                       size_t cap, pk_cloud_outcome_t *outcome)
{
    memset(outcome, 0, sizeof(*outcome));
    if (reply && cap) reply[0] = '\0';
    if (message == NULL) return 0;

    // Too long to keep, or no JSON: answered by its id all the same, and it
    // was one of the commands the hub counted.
    if (truncated || !pk_json_valid(message, len)) {
        size_t wrote =
            pk_cloud_build_refusal(message, len, truncated ? "message_too_large" : "invalid_json", reply, cap);
        outcome->verb = wrote > 0;
        snprintf(outcome->type, sizeof(outcome->type), "%s", truncated ? "(too large)" : "(not json)");
        return wrote;
    }
    pk_json_slice_t value, id = {NULL, 0};
    if (!pk_json_find(message, len, "type", &value) ||
        !pk_json_as_string(value, outcome->type, sizeof(outcome->type))) {
        outcome->type[0] = '\0';
        return 0;
    }
    const char *type = outcome->type;
    if (pk_json_find(message, len, "id", &value)) id = value;

    if (strcmp(type, "challenge") == 0) {
        size_t wrote = answer_challenge(message, len, seed, reply, cap);
        outcome->challenge = wrote > 0;
        return wrote;
    }
    if (strcmp(type, "ready") == 0) {
        long pending = 0;
        outcome->ready = true;
        if (pk_json_find(message, len, "pending_commands", &value) && pk_json_as_long(value, &pending) &&
            pending > 0) {
            outcome->pending = pending > 10000 ? 10000 : (int)pending;
        }
        outcome->logs_granted = scope_listed(message, len, "telemetry:logs");
        outcome->metrics_granted = scope_listed(message, len, "telemetry:metrics");
        return 0;
    }
    // What the provider says about what the board said: nothing to answer.
    if (strcmp(type, "error") == 0 || strcmp(type, "ack") == 0) return 0;

    // Anything else is a command, and every command gets its answer.
    outcome->verb = true;
    bool content = false;
    pk_verb_standing_t standing = pk_cloud_contract_verb(type, NULL, &content);
    if (standing == PK_VERB_UNKNOWN) return build_ack(reply, cap, id, "unknown_verb");
    if (standing == PK_VERB_UNSUPPORTED) return build_ack(reply, cap, id, "unsupported_verb");
    // A backend set on the board owns what it shows ("While managed").
    if (content && device->backend && device->backend[0]) {
        return build_ack(reply, cap, id, "backend_managed");
    }

    if (strcmp(type, "set_settings") == 0) {
        pk_json_slice_t settings = {NULL, 0};
        pk_json_find(message, len, "settings", &settings);
        const char *refused = pk_cloud_contract_check_settings(settings);
        if (refused) return build_ack(reply, cap, id, refused);
        apply_settings(settings, config, outcome);
        return build_ack(reply, cap, id, NULL);
    }
    if (strcmp(type, "get_state") == 0) {
        return build_state(reply, cap, id, device);
    }
    if (strcmp(type, "reboot") == 0 || strcmp(type, "restart_runtime") == 0) {
        // One program, one chip: restarting the one is rebooting the other.
        outcome->reboot = true;
        return build_ack(reply, cap, id, NULL);
    }
    if (strcmp(type, "scene_event") == 0) {
        // `{name, payload?}`, as every client reads it: a name of 1 to 63
        // bytes, a payload that is an object or null. The cloud holds the
        // event itself and sends a thin client `render` in its place, so
        // this is the wire's shape checked and nothing more.
        char name[64];
        if (!pk_json_find(message, len, "name", &value) || !pk_json_as_string(value, name, sizeof(name)) ||
            name[0] == '\0') {
            return build_ack(reply, cap, id, "invalid_event");
        }
        if (pk_json_find(message, len, "payload", &value) && !pk_json_is_null(value) &&
            (value.len == 0 || value.start[0] != '{')) {
            return build_ack(reply, cap, id, "invalid_payload");
        }
    }
    // set_scenes, set_current_scene, scene_event, refresh_service_settings,
    // render: the plane has done its half (the set it holds, the scene it
    // shows, the event it ran, the keys it reads). The board's half is to
    // say so and to fetch the picture that came of it.
    outcome->render = true;
    return build_ack(reply, cap, id, NULL);
}
