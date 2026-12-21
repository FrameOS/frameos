/* Stub used when the Nim runtime hasn't been compiled in (no nimcache/).
 * See build_nim.sh for producing the real thing. */
#include "frameos_nim.h"

#include <stdio.h>
#include <string.h>

#include "esp_crt_bundle.h"
#include "esp_http_client.h"
#include "esp_heap_caps.h"
#include "esp_log.h"
#include "esp_timer.h"
#include "freertos/FreeRTOS.h"

/* A thin client's few log lines to its backend, each in a slot of its own so
 * that none displaces another before its POST:
 *  - bootup: the frame is up, its version, its panel and its address. Tried
 *    once: a backend that is down hears of the frame from its next pull.
 *  - render:done: the first render this boot that completed, which also ends
 *    the backend's deploy progress. Tried until a POST lands, at most
 *    STUB_DONE_TRIES times.
 *  - metrics: one sample per STUB_METRICS_EVERY_US at most. Tried once; the
 *    next sample takes its place.
 * Not the rest: each POST is a TLS session, and on a board without PSRAM that
 * is internal RAM the next picture's pull needs (#1217). The lines waiting go
 * up together in one POST. Nothing goes to the cloud from here. */
#define STUB_LINE_MAX 384
/* log_metrics_sample() (fos_client.c) writes its line into 768 bytes. */
#define STUB_METRICS_MAX 768
#define STUB_DONE_TRIES 3
#define STUB_METRICS_EVERY_US (15LL * 60 * 1000000)
/* Below this largest internal block a TLS session does not fit: only bootup
 * goes, as it always did, and the other lines wait for room. */
#define STUB_TLS_MIN_BLOCK 28672

static char s_stub_backend_url[192] = "";
static char s_stub_backend_auth[192] = "";
static bool s_stub_send_logs = false;
static bool s_stub_upload_enabled = false;
static portMUX_TYPE s_stub_log_lock = portMUX_INITIALIZER_UNLOCKED;

enum { STUB_SLOT_BOOTUP, STUB_SLOT_DONE, STUB_SLOT_METRICS, STUB_SLOT_COUNT };
typedef struct {
    char *line;          /* a JSON object */
    size_t cap;
    uint8_t tries_left;  /* > 0 while the line waits for its POST */
    bool in_flight;      /* its POST is running: the line is not to change */
} stub_slot_t;
static char s_stub_bootup[STUB_LINE_MAX];
static char s_stub_done[STUB_LINE_MAX];
static char s_stub_metrics[STUB_METRICS_MAX];
static stub_slot_t s_stub_slots[STUB_SLOT_COUNT] = {
    [STUB_SLOT_BOOTUP] = { s_stub_bootup, sizeof(s_stub_bootup), 0, false },
    [STUB_SLOT_DONE] = { s_stub_done, sizeof(s_stub_done), 0, false },
    [STUB_SLOT_METRICS] = { s_stub_metrics, sizeof(s_stub_metrics), 0, false },
};
/* Taken once a boot, whether its POST landed or not. */
static bool s_stub_bootup_taken = false;
static bool s_stub_done_taken = false;
static bool s_stub_metrics_taken = false;
static int64_t s_stub_metrics_taken_us = 0;

bool frameos_nim_available(void) { return false; }
void frameos_nim_set_render_buffer_hooks(void *(*acquire)(size_t len), void (*release)(void *ptr)) { (void)acquire; (void)release; }
void frameos_nim_set_realloc_outside_lock(bool on) { (void)on; }
void frameos_nim_set_scene_select_hook(bool (*select)(const char *scene_id)) { (void)select; }
void frameos_nim_set_runtime_command_hook(bool (*hook)(const char *command, const char *payload_json)) { (void)hook; }
void frameos_nim_set_display_power_hook(void (*hook)(bool on)) { (void)hook; }
void frameos_nim_display_power(bool on) { (void)on; }
void frameos_nim_set_scene_state_hooks(char *(*load)(const char *scene_id),
                                       bool (*save)(const char *scene_id, const char *json))
{
    (void)load; (void)save;
}
char *frameos_nim_scene_state_load(const char *scene_id) { (void)scene_id; return NULL; }
bool frameos_nim_scene_state_save(const char *scene_id, const char *json) { (void)scene_id; (void)json; return false; }
bool frameos_nim_reserve_canvas(size_t len) { (void)len; return false; }
void *frameos_nim_canvas_buffer(size_t len) { (void)len; return NULL; }
size_t frameos_nim_canvas_reserved(void) { return 0; }
void frameos_nim_share_canvas(void *buffer, size_t len) { (void)buffer; (void)len; }
bool frameos_nim_canvas_shared(void) { return false; }
void *frameos_nim_shared_canvas_buffer(void) { return NULL; }
void frameos_nim_canvas_forget(void) {}
bool frameos_nim_init(int width, int height, const char *frame_name,
                      uint32_t max_http_response_bytes, const char *backend_url,
                      const char *api_key, bool server_send_logs, int rotate)
{
    (void)width; (void)height; (void)frame_name; (void)max_http_response_bytes;
    (void)rotate;
    s_stub_backend_url[0] = '\0';
    s_stub_backend_auth[0] = '\0';
    s_stub_send_logs = server_send_logs;
    if (backend_url && backend_url[0]) {
        strlcpy(s_stub_backend_url, backend_url, sizeof(s_stub_backend_url));
        size_t len = strlen(s_stub_backend_url);
        while (len > 0 && s_stub_backend_url[len - 1] == '/') s_stub_backend_url[--len] = '\0';
    }
    if (api_key && api_key[0]) {
        snprintf(s_stub_backend_auth, sizeof(s_stub_backend_auth), "Bearer %s", api_key);
    }
    return false;
}
int frameos_nim_render(uint8_t *buf, size_t len, int pixel_format)
{
    (void)buf; (void)len; (void)pixel_format;
    return -1;
}
void frameos_nim_apply_service_settings(const char *json) { (void)json; }
int frameos_nim_set_scene_catalog(const char *index_json) { (void)index_json; return 0; }
int frameos_nim_load_scene(const char *scene_json) { (void)scene_json; return 0; }
void frameos_nim_drop_scene(void) {}
void frameos_nim_request_fresh_pass(void) {}
void frameos_nim_set_interactive(bool on) { (void)on; }
bool frameos_nim_chrome_owed(void) { return false; }

int frameos_nim_repack_alloc(uint8_t **buf, size_t *len, int pixel_format)
{
    (void)pixel_format;
    if (buf) *buf = NULL;
    if (len) *len = 0;
    return -1;
}

int frameos_nim_render_alloc(uint8_t **buf, size_t *len, int pixel_format)
{
    (void)pixel_format;
    if (buf) *buf = NULL;
    if (len) *len = 0;
    return -1;
}
bool frameos_nim_render_damage(int *x, int *y, int *w, int *h)
{
    (void)x;
    (void)y;
    (void)w;
    (void)h;
    return false;
}
int frameos_nim_render_1bpp(uint8_t *buf, size_t len) { return frameos_nim_render(buf, len, 1); }
int frameos_nim_render_panel(uint8_t *buf, size_t len, int pixel_format, uint32_t generation)
{
    (void)generation;
    return frameos_nim_render(buf, len, pixel_format);
}
void frameos_nim_set_quiet(bool quiet) { (void)quiet; }
void frameos_nim_set_keep_js(bool keep) { (void)keep; }
void frameos_nim_set_storages(const char *internal_path, bool card) { (void)internal_path; (void)card; }
size_t frameos_nim_js_runtime_bytes(void) { return 0; }
const char *frameos_nim_info(void) { return "nim runtime not compiled in"; }
void frameos_nim_current_scene_id(char *out, size_t len) { if (out && len) out[0] = '\0'; }
void frameos_nim_current_scene(char *id, size_t id_len, char *name, size_t name_len)
{
    if (id && id_len) id[0] = '\0';
    if (name && name_len) name[0] = '\0';
}
const char *frameos_nim_scene_info_json(void) { return "{\"loaded\":0,\"available\":0,\"hasScene\":false,\"scenes\":[]}"; }
const char *frameos_nim_scene_state_json(void) { return "{}"; }
/* No runtime, no lock to wait for: the _wait variants never time out here. */
const char *frameos_nim_scene_info_json_wait(int timeout_ms) { (void)timeout_ms; return frameos_nim_scene_info_json(); }
const char *frameos_nim_scene_state_json_wait(int timeout_ms) { (void)timeout_ms; return frameos_nim_scene_state_json(); }
bool frameos_nim_scene_snapshot_wait(int timeout_ms, const char **info_json, const char **state_json)
{
    (void)timeout_ms;
    if (info_json) *info_json = frameos_nim_scene_info_json();
    if (state_json) *state_json = frameos_nim_scene_state_json();
    return true;
}
bool frameos_nim_open_home(void) { return false; }

bool frameos_nim_set_scene(const char *scene_id)
{
    (void)scene_id;
    return false;
}
bool frameos_nim_scene_running(const char *scene_id)
{
    (void)scene_id;
    return false;
}
int frameos_nim_load_scenes(const char *const *scenes, const size_t *lens, int count)
{
    (void)scenes;
    (void)lens;
    (void)count;
    return 0;
}
void frameos_nim_set_debug(int enabled) { (void)enabled; }
void frameos_nim_set_scaling_mode(const char *mode) { (void)mode; }
void frameos_nim_set_render_scale(double scale) { (void)scale; }
bool frameos_nim_set_rotation(int rotate) { (void)rotate; return false; }
void frameos_nim_set_colors(const char *json) { (void)json; }
void frameos_nim_set_palette(const char *json) { (void)json; }
void frameos_nim_set_event_map(const char *json) { (void)json; }
void frameos_nim_restore_lock(int rule, bool touched) { (void)rule; (void)touched; }
bool frameos_nim_set_keyboard_layout_json(const char *json)
{
    (void)json;
    return false;
}
void frameos_nim_set_status_info(const fos_status_info_t *info) { (void)info; }
bool frameos_nim_set_portal_screen(const char *ssid, const char *pass, const char *ip)
{
    (void)ssid;
    (void)pass;
    (void)ip;
    return false;
}
void frameos_nim_set_time_zone(const char *time_zone) { (void)time_zone; }
bool frameos_nim_load_tz_data(const char *slice_json, const char *time_zone, char *rule_out, size_t rule_len)
{
    (void)slice_json; (void)time_zone;
    if (rule_out && rule_len) rule_out[0] = '\0';
    return false;
}
double frameos_nim_scene_interval(void) { return 0; }
bool frameos_nim_scene_awaited(void) { return true; }
double frameos_nim_next_sleep(void) { return -1; }
bool frameos_nim_render_requested(void) { return false; }
void frameos_nim_keep_press_map(bool keep) { (void)keep; }
int frameos_nim_press_map_takes(int x, int y)
{
    (void)x;
    (void)y;
    return -1;
}
int frameos_nim_press_map_find(int x, int y, uint16_t box[4])
{
    (void)x;
    (void)y;
    (void)box;
    return -1;
}
bool frameos_nim_tick(void) { return false; }
int frameos_nim_next_async_ms(void) { return -1; }
bool frameos_nim_idle_pending(void) { return false; }
bool frameos_nim_idle_work(void) { return false; }
/* fos_js_io.h: no scenes run here, so no scene store either. */
bool fos_js_io_run(void (*job)(void *), void *arg)
{
    (void)job; (void)arg;
    return false;
}
bool frameos_nim_send_event(uint32_t origin, const char *event, const char *payload_json)
{
    (void)origin; (void)event; (void)payload_json;
    return false;
}
bool frameos_nim_send_input(uint32_t origin, const fos_input_t *input)
{
    (void)origin; (void)input;
    return false;
}
bool frameos_nim_send_event_wait(uint32_t origin, const char *event, const char *payload_json,
                                 int timeout_ms, bool *busy)
{
    (void)origin; (void)event; (void)payload_json; (void)timeout_ms;
    if (busy) *busy = false;
    return false;
}
void frameos_nim_log_hook(const char *msg)
{
    if (!msg || !s_stub_send_logs) return;
    int slot;
    if (strstr(msg, "\"event\":\"bootup\"") != NULL) {
        slot = STUB_SLOT_BOOTUP;
    } else if (strstr(msg, "\"event\":\"metrics\"") != NULL) {
        slot = STUB_SLOT_METRICS;
    } else if (strstr(msg, "\"stage\":\"complete\"") != NULL && strstr(msg, "\"status\":\"error\"") == NULL) {
        slot = STUB_SLOT_DONE;
    } else {
        return;
    }
    stub_slot_t *s = &s_stub_slots[slot];
    size_t len = strlen(msg);
    if (len >= s->cap) {
        ESP_LOGW("fos_stub_log", "log line of %u bytes does not fit its %u-byte slot", (unsigned)len,
                 (unsigned)s->cap);
        return;
    }
    int64_t now = esp_timer_get_time();
    taskENTER_CRITICAL(&s_stub_log_lock);
    bool take = !s->in_flight;
    if (slot == STUB_SLOT_BOOTUP) {
        take = take && !s_stub_bootup_taken;
    } else if (slot == STUB_SLOT_DONE) {
        take = take && !s_stub_done_taken;
    } else {
        take = take && (!s_stub_metrics_taken || now - s_stub_metrics_taken_us >= STUB_METRICS_EVERY_US);
    }
    if (take) {
        memcpy(s->line, msg, len + 1);
        s->tries_left = slot == STUB_SLOT_DONE ? STUB_DONE_TRIES : 1;
        if (slot == STUB_SLOT_BOOTUP) {
            s_stub_bootup_taken = true;
        } else if (slot == STUB_SLOT_DONE) {
            s_stub_done_taken = true;
        } else {
            s_stub_metrics_taken = true;
            s_stub_metrics_taken_us = now;
        }
    }
    taskEXIT_CRITICAL(&s_stub_log_lock);
}
size_t frameos_nim_log_recent(frameos_log_entry_t *out, size_t max)
{
    (void)out; (void)max;
    return 0;
}
void frameos_nim_set_log_tap(void (*tap)(const char *line, uint32_t seq)) { (void)tap; }
void frameos_nim_set_log_upload_enabled(bool enabled) { s_stub_upload_enabled = enabled; }
static bool stub_write_all(esp_http_client_handle_t client, const char *data, size_t len)
{
    while (len > 0) {
        int n = esp_http_client_write(client, data, (int)len);
        if (n <= 0) return false;
        data += n;
        len -= (size_t)n;
    }
    return true;
}

/* Sends the lines waiting as one {"logs":[...]} body, streamed from their
 * slots, so no second copy of them sits on the caller's stack. */
bool frameos_nim_flush_log_batch(void)
{
    if (!s_stub_send_logs || !s_stub_upload_enabled) return false;
    if (!s_stub_backend_url[0] || !s_stub_backend_auth[0]) return false;
    bool roomy = heap_caps_get_largest_free_block(MALLOC_CAP_INTERNAL | MALLOC_CAP_8BIT) >= STUB_TLS_MIN_BLOCK;
    bool picked[STUB_SLOT_COUNT] = { false };
    int count = 0;
    taskENTER_CRITICAL(&s_stub_log_lock);
    for (int i = 0; i < STUB_SLOT_COUNT; i++) {
        if (s_stub_slots[i].tries_left > 0 && (roomy || i == STUB_SLOT_BOOTUP)) {
            s_stub_slots[i].in_flight = true;
            picked[i] = true;
            count++;
        }
    }
    taskEXIT_CRITICAL(&s_stub_log_lock);
    if (count == 0) return false;

    /* In flight, a slot's line does not change: it is read without the lock. */
    static const char head[] = "{\"logs\":[";
    static const char tail[] = "]}";
    size_t total = sizeof(head) - 1 + sizeof(tail) - 1 + (size_t)(count - 1);
    for (int i = 0; i < STUB_SLOT_COUNT; i++) {
        if (picked[i]) total += strlen(s_stub_slots[i].line);
    }

    char url[sizeof(s_stub_backend_url) + 16];
    snprintf(url, sizeof(url), "%s/api/log", s_stub_backend_url);
    esp_http_client_config_t cfg = {
        .url = url,
        .method = HTTP_METHOD_POST,
        .timeout_ms = 5000,
        .crt_bundle_attach = esp_crt_bundle_attach,
        .buffer_size = 1024,
    };
    esp_err_t err = ESP_FAIL;
    int status = 0;
    esp_http_client_handle_t client = esp_http_client_init(&cfg);
    if (client) {
        esp_http_client_set_header(client, "Authorization", s_stub_backend_auth);
        esp_http_client_set_header(client, "Content-Type", "application/json");
        esp_http_client_set_header(client, "User-Agent", "FrameOS-ESP32/1");
        err = esp_http_client_open(client, (int)total);
        if (err == ESP_OK) {
            bool wrote = stub_write_all(client, head, sizeof(head) - 1);
            bool first = true;
            for (int i = 0; wrote && i < STUB_SLOT_COUNT; i++) {
                if (!picked[i]) continue;
                if (!first) wrote = stub_write_all(client, ",", 1);
                first = false;
                if (wrote) wrote = stub_write_all(client, s_stub_slots[i].line, strlen(s_stub_slots[i].line));
            }
            if (wrote) wrote = stub_write_all(client, tail, sizeof(tail) - 1);
            if (!wrote || esp_http_client_fetch_headers(client) < 0) err = ESP_FAIL;
            status = esp_http_client_get_status_code(client);
            esp_http_client_close(client);
        }
        esp_http_client_cleanup(client);
    }
    bool ok = err == ESP_OK && status >= 200 && status < 300;

    taskENTER_CRITICAL(&s_stub_log_lock);
    for (int i = 0; i < STUB_SLOT_COUNT; i++) {
        if (!picked[i]) continue;
        s_stub_slots[i].in_flight = false;
        s_stub_slots[i].tries_left = ok ? 0 : (uint8_t)(s_stub_slots[i].tries_left - 1);
    }
    taskEXIT_CRITICAL(&s_stub_log_lock);
    if (!ok) {
        ESP_LOGW("fos_stub_log", "log POST of %d line(s) failed: err=%s status=%d", count, esp_err_to_name(err),
                 status);
    }
    return ok;
}
void frameos_nim_flush_logs(void)
{
    frameos_nim_flush_log_batch();
}
uint8_t *fos_nim_http_request(const char *method, const char *url,
                              const void *body, size_t body_len,
                              const char *headers, size_t headers_len,
                              int timeout_ms, size_t max_bytes,
                              int *out_status, size_t *out_len)
{
    (void)method; (void)url; (void)body; (void)body_len;
    (void)headers; (void)headers_len;
    (void)timeout_ms; (void)max_bytes;
    *out_status = 0;
    *out_len = 0;
    return 0;
}
void fos_nim_http_free(void *ptr) { (void)ptr; }
uint32_t fos_nim_http_connect_retries(void) { return 0; }
void fos_nim_http_set_spill_dir(const char *dir, size_t max_spill_bytes)
{
    (void)dir; (void)max_spill_bytes;
}
void fos_nim_http_set_spill_force_bytes(size_t threshold) { (void)threshold; }
fos_nim_http_chunk *fos_nim_http_request_chunked(const char *method, const char *url,
                                                 const void *body, size_t body_len,
                                                 const char *headers, size_t headers_len,
                                                 int timeout_ms, size_t max_bytes,
                                                 int *out_status, size_t *out_chunk_count)
{
    (void)method; (void)url; (void)body; (void)body_len; (void)headers; (void)headers_len;
    (void)timeout_ms; (void)max_bytes;
    if (out_status) *out_status = 0;
    if (out_chunk_count) *out_chunk_count = 0;
    return NULL;
}
fos_nim_http_chunk *fos_nim_http_request_chunked_spill(const char *method, const char *url,
                                                       const void *body, size_t body_len,
                                                       const char *headers, size_t headers_len,
                                                       int timeout_ms, size_t max_bytes,
                                                       int *out_status, size_t *out_chunk_count,
                                                       char **out_spill_path, size_t *out_spill_len,
                                                       char *out_headers)
{
    (void)out_headers;
    if (out_spill_path) *out_spill_path = NULL;
    if (out_spill_len) *out_spill_len = 0;
    return fos_nim_http_request_chunked(method, url, body, body_len, headers, headers_len,
                                        timeout_ms, max_bytes, out_status, out_chunk_count);
}
void fos_nim_http_free_chunks(fos_nim_http_chunk *chunks, size_t count) { (void)chunks; (void)count; }
fos_nim_http_stream *fos_nim_http_stream_open(const char *url, const char *headers, size_t headers_len,
                                              int timeout_ms, int *out_status, int64_t *out_content_length,
                                              char *out_url, size_t out_url_len,
                                              char *err_buf, size_t err_buf_len)
{
    (void)url; (void)headers; (void)headers_len; (void)timeout_ms; (void)out_url; (void)out_url_len;
    if (out_status) *out_status = 0;
    if (out_content_length) *out_content_length = -1;
    if (err_buf && err_buf_len > 0) snprintf(err_buf, err_buf_len, "nim runtime not compiled in");
    return NULL;
}
int fos_nim_http_stream_read(fos_nim_http_stream *stream, void *buf, size_t len)
{
    (void)stream; (void)buf; (void)len;
    return -1;
}
void fos_nim_http_stream_close(fos_nim_http_stream *stream) { (void)stream; }
void fos_render_breathe(void) {}
void fos_render_breathe_reset(void) {}
void frameos_nim_set_canvas_heap_bytes(size_t bytes) { (void)bytes; }
