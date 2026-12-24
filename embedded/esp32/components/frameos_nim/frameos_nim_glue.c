/* Glue between the firmware and the Nim-generated C (nimcache/).
 * Owns NimMain() (one-shot Nim module init), the log hook, and the
 * outbound-HTTP hook the Nim http_client HAL calls into. */
#include "frameos_nim.h"
#include "fos_http_read.h"
#include "fos_log_ring.h"
#include "fos_heap_walk.h"
#include "fos_qjs_glue.h"

#include "fos_log_backoff.h"
#include "fos_netguard.h"

#include <ctype.h>
#include <errno.h>
#include <stdarg.h>
#include <stdio.h>
#include <stdlib.h>
#include <setjmp.h>
#include "fos_defect_guard.h"
#include "fos_http_chunks.h"
#include "fos_tls_sessions.h"
#include "fos_oom_policy.h"
#include <string.h>
#include <limits.h>
#include <strings.h>
#include <sys/stat.h>
#include <time.h>
#include <unistd.h>

#include "esp_crt_bundle.h"
#include "esp_heap_caps.h"
#include "esp_http_client.h"
#include "esp_log.h"
#include "esp_netif.h"
#include "esp_system.h"
#include "esp_timer.h"
#include "esp_tls_errors.h"
/* The ROM's inflater (tinfl), for a streamed body that came gzipped. */
#include "miniz.h"
#include "mbedtls/ssl.h"
#if CONFIG_MBEDTLS_SSL_PROTO_TLS1_3
#include "esp_idf_version.h"
#include <sys/lock.h>
#include "psa/crypto.h"
#if CONFIG_MBEDTLS_DYNAMIC_BUFFER
#include "mbedtls/esp_mbedtls_dynamic.h"
#endif
#endif
#include "esp_vfs_fat.h"
#include "freertos/FreeRTOS.h"
#include "freertos/semphr.h"
#include "freertos/task.h"

/* Nim's os module calls lstat()/readlink(); newlib/VFS has no symlinks, so
 * stat() is exact and every path is a non-symlink (EINVAL per POSIX). */
int lstat(const char *path, struct stat *st)
{
    return stat(path, st);
}

ssize_t readlink(const char *path, char *buf, size_t bufsize)
{
    (void)path; (void)buf; (void)bufsize;
    errno = EINVAL;
    return -1;
}

extern void NimMain(void);
extern bool fos_nim_init_impl(int width, int height, const char *name, int max_http_response_bytes,
                              int rotate);
extern int fos_nim_render_impl(uint8_t *buf, size_t len, int pixel_format);
extern int fos_nim_render_panel_impl(uint8_t *buf, size_t len, int pixel_format, uint32_t generation);
extern void fos_nim_set_quiet_impl(int quiet);
extern void fos_nim_set_keep_js_impl(int keep);
extern void fos_nim_set_storages_impl(const char *internal_path, int card);
extern size_t fos_nim_js_runtime_bytes_impl(void);
extern int fos_nim_render_alloc_impl(uint8_t **buf, size_t *len, int pixel_format);
extern int fos_nim_repack_alloc_impl(uint8_t **buf, size_t *len, int pixel_format);
extern int fos_nim_render_1bpp_impl(uint8_t *buf, size_t len);
extern const char *fos_nim_info_impl(void);
extern const char *fos_nim_scene_info_json_impl(void);
extern void fos_nim_current_scene_id_impl(char *out, size_t len);
extern void fos_nim_current_scene_name_impl(char *out, size_t len);
extern const char *fos_nim_scene_state_json_impl(void);
extern const char *fos_nim_voice_screen_impl(void);
extern bool fos_nim_set_scene_impl(const char *scene_id);
extern bool fos_nim_open_home_impl(void);
extern bool fos_nim_scene_running_impl(const char *scene_id);
extern int fos_nim_load_scenes_impl(const char *const *scenes, const size_t *lens, int count);
extern int fos_nim_set_scene_catalog_impl(const char *index_json);
extern int fos_nim_load_scene_impl(const char *scene_json);
extern void fos_nim_drop_scene_impl(void);
extern void fos_nim_request_fresh_pass_impl(void);
extern void fos_nim_request_scene_pass_impl(void);
extern void fos_nim_set_interactive_impl(int on);
extern void fos_nim_canvas_forget_impl(void);
extern int fos_nim_chrome_owed_impl(void);
extern void fos_nim_apply_service_settings_impl(const char *json);
extern void fos_nim_set_debug_impl(int enabled);
extern void fos_nim_set_scaling_mode_impl(const char *mode);
extern void fos_nim_set_render_scale_impl(double scale);
extern bool fos_nim_set_rotation_impl(int rotate);
extern void fos_nim_set_colors_impl(const char *json);
extern void fos_nim_set_palette_impl(const char *json);
extern void fos_nim_set_event_map_impl(const char *json);
extern void fos_nim_restore_lock_impl(int rule, bool touched);
extern void fos_nim_set_dimmed_impl(bool dimmed);
extern bool fos_nim_set_keyboard_layout_json_impl(const char *json);
extern void fos_nim_set_status_info_impl(const fos_status_info_t *info);
extern void fos_nim_set_portal_screen_impl(const char *ssid, const char *pass, const char *ip);
extern void fos_nim_set_time_zone_impl(const char *time_zone);
extern const char *fos_nim_load_tz_data_impl(const char *slice_json, const char *time_zone);
extern double fos_nim_scene_interval_impl(void);
extern bool fos_nim_scene_awaited_impl(void);
extern double fos_nim_next_sleep_impl(void);
extern bool fos_nim_render_requested_impl(void);
extern int fos_nim_press_map_impl(uint16_t *boxes, uint8_t *taken, int max_entries);
extern bool fos_nim_tick_impl(void);
extern bool fos_nim_idle_pending_impl(void);
extern bool fos_nim_idle_work_impl(void);
int fos_nim_next_async_ms_impl(void);
extern int fos_nim_recover_oom_abort_impl(size_t *js_bytes, int *http_released);
/* `origin` is the event's FOS_ORIGIN_* bit (main/fos_events_gen.h): who said
 * it, stamped by the producer's entry point and never read from the payload. */
extern bool fos_nim_send_event_impl(unsigned int origin, const char *event, const char *payload_json);

static bool s_nim_started = false;
static bool s_nim_ready = false;
static SemaphoreHandle_t s_nim_lock = NULL;
static char s_backend_url[256] = "";
static char s_backend_auth[192] = "";
static bool s_log_upload_configured = false;
static bool s_log_upload_enabled = false;

#define FOS_NIM_LOG_MAX_LINE 1536
#define FOS_NIM_LOG_MAX_PENDING 128
/* Lines per POST. A one-second clock logs about eight lines a second, and a
 * backend on a laptop answers a POST in one to two seconds: eight to a batch
 * fell behind and dropped half of them (reTerminal Sticky, 2026-11-10). The
 * body holds the batch at the longest lines (32 x 1536), PSRAM, for the POST. */
#define FOS_NIM_LOG_BATCH_MAX 32
#define FOS_NIM_LOG_BODY_MAX (64 * 1024)
/* A backend that is up accepts the connection in milliseconds, so the
 * connect gets a short timeout; the request and its reply keep the long one.
 * A frame whose self-hosted backend runs on a laptop spent 10 s on every
 * flush while the laptop slept, five of them inside a render (frame 70:
 * 140 s renders instead of 100 s, 2026-10-23). */
#define FOS_NIM_LOG_CONNECT_TIMEOUT_MS 5000
#define FOS_NIM_LOG_TIMEOUT_MS 10000
/* TLS handshakes genuinely need internal-heap headroom; a plain-http POST
 * only needs the client struct + a 2K buffer. A single 48K floor silently
 * disabled log upload forever on frames that idle under it (the 13.3E6
 * with a dozen scenes loaded sits at ~16-19K internal free). */
#define FOS_NIM_LOG_MIN_INTERNAL_FREE_TLS (48 * 1024)
#define FOS_NIM_LOG_MIN_INTERNAL_BLOCK_TLS (16 * 1024)
#define FOS_NIM_LOG_MIN_INTERNAL_FREE_PLAIN (14 * 1024)
#define FOS_NIM_LOG_MIN_INTERNAL_BLOCK_PLAIN (8 * 1024)

/* How long a line waits for the log lock before it is lost. It was 5 ms, which
 * at the image's 100 Hz tick is 0 ticks: no wait at all, so a line was lost
 * whenever another task's line, or the upload taking a batch, held the lock
 * at that instant, and nothing counted it. A render's `render:done` went that
 * way on the reTerminal E1004 (2026-12-18): its backend never heard the render
 * end. A holder holds the lock for a few pointer moves, so a wait is short
 * unless the holder is stalled (a flash erase stops both cores for tens of
 * ms). */
#define FOS_NIM_LOG_LOCK_WAIT_MS 1000

typedef struct fos_nim_log_node {
    struct fos_nim_log_node *next;
    char *line;
} fos_nim_log_node_t;

static SemaphoreHandle_t s_log_lock = NULL;
static fos_nim_log_node_t *s_log_head = NULL;
static fos_nim_log_node_t *s_log_tail = NULL;
static size_t s_log_pending = 0;
static size_t s_log_dropped = 0;
/* Guarded by s_log_lock: when the upload may try a backend that did not
 * answer again (fos_log_backoff.h). */
static fos_log_backoff_t s_log_backoff = {0};

static bool nim_lock_take(void)
{
    if (s_nim_lock == NULL) return true;
    return xSemaphoreTake(s_nim_lock, portMAX_DELAY) == pdTRUE;
}

/* Bounded variant for callers that must not park behind a render: the
 * cloud WebSocket task builds its hello from the scene state, and a hello
 * that waits 90 s for a 13.3" render to release the lock arrives long after
 * the hub's 15 s auth timeout closed the socket (seen on the E1004). */
static bool nim_lock_take_for(int timeout_ms)
{
    if (s_nim_lock == NULL) return true;
    if (timeout_ms < 0) return xSemaphoreTake(s_nim_lock, portMAX_DELAY) == pdTRUE;
    return xSemaphoreTake(s_nim_lock, pdMS_TO_TICKS(timeout_ms)) == pdTRUE;
}

static void nim_lock_give(void)
{
    if (s_nim_lock != NULL) xSemaphoreGive(s_nim_lock);
}

/* ------------------------------------------------------- the scene canvas
 *
 * One PSRAM block for the Nim renderer's scene canvas, claimed at boot and
 * never freed. A 1200x1600 canvas is a 3.7 MB contiguous run; after hours of
 * Wi-Fi, TLS and heap churn the allocator may not have one, and "largest free
 * block" is exactly the number the render budget keys on. Claiming it before
 * fos_wifi_init (main.c) is what guarantees it exists, the same way the
 * thin-client framebuffer is reserved. The Nim side wraps it with pixie's
 * newImage565Over and reuses it every render (embedded_runtime.nim). */
static void *s_canvas = NULL;
static size_t s_canvas_len = 0;
static bool s_canvas_shared = false;

void frameos_nim_share_canvas(void *buffer, size_t len)
{
    /* A sixteen-grey panel's packed picture is the 4-bit canvas byte for byte
     * (dither.nim packGray4Canvas): one block serves as both, the panel-sized
     * buffer main.c reserved, and the 1.31 MB a reTerminal E1003 held twice
     * goes back to the renders (2026-11-10). Never freed here. Or the other
     * way round: the canvas reserved here is the panel buffer (a colour
     * panel's picture packed in its 565 canvas, main.c
     * canvas_holds_panel_picture), and is shared from now on. */
    if (buffer != NULL && buffer == s_canvas && len == s_canvas_len) {
        s_canvas_shared = true;
        ESP_LOGI("fos_nim", "canvas: holds the panel's picture too");
        return;
    }
    if (buffer == NULL || len == 0 || s_canvas != NULL) return;
    s_canvas = buffer;
    s_canvas_len = len;
    s_canvas_shared = true;
    ESP_LOGI("fos_nim", "canvas: the panel buffer, %u KB", (unsigned)(len / 1024));
}

bool frameos_nim_canvas_shared(void)
{
    return s_canvas_shared;
}

void *frameos_nim_shared_canvas_buffer(void)
{
    return s_canvas_shared ? s_canvas : NULL;
}

bool frameos_nim_reserve_canvas(size_t len)
{
    if (len == 0) return false;
    if (s_canvas != NULL && s_canvas_len >= len) return true;
    /* The shared block cannot grow; a canvas that does not fit it comes from
     * the heap (embedded_runtime.renderCanvas). */
    if (s_canvas_shared) return false;
    void *next = heap_caps_malloc(len, MALLOC_CAP_SPIRAM | MALLOC_CAP_8BIT);
    if (next == NULL) {
        ESP_LOGW("fos_nim", "canvas: could not reserve %u KB of PSRAM (largest free block %u KB)",
                 (unsigned)(len / 1024),
                 (unsigned)(heap_caps_get_largest_free_block(MALLOC_CAP_SPIRAM | MALLOC_CAP_8BIT) / 1024));
        return false;
    }
    if (s_canvas != NULL) heap_caps_free(s_canvas);
    s_canvas = next;
    s_canvas_len = len;
    ESP_LOGI("fos_nim", "canvas: reserved %u KB of PSRAM", (unsigned)(len / 1024));
    return true;
}

void *frameos_nim_canvas_buffer(size_t len)
{
    /* Late or larger than reserved (a panel change at runtime): claim now. */
    if (!frameos_nim_reserve_canvas(len)) return NULL;
    return s_canvas;
}

size_t frameos_nim_canvas_reserved(void)
{
    return s_canvas_len;
}

/* The packed buffer allocated during fos_nim_render_alloc_impl is invisible
 * to the OOM longjmp handler, so remember the newest one here (all Nim
 * calls are serialized by s_nim_lock) and free it if the render aborts. */
static void *s_pending_render_buffer = NULL;

/* main/ owns the panel-sized buffer (fos_framebuffer.c reserves it at boot);
 * it hands the acquire/release pair down here so the packed buffer the Nim
 * render fills is that reservation, not a fresh PSRAM allocation that a
 * fragmented heap can refuse. Without the hooks the old malloc path runs. */
static void *(*s_render_buffer_acquire)(size_t len) = NULL;
static void (*s_render_buffer_release)(void *ptr) = NULL;

void frameos_nim_set_render_buffer_hooks(void *(*acquire)(size_t len),
                                         void (*release)(void *ptr))
{
    s_render_buffer_acquire = acquire;
    s_render_buffer_release = release;
}

static bool (*s_scene_select)(const char *scene_id) = NULL;

void frameos_nim_set_scene_select_hook(bool (*select)(const char *scene_id))
{
    s_scene_select = select;
}

/* Called from Nim (embedded_runtime.nim) under the runtime lock — so the hook
 * must not call back into the runtime — and on whatever task called into Nim:
 * the render task for a scene's own dispatch, the HTTP, cloud or console task
 * for a `setCurrentScene` their event carried. */
bool frameos_nim_request_scene_select(const char *scene_id)
{
    if (s_scene_select == NULL || scene_id == NULL || scene_id[0] == '\0') return false;
    return s_scene_select(scene_id);
}

static void (*s_display_power)(bool on) = NULL;

void frameos_nim_set_display_power_hook(void (*hook)(bool on))
{
    s_display_power = hook;
}

/* Called from Nim (embedded_runtime.nim) for turnOn / turnOff / toggleScreen,
 * on the render task. */
void frameos_nim_display_power(bool on)
{
    if (s_display_power != NULL) s_display_power(on);
}

static char *(*s_scene_state_load)(const char *scene_id) = NULL;
static bool (*s_scene_state_save)(const char *scene_id, const char *json) = NULL;

void frameos_nim_set_scene_state_hooks(char *(*load)(const char *scene_id),
                                       bool (*save)(const char *scene_id, const char *json))
{
    s_scene_state_load = load;
    s_scene_state_save = save;
}

/* Called from Nim (embedded_runtime.nim) when a scene is built (its persisted
 * state seeds the fields) and whenever its public state changed. */
char *frameos_nim_scene_state_load(const char *scene_id)
{
    if (s_scene_state_load == NULL || scene_id == NULL || scene_id[0] == '\0') return NULL;
    return s_scene_state_load(scene_id);
}

bool frameos_nim_scene_state_save(const char *scene_id, const char *json)
{
    if (s_scene_state_save == NULL || scene_id == NULL || scene_id[0] == '\0') return false;
    return s_scene_state_save(scene_id, json);
}

static bool (*s_runtime_command)(const char *command, const char *payload_json) = NULL;

void frameos_nim_set_runtime_command_hook(bool (*hook)(const char *command, const char *payload_json))
{
    s_runtime_command = hook;
}

/* Called from Nim (embedded_runtime.nim) when a device command — `metrics`,
 * `reload`, `restart`, `reboot`, `uploadScenes`, by their contract names —
 * reaches the dispatcher there; the firmware owns them all (main/fos_events.c).
 * It runs on whatever task called into Nim — the render task for what a render
 * dispatched, the HTTP, cloud or console task for what their event did — and
 * under the runtime lock, which is not recursive: the hook must not call back
 * into the Nim runtime. */
bool frameos_nim_request_runtime_command(const char *command, const char *payload_json)
{
    if (s_runtime_command == NULL || command == NULL || command[0] == '\0') return false;
    return s_runtime_command(command, payload_json ? payload_json : "{}");
}

static void render_buffer_dispose(void *ptr)
{
    if (ptr == NULL) return;
    if (s_render_buffer_release) {
        s_render_buffer_release(ptr);
    } else {
        free(ptr);
    }
}

void *frameos_nim_alloc_render_buffer(size_t len)
{
    void *ptr = NULL;
    if (s_render_buffer_acquire) {
        ptr = s_render_buffer_acquire(len);
    } else {
        ptr = heap_caps_malloc(len, MALLOC_CAP_SPIRAM | MALLOC_CAP_8BIT);
        if (!ptr) ptr = malloc(len);
    }
    s_pending_render_buffer = ptr;
    return ptr;
}

void frameos_nim_free_render_buffer(void *ptr)
{
    if (ptr != NULL && ptr == s_pending_render_buffer) {
        s_pending_render_buffer = NULL;
    }
    render_buffer_dispose(ptr);
}

/* ---------------------------------------------------------- Nim heap
 *
 * The Nim heap goes to PSRAM, deliberately and explicitly.
 *
 * ESP-IDF is built with CONFIG_SPIRAM_MALLOC_ALWAYSINTERNAL=16384, so plain
 * malloc() serves everything smaller than 16 KB from INTERNAL RAM. Nearly
 * every Nim allocation is smaller than that — parsed scene graphs, strings,
 * JsonNodes, sequence spines — so the interpreter used to fill the ~300 KB
 * internal pool while megabytes of PSRAM sat idle. A frame with a dozen
 * scenes still rendered (the canvas is big enough to reach PSRAM on its own)
 * but had too little internal RAM left for a TLS handshake, so the cloud link
 * died with what looked like a network error. See the ws_start heap guard in
 * main/fos_cloud.c.
 *
 * Fixing it here rather than by lowering ALWAYSINTERNAL globally: that knob
 * would also push Wi-Fi, lwIP and driver buffers into PSRAM, where DMA cannot
 * reach them. This moves only the Nim heap, which is the actual consumer and
 * never DMAs.
 *
 * Internal RAM stays the fallback: a small allocation that PSRAM cannot serve
 * (fragmentation, or PSRAM absent on a board built with SPIRAM_IGNORE_NOTFOUND)
 * still succeeds rather than turning into a fatal OOM. free() needs no
 * counterpart — heap_caps_free/free accept pointers from either region. */
/* Zero-size requests are rounded up to one byte, and that is load-bearing
 * rather than tidy-mindedness.
 *
 * heap_caps_realloc(ptr, 0, caps) FREES ptr and returns NULL. The caller
 * here cannot tell that apart from a failed allocation, so the obvious
 * `if (next == NULL) next = realloc(ptr, size);` fallback calls realloc on
 * an already-freed pointer — a double free that corrupts the heap. The Nim
 * side compounds it by retrying the same call on the same dead pointer after
 * releasing the emergency reserve.
 *
 * Rounding up also keeps the NULL return meaning exactly one thing —
 * "allocation failed" — which is what patched_malloc.nim treats it as. A
 * zero-size malloc returning NULL would otherwise be reported as an
 * out-of-memory abort. */
void *fos_nim_heap_malloc(size_t size)
{
    if (size == 0) size = 1;
    void *ptr = heap_caps_malloc(size, MALLOC_CAP_SPIRAM | MALLOC_CAP_8BIT);
    if (ptr == NULL) ptr = malloc(size);
    return ptr;
}

void *fos_nim_heap_calloc(size_t count, size_t size)
{
    if (count == 0 || size == 0) { count = 1; size = 1; }
    void *ptr = heap_caps_calloc(count, size, MALLOC_CAP_SPIRAM | MALLOC_CAP_8BIT);
    if (ptr == NULL) ptr = calloc(count, size);
    return ptr;
}

void *fos_nim_heap_realloc(void *ptr, size_t size)
{
    if (size == 0) size = 1;
    void *next = fos_heap_realloc(ptr, size, MALLOC_CAP_SPIRAM | MALLOC_CAP_8BIT);
    /* Safe now that size is never 0: a failed heap_caps_realloc leaves the
     * original block untouched, so the fallback gets a live pointer. */
    if (next == NULL) next = realloc(ptr, size);
    return next;
}

void frameos_nim_set_realloc_outside_lock(bool on)
{
    fos_heap_realloc_outside_lock = on;
}

/* Live PSRAM headroom for the Nim side (frameos/utils/memory.nim), which
 * derives render allocation and image decode budgets from it. */
size_t fos_psram_free_bytes(void)
{
    return heap_caps_get_free_size(MALLOC_CAP_SPIRAM | MALLOC_CAP_8BIT);
}

/* The PSRAM heap's whole size: an 8 MB board's reports a little under 8 MiB,
 * a 16 MB board's twice that (frameos/js_runtime/runtime.nim, which gives a
 * board with room a QuickJS runtime per scene). */
size_t fos_psram_total_bytes(void)
{
    return heap_caps_get_total_size(MALLOC_CAP_SPIRAM | MALLOC_CAP_8BIT);
}

size_t fos_psram_largest_free_block(void)
{
    return fos_heap_largest_free_block(MALLOC_CAP_SPIRAM | MALLOC_CAP_8BIT);
}

/* main/fos_assets_flash.c, absent from a build without it. */
extern int64_t fos_assets_flash_free_bytes_at(const char *path) __attribute__((weak));
extern int64_t fos_assets_flash_changes(void) __attribute__((weak));
/* main/fos_state_fs.c: the state partition's room, whichever file system it has. */
extern esp_err_t fos_state_fs_info(size_t *total, size_t *used) __attribute__((weak));

/* How many times the assets on the flash changed (fos_assets_flash.h), -1
 * where the assets are not on the flash: utils/font.nim asks the fonts folder
 * again only when it moved, since every lookup there walks the partition. */
int64_t fos_vfs_assets_changes(void)
{
    return fos_assets_flash_changes ? fos_assets_flash_changes() : -1;
}

/* Free bytes on the filesystem holding `path`, for the Nim side's
 * getAvailableDiskSpace (utils/system.nim): the spool checks it before
 * spilling an image, so a 1.5 MB canvas is never written onto a 1 MB state
 * partition (it filled the partition, failed, and disabled the disk tier
 * every boot on the generic 8 MB layout). newlib has no statvfs on the
 * ESP-IDF VFS, so the answer comes from the two mounts the firmware makes:
 * the state partition and the FAT SD card at the assets root. -1 for
 * anything else — "unknown", and the write itself stays the last check. */
int64_t fos_vfs_free_bytes(const char *path)
{
    if (path == NULL || path[0] != '/') return -1;
    if (strncmp(path, "/state", 6) == 0 && (path[6] == '\0' || path[6] == '/')) {
        size_t total = 0, used = 0;
        if (!fos_state_fs_info || fos_state_fs_info(&total, &used) != ESP_OK) return -1;
        return total > used ? (int64_t)(total - used) : 0;
    }
    /* A path on the state partition's files (the internal storage, and the
     * assets directory on a board with no card), less the reserve the scene
     * store keeps (main/fos_assets_flash.c). Asked by path: the internal
     * storage is mounted beside a card too, and answering its free bytes
     * for the card's paths refused every asset write there. */
    if (fos_assets_flash_free_bytes_at) {
        int64_t flash_free = fos_assets_flash_free_bytes_at(path);
        if (flash_free >= 0) return flash_free;
    }
    /* esp_vfs_fat_info wants the mount point itself; walk up from the path
     * until a mount answers (the spool dir is <assets>/.cache). */
    char base[128];
    snprintf(base, sizeof(base), "%s", path);
    for (;;) {
        uint64_t total = 0, free_bytes = 0;
        if (esp_vfs_fat_info(base, &total, &free_bytes) == ESP_OK) {
            return free_bytes > (uint64_t)INT64_MAX ? INT64_MAX : (int64_t)free_bytes;
        }
        char *slash = strrchr(base, '/');
        if (slash == NULL || slash == base) return -1;
        *slash = '\0';
    }
}

/* --------------------------------------------- emergency heap reserve
 * The Nim allocator (src/embedded/patched_malloc.nim) cannot raise from a
 * failed malloc without rebooting the device. Instead it releases this
 * PSRAM reserve and retries; the render loop checks
 * fos_nim_emergency_reserve_used() at safe points, sheds memory and
 * re-arms. A device that would previously Guru-Meditate on a large decode
 * now finishes the frame using the reserve. */

#define FOS_NIM_EMERGENCY_RESERVE_BYTES (1024u * 1024u)

static void *s_nim_emergency_reserve = NULL;
static volatile bool s_nim_emergency_used = false;
/* The request that consumed the reserve, and the heap it met: read back by
 * the Nim render loop (recoverEmergencyReserve) for its log line. Recorded
 * here, not logged here — this runs inside a failed malloc. */
static size_t s_nim_emergency_need = 0;
static size_t s_nim_emergency_free_at = 0;
static size_t s_nim_emergency_largest_at = 0;

/* Internal SRAM for the dither's working rows (utils/dither.nim). NULL when
 * internal RAM is too fragmented; the caller falls back to PSRAM. */
void *fos_nim_internal_alloc(size_t size)
{
    if (size == 0) return NULL;
    return heap_caps_malloc(size, MALLOC_CAP_INTERNAL | MALLOC_CAP_8BIT);
}

void fos_nim_internal_free(void *p)
{
    if (p != NULL) heap_caps_free(p);
}

/* The reserve could not be armed when last tried: the render loop tries again
 * after every pass (embedded_main.nim recoverEmergencyReserve). Left at the
 * one try, a frame whose heap had no free megabyte at that moment ran on
 * without a reserve until its next failed allocation, which then had nothing
 * to release and aborted the render: a reTerminal E1004 lost its reserve in
 * the desktop suite and aborted three renders in the soak twenty minutes
 * later, each with over 1.5 MB free (the hardware bench, 2026-11-18). */
static bool s_nim_emergency_unarmed = false;

void fos_nim_arm_emergency_reserve(void)
{
    if (s_nim_emergency_reserve == NULL) {
        s_nim_emergency_reserve = heap_caps_malloc(
            FOS_NIM_EMERGENCY_RESERVE_BYTES, MALLOC_CAP_SPIRAM | MALLOC_CAP_8BIT);
        if (s_nim_emergency_reserve == NULL) {
            /* Once per shortage, not once per pass. */
            if (!s_nim_emergency_unarmed) {
                ESP_LOGW("fos_nim", "could not arm %u byte emergency heap reserve",
                         (unsigned)FOS_NIM_EMERGENCY_RESERVE_BYTES);
            }
            s_nim_emergency_unarmed = true;
        } else if (s_nim_emergency_unarmed) {
            s_nim_emergency_unarmed = false;
            ESP_LOGI("fos_nim", "emergency heap reserve armed again");
        }
    }
    s_nim_emergency_used = false;
}

bool fos_nim_emergency_reserve_unarmed(void)
{
    return s_nim_emergency_unarmed;
}

/* What a failed allocation could still be given: the armed reserve's bytes,
 * 0 without one. Asked before an allocation the size of a download
 * (utils/memory.nim roomForBlock). */
size_t fos_nim_emergency_reserve_bytes(void)
{
    return s_nim_emergency_reserve != NULL ? FOS_NIM_EMERGENCY_RESERVE_BYTES : 0;
}

bool fos_nim_release_emergency_reserve(size_t need)
{
    void *reserve = s_nim_emergency_reserve;
    if (!s_nim_emergency_used) {
        /* First failure of this pass is the one worth naming. */
        s_nim_emergency_need = need;
        s_nim_emergency_free_at = heap_caps_get_free_size(MALLOC_CAP_SPIRAM | MALLOC_CAP_8BIT);
        s_nim_emergency_largest_at =
            heap_caps_get_largest_free_block(MALLOC_CAP_SPIRAM | MALLOC_CAP_8BIT);
    }
    s_nim_emergency_used = true;
    if (reserve == NULL) {
        return false;
    }
    s_nim_emergency_reserve = NULL;
    heap_caps_free(reserve);
    ESP_LOGW("fos_nim", "heap exhausted: released %u byte emergency reserve for a %u byte "
                        "request (psram free=%u largest=%u)",
             (unsigned)FOS_NIM_EMERGENCY_RESERVE_BYTES, (unsigned)need,
             (unsigned)s_nim_emergency_free_at, (unsigned)s_nim_emergency_largest_at);
    return true;
}

void fos_nim_emergency_reserve_detail(size_t *need, size_t *free_at, size_t *largest_at)
{
    if (need) *need = s_nim_emergency_need;
    if (free_at) *free_at = s_nim_emergency_free_at;
    if (largest_at) *largest_at = s_nim_emergency_largest_at;
}

bool fos_nim_emergency_reserve_used(void)
{
    return s_nim_emergency_used;
}

/* Last-resort OOM containment: when even the reserve-backed retry fails,
 * the patched Nim allocator calls fos_nim_fatal_oom() before raising. If a
 * guarded Nim call is on the stack (all entry points below arm the guard
 * while holding the Nim lock), we longjmp back to C and fail only that
 * call. Skipped destructors leak some heap, which beats rebooting. */

static jmp_buf s_nim_oom_jmp;
static volatile bool s_nim_oom_jmp_armed = false;

static size_t s_nim_oom_request = 0; /* for the memory:oomAbort line */

void fos_nim_fatal_oom(size_t size)
{
    s_nim_oom_request = size;
    ESP_LOGE("fos_nim", "unrecoverable allocation failure (%u bytes, internal=%u largest=%u, psram=%u largest=%u)",
             (unsigned)size,
             (unsigned)heap_caps_get_free_size(MALLOC_CAP_INTERNAL),
             (unsigned)heap_caps_get_largest_free_block(MALLOC_CAP_INTERNAL | MALLOC_CAP_8BIT),
             (unsigned)heap_caps_get_free_size(MALLOC_CAP_SPIRAM | MALLOC_CAP_8BIT),
             (unsigned)heap_caps_get_largest_free_block(MALLOC_CAP_SPIRAM | MALLOC_CAP_8BIT));
    if (s_nim_oom_jmp_armed) {
        s_nim_oom_jmp_armed = false;
        longjmp(s_nim_oom_jmp, 1);
    }
    /* No guard armed: fall through to Nim's raiseOutOfMem (log + reboot). */
}

/* A Defect no guard of the runtime's own waited for (frameos/defect_guard.nim):
 * it ends at the entry the call came in by, as an allocation that failed does,
 * with its words in the note. */
static char s_nim_defect[96]; /* empty: the abort is out of memory */

void fos_nim_fatal_defect(const char *name, const char *msg)
{
    ESP_LOGE("fos_nim", "%s: %s", name ? name : "Defect", msg ? msg : "");
    if (s_nim_oom_jmp_armed) {
        size_t at = 0;
        const char *parts[] = {name ? name : "Defect", ": ", msg ? msg : ""};
        for (int i = 0; i < 3; i++) {
            for (const char *c = parts[i]; *c && at < sizeof(s_nim_defect) - 1; c++) {
                /* It goes into a line of JSON. */
                s_nim_defect[at++] = (*c < ' ' || *c == '"' || *c == '\\' || *c & 0x80) ? ' ' : *c;
            }
        }
        s_nim_defect[at] = '\0';
        s_nim_oom_jmp_armed = false;
        longjmp(s_nim_oom_jmp, 1);
    }
}

/* Whether an abort restarts the frame: fos_oom_policy.h (what leaks, and
 * why free memory alone does not say). */
static fos_oom_policy_t s_oom_policy;
/* Free PSRAM when the guarded call now running began: what an abort of it
 * lost is this minus what is free after the recovery. The free total is a
 * counter read, microseconds, not the heap walk the largest block is. */
static size_t s_free_at_guard = 0;

/* Before the setjmp of a guarded entry; whoever opens one closes it. */
static void nim_guard_open(void)
{
    s_free_at_guard = heap_caps_get_free_size(MALLOC_CAP_SPIRAM | MALLOC_CAP_8BIT);
    s_nim_defect[0] = '\0';
    s_nim_oom_jmp_armed = true;
}

static int s_frame_width = 0;
static int s_frame_height = 0;
/* What the render canvas needs from the heap, as the runtime made it
 * (embedded_runtime.nim renderCanvas): 0 when it lives in the panel buffer or
 * the block reserved at boot, its packed size otherwise. SIZE_MAX until the
 * first canvas: then a whole RGBX frame is assumed, as before. */
static size_t s_canvas_heap_bytes = SIZE_MAX;

void frameos_nim_set_canvas_heap_bytes(size_t bytes)
{
    s_canvas_heap_bytes = bytes;
}

static void nim_note_healthy_render(void)
{
    bool first = s_oom_policy.baseline == 0;
    fos_oom_policy_healthy(&s_oom_policy, first
        ? heap_caps_get_free_size(MALLOC_CAP_SPIRAM | MALLOC_CAP_8BIT) : 0);
    if (first) {
        ESP_LOGI("fos_nim", "PSRAM baseline after first render: %u bytes free",
                 (unsigned)s_oom_policy.baseline);
    }
}

/* The press map of what the last render drew (docs/server-rendering.md
 * "The click", interpreter.panelPressMap): where a press on the glass does
 * something, in the panel's pixels. Made on the render task after every
 * render, under the runtime lock, and read by the touch task on the other
 * core with no lock: it clicks the moment a finger lands, not when the
 * render task is done with a render or a panel update and hears of it.
 * Two buffers: the render writes the one nobody was handed and then
 * publishes it (which, and how many entries) in one word. A reader that took
 * a buffer a render ago and is still reading it when the next render writes
 * it again reads a half-new map: a click or not, nothing worse, and a read
 * is a few microseconds against a render's tens of milliseconds. */
#define PRESS_MAP_MAX 64
#define PRESS_MAP_PUBLISHED 0x80000000u
static uint16_t s_press_boxes[2][PRESS_MAP_MAX * 4];
static uint8_t s_press_taken[2][PRESS_MAP_MAX];
static uint32_t s_press_state = 0; /* PUBLISHED | buffer << 8 | count */
static bool s_press_map_kept = false;

/* Under the runtime lock, inside the render's OOM guard: the map is a Nim
 * seq. */
static bool s_render_quiet = false;

static void press_map_publish(void)
{
    if (!__atomic_load_n(&s_press_map_kept, __ATOMIC_RELAXED)) return;
    uint32_t state = __atomic_load_n(&s_press_state, __ATOMIC_ACQUIRE);
    /* An animation's quiet frame (fos_animation.h) on a scene whose last map
     * held nothing to press (DVD Logo Bounce, a clock's seconds): not built
     * again, frame after frame, for nothing. A frame logged in full and every
     * other render still build it, a scene's first among them (fos_client.c
     * never draws that one quietly), and so does every frame of a scene with
     * something in its map (a game's moving buttons). */
    if (s_render_quiet && (state & PRESS_MAP_PUBLISHED) && (state & 0xFF) == 0) return;
    int next = (state & PRESS_MAP_PUBLISHED) ? 1 - (int)((state >> 8) & 1) : 0;
    int count = fos_nim_press_map_impl(s_press_boxes[next], s_press_taken[next], PRESS_MAP_MAX);
    /* A map that could not be made says nothing is taken: no click is
     * better than a click on the picture before. */
    if (count < 0) count = 0;
    if (count > PRESS_MAP_MAX) count = PRESS_MAP_MAX;
    __atomic_store_n(&s_press_state, PRESS_MAP_PUBLISHED | ((uint32_t)next << 8) | (uint32_t)count,
                     __ATOMIC_RELEASE);
}

void frameos_nim_keep_press_map(bool keep)
{
    __atomic_store_n(&s_press_map_kept, keep, __ATOMIC_RELAXED);
    if (!keep) __atomic_store_n(&s_press_state, 0, __ATOMIC_RELEASE);
}

int frameos_nim_press_map_find(int x, int y, uint16_t out[4])
{
    uint32_t state = __atomic_load_n(&s_press_state, __ATOMIC_ACQUIRE);
    if (!(state & PRESS_MAP_PUBLISHED)) return -1;
    int buffer = (int)((state >> 8) & 1);
    int count = (int)(state & 0xFF);
    const uint16_t *box = s_press_boxes[buffer];
    /* The first entry a press lands in answers; a press in none is not
     * taken. */
    for (int i = 0; i < count; i++, box += 4) {
        if (x >= box[0] && y >= box[1] && x < box[2] && y < box[3]) {
            if (out) memcpy(out, box, 4 * sizeof(uint16_t));
            return s_press_taken[buffer][i];
        }
    }
    return 0;
}

int frameos_nim_press_map_takes(int x, int y)
{
    return frameos_nim_press_map_find(x, y, NULL);
}

/* main/fos_scenes.c; main/ is not on this component's include path, and the
 * one symbol is not worth a dependency edge. Linked in every build that
 * links this glue (the C3 thin client links the stub, which never aborts). */
void fos_scenes_mark_oom_restart(void);

static void nim_oom_abort_note(const char *what)
{
    s_nim_oom_jmp_armed = false; /* the recovery below runs unguarded, as it did */
    fos_guard_forget();
    /* The longjmp skipped every Nim `finally` between the guard and the
     * failed allocation. Put back what they owned before anything else runs
     * Nim: left alone, the aborted render's wall-clock deadline stayed armed
     * and failed every later JS call, the event dispatcher stopped
     * delivering, and the HTTP streams and JS interpreters it held stayed
     * held (fos_nim_recover_oom_abort_impl in embedded_main.nim). Runs before
     * the memory readings below, so they count what it gave back. */
    size_t js_bytes = 0;
    int http_released = 0;
    int js_dropped = fos_nim_recover_oom_abort_impl(&js_bytes, &http_released);
    /* The canvas a render needs, in its own format and only if it comes from
     * the heap: w x h x 4 regardless was 10.5 MB on the sixteen-grey E1003,
     * whose 1.3 MB canvas is the panel buffer, so `canvas_impossible` was
     * always true there and any two aborts in a row restarted the frame (the
     * hardware bench, 2026-11-15). */
    size_t canvas_bytes = s_canvas_heap_bytes != SIZE_MAX
        ? s_canvas_heap_bytes
        : (size_t)s_frame_width * (size_t)s_frame_height * 4u;
    size_t largest = heap_caps_get_largest_free_block(MALLOC_CAP_SPIRAM | MALLOC_CAP_8BIT);
    size_t free_psram = heap_caps_get_free_size(MALLOC_CAP_SPIRAM | MALLOC_CAP_8BIT);
    bool restart = fos_oom_policy_abort(&s_oom_policy, s_free_at_guard, free_psram,
                                        largest, canvas_bytes);
    ESP_LOGE("fos_nim", "%s aborted: %s (abort streak %u, PSRAM free %u largest block %u, baseline %u, leaked %u, canvas needs %u)",
             what, s_nim_defect[0] ? s_nim_defect : "out of memory", s_oom_policy.streak, (unsigned)free_psram, (unsigned)largest,
             (unsigned)s_oom_policy.baseline, (unsigned)s_oom_policy.leaked,
             (unsigned)canvas_bytes);
    /* The serial line above never reaches the cloud; this one does, so the
     * "render-cycle-failed" it precedes has a cause next to it. */
    char line[576];
    snprintf(line, sizeof(line),
             "{\"event\":\"%s\",\"source\":\"esp32\",\"error\":\"%s\","
             "\"where\":\"%s\",\"requestBytes\":%u,\"streak\":%u,\"freePsram\":%u,"
             "\"largestPsramBlock\":%u,\"baselinePsram\":%u,\"leakedPsram\":%u,"
             "\"jsDropped\":%d,\"jsDroppedBytes\":%u,\"httpReleased\":%d,"
             "\"status\":\"%s\"}",
             s_nim_defect[0] ? "render:defectAbort" : "memory:oomAbort",
             s_nim_defect[0] ? s_nim_defect : "out of memory",
             what, (unsigned)s_nim_oom_request, s_oom_policy.streak, (unsigned)free_psram, (unsigned)largest,
             (unsigned)s_oom_policy.baseline, (unsigned)s_oom_policy.leaked, js_dropped, (unsigned)js_bytes, http_released,
             restart ? "restarting" : "leaked");
    frameos_nim_log_hook(line);
    if (restart) {
        ESP_LOGE("fos_nim", "OOM aborts have leaked the Nim heap beyond recovery; restarting");
        /* Do not come back into the same scene: the boot-time restore runs
         * before the cloud session, so a scene that aborts every time would
         * loop the board with nobody able to switch it. */
        fos_scenes_mark_oom_restart();
        frameos_nim_flush_logs();
        vTaskDelay(pdMS_TO_TICKS(1500)); /* let the log lines drain, cloud included */
        esp_restart();
    }
}

/* An entry of the runtime under its guard: `run`, or `failed` when it ran out
 * of memory or hit a Defect. Only while the Nim lock is held, which is not
 * recursive: one entry never runs in another. */
#define NIM_RUN(what, run, failed)          \
    do {                                    \
        nim_guard_open();                   \
        if (setjmp(s_nim_oom_jmp) == 0) {   \
            run;                            \
        } else {                            \
            nim_oom_abort_note(what);       \
            failed;                         \
        }                                   \
        s_nim_oom_jmp_armed = false;        \
    } while (0)

bool frameos_nim_available(void) { return true; }

static void configure_backend_auth(const char *backend_url, const char *api_key)
{
    s_backend_url[0] = '\0';
    s_backend_auth[0] = '\0';
    if (backend_url == NULL || backend_url[0] == '\0') return;

    strlcpy(s_backend_url, backend_url, sizeof(s_backend_url));
    size_t len = strlen(s_backend_url);
    while (len > 0 && s_backend_url[len - 1] == '/') {
        s_backend_url[--len] = '\0';
    }
    if (s_backend_url[0] == '\0') return;

    if (api_key != NULL && api_key[0] != '\0') {
        snprintf(s_backend_auth, sizeof(s_backend_auth), "Bearer %s", api_key);
    }
}

static void ensure_log_lock(void)
{
    if (s_log_lock == NULL) {
        s_log_lock = xSemaphoreCreateMutex();
        if (s_log_lock == NULL) {
            ESP_LOGW("fos_nim_log", "failed to create log upload mutex");
        }
    }
}

static bool log_upload_heap_ready(void)
{
    bool tls = strncmp(s_backend_url, "https://", 8) == 0;
    size_t min_free = tls ? FOS_NIM_LOG_MIN_INTERNAL_FREE_TLS
                          : FOS_NIM_LOG_MIN_INTERNAL_FREE_PLAIN;
    size_t min_block = tls ? FOS_NIM_LOG_MIN_INTERNAL_BLOCK_TLS
                           : FOS_NIM_LOG_MIN_INTERNAL_BLOCK_PLAIN;
    size_t free_internal = heap_caps_get_free_size(MALLOC_CAP_INTERNAL);
    /* Off core 1: every link round asks, and the walk was 0.8 ms there of the
     * LCD refill's 0.9 ms slack (fos_heap_walk.h). */
    size_t largest_internal = fos_heap_largest_free_block(MALLOC_CAP_INTERNAL | MALLOC_CAP_8BIT);
    if (free_internal < min_free || largest_internal < min_block) {
        ESP_LOGD("fos_nim_log", "deferring log upload: internal=%u largest=%u",
                 (unsigned)free_internal, (unsigned)largest_internal);
        return false;
    }
    return true;
}

bool frameos_nim_init(int width, int height, const char *frame_name,
                      uint32_t max_http_response_bytes, const char *backend_url,
                      const char *api_key, bool server_send_logs, int rotate)
{
    s_frame_width = width;
    s_frame_height = height;
    configure_backend_auth(backend_url, api_key);
    s_log_upload_configured = server_send_logs;
    s_log_upload_enabled = false;
    ensure_log_lock();
    if (s_nim_lock == NULL) {
        s_nim_lock = xSemaphoreCreateMutex();
        if (s_nim_lock == NULL) {
            ESP_LOGW("fos_nim", "failed to create Nim runtime mutex");
        }
    }
    if (!nim_lock_take()) return false;
    if (!s_nim_started) {
        NimMain();
        s_nim_started = true;
    }
    NIM_RUN("start", s_nim_ready = fos_nim_init_impl(width, height, frame_name,
            (int)max_http_response_bytes, rotate), s_nim_ready = false);
    nim_lock_give();
    return s_nim_ready;
}

int frameos_nim_render(uint8_t *buf, size_t len, int pixel_format)
{
    if (!s_nim_ready) return -1;
    if (!nim_lock_take()) return -1;
    int result;
    nim_guard_open();
    if (setjmp(s_nim_oom_jmp) == 0) {
        result = fos_nim_render_impl(buf, len, pixel_format);
        if (result == 0) {
            press_map_publish();
            nim_note_healthy_render();
        }
    } else {
        nim_oom_abort_note("render");
        result = -1;
    }
    s_nim_oom_jmp_armed = false;
    nim_lock_give();
    return result;
}

int frameos_nim_render_panel(uint8_t *buf, size_t len, int pixel_format, uint32_t generation)
{
    if (!s_nim_ready || !buf) return -1;
    if (!nim_lock_take()) return -1;
    int result;
    nim_guard_open();
    if (setjmp(s_nim_oom_jmp) == 0) {
        result = fos_nim_render_panel_impl(buf, len, pixel_format, generation);
        if (result == 0) {
            press_map_publish();
            nim_note_healthy_render();
        }
    } else {
        nim_oom_abort_note("render");
        result = -1;
    }
    s_nim_oom_jmp_armed = false;
    nim_lock_give();
    return result;
}

void frameos_nim_set_quiet(bool quiet)
{
    s_render_quiet = quiet;
    if (!s_nim_ready) return;
    if (!nim_lock_take()) return;
    fos_nim_set_quiet_impl(quiet ? 1 : 0);
    nim_lock_give();
}

void frameos_nim_set_keep_js(bool keep)
{
    if (!s_nim_ready) return;
    if (!nim_lock_take()) return;
    fos_nim_set_keep_js_impl(keep ? 1 : 0);
    nim_lock_give();
}

void frameos_nim_set_storages(const char *internal_path, bool card)
{
    if (!s_nim_ready) return;
    if (!nim_lock_take()) return;
    fos_nim_set_storages_impl(internal_path ? internal_path : "", card ? 1 : 0);
    nim_lock_give();
}

size_t frameos_nim_js_runtime_bytes(void)
{
    if (!s_nim_ready) return 0;
    if (!nim_lock_take()) return 0;
    size_t bytes = fos_nim_js_runtime_bytes_impl();
    nim_lock_give();
    return bytes;
}

/* Where the last frameos_nim_render_alloc wrote the canvas, as the render
 * reported it (embedded_main.nim noteRenderDamage): unknown unless it did. */
static bool s_damage_known = false;
static int s_damage[4];

void fos_nim_note_damage(int known, int x, int y, int w, int h)
{
    s_damage_known = known != 0;
    s_damage[0] = x;
    s_damage[1] = y;
    s_damage[2] = w;
    s_damage[3] = h;
}

bool frameos_nim_render_damage(int *x, int *y, int *w, int *h)
{
    if (!s_damage_known) return false;
    *x = s_damage[0];
    *y = s_damage[1];
    *w = s_damage[2];
    *h = s_damage[3];
    return true;
}

int frameos_nim_render_alloc(uint8_t **buf, size_t *len, int pixel_format)
{
    s_damage_known = false;
    if (!s_nim_ready || !buf || !len) return -1;
    if (!nim_lock_take()) return -1;
    int result;
    s_pending_render_buffer = NULL;
    nim_guard_open();
    if (setjmp(s_nim_oom_jmp) == 0) {
        result = fos_nim_render_alloc_impl(buf, len, pixel_format);
        if (result == 0) {
            press_map_publish();
            nim_note_healthy_render();
        }
    } else {
        nim_oom_abort_note("render");
        if (s_pending_render_buffer != NULL) {
            render_buffer_dispose(s_pending_render_buffer);
        }
        *buf = NULL;
        *len = 0;
        result = -1;
    }
    /* On success ownership of the packed buffer moves to the caller. */
    s_pending_render_buffer = NULL;
    s_nim_oom_jmp_armed = false;
    nim_lock_give();
    return result;
}

int frameos_nim_repack_alloc(uint8_t **buf, size_t *len, int pixel_format)
{
    if (!s_nim_ready || !buf || !len) return -1;
    if (!nim_lock_take()) return -1;
    int result;
    s_pending_render_buffer = NULL;
    nim_guard_open();
    if (setjmp(s_nim_oom_jmp) == 0) {
        result = fos_nim_repack_alloc_impl(buf, len, pixel_format);
    } else {
        nim_oom_abort_note("repack");
        if (s_pending_render_buffer != NULL) render_buffer_dispose(s_pending_render_buffer);
        *buf = NULL;
        *len = 0;
        result = -1;
    }
    s_pending_render_buffer = NULL;
    s_nim_oom_jmp_armed = false;
    nim_lock_give();
    return result;
}

int frameos_nim_render_1bpp(uint8_t *buf, size_t len)
{
    return frameos_nim_render(buf, len, 1);
}

const char *frameos_nim_info(void)
{
    if (!s_nim_ready) return "nim runtime compiled in, not initialized";
    if (!nim_lock_take()) return "nim runtime busy";
    const char *info = fos_nim_info_impl();
    nim_lock_give();
    return info;
}

const char *frameos_nim_scene_info_json_wait(int timeout_ms)
{
    if (!s_nim_ready) return "{\"loaded\":0,\"available\":0,\"hasScene\":false,\"scenes\":[]}";
    if (!nim_lock_take_for(timeout_ms)) return NULL;
    const char *json;
    NIM_RUN("scene info", json = fos_nim_scene_info_json_impl(), json = NULL);
    nim_lock_give();
    return json;
}

void frameos_nim_current_scene_id(char *out, size_t len)
{
    if (!out || len == 0) return;
    out[0] = '\0';
    if (!s_nim_ready) return;
    if (!nim_lock_take()) return;
    fos_nim_current_scene_id_impl(out, len);
    nim_lock_give();
}

void frameos_nim_current_scene(char *id, size_t id_len, char *name, size_t name_len)
{
    if (id && id_len) id[0] = '\0';
    if (name && name_len) name[0] = '\0';
    if (!s_nim_ready) return;
    if (!nim_lock_take()) return;
    if (id && id_len) fos_nim_current_scene_id_impl(id, id_len);
    if (name && name_len) fos_nim_current_scene_name_impl(name, name_len);
    nim_lock_give();
}

const char *frameos_nim_scene_info_json(void)
{
    const char *json = frameos_nim_scene_info_json_wait(-1);
    return json ? json : "{\"loaded\":0,\"available\":0,\"hasScene\":false,\"busy\":true,\"scenes\":[]}";
}

const char *frameos_nim_scene_state_json_wait(int timeout_ms)
{
    if (!s_nim_ready) return "{}";
    if (!nim_lock_take_for(timeout_ms)) return NULL;
    const char *json;
    NIM_RUN("scene state", json = fos_nim_scene_state_json_impl(), json = NULL);
    nim_lock_give();
    return json;
}

char *frameos_nim_voice_screen_copy(int timeout_ms)
{
    if (!s_nim_ready) return NULL;
    if (!nim_lock_take_for(timeout_ms)) return NULL;
    const char *json;
    NIM_RUN("voice screen", json = fos_nim_voice_screen_impl(), json = NULL);
    size_t len = json ? strlen(json) : 0;
    char *copy = len ? heap_caps_malloc(len + 1, MALLOC_CAP_SPIRAM | MALLOC_CAP_8BIT) : NULL;
    if (copy) memcpy(copy, json, len + 1);
    nim_lock_give();
    return copy;
}

const char *frameos_nim_scene_state_json(void)
{
    const char *json = frameos_nim_scene_state_json_wait(-1);
    return json ? json : "{\"busy\":true}";
}

bool frameos_nim_scene_snapshot_wait(int timeout_ms, const char **info_json,
                                     const char **state_json)
{
    if (info_json) *info_json = NULL;
    if (state_json) *state_json = NULL;
    if (!s_nim_ready) {
        if (info_json) *info_json = "{\"loaded\":0,\"available\":0,\"hasScene\":false,\"scenes\":[]}";
        if (state_json) *state_json = "{}";
        return true;
    }
    /* One acquisition for both: the two Nim procs write separate static
     * buffers (sceneInfoBuffer / sceneStateBuffer), so both stay valid after
     * the lock is released, until the next call of either. */
    if (!nim_lock_take_for(timeout_ms)) return false;
    nim_guard_open();
    if (setjmp(s_nim_oom_jmp) == 0) {
        if (info_json) *info_json = fos_nim_scene_info_json_impl();
        if (state_json) *state_json = fos_nim_scene_state_json_impl();
    } else {
        nim_oom_abort_note("scene info");
        if (info_json) *info_json = NULL;
        if (state_json) *state_json = NULL;
    }
    s_nim_oom_jmp_armed = false;
    nim_lock_give();
    return true;
}

bool frameos_nim_set_scene(const char *scene_id)
{
    if (!s_nim_ready || scene_id == NULL) return false;
    if (!nim_lock_take()) return false;
    bool ok;
    NIM_RUN("scene switch", ok = fos_nim_set_scene_impl(scene_id), ok = false);
    nim_lock_give();
    return ok;
}

bool frameos_nim_open_home(void)
{
    if (!s_nim_ready) return false;
    if (!nim_lock_take()) return false;
    bool ok;
    NIM_RUN("scene switch", ok = fos_nim_open_home_impl(), ok = false);
    nim_lock_give();
    return ok;
}

bool frameos_nim_scene_running(const char *scene_id)
{
    if (!s_nim_ready || scene_id == NULL) return false;
    if (!nim_lock_take()) return false;
    bool running;
    NIM_RUN("scene running", running = fos_nim_scene_running_impl(scene_id), running = false);
    nim_lock_give();
    return running;
}

int frameos_nim_load_scenes(const char *const *scenes, const size_t *lens, int scene_count)
{
    if (!s_nim_ready || scenes == NULL || lens == NULL || scene_count <= 0) return 0;
    if (!nim_lock_take()) return 0;
    int count;
    NIM_RUN("scene load", count = fos_nim_load_scenes_impl(scenes, lens, scene_count), count = 0);
    nim_lock_give();
    return count;
}

int frameos_nim_set_scene_catalog(const char *index_json)
{
    if (!s_nim_ready || index_json == NULL) return 0;
    if (!nim_lock_take()) return 0;
    int result;
    NIM_RUN("scene catalog", result = fos_nim_set_scene_catalog_impl(index_json), result = 0);
    nim_lock_give();
    return result;
}

int frameos_nim_load_scene(const char *scene_json)
{
    if (!s_nim_ready || scene_json == NULL) return 0;
    if (!nim_lock_take()) return 0;
    /* Guarded like the whole set: unguarded, a scene switch that did not fit
     * rebooted the frame from Nim's raiseOutOfMem. */
    int result;
    NIM_RUN("scene load", result = fos_nim_load_scene_impl(scene_json), result = 0);
    nim_lock_give();
    return result;
}

void frameos_nim_drop_scene(void)
{
    if (!s_nim_ready) return;
    if (!nim_lock_take()) return;
    NIM_RUN("scene drop", fos_nim_drop_scene_impl(), (void)0);
    nim_lock_give();
}

void frameos_nim_set_interactive(bool on)
{
    if (!s_nim_ready) return;
    if (!nim_lock_take()) return;
    fos_nim_set_interactive_impl(on ? 1 : 0);
    nim_lock_give();
}

void frameos_nim_canvas_forget(void)
{
    if (!s_nim_ready) return;
    if (!nim_lock_take()) return;
    fos_nim_canvas_forget_impl();
    nim_lock_give();
}

bool frameos_nim_chrome_owed(void)
{
    if (!s_nim_ready) return false;
    if (!nim_lock_take()) return false;
    bool owed = fos_nim_chrome_owed_impl() != 0;
    nim_lock_give();
    return owed;
}

void frameos_nim_request_fresh_pass(void)
{
    if (!s_nim_ready) return;
    if (!nim_lock_take()) return;
    fos_nim_request_fresh_pass_impl();
    nim_lock_give();
}

void frameos_nim_request_scene_pass(void)
{
    if (!s_nim_ready) return;
    if (!nim_lock_take()) return;
    fos_nim_request_scene_pass_impl();
    nim_lock_give();
}

void frameos_nim_set_debug(int enabled)
{
    if (!s_nim_ready) return;
    if (!nim_lock_take()) return;
    fos_nim_set_debug_impl(enabled);
    nim_lock_give();
}

void frameos_nim_set_scaling_mode(const char *mode)
{
    if (!s_nim_ready || mode == NULL || mode[0] == '\0') return;
    if (!nim_lock_take()) return;
    fos_nim_set_scaling_mode_impl(mode);
    nim_lock_give();
}

void frameos_nim_set_render_scale(double scale)
{
    if (!s_nim_ready) return;
    if (!nim_lock_take()) return;
    fos_nim_set_render_scale_impl(scale);
    nim_lock_give();
}

bool frameos_nim_set_rotation(int rotate)
{
    if (!s_nim_ready) return false;
    if (!nim_lock_take()) return false;
    bool ok;
    NIM_RUN("rotation", ok = fos_nim_set_rotation_impl(rotate), ok = false);
    nim_lock_give();
    return ok;
}

void frameos_nim_set_colors(const char *json)
{
    if (!s_nim_ready || json == NULL) return;
    if (!nim_lock_take()) return;
    NIM_RUN("colors", fos_nim_set_colors_impl(json), (void)0);
    nim_lock_give();
}

void frameos_nim_set_palette(const char *json)
{
    if (!s_nim_ready || json == NULL) return;
    if (!nim_lock_take()) return;
    NIM_RUN("palette", fos_nim_set_palette_impl(json), (void)0);
    nim_lock_give();
}

void frameos_nim_set_event_map(const char *json)
{
    if (!s_nim_ready || json == NULL) return;
    if (!nim_lock_take()) return;
    NIM_RUN("event map", fos_nim_set_event_map_impl(json), (void)0);
    nim_lock_give();
}

void frameos_nim_restore_lock(int rule, bool touched)
{
    if (!s_nim_ready) return;
    if (!nim_lock_take()) return;
    NIM_RUN("screen lock", fos_nim_restore_lock_impl(rule, touched), (void)0);
    nim_lock_give();
}

void frameos_nim_set_dimmed(bool dimmed)
{
    if (!s_nim_ready) return;
    if (!nim_lock_take()) return;
    fos_nim_set_dimmed_impl(dimmed);
    nim_lock_give();
}

bool frameos_nim_set_keyboard_layout_json(const char *json)
{
    if (!s_nim_ready || json == NULL) return false;
    if (!nim_lock_take()) return false;
    bool ok;
    NIM_RUN("keyboard layout", ok = fos_nim_set_keyboard_layout_json_impl(json), ok = false);
    nim_lock_give();
    return ok;
}

void frameos_nim_set_time_zone(const char *time_zone)
{
    if (!s_nim_ready || time_zone == NULL) return;
    if (!nim_lock_take()) return;
    NIM_RUN("time zone", fos_nim_set_time_zone_impl(time_zone), (void)0);
    nim_lock_give();
}

bool frameos_nim_load_tz_data(const char *slice_json, const char *time_zone, char *rule_out, size_t rule_len)
{
    if (rule_out && rule_len) rule_out[0] = '\0';
    if (!s_nim_ready || slice_json == NULL || slice_json[0] == '\0') return false;
    if (!nim_lock_take()) return false;
    const char *rule;
    NIM_RUN("time zone", rule = fos_nim_load_tz_data_impl(slice_json, time_zone ? time_zone : ""), rule = "");
    bool ok = rule != NULL && rule[0] != '\0';
    if (ok && rule_out && rule_len) {
        strlcpy(rule_out, rule, rule_len);
    }
    nim_lock_give();
    return ok;
}

void frameos_nim_set_status_info(const fos_status_info_t *info)
{
    if (!s_nim_ready || info == NULL) return;
    if (!nim_lock_take()) return;
    NIM_RUN("status screen", fos_nim_set_status_info_impl(info), (void)0);
    nim_lock_give();
}

bool frameos_nim_set_portal_screen(const char *ssid, const char *pass, const char *ip)
{
    if (!s_nim_ready) return false;
    if (!nim_lock_take()) return false;
    NIM_RUN("setup screen", fos_nim_set_portal_screen_impl(ssid, pass, ip), (void)0);
    nim_lock_give();
    return true;
}

double frameos_nim_scene_interval(void)
{
    if (!s_nim_ready) return 0;
    if (!nim_lock_take()) return 0;
    double interval;
    NIM_RUN("scene interval", interval = fos_nim_scene_interval_impl(), interval = 0);
    nim_lock_give();
    return interval;
}

bool frameos_nim_scene_awaited(void)
{
    if (!s_nim_ready) return true;
    if (!nim_lock_take()) return true;
    bool awaited = fos_nim_scene_awaited_impl();
    nim_lock_give();
    return awaited;
}

double frameos_nim_next_sleep(void)
{
    if (!s_nim_ready) return -1;
    if (!nim_lock_take()) return -1;
    double next_sleep;
    NIM_RUN("next sleep", next_sleep = fos_nim_next_sleep_impl(), next_sleep = -1);
    nim_lock_give();
    return next_sleep;
}

bool frameos_nim_render_requested(void)
{
    if (!s_nim_ready) return false;
    if (!nim_lock_take()) return false;
    bool requested = fos_nim_render_requested_impl();
    nim_lock_give();
    return requested;
}

bool frameos_nim_tick(void)
{
    if (!s_nim_ready) return false;
    if (!nim_lock_take_for(0)) return false;
    bool made = false;
    NIM_RUN("input tick", made = fos_nim_tick_impl(), (void)0);
    nim_lock_give();
    return made;
}

bool frameos_nim_idle_pending(void)
{
    if (!s_nim_ready) return false;
    if (!nim_lock_take_for(0)) return false;
    bool pending = fos_nim_idle_pending_impl();
    nim_lock_give();
    return pending;
}

bool frameos_nim_idle_work(void)
{
    if (!s_nim_ready) return false;
    if (!nim_lock_take_for(0)) return false;
    bool more = false;
    NIM_RUN("idle work", more = fos_nim_idle_work_impl(), (void)0);
    nim_lock_give();
    return more;
}

int frameos_nim_next_async_ms(void)
{
    if (!s_nim_ready) return -1;
    if (!nim_lock_take_for(0)) return -1;
    int ms;
    NIM_RUN("timers", ms = fos_nim_next_async_ms_impl(), ms = -1);
    nim_lock_give();
    return ms;
}

bool frameos_nim_send_event_wait(uint32_t origin, const char *event, const char *payload_json,
                                 int timeout_ms, bool *busy)
{
    if (busy) *busy = false;
    if (!s_nim_ready || event == NULL) return false;
    if (!nim_lock_take_for(timeout_ms)) {
        if (busy) *busy = true;
        return false;
    }
    bool ok;
    NIM_RUN("event dispatch", ok = fos_nim_send_event_impl((unsigned int)origin, event, payload_json ? payload_json : "{}"), ok = false);
    nim_lock_give();
    return ok;
}

bool frameos_nim_send_event(uint32_t origin, const char *event, const char *payload_json)
{
    return frameos_nim_send_event_wait(origin, event, payload_json, -1, NULL);
}

extern bool fos_nim_send_input_impl(unsigned int origin, const fos_input_t *input);

bool frameos_nim_send_input(uint32_t origin, const fos_input_t *input)
{
    if (!s_nim_ready || input == NULL) return false;
    if (!nim_lock_take()) return false;
    bool ok;
    NIM_RUN("input dispatch", ok = fos_nim_send_input_impl((unsigned int)origin, input), ok = false);
    nim_lock_give();
    return ok;
}

static void note_log_drop(void)
{
    if (s_log_lock != NULL && xSemaphoreTake(s_log_lock, pdMS_TO_TICKS(FOS_NIM_LOG_LOCK_WAIT_MS)) == pdTRUE) {
        s_log_dropped++;
        xSemaphoreGive(s_log_lock);
    }
}

static void free_log_nodes(fos_nim_log_node_t *node)
{
    while (node != NULL) {
        fos_nim_log_node_t *next = node->next;
        free(node->line);
        free(node);
        node = next;
    }
}

static void queue_log_line(const char *msg)
{
    if (!s_log_upload_enabled || s_backend_url[0] == '\0' || s_backend_auth[0] == '\0') {
        return;
    }
    ensure_log_lock();
    if (s_log_lock == NULL) return;

    if (msg == NULL) msg = "";
    size_t len = strnlen(msg, FOS_NIM_LOG_MAX_LINE + 1);
    if (len > FOS_NIM_LOG_MAX_LINE) len = FOS_NIM_LOG_MAX_LINE;

    fos_nim_log_node_t *node = heap_caps_malloc(sizeof(*node), MALLOC_CAP_SPIRAM | MALLOC_CAP_8BIT);
    if (node == NULL) node = malloc(sizeof(*node));
    char *line = heap_caps_malloc(len + 1, MALLOC_CAP_SPIRAM | MALLOC_CAP_8BIT);
    if (line == NULL) line = malloc(len + 1);
    if (node == NULL || line == NULL) {
        free(node);
        free(line);
        note_log_drop();
        return;
    }
    memcpy(line, msg, len);
    line[len] = '\0';
    node->next = NULL;
    node->line = line;

    if (xSemaphoreTake(s_log_lock, pdMS_TO_TICKS(FOS_NIM_LOG_LOCK_WAIT_MS)) != pdTRUE) {
        free_log_nodes(node);
        return;
    }
    if (s_log_pending >= FOS_NIM_LOG_MAX_PENDING) {
        s_log_dropped++;
        xSemaphoreGive(s_log_lock);
        free_log_nodes(node);
        return;
    }
    if (s_log_tail != NULL) {
        s_log_tail->next = node;
    } else {
        s_log_head = node;
    }
    s_log_tail = node;
    s_log_pending++;
    xSemaphoreGive(s_log_lock);
}

static void (*s_log_tap)(const char *line, uint32_t seq) = NULL;

void frameos_nim_apply_service_settings(const char *json)
{
    if (!s_nim_ready) return;
    /* A NULL payload is the revocation case: clear every cloud-owned group. */
    if (json == NULL) json = "{}";
    if (!nim_lock_take()) return;
    NIM_RUN("service settings", fos_nim_apply_service_settings_impl(json), (void)0);
    nim_lock_give();
}

void frameos_nim_set_log_tap(void (*tap)(const char *line, uint32_t seq))
{
    s_log_tap = tap;
}

/* Ring of the most recent log lines, independent of the backend upload queue
 * (which drains on flush) and the cloud tap (live sessions only). Serves
 * GET /logs, the cloud get_logs verb and `usb_api logs`. Guarded by the same
 * lock as the upload queue. */
/* 2 KB of entries (the lines are in PSRAM already): in PSRAM too where the
 * board has some, allocated at the first line under the lock, so internal
 * RAM keeps them for DMA, stacks and Wi-Fi. */
static frameos_log_entry_t *s_log_ring = NULL;
static size_t s_log_ring_next = 0;
static size_t s_log_ring_count = 0;
static uint32_t s_log_ring_seq = 0;

/* Returns the line's ring sequence (1 for the boot's first line), 0 when the
 * line could not be kept. */
static uint32_t ring_log_line(const char *msg)
{
    ensure_log_lock();
    if (s_log_lock == NULL || msg == NULL) return 0;
    size_t len = strnlen(msg, FOS_NIM_LOG_MAX_LINE + 1);
    if (len > FOS_NIM_LOG_MAX_LINE) len = FOS_NIM_LOG_MAX_LINE;
    char *line = heap_caps_malloc(len + 1, MALLOC_CAP_SPIRAM | MALLOC_CAP_8BIT);
    if (line == NULL) line = malloc(len + 1);
    if (line == NULL) return 0;
    memcpy(line, msg, len);
    line[len] = '\0';
    /* time() before SNTP reports seconds-since-boot epoch; consumers treat
     * anything before ~2001 as "no wall clock". */
    double now = (double)time(NULL);
    if (xSemaphoreTake(s_log_lock, pdMS_TO_TICKS(FOS_NIM_LOG_LOCK_WAIT_MS)) != pdTRUE) {
        free(line);
        return 0;
    }
    if (s_log_ring == NULL) {
        s_log_ring = heap_caps_calloc_prefer(FOS_NIM_LOG_RING_CAP, sizeof(frameos_log_entry_t), 2,
                                             MALLOC_CAP_SPIRAM | MALLOC_CAP_8BIT,
                                             MALLOC_CAP_INTERNAL | MALLOC_CAP_8BIT);
        if (s_log_ring == NULL) {
            xSemaphoreGive(s_log_lock);
            free(line);
            return 0;
        }
    }
    uint32_t seq = ++s_log_ring_seq;
    free(s_log_ring[s_log_ring_next].line);
    s_log_ring[s_log_ring_next].line = line;
    s_log_ring[s_log_ring_next].timestamp = now;
    s_log_ring[s_log_ring_next].seq = seq;
    s_log_ring_next = (s_log_ring_next + 1) % FOS_NIM_LOG_RING_CAP;
    if (s_log_ring_count < FOS_NIM_LOG_RING_CAP) s_log_ring_count++;
    xSemaphoreGive(s_log_lock);
    return seq;
}

size_t frameos_nim_log_recent(frameos_log_entry_t *out, size_t max)
{
    if (out == NULL || max == 0 || s_log_lock == NULL) return 0;
    if (xSemaphoreTake(s_log_lock, pdMS_TO_TICKS(50)) != pdTRUE) return 0;
    size_t take = s_log_ring == NULL ? 0 : (s_log_ring_count < max ? s_log_ring_count : max);
    /* Oldest-first of the newest `take` entries. */
    size_t start = (s_log_ring_next + FOS_NIM_LOG_RING_CAP - take) % FOS_NIM_LOG_RING_CAP;
    size_t copied = 0;
    for (size_t i = 0; i < take; i++) {
        const frameos_log_entry_t *src = &s_log_ring[(start + i) % FOS_NIM_LOG_RING_CAP];
        if (src->line == NULL) continue;
        char *copy = strdup(src->line);
        if (copy == NULL) break;
        out[copied].line = copy;
        out[copied].timestamp = src->timestamp;
        out[copied].seq = src->seq;
        copied++;
    }
    xSemaphoreGive(s_log_lock);
    return copied;
}

void frameos_nim_log_hook(const char *msg)
{
    /* printf, not ESP_LOGI: every FrameOS profile builds with
     * CONFIG_LOG_MAXIMUM_LEVEL=WARN, so the INFO macro this used to be
     * compiled to nothing — no shipped firmware has ever put a device log
     * line on the serial console. That console is the last-resort sink, the
     * one that still works when the backend upload is off, when the cloud
     * session lacks telemetry:logs, or when there is no network at all, so it
     * has to carry these unconditionally. Interleaving with a usb_api base64
     * payload is expected and handled: the browser drops non-base64 lines,
     * verifies the declared length and retries the transfer.
     *
     * Through the log ring (fos_log_ring.c), not a printf here: a printf
     * blocked the logging task — the render task, on an LCD board — for
     * 30 ms per 380-character line at 115200 baud, a third of an isolated
     * tap (docs/perf-todo.md, 2026-11-07). */
    fos_log_ring_puts(msg ? msg : "");
    queue_log_line(msg);
    uint32_t seq = ring_log_line(msg);
    /* The tap runs on whatever task logged; the cloud client's tap only
     * copies the line into its own queue (or leaves it to the ring replay
     * of the next session, by this sequence). */
    void (*tap)(const char *, uint32_t) = s_log_tap;
    if (tap != NULL && msg != NULL) {
        tap(msg, seq);
    }
}

void frameos_nim_set_log_upload_enabled(bool enabled)
{
    s_log_upload_enabled = s_log_upload_configured && enabled;
}

typedef struct {
    char *data;
    size_t len;
    size_t cap;
} json_buf_t;

static void json_buf_free(json_buf_t *buf)
{
    free(buf->data);
    buf->data = NULL;
    buf->len = 0;
    buf->cap = 0;
}

static bool json_buf_reserve(json_buf_t *buf, size_t extra)
{
    if (extra >= FOS_NIM_LOG_BODY_MAX || buf->len > FOS_NIM_LOG_BODY_MAX - extra - 1) {
        return false;
    }
    size_t need = buf->len + extra + 1;
    if (need <= buf->cap) return true;

    size_t cap = buf->cap ? buf->cap * 2 : 4096;
    while (cap < need && cap < FOS_NIM_LOG_BODY_MAX) {
        cap *= 2;
    }
    if (cap > FOS_NIM_LOG_BODY_MAX) cap = FOS_NIM_LOG_BODY_MAX;
    if (cap < need) return false;

    char *next = NULL;
    if (buf->data == NULL) {
        next = heap_caps_malloc(cap, MALLOC_CAP_SPIRAM | MALLOC_CAP_8BIT);
        if (next == NULL) next = malloc(cap);
    } else {
        next = heap_caps_realloc(buf->data, cap, MALLOC_CAP_SPIRAM | MALLOC_CAP_8BIT);
        if (next == NULL) next = realloc(buf->data, cap);
    }
    if (next == NULL) return false;
    buf->data = next;
    buf->cap = cap;
    return true;
}

static bool json_buf_append_len(json_buf_t *buf, const char *text, size_t len)
{
    if (!json_buf_reserve(buf, len)) return false;
    memcpy(buf->data + buf->len, text, len);
    buf->len += len;
    buf->data[buf->len] = '\0';
    return true;
}

static bool json_buf_append(json_buf_t *buf, const char *text)
{
    return json_buf_append_len(buf, text, strlen(text));
}

static bool json_buf_append_char(json_buf_t *buf, char c)
{
    return json_buf_append_len(buf, &c, 1);
}

static bool json_buf_append_escaped(json_buf_t *buf, const char *text)
{
    if (text == NULL) text = "";
    for (const unsigned char *p = (const unsigned char *)text; *p; p++) {
        switch (*p) {
            case '\\':
                if (!json_buf_append(buf, "\\\\")) return false;
                break;
            case '"':
                if (!json_buf_append(buf, "\\\"")) return false;
                break;
            case '\b':
                if (!json_buf_append(buf, "\\b")) return false;
                break;
            case '\f':
                if (!json_buf_append(buf, "\\f")) return false;
                break;
            case '\n':
                if (!json_buf_append(buf, "\\n")) return false;
                break;
            case '\r':
                if (!json_buf_append(buf, "\\r")) return false;
                break;
            case '\t':
                if (!json_buf_append(buf, "\\t")) return false;
                break;
            default:
                if (*p < 0x20) {
                    char esc[7];
                    snprintf(esc, sizeof(esc), "\\u%04x", *p);
                    if (!json_buf_append(buf, esc)) return false;
                } else if (!json_buf_append_char(buf, (char)*p)) {
                    return false;
                }
                break;
        }
    }
    return true;
}

static bool append_log_payload(json_buf_t *buf, const char *line)
{
    if (line == NULL) line = "";
    const char *start = line;
    while (*start && isspace((unsigned char)*start)) start++;
    const char *end = start + strlen(start);
    while (end > start && isspace((unsigned char)end[-1])) end--;

    if (end > start && start[0] == '{' && end[-1] == '}') {
        return json_buf_append_len(buf, start, (size_t)(end - start));
    }

    return json_buf_append(buf, "{\"event\":\"log\",\"source\":\"esp32\",\"message\":\"") &&
           json_buf_append_escaped(buf, line) &&
           json_buf_append(buf, "\"}");
}

static fos_nim_log_node_t *pop_log_batch(size_t *count, size_t *dropped)
{
    *count = 0;
    *dropped = 0;
    if (s_log_lock == NULL) return NULL;
    if (xSemaphoreTake(s_log_lock, pdMS_TO_TICKS(50)) != pdTRUE) return NULL;
    if (!fos_log_backoff_ready(&s_log_backoff, esp_timer_get_time() / 1000)) {
        xSemaphoreGive(s_log_lock);
        return NULL;
    }

    *dropped = s_log_dropped;
    s_log_dropped = 0;

    fos_nim_log_node_t *head = s_log_head;
    fos_nim_log_node_t *tail = NULL;
    while (s_log_head != NULL && *count < FOS_NIM_LOG_BATCH_MAX) {
        tail = s_log_head;
        s_log_head = s_log_head->next;
        (*count)++;
        s_log_pending--;
    }
    if (tail != NULL) {
        tail->next = NULL;
    }
    if (s_log_head == NULL) {
        s_log_tail = NULL;
    }
    xSemaphoreGive(s_log_lock);
    return head;
}

/* A batch the backend did not answer goes back to the head of the queue, in
 * order and with the drop count it carried, for the flush after the backoff.
 * Returns that wait in ms. */
static uint32_t requeue_log_batch(fos_nim_log_node_t *batch, size_t count, size_t dropped)
{
    if (s_log_lock == NULL || xSemaphoreTake(s_log_lock, pdMS_TO_TICKS(1000)) != pdTRUE) {
        free_log_nodes(batch);
        return 0;
    }
    if (batch != NULL) {
        fos_nim_log_node_t *tail = batch;
        while (tail->next != NULL) tail = tail->next;
        tail->next = s_log_head;
        s_log_head = batch;
        if (s_log_tail == NULL) s_log_tail = tail;
        s_log_pending += count;
    }
    s_log_dropped += dropped;
    uint32_t wait_ms = fos_log_backoff_failed(&s_log_backoff, esp_timer_get_time() / 1000);
    xSemaphoreGive(s_log_lock);
    return wait_ms;
}

static void note_log_post_answered(void)
{
    if (s_log_lock == NULL || xSemaphoreTake(s_log_lock, pdMS_TO_TICKS(50)) != pdTRUE) return;
    fos_log_backoff_succeeded(&s_log_backoff);
    xSemaphoreGive(s_log_lock);
}

/* ESP_OK when the backend took the batch, ESP_ERR_INVALID_RESPONSE when it
 * answered with an error (the batch is dropped, as a retry would get the same
 * answer), ESP_ERR_INVALID_STATE / ESP_ERR_INVALID_SIZE when there is nothing
 * to post to; anything else means the backend did not answer. */
static esp_err_t post_log_body(const char *body, size_t body_len)
{
    if (body == NULL || body_len == 0 || s_backend_url[0] == '\0' || s_backend_auth[0] == '\0') {
        return ESP_ERR_INVALID_STATE;
    }

    char url[sizeof(s_backend_url) + 16];
    int written = snprintf(url, sizeof(url), "%s/api/log", s_backend_url);
    if (written <= 0 || (size_t)written >= sizeof(url)) {
        return ESP_ERR_INVALID_SIZE;
    }

    esp_http_client_config_t config = {
        .url = url,
        .method = HTTP_METHOD_POST,
        .timeout_ms = FOS_NIM_LOG_CONNECT_TIMEOUT_MS,
        .crt_bundle_attach = esp_crt_bundle_attach,
        .buffer_size = 2048,
    };
    esp_http_client_handle_t client = esp_http_client_init(&config);
    if (client == NULL) return ESP_ERR_NO_MEM;
    esp_http_client_set_header(client, "Authorization", s_backend_auth);
    esp_http_client_set_header(client, "Content-Type", "application/json");
    esp_http_client_set_header(client, "User-Agent", "FrameOS-ESP32/1");

    esp_err_t err = esp_http_client_open(client, body_len);
    if (err != ESP_OK) {
        ESP_LOGW("fos_nim_log", "POST %s connect failed: %s", url, esp_err_to_name(err));
        esp_http_client_cleanup(client);
        return err;
    }
    esp_http_client_set_timeout_ms(client, FOS_NIM_LOG_TIMEOUT_MS);
    size_t offset = 0;
    while (offset < body_len) {
        int sent = esp_http_client_write(client, body + offset, body_len - offset);
        if (sent <= 0) {
            ESP_LOGW("fos_nim_log", "POST %s body write failed", url);
            esp_http_client_close(client);
            esp_http_client_cleanup(client);
            return ESP_FAIL;
        }
        offset += (size_t)sent;
    }
    esp_http_client_fetch_headers(client);
    int status = esp_http_client_get_status_code(client);
    esp_http_client_close(client);
    esp_http_client_cleanup(client);
    if (status == 0) {
        ESP_LOGW("fos_nim_log", "POST %s got no reply", url);
        return ESP_ERR_TIMEOUT;
    }
    if (status < 200 || status >= 300) {
        ESP_LOGW("fos_nim_log", "POST %s returned HTTP %d", url, status);
        return ESP_ERR_INVALID_RESPONSE;
    }
    return ESP_OK;
}

bool frameos_nim_flush_log_batch(void)
{
    if (!s_log_upload_enabled || s_backend_url[0] == '\0' || s_backend_auth[0] == '\0') {
        return false;
    }
    if (!log_upload_heap_ready()) {
        return false;
    }
    size_t count = 0;
    size_t dropped = 0;
    fos_nim_log_node_t *batch = pop_log_batch(&count, &dropped);
    if (batch == NULL && dropped == 0) {
        return false;
    }

    json_buf_t body = {0};
    bool ok = json_buf_append(&body, "{\"logs\":[");
    bool first = true;
    if (ok && dropped > 0) {
        char dropped_json[128];
        snprintf(dropped_json, sizeof(dropped_json),
                 "{\"event\":\"log:dropped\",\"source\":\"esp32\",\"count\":%lu}",
                 (unsigned long)dropped);
        ok = json_buf_append(&body, dropped_json);
        first = false;
    }
    for (fos_nim_log_node_t *node = batch; ok && node != NULL; node = node->next) {
        if (!first) ok = json_buf_append_char(&body, ',');
        if (ok) ok = append_log_payload(&body, node->line);
        first = false;
    }
    if (ok) ok = json_buf_append(&body, "]}");

    esp_err_t err = ESP_ERR_INVALID_SIZE;
    if (ok) {
        err = post_log_body(body.data, body.len);
    } else {
        ESP_LOGW("fos_nim_log", "dropping log batch: JSON body too large or out of memory");
    }
    json_buf_free(&body);
    if (ok && err != ESP_OK && err != ESP_ERR_INVALID_RESPONSE &&
        err != ESP_ERR_INVALID_STATE && err != ESP_ERR_INVALID_SIZE) {
        uint32_t wait_ms = requeue_log_batch(batch, count, dropped);
        ESP_LOGW("fos_nim_log", "backend did not answer (%s); holding %u log lines, next try in %u s",
                 esp_err_to_name(err), (unsigned)count, (unsigned)(wait_ms / 1000));
        return false;
    }
    if (err == ESP_OK || err == ESP_ERR_INVALID_RESPONSE) note_log_post_answered();
    free_log_nodes(batch);
    return true;
}

void frameos_nim_flush_logs(void)
{
    while (frameos_nim_flush_log_batch()) {
    }
}

/* ------------------------------------------------------- outbound HTTP */

static const char *TAG = "fos_nim_http";
/* HTTP bodies are buffered in fixed-size PSRAM chunks so that no download
 * ever needs one large contiguous allocation — a fragmented heap next to a
 * full-size render canvas can still take multi-MB images. The decoders
 * consume the chunks as segments (streamed PNG/JPEG). */
#define FOS_NIM_HTTP_CHUNK_BYTES (512u * 1024u)
#define FOS_NIM_HTTP_CHUNK_MIN_BYTES (64u * 1024u)
/* Keep this much PSRAM free while buffering, for decode rows and friends.
 * Streamed decodes need well under 200KB of working memory; a bigger
 * reserve starves legitimate downloads when a render is already live. */
#define FOS_NIM_HTTP_PSRAM_RESERVE (768u * 1024u)
/* Spill-to-storage: when even the smallest chunk cannot be buffered without
 * breaching the reserve, the body can stream to a temp file instead of
 * failing with BODY_OOM (measured on the bench 2026-08-03: a ~3MB gallery
 * JPEG with 12 scenes resident left ~894KB PSRAM free). The read window is
 * small and internal-RAM-first so spilling itself adds no PSRAM pressure.
 *
 * The path is inert until the firmware registers a spill directory via
 * fos_nim_http_set_spill_dir() (TODO: wire from main.c — /srv/assets/.cache
 * when the SD card is mounted, else /state with a low cap; see
 * cloud/docs/esp32-large-image-spill.md). */
#define FOS_NIM_HTTP_SPILL_IO_BYTES (16u * 1024u)

static char s_http_spill_dir[128] = "";
static size_t s_http_spill_max_bytes = 0;
static uint32_t s_http_spill_seq = 0;
static size_t s_http_spill_force_bytes = 0;

void fos_nim_http_set_spill_dir(const char *dir, size_t max_spill_bytes)
{
    if (dir == NULL || dir[0] == '\0') {
        s_http_spill_dir[0] = '\0';
        s_http_spill_max_bytes = 0;
        return;
    }
    snprintf(s_http_spill_dir, sizeof(s_http_spill_dir), "%s", dir);
    s_http_spill_max_bytes = max_spill_bytes;
}

void fos_nim_http_set_spill_force_bytes(size_t threshold)
{
    s_http_spill_force_bytes = threshold;
}

/* ------------------------------------------------------------------------
 * Streaming fetch: the body is pulled straight off the socket by the caller
 * (pixie's windowed JPEG/PNG decoders on the Nim side) instead of being
 * buffered in PSRAM or spilled to flash first. This is what lets a board
 * whose canvas already owns most of its PSRAM (8 MB reTerminal E1004 with a
 * 1200x1600 panel) show a 2 MB gallery image at all: the buffering path had
 * ~1.5 MB free and a /state partition too small to spill into. */
/* What a request keeps of its answer's headers (http_header_event). */
typedef struct {
    char *out;       /* "name: value\n" lines; NULL keeps none */
    size_t cap;
    size_t line_max; /* a longer header is left out (0: none is) */
    /* Where the answer came from once a redirect was followed ("" when none
     * was), and the last Location header, both `url_cap` bytes; NULL: not asked. */
    char *url;
    char *location;
    size_t url_cap;
    uint8_t encoding; /* Content-Encoding: HEAD_PLAIN, HEAD_GZIP, HEAD_ZLIB or HEAD_OTHER */
} http_head_t;
enum { HEAD_PLAIN, HEAD_GZIP, HEAD_ZLIB, HEAD_OTHER };

/* A raw deflate stream from the image inflated whole into `out` (`out_len`
 * bytes, what it inflates to): the bytecode the image holds deflated
 * (runtime.nim `imageInflated`: the graph interpreter's files and the system
 * apps, docs/system-apps.md), with the ROM's tinfl. The decompressor's state
 * is in PSRAM for the call. True when exactly `out_len` bytes came out. */
bool fos_inflate_image(const uint8_t *in, size_t in_len, uint8_t *out, size_t out_len)
{
    tinfl_decompressor *state = heap_caps_malloc(sizeof(tinfl_decompressor), MALLOC_CAP_SPIRAM | MALLOC_CAP_8BIT);
    if (state == NULL)
        return false;
    tinfl_init(state);
    size_t in_size = in_len, out_size = out_len;
    tinfl_status status = tinfl_decompress(state, in, &in_size, out, out, &out_size,
                                           TINFL_FLAG_USING_NON_WRAPPING_OUTPUT_BUF);
    heap_caps_free(state);
    return status == TINFL_STATUS_DONE && out_size == out_len;
}

/* A gzip body inflated as it is read (fos_nim_http_stream_open_text): the
 * ROM's tinfl, its state, the 32 KiB window a deflate stream refers back
 * into and what comes off the wire, in PSRAM while the stream is open. */
#define STREAM_WIRE_BYTES 2048
typedef struct {
    tinfl_decompressor state;
    uint8_t window[TINFL_LZ_DICT_SIZE];
    uint8_t wire[STREAM_WIRE_BYTES];
    size_t window_at;        /* where the next inflated byte goes */
    size_t out_at, out_len;  /* inflated and not handed over yet */
    size_t in_at, in_len;
    int flags;               /* TINFL_FLAG_PARSE_ZLIB_HEADER for `deflate` */
    bool gzip_header;        /* still to be skipped */
    bool more, done, failed;
} stream_inflater_t;

struct fos_nim_http_stream {
    esp_http_client_handle_t client;
    http_head_t head;
    stream_inflater_t *z;
    bool ended;   /* the body ended or the connection failed: never read again */
    int end_code; /* what each read after that answers: 0 the end, -1 cut */
};

static esp_http_client_handle_t http_open_request(
    const char *method, const char *url, const char *log_url,
    const void *body, size_t body_len,
    const char *headers, size_t headers_len,
    int timeout_ms, int *out_status, int64_t *out_content_length,
    char *err_buf, size_t err_buf_len, http_head_t *head);


/* Where the answer came from is asked for with the caller's buffer: whether
 * it is (no buffer, or no memory for the Location beside it, and it is not). */
static bool stream_final_url(http_head_t *head, char *out_url, size_t out_url_len)
{
    if (out_url_len > 0) head->location = calloc(1, out_url_len);
    if (head->location == NULL) return false;
    head->url = out_url;
    head->url_cap = out_url_len;
    return true;
}

/* The caller's buffers are the caller's again. */
static void stream_final_url_done(http_head_t *head)
{
    free(head->location);
    head->out = head->url = head->location = NULL;
}

fos_nim_http_stream *fos_nim_http_stream_open(
    const char *url, const char *headers, size_t headers_len,
    int timeout_ms, int *out_status, int64_t *out_content_length,
    char *out_url, size_t out_url_len, char *err_buf, size_t err_buf_len)
{
    *out_content_length = -1;
    char log_url[FOS_NETGUARD_LOG_URL_LEN];
    fos_netguard_url_origin(url, log_url, sizeof(log_url));
    fos_nim_http_stream *stream = calloc(1, sizeof(*stream));
    if (stream == NULL) {
        *out_status = 0;
        if (err_buf != NULL && err_buf_len > 0) snprintf(err_buf, err_buf_len, "out of memory");
        return NULL;
    }
    stream->client = http_open_request(
        "GET", url, log_url, NULL, 0, headers, headers_len, timeout_ms,
        out_status, out_content_length, err_buf, err_buf_len,
        stream_final_url(&stream->head, out_url, out_url_len) ? &stream->head : NULL);
    stream_final_url_done(&stream->head);
    if (stream->client == NULL) {
        free(stream);
        return NULL;
    }
    fos_http_forget_tls_error(stream->client); /* (stream_read_client) */
    return stream;
}

fos_nim_http_stream *fos_nim_http_stream_open_text(
    const char *method, const char *url, const void *body, size_t body_len,
    const char *headers, size_t headers_len, int timeout_ms, int *out_status,
    char *out_url, size_t out_url_len, char *out_headers,
    char *err_buf, size_t err_buf_len)
{
    int64_t content_length = -1;
    char log_url[FOS_NETGUARD_LOG_URL_LEN];
    fos_netguard_url_origin(url, log_url, sizeof(log_url));
    *out_status = 0;
    fos_nim_http_stream *stream = calloc(1, sizeof(*stream));
    if (stream == NULL) {
        if (err_buf != NULL && err_buf_len > 0) snprintf(err_buf, err_buf_len, "out of memory");
        return NULL;
    }
    /* The events' data outlives this call (a chunked body's trailers come
     * while it is read): it is the stream's own. */
    stream->head = (http_head_t){.out = out_headers, .cap = FOS_NIM_HTTP_HEADERS_BYTES,
                                 .line_max = FOS_NIM_STREAM_HEADER_MAX};
    stream_final_url(&stream->head, out_url, out_url != NULL ? out_url_len : 0);
    stream->client = http_open_request(method, url, log_url, body, body_len, headers, headers_len,
                                       timeout_ms, out_status, &content_length, err_buf, err_buf_len,
                                       &stream->head);
    stream_final_url_done(&stream->head);
    if (stream->client == NULL) {
        free(stream);
        return NULL;
    }
    fos_http_forget_tls_error(stream->client);
    if (stream->head.encoding == HEAD_PLAIN) return stream;
    stream_inflater_t *z = stream->head.encoding == HEAD_OTHER ? NULL
        : heap_caps_calloc(1, sizeof(*z), MALLOC_CAP_SPIRAM | MALLOC_CAP_8BIT);
    if (z == NULL) {
        if (err_buf != NULL && err_buf_len > 0) {
            snprintf(err_buf, err_buf_len, stream->head.encoding == HEAD_OTHER
                     ? "the answer is compressed in a way this frame cannot read" : "out of memory");
        }
        fos_nim_http_stream_close(stream);
        *out_status = 0;
        return NULL;
    }
    tinfl_init(&z->state);
    z->more = true;
    z->gzip_header = stream->head.encoding == HEAD_GZIP;
    z->flags = stream->head.encoding == HEAD_ZLIB ? TINFL_FLAG_PARSE_ZLIB_HEADER : 0;
    stream->z = z;
    return stream;
}

/* The length of the gzip header at `p` (RFC 1952): 0 when it does not end
 * within `len` bytes, SIZE_MAX when it is not one. */
static size_t gzip_header_len(const uint8_t *p, size_t len)
{
    if (len < 4) return 0;
    if (p[0] != 0x1f || p[1] != 0x8b || p[2] != 8) return SIZE_MAX;
    uint8_t flags = p[3];
    size_t at = 10;
    if (flags & 4) { /* FEXTRA */
        if (at + 2 > len) return 0;
        at += 2 + (size_t)p[at] + ((size_t)p[at + 1] << 8);
    }
    for (int name = 8; name <= 16; name <<= 1) { /* FNAME, FCOMMENT */
        if (!(flags & name)) continue;
        while (at < len && p[at] != 0) at++;
        at++;
    }
    if (flags & 2) at += 2; /* FHCRC */
    return at <= len ? at : 0;
}

/* The body off the connection, and never again once it ended or failed
 * (fos_http_read.h says why): what came before a TLS failure is the body's,
 * and the reads after it say it was cut. */
static int stream_read_client(fos_nim_http_stream *stream, char *buf, int len)
{
    if (stream->ended) return stream->end_code;
    int r = esp_http_client_read(stream->client, buf, len);
    int tls_code = 0;
    esp_http_client_get_and_clear_last_tls_error(stream->client, &tls_code, NULL);
    if (tls_code != 0 && r == 0) r = -1;
    if (r <= 0 || tls_code != 0) {
        stream->ended = true;
        stream->end_code = r < 0 || tls_code != 0 ? -1 : 0;
    }
    return r;
}

/* Inflated bytes of the body into `buf`: as fos_nim_http_stream_read. */
static int stream_inflate(fos_nim_http_stream *stream, uint8_t *buf, size_t len)
{
    stream_inflater_t *z = stream->z;
    size_t got = 0;
    while (got < len) {
        if (z->out_len > 0) {
            size_t n = z->out_len < len - got ? z->out_len : len - got;
            memcpy(buf + got, z->window + z->out_at, n);
            z->out_at += n;
            z->out_len -= n;
            got += n;
            continue;
        }
        if (z->done) break;
        if (z->in_at == z->in_len && z->more) {
            /* A gzip header not whole yet stays in front of what comes next. */
            size_t have = z->gzip_header ? z->in_len : 0;
            int r = stream_read_client(stream, (char *)z->wire + have, (int)(STREAM_WIRE_BYTES - have));
            if (r <= 0) {
                z->more = false;
                r = 0;
            }
            z->in_at = 0;
            z->in_len = have + (size_t)r;
            if (z->gzip_header) {
                size_t skip = gzip_header_len(z->wire, z->in_len);
                if (skip == 0 && z->more && z->in_len < STREAM_WIRE_BYTES) {
                    z->in_at = z->in_len;
                    continue;
                }
                z->gzip_header = false;
                if (skip == 0 || skip == SIZE_MAX) {
                    /* No body at all is an empty one; anything else is not gzip. */
                    z->done = true;
                    z->failed = z->in_len > 0;
                    continue;
                }
                z->in_at = skip;
            }
        }
        size_t in_size = z->in_len - z->in_at;
        size_t out_size = TINFL_LZ_DICT_SIZE - z->window_at;
        tinfl_status status = tinfl_decompress(&z->state, z->wire + z->in_at, &in_size, z->window,
                                               z->window + z->window_at, &out_size,
                                               (z->more ? TINFL_FLAG_HAS_MORE_INPUT : 0) | z->flags);
        z->in_at += in_size;
        z->out_at = z->window_at;
        z->out_len = out_size;
        z->window_at = (z->window_at + out_size) & (TINFL_LZ_DICT_SIZE - 1);
        if (status == TINFL_STATUS_DONE) {
            z->done = true;
        } else if (status < 0 || (status == TINFL_STATUS_NEEDS_MORE_INPUT && !z->more && z->in_at == z->in_len)) {
            /* It does not inflate, or the answer ended early. */
            z->failed = z->done = true;
        }
    }
    return got == 0 && z->failed ? -1 : (int)got;
}

int fos_nim_http_stream_read(fos_nim_http_stream *stream, void *buf, size_t len)
{
    if (stream == NULL || stream->client == NULL || buf == NULL) return -1;
    if (len > (size_t)INT_MAX) len = INT_MAX;
    if (stream->z != NULL) return stream_inflate(stream, buf, len);
    return stream_read_client(stream, (char *)buf, (int)len);
}

void fos_nim_http_stream_close(fos_nim_http_stream *stream)
{
    if (stream == NULL) return;
    if (stream->client != NULL) {
        esp_http_client_close(stream->client);
        esp_http_client_cleanup(stream->client);
        stream->client = NULL;
    }
    free(stream->z);
    free(stream);
}

typedef enum {
    FOS_NIM_BODY_OK,
    FOS_NIM_BODY_OOM,
    FOS_NIM_BODY_TOO_BIG,
    FOS_NIM_BODY_READ_FAILED,
    FOS_NIM_BODY_SPILL_FAILED,
} fos_nim_body_status_t;

void fos_nim_http_free_chunks(fos_nim_http_chunk *chunks, size_t count)
{
    if (chunks == NULL) return;
    for (size_t i = 0; i < count; i++) {
        free(chunks[i].data);
    }
    free(chunks);
}

static uint8_t *http_error_response_v(int *out_status, size_t *out_len,
                                      const char *fmt, va_list args)
{
    char message[256];
    vsnprintf(message, sizeof(message), fmt, args);

    size_t len = strlen(message);
    uint8_t *buf = heap_caps_malloc(len + 1, MALLOC_CAP_SPIRAM | MALLOC_CAP_8BIT);
    if (buf == NULL) buf = malloc(len + 1);
    if (buf == NULL) {
        *out_status = 0;
        *out_len = 0;
        return NULL;
    }
    memcpy(buf, message, len + 1);
    /* Status 0: no response came back. The body is the reason, which the
     * Nim side raises as the request's error. */
    *out_status = 0;
    *out_len = len;
    return buf;
}

static uint8_t *http_error_response(int *out_status, size_t *out_len, const char *fmt, ...)
{
    va_list args;
    va_start(args, fmt);
    uint8_t *buf = http_error_response_v(out_status, out_len, fmt, args);
    va_end(args);
    return buf;
}

static fos_nim_http_chunk *chunked_error(int *out_status, size_t *out_count,
                                         const char *fmt, ...)
{
    *out_count = 0;
    va_list args;
    va_start(args, fmt);
    size_t len = 0;
    uint8_t *msg = http_error_response_v(out_status, &len, fmt, args);
    va_end(args);
    if (msg == NULL) return NULL;
    fos_nim_http_chunk *chunks = malloc(sizeof(*chunks));
    if (chunks == NULL) {
        free(msg);
        return NULL;
    }
    chunks[0].data = msg;
    chunks[0].len = len;
    *out_count = 1;
    return chunks;
}

static char *trim_ascii(char *s)
{
    if (s == NULL) return s;
    while (*s == ' ' || *s == '\t' || *s == '\r' || *s == '\n') s++;
    char *end = s + strlen(s);
    while (end > s && (end[-1] == ' ' || end[-1] == '\t' || end[-1] == '\r' || end[-1] == '\n')) {
        *--end = '\0';
    }
    return s;
}

/* Headers that authenticate the caller to ONE origin. A redirect to another
 * origin must not carry them: an open redirect on a scene's API host (or a
 * compromised first hop) would otherwise hand the owner's Home Assistant,
 * Immich or OpenAI credential to whatever host the Location header names.
 * Mirrors CrossOriginHeaders in frameos/src/frameos/utils/http_client.nim. */
static const char *const s_cross_origin_headers[] = {
    "Authorization", "Proxy-Authorization", "Cookie", "X-Api-Key",
};

/* scheme + host + effective port, the way the Pi's sameHttpOrigin compares. An
 * unparseable side counts as a different origin: closed, not open. */
static bool http_same_origin(const char *a, const char *b)
{
    if (a == NULL || b == NULL) return false;
    bool a_https = strncasecmp(a, "https://", 8) == 0;
    bool b_https = strncasecmp(b, "https://", 8) == 0;
    if (a_https != b_https) return false;
    char host_a[FOS_NETGUARD_HOST_LEN];
    char host_b[FOS_NETGUARD_HOST_LEN];
    int port_a = 0;
    int port_b = 0;
    if (!fos_netguard_parse_url(a, host_a, sizeof(host_a), &port_a)) return false;
    if (!fos_netguard_parse_url(b, host_b, sizeof(host_b), &port_b)) return false;
    return port_a == port_b && strcasecmp(host_a, host_b) == 0;
}

static void drop_cross_origin_headers(esp_http_client_handle_t client)
{
    for (size_t i = 0; i < sizeof(s_cross_origin_headers) / sizeof(s_cross_origin_headers[0]); i++) {
        esp_http_client_delete_header(client, s_cross_origin_headers[i]);
    }
}

static bool set_extra_headers(esp_http_client_handle_t client, const char *headers, size_t headers_len)
{
    bool has_content_type = false;
    if (headers == NULL || headers_len == 0) return false;

    char *copy = malloc(headers_len + 1);
    if (copy == NULL) {
        ESP_LOGW(TAG, "failed to allocate HTTP header block");
        return false;
    }
    memcpy(copy, headers, headers_len);
    copy[headers_len] = '\0';

    char *line = copy;
    for (char *p = copy; ; p++) {
        if (*p != '\n' && *p != '\0') continue;
        bool done = (*p == '\0');
        *p = '\0';

        char *colon = strchr(line, ':');
        if (colon != NULL) {
            *colon = '\0';
            char *name = trim_ascii(line);
            char *value = trim_ascii(colon + 1);
            if (name[0] != '\0') {
                esp_http_client_set_header(client, name, value);
                if (strcasecmp(name, "Content-Type") == 0) has_content_type = true;
            }
        }

        if (done) break;
        line = p + 1;
    }

    free(copy);
    return has_content_type;
}

/* Streams the rest of an HTTP body to a temp file after PSRAM buffering
 * gave out. Takes ownership of `chunks` unconditionally: the already
 * buffered bytes are written out first and their PSRAM freed as they go.
 * On success *out_path is a malloc'd file path (caller frees with
 * fos_nim_http_free) holding the ENTIRE body and *out_total its size. On
 * failure the partial file is unlinked. */
static fos_nim_body_status_t http_spill_remaining(
    esp_http_client_handle_t client, const char *log_url,
    fos_nim_http_chunk *chunks, size_t chunk_count,
    size_t buffered, size_t limit,
    char **out_path, size_t *out_total, size_t *out_limit)
{
    *out_path = NULL;
    *out_total = 0;

    /* The storage cap (free /state space on SPIFFS, none on an SD card) can
     * be far below the frame's max_http_response_bytes. Report the cap that
     * actually cut the body, or the "response exceeded 6291456 bytes" error
     * blames a 6 MB limit for a 2 MB image that hit a 400 KB /state cap. */
    size_t spill_limit = limit;
    if (s_http_spill_max_bytes > 0 && s_http_spill_max_bytes < spill_limit) {
        spill_limit = s_http_spill_max_bytes;
    }
    *out_limit = spill_limit;
    if (buffered > spill_limit) {
        fos_nim_http_free_chunks(chunks, chunk_count);
        return FOS_NIM_BODY_TOO_BIG;
    }

    char path[192];
    snprintf(path, sizeof(path), "%s/http-spill-%lu.tmp",
             s_http_spill_dir, (unsigned long)(s_http_spill_seq++));

    FILE *f = fopen(path, "wb");
    if (f == NULL) {
        ESP_LOGW(TAG, "%s: cannot open spill file %s (errno=%d)", log_url, path, errno);
        fos_nim_http_free_chunks(chunks, chunk_count);
        return FOS_NIM_BODY_SPILL_FAILED;
    }
    /* WARN: spilling is a memory-pressure event (or the spill_force debug
     * knob) and the only runtime evidence the spill path ran — the 32MB
     * profile compiles ESP_LOGI out (CONFIG_LOG_DEFAULT_LEVEL=WARN). */
    ESP_LOGW(TAG, "%s: PSRAM exhausted after %u buffered bytes; spilling body to %s",
             log_url, (unsigned)buffered, path);

    bool ok = true;
    for (size_t i = 0; i < chunk_count; i++) {
        if (ok && chunks[i].len > 0 &&
            fwrite(chunks[i].data, 1, chunks[i].len, f) != chunks[i].len) {
            ok = false;
        }
        free(chunks[i].data);
        chunks[i].data = NULL;
    }
    free(chunks);

    fos_nim_body_status_t status = ok ? FOS_NIM_BODY_OK : FOS_NIM_BODY_SPILL_FAILED;
    uint8_t *io = NULL;
    if (ok) {
        /* Internal RAM first: the whole point is that PSRAM is exhausted. */
        io = heap_caps_malloc(FOS_NIM_HTTP_SPILL_IO_BYTES,
                              MALLOC_CAP_INTERNAL | MALLOC_CAP_8BIT);
        if (io == NULL) io = malloc(FOS_NIM_HTTP_SPILL_IO_BYTES);
        if (io == NULL) {
            ok = false;
            status = FOS_NIM_BODY_SPILL_FAILED;
        }
    }

    size_t total = buffered;
    fos_http_forget_tls_error(client);
    while (ok) {
        int r = fos_http_read(client, (char *)io, FOS_NIM_HTTP_SPILL_IO_BYTES);
        if (r < 0) {
            status = FOS_NIM_BODY_READ_FAILED;
            break;
        }
        if (r == 0) break;
        if (total + (size_t)r > spill_limit) {
            status = FOS_NIM_BODY_TOO_BIG;
            break;
        }
        if (fwrite(io, 1, (size_t)r, f) != (size_t)r) {
            ESP_LOGW(TAG, "%s: spill write failed at %u bytes (errno=%d)",
                     log_url, (unsigned)total, errno);
            status = FOS_NIM_BODY_SPILL_FAILED;
            break;
        }
        total += (size_t)r;
    }
    free(io);
    fclose(f);
    if (status != FOS_NIM_BODY_OK) {
        unlink(path);
        return status;
    }

    char *dup = strdup(path);
    if (dup == NULL) {
        unlink(path);
        return FOS_NIM_BODY_SPILL_FAILED;
    }
    *out_path = dup;
    *out_total = total;
    ESP_LOGW(TAG, "%s: spilled %u-byte body to %s", log_url, (unsigned)total, path);
    return FOS_NIM_BODY_OK;
}

/* A failed connect, in words a scene can show: esp_err_to_name() has no
 * rows for the HTTP client's codes and printed "UNKNOWN ERROR". */
static bool http_wifi_has_ip(void)
{
    esp_netif_t *netif = esp_netif_get_handle_from_ifkey("WIFI_STA_DEF");
    if (netif == NULL) return true; /* no station interface: do not guess */
    esp_netif_ip_info_t ip;
    return esp_netif_is_netif_up(netif) && esp_netif_get_ip_info(netif, &ip) == ESP_OK &&
           ip.ip.addr != 0;
}

static void http_url_host(const char *url, char *host, size_t host_len)
{
    int port = 0;
    if (url == NULL || !fos_netguard_parse_url(url, host, host_len, &port)) {
        strlcpy(host, "the server", host_len);
    }
}

static void http_connect_reason(const char *url, esp_err_t err, char *buf, size_t len)
{
    char host[FOS_NETGUARD_HOST_LEN];
    http_url_host(url, host, sizeof(host));
    if (!http_wifi_has_ip()) {
        snprintf(buf, len, "No Wi-Fi connection, could not reach %s", host);
    } else if (err == ESP_ERR_HTTP_EAGAIN || err == ESP_ERR_TIMEOUT) {
        snprintf(buf, len, "%s did not answer in time", host);
    } else if (err == ESP_ERR_MBEDTLS_SSL_HANDSHAKE_FAILED) {
        snprintf(buf, len, "This frame does not trust the certificate of %s", host);
    } else {
        snprintf(buf, len, "Could not connect to %s", host);
    }
}

/* A request that finds the station without an address waits for it to come
 * back: the Wi-Fi driver reconnects on its own after a drop, usually within
 * seconds, and going out at once turned every short drop into an error frame
 * that stayed up until the next render (frame 70, a reTerminal E1004: its
 * gallery download died mid-body and the fallback request left before the
 * station was back, 2026-10-17..21). The wait is bounded by the request's own
 * timeout, which the Nim side caps to what is left of the render deadline. A
 * wait that ran out is not repeated while the station stays away, or every
 * request of a scene would spend the same 20 s. The metrics line says how
 * long the link was down (fos_wifi.c). */
#define HTTP_WIFI_WAIT_MS (20 * 1000)
#define HTTP_WIFI_POLL_MS 250
static bool s_http_wifi_gave_up = false;

static void http_wait_for_wifi(int timeout_ms)
{
    if (http_wifi_has_ip()) {
        s_http_wifi_gave_up = false;
        return;
    }
    if (s_http_wifi_gave_up) return;
    int wait_ms = timeout_ms > 0 && timeout_ms < HTTP_WIFI_WAIT_MS ? timeout_ms : HTTP_WIFI_WAIT_MS;
    for (int waited_ms = 0; waited_ms < wait_ms; waited_ms += HTTP_WIFI_POLL_MS) {
        vTaskDelay(pdMS_TO_TICKS(HTTP_WIFI_POLL_MS));
        if (http_wifi_has_ip()) return;
    }
    s_http_wifi_gave_up = true;
}

/* ------------------------------------------------------------------------
 * TLS sessions resumed (fos_tls_sessions.h). A scene's HTTPS request to a
 * host it asked a moment ago offers the session that connection ended with,
 * and a server that still knows it skips its certificates and the key
 * exchange: on an ESP32-S3 the two to three seconds of a chain signed with
 * P-384, which it verifies in software, become a few hundred milliseconds
 * (embedded/esp32/README.md, "A scene's HTTPS request resumes the TLS session
 * of its host's last one").
 *
 * esp_http_client keeps a session only inside one client, and the glue makes
 * a client a request. So the session is taken where mbedTLS hands it over:
 * mbedtls_ssl_handshake goes through __wrap_mbedtls_ssl_handshake (the
 * component's CMakeLists.txt), which is the real one for every connection
 * but one a task marked with tls_resume_begin(): there the host's kept
 * session is offered before the handshake starts, and the session it ends
 * with is taken. mbedTLS asks for a ticket by default (its client config),
 * so nothing in sdkconfig changes. No connection stays open: what is kept is
 * the session alone (its ticket, its master secret: a few hundred bytes to
 * 2 KB a host), in PSRAM.
 *
 * A session is offered to the host and port it came from and no other, hop
 * by hop of a redirect; every check before the connect (the private-network
 * policy, the pin) is as it was. A server that refuses it answers with a
 * full handshake in the same connection. */
#define TLS_RESUME_TASKS 3 /* the render task, the request task, one more */

typedef struct {
    TaskHandle_t task;          /* whose connect this is; NULL: free */
    mbedtls_ssl_session *offer; /* the host's kept session, offered once */
    mbedtls_ssl_session *got;   /* the session its handshake ended with */
    bool offered;
    bool taken;                 /* the server resumed the one offered */
    bool resumes;               /* the host took one it was offered before */
    bool tls13;                 /* this connect offers TLS 1.3 */
    bool refused;               /* the server would not speak the 1.2 offered */
    char key[FOS_TLS_SESSION_KEY_LEN];
} tls_resume_t;

typedef struct {
    fos_tls_sessions_t kept;
    fos_tls13_hosts_t tls13;
    tls_resume_t tasks[TLS_RESUME_TASKS];
} tls_resume_state_t;

/* In PSRAM, made at the first HTTPS request. */
static tls_resume_state_t *s_tls_resume = NULL;
static portMUX_TYPE s_tls_resume_mux = portMUX_INITIALIZER_UNLOCKED;

static void *tls_resume_alloc(size_t size)
{
    void *block = heap_caps_calloc(1, size, MALLOC_CAP_SPIRAM | MALLOC_CAP_8BIT);
    return block != NULL ? block : calloc(1, size);
}

static void tls_session_free(mbedtls_ssl_session *session)
{
    if (session == NULL) return;
    mbedtls_ssl_session_free(session);
    free(session);
}

/* The calling task's record, or NULL. The lock is held. */
static tls_resume_t *tls_resume_mine(void)
{
    TaskHandle_t self = xTaskGetCurrentTaskHandle();
    for (size_t i = 0; i < TLS_RESUME_TASKS; i++) {
        if (s_tls_resume->tasks[i].task == self) return &s_tls_resume->tasks[i];
    }
    return NULL;
}

/* Before a connect to `url`: an https one offers the session kept for its
 * host and port, and keeps the one it ends with (tls_resume_end). */
static void tls_resume_begin(const char *url)
{
    char host[FOS_NETGUARD_HOST_LEN];
    char key[FOS_TLS_SESSION_KEY_LEN];
    int port = 0;
    if (url == NULL || strncasecmp(url, "https://", 8) != 0) return;
    if (!fos_netguard_parse_url(url, host, sizeof(host), &port) ||
        !fos_tls_session_key(host, port, key, sizeof(key))) {
        return;
    }
    if (s_tls_resume == NULL) {
        tls_resume_state_t *state = tls_resume_alloc(sizeof(*state));
        if (state == NULL) return;
        taskENTER_CRITICAL(&s_tls_resume_mux);
        if (s_tls_resume == NULL) {
            s_tls_resume = state;
            state = NULL;
        }
        taskEXIT_CRITICAL(&s_tls_resume_mux);
        free(state);
    }
    int64_t now_ms = esp_timer_get_time() / 1000;
    void *stale = NULL;
    taskENTER_CRITICAL(&s_tls_resume_mux);
    tls_resume_t *mine = tls_resume_mine();
    for (size_t i = 0; mine == NULL && i < TLS_RESUME_TASKS; i++) {
        if (s_tls_resume->tasks[i].task == NULL) mine = &s_tls_resume->tasks[i];
    }
    if (mine != NULL && mine->task == NULL) {
        mine->task = xTaskGetCurrentTaskHandle();
        mine->offer = fos_tls_sessions_take(&s_tls_resume->kept, key, now_ms, &stale, &mine->resumes);
        mine->got = NULL;
        mine->offered = false;
        mine->taken = false;
        mine->refused = false;
        mine->tls13 = fos_tls13_hosts_has(&s_tls_resume->tls13, key);
        strcpy(mine->key, key);
    }
    taskEXIT_CRITICAL(&s_tls_resume_mux);
    tls_session_free(stale);
}

/* After the connect: the session it ended with is kept for the host's next
 * one, in place of the one offered. A connect that failed keeps neither, and
 * neither does one whose server did not take the session offered and never
 * took one before: a host that does not resume would hold a slot for nothing.
 * (Its next connect offers none and is kept again, so it is asked every other
 * time.) A host that has resumed keeps the session of a refusal: Cloudflare's
 * edge takes about half the tickets offered to maps.frameos.net, and a
 * session dropped there made the next connect a full handshake for certain,
 * 1.1 to 1.4 s of a reTerminal E1003 (a P-384 root) two requests in three. */
static void tls_resume_end(bool connected)
{
    if (s_tls_resume == NULL) return;
    mbedtls_ssl_session *offer = NULL;
    mbedtls_ssl_session *spare = NULL;
    int64_t now_ms = esp_timer_get_time() / 1000;
    taskENTER_CRITICAL(&s_tls_resume_mux);
    tls_resume_t *mine = tls_resume_mine();
    if (mine != NULL) {
        offer = mine->offer;
        spare = mine->got;
        bool resumes = mine->taken || mine->resumes;
        if (connected && mine->tls13) fos_tls13_hosts_add(&s_tls_resume->tls13, mine->key);
        if (connected && spare != NULL && (offer == NULL || resumes)) {
            spare = fos_tls_sessions_put(&s_tls_resume->kept, mine->key, spare, now_ms, resumes);
        }
        memset(mine, 0, sizeof(*mine));
    }
    taskEXIT_CRITICAL(&s_tls_resume_mux);
    tls_session_free(offer);
    tls_session_free(spare);
}

/* ------------------------------------------------------------------------
 * A host that wants TLS 1.3. Nearly every server still speaks 1.2, and 1.2 is
 * what the firmware offers: its sessions resume (above), and a connection
 * costs what it always did. A server that speaks 1.3 alone (Garmin's Personal
 * API, 2026-12-15: the first one a sample asks) refuses that hello with a
 * "protocol version" alert, and the same connect goes out again at once
 * offering 1.3 (http_open_with_retry). The host is remembered, so its next
 * request is not refused first.
 *
 * Which versions a connection offers is decided where mbedTLS fills in its
 * configuration: __wrap_mbedtls_ssl_config_defaults holds every one of the
 * firmware (the cloud link, OTA, the frame's own HTTPS server) to 1.2, but the
 * connect of a task marked for 1.3. No server of the firmware's ever speaks
 * 1.3, so mbedTLS's half for one is kept out of the image
 * (__wrap_mbedtls_ssl_tls13_handshake_server_step). A 1.3 session is not
 * resumed: its ticket comes after the handshake, and the image has no
 * pre-shared key modes.
 *
 * mbedTLS's keys of TLS 1.3 live in PSA, one store for the whole image that
 * is no thread's (MBEDTLS_THREADING_C is off), while the render task and the
 * request task may both be connecting: s_tls13_lock lets one 1.3 handshake
 * run at a time. The records after it use no PSA.
 *
 * And a 1.3 connection has one receive buffer of a whole record (16 KB, in
 * PSRAM) from the server's hello to its last, not ESP-IDF's dynamic ones
 * (CONFIG_MBEDTLS_DYNAMIC_BUFFER). Those are as big as the record that comes
 * next, and mbedTLS 1.3 may read two into one: a server sends a "change
 * cipher spec" of one byte after its hello, which is skipped, and the record
 * after it, its certificates, went over the end of the block made for that
 * byte. Every connect to Garmin corrupted the heap (a reTerminal E1002,
 * 2026-12-15).
 *
 * A session ticket comes after the handshake, and mbedTLS reads it with a
 * step of it: mbedtls_ssl_read meets one, sets a state of its own and calls
 * mbedtls_ssl_handshake, the wrap below, again. Its loop ends where mbedTLS's
 * does, at the state HANDSHAKE_OVER itself: the ticket's comes after that one
 * in the enum, so mbedtls_ssl_is_handshake_over() calls it over, and a loop on
 * that read no ticket and never came back (api.github.com, the same day).
 *
 * The ESP32-S3 is on ESP-IDF 5.5 with mbedTLS 3.6, the ESP32-S31 on 6.1 with
 * mbedTLS 4. What 5.5 needs alone is under TLS13_IDF5:
 * - The lock. On 6.1 mbedTLS has its own (MBEDTLS_THREADING_C).
 * - No ticket at all: ESP-TLS asks mbedTLS to signal each one, and reads on
 *   while one is pending (esp_mbedtls_read) without end, so a ticket mbedTLS
 *   refuses would hold the task for good. Nothing here wants one, and its
 *   asking does nothing. mbedTLS 4 always signals; ESP-TLS 6.1 gives up after
 *   ten reads, two a ticket.
 * - The server half left out by a wrap, which on 6.1 is ESP-IDF's own. */
#if CONFIG_MBEDTLS_SSL_PROTO_TLS1_3
#define TLS13_IDF5 (ESP_IDF_VERSION_MAJOR < 6)
#if TLS13_IDF5
static _lock_t s_tls13_lock;
#define tls13_lock() _lock_acquire_recursive(&s_tls13_lock)
#define tls13_unlock() _lock_release_recursive(&s_tls13_lock)

psa_status_t __real_psa_crypto_init(void);

/* ESP-TLS calls it at every connect, from any task, and mbedTLS again inside a
 * 1.3 handshake: the lock is recursive. */
psa_status_t __wrap_psa_crypto_init(void)
{
    tls13_lock();
    psa_status_t status = __real_psa_crypto_init();
    tls13_unlock();
    return status;
}

void __wrap_mbedtls_ssl_conf_tls13_enable_signal_new_session_tickets(mbedtls_ssl_config *conf, int signal)
{
    (void)conf;
    (void)signal;
}

int __wrap_mbedtls_ssl_tls13_handshake_server_step(mbedtls_ssl_context *ssl)
{
    (void)ssl;
    return MBEDTLS_ERR_SSL_BAD_CONFIG;
}
#else
#if !CONFIG_MBEDTLS_THREADING_C
#error "TLS 1.3 needs mbedTLS's own locks on ESP-IDF 6 (CONFIG_MBEDTLS_THREADING_C)"
#endif
#define tls13_lock() ((void)0)
#define tls13_unlock() ((void)0)
#endif

int __real_mbedtls_ssl_config_defaults(mbedtls_ssl_config *conf, int endpoint, int transport, int preset);

int __wrap_mbedtls_ssl_config_defaults(mbedtls_ssl_config *conf, int endpoint, int transport, int preset)
{
    int ret = __real_mbedtls_ssl_config_defaults(conf, endpoint, transport, preset);
    bool tls13 = false;
    if (s_tls_resume != NULL && endpoint == MBEDTLS_SSL_IS_CLIENT) {
        taskENTER_CRITICAL(&s_tls_resume_mux);
        tls_resume_t *mine = tls_resume_mine();
        tls13 = mine != NULL && mine->tls13;
        taskEXIT_CRITICAL(&s_tls_resume_mux);
    }
    if (!tls13) mbedtls_ssl_conf_max_tls_version(conf, MBEDTLS_SSL_VERSION_TLS1_2);
    return ret;
}

/* After a handshake that failed: did the server answer the hello with
 * "protocol version"? The alert is still in the receive buffer (the dynamic
 * one goes after a step that succeeded). */
static bool tls_refused_version(mbedtls_ssl_context *ssl, int ret)
{
    return ret == MBEDTLS_ERR_SSL_FATAL_ALERT_MESSAGE &&
           ssl->MBEDTLS_PRIVATE(state) == MBEDTLS_SSL_SERVER_HELLO &&
           ssl->MBEDTLS_PRIVATE(in_buf) != NULL &&
           ssl->MBEDTLS_PRIVATE(in_msg)[1] == MBEDTLS_SSL_ALERT_MSG_PROTOCOL_VERSION;
}

/* The calling task's connect failed: whether it is worth making again with
 * TLS 1.3, which it then offers. Once a connect. */
static bool tls_try_13(void)
{
    if (s_tls_resume == NULL) return false;
    taskENTER_CRITICAL(&s_tls_resume_mux);
    tls_resume_t *mine = tls_resume_mine();
    bool again = mine != NULL && mine->refused && !mine->tls13;
    if (again) mine->tls13 = true;
    taskEXIT_CRITICAL(&s_tls_resume_mux);
    return again;
}
#else
#define tls_refused_version(ssl, ret) false
#define tls_try_13() false
#endif

int __real_mbedtls_ssl_handshake(mbedtls_ssl_context *ssl);

/* A handshake, whole: the real call, or the steps of one that offers 1.3. */
static int tls_handshake(mbedtls_ssl_context *ssl)
{
#if CONFIG_MBEDTLS_SSL_PROTO_TLS1_3
    /* The version a connection may end up with, until the server chose. */
    if (mbedtls_ssl_get_version_number(ssl) == MBEDTLS_SSL_VERSION_TLS1_3) {
        int ret = 0;
        tls13_lock();
        /* A step at a time, to the state mbedtls_ssl_handshake stops at (not
         * mbedtls_ssl_is_handshake_over: the tickets, above). */
        while (ret == 0 && ssl->MBEDTLS_PRIVATE(state) != MBEDTLS_SSL_HANDSHAKE_OVER) {
#if CONFIG_MBEDTLS_DYNAMIC_BUFFER
            int before = ssl->MBEDTLS_PRIVATE(state);
#endif
            ret = mbedtls_ssl_handshake_step(ssl);
#if CONFIG_MBEDTLS_DYNAMIC_BUFFER
            /* The whole-record buffer, from the hello on: before it there is
             * none to replace, and behind it stands a whole record, read and
             * done with. A server that chose 1.2 keeps the dynamic ones: its
             * hello may share its record with what follows. */
            if (ret == 0 && before == MBEDTLS_SSL_SERVER_HELLO &&
                mbedtls_ssl_get_version_number(ssl) == MBEDTLS_SSL_VERSION_TLS1_3 &&
                esp_mbedtls_dynamic_set_rx_buf_static(ssl) != ESP_OK) {
                ret = MBEDTLS_ERR_SSL_ALLOC_FAILED;
            }
#endif
        }
        tls13_unlock();
        return ret;
    }
#endif
    return __real_mbedtls_ssl_handshake(ssl);
}

#if CONFIG_MBEDTLS_DYNAMIC_BUFFER
/* ESP-IDF's (mbedtls/port/dynamic/esp_mbedtls_dynamic_impl.c). */
int esp_mbedtls_free_rx_buffer(mbedtls_ssl_context *ssl);
#endif

/* The handshake of a connection that offered a session, a step at a time
 * (what mbedtls_ssl_handshake is). ESP-IDF's dynamic buffers
 * (CONFIG_MBEDTLS_DYNAMIC_BUFFER, esp_ssl_cli.c) give each message of the
 * server a receive buffer of its own size and free it after the step by "the
 * state before the one it is in now", which holds for a full handshake
 * alone. A server that takes the session skips states twice: from its hello
 * to the end of the handshake, and from its Finished back to the client's.
 * Neither buffer was freed, so the next message was read into a block of
 * the last one's size: the new ticket over the hello's, then the first of
 * the answer over the Finished's 60 bytes, and the heap asserted at its
 * next call (a reTerminal E1003, 2026-11-24). Both are freed here, as that
 * code frees them where no state is skipped. */
static int tls_handshake_resuming(mbedtls_ssl_context *ssl, bool *taken)
{
    int ret = 0;
    while (!mbedtls_ssl_is_handshake_over(ssl)) {
        int before = ssl->MBEDTLS_PRIVATE(state);
        ret = mbedtls_ssl_handshake_step(ssl);
        if (ret != 0) break;
        int state = ssl->MBEDTLS_PRIVATE(state);
        /* From its hello straight to the end: the server took the session. */
        bool resumed = before == MBEDTLS_SSL_SERVER_HELLO &&
            (state == MBEDTLS_SSL_SERVER_CHANGE_CIPHER_SPEC || state == MBEDTLS_SSL_NEW_SESSION_TICKET);
        if (resumed) *taken = true;
#if CONFIG_MBEDTLS_DYNAMIC_BUFFER
        bool skipped = (resumed && !ssl->MBEDTLS_PRIVATE(keep_current_message)) ||
            (before == MBEDTLS_SSL_SERVER_FINISHED && state == MBEDTLS_SSL_CLIENT_CHANGE_CIPHER_SPEC);
        if (skipped) {
            ret = esp_mbedtls_free_rx_buffer(ssl);
            if (ret != 0) break;
        }
#endif
    }
    return ret;
}

/* Every TLS handshake of the firmware comes through here (the linker's
 * --wrap). All but a scene request's are the real call and nothing else (one
 * of TLS 1.3 under its lock). */
int __wrap_mbedtls_ssl_handshake(mbedtls_ssl_context *ssl)
{
    tls_resume_t *mine = NULL;
    if (s_tls_resume != NULL) {
        taskENTER_CRITICAL(&s_tls_resume_mux);
        mine = tls_resume_mine();
        taskEXIT_CRITICAL(&s_tls_resume_mux);
    }
    if (mine == NULL) return tls_handshake(ssl);
    /* Its own task alone writes a record between begin and end. Offered
     * once: a connect tried again (http_open_with_retry) after a handshake
     * that failed with it starts from nothing. */
    if (mine->offer != NULL && !mine->offered) {
        mine->offered = true;
        (void)mbedtls_ssl_set_session(ssl, mine->offer);
    }
    int ret = mine->offer != NULL && !mine->tls13 ? tls_handshake_resuming(ssl, &mine->taken) : tls_handshake(ssl);
    if (tls_refused_version(ssl, ret)) mine->refused = true;
    if (ret == 0 && mine->got == NULL && mbedtls_ssl_get_version_number(ssl) == MBEDTLS_SSL_VERSION_TLS1_2) {
        mbedtls_ssl_session *session = tls_resume_alloc(sizeof(*session));
        if (session != NULL) {
            mbedtls_ssl_session_init(session);
            if (mbedtls_ssl_get_session(ssl, session) == 0) {
                mine->got = session;
#if CONFIG_MBEDTLS_SSL_KEEP_PEER_CERTIFICATE
                /* Its copy of the server's certificate is nothing a resumed
                 * handshake reads. */
                mbedtls_x509_crt_free(session->MBEDTLS_PRIVATE(peer_cert));
                free(session->MBEDTLS_PRIVATE(peer_cert));
                session->MBEDTLS_PRIVATE(peer_cert) = NULL;
#endif
            } else {
                tls_session_free(session);
            }
        }
    }
    return ret;
}

/* The first connect after a deep-sleep wake is sometimes refused at once
 * while the next one, a second later, goes through (fos_backend_http.c does
 * the same for the firmware's own requests). Only an instant refusal is
 * retried: a connect that timed out has already spent its time. */
#define HTTP_FAST_CONNECT_FAIL_US (2 * 1000 * 1000)
#define HTTP_CONNECT_RETRY_DELAY_MS 1000
static uint32_t s_http_connect_retries = 0;

uint32_t fos_nim_http_connect_retries(void)
{
    return s_http_connect_retries;
}

/* Whether the connect failed on the server's certificate: from a CA that is
 * not in the bundle (mbedTLS makes a fatal error of the bundle's refusal), or
 * run out. A second later it is the same certificate. */
static bool http_certificate_refused(esp_http_client_handle_t client)
{
    int code = 0; /* mbedTLS's, positive */
    (void)esp_http_client_get_and_clear_last_tls_error(client, &code, NULL);
    return code == -MBEDTLS_ERR_X509_FATAL_ERROR || code == -MBEDTLS_ERR_X509_CERT_VERIFY_FAILED;
}

static esp_err_t http_open_with_retry(esp_http_client_handle_t client, size_t body_len,
                                      const char *log_url)
{
    int64_t started_us = esp_timer_get_time();
    esp_err_t err = esp_http_client_open(client, body_len);
    if (err == ESP_ERR_HTTP_CONNECT && tls_try_13()) {
        ESP_LOGI(TAG, "%s: no TLS 1.2 there, offering 1.3", log_url);
        esp_http_client_close(client);
        started_us = esp_timer_get_time();
        err = esp_http_client_open(client, body_len);
    }
    if (err == ESP_ERR_HTTP_CONNECT && http_certificate_refused(client)) {
        return ESP_ERR_MBEDTLS_SSL_HANDSHAKE_FAILED;
    }
    if (err == ESP_ERR_HTTP_CONNECT &&
        esp_timer_get_time() - started_us < HTTP_FAST_CONNECT_FAIL_US) {
        s_http_connect_retries++;
        ESP_LOGW(TAG, "%s: connect refused, retrying once", log_url);
        esp_http_client_close(client);
        vTaskDelay(pdMS_TO_TICKS(HTTP_CONNECT_RETRY_DELAY_MS));
        err = esp_http_client_open(client, body_len);
    }
    return err;
}

/* Everything up to a readable response body, shared by the buffering fetch
 * (fos_nim_http_request_chunked_spill) and the streaming one
 * (fos_nim_http_stream_open): the private-network policy check, client
 * setup, connect, request body, and the manual redirect walk that re-checks
 * the policy on every hop. Returns the open client with the final status in
 * *out_status and the body length in *out_content_length (-1 when unknown).
 * On failure returns NULL with a short diagnostic in err_buf; the client is
 * already cleaned up. The log lines name the request by `log_url`, the
 * caller's fos_netguard_url_origin() of it: a scene URL can carry a share
 * token or an API key past the host, and neither the diagnostic nor the
 * console gets more than scheme://host[:port]. */
#define HTTP_OPEN_FAIL(...) \
    do { \
        if (err_buf != NULL && err_buf_len > 0) snprintf(err_buf, err_buf_len, __VA_ARGS__); \
        return NULL; \
    } while (0)

/* The response's headers as "name: value\n" lines into the caller's
 * FOS_NIM_HTTP_HEADERS_BYTES buffer (user_data), for frameos.httpRequest:
 * esp_http_client hands them over only here. A line that does not fit is
 * dropped whole. */
static esp_err_t http_header_event(esp_http_client_event_t *evt)
{
    http_head_t *head = evt->user_data;
    if (evt->event_id == HTTP_EVENT_ON_HEADER) {
        if (strcasecmp(evt->header_key, "Content-Encoding") == 0) {
            const char *v = evt->header_value;
            head->encoding = strcasecmp(v, "gzip") == 0 || strcasecmp(v, "x-gzip") == 0 ? HEAD_GZIP
                : strcasecmp(v, "deflate") == 0 ? HEAD_ZLIB
                : strcasecmp(v, "identity") == 0 || v[0] == '\0' ? HEAD_PLAIN : HEAD_OTHER;
        }
        if (head->location != NULL && strcasecmp(evt->header_key, "Location") == 0) {
            strlcpy(head->location, evt->header_value, head->url_cap);
        }
        char *out = head->out;
        if (out == NULL) return ESP_OK;
        if (head->line_max > 0 && strlen(evt->header_key) + strlen(evt->header_value) > head->line_max) return ESP_OK;
        size_t used = strlen(out);
        int n = snprintf(out + used, head->cap - used, "%s: %s\n",
                         evt->header_key, evt->header_value);
        if (n < 0 || used + (size_t)n >= head->cap) out[used] = '\0';
    }
    return ESP_OK;
}

static esp_http_client_handle_t http_open_request(
    const char *method, const char *url, const char *log_url,
    const void *body, size_t body_len,
    const char *headers, size_t headers_len,
    int timeout_ms, int *out_status, int64_t *out_content_length,
    char *err_buf, size_t err_buf_len, http_head_t *head)
{
    *out_status = 0;
    *out_content_length = -1;
    if (err_buf != NULL && err_buf_len > 0) err_buf[0] = '\0';
    /* Before the policy check: its DNS lookup needs the station too. */
    http_wait_for_wifi(timeout_ms);
    /* Private-network policy (fos_netguard.h). This is the one funnel every
     * scene HTTP request goes through, and on a cloud-managed frame a scene is
     * something a provider installed — so it does not get to reach the owner's
     * router. Checked before the client even exists; the redirect loop below
     * re-checks every hop, because a 302 to 192.168.1.1 is the same request.
     * Each connect is pinned to the address its check resolved
     * (fos_netguard_pin_t): ESP-IDF resolves the host again when it connects,
     * and a rebinding name answers that second query with a private one. */
    char netguard_reason[96];
    fos_netguard_pin_t pin;
    switch (fos_netguard_check_url_pinned(url, netguard_reason, sizeof(netguard_reason), &pin)) {
    case FOS_NETGUARD_ALLOWED:
        break;
    case FOS_NETGUARD_UNRESOLVED:
        /* A DNS failure, after the guard's own retries. Worded like the Pi's
         * client ("Could not resolve host"): it is not the policy speaking,
         * and a scene that shows the text must not tell the owner their
         * gallery was blocked. */
        ESP_LOGW(TAG, "%s %s: %s", method ? method : "GET", log_url, netguard_reason);
        HTTP_OPEN_FAIL("%s", netguard_reason);
    case FOS_NETGUARD_BLOCKED:
    default:
        ESP_LOGW(TAG, "%s %s: blocked by the local-network policy: %s",
                 method ? method : "GET", log_url, netguard_reason);
        HTTP_OPEN_FAIL(FOS_NETGUARD_BLOCK_FMT, "", netguard_reason);
    }

    esp_http_client_method_t http_method = HTTP_METHOD_GET;
    if (method != NULL) {
        if (strcmp(method, "POST") == 0) http_method = HTTP_METHOD_POST;
        else if (strcmp(method, "PUT") == 0) http_method = HTTP_METHOD_PUT;
        else if (strcmp(method, "PATCH") == 0) http_method = HTTP_METHOD_PATCH;
        else if (strcmp(method, "DELETE") == 0) http_method = HTTP_METHOD_DELETE;
        else if (strcmp(method, "HEAD") == 0) http_method = HTTP_METHOD_HEAD;
    }

    esp_http_client_config_t config = {
        .url = url,
        .method = http_method,
        .timeout_ms = timeout_ms > 0 ? timeout_ms : 30000,
        .crt_bundle_attach = esp_crt_bundle_attach,
        .buffer_size = 1024,
        .buffer_size_tx = 4096,
        .max_redirection_count = 5,
        .event_handler = head != NULL ? http_header_event : NULL,
        .user_data = head,
    };
    esp_http_client_handle_t client = esp_http_client_init(&config);
    if (client == NULL) {
        HTTP_OPEN_FAIL("http client init failed");
    }
    esp_http_client_set_header(client, "Accept-Encoding", "identity");
    esp_http_client_set_header(client, "User-Agent", "FrameOS-ESP32/1");
    bool has_content_type = set_extra_headers(client, headers, headers_len);
    /* No implicit Authorization header here: scene HTTP is scene HTTP. The
     * only backend-authed calls the device makes are the firmware's own
     * (log upload below, fos_settings.c's settings poll), which set the
     * header themselves. */

    if (body != NULL && body_len > 0 && !has_content_type) {
        esp_http_client_set_header(client, "Content-Type", "application/json");
    }

    if (!fos_netguard_pin_for_task(&pin)) {
        esp_http_client_cleanup(client);
        HTTP_OPEN_FAIL("too many requests in flight");
    }
    /* A retry stays inside the pin: both attempts dial the checked address. */
    tls_resume_begin(url);
    esp_err_t err = http_open_with_retry(client, body_len, log_url);
    tls_resume_end(err == ESP_OK);
    fos_netguard_unpin_for_task();
    if (err != ESP_OK) {
        ESP_LOGW(TAG, "%s %s: connect failed: 0x%x", method ? method : "GET", log_url,
                 (unsigned)err);
        esp_http_client_cleanup(client);
        if (err_buf != NULL && err_buf_len > 0) http_connect_reason(url, err, err_buf, err_buf_len);
        return NULL;
    }
    if (body != NULL && body_len > 0) {
        if (esp_http_client_write(client, body, body_len) < 0) {
            ESP_LOGW(TAG, "%s %s: body write failed", method, log_url);
            esp_http_client_cleanup(client);
            HTTP_OPEN_FAIL("request body write failed");
        }
    }

    int64_t content_length = esp_http_client_fetch_headers(client);
    *out_status = esp_http_client_get_status_code(client);

    /* Follow redirects manually: this open/read flow bypasses
     * esp_http_client_perform(), the only place ESP-IDF honors
     * max_redirection_count. Shared-album short links (photos.app.goo.gl)
     * and http->https upgrades would otherwise surface as 30x errors. */
    int redirects = 0;
    while (redirects < 5 &&
           (*out_status == 301 || *out_status == 302 || *out_status == 303 ||
            *out_status == 307 || *out_status == 308)) {
        char drain[512];
        fos_http_forget_tls_error(client);
        while (fos_http_read(client, drain, sizeof(drain)) > 0) {}
        if (esp_http_client_set_redirection(client) != ESP_OK) break;
        /* The Location header is attacker-controlled even when the first hop
         * was not: an open redirect on a public host, or a provider-installed
         * scene pointing at one, would otherwise walk straight into the LAN.
         * esp_http_client_get_url() renders the URL set_redirection() just
         * installed as "scheme://host:port/path" — always with an explicit
         * port, and with an IPv6 host left unbracketed, which the guard reads
         * as unparseable and therefore refuses. Fine: an IPv6-literal redirect
         * target is not a thing scenes do, and the failure is closed.
         * A truncated render is refused for the same reason. */
        char redirect_url[256];
        bool redirect_url_ok =
            esp_http_client_get_url(client, redirect_url, sizeof(redirect_url)) == ESP_OK &&
            strlen(redirect_url) < sizeof(redirect_url) - 1;
        /* Credentials stay with the origin they were meant for: the scene's
         * Authorization / X-Api-Key follow the redirect only while it stays on
         * the same scheme, host and port (the Pi's client does the same;
         * ESP-IDF's own perform() loop would have kept every header). */
        if (!redirect_url_ok || !http_same_origin(url, redirect_url)) {
            drop_cross_origin_headers(client);
        }
        if (head != NULL && head->url != NULL) {
            /* Where the answer comes from now: esp_http_client_get_url() has no
             * query, so the Location's own goes after it, and names the port
             * always, so a default one comes off ("https://host:443/path"). */
            const char *query = strchr(head->location, '?');
            size_t query_len = query != NULL ? strcspn(query, "#") : 0;
            const char *path = redirect_url_ok ? strchr(redirect_url + 8, '/') : NULL;
            head->url[0] = '\0';
            if (path != NULL && strlen(redirect_url) + query_len < head->url_cap) {
                const char *port = redirect_url[4] == 's' ? ":443" : ":80";
                size_t host_len = (size_t)(path - redirect_url);
                size_t port_len = strlen(port);
                if (strncmp(path - port_len, port, port_len) == 0) host_len -= port_len;
                snprintf(head->url, head->url_cap, "%.*s%s%.*s", (int)host_len, redirect_url, path,
                         (int)query_len, query != NULL ? query : "");
            }
        }
        memset(&pin, 0, sizeof(pin));
        if (fos_netguard_policy_active()) {
            fos_netguard_verdict_t verdict = FOS_NETGUARD_BLOCKED;
            netguard_reason[0] = '\0';
            if (!redirect_url_ok) {
                strlcpy(netguard_reason, "redirect target unreadable", sizeof(netguard_reason));
            } else {
                verdict = fos_netguard_check_url_pinned(redirect_url, netguard_reason,
                                                        sizeof(netguard_reason), &pin);
            }
            if (verdict == FOS_NETGUARD_UNRESOLVED) {
                ESP_LOGW(TAG, "%s %s: redirect: %s", method ? method : "GET", log_url, netguard_reason);
                esp_http_client_close(client);
                esp_http_client_cleanup(client);
                HTTP_OPEN_FAIL("redirect: %s", netguard_reason);
            }
            if (verdict != FOS_NETGUARD_ALLOWED) {
                ESP_LOGW(TAG, "%s %s: redirect blocked by the local-network policy: %s",
                         method ? method : "GET", log_url, netguard_reason);
                esp_http_client_close(client);
                esp_http_client_cleanup(client);
                HTTP_OPEN_FAIL(FOS_NETGUARD_BLOCK_FMT, "redirect: ", netguard_reason);
            }
        }
        if (!fos_netguard_pin_for_task(&pin)) {
            esp_http_client_close(client);
            esp_http_client_cleanup(client);
            HTTP_OPEN_FAIL("too many requests in flight");
        }
        /* The hop's own host: never the session of the host that sent it on. */
        tls_resume_begin(redirect_url_ok ? redirect_url : NULL);
        err = http_open_with_retry(client, body_len, log_url);
        tls_resume_end(err == ESP_OK);
        fos_netguard_unpin_for_task();
        if (err != ESP_OK) {
            ESP_LOGW(TAG, "%s %s: redirect connect failed: 0x%x", method ? method : "GET", log_url,
                     (unsigned)err);
            esp_http_client_cleanup(client);
            if (err_buf != NULL && err_buf_len > 0) {
                http_connect_reason(redirect_url_ok ? redirect_url : url, err, err_buf, err_buf_len);
            }
            return NULL;
        }
        if (body != NULL && body_len > 0) {
            if (esp_http_client_write(client, body, body_len) < 0) {
                ESP_LOGW(TAG, "%s %s: redirect body write failed", method ? method : "GET", log_url);
                esp_http_client_cleanup(client);
                HTTP_OPEN_FAIL("request body write failed");
            }
        }
        if (head != NULL) { /* the final answer's alone */
            if (head->out != NULL) head->out[0] = '\0';
            head->encoding = HEAD_PLAIN;
        }
        content_length = esp_http_client_fetch_headers(client);
        *out_status = esp_http_client_get_status_code(client);
        redirects++;
    }
    if (*out_status <= 0) {
        /* Connected, but no status line came back before the timeout. */
        ESP_LOGW(TAG, "%s %s: no response", method ? method : "GET", log_url);
        esp_http_client_close(client);
        esp_http_client_cleanup(client);
        *out_status = 0;
        if (err_buf != NULL && err_buf_len > 0) {
            char host[FOS_NETGUARD_HOST_LEN];
            http_url_host(url, host, sizeof(host));
            snprintf(err_buf, err_buf_len, "%s did not answer in time", host);
        }
        return NULL;
    }
    *out_content_length = content_length;
    return client;
}
#undef HTTP_OPEN_FAIL

fos_nim_http_chunk *fos_nim_http_request_chunked_spill(
                              const char *method, const char *url,
                              const void *body, size_t body_len,
                              const char *headers, size_t headers_len,
                              int timeout_ms, size_t max_bytes,
                              int *out_status, size_t *out_count,
                              char **out_spill_path, size_t *out_spill_len,
                              char *out_headers)
{
    *out_status = 0;
    *out_count = 0;
    if (out_spill_path != NULL) *out_spill_path = NULL;
    if (out_spill_len != NULL) *out_spill_len = 0;
    const bool spill_allowed = out_spill_path != NULL && out_spill_len != NULL &&
                               s_http_spill_dir[0] != '\0';

    char open_err[224];
    /* The whole local network access sentence fits whatever the reason (96
     * bytes with its NUL), so the start the SPA matches and the end the owner
     * reads are never cut. The stream path's buffer is the same 224 bytes
     * (http_client.nim, openStreamHandle). */
    _Static_assert(sizeof(FOS_NETGUARD_BLOCK_FMT) - 4 + sizeof("redirect: ") - 1 + 95 < sizeof(open_err),
                   "open_err must hold the whole local network access message");
    char log_url[FOS_NETGUARD_LOG_URL_LEN];
    fos_netguard_url_origin(url, log_url, sizeof(log_url));
    int64_t content_length = -1;
    http_head_t head = {.out = out_headers, .cap = FOS_NIM_HTTP_HEADERS_BYTES};
    esp_http_client_handle_t client = http_open_request(
        method, url, log_url, body, body_len, headers, headers_len, timeout_ms,
        out_status, &content_length, open_err, sizeof(open_err), out_headers != NULL ? &head : NULL);
    if (client == NULL) {
        return chunked_error(out_status, out_count, "%s", open_err);
    }

    size_t limit = max_bytes ? max_bytes : 10u * 1024u * 1024u;
    if (content_length > 0 && (size_t)content_length > limit) {
        ESP_LOGW(TAG, "%s: response too large (%lld > %u)", log_url,
                 content_length, (unsigned)limit);
        esp_http_client_close(client);
        esp_http_client_cleanup(client);
        return chunked_error(out_status, out_count, "response too large: %lld > %u bytes",
                             content_length, (unsigned)limit);
    }

    /* Accumulate the body in fixed-size PSRAM chunks: no download needs one
     * contiguous allocation, no matter how fragmented PSRAM is. Only the
     * Nim-side max_bytes and a live free-PSRAM reserve bound the size. */
    fos_nim_http_chunk *chunks = NULL;
    size_t chunk_count = 0, chunk_capacity = 0;
    size_t total = 0;
    size_t cur_cap = 0, cur_len = 0;
    uint8_t *cur = NULL;
    fos_nim_body_status_t body_status = FOS_NIM_BODY_OK;
    /* Whichever bound stopped the body: max_bytes while buffering in PSRAM,
     * or the (possibly much smaller) storage cap once it spilled. */
    size_t effective_limit = limit;

    fos_http_forget_tls_error(client);
    while (true) {
        if (cur == NULL || cur_len == cur_cap) {
            if (cur != NULL) {
                chunks[chunk_count - 1].len = cur_len;
                cur = NULL;
            }
            if (total >= limit) {
                body_status = FOS_NIM_BODY_TOO_BIG;
                break;
            }
            /* The whole of a body whose length the server stated: the next
             * read would only say so, and it would get a chunk for it. */
            if (fos_http_body_whole(total, content_length)) break;
            if (chunk_count == chunk_capacity) {
                size_t new_capacity = chunk_capacity ? chunk_capacity * 2u : 8u;
                fos_nim_http_chunk *new_chunks =
                    realloc(chunks, new_capacity * sizeof(*new_chunks));
                if (new_chunks == NULL) {
                    body_status = FOS_NIM_BODY_OOM;
                    break;
                }
                chunks = new_chunks;
                chunk_capacity = new_capacity;
            }
            /* What is left of a stated length, a chunk at most
             * (fos_http_chunks.h): a body up to one chunk long is one block. */
            size_t want = fos_http_chunk_want(FOS_NIM_HTTP_CHUNK_BYTES, limit, total, content_length);
            uint8_t *buf = NULL;
            /* Debug knob (`set spill_force <bytes>`): pretend PSRAM ran out
             * once this many bytes are buffered, so the spill path can be
             * exercised on a frame with memory to spare. Small bodies
             * (scene JSON, API calls) keep buffering normally. */
            bool force_spill = s_http_spill_force_bytes > 0 && spill_allowed &&
                               total >= s_http_spill_force_bytes;
            if (!force_spill) {
                while (true) {
                    size_t free_spiram =
                        heap_caps_get_free_size(MALLOC_CAP_SPIRAM | MALLOC_CAP_8BIT);
                    if (free_spiram >= want + 1 + FOS_NIM_HTTP_PSRAM_RESERVE) {
                        buf = heap_caps_malloc(want + 1, MALLOC_CAP_SPIRAM | MALLOC_CAP_8BIT);
                    }
                    if (buf != NULL) break;
                    if (want <= FOS_NIM_HTTP_CHUNK_MIN_BYTES) break;
                    want /= 2;
                }
            }
            if (buf == NULL) {
                if (spill_allowed) {
                    /* PSRAM cannot hold another chunk without breaching the
                     * reserve: stream what we have plus the rest of the body
                     * to storage. http_spill_remaining owns `chunks` from
                     * here on, success or not. */
                    char *spill_path = NULL;
                    size_t spill_total = 0;
                    body_status = http_spill_remaining(client, log_url, chunks,
                                                       chunk_count, total, limit,
                                                       &spill_path, &spill_total,
                                                       &effective_limit);
                    chunks = NULL;
                    chunk_count = 0;
                    chunk_capacity = 0;
                    if (body_status == FOS_NIM_BODY_OK) {
                        total = spill_total;
                        *out_spill_path = spill_path;
                        *out_spill_len = spill_total;
                    }
                    break;
                }
                body_status = FOS_NIM_BODY_OOM;
                break;
            }
            chunks[chunk_count].data = buf;
            chunks[chunk_count].len = 0;
            chunk_count++;
            cur = buf;
            cur_cap = want;
            cur_len = 0;
        }
        int r = fos_http_read(client, (char *)cur + cur_len, cur_cap - cur_len);
        if (r < 0) {
            ESP_LOGW(TAG, "%s %s: response read failed, internal=%u psram=%u",
                     method ? method : "GET", log_url,
                     (unsigned)heap_caps_get_free_size(MALLOC_CAP_INTERNAL),
                     (unsigned)heap_caps_get_free_size(MALLOC_CAP_SPIRAM));
            body_status = FOS_NIM_BODY_READ_FAILED;
            break;
        }
        if (r == 0) break;
        cur_len += (size_t)r;
        total += (size_t)r;
    }

    if (cur != NULL) {
        chunks[chunk_count - 1].len = cur_len;
    }

    esp_http_client_close(client);
    esp_http_client_cleanup(client);

    if (body_status != FOS_NIM_BODY_OK) {
        fos_nim_http_free_chunks(chunks, chunk_count);
        switch (body_status) {
        case FOS_NIM_BODY_TOO_BIG:
            if (effective_limit < limit) {
                ESP_LOGW(TAG, "%s: response exceeded the %u byte storage spill cap "
                         "(%s, max_http_response_bytes %u; PSRAM was too full to buffer it)",
                         log_url, (unsigned)effective_limit, s_http_spill_dir, (unsigned)limit);
                return chunked_error(out_status, out_count,
                                     "response exceeded %u bytes: the image did not fit in "
                                     "free PSRAM and %s has only %u bytes to spare for it",
                                     (unsigned)effective_limit, s_http_spill_dir,
                                     (unsigned)effective_limit);
            }
            ESP_LOGW(TAG, "%s: response exceeded %u bytes", log_url, (unsigned)limit);
            return chunked_error(out_status, out_count, "response exceeded %u bytes",
                                 (unsigned)limit);
        case FOS_NIM_BODY_READ_FAILED: {
            char host[FOS_NETGUARD_HOST_LEN];
            http_url_host(url, host, sizeof(host));
            return chunked_error(out_status, out_count,
                                 http_wifi_has_ip() ? "The download from %s stopped partway"
                                                    : "The download from %s stopped: Wi-Fi was lost",
                                 host);
        }
        case FOS_NIM_BODY_SPILL_FAILED:
            return chunked_error(out_status, out_count,
                                 "spilling HTTP response to storage failed after %u bytes",
                                 (unsigned)total);
        default:
            ESP_LOGW(TAG, "%s: out of memory buffering HTTP response: total=%u internal=%u psram=%u largest_psram=%u",
                     log_url, (unsigned)total,
                     (unsigned)heap_caps_get_free_size(MALLOC_CAP_INTERNAL),
                     (unsigned)heap_caps_get_free_size(MALLOC_CAP_SPIRAM),
                     (unsigned)heap_caps_get_largest_free_block(MALLOC_CAP_SPIRAM | MALLOC_CAP_8BIT));
            return chunked_error(out_status, out_count,
                                 "out of memory buffering HTTP response: total=%u psram_free=%u",
                                 (unsigned)total,
                                 (unsigned)heap_caps_get_free_size(MALLOC_CAP_SPIRAM));
        }
    }

    if (chunk_count == 0) {
        /* Empty body: hand back one empty chunk so callers always get a buffer */
        chunks = malloc(sizeof(*chunks));
        if (chunks == NULL) {
            return chunked_error(out_status, out_count, "out of memory");
        }
        chunks[0].data = malloc(1);
        if (chunks[0].data == NULL) {
            free(chunks);
            return chunked_error(out_status, out_count, "out of memory");
        }
        chunks[0].len = 0;
        chunk_count = 1;
    }
    /* NUL-terminate the final chunk (its allocation reserved the byte) for
     * cstring-leaning consumers of coalesced single-chunk bodies. */
    chunks[chunk_count - 1].data[chunks[chunk_count - 1].len] = 0;

    *out_count = chunk_count;
    return chunks;
}

fos_nim_http_chunk *fos_nim_http_request_chunked(
                              const char *method, const char *url,
                              const void *body, size_t body_len,
                              const char *headers, size_t headers_len,
                              int timeout_ms, size_t max_bytes,
                              int *out_status, size_t *out_count)
{
    /* No spill out-params: this variant never spills, matching the historic
     * contract (BODY_OOM error chunk when PSRAM runs out). */
    return fos_nim_http_request_chunked_spill(method, url, body, body_len,
                                              headers, headers_len,
                                              timeout_ms, max_bytes,
                                              out_status, out_count,
                                              NULL, NULL, NULL);
}

uint8_t *fos_nim_http_request(const char *method, const char *url,
                              const void *body, size_t body_len,
                              const char *headers, size_t headers_len,
                              int timeout_ms, size_t max_bytes,
                              int *out_status, size_t *out_len)
{
    *out_len = 0;
    size_t count = 0;
    fos_nim_http_chunk *chunks = fos_nim_http_request_chunked(
        method, url, body, body_len, headers, headers_len,
        timeout_ms, max_bytes, out_status, &count);
    if (chunks == NULL) return NULL;
    if (count == 1) {
        uint8_t *buf = chunks[0].data;
        *out_len = chunks[0].len;
        free(chunks);
        return buf;
    }
    size_t total = 0;
    for (size_t i = 0; i < count; i++) total += chunks[i].len;
    uint8_t *buf = heap_caps_malloc(total + 1, MALLOC_CAP_SPIRAM | MALLOC_CAP_8BIT);
    if (buf == NULL) buf = malloc(total + 1);
    if (buf == NULL) {
        fos_nim_http_free_chunks(chunks, count);
        return http_error_response(out_status, out_len,
                                   "out of memory coalescing %u byte HTTP response",
                                   (unsigned)total);
    }
    size_t pos = 0;
    for (size_t i = 0; i < count; i++) {
        memcpy(buf + pos, chunks[i].data, chunks[i].len);
        pos += chunks[i].len;
    }
    buf[total] = 0;
    fos_nim_http_free_chunks(chunks, count);
    *out_len = total;
    return buf;
}

void fos_nim_http_free(void *ptr)
{
    free(ptr); /* heap_caps allocations free through the same heap free */
}


/* A render lets the other tasks on its core run (pixie's renderBreathe and
 * the QuickJS interrupt handler call this, many times a second). The render
 * task never blocked during a long render: on the reTerminal E1003 a 36 s SVG
 * render held CPU 1, its idle task never ran, and the task watchdog fired every
 * 30 s (the hardware bench, 2026-11-15). After a second of render without a
 * block it blocks for one tick; a render that is over sooner (every frame of an
 * animation, which blocks between frames anyway) is never touched. Counted
 * calls first, so most cost one increment. */
static int64_t s_breathe_since_us = 0;
static uint32_t s_breathe_calls = 0;

void fos_render_breathe_reset(void)
{
    s_breathe_since_us = esp_timer_get_time();
}

void fos_render_breathe(void)
{
    if ((++s_breathe_calls & 31u) != 0) return;
    int64_t now = esp_timer_get_time();
    if (s_breathe_since_us == 0) {
        s_breathe_since_us = now;
        return;
    }
    if (now - s_breathe_since_us < 1000000) return;
    vTaskDelay(1);
    s_breathe_since_us = esp_timer_get_time();
}
