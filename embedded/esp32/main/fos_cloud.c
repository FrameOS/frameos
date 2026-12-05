#include "fos_cloud.h"
#include "fos_checkin.h"
#include "fos_restart.h"
#include "fos_buzzer.h"
#include "fos_cloud_contract.h"
#include "fos_cloud_contract_gen.h"
#include "fos_json_guard.h"

#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <strings.h>
#include <sys/stat.h>
#include <time.h>

#include "freertos/FreeRTOS.h"
#include "freertos/semphr.h"
#include "freertos/queue.h"
#include "freertos/task.h"

#include "cJSON.h"
#include "esp_app_desc.h"
#include "esp_ota_ops.h"
#include "esp_chip_info.h"
#include "esp_private/esp_clk.h"
#include "esp_crt_bundle.h"
#include "esp_heap_caps.h"
#include "esp_http_client.h"
#include "esp_mac.h"
#include "esp_log.h"
#include "esp_random.h"
#include "esp_system.h"
#include "esp_timer.h"
#include "mbedtls/base64.h"
#include "monocypher.h"
#include "monocypher-ed25519.h"
#include "nvs.h"

#include "fos_assets.h"
#include "fos_assets_sd.h"
#include "fos_charger.h"
#include "fos_codec.h"
#include "fos_gauge.h"
#include "fos_imu.h"
#include "fos_rotation.h"
#include "fos_touch.h"
#include "fos_client.h"
#include "fos_i2c.h"
#include "fos_rtc.h"
#include "fos_config.h"
#include "fos_events.h"
#include "fos_mem.h"
#include "fos_http.h"
#include "fos_lan_access.h"
#include "fos_ota.h"
#include "fos_scenes.h"
#include "fos_schedule.h"
#include "fos_tz.h"
#include "fos_url_guard.h"
#include "fos_settings.h"
#include "fos_wifi.h"
#include "fos_netguard.h"
#include "frameos_display.h"
#include "frameos_nim.h"

/* The management WebSocket needs the esp_websocket_client managed component
 * (declared in main/idf_component.yml). Guarded so an offline configure with
 * the component manager disabled still builds an enrollment-only firmware. */
#if defined(__has_include)
#if __has_include("esp_websocket_client.h")
#include "esp_websocket_client.h"
#define FOS_CLOUD_HAVE_WS 1
#endif
#endif

static const char *TAG = "fos_cloud";
static const char *NVS_NS = "frameos";

#define FOS_CLOUD_FRAME_ID_LEN 64
#define FOS_CLOUD_WS_PATH_LEN 128
#define FOS_CLOUD_HTTP_TIMEOUT_MS 20000
#define FOS_CLOUD_RESPONSE_MAX 2048
#define FOS_CLOUD_BACKOFF_MIN_MS (10 * 1000)
#define FOS_CLOUD_BACKOFF_MAX_MS (15 * 60 * 1000)
/* Enrollment's 5.1 KB is the most it was seen to use, with the provider
 * answers off the stack (response_alloc); docs/esp32-memory.md "Task stacks"
 * has the rule (the peak plus 3 KB) and the measurement. */
#define FOS_CLOUD_TASK_STACK 8704
/* Device cap on a single management WebSocket text frame. Deliberately well
 * under the provider-side limit: the reassembly buffer plus the cJSON tree of
 * a max-size set_scenes already crowd an ESP32. It bounds one message, not
 * what the frame stores: a set grows past it a scenes_patch at a time, as
 * far as /state has room (fos_scene_store.h). */
#define FOS_CLOUD_WS_MAX_MSG (512 * 1024)
#define FOS_CLOUD_NONCE_MAX 256
/* WS redial: jittered exponential backoff per docs/cloud-frames.md. */
#define FOS_CLOUD_WS_BACKOFF_MIN_MS (5 * 1000)
#define FOS_CLOUD_WS_BACKOFF_MAX_MS (5 * 60 * 1000)
/* docs/cloud-frames.md: demote to standalone after 3 consecutive auth
 * rejections (HTTP 401 on the upgrade, or a 4401 close from the provider). */
#define FOS_CLOUD_WS_AUTH_FAILURES_MAX 3
#define FOS_CLOUD_WS_AUTH_CLOSE_CODE 4401
/* No ready session for this long (while enrolled, with WiFi up) → destroy
 * and recreate the client. esp_websocket_client does not redial after a
 * clean server close (the hub closes cleanly on an auth timeout, which a
 * long e-paper refresh can cause by starving the handshake), and a failed
 * client init/start was never retried at all — either way the link used to
 * stay dead until a reboot. */
#define FOS_CLOUD_WS_STALL_RESTART_US (120LL * 1000 * 1000)
/* Memory floors for opening the management WebSocket, split by pool because
 * the dial draws on both and they run out for different reasons.
 *
 * INTERNAL pays for the client's own task stack (task_stack below, ~10 KB)
 * and lwIP's socket and pbufs. PSRAM pays for the mbedTLS handshake: the
 * build sets CONFIG_MBEDTLS_EXTERNAL_MEM_ALLOC, so record buffers and
 * certificate work come from there. The observed failure when PSRAM runs dry
 * is "Dynamic Impl: alloc(4770 bytes) failed" followed by
 * mbedtls_ssl_handshake -0x7F00; when internal runs dry it is esp-tls
 * "delayed connect error: Connection reset by peer", which reads exactly
 * like a network fault. Both have cost real debugging time, so check first
 * and say which pool is short.
 *
 * An earlier version of this guard demanded 48 KB INTERNAL, copied from the
 * log uploader's thresholds. That was wrong for this path: those thresholds
 * predate mbedTLS being pushed to PSRAM, and a frame with a healthy PSRAM
 * budget but a busy internal pool would refuse to dial for no reason.
 *
 * These are floors for STARTING a session, not for keeping one — an
 * established connection costs far less. */
/* FOS_CLOUD_WS_MIN_INTERNAL_FREE / _BLOCK live in fos_cloud.h so `status`
 * prints the same numbers this guard enforces. */
#define FOS_CLOUD_WS_MIN_PSRAM_FREE (128 * 1024)
/* How long scene_ack waits for the render task to hot-load a pushed payload. */
#define FOS_CLOUD_SCENE_ACK_TIMEOUT_MS (120 * 1000)
/* Asset verbs (docs/cloud-frames.md assets_list/asset_get). Files are read
 * off the SD card and streamed as base64 asset_chunk frames from the cloud
 * task — never from the WS event handler, which must stay responsive. The
 * caps match the reference provider: it refuses to cache anything bigger. */
#define FOS_CLOUD_ASSET_MAX_FILE_BYTES (8u * 1024u * 1024u)
#define FOS_CLOUD_ASSET_CHUNK_BYTES (24u * 1024u)
/* The asset limits are the contract's (fos_cloud_contract_gen.h, generated
 * from docs/cloud-frames-contract.json): the two planes must agree on what
 * the device accepts, and a private copy here drifted from it once. */
#define FOS_CLOUD_ASSET_LIST_MAX_ENTRIES FOS_CONTRACT_ASSET_LIST_MAX_ENTRIES
#define FOS_CLOUD_ASSET_LIST_MAX_DEPTH 8
#define FOS_CLOUD_ASSET_PATH_MAX 256
#define FOS_CLOUD_ASSET_JOB_QUEUE_DEPTH 8
/* Log forwarding: every structured log line (frameos_nim_log_hook) is teed
 * into a small queue while the WS session is live AND the provider granted
 * telemetry:logs, then the cloud task coalesces the queue into one
 * `log_batch` per 1 s tick. The queue is a tick coalescer, not a store: a
 * full queue drops the line, and a refused send is simply forgotten (the
 * hub's error acks — rate_limited, insufficient_scope — are documented as
 * non-fatal notices). The store is the device ring (frameos_nim_log_recent):
 * the lines the tap could not queue — logged before the session, or while
 * the socket was down — are replayed from it, by ring sequence, on the next
 * session_ready (ws_replay_missed_log). One batch per second also stays far
 * under the hub's 120 batches/min cap, which a per-line send would trip
 * during a render burst. */
#define FOS_CLOUD_LOG_QUEUE_DEPTH 64
#define FOS_CLOUD_LOG_BATCH_MAX 60
#define FOS_CLOUD_LOG_LINE_MAX 2048

static fos_cloud_state_t s_state = FOS_CLOUD_NONE;
static char s_last_error[96] = "";
static char s_access_token[FOS_CLOUD_TOKEN_LEN] = "";
static char s_frame_id[FOS_CLOUD_FRAME_ID_LEN] = "";
static char s_ws_path[FOS_CLOUD_WS_PATH_LEN] = "";
/* Optional full ws(s):// URL from enrollment: where the management WebSocket
 * actually lives when that differs from {cloud_url}{ws_path} (a dev provider
 * whose frame hub is a second process on its own port). Empty = use
 * cloud_url + ws_path. */
static char s_ws_url[FOS_URL_LEN] = "";
static bool s_ws_ready = false;
/* The ready frame's `pending_commands` and how many verbs this session has
 * dispatched since. fos_cloud_wait_initial_commands holds a boot's first
 * render on them, so a scene switch that waited out a deep sleep lands in
 * THAT render instead of after a wasted one (30 s on a 13.3" Spectra).
 * -1 = no ready frame yet this session. */
static volatile int s_initial_pending = -1;
static volatile int s_initial_dispatched = 0;
/* When the ready frame or the session's last verb came: a check-in closes
 * after a quiet moment past it (fos_checkin.h). */
static volatile int64_t s_last_verb_us = 0;
static TaskHandle_t s_task = NULL;

/* A board without PSRAM (fos_checkin.h): its TLS is on the internal heap,
 * one session at a time, so the management socket is opened for a check-in
 * after a pass and closed again, never kept. Decided once, at the first ask:
 * the PSRAM a board has does not change. */
static int s_in_turns = -1;
/* The link's one turn on such a board: the check-in holds it while its
 * socket is open, an update's run (fos_ota.c) while it fetches. A counting
 * semaphore, not a mutex: the render task takes it for a check-in and the
 * cloud task gives it back once the socket is down. */
static SemaphoreHandle_t s_link_turn = NULL;
/* The render task asks (open), the cloud task dials; the render task asks it
 * closed (closing), the cloud task stops the client, gives the turn back
 * and clears both. */
static volatile bool s_checkin_open = false;
static volatile bool s_checkin_closing = false;
static int64_t s_checkin_opened_us = 0;
static volatile int64_t s_checkin_last_end_us = -1;
static uint32_t s_checkin_back_in_s = 0;
static int64_t s_checkin_next_render_at = 0;

bool fos_cloud_link_in_turns(void)
{
    if (s_in_turns < 0) s_in_turns = heap_caps_get_total_size(MALLOC_CAP_SPIRAM) == 0 ? 1 : 0;
    return s_in_turns == 1;
}

bool fos_cloud_link_turn_take(uint32_t wait_ms)
{
    if (!fos_cloud_link_in_turns()) return true;
    if (s_link_turn == NULL) return true; /* before fos_cloud_start: nothing else holds it */
    return xSemaphoreTake(s_link_turn, pdMS_TO_TICKS(wait_ms)) == pdTRUE;
}

void fos_cloud_link_turn_give(void)
{
    if (!fos_cloud_link_in_turns() || s_link_turn == NULL) return;
    xSemaphoreGive(s_link_turn);
}

fos_cloud_state_t fos_cloud_state(void) { return s_state; }

const char *fos_cloud_state_name(void)
{
    switch (s_state) {
        case FOS_CLOUD_PENDING: return "pending";
        case FOS_CLOUD_ENROLLED: return "enrolled";
        case FOS_CLOUD_ERROR: return "error";
        default: return "none";
    }
}

const char *fos_cloud_last_error(void) { return s_last_error; }
const char *fos_cloud_frame_id(void) { return s_frame_id; }

bool fos_cloud_api_access(char *url, size_t url_len,
                          char *frame_id, size_t frame_id_len,
                          char *auth_header, size_t auth_len)
{
    const fos_config_t *config = fos_config();
    if (s_state != FOS_CLOUD_ENROLLED || s_access_token[0] == '\0' ||
        s_frame_id[0] == '\0' || config->cloud_url[0] == '\0') {
        return false;
    }
    if (url != NULL) {
        strlcpy(url, config->cloud_url, url_len);
        size_t len = strlen(url);
        while (len > 0 && url[len - 1] == '/') url[--len] = '\0';
    }
    if (frame_id != NULL) strlcpy(frame_id, s_frame_id, frame_id_len);
    if (auth_header != NULL) {
        snprintf(auth_header, auth_len, "Bearer %s", s_access_token);
    }
    return true;
}
bool fos_cloud_ws_connected(void) { return s_ws_ready; }

size_t fos_cloud_task_stack_free(void)
{
    return s_task != NULL ? (size_t)uxTaskGetStackHighWaterMark(s_task) : 0;
}

static void set_last_error(const char *message)
{
    strlcpy(s_last_error, message ? message : "", sizeof(s_last_error));
}

/* ------------------------------------------------------------- NVS helpers */

static bool nvs_load_str(const char *key, char *out, size_t out_len)
{
    nvs_handle_t nvs;
    out[0] = '\0';
    if (nvs_open(NVS_NS, NVS_READONLY, &nvs) != ESP_OK) return false;
    size_t len = out_len;
    esp_err_t err = nvs_get_str(nvs, key, out, &len);
    nvs_close(nvs);
    if (err != ESP_OK) out[0] = '\0';
    return err == ESP_OK && out[0] != '\0';
}

static esp_err_t nvs_store_str(const char *key, const char *value)
{
    nvs_handle_t nvs;
    esp_err_t err = nvs_open(NVS_NS, NVS_READWRITE, &nvs);
    if (err != ESP_OK) return err;
    err = nvs_set_str(nvs, key, value);
    if (err == ESP_OK) err = nvs_commit(nvs);
    nvs_close(nvs);
    return err;
}

/* The scenes a frame holds are offered to a provider (hello's `scene_count`,
 * which makes it ask with `scenes_get`) only when they are not what that
 * provider pushed, and once per set: a provider asks again on every connect
 * while its owner has not imported them, and reading every scene file is
 * about half a second each on a 32 MB board's /state, on every wake of a
 * sleeping one. The etag of the set last sent is kept (`cloud_sg_etag`);
 * the provider keeps the snapshot of it, and a changed set is offered again. */
static bool scenes_worth_offering(void)
{
    if (fos_scenes_from_cloud()) return false;
    char sent[FOS_SCENES_ETAG_LEN] = "";
    nvs_load_str("cloud_sg_etag", sent, sizeof(sent));
    return strcmp(sent, fos_scenes_etag()) != 0;
}

/* Drop a key; a missing key is success. */
static void nvs_erase_key_quiet(const char *key)
{
    nvs_handle_t nvs;
    if (nvs_open(NVS_NS, NVS_READWRITE, &nvs) != ESP_OK) return;
    esp_err_t err = nvs_erase_key(nvs, key);
    if (err == ESP_OK) nvs_commit(nvs);
    nvs_close(nvs);
}

/* ------------------------------------------------- provider URL transport */

/* The rules themselves live in fos_url_guard.c (host-tested); these are
 * the two wire shapes the cloud link uses. */
_Static_assert(FOS_URL_GUARD_LEN == FOS_URL_LEN, "fos_url_guard buffers mirror FOS_URL_LEN");

/* Everything this link carries — the single-use claim token, the bearer
 * access token, every scene push — is forgeable by an on-path attacker over
 * plain HTTP, so http:// (and its ws:// downgrade) is accepted only for hosts
 * where there is no meaningful third party on the path (docs/cloud-link.md,
 * fos_url_host_is_local). */
bool fos_cloud_url_transport_ok(const char *url, const char **reason)
{
    return fos_url_transport_ok(url, false, reason);
}

/* Enrollment's optional ws_url override (docs/cloud-frames.md): a full
 * WebSocket URL, held to the same rule as cloud_url. */
static bool ws_url_transport_ok(const char *url, const char **reason)
{
    return fos_url_transport_ok(url, true, reason);
}

/* Drop a ws_url override: NVS, the live copy, and the dial URI built from it.
 * Used by the stale-override guard and by `set cloud_wsurl ""`. */
void fos_cloud_clear_ws_url(void)
{
    if (s_ws_url[0]) {
        ESP_LOGW(TAG, "ws: clearing ws_url override; dialing cloud_url + ws_path instead");
    }
    memset(s_ws_url, 0, sizeof(s_ws_url));
    nvs_erase_key_quiet("cloud_wsurl");
}

const char *fos_cloud_ws_url(void) { return s_ws_url; }

/* --------------------------------------------- private-network egress policy */

/* docs/cloud-frames.md: an enrolled frame runs scenes the *provider* installed,
 * from inside the owner's LAN. So while the link is up, scene HTTP to
 * private/link-local addresses is denied — otherwise a compromised provider
 * account is an SSRF pivot onto the owner's router, NAS and IoT devices. The
 * classifier and the enforcement live in fos_netguard.c (mirroring the native
 * runtime's utils/http_client.nim); this file owns the *trigger*, because this
 * is the only place that knows whether we are cloud-managed.
 *
 * Off whenever the frame is not enrolled AND not rendering provider scenes. A
 * standalone or backend-managed frame runs the owner's own scenes, where
 * reaching the LAN is the point. But enrollment alone is the wrong key: a
 * demotion (cloud_demote) keeps rendering the last provider-pushed scenes, and
 * those must not gain LAN access just because the link died — so the deny also
 * keys on fos_scenes_from_cloud(), the persisted record of who installed the
 * resident scenes (see fos_scenes.h). */

/* Exempt one provider endpoint, as "host:port" with the scheme's default port
 * filled in — the same shape fos_netguard_url_allowed() derives from a request
 * URL, so the two always agree. */
static void netguard_exempt_provider_url(const char *url, bool ws)
{
    bool is_secure = false;
    char hostport[FOS_URL_LEN];
    char host[FOS_URL_LEN];

    if (url == NULL || url[0] == '\0') return;
    if (!fos_url_split_scheme(url, ws ? "wss://" : "https://", ws ? "ws://" : "http://",
                          &is_secure, hostport, sizeof(hostport))) {
        return;
    }
    fos_url_host_only(hostport, host, sizeof(host));
    if (host[0] == '\0') return;

    int port = is_secure ? 443 : 80;
    if (hostport[0] == '[') {
        const char *close = strchr(hostport, ']');
        if (close != NULL && close[1] == ':') port = atoi(close + 2);
    } else {
        const char *colon = strrchr(hostport, ':');
        /* Only a single colon is a port; more than one is a bare IPv6
         * literal, which fos_url_host_only() has already dealt with. */
        if (colon != NULL && strchr(hostport, ':') == colon) port = atoi(colon + 1);
    }
    if (port <= 0 || port > 65535) return;
    fos_netguard_set_exempt(host, port);
}

/* Recompute and apply. Cheap enough to call on every cloud-task tick (two URL
 * splits and a couple of string copies), which is what keeps a console toggle
 * of `allow_local_network` live without a restart. */
static void apply_network_policy(void)
{
    /* 0 = deny off, 1 = deny on (enrolled), 2 = deny on (demoted but still
     * rendering cloud scenes), -1 = nothing logged yet. */
    static int logged_state = -1;
    const fos_config_t *config = fos_config();
    const bool managed = (s_state == FOS_CLOUD_ENROLLED);
    const bool cloud_scenes = fos_scenes_from_cloud();
    /* Keyed on who installed the scenes (the cloud), not on where a scene came
     * from: until 2026.10.16 a store-origin scene (origin.storeSceneId) armed
     * the deny on any frame, but provenance is not something the frame can
     * keep true across copies and imports. What a scene reaches for is shown
     * when it is installed (frontend/src/utils/sceneAccess.ts). */
    const bool active = (managed || cloud_scenes) && !config->allow_local_network;

    fos_netguard_clear_exempt();
    if (active && managed) {
        /* The local admin linked this provider deliberately — possibly a dev
         * provider on the LAN — so the provider's own endpoints must not be
         * collateral damage. Both the API base URL and the optional ws_url
         * override (a dev frame hub on its own port) count as "the provider". */
        netguard_exempt_provider_url(config->cloud_url, false);
        netguard_exempt_provider_url(s_ws_url, true);
    }
    /* Not enrolled but still holding cloud scenes: the link (and its URLs)
     * are gone, so there is no provider host to exempt — exempts stay clear
     * and the deny covers everything private. */
    fos_netguard_set_policy(active);

    const int state = active ? (managed ? 1 : 2) : 0;
    if (state != logged_state) {
        logged_state = state;
        if (state == 1) {
            ESP_LOGW(TAG, "scene HTTP to private/link-local addresses is now blocked "
                          "(cloud-managed frame); override locally with "
                          "`set allow_local_network 1`");
        } else if (state == 2) {
            /* ESP_LOGW, not LOGI: LOGI is compiled out in every profile and
             * this state must be visible on the serial stream. */
            ESP_LOGW(TAG, "scene HTTP to private/link-local addresses stays blocked: "
                          "frame is no longer cloud-managed but the resident scenes "
                          "were pushed by the provider; upload scenes locally, sync "
                          "from a backend, or `set allow_local_network 1` to lift");
        } else if (managed) {
            ESP_LOGW(TAG, "scene HTTP to private/link-local addresses is ALLOWED on this "
                          "cloud-managed frame (allow_local_network=1)");
        } else {
            ESP_LOGI(TAG, "scene HTTP to private addresses is allowed (frame is not "
                          "cloud-managed)");
        }
    }
}

/* ------------------------------------------------------------------ crypto */

/* Load (or create on first use) the Ed25519 seed and derive the keypair.
 * The 32-byte seed lives in NVS blob `cloud_sk` and is never printed or
 * shipped anywhere; the provider only ever sees the public key.
 * Wipe secret_key with crypto_wipe() after use. */
static esp_err_t ensure_keypair(uint8_t secret_key[64], uint8_t public_key[32])
{
    uint8_t seed[32];
    nvs_handle_t nvs;
    esp_err_t err = nvs_open(NVS_NS, NVS_READWRITE, &nvs);
    if (err != ESP_OK) return err;

    size_t len = sizeof(seed);
    err = nvs_get_blob(nvs, "cloud_sk", seed, &len);
    if (err != ESP_OK || len != sizeof(seed)) {
        esp_fill_random(seed, sizeof(seed)); /* true RNG once Wi-Fi/RF is up */
        err = nvs_set_blob(nvs, "cloud_sk", seed, sizeof(seed));
        if (err == ESP_OK) err = nvs_commit(nvs);
        if (err != ESP_OK) {
            crypto_wipe(seed, sizeof(seed));
            nvs_close(nvs);
            return err;
        }
        ESP_LOGI(TAG, "generated new Ed25519 device key");
    }
    nvs_close(nvs);

    /* crypto_ed25519_key_pair wipes the seed argument, which is exactly what
     * we want for the stack copy. */
    crypto_ed25519_key_pair(secret_key, public_key, seed);
    return ESP_OK;
}

static bool b64_encode(const uint8_t *data, size_t len, char *out, size_t out_len)
{
    size_t written = 0;
    int rc = mbedtls_base64_encode((unsigned char *)out, out_len, &written, data, len);
    if (rc != 0) return false;
    out[written] = '\0';
    return true;
}

/* --------------------------------------------------------------- enrollment */

/* Canonical dashed platform names, matching the backend's platform enum.
 * Cloud capability gating prefix-matches "esp32", so both forms gate alike. */
const char *fos_platform_name(void)
{
#if CONFIG_IDF_TARGET_ESP32S3
    return "esp32-s3";
#elif CONFIG_IDF_TARGET_ESP32C3
    return "esp32-c3";
#elif CONFIG_IDF_TARGET_ESP32S31
    return "esp32-s31";
#else
    return "esp32";
#endif
}

/* The scene store as of the last hardware report sent (ws_poll_active_scene). */
static uint32_t s_store_generation_reported = 0;

static void add_hardware_json(cJSON *parent)
{
    const fos_config_t *config = fos_config();
    cJSON *hw = cJSON_AddObjectToObject(parent, "hardware");
    if (!hw) return;
    cJSON_AddStringToObject(hw, "platform", fos_platform_name());
    /* docs/cloud-frames.md calls this "device" (driver name); keep "panel"
     * too so the value is unambiguous for esp32 firmware. */
    cJSON_AddStringToObject(hw, "device", config->panel);
    cJSON_AddStringToObject(hw, "panel", config->panel);
    cJSON_AddNumberToObject(hw, "width", fos_display_present() ? fos_display_width() : 0);
    cJSON_AddNumberToObject(hw, "height", fos_display_present() ? fos_display_height() : 0);
    /* The panel's packed format (fos_pixel_format_t): what the control
     * plane's render check needs to know the canvas this frame draws in (a
     * grey panel past RGBX draws in luma; frontend/src/utils/deviceLimits.ts). */
    if (fos_display_present()) cJSON_AddNumberToObject(hw, "pixelFormat", (int)fos_display_format());

    /* The board bundle `set hardware` applied (empty on a custom build) and
     * the GPIO button map the firmware runs with, in the status JSON's
     * shape. The cloud never seeds buttons the way the backend's preset
     * table does (apply_embedded_hardware_preset), so without this its
     * Settings panel showed a reTerminal's three keys as none at all. Sent
     * on every hello, so a `set_settings` push shows up after the restart
     * it causes, and a console `set gpio_buttons` after the next reboot. */
    if (config->hardware_preset[0]) {
        cJSON_AddStringToObject(hw, "hardwarePreset", config->hardware_preset);
    }
    cJSON *buttons = cJSON_AddArrayToObject(hw, "gpioButtons");
    if (buttons) {
        for (size_t i = 0; i < config->gpio_button_count; i++) {
            cJSON *button = cJSON_CreateObject();
            if (!button) break;
            cJSON_AddNumberToObject(button, "pin", config->gpio_buttons[i].pin);
            cJSON_AddStringToObject(button, "label", config->gpio_buttons[i].label);
            cJSON_AddItemToArray(buttons, button);
        }
    }
    /* The frame's event map (docs/events.md "Event map"): the board preset's
     * bindings when no push set them, which the Settings panel's "Button
     * actions" shows as "on the frame"; [] once the owner cleared them. */
    cJSON *event_map = config->event_map[0] ? cJSON_Parse(config->event_map) : NULL;
    if (event_map == NULL || !cJSON_IsArray(event_map)) {
        cJSON_Delete(event_map);
        event_map = cJSON_CreateArray();
    }
    if (event_map) cJSON_AddItemToObject(hw, "eventMap", event_map);
    /* The buzzer a button press sounds (-1 = none) and its pitch: the
     * preset's and the default when no push set them, which the Settings
     * panel shows as "on the frame". */
    cJSON_AddNumberToObject(hw, "buzzerPin", config->buzzer_pin);
    cJSON_AddNumberToObject(hw, "buzzerToneHz", config->buzzer_tone_hz);
    /* Whether this board has a microphone to talk into, its pins (the
     * preset's when no push set them; -1 = none) and whether the owner lets
     * it listen (docs/voice-chat.md). */
    cJSON_AddBoolToObject(hw, "microphone",
                          (config->mic_pins.clk >= 0 && config->mic_pins.data >= 0) || fos_codec_has_mic());
    cJSON_AddNumberToObject(hw, "micClkPin", config->mic_pins.clk);
    cJSON_AddNumberToObject(hw, "micDataPin", config->mic_pins.data);
    cJSON_AddNumberToObject(hw, "micPwrPin", config->mic_pins.pwr);
    cJSON_AddBoolToObject(hw, "voiceChat", config->voice_chat);
    cJSON_AddBoolToObject(hw, "touchBeep", config->touch_beep);
    /* Auto-rotate, set on its screen too: the cloud's mirror follows it. */
    cJSON_AddBoolToObject(hw, "autoRotate", config->auto_rotate);
    /* Tap and click sounds, and whether the board makes any sound at all (a
     * buzzer, a codec's speaker, an LED that follows the notes): the planes
     * offer the setting only then. */
    cJSON_AddBoolToObject(hw, "sounds", fos_buzzer_sounds());
    cJSON_AddStringToObject(hw, "clickSounds", fos_config_click_sounds_name(config->click_sounds));
    /* How long a tap keeps a deep-sleeping frame up, set on its screen too:
     * the cloud's mirror follows it (frames.ts reportedFrameSettings). */
    cJSON_AddNumberToObject(hw, "awakeAfterInputSeconds", (double)config->awake_after_input_sec);
    /* The glass's brightness, set on the frame page too (frames.ts
     * reportedFrameSettings). */
    cJSON_AddNumberToObject(hw, "brightness", config->brightness);
    /* The clock setting and the clock it gave (main.c, at boot). */
    cJSON_AddStringToObject(hw, "cpuMode", fos_config_cpu_mode_name(config->cpu_mode));
    cJSON_AddNumberToObject(hw, "cpuMhz", (double)(esp_clk_cpu_freq() / 1000000));
    /* The experimental e-paper waveform picked (docs/epaper-waveforms.md),
     * set on the frame page too (frames.ts reportedFrameSettings). */
    cJSON_AddStringToObject(hw, "epaperWaveform", fos_config_epaper_waveform_name(config->epaper_waveform));
    /* Where the scenes run (docs/server-rendering.md): this board's runtime,
     * when it has one that fits the panel, or the cloud's. */
    cJSON_AddBoolToObject(hw, "localRenderSupported", fos_client_local_render_capable());
    cJSON_AddStringToObject(hw, "renderMode", fos_client_render_mode_name());
    /* The status LED the buzzer's notes light (fos_led.c; -1 = none) and how
     * it is lit, the preset's when no push set them. */
    cJSON_AddNumberToObject(hw, "ledPin", config->led_pin);
    cJSON_AddStringToObject(hw, "ledType", fos_config_led_type_name(config->led_type));
    /* The I2C peripherals that answered at boot (fos_i2c.c): a clock that
     * keeps the time through a power cut, a charger that says whether USB is
     * in (metrics `usbPower`), a climate sensor. */
    cJSON_AddBoolToObject(hw, "rtc", fos_rtc_present());
    cJSON_AddBoolToObject(hw, "charger", fos_charger_present());
    cJSON_AddBoolToObject(hw, "climateSensor", fos_i2c_present(FOS_I2C_SHT4X));
    /* The fuel gauge (the cell's own numbers, fos_gauge.c), the touch panel
     * (a finger is a pointer to the scene, fos_touch.c) and the codec's
     * speaker (the buzzer's notes play there, fos_codec.c). */
    cJSON_AddBoolToObject(hw, "gauge", fos_gauge_present());
    /* The accelerometer (fos_imu.c): which way is down, nothing more yet. */
    cJSON_AddBoolToObject(hw, "imu", fos_imu_present());
    cJSON_AddBoolToObject(hw, "touch", fos_touch_present());
    cJSON_AddBoolToObject(hw, "speaker", fos_codec_has_speaker());
    /* The SD card: mounted, or why not (the status page's wording). */
    cJSON_AddBoolToObject(hw, "sdCard", fos_assets_sd_mounted());
    /* Local network access (docs/lan-access.md): the cloud has no column of
     * its own and shows what the frame reports here, on every hello and
     * every `state` (one follows each lan_access_set). */
    cJSON_AddBoolToObject(hw, "lanAccess", config->allow_local_network);
    fos_cloud_add_device_report(hw);
    /* A self-hosted backend set here owns the content: every content verb is
     * refused `backend_managed` (ws_handle_message). Its origin tells the
     * cloud why, and its absence on a later hello that the cloud may replay
     * its scenes and settings. Origin only, never a path or userinfo; a URL
     * it cannot read still says a backend is there. */
    if (config->backend_url[0]) {
        char origin[128];
        cJSON_AddStringToObject(hw, "backend",
                                fos_url_origin(config->backend_url, origin, sizeof(origin))
                                    ? origin
                                    : "unknown");
    }

    /* Board facts for the cloud deploy drawer, mirroring the USB console's
     * status JSON (fos_http_status_json). Sent on hello, so the control
     * plane's copy refreshes on every connect — a firmware update or a
     * `set panel` over USB shows up after the next reboot, not never.
     * Totals only: free-heap style numbers travel as metrics. */
    uint8_t mac[6];
    if (esp_read_mac(mac, ESP_MAC_WIFI_STA) == ESP_OK) {
        char mac_str[18];
        snprintf(mac_str, sizeof(mac_str), "%02X:%02X:%02X:%02X:%02X:%02X",
                 mac[0], mac[1], mac[2], mac[3], mac[4], mac[5]);
        cJSON_AddStringToObject(hw, "mac", mac_str);
    }
    esp_chip_info_t chip;
    esp_chip_info(&chip);
    /* revision is major*100 + minor (esp_chip_info.h) */
    cJSON_AddNumberToObject(hw, "chipRevision", chip.revision);
    cJSON_AddNumberToObject(hw, "chipCores", chip.cores);

    cJSON *memory = cJSON_AddObjectToObject(hw, "memory");
    if (memory) {
        cJSON_AddNumberToObject(memory, "internalHeapBytes",
                                (double)heap_caps_get_total_size(MALLOC_CAP_INTERNAL));
        cJSON_AddNumberToObject(memory, "psramBytes",
                                (double)heap_caps_get_total_size(MALLOC_CAP_SPIRAM));
    }

    fos_storage_info_t info;
    fos_http_collect_storage_info(&info);
    cJSON *storage = cJSON_AddObjectToObject(hw, "storage");
    if (storage) {
        cJSON_AddNumberToObject(storage, "flashBytes", info.flash_bytes);
        cJSON_AddNumberToObject(storage, "nvsBytes", info.nvs_bytes);
        cJSON_AddNumberToObject(storage, "otadataBytes", info.otadata_bytes);
        cJSON_AddNumberToObject(storage, "phyBytes", info.phy_bytes);
        cJSON_AddNumberToObject(storage, "factorySlotBytes", info.factory_slot_bytes);
        cJSON_AddNumberToObject(storage, "otaSlots", info.ota_slots);
        cJSON_AddNumberToObject(storage, "otaSlotBytes", info.ota_slot_bytes);
        cJSON_AddNumberToObject(storage, "otaBytes", info.ota_bytes);
        cJSON_AddNumberToObject(storage, "stateBytes", info.state_bytes);
    }
    /* What is in /state, not its size on the map: the owner sees it fill. */
    s_store_generation_reported = fos_scenes_store_generation();
    fos_scenes_add_storage_json(storage);
    cJSON *ota = cJSON_AddObjectToObject(hw, "ota");
    if (ota) {
        cJSON_AddBoolToObject(ota, "supported", info.ota_slots > 0);
        cJSON_AddNumberToObject(ota, "slotBytes", info.ota_slot_bytes);
    }
    cJSON *sd = cJSON_AddObjectToObject(hw, "sd");
    if (sd) {
        cJSON_AddBoolToObject(sd, "enabled", config->assets_sd.enabled);
        cJSON_AddBoolToObject(sd, "mounted", fos_assets_sd_mounted());
        cJSON_AddNumberToObject(sd, "capacityBytes", (double)fos_assets_sd_capacity_bytes());
    }
}

/* Build the /api/frames/enroll body: flow A's carries the claim token, flow
 * B's (claim_token NULL) rides on the device-flow Bearer token instead.
 * Caller frees with cJSON_free(). */
static char *build_enroll_json(const char *claim_token, const char *public_key_b64)
{
    const fos_config_t *config = fos_config();
    cJSON *root = cJSON_CreateObject();
    if (!root) return NULL;
    if (claim_token) cJSON_AddStringToObject(root, "claim_token", claim_token);
    cJSON_AddStringToObject(root, "public_key", public_key_b64);
    add_hardware_json(root);
    cJSON_AddStringToObject(root, "frameos_version", esp_app_get_description()->version);
    if (config->hostname[0]) {
        cJSON_AddStringToObject(root, "name", config->hostname);
    }
    char *out = cJSON_PrintUnformatted(root);
    cJSON_Delete(root);
    return out;
}

static void erase_claim_token(void)
{
    fos_config_t *config = fos_config();
    if (!config->claim_token[0]) return;
    memset(config->claim_token, 0, sizeof(config->claim_token));
    /* claim_token == "" erases the NVS key. */
    if (fos_config_save() != ESP_OK) {
        ESP_LOGW(TAG, "spent claim token not erased from NVS (it is refused server-side anyway)");
    }
}

/* Copy a string-or-number JSON field.
 *
 * `out` is always left NUL-terminated, including when the field is missing or
 * of the wrong type — callers must still check the return value, but a
 * malformed provider response can never leave an uninitialized stack buffer
 * to be strlen()'d. A value that would be truncated is refused rather than
 * silently shortened: a half a frame id or bearer token is worse than none. */
static bool json_field_str(const cJSON *root, const char *key, char *out, size_t out_len)
{
    if (out_len == 0) return false;
    out[0] = '\0';
    const cJSON *item = cJSON_GetObjectItem(root, key);
    if (cJSON_IsString(item) && item->valuestring) {
        if (strlen(item->valuestring) >= out_len) return false;
        strlcpy(out, item->valuestring, out_len);
        return out[0] != '\0';
    }
    if (cJSON_IsNumber(item)) {
        int written = snprintf(out, out_len, "%.0f", item->valuedouble);
        if (written < 0 || (size_t)written >= out_len) {
            out[0] = '\0';
            return false;
        }
        return true;
    }
    return false;
}

/* A provider answer's buffer, FOS_CLOUD_RESPONSE_MAX bytes, never on the
 * cloud task's stack: four of them sat there (one in cloud_task's own
 * frame), and the enroll path, which walks /state for the hardware report,
 * overflowed it on every boot of an E1004 with a claim token (2026-11-28).
 * Wiped on the way out: it can hold a token. */
static char *response_alloc(void)
{
    char *response = fos_big_malloc(FOS_CLOUD_RESPONSE_MAX);
    if (response) response[0] = '\0';
    return response;
}

static void response_free(char *response)
{
    if (!response) return;
    crypto_wipe(response, FOS_CLOUD_RESPONSE_MAX);
    free(response);
}

/* POST a JSON body to {base}{path}, with `Authorization: Bearer <bearer>`
 * when `bearer` is not NULL, and read the answer into `response`
 * (FOS_CLOUD_RESPONSE_MAX bytes, NUL-terminated, cut short past that). The
 * HTTP status, 0 when the provider was not reached. The caller has held
 * `base` to fos_cloud_url_transport_ok(): a claim token, a device code and a
 * Bearer token all ride on this. */
static int provider_post(const char *base, const char *path, const char *body, const char *bearer,
                         char *response)
{
    response[0] = '\0';
    char url[FOS_URL_LEN + 32];
    snprintf(url, sizeof(url), "%s%s", base, path);
    esp_http_client_config_t http_config = {
        .url = url,
        .method = HTTP_METHOD_POST,
        .timeout_ms = FOS_CLOUD_HTTP_TIMEOUT_MS,
        .crt_bundle_attach = esp_crt_bundle_attach,
        .buffer_size = 2048,
    };
    esp_http_client_handle_t client = esp_http_client_init(&http_config);
    if (!client) return 0;
    esp_http_client_set_header(client, "Content-Type", "application/json");
    char auth[FOS_CLOUD_TOKEN_LEN + 8];
    if (bearer) {
        snprintf(auth, sizeof(auth), "Bearer %s", bearer);
        esp_http_client_set_header(client, "Authorization", auth); /* copied */
        crypto_wipe(auth, sizeof(auth));
    }
    size_t body_len = strlen(body);
    int status = 0;
    if (esp_http_client_open(client, body_len) == ESP_OK &&
        esp_http_client_write(client, body, body_len) == (int)body_len) {
        esp_http_client_fetch_headers(client);
        status = esp_http_client_get_status_code(client);
        int total = 0;
        while (total < FOS_CLOUD_RESPONSE_MAX - 1) {
            int r = esp_http_client_read(client, response + total, FOS_CLOUD_RESPONSE_MAX - 1 - total);
            if (r <= 0) break;
            total += r;
        }
        response[total] = '\0';
    }
    esp_http_client_close(client);
    esp_http_client_cleanup(client);
    return status > 0 ? status : 0;
}

static esp_err_t enroll_post(const char *base, const char *bearer, const char *body,
                             bool *permanent);

/* One enrollment attempt with the provider at `base`: flow A by the
 * configured claim token (`bearer` NULL), flow B by the device-flow Bearer
 * token, which stays the link's access token (the enroll answer carries none
 * for it). Returns ESP_OK on success. Sets *permanent when retrying is
 * pointless (the claim token is dead, the link token refused). */
static esp_err_t enroll_once(const char *base, const char *bearer, bool *permanent)
{
    *permanent = false;
    fos_config_t *config = fos_config();

    /* Refuse to hand the claim token to a cleartext provider. */
    const char *why = NULL;
    if (!fos_cloud_url_transport_ok(base, &why)) {
        char detail[sizeof(s_last_error)];
        snprintf(detail, sizeof(detail), "cloud_url refused: %s", why ? why : "invalid");
        set_last_error(detail);
        ESP_LOGE(TAG, "%s", detail);
        /* Not "permanent": the claim token is still good and a corrected
         * cloud_url can be provisioned at any time, so let the caller back
         * off (10 s → 15 min) instead of spinning or erasing the token. */
        return ESP_ERR_INVALID_ARG;
    }

    uint8_t secret_key[64];
    uint8_t public_key[32];
    esp_err_t err = ensure_keypair(secret_key, public_key);
    if (err != ESP_OK) {
        set_last_error("keypair unavailable");
        return err;
    }
    crypto_wipe(secret_key, sizeof(secret_key)); /* only the pubkey is needed here */

    char public_key_b64[64];
    if (!b64_encode(public_key, sizeof(public_key), public_key_b64, sizeof(public_key_b64))) {
        set_last_error("pubkey encode failed");
        return ESP_FAIL;
    }

    char *body = build_enroll_json(bearer ? NULL : config->claim_token, public_key_b64);
    if (!body) {
        set_last_error("request build failed");
        return ESP_ERR_NO_MEM;
    }

    ESP_LOGI(TAG, "enrolling with %s", base);
    esp_err_t result = enroll_post(base, bearer, body, permanent);
    cJSON_free(body);
    return result;
}

/* The request and its answer, in frames of their own (never inlined into
 * enroll_once): the body above walks /state for the hardware report
 * (fos_scenes_add_storage_json, SPIFFS lookups), the deepest thing the cloud
 * task does, and must not have the answer's token and URLs beneath it. */
static esp_err_t enroll_answer(const char *base, const char *bearer, int status,
                               const char *response, bool *permanent);

static __attribute__((noinline)) esp_err_t enroll_post(const char *base, const char *bearer,
                                                       const char *body, bool *permanent)
{
    char *response = response_alloc();
    if (!response) {
        set_last_error("no memory for the enroll answer");
        return ESP_ERR_NO_MEM;
    }
    int status = provider_post(base, "/api/frames/enroll", body, bearer, response);
    esp_err_t result = enroll_answer(base, bearer, status, response, permanent);
    response_free(response);
    return result;
}

static esp_err_t enroll_answer(const char *base, const char *bearer, int status,
                               const char *response, bool *permanent)
{
    fos_config_t *config = fos_config();
    if (status == 0) {
        set_last_error("provider unreachable");
        return ESP_FAIL;
    }

    if (status == 200) {
        cJSON *json = cJSON_Parse(response);
        if (!json) {
            set_last_error("bad enroll response");
            return ESP_FAIL;
        }
        /* A third-party provider may answer 200 with anything; treat every
         * required field as absent until proven otherwise, and never persist
         * a half-parsed identity. */
        char token[FOS_CLOUD_TOKEN_LEN] = "";
        char frame_id[FOS_CLOUD_FRAME_ID_LEN] = "";
        char ws_path[FOS_CLOUD_WS_PATH_LEN] = "";
        const char *missing = NULL;
        if (bearer ? strlcpy(token, bearer, sizeof(token)) >= sizeof(token)
                   : !json_field_str(json, "access_token", token, sizeof(token))) {
            missing = "access_token";
        } else if (!json_field_str(json, "frame_id", frame_id, sizeof(frame_id))) {
            missing = "frame_id";
        }
        /* ws_path is an absolute path on the provider host; anything else
         * (missing, relative, a full URL) falls back to the documented
         * default rather than being pasted into the dial URI. */
        if (!json_field_str(json, "ws_path", ws_path, sizeof(ws_path)) ||
            ws_path[0] != '/') {
            strlcpy(ws_path, "/api/frames/ws", sizeof(ws_path));
        }
        /* Optional ws_url: a full ws(s):// URL used INSTEAD of
         * cloud_url + ws_path (dev providers whose frame hub is a separate
         * port). Same transport rule as cloud_url — an override that fails
         * it is dropped here, before it can be persisted or dialed. */
        char ws_url[FOS_URL_LEN] = "";
        if (json_field_str(json, "ws_url", ws_url, sizeof(ws_url))) {
            const char *why = NULL;
            if (!ws_url_transport_ok(ws_url, &why)) {
                ESP_LOGW(TAG, "enroll: ignoring ws_url: %s", why ? why : "invalid");
                ws_url[0] = '\0';
            }
        }
        cJSON_Delete(json);
        if (missing) {
            char detail[sizeof(s_last_error)];
            snprintf(detail, sizeof(detail), "enroll response missing %s", missing);
            set_last_error(detail);
            crypto_wipe(token, sizeof(token));
            return ESP_FAIL;
        }
        /* A link code taken on the default provider: the socket, the update
         * check and the next boot all find the provider in cloud_url, and
         * it goes first, so a token is never stored without it. */
        if (base != config->cloud_url) {
            strlcpy(config->cloud_url, base, sizeof(config->cloud_url));
            if (fos_config_save() != ESP_OK) {
                config->cloud_url[0] = '\0';
                set_last_error("nvs write failed");
                crypto_wipe(token, sizeof(token));
                return ESP_FAIL;
            }
        }
        if (nvs_store_str("cloud_token", token) != ESP_OK ||
            nvs_store_str("cloud_fid", frame_id) != ESP_OK ||
            nvs_store_str("cloud_ws", ws_path) != ESP_OK ||
            (ws_url[0] && nvs_store_str("cloud_wsurl", ws_url) != ESP_OK)) {
            set_last_error("nvs write failed");
            crypto_wipe(token, sizeof(token));
            return ESP_FAIL;
        }
        /* A re-enrollment whose provider stopped sending ws_url must not
         * keep dialing a stale override from a previous life. */
        if (!ws_url[0]) nvs_erase_key_quiet("cloud_wsurl");
        strlcpy(s_access_token, token, sizeof(s_access_token));
        strlcpy(s_frame_id, frame_id, sizeof(s_frame_id));
        strlcpy(s_ws_path, ws_path, sizeof(s_ws_path));
        strlcpy(s_ws_url, ws_url, sizeof(s_ws_url));
        crypto_wipe(token, sizeof(token));
        erase_claim_token();
        set_last_error("");
        ESP_LOGI(TAG, "enrolled: frame_id=%s ws_path=%s%s%s",
                 s_frame_id[0] ? s_frame_id : "?", s_ws_path,
                 s_ws_url[0] ? " ws_url=" : "", s_ws_url);
        return ESP_OK;
    }

    /* Claim tokens are single use, success or failure: any 400 means this
     * token is dead (invalid/expired/used/bad key) and retrying cannot help.
     * A link token the provider refuses (401 invalid, 403 scope, 409 another
     * key) is just as dead. */
    if (status == 400 || (bearer && status > 400 && status < 500 && status != 429)) {
        char reason[48] = "";
        const char *reason_str = "rejected";
        cJSON *json = cJSON_Parse(response);
        if (json) {
            if (json_field_str(json, "error", reason, sizeof(reason))) reason_str = reason;
            cJSON_Delete(json);
        }
        char detail[sizeof(s_last_error)];
        snprintf(detail, sizeof(detail), "enroll rejected: %s", reason_str);
        set_last_error(detail);
        ESP_LOGW(TAG, "%s", detail);
        erase_claim_token();
        *permanent = true;
        return ESP_FAIL;
    }

    char detail[sizeof(s_last_error)];
    snprintf(detail, sizeof(detail), "enroll HTTP %d", status);
    set_last_error(detail);
    ESP_LOGW(TAG, "%s; will retry", detail);
    return ESP_FAIL;
}

/* ------------------------------------------------ link code (device flow) */

/* Flow B (docs/cloud-frames.md "B. Link code on the device"), from the frame
 * page's Connect: the provider hands out a code, the page shows it with a QR
 * code of where to enter it (fos_frame_settings.c), the owner enters it in
 * their account, and the frame enrolls with the Bearer token the approval
 * gives it. Requests run on the cloud task; the render task only asks
 * (start, cancel) and reads the code. Nothing of it outlives a reboot, and a
 * window that lapses unclaimed just ends. */
#define LINK_DEFAULT_PROVIDER "https://cloud.frameos.net"

/* FAILED: stopped, and why stays on the page (Try again, Cancel) until the
 * next start or a cancel. */
typedef enum { LINK_IDLE = 0, LINK_STARTING, LINK_POLLING, LINK_ENROLLING, LINK_FAILED } link_phase_t;

/* The phase, the code and its window: written by the cloud task and by the
 * render task (start, cancel), read by the render task. */
static portMUX_TYPE s_link_lock = portMUX_INITIALIZER_UNLOCKED;
static volatile uint8_t s_link_phase = LINK_IDLE;
/* Bumped by every start and cancel: an answer for an older attempt is dropped. */
static uint32_t s_link_gen = 0;
static char s_link_user_code[16];
static char s_link_uri[192]; /* verification_uri_complete: the page's QR code */
static int64_t s_link_expires_us = 0;
/* Why a FAILED link stopped: the page's word for it (fos_cloud.h) and what
 * the provider or the network said. */
static const char *s_link_failed = NULL;
static char s_link_detail[64];
/* Cloud task only. The approval's token waits in s_access_token, which
 * nothing reads before the state is FOS_CLOUD_ENROLLED. */
static char s_link_device_code[128];
static uint32_t s_link_interval_ms = 5000;
static uint8_t s_link_tries = 0;

/* With the lock held: back to idle, the code off the page. */
static void link_clear_locked(void)
{
    s_link_gen++;
    s_link_phase = LINK_IDLE;
    s_link_user_code[0] = '\0';
    s_link_uri[0] = '\0';
    s_link_expires_us = 0;
    s_link_failed = NULL;
    s_link_detail[0] = '\0';
}

const char *fos_cloud_link_server(void)
{
    return fos_config()->cloud_url[0] ? fos_config()->cloud_url : LINK_DEFAULT_PROVIDER;
}

void fos_cloud_link_start(void)
{
    if (s_state == FOS_CLOUD_ENROLLED || fos_config()->backend_url[0]) return;
    portENTER_CRITICAL(&s_link_lock);
    link_clear_locked();
    s_link_phase = LINK_STARTING;
    portEXIT_CRITICAL(&s_link_lock);
    /* A frame that was never on the cloud runs no cloud task until now
     * (cloud_task_needed): without one, the page waited for a code nobody
     * asked for (2026-11-25). */
    if (s_task != NULL) xTaskNotifyGive(s_task);
    else fos_cloud_start();
}

const char *fos_cloud_link_failure(char *detail, size_t detail_len)
{
    portENTER_CRITICAL(&s_link_lock);
    const char *failed = s_link_phase == LINK_FAILED ? s_link_failed : NULL;
    if (detail_len) strlcpy(detail, failed ? s_link_detail : "", detail_len);
    portEXIT_CRITICAL(&s_link_lock);
    return failed;
}

void fos_cloud_link_cancel(void)
{
    portENTER_CRITICAL(&s_link_lock);
    link_clear_locked();
    portEXIT_CRITICAL(&s_link_lock);
}

/* The frame page's Unlink, for the cloud task: it tells the cloud and forgets
 * the link (cloud_task). */
static volatile bool s_unlink_requested = false;

void fos_cloud_unlink(void)
{
    if (s_state != FOS_CLOUD_ENROLLED) return;
    s_unlink_requested = true;
    if (s_task != NULL) xTaskNotifyGive(s_task);
}

void fos_cloud_link_leave(void)
{
    portENTER_CRITICAL(&s_link_lock);
    if (s_link_phase != LINK_ENROLLING) link_clear_locked();
    portEXIT_CRITICAL(&s_link_lock);
}

bool fos_cloud_link_code(char *code, size_t code_len, char *uri, size_t uri_len)
{
    portENTER_CRITICAL(&s_link_lock);
    const bool pending = s_link_phase != LINK_IDLE;
    strlcpy(code, s_link_user_code, code_len);
    strlcpy(uri, s_link_uri, uri_len);
    portEXIT_CRITICAL(&s_link_lock);
    return pending;
}

uint32_t fos_cloud_link_seconds_left(void)
{
    portENTER_CRITICAL(&s_link_lock);
    const bool pending = s_link_phase != LINK_IDLE && s_link_phase != LINK_FAILED;
    const int64_t left_us = s_link_expires_us - esp_timer_get_time();
    portEXIT_CRITICAL(&s_link_lock);
    if (!pending) return 0;
    /* Starting or enrolling: a minute's grace, the requests' own timeouts. */
    return left_us > 0 ? (uint32_t)(left_us / 1000000) + 1 : 60;
}

/* End attempt `gen`, unless a newer one replaced it, and show the page again. */
static void link_end(uint32_t gen, const char *why)
{
    portENTER_CRITICAL(&s_link_lock);
    const bool ours = s_link_gen == gen;
    if (ours) link_clear_locked();
    portEXIT_CRITICAL(&s_link_lock);
    crypto_wipe(s_link_device_code, sizeof(s_link_device_code));
    if (why) ESP_LOGW(TAG, "link: %s", why);
    if (ours && fos_scenes_settings_shown()) fos_client_render_now();
}

/* Attempt `gen` stopped for `failed` (the page's word: reach, address,
 * refused, lapsed, enroll), unless a newer one replaced it: the page says
 * why until the next start or a cancel. */
static void link_fail(uint32_t gen, const char *failed, const char *detail)
{
    portENTER_CRITICAL(&s_link_lock);
    const bool ours = s_link_gen == gen;
    if (ours) {
        link_clear_locked();
        s_link_phase = LINK_FAILED;
        s_link_failed = failed;
        strlcpy(s_link_detail, detail ? detail : "", sizeof(s_link_detail));
    }
    portEXIT_CRITICAL(&s_link_lock);
    crypto_wipe(s_link_device_code, sizeof(s_link_device_code));
    printf("cloud link: %s %s\n", failed, detail ? detail : "");
    if (ours && fos_scenes_settings_shown()) fos_client_render_now();
}

static uint32_t link_begin(const char *base, uint32_t gen)
{
    /* The approval page shows the frame's name: what JSON would have to
     * escape in it becomes a space. */
    char name[FOS_STR_LEN];
    strlcpy(name, fos_config()->hostname[0] ? fos_config()->hostname : "FrameOS frame", sizeof(name));
    for (char *c = name; *c; c++) {
        if (*c == '"' || *c == '\\' || (unsigned char)*c < 0x20) *c = ' ';
    }
    char body[FOS_STR_LEN + 160];
    snprintf(body, sizeof(body),
             "{\"public_display_name\":\"%s\",\"reported_frameos_version\":\"%s\",\"client_kind\":\"frame\","
             "\"scopes\":[\"frame:link\",\"frame:managed\"]}",
             name, esp_app_get_description()->version);
    char *response = response_alloc();
    const int status = response ? provider_post(base, "/api/device/start", body, NULL, response) : 0;
    cJSON *json = status == 200 ? cJSON_Parse(response) : NULL;
    response_free(response);
    char code[sizeof(s_link_user_code)];
    char uri[sizeof(s_link_uri)];
    /* The device code goes back to the provider inside a JSON string. */
    const bool ok = json_field_str(json, "device_code", s_link_device_code, sizeof(s_link_device_code)) &&
                    s_link_device_code[strcspn(s_link_device_code, "\"\\")] == '\0' &&
                    json_field_str(json, "user_code", code, sizeof(code)) &&
                    json_field_str(json, "verification_uri_complete", uri, sizeof(uri));
    const cJSON *interval = cJSON_GetObjectItem(json, "interval");
    const cJSON *window = cJSON_GetObjectItem(json, "expires_in");
    s_link_interval_ms = cJSON_IsNumber(interval) && interval->valueint >= 1 && interval->valueint <= 60
                             ? (uint32_t)interval->valueint * 1000
                             : 5000;
    /* The provider's window, held to 15 minutes from the press (the Pi's
     * PANEL_LINK_SECONDS): the code lives only while somebody is at the
     * panel. It is in RAM alone, so no restart brings it back. */
    int64_t window_s = cJSON_IsNumber(window) && window->valueint >= 30 ? window->valueint : 600;
    if (window_s > 15 * 60) window_s = 15 * 60;
    cJSON_Delete(json);
    if (!ok) {
        char detail[24];
        if (status == 0) strlcpy(detail, "no answer", sizeof(detail));
        else if (status == 200) strlcpy(detail, "not a FrameOS Cloud", sizeof(detail));
        else snprintf(detail, sizeof(detail), "HTTP %d", status);
        link_fail(gen, "reach", detail);
        return 0;
    }
    portENTER_CRITICAL(&s_link_lock);
    const bool ours = s_link_gen == gen;
    if (ours) {
        strlcpy(s_link_user_code, code, sizeof(s_link_user_code));
        strlcpy(s_link_uri, uri, sizeof(s_link_uri));
        s_link_expires_us = esp_timer_get_time() + window_s * 1000000;
        s_link_phase = LINK_POLLING;
    }
    portEXIT_CRITICAL(&s_link_lock);
    if (!ours) {
        crypto_wipe(s_link_device_code, sizeof(s_link_device_code));
        return 0;
    }
    if (fos_scenes_settings_shown()) fos_client_render_now();
    return s_link_interval_ms;
}

/* A code whose window has run out ends here, Wi-Fi or not. */
static bool link_lapsed(void)
{
    portENTER_CRITICAL(&s_link_lock);
    const uint32_t gen = s_link_gen;
    const bool lapsed = s_link_phase == LINK_POLLING && esp_timer_get_time() >= s_link_expires_us;
    portEXIT_CRITICAL(&s_link_lock);
    if (lapsed) link_fail(gen, "lapsed", NULL);
    return lapsed;
}

static uint32_t link_poll(const char *base, uint32_t gen)
{
    if (link_lapsed()) return 0;
    char body[sizeof(s_link_device_code) + 24];
    snprintf(body, sizeof(body), "{\"device_code\":\"%s\"}", s_link_device_code);
    char *response = response_alloc();
    const int status = response ? provider_post(base, "/api/device/poll", body, NULL, response) : 0;
    cJSON *json = status == 200 ? cJSON_Parse(response) : NULL;
    response_free(response); /* wiped: the token, on approval */
    const bool approved = json_field_str(json, "access_token", s_access_token, sizeof(s_access_token));
    cJSON_Delete(json);
    if (approved) {
        portENTER_CRITICAL(&s_link_lock);
        const bool ours = s_link_gen == gen;
        if (ours) {
            s_link_phase = LINK_ENROLLING;
            s_link_user_code[0] = '\0'; /* used: off the page */
            s_link_uri[0] = '\0';
            s_link_expires_us = 0;
        }
        portEXIT_CRITICAL(&s_link_lock);
        crypto_wipe(s_link_device_code, sizeof(s_link_device_code));
        if (!ours) crypto_wipe(s_access_token, sizeof(s_access_token));
        s_link_tries = 0;
        return 0;
    }
    /* Not approved yet (428), unreachable or busy: the window decides. */
    if (status == 0 || status == 428 || status == 429 || status >= 500) return s_link_interval_ms;
    char detail[16];
    snprintf(detail, sizeof(detail), "HTTP %d", status);
    link_fail(gen, "refused", detail); /* denied, expired, ... */
    return 0;
}

static uint32_t link_enroll(const char *base, uint32_t gen)
{
    bool permanent = false;
    if (enroll_once(base, s_access_token, &permanent) == ESP_OK) {
        s_state = FOS_CLOUD_ENROLLED;
        link_end(gen, NULL);
        return 0;
    }
    if (permanent || ++s_link_tries >= 3) {
        crypto_wipe(s_access_token, sizeof(s_access_token));
        link_fail(gen, "enroll", s_last_error);
        return 0;
    }
    return 10000;
}

/* One step of a pending link, on the cloud task: how long to wait before the
 * next (ms). */
static uint32_t link_step(void)
{
    portENTER_CRITICAL(&s_link_lock);
    const uint32_t gen = s_link_gen;
    const uint8_t phase = s_link_phase;
    portEXIT_CRITICAL(&s_link_lock);
    const fos_config_t *config = fos_config();
    const char *base = config->cloud_url[0] ? config->cloud_url : LINK_DEFAULT_PROVIDER;
    const char *why = NULL;
    if (config->backend_url[0]) {
        /* Adopted by a backend meanwhile: the cloud does not take a frame
         * another plane holds (the Pi's otherControlPlaneActive). */
        link_end(gen, "the frame has a backend");
        return 0;
    }
    if (!fos_cloud_url_transport_ok(base, &why)) {
        link_fail(gen, "address", why);
        return 0;
    }
    if (phase == LINK_STARTING) return link_begin(base, gen);
    if (phase == LINK_POLLING) return link_poll(base, gen);
    if (phase == LINK_ENROLLING) return link_enroll(base, gen);
    return 0;
}

/* --------------------------------------------------- management WebSocket */

#ifdef FOS_CLOUD_HAVE_WS

static esp_websocket_client_handle_t s_ws_client = NULL;
static char s_ws_uri[FOS_URL_LEN + FOS_CLOUD_WS_PATH_LEN + 16];
static char s_ws_headers[FOS_CLOUD_TOKEN_LEN + 32];
static char *s_ws_rx = NULL;
static size_t s_ws_rx_len = 0;
static uint32_t s_ws_backoff_ms = FOS_CLOUD_WS_BACKOFF_MIN_MS;
static bool s_ws_backoff_advanced = false;
static uint8_t s_ws_auth_failures = 0;
/* Set from the WS task, consumed by the cloud task: the client cannot be
 * destroyed from inside its own event handler. */
static volatile bool s_ws_demote_pending = false;

/* Deferred scene_ack: armed by set_scenes on the WS task, emitted by the
 * cloud task once the render task has the payload live. Only one push is
 * ever in flight (the provider drains its queue in order), so a plain
 * flag-last store is enough synchronization here. */
static char s_scene_ack_checksum[96] = "";
static uint32_t s_scene_ack_generation = 0;
static int64_t s_scene_ack_deadline_us = 0;
static volatile bool s_scene_ack_pending = false;
/* A `state` wanted from somewhere that may not send it (fos_cloud_request_state):
 * sent by the cloud task, which takes the runtime snapshot it needs. */
static volatile bool s_state_wanted = false;
/* The checksum of the last cloud set_scenes payload the render task actually
 * applied, persisted so a reboot does not amnesia it: fos_scenes stores every
 * pushed payload with etag "local" (a backend-sync guard, not a checksum), so
 * a hello that reported the etag told the provider "local" after every
 * reboot and the frame showed "sync pending" forever despite being in sync.
 * The hello sends this instead whenever the resident scenes came from the
 * cloud. */
static char s_applied_scenes_checksum[96] = "";

/* telemetry:logs granted by the provider — parsed from the ready message's
 * scopes array, cleared with the session. Read from the logging tasks (the
 * tap), written by the WS task; a stale read costs at most one line. */
static volatile bool s_logs_granted = false;
static volatile bool s_metrics_granted = false;
static QueueHandle_t s_log_queue = NULL;
typedef struct {
    char *line;
    uint32_t seq; /* the line's ring sequence (frameos_log_entry_t.seq) */
} cloud_log_item_t;
/* The ring sequence of the newest line handed to the hub — queued by the
 * tap, or replayed. ws_replay_missed_log starts after it; a drain of lines
 * that never left rolls it back to the first of them. */
static volatile uint32_t s_log_forwarded_seq = 0;

/* How the previous session of this boot ended, reported on the next
 * `cloud:session_ready` line. The close code is otherwise a printf on the
 * USB console — and a battery frame's console is unplugged. The E1004 log
 * of 2026-08-27 shows two session_ready lines 17 s apart in some wakes with
 * nothing between them: a redial per wake whose cause (hub 4409
 * superseded / 1013 slow consumer / 1006 no close frame / a dial that
 * failed) this field now names. */
static int s_prev_close_code = 0;
static const char *s_prev_close_how = NULL;
static uint32_t s_session_count = 0;

/* The `,"previousClose":{…}` fragment for session_ready, "" for the first
 * session of a boot. */
static void ws_previous_close_json(char *out, size_t out_len)
{
    out[0] = '\0';
    if (s_prev_close_how == NULL) return;
    snprintf(out, out_len, ",\"previousClose\":{\"how\":\"%s\",\"code\":%d}",
             s_prev_close_how, s_prev_close_code);
}

static void ws_backoff_reset(void);
static void ws_ack(const cJSON *id, bool ok, const char *error);
static cJSON *log_line_entry(const char *line, double timestamp);

/* Where a verb's replies go. The management socket, unless a backend command
 * is being dispatched (fos_cloud_dispatch_backend_command): the same handlers
 * then answer through the caller's sink, which posts the ack to the backend's
 * HTTP queue instead. One dispatch at a time, whichever side it came from —
 * the sink is a global, and the lock is what makes that safe between the
 * cloud task and the render task. */
typedef void (*reply_sink_fn)(cJSON *msg, void *ctx);
static reply_sink_fn s_reply_sink = NULL;
static void *s_reply_sink_ctx = NULL;
static SemaphoreHandle_t s_dispatch_lock = NULL;

static void dispatch_lock_take(void)
{
    if (s_dispatch_lock != NULL) xSemaphoreTake(s_dispatch_lock, portMAX_DELAY);
}

static void dispatch_lock_give(void)
{
    if (s_dispatch_lock != NULL) xSemaphoreGive(s_dispatch_lock);
}

static void ws_send_json(cJSON *msg)
{
    if (s_reply_sink != NULL) {
        s_reply_sink(msg, s_reply_sink_ctx);
        return;
    }
    char *text = cJSON_PrintUnformatted(msg);
    if (!text) return;
    esp_websocket_client_send_text(s_ws_client, text, strlen(text),
                                   pdMS_TO_TICKS(10000));
    cJSON_free(text);
}

/* Runs on whatever task produced the log line (render, HTTP, Nim): copy the
 * line into the queue and get out. Anything that cannot be taken right now
 * — session down, scope missing, queue full, allocation failure — is left
 * to the ring replay of the next session_ready; the serial console still
 * carries everything. */
static void cloud_log_tap(const char *line, uint32_t seq)
{
    if (!s_ws_ready || !s_logs_granted || s_log_queue == NULL) return;
    size_t len = strnlen(line, FOS_CLOUD_LOG_LINE_MAX);
    cloud_log_item_t item = { .line = malloc(len + 1), .seq = seq };
    if (!item.line) return;
    memcpy(item.line, line, len);
    item.line[len] = '\0';
    if (xQueueSend(s_log_queue, &item, 0) != pdTRUE) {
        free(item.line);
        return;
    }
    if (seq > s_log_forwarded_seq) s_log_forwarded_seq = seq;
}

/* Right after every session_ready that may carry logs: everything in the
 * device ring that never reached the hub goes up as one log_batch with its
 * own timestamps. On a boot's first session that is the whole ~15 s before
 * it — on a deep-sleeping frame the wake cause, the scene load, the replayed
 * button press that woke it, which never reached cloud retention before
 * (2026-10-12: "I don't see which button was pressed"). On a reconnect it is
 * whatever was logged while the socket was down: E1004, 2026-10-12, an OTA
 * download died while the socket flapped, its `ota:cloud error` lines fell
 * into the gap, and the cloud kept saying "updating firmware 32%". The tap
 * advances s_log_forwarded_seq for every line it queued and a drain rolls it
 * back to the first line it threw away, so `after_seq` (the value before
 * this session's session_ready line was logged) is where the replay starts.
 * The ring holds the boot's last FOS_NIM_LOG_RING_CAP lines (RAM, so
 * nothing from before a deep sleep); the session_ready line itself and
 * anything after it came through the tap, so the replay stops at it. */
static void ws_replay_missed_log(uint32_t after_seq)
{
    if (!s_logs_granted) return;
    frameos_log_entry_t *entries = calloc(FOS_NIM_LOG_RING_CAP, sizeof(*entries));
    if (entries == NULL) return;
    size_t count = frameos_nim_log_recent(entries, FOS_NIM_LOG_RING_CAP);
    size_t end = count;
    for (size_t i = count; i > 0; i--) {
        if (entries[i - 1].line != NULL &&
            strstr(entries[i - 1].line, "\"event\":\"cloud:session_ready\"") != NULL) {
            end = i - 1;
            break;
        }
    }
    cJSON *msg = NULL;
    cJSON *logs = NULL;
    uint32_t newest = after_seq;
    for (size_t i = 0; i < end; i++) {
        if (entries[i].seq <= after_seq) continue;
        if (msg == NULL) {
            msg = cJSON_CreateObject();
            logs = msg ? cJSON_AddArrayToObject(msg, "logs") : NULL;
            if (logs == NULL) break;
            cJSON_AddStringToObject(msg, "type", "log_batch");
        }
        cJSON *entry = log_line_entry(entries[i].line, entries[i].timestamp);
        if (entry != NULL) cJSON_AddItemToArray(logs, entry);
        if (entries[i].seq > newest) newest = entries[i].seq;
    }
    if (logs != NULL && cJSON_GetArraySize(logs) > 0) {
        ws_send_json(msg);
        if (newest > s_log_forwarded_seq) s_log_forwarded_seq = newest;
    }
    cJSON_Delete(msg);
    for (size_t i = 0; i < count; i++) free(entries[i].line);
    free(entries);
}

static void ws_logs_init(void)
{
    if (s_log_queue == NULL) {
        s_log_queue = xQueueCreate(FOS_CLOUD_LOG_QUEUE_DEPTH, sizeof(cloud_log_item_t));
    }
    if (s_log_queue != NULL) {
        frameos_nim_set_log_tap(cloud_log_tap);
    }
}

static void ws_drain_log_queue(void)
{
    cloud_log_item_t item;
    bool first = true;
    while (s_log_queue != NULL && xQueueReceive(s_log_queue, &item, 0) == pdTRUE) {
        /* Never delivered: the next session's replay starts at the first of
         * them (the tap queues in ring order). */
        if (first && item.seq > 0 && item.seq - 1 < s_log_forwarded_seq) {
            s_log_forwarded_seq = item.seq - 1;
        }
        first = false;
        free(item.line);
    }
}

/* Cloud task, once per tick: coalesce whatever the tap queued into a single
 * log_batch. The hub sends no ack on success and its two error acks
 * (insufficient_scope, rate_limited) are non-fatal notices the verb
 * dispatcher already ignores, so there is nothing to wait for here. */
static void ws_poll_logs(void)
{
    if (s_log_queue == NULL) return;
    if (!s_ws_client || !s_ws_ready || !s_logs_granted) {
        /* Lines that raced in around a disconnect are not deliverable. */
        ws_drain_log_queue();
        return;
    }
    cJSON *logs = NULL;
    int count = 0;
    bool have_time = fos_wifi_time_synced();
    double now = have_time ? (double)time(NULL) : 0;
    cloud_log_item_t item;
    while (count < FOS_CLOUD_LOG_BATCH_MAX &&
           xQueueReceive(s_log_queue, &item, 0) == pdTRUE) {
        if (logs == NULL) logs = cJSON_CreateArray();
        if (logs == NULL) {
            free(item.line);
            return;
        }
        /* Without SNTP the entry carries no timestamp and the hub stamps
         * its own arrival time — better than a 1970 date. */
        cJSON *entry = log_line_entry(item.line, have_time ? now : 0);
        free(item.line);
        if (entry == NULL) continue;
        cJSON_AddItemToArray(logs, entry);
        count++;
    }
    if (logs == NULL) return;
    if (count == 0) {
        cJSON_Delete(logs);
        return;
    }
    cJSON *msg = cJSON_CreateObject();
    if (msg == NULL) {
        cJSON_Delete(logs);
        return;
    }
    cJSON_AddStringToObject(msg, "type", "log_batch");
    cJSON_AddItemToObject(msg, "logs", logs);
    ws_send_json(msg);
    cJSON_Delete(msg);
}

/* Parse a log line into the {"timestamp"?, "payload"} entry shape log_batch
 * uses; plain lines get the same wrapping the backend uploader applies. */
static cJSON *log_line_entry(const char *line, double timestamp)
{
    cJSON *payload = cJSON_Parse(line);
    if (payload != NULL && !cJSON_IsObject(payload)) {
        cJSON_Delete(payload);
        payload = NULL;
    }
    if (payload == NULL) {
        payload = cJSON_CreateObject();
        if (payload == NULL) return NULL;
        cJSON_AddStringToObject(payload, "event", "log");
        cJSON_AddStringToObject(payload, "source", "esp32");
        cJSON_AddStringToObject(payload, "message", line);
    }
    cJSON *entry = cJSON_CreateObject();
    if (entry == NULL) {
        cJSON_Delete(payload);
        return NULL;
    }
    if (timestamp > 1e9) cJSON_AddNumberToObject(entry, "timestamp", timestamp);
    cJSON_AddItemToObject(entry, "payload", payload);
    return entry;
}

/* get_logs: replay the on-device ring as a log_batch with the command id. */
static void ws_handle_get_logs(const cJSON *root, const cJSON *id)
{
    if (!s_logs_granted) {
        ws_ack(id, false, "insufficient_scope");
        return;
    }
    size_t limit = FOS_NIM_LOG_RING_CAP;
    const cJSON *limit_item = cJSON_GetObjectItem(root, "limit");
    if (cJSON_IsNumber(limit_item) && limit_item->valuedouble >= 1 &&
        limit_item->valuedouble < FOS_NIM_LOG_RING_CAP) {
        limit = (size_t)limit_item->valuedouble;
    }
    frameos_log_entry_t *entries = calloc(FOS_NIM_LOG_RING_CAP, sizeof(*entries));
    if (entries == NULL) {
        ws_ack(id, false, "no_memory");
        return;
    }
    size_t count = frameos_nim_log_recent(entries, FOS_NIM_LOG_RING_CAP);
    size_t start = count > limit ? count - limit : 0; /* newest `limit` lines */
    ws_ack(id, true, NULL);
    cJSON *msg = cJSON_CreateObject();
    cJSON *logs = msg ? cJSON_AddArrayToObject(msg, "logs") : NULL;
    if (logs != NULL) {
        if (cJSON_IsString(id) || cJSON_IsNumber(id)) {
            cJSON_AddItemToObject(msg, "id", cJSON_Duplicate(id, false));
        }
        cJSON_AddStringToObject(msg, "type", "log_batch");
        for (size_t i = start; i < count; i++) {
            cJSON *entry = log_line_entry(entries[i].line, entries[i].timestamp);
            if (entry != NULL) cJSON_AddItemToArray(logs, entry);
        }
        ws_send_json(msg);
    }
    cJSON_Delete(msg);
    for (size_t i = 0; i < count; i++) free(entries[i].line);
    free(entries);
}

/* Push the newest metrics sample once it changes (one per render pass) —
 * this is what keeps the provider's metrics store live without polling. */
static double s_metrics_last_pushed = 0;

static void ws_poll_metrics(void)
{
    if (!s_ws_client || !s_ws_ready || !s_metrics_granted) return;
    /* recent() returns oldest-first; the last entry is the newest sample. */
    fos_metrics_sample_t all[32] = {0};
    size_t count = fos_client_metrics_recent(all, 32);
    if (count == 0) return;
    fos_metrics_sample_t *newest = &all[count - 1];
    bool fresh = newest->timestamp > s_metrics_last_pushed;
    if (fresh) {
        cJSON *sample = cJSON_Parse(newest->json);
        cJSON *msg = sample ? cJSON_CreateObject() : NULL;
        if (msg != NULL) {
            cJSON_AddStringToObject(msg, "type", "metrics");
            cJSON_AddItemToObject(msg, "metrics", sample);
            sample = NULL;
            ws_send_json(msg);
            s_metrics_last_pushed = newest->timestamp;
        }
        cJSON_Delete(sample);
        cJSON_Delete(msg);
    }
    for (size_t i = 0; i < count; i++) free(all[i].json);
}

bool fos_cloud_flush_logs(uint32_t timeout_ms)
{
    if (!s_ws_client || !s_ws_ready) return false;
    int64_t deadline = esp_timer_get_time() + (int64_t)timeout_ms * 1000;
    while (true) {
        bool logs_pending = s_logs_granted && s_log_queue != NULL &&
                            uxQueueMessagesWaiting(s_log_queue) > 0;
        /* The pass's metrics sample rides the same 1 s tick as the log
         * batch (ws_poll_metrics); a deep-sleep frame produces exactly one
         * per wake, and it is the only battery reading the cloud ever gets
         * from it. A sample stamped in the same second as the last push is
         * one ws_poll_metrics will never send (not "fresh") — do not wait
         * on it. */
        bool metrics_pending = s_metrics_granted &&
                               fos_client_metrics_newest_timestamp() > s_metrics_last_pushed;
        if (!logs_pending && !metrics_pending) return true;
        if (!s_ws_ready || esp_timer_get_time() >= deadline) return false;
        vTaskDelay(pdMS_TO_TICKS(50));
    }
}

/* get_metrics: the wire shape is a single sample ({"metrics": {…}}), so the
 * reply carries the newest one. */
static void ws_handle_get_metrics(const cJSON *id)
{
    if (!s_metrics_granted) {
        ws_ack(id, false, "insufficient_scope");
        return;
    }
    fos_metrics_sample_t samples[32] = {0};
    size_t count = fos_client_metrics_recent(samples, 32);
    if (count == 0) {
        ws_ack(id, false, "no_metrics");
        return;
    }
    ws_ack(id, true, NULL);
    cJSON *sample = cJSON_Parse(samples[count - 1].json);
    cJSON *msg = cJSON_CreateObject();
    if (msg != NULL && sample != NULL) {
        if (cJSON_IsString(id) || cJSON_IsNumber(id)) {
            cJSON_AddItemToObject(msg, "id", cJSON_Duplicate(id, false));
        }
        cJSON_AddStringToObject(msg, "type", "metrics");
        cJSON_AddItemToObject(msg, "metrics", sample);
        sample = NULL;
        ws_send_json(msg);
    }
    cJSON_Delete(sample);
    cJSON_Delete(msg);
    for (size_t i = 0; i < count; i++) free(samples[i].json);
}

/* How long WS-task and cloud-task callers wait for the Nim runtime. A render
 * holds it for its whole duration (90 s+ on a 13.3" panel); the hub closes
 * an unauthenticated socket after 15 s, so a hello must never queue behind
 * one. When busy, the fields are simply left out and ws_poll_active_scene
 * reports the scene once the render is done. */
#define FOS_CLOUD_NIM_WAIT_MS 250

/* One look at the interpreted runtime — the scene the render task is
 * currently on ("" until one is selected, which happens on the first render
 * pass, minutes after boot) and its state — from a single bounded
 * acquisition of the runtime lock. `ok` false means the runtime was busy
 * past the wait and NOTHING below is known: callers leave the fields out
 * instead of sending "" / {}, because the hub folds hello.states,
 * scene_ack.active_scene and state.states into last_state, and an empty
 * default sent mid-render would erase the last known scene. */
typedef struct {
    bool ok;
    char scene_id[128];
    cJSON *states; /* caller owns (nim_snapshot_release); NULL = none given */
} nim_snapshot_t;

static void nim_snapshot_take(nim_snapshot_t *snap)
{
    memset(snap, 0, sizeof(*snap));
    const char *info = NULL;
    const char *state = NULL;
    if (!frameos_nim_scene_snapshot_wait(FOS_CLOUD_NIM_WAIT_MS, &info, &state)) return;
    snap->ok = true;
    cJSON *info_json = info && info[0] ? cJSON_Parse(info) : NULL;
    if (info_json) {
        json_field_str(info_json, "currentSceneId", snap->scene_id, sizeof(snap->scene_id));
        cJSON_Delete(info_json);
    }
    if (state && state[0]) snap->states = cJSON_Parse(state);
}

static void nim_snapshot_release(nim_snapshot_t *snap)
{
    cJSON_Delete(snap->states);
    snap->states = NULL;
}

/* Attach the hello-shaped state fields to msg. `snap->states` moves into
 * msg; the scene fields are omitted entirely when the snapshot timed out. */
static void add_state_fields(cJSON *msg, nim_snapshot_t *snap, bool with_hardware)
{
    cJSON_AddStringToObject(msg, "frameos_version", esp_app_get_description()->version);
    if (with_hardware) add_hardware_json(msg);
    if (snap->ok) {
        cJSON *states = snap->states ? snap->states : cJSON_CreateObject();
        snap->states = NULL;
        /* Keyed by scene id, as the Linux client's helloStatePayload is and
         * the provider reads it (frameStatesRecord keeps the object-valued
         * entries of last_state as scenes): the one resident scene's state
         * under its id. Sent flat, it came out as no state at all. */
        if (states && snap->scene_id[0]) {
            cJSON *by_scene = cJSON_CreateObject();
            if (by_scene) {
                cJSON_AddItemToObject(by_scene, snap->scene_id, states);
                states = by_scene;
            }
        }
        if (states) cJSON_AddItemToObject(msg, "states", states);
        /* Same top-level spot the Linux client puts it (helloStatePayload);
         * the hub folds it into last_state, which is where the workspace
         * reads the frame's active scene from. */
        if (snap->scene_id[0]) {
            cJSON_AddStringToObject(msg, "active_scene", snap->scene_id);
        }
    }
    /* Cloud-installed scenes: report the checksum of the payload the render
     * task last applied, not the store's etag (which is the literal "local"
     * for every pushed payload). Anything else resident — backend-synced or
     * locally uploaded — reports the etag, which is the truth the provider
     * should see: out of sync. */
    if (s_applied_scenes_checksum[0] && !fos_scenes_stored()) {
        /* NVS remembers a payload /state no longer holds — a SPIFFS
         * autoformat after corruption, a flash relayout. Vouching for it
         * left a frame sceneless for good: the hub saw the assigned checksum,
         * never re-pushed, and every set_current_scene failed "scene not
         * found" (13.3" bench, 2026-09-05). Forget it so the hello reports
         * the store's own (empty) etag and the hub resyncs. */
        ESP_LOGW(TAG, "hello: cached scenes checksum but no stored scenes; reporting out of sync");
        s_applied_scenes_checksum[0] = '\0';
        nvs_erase_key_quiet("cloud_scn_sum");
    }
    if (fos_scenes_from_cloud() && s_applied_scenes_checksum[0]) {
        cJSON_AddStringToObject(msg, "scenes_checksum", s_applied_scenes_checksum);
    } else {
        cJSON_AddStringToObject(msg, "scenes_checksum", fos_scenes_etag());
    }
    /* How many scenes the frame holds, as the Linux hello says (only while
     * they are worth offering, scenes_worth_offering): a provider
     * that has assigned this frame nothing asks for them (`scenes_get`) and
     * offers its owner the import. A frame that moved here from a backend,
     * or that installed scenes from its own store, otherwise looked empty to
     * the cloud, and the cloud's first push replaced everything it held. */
    if (scenes_worth_offering()) cJSON_AddNumberToObject(msg, "scene_count", fos_scenes_held_count());
}

/* Tell the provider when the render task moves to another scene. hello only
 * covers connect time, and on a fresh boot the WS is usually up minutes
 * before the first render pass selects a scene — without this push the
 * cloud's last_state has no active scene until the next reconnect, and the
 * workspace shows "the active scene is not available" for a frame that is
 * happily rendering. Scene changes from set_scenes pushes also ride the
 * scene_ack, so this mostly fires for boot, schedules and button presses.
 *
 * It also goes out when the stored scenes changed since the last hardware
 * report: the hello's storage (each scene's size, what is free) is stale after
 * a push, and a push that keeps the active scene would otherwise leave the
 * workspace showing the old sizes until the next reconnect. Not while a
 * scene_ack waits, so the report is the applied store. */
static char s_active_scene_reported[128] = "";

static void ws_poll_active_scene(void)
{
    if (!s_ws_client || !s_ws_ready) return;
    bool store_moved = !s_scene_ack_pending && fos_scenes_store_generation() != s_store_generation_reported;
    nim_snapshot_t snap;
    nim_snapshot_take(&snap);
    if (snap.ok && snap.scene_id[0] && (store_moved || strcmp(snap.scene_id, s_active_scene_reported) != 0)) {
        cJSON *msg = cJSON_CreateObject();
        if (msg) {
            cJSON_AddStringToObject(msg, "type", "state");
            add_state_fields(msg, &snap, true);
            ws_send_json(msg);
            cJSON_Delete(msg);
            strlcpy(s_active_scene_reported, snap.scene_id, sizeof(s_active_scene_reported));
        }
    }
    nim_snapshot_release(&snap);
}

static void ws_send_hello(void)
{
    /* One lock acquisition for the whole hello (states + active scene). */
    nim_snapshot_t snap;
    nim_snapshot_take(&snap);
    cJSON *msg = cJSON_CreateObject();
    if (msg) {
        cJSON_AddStringToObject(msg, "type", "hello");
        add_state_fields(msg, &snap, true);
        ws_send_json(msg);
        cJSON_Delete(msg);
    }
    /* The hello just carried whatever scene is current (possibly none yet);
     * the poll only needs to speak up when that changes. A hello that had to
     * leave the scene out (runtime busy) remembers "" so the poll reports it
     * as soon as the render lets go. */
    strlcpy(s_active_scene_reported, snap.ok ? snap.scene_id : "",
            sizeof(s_active_scene_reported));
    nim_snapshot_release(&snap);
}

/* challenge → auth: sign the base64-decoded nonce bytes with the enrolled
 * Ed25519 key, proving key possession beyond the bearer token. */
static void ws_send_auth(const cJSON *root)
{
    const cJSON *nonce_item = cJSON_GetObjectItem(root, "nonce");
    if (!cJSON_IsString(nonce_item) || !nonce_item->valuestring) {
        ESP_LOGW(TAG, "challenge without nonce");
        return;
    }
    uint8_t nonce[FOS_CLOUD_NONCE_MAX];
    size_t nonce_len = 0;
    if (mbedtls_base64_decode(nonce, sizeof(nonce), &nonce_len,
                              (const unsigned char *)nonce_item->valuestring,
                              strlen(nonce_item->valuestring)) != 0 ||
        nonce_len == 0) {
        ESP_LOGW(TAG, "challenge nonce decode failed");
        return;
    }

    uint8_t secret_key[64];
    uint8_t public_key[32];
    if (ensure_keypair(secret_key, public_key) != ESP_OK) {
        ESP_LOGW(TAG, "auth: keypair unavailable");
        return;
    }
    uint8_t signature[64];
    crypto_ed25519_sign(signature, secret_key, nonce, nonce_len);
    crypto_wipe(secret_key, sizeof(secret_key));

    char signature_b64[96];
    if (!b64_encode(signature, sizeof(signature), signature_b64, sizeof(signature_b64))) {
        return;
    }
    cJSON *msg = cJSON_CreateObject();
    if (!msg) return;
    cJSON_AddStringToObject(msg, "type", "auth");
    cJSON_AddStringToObject(msg, "signature", signature_b64);
    ws_send_json(msg);
    cJSON_Delete(msg);
}

static void ws_ack(const cJSON *id, bool ok, const char *error)
{
    cJSON *msg = cJSON_CreateObject();
    if (!msg) return;
    if (id) cJSON_AddItemToObject(msg, "id", cJSON_Duplicate(id, 1));
    cJSON_AddStringToObject(msg, "type", "ack");
    cJSON_AddBoolToObject(msg, "ok", ok);
    if (!ok && error) cJSON_AddStringToObject(msg, "error", error);
    ws_send_json(msg);
    cJSON_Delete(msg);
}

/* get_state reply. The hub takes a `state` message without `states` as the
 * whole payload being the state, so a snapshot that timed out sends nothing
 * and the verb is refused instead (runtime_busy); the provider retries. */
static bool ws_send_state(const cJSON *id)
{
    nim_snapshot_t snap;
    nim_snapshot_take(&snap);
    bool sent = false;
    cJSON *msg = snap.ok ? cJSON_CreateObject() : NULL;
    if (msg) {
        if (id) cJSON_AddItemToObject(msg, "id", cJSON_Duplicate(id, 1));
        cJSON_AddStringToObject(msg, "type", "state");
        add_state_fields(msg, &snap, true);
        ws_send_json(msg);
        cJSON_Delete(msg);
        sent = true;
    }
    nim_snapshot_release(&snap);
    return sent;
}

/* The last thing a deep-sleeping frame says before the CPU halts. Without
 * it the provider only learns of the sleep when a heartbeat ping goes
 * unanswered (up to a minute later) and can say nothing about when the frame
 * is back — "last seen just now" for a frame that is gone for six hours. The
 * hub stores next_wake_at / next_render_at and drops the socket itself; the
 * send is synchronous (esp_websocket_client's own lock makes it safe from the
 * render task) so the bytes are on the wire when this returns. */
bool fos_cloud_announce_sleep(uint32_t wake_in_seconds, int64_t next_render_at,
                              const char *reason, bool wake_check)
{
    if (!s_ws_client || !s_ws_ready) return false;
    cJSON *msg = cJSON_CreateObject();
    if (!msg) return false;
    cJSON_AddStringToObject(msg, "type", "sleep");
    cJSON_AddNumberToObject(msg, "wake_in_seconds", (double)wake_in_seconds);
    if (next_render_at > 0) {
        cJSON_AddNumberToObject(msg, "next_render_at", (double)next_render_at);
    }
    cJSON_AddStringToObject(msg, "reason", reason ? reason : "");
    cJSON_AddBoolToObject(msg, "wake_check", wake_check);
    ws_send_json(msg);
    cJSON_Delete(msg);
    return true;
}

bool fos_cloud_announce_render(const char *scene_id)
{
    if (!s_ws_client || !s_ws_ready) return false;
    cJSON *msg = cJSON_CreateObject();
    if (!msg) return false;
    cJSON_AddStringToObject(msg, "type", "render");
    cJSON_AddStringToObject(msg, "active_scene", scene_id ? scene_id : "");
    /* No snapshot files on this profile: the image is the framebuffer,
     * fetched with image_get. */
    cJSON_AddStringToObject(msg, "image", "image_get");
    ws_send_json(msg);
    cJSON_Delete(msg);
    return true;
}

static void ws_reboot_task(void *arg)
{
    (void)arg;
    vTaskDelay(pdMS_TO_TICKS(750)); /* let the ack flush first */
    fos_restart_notice("Restarting...");
    esp_restart();
}

static void ws_schedule_reboot(void)
{
    if (xTaskCreate(ws_reboot_task, "fos_cloud_reboot", FOS_RESTART_TASK_STACK, NULL, 5, NULL) != pdPASS) {
        esp_restart();
    }
}

/* Emit the scene_ack for the last accepted set_scenes, once the render task
 * has actually hot-loaded the payload. Called from the cloud task.
 *
 * Silence is meaningful: a hot-load failure (or a render task that never gets
 * to it) leaves the provider showing this frame as out of sync, which is the
 * truth. The command itself was already acked — that ack means "accepted and
 * persisted", scene_ack means "live". */
static void ws_send_scene_ack(const char *checksum);

static void ws_poll_scene_ack(void)
{
    if (!s_scene_ack_pending) return;

    if (fos_scenes_apply_generation() == s_scene_ack_generation) {
        if (esp_timer_get_time() < s_scene_ack_deadline_us) return;
        s_scene_ack_pending = false;
        ESP_LOGW(TAG, "set_scenes: payload not applied within %d s; no scene_ack sent",
                 FOS_CLOUD_SCENE_ACK_TIMEOUT_MS / 1000);
        return;
    }
    s_scene_ack_pending = false;
    if (!fos_scenes_apply_succeeded()) {
        ESP_LOGW(TAG, "set_scenes: hot-load failed; no scene_ack sent");
        return;
    }
    /* The payload is live: remember its checksum across reboots so the next
     * hello reports the applied state instead of the store's "local" etag. */
    if (s_scene_ack_checksum[0]) {
        strlcpy(s_applied_scenes_checksum, s_scene_ack_checksum,
                sizeof(s_applied_scenes_checksum));
        nvs_store_str("cloud_scn_sum", s_applied_scenes_checksum);
    }
    if (!s_ws_client || !s_ws_ready) {
        /* Socket went away between the push and the apply; the next hello
         * carries scenes_checksum, so the provider resyncs from there. */
        ESP_LOGI(TAG, "set_scenes: applied while offline; scene_ack deferred to hello");
        return;
    }
    ws_send_scene_ack(s_scene_ack_checksum);
}

/* `scene_ack {checksum, active_scene?}`: the set with this checksum is live. */
static void ws_send_scene_ack(const char *checksum)
{
    cJSON *msg = cJSON_CreateObject();
    if (!msg) return; /* out of memory: stay silent, provider retries */
    cJSON_AddStringToObject(msg, "type", "scene_ack");
    if (checksum != NULL && checksum[0]) {
        cJSON_AddStringToObject(msg, "checksum", checksum);
    }
    /* The render task is often still on the first render of the new payload
     * (holding the runtime lock) when this runs: then active_scene is left
     * out — the hub keeps its last known scene and ws_poll_active_scene
     * reports the new one once the render is done. */
    nim_snapshot_t snap;
    nim_snapshot_take(&snap);
    if (snap.ok) cJSON_AddStringToObject(msg, "active_scene", snap.scene_id);
    nim_snapshot_release(&snap);
    ws_send_json(msg);
    cJSON_Delete(msg);
}

/* ------------------------------------------------------------- asset verbs */

typedef enum {
    ASSET_JOB_LIST = 0,
    ASSET_JOB_GET = 1,
    ASSET_JOB_IMAGE = 2,
    ASSET_JOB_PUT = 3,
    ASSET_JOB_MKDIR = 4,
    ASSET_JOB_DELETE = 5,
    ASSET_JOB_RENAME = 6,
    ASSET_JOB_PUT_CHUNK = 7,
    ASSET_JOB_SCENES = 8, /* scenes_get: the frame's own scenes, as one JSON document */
} asset_job_kind_t;

typedef struct {
    uint8_t kind;
    char id[48]; /* command uuid, echoed on every reply frame */
    char path[FOS_CLOUD_ASSET_PATH_MAX];
    char dst[FOS_CLOUD_ASSET_PATH_MAX]; /* rename destination; asset_put_chunk upload_id */
    uint8_t *data;                      /* asset_put(_chunk) payload, owned by the job */
    size_t data_len;
    long long offset;                   /* asset_put_chunk: where the bytes land */
    bool complete;                      /* asset_put_chunk: last chunk, commit to `path` */
    int64_t deadline_us;                /* image_get: how long to wait for a render */
    bool internal;                      /* in the internal storage, not the assets folder */
} asset_job_t;

/* An image_get that arrives before this boot's first render has finished
 * (a deep-sleep wake takes ~60 s to render; the provider's queued command
 * lands at hello) waits for the render instead of answering no_image. */
#define FOS_CLOUD_IMAGE_WAIT_MAX_US (150LL * 1000000LL)
static volatile bool s_asset_job_running = false;

/* asset_put_chunk: the assembled file's ceiling on the card. Chunks arrive
 * one WS frame each (so each is bounded by FOS_CLOUD_WS_MAX_MSG anyway); the
 * whole is a disk question. Mirrors HubMaxChunkedUploadBytes on the Linux
 * runtime. */
#define FOS_CLOUD_ASSET_CHUNKED_MAX_BYTES ((long long)FOS_CONTRACT_CHUNKED_UPLOAD_MAX_BYTES)

static QueueHandle_t s_asset_jobs = NULL;

/* Eight jobs of two 256-byte paths each are ~5 KB, which internal RAM — the
 * Wi-Fi/TLS stacks' pool — cannot spare. The items live in PSRAM where the
 * board has it (fos_big_malloc); the queue's control block stays internal,
 * and every send and receive runs on a task, never with the cache off. */
static StaticQueue_t s_asset_jobs_queue;

static QueueHandle_t asset_jobs_create(void)
{
    uint8_t *storage = fos_big_malloc(FOS_CLOUD_ASSET_JOB_QUEUE_DEPTH * sizeof(asset_job_t));
    if (!storage) return NULL;
    return xQueueCreateStatic(FOS_CLOUD_ASSET_JOB_QUEUE_DEPTH, sizeof(asset_job_t), storage,
                              &s_asset_jobs_queue);
}

static void asset_job_run_list(const asset_job_t *job)
{
    cJSON *msg = cJSON_CreateObject();
    if (!msg) return;
    if (job->id[0]) cJSON_AddStringToObject(msg, "id", job->id);
    cJSON_AddStringToObject(msg, "type", "assets");
    cJSON *assets = cJSON_AddArrayToObject(msg, "assets");
    bool truncated = false;
    if (assets) fos_assets_list_json(assets, &truncated);
    if (truncated) cJSON_AddBoolToObject(msg, "truncated", true);
    /* Which places a panel may browse, and which this listing is. */
    fos_assets_storages_json(cJSON_AddArrayToObject(msg, "storages"));
    cJSON_AddStringToObject(msg, "storage", fos_assets_storage());
    ws_send_json(msg);
    cJSON_Delete(msg);
}

static void asset_chunk_send_error(const char *id, const char *error)
{
    cJSON *msg = cJSON_CreateObject();
    if (!msg) return;
    if (id[0]) cJSON_AddStringToObject(msg, "id", id);
    cJSON_AddStringToObject(msg, "type", "asset_chunk");
    cJSON_AddStringToObject(msg, "storage", fos_assets_storage());
    cJSON_AddStringToObject(msg, "error", error);
    cJSON_AddBoolToObject(msg, "done", true);
    ws_send_json(msg);
    cJSON_Delete(msg);
}

static void asset_job_run_get(const asset_job_t *job)
{
    char full[FOS_ASSETS_FULL_PATH_MAX];
    fos_assets_full_path(full, sizeof(full), job->path);
    struct stat st;
    if (!fos_assets_available() || stat(full, &st) != 0) {
        asset_chunk_send_error(job->id, "not_found");
        return;
    }
    FILE *file = fopen(full, "rb");
    if (!file) {
        asset_chunk_send_error(job->id, "not_found");
        return;
    }
    /* Unbuffered: newlib's FILE buffer is 128 bytes here, so each fread of a
     * chunk was 192 small reads and FatFS fetched the file a sector a
     * command; straight through, a chunk is a few multi-sector reads. */
    setvbuf(file, NULL, _IONBF, 0);
    size_t total = (size_t)st.st_size;
    uint8_t *raw = fos_big_malloc(FOS_CLOUD_ASSET_CHUNK_BYTES);
    /* +2 for base64 rounding, +1 for NUL */
    size_t b64_cap = ((FOS_CLOUD_ASSET_CHUNK_BYTES + 2) / 3) * 4 + 8;
    char *b64 = fos_big_malloc(b64_cap);
    if (!raw || !b64) {
        free(raw);
        free(b64);
        fclose(file);
        asset_chunk_send_error(job->id, "no_memory");
        return;
    }
    size_t sent = 0;
    int seq = 0;
    bool failed = false;
    do {
        size_t r = fread(raw, 1, FOS_CLOUD_ASSET_CHUNK_BYTES, file);
        if (ferror(file)) {
            asset_chunk_send_error(job->id, "read_failed");
            failed = true;
            break;
        }
        size_t b64_len = 0;
        if (mbedtls_base64_encode((unsigned char *)b64, b64_cap, &b64_len,
                                  raw, r) != 0) {
            asset_chunk_send_error(job->id, "no_memory");
            failed = true;
            break;
        }
        b64[b64_len] = '\0';
        sent += r;
        bool done = sent >= total || r == 0;
        cJSON *msg = cJSON_CreateObject();
        if (!msg) {
            asset_chunk_send_error(job->id, "no_memory");
            failed = true;
            break;
        }
        if (job->id[0]) cJSON_AddStringToObject(msg, "id", job->id);
        cJSON_AddStringToObject(msg, "type", "asset_chunk");
        cJSON_AddNumberToObject(msg, "seq", seq);
        cJSON_AddStringToObject(msg, "data", b64);
        cJSON_AddBoolToObject(msg, "done", done);
        if (seq == 0) {
            cJSON_AddNumberToObject(msg, "size", (double)total);
            cJSON_AddNumberToObject(msg, "mtime", (double)st.st_mtime);
            cJSON_AddStringToObject(msg, "content_type", fos_assets_content_type(job->path));
        }
        if (!s_ws_client || !s_ws_ready) {
            /* Socket went away mid-stream: the provider discards partials and
             * the command redelivers on the next session. */
            cJSON_Delete(msg);
            failed = true;
            break;
        }
        ws_send_json(msg);
        cJSON_Delete(msg);
        seq++;
        if (done) break;
    } while (true);
    (void)failed;
    free(raw);
    free(b64);
    fclose(file);
}

/* image_get as asset_chunk frames straight off the packed snapshot: the BMP
 * is built a row at a time into one chunk buffer (FOS_CLOUD_ASSET_CHUNK_BYTES)
 * and sent as each fills. Nothing image-sized is allocated — the 8 MB E1004
 * could never spare the 960 KB copy plus the 960 KB BMP the old path
 * needed, and answered every image_get with no_image. */
typedef struct {
    const char *id;
    uint8_t *raw;
    size_t raw_len;
    char *b64;
    size_t b64_cap;
    size_t total;
    size_t sent;
    int seq;
    bool failed;
    const char *content_type; /* NULL: image/bmp */
} image_stream_t;

static bool image_stream_flush(image_stream_t *st, bool done)
{
    if (st->failed) return false;
    if (st->raw_len == 0 && !done) return true;
    size_t b64_len = 0;
    if (mbedtls_base64_encode((unsigned char *)st->b64, st->b64_cap, &b64_len,
                              st->raw, st->raw_len) != 0) {
        st->failed = true;
        return false;
    }
    st->b64[b64_len] = '\0';
    cJSON *msg = cJSON_CreateObject();
    if (!msg) {
        st->failed = true;
        return false;
    }
    if (st->id[0]) cJSON_AddStringToObject(msg, "id", st->id);
    cJSON_AddStringToObject(msg, "type", "asset_chunk");
    cJSON_AddNumberToObject(msg, "seq", st->seq);
    cJSON_AddStringToObject(msg, "data", st->b64);
    cJSON_AddBoolToObject(msg, "done", done);
    if (st->seq == 0) {
        cJSON_AddNumberToObject(msg, "size", (double)st->total);
        cJSON_AddNumberToObject(msg, "mtime", (double)(esp_timer_get_time() / 1000000));
        cJSON_AddStringToObject(msg, "content_type", st->content_type ? st->content_type : "image/bmp");
    }
    if (!s_ws_client || !s_ws_ready) {
        cJSON_Delete(msg);
        st->failed = true;
        return false;
    }
    ws_send_json(msg);
    cJSON_Delete(msg);
    st->seq++;
    st->sent += st->raw_len;
    st->raw_len = 0;
    return true;
}

static void image_stream_begin(void *ctx, size_t total)
{
    ((image_stream_t *)ctx)->total = total;
}

static bool image_stream_write(void *ctx, const uint8_t *data, size_t len)
{
    image_stream_t *st = (image_stream_t *)ctx;
    while (len > 0) {
        size_t room = FOS_CLOUD_ASSET_CHUNK_BYTES - st->raw_len;
        size_t take = len < room ? len : room;
        memcpy(st->raw + st->raw_len, data, take);
        st->raw_len += take;
        data += take;
        len -= take;
        if (st->raw_len == FOS_CLOUD_ASSET_CHUNK_BYTES) {
            bool done = st->sent + st->raw_len >= st->total;
            if (!image_stream_flush(st, done)) return false;
        }
    }
    return true;
}

/* Returns false when the job was deferred (re-queued by the caller). */
static bool asset_job_run_image(const asset_job_t *job)
{
    int width = 0, height = 0;
    fos_pixel_format_t format = FOS_PIXEL_1BPP;
    size_t packed_len = 0;
    if (!fos_client_snapshot_info(&width, &height, &format, &packed_len, NULL, NULL)) {
        if (fos_client_render_pending() && esp_timer_get_time() < job->deadline_us) {
            return false; /* the render this boot is about to produce it */
        }
        asset_chunk_send_error(job->id, "no_image");
        return true;
    }
    image_stream_t st = {.id = job->id, .raw = NULL, .raw_len = 0, .b64 = NULL,
                         .b64_cap = ((FOS_CLOUD_ASSET_CHUNK_BYTES + 2) / 3) * 4 + 8,
                         .total = 0, .sent = 0, .seq = 0, .failed = false, .content_type = NULL};
    st.raw = fos_big_malloc(FOS_CLOUD_ASSET_CHUNK_BYTES);
    st.b64 = fos_big_malloc(st.b64_cap);
    if (!st.raw || !st.b64) {
        free(st.raw);
        free(st.b64);
        asset_chunk_send_error(job->id, "no_memory");
        return true;
    }
    static const fos_preview_sink_t sink = {
        .begin = image_stream_begin,
        .write = image_stream_write,
    };
    /* A render packing into the buffer holds the lock for ~10 s on the
     * E1004; wait it out rather than answer no_image. */
    esp_err_t err = fos_http_preview_bmp_stream(&sink, &st, 30000, NULL, 0);
    if (err == ESP_OK && !st.failed) {
        /* The tail: whatever the last full chunk left behind. */
        if (st.sent < st.total) image_stream_flush(&st, true);
    } else if (st.seq == 0) {
        /* Nothing on the wire yet: an ordinary error frame. Mid-stream the
         * provider discards the partial when the stream just stops. */
        asset_chunk_send_error(job->id, err == ESP_ERR_NOT_FOUND ? "no_image"
                                        : err == ESP_ERR_TIMEOUT ? "busy" : "failed");
    }
    free(st.raw);
    free(st.b64);
    return true;
}

/* scenes_get: the scenes this frame holds, for a provider that has assigned
 * it none (docs/cloud-frames.md "Scenes the frame already had"), as the Linux
 * runtime sends them: {"scenes":[...],"active_scene":"<id>"} in asset_chunk
 * frames. The set is read once (fos_scenes_json_copy, in PSRAM while it
 * goes) and sent through the image path's chunk writer, so no second copy of
 * it is made; the provider bounds and parses it. */
static void asset_job_run_scenes(const asset_job_t *job)
{
    char etag[FOS_SCENES_ETAG_LEN];
    strlcpy(etag, fos_scenes_etag(), sizeof(etag)); /* the set about to be read */
    size_t len = 0;
    char *scenes = fos_scenes_json_copy(&len);
    char head[] = "{\"scenes\":";
    char tail[sizeof(((nim_snapshot_t *)0)->scene_id) * 2 + 40];
    nim_snapshot_t snap;
    nim_snapshot_take(&snap);
    tail[0] = '\0';
    if (snap.ok && snap.scene_id[0]) {
        cJSON *id = cJSON_CreateString(snap.scene_id);
        char *quoted = id ? cJSON_PrintUnformatted(id) : NULL;
        if (quoted && strlen(quoted) + 20 < sizeof(tail)) snprintf(tail, sizeof(tail), ",\"active_scene\":%s", quoted);
        cJSON_free(quoted);
        cJSON_Delete(id);
    }
    nim_snapshot_release(&snap);
    strlcat(tail, "}", sizeof(tail));
    const char *body = scenes != NULL && len > 0 ? scenes : "[]";
    size_t body_len = scenes != NULL && len > 0 ? len : 2;
    image_stream_t st = {.id = job->id, .raw = NULL, .raw_len = 0, .b64 = NULL,
                         .b64_cap = ((FOS_CLOUD_ASSET_CHUNK_BYTES + 2) / 3) * 4 + 8,
                         .total = strlen(head) + body_len + strlen(tail), .sent = 0, .seq = 0,
                         .failed = false, .content_type = "application/json"};
    st.raw = fos_big_malloc(FOS_CLOUD_ASSET_CHUNK_BYTES);
    st.b64 = fos_big_malloc(st.b64_cap);
    if (!st.raw || !st.b64) {
        asset_chunk_send_error(job->id, "no_memory");
    } else if (image_stream_write(&st, (const uint8_t *)head, strlen(head)) &&
               image_stream_write(&st, (const uint8_t *)body, body_len) &&
               image_stream_write(&st, (const uint8_t *)tail, strlen(tail)) &&
               (st.sent >= st.total || image_stream_flush(&st, true))) {
        nvs_store_str("cloud_sg_etag", etag);
    }
    free(st.raw);
    free(st.b64);
    free(scenes);
}

/* Write verbs ack from the job (the ack carries the result), so the SPI
 * writes happen on the cloud task like every other asset job. */
static void asset_job_ack(const char *id, bool ok, const char *error)
{
    cJSON *msg = cJSON_CreateObject();
    if (!msg) return;
    if (id[0]) cJSON_AddStringToObject(msg, "id", id);
    cJSON_AddStringToObject(msg, "type", "ack");
    cJSON_AddBoolToObject(msg, "ok", ok);
    cJSON_AddStringToObject(msg, "storage", fos_assets_storage());
    if (!ok && error) cJSON_AddStringToObject(msg, "error", error);
    ws_send_json(msg);
    cJSON_Delete(msg);
}

static void asset_job_run_put(const asset_job_t *job)
{
    const char *err = NULL;
    if (fos_assets_write_file(job->path, job->data, job->data_len, &err) != ESP_OK) {
        asset_job_ack(job->id, false, err ? err : "write_failed");
        return;
    }
    struct stat st;
    cJSON *msg = cJSON_CreateObject();
    if (!msg) return;
    if (job->id[0]) cJSON_AddStringToObject(msg, "id", job->id);
    cJSON_AddStringToObject(msg, "type", "ack");
    cJSON_AddBoolToObject(msg, "ok", true);
    cJSON_AddStringToObject(msg, "storage", fos_assets_storage());
    cJSON *asset = cJSON_AddObjectToObject(msg, "asset");
    if (asset) {
        cJSON_AddStringToObject(asset, "path", job->path);
        bool have_stat = fos_assets_stat(job->path, &st) == ESP_OK;
        cJSON_AddNumberToObject(asset, "size",
                                have_stat ? (double)st.st_size : (double)job->data_len);
        cJSON_AddNumberToObject(asset, "mtime", have_stat ? (double)st.st_mtime : 0);
        cJSON_AddBoolToObject(asset, "is_dir", false);
    }
    ws_send_json(msg);
    cJSON_Delete(msg);
}

/* asset_put_chunk: one offset-addressed write into `<root>/.uploads/<id>.part`
 * (fos_assets_chunk_begin — offset 0 starts the part, a hole is `chunk_gap`,
 * a resent chunk overwrites itself), committed to `path` on the final chunk.
 * The very same part protocol the USB/HTTP chunked upload uses, so a
 * provider-pushed font and a backend-pushed one land the same way. */
static void asset_job_run_put_chunk(const asset_job_t *job)
{
    const char *err = NULL;
    fos_assets_writer_t writer;
    if (fos_assets_chunk_begin(job->dst, job->offset, &writer, &err) != ESP_OK) {
        asset_job_ack(job->id, false, err ? err : "write_failed");
        return;
    }
    if (fos_assets_write_chunk(&writer, job->data, job->data_len) != ESP_OK) {
        fos_assets_chunk_close(&writer);
        asset_job_ack(job->id, false, "write_failed");
        return;
    }
    long long received = 0;
    if (fos_assets_chunk_finish(&writer, job->complete ? job->path : NULL,
                                &received, &err) != ESP_OK) {
        asset_job_ack(job->id, false, err ? err : "write_failed");
        return;
    }
    cJSON *msg = cJSON_CreateObject();
    if (!msg) return;
    if (job->id[0]) cJSON_AddStringToObject(msg, "id", job->id);
    cJSON_AddStringToObject(msg, "type", "ack");
    cJSON_AddBoolToObject(msg, "ok", true);
    cJSON_AddStringToObject(msg, "storage", fos_assets_storage());
    if (job->complete) {
        struct stat st;
        cJSON *asset = cJSON_AddObjectToObject(msg, "asset");
        if (asset) {
            bool have_stat = fos_assets_stat(job->path, &st) == ESP_OK;
            cJSON_AddStringToObject(asset, "path", job->path);
            cJSON_AddNumberToObject(asset, "size",
                                    have_stat ? (double)st.st_size : (double)received);
            cJSON_AddNumberToObject(asset, "mtime", have_stat ? (double)st.st_mtime : 0);
            cJSON_AddBoolToObject(asset, "is_dir", false);
        }
    } else {
        cJSON_AddNumberToObject(msg, "received", (double)received);
    }
    ws_send_json(msg);
    cJSON_Delete(msg);
}

/* Drain queued asset jobs. Called from the cloud task — file I/O over SPI
 * plus multi-frame sends must never run inside the WS event handler. */
static bool ws_process_asset_jobs(void)
{
    if (!s_asset_jobs) return false;
    bool worked = false;
    asset_job_t job;
    while (s_ws_client && s_ws_ready &&
           xQueueReceive(s_asset_jobs, &job, 0) == pdTRUE) {
        const char *err = NULL;
        s_asset_job_running = true;
        /* The job's storage for its run (the handler checked it exists). */
        fos_assets_use_storage(job.internal ? "internal" : NULL);
        switch (job.kind) {
            case ASSET_JOB_LIST: asset_job_run_list(&job); break;
            case ASSET_JOB_IMAGE:
                if (!asset_job_run_image(&job)) {
                    /* Deferred until the render lands: back of the queue,
                     * looked at again on the next 1 s tick (not now — with
                     * one job queued that would spin). */
                    s_asset_job_running = false;
                    if (xQueueSendToBack(s_asset_jobs, &job, 0) != pdTRUE) {
                        asset_chunk_send_error(job.id, "busy");
                    }
                    return worked;
                }
                break;
            case ASSET_JOB_GET: asset_job_run_get(&job); break;
            case ASSET_JOB_SCENES: asset_job_run_scenes(&job); break;
            case ASSET_JOB_PUT:
                asset_job_run_put(&job);
                break;
            case ASSET_JOB_PUT_CHUNK:
                asset_job_run_put_chunk(&job);
                break;
            case ASSET_JOB_MKDIR:
                asset_job_ack(job.id, fos_assets_mkdir(job.path, &err) == ESP_OK, err);
                break;
            case ASSET_JOB_DELETE:
                asset_job_ack(job.id, fos_assets_delete(job.path, &err) == ESP_OK, err);
                break;
            case ASSET_JOB_RENAME:
                asset_job_ack(job.id,
                              fos_assets_rename(job.path, job.dst, &err) == ESP_OK, err);
                break;
            default: break;
        }
        fos_assets_use_storage(NULL);
        free(job.data);
        job.data = NULL;
        s_asset_job_running = false;
        worked = true;
    }
    return worked;
}

bool fos_cloud_asset_jobs_pending(void)
{
    if (s_asset_job_running) return true;
    return s_asset_jobs && uxQueueMessagesWaiting(s_asset_jobs) > 0;
}

/* Free the payloads of any jobs abandoned by a dropped session. The provider
 * redelivers the commands on the next session, so dropping is correct — the
 * heap buffers must not go with them. */
static void ws_flush_asset_jobs(void)
{
    if (!s_asset_jobs) return;
    asset_job_t job;
    while (xQueueReceive(s_asset_jobs, &job, 0) == pdTRUE) {
        free(job.data);
    }
}

/* WS-handler side: validate cheaply (a stat, no reads), ack, and hand the
 * heavy part to the cloud task. A full queue is an honest `busy` — the
 * provider's queue redelivers or the browser retries. Write verbs skip the
 * handler ack entirely: their ack carries the result, so it is sent from the
 * job once the SPI write finished. */
static void ws_handle_asset_verb_in(asset_job_kind_t kind, const cJSON *root, const cJSON *id,
                                    bool internal)
{
    asset_job_t job = { .kind = (uint8_t)kind, .id = "", .path = "", .dst = "",
                        .data = NULL, .data_len = 0, .offset = 0, .complete = false,
                        .deadline_us = esp_timer_get_time() + FOS_CLOUD_IMAGE_WAIT_MAX_US,
                        .internal = internal };
    bool ack_now = true; /* read verbs: bare ack, then reply frames */
    if (cJSON_IsString(id) && id->valuestring &&
        strlen(id->valuestring) < sizeof(job.id)) {
        strlcpy(job.id, id->valuestring, sizeof(job.id));
    }
    if (kind == ASSET_JOB_GET) {
        const cJSON *path_item = cJSON_GetObjectItem(root, "path");
        const char *raw = cJSON_IsString(path_item) ? path_item->valuestring : NULL;
        if (!fos_assets_sanitize_path(raw, job.path, sizeof(job.path))) {
            ws_ack(id, false, "invalid_path");
            return;
        }
        if (!fos_assets_available()) {
            ws_ack(id, false, "not_found");
            return;
        }
        struct stat st;
        if (fos_assets_stat(job.path, &st) != ESP_OK) {
            ws_ack(id, false, "not_found");
            return;
        }
        if (S_ISDIR(st.st_mode)) {
            ws_ack(id, false, "is_directory");
            return;
        }
        if ((size_t)st.st_size > FOS_CLOUD_ASSET_MAX_FILE_BYTES) {
            ws_ack(id, false, "too_large");
            return;
        }
        /* `thumb` is accepted and ignored: no thumbnailer on this profile,
         * the original bytes are the reply (docs/cloud-frames.md). */
    } else if (kind == ASSET_JOB_PUT || kind == ASSET_JOB_MKDIR ||
               kind == ASSET_JOB_DELETE) {
        const cJSON *path_item = cJSON_GetObjectItem(root, "path");
        const char *raw = cJSON_IsString(path_item) ? path_item->valuestring : NULL;
        if (!fos_assets_sanitize_write_path(raw, job.path, sizeof(job.path))) {
            ws_ack(id, false, "invalid_path");
            return;
        }
        ack_now = false;
    } else if (kind == ASSET_JOB_PUT_CHUNK) {
        /* upload_id names the part on the card ([A-Za-z0-9_-], bounded);
         * offset says where the bytes land; the destination path is only
         * needed — and only checked — on the final (`complete`) chunk. */
        const cJSON *upload_item = cJSON_GetObjectItem(root, "upload_id");
        const char *upload_id = cJSON_IsString(upload_item) ? upload_item->valuestring : NULL;
        if (!fos_assets_valid_upload_id(upload_id) || strlen(upload_id) >= sizeof(job.dst)) {
            ws_ack(id, false, "invalid_upload_id");
            return;
        }
        strlcpy(job.dst, upload_id, sizeof(job.dst));
        const cJSON *offset_item = cJSON_GetObjectItem(root, "offset");
        if (!cJSON_IsNumber(offset_item) || offset_item->valuedouble < 0 ||
            offset_item->valuedouble != (double)(long long)offset_item->valuedouble) {
            ws_ack(id, false, "invalid_offset");
            return;
        }
        job.offset = (long long)offset_item->valuedouble;
        const cJSON *complete_item = cJSON_GetObjectItem(root, "complete");
        job.complete = cJSON_IsTrue(complete_item);
        if (job.complete) {
            const cJSON *path_item = cJSON_GetObjectItem(root, "path");
            const char *raw = cJSON_IsString(path_item) ? path_item->valuestring : NULL;
            if (!fos_assets_sanitize_write_path(raw, job.path, sizeof(job.path))) {
                ws_ack(id, false, "invalid_path");
                return;
            }
        }
        if (!fos_assets_available()) {
            ws_ack(id, false, "not_found");
            return;
        }
        ack_now = false;
    } else if (kind == ASSET_JOB_RENAME) {
        const cJSON *src_item = cJSON_GetObjectItem(root, "src");
        const cJSON *dst_item = cJSON_GetObjectItem(root, "dst");
        const char *src = cJSON_IsString(src_item) ? src_item->valuestring : NULL;
        const char *dst = cJSON_IsString(dst_item) ? dst_item->valuestring : NULL;
        if (!fos_assets_sanitize_write_path(src, job.path, sizeof(job.path)) ||
            !fos_assets_sanitize_write_path(dst, job.dst, sizeof(job.dst))) {
            ws_ack(id, false, "invalid_path");
            return;
        }
        ack_now = false;
    }
    if (kind == ASSET_JOB_PUT || kind == ASSET_JOB_PUT_CHUNK) {
        const cJSON *data_item = cJSON_GetObjectItem(root, "data");
        const char *b64 = cJSON_IsString(data_item) ? data_item->valuestring : NULL;
        size_t b64_len = b64 ? strlen(b64) : 0;
        if (!b64 || b64_len == 0) {
            ws_ack(id, false, "invalid_data");
            return;
        }
        if (kind == ASSET_JOB_PUT_CHUNK &&
            job.offset + (long long)((b64_len / 4) * 3) > FOS_CLOUD_ASSET_CHUNKED_MAX_BYTES) {
            ws_ack(id, false, "too_large");
            return;
        }
        /* The contract's per-message ceiling for a whole-file put; bigger
         * files ride asset_put_chunk. Enforced here so the device and the
         * cloud agree on what one asset_put may carry (the WS frame cap
         * happens to be close, but it is not the contract). */
        if (kind == ASSET_JOB_PUT && (long long)((b64_len / 4) * 3) > (long long)FOS_CONTRACT_ASSET_PUT_MAX_BYTES + 3) {
            ws_ack(id, false, "too_large");
            return;
        }
        size_t raw_cap = (b64_len / 4) * 3 + 4;
        uint8_t *raw = fos_big_malloc(raw_cap);
        if (!raw) {
            ws_ack(id, false, "no_memory");
            return;
        }
        size_t raw_len = 0;
        if (mbedtls_base64_decode(raw, raw_cap, &raw_len,
                                  (const unsigned char *)b64, b64_len) != 0 ||
            raw_len == 0) {
            free(raw);
            ws_ack(id, false, "invalid_data");
            return;
        }
        job.data = raw;
        job.data_len = raw_len;
    }
    if (!s_asset_jobs) {
        s_asset_jobs = asset_jobs_create();
    }
    if (!s_asset_jobs || xQueueSend(s_asset_jobs, &job, 0) != pdTRUE) {
        free(job.data);
        ws_ack(id, false, "busy");
        return;
    }
    /* The cloud task runs it now rather than at its next 1 s tick: an upload
     * has one chunk in flight at a time, so the tick (half a second on
     * average) was added to every chunk, 35 of them for a phone photo. */
    if (s_task) xTaskNotifyGive(s_task);
    if (ack_now) ws_ack(id, true, NULL);
}

/* An asset command in the storage its `storage` names (the assets folder
 * without one): checked and validated in it here, run in it by the cloud
 * task (ws_process_asset_jobs). A storage this frame lacks is refused. */
static void ws_handle_asset_verb(asset_job_kind_t kind, const cJSON *root, const cJSON *id)
{
    const cJSON *storage = cJSON_GetObjectItem(root, "storage");
    const char *name = cJSON_IsString(storage) ? storage->valuestring : NULL;
    if (kind == ASSET_JOB_IMAGE) name = NULL; /* image_get: the panel's picture */
    if (!fos_assets_use_storage(name)) {
        fos_assets_use_storage(NULL);
        ws_ack(id, false, "storage_unavailable");
        return;
    }
    ws_handle_asset_verb_in(kind, root, id, strcmp(fos_assets_storage(), "internal") == 0);
    fos_assets_use_storage(NULL);
}

/* set_scenes: same storage the USB `usb_api upload-scenes` command uses —
 * fos_scenes_set_json persists the interpreted-scene JSON and the render task
 * hot-loads it (compiled payloads are refused by the interpreted runtime
 * loader).
 *
 * Heap discipline: a max-size push already costs the reassembly buffer plus
 * the cJSON tree, so only the `scenes` array is reprinted here and handed
 * straight to the storage layer. Going through
 * fos_http_store_uploaded_scenes_payload() would reprint the whole envelope,
 * then parse and print it a second time inside that function — four to five
 * copies live at once of a message that may be 512 KiB.
 *
 * scenes_patch (`patch`): the same set the full push would have sent, as the
 * difference from the one this frame holds. `base_checksum` names that set; a
 * frame holding anything else refuses and the provider sends the whole list.
 * Acked and scene_acked exactly as set_scenes is, so `checksum` is the whole
 * set's. */
/* Send a pushed set's `scene_id` / `state` on as the switch the
 * set_current_scene verb makes: the state rides to the runtime, which holds it
 * until that scene opens (single_scene_host.nim), so it is in place at the
 * scene's first render even while the scene's file is still being written. */
static void select_pushed_scene(const char *scene_id, const cJSON *state, fos_event_origin_t origin)
{
    if (!cJSON_IsObject(state)) {
        fos_scenes_select(scene_id);
        return;
    }
    cJSON *payload = cJSON_CreateObject();
    char *printed = NULL;
    if (payload != NULL && cJSON_AddStringToObject(payload, "sceneId", scene_id) != NULL &&
        cJSON_AddItemReferenceToObject(payload, "state", (cJSON *)state)) {
        printed = cJSON_PrintUnformatted(payload);
    }
    cJSON_Delete(payload);
    if (printed == NULL ||
        fos_events_dispatch_from_plane(origin, FOS_EVENT_SET_CURRENT_SCENE, printed) != FOS_EVENT_DONE) {
        fos_scenes_select(scene_id); /* the switch, at least */
    }
    cJSON_free(printed);
}

static void ws_handle_set_scenes(const cJSON *root, const cJSON *id, bool patch, fos_event_origin_t origin)
{
    const cJSON *checksum = cJSON_GetObjectItem(root, "checksum");
    uint32_t generation = fos_scenes_apply_generation();
    /* Optional scene_id names which pushed scene to activate ("Push & activate",
     * "Install and show", the workspace's "preview on frame"): somebody waits
     * to see it, so a patch that carries one is written unpaced. */
    const cJSON *scene_id = cJSON_GetObjectItem(root, "scene_id");
    bool select = cJSON_IsString(scene_id) && scene_id->valuestring[0];
    esp_err_t err;
    /* `keep`: the puts are added to whatever this frame holds and nothing
     * else changes (no `order`, no base): what a provider sends for a scene
     * it adds without knowing the frame's set, such as the AI's preview on a
     * frame whose scenes came from elsewhere. Sent whole, that push was the
     * provider's list (nothing) plus the preview, and every other scene went. */
    bool keep = patch && cJSON_IsTrue(cJSON_GetObjectItem(root, "keep"));
    if (keep) {
        const cJSON *put = cJSON_GetObjectItem(root, "put");
        if (!cJSON_IsString(checksum) || !cJSON_IsArray(put) || cJSON_GetArraySize(put) == 0) {
            ws_ack(id, false, "invalid_patch");
            return;
        }
        err = fos_scenes_apply_patch(put, NULL, FOS_SCENES_SOURCE_CLOUD, NULL, select);
        if (err != ESP_OK) {
            ws_ack(id, false, err == ESP_ERR_NO_MEM ? "no_room" : "patch_refused");
            return;
        }
    } else if (patch) {
        const cJSON *base = cJSON_GetObjectItem(root, "base_checksum");
        bool from_cloud = fos_scenes_from_cloud();
        const char *refused = NULL;
        if (!cJSON_IsString(checksum) || !cJSON_IsString(base)) {
            refused = "invalid_patch";
        } else if (from_cloud && strcmp(checksum->valuestring, s_applied_scenes_checksum) == 0) {
            /* A redelivered patch this frame already applied, or a push of the
             * set it holds that names a scene to show (the install already
             * landed, then "Push & activate"). Its scene_ack went out then, or
             * the hello carried the checksum; the switch is still asked for. */
            ws_ack(id, true, NULL);
            if (select) {
                select_pushed_scene(scene_id->valuestring, cJSON_GetObjectItem(root, "state"), origin);
                fos_client_render_now();
                /* Live already: said at once, so the push's progress moves on
                 * to the render instead of waiting for an apply that has
                 * nothing to do. */
                ws_send_scene_ack(checksum->valuestring);
            }
            return;
        } else if (!from_cloud || strcmp(base->valuestring, s_applied_scenes_checksum) != 0) {
            refused = "base_mismatch";
        } else {
            err = fos_scenes_apply_patch(cJSON_GetObjectItem(root, "put"), cJSON_GetObjectItem(root, "order"),
                                         FOS_SCENES_SOURCE_CLOUD, NULL, select);
            if (err != ESP_OK) refused = err == ESP_ERR_NO_MEM ? "no_room" : "patch_refused";
        }
        if (refused != NULL) {
            ws_ack(id, false, refused);
            return;
        }
    } else {
        const cJSON *scenes = cJSON_GetObjectItem(root, "scenes");
        if (!cJSON_IsArray(scenes)) {
            ws_ack(id, false, "not_interpreted");
            return;
        }
        char *payload = cJSON_PrintUnformatted((cJSON *)scenes);
        if (!payload) {
            ws_ack(id, false, "no_memory");
            return;
        }
        /* Declared CLOUD so the store remembers who installed these scenes:
         * apply_network_policy() keeps the RFC1918 deny alive on that flag
         * even after a demotion drops FOS_CLOUD_ENROLLED. */
        /* A set that names a scene to show is written unpaced, as a patch
         * that does is: somebody waits to see it. */
        err = select ? fos_scenes_set_json_urgent(payload, strlen(payload), FOS_SCENES_SOURCE_CLOUD)
                     : fos_scenes_set_json_from(payload, strlen(payload), FOS_SCENES_SOURCE_CLOUD);
        cJSON_free(payload);
        if (err != ESP_OK) {
            const char *detail = fos_scenes_last_error();
            ws_ack(id, false, (detail && detail[0]) ? detail : "scene_store_failed");
            return;
        }
    }
    /* The switch is queued now and applied by the render task AFTER the
     * payload loads — fos_client.c applies pending scenes before pending
     * selection, so the id exists by then. Unknown ids are dropped there. Its
     * `state` goes with it (select_pushed_scene). A patch renders only then: a
     * scene that is not on the panel costs no refresh, and one that is renders
     * when the render task picks it up. */
    if (select) select_pushed_scene(scene_id->valuestring, cJSON_GetObjectItem(root, "state"), origin);
    if (select || !patch) fos_client_render_now();
    ws_ack(id, true, NULL);

    /* scene_ack waits for the render task; see ws_poll_scene_ack(). */
    s_scene_ack_checksum[0] = '\0';
    if (cJSON_IsString(checksum)) {
        strlcpy(s_scene_ack_checksum, checksum->valuestring, sizeof(s_scene_ack_checksum));
    }
    s_scene_ack_generation = generation;
    s_scene_ack_deadline_us =
        esp_timer_get_time() + (int64_t)FOS_CLOUD_SCENE_ACK_TIMEOUT_MS * 1000;
    s_scene_ack_pending = true;
}

/* Skip one JSON value starting at *i (which points at its first byte).
 * Purely structural: it never allocates and never reads past `len`. */
static void raw_skip_value(const char *data, size_t len, size_t *i)
{
    if (*i >= len) return;
    char c = data[*i];
    if (c == '"') {
        (*i)++;
        while (*i < len && data[*i] != '"') {
            if (data[*i] == '\\' && *i + 1 < len) (*i)++;
            (*i)++;
        }
        if (*i < len) (*i)++;
        return;
    }
    if (c == '{' || c == '[') {
        int depth = 0;
        bool in_string = false;
        while (*i < len) {
            char k = data[*i];
            if (in_string) {
                if (k == '\\' && *i + 1 < len) (*i)++;
                else if (k == '"') in_string = false;
            } else if (k == '"') {
                in_string = true;
            } else if (k == '{' || k == '[') {
                depth++;
            } else if (k == '}' || k == ']') {
                depth--;
                if (depth == 0) { (*i)++; return; }
            }
            (*i)++;
        }
        return;
    }
    while (*i < len && data[*i] != ',' && data[*i] != '}' && data[*i] != ']') (*i)++;
}

/* Pull the top-level `id` out of a message without building a cJSON tree, so
 * a payload too large or too malformed for cJSON_ParseWithLength() can still
 * be acked as a failure instead of leaving a durable provider command hanging
 * until its timeout. Only depth-1 keys are considered, so an `id` nested
 * inside scene JSON cannot be mistaken for the message id. */
static bool ws_raw_message_id(const char *data, size_t len, char *out, size_t out_len,
                              bool *is_number)
{
    size_t i = 0;
    out[0] = '\0';
    *is_number = false;
    while (i < len && (unsigned char)data[i] <= ' ') i++;
    if (i >= len || data[i] != '{') return false;
    i++;

    while (i < len) {
        while (i < len && ((unsigned char)data[i] <= ' ' || data[i] == ',')) i++;
        if (i >= len || data[i] == '}') return false;
        if (data[i] != '"') return false; /* not an object key: give up */
        size_t key_start = ++i;
        while (i < len && data[i] != '"') {
            if (data[i] == '\\' && i + 1 < len) i++;
            i++;
        }
        if (i >= len) return false;
        size_t key_len = i - key_start;
        i++; /* closing quote */
        while (i < len && (unsigned char)data[i] <= ' ') i++;
        if (i >= len || data[i] != ':') return false;
        i++;
        while (i < len && (unsigned char)data[i] <= ' ') i++;
        if (i >= len) return false;

        if (key_len == 2 && strncmp(data + key_start, "id", 2) == 0) {
            size_t value_start = i;
            raw_skip_value(data, len, &i);
            size_t value_len = i - value_start;
            /* A string id must be quoted at both ends: an unterminated one
             * means the message was truncated, and half an id is not an id. */
            if (value_len >= 2 && data[value_start] == '"' &&
                data[value_start + value_len - 1] == '"') {
                value_start++;
                value_len -= 2; /* ids carry no escapes; reject any that do */
                if (value_len == 0 || value_len >= out_len) return false;
                memcpy(out, data + value_start, value_len);
                out[value_len] = '\0';
                return strchr(out, '\\') == NULL;
            }
            while (value_len > 0 && (unsigned char)data[value_start + value_len - 1] <= ' ') {
                value_len--; /* the number scan stops on the delimiter, not the space */
            }
            if (value_len == 0 || value_len >= out_len) return false;
            for (size_t k = 0; k < value_len; k++) {
                char v = data[value_start + k];
                if (!((v >= '0' && v <= '9') || v == '-' || v == '+' || v == '.' ||
                      v == 'e' || v == 'E')) {
                    return false;
                }
            }
            memcpy(out, data + value_start, value_len);
            out[value_len] = '\0';
            *is_number = true;
            return true;
        }
        raw_skip_value(data, len, &i);
    }
    return false;
}

/* set_settings: the declarative allowlist (docs/cloud-frames.md). The ESP32
 * profile persists the subset that maps onto fos_config:
 * `name` (the DHCP hostname — the provider-side display name stays
 * authoritative on the provider), `rotate` (the renderer sizes its canvas
 * once at init, so this one costs a reboot), `scaling_mode` (a per-decode
 * fallback fit, applied live on the next render pass), `render_scale` (what
 * JSX from .tsx/.jsx apps is laid out for, live the same way),
 * `frame_settings_on_screen` (the frame page of the settings on the screen,
 * read when the panel draws), `colors` (the
 * automatic fit switch and the frame-wide correction, applied live the same
 * way) and `palette` (the colour list the packer dithers to, live the same
 * way; the names ride along in the cloud only). The power keys —
 * `deep_sleep`, `deep_sleep_on_battery`, `wake_check_seconds` (all picked up
 * by the render loop's next pass) and `battery_pin` / `battery_divider` /
 * `battery_enable_pin` (deferred reboot: the ADC is set up once at boot) —
 * and `buzzer_pin` / `buzzer_tone_hz` (live, the next button tone uses them)
 * and `led_pin` / `led_type` (live, the next note lights it) round out the
 * profile.
 * Any other key refuses the WHOLE verb with setting_not_allowed, mirroring
 * the Nim runtime, so the provider never half-applies a settings push. */
/* The contract's pin ranges (-1..48) are chip-agnostic; whether a pin is an
 * SPI flash / PSRAM pad or already a driver's is the chip's say
 * (fos_config_gpio_pin_reserved). Checked before anything is applied so the
 * verb stays atomic. Returns the offending pin, or -1 when all are fine. */
static int set_settings_reserved_pin(const cJSON *settings, const char **key, const char **why)
{
    static const char *const pin_keys[] = {"battery_pin", "battery_enable_pin", "buzzer_pin",
                                           "mic_clk_pin", "mic_data_pin", "mic_pwr_pin", "led_pin"};
    /* What each key holds now is its own driver's claim, not a conflict. */
    const fos_config_t *config = fos_config();
    const int held[] = {config->battery_pin,   config->battery_enable_pin, config->buzzer_pin, config->mic_pins.clk,
                        config->mic_pins.data, config->mic_pins.pwr,       config->led_pin};
    for (size_t i = 0; i < sizeof(pin_keys) / sizeof(pin_keys[0]); i++) {
        const cJSON *value = cJSON_GetObjectItem(settings, pin_keys[i]);
        if (!cJSON_IsNumber(value)) continue;
        int pin = (int)value->valuedouble;
        if (pin < 0 || pin == held[i]) continue; /* -1: none */
        const char *reason = fos_config_gpio_pin_reserved(pin);
        if (reason != NULL) {
            *key = pin_keys[i];
            *why = reason;
            return pin;
        }
    }
    const cJSON *buttons = cJSON_GetObjectItem(settings, "gpio_buttons");
    const cJSON *button = NULL;
    cJSON_ArrayForEach(button, buttons) {
        const cJSON *pin = cJSON_IsObject(button) ? cJSON_GetObjectItem(button, "pin") : NULL;
        if (!cJSON_IsNumber(pin)) continue;
        const char *reason = fos_config_gpio_pin_reserved((int)pin->valuedouble);
        if (reason != NULL) {
            *key = "gpio_buttons";
            *why = reason;
            return (int)pin->valuedouble;
        }
    }
    return -1;
}

static void ws_handle_set_settings(const cJSON *root, const cJSON *id)
{
    const cJSON *settings = cJSON_GetObjectItem(root, "settings");
    if (!cJSON_IsObject(settings)) {
        ws_ack(id, false, "invalid_settings");
        return;
    }
    /* Which keys, which values: the contract (fos_cloud_contract.c, generated
     * from docs/cloud-frames-contract.json — the same document the cloud and
     * the Linux runtime validate against). One unknown key or bad value
     * refuses the whole verb, so nothing is ever half-applied. What follows
     * is application only: normalization, buffer fits, NVS. */
    const char *contract_error = fos_cloud_contract_check_settings(settings);
    if (contract_error != NULL) {
        ws_ack(id, false, contract_error);
        return;
    }
    bool auto_rotate_restart = false;
    {
        const char *pin_key = NULL;
        const char *pin_why = NULL;
        int bad_pin = set_settings_reserved_pin(settings, &pin_key, &pin_why);
        if (bad_pin >= 0) {
            ESP_LOGW(TAG, "ws: set_settings refused: %s GPIO %d is %s", pin_key, bad_pin, pin_why);
            char line[200];
            snprintf(line, sizeof(line),
                     "{\"event\":\"settings:cloud\",\"source\":\"esp32\","
                     "\"status\":\"rejected\",\"key\":\"%s\",\"pin\":%d,\"reason\":\"%s\"}",
                     pin_key, bad_pin, pin_why);
            frameos_nim_log_hook(line);
            ws_ack(id, false, "invalid_settings");
            return;
        }
    }
    fos_config_t *config = fos_config();
    /* Snapshot to diff against once persisted: the `settings:cloud` line
     * below is the device-side confirmation of what the push changed. One
     * lazily allocated copy, reused (this handler runs on the WS task only):
     * not the stack — the config carries token buffers — and not a per-call
     * malloc that every validation `return` above would have to free. NULL
     * just loses the detail. */
    static fos_config_t *before = NULL;
    if (!before) before = fos_big_malloc(sizeof(*before));
    if (before) memcpy(before, config, sizeof(*before));
    const cJSON *name = cJSON_GetObjectItem(settings, "name");
    if (name != NULL) {
        if (strlen(name->valuestring) >= sizeof(config->hostname)) {
            ws_ack(id, false, "invalid_settings"); /* the contract's 256 > this buffer */
            return;
        }
        strlcpy(config->hostname, name->valuestring, sizeof(config->hostname));
    }
    /* Validate rotate before touching config, so an invalid one leaves the
     * whole verb unapplied (the interval/name writes above are still in RAM
     * — nothing is persisted until fos_config_save() below). */
    bool rotate_changed = false;
    const cJSON *rotate = cJSON_GetObjectItem(settings, "rotate");
    if (rotate != NULL) {
        uint16_t normalized = 0;
        if (!fos_config_normalize_rotate(rotate->valuedouble, &normalized)) {
            ws_ack(id, false, "invalid_settings");
            return;
        }
        rotate_changed = config->rotate != normalized;
        config->rotate = normalized;
    }
    const cJSON *scaling = cJSON_GetObjectItem(settings, "scaling_mode");
    if (scaling != NULL) {
        char normalized[16];
        if (!fos_config_normalize_scaling_mode(scaling->valuestring, normalized,
                                               sizeof(normalized))) {
            ws_ack(id, false, "invalid_settings");
            return;
        }
        /* No reboot: a per-decode fallback, pushed into the Nim runtime by
         * fos_client on the next pass. */
        strlcpy(config->scaling_mode, normalized, sizeof(config->scaling_mode));
    }
    const cJSON *render_scale = cJSON_GetObjectItem(settings, "render_scale");
    if (render_scale != NULL) {
        /* The contract checked it is a number in 0..4 (0 = automatic); this
         * rounds it onto the thousandths NVS keeps. No reboot: apps read the
         * scale per render, and fos_client pushes it on the next pass. */
        uint16_t milli = 0;
        if (!fos_config_normalize_render_scale(render_scale->valuedouble, &milli)) {
            ws_ack(id, false, "invalid_settings");
            return;
        }
        config->render_scale_milli = milli;
    }
    /* The frame page behind the gear of the settings on the screen
     * (docs/scene-settings.md "The frame page"): read when the panel draws,
     * live. The console's settings_unlock wins over false, and no plane
     * sets that one. */
    const cJSON *on_screen = cJSON_GetObjectItem(settings, "frame_settings_on_screen");
    if (on_screen != NULL) {
        config->frame_settings_on_screen = cJSON_IsTrue(on_screen);
    }
    const cJSON *colors = cJSON_GetObjectItem(settings, "colors");
    if (colors != NULL) {
        /* The contract already validated the shape; what is left is the slot.
         * Kept as compact JSON, pushed into the Nim runtime by fos_client on
         * the next pass — no reboot. */
        char *printed = cJSON_GetArraySize(colors) > 0 ? cJSON_PrintUnformatted(colors) : NULL;
        const char *next = printed != NULL ? printed : "";
        if (strlen(next) >= sizeof(config->colors)) {
            free(printed);
            ws_ack(id, false, "invalid_settings");
            return;
        }
        strlcpy(config->colors, next, sizeof(config->colors));
        free(printed);
    }
    const cJSON *palette = cJSON_GetObjectItem(settings, "palette");
    if (palette != NULL) {
        /* Colour list only, compact; pushed into the Nim runtime by
         * fos_client on the next pass like `colors` — no reboot. */
        char next[FOS_PALETTE_LEN];
        if (!fos_settings_palette_text(palette, next, sizeof(next))) {
            ws_ack(id, false, "invalid_settings");
            return;
        }
        strlcpy(config->palette, next, sizeof(config->palette));
    }
    const cJSON *event_map = cJSON_GetObjectItem(settings, "event_map");
    if (event_map != NULL) {
        /* The frame's button bindings (docs/events.md "Event map"): the
         * contract validated the rules; what is left is the slot. Compact
         * JSON, pushed into the Nim runtime by fos_client on the next pass
         * like `colors` — no reboot; an empty list clears the bindings. */
        char *printed = cJSON_GetArraySize(event_map) > 0 ? cJSON_PrintUnformatted(event_map) : NULL;
        const char *next = printed != NULL ? printed : "";
        if (strlen(next) >= sizeof(config->event_map)) {
            free(printed);
            ws_ack(id, false, "invalid_settings");
            return;
        }
        strlcpy(config->event_map, next, sizeof(config->event_map));
        free(printed);
    }
    const cJSON *timezone = cJSON_GetObjectItem(settings, "timezone");
    const cJSON *timezone_data = cJSON_GetObjectItem(settings, "timezone_data");
    if (timezone != NULL) {
        if (strlen(timezone->valuestring) >= sizeof(config->time_zone)) {
            ws_ack(id, false, "invalid_settings"); /* the contract's 64 > this buffer */
            return;
        }
        /* No reboot: TZ is read on every localtime() call. The provider
         * sends the zone's tzdata slice with the name; a name alone is
         * resolved from tz.frameos.net by fos_tz_resolve_pending. */
        if (strcmp(config->time_zone, timezone->valuestring) != 0) {
            strlcpy(config->time_zone, timezone->valuestring, sizeof(config->time_zone));
            fos_tz_clear();
        }
        char *slice = cJSON_IsObject(timezone_data) ? cJSON_PrintUnformatted(timezone_data) : NULL;
        fos_tz_install(slice);
        free(slice);
    }
    const cJSON *deep_sleep = cJSON_GetObjectItem(settings, "deep_sleep");
    if (deep_sleep != NULL) {
        config->deep_sleep = cJSON_IsTrue(deep_sleep);
    }
    const cJSON *sleep_on_battery = cJSON_GetObjectItem(settings, "deep_sleep_on_battery");
    if (sleep_on_battery != NULL) {
        config->deep_sleep_on_battery = cJSON_IsTrue(sleep_on_battery);
    }
    const cJSON *awake_input = cJSON_GetObjectItem(settings, "awake_after_input_seconds");
    if (awake_input != NULL) config->awake_after_input_sec = (uint32_t)awake_input->valuedouble;
    /* The glass's brightness and its idle dim (fos_client.c applies them
     * within a second); the contract checked the ranges. */
    const cJSON *bright = cJSON_GetObjectItem(settings, "brightness");
    if (bright != NULL) config->brightness = (uint8_t)bright->valueint;
    const cJSON *dim_bright = cJSON_GetObjectItem(settings, "dim_brightness");
    if (dim_bright != NULL) config->dim_brightness = (uint8_t)dim_bright->valueint;
    const cJSON *dim_after = cJSON_GetObjectItem(settings, "dim_after_seconds");
    if (dim_after != NULL) config->dim_after_sec = (uint32_t)dim_after->valuedouble;
    const cJSON *wake_check = cJSON_GetObjectItem(settings, "wake_check_seconds");
    if (wake_check != NULL) {
        uint32_t seconds = (uint32_t)wake_check->valuedouble;
        /* Sub-minute check-ins would drain a battery for nothing; 0 stays 0
         * (only wake to render). Same floor as the backend settings poll. */
        if (seconds > 0 && seconds < 60) seconds = 60;
        config->wake_check_sec = seconds;
    }
    /* Battery sensing: the ADC is set up once at boot (main.c), so a changed
     * pin or divider takes a deferred reboot, exactly like rotate. */
    bool battery_changed = false;
    const cJSON *battery_pin = cJSON_GetObjectItem(settings, "battery_pin");
    if (battery_pin != NULL) {
        int8_t pin = (int8_t)battery_pin->valuedouble;
        battery_changed = battery_changed || config->battery_pin != pin;
        config->battery_pin = pin;
    }
    const cJSON *battery_divider = cJSON_GetObjectItem(settings, "battery_divider");
    if (battery_divider != NULL) {
        float divider = (float)battery_divider->valuedouble;
        battery_changed = battery_changed || config->battery_divider != divider;
        config->battery_divider = divider;
    }
    /* The GPIO that switches the divider on around each read (Seeed
     * reTerminal E10xx: 21); -1 = always-on divider. Same NVS key the
     * console's `set battery_enable_pin` and the backend settings poll's
     * batteryEnablePin write. */
    const cJSON *battery_enable_pin = cJSON_GetObjectItem(settings, "battery_enable_pin");
    if (battery_enable_pin != NULL) {
        int8_t pin = (int8_t)battery_enable_pin->valuedouble;
        battery_changed = battery_changed || config->battery_enable_pin != pin;
        config->battery_enable_pin = pin;
    }
    /* The buzzer a button press sounds (-1 = silent) and its pitch. Live:
     * fos_buzzer.c reads both on every tone. */
    const cJSON *buzzer_pin = cJSON_GetObjectItem(settings, "buzzer_pin");
    if (buzzer_pin != NULL) {
        config->buzzer_pin = (int8_t)buzzer_pin->valuedouble;
    }
    const cJSON *buzzer_tone_hz = cJSON_GetObjectItem(settings, "buzzer_tone_hz");
    if (buzzer_tone_hz != NULL) {
        config->buzzer_tone_hz = (uint16_t)buzzer_tone_hz->valuedouble;
    }
    /* The status LED (-1 = none) and how it is lit: live, the next note
     * reads both (fos_led.c). The contract pins `led_type` to its enum. */
    const cJSON *led_pin = cJSON_GetObjectItem(settings, "led_pin");
    if (led_pin != NULL) {
        config->led_pin = (int8_t)led_pin->valuedouble;
    }
    const cJSON *led_type = cJSON_GetObjectItem(settings, "led_type");
    if (cJSON_IsString(led_type)) {
        uint8_t type = config->led_type;
        if (fos_config_parse_led_type(led_type->valuestring, &type)) config->led_type = type;
    }
    /* Voice chat (docs/voice-chat.md): whether the voice key's hold opens
     * the microphone. Live: the hold asks on every press. */
    const cJSON *touch_beep = cJSON_GetObjectItem(settings, "touch_beep");
    if (touch_beep != NULL) {
        config->touch_beep = cJSON_IsTrue(touch_beep);
    }
    /* Auto-rotate (docs/accelerometer.md): live (fos_rotation.c). */
    const cJSON *auto_rotate = cJSON_GetObjectItem(settings, "auto_rotate");
    if (auto_rotate != NULL) {
        /* A canvas that is the panel buffer turns only at a boot (main.c). */
        if (cJSON_IsTrue(auto_rotate) && !config->auto_rotate && fos_rotation_canvas_bound()) auto_rotate_restart = true;
        config->auto_rotate = cJSON_IsTrue(auto_rotate);
    }
    /* Tap and click sounds ("silent", "normal"; a newer mode is normal here).
     * Live: fos_buzzer.c reads it at every click. */
    const cJSON *click_sounds = cJSON_GetObjectItem(settings, "click_sounds");
    if (cJSON_IsString(click_sounds)) {
        config->click_sounds = fos_config_click_sounds_or_normal(click_sounds->valuestring);
    }
    const cJSON *voice_chat = cJSON_GetObjectItem(settings, "voice_chat");
    if (voice_chat != NULL) {
        config->voice_chat = cJSON_IsTrue(voice_chat);
    }
    /* The PDM microphone's pins (-1 = none): read at every voice session's
     * start (fos_voice.c), so live. */
    const cJSON *mic_clk_pin = cJSON_GetObjectItem(settings, "mic_clk_pin");
    if (mic_clk_pin != NULL) {
        config->mic_pins.clk = (int8_t)mic_clk_pin->valuedouble;
    }
    const cJSON *mic_data_pin = cJSON_GetObjectItem(settings, "mic_data_pin");
    if (mic_data_pin != NULL) {
        config->mic_pins.data = (int8_t)mic_data_pin->valuedouble;
    }
    const cJSON *mic_pwr_pin = cJSON_GetObjectItem(settings, "mic_pwr_pin");
    if (mic_pwr_pin != NULL) {
        config->mic_pins.pwr = (int8_t)mic_pwr_pin->valuedouble;
    }
    /* Debug logging: the render loop pushes config->debug_logging into the
     * Nim runtime every pass (fos_client.c), so this applies live. */
    const cJSON *debug = cJSON_GetObjectItem(settings, "debug");
    if (debug != NULL) {
        config->debug_logging = cJSON_IsTrue(debug);
    }
    /* Where the scenes run (docs/server-rendering.md): `remote` hands them to
     * the cloud, which answers this frame's render pulls. Live: the next
     * pass pulls, or renders, the other way. A board without a runtime
     * stays remote whatever it is told. */
    const cJSON *render_mode = cJSON_GetObjectItem(settings, "render_mode");
    bool render_mode_said = cJSON_IsString(render_mode);
    if (render_mode_said) {
        config->render_mode = strcmp(render_mode->valuestring, "remote") == 0 || !fos_client_local_render_capable()
                                  ? FOS_RENDER_REMOTE
                                  : FOS_RENDER_LOCAL;
    }
    /* Per-request HTTP body ceiling: handed to frameos_nim_init once at boot
     * (main.c), so a change takes the same deferred reboot as rotate. Same
     * floor as the local admin API; the ceiling is the Pi runtime's default
     * (a provider can lower a device's bound, never raise it past that). */
    bool restart_for_init = auto_rotate_restart;
    /* The chip's clock is set once at boot (main.c). */
    const cJSON *cpu_mode = cJSON_GetObjectItem(settings, "cpu_mode");
    if (cJSON_IsString(cpu_mode)) {
        uint8_t mode = config->cpu_mode;
        if (fos_config_parse_cpu_mode(cpu_mode->valuestring, &mode)) {
            restart_for_init = restart_for_init || config->cpu_mode != mode;
            config->cpu_mode = mode;
        }
    }
    /* The experimental e-paper waveform: the panel driver takes it at the
     * display's init (docs/epaper-waveforms.md). */
    const cJSON *epaper_waveform = cJSON_GetObjectItem(settings, "epaper_waveform");
    if (cJSON_IsString(epaper_waveform)) {
        uint8_t code = config->epaper_waveform;
        if (fos_config_parse_epaper_waveform(epaper_waveform->valuestring, &code)) {
            restart_for_init = restart_for_init || config->epaper_waveform != code;
            config->epaper_waveform = code;
        }
    }
    const cJSON *max_http = cJSON_GetObjectItem(settings, "max_http_response_bytes");
    if (max_http != NULL) {
        uint32_t bytes = (uint32_t)max_http->valuedouble;
        restart_for_init = restart_for_init || config->max_http_response_bytes != bytes;
        config->max_http_response_bytes = bytes;
    }
    /* GPIO buttons: [{pin, label}], the whole list replaced — the same
     * shape the Pi runtime takes, parsed through the console's spec parser
     * so the limits (FOS_GPIO_BUTTONS_MAX, label length, pin range) live in
     * one place. fos_buttons_init runs once at boot, hence the reboot. */
    const cJSON *buttons = cJSON_GetObjectItem(settings, "gpio_buttons");
    if (buttons != NULL) {
        char spec[FOS_GPIO_BUTTONS_SPEC_LEN] = "";
        size_t used = 0;
        const cJSON *button = NULL;
        cJSON_ArrayForEach(button, buttons) {
            const cJSON *pin = cJSON_IsObject(button) ? cJSON_GetObjectItem(button, "pin") : NULL;
            const cJSON *label = cJSON_IsObject(button) ? cJSON_GetObjectItem(button, "label") : NULL;
            if (strlen(label->valuestring) >= FOS_GPIO_BUTTON_LABEL_LEN) {
                ws_ack(id, false, "invalid_settings"); /* the contract's 32 == this buffer */
                return;
            }
            int written = snprintf(spec + used, sizeof(spec) - used, "%s%d:%s",
                                   used ? "\n" : "", (int)pin->valuedouble, label->valuestring);
            if (written < 0 || (size_t)written >= sizeof(spec) - used) {
                ws_ack(id, false, "invalid_settings");
                return;
            }
            used += (size_t)written;
        }
        char before[FOS_GPIO_BUTTONS_SPEC_LEN];
        fos_config_format_gpio_buttons(config, before, sizeof(before));
        if (fos_config_parse_gpio_buttons(spec, config) != ESP_OK) {
            ws_ack(id, false, "invalid_settings");
            return;
        }
        char after[FOS_GPIO_BUTTONS_SPEC_LEN];
        fos_config_format_gpio_buttons(config, after, sizeof(after));
        restart_for_init = restart_for_init || strcmp(before, after) != 0;
    }
    if (fos_config_save() != ESP_OK) {
        ws_ack(id, false, "persist_failed");
        return;
    }
    {
        char changes[320] = "";
        fos_settings_describe_changes(before, config, changes, sizeof(changes));
        char line[400];
        snprintf(line, sizeof(line),
                 "{\"event\":\"settings:cloud\",\"source\":\"esp32\","
                 "\"status\":\"applied\",\"changed\":\"%s\"}",
                 changes);
        frameos_nim_log_hook(line);
    }
    ws_ack(id, true, NULL);
    /* Said again or changed, a refusal the cloud gave before is forgotten:
     * it is the one that just answered for this frame. */
    if (render_mode_said) fos_client_render_mode_changed();
    if (restart_for_init && !battery_changed && !rotate_changed) {
        ESP_LOGW(TAG, "ws: boot-time setting changed (http ceiling %lu, %u buttons, cpu %s); restarting",
                 (unsigned long)config->max_http_response_bytes, (unsigned)config->gpio_button_count,
                 fos_config_cpu_mode_name(config->cpu_mode));
        ws_schedule_reboot();
    }
    if (battery_changed && !rotate_changed) {
        ESP_LOGW(TAG, "ws: battery sensing changed (pin %d, divider %.2f, enable pin %d); "
                 "restarting to re-init the ADC",
                 (int)config->battery_pin, (double)config->battery_divider,
                 (int)config->battery_enable_pin);
        ws_schedule_reboot();
    }
    if (rotate_changed) {
        /* The Nim runtime sizes the scene canvas at init (main.c passes
         * config->rotate into frameos_nim_init), and the panel packers read
         * the config directly — a restart is what makes a new rotation take
         * effect, exactly as on the backend settings poll. Ack first: the
         * reboot task's delay is what lets it flush over the socket. */
        ESP_LOGW(TAG, "ws: rotation changed to %u; restarting to re-init the renderer",
                 (unsigned)config->rotate);
        ws_schedule_reboot();
    }
}

/* Ack a message we could not parse, so the provider's durable queue moves on. */
static void ws_ack_unparseable(const char *data, size_t len)
{
    char id[80];
    bool is_number = false;
    if (!ws_raw_message_id(data, len, id, sizeof(id), &is_number)) return;
    cJSON *id_item = is_number ? cJSON_CreateNumber(strtod(id, NULL))
                               : cJSON_CreateString(id);
    if (!id_item) return;
    ws_ack(id_item, false, "invalid_json");
    cJSON_Delete(id_item);
}

/* ------------------------------------------------- verbs that are events
 *
 * `render`, `set_current_scene`, `reboot` / `restart_runtime` and
 * `scene_event` are scene events said by the provider: each goes through
 * the one routing function the HTTP route, the schedule, the console and the
 * buttons use (fos_events_dispatch_from_plane: the same, except that a frame
 * rendered on the server does not relay what its plane said back to it), so
 * what the provider may say is the contract's answer
 * (docs/events-contract.json) and not a list kept here. The verbs keep their
 * own ack tokens. */

/* A verb with no payload of its own: render, reboot, restart_runtime. Acked
 * BEFORE the dispatch — a restart does not come back to send one, and the
 * delay in fos_events.c exists so this ack gets onto the wire — which is why
 * the allow-list is asked here first instead of reading the result. */
static void ws_handle_event_verb(const char *event, const cJSON *id, fos_event_origin_t origin)
{
    if (!fos_event_origin_may_emit(origin, event)) {
        ws_ack(id, false, "event_not_allowed");
        return;
    }
    ws_ack(id, true, NULL);
    fos_events_dispatch_from_plane(origin, event, NULL);
}

/* `set_current_scene {scene_id, state?}` → setCurrentScene {sceneId, state?},
 * the shape the local event carries (docs/cloud-frames.md). The switch is
 * queued without waiting for anything; `state` is handed to the runtime with a
 * bounded wait (fos_events.c), so this task never parks behind a render. */
static void ws_handle_set_current_scene(const cJSON *root, const cJSON *id, fos_event_origin_t origin)
{
    char scene_id[128] = "";
    if (!json_field_str(root, "scene_id", scene_id, sizeof(scene_id))) {
        ws_ack(id, false, "unknown_scene");
        return;
    }
    cJSON *payload = cJSON_CreateObject();
    char *printed = NULL;
    if (payload != NULL && cJSON_AddStringToObject(payload, "sceneId", scene_id) != NULL) {
        /* Optional public scene-state values. Referenced, not copied: `root`
         * outlives the print below. */
        cJSON *state = cJSON_GetObjectItem(root, "state");
        if (!cJSON_IsObject(state) || cJSON_AddItemReferenceToObject(payload, "state", state)) {
            printed = cJSON_PrintUnformatted(payload);
        }
    }
    cJSON_Delete(payload);
    if (printed == NULL) {
        ws_ack(id, false, "no_memory");
        return;
    }
    fos_event_result_t result = fos_events_dispatch_from_plane(origin, FOS_EVENT_SET_CURRENT_SCENE, printed);
    cJSON_free(printed);
    if (result == FOS_EVENT_DONE) {
        ws_ack(id, true, NULL);
    } else {
        ws_ack(id, false, result == FOS_EVENT_REFUSED ? "event_not_allowed" : "unknown_scene");
    }
}

/* `scene_event {name, payload?}`: an event for the scene the frame is showing,
 * said by the provider. The mirror of handleSceneEvent in
 * frameos/src/frameos/cloud/hub_client.nim, token for token: a contract event
 * that lists the `cloud` origin — never a device command, those have verbs of
 * their own — or a custom event, which the Nim dispatcher delivers only when
 * the scene declares it with `origins: ["cloud"]`.
 *
 * As on Linux the ack means "queued": scene code runs on the render task
 * alone, so the event waits there for the render task (fos_events_defer), a
 * render on a large panel included, and `busy` says that queue was full. What
 * came of it (no listener, an undeclared custom event) is in the frame log. */
static void ws_handle_scene_event(const cJSON *root, const cJSON *id, fos_event_origin_t origin)
{
    const cJSON *name_item = cJSON_GetObjectItem(root, "name");
    const char *name = cJSON_IsString(name_item) && name_item->valuestring ? name_item->valuestring : "";
    if (name[0] == '\0' || strlen(name) > FOS_CUSTOM_EVENT_MAX_NAME_LENGTH) {
        ws_ack(id, false, "invalid_event");
        return;
    }
    if (fos_event_is_device_command(name) ||
        (fos_event_spec(name)->event_class != FOS_EVENT_CLASS_CUSTOM &&
         !fos_event_origin_may_emit(origin, name))) {
        ws_ack(id, false, "event_not_allowed");
        return;
    }
    const cJSON *payload = cJSON_GetObjectItem(root, "payload");
    if (payload != NULL && !cJSON_IsObject(payload) && !cJSON_IsNull(payload)) {
        ws_ack(id, false, "invalid_payload");
        return;
    }
    char *printed = cJSON_IsObject(payload) ? cJSON_PrintUnformatted(payload) : NULL;
    if (cJSON_IsObject(payload) && printed == NULL) {
        ws_ack(id, false, "no_memory");
        return;
    }
    fos_event_result_t result = fos_events_dispatch_from_plane(origin, name, printed);
    if (printed != NULL) cJSON_free(printed);
    switch (result) {
        case FOS_EVENT_BUSY:
            ws_ack(id, false, "busy");
            break;
        case FOS_EVENT_REFUSED:
            ws_ack(id, false, "event_not_allowed");
            break;
        case FOS_EVENT_FAILED:
            /* A thin-client build has no scene to send an event to: the verb
             * is not served. Otherwise the dispatcher had the event and the
             * frame log says what came of it (no scene yet, a custom event the
             * scene never declared for the cloud) — the `ok` Linux gives for
             * an event it queued. */
            if (!frameos_nim_available()) {
                ws_ack(id, false, "unsupported_verb");
                break;
            }
            ws_ack(id, true, NULL);
            break;
        default:
            ws_ack(id, true, NULL);
            break;
    }
}

/* The verbs a backend command may carry (app/utils/frame_commands.py
 * QUEUEABLE_TYPES): the ones that answer on the spot. Asset streams and log
 * pulls reply over the socket in their own time, from their own task, which
 * the HTTP ack has no way to carry. */
static bool backend_verb_allowed(const char *type)
{
    static const char *const allowed[] = {
        "render", "reboot", "restart_runtime", "set_current_scene", "scene_event",
        "notify_update_available",
    };
    for (size_t i = 0; i < sizeof(allowed) / sizeof(allowed[0]); i++) {
        if (strcmp(type, allowed[i]) == 0) return true;
    }
    return false;
}

/* ----------------------------------------------- local network access verbs
 *
 * docs/lan-access.md. Turning local network access on from the cloud takes
 * the code the frame draws on its panel (fos_lan_access.h, drawn by
 * fos_client.c for the panel only), so a provider account cannot open its
 * owner's LAN without someone standing in front of the frame. Turning it off
 * takes nothing. The code is never in an ack or a log line. Cloud verbs only:
 * the backend's command queue does not carry them (backend_verb_allowed). */

/* `{"event":"lan_access:<event>","source":"esp32"[,"reason":"<reason>"]}` */
static void lan_access_log(const char *event, const char *reason)
{
    char line[96];
    snprintf(line, sizeof(line), "{\"event\":\"lan_access:%s\",\"source\":\"esp32\"%s%s%s}", event,
             reason ? ",\"reason\":\"" : "", reason ? reason : "", reason ? "\"" : "");
    frameos_nim_log_hook(line);
}

/* `lan_access_challenge {}`: show a code. Acked at once; the render task
 * repaints within a second (the wake below), and a pending code holds a
 * battery frame's deep sleep until it is answered or expires. With the
 * wrong-code budget spent, `rate_limited` and the pending code stays. */
static void ws_handle_lan_access_challenge(const cJSON *id)
{
    const char *refused = NULL;
    if (!fos_display_present()) {
        refused = "no_panel"; /* headless: nowhere to show it */
    } else if (fos_lan_access_start(fos_lan_access_now(), esp_random, FOS_LAN_ACCESS_SCOPE_LAN) == 0) {
        refused = "rate_limited";
    }
    lan_access_log(refused ? "refused" : "challenge", refused);
    ws_ack(id, refused == NULL, refused);
    if (!refused) fos_client_wake_for_events();
}

/* `lan_access_set {enabled, code?}`. The new value reaches the cloud through
 * the state that follows (hardware.lanAccess), not through the ack. */
static void ws_handle_lan_access_set(const cJSON *root, const cJSON *id)
{
    const cJSON *enabled = cJSON_GetObjectItem(root, "enabled");
    if (!cJSON_IsBool(enabled)) {
        ws_ack(id, false, "invalid_lan_access");
        return;
    }
    const bool want = cJSON_IsTrue(enabled);
    if (want) {
        const cJSON *code = cJSON_GetObjectItem(root, "code");
        fos_lan_access_result_t result = fos_lan_access_consume(
            cJSON_IsString(code) ? code->valuestring : NULL, fos_lan_access_now(),
            FOS_LAN_ACCESS_SCOPE_LAN);
        if (result != FOS_LAN_ACCESS_OK) {
            const char *token = fos_lan_access_result_token(result);
            lan_access_log("refused", token);
            /* The fifth wrong code ended the challenge: off the panel. */
            if (result == FOS_LAN_ACCESS_TOO_MANY_ATTEMPTS) fos_client_wake_for_events();
            ws_ack(id, false, token);
            return;
        }
        fos_client_wake_for_events(); /* answered: off the panel */
    } else if (fos_lan_access_panel_code(fos_lan_access_now(), FOS_LAN_ACCESS_SCOPE_LAN, NULL)) {
        /* Turned off: a code still showing has nothing left to unlock. */
        fos_lan_access_clear();
        fos_client_wake_for_events();
    }
    fos_config_t *config = fos_config();
    const bool before = config->allow_local_network;
    config->allow_local_network = want;
    if (fos_config_save() != ESP_OK) {
        config->allow_local_network = before;
        ws_ack(id, false, "persist_failed");
        return;
    }
    /* Now, not on the next cloud-task tick. */
    apply_network_policy();
    lan_access_log(want ? "on" : "off", NULL);
    ws_ack(id, true, NULL);
    ws_send_state(NULL);
}

/* One verb, whoever sent it: the management socket (origin cloud) or the
 * backend's command queue (origin http:admin — the backend signs in with the
 * frame's server API key, the same credential as its /event route, so the
 * same allow-list applies and a custom scene event needs no `cloud` origin
 * declaration). Replies go through ws_send_json, so to the socket or to the
 * backend sink. Called with the dispatch lock held; `root` stays the
 * caller's. */
static void dispatch_verb(const char *type, cJSON *root, const cJSON *id,
                          fos_event_origin_t origin, bool from_backend)
{
    if (from_backend && !backend_verb_allowed(type)) {
        ws_ack(id, false, "unsupported_verb");
        return;
    }
    if (strcmp(type, "get_state") == 0) {
        if (!ws_send_state(id)) ws_ack(id, false, "runtime_busy");
        else ws_ack(id, true, NULL);
    } else if (strcmp(type, "render") == 0) {
        ws_handle_event_verb(FOS_EVENT_RENDER, id, origin);
    } else if (strcmp(type, "set_current_scene") == 0) {
        ws_handle_set_current_scene(root, id, origin);
    } else if (strcmp(type, "scene_event") == 0) {
        ws_handle_scene_event(root, id, origin);
    } else if (strcmp(type, "set_scenes") == 0 || strcmp(type, "scenes_patch") == 0) {
        ws_handle_set_scenes(root, id, type[1] == 'c' /* scenes_patch */, origin);
    } else if (strcmp(type, "set_settings") == 0) {
        ws_handle_set_settings(root, id);
    } else if (strcmp(type, "assets_list") == 0) {
        ws_handle_asset_verb(ASSET_JOB_LIST, root, id);
    } else if (strcmp(type, "asset_get") == 0) {
        ws_handle_asset_verb(ASSET_JOB_GET, root, id);
    } else if (strcmp(type, "asset_put") == 0) {
        ws_handle_asset_verb(ASSET_JOB_PUT, root, id);
    } else if (strcmp(type, "asset_put_chunk") == 0) {
        ws_handle_asset_verb(ASSET_JOB_PUT_CHUNK, root, id);
    } else if (strcmp(type, "asset_mkdir") == 0) {
        ws_handle_asset_verb(ASSET_JOB_MKDIR, root, id);
    } else if (strcmp(type, "asset_delete") == 0) {
        ws_handle_asset_verb(ASSET_JOB_DELETE, root, id);
    } else if (strcmp(type, "asset_rename") == 0) {
        ws_handle_asset_verb(ASSET_JOB_RENAME, root, id);
    } else if (strcmp(type, "image_get") == 0) {
        ws_handle_asset_verb(ASSET_JOB_IMAGE, root, id);
    } else if (strcmp(type, "lan_access_challenge") == 0) {
        ws_handle_lan_access_challenge(id);
    } else if (strcmp(type, "lan_access_set") == 0) {
        ws_handle_lan_access_set(root, id);
    } else if (strcmp(type, "reboot") == 0 || strcmp(type, "restart_runtime") == 0) {
        /* On ESP32 the runtime IS the firmware: restart_runtime == reboot,
         * and fos_events.c carries both out the same way. */
        ws_handle_event_verb(strcmp(type, "reboot") == 0 ? FOS_EVENT_REBOOT : FOS_EVENT_RESTART, id, origin);
    } else if (strcmp(type, "set_schedule") == 0) {
        /* The chip carries no tz database, so the provider sends the frame's
         * current UTC offset alongside the schedule (the backend poll does the
         * same via the `frame` object). Apply it first: without it a
         * cloud-only frame evaluates every event in UTC. */
        const cJSON *offset = cJSON_GetObjectItem(root, "utcOffsetMinutes");
        if (cJSON_IsNumber(offset)) {
            fos_schedule_set_utc_offset_minutes((int)offset->valuedouble);
        }
        const cJSON *schedule = cJSON_GetObjectItem(root, "schedule");
        if (schedule == NULL || cJSON_IsNull(schedule)) {
            fos_schedule_set_json(NULL, 0);
            ws_ack(id, true, NULL);
        } else if (!cJSON_IsObject(schedule)) {
            ws_ack(id, false, "invalid_schedule");
        } else {
            char *printed = cJSON_PrintUnformatted(schedule);
            if (printed == NULL) {
                ws_ack(id, false, "no_memory");
            } else if (fos_schedule_set_json(printed, strlen(printed)) == ESP_OK) {
                ws_ack(id, true, NULL);
            } else {
                ws_ack(id, false, "invalid_schedule");
            }
            cJSON_free(printed);
        }
    } else if (strcmp(type, "refresh_service_settings") == 0) {
        /* Advisory nudge: "your service settings changed, re-fetch them". The
         * payload is always empty — API keys never ride the command queue
         * (docs/cloud-frames.md, "Service settings") and nothing here reads
         * one. Disjoint from set_settings: the six service groups are not in
         * that verb's allowlist and never become settable over the socket.
         * Ack on ACCEPTING the nudge, not on completing the fetch: the fetch
         * is HTTP on the render task's schedule, and a failed fetch must not
         * look like a refused verb. */
        if (!fos_settings_cloud_scope()) {
            ws_ack(id, false, "insufficient_scope");
        } else {
            ws_ack(id, true, NULL);
            fos_settings_request_sync();
        }
    } else if (strcmp(type, "get_logs") == 0) {
        ws_handle_get_logs(root, id);
    } else if (strcmp(type, "get_metrics") == 0) {
        ws_handle_get_metrics(id);
    } else if (strcmp(type, "notify_update_available") == 0) {
        /* Signed cloud OTA (docs/cloud-frames.md): fetch the manifest,
         * verify the minisign signature, apply. Runs in its own task —
         * the ack only means "the check was accepted". */
        ws_ack(id, true, NULL);
        if (from_backend) {
            /* The backend's relay of the release manifest (fos_ota.c
             * `/embedded/ota/manifest`), the path its HTTP action takes. */
            fos_ota_request_check();
        } else {
            fos_ota_request_cloud_update();
        }
    } else if (strcmp(type, "set_display_power") == 0) {
        /* Documented, and deliberately not implemented here (contract:
         * profiles ["linux"]). Powering a panel down is a driver capability;
         * this profile drives e-paper, which holds its image with the power
         * off and has no backlight to switch. `unsupported_verb` — the
         * documented answer for a verb this plane does not serve — rather
         * than `unknown_verb`, which would say the provider invented it. */
        ws_ack(id, false, "unsupported_verb");
    } else if (strcmp(type, "scenes_get") == 0) {
        /* The scenes this frame holds, which the provider may not have: a
         * backend it moved from, its own scene store, the browser flasher's
         * samples. Run by the cloud task like an asset read. */
        ws_handle_asset_verb_in(ASSET_JOB_SCENES, root, id, false);
    } else if (strcmp(type, "error") == 0 || strcmp(type, "ack") == 0) {
        /* provider-side notices; nothing to do */
    } else {
        /* Audit-log and refuse everything not in the allowlist. */
        ESP_LOGW(TAG, "ws: refusing verb \"%s\"", type[0] ? type : "(none)");
        ws_ack(id, false, "unknown_verb");
    }
}

void fos_cloud_forget_applied_scenes(void)
{
    if (!s_applied_scenes_checksum[0]) return;
    s_applied_scenes_checksum[0] = '\0';
    nvs_erase_key_quiet("cloud_scn_sum");
}

void fos_cloud_request_state(void)
{
    s_state_wanted = true;
}

void fos_cloud_add_device_report(cJSON *msg)
{
    const fos_config_t *config = fos_config();
    cJSON_AddNumberToObject(msg, "rotate", config->rotate);
    cJSON_AddNumberToObject(msg, "renderScale", config->render_scale_milli / 1000.0);
}

void fos_cloud_add_state_fields(cJSON *msg)
{
    nim_snapshot_t snap;
    nim_snapshot_take(&snap);
    add_state_fields(msg, &snap, false);
    nim_snapshot_release(&snap);
}

void fos_cloud_dispatch_backend_command(cJSON *root, void (*reply)(cJSON *msg, void *ctx), void *ctx)
{
    const cJSON *type_item = cJSON_GetObjectItem(root, "type");
    const cJSON *id = cJSON_GetObjectItem(root, "id");
    const char *type = cJSON_IsString(type_item) && type_item->valuestring ? type_item->valuestring : "";
    dispatch_lock_take();
    s_reply_sink = reply;
    s_reply_sink_ctx = ctx;
    dispatch_verb(type, root, id, FOS_ORIGIN_HTTP_ADMIN, true);
    s_reply_sink = NULL;
    s_reply_sink_ctx = NULL;
    dispatch_lock_give();
}

static void ws_handle_message(const char *data, size_t len)
{
    /* Depth first: cJSON recurses per nesting level on this task's 10 KB
     * stack, so a few hundred brackets from the provider would reset the
     * frame instead of failing the message (fos_json_guard.h). */
    if (!fos_json_depth_ok(data, len, FOS_JSON_MAX_DEPTH)) {
        ESP_LOGW(TAG, "ws: message nests deeper than %d (%u bytes)", FOS_JSON_MAX_DEPTH, (unsigned)len);
        ws_ack_unparseable(data, len);
        return;
    }
    cJSON *root = cJSON_ParseWithLength(data, len);
    if (!root) {
        ESP_LOGW(TAG, "ws: unparseable message (%u bytes)", (unsigned)len);
        ws_ack_unparseable(data, len);
        return;
    }
    const cJSON *type_item = cJSON_GetObjectItem(root, "type");
    const cJSON *id = cJSON_GetObjectItem(root, "id");
    const char *type = cJSON_IsString(type_item) ? type_item->valuestring : "";

    /* A verb arriving is the provider actively driving this frame: hold off
     * deep sleep briefly so a burst (set_scenes + set_settings + render)
     * completes before the frame disappears. Short on purpose — the local
     * HTTP API's 3-minute hold would cost real battery on every check-in.
     * Handshake messages and provider notices do not count. */
    if (strcmp(type, "challenge") != 0 && strcmp(type, "ready") != 0 &&
        strcmp(type, "error") != 0 && strcmp(type, "ack") != 0) {
        fos_client_keep_awake_ms(15000);
    }

    /* One control plane owns the content (docs/cloud-frames.md): enrollment
     * is refused while a backend is configured, but a device that gained a
     * backend AFTER enrolling (bench/dev setups) must not let the provider's
     * stale scene assignment overwrite the backend's set on every reconnect
     * — the hub re-pushes whenever its assigned checksum differs. Content
     * mutations defer to the backend; telemetry, assets and OTA still work.
     * hardware.backend says so on every hello (add_hardware_json). */
    {
        bool content_verb = false;
        if (fos_cloud_contract_verb(type, NULL, &content_verb) && content_verb &&
            fos_config()->backend_url[0] != '\0') {
            ESP_LOGW(TAG, "ws: refusing %s — this frame is backend-managed", type);
            ws_ack(id, false, "backend_managed");
            cJSON_Delete(root);
            return;
        }
    }

    if (strcmp(type, "challenge") == 0) {
        ws_send_auth(root);
    } else if (strcmp(type, "ready") == 0) {
        /* How many queued verbs follow this frame (the hub drains them in
         * order right after it): what the first render of a boot waits for. */
        const cJSON *pending = cJSON_GetObjectItem(root, "pending_commands");
        s_initial_dispatched = 0;
        s_initial_pending = cJSON_IsNumber(pending) && pending->valuedouble >= 0
                                ? (int)pending->valuedouble : 0;
        /* The ready message is authoritative for what this session may do:
         * its scopes array reflects the provider's current grant, including
         * revocations since enrollment. */
        bool logs_granted = false;
        bool metrics_granted = false;
        bool service_settings_granted = false;
        const cJSON *scopes = cJSON_GetObjectItem(root, "scopes");
        const cJSON *scope = NULL;
        cJSON_ArrayForEach(scope, scopes) {
            if (!cJSON_IsString(scope) || !scope->valuestring) continue;
            if (strcmp(scope->valuestring, "telemetry:logs") == 0) {
                logs_granted = true;
            } else if (strcmp(scope->valuestring, "telemetry:metrics") == 0) {
                metrics_granted = true;
            } else if (strcmp(scope->valuestring, "settings:services") == 0) {
                service_settings_granted = true;
            }
        }
        s_logs_granted = logs_granted;
        s_metrics_granted = metrics_granted;
        /* Service settings are fetched, never pushed: this only tells the
         * settings poll it may ask. It pulls once before the next render, so a
         * key the owner changed while this frame was offline lands on
         * reconnect without waiting for a nudge. Unlike the telemetry flags
         * this one is additive and outlives the session — the provider's
         * `403 insufficient_scope` is what removes the keys again. */
        fos_settings_cloud_scope_granted(service_settings_granted);
        s_last_verb_us = esp_timer_get_time();
        s_ws_ready = true;
        s_ws_auth_failures = 0; /* a completed handshake clears the streak */
        ws_backoff_reset();
        /* Through the log hook, not ESP_LOGI: which scopes this session got
         * is the first thing to check when a frame "sends no logs", and an
         * INFO line is compiled out at CONFIG_LOG_MAXIMUM_LEVEL=WARN. The
         * hook prints to the console, so the answer is on the USB serial
         * stream even in the not-granted case that keeps it off the wire.
         *
         * Version and boot slot ride along: the bootup event fires before
         * the session exists and the tap drops it (the ring replay below
         * carries it up after this line). */
        const esp_partition_t *running_part = esp_ota_get_running_partition();
        s_session_count++;
        char previous[96];
        ws_previous_close_json(previous, sizeof(previous));
        char event[352];
        snprintf(event, sizeof(event),
                 "{\"event\":\"cloud:session_ready\",\"source\":\"esp32\","
                 "\"logs\":%s,\"metrics\":%s,\"serviceSettings\":%s,"
                 "\"version\":\"%s\",\"bootedFrom\":\"%s\",\"session\":%lu,"
                 "\"uptimeSeconds\":%lld%s}",
                 logs_granted ? "true" : "false",
                 metrics_granted ? "true" : "false",
                 service_settings_granted ? "true" : "false",
                 esp_app_get_description()->version,
                 running_part ? running_part->label : "?",
                 (unsigned long)s_session_count,
                 (long long)(esp_timer_get_time() / 1000000), previous);
        uint32_t forwarded_before_ready = s_log_forwarded_seq; /* see ws_replay_missed_log */
        frameos_nim_log_hook(event);
        ws_replay_missed_log(forwarded_before_ready);
        s_prev_close_how = NULL;
        s_prev_close_code = 0;
    } else {
        dispatch_lock_take();
        dispatch_verb(type, root, id, FOS_ORIGIN_CLOUD, false);
        dispatch_lock_give();
        s_last_verb_us = esp_timer_get_time();
        /* Counted AFTER the dispatch: a set_scenes has written its payload
         * and a set_current_scene has queued its switch by now, so the
         * render task that stops waiting on this count finds them. */
        if (s_initial_pending >= 0) s_initial_dispatched++;
    }
    cJSON_Delete(root);
}

bool fos_cloud_wait_initial_commands(uint32_t timeout_ms, int *pending_out)
{
    if (pending_out) *pending_out = -1;
    if (fos_cloud_state() != FOS_CLOUD_ENROLLED) return true;
    int64_t deadline = esp_timer_get_time() + (int64_t)timeout_ms * 1000LL;
    for (;;) {
        if (fos_wifi_state() != FOS_WIFI_CONNECTED) return false;
        if (s_ws_ready && s_initial_pending >= 0) {
            if (pending_out) *pending_out = s_initial_pending;
            if (s_initial_dispatched >= s_initial_pending) return true;
        }
        if (esp_timer_get_time() >= deadline) return false;
        vTaskDelay(pdMS_TO_TICKS(100));
    }
}

/* ------------------------------------------- the check-in (fos_checkin.h) */

/* Work this session owes an answer to: an SD file being streamed, or a
 * scene payload's ack (written by the store, acked by ws_poll_scene_ack) on a
 * board that runs its scenes. One the cloud draws for writes the empty scene
 * it is sent and never applies it (docs/server-rendering.md "Nothing to keep
 * on the board"), so no ack comes to wait for. */
static bool checkin_busy(void)
{
    return (s_scene_ack_pending && fos_client_renders_locally()) || fos_cloud_asset_jobs_pending();
}

bool fos_cloud_checkin_open(uint32_t back_in_s, int64_t next_render_at, bool before_sleep,
                            bool input_held)
{
    if (!fos_cloud_link_in_turns() || s_state != FOS_CLOUD_ENROLLED || s_task == NULL ||
        fos_wifi_state() != FOS_WIFI_CONNECTED) {
        return false;
    }
    /* What the close says: the latest pass's wait, also for a session a
     * deep-sleep pass opened and a verb then kept awake. */
    s_checkin_back_in_s = back_in_s;
    s_checkin_next_render_at = next_render_at;
    if (s_checkin_open) return !s_checkin_closing;
    if (!before_sleep && !fos_checkin_due(esp_timer_get_time(), s_checkin_last_end_us, input_held)) {
        return false;
    }
    /* An update has the link (fos_ota.c): it hears the cloud again after. */
    if (!fos_cloud_link_turn_take(0)) return false;
    s_checkin_opened_us = esp_timer_get_time();
    s_checkin_closing = false;
    s_checkin_open = true;
    xTaskNotifyGive(s_task);
    return true;
}

/* Says when the board is back (the hub stores it, keeps the commands queued
 * till then and drops the socket) and asks the cloud task to close. */
static void checkin_log(const char *status)
{
    char line[200];
    snprintf(line, sizeof(line),
             "{\"event\":\"cloud:checkin\",\"source\":\"esp32\",\"status\":\"%s\","
             "\"pending\":%d,\"handled\":%d,\"ms\":%lld,\"backIn\":%lu}",
             status, s_initial_pending, s_initial_dispatched,
             (long long)((esp_timer_get_time() - s_checkin_opened_us) / 1000),
             (unsigned long)s_checkin_back_in_s);
    /* The console too: a board without PSRAM runs the stub, whose log hook
     * keeps nothing (and ESP_LOGI is compiled out). */
    printf("%s\n", line);
    frameos_nim_log_hook(line);
}

static void checkin_close(const char *status)
{
    if (!s_checkin_open || s_checkin_closing) return;
    checkin_log(status);
    if (s_ws_ready) {
        fos_cloud_flush_logs(1000);
        if (fos_cloud_announce_sleep(fos_checkin_back_in_seconds(s_checkin_back_in_s),
                                     s_checkin_next_render_at, "checkin", false)) {
            vTaskDelay(pdMS_TO_TICKS(250)); /* on the air before the client stops */
        }
    }
    s_checkin_closing = true;
    if (s_task) xTaskNotifyGive(s_task);
}

void fos_cloud_checkin_poll(void)
{
    if (!s_checkin_open || s_checkin_closing) return;
    fos_checkin_progress_t progress =
        fos_checkin_progress(s_ws_ready, s_initial_pending, s_initial_dispatched, checkin_busy(),
                             esp_timer_get_time(), s_checkin_opened_us, s_last_verb_us);
    if (progress == FOS_CHECKIN_WAITING) return;
    checkin_close(progress == FOS_CHECKIN_DRAINED ? "drained" : s_ws_ready ? "timeout" : "no_session");
}

bool fos_cloud_checkin_wait(uint32_t timeout_ms)
{
    int64_t deadline = esp_timer_get_time() + (int64_t)timeout_ms * 1000LL;
    while (s_checkin_open && !s_checkin_closing && fos_wifi_state() == FOS_WIFI_CONNECTED) {
        /* Before a deep sleep the scene work a verb brought holds the sleep
         * itself (sleep:held), so only the queue counts here. */
        int64_t now = esp_timer_get_time();
        fos_checkin_progress_t progress =
            fos_checkin_progress(s_ws_ready, s_initial_pending, s_initial_dispatched, false, now,
                                 s_checkin_opened_us, s_last_verb_us);
        if (progress == FOS_CHECKIN_DRAINED) return true;
        if (progress == FOS_CHECKIN_TIMED_OUT || now >= deadline) return false;
        vTaskDelay(pdMS_TO_TICKS(100));
    }
    return false;
}

void fos_cloud_checkin_end(uint32_t timeout_ms)
{
    if (!s_checkin_open) return;
    /* The pass a verb asked for (a switch, a render): what is queued behind
     * it first, briefly, so the pull draws after all of it. */
    int64_t through_by = esp_timer_get_time() + (int64_t)FOS_CHECKIN_FINISH_WAIT_MS * 1000LL;
    while (s_checkin_open && !s_checkin_closing && s_ws_ready &&
           !fos_checkin_queue_through(s_initial_pending, s_initial_dispatched, checkin_busy()) &&
           esp_timer_get_time() < through_by) {
        vTaskDelay(pdMS_TO_TICKS(50));
    }
    checkin_close(!s_ws_ready ? "no_session"
                  : fos_checkin_queue_through(s_initial_pending, s_initial_dispatched, checkin_busy())
                      ? "pass"
                      : "pass_cut");
    int64_t deadline = esp_timer_get_time() + (int64_t)timeout_ms * 1000LL;
    while (s_checkin_open && esp_timer_get_time() < deadline) vTaskDelay(pdMS_TO_TICKS(50));
}

/* Jittered exponential backoff for the redial, as promised by
 * docs/cloud-frames.md. The cloud task is the ONLY redialer: the client is
 * created with auto-reconnect off (ws_start), so every failed dial, lost
 * session and clean server close ends that client, and the cloud task
 * recreates it once s_ws_redial_due_us passes. The backoff state lives
 * across those clients — ws_start deliberately does not touch it — and only
 * a completed handshake (`ready`) or a fresh link (boot, re-enrollment)
 * resets it to the minimum; otherwise a hub that closes every attempt (4401
 * on a revoked token, 4408 during a long render, a restart loop) would be
 * redialed at the minimum delay forever.
 * The delay is drawn uniformly from [next/2, next], so a fleet that lost the
 * provider at the same moment does not come back in lockstep. */
static void ws_backoff_reset(void)
{
    s_ws_backoff_ms = FOS_CLOUD_WS_BACKOFF_MIN_MS;
    s_ws_backoff_advanced = false;
}

/* Set from the event handler when the socket went away without a session
 * (or lost one): the cloud task recreates the client once this deadline
 * passes. esp_websocket_client never redialed after a clean server close —
 * the hub's 4408 (challenge unanswered within its 15 s) is exactly that — so
 * before this the link stayed dead until the 120 s stall watchdog. */
static volatile int64_t s_ws_redial_due_us = 0;

/* One failed attempt can raise both ERROR and DISCONNECTED (and a clean close
 * raises CLOSED), so the advance is made idempotent per attempt instead of
 * per event — otherwise the delay would double two or three times per retry. */
static void ws_backoff_advance(void)
{
    if (!s_ws_client || s_ws_backoff_advanced) return;
    s_ws_backoff_advanced = true;
    uint32_t half = s_ws_backoff_ms / 2;
    uint32_t delay_ms = half + (esp_random() % (half + 1));
    s_ws_redial_due_us = esp_timer_get_time() + (int64_t)delay_ms * 1000;
    ESP_LOGI(TAG, "ws: reconnecting in %lu ms", (unsigned long)delay_ms);
    if (s_ws_backoff_ms < FOS_CLOUD_WS_BACKOFF_MAX_MS) {
        s_ws_backoff_ms *= 2;
        if (s_ws_backoff_ms > FOS_CLOUD_WS_BACKOFF_MAX_MS) {
            s_ws_backoff_ms = FOS_CLOUD_WS_BACKOFF_MAX_MS;
        }
    }
}

/* A revoked or unknown frame is rejected the same way every redial, so count
 * the rejections and stop dialling: docs/cloud-frames.md demotes the device to
 * standalone after 3 consecutive authentication rejections. The actual
 * teardown happens on the cloud task (a client cannot be destroyed from its
 * own event handler). */
static void ws_note_auth_rejected(const char *how)
{
    if (s_ws_auth_failures < 0xFF) s_ws_auth_failures++;
    ESP_LOGW(TAG, "ws: authentication rejected (%s), %u of %d", how,
             (unsigned)s_ws_auth_failures, FOS_CLOUD_WS_AUTH_FAILURES_MAX);
    if (s_ws_auth_failures >= FOS_CLOUD_WS_AUTH_FAILURES_MAX) {
        s_ws_demote_pending = true;
    }
}

static void ws_event_handler(void *arg, esp_event_base_t base, int32_t event_id,
                             void *event_data)
{
    (void)arg;
    (void)base;
    esp_websocket_event_data_t *data = (esp_websocket_event_data_t *)event_data;
    /* ws_stop() detaches the handle before tearing the client down; whatever
     * that client still emits must not schedule redials for its successor. */
    if (data && data->client != s_ws_client) return;
    switch (event_id) {
        case WEBSOCKET_EVENT_CONNECTED:
            s_ws_ready = false;
            s_initial_pending = -1;
            s_logs_granted = false; /* re-derived from this session's ready */
            s_metrics_granted = false;
            s_ws_backoff_advanced = false; /* a new attempt got this far */
            ESP_LOGI(TAG, "ws: connected, sending hello");
            printf("ws: connected, sending hello\n");
            FOS_MEM_LOG_MILESTONE(TAG, "cloud-connected");
            ws_send_hello();
            break;
        case WEBSOCKET_EVENT_ERROR:
            /* A rejected upgrade never reaches CONNECTED; the bearer token is
             * checked there, so 401/403 is an authentication rejection. */
            if (data && (data->error_handle.esp_ws_handshake_status_code == 401 ||
                         data->error_handle.esp_ws_handshake_status_code == 403)) {
                ws_note_auth_rejected("handshake 401/403");
            }
            if (s_prev_close_how == NULL) {
                s_prev_close_code = data ? (int)data->error_handle.esp_ws_handshake_status_code : -1;
                s_prev_close_how = "dial-failed";
            }
            /* The transport logs are silenced (see ws_start) and INFO is
             * compiled out, so this WARN is the only trace of WHY a dial
             * failed — one line per attempt, paced by the backoff. */
            if (data) {
                ESP_LOGW(TAG, "ws: dial failed: type=%d tls_err=0x%x tls_stack=0x%x errno=%d http=%d "
                              "(clock %s)",
                         (int)data->error_handle.error_type,
                         (unsigned)data->error_handle.esp_tls_last_esp_err,
                         (unsigned)data->error_handle.esp_tls_stack_err,
                         (int)data->error_handle.esp_transport_sock_errno,
                         (int)data->error_handle.esp_ws_handshake_status_code,
                         fos_wifi_time_synced() ? "synced" : "not synced");
            }
            ws_backoff_advance();
            break;
        case WEBSOCKET_EVENT_DISCONNECTED:
        case WEBSOCKET_EVENT_CLOSED:
            /* printf, not ESP_LOGI (compiled out): a close code on the console
             * is what distinguishes the hub's 4408 auth timeout from Wi-Fi. */
            printf("ws: %s (close code %d)\n",
                   event_id == WEBSOCKET_EVENT_CLOSED ? "closed" : "disconnected",
                   data ? (int)data->close_status_code : -1);
            s_prev_close_code = data ? (int)data->close_status_code : -1;
            s_prev_close_how = event_id == WEBSOCKET_EVENT_CLOSED ? "closed" : "disconnected";
            s_ws_ready = false;
            s_logs_granted = false;
            s_metrics_granted = false;
            /* 4401: the provider closed an established socket because the
             * signature failed, the auth timed out, or the frame was revoked. */
            if (data && data->close_status_code == FOS_CLOUD_WS_AUTH_CLOSE_CODE) {
                ws_note_auth_rejected("close 4401");
            }
            ws_backoff_advance();
            /* DISCONNECTED/CLOSED is the last event of an attempt. Re-arm the
             * per-attempt guard HERE, not only on CONNECTED: a transport-level
             * failure never reaches CONNECTED, and with the guard stuck the
             * backoff advanced exactly once and then hammered the provider at
             * the minimum delay forever (observed: a dev frame redialing a
             * dead port every ~3s for half an hour). */
            s_ws_backoff_advanced = false;
            break;
        case WEBSOCKET_EVENT_DATA: {
            if (data->op_code != 0x01 && data->op_code != 0x00) break; /* text only */
            if ((size_t)data->payload_len > FOS_CLOUD_WS_MAX_MSG) {
                ESP_LOGW(TAG, "ws: dropping oversized message (%d bytes)", data->payload_len);
                /* The first fragment still carries the message id, so the
                 * provider's durable command gets a failure instead of
                 * waiting out its timeout. */
                if (data->payload_offset == 0 && data->data_ptr && data->data_len > 0) {
                    char id[80];
                    bool is_number = false;
                    if (ws_raw_message_id(data->data_ptr, (size_t)data->data_len, id,
                                          sizeof(id), &is_number)) {
                        cJSON *id_item = is_number ? cJSON_CreateNumber(strtod(id, NULL))
                                                   : cJSON_CreateString(id);
                        if (id_item) {
                            ws_ack(id_item, false, "message_too_large");
                            cJSON_Delete(id_item);
                        }
                    }
                }
                break;
            }
            /* Reassemble fragmented frames (payload_offset/payload_len). */
            if (data->payload_offset == 0) {
                free(s_ws_rx);
                s_ws_rx = heap_caps_malloc((size_t)data->payload_len + 1,
                                           MALLOC_CAP_SPIRAM | MALLOC_CAP_8BIT);
                if (!s_ws_rx) s_ws_rx = malloc((size_t)data->payload_len + 1);
                s_ws_rx_len = 0;
                if (!s_ws_rx) {
                    ESP_LOGW(TAG, "ws: rx allocation failed (%d bytes)", data->payload_len);
                    break;
                }
            }
            if (!s_ws_rx) break;
            if ((size_t)data->payload_offset + (size_t)data->data_len >
                (size_t)data->payload_len) {
                break;
            }
            memcpy(s_ws_rx + data->payload_offset, data->data_ptr, data->data_len);
            s_ws_rx_len = (size_t)data->payload_offset + (size_t)data->data_len;
            if (s_ws_rx_len == (size_t)data->payload_len) {
                s_ws_rx[s_ws_rx_len] = '\0';
                ws_handle_message(s_ws_rx, s_ws_rx_len);
                free(s_ws_rx);
                s_ws_rx = NULL;
                s_ws_rx_len = 0;
            }
            break;
        }
        default:
            break;
    }
}

/* wss://{provider-host}{ws_path}; ws:// only for the plaintext dev hosts
 * fos_cloud_url_transport_ok() allows, so the bearer token and the whole
 * management session cannot silently go over the open internet in the clear. */
static bool build_ws_uri(void)
{
    const char *why = NULL;
    /* Enrollment's ws_url override wins when present. It was validated once
     * at enrollment, but it also survives reboots in NVS — re-check at every
     * dial so a corrupted or tampered value still cannot carry the bearer
     * token over the open internet in the clear. */
    if (s_ws_url[0]) {
        if (!ws_url_transport_ok(s_ws_url, &why)) {
            ESP_LOGE(TAG, "ws: refusing to dial ws_url: %s", why ? why : "invalid");
            set_last_error("ws_url refused (needs wss)");
            return false;
        }
        /* Self-heal a leftover dev override rather than dialing a loopback
         * port forever: erase it and fall through to cloud_url + ws_path,
         * which is the value the provider actually enrolled us with. */
        if (!fos_ws_url_matches_provider(s_ws_url, fos_config()->cloud_url)) {
            ESP_LOGW(TAG, "ws: ws_url override points at loopback but cloud_url is %s; "
                          "discarding the stale override",
                     fos_config()->cloud_url);
            set_last_error("stale loopback ws_url discarded");
            fos_cloud_clear_ws_url();
        } else {
            strlcpy(s_ws_uri, s_ws_url, sizeof(s_ws_uri));
            return true;
        }
    }
    const fos_config_t *config = fos_config();
    if (!fos_cloud_url_transport_ok(config->cloud_url, &why)) {
        ESP_LOGE(TAG, "ws: refusing to dial cloud_url: %s", why ? why : "invalid");
        set_last_error("cloud_url refused (needs https)");
        return false;
    }
    bool is_https = false;
    char host[FOS_URL_LEN];
    if (!fos_url_split_scheme(config->cloud_url, "https://", "http://", &is_https,
                          host, sizeof(host))) {
        return false;
    }
    /* host keeps its :port; ws_path is absolute so any base path is dropped. */
    snprintf(s_ws_uri, sizeof(s_ws_uri), "%s://%s%s", is_https ? "wss" : "ws", host,
             s_ws_path);
    return true;
}

/* True when there is enough internal RAM to attempt a TLS WebSocket dial.
 * Reports the shortfall with numbers — through the console's `cloud_error:`
 * line as well as the log — because the alternative is an esp-tls "connection
 * reset by peer" that blames the network for a memory problem. Logged once
 * per transition so a frame parked below the floor does not spam the console
 * every retry. */
static bool ws_heap_ready(void)
{
    static bool warned = false;
    size_t free_internal = heap_caps_get_free_size(MALLOC_CAP_INTERNAL);
    size_t largest_internal =
        heap_caps_get_largest_free_block(MALLOC_CAP_INTERNAL | MALLOC_CAP_8BIT);
    size_t free_psram = heap_caps_get_free_size(MALLOC_CAP_SPIRAM | MALLOC_CAP_8BIT);
    /* A board without PSRAM does its TLS on the internal heap and has no
     * PSRAM to ask for: before this it never dialed at all (fos_checkin.h). */
    const bool in_turns = fos_cloud_link_in_turns();
    const size_t need_free = in_turns ? FOS_CHECKIN_MIN_INTERNAL_FREE : FOS_CLOUD_WS_MIN_INTERNAL_FREE;
    const size_t need_block = in_turns ? FOS_CHECKIN_MIN_INTERNAL_BLOCK : FOS_CLOUD_WS_MIN_INTERNAL_BLOCK;
    const size_t need_psram = in_turns ? 0 : FOS_CLOUD_WS_MIN_PSRAM_FREE;
    if (fos_checkin_dial_memory_ok(in_turns, free_internal, largest_internal, free_psram,
                                   FOS_CLOUD_WS_MIN_PSRAM_FREE, FOS_CLOUD_WS_MIN_INTERNAL_FREE,
                                   FOS_CLOUD_WS_MIN_INTERNAL_BLOCK)) {
        if (warned) {
            warned = false;
            ESP_LOGI(TAG, "ws: memory recovered (internal %u free/%u block, psram %u free); dialing again",
                     (unsigned)free_internal, (unsigned)largest_internal, (unsigned)free_psram);
            set_last_error("");
        }
        return true;
    }
    /* Name the pool that is short: "low memory" alone sends people to the
     * wrong half of the device. */
    const char *pool = free_psram < need_psram ? "PSRAM" : "internal RAM";
    /* Kept short on purpose: s_last_error is a small fixed buffer and `status`
     * prints it on one line. The full numbers go to the log line below. */
    char detail[sizeof(s_last_error)];
    snprintf(detail, sizeof(detail),
             "low %s for the cloud link (internal %uK, psram %uK free)",
             pool, (unsigned)(free_internal / 1024), (unsigned)(free_psram / 1024));
    set_last_error(detail);
    if (!warned) {
        warned = true;
        ESP_LOGW(TAG, "ws: %s — internal %u free/%u block (needs %u/%u), psram %u free (needs %u)",
                 detail, (unsigned)free_internal, (unsigned)largest_internal,
                 (unsigned)need_free, (unsigned)need_block,
                 (unsigned)free_psram, (unsigned)need_psram);
        ESP_LOGW(TAG, "ws: the link stays down until memory frees up; it retries on its own.");
        char event[288];
        snprintf(event, sizeof(event),
                 "{\"event\":\"cloud:ws_deferred\",\"source\":\"esp32\","
                 "\"reason\":\"low_memory\",\"pool\":\"%s\",\"freeInternal\":%u,"
                 "\"largestInternalBlock\":%u,\"freePsram\":%u,\"loadedScenes\":%d}",
                 pool, (unsigned)free_internal, (unsigned)largest_internal,
                 (unsigned)free_psram, fos_scenes_loaded());
        frameos_nim_log_hook(event);
    }
    return false;
}

static void ws_start(void)
{
    if (s_ws_client) return;
    if (!s_access_token[0] || (!s_ws_path[0] && !s_ws_url[0])) return;
    /* Before build_ws_uri: a dial that cannot possibly complete should not
     * even claim the client's 10 KB task stack. The stall watchdog calls this
     * again every FOS_CLOUD_WS_STALL_RESTART_US, so the link comes up on its
     * own once memory frees. */
    if (!ws_heap_ready()) return;
    if (!build_ws_uri()) return;
    snprintf(s_ws_headers, sizeof(s_ws_headers), "Authorization: Bearer %s\r\n",
             s_access_token);

    /* s_ws_backoff_ms is NOT reset here: this is also the redial path, and
     * the whole point of the backoff is to outlive the client it was
     * advanced on (ws_backoff_reset). */
    s_ws_redial_due_us = 0;
    esp_websocket_client_config_t config = {
        .uri = s_ws_uri,
        .headers = s_ws_headers,
        .crt_bundle_attach = esp_crt_bundle_attach,
        /* No component-side retry loop: it never redialed after a clean
         * server close anyway, and two redialers (its fixed timer plus the
         * cloud task's jittered backoff) would dial twice per attempt. The
         * cloud task recreates the client at s_ws_redial_due_us. */
        .disable_auto_reconnect = true,
        .network_timeout_ms = 10000,
        .buffer_size = 4096,
        .task_stack = 10240,
    };
    /* The transport layers emit a two-line E-spam for every failed dial; our
     * own "ws: dialing …" / "ws: reconnecting in … ms" lines carry the
     * signal. Beyond noise, a misconfigured dev setup redialing forever
     * floods the USB console — and interleaves into USB-API payloads being
     * read over the same serial stream. */
    esp_log_level_set("transport_ws", ESP_LOG_NONE);
    esp_log_level_set("websocket_client", ESP_LOG_NONE);
    s_ws_client = esp_websocket_client_init(&config);
    if (!s_ws_client) {
        ESP_LOGE(TAG, "ws: client init failed");
        return;
    }
    esp_websocket_register_events(s_ws_client, WEBSOCKET_EVENT_ANY,
                                  ws_event_handler, NULL);
    if (esp_websocket_client_start(s_ws_client) != ESP_OK) {
        ESP_LOGE(TAG, "ws: start failed");
        esp_websocket_client_destroy(s_ws_client);
        s_ws_client = NULL;
        return;
    }
    {
        /* Host elided (it may be a private admin detail); scheme + path only. */
        bool wss = strncmp(s_ws_uri, "wss", 3) == 0;
        const char *dial_path = strchr(s_ws_uri + (wss ? 6 : 5), '/');
        ESP_LOGI(TAG, "ws: dialing %s://…%s", wss ? "wss" : "ws",
                 dial_path ? dial_path : "");
    }
    /* Tee runtime log lines toward this session (flushed by ws_poll_logs on
     * the cloud task once telemetry:logs is confirmed by `ready`). */
    ws_logs_init();
}

/* Cloud task only: the websocket task must not be torn down from inside its
 * own event handler. */
static void ws_stop(void)
{
    if (!s_ws_client) return;
    esp_websocket_client_handle_t client = s_ws_client;
    s_ws_client = NULL; /* detach first: late events from it are ignored */
    esp_websocket_client_stop(client);
    esp_websocket_client_destroy(client);
    s_ws_ready = false;
    s_initial_pending = -1;
    s_logs_granted = false;
    s_metrics_granted = false;
    ws_drain_log_queue();
    ws_flush_asset_jobs();
    s_scene_ack_pending = false;
    free(s_ws_rx); /* the ws task is gone; nothing else touches this */
    s_ws_rx = NULL;
    s_ws_rx_len = 0;
}

static bool ws_demote_requested(void) { return s_ws_demote_pending; }

static void ws_clear_demote_request(void)
{
    s_ws_demote_pending = false;
    s_ws_auth_failures = 0;
}

#else /* !FOS_CLOUD_HAVE_WS */

static void ws_start(void)
{
    static bool warned = false;
    if (!warned) {
        warned = true;
        ESP_LOGW(TAG, "esp_websocket_client component not available; "
                      "enrolled but management WS disabled in this build");
    }
}

static void ws_stop(void) {}
static void ws_backoff_reset(void) {}
static void ws_poll_scene_ack(void) {}
static void ws_poll_logs(void) {}
static bool ws_process_asset_jobs(void) { return false; }
static bool ws_demote_requested(void) { return false; }
static void ws_clear_demote_request(void) {}

bool fos_cloud_checkin_open(uint32_t back_in_s, int64_t next_render_at, bool before_sleep,
                            bool input_held)
{
    (void)back_in_s;
    (void)next_render_at;
    (void)before_sleep;
    (void)input_held;
    return false;
}
void fos_cloud_checkin_poll(void) {}
bool fos_cloud_checkin_wait(uint32_t timeout_ms)
{
    (void)timeout_ms;
    return false;
}
void fos_cloud_checkin_end(uint32_t timeout_ms) { (void)timeout_ms; }

#endif /* FOS_CLOUD_HAVE_WS */

/* The cloud task, once a check-in's socket is down (or the link went with
 * it): the turn back to whoever waits for it. */
static void checkin_released(void)
{
    if (!s_checkin_open) return;
    s_checkin_last_end_us = esp_timer_get_time();
    s_checkin_closing = false;
    s_checkin_open = false;
    fos_cloud_link_turn_give();
}

/* Return to standalone: drop the provider credentials, keep the device key
 * (docs/cloud-frames.md — a revoked frame still needs a fresh claim token to
 * re-enroll) and keep rendering the last pushed scenes. Local admin surfaces
 * are untouched, so this can never lock the owner out of the device.
 *
 * The RFC1918 LAN deny intentionally SURVIVES this: the scenes still rendering
 * were installed by the provider, and losing the link must not hand them the
 * owner's LAN. apply_network_policy() keys on fos_scenes_from_cloud() as well
 * as enrollment, and the scene source is persisted, so the deny holds across
 * reboots too. Pushing scenes locally (HTTP/USB upload) or a backend sync
 * replaces the cloud-sourced store and lifts the deny on the next policy
 * tick; `set allow_local_network 1` overrides it immediately. */
static void cloud_demote(const char *reason)
{
    ws_stop();
    checkin_released();
    nvs_erase_key_quiet("cloud_token");
    nvs_erase_key_quiet("cloud_fid");
    nvs_erase_key_quiet("cloud_ws");
    nvs_erase_key_quiet("cloud_wsurl");
    nvs_erase_key_quiet("cloud_sg_etag"); /* the next provider has not seen the scenes */
    fos_settings_forget_cache(); /* the provider's service settings go with the link */
    crypto_wipe(s_access_token, sizeof(s_access_token));
    memset(s_frame_id, 0, sizeof(s_frame_id));
    memset(s_ws_path, 0, sizeof(s_ws_path));
    memset(s_ws_url, 0, sizeof(s_ws_url));
    s_state = FOS_CLOUD_ERROR;
    set_last_error(reason);
    ESP_LOGW(TAG, "cloud link demoted to standalone: %s", reason);
}

/* ------------------------------------------------------------------- task */

static void load_stored_state(void)
{
    const fos_config_t *config = fos_config();
    nvs_load_str("cloud_token", s_access_token, sizeof(s_access_token));
    nvs_load_str("cloud_fid", s_frame_id, sizeof(s_frame_id));
    nvs_load_str("cloud_ws", s_ws_path, sizeof(s_ws_path));
    nvs_load_str("cloud_wsurl", s_ws_url, sizeof(s_ws_url));
    nvs_load_str("cloud_scn_sum", s_applied_scenes_checksum,
                 sizeof(s_applied_scenes_checksum));
    if (s_access_token[0]) {
        s_state = FOS_CLOUD_ENROLLED;
    } else if (config->cloud_url[0] && config->claim_token[0]) {
        s_state = FOS_CLOUD_PENDING;
    } else {
        s_state = FOS_CLOUD_NONE;
    }
    if (s_state != FOS_CLOUD_NONE) {
        ESP_LOGI(TAG, "cloud state at boot: %s", fos_cloud_state_name());
    }
}

static void cloud_task(void *arg)
{
    (void)arg;
    uint32_t backoff_ms = FOS_CLOUD_BACKOFF_MIN_MS;
    bool ws_started = false;
    int64_t ws_stall_since_us = 0;

    while (true) {
        /* A check-in the render task asked closed (fos_checkin.h): its
         * client down and the turn back, Wi-Fi or not. */
        if (s_checkin_closing) {
            ws_stop();
            ws_started = false;
            checkin_released();
        }
        if (s_unlink_requested) {
            /* Unlinked on the frame page (fos_cloud_unlink): the cloud hears
             * it first where it can (its frame says revoked, as when the
             * owner revokes it), and the frame leaves whatever it answers. */
            s_unlink_requested = false;
            if (fos_wifi_state() == FOS_WIFI_CONNECTED) {
                char *response = response_alloc();
                if (response) {
                    provider_post(fos_cloud_link_server(), "/api/backends/unlink", "{}", s_access_token, response);
                    response_free(response);
                }
            }
            cloud_demote("unlinked on the frame");
            s_state = FOS_CLOUD_NONE;
            ws_started = false;
            if (fos_scenes_settings_shown()) fos_client_render_now();
        }
        /* Re-derived every tick rather than pushed from each state change: it
         * costs two string splits, it cannot be forgotten at a new call site,
         * and it is what makes a demotion, a fresh enrollment or a console
         * `set allow_local_network` take effect without a restart. */
        apply_network_policy();

        if (fos_wifi_state() != FOS_WIFI_CONNECTED) {
            ws_stall_since_us = 0; /* no WiFi is not a WS stall */
            link_lapsed();
            vTaskDelay(pdMS_TO_TICKS(2000));
            continue;
        }

        fos_config_t *config = fos_config();
        if (s_state == FOS_CLOUD_ENROLLED) {
            if (ws_demote_requested()) {
                ws_clear_demote_request();
                cloud_demote("link rejected 3x; returned to standalone");
                ws_started = false;
                continue;
            }
            if (fos_cloud_link_in_turns() && !s_checkin_open) {
                /* A board without PSRAM: the socket only while a check-in
                 * holds the turn. A redial a dead client scheduled waits for
                 * the next one. */
                if (ws_started) {
                    ws_stop();
                    ws_started = false;
                }
                ws_stall_since_us = 0;
                ulTaskNotifyTake(pdTRUE, pdMS_TO_TICKS(1000));
                continue;
            }
            if (!ws_started) {
                ws_backoff_reset(); /* a fresh link starts from the minimum */
                ws_start();
                ws_started = true;
                ws_stall_since_us = 0;
#ifdef FOS_CLOUD_HAVE_WS
                if (s_ws_client == NULL && fos_cloud_link_in_turns()) {
                    /* No room to dial (ws_heap_ready said why): the check-in
                     * is over now, not at its budget, which a deep sleep
                     * would spend awake. */
                    checkin_log("no_memory");
                    ws_started = false;
                    checkin_released();
                    continue;
                }
#endif
            }
#ifdef FOS_CLOUD_HAVE_WS
            /* Stall watchdog: the client library owns the fast redial loop,
             * but it silently gives up in several ways (see the constant's
             * comment). A full stop/start from here is always safe — this
             * IS the cloud task — and cheap at this cadence. */
            if (fos_cloud_ws_connected()) {
                ws_stall_since_us = 0;
                s_ws_redial_due_us = 0;
            } else {
                int64_t now_us = esp_timer_get_time();
                if (s_ws_redial_due_us != 0) {
                    /* A close/error scheduled a redial (jittered backoff):
                     * the dead client is expected, not a stall, so the
                     * watchdog stays quiet until the redial has been placed
                     * — otherwise it would recreate the client every 120 s
                     * on the same fault, under a backoff meant to reach
                     * 5 min. Recreate it here, the one task allowed to. */
                    if (now_us >= s_ws_redial_due_us) {
                        s_ws_redial_due_us = 0;
                        printf("ws: redialing (next backoff %lu ms)\n",
                               (unsigned long)s_ws_backoff_ms);
                        ws_stop();
                        ws_start();
                        ws_stall_since_us = now_us;
                    }
                } else if (ws_stall_since_us == 0) {
                    ws_stall_since_us = now_us;
                } else if (now_us - ws_stall_since_us > FOS_CLOUD_WS_STALL_RESTART_US) {
                    ESP_LOGW(TAG, "ws: no session for %d s; recreating the client",
                             (int)(FOS_CLOUD_WS_STALL_RESTART_US / 1000000));
                    ws_stop();
                    ws_start();
                    ws_stall_since_us = now_us;
                }
            }
#endif
            ws_poll_scene_ack();
            if (s_state_wanted && s_ws_ready) {
                s_state_wanted = false;
                ws_send_state(NULL);
            }
            ws_poll_logs();
            ws_poll_metrics();
            ws_poll_active_scene();
            /* Streamed asset replies run here, off the WS task. A 1 s idle
             * tick keeps browse-the-SD latency humane; the polls are cheap
             * flag/queue checks. */
            ws_process_asset_jobs();
            /* The tick, cut short when an asset job is queued. */
            ulTaskNotifyTake(pdTRUE, pdMS_TO_TICKS(1000));
            continue;
        }

        /* A claim token provisioned over USB/portal after boot re-arms the
         * flow, including after a previous permanent error. */
        if (config->cloud_url[0] && config->claim_token[0]) {
            if (s_state != FOS_CLOUD_PENDING) s_state = FOS_CLOUD_PENDING;
            bool permanent = false;
            if (enroll_once(config->cloud_url, NULL, &permanent) == ESP_OK) {
                s_state = FOS_CLOUD_ENROLLED;
                backoff_ms = FOS_CLOUD_BACKOFF_MIN_MS;
                continue;
            }
            if (permanent) {
                s_state = FOS_CLOUD_ERROR;
                backoff_ms = FOS_CLOUD_BACKOFF_MIN_MS;
                continue;
            }
            ESP_LOGI(TAG, "enroll retry in %lu s", (unsigned long)(backoff_ms / 1000));
            vTaskDelay(pdMS_TO_TICKS(backoff_ms));
            backoff_ms *= 2;
            if (backoff_ms > FOS_CLOUD_BACKOFF_MAX_MS) backoff_ms = FOS_CLOUD_BACKOFF_MAX_MS;
            continue;
        }

        /* A link code the frame page asked for (flow B). The waits end
         * early on a new start (fos_cloud_link_start notifies). */
        uint32_t wait_ms = 5000;
        if (s_link_phase != LINK_IDLE && s_link_phase != LINK_FAILED) {
            wait_ms = link_step();
        } else if (s_access_token[0]) {
            crypto_wipe(s_access_token, sizeof(s_access_token)); /* an approval cancelled before its enroll */
        }
        if (wait_ms) ulTaskNotifyTake(pdTRUE, pdMS_TO_TICKS(wait_ms));
    }
}

/* Whether this frame has anything for the cloud task to do. A frame that was
 * never on the cloud (a backend's, a standalone one) has nothing: the task
 * would wake every 5 s to re-derive a policy that cannot change, on an 8.5 KB
 * internal stack it used 0.8 KB of (docs/esp32-memory.md, "Task stacks").
 * Enrolled, enrolling (a claim token), a permanent enroll error a new claim
 * token re-arms, or demoted with the cloud's scenes still resident (the
 * policy follows the scenes and `set allow_local_network`): the task runs. */
static bool cloud_task_needed(void)
{
    const fos_config_t *config = fos_config();
    if (s_state != FOS_CLOUD_NONE) return true;
    if (config->cloud_url[0] && config->claim_token[0]) return true;
    /* The frame page's Link to cloud: from then on (fos_cloud_link_start). */
    if (s_link_phase != LINK_IDLE) return true;
    return fos_scenes_from_cloud();
}

void fos_cloud_load_stored(void)
{
    static bool loaded = false;
    if (loaded) return;
    loaded = true;
    load_stored_state();
}

esp_err_t fos_cloud_start(void)
{
    static bool armed = false;
    if (s_dispatch_lock == NULL) s_dispatch_lock = xSemaphoreCreateMutex();
    if (s_link_turn == NULL && fos_cloud_link_in_turns()) {
        s_link_turn = xSemaphoreCreateBinary();
        if (s_link_turn) xSemaphoreGive(s_link_turn);
    }
    if (s_task != NULL) return ESP_OK;
    if (!armed) {
        /* Arm the private-network policy here, not in the task: main() brings
         * the render loop up immediately after this call, and an enrolled
         * frame must not get to run even one scene HTTP request in the window
         * before the task is first scheduled. The stored link state is
         * normally loaded long before (app_main, fos_cloud_load_stored); the
         * call here covers a caller that did not. */
        armed = true;
        fos_cloud_load_stored();
        apply_network_policy();
    }
    if (!cloud_task_needed()) return ESP_OK;
    if (xTaskCreate(cloud_task, "fos_cloud", FOS_CLOUD_TASK_STACK, NULL, 3, &s_task) != pdPASS) {
        s_task = NULL;
        ESP_LOGE(TAG, "cloud task start failed");
        return ESP_ERR_NO_MEM;
    }
    return ESP_OK;
}
