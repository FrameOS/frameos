#include "fos_state_fs.h"

#include <dirent.h>
#include <stdint.h>
#include <stdio.h>
#include <string.h>
#include <sys/stat.h>
#include <unistd.h>

#include "esp_attr.h"
#include "esp_littlefs.h"
#include "esp_log.h"
#include "esp_partition.h"
#include "esp_spiffs.h"
#include "sdkconfig.h"

#include "fos_spiffs_footprint.h"
#include "fos_state_usage.h"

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

/* The component's one door to the flash for an erase (littlefs_esp_part.c,
 * --wrap in main/CMakeLists.txt): each is counted, under the file system's
 * lock. */
struct lfs_config;
int __real_littlefs_esp_part_erase(const struct lfs_config *c, uint32_t block);
int __wrap_littlefs_esp_part_erase(const struct lfs_config *c, uint32_t block);
int __wrap_littlefs_esp_part_erase(const struct lfs_config *c, uint32_t block)
{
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
#define MOUNT_CORRUPT (-84) /* LFS_ERR_CORRUPT: lfs.h is the component's own */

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

static esp_err_t mount_littlefs(bool format)
{
    esp_vfs_littlefs_conf_t conf = {
        .base_path = STATE_PATH,
        .partition_label = STATE_LABEL,
        .format_if_mount_failed = format,
    };
    return esp_vfs_littlefs_register(&conf);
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
    if (!holds) {
        err = mount_spiffs();
        if (err == ESP_OK) {
            s_fs = FS_SPIFFS;
            return ESP_OK;
        }
        /* ESP_FAIL alone says there is no SPIFFS to mount. No memory for it,
         * say, or a flash read that failed, is no reason to write over the
         * frame's scenes. */
        if (err != ESP_FAIL || !SPIFFS_SAID(s_mount_result)) return err;
        ESP_LOGW(TAG, "no file system on the state partition: making it LittleFS");
        memset(&s_usage, 0, sizeof(s_usage));
    }
    err = mount_littlefs(!holds);
    if (err != ESP_OK && holds && s_mount_result == MOUNT_CORRUPT) {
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
    if (s_fs == FS_SPIFFS) return esp_spiffs_info(STATE_LABEL, total, used);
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
    return s_fs == FS_SPIFFS ? esp_spiffs_gc(STATE_LABEL, bytes) : ESP_OK;
}

size_t fos_state_fs_footprint(size_t bytes)
{
    if (s_fs == FS_LITTLEFS) return fos_littlefs_footprint(bytes, INLINE_MAX);
    return fos_spiffs_footprint(bytes, CONFIG_SPIFFS_PAGE_SIZE, CONFIG_SPIFFS_OBJ_NAME_LEN,
                                CONFIG_SPIFFS_META_LENGTH);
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
