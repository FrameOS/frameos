// What the board says to FrameOS Cloud and what it makes of the answers:
// the enrollment request, the hello, a challenge signed, every verb of the
// pico profile and the refusals of the others.
#include <stdlib.h>

#include "fos_cloud_link.h"
#include "monocypher-ed25519.h"
#include "pk_base64.h"
#include "pk_cloud_contract.h"
#include "pk_cloud_contract_gen.h"
#include "pk_cloud_session.h"
#include "pk_json.h"
#include "pk_test.h"

// RFC 8032, 7.1, test 1.
static const uint8_t k_seed[32] = {
    0x9d, 0x61, 0xb1, 0x9d, 0xef, 0xfd, 0x5a, 0x60, 0xba, 0x84, 0x4a, 0xf4, 0x92, 0xec, 0x2c, 0xc4,
    0x44, 0x49, 0xc5, 0x69, 0x7b, 0x32, 0x69, 0x19, 0x70, 0x3b, 0xac, 0x03, 0x1c, 0xae, 0x7f, 0x60,
};
static const uint8_t k_public[32] = {
    0xd7, 0x5a, 0x98, 0x01, 0x82, 0xb1, 0x0a, 0xb7, 0xd5, 0x4b, 0xfe, 0xd3, 0xc9, 0x64, 0x07, 0x3a,
    0x0e, 0xe1, 0x72, 0xf3, 0xda, 0xa6, 0x23, 0x25, 0xaf, 0x02, 0x1a, 0x68, 0xf7, 0x07, 0x51, 0x1a,
};
#define PUBLIC_B64 "11qYAYKxCrfVS/7TyWQHOg7hcvPapiMlrwIaaPcHURo="

static pk_cloud_device_t device(void)
{
    pk_cloud_device_t d = {
        .version = "2026.12.11",
        .platform = "pico-2w",
        .panel = "pimoroni.inky_frame_7_3_spectra",
        .preset = "pimoroni-inky-frame-7.3-spectra",
        .name = "frameos-pico",
        .backend = "",
        .width = 800,
        .height = 480,
        .pixel_format = 6,
        .rotate = 90,
        .rtc = true,
    };
    return d;
}

static char s_text[512];
static const char *field(const char *json, const char *path)
{
    pk_json_slice_t value;
    s_text[0] = '\0';
    if (!pk_json_find(json, strlen(json), path, &value)) return "(absent)";
    if (value.start[0] == '"') {
        if (!pk_json_as_string(value, s_text, sizeof(s_text))) return "(unreadable)";
        return s_text;
    }
    size_t len = value.len < sizeof(s_text) - 1 ? value.len : sizeof(s_text) - 1;
    memcpy(s_text, value.start, len);
    s_text[len] = '\0';
    return s_text;
}

static void test_enroll(void)
{
    char key[PK_CLOUD_PUBLIC_KEY_B64_LEN];
    pk_cloud_public_key(k_seed, key);
    CHECK_STR(key, PUBLIC_B64);

    char body[PK_CLOUD_REPLY_MAX];
    pk_cloud_device_t d = device();
    size_t len = pk_cloud_build_enroll(body, sizeof(body), &d, "fct_abc\"123", k_seed);
    CHECK(len > 0 && len == strlen(body) && pk_json_valid(body, len));
    CHECK_STR(field(body, "claim_token"), "fct_abc\"123");
    CHECK_STR(field(body, "public_key"), PUBLIC_B64);
    CHECK_STR(field(body, "frameos_version"), "2026.12.11");
    CHECK_STR(field(body, "name"), "frameos-pico");
    CHECK_STR(field(body, "hardware.platform"), "pico-2w");
    CHECK_STR(field(body, "hardware.device"), "pimoroni.inky_frame_7_3_spectra");
    CHECK_STR(field(body, "hardware.panel"), "pimoroni.inky_frame_7_3_spectra");
    CHECK_STR(field(body, "hardware.hardwarePreset"), "pimoroni-inky-frame-7.3-spectra");
    CHECK_STR(field(body, "hardware.width"), "800");
    CHECK_STR(field(body, "hardware.height"), "480");
    CHECK_STR(field(body, "hardware.pixelFormat"), "6");
    CHECK_STR(field(body, "hardware.rotate"), "90");
    CHECK_STR(field(body, "hardware.rtc"), "true");
    // What makes the plane draw for it.
    CHECK_STR(field(body, "hardware.localRenderSupported"), "false");
    CHECK_STR(field(body, "hardware.renderMode"), "remote");
    CHECK_STR(field(body, "hardware.backend"), "(absent)");
    // The seed never leaves the board.
    CHECK(strstr(body, "nWGxne") == NULL);

    // A board with no panel yet still enrolls, and says so.
    d.panel = "";
    d.preset = "";
    d.width = d.height = 0;
    d.name = "";
    len = pk_cloud_build_enroll(body, sizeof(body), &d, "fct_x", k_seed);
    CHECK(len > 0 && pk_json_valid(body, len));
    CHECK_STR(field(body, "hardware.device"), "");
    CHECK_STR(field(body, "hardware.width"), "0");
    CHECK_STR(field(body, "hardware.pixelFormat"), "(absent)");
    CHECK_STR(field(body, "hardware.hardwarePreset"), "(absent)");
    CHECK_STR(field(body, "name"), "(absent)");

    // A buffer too small is nothing, never half a message.
    d = device();
    for (size_t cap = 0; cap < len; cap += 7) {
        char small[PK_CLOUD_REPLY_MAX];
        memset(small, 'x', sizeof(small));
        CHECK(pk_cloud_build_enroll(small, cap, &d, "fct_x", k_seed) == 0);
        CHECK(cap == 0 || small[0] == '\0');
    }
}

static void test_hello(void)
{
    char text[PK_CLOUD_REPLY_MAX];
    pk_cloud_device_t d = device();
    size_t len = pk_cloud_build_hello(text, sizeof(text), &d);
    CHECK(len > 0 && pk_json_valid(text, len));
    CHECK_STR(field(text, "type"), "hello");
    CHECK_STR(field(text, "frameos_version"), "2026.12.11");
    CHECK_STR(field(text, "hardware.platform"), "pico-2w");
    // The plane holds this board's scenes, their state and which is shown: a
    // checksum here (an empty one above all, which is "my store was wiped")
    // would have the hub send the set again at every check-in.
    CHECK_STR(field(text, "scenes_checksum"), "(absent)");
    CHECK_STR(field(text, "states"), "(absent)");
    CHECK_STR(field(text, "active_scene"), "(absent)");

    d.backend = "http://192.168.1.5:8989";
    len = pk_cloud_build_hello(text, sizeof(text), &d);
    CHECK(len > 0 && pk_json_valid(text, len));
    CHECK_STR(field(text, "hardware.backend"), "http://192.168.1.5:8989");

    len = pk_cloud_build_sleep(text, sizeof(text), 3600, 1798761600u, PK_CLOUD_REASON_CHECKIN);
    CHECK(len > 0 && pk_json_valid(text, len));
    CHECK_STR(field(text, "type"), "sleep");
    CHECK_STR(field(text, "wake_in_seconds"), "3600");
    CHECK_STR(field(text, "next_render_at"), "1798761600");
    CHECK_STR(field(text, "reason"), "checkin");
    len = pk_cloud_build_sleep(text, sizeof(text), 60, 0, "interval");
    CHECK(len > 0 && pk_json_valid(text, len));
    CHECK_STR(field(text, "next_render_at"), "(absent)");

    len = pk_cloud_build_metrics(text, sizeof(text), "{\"heapFree\":123456,\"rssi\":-61}");
    CHECK(len > 0 && pk_json_valid(text, len));
    CHECK_STR(field(text, "type"), "metrics");
    CHECK_STR(field(text, "metrics.heapFree"), "123456");
    CHECK(pk_cloud_build_metrics(text, sizeof(text), "[1]") == 0);
    CHECK(pk_cloud_build_metrics(text, sizeof(text), "{\"a\":") == 0);
    CHECK(pk_cloud_build_metrics(text, sizeof(text), NULL) == 0);
}

static void test_enrollment_answer(void)
{
    pk_cloud_enrollment_t e;
    const char *ok = "{\"access_token\":\"fat_secret\",\"frame_id\":\"0b9d6c1e-6a52-4b8e-9d5e-2a1f6c7d8e9f\","
                     "\"ws_path\":\"/api/frames/ws\",\"status\":\"active\",\"scope\":\"frame\"}";
    CHECK(pk_cloud_read_enrollment(ok, strlen(ok), &e));
    CHECK_STR(e.access_token, "fat_secret");
    CHECK_STR(e.frame_id, "0b9d6c1e-6a52-4b8e-9d5e-2a1f6c7d8e9f");
    CHECK_STR(e.ws_path, "/api/frames/ws");
    CHECK_STR(e.ws_url, "");

    const char *with_url = "{\"access_token\":\"t\",\"frame_id\":\"f\",\"ws_url\":\"wss://hub.example.com/api/frames/ws\"}";
    CHECK(pk_cloud_read_enrollment(with_url, strlen(with_url), &e));
    CHECK_STR(e.ws_url, "wss://hub.example.com/api/frames/ws");
    CHECK_STR(e.ws_path, "");
    // A path or an address that is none is left out, the enrollment stands.
    const char *odd = "{\"access_token\":\"t\",\"frame_id\":\"f\",\"ws_path\":\"api/ws\","
                      "\"ws_url\":\"wss://hub.example.com/a b\"}";
    CHECK(pk_cloud_read_enrollment(odd, strlen(odd), &e));
    CHECK_STR(e.ws_path, "");
    CHECK_STR(e.ws_url, "");
    const char *split = "{\"access_token\":\"t\",\"frame_id\":\"f\",\"ws_path\":\"/ws\\r\\nX: y\"}";
    CHECK(pk_cloud_read_enrollment(split, strlen(split), &e));
    CHECK_STR(e.ws_path, "");

    const char *bad[] = {
        "",
        "not json",
        "{\"frame_id\":\"f\"}",
        "{\"access_token\":\"t\"}",
        "{\"access_token\":\"\",\"frame_id\":\"f\"}",
        "{\"access_token\":7,\"frame_id\":\"f\"}",
        "{\"access_token\":\"t\",\"frame_id\":null}",
        "{\"access_token\":\"t\",\"frame_id\":\"f\"",
        // A token is a header's value and an id a piece of a path.
        "{\"access_token\":\"t\\r\\nHost: evil\",\"frame_id\":\"f\"}",
        "{\"access_token\":\"a b\",\"frame_id\":\"f\"}",
        "{\"access_token\":\"t\",\"frame_id\":\"../../admin\"}",
        "{\"access_token\":\"t\",\"frame_id\":\"f?x=1\"}",
        "{\"access_token\":\"t\",\"frame_id\":\"f g\"}",
    };
    for (size_t i = 0; i < sizeof(bad) / sizeof(bad[0]); i++) {
        CHECK(!pk_cloud_read_enrollment(bad[i], strlen(bad[i]), &e));
    }
    CHECK(!pk_cloud_read_enrollment(NULL, 0, &e));
    // A token longer than the link holds is no token: never half of one.
    char longer[512];
    char token[200];
    memset(token, 'a', sizeof(token));
    token[sizeof(token) - 1] = '\0';
    snprintf(longer, sizeof(longer), "{\"access_token\":\"%s\",\"frame_id\":\"f\"}", token);
    CHECK(!pk_cloud_read_enrollment(longer, strlen(longer), &e));

}

typedef struct {
    pk_config_t config;
    pk_cloud_device_t device;
    pk_cloud_outcome_t outcome;
    char reply[PK_CLOUD_REPLY_MAX];
    size_t len;
} turn_t;

static void turn_init(turn_t *t)
{
    memset(t, 0, sizeof(*t));
    pk_config_defaults(&t->config);
    t->device = device();
}

static void say(turn_t *t, const char *message)
{
    t->len = pk_cloud_handle(message, strlen(message), false, &t->config, &t->device, k_seed, t->reply,
                             sizeof(t->reply), &t->outcome);
    CHECK(t->len == strlen(t->reply));
    CHECK(t->len == 0 || pk_json_valid(t->reply, t->len));
}

static void test_challenge(void)
{
    turn_t t;
    turn_init(&t);
    uint8_t nonce[48];
    for (size_t i = 0; i < sizeof(nonce); i++) nonce[i] = (uint8_t)(i * 7 + 3);
    char nonce_text[PK_BASE64_ENCODED_LEN(sizeof(nonce)) + 1];
    pk_base64_encode(nonce, sizeof(nonce), nonce_text, sizeof(nonce_text));
    char message[512];
    snprintf(message, sizeof(message), "{\"id\":\"c1\",\"nonce\":\"%s\",\"type\":\"challenge\"}", nonce_text);
    say(&t, message);
    CHECK(t.outcome.challenge && !t.outcome.verb && !t.outcome.ready);
    CHECK_STR(field(t.reply, "type"), "auth");
    // The signature is over the nonce's bytes, by the key enrollment sent.
    char signature_text[128];
    snprintf(signature_text, sizeof(signature_text), "%s", field(t.reply, "signature"));
    uint8_t signature[64];
    size_t signature_len = 0;
    CHECK(pk_base64_decode_strict(signature_text, strlen(signature_text), signature, sizeof(signature),
                                  &signature_len) &&
          signature_len == 64);
    CHECK(crypto_ed25519_check(signature, k_public, nonce, sizeof(nonce)) == 0);
    nonce[0] ^= 1;
    CHECK(crypto_ed25519_check(signature, k_public, nonce, sizeof(nonce)) != 0);

    // Not answered: a nonce under 32 bytes, over 256, or no base64.
    pk_base64_encode(nonce, 31, nonce_text, sizeof(nonce_text));
    snprintf(message, sizeof(message), "{\"nonce\":\"%s\",\"type\":\"challenge\"}", nonce_text);
    say(&t, message);
    CHECK(t.len == 0 && !t.outcome.challenge);
    say(&t, "{\"nonce\":\"not base64!\",\"type\":\"challenge\"}");
    CHECK(t.len == 0 && !t.outcome.challenge);
    say(&t, "{\"type\":\"challenge\"}");
    CHECK(t.len == 0 && !t.outcome.challenge);
    say(&t, "{\"nonce\":42,\"type\":\"challenge\"}");
    CHECK(t.len == 0 && !t.outcome.challenge);
    static uint8_t big[FOS_CLOUD_NONCE_MAX + 3];
    static char big_text[PK_BASE64_ENCODED_LEN(sizeof(big)) + 1];
    static char big_message[sizeof(big_text) + 64];
    memset(big, 0x5a, sizeof(big));
    pk_base64_encode(big, sizeof(big), big_text, sizeof(big_text));
    snprintf(big_message, sizeof(big_message), "{\"nonce\":\"%s\",\"type\":\"challenge\"}", big_text);
    say(&t, big_message);
    CHECK(t.len == 0 && !t.outcome.challenge);
    // The longest nonce the contract allows is signed.
    pk_base64_encode(big, FOS_CLOUD_NONCE_MAX, big_text, sizeof(big_text));
    snprintf(big_message, sizeof(big_message), "{\"nonce\":\"%s\",\"type\":\"challenge\"}", big_text);
    say(&t, big_message);
    CHECK(t.outcome.challenge && t.len > 0);
}

static void test_ready(void)
{
    turn_t t;
    turn_init(&t);
    say(&t, "{\"id\":\"r\",\"pending_commands\":3,\"scopes\":[\"frame\",\"telemetry:logs\"],\"type\":\"ready\"}");
    CHECK(t.len == 0 && t.outcome.ready && !t.outcome.verb);
    CHECK(t.outcome.pending == 3 && t.outcome.logs_granted && !t.outcome.metrics_granted);
    say(&t, "{\"type\":\"ready\",\"scopes\":[\"telemetry:metrics\"]}");
    CHECK(t.outcome.ready && t.outcome.pending == 0 && !t.outcome.logs_granted && t.outcome.metrics_granted);
    say(&t, "{\"type\":\"ready\",\"pending_commands\":-4,\"scopes\":\"telemetry:logs\"}");
    CHECK(t.outcome.ready && t.outcome.pending == 0 && !t.outcome.logs_granted);
    // The provider's own acks and errors are heard and not answered.
    say(&t, "{\"type\":\"error\",\"error\":\"invalid_message\"}");
    CHECK(t.len == 0 && !t.outcome.verb);
    say(&t, "{\"type\":\"ack\",\"id\":\"x\",\"ok\":true}");
    CHECK(t.len == 0 && !t.outcome.verb);
}

static void test_verbs(void)
{
    turn_t t;
    turn_init(&t);

    // A scene set: the plane holds it, the board acks it and asks for the
    // picture. The one scene it is sent is not kept.
    say(&t, "{\"id\":\"7f3c\",\"type\":\"set_scenes\",\"checksum\":\"abc\",\"scene_id\":\"rendered-on-server\","
            "\"scenes\":[{\"id\":\"rendered-on-server\",\"nodes\":[],\"edges\":[]}]}");
    CHECK(t.outcome.verb && t.outcome.render && !t.outcome.reboot && !t.outcome.changed);
    CHECK_STR(field(t.reply, "type"), "ack");
    CHECK_STR(field(t.reply, "id"), "7f3c");
    CHECK_STR(field(t.reply, "ok"), "true");
    CHECK_STR(field(t.reply, "error"), "(absent)");

    // A numeric id goes back as the number it was.
    say(&t, "{\"id\":42,\"type\":\"render\"}");
    CHECK(t.outcome.render);
    CHECK_STR(field(t.reply, "id"), "42");
    CHECK(strstr(t.reply, "\"id\":42,") != NULL);

    say(&t, "{\"id\":\"a\",\"type\":\"set_current_scene\",\"scene_id\":\"clock\"}");
    CHECK(t.outcome.render);
    CHECK_STR(field(t.reply, "ok"), "true");
    say(&t, "{\"id\":\"a\",\"type\":\"refresh_service_settings\"}");
    CHECK(t.outcome.render);
    CHECK_STR(field(t.reply, "ok"), "true");
    say(&t, "{\"id\":\"a\",\"type\":\"scene_event\",\"name\":\"next\",\"payload\":{}}");
    CHECK(t.outcome.render);
    CHECK_STR(field(t.reply, "ok"), "true");
    say(&t, "{\"id\":\"a\",\"type\":\"scene_event\",\"name\":\"next\",\"payload\":null}");
    CHECK(t.outcome.render);
    say(&t, "{\"id\":\"a\",\"type\":\"scene_event\",\"name\":\"next\"}");
    CHECK(t.outcome.render);
    say(&t, "{\"id\":\"a\",\"type\":\"scene_event\",\"payload\":{}}");
    CHECK(!t.outcome.render);
    CHECK_STR(field(t.reply, "error"), "invalid_event");
    say(&t, "{\"id\":\"a\",\"type\":\"scene_event\",\"name\":\"\"}");
    CHECK_STR(field(t.reply, "error"), "invalid_event");
    // The event's old spelling of the field is no name.
    say(&t, "{\"id\":\"a\",\"type\":\"scene_event\",\"event\":\"next\"}");
    CHECK_STR(field(t.reply, "error"), "invalid_event");
    // 63 bytes is a name, 64 is not.
    {
        char message[200];
        char name[65];
        memset(name, 'n', sizeof(name));
        name[63] = '\0';
        snprintf(message, sizeof(message), "{\"id\":\"a\",\"type\":\"scene_event\",\"name\":\"%s\"}", name);
        say(&t, message);
        CHECK(t.outcome.render);
        name[63] = 'n';
        name[64] = '\0';
        snprintf(message, sizeof(message), "{\"id\":\"a\",\"type\":\"scene_event\",\"name\":\"%s\"}", name);
        say(&t, message);
        CHECK_STR(field(t.reply, "error"), "invalid_event");
    }
    say(&t, "{\"id\":\"a\",\"type\":\"scene_event\",\"name\":\"next\",\"payload\":[1]}");
    CHECK(!t.outcome.render);
    CHECK_STR(field(t.reply, "error"), "invalid_payload");
    say(&t, "{\"id\":\"a\",\"type\":\"scene_event\",\"name\":\"next\",\"payload\":\"x\"}");
    CHECK_STR(field(t.reply, "error"), "invalid_payload");

    say(&t, "{\"id\":\"b\",\"type\":\"reboot\"}");
    CHECK(t.outcome.reboot && !t.outcome.render);
    CHECK_STR(field(t.reply, "ok"), "true");
    say(&t, "{\"id\":\"b\",\"type\":\"restart_runtime\"}");
    CHECK(t.outcome.reboot);

    say(&t, "{\"id\":\"s1\",\"type\":\"get_state\"}");
    CHECK(t.outcome.verb && !t.outcome.render);
    CHECK_STR(field(t.reply, "type"), "state");
    CHECK_STR(field(t.reply, "id"), "s1");
    CHECK_STR(field(t.reply, "frameos_version"), "2026.12.11");
    CHECK_STR(field(t.reply, "hardware.rotate"), "90");
    CHECK_STR(field(t.reply, "scenes_checksum"), "(absent)");

    // Every verb of the contract is served or refused by name; none hangs.
    int served = 0;
    for (int i = 0; i < PK_CONTRACT_VERBS_COUNT; i++) {
        char message[128];
        snprintf(message, sizeof(message), "{\"id\":\"v%d\",\"type\":\"%s\"}", i, k_pk_contract_verbs[i].verb);
        say(&t, message);
        CHECK(t.outcome.verb && t.len > 0);
        if (k_pk_contract_verbs[i].supported) {
            served++;
            CHECK(strcmp(field(t.reply, "error"), "unsupported_verb") != 0);
        } else {
            CHECK_STR(field(t.reply, "error"), "unsupported_verb");
            CHECK(!t.outcome.render && !t.outcome.reboot && !t.outcome.changed);
        }
    }
    CHECK(served == 9);
    say(&t, "{\"id\":\"x\",\"type\":\"shell\",\"command\":\"reboot\"}");
    CHECK(t.outcome.verb && !t.outcome.reboot);
    CHECK_STR(field(t.reply, "error"), "unknown_verb");

    // No type: nothing to answer, nothing done.
    say(&t, "{\"id\":\"x\"}");
    CHECK(t.len == 0 && !t.outcome.verb);
    say(&t, "{\"id\":\"x\",\"type\":7}");
    CHECK(t.len == 0 && !t.outcome.verb);
}

static void test_settings(void)
{
    turn_t t;
    turn_init(&t);
    say(&t, "{\"id\":\"s\",\"type\":\"set_settings\",\"settings\":{\"name\":\"Hall\",\"rotate\":270,"
            "\"deep_sleep\":true,\"deep_sleep_on_battery\":false,\"debug\":true}}");
    CHECK_STR(field(t.reply, "ok"), "true");
    CHECK(t.outcome.changed && t.outcome.render);
    CHECK_STR(t.config.name, "Hall");
    CHECK(t.config.rotate_quarters == 3 && t.config.deep_sleep == 1 && t.config.deep_sleep_on_battery == 0 &&
          t.config.debug == 1);

    // The same again changes nothing: no flash write.
    say(&t, "{\"id\":\"s\",\"type\":\"set_settings\",\"settings\":{\"name\":\"Hall\",\"deep_sleep\":true}}");
    CHECK_STR(field(t.reply, "ok"), "true");
    CHECK(!t.outcome.changed && !t.outcome.render);

    // What the plane alone reads: taken, a new picture owed, nothing kept.
    say(&t, "{\"id\":\"s\",\"type\":\"set_settings\",\"settings\":{\"timezone\":\"Europe/Brussels\","
            "\"palette\":{\"colors\":[\"#000000\",\"#ffffff\"]},\"colors\":{\"dither\":\"warm\"},"
            "\"render_scale\":2,\"event_map\":[]}}");
    CHECK_STR(field(t.reply, "ok"), "true");
    CHECK(!t.outcome.changed && t.outcome.render);

    // One bad key refuses the whole push, and nothing of it is applied.
    pk_config_t before = t.config;
    say(&t, "{\"id\":\"s\",\"type\":\"set_settings\",\"settings\":{\"name\":\"Other\",\"rotate\":45}}");
    CHECK_STR(field(t.reply, "ok"), "false");
    CHECK_STR(field(t.reply, "error"), "invalid_settings");
    CHECK(memcmp(&before, &t.config, sizeof(before)) == 0 && !t.outcome.changed && !t.outcome.render);
    say(&t, "{\"id\":\"s\",\"type\":\"set_settings\",\"settings\":{\"name\":\"Other\",\"wifi_ssid\":\"x\"}}");
    CHECK_STR(field(t.reply, "error"), "setting_not_allowed");
    CHECK(memcmp(&before, &t.config, sizeof(before)) == 0);
    say(&t, "{\"id\":\"s\",\"type\":\"set_settings\"}");
    CHECK_STR(field(t.reply, "error"), "invalid_settings");
    say(&t, "{\"id\":\"s\",\"type\":\"set_settings\",\"settings\":[]}");
    CHECK_STR(field(t.reply, "error"), "invalid_settings");

    // A name longer than the board shows is cut between characters.
    char message[700];
    char name[200];
    for (size_t i = 0; i + 1 < sizeof(name); i += 2) memcpy(name + i, "\xc3\xa9", 2); // é
    name[198] = '\0';
    snprintf(message, sizeof(message), "{\"id\":\"s\",\"type\":\"set_settings\",\"settings\":{\"name\":\"%s\"}}", name);
    say(&t, message);
    CHECK_STR(field(t.reply, "ok"), "true");
    size_t kept = strlen(t.config.name);
    CHECK(kept > 0 && kept < sizeof(t.config.name) && kept % 2 == 0);
    CHECK(((unsigned char)t.config.name[kept - 1] & 0xC0) == 0x80);
}

static void test_backend_managed(void)
{
    // A backend set on the board owns what it shows: the cloud's content
    // verbs are refused by name, the rest are served.
    turn_t t;
    turn_init(&t);
    t.device.backend = "http://192.168.1.5:8989";
    const char *content[] = {"set_scenes", "set_current_scene", "set_settings", "scene_event", "render",
                             "refresh_service_settings"};
    for (size_t i = 0; i < sizeof(content) / sizeof(content[0]); i++) {
        char message[200];
        snprintf(message, sizeof(message),
                 "{\"id\":\"m\",\"type\":\"%s\",\"name\":\"next\",\"settings\":{\"name\":\"Other\"}}", content[i]);
        say(&t, message);
        bool is_content = false;
        pk_cloud_contract_verb(content[i], NULL, &is_content);
        if (is_content) {
            CHECK_STR(field(t.reply, "error"), "backend_managed");
            CHECK(!t.outcome.render && !t.outcome.changed);
        } else {
            CHECK_STR(field(t.reply, "ok"), "true");
        }
    }
    CHECK(strcmp(t.config.name, "Other") != 0);
    say(&t, "{\"id\":\"m\",\"type\":\"get_state\"}");
    CHECK_STR(field(t.reply, "hardware.backend"), "http://192.168.1.5:8989");
    say(&t, "{\"id\":\"m\",\"type\":\"reboot\"}");
    CHECK(t.outcome.reboot);
}

static void test_unreadable(void)
{
    turn_t t;
    turn_init(&t);
    // Cut off by the link's limit: answered by the id its start still has.
    const char *start = "{\"id\":\"big1\",\"type\":\"set_scenes\",\"scenes\":[{\"id\":\"a\",\"nodes\":[";
    t.len = pk_cloud_handle(start, strlen(start), true, &t.config, &t.device, k_seed, t.reply, sizeof(t.reply),
                            &t.outcome);
    CHECK(t.outcome.verb && !t.outcome.render);
    CHECK_STR(field(t.reply, "id"), "big1");
    CHECK_STR(field(t.reply, "error"), "message_too_large");
    // A whole message is refused the same when the link says it was cut.
    const char *whole = "{\"id\":9,\"type\":\"render\"}";
    t.len = pk_cloud_handle(whole, strlen(whole), true, &t.config, &t.device, k_seed, t.reply, sizeof(t.reply),
                            &t.outcome);
    CHECK(!t.outcome.render);
    CHECK(strstr(t.reply, "\"id\":9,") != NULL);
    CHECK_STR(field(t.reply, "error"), "message_too_large");

    say(&t, "{\"id\":\"j1\",\"type\":\"render\",}");
    CHECK(t.outcome.verb && !t.outcome.render);
    CHECK_STR(field(t.reply, "id"), "j1");
    CHECK_STR(field(t.reply, "error"), "invalid_json");
    // No id to answer by: nothing is said.
    say(&t, "{\"type\":\"render\",}");
    CHECK(t.len == 0 && !t.outcome.verb && !t.outcome.render);
    say(&t, "garbage");
    CHECK(t.len == 0 && !t.outcome.render);
    say(&t, "");
    CHECK(t.len == 0);
    t.len = pk_cloud_handle(NULL, 0, false, &t.config, &t.device, k_seed, t.reply, sizeof(t.reply), &t.outcome);
    CHECK(t.len == 0);

    // An id too long to write back is left out; the ack still goes.
    char message[400];
    char id[200];
    memset(id, 'i', sizeof(id));
    id[sizeof(id) - 1] = '\0';
    snprintf(message, sizeof(message), "{\"id\":\"%s\",\"type\":\"render\"}", id);
    say(&t, message);
    CHECK(t.outcome.render);
    CHECK_STR(field(t.reply, "id"), "(absent)");
    CHECK_STR(field(t.reply, "ok"), "true");

    // A reply buffer too small says nothing, and the verb is still done.
    char tiny[8];
    const char *render = "{\"id\":\"r\",\"type\":\"render\"}";
    size_t wrote = pk_cloud_handle(render, strlen(render), false, &t.config, &t.device, k_seed, tiny, sizeof(tiny),
                                   &t.outcome);
    CHECK(wrote == 0 && tiny[0] == '\0' && t.outcome.render);
}

// Bytes the board did not make: nothing read past them, nothing written
// past the reply.
static void test_noise(void)
{
    turn_t t;
    turn_init(&t);
    const char *seeds[] = {
        "{\"id\":\"n\",\"type\":\"set_settings\",\"settings\":{\"name\":\"Hall\",\"rotate\":90,\"palette\":{\"colors\":[\"#000000\"]}}}",
        "{\"id\":\"c\",\"nonce\":\"AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA=\",\"type\":\"challenge\"}",
        "{\"id\":1,\"pending_commands\":2,\"scopes\":[\"telemetry:logs\"],\"type\":\"ready\"}",
        "{\"id\":\"e\",\"type\":\"scene_event\",\"name\":\"next\",\"payload\":{}}",
    };
    unsigned state = 12345;
    for (size_t s = 0; s < sizeof(seeds) / sizeof(seeds[0]); s++) {
        size_t len = strlen(seeds[s]);
        for (int round = 0; round < 400; round++) {
            // An allocation of exactly the message's size: a read past it is ASan's.
            state = state * 1103515245u + 12345u;
            size_t cut = round < 100 ? len * (size_t)round / 100 : len;
            char *copy = malloc(cut ? cut : 1);
            memcpy(copy, seeds[s], cut);
            if (round >= 100 && cut > 0) {
                state = state * 1103515245u + 12345u;
                copy[(state >> 8) % cut] = (char)(state >> 16);
            }
            char reply[PK_CLOUD_REPLY_MAX];
            pk_cloud_outcome_t outcome;
            size_t wrote = pk_cloud_handle(copy, cut, (round % 7) == 0, &t.config, &t.device, k_seed, reply,
                                           sizeof(reply), &outcome);
            CHECK(wrote < sizeof(reply) && reply[wrote] == '\0');
            CHECK(wrote == 0 || pk_json_valid(reply, wrote));
            CHECK(t.config.rotate_quarters < 4);
            CHECK(memchr(t.config.name, '\0', sizeof(t.config.name)) != NULL);
            free(copy);
        }
    }
}

int main(void)
{
    test_enroll();
    test_hello();
    test_enrollment_answer();
    test_challenge();
    test_ready();
    test_verbs();
    test_settings();
    test_backend_managed();
    test_unreadable();
    test_noise();
    return pk_test_result("test_pk_cloud_session");
}
