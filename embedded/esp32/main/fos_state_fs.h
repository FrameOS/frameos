#pragma once

/* The file system of the `state` partition, mounted at /state: LittleFS or
 * SPIFFS, whichever the partition holds (embedded/esp32/README.md "The state
 * partition's file system"). Everything that asks the partition something no
 * path does (its room, a file's cost, a collection) asks here, never
 * esp_spiffs_* or esp_littlefs_*. */

#include <stdbool.h>
#include <stddef.h>

#include "esp_err.h"

/* Where LittleFS keeps the scene slots: a folder of their own, so a small
 * write to /state never rewrites the listing of a few hundred slots. SPIFFS
 * has no folders and keeps them in /state. */
#define FOS_STATE_SLOTS_DIR "/state/s"

/* Mounts what the partition holds. One that holds neither (a new board, an
 * erased partition, a SPIFFS that no longer mounts) is made LittleFS. */
esp_err_t fos_state_fs_mount(void);
bool fos_state_fs_is_littlefs(void);
/* "littlefs", "spiffs", or "none" before the mount. */
const char *fos_state_fs_name(void);

/* On LittleFS used is never under the truth and may be over it, by what was
 * let go without fos_state_fs_freed and the files written again since, until
 * 1/64 of the partition was written (fos_state_usage.h). An error while
 * nothing is mounted. */
esp_err_t fos_state_fs_info(size_t *total, size_t *used);
/* Whether `bytes` are free: a no is always an exact one. */
bool fos_state_fs_has_free(size_t bytes);
/* Files were removed or emptied: the next figure counts what that gave back. */
void fos_state_fs_freed(void);

/* Erased pages for a write of `bytes`, collected now on SPIFFS
 * (fos_spiffs_gc.c). LittleFS erases as it writes and has nothing to collect. */
esp_err_t fos_state_fs_make_room(size_t bytes);
/* What a file of `bytes` takes, in the units of fos_state_fs_info. */
size_t fos_state_fs_footprint(size_t bytes);
/* Every file and folder on /state, removed. Returns how many files. */
int fos_state_fs_wipe(void);
