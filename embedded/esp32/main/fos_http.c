#include "fos_http.h"
#include "fos_restart.h"
#include "fos_json_guard.h"
#include "fos_url_guard.h"
#include "fos_login_throttle.h"

#include <stdio.h>
#include <stdint.h>
#include <stdlib.h>
#include <string.h>
#include <strings.h>
#include <dirent.h>
#include <sys/stat.h>
#include <sys/time.h>

#include "freertos/FreeRTOS.h"
#include "freertos/task.h"

#include "esp_app_desc.h"
#include "esp_flash.h"
#include "esp_heap_caps.h"
#include "esp_https_server.h"
#include "esp_http_server.h"
#include "esp_log.h"
#include "esp_ota_ops.h"
#include "esp_partition.h"
#include "esp_system.h"
#include "esp_timer.h"
#include "mbedtls/base64.h"

#include "cJSON.h"
#include "fos_assets.h"
#include "fos_assets_sd.h"
#include "fos_cloud_contract_gen.h"
#include "fos_events.h"
#include "fos_events_gen.h"
#include "fos_upload_limits.h"
#include "fos_battery.h"
#include "fos_board.h"
#include "fos_charger.h"
#include "fos_codec.h"
#include "fos_gauge.h"
#include "fos_imu.h"
#include "fos_touch.h"
#include "fos_client.h"
#include "fos_i2c.h"
#include "fos_rtc.h"
#include "fos_cloud.h"
#include "fos_config.h"
#include "fos_rotation.h"
#include "fos_framebuffer.h"
#include "fos_lan_access.h"
#include "fos_mem.h"
#include "fos_scenes.h"
#include "fos_settings.h"
#include "fos_url_guard.h"
#include "fos_wifi.h"
#include "frameos_display.h"
#include "frameos_nim.h"
#include "lwip/sockets.h"

static const char *TAG = "fos_http";

#define FOS_HTTPS_MAX_OPEN_SOCKETS 1
#define FOS_HTTPS_BACKLOG_CONN 1
#define FOS_HTTPS_WARN_INTERNAL_FREE (96 * 1024)
#define FOS_HTTPS_MIN_INTERNAL_FREE (48 * 1024)
#define FOS_HTTPS_MIN_INTERNAL_BLOCK (40 * 1024)
/* The classic ESP32's internal RAM is short (fos_client.c,
 * CLIENT_TASK_STACK_BYTES), and its thin client runs no scene code here. */
#if CONFIG_IDF_TARGET_ESP32
#define FOS_HTTPD_STACK_BYTES (6 * 1024)
#else
#define FOS_HTTPD_STACK_BYTES (11 * 1024)
#endif
#define FOS_HTTP_MUTATION_KEEP_AWAKE_MS (3 * 60 * 1000u)
#define FOS_HTTP_UPLOAD_SCENE_ID_LEN 128

static httpd_handle_t s_http_server = NULL;
static httpd_handle_t s_https_server = NULL;
/* Why 8443 is or is not answering, for `status`: "enabled cert=yes key=yes"
 * said nothing about the server being skipped for heap (a PSRAM-less C3 with
 * ~46 KB free never starts it). */
static const char *s_https_state = "off";
static bool s_portal_mode = false;
static fos_action_cb s_render_cb = NULL;
static fos_action_cb s_ota_cb = NULL;

static esp_err_t scenes_post_handler(httpd_req_t *req);
static esp_err_t scenes_body_post(httpd_req_t *req, bool one);
static void log_http_command(httpd_req_t *req, const char *event_name, size_t body_len);
static void log_http_command_from_path(httpd_req_t *req, size_t body_len);

static void keep_awake_for_http_mutation(void)
{
    fos_client_keep_awake_ms(FOS_HTTP_MUTATION_KEEP_AWAKE_MS);
}

void fos_http_set_actions(fos_action_cb render_now, fos_action_cb ota_now)
{
    s_render_cb = render_now;
    s_ota_cb = ota_now;
}

static bool https_heap_ready(void)
{
    size_t free_internal = heap_caps_get_free_size(MALLOC_CAP_INTERNAL);
    size_t largest_internal = heap_caps_get_largest_free_block(MALLOC_CAP_INTERNAL | MALLOC_CAP_8BIT);
    if (free_internal < FOS_HTTPS_MIN_INTERNAL_FREE ||
        largest_internal < FOS_HTTPS_MIN_INTERNAL_BLOCK) {
        ESP_LOGW(TAG, "https server skipped: internal=%u largest=%u min_internal=%u min_largest=%u",
                 (unsigned)free_internal, (unsigned)largest_internal,
                 (unsigned)FOS_HTTPS_MIN_INTERNAL_FREE,
                 (unsigned)FOS_HTTPS_MIN_INTERNAL_BLOCK);
        return false;
    }
    if (free_internal < FOS_HTTPS_WARN_INTERNAL_FREE) {
        ESP_LOGW(TAG, "starting https server with low internal heap: internal=%u largest=%u",
                 (unsigned)free_internal, (unsigned)largest_internal);
    }
    return true;
}

/* ---------------------------------------------------------------- helpers */

static void url_decode(char *str)
{
    char *out = str;
    for (char *in = str; *in; in++) {
        if (*in == '+') {
            *out++ = ' ';
        } else if (*in == '%' && in[1] && in[2]) {
            char hex[3] = {in[1], in[2], 0};
            *out++ = (char)strtol(hex, NULL, 16);
            in += 2;
        } else {
            *out++ = *in;
        }
    }
    *out = '\0';
}

static bool form_value(const char *body, const char *key, char *out, size_t out_len)
{
    if (httpd_query_key_value(body, key, out, out_len) != ESP_OK) {
        return false;
    }
    url_decode(out);
    return true;
}

static char *json_escape_dup(const char *value)
{
    if (!value) value = "";
    size_t len = strlen(value);
    char *out = malloc(len * 6 + 1);
    if (!out) return NULL;
    char *dst = out;
    for (const unsigned char *p = (const unsigned char *)value; *p; p++) {
        switch (*p) {
            case '\\': *dst++ = '\\'; *dst++ = '\\'; break;
            case '"': *dst++ = '\\'; *dst++ = '"'; break;
            case '\b': *dst++ = '\\'; *dst++ = 'b'; break;
            case '\f': *dst++ = '\\'; *dst++ = 'f'; break;
            case '\n': *dst++ = '\\'; *dst++ = 'n'; break;
            case '\r': *dst++ = '\\'; *dst++ = 'r'; break;
            case '\t': *dst++ = '\\'; *dst++ = 't'; break;
            default:
                if (*p < 0x20) {
                    snprintf(dst, 7, "\\u%04x", *p);
                    dst += 6;
                } else {
                    *dst++ = (char)*p;
                }
                break;
        }
    }
    *dst = '\0';
    return out;
}

static bool copy_request_path(httpd_req_t *req, char *out, size_t out_len)
{
    if (!req || !out || out_len == 0) return false;
    const char *uri = req->uri;
    const char *query = strchr(uri, '?');
    size_t len = query ? (size_t)(query - uri) : strlen(uri);
    if (len >= out_len) return false;
    memcpy(out, uri, len);
    out[len] = '\0';
    return true;
}

static bool json_string_value(const char *json, const char *key, char *out, size_t out_len)
{
    if (!json || !key || !out || out_len == 0) return false;
    out[0] = '\0';

    char pattern[64];
    snprintf(pattern, sizeof(pattern), "\"%s\"", key);
    const char *p = strstr(json, pattern);
    if (!p) return false;
    p = strchr(p + strlen(pattern), ':');
    if (!p) return false;
    p++;
    while (*p == ' ' || *p == '\t' || *p == '\r' || *p == '\n') p++;
    if (*p != '"') return false;
    p++;

    size_t used = 0;
    while (*p && *p != '"' && used + 1 < out_len) {
        if (*p == '\\' && p[1]) p++;
        out[used++] = *p++;
    }
    out[used] = '\0';
    return used > 0;
}

static void current_scene_id(char *out, size_t out_len)
{
    if (!out || out_len == 0) return;
    out[0] = '\0';
    json_string_value(frameos_nim_scene_info_json(), "currentSceneId", out, out_len);
}

static esp_err_t read_request_body(httpd_req_t *req, size_t max_len, bool allow_empty, char **out)
{
    if (!out) return ESP_ERR_INVALID_ARG;
    *out = NULL;
    int total = req->content_len;
    if (total < 0 || (total == 0 && !allow_empty) || (size_t)total > max_len) {
        return ESP_ERR_INVALID_SIZE;
    }
    char *body = fos_big_malloc((size_t)total + 1);
    if (!body) body = malloc((size_t)total + 1);
    if (!body) return ESP_ERR_NO_MEM;
    int received = 0;
    while (received < total) {
        int r = httpd_req_recv(req, body + received, total - received);
        if (r <= 0) {
            free(body);
            return ESP_FAIL;
        }
        received += r;
    }
    body[total] = '\0';
    *out = body;
    return ESP_OK;
}

bool fos_consttime_eq(const char *a, const char *b)
{
    if (!a || !b) return false;
    size_t la = strlen(a);
    size_t lb = strlen(b);
    size_t n = la < lb ? la : lb;
    unsigned int diff = (la != lb);
    for (size_t i = 0; i < n; i++) {
        diff |= (unsigned char)a[i] ^ (unsigned char)b[i];
    }
    return diff == 0;
}

static bool request_auth_header(httpd_req_t *req, char *out, size_t out_len)
{
    size_t len = httpd_req_get_hdr_value_len(req, "Authorization");
    if (!len || len >= out_len) return false;
    return httpd_req_get_hdr_value_str(req, "Authorization", out, out_len) == ESP_OK;
}

static bool admin_auth_configured(const fos_config_t *config)
{
    return config->admin_auth_enabled && config->admin_user[0] && config->admin_pass[0];
}

static bool request_bearer_matches(httpd_req_t *req, const fos_config_t *config)
{
    if (!config->api_key[0]) return false;
    char auth[FOS_STR_LEN + 16];
    if (!request_auth_header(req, auth, sizeof(auth))) return false;
    const char *prefix = "Bearer ";
    size_t prefix_len = strlen(prefix);
    return strncmp(auth, prefix, prefix_len) == 0 && fos_consttime_eq(auth + prefix_len, config->api_key);
}

/* Wrong device logins, counted for the whole device (fos_login_throttle.h).
 * The plain and the TLS server each run a task: a count one short for a
 * moment costs a guess, nothing else. */
static fos_login_throttle_t s_login_throttle;

static int64_t login_clock_s(void)
{
    return esp_timer_get_time() / 1000000;
}

static bool request_basic_matches(httpd_req_t *req, const fos_config_t *config)
{
    if (!admin_auth_configured(config)) return false;

    char auth[384];
    if (!request_auth_header(req, auth, sizeof(auth))) return false;
    const char *prefix = "Basic ";
    size_t prefix_len = strlen(prefix);
    /* Not a device login at all (a plane's Bearer key that did not match):
     * nothing to count. Too many wrong ones: none is looked at. */
    if (strncmp(auth, prefix, prefix_len) != 0 || fos_login_throttled(&s_login_throttle, login_clock_s())) {
        return false;
    }

    char raw[FOS_STR_LEN * 2 + 2];
    snprintf(raw, sizeof(raw), "%s:%s", config->admin_user, config->admin_pass);

    unsigned char encoded[384];
    size_t encoded_len = 0;
    int rc = mbedtls_base64_encode(
        encoded,
        sizeof(encoded) - 1,
        &encoded_len,
        (const unsigned char *)raw,
        strlen(raw));
    if (rc != 0 || encoded_len >= sizeof(encoded)) return false;
    encoded[encoded_len] = '\0';

    bool right = fos_consttime_eq(auth + prefix_len, (const char *)encoded);
    if (!right) fos_login_wrong(&s_login_throttle, login_clock_s());
    return right;
}

static const char *http_method_name(int method)
{
    switch (method) {
        case HTTP_GET: return "GET";
        case HTTP_POST: return "POST";
        case HTTP_PUT: return "PUT";
        case HTTP_DELETE: return "DELETE";
        case HTTP_HEAD: return "HEAD";
        case HTTP_OPTIONS: return "OPTIONS";
        case HTTP_PATCH: return "PATCH";
        default: return "OTHER";
    }
}

static void log_http_denied(httpd_req_t *req, int status)
{
    /* A client polling with stale credentials (a backend or cloud UI retries
     * /logs every few seconds) would otherwise fill the 128-line ring with
     * denials; one line per window is enough to see it happening. */
    static int64_t s_last_denied_us = 0;
    int64_t now_us = esp_timer_get_time();
    if (s_last_denied_us != 0 && now_us - s_last_denied_us < 10 * 1000 * 1000) {
        return;
    }
    s_last_denied_us = now_us;

    char path[272];
    if (!copy_request_path(req, path, sizeof(path))) {
        strlcpy(path, req->uri, sizeof(path));
    }
    char *escaped_path = json_escape_dup(path);
    if (!escaped_path) return;

    char log_line[640];
    snprintf(log_line, sizeof(log_line),
             "{\"event\":\"http:denied\",\"source\":\"esp32\",\"method\":\"%s\","
             "\"path\":\"%s\",\"status\":%d}",
             http_method_name(req->method), escaped_path, status);
    free(escaped_path);
    frameos_nim_log_hook(log_line);
}

/* True when the request came in over the provisioning hotspot. Decided by
 * the address the connection was accepted ON — the soft-AP's own — not by
 * the peer's: a home LAN numbered 192.168.4.0/24 (a common router default)
 * put every station-side client inside the hotspot's range. */
static bool request_from_hotspot(httpd_req_t *req)
{
    int fd = httpd_req_to_sockfd(req);
    if (fd < 0) return false;
    struct sockaddr_storage local;
    socklen_t local_len = sizeof(local);
    if (getsockname(fd, (struct sockaddr *)&local, &local_len) != 0) return false;
    if (local.ss_family == AF_INET) {
        return fos_wifi_addr_is_portal_ap(((struct sockaddr_in *)&local)->sin_addr.s_addr);
    }
#if LWIP_IPV6
    if (local.ss_family == AF_INET6) {
        const struct sockaddr_in6 *l6 = (const struct sockaddr_in6 *)&local;
        const uint8_t *a = (const uint8_t *)&l6->sin6_addr;
        static const uint8_t v4mapped[12] = {0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0xff, 0xff};
        if (memcmp(a, v4mapped, sizeof(v4mapped)) == 0) {
            uint32_t v4;
            memcpy(&v4, a + 12, sizeof(v4));
            return fos_wifi_addr_is_portal_ap(v4);
        }
    }
#endif
    return false;
}

static bool protected_access_allowed(httpd_req_t *req)
{
    fos_config_t *config = fos_config();

    /* Inside the provisioning hotspot the credential is the hotspot itself:
     * a WPA2 passphrase minted per device and shown on the panel (#443), so
     * whoever is on it has physical access, and every secret the GET routes
     * used to carry is write-only now ("" on the way out). Demanding the
     * admin login there on top locked people out of their own frame: the
     * captive-portal browser on a phone cannot show a Basic-auth prompt, so
     * the setup page rendered as a bare "Authentication required", and a
     * forgotten admin password meant a factory reset to change Wi-Fi
     * (2026-09-04, E1002). The LAN side keeps the gate: the portal httpd
     * also serves the station interface for a moment when the stored
     * network answers after all, and that path is not physical access. */
    if (s_portal_mode && request_from_hotspot(req)) return true;
    bool credentials_configured = config->api_key[0] != '\0' || admin_auth_configured(config);
    if (s_portal_mode && !credentials_configured) return true;
    return request_bearer_matches(req, config) || request_basic_matches(req, config);
}

/* The answer to a request protected_access_allowed turned down. What it
 * returns is the send's result, ESP_OK when the refusal went out: it is the
 * handler's return value, never a verdict on access. */
static esp_err_t refuse_protected_access(httpd_req_t *req)
{
    fos_config_t *config = fos_config();
    if (s_portal_mode) {
        log_http_denied(req, 401);
        httpd_resp_set_hdr(req, "WWW-Authenticate", "Basic realm=\"FrameOS\"");
        return httpd_resp_send_err(req, HTTPD_401_UNAUTHORIZED, "Authentication required");
    }

    if (!admin_auth_configured(config)) {
        /* Who reads this has typed the frame's address into a browser and
         * expected the control plane's interface: say what the page is, and
         * give every way to set the login, the cloud included, which has no
         * field for it (the old text sent cloud owners to "the backend"). */
        log_http_denied(req, 403);
        httpd_resp_set_type(req, "text/plain");
        return httpd_resp_send_err(
            req,
            HTTPD_403_FORBIDDEN,
            "This is the frame's setup page (Wi-Fi, panel, SD card). It is locked: no admin login is set. "
            "Scenes and files are managed in FrameOS Cloud or your backend. To open this page, join the frame's "
            "hotspot, set \"Frame setup access\" in the backend, or on the USB console: "
            "set admin_user NAME, set admin_pass PASSWORD, set admin_auth 1");
    }

    if (fos_login_throttled(&s_login_throttle, login_clock_s())) {
        /* Not a 401: a browser would ask for the password again, and the
         * right one is not looked at either until the window is over. */
        log_http_denied(req, 429);
        httpd_resp_set_status(req, "429 Too Many Requests");
        httpd_resp_set_type(req, "text/plain");
        return httpd_resp_sendstr(req, "Too many wrong logins. Try again in five minutes.");
    }

    log_http_denied(req, 401);
    httpd_resp_set_hdr(req, "WWW-Authenticate", "Basic realm=\"FrameOS\"");
    return httpd_resp_send_err(req, HTTPD_401_UNAUTHORIZED, "Authentication required");
}

/* Every protected handler's first line. The refusal returns from the handler
 * whatever sending it returned. The gate used to hand back the send's result
 * as its verdict, ESP_OK once the 401 went out, so every protected handler
 * ran after refusing its request: an unauthenticated asset delete deleted
 * the file while its client read "Authentication required" (2026-10-25),
 * and every other protected route passed the same way. */
#define REQUIRE_PROTECTED_ACCESS() do { \
        if (!protected_access_allowed(req)) return refuse_protected_access(req); \
    } while (0)

esp_err_t fos_http_store_uploaded_scenes_payload(const char *body, size_t len)
{
    const char *payload = body;
    size_t payload_len = len;
    char requested_scene_id[FOS_HTTP_UPLOAD_SCENE_ID_LEN] = "";
    char *owned_payload = NULL;
    cJSON *root = NULL;

    if (body != NULL) {
        const char *first = body;
        while (*first == ' ' || *first == '\n' || *first == '\r' || *first == '\t') {
            first++;
        }
        if (*first == '{' && fos_json_depth_ok(body, strlen(body), FOS_JSON_MAX_DEPTH)) {
            root = cJSON_Parse(body);
        }
    }

    if (root != NULL && cJSON_IsObject(root)) {
        cJSON *scenes = cJSON_GetObjectItem(root, "scenes");
        if (cJSON_IsArray(scenes)) {
            owned_payload = cJSON_PrintUnformatted(scenes);
            if (!owned_payload) {
                cJSON_Delete(root);
                return ESP_ERR_NO_MEM;
            }
            payload = owned_payload;
            payload_len = strlen(owned_payload);
        }

        cJSON *scene_id = cJSON_GetObjectItem(root, "sceneId");
        if (cJSON_IsString(scene_id) && scene_id->valuestring && scene_id->valuestring[0]) {
            if (strlen(scene_id->valuestring) >= sizeof(requested_scene_id)) {
                if (owned_payload) cJSON_free(owned_payload);
                cJSON_Delete(root);
                return ESP_ERR_INVALID_ARG;
            }
            strlcpy(requested_scene_id, scene_id->valuestring, sizeof(requested_scene_id));
        }
    }

    cJSON_Delete(root);
    esp_err_t err = fos_scenes_set_json(payload, payload_len);
    if (err == ESP_OK && requested_scene_id[0]) {
        err = fos_scenes_select(requested_scene_id);
        if (err == ESP_OK) {
            ESP_LOGI(TAG, "uploaded scenes requested scene: %s", requested_scene_id);
        }
    }
    if (owned_payload) cJSON_free(owned_payload);
    return err;
}

static uint32_t partition_size(esp_partition_type_t type, esp_partition_subtype_t subtype,
                               const char *label)
{
    const esp_partition_t *partition = esp_partition_find_first(type, subtype, label);
    return partition ? partition->size : 0;
}

void fos_http_collect_storage_info(fos_storage_info_t *info)
{
    memset(info, 0, sizeof(*info));
    if (esp_flash_get_size(NULL, &info->flash_bytes) != ESP_OK) {
        info->flash_bytes = 0;
    }
    info->nvs_bytes = partition_size(ESP_PARTITION_TYPE_DATA, ESP_PARTITION_SUBTYPE_DATA_NVS, NULL);
    info->otadata_bytes = partition_size(ESP_PARTITION_TYPE_DATA, ESP_PARTITION_SUBTYPE_DATA_OTA, NULL);
    info->phy_bytes = partition_size(ESP_PARTITION_TYPE_DATA, ESP_PARTITION_SUBTYPE_DATA_PHY, NULL);
    info->state_bytes = partition_size(ESP_PARTITION_TYPE_DATA, ESP_PARTITION_SUBTYPE_DATA_SPIFFS, "state");
    info->factory_slot_bytes = partition_size(ESP_PARTITION_TYPE_APP, ESP_PARTITION_SUBTYPE_APP_FACTORY, NULL);

    for (int i = 0; ESP_PARTITION_SUBTYPE_APP_OTA_MIN + i < ESP_PARTITION_SUBTYPE_APP_OTA_MAX; i++) {
        const esp_partition_t *partition = esp_partition_find_first(
            ESP_PARTITION_TYPE_APP, ESP_PARTITION_SUBTYPE_OTA(i), NULL);
        if (!partition) {
            continue;
        }
        info->ota_slots++;
        info->ota_bytes += partition->size;
        if (info->ota_slot_bytes == 0 || partition->size < info->ota_slot_bytes) {
            info->ota_slot_bytes = partition->size;
        }
    }
}

/* ------------------------------------------------------------------ pages */

/* main/setup_page.html, gzipped at build time (main/CMakeLists.txt) and sent
 * as it is: 2.4 KB of flash where the page built here in C took 7.3 KB of
 * strings plus the code that wrote them. Every browser that reaches a
 * frame's setup page (captive-portal helpers included) takes gzip. The
 * values come from GET /api/setup below. */
extern const uint8_t setup_page_html_gz_start[] asm("_binary_setup_page_html_gz_start");
extern const uint8_t setup_page_html_gz_end[] asm("_binary_setup_page_html_gz_end");

static esp_err_t root_get_handler(httpd_req_t *req)
{
    REQUIRE_PROTECTED_ACCESS();

    httpd_resp_set_type(req, "text/html");
    httpd_resp_set_hdr(req, "Content-Encoding", "gzip");
    httpd_resp_set_hdr(req, "Cache-Control", "no-cache");
    return httpd_resp_send(req, (const char *)setup_page_html_gz_start,
                           setup_page_html_gz_end - setup_page_html_gz_start);
}

/* What the setup form shows: the current values and the panel list. Never a
 * secret: the passwords and the API key are write-only fields, and the page
 * only learns whether a Wi-Fi password is saved. */
static esp_err_t setup_get_handler(httpd_req_t *req)
{
    REQUIRE_PROTECTED_ACCESS();

    fos_config_t *config = fos_config();
    char pins[FOS_STR_LEN];
    char sd_pins[FOS_STR_LEN];
    fos_config_format_pins(&config->pins, pins, sizeof(pins));
    fos_config_format_assets_sd_pins(&config->assets_sd, sd_pins, sizeof(sd_pins));

    cJSON *root = cJSON_CreateObject();
    if (!root) return httpd_resp_send_500(req);
    cJSON_AddStringToObject(root, "ssid", config->wifi_ssid);
    cJSON_AddBoolToObject(root, "wifiPassSaved", config->wifi_pass[0] != '\0');
    if (s_portal_mode && request_from_hotspot(req)) {
        /* What the page picks the network from, and how it knows it is on the
         * hotspot (fos_wifi_start_portal scanned as it came up). */
        cJSON *names = cJSON_AddArrayToObject(root, "networks");
        fos_wifi_network_t *networks = fos_big_malloc(FOS_WIFI_SCAN_MAX * sizeof(*networks));
        int count = networks ? fos_wifi_scan_results(networks, FOS_WIFI_SCAN_MAX) : 0;
        for (int i = 0; i < count; i++) cJSON_AddItemToArray(names, cJSON_CreateString(networks[i].ssid));
        free(networks);
    }
    cJSON_AddStringToObject(root, "backend", config->backend_url);
    cJSON_AddBoolToObject(root, "tlsEnable", config->tls_enable);
    cJSON_AddNumberToObject(root, "tlsPort", config->tls_port);
    cJSON_AddBoolToObject(root, "tlsMissing",
                          config->tls_enable && (!config->tls_server_cert[0] || !config->tls_server_key[0]));
    cJSON_AddBoolToObject(root, "adminAuthConfigured", admin_auth_configured(config));
    cJSON_AddBoolToObject(root, "adminAuth", config->admin_auth_enabled);
    cJSON_AddStringToObject(root, "adminUser", config->admin_user);
    cJSON_AddNumberToObject(root, "frameId", config->frame_id);
    cJSON_AddStringToObject(root, "panel", config->panel);
    cJSON *panels = cJSON_AddArrayToObject(root, "panels");
    for (size_t i = 0; panels && i < fos_display_panel_count(); i++) {
        cJSON *row = cJSON_CreateArray();
        if (!row) break;
        cJSON_AddItemToArray(row, cJSON_CreateString(fos_display_panel_name(i)));
        cJSON_AddItemToArray(row, cJSON_CreateNumber(fos_display_panel_width(i)));
        cJSON_AddItemToArray(row, cJSON_CreateNumber(fos_display_panel_height(i)));
        cJSON_AddItemToArray(row, cJSON_CreateNumber((int)fos_display_panel_format(i)));
        cJSON_AddItemToArray(panels, row);
    }
    /* Thin-client rendering exists for boards that cannot run the Nim
     * runtime (no PSRAM: the C3 thin clients). Where the runtime is present
     * and in use the choice is noise — a field left out of the form keeps its
     * current value in the POST handler — so it only shows when it can
     * matter: no runtime in this image, or the frame is already remote. */
    cJSON_AddBoolToObject(root, "renderModeChoice",
                          !frameos_nim_available() || config->render_mode == FOS_RENDER_REMOTE);
    cJSON_AddBoolToObject(root, "renderMode", config->render_mode == FOS_RENDER_REMOTE);
    cJSON_AddBoolToObject(root, "sendLogs", config->server_send_logs);
    cJSON_AddStringToObject(root, "pins", pins);
    cJSON_AddStringToObject(root, "assetsPath", config->assets_path);
    cJSON_AddBoolToObject(root, "sdEnable", config->assets_sd.enabled);
    cJSON_AddStringToObject(root, "sdPins", sd_pins);
    cJSON_AddNumberToObject(root, "sdFreq", config->assets_sd.max_freq_khz);
    cJSON_AddBoolToObject(root, "sdAutoformat", config->assets_sd.autoformat);
    char *json = cJSON_PrintUnformatted(root);
    cJSON_Delete(root);
    if (!json) return httpd_resp_send_500(req);
    httpd_resp_set_type(req, "application/json");
    httpd_resp_set_hdr(req, "Cache-Control", "no-store");
    esp_err_t err = httpd_resp_send(req, json, HTTPD_RESP_USE_STRLEN);
    cJSON_free(json);
    return err;
}

char *fos_http_status_json(void)
{
    fos_config_t *config = fos_config();
    const esp_app_desc_t *app = esp_app_get_description();
    const esp_partition_t *running = esp_ota_get_running_partition();
    char elf_sha[80];
    elf_sha[0] = '\0';
    esp_app_get_elf_sha256(elf_sha, sizeof(elf_sha));
    char pins[FOS_STR_LEN];
    char sd_pins[FOS_STR_LEN];
    fos_config_format_pins(&config->pins, pins, sizeof(pins));
    fos_config_format_assets_sd_pins(&config->assets_sd, sd_pins, sizeof(sd_pins));
    int preview_width = 0, preview_height = 0;
    fos_pixel_format_t preview_format = FOS_PIXEL_1BPP;
    size_t preview_len = 0;
    uint32_t preview_render_count = 0;
    uint32_t render_count = fos_client_render_count();
    int64_t render_ms = fos_client_last_render_ms();
    bool preview_ready = fos_client_snapshot_info(&preview_width, &preview_height, &preview_format,
                                                  &preview_len, &preview_render_count,
                                                  NULL);
    const char *snapshot_mode = fos_client_snapshot_mode();
    bool display_state_ready = fos_client_display_state_ready();
    size_t internal_free = heap_caps_get_free_size(MALLOC_CAP_INTERNAL);
    /* Free bytes on their own mislead: the render that fails at 96000 bytes
     * often does so with six figures free, because none of it is contiguous.
     * Report the largest block next to the total so a log can tell the two
     * apart. */
    size_t internal_largest = heap_caps_get_largest_free_block(MALLOC_CAP_INTERNAL | MALLOC_CAP_8BIT);
    size_t psram_free = heap_caps_get_free_size(MALLOC_CAP_SPIRAM);
    size_t psram_total = heap_caps_get_total_size(MALLOC_CAP_SPIRAM);
    const char *scene_json = frameos_nim_scene_info_json();
    if (!scene_json || !scene_json[0]) scene_json = "{\"loaded\":0,\"available\":0,\"hasScene\":false,\"scenes\":[]}";
    int battery_mv = 0, battery_pct = -1; /* one sample for both fields */
    bool battery_present = fos_battery_present();
    if (battery_present) fos_battery_read(&battery_mv, &battery_pct);
    /* The charger's word on the input, when the board has one to ask — or
     * the fuel gauge's (fos_gauge.c). */
    fos_charger_status_t charger = {0};
    bool charger_present = fos_charger_present() && fos_charger_read(&charger) == ESP_OK;
    fos_gauge_status_t gauge;
    if (!charger_present && fos_gauge_present() && fos_gauge_read(&gauge) == ESP_OK && gauge.present) {
        charger.usb_power = !gauge.discharging;
        charger.charging = gauge.charging;
        charger.charge_done = gauge.full;
        charger_present = true;
    }
    char i2c_summary[160];
    fos_i2c_summary(i2c_summary, sizeof(i2c_summary));
    char *i2c_json = json_escape_dup(i2c_summary);
    fos_storage_info_t storage;
    fos_http_collect_storage_info(&storage);

    char *cloud_url = json_escape_dup(config->cloud_url);
    char *cloud_frame_id = json_escape_dup(fos_cloud_frame_id());
    char *cloud_error = json_escape_dup(fos_cloud_last_error());
    char *app_name = json_escape_dup(app->project_name);
    char *app_version = json_escape_dup(app->version);
    char *idf_version = json_escape_dup(app->idf_ver);
    char *partition = json_escape_dup(running ? running->label : "?");
    char *ip = json_escape_dup(fos_wifi_ip());
    char *panel = json_escape_dup(config->panel);
    /* The preset key ("xteink_x4") is the one field that says which physical
     * board this is; without it a log cannot distinguish a C3 thin client
     * from an S3 with the same panel. NVS-settable, so it gets escaped. */
    char *hardware_preset = json_escape_dup(config->hardware_preset);
    char *board_module = json_escape_dup(fos_board_module(config->hardware_preset));
    char *pins_json = json_escape_dup(pins);
    char *sd_pins_json = json_escape_dup(sd_pins);
    char *assets_path = json_escape_dup(config->assets_path);
    char *backend = json_escape_dup(config->backend_url);
    char *ssid = json_escape_dup(config->wifi_ssid);
    char *nim_info = json_escape_dup(frameos_nim_info());
    /* Why the card is not mounted, verbatim — "0 assets" with no reason is
     * what makes SD problems unanswerable from the panel. */
    char *sd_error = json_escape_dup(fos_assets_sd_last_error());
    if (!app_name || !app_version || !idf_version || !partition || !ip ||
        !panel || !hardware_preset || !board_module ||
        !pins_json || !sd_pins_json || !assets_path || !backend || !ssid || !nim_info ||
        !sd_error || !cloud_url || !cloud_frame_id || !cloud_error) {
        free(app_name); free(app_version); free(idf_version); free(partition); free(ip);
        free(panel); free(hardware_preset); free(board_module);
        free(pins_json); free(sd_pins_json); free(assets_path); free(backend); free(ssid); free(nim_info); free(i2c_json);
        free(sd_error);
        free(cloud_url); free(cloud_frame_id); free(cloud_error);
        return NULL;
    }

    char *json = NULL;
    int len = asprintf(&json,
        "{\"app\":\"%s\",\"version\":\"%s\",\"elfSha256\":\"%s\",\"idf\":\"%s\",\"partition\":\"%s\","
        "\"uptimeSec\":%lld,"
        "\"board\":{\"target\":\"%s\",\"module\":\"%s\",\"display\":\"%s\"},"
        "\"memory\":{\"internalFree\":%u,\"psramFree\":%u,\"psramTotal\":%u,"
        "\"internalLargestBlock\":%u,\"framebufferReserved\":%u},"
        "\"storage\":{\"flashBytes\":%u,\"nvsBytes\":%u,\"otadataBytes\":%u,\"phyBytes\":%u,"
        "\"factorySlotBytes\":%u,\"otaSlots\":%u,\"otaSlotBytes\":%u,\"otaBytes\":%u,"
        "\"stateBytes\":%u},"
        "\"assets\":{\"path\":\"%s\",\"sdEnabled\":%s,\"sdMounted\":%s,\"sdPins\":\"%s\","
        "\"sdMaxFrequencyKHz\":%lu,\"sdCapacityBytes\":%llu,\"sdAutoformat\":%s,"
        "\"sdErrorCode\":\"%s\",\"sdError\":\"%s\"},"
        "\"ota\":{\"supported\":%s,\"slotBytes\":%u},"
        "\"wifi\":{\"state\":%d,\"ip\":\"%s\",\"rssi\":%d,\"timeSynced\":%s},"
        "\"battery\":{\"present\":%s,\"millivolts\":%d,\"percent\":%d,"
        "\"pin\":%d,\"divider\":%.3f,\"enablePin\":%d},"
        "\"charger\":{\"present\":%s,\"usbPower\":%s,\"charging\":%s,\"chargeDone\":%s},"
        "\"led\":{\"pin\":%d,\"type\":\"%s\"},"
        "\"i2c\":{\"buses\":\"%s\",\"rtc\":%s,\"rtcTimeLoaded\":%s,\"climateSensor\":%s,"
        "\"gauge\":%s,\"touch\":%s,\"codecMic\":%s,\"codecSpeaker\":%s,\"imu\":%s,\"autoRotate\":%s},"
        "\"render\":{\"count\":%lu,\"lastMs\":%lld,\"previewReady\":%s,\"previewRenderCount\":%lu,"
        "\"previewWidth\":%d,\"previewHeight\":%d,\"previewFormat\":%d,\"previewBytes\":%u,"
        "\"lastRefreshSkipped\":%s,\"snapshotMode\":\"%s\","
        "\"displayStateReady\":%s,\"panelImageReady\":%s},"
        "\"nim\":{\"info\":\"%s\"},\"scenes\":%s,"
        /* enrollment state only — no claim token, access token, or key */
        "\"cloud\":{\"state\":\"%s\",\"url\":\"%s\",\"frameId\":\"%s\","
        "\"wsConnected\":%s,\"error\":\"%s\"},"
        "\"config\":{\"frameId\":%lu,\"panel\":\"%s\","
        "\"hardwarePreset\":\"%s\",\"renderMode\":\"%s\","
        "\"maxHttpResponseBytes\":%lu,"
        "\"serverSendLogs\":%s,\"tlsEnabled\":%s,\"tlsActive\":%s,\"tlsPort\":%u,"
        "\"deepSleep\":%s,\"wakeSchedule\":%s,\"pins\":\"%s\","
        "\"backendUrl\":\"%s\",\"wifiSsid\":\"%s\"}}",
        app_name, app_version, elf_sha, idf_version, partition,
        esp_timer_get_time() / 1000000,
        fos_board_target(), board_module, panel,
        (unsigned)internal_free, (unsigned)psram_free, (unsigned)psram_total,
        (unsigned)internal_largest, (unsigned)fos_framebuffer_reserved_bytes(),
        (unsigned)storage.flash_bytes, (unsigned)storage.nvs_bytes,
        (unsigned)storage.otadata_bytes, (unsigned)storage.phy_bytes,
        (unsigned)storage.factory_slot_bytes, (unsigned)storage.ota_slots,
        (unsigned)storage.ota_slot_bytes, (unsigned)storage.ota_bytes,
        (unsigned)storage.state_bytes,
        assets_path, config->assets_sd.enabled ? "true" : "false",
        fos_assets_sd_mounted() ? "true" : "false", sd_pins_json,
        (unsigned long)config->assets_sd.max_freq_khz,
        (unsigned long long)fos_assets_sd_capacity_bytes(),
        config->assets_sd.autoformat ? "true" : "false",
        fos_assets_sd_last_error_code(), sd_error,
        storage.ota_slots > 0 ? "true" : "false", (unsigned)storage.ota_slot_bytes,
        (int)fos_wifi_state(), ip, fos_wifi_rssi(),
        fos_wifi_time_synced() ? "true" : "false",
        battery_present ? "true" : "false", battery_mv, battery_pct,
        (int)config->battery_pin, (double)config->battery_divider,
        (int)config->battery_enable_pin,
        charger_present ? "true" : "false", charger.usb_power ? "true" : "false",
        charger.charging ? "true" : "false", charger.charge_done ? "true" : "false",
        (int)config->led_pin, fos_config_led_type_name(config->led_type),
        i2c_json ? i2c_json : "", fos_rtc_present() ? "true" : "false",
        fos_rtc_time_loaded() ? "true" : "false", fos_i2c_present(FOS_I2C_SHT4X) ? "true" : "false",
        fos_gauge_present() ? "true" : "false", fos_touch_present() ? "true" : "false",
        fos_codec_has_mic() ? "true" : "false", fos_codec_has_speaker() ? "true" : "false",
        fos_imu_present() ? "true" : "false", config->auto_rotate ? "true" : "false",
        (unsigned long)render_count, render_ms, preview_ready ? "true" : "false",
        (unsigned long)preview_render_count,
        preview_width, preview_height, (int)preview_format, (unsigned)preview_len,
        fos_client_last_refresh_skipped() ? "true" : "false",
        snapshot_mode,
        display_state_ready ? "true" : "false",
        (render_count > 0 || display_state_ready) ? "true" : "false",
        nim_info, scene_json,
        fos_cloud_state_name(), cloud_url, cloud_frame_id,
        fos_cloud_ws_connected() ? "true" : "false", cloud_error,
        (unsigned long)config->frame_id, panel, hardware_preset,
        config->render_mode == FOS_RENDER_LOCAL ? "local" : "remote",
        (unsigned long)config->max_http_response_bytes,
        config->server_send_logs ? "true" : "false",
        config->tls_enable ? "true" : "false", s_https_server ? "true" : "false", (unsigned)config->tls_port,
        config->deep_sleep ? "true" : "false",
        config->wake_schedule ? "true" : "false",
        pins_json, backend, ssid);
    free(app_name); free(app_version); free(idf_version); free(partition); free(ip);
    free(panel); free(hardware_preset); free(board_module);
    free(pins_json); free(sd_pins_json); free(assets_path); free(backend); free(ssid); free(nim_info); free(i2c_json);
    free(sd_error);
    free(cloud_url); free(cloud_frame_id); free(cloud_error);
    if (len < 0 || !json) {
        free(json);
        return NULL;
    }
    return json;
}

static esp_err_t status_get_handler(httpd_req_t *req)
{
    REQUIRE_PROTECTED_ACCESS();

    char *json = fos_http_status_json();
    if (!json) {
        return httpd_resp_send_500(req);
    }
    httpd_resp_set_type(req, "application/json");
    esp_err_t err = httpd_resp_send(req, json, HTTPD_RESP_USE_STRLEN);
    free(json);
    return err;
}

static const uint8_t PREVIEW_PALETTE_4[] = {
    57, 48, 57, 255, 255, 255, 208, 190, 71, 156, 72, 75,
};

static const uint8_t PREVIEW_PALETTE_7[] = {
    57, 48, 57, 255, 255, 255, 58, 91, 70, 61, 59, 94,
    156, 72, 75, 208, 190, 71, 177, 106, 73,
};

static const uint8_t PREVIEW_PALETTE_SPECTRA6[] = {
    25, 20, 38, 178, 193, 192, 199, 187, 0, 107, 17, 25,
    255, 255, 255, 24, 83, 154, 42, 85, 49,
};

static const uint8_t PREVIEW_PALETTE_BW[] = {
    0, 0, 0, 255, 255, 255,
};

static const uint8_t PREVIEW_PALETTE_BWR[] = {
    0, 0, 0, 255, 255, 255, 156, 72, 75,
};

static const uint8_t PREVIEW_PALETTE_BWY[] = {
    0, 0, 0, 255, 255, 255, 208, 190, 71,
};

static const uint8_t PREVIEW_PALETTE_GRAY4[] = {
    0, 0, 0, 85, 85, 85, 170, 170, 170, 255, 255, 255,
};

static const uint8_t PREVIEW_PALETTE_GRAY16[] = {
    0, 0, 0, 17, 17, 17, 34, 34, 34, 51, 51, 51,
    68, 68, 68, 85, 85, 85, 102, 102, 102, 119, 119, 119,
    136, 136, 136, 153, 153, 153, 170, 170, 170, 187, 187, 187,
    204, 204, 204, 221, 221, 221, 238, 238, 238, 255, 255, 255,
};

static void put_u16le(uint8_t *buf, uint16_t value)
{
    buf[0] = value & 0xFF;
    buf[1] = (value >> 8) & 0xFF;
}

static void put_u32le(uint8_t *buf, uint32_t value)
{
    buf[0] = value & 0xFF;
    buf[1] = (value >> 8) & 0xFF;
    buf[2] = (value >> 16) & 0xFF;
    buf[3] = (value >> 24) & 0xFF;
}

static uint8_t packed_nibble(const uint8_t *buf, int width, int x, int y)
{
    size_t row = ((size_t)width + 1u) / 2u;
    uint8_t value = buf[(size_t)y * row + (size_t)(x >> 1)];
    return (x & 1) ? (value & 0x0F) : (value >> 4);
}

static uint8_t packed_twobit(const uint8_t *buf, int width, int x, int y)
{
    size_t row = ((size_t)width + 3u) / 4u;
    uint8_t value = buf[(size_t)y * row + (size_t)(x >> 2)];
    return (value >> (6 - ((x & 3) * 2))) & 0x03;
}

static const uint8_t *preview_palette(fos_pixel_format_t format, size_t *colors)
{
    switch (format) {
        case FOS_PIXEL_1BPP:
            *colors = 2;
            return PREVIEW_PALETTE_BW;
        case FOS_PIXEL_DUAL_1BPP_RED:
            *colors = 3;
            return PREVIEW_PALETTE_BWR;
        case FOS_PIXEL_DUAL_1BPP_YELLOW:
            *colors = 3;
            return PREVIEW_PALETTE_BWY;
        case FOS_PIXEL_2BPP_GRAY:
            *colors = 4;
            return PREVIEW_PALETTE_GRAY4;
        case FOS_PIXEL_2BPP_BWYR:
            *colors = 4;
            return PREVIEW_PALETTE_4;
        case FOS_PIXEL_4BPP_7COLOR:
            *colors = 7;
            return PREVIEW_PALETTE_7;
        case FOS_PIXEL_4BPP_SPECTRA6:
            *colors = 7;
            return PREVIEW_PALETTE_SPECTRA6;
        case FOS_PIXEL_4BPP_GRAY:
            *colors = 16;
            return PREVIEW_PALETTE_GRAY16;
        default:
            *colors = 2;
            return PREVIEW_PALETTE_BW;
    }
}

static uint8_t preview_palette_index(const uint8_t *buf, int width, int height,
                                     fos_pixel_format_t format, int x, int y)
{
    switch (format) {
        case FOS_PIXEL_1BPP: {
            size_t row = ((size_t)width + 7u) / 8u;
            uint8_t bit = 0x80 >> (x & 7);
            return (buf[(size_t)y * row + (size_t)(x >> 3)] & bit) ? 1 : 0;
        }
        case FOS_PIXEL_DUAL_1BPP_RED:
        case FOS_PIXEL_DUAL_1BPP_YELLOW: {
            size_t row = ((size_t)width + 7u) / 8u;
            size_t plane = row * (size_t)y;
            size_t accent_plane = row * (size_t)height;
            size_t offset = plane + (size_t)(x >> 3);
            uint8_t bit = 0x80 >> (x & 7);
            bool black = (buf[offset] & bit) == 0;
            bool accent = (buf[accent_plane + offset] & bit) == 0;
            if (black) return 0;
            return accent ? 2 : 1;
        }
        case FOS_PIXEL_2BPP_GRAY:
        case FOS_PIXEL_2BPP_BWYR:
            return packed_twobit(buf, width, x, y);
        case FOS_PIXEL_4BPP_7COLOR:
        case FOS_PIXEL_4BPP_SPECTRA6:
        case FOS_PIXEL_4BPP_GRAY:
            return packed_nibble(buf, width, x, y);
        default:
            return 1;
    }
}

/* One BMP row (bottom-up order) of the snapshot, in scene orientation. */
static void preview_bmp_row(const uint8_t *packed, int width, int height,
                            fos_pixel_format_t format, int rotate, int out_width,
                            int out_height, int y, uint16_t bit_count,
                            uint8_t *row, size_t row_stride)
{
    memset(row, 0, row_stride);
    for (int x = 0; x < out_width; x++) {
        /* Scene (x,y) → the panel position the packer put it at (the
         * same mapping embedded_main.panelCoords applies). */
        int px = x, py = y;
        switch (rotate) {
            case 90: px = out_height - 1 - y; py = x; break;
            case 180: px = out_width - 1 - x; py = out_height - 1 - y; break;
            case 270: px = y; py = out_width - 1 - x; break;
            default: break;
        }
        if (bit_count == 24) {
            /* A 16-bit colour panel: the 5/6/5 word widened to BGR bytes,
             * the low bits filled from the high ones so white stays white. */
            const uint8_t *at = packed + ((size_t)py * (size_t)width + (size_t)px) * 2u;
            uint16_t word = (uint16_t)(at[0] | (at[1] << 8));
            uint8_t r5 = (word >> 11) & 0x1F, g6 = (word >> 5) & 0x3F, b5 = word & 0x1F;
            row[(size_t)x * 3u] = (uint8_t)((b5 << 3) | (b5 >> 2));
            row[(size_t)x * 3u + 1u] = (uint8_t)((g6 << 2) | (g6 >> 4));
            row[(size_t)x * 3u + 2u] = (uint8_t)((r5 << 3) | (r5 >> 2));
            continue;
        }
        uint8_t index = preview_palette_index(packed, width, height, format, px, py);
        if (bit_count == 1) {
            if (index & 1u) row[(size_t)x >> 3] |= 0x80 >> (x & 7);
        } else if (x & 1) {
            row[(size_t)x >> 1] |= index & 0x0F;
        } else {
            row[(size_t)x >> 1] |= (index & 0x0F) << 4;
        }
    }
}

/* A snapshot this size or smaller is copied out before it streams. */
#define PREVIEW_COPY_MAX_BYTES (256u * 1024u)

esp_err_t fos_http_preview_bmp_stream(const fos_preview_sink_t *sink, void *ctx,
                                      uint32_t lock_timeout_ms,
                                      char *scene_id, size_t scene_id_len)
{
    if (!sink || !sink->write) return ESP_ERR_INVALID_ARG;
    int width = 0, height = 0;
    fos_pixel_format_t format = FOS_PIXEL_1BPP;
    size_t packed_len = 0;
    const uint8_t *packed = NULL;
    /* Is there anything at all? Cheap, and it tells NOT_FOUND from TIMEOUT. */
    if (!fos_client_snapshot_info(&width, &height, &format, &packed_len, NULL, NULL) ||
        width <= 0 || height <= 0 || packed_len == 0) {
        return ESP_ERR_NOT_FOUND;
    }
    if (!fos_client_snapshot_acquire(lock_timeout_ms, &packed, &width, &height, &format,
                                     &packed_len)) {
        return ESP_ERR_TIMEOUT;
    }
    /* The snapshot is a buffer the next render draws in: an LCD's frame
     * buffer, an e-paper panel's packed picture (on a sixteen-grey one the
     * canvas itself). Holding it for as long as a slow socket streams held
     * that render back: a one-second clock on a reTerminal Sticky waited 1.3
     * to 4.3 s for the picture push (2026-11-10). Copied out and let go where
     * the copy is cheap; otherwise held one row at a time, and a render that
     * took the buffer back meanwhile ends the stream (the push tries again). */
    uint8_t *own = NULL;
    if (fos_display_is_lcd() || packed_len <= PREVIEW_COPY_MAX_BYTES) {
        own = fos_big_malloc(packed_len);
        if (own) {
            memcpy(own, packed, packed_len);
            packed = own;
        }
    }
    const uint32_t taken = fos_client_snapshot_render_count_locked();
    fos_client_snapshot_release();

    /* The packed snapshot is in PANEL orientation (the packers rotate while
     * packing); previews are served in SCENE orientation like the Pi's, so
     * the UI never shows a sideways image on rotated frames. */
    int rotate = fos_rotation();
    int out_width = (rotate == 90 || rotate == 270) ? height : width;
    int out_height = (rotate == 90 || rotate == 270) ? width : height;

    /* Palette-indexed BMPs for the e-paper formats; a colour LCD's 5/6/5
     * snapshot goes out as 24-bit BGR, which every reader (the backend's
     * Pillow, the browser the cloud hands it to) takes without a mask table. */
    uint16_t bit_count = format == FOS_PIXEL_1BPP ? 1 : format == FOS_PIXEL_RGB565 ? 24 : 4;
    size_t palette_entries = bit_count == 1 ? 2 : bit_count == 24 ? 0 : 16;
    size_t row_payload = (((size_t)out_width * bit_count) + 7u) / 8u;
    size_t row_stride = (row_payload + 3u) & ~3u;
    size_t pixel_bytes = row_stride * (size_t)out_height;
    size_t palette_bytes = palette_entries * 4u;
    if (pixel_bytes > UINT32_MAX - 54u - palette_bytes) {
        free(own);
        return ESP_ERR_INVALID_SIZE;
    }
    size_t bmp_len = 54u + palette_bytes + pixel_bytes;

    uint8_t header[54u + 16u * 4u];
    memset(header, 0, sizeof(header));
    header[0] = 'B'; header[1] = 'M';
    put_u32le(&header[2], (uint32_t)bmp_len);
    put_u32le(&header[10], (uint32_t)(54u + palette_bytes));
    put_u32le(&header[14], 40);
    put_u32le(&header[18], (uint32_t)out_width);
    put_u32le(&header[22], (uint32_t)out_height);
    put_u16le(&header[26], 1);
    put_u16le(&header[28], bit_count);
    put_u32le(&header[34], (uint32_t)pixel_bytes);
    put_u32le(&header[46], (uint32_t)palette_entries);
    put_u32le(&header[50], (uint32_t)palette_entries);

    uint8_t *palette = header + 54u;
    memset(palette, 255, palette_bytes);
    size_t colors = 0;
    const uint8_t *rgb = palette_entries ? preview_palette(format, &colors) : NULL;
    for (size_t i = 0; i < palette_entries; i++) {
        size_t src = i < colors ? i : 1;
        palette[i * 4u] = rgb[src * 3u + 2u];
        palette[i * 4u + 1u] = rgb[src * 3u + 1u];
        palette[i * 4u + 2u] = rgb[src * 3u];
        palette[i * 4u + 3u] = 0;
    }

    if (scene_id && scene_id_len > 0) {
        current_scene_id(scene_id, scene_id_len);
    }

    uint8_t *row = malloc(row_stride);
    if (!row) {
        free(own);
        return ESP_ERR_NO_MEM;
    }
    if (sink->begin) sink->begin(ctx, bmp_len);
    bool superseded = false;
    bool ok = sink->write(ctx, header, 54u + palette_bytes);
    for (int y = out_height - 1; ok && y >= 0; y--) {
        if (own) {
            preview_bmp_row(packed, width, height, format, rotate, out_width, out_height, y,
                            bit_count, row, row_stride);
        } else {
            const uint8_t *now = NULL;
            size_t now_len = 0;
            if (!fos_client_snapshot_acquire(lock_timeout_ms, &now, NULL, NULL, NULL, &now_len)) {
                /* Let go (a render lent the panel buffer it was, as on a
                 * 16-grey board: snapshot_before_lend) or held past the
                 * timeout by a render: a newer picture is on its way either
                 * way. It read as a failure, "UNKNOWN ERROR, HTTP 0", every
                 * 10 s under the E1003's clock (523 in a bench run). */
                superseded = true;
                ok = false;
                break;
            }
            bool same = now == packed && now_len == packed_len &&
                        fos_client_snapshot_render_count_locked() == taken;
            if (same) {
                preview_bmp_row(packed, width, height, format, rotate, out_width, out_height, y,
                                bit_count, row, row_stride);
            }
            fos_client_snapshot_release();
            if (!same) {
                superseded = true;
                ok = false;
                break;
            }
        }
        ok = sink->write(ctx, row, row_stride);
    }
    free(row);
    free(own);
    if (superseded) return ESP_ERR_INVALID_STATE;
    return ok ? ESP_OK : ESP_FAIL;
}

/* The whole BMP in one heap buffer, for callers that need it contiguous (the
 * USB `usb_api image` reply). Built by the streaming path: the framebuffer
 * itself is never copied. */
typedef struct {
    uint8_t *buf;
    size_t cap;
    size_t used;
    bool failed;
} preview_collect_t;

static void preview_collect_begin(void *ctx, size_t total)
{
    preview_collect_t *c = (preview_collect_t *)ctx;
    c->buf = fos_big_malloc(total);
    if (!c->buf) c->buf = malloc(total);
    c->cap = c->buf ? total : 0;
    c->used = 0;
    c->failed = c->buf == NULL;
}

static bool preview_collect_write(void *ctx, const uint8_t *data, size_t len)
{
    preview_collect_t *c = (preview_collect_t *)ctx;
    if (!c->buf || c->used + len > c->cap) {
        c->failed = true;
        return false;
    }
    memcpy(c->buf + c->used, data, len);
    c->used += len;
    return true;
}

esp_err_t fos_http_preview_bmp_alloc(uint8_t **out, size_t *out_len, char *scene_id, size_t scene_id_len)
{
    if (out) *out = NULL;
    if (out_len) *out_len = 0;
    if (!out || !out_len) return ESP_ERR_INVALID_ARG;
    preview_collect_t collect = {0};
    static const fos_preview_sink_t sink = {
        .begin = preview_collect_begin,
        .write = preview_collect_write,
    };
    esp_err_t err = fos_http_preview_bmp_stream(&sink, &collect, 10000, scene_id, scene_id_len);
    if (err == ESP_FAIL && collect.failed && !collect.buf) err = ESP_ERR_NO_MEM;
    if (err != ESP_OK) {
        free(collect.buf);
        return err;
    }
    *out = collect.buf;
    *out_len = collect.used;
    return ESP_OK;
}

/* httpd chunked send as a preview sink. */
static bool preview_httpd_write(void *ctx, const uint8_t *data, size_t len)
{
    httpd_req_t *req = (httpd_req_t *)ctx;
    return httpd_resp_send_chunk(req, (const char *)data, (ssize_t)len) == ESP_OK;
}

static esp_err_t preview_bmp_handler(httpd_req_t *req)
{
    REQUIRE_PROTECTED_ACCESS();

    char scene_id[128];
    scene_id[0] = '\0';
    int width = 0, height = 0;
    fos_pixel_format_t format = FOS_PIXEL_1BPP;
    size_t packed_len = 0;
    if (!fos_client_snapshot_info(&width, &height, &format, &packed_len, NULL, NULL)) {
        const char *reason = strcmp(fos_client_snapshot_mode(), "hash-only") == 0
            ? "panel image is rendered, but preview snapshot was not retained"
            : "no preview rendered yet";
        return httpd_resp_send_err(req, HTTPD_404_NOT_FOUND, reason);
    }
    /* Headers go out before the first chunk, so the scene id has to be read
     * up front; the stream re-reads it under the lock (same value). */
    current_scene_id(scene_id, sizeof(scene_id));
    httpd_resp_set_type(req, "image/bmp");
    httpd_resp_set_hdr(req, "Cache-Control", "no-store");
    if (scene_id[0]) {
        httpd_resp_set_hdr(req, "X-Scene-Id", scene_id);
    }
    static const fos_preview_sink_t sink = { .begin = NULL, .write = preview_httpd_write };
    esp_err_t err = fos_http_preview_bmp_stream(&sink, req, 10000, NULL, 0);
    if (err == ESP_ERR_NOT_FOUND) {
        return httpd_resp_send_err(req, HTTPD_404_NOT_FOUND, "no preview rendered yet");
    }
    if (err == ESP_ERR_TIMEOUT) {
        return httpd_resp_send_err(req, HTTPD_500_INTERNAL_SERVER_ERROR, "preview busy (rendering)");
    }
    if (err == ESP_ERR_INVALID_SIZE) {
        return httpd_resp_send_err(req, HTTPD_500_INTERNAL_SERVER_ERROR, "preview too large");
    }
    if (err != ESP_OK) {
        return err;
    }
    return httpd_resp_send_chunk(req, NULL, 0);
}

static esp_err_t setup_post_handler(httpd_req_t *req)
{
    REQUIRE_PROTECTED_ACCESS();

    int total = req->content_len;
    if (total <= 0 || total > 2048) {
        return httpd_resp_send_err(req, HTTPD_400_BAD_REQUEST, "bad length");
    }
    char *body = malloc(total + 1);
    if (!body) return httpd_resp_send_500(req);
    int received = 0;
    while (received < total) {
        int r = httpd_req_recv(req, body + received, total - received);
        if (r <= 0) {
            free(body);
            return httpd_resp_send_err(req, HTTPD_400_BAD_REQUEST, "recv failed");
        }
        received += r;
    }
    body[total] = '\0';

    fos_config_t *config = fos_config();
    char value[FOS_URL_LEN];
    bool next_admin_auth_enabled = config->admin_auth_enabled;
    char next_admin_user[FOS_STR_LEN];
    char next_admin_pass[FOS_STR_LEN];
    strlcpy(next_admin_user, config->admin_user, sizeof(next_admin_user));
    strlcpy(next_admin_pass, config->admin_pass, sizeof(next_admin_pass));
    if (form_value(body, "admin_auth", value, sizeof(value))) next_admin_auth_enabled = atoi(value) != 0;
    if (form_value(body, "admin_user", value, sizeof(value))) strlcpy(next_admin_user, value, sizeof(next_admin_user));
    if (form_value(body, "admin_pass", value, sizeof(value)) && value[0]) {
        strlcpy(next_admin_pass, value, sizeof(next_admin_pass));
    }
    if (next_admin_auth_enabled && (!next_admin_user[0] || !next_admin_pass[0])) {
        free(body);
        return httpd_resp_send_err(req, HTTPD_400_BAD_REQUEST, "admin username and password required");
    }
    /* The console's rules for the same keys (fos_console.c cmd_set), checked
     * before anything is written. The form posts every field back, so a
     * value that is merely unchanged — a panel this firmware no longer
     * compiles in, an old mount point — must not block saving the Wi-Fi. */
    if (form_value(body, "panel", value, sizeof(value)) &&
        strcmp(value, config->panel) != 0 && !fos_display_panel_known(value)) {
        free(body);
        return httpd_resp_send_err(req, HTTPD_400_BAD_REQUEST, "unknown panel");
    }
    if (form_value(body, "assets_path", value, sizeof(value)) &&
        strcmp(value, config->assets_path) != 0 && !fos_assets_mount_point_valid(value)) {
        free(body);
        return httpd_resp_send_err(req, HTTPD_400_BAD_REQUEST,
                                   "bad assets path: an absolute mount point of at most 15 bytes "
                                   "outside /state and /dev, e.g. /srv/assets");
    }

    if (form_value(body, "ssid", value, sizeof(value)) && strcmp(value, config->wifi_ssid) != 0) {
        strlcpy(config->wifi_ssid, value, sizeof(config->wifi_ssid));
        /* Another network: the saved password was the old one's. */
        config->wifi_pass[0] = '\0';
    }
    if (form_value(body, "pass", value, sizeof(value)) && value[0]) {
        strlcpy(config->wifi_pass, value, sizeof(config->wifi_pass));
    }
    if (form_value(body, "backend", value, sizeof(value))) strlcpy(config->backend_url, value, sizeof(config->backend_url));
    if (form_value(body, "tls_enable", value, sizeof(value))) config->tls_enable = atoi(value) != 0;
    if (form_value(body, "tls_port", value, sizeof(value))) {
        long port = strtol(value, NULL, 10);
        if (port >= 1 && port <= 65535) config->tls_port = (uint16_t)port;
    }
    if (form_value(body, "api_key", value, sizeof(value)) && value[0]) {
        strlcpy(config->api_key, value, sizeof(config->api_key));
    }
    config->admin_auth_enabled = next_admin_auth_enabled;
    strlcpy(config->admin_user, next_admin_user, sizeof(config->admin_user));
    strlcpy(config->admin_pass, next_admin_pass, sizeof(config->admin_pass));
    if (form_value(body, "frame_id", value, sizeof(value))) config->frame_id = strtoul(value, NULL, 10);
    if (form_value(body, "panel", value, sizeof(value))) strlcpy(config->panel, value, sizeof(config->panel));
    if (form_value(body, "render_mode", value, sizeof(value))) config->render_mode = atoi(value) ? FOS_RENDER_REMOTE : FOS_RENDER_LOCAL;
    if (form_value(body, "server_send_logs", value, sizeof(value))) config->server_send_logs = atoi(value) != 0;
    if (form_value(body, "pins", value, sizeof(value))) fos_config_parse_pins(value, &config->pins);
    if (form_value(body, "assets_path", value, sizeof(value))) strlcpy(config->assets_path, value, sizeof(config->assets_path));
    if (form_value(body, "assets_sd_enable", value, sizeof(value))) config->assets_sd.enabled = atoi(value) != 0;
    if (form_value(body, "assets_sd_pins", value, sizeof(value))) fos_config_parse_assets_sd_pins(value, &config->assets_sd);
    if (form_value(body, "assets_sd_autoformat", value, sizeof(value))) config->assets_sd.autoformat = atoi(value) != 0;
    if (form_value(body, "assets_sd_freq", value, sizeof(value))) {
        uint32_t freq = strtoul(value, NULL, 10);
        if (freq >= 400 && freq <= 40000) config->assets_sd.max_freq_khz = freq;
    }
    free(body);

    esp_err_t err = fos_config_save();
    if (err != ESP_OK) {
        return httpd_resp_send_err(req, HTTPD_500_INTERNAL_SERVER_ERROR, "save failed");
    }
    httpd_resp_set_type(req, "text/html");
    httpd_resp_send(req, "<meta charset=utf-8><meta name=viewport content=width=device-width>"
                    "<h1>Saved</h1><p>The frame restarts and joins the network. You can close this page.", HTTPD_RESP_USE_STRLEN);
    ESP_LOGI(TAG, "configuration saved via portal, rebooting");
    vTaskDelay(pdMS_TO_TICKS(500));
    fos_restart_notice("Restarting...");
    esp_restart();
    return ESP_OK;
}

static esp_err_t action_handler(httpd_req_t *req)
{
    REQUIRE_PROTECTED_ACCESS();
    keep_awake_for_http_mutation();

    fos_action_cb cb = (fos_action_cb)req->user_ctx;
    if (!cb) {
        return httpd_resp_send_err(req, HTTPD_404_NOT_FOUND, "action not available");
    }
    log_http_command_from_path(req, 0);
    cb();
    httpd_resp_set_type(req, "application/json");
    return httpd_resp_send(req, "{\"ok\":true}", HTTPD_RESP_USE_STRLEN);
}

static esp_err_t scenes_get_handler(httpd_req_t *req)
{
    REQUIRE_PROTECTED_ACCESS();

    const char *json = frameos_nim_scene_info_json();
    if (!json || !json[0]) {
        json = "{\"loaded\":0,\"available\":0,\"hasScene\":false,\"scenes\":[]}";
    }
    httpd_resp_set_type(req, "application/json");
    return httpd_resp_sendstr(req, json);
}

static esp_err_t scene_state_get_handler(httpd_req_t *req)
{
    REQUIRE_PROTECTED_ACCESS();

    const char *json = frameos_nim_scene_state_json();
    if (!json || !json[0]) {
        json = "{}";
    }
    httpd_resp_set_type(req, "application/json");
    return httpd_resp_sendstr(req, json);
}

static esp_err_t state_alias_get_handler(httpd_req_t *req)
{
    REQUIRE_PROTECTED_ACCESS();

    const char *state_json = frameos_nim_scene_state_json();
    if (!state_json || !state_json[0]) state_json = "{}";
    char scene_id[128];
    current_scene_id(scene_id, sizeof(scene_id));
    char *scene = json_escape_dup(scene_id);
    if (!scene) return httpd_resp_send_500(req);

    char *json = NULL;
    int len = asprintf(&json, "{\"sceneId\":\"%s\",\"state\":%s}", scene, state_json);
    free(scene);
    if (len < 0 || !json) return httpd_resp_send_500(req);
    httpd_resp_set_type(req, "application/json");
    esp_err_t err = httpd_resp_send(req, json, len);
    free(json);
    return err;
}

static esp_err_t states_alias_get_handler(httpd_req_t *req)
{
    REQUIRE_PROTECTED_ACCESS();

    const char *state_json = frameos_nim_scene_state_json();
    if (!state_json || !state_json[0]) state_json = "{}";
    char scene_id[128];
    current_scene_id(scene_id, sizeof(scene_id));
    char *scene = json_escape_dup(scene_id);
    if (!scene) return httpd_resp_send_500(req);

    char *json = NULL;
    int len;
    if (scene_id[0]) {
        len = asprintf(&json, "{\"sceneId\":\"%s\",\"states\":{\"%s\":%s}}",
                       scene, scene, state_json);
    } else {
        len = asprintf(&json, "{\"sceneId\":\"\",\"states\":{}}");
    }
    free(scene);
    if (len < 0 || !json) return httpd_resp_send_500(req);
    httpd_resp_set_type(req, "application/json");
    esp_err_t err = httpd_resp_send(req, json, len);
    free(json);
    return err;
}

static esp_err_t uploaded_scenes_get_handler(httpd_req_t *req)
{
    REQUIRE_PROTECTED_ACCESS();

    const char *json = frameos_nim_scene_info_json();
    if (!json || !json[0]) {
        json = "{\"loaded\":0,\"available\":0,\"hasScene\":false,\"scenes\":[]}";
    }
    char *payload = NULL;
    int len = asprintf(&payload, "{\"scenes\":%s}", json);
    if (len < 0 || !payload) return httpd_resp_send_500(req);
    httpd_resp_set_type(req, "application/json");
    esp_err_t err = httpd_resp_send(req, payload, len);
    free(payload);
    return err;
}

static esp_err_t ping_get_handler(httpd_req_t *req)
{
    httpd_resp_set_type(req, "text/plain");
    return httpd_resp_send(req, "pong", HTTPD_RESP_USE_STRLEN);
}

static esp_err_t api_apps_get_handler(httpd_req_t *req)
{
    REQUIRE_PROTECTED_ACCESS();

    httpd_resp_set_type(req, "application/json");
    return httpd_resp_send(req, "{\"apps\":[]}", HTTPD_RESP_USE_STRLEN);
}

static esp_err_t frame_api_ping_get_handler(httpd_req_t *req)
{
    REQUIRE_PROTECTED_ACCESS();

    httpd_resp_set_type(req, "application/json");
    return httpd_resp_send(req,
        "{\"ok\":true,\"mode\":\"http\",\"target\":\"frame\","
        "\"elapsed_ms\":0,\"status\":200,\"message\":\"pong\"}",
        HTTPD_RESP_USE_STRLEN);
}

static esp_err_t send_cjson_response(httpd_req_t *req, cJSON *root)
{
    char *json = cJSON_PrintUnformatted(root);
    if (!json) {
        return httpd_resp_send_500(req);
    }
    httpd_resp_set_type(req, "application/json");
    esp_err_t err = httpd_resp_send(req, json, HTTPD_RESP_USE_STRLEN);
    cJSON_free(json);
    return err;
}

static cJSON *frame_api_stored_scenes_json(void)
{
    size_t len = 0;
    char *stored = fos_scenes_json_copy(&len);
    cJSON *scenes = stored ? cJSON_Parse(stored) : NULL;
    free(stored);
    if (!cJSON_IsArray(scenes)) {
        cJSON_Delete(scenes);
        scenes = cJSON_CreateArray();
    }
    return scenes;
}

static cJSON *frame_api_frame_json(void)
{
    fos_config_t *config = fos_config();
    cJSON *frame = cJSON_CreateObject();
    if (!frame) return NULL;

    char fallback_name[32];
    snprintf(fallback_name, sizeof(fallback_name), "frame %lu", (unsigned long)config->frame_id);
    char device[160];
    snprintf(device, sizeof(device), "waveshare.%s", config->panel[0] ? config->panel : "none");
    int width = fos_display_present() ? fos_display_width() : 800;
    int height = fos_display_present() ? fos_display_height() : 480;

    cJSON_AddNumberToObject(frame, "id", config->frame_id);
    cJSON_AddNumberToObject(frame, "project_id", 0);
    cJSON_AddStringToObject(frame, "name", config->hostname[0] ? config->hostname : fallback_name);
    cJSON_AddStringToObject(frame, "mode", "embedded");
    cJSON_AddStringToObject(frame, "frame_host", fos_wifi_ip());
    cJSON_AddNumberToObject(frame, "frame_port", 80);
    cJSON_AddStringToObject(frame, "frame_access_key", "");
    cJSON_AddStringToObject(frame, "frame_access", "private");

    cJSON *admin = cJSON_CreateObject();
    cJSON_AddBoolToObject(admin, "enabled", config->admin_auth_enabled);
    cJSON_AddStringToObject(admin, "user", config->admin_user);
    /* Write-only fields (docs/api-triality.md): the admin password, the TLS
     * private key, the backend API key and the Wi-Fi passphrase are accepted
     * on POST and never read back. The backend↔frame hop is plain HTTP by
     * default, so anyone on the WPA2 network could otherwise read them from
     * a captured request; the backend keeps its own copy and treats "" from
     * the device as "unchanged" (frame_sync.py). */
    cJSON_AddStringToObject(admin, "pass", "");
    cJSON_AddItemToObject(frame, "frame_admin_auth", admin);

    cJSON *https = cJSON_CreateObject();
    cJSON_AddBoolToObject(https, "enable", config->tls_enable);
    cJSON_AddNumberToObject(https, "port", config->tls_port ? config->tls_port : 8443);
    cJSON_AddBoolToObject(https, "expose_only_port", true);
    cJSON *certs = cJSON_CreateObject();
    cJSON_AddStringToObject(certs, "server", config->tls_server_cert);
    cJSON_AddStringToObject(certs, "server_key", "");
    cJSON_AddStringToObject(certs, "client_ca", "");
    cJSON_AddItemToObject(https, "certs", certs);
    cJSON_AddNullToObject(https, "server_cert_not_valid_after");
    cJSON_AddNullToObject(https, "client_ca_cert_not_valid_after");
    cJSON_AddItemToObject(frame, "https_proxy", https);

    cJSON_AddStringToObject(frame, "ssh_user", "");
    cJSON_AddStringToObject(frame, "ssh_pass", "");
    cJSON_AddNumberToObject(frame, "ssh_port", 22);
    cJSON_AddItemToObject(frame, "ssh_keys", cJSON_CreateArray());
    cJSON_AddStringToObject(frame, "server_host", config->backend_url);
    cJSON_AddNumberToObject(frame, "server_port", 0);
    cJSON_AddStringToObject(frame, "server_api_key", "");
    cJSON_AddBoolToObject(frame, "server_send_logs", config->server_send_logs);
    cJSON_AddStringToObject(frame, "status", "online");
    cJSON_AddBoolToObject(frame, "archived", false);
    cJSON_AddNullToObject(frame, "version");
    cJSON_AddNumberToObject(frame, "width", width);
    cJSON_AddNumberToObject(frame, "height", height);
    cJSON_AddStringToObject(frame, "device", device);

    cJSON *device_config = cJSON_CreateObject();
    cJSON_AddStringToObject(device_config, "renderMode",
                            config->render_mode == FOS_RENDER_REMOTE ? "remote" : "local");
    cJSON_AddItemToObject(frame, "device_config", device_config);

    cJSON_AddNullToObject(frame, "color");
    cJSON_AddNullToObject(frame, "timezone");
    cJSON_AddNullToObject(frame, "timezone_updater");
    cJSON_AddNumberToObject(frame, "metrics_interval", 60);
    cJSON_AddNumberToObject(frame, "max_http_response_bytes", config->max_http_response_bytes);
    cJSON_AddStringToObject(frame, "scaling_mode", config->scaling_mode);
    /* Thousandths in the config; 0 = automatic. */
    cJSON_AddNumberToObject(frame, "render_scale", config->render_scale_milli / 1000.0);
    cJSON_AddBoolToObject(frame, "frame_settings_on_screen", config->frame_settings_on_screen);
    cJSON_AddNumberToObject(frame, "rotate", fos_config()->rotate);
    cJSON_AddStringToObject(frame, "flip", "");
    cJSON_AddItemToObject(frame, "scenes", frame_api_stored_scenes_json());
    cJSON_AddBoolToObject(frame, "debug", false);
    cJSON_AddNullToObject(frame, "last_log_at");
    cJSON_AddStringToObject(frame, "log_to_file", "");
    cJSON_AddStringToObject(frame, "assets_path", config->assets_path);
    cJSON_AddBoolToObject(frame, "save_assets", false);
    cJSON_AddStringToObject(frame, "upload_fonts", "");
    cJSON_AddNullToObject(frame, "reboot");

    cJSON *schedule = cJSON_CreateObject();
    cJSON_AddItemToObject(schedule, "events", cJSON_CreateArray());
    cJSON_AddItemToObject(frame, "schedule", schedule);

    cJSON *buttons = cJSON_CreateArray();
    for (size_t i = 0; i < config->gpio_button_count; i++) {
        cJSON *button = cJSON_CreateObject();
        cJSON_AddNumberToObject(button, "pin", config->gpio_buttons[i].pin);
        cJSON_AddStringToObject(button, "label", config->gpio_buttons[i].label);
        cJSON_AddItemToArray(buttons, button);
    }
    cJSON_AddItemToObject(frame, "gpio_buttons", buttons);

    cJSON *network = cJSON_CreateObject();
    cJSON_AddStringToObject(network, "wifiSSID", config->wifi_ssid);
    cJSON_AddStringToObject(network, "wifiPassword", "");
    cJSON_AddItemToObject(frame, "network", network);

    cJSON_AddItemToObject(frame, "agent", cJSON_CreateObject());
    cJSON_AddItemToObject(frame, "mountpoints", cJSON_CreateObject());
    cJSON_AddItemToObject(frame, "error_behavior", cJSON_CreateObject());
    cJSON_AddItemToObject(frame, "palette", cJSON_CreateObject());
    cJSON_AddNullToObject(frame, "buildroot");
    cJSON_AddItemToObject(frame, "embedded", cJSON_CreateObject());
    cJSON_AddNullToObject(frame, "rpios");
    cJSON_AddItemToObject(frame, "terminal_history", cJSON_CreateArray());
    cJSON_AddNullToObject(frame, "last_successful_deploy");
    cJSON_AddNullToObject(frame, "last_successful_deploy_at");
    return frame;
}

static esp_err_t frame_api_frame_payload(httpd_req_t *req, bool list)
{
    cJSON *root = cJSON_CreateObject();
    if (!root) return httpd_resp_send_500(req);
    cJSON *frame = frame_api_frame_json();
    if (!frame) {
        cJSON_Delete(root);
        return httpd_resp_send_500(req);
    }
    if (list) {
        cJSON *frames = cJSON_CreateArray();
        cJSON_AddItemToArray(frames, frame);
        cJSON_AddItemToObject(root, "frames", frames);
    } else {
        cJSON_AddItemToObject(root, "frame", frame);
    }
    esp_err_t err = send_cjson_response(req, root);
    cJSON_Delete(root);
    return err;
}

static esp_err_t frames_get_handler(httpd_req_t *req)
{
    REQUIRE_PROTECTED_ACCESS();

    return frame_api_frame_payload(req, true);
}

static esp_err_t frame_detail_get_handler(httpd_req_t *req)
{
    REQUIRE_PROTECTED_ACCESS();

    return frame_api_frame_payload(req, false);
}

static bool json_bool_item(const cJSON *item, bool fallback)
{
    if (cJSON_IsBool(item)) return cJSON_IsTrue(item);
    if (cJSON_IsNumber(item)) return item->valueint != 0;
    return fallback;
}

static bool json_copy_string_item(const cJSON *object, const char *key, char *out, size_t out_len)
{
    const cJSON *item = cJSON_GetObjectItem(object, key);
    if (!cJSON_IsString(item) || !item->valuestring) return false;
    strlcpy(out, item->valuestring, out_len);
    return true;
}

/* A write-only secret: the GET side serves "" for it, so an editor that
 * round-trips the payload sends "" back, and that must mean "keep what is
 * stored" rather than "clear it". Clearing goes through the specific route
 * (admin auth is disabled with `enabled: false`; Wi-Fi is re-set from the
 * console / portal with `set wifi`). */
static bool json_copy_secret_item(const cJSON *object, const char *key, char *out, size_t out_len)
{
    const cJSON *item = cJSON_GetObjectItem(object, key);
    if (!cJSON_IsString(item) || !item->valuestring || !item->valuestring[0]) return false;
    strlcpy(out, item->valuestring, out_len);
    return true;
}

static bool json_u32_item(const cJSON *object, const char *key, uint32_t *out)
{
    const cJSON *item = cJSON_GetObjectItem(object, key);
    if (!cJSON_IsNumber(item) || item->valuedouble < 0) return false;
    *out = (uint32_t)item->valuedouble;
    return true;
}

/* The frame form's three fields (server_host, server_port, server_scheme —
 * docs/server-address-fixtures.json) become the one backend URL this
 * firmware keeps. A host that already is a URL is taken whole; otherwise the
 * scheme is the one stated, http when the payload says nothing — never a
 * guess from the port. */
static void update_backend_url_from_frame_payload(fos_config_t *config, const cJSON *root)
{
    const cJSON *server_host = cJSON_GetObjectItem(root, "server_host");
    if (!cJSON_IsString(server_host) || !server_host->valuestring || !server_host->valuestring[0]) return;

    if (strstr(server_host->valuestring, "://")) {
        strlcpy(config->backend_url, server_host->valuestring, sizeof(config->backend_url));
        return;
    }

    uint32_t port = 8989;
    json_u32_item(root, "server_port", &port);
    const cJSON *server_scheme = cJSON_GetObjectItem(root, "server_scheme");
    bool tls = cJSON_IsString(server_scheme) && server_scheme->valuestring &&
               strcasecmp(server_scheme->valuestring, "https") == 0;
    const char *host = server_host->valuestring;
    bool ipv6 = strchr(host, ':') != NULL && host[0] != '[';
    snprintf(config->backend_url, sizeof(config->backend_url), "%s://%s%s%s:%lu",
             tls ? "https" : "http", ipv6 ? "[" : "", host, ipv6 ? "]" : "", (unsigned long)port);
}

static esp_err_t frame_update_post_handler(httpd_req_t *req)
{
    keep_awake_for_http_mutation();

    char *body = NULL;
    esp_err_t read_err = read_request_body(req, 512 * 1024, true, &body);
    if (read_err == ESP_ERR_INVALID_SIZE) {
        return httpd_resp_send_err(req, HTTPD_400_BAD_REQUEST, "bad length");
    }
    if (read_err != ESP_OK) return httpd_resp_send_500(req);

    /* Depth pre-scan: esp_http_server's task has an 8 KB stack and cJSON
     * recurses per nesting level (fos_json_guard.h). */
    if (body && body[0] && !fos_json_depth_ok(body, strlen(body), FOS_JSON_MAX_DEPTH)) {
        free(body);
        return httpd_resp_send_err(req, HTTPD_400_BAD_REQUEST, "json too deep");
    }
    cJSON *root = body && body[0] ? cJSON_Parse(body) : cJSON_CreateObject();
    if (!cJSON_IsObject(root)) {
        cJSON_Delete(root);
        free(body);
        return httpd_resp_send_err(req, HTTPD_400_BAD_REQUEST, "invalid json");
    }

    fos_config_t *config = fos_config();
    uint32_t value = 0;
    if (json_u32_item(root, "max_http_response_bytes", &value) && value >= 1024) {
        config->max_http_response_bytes = value;
    }
    json_copy_secret_item(root, "server_api_key", config->api_key, sizeof(config->api_key));
    update_backend_url_from_frame_payload(config, root);

    const cJSON *send_logs = cJSON_GetObjectItem(root, "server_send_logs");
    if (send_logs != NULL) config->server_send_logs = json_bool_item(send_logs, config->server_send_logs);

    const cJSON *network = cJSON_GetObjectItem(root, "network");
    if (cJSON_IsObject(network)) {
        json_copy_string_item(network, "wifiSSID", config->wifi_ssid, sizeof(config->wifi_ssid));
        json_copy_secret_item(network, "wifiPassword", config->wifi_pass, sizeof(config->wifi_pass));
    }

    const cJSON *device_config = cJSON_GetObjectItem(root, "device_config");
    if (cJSON_IsObject(device_config)) {
        const cJSON *render_mode = cJSON_GetObjectItem(device_config, "renderMode");
        if (cJSON_IsString(render_mode) && render_mode->valuestring) {
            config->render_mode = strcmp(render_mode->valuestring, "remote") == 0 ? FOS_RENDER_REMOTE : FOS_RENDER_LOCAL;
        }
    }

    const cJSON *admin = cJSON_GetObjectItem(root, "frame_admin_auth");
    if (cJSON_IsObject(admin)) {
        bool next_enabled = config->admin_auth_enabled;
        const cJSON *enabled = cJSON_GetObjectItem(admin, "enabled");
        if (enabled != NULL) next_enabled = json_bool_item(enabled, next_enabled);
        char next_user[FOS_STR_LEN];
        char next_pass[FOS_STR_LEN];
        strlcpy(next_user, config->admin_user, sizeof(next_user));
        strlcpy(next_pass, config->admin_pass, sizeof(next_pass));
        json_copy_string_item(admin, "user", next_user, sizeof(next_user));
        json_copy_secret_item(admin, "pass", next_pass, sizeof(next_pass));
        if (next_enabled && (!next_user[0] || !next_pass[0])) {
            cJSON_Delete(root);
            free(body);
            return httpd_resp_send_err(req, HTTPD_400_BAD_REQUEST, "admin username and password required");
        }
        config->admin_auth_enabled = next_enabled;
        strlcpy(config->admin_user, next_user, sizeof(config->admin_user));
        strlcpy(config->admin_pass, next_pass, sizeof(config->admin_pass));
    }

    const cJSON *https = cJSON_GetObjectItem(root, "https_proxy");
    if (cJSON_IsObject(https)) {
        const cJSON *enabled = cJSON_GetObjectItem(https, "enable");
        if (enabled != NULL) config->tls_enable = json_bool_item(enabled, config->tls_enable);
        if (json_u32_item(https, "port", &value) && value >= 1 && value <= 65535) {
            config->tls_port = (uint16_t)value;
        }
        const cJSON *certs = cJSON_GetObjectItem(https, "certs");
        if (cJSON_IsObject(certs)) {
            json_copy_string_item(certs, "server", config->tls_server_cert, sizeof(config->tls_server_cert));
            json_copy_secret_item(certs, "server_key", config->tls_server_key, sizeof(config->tls_server_key));
        }
    }

    bool scenes_updated = false;
    const cJSON *scenes = cJSON_GetObjectItem(root, "scenes");
    if (cJSON_IsArray(scenes)) {
        char *scenes_json = cJSON_PrintUnformatted((cJSON *)scenes);
        if (!scenes_json) {
            cJSON_Delete(root);
            free(body);
            return httpd_resp_send_500(req);
        }
        esp_err_t scenes_err = fos_scenes_set_json(scenes_json, strlen(scenes_json));
        cJSON_free(scenes_json);
        if (scenes_err != ESP_OK) {
            cJSON_Delete(root);
            free(body);
            return httpd_resp_send_err(req, HTTPD_500_INTERNAL_SERVER_ERROR, "store scenes failed");
        }
        scenes_updated = true;
    }

    esp_err_t save_err = fos_config_save();
    if (save_err != ESP_OK) {
        cJSON_Delete(root);
        free(body);
        return httpd_resp_send_err(req, HTTPD_500_INTERNAL_SERVER_ERROR, "save failed");
    }

    const cJSON *next_action = cJSON_GetObjectItem(root, "next_action");
    bool render = scenes_updated || (cJSON_IsString(next_action) && strcmp(next_action->valuestring, "render") == 0);
    log_http_command(req, "frameUpdate", strlen(body ? body : ""));
    cJSON_Delete(root);
    free(body);

    if (render && s_render_cb) s_render_cb();

    cJSON *response = cJSON_CreateObject();
    if (!response) return httpd_resp_send_500(req);
    cJSON_AddStringToObject(response, "message", "Frame updated successfully");
    cJSON *frame = frame_api_frame_json();
    if (!frame) {
        cJSON_Delete(response);
        return httpd_resp_send_500(req);
    }
    cJSON_AddItemToObject(response, "frame", frame);
    esp_err_t err = send_cjson_response(req, response);
    cJSON_Delete(response);
    return err;
}

static esp_err_t reload_post_handler(httpd_req_t *req)
{
    REQUIRE_PROTECTED_ACCESS();
    keep_awake_for_http_mutation();

    log_http_command(req, "reload", 0);
    fos_scenes_request_sync();
    if (s_render_cb) s_render_cb();
    httpd_resp_set_type(req, "application/json");
    return httpd_resp_send(req, "{\"status\":\"ok\",\"queued\":true}", HTTPD_RESP_USE_STRLEN);
}

static void log_http_command(httpd_req_t *req, const char *event_name, size_t body_len)
{
    char path[256];
    if (!copy_request_path(req, path, sizeof(path))) {
        strlcpy(path, req->uri, sizeof(path));
    }
    char *escaped_path = json_escape_dup(path);
    char *escaped_event = json_escape_dup(event_name);
    if (!escaped_path || !escaped_event) {
        free(escaped_path);
        free(escaped_event);
        return;
    }

    char log_line[640];
    snprintf(log_line, sizeof(log_line),
             "{\"event\":\"http:command\",\"source\":\"esp32\",\"method\":\"POST\","
             "\"path\":\"%s\",\"command\":\"%s\",\"bodyBytes\":%u}",
             escaped_path, escaped_event, (unsigned)body_len);
    free(escaped_path);
    free(escaped_event);
    frameos_nim_log_hook(log_line);
}

static void log_http_command_from_path(httpd_req_t *req, size_t body_len)
{
    char path[256];
    if (!copy_request_path(req, path, sizeof(path))) {
        log_http_command(req, "http", body_len);
        return;
    }
    const char *slash = strrchr(path, '/');
    log_http_command(req, slash && slash[1] ? slash + 1 : path, body_len);
}

/* The origin of an event that came in over HTTP (docs/events.md). Every
 * caller has already passed REQUIRE_PROTECTED_ACCESS, and everything that
 * passes it is a control credential: `api_key` is the frame's server API key
 * (what the backend signs in with), the Basic login is the admin's, and the
 * provisioning hotspot is physical access. This firmware has no frame access
 * key and no `public` access, so nothing here is ever `http:write` — the day
 * it grows one, this is where the two are told apart, and the contract's
 * allow-list does the rest (no reload / restart / uploadScenes for a key that
 * can only write). An unauthenticated request never gets this far: 401/403. */
static fos_event_origin_t request_event_origin(httpd_req_t *req)
{
    (void)req;
    return FOS_ORIGIN_HTTP_ADMIN;
}

static esp_err_t handle_event_post(httpd_req_t *req, const char *event_name)
{
    if (!event_name || !event_name[0]) {
        return httpd_resp_send_err(req, HTTPD_400_BAD_REQUEST, "missing event");
    }
    keep_awake_for_http_mutation();

    char *body = NULL;
    esp_err_t err = read_request_body(req, 64 * 1024, true, &body);
    if (err == ESP_ERR_INVALID_SIZE) {
        return httpd_resp_send_err(req, HTTPD_400_BAD_REQUEST, "bad length");
    }
    if (err != ESP_OK) return httpd_resp_send_500(req);
    const char *payload = body && body[0] ? body : "{}";
    log_http_command(req, event_name, body ? strlen(body) : 0);

    /* What the event means — the allow-list, the firmware's own commands, the
     * hand-off to the scene — is fos_events.c's, the same for every producer.
     * All this route adds is who is asking. Unbounded on purpose: an event
     * posted while a render runs is delivered after it, as it always was,
     * rather than refused. */
    bool ok = fos_events_dispatch(request_event_origin(req), event_name, payload) == FOS_EVENT_DONE;
    free(body);
    if (!ok) {
        return httpd_resp_send_err(req, HTTPD_400_BAD_REQUEST, "event rejected");
    }
    httpd_resp_set_type(req, "application/json");
    return httpd_resp_send(req, "{\"status\":\"ok\"}", HTTPD_RESP_USE_STRLEN);
}

static esp_err_t event_post_handler(httpd_req_t *req)
{
    REQUIRE_PROTECTED_ACCESS();

    char path[256];
    if (!copy_request_path(req, path, sizeof(path))) {
        return httpd_resp_send_err(req, HTTPD_400_BAD_REQUEST, "URI too long");
    }
    const char *prefix = "/event/";
    if (strncmp(path, prefix, strlen(prefix)) != 0) {
        return httpd_resp_send_err(req, HTTPD_404_NOT_FOUND, "not found");
    }
    char event_name[96];
    strlcpy(event_name, path + strlen(prefix), sizeof(event_name));
    url_decode(event_name);
    return handle_event_post(req, event_name);
}

/* ------------------------------------------------------- logs + metrics */

/* {"logs":[{"timestamp":…,"type":"webhook","line":"<raw json>"}…]} — the
 * same row shape the backend serves, so the standalone/frame-admin Logs
 * panel renders these identically. */
static esp_err_t logs_get_handler(httpd_req_t *req)
{
    frameos_log_entry_t *entries = calloc(FOS_NIM_LOG_RING_CAP, sizeof(*entries));
    if (!entries) return httpd_resp_send_500(req);
    size_t count = frameos_nim_log_recent(entries, FOS_NIM_LOG_RING_CAP);
    httpd_resp_set_type(req, "application/json");
    esp_err_t err = httpd_resp_send_chunk(req, "{\"logs\":[", 9);
    for (size_t i = 0; i < count && err == ESP_OK; i++) {
        char *escaped = json_escape_dup(entries[i].line);
        if (!escaped) break;
        char head[64];
        int head_len;
        if (entries[i].timestamp > 1e9) {
            head_len = snprintf(head, sizeof(head), "%s{\"timestamp\":%.0f,",
                                i ? "," : "", entries[i].timestamp);
        } else {
            head_len = snprintf(head, sizeof(head), "%s{", i ? "," : "");
        }
        err = httpd_resp_send_chunk(req, head, head_len);
        if (err == ESP_OK) err = httpd_resp_send_chunk(req, "\"type\":\"webhook\",\"line\":\"", 25);
        if (err == ESP_OK) err = httpd_resp_send_chunk(req, escaped, strlen(escaped));
        if (err == ESP_OK) err = httpd_resp_send_chunk(req, "\"}", 2);
        free(escaped);
    }
    for (size_t i = 0; i < count; i++) free(entries[i].line);
    free(entries);
    if (err == ESP_OK) err = httpd_resp_send_chunk(req, "]}", 2);
    if (err == ESP_OK) err = httpd_resp_send_chunk(req, NULL, 0);
    return err;
}

static esp_err_t metrics_get_handler(httpd_req_t *req)
{
    fos_metrics_sample_t *samples = calloc(32, sizeof(*samples));
    if (!samples) return httpd_resp_send_500(req);
    size_t count = fos_client_metrics_recent(samples, 32);
    httpd_resp_set_type(req, "application/json");
    esp_err_t err = httpd_resp_send_chunk(req, "{\"metrics\":[", 12);
    for (size_t i = 0; i < count && err == ESP_OK; i++) {
        char head[64];
        int head_len = snprintf(head, sizeof(head), "%s{%s",
                                i ? "," : "",
                                samples[i].timestamp > 1e9 ? "" : "\"timestamp\":null,");
        if (samples[i].timestamp > 1e9) {
            head_len = snprintf(head, sizeof(head), "%s{\"timestamp\":%.0f,",
                                i ? "," : "", samples[i].timestamp);
        }
        err = httpd_resp_send_chunk(req, head, head_len);
        if (err == ESP_OK) err = httpd_resp_send_chunk(req, "\"metrics\":", 10);
        if (err == ESP_OK) err = httpd_resp_send_chunk(req, samples[i].json, strlen(samples[i].json));
        if (err == ESP_OK) err = httpd_resp_send_chunk(req, "}", 1);
    }
    for (size_t i = 0; i < count; i++) free(samples[i].json);
    free(samples);
    if (err == ESP_OK) err = httpd_resp_send_chunk(req, "]}", 2);
    if (err == ESP_OK) err = httpd_resp_send_chunk(req, NULL, 0);
    return err;
}

/* --------------------------------------------------------- restart action */

static void restart_task(void *arg)
{
    (void)arg;
    vTaskDelay(pdMS_TO_TICKS(750)); /* let the HTTP response flush first */
    fos_restart_notice("Restarting...");
    esp_restart();
}

/* POST /api/action/restart and /api/action/reboot: on ESP32 the runtime is
 * the firmware, so both are a chip reset. The backend's restart/reboot
 * tasks call these instead of systemd-over-SSH. */
/* The backend's nudge: "I queued something for you, pull it now". The pull
 * itself runs on the render task (fos_commands.c), so this only wakes it;
 * `?sync=1` (a deploy) also forces the scenes and settings pulls, which the
 * commands pull reports the ETags of. A short keep-awake, like a cloud verb:
 * the 3-minute hold of the other mutations would cost a battery frame on
 * every queued state change. */
static esp_err_t commands_post_handler(httpd_req_t *req)
{
    REQUIRE_PROTECTED_ACCESS();
    log_http_command_from_path(req, 0);
    char query[32];
    if (httpd_req_get_url_query_str(req, query, sizeof(query)) == ESP_OK) {
        char value[4];
        if (httpd_query_key_value(query, "sync", value, sizeof(value)) == ESP_OK &&
            strcmp(value, "1") == 0) {
            fos_scenes_request_sync();
            fos_settings_request_sync();
        }
    }
    fos_client_keep_awake_ms(15000);
    fos_client_request_commands_sync();
    httpd_resp_set_type(req, "application/json");
    httpd_resp_set_status(req, "202 Accepted");
    return httpd_resp_send(req, "{\"ok\":true}", HTTPD_RESP_USE_STRLEN);
}

static esp_err_t restart_post_handler(httpd_req_t *req)
{
    REQUIRE_PROTECTED_ACCESS();
    log_http_command_from_path(req, 0);
    httpd_resp_set_type(req, "application/json");
    esp_err_t err = httpd_resp_send(req, "{\"ok\":true}", HTTPD_RESP_USE_STRLEN);
    if (xTaskCreate(restart_task, "fos_restart", FOS_RESTART_TASK_STACK, NULL, 5, NULL) != pdPASS) {
        esp_restart();
    }
    return err;
}

/* --------------------------------------------------------------- adoption */

/* GET and POST /api/adopt (docs/scene-settings.md "Connecting the frame"): a
 * backend adopts a frame no plane holds with the code the frame page shows
 * (fos_frame_settings.c, scope `adopt`). No login: the code is the
 * credential, single use, five tries, under the wrong-code budget it shares
 * with the local network access code (fos_lan_access.c). GET says whether a
 * code is showing and, only then, what the backend needs for the frame's
 * row; POST {code, backend, apiKey, frameId, sendLogs?} gives the frame its
 * backend (and, as USB provisioning's `set server_send_logs`, whether to send
 * it logs: the settings pull never carries that switch) and restarts it,
 * after which it talks to the backend like a frame provisioned over USB. A
 * refusal is its token alone: the backend has the words. */
static esp_err_t adopt_answer(httpd_req_t *req, const char *status, const char *error)
{
    char body[64];
    snprintf(body, sizeof(body), "{\"error\":\"%s\"}", error);
    httpd_resp_set_status(req, status);
    httpd_resp_set_type(req, "application/json");
    return httpd_resp_send(req, body, HTTPD_RESP_USE_STRLEN);
}

static esp_err_t adopt_get(httpd_req_t *req)
{
    fos_config_t *config = fos_config();
    httpd_resp_set_type(req, "application/json");
    if (!fos_lan_access_panel_code(fos_lan_access_now(), FOS_LAN_ACCESS_SCOPE_ADOPT, NULL)) {
        return httpd_resp_send(req, "{\"adopting\":false}", HTTPD_RESP_USE_STRLEN);
    }
    cJSON *root = cJSON_CreateObject();
    if (!root) return httpd_resp_send_500(req);
    cJSON_AddBoolToObject(root, "adopting", true);
    cJSON_AddStringToObject(root, "kind", "embedded");
    cJSON_AddStringToObject(root, "platform", fos_platform_name());
    cJSON_AddStringToObject(root, "name", config->hostname);
    cJSON_AddStringToObject(root, "version", esp_app_get_description()->version);
    cJSON_AddStringToObject(root, "panel", config->panel);
    cJSON_AddStringToObject(root, "hardwarePreset", config->hardware_preset);
    cJSON_AddNumberToObject(root, "width", fos_display_width());
    cJSON_AddNumberToObject(root, "height", fos_display_height());
    cJSON_AddNumberToObject(root, "rotate", config->rotate);
    esp_err_t err = send_cjson_response(req, root);
    cJSON_Delete(root);
    return err;
}

static esp_err_t adopt_post(httpd_req_t *req)
{
    fos_config_t *config = fos_config();
    char *body = NULL;
    cJSON *root = NULL;
    if (read_request_body(req, 1024, false, &body) == ESP_OK) root = cJSON_Parse(body);
    free(body);
    const cJSON *code = cJSON_GetObjectItem(root, "code");
    const cJSON *backend = cJSON_GetObjectItem(root, "backend");
    const cJSON *api_key = cJSON_GetObjectItem(root, "apiKey");
    const cJSON *send_logs = cJSON_GetObjectItem(root, "sendLogs");
    uint32_t frame_id = 0;
    char origin[FOS_URL_LEN];
    const char *status = "400 Bad Request";
    const char *error = NULL;
    /* The body first: a malformed one costs no attempt. */
    if (!cJSON_IsString(backend) || strncasecmp(backend->valuestring, "http", 4) != 0 ||
        !fos_url_origin(backend->valuestring, origin, sizeof(origin)) ||
        origin[strcspn(origin, " \"\\")] != '\0' || !cJSON_IsString(api_key) || !api_key->valuestring[0] ||
        strlen(api_key->valuestring) >= sizeof(config->api_key) || !json_u32_item(root, "frameId", &frame_id) ||
        frame_id == 0) {
        error = "invalid_request";
    } else if (config->backend_url[0] || fos_cloud_state() == FOS_CLOUD_ENROLLED) {
        status = "409 Conflict";
        error = "managed";
    } else {
        fos_lan_access_result_t result = fos_lan_access_consume(
            cJSON_IsString(code) ? code->valuestring : NULL, fos_lan_access_now(), FOS_LAN_ACCESS_SCOPE_ADOPT);
        if (result != FOS_LAN_ACCESS_OK) {
            /* In fos_lan_access_result_t order, from CODE_REQUIRED on. */
            static const char *const statuses[] = {"400 Bad Request", "410 Gone", "403 Forbidden", "403 Forbidden",
                                                   "429 Too Many Requests"};
            const unsigned i = (unsigned)result - FOS_LAN_ACCESS_CODE_REQUIRED;
            error = fos_lan_access_result_token(result);
            if (i < 5) status = statuses[i];
        }
    }
    if (error) {
        cJSON_Delete(root);
        return adopt_answer(req, status, error);
    }
    char old_key[sizeof(config->api_key)];
    strlcpy(old_key, config->api_key, sizeof(old_key));
    const bool old_send_logs = config->server_send_logs;
    strlcpy(config->backend_url, origin, sizeof(config->backend_url));
    strlcpy(config->api_key, api_key->valuestring, sizeof(config->api_key));
    config->frame_id = frame_id;
    if (cJSON_IsBool(send_logs)) config->server_send_logs = cJSON_IsTrue(send_logs);
    cJSON_Delete(root);
    if (fos_config_save() != ESP_OK) {
        config->backend_url[0] = '\0';
        strlcpy(config->api_key, old_key, sizeof(config->api_key));
        config->frame_id = 0;
        config->server_send_logs = old_send_logs;
        return adopt_answer(req, "500 Internal Server Error", "persist_failed");
    }
    frameos_nim_log_hook("{\"event\":\"settings:adopted\",\"source\":\"esp32\"}");
    httpd_resp_set_type(req, "application/json");
    esp_err_t err = httpd_resp_send(req, "{\"ok\":true}", HTTPD_RESP_USE_STRLEN);
    /* Restarted to come up as a backend's frame (the commands pull, the
     * scenes sync), once the answer is out. */
    if (xTaskCreate(restart_task, "fos_restart", FOS_RESTART_TASK_STACK, NULL, 5, NULL) != pdPASS) {
        esp_restart();
    }
    return err;
}

static esp_err_t adopt_handler(httpd_req_t *req)
{
    if (req->method == HTTP_GET) return adopt_get(req);
    if (req->method == HTTP_POST) return adopt_post(req);
    return httpd_resp_send_err(req, HTTPD_405_METHOD_NOT_ALLOWED, "GET or POST");
}

/* ---------------------------------------------------------- asset routes */

/* Query strings on asset routes carry the (url-encoded) path plus, for
 * chunked uploads, upload_id/offset/complete. */
#define FOS_ASSETS_QUERY_MAX (FOS_ASSETS_PATH_MAX + 192)

/* Pull one url-decoded query parameter; false when absent or truncated. */
static bool asset_query_param(httpd_req_t *req, const char *key, char *out, size_t out_len)
{
    char query[FOS_ASSETS_QUERY_MAX];
    if (httpd_req_get_url_query_str(req, query, sizeof(query)) != ESP_OK) return false;
    if (httpd_query_key_value(query, key, out, out_len) != ESP_OK) return false;
    url_decode(out);
    return true;
}

/* Pull a sanitized asset path out of the request's query string. */
static bool asset_query_path(httpd_req_t *req, bool write_rule, char *out, size_t out_len)
{
    char raw[FOS_ASSETS_PATH_MAX];
    if (!asset_query_param(req, "path", raw, sizeof(raw))) return false;
    return write_rule ? fos_assets_sanitize_write_path(raw, out, out_len)
                      : fos_assets_sanitize_path(raw, out, out_len);
}

/* The storage an asset request's `storage` query names (the assets folder
 * without one) for the rest of the request: false, answered 404
 * storage_unavailable, for an unknown id or a storage this frame lacks. */
static bool asset_storage_begin(httpd_req_t *req)
{
    char storage[16] = "";
    asset_query_param(req, "storage", storage, sizeof(storage));
    if (fos_assets_use_storage(storage[0] ? storage : NULL)) return true;
    fos_assets_use_storage(NULL);
    httpd_resp_set_status(req, "404 Not Found");
    httpd_resp_set_type(req, "application/json");
    httpd_resp_sendstr(req, "{\"error\":\"storage_unavailable\"}");
    return false;
}

/* Runs an asset handler in its request's storage, and back to the assets
 * folder after: the scope is the HTTP task's, which serves the next request. */
#define IN_ASSET_STORAGE(req, call)                    \
    do {                                               \
        if (!asset_storage_begin(req)) return ESP_OK;  \
        esp_err_t in_storage_result = (call);          \
        fos_assets_use_storage(NULL);                  \
        return in_storage_result;                      \
    } while (0)

static esp_err_t assets_list_get_handler(httpd_req_t *req)
{
    cJSON *msg = cJSON_CreateObject();
    if (!msg) return httpd_resp_send_500(req);
    cJSON *assets = cJSON_AddArrayToObject(msg, "assets");
    bool truncated = false;
    bool ok = assets && fos_assets_list_json(assets, &truncated);
    if (truncated) cJSON_AddBoolToObject(msg, "truncated", true);
    cJSON_AddBoolToObject(msg, "mounted", fos_assets_available());
    /* Which places a panel may browse, and which this listing is. */
    fos_assets_storages_json(cJSON_AddArrayToObject(msg, "storages"));
    cJSON_AddStringToObject(msg, "storage", fos_assets_storage());
    char *body = ok ? cJSON_PrintUnformatted(msg) : NULL;
    cJSON_Delete(msg);
    if (!body) return httpd_resp_send_500(req);
    httpd_resp_set_type(req, "application/json");
    esp_err_t err = httpd_resp_sendstr(req, body);
    cJSON_free(body);
    return err;
}

static esp_err_t asset_file_get_handler(httpd_req_t *req)
{
    char rel[FOS_ASSETS_PATH_MAX];
    if (!asset_query_path(req, false, rel, sizeof(rel))) {
        return httpd_resp_send_err(req, HTTPD_400_BAD_REQUEST, "invalid path");
    }
    struct stat st;
    if (fos_assets_stat(rel, &st) != ESP_OK) {
        return httpd_resp_send_err(req, HTTPD_404_NOT_FOUND, "not found");
    }
    if (S_ISDIR(st.st_mode)) {
        return httpd_resp_send_err(req, HTTPD_400_BAD_REQUEST, "is a directory");
    }
    char full[FOS_ASSETS_FULL_PATH_MAX];
    fos_assets_full_path(full, sizeof(full), rel);
    FILE *file = fopen(full, "rb");
    if (!file) {
        return httpd_resp_send_err(req, HTTPD_404_NOT_FOUND, "not found");
    }
    httpd_resp_set_type(req, fos_assets_content_type(rel));
    size_t cap = 16 * 1024;
    char *chunk = fos_big_malloc(cap);
    if (!chunk) {
        cap = 4096;
        chunk = malloc(cap);
    }
    if (!chunk) {
        fclose(file);
        return httpd_resp_send_500(req);
    }
    esp_err_t err = ESP_OK;
    while (err == ESP_OK) {
        size_t r = fread(chunk, 1, cap, file);
        if (ferror(file)) {
            err = ESP_FAIL;
            break;
        }
        err = httpd_resp_send_chunk(req, chunk, r);
        if (r == 0) break; /* final zero-length chunk ends the response */
    }
    free(chunk);
    fclose(file);
    return err;
}

/* --- /api/fonts -----------------------------------------------------------
 *
 * The canonical fonts contract (docs/api-triality.md): a list of the .ttf
 * files this frame can draw with, and the bytes of one of them. On a Pi that
 * is whatever sits in {assets}/fonts; here it is the same directory on the SD
 * card, plus the empty entry that means "the built-in face" — which is all a
 * card-less board has.
 *
 * The bytes matter as much as the list: the workspace font picker previews a
 * face by fetching it, and "Sync fonts" only makes sense against a device that
 * can say which fonts it now has. Fonts the renderer actually uses are loaded
 * from the same directory (frameos/src/frameos/utils/font.nim, embedded
 * branch), each read where it lies, any number at once (docs/esp32-fonts.md).
 */
#define FOS_FONTS_DIR "fonts"
#define FOS_FONTS_MAX_ENTRIES 200

static char font_lower(char c)
{
    return (c >= 'A' && c <= 'Z') ? (char)(c - 'A' + 'a') : c;
}

static bool font_ends_with_ci(const char *name, const char *suffix)
{
    size_t len = strlen(name);
    size_t slen = strlen(suffix);
    if (len <= slen) return false;
    const char *tail = name + len - slen;
    for (size_t i = 0; i < slen; i++) {
        if (font_lower(tail[i]) != font_lower(suffix[i])) return false;
    }
    return true;
}

static bool font_contains_ci(const char *name, const char *needle)
{
    /* strcasestr is a GNU extension and not reliably present in the IDF's
     * newlib; the strings here are filenames, so a naive scan is fine. */
    size_t nlen = strlen(needle);
    if (nlen == 0) return true;
    for (const char *p = name; *p; p++) {
        size_t i = 0;
        while (i < nlen && p[i] && font_lower(p[i]) == font_lower(needle[i])) i++;
        if (i == nlen) return true;
    }
    return false;
}

static bool font_name_is_ttf(const char *name)
{
    return font_ends_with_ci(name, ".ttf");
}

/* AppleDouble sidecars (`._Font.ttf`) end in .ttf and are metadata blobs that
 * blow up a TTF parser; SD cards travel through macOS, so they are common.
 * Same rule as the Linux runtime's isHiddenOrJunkFile. */
static bool font_name_is_junk(const char *name)
{
    return name[0] == '.';
}

static esp_err_t fonts_list_get_handler(httpd_req_t *req)
{
    REQUIRE_PROTECTED_ACCESS();

    cJSON *msg = cJSON_CreateObject();
    if (!msg) return httpd_resp_send_500(req);
    cJSON *fonts = cJSON_AddArrayToObject(msg, "fonts");
    if (!fonts) {
        cJSON_Delete(msg);
        return httpd_resp_send_500(req);
    }

    /* The built-in face, named as the empty string exactly as the Linux
     * runtime names it — scenes that leave `font` unset mean this one. */
    cJSON *builtin = cJSON_CreateObject();
    if (builtin) {
        cJSON_AddStringToObject(builtin, "file", "");
        cJSON_AddStringToObject(builtin, "name", "Ubuntu-Regular");
        cJSON_AddNumberToObject(builtin, "weight", 400);
        cJSON_AddStringToObject(builtin, "weight_title", "Regular");
        cJSON_AddBoolToObject(builtin, "italic", false);
        cJSON_AddItemToArray(fonts, builtin);
    }

    if (fos_assets_available()) {
        char full[FOS_ASSETS_FULL_PATH_MAX];
        fos_assets_full_path(full, sizeof(full), FOS_FONTS_DIR);
        DIR *dir = opendir(full);
        if (dir) {
            int count = 0;
            struct dirent *entry;
            while ((entry = readdir(dir)) != NULL && count < FOS_FONTS_MAX_ENTRIES) {
                if (font_name_is_junk(entry->d_name)) continue;
                if (!font_name_is_ttf(entry->d_name)) continue;
                cJSON *item = cJSON_CreateObject();
                if (!item) break;
                char name[FOS_ASSETS_PATH_MAX];
                strlcpy(name, entry->d_name, sizeof(name));
                size_t len = strlen(name);
                if (len > 4) name[len - 4] = '\0'; /* strip .ttf for the label */
                cJSON_AddStringToObject(item, "file", entry->d_name);
                cJSON_AddStringToObject(item, "name", name);
                cJSON_AddNumberToObject(item, "weight", 400);
                cJSON_AddStringToObject(item, "weight_title", "Regular");
                cJSON_AddBoolToObject(item, "italic",
                                      font_contains_ci(entry->d_name, "italic"));
                cJSON_AddItemToArray(fonts, item);
                count++;
            }
            closedir(dir);
        }
    }
    /* Absent when there is no card, so a caller can tell "no fonts synced" from
     * "nowhere to sync them to" — the same distinction assets_list draws. */
    cJSON_AddBoolToObject(msg, "mounted", fos_assets_available());

    return send_cjson_response(req, msg);
}

static esp_err_t font_file_get_handler(httpd_req_t *req)
{
    REQUIRE_PROTECTED_ACCESS();

    const char *prefix = "/api/fonts/";
    const char *uri = req->uri;
    if (strncmp(uri, prefix, strlen(prefix)) != 0) {
        return httpd_resp_send_err(req, HTTPD_404_NOT_FOUND, "not found");
    }
    char name[FOS_ASSETS_PATH_MAX];
    strlcpy(name, uri + strlen(prefix), sizeof(name));
    char *query = strchr(name, '?');
    if (query) *query = '\0';
    url_decode(name);
    if (name[0] == '\0' || strchr(name, '/') || strchr(name, '\\') ||
        strstr(name, "..")) {
        return httpd_resp_send_err(req, HTTPD_400_BAD_REQUEST, "invalid font filename");
    }
    if (!fos_assets_available()) {
        return httpd_resp_send_err(req, HTTPD_404_NOT_FOUND, "not found");
    }

    char rel_raw[FOS_ASSETS_PATH_MAX];
    int written = snprintf(rel_raw, sizeof(rel_raw), "%s/%s", FOS_FONTS_DIR, name);
    if (written <= 0 || (size_t)written >= sizeof(rel_raw)) {
        return httpd_resp_send_err(req, HTTPD_400_BAD_REQUEST, "invalid font filename");
    }
    char rel[FOS_ASSETS_PATH_MAX];
    if (!fos_assets_sanitize_path(rel_raw, rel, sizeof(rel))) {
        return httpd_resp_send_err(req, HTTPD_400_BAD_REQUEST, "invalid font filename");
    }
    struct stat st;
    if (fos_assets_stat(rel, &st) != ESP_OK || S_ISDIR(st.st_mode)) {
        return httpd_resp_send_err(req, HTTPD_404_NOT_FOUND, "not found");
    }
    char full[FOS_ASSETS_FULL_PATH_MAX];
    fos_assets_full_path(full, sizeof(full), rel);
    FILE *file = fopen(full, "rb");
    if (!file) {
        return httpd_resp_send_err(req, HTTPD_404_NOT_FOUND, "not found");
    }
    httpd_resp_set_type(req, "font/ttf");
    httpd_resp_set_hdr(req, "Cache-Control", "max-age=86400");
    size_t cap = 8 * 1024;
    char *chunk = fos_big_malloc(cap);
    if (!chunk) {
        cap = 2048;
        chunk = malloc(cap);
    }
    if (!chunk) {
        fclose(file);
        return httpd_resp_send_500(req);
    }
    esp_err_t err = ESP_OK;
    while (err == ESP_OK) {
        size_t r = fread(chunk, 1, cap, file);
        if (ferror(file)) {
            err = ESP_FAIL;
            break;
        }
        err = httpd_resp_send_chunk(req, chunk, r);
        if (r == 0) break; /* final zero-length chunk ends the response */
    }
    free(chunk);
    fclose(file);
    return err;
}

/* How many consecutive soft recv timeouts (recv_wait_timeout, 5s each) to
 * ride out before giving up on an upload chunk. Slow links stall; a stall
 * is only fatal once it outlives ~30s. */
#define FOS_UPLOAD_RECV_STALL_LIMIT 6

static esp_err_t asset_upload_post_handler(httpd_req_t *req)
{
    keep_awake_for_http_mutation();
    char rel[FOS_ASSETS_PATH_MAX];
    if (!asset_query_path(req, true, rel, sizeof(rel))) {
        return httpd_resp_send_err(req, HTTPD_400_BAD_REQUEST, "invalid path");
    }
    if (!fos_assets_available()) {
        return httpd_resp_send_err(req, HTTPD_400_BAD_REQUEST, "assets storage not mounted");
    }
    int total = req->content_len;
    if (total <= 0) {
        return httpd_resp_send_err(req, HTTPD_400_BAD_REQUEST, "bad length");
    }
    /* Chunked mode: bytes accumulate in a part file across requests sharing
     * upload_id; complete=1 commits the part to `path`. Offsets make chunk
     * retries idempotent (a resent chunk overwrites itself). */
    char upload_id[FOS_ASSETS_UPLOAD_ID_MAX] = "";
    bool chunked = asset_query_param(req, "upload_id", upload_id, sizeof(upload_id));
    long long offset = 0;
    bool complete = true;
    if (chunked) {
        if (!fos_assets_valid_upload_id(upload_id)) {
            return httpd_resp_send_err(req, HTTPD_400_BAD_REQUEST, "invalid upload id");
        }
        char val[24];
        if (asset_query_param(req, "offset", val, sizeof(val))) offset = atoll(val);
        if (asset_query_param(req, "complete", val, sizeof(val))) {
            complete = strcmp(val, "1") == 0;
        }
    }
    /* The assembled file's ceiling is the contract's chunkedUploadMaxBytes on
     * every path (cloud asset_put_chunk, the Linux runtime's
     * HubMaxChunkedUploadBytes, and this one): an authenticated LAN client
     * could otherwise fill the card one chunk at a time. Checked before a
     * byte is read, so an oversized request costs one 413 and no card write. */
    if (!fos_upload_range_ok(offset, (long long)total, (long long)FOS_CONTRACT_CHUNKED_UPLOAD_MAX_BYTES)) {
        httpd_resp_set_status(req, "413 Payload Too Large");
        httpd_resp_set_type(req, "application/json");
        return httpd_resp_sendstr(req, "{\"error\":\"too_large\"}");
    }
    const char *asset_err = NULL;
    fos_assets_writer_t writer;
    esp_err_t begin = chunked
        ? fos_assets_chunk_begin(upload_id, offset, &writer, &asset_err)
        : fos_assets_write_begin(rel, &writer, &asset_err);
    if (begin != ESP_OK) {
        if (asset_err && strcmp(asset_err, "chunk_gap") == 0) {
            /* An earlier chunk is missing — client must restart from 0. */
            httpd_resp_set_status(req, "409 Conflict");
            httpd_resp_set_type(req, "application/json");
            return httpd_resp_sendstr(req, "{\"error\":\"chunk_gap\"}");
        }
        if (asset_err && strcmp(asset_err, "too_many_uploads") == 0) {
            /* FOS_UPLOAD_MAX_PENDING_PARTS parts already sit under .uploads:
             * finish or abandon one (the boot sweep clears them all). */
            httpd_resp_set_status(req, "429 Too Many Requests");
            httpd_resp_set_type(req, "application/json");
            return httpd_resp_sendstr(req, "{\"error\":\"too_many_uploads\"}");
        }
        return httpd_resp_send_err(req, HTTPD_500_INTERNAL_SERVER_ERROR,
                                   asset_err ? asset_err : "write failed");
    }
    size_t cap = 16 * 1024;
    char *chunk = fos_big_malloc(cap);
    if (!chunk) {
        cap = 4096;
        chunk = malloc(cap);
    }
    if (!chunk) {
        if (chunked) fos_assets_chunk_close(&writer);
        else fos_assets_write_abort(&writer);
        return httpd_resp_send_500(req);
    }
    int received = 0;
    int stalls = 0;
    esp_err_t err = ESP_OK;
    while (received < total) {
        int want = total - received;
        if (want > (int)cap) want = (int)cap;
        int r = httpd_req_recv(req, chunk, want);
        if (r == HTTPD_SOCK_ERR_TIMEOUT) {
            if (++stalls <= FOS_UPLOAD_RECV_STALL_LIMIT) continue;
            err = ESP_FAIL;
            break;
        }
        if (r <= 0) {
            err = ESP_FAIL;
            break;
        }
        stalls = 0;
        if (fos_assets_write_chunk(&writer, chunk, (size_t)r) != ESP_OK) {
            err = ESP_FAIL;
            break;
        }
        received += r;
    }
    free(chunk);
    if (err != ESP_OK) {
        /* Keep the part on chunked failures so the client can retry the
         * same offset; single-shot uploads roll back as before. */
        if (chunked) fos_assets_chunk_close(&writer);
        else fos_assets_write_abort(&writer);
        return httpd_resp_send_err(req, HTTPD_500_INTERNAL_SERVER_ERROR, "write failed");
    }
    long long part_size = 0;
    if (chunked) {
        if (fos_assets_chunk_finish(&writer, complete ? rel : NULL, &part_size,
                                    &asset_err) != ESP_OK) {
            return httpd_resp_send_err(req, HTTPD_500_INTERNAL_SERVER_ERROR,
                                       asset_err ? asset_err : "write failed");
        }
    } else if (fos_assets_write_commit(&writer, &asset_err) != ESP_OK) {
        return httpd_resp_send_err(req, HTTPD_500_INTERNAL_SERVER_ERROR,
                                   asset_err ? asset_err : "write failed");
    }
    if (chunked && !complete) {
        char reply[96];
        snprintf(reply, sizeof(reply), "{\"pending\":true,\"received\":%lld}", part_size);
        httpd_resp_set_type(req, "application/json");
        return httpd_resp_sendstr(req, reply);
    }
    log_http_command(req, "assetUpload", chunked ? (size_t)part_size : (size_t)total);
    struct stat st;
    bool have_stat = fos_assets_stat(rel, &st) == ESP_OK;
    char *escaped = json_escape_dup(rel);
    if (!escaped) return httpd_resp_send_500(req);
    char reply[FOS_ASSETS_PATH_MAX * 2 + 96];
    snprintf(reply, sizeof(reply),
             "{\"path\":\"%s\",\"size\":%lld,\"mtime\":%lld,\"is_dir\":false}",
             escaped,
             have_stat ? (long long)st.st_size
                       : (chunked ? part_size : (long long)total),
             (long long)(have_stat ? st.st_mtime : 0));
    free(escaped);
    httpd_resp_set_type(req, "application/json");
    return httpd_resp_sendstr(req, reply);
}

/* mkdir + delete share a form body of `path=...`; rename reads src + dst. */
static esp_err_t asset_mutate_post_handler(httpd_req_t *req, const char *op)
{
    keep_awake_for_http_mutation();
    char *body = NULL;
    if (read_request_body(req, 2048, false, &body) != ESP_OK) {
        return httpd_resp_send_err(req, HTTPD_400_BAD_REQUEST, "bad length");
    }
    char raw[FOS_ASSETS_PATH_MAX];
    char rel[FOS_ASSETS_PATH_MAX];
    char dst_rel[FOS_ASSETS_PATH_MAX];
    bool ok_paths = false;
    if (strcmp(op, "rename") == 0) {
        char raw_dst[FOS_ASSETS_PATH_MAX];
        ok_paths = form_value(body, "src", raw, sizeof(raw)) &&
                   form_value(body, "dst", raw_dst, sizeof(raw_dst)) &&
                   fos_assets_sanitize_write_path(raw, rel, sizeof(rel)) &&
                   fos_assets_sanitize_write_path(raw_dst, dst_rel, sizeof(dst_rel));
    } else {
        ok_paths = form_value(body, "path", raw, sizeof(raw)) &&
                   fos_assets_sanitize_write_path(raw, rel, sizeof(rel));
    }
    free(body);
    if (!ok_paths) {
        return httpd_resp_send_err(req, HTTPD_400_BAD_REQUEST, "invalid path");
    }
    const char *asset_err = NULL;
    esp_err_t err;
    if (strcmp(op, "mkdir") == 0) {
        err = fos_assets_mkdir(rel, &asset_err);
    } else if (strcmp(op, "delete") == 0) {
        err = fos_assets_delete(rel, &asset_err);
    } else {
        err = fos_assets_rename(rel, dst_rel, &asset_err);
    }
    if (err != ESP_OK) {
        return httpd_resp_send_err(
            req,
            err == ESP_ERR_NOT_FOUND ? HTTPD_404_NOT_FOUND
                                     : HTTPD_500_INTERNAL_SERVER_ERROR,
            asset_err ? asset_err : "failed");
    }
    log_http_command_from_path(req, 0);
    httpd_resp_set_type(req, "application/json");
    return httpd_resp_sendstr(req, "{\"ok\":true}");
}

/* Explicit SD-card maintenance. Boot formats only a card whose raw sectors
 * prove it empty, and never re-probes the socket after boot (fos_assets_sd.c),
 * so these two actions are the only ways to put a filesystem on a card the
 * probe refused, or to pick up a card inserted while the frame was running:
 *
 *   POST /api/action/remount-sd  |  POST /api/frames/<id>/assets/remount-sd
 *   POST /api/action/format-sd   |  POST /api/frames/<id>/assets/format-sd
 *
 * format-sd ERASES the card: it writes a fresh filesystem to a card that
 * carries no volume this firmware can mount (a blank card, or an exFAT card
 * whose contents the frame cannot see). A card that mounts is never touched.
 * Callers must warn the user before POSTing it. */
static esp_err_t sd_maintenance_post_handler(httpd_req_t *req, bool format)
{
    REQUIRE_PROTECTED_ACCESS();
    keep_awake_for_http_mutation();
    log_http_command(req, format ? "format-sd" : "remount-sd", 0);

    esp_err_t err = format ? fos_assets_sd_format() : fos_assets_sd_remount();
    if (err != ESP_OK) {
        const char *detail = fos_assets_sd_last_error();
        return httpd_resp_send_err(req, HTTPD_500_INTERNAL_SERVER_ERROR,
                                   (detail && detail[0]) ? detail : esp_err_to_name(err));
    }
    char *body = NULL;
    int len = asprintf(&body, "{\"ok\":true,\"mounted\":true,\"capacityBytes\":%llu}",
                       (unsigned long long)fos_assets_sd_capacity_bytes());
    if (len < 0 || !body) {
        free(body);
        return httpd_resp_send_500(req);
    }
    httpd_resp_set_type(req, "application/json");
    esp_err_t send_err = httpd_resp_sendstr(req, body);
    free(body);
    return send_err;
}

static esp_err_t sd_remount_post_handler(httpd_req_t *req)
{
    return sd_maintenance_post_handler(req, false);
}

static esp_err_t sd_format_post_handler(httpd_req_t *req)
{
    return sd_maintenance_post_handler(req, true);
}

static bool frame_api_suffix(httpd_req_t *req, char *suffix, size_t suffix_len)
{
    char path[256];
    if (!copy_request_path(req, path, sizeof(path))) return false;
    const char *prefix = "/api/frames/";
    if (strncmp(path, prefix, strlen(prefix)) != 0) return false;
    char *p = path + strlen(prefix);
    char *end = NULL;
    unsigned long frame_id = strtoul(p, &end, 10);
    if (end == p) return false;
    if (fos_config()->frame_id != 0 && frame_id != fos_config()->frame_id) return false;
    if (*end == '\0') {
        strlcpy(suffix, "/", suffix_len);
        return true;
    }
    if (*end != '/') return false;
    strlcpy(suffix, end, suffix_len);
    return true;
}

/* One scene at a time: GET /scenes (the list, sizes and storage), GET
 * /scenes/<id> (one scene), POST /scenes (add or replace one, ?activate=1 to
 * show it; scenes_body_post), POST /scenes/delete?id=<id>. */
static esp_err_t send_scenes_error(httpd_req_t *req, esp_err_t err)
{
    const char *detail = fos_scenes_last_error();
    return httpd_resp_send_err(req,
                               err == ESP_ERR_INVALID_ARG ? HTTPD_400_BAD_REQUEST
                               : err == ESP_ERR_NOT_FOUND ? HTTPD_404_NOT_FOUND
                                                          : HTTPD_500_INTERNAL_SERVER_ERROR,
                               (detail && detail[0]) ? detail : esp_err_to_name(err));
}

/* The list (`encoded_id` NULL) or one scene. */
static esp_err_t scene_store_get_handler(httpd_req_t *req, const char *encoded_id)
{
    size_t len = 0;
    char *json;
    if (encoded_id == NULL) {
        json = fos_scenes_list_json();
        if (json) len = strlen(json);
    } else {
        char scene_id[FOS_HTTP_UPLOAD_SCENE_ID_LEN];
        strlcpy(scene_id, encoded_id, sizeof(scene_id));
        url_decode(scene_id);
        json = fos_scenes_get_json(scene_id, &len);
    }
    if (!json) return httpd_resp_send_err(req, HTTPD_404_NOT_FOUND, "no such scene");
    httpd_resp_set_type(req, "application/json");
    esp_err_t err = httpd_resp_send(req, json, (ssize_t)len);
    free(json);
    return err;
}

static esp_err_t scene_delete_post_handler(httpd_req_t *req)
{
    keep_awake_for_http_mutation();
    char scene_id[FOS_HTTP_UPLOAD_SCENE_ID_LEN] = "";
    asset_query_param(req, "id", scene_id, sizeof(scene_id));
    log_http_command(req, "sceneDelete", 0);
    esp_err_t err = fos_scenes_delete(scene_id, FOS_SCENES_SOURCE_LOCAL);
    if (err != ESP_OK) return send_scenes_error(req, err);
    httpd_resp_set_type(req, "application/json");
    return httpd_resp_send(req, "{\"ok\":true}", HTTPD_RESP_USE_STRLEN);
}

static esp_err_t frame_api_get_handler(httpd_req_t *req)
{
    REQUIRE_PROTECTED_ACCESS();

    char suffix[160];
    if (!frame_api_suffix(req, suffix, sizeof(suffix))) {
        return httpd_resp_send_err(req, HTTPD_404_NOT_FOUND, "not found");
    }
    if (strcmp(suffix, "/") == 0) return frame_detail_get_handler(req);
    if (strcmp(suffix, "/ping") == 0) return frame_api_ping_get_handler(req);
    if (strcmp(suffix, "/state") == 0) return state_alias_get_handler(req);
    if (strcmp(suffix, "/states") == 0) return states_alias_get_handler(req);
    if (strcmp(suffix, "/uploaded_scenes") == 0) return uploaded_scenes_get_handler(req);
    if (strncmp(suffix, "/scenes", 7) == 0 && (suffix[7] == '\0' || suffix[7] == '/')) {
        return scene_store_get_handler(req, suffix[7] ? suffix + 8 : NULL);
    }
    if (strcmp(suffix, "/image") == 0 || strncmp(suffix, "/scene_images/", 14) == 0) {
        return preview_bmp_handler(req);
    }
    if (strcmp(suffix, "/logs") == 0) return logs_get_handler(req);
    if (strcmp(suffix, "/metrics") == 0) return metrics_get_handler(req);
    if (strcmp(suffix, "/assets") == 0) IN_ASSET_STORAGE(req, assets_list_get_handler(req));
    if (strcmp(suffix, "/asset") == 0) IN_ASSET_STORAGE(req, asset_file_get_handler(req));
    return httpd_resp_send_err(req, HTTPD_404_NOT_FOUND, "not found");
}

static esp_err_t frame_api_post_handler(httpd_req_t *req)
{
    REQUIRE_PROTECTED_ACCESS();

    char suffix[160];
    if (!frame_api_suffix(req, suffix, sizeof(suffix))) {
        return httpd_resp_send_err(req, HTTPD_404_NOT_FOUND, "not found");
    }
    if (strcmp(suffix, "/") == 0) return frame_update_post_handler(req);
    if (strcmp(suffix, "/reload") == 0) return reload_post_handler(req);
    if (strcmp(suffix, "/uploadScenes") == 0 ||
        strcmp(suffix, "/upload_scenes") == 0 ||
        strcmp(suffix, "/uploaded_scenes") == 0) {
        return scenes_post_handler(req);
    }
    if (strcmp(suffix, "/scenes") == 0) return scenes_body_post(req, true);
    if (strcmp(suffix, "/scenes/delete") == 0) return scene_delete_post_handler(req);
    if (strcmp(suffix, "/assets/upload") == 0) IN_ASSET_STORAGE(req, asset_upload_post_handler(req));
    if (strcmp(suffix, "/assets/mkdir") == 0) IN_ASSET_STORAGE(req, asset_mutate_post_handler(req, "mkdir"));
    if (strcmp(suffix, "/assets/delete") == 0) IN_ASSET_STORAGE(req, asset_mutate_post_handler(req, "delete"));
    if (strcmp(suffix, "/assets/rename") == 0) IN_ASSET_STORAGE(req, asset_mutate_post_handler(req, "rename"));
    if (strcmp(suffix, "/assets/remount-sd") == 0) return sd_remount_post_handler(req);
    if (strcmp(suffix, "/assets/format-sd") == 0) return sd_format_post_handler(req);
    const char *event_prefix = "/event/";
    if (strncmp(suffix, event_prefix, strlen(event_prefix)) == 0) {
        char event_name[96];
        strlcpy(event_name, suffix + strlen(event_prefix), sizeof(event_name));
        url_decode(event_name);
        return handle_event_post(req, event_name);
    }
    return httpd_resp_send_err(req, HTTPD_404_NOT_FOUND, "not found");
}

static esp_err_t scene_select_handler(httpd_req_t *req)
{
    REQUIRE_PROTECTED_ACCESS();
    keep_awake_for_http_mutation();

    int total = req->content_len;
    if (total <= 0 || total > 512) {
        return httpd_resp_send_err(req, HTTPD_400_BAD_REQUEST, "bad length");
    }
    char *body = malloc(total + 1);
    if (!body) return httpd_resp_send_500(req);
    int received = 0;
    while (received < total) {
        int r = httpd_req_recv(req, body + received, total - received);
        if (r <= 0) {
            free(body);
            return httpd_resp_send_err(req, HTTPD_400_BAD_REQUEST, "recv failed");
        }
        received += r;
    }
    body[total] = '\0';

    char scene_id[128];
    bool has_scene = form_value(body, "scene_id", scene_id, sizeof(scene_id));
    free(body);
    if (!has_scene || !scene_id[0]) {
        return httpd_resp_send_err(req, HTTPD_400_BAD_REQUEST, "missing scene_id");
    }
    log_http_command(req, "setCurrentScene", (size_t)total);
    esp_err_t err = fos_scenes_select(scene_id);
    if (err != ESP_OK) {
        return httpd_resp_send_err(req, HTTPD_400_BAD_REQUEST, esp_err_to_name(err));
    }
    if (s_render_cb) s_render_cb();
    httpd_resp_set_type(req, "application/json");
    return httpd_resp_send(req, "{\"ok\":true,\"queued\":true}", HTTPD_RESP_USE_STRLEN);
}

/* Local scene push: accept a scenes.json array, persist it to /state
 * and apply it on the next render — hot scene update over the LAN without
 * touching the backend. `one`: a single scene added or replaced, the rest
 * untouched, rendered only when it shows (?activate=1 shows it). */
static esp_err_t scenes_body_post(httpd_req_t *req, bool one)
{
    REQUIRE_PROTECTED_ACCESS();
    keep_awake_for_http_mutation();

    int total = req->content_len;
    if (total <= 0 || total > 512 * 1024) {
        return httpd_resp_send_err(req, HTTPD_400_BAD_REQUEST, "bad length");
    }
    char *body = fos_big_malloc(total + 1);
    if (!body) body = malloc(total + 1);
    if (!body) return httpd_resp_send_500(req);
    int received = 0;
    while (received < total) {
        int r = httpd_req_recv(req, body + received, total - received);
        if (r <= 0) {
            free(body);
            return httpd_resp_send_err(req, HTTPD_400_BAD_REQUEST, "recv failed");
        }
        received += r;
    }
    body[total] = '\0';

    log_http_command(req, one ? "scenePut" : "uploadScenes", (size_t)total);
    char scene_id[FOS_HTTP_UPLOAD_SCENE_ID_LEN];
    char activate_arg[4];
    bool activate = one && asset_query_param(req, "activate", activate_arg, sizeof(activate_arg)) &&
                    activate_arg[0] == '1';
    /* Shown at once: written as fast as flash goes, not paced around renders. */
    esp_err_t err = one ? fos_scenes_put(body, total, FOS_SCENES_SOURCE_LOCAL, activate, scene_id, sizeof(scene_id))
                        : fos_http_store_uploaded_scenes_payload(body, total);
    free(body);
    if (err != ESP_OK) return send_scenes_error(req, err);
    bool render = !one;
    if (activate) {
        fos_scenes_select(scene_id);
        render = true;
    }
    if (render && s_render_cb) s_render_cb();
    httpd_resp_set_type(req, "application/json");
    return httpd_resp_send(req, "{\"ok\":true}", HTTPD_RESP_USE_STRLEN);
}

static esp_err_t scenes_post_handler(httpd_req_t *req)
{
    return scenes_body_post(req, false);
}

/* Force a backend scenes sync on the next render pass. */
static esp_err_t scenes_sync_handler(httpd_req_t *req)
{
    REQUIRE_PROTECTED_ACCESS();
    keep_awake_for_http_mutation();

    log_http_command(req, "scenes_sync", 0);
    fos_scenes_request_sync();
    if (s_render_cb) s_render_cb();
    httpd_resp_set_type(req, "application/json");
    return httpd_resp_send(req, "{\"ok\":true}", HTTPD_RESP_USE_STRLEN);
}

/* Captive portal: any unknown URL (and the OS connectivity probes) redirect
 * to the setup page so phones pop the sign-in sheet. */
static esp_err_t portal_redirect_handler(httpd_req_t *req, httpd_err_code_t err)
{
    httpd_resp_set_status(req, "302 Found");
    httpd_resp_set_hdr(req, "Location", "http://192.168.4.1/");
    return httpd_resp_send(req, NULL, 0);
}

static esp_err_t probe_handler(httpd_req_t *req)
{
    return portal_redirect_handler(req, 0);
}

/* Incoming-request logging: every route is registered through a trampoline
 * (logged_dispatch) that times the real handler and emits one JSON log line
 * via frameos_nim_log_hook. Per-route state lives in a static table; each
 * registration (plain + TLS server both call register_routes) gets its own
 * slot, whose address becomes the registered user_ctx. */
typedef struct {
    esp_err_t (*handler)(httpd_req_t *req);
    void *user_ctx;
    httpd_method_t method;
    char uri[32];
} logged_route_t;

/* 32 routes per server, x2 servers (http + https), or 32 + 7 captive-portal
 * probes in portal mode. 72 leaves headroom for the next route. */
#define FOS_HTTP_MAX_LOGGED_ROUTES 72
/* 3.2 KB, read once a request: in PSRAM where the board has some, allocated
 * at the first route, so internal RAM keeps it for DMA, stacks and Wi-Fi. */
static logged_route_t *s_logged_routes = NULL;
static size_t s_logged_route_count = 0;

static bool path_has_suffix(const char *path, const char *suffix)
{
    size_t path_len = strlen(path);
    size_t suffix_len = strlen(suffix);
    if (suffix_len > path_len) return false;
    return strcmp(path + path_len - suffix_len, suffix) == 0;
}

/* True when POST <path> is a "frame update" (/api/frames/<id> or
 * /api/frames/<id>/), which already logs its own http:command line. */
static bool path_is_frame_update_root(const char *path)
{
    const char *prefix = "/api/frames/";
    size_t prefix_len = strlen(prefix);
    if (strncmp(path, prefix, prefix_len) != 0) return false;
    const char *p = path + prefix_len;
    if (*p < '0' || *p > '9') return false;
    while (*p >= '0' && *p <= '9') p++;
    return *p == '\0' || (p[0] == '/' && p[1] == '\0');
}

static bool should_log_request(int method, const char *path)
{
    /* High-frequency polling / image endpoints: never log. Matched on the
     * ACTUAL request path so /api/frames/<id>/... wildcards are covered. */
    if (path_has_suffix(path, "/ping") ||
        path_has_suffix(path, "/image") ||
        path_has_suffix(path, "/logs") ||
        path_has_suffix(path, "/metrics") ||
        path_has_suffix(path, "/status") ||
        strcmp(path, "/api/preview.bmp") == 0 ||
        strstr(path, "/scene_images/") != NULL) {
        return false;
    }

    /* Captive-portal probe paths (registered in portal mode only). */
    if (strcmp(path, "/generate_204") == 0 ||
        strcmp(path, "/gen_204") == 0 ||
        strcmp(path, "/hotspot-detect.html") == 0 ||
        strcmp(path, "/connecttest.txt") == 0 ||
        strcmp(path, "/ncsi.txt") == 0 ||
        strcmp(path, "/redirect") == 0 ||
        strcmp(path, "/success.txt") == 0) {
        return false;
    }

    /* POSTs whose handlers already emit an http:command line with command
     * detail (log_http_command / log_http_command_from_path) would double
     * log; keep the richer http:command line and skip http:request. */
    if (method == HTTP_POST) {
        if (strncmp(path, "/api/action/", strlen("/api/action/")) == 0 ||
            strstr(path, "/event/") != NULL ||
            path_has_suffix(path, "/reload") ||
            path_has_suffix(path, "/uploadScenes") ||
            path_has_suffix(path, "/upload_scenes") ||
            path_has_suffix(path, "/uploaded_scenes") ||
            path_has_suffix(path, "/assets/upload") ||
            path_has_suffix(path, "/assets/mkdir") ||
            path_has_suffix(path, "/assets/delete") ||
            path_has_suffix(path, "/assets/rename") ||
            path_has_suffix(path, "/assets/remount-sd") ||
            path_has_suffix(path, "/assets/format-sd") ||
            strcmp(path, "/api/scenes") == 0 ||
            path_is_frame_update_root(path)) {
            return false;
        }
    }

    return true;
}

/* A request that changes something, from a page that is not this device's
 * own. A browser that holds the device's login (it sends a remembered Basic
 * credential with every request to this address, another site's form
 * included), or one on the hotspot where there is no login to ask, would
 * otherwise carry out whatever any page it has open posts here: a new
 * backend address, a reboot, a scene. Such a request names its page in
 * Origin, and the device's own pages are the ones served under the Host it
 * was sent to (fos_url_origin_is_host). What sends no Origin is no browser's
 * cross-site request: the control planes, curl, the app. */
static __attribute__((noinline)) bool cross_site_write(httpd_req_t *req)
{
    if (req->method == HTTP_GET || req->method == HTTP_HEAD) return false;
    /* Not inlined: these are off the stack again before the handler runs. A
     * name too long for them is no address of this frame's. */
    char origin[160];
    char host[160];
    size_t origin_len = httpd_req_get_hdr_value_len(req, "Origin");
    if (origin_len == 0) return false;
    return origin_len >= sizeof(origin) ||
           httpd_req_get_hdr_value_str(req, "Origin", origin, sizeof(origin)) != ESP_OK ||
           httpd_req_get_hdr_value_str(req, "Host", host, sizeof(host)) != ESP_OK ||
           !fos_url_origin_is_host(origin, host);
}

static esp_err_t logged_dispatch(httpd_req_t *req)
{
    logged_route_t *route = (logged_route_t *)req->user_ctx;
    /* Restore the original user_ctx before dispatching: handlers such as
     * action_handler read their callback out of req->user_ctx. */
    req->user_ctx = route->user_ctx;
    /* Every route comes through here: asked once, before any handler. */
    if (cross_site_write(req)) {
        log_http_denied(req, 403);
        return httpd_resp_send_err(req, HTTPD_403_FORBIDDEN, "Cross-site request refused");
    }

    char path[272];
    bool have_path = copy_request_path(req, path, sizeof(path));
    if (!have_path || !should_log_request(req->method, path)) {
        return route->handler(req);
    }

    int64_t start_us = esp_timer_get_time();
    esp_err_t err = route->handler(req);
    int64_t elapsed_ms = (esp_timer_get_time() - start_us) / 1000;

    char *escaped_path = json_escape_dup(path);
    if (escaped_path) {
        char log_line[640];
        snprintf(log_line, sizeof(log_line),
                 "{\"event\":\"http:request\",\"source\":\"esp32\",\"method\":\"%s\","
                 "\"path\":\"%s\",\"ok\":%s,\"ms\":%lld}",
                 http_method_name(req->method), escaped_path,
                 err == ESP_OK ? "true" : "false", (long long)elapsed_ms);
        free(escaped_path);
        frameos_nim_log_hook(log_line);
    }
    return err;
}

static esp_err_t register_logged_route(httpd_handle_t server, const httpd_uri_t *route)
{
    if (s_logged_route_count >= FOS_HTTP_MAX_LOGGED_ROUTES) {
        ESP_LOGE(TAG, "logged route table full, cannot register %s", route->uri);
        return ESP_ERR_NO_MEM;
    }
    if (s_logged_routes == NULL) {
        s_logged_routes = fos_cold_calloc(FOS_HTTP_MAX_LOGGED_ROUTES, sizeof(logged_route_t));
        if (s_logged_routes == NULL) return ESP_ERR_NO_MEM;
    }
    logged_route_t *slot = &s_logged_routes[s_logged_route_count];
    slot->handler = route->handler;
    slot->user_ctx = route->user_ctx;
    slot->method = route->method;
    strlcpy(slot->uri, route->uri, sizeof(slot->uri));

    httpd_uri_t wrapped = *route;
    wrapped.handler = logged_dispatch;
    wrapped.user_ctx = slot;
    esp_err_t err = httpd_register_uri_handler(server, &wrapped);
    if (err == ESP_OK) s_logged_route_count++;
    return err;
}

static esp_err_t register_routes(httpd_handle_t server, bool portal_mode)
{
    esp_err_t err = ESP_OK;
#define REGISTER_ROUTE(route) do { \
        err = register_logged_route(server, &(route)); \
        if (err != ESP_OK) return err; \
    } while (0)

    const httpd_uri_t root = {.uri = "/", .method = HTTP_GET, .handler = root_get_handler};
    const httpd_uri_t ping = {.uri = "/ping", .method = HTTP_GET, .handler = ping_get_handler};
    const httpd_uri_t status = {.uri = "/status", .method = HTTP_GET, .handler = status_get_handler};
    const httpd_uri_t image = {.uri = "/image", .method = HTTP_GET, .handler = preview_bmp_handler};
    const httpd_uri_t state = {.uri = "/state", .method = HTTP_GET, .handler = state_alias_get_handler};
    const httpd_uri_t states = {.uri = "/states", .method = HTTP_GET, .handler = states_alias_get_handler};
    const httpd_uri_t uploaded = {.uri = "/getUploadedScenes", .method = HTTP_GET, .handler = uploaded_scenes_get_handler};
    const httpd_uri_t api_apps = {.uri = "/api/apps", .method = HTTP_GET, .handler = api_apps_get_handler};
    const httpd_uri_t api_frames = {.uri = "/api/frames", .method = HTTP_GET, .handler = frames_get_handler};
    const httpd_uri_t preview = {.uri = "/api/preview.bmp", .method = HTTP_GET, .handler = preview_bmp_handler};
    const httpd_uri_t setup = {.uri = "/api/setup", .method = HTTP_POST, .handler = setup_post_handler};
    const httpd_uri_t setup_get = {.uri = "/api/setup", .method = HTTP_GET, .handler = setup_get_handler};
    const httpd_uri_t scenes_info = {.uri = "/api/scenes", .method = HTTP_GET, .handler = scenes_get_handler};
    const httpd_uri_t scene_state = {.uri = "/api/scene-state", .method = HTTP_GET, .handler = scene_state_get_handler};
    const httpd_uri_t api_fonts = {.uri = "/api/fonts", .method = HTTP_GET, .handler = fonts_list_get_handler};
    const httpd_uri_t api_font_file = {.uri = "/api/fonts/*", .method = HTTP_GET, .handler = font_file_get_handler};
    REGISTER_ROUTE(root);
    REGISTER_ROUTE(ping);
    REGISTER_ROUTE(status);
    REGISTER_ROUTE(image);
    REGISTER_ROUTE(state);
    REGISTER_ROUTE(states);
    REGISTER_ROUTE(uploaded);
    REGISTER_ROUTE(api_apps);
    REGISTER_ROUTE(api_frames);
    REGISTER_ROUTE(preview);
    REGISTER_ROUTE(setup);
    REGISTER_ROUTE(setup_get);
    REGISTER_ROUTE(scenes_info);
    REGISTER_ROUTE(scene_state);
    REGISTER_ROUTE(api_fonts);
    REGISTER_ROUTE(api_font_file);

    httpd_uri_t render = {.uri = "/api/action/render", .method = HTTP_POST, .handler = action_handler, .user_ctx = s_render_cb};
    httpd_uri_t ota = {.uri = "/api/action/ota", .method = HTTP_POST, .handler = action_handler, .user_ctx = s_ota_cb};
    httpd_uri_t action_restart = {.uri = "/api/action/restart", .method = HTTP_POST, .handler = restart_post_handler};
    httpd_uri_t action_reboot = {.uri = "/api/action/reboot", .method = HTTP_POST, .handler = restart_post_handler};
    httpd_uri_t scene = {.uri = "/api/action/scene", .method = HTTP_POST, .handler = scene_select_handler};
    httpd_uri_t commands = {.uri = "/api/action/commands", .method = HTTP_POST, .handler = commands_post_handler};
    httpd_uri_t remount_sd = {.uri = "/api/action/remount-sd", .method = HTTP_POST, .handler = sd_remount_post_handler};
    httpd_uri_t format_sd = {.uri = "/api/action/format-sd", .method = HTTP_POST, .handler = sd_format_post_handler};
    REGISTER_ROUTE(render);
    REGISTER_ROUTE(ota);
    REGISTER_ROUTE(action_restart);
    REGISTER_ROUTE(action_reboot);
    REGISTER_ROUTE(scene);
    REGISTER_ROUTE(commands);
    REGISTER_ROUTE(remount_sd);
    REGISTER_ROUTE(format_sd);

    httpd_uri_t scenes = {.uri = "/api/scenes", .method = HTTP_POST, .handler = scenes_post_handler};
    httpd_uri_t scenes_sync = {.uri = "/api/action/scenes_sync", .method = HTTP_POST, .handler = scenes_sync_handler};
    httpd_uri_t upload_scenes = {.uri = "/uploadScenes", .method = HTTP_POST, .handler = scenes_post_handler};
    httpd_uri_t reload = {.uri = "/reload", .method = HTTP_POST, .handler = reload_post_handler};
    httpd_uri_t event = {.uri = "/event/*", .method = HTTP_POST, .handler = event_post_handler};
    httpd_uri_t frame_api_get = {.uri = "/api/frames/*", .method = HTTP_GET, .handler = frame_api_get_handler};
    httpd_uri_t frame_api_post = {.uri = "/api/frames/*", .method = HTTP_POST, .handler = frame_api_post_handler};
    REGISTER_ROUTE(scenes);
    REGISTER_ROUTE(scenes_sync);
    REGISTER_ROUTE(upload_scenes);
    REGISTER_ROUTE(reload);
    REGISTER_ROUTE(event);
    REGISTER_ROUTE(frame_api_get);
    REGISTER_ROUTE(frame_api_post);
    /* Both methods in one slot: the TLS server registers every route again. */
    httpd_uri_t adopt = {.uri = "/api/adopt", .method = HTTP_ANY, .handler = adopt_handler};
    REGISTER_ROUTE(adopt);

    if (portal_mode) {
        static const char *probes[] = {
            "/generate_204", "/gen_204", "/hotspot-detect.html",
            "/connecttest.txt", "/ncsi.txt", "/redirect", "/success.txt",
        };
        for (size_t i = 0; i < sizeof(probes) / sizeof(probes[0]); i++) {
            httpd_uri_t probe = {.uri = probes[i], .method = HTTP_GET, .handler = probe_handler};
            REGISTER_ROUTE(probe);
        }
        err = httpd_register_err_handler(server, HTTPD_404_NOT_FOUND, portal_redirect_handler);
        if (err != ESP_OK) return err;
    }

    return ESP_OK;
#undef REGISTER_ROUTE
}

static void configure_httpd_defaults(httpd_config_t *config)
{
    /* 32 fixed routes + 7 captive-portal probes = 39 in portal mode, and a
     * registration past the cap fails the boot rather than dropping quietly.
     * Each slot is a small struct, so keep real headroom for the next route. */
    config->max_uri_handlers = 48;
#if CONFIG_SPIRAM
    config->max_open_sockets = 7;
    config->backlog_conn = 8;
#else
    config->max_open_sockets = 4;
    config->backlog_conn = 4;
#endif
    config->recv_wait_timeout = 5;
    config->send_wait_timeout = 5;
    config->lru_purge_enable = true;
    /* Sized from the measured peak (docs/esp32-memory.md, "Task stacks"): a
     * one-scene put (`POST /api/frames/<id>/scenes`, the scene parsed and
     * written to its slot on this task) used 7,537 of the 8,192 bytes this
     * stack had. Peak + 50 %, the rule for every stack sized from a probe. */
    config->stack_size = FOS_HTTPD_STACK_BYTES;
#if CONFIG_FREERTOS_TASK_CREATE_ALLOW_EXT_MEM
    /* HTTP handlers update SPIFFS state. SPI flash operations disable cache,
     * so the httpd task stack must remain in internal RAM. */
    config->task_caps = MALLOC_CAP_INTERNAL | MALLOC_CAP_8BIT;
#endif
    config->uri_match_fn = httpd_uri_match_wildcard;
}

/* The frame's own API did not come up: said to the plane too, because a
 * board's console may be out of reach (a USB disk's is the UART's alone) and
 * nothing else on the plane would show it. */
static void log_http_down(const char *step, esp_err_t err)
{
    char line[200];
    snprintf(line, sizeof(line),
             "{\"event\":\"http:down\",\"source\":\"esp32\",\"step\":\"%s\",\"error\":\"%s\","
             "\"internalFree\":%u,\"internalLargest\":%u}",
             step, esp_err_to_name(err), (unsigned)heap_caps_get_free_size(MALLOC_CAP_INTERNAL | MALLOC_CAP_8BIT),
             (unsigned)heap_caps_get_largest_free_block(MALLOC_CAP_INTERNAL | MALLOC_CAP_8BIT));
    frameos_nim_log_hook(line);
}

esp_err_t fos_http_start(bool portal_mode)
{
    if (s_http_server || s_https_server) return ESP_OK;
    s_portal_mode = portal_mode;
    s_logged_route_count = 0;

    httpd_config_t config = HTTPD_DEFAULT_CONFIG();
    configure_httpd_defaults(&config);
    esp_err_t err = httpd_start(&s_http_server, &config);
    if (err != ESP_OK) {
        ESP_LOGE(TAG, "httpd_start failed: %s", esp_err_to_name(err));
        log_http_down("start", err);
        return err;
    }

    err = register_routes(s_http_server, portal_mode);
    if (err != ESP_OK) {
        ESP_LOGE(TAG, "http route registration failed: %s", esp_err_to_name(err));
        log_http_down("routes", err);
        httpd_stop(s_http_server);
        s_http_server = NULL;
        return err;
    }

    ESP_LOGI(TAG, "http server up (%s mode)", portal_mode ? "portal" : "status");
    if (!portal_mode) {
        fos_config_t *frame_config = fos_config();
        bool has_tls_material = frame_config->tls_server_cert[0] && frame_config->tls_server_key[0];
        if (frame_config->tls_enable && has_tls_material) {
            s_https_state = "skipped: low memory";
            if (https_heap_ready()) {
                httpd_ssl_config_t tls_config = HTTPD_SSL_CONFIG_DEFAULT();
                configure_httpd_defaults(&tls_config.httpd);
                /* TLS sockets cost ~40KB each before route handlers allocate
                 * their own response buffers. Keep this tiny on ESP32-S3 so a
                 * browser cannot starve the renderer or AES write path. */
                tls_config.httpd.max_open_sockets = FOS_HTTPS_MAX_OPEN_SOCKETS;
                tls_config.httpd.backlog_conn = FOS_HTTPS_BACKLOG_CONN;
                /* The same handlers, and the TLS handshake (4.6 KB) never
                 * deeper than the scene put (7.3 KB): the same size. */
                tls_config.httpd.stack_size = FOS_HTTPD_STACK_BYTES;
                tls_config.port_secure = frame_config->tls_port > 0 ? frame_config->tls_port : 8443;
                tls_config.servercert = (const uint8_t *)frame_config->tls_server_cert;
                tls_config.servercert_len = strlen(frame_config->tls_server_cert) + 1;
                tls_config.prvtkey_pem = (const uint8_t *)frame_config->tls_server_key;
                tls_config.prvtkey_len = strlen(frame_config->tls_server_key) + 1;

                err = httpd_ssl_start(&s_https_server, &tls_config);
                if (err == ESP_OK) {
                    err = register_routes(s_https_server, false);
                    if (err != ESP_OK) {
                        ESP_LOGE(TAG, "https route registration failed: %s", esp_err_to_name(err));
                        httpd_ssl_stop(s_https_server);
                        s_https_server = NULL;
                        s_https_state = "failed: routes";
                    } else {
                        ESP_LOGI(TAG, "https server up on port %u", (unsigned)tls_config.port_secure);
                        s_https_state = "running";
                        /* With TLS up, only the TLS port: what the frame has
                         * always reported (`expose_only_port`), and what a
                         * Pi does by default. A client that still tries the
                         * plain port is refused the connection before it has
                         * sent its key or its login in the clear. The plain
                         * server stays whenever TLS did not come up, and in
                         * the setup hotspot, which never starts TLS. */
                        httpd_stop(s_http_server);
                        s_http_server = NULL;
                    }
                } else {
                    ESP_LOGE(TAG, "httpd_ssl_start failed: %s", esp_err_to_name(err));
                    s_https_state = "failed: start";
                }
            }
        } else if (frame_config->tls_enable) {
            ESP_LOGW(TAG, "https requested but TLS certificate or key is missing");
            s_https_state = "no certificate";
        } else {
            s_https_state = "off";
        }
    }
    return ESP_OK;
}

const char *fos_http_https_state(void)
{
    return s_https_server ? "running" : s_https_state;
}

bool fos_http_is_running(void)
{
    return s_http_server != NULL || s_https_server != NULL;
}

void fos_http_stop(void)
{
    if (s_https_server) {
        httpd_ssl_stop(s_https_server);
        s_https_server = NULL;
    }
    if (s_http_server) {
        httpd_stop(s_http_server);
        s_http_server = NULL;
    }
}
