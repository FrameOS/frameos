#include "fos_state_fs.h"

#include <dirent.h>
#include <errno.h>
#include <fcntl.h>
#include <stdint.h>
#include <stdio.h>
#include <string.h>
#include <sys/stat.h>
#include <unistd.h>

#include "esp_attr.h"
#include "esp_flash.h"
#include "esp_littlefs.h"
#include "esp_log.h"
#include "esp_ota_ops.h"
#include "esp_partition.h"
#if !FOS_STATE_LITTLEFS_ONLY
#include "esp_spiffs.h"
#endif
#include "esp_timer.h"
#include "freertos/FreeRTOS.h"
#include "freertos/task.h"
#include "sdkconfig.h"

#include "frameos_display.h"

#include "fos_spiffs_footprint.h"
#include "fos_state_migrate.h"
#include "fos_state_usage.h"
#include "fos_status_screen.h"

static const char *TAG = "fos_state_fs";

#define STATE_LABEL "state"
#define STATE_PATH "/state"

/* A file up to this size lies in its folder's block: LittleFS's own default,
 * the least of its cache and an eighth of a block. */
#define INLINE_MAX (CONFIG_LITTLEFS_CACHE_SIZE < FOS_LITTLEFS_BLOCK_BYTES / 8 ? \
                    CONFIG_LITTLEFS_CACHE_SIZE : FOS_LITTLEFS_BLOCK_BYTES / 8)

static enum { FS_NONE, FS_SPIFFS, FS_LITTLEFS } s_fs = FS_NONE;

/* In RTC memory: a deep-sleep wake starts from the figure the frame went to
 * sleep with, and does not walk the file system before its picture. Nothing
 * writes the partition while the chip sleeps, and any other reset clears it. */
RTC_DATA_ATTR static fos_state_usage_t s_usage;

#define LITTLEFS_CORRUPT (-84) /* LFS_ERR_CORRUPT: lfs.h is the component's own */
static fos_migrate_t s_move;

/* The component's one door to the flash for an erase (littlefs_esp_part.c,
 * --wrap in main/CMakeLists.txt): each is counted, under the file system's
 * lock. */
struct lfs_config;
int __real_littlefs_esp_part_erase(const struct lfs_config *c, uint32_t block);
int __wrap_littlefs_esp_part_erase(const struct lfs_config *c, uint32_t block);
int __wrap_littlefs_esp_part_erase(const struct lfs_config *c, uint32_t block)
{
    /* While the SPIFFS moves out (below), a block it still has a file in is
     * bad flash to LittleFS, which takes another. */
    if (fos_state_migrate_holds(&s_move, block)) return LITTLEFS_CORRUPT;
    fos_state_usage_erased(&s_usage);
    return __real_littlefs_esp_part_erase(c, block);
}

/* newlib makes a file's buffer as long as the block fstat gives (128 bytes
 * where it gives none, as SPIFFS does): 4 KB of internal RAM for every file
 * open on LittleFS, all that an RGB LCD board had left. 512 is what LittleFS
 * itself reads ahead. */
#define FILE_BUFFER 512
struct _reent;
int __real__fstat_r(struct _reent *r, int fd, struct stat *st);
int __wrap__fstat_r(struct _reent *r, int fd, struct stat *st);
int __wrap__fstat_r(struct _reent *r, int fd, struct stat *st)
{
    int result = __real__fstat_r(r, fd, st);
    if (result == 0 && st->st_blksize > FILE_BUFFER) st->st_blksize = FILE_BUFFER;
    return result;
}

/* What LittleFS said of the last mount: the component turns every error into
 * ESP_FAIL, a passing one (no memory, a flash read) included. */
typedef struct lfs lfs_t;
static int s_mount_result;
int __real_lfs_mount(lfs_t *lfs, const struct lfs_config *cfg);
int __wrap_lfs_mount(lfs_t *lfs, const struct lfs_config *cfg);
int __wrap_lfs_mount(lfs_t *lfs, const struct lfs_config *cfg)
{
    return s_mount_result = __real_lfs_mount(lfs, cfg);
}

#if !FOS_STATE_LITTLEFS_ONLY
/* The same of SPIFFS: its own errors are -10000 and below, and a flash read
 * that failed under it is the driver's -1. */
typedef struct spiffs_t spiffs;
int32_t __real_SPIFFS_mount(spiffs *fs, void *config, uint8_t *work, uint8_t *fd_space, uint32_t fd_space_size,
                            void *cache, uint32_t cache_size, void *check_cb);
int32_t __wrap_SPIFFS_mount(spiffs *fs, void *config, uint8_t *work, uint8_t *fd_space, uint32_t fd_space_size,
                            void *cache, uint32_t cache_size, void *check_cb);
int32_t __wrap_SPIFFS_mount(spiffs *fs, void *config, uint8_t *work, uint8_t *fd_space, uint32_t fd_space_size,
                            void *cache, uint32_t cache_size, void *check_cb)
{
    int32_t result = __real_SPIFFS_mount(fs, config, work, fd_space, fd_space_size, cache, cache_size, check_cb);
    s_mount_result = (int)result;
    return result;
}
#define SPIFFS_SAID(result) ((result) <= -10000)
#endif

/* Either of the superblock's two blocks: a power cut can leave one torn. An
 * error when the flash was not read: that says nothing of what is on it. */
static esp_err_t holds_littlefs(const esp_partition_t *partition, bool *holds)
{
    *holds = false;
    for (size_t block = 0; block < 2; block++) {
        uint8_t head[FOS_LITTLEFS_HEAD_BYTES];
        esp_err_t err = esp_partition_read(partition, block * FOS_LITTLEFS_BLOCK_BYTES, head, sizeof(head));
        if (err != ESP_OK) return err;
        if (fos_littlefs_superblock(head)) *holds = true;
    }
    return ESP_OK;
}

#if !FOS_STATE_LITTLEFS_ONLY
static esp_err_t mount_spiffs(void)
{
    esp_vfs_spiffs_conf_t conf = {
        .base_path = STATE_PATH,
        .partition_label = STATE_LABEL,
#if CONFIG_SPIRAM
        .max_files = 8,
#else
        .max_files = 4,
#endif
        .format_if_mount_failed = false,
    };
    return esp_vfs_spiffs_register(&conf);
}
#endif

static esp_err_t mount_littlefs(bool format)
{
    esp_vfs_littlefs_conf_t conf = {
        .base_path = STATE_PATH,
        .partition_label = STATE_LABEL,
        .format_if_mount_failed = format,
    };
    return esp_vfs_littlefs_register(&conf);
}

/* The move from SPIFFS (fos_state_migrate.h) on the chip. The scratch is
 * flash by its address: the piece no partition covers, or the app slot the
 * frame is not running from. The new file system is written through the VFS
 * like any file. */
#define SCRATCH_MAX (64 * 1024)
#define PARTITIONS_END 0x9000 /* the partition table ends here: nothing before it is ours */

typedef struct {
    const esp_partition_t *state;
    uint32_t scratch, scratch_size;
    int fd;
    char path[sizeof(STATE_PATH) + FOS_MIGRATE_PATH];
} migrate_t;

static int migrate_state_read(void *ctx, uint32_t offset, void *out, uint32_t len)
{
    return esp_partition_read(((migrate_t *)ctx)->state, offset, out, len) == ESP_OK ? 0 : -1;
}

/* The flash address of `len` bytes of the scratch, or 0 past its end. */
static uint32_t scratch_at(const migrate_t *m, uint32_t offset, uint32_t len)
{
    return offset <= m->scratch_size && len <= m->scratch_size - offset ? m->scratch + offset : 0;
}

static int migrate_scratch_read(void *ctx, uint32_t offset, void *out, uint32_t len)
{
    uint32_t at = scratch_at(ctx, offset, len);
    return at != 0 && esp_flash_read(NULL, out, at, len) == ESP_OK ? 0 : -1;
}

static int migrate_scratch_write(void *ctx, uint32_t offset, const void *in, uint32_t len)
{
    uint32_t at = scratch_at(ctx, offset, len);
    return at != 0 && esp_flash_write(NULL, in, at, len) == ESP_OK ? 0 : -1;
}

static int migrate_scratch_erase(void *ctx, uint32_t offset, uint32_t len)
{
    uint32_t at = scratch_at(ctx, offset, len);
    return at != 0 && esp_flash_erase_region(NULL, at, len) == ESP_OK ? 0 : -1;
}

/* The trial of a new image ends here: a reset during it boots the image
 * before, which knows nothing of the move and would write over what has not
 * gone across. (An image with SPIFFS waits for the trial's end instead.) */
static void migrate_before(void *ctx)
{
    (void)ctx;
    ESP_LOGW(TAG, "the state partition holds SPIFFS: moving it to LittleFS, a minute or more");
    esp_ota_mark_app_valid_cancel_rollback();
}

#define MOVE_BLOCK_MS 90 /* a SenseCAP's 223 blocks took 21.5 s, a Sticky's 1,861 143 s */

/* Somebody may be looking at a frame that shows nothing for a minute, and
 * pull its power: the panel says what it is doing, on the boots that go on
 * with a move too. Not for a few seconds of it, and on a panel that takes
 * tens of seconds to refresh (one with no partial waveform) not for a move
 * that would be over first. */
static void migrate_say(const migrate_t *m)
{
    if (fos_display_usb_disk()) return; /* a stick put in anew for a picture that is not the scene's */
    uint32_t blocks = m->state->size / FOS_MIGRATE_BLOCK, held = 0;
    for (uint32_t i = 0; i < blocks; i++) held += fos_state_migrate_holds(&s_move, i);
    if (m->scratch_size > SCRATCH_MAX) held = blocks; /* over the spare slot: all of it is there */
    unsigned seconds = held * MOVE_BLOCK_MS / 1000;
    bool slow = !fos_display_fast() && !fos_display_supports_partial();
    if (seconds >= (slow ? 30 : 5)) fos_status_screen_show_moving(seconds);
}

static int migrate_begin(void *ctx, bool fresh)
{
    migrate_t *m = ctx;
    migrate_say(m);
    memset(&s_usage, 0, sizeof(s_usage));
    /* No superblock, so the mount formats: whatever a boot before this one
     * left there. */
    if (fresh && esp_partition_erase_range(m->state, 0, 2 * FOS_LITTLEFS_BLOCK_BYTES) != ESP_OK) return -1;
    if (mount_littlefs(fresh) == ESP_OK) return 0;
    return !fresh && s_mount_result == LITTLEFS_CORRUPT ? 1 : -1;
}

static const char *migrate_path(migrate_t *m, const char *path)
{
    snprintf(m->path, sizeof(m->path), STATE_PATH "%s", path);
    return m->path;
}

static int migrate_mkdir(void *ctx, const char *path)
{
    return mkdir(migrate_path(ctx, path), 0775) == 0 || errno == EEXIST ? 0 : -1;
}

static int32_t migrate_length(void *ctx, const char *path)
{
    struct stat info;
    return stat(migrate_path(ctx, path), &info) == 0 && S_ISREG(info.st_mode) ? (int32_t)info.st_size : -1;
}

static int migrate_open(void *ctx, const char *path)
{
    migrate_t *m = ctx;
    vTaskDelay(1); /* the idle task's watchdog: a full partition takes minutes */
    m->fd = open(migrate_path(m, path), O_WRONLY | O_CREAT | O_APPEND, 0664);
    return m->fd >= 0 ? 0 : -1;
}

static int migrate_write(void *ctx, const void *data, uint32_t len)
{
    return write(((migrate_t *)ctx)->fd, data, len) == (ssize_t)len ? 0 : -1;
}

static int migrate_sync(void *ctx)
{
    vTaskDelay(1);
    return fsync(((migrate_t *)ctx)->fd) == 0 ? 0 : -1;
}

static int migrate_close(void *ctx)
{
    return close(((migrate_t *)ctx)->fd);
}

static int migrate_drop(void *ctx, const char *path)
{
    if (esp_vfs_littlefs_unregister(STATE_LABEL) != ESP_OK || mount_littlefs(false) != ESP_OK) return -1;
    unlink(migrate_path(ctx, path));
    return 0;
}

/* The first piece of flash of three blocks or more that no partition covers:
 * 56 KB before ota_0 on the 16 and 32 MB layouts, the last 64 KB on the 8 MB
 * one, none on the 4 MB one. Size 0 when there is none. */
static void find_gap(migrate_t *m)
{
    uint32_t at = PARTITIONS_END, flash = 0;
    m->scratch_size = 0;
    if (esp_flash_get_size(NULL, &flash) != ESP_OK) return;
    for (;;) {
        uint32_t next = flash, end = at;
        esp_partition_iterator_t it =
            esp_partition_find(ESP_PARTITION_TYPE_ANY, ESP_PARTITION_SUBTYPE_ANY, NULL);
        for (; it != NULL; it = esp_partition_next(it)) {
            const esp_partition_t *partition = esp_partition_get(it);
            if (partition->address + partition->size <= at) continue;
            if (partition->address >= next) continue;
            next = partition->address;
            end = partition->address + partition->size;
        }
        if (next > at && next - at >= 3 * FOS_MIGRATE_BLOCK) {
            m->scratch = at;
            m->scratch_size = next - at < SCRATCH_MAX ? next - at : SCRATCH_MAX;
            return;
        }
        if (end <= at) return;
        at = end;
    }
}

static fos_migrate_io_t migrate_io(migrate_t *m)
{
    return (fos_migrate_io_t){
        .ctx = m,
        .state_size = m->state->size,
        .scratch_size = m->scratch_size,
        .inline_max = INLINE_MAX,
        .state_read = migrate_state_read,
        .scratch_read = migrate_scratch_read,
        .scratch_write = migrate_scratch_write,
        .scratch_erase = migrate_scratch_erase,
        .before = migrate_before,
        .begin = migrate_begin,
        .mkdir = migrate_mkdir,
        .length = migrate_length,
        .open = migrate_open,
        .write = migrate_write,
        .sync = migrate_sync,
        .close = migrate_close,
        .drop = migrate_drop,
    };
}

/* What a move in this scratch says (FOS_MIGRATE_*), the result logged. */
static int migrate_run(migrate_t *m)
{
    fos_migrate_io_t io = migrate_io(m);
    fos_migrate_result_t result;
    int64_t began = esp_timer_get_time();
    int said = fos_state_migrate(&io, &s_move, &result);
    int ms = (int)((esp_timer_get_time() - began) / 1000);
    if (said == FOS_MIGRATE_DONE) {
        ESP_LOGW(TAG, "the state partition is LittleFS now: %d files moved, %d left behind, %d ms", result.moved,
                 result.left, ms);
        fos_state_usage_freed(&s_usage);
    } else if (said == FOS_MIGRATE_STOPPED) {
        ESP_LOGE(TAG, "the move to LittleFS stopped after %d ms: the next boot goes on with it", ms);
    } else if (said == FOS_MIGRATE_NO_FIT) {
        ESP_LOGW(TAG, "the state partition is too full to move to LittleFS in place (%d ms)", ms);
    }
    return said;
}

#if !FOS_STATE_LITTLEFS_ONLY
/* A /state found too full is asked again after a reset, not at each wake
 * from a deep sleep: the asking reads every file's index. */
RTC_DATA_ATTR static bool s_no_fit;

static bool on_trial(void)
{
    esp_ota_img_states_t state;
    return esp_ota_get_state_partition(esp_ota_get_running_partition(), &state) == ESP_OK &&
           state == ESP_OTA_IMG_PENDING_VERIFY;
}
#endif

/* ESP_OK: /state is LittleFS, mounted, with what its SPIFFS held.
 * ESP_ERR_NOT_FOUND: nothing to move, or not now. `holds`: the partition has
 * a LittleFS superblock, which is the frame's own unless a move was cut off. */
static esp_err_t migrate(const esp_partition_t *partition, bool holds)
{
    migrate_t m = {.state = partition, .fd = -1};
    find_gap(&m);
    fos_migrate_io_t io = migrate_io(&m);
    int pending = fos_state_migrate_pending(&io);
    if (pending < 0) return ESP_FAIL;
#if FOS_STATE_LITTLEFS_ONLY
    const esp_partition_t *slot = esp_ota_get_next_update_partition(NULL);
    migrate_t spare = {.state = partition, .fd = -1};
    int spare_pending = 0;
    if (slot != NULL) {
        spare.scratch = slot->address;
        spare.scratch_size = slot->size;
        io = migrate_io(&spare);
        spare_pending = fos_state_migrate_pending(&io);
        if (spare_pending < 0) return ESP_FAIL;
    }
    if (holds && !pending && !spare_pending) return ESP_ERR_NOT_FOUND;
    int said = spare_pending ? FOS_MIGRATE_NO_FIT : migrate_run(&m);
    /* This image has no SPIFFS to leave it in: the spare slot takes a copy
     * of all of it, and the image the frame would go back to is gone. */
    if (said == FOS_MIGRATE_NO_FIT && slot != NULL) said = migrate_run(&spare);
#else
    if (!pending && (holds || s_no_fit || m.scratch_size == 0 || on_trial())) return ESP_ERR_NOT_FOUND;
    int said = migrate_run(&m);
    s_no_fit = said == FOS_MIGRATE_NO_FIT;
    if (s_no_fit) return ESP_ERR_NOT_FOUND;
#endif
    return said == FOS_MIGRATE_DONE ? ESP_OK : said == FOS_MIGRATE_NONE ? ESP_ERR_NOT_FOUND : ESP_FAIL;
}

esp_err_t fos_state_fs_mount(void)
{
    if (s_fs != FS_NONE) return ESP_OK;
    const esp_partition_t *partition =
        esp_partition_find_first(ESP_PARTITION_TYPE_DATA, ESP_PARTITION_SUBTYPE_ANY, STATE_LABEL);
    if (partition == NULL) return ESP_ERR_NOT_FOUND;
    bool holds = false;
    esp_err_t err = holds_littlefs(partition, &holds);
    if (err != ESP_OK) return err;
    /* What a frame from before LittleFS has there goes across first, and a
     * move the power cut off goes on before the superblock is believed. */
    err = migrate(partition, holds);
    if (err != ESP_ERR_NOT_FOUND) {
        if (err != ESP_OK) return err;
        s_fs = FS_LITTLEFS;
        mkdir(FOS_STATE_SLOTS_DIR, 0775);
        return ESP_OK;
    }
    if (!holds) {
#if !FOS_STATE_LITTLEFS_ONLY
        err = mount_spiffs();
        if (err == ESP_OK) {
            s_fs = FS_SPIFFS;
            return ESP_OK;
        }
        /* ESP_FAIL alone says there is no SPIFFS to mount. No memory for it,
         * say, or a flash read that failed, is no reason to write over the
         * frame's scenes. */
        if (err != ESP_FAIL || !SPIFFS_SAID(s_mount_result)) return err;
#endif
        ESP_LOGW(TAG, "no file system on the state partition: making it LittleFS");
        memset(&s_usage, 0, sizeof(s_usage));
    }
    err = mount_littlefs(!holds);
    if (err != ESP_OK && holds && s_mount_result == LITTLEFS_CORRUPT) {
        /* Nothing on it can be read again. Any other failure keeps it. */
        ESP_LOGE(TAG, "the state partition's LittleFS is corrupt: making it again");
        memset(&s_usage, 0, sizeof(s_usage));
        err = mount_littlefs(true);
    }
    if (err != ESP_OK) return err;
    s_fs = FS_LITTLEFS;
    mkdir(FOS_STATE_SLOTS_DIR, 0775); /* there already, nearly always */
    return ESP_OK;
}

bool fos_state_fs_is_littlefs(void)
{
    return s_fs == FS_LITTLEFS;
}

const char *fos_state_fs_name(void)
{
    return s_fs == FS_LITTLEFS ? "littlefs" : s_fs == FS_SPIFFS ? "spiffs" : "none";
}

static esp_err_t walk(size_t *total, size_t *used)
{
    uint32_t began = fos_state_usage_walk(&s_usage);
    esp_err_t err = esp_littlefs_info(STATE_LABEL, total, used);
    if (err == ESP_OK) fos_state_usage_walked(&s_usage, began, *total, *used);
    return err;
}

esp_err_t fos_state_fs_info(size_t *total, size_t *used)
{
#if !FOS_STATE_LITTLEFS_ONLY
    if (s_fs == FS_SPIFFS) return esp_spiffs_info(STATE_LABEL, total, used);
#endif
    if (s_fs != FS_LITTLEFS) return ESP_ERR_INVALID_STATE;
    return fos_state_usage_get(&s_usage, total, used) ? ESP_OK : walk(total, used);
}

bool fos_state_fs_has_free(size_t bytes)
{
    size_t total = 0, used = 0;
    if (fos_state_fs_info(&total, &used) != ESP_OK) return false;
    if (total >= used && total - used >= bytes) return true;
    /* The figure may be over: a no is asked of the file system itself. */
    if (s_fs != FS_LITTLEFS || walk(&total, &used) != ESP_OK) return false;
    return total >= used && total - used >= bytes;
}

void fos_state_fs_freed(void)
{
    fos_state_usage_freed(&s_usage);
}

esp_err_t fos_state_fs_make_room(size_t bytes)
{
#if !FOS_STATE_LITTLEFS_ONLY
    if (s_fs == FS_SPIFFS) return esp_spiffs_gc(STATE_LABEL, bytes);
#endif
    (void)bytes;
    return ESP_OK;
}

size_t fos_state_fs_footprint(size_t bytes)
{
#if FOS_STATE_LITTLEFS_ONLY
    return fos_littlefs_footprint(bytes, INLINE_MAX);
#else
    if (s_fs == FS_LITTLEFS) return fos_littlefs_footprint(bytes, INLINE_MAX);
    return fos_spiffs_footprint(bytes, CONFIG_SPIFFS_PAGE_SIZE, CONFIG_SPIFFS_OBJ_NAME_LEN,
                                CONFIG_SPIFFS_META_LENGTH);
#endif
}

/* `path` is one buffer the whole way down: a folder's name is put after its
 * parent's and taken off again. */
static int wipe_dir(char *path, size_t cap)
{
    DIR *dir = opendir(path);
    if (dir == NULL) return 0;
    int removed = 0;
    size_t len = strlen(path);
    struct dirent *entry;
    while ((entry = readdir(dir)) != NULL) {
        if ((size_t)snprintf(path + len, cap - len, "/%s", entry->d_name) < cap - len) {
            if (entry->d_type == DT_DIR) {
                removed += wipe_dir(path, cap);
                rmdir(path);
            } else if (unlink(path) == 0) {
                removed++;
            }
        }
        path[len] = '\0';
    }
    closedir(dir);
    return removed;
}

int fos_state_fs_wipe(void)
{
    /* SPIFFS has a flat namespace: readdir("/state") lists every file there,
     * whatever slashes its name carries. */
    char path[sizeof(STATE_PATH "/") + 256] = STATE_PATH;
    int removed = wipe_dir(path, sizeof(path));
    if (s_fs == FS_LITTLEFS) mkdir(FOS_STATE_SLOTS_DIR, 0775);
    fos_state_fs_freed();
    return removed;
}
