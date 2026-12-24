#pragma once

/* /state from SPIFFS to LittleFS, once, on an image that has no SPIFFS (the
 * 8 MB ESP32-S3's: docs/esp32-image-size.md "The 8 MB image without
 * SPIFFS"). A frame flashed before LittleFS keeps its scenes, their state
 * and its files across the update that brings this:
 *
 *   1. the partition is copied, byte for byte, into the spare app slot and
 *      read back; a header written last, in the slot's first block, says the
 *      copy is whole;
 *   2. /state is made LittleFS and every file is written to it from the
 *      copy (fos_spiffs_read.h): the scenes and what else the frame keeps
 *      first, then its assets, each under the name LittleFS has for it;
 *   3. the header is erased.
 *
 * A power cut at any write leaves one of two things, and the next boot
 * carries on from it: no header, and /state is the SPIFFS it was (1 again),
 * or a header, and /state is whatever 2 got to (2 again, from an empty
 * LittleFS). Nothing is read from a /state that is half made.
 *
 * Pure: the flash and the new file system are functions. Host test:
 * tests/test_fos_state_migrate.c, with ESP-IDF's SPIFFS, the image's
 * LittleFS and a power cut at every write. */

#include <stdbool.h>
#include <stdint.h>

/* The copy starts one flash block into the spare slot, after its header. */
#define FOS_MIGRATE_HEAD 4096u
#define FOS_MIGRATE_WORK 4096u
#define FOS_MIGRATE_PATH 48u

/* Each function: 0 when done. */
typedef struct {
    void *ctx;
    uint32_t state_size; /* the partition's, in bytes */
    uint32_t spare_size;
    uint8_t *work; /* FOS_MIGRATE_WORK bytes */
    int (*state_read)(void *ctx, uint32_t offset, void *out, uint32_t len);
    int (*spare_read)(void *ctx, uint32_t offset, void *out, uint32_t len);
    int (*spare_write)(void *ctx, uint32_t offset, const void *in, uint32_t len);
    int (*spare_erase)(void *ctx, uint32_t offset, uint32_t len);
    /* Called once before the spare slot is first written (it held the image
     * the frame would roll back to), or NULL. */
    void (*before_copy)(void *ctx);
    /* /state made an empty LittleFS and mounted. */
    int (*begin)(void *ctx);
    /* One folder, its parent there; 0 also when it is there already. */
    int (*mkdir)(void *ctx, const char *path);
    /* A new file to write, its folder there; 1 when the name is taken. */
    int (*open)(void *ctx, const char *path);
    int (*write)(void *ctx, const void *data, uint32_t len);
    /* The file closed, and removed when it is not to be kept. */
    int (*close)(void *ctx, bool keep);
} fos_migrate_io_t;

typedef struct {
    int moved;
    int left; /* files that did not go across: no room, or SPIFFS's own pages did not hold together */
} fos_migrate_result_t;

/* Whether a whole copy waits in the spare slot. */
bool fos_state_migrate_pending(const fos_migrate_io_t *io);

/* 0: /state is LittleFS now, mounted, with what the SPIFFS held. 1: there is
 * no SPIFFS on /state and no copy waiting (nothing was written). -1: it
 * stopped (a flash error); the next boot tries again. */
int fos_state_migrate(const fos_migrate_io_t *io, fos_migrate_result_t *result);

/* The name LittleFS has for a SPIFFS file ("/scene-3.json" is
 * "/s/scene-3.json", an asset keeps its path), into `out` of
 * FOS_MIGRATE_PATH bytes; `folder` when it is a folder's marker and `out`
 * the folder. False for a name nothing of the firmware wrote. */
bool fos_state_migrate_path(const char *name, char *out, bool *folder);
