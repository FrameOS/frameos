/* Stub used when the Nim runtime hasn't been compiled in (no nimcache/).
 * See build_nim.sh for producing the real thing. */
#include "frameos_nim.h"

#include <stdio.h>
#include <string.h>

#include "esp_crt_bundle.h"
#include "esp_http_client.h"
#include "esp_log.h"
#include "freertos/FreeRTOS.h"
#include "freertos/semphr.h"

#define STUB_LOG_SLOTS 2
#define STUB_LOG_LINE_MAX 384

static char s_stub_backend_url[192] = "";
static char s_stub_backend_auth[192] = "";
static bool s_stub_send_logs = false;
static bool s_stub_upload_enabled = false;
static SemaphoreHandle_t s_stub_log_lock = NULL;
static char s_stub_logs[STUB_LOG_SLOTS][STUB_LOG_LINE_MAX];
static size_t s_stub_log_head = 0;
static size_t s_stub_log_count = 0;

static void stub_ensure_lock(void)
{
    if (!s_stub_log_lock) s_stub_log_lock = xSemaphoreCreateMutex();
}

static size_t stub_append_escaped_json(char *dst, size_t cap, size_t pos, const char *line)
{
    const char *p = line;
    while (*p == ' ' || *p == '\t') p++;
    if (*p == '{') {
        size_t n = strlen(p);
        if (pos + n < cap) {
            memcpy(dst + pos, p, n);
            pos += n;
        }
        return pos;
    }
    int n = snprintf(dst + pos, cap > pos ? cap - pos : 0, "{\"event\":\"log\",\"source\":\"esp32\",\"line\":\"");
    if (n > 0 && pos + (size_t)n < cap) pos += (size_t)n;
    for (const char *c = line; *c && pos + 8 < cap; c++) {
        if (*c == '"' || *c == '\\') {
            dst[pos++] = '\\';
            dst[pos++] = *c;
        } else if (*c == '\n') {
            dst[pos++] = '\\';
            dst[pos++] = 'n';
        } else if (*c == '\r') {
            continue;
        } else if ((unsigned char)*c >= 0x20) {
            dst[pos++] = *c;
        }
    }
    if (pos + 3 < cap) {
        dst[pos++] = '"';
        dst[pos++] = '}';
    }
    dst[pos] = '\0';
    return pos;
}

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
void frameos_nim_set_fusion(int enabled) { (void)enabled; }
void frameos_nim_set_scaling_mode(const char *mode) { (void)mode; }
void frameos_nim_set_render_scale(double scale) { (void)scale; }
bool frameos_nim_set_rotation(int rotate) { (void)rotate; return false; }
void frameos_nim_set_colors(const char *json) { (void)json; }
void frameos_nim_set_palette(const char *json) { (void)json; }
void frameos_nim_set_event_map(const char *json) { (void)json; }
bool frameos_nim_set_keyboard_layout_json(const char *json)
{
    (void)json;
    return false;
}
void frameos_nim_set_status_info(const char *info_json) { (void)info_json; }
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
bool frameos_nim_send_event_wait(uint32_t origin, const char *event, const char *payload_json,
                                 int timeout_ms, bool *busy)
{
    (void)origin; (void)event; (void)payload_json; (void)timeout_ms;
    if (busy) *busy = false;
    return false;
}
static bool s_stub_bootup_sent = false;
void frameos_nim_log_hook(const char *msg)
{
    if (!msg || !msg[0] || !s_stub_send_logs || !s_stub_upload_enabled) return;
    if (s_stub_bootup_sent || strstr(msg, "bootup") == NULL) return;
    if (!s_stub_backend_url[0] || !s_stub_backend_auth[0]) return;
    stub_ensure_lock();
    if (!s_stub_log_lock || xSemaphoreTake(s_stub_log_lock, pdMS_TO_TICKS(50)) != pdTRUE) return;
    size_t idx = (s_stub_log_head + s_stub_log_count) % STUB_LOG_SLOTS;
    if (s_stub_log_count == STUB_LOG_SLOTS) {
        s_stub_log_head = (s_stub_log_head + 1) % STUB_LOG_SLOTS;
    } else {
        s_stub_log_count++;
    }
    strlcpy(s_stub_logs[idx], msg, STUB_LOG_LINE_MAX);
    xSemaphoreGive(s_stub_log_lock);
}
size_t frameos_nim_log_recent(frameos_log_entry_t *out, size_t max)
{
    (void)out; (void)max;
    return 0;
}
void frameos_nim_set_log_tap(void (*tap)(const char *line, uint32_t seq)) { (void)tap; }
void frameos_nim_set_log_upload_enabled(bool enabled) { s_stub_upload_enabled = enabled; }
bool frameos_nim_flush_log_batch(void)
{
    if (!s_stub_send_logs || !s_stub_upload_enabled || !s_stub_backend_url[0] || !s_stub_backend_auth[0]) return false;
    stub_ensure_lock();
    if (!s_stub_log_lock || xSemaphoreTake(s_stub_log_lock, pdMS_TO_TICKS(50)) != pdTRUE) return false;
    if (s_stub_log_count == 0) {
        xSemaphoreGive(s_stub_log_lock);
        return false;
    }
    char body[896];
    size_t pos = 0;
    pos += (size_t)snprintf(body, sizeof(body), "{\"logs\":[");
    bool first = true;
    while (s_stub_log_count > 0 && pos + 64 < sizeof(body)) {
        const char *line = s_stub_logs[s_stub_log_head];
        size_t need = strlen(line) + 64;
        if (!first && pos + need >= sizeof(body) - 4) break;
        if (!first) body[pos++] = ',';
        pos = stub_append_escaped_json(body, sizeof(body) - 4, pos, line);
        s_stub_log_head = (s_stub_log_head + 1) % STUB_LOG_SLOTS;
        s_stub_log_count--;
        first = false;
    }
    body[pos++] = ']';
    body[pos++] = '}';
    body[pos] = '\0';
    xSemaphoreGive(s_stub_log_lock);

    char url[sizeof(s_stub_backend_url) + 16];
    snprintf(url, sizeof(url), "%s/api/log", s_stub_backend_url);
    esp_http_client_config_t cfg = {
        .url = url,
        .method = HTTP_METHOD_POST,
        .timeout_ms = 5000,
        .crt_bundle_attach = esp_crt_bundle_attach,
        .buffer_size = 1024,
    };
    esp_http_client_handle_t client = esp_http_client_init(&cfg);
    if (!client) return false;
    esp_http_client_set_header(client, "Authorization", s_stub_backend_auth);
    esp_http_client_set_header(client, "Content-Type", "application/json");
    esp_http_client_set_header(client, "User-Agent", "FrameOS-ESP32/1");
    esp_http_client_set_post_field(client, body, (int)pos);
    esp_err_t err = esp_http_client_perform(client);
    int status = esp_http_client_get_status_code(client);
    esp_http_client_cleanup(client);
    if (err != ESP_OK || status < 200 || status >= 300) {
        ESP_LOGW("fos_stub_log", "POST %s failed: err=%s status=%d", url, esp_err_to_name(err), status);
        return false;
    }
    s_stub_bootup_sent = true;
    return true;
}
void frameos_nim_flush_logs(void)
{
    while (frameos_nim_flush_log_batch()) {
    }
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
                                              char *err_buf, size_t err_buf_len)
{
    (void)url; (void)headers; (void)headers_len; (void)timeout_ms;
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
