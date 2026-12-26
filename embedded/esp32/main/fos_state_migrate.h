#pragma once

/* /state from SPIFFS to LittleFS where it lies, once. A frame flashed before
 * LittleFS keeps its scenes, their state and its files (README "The move
 * from SPIFFS").
 *
 * The two file systems share the partition while the files go across. A
 * block some file that is still to go has a page in is *held*: LittleFS is
 * told it is bad flash when it wants to erase it (fos_state_migrate_holds,
 * LFS_ERR_CORRUPT) and takes another. A file that is across lets its blocks
 * go, a big one a piece at a time, and LittleFS grows into them.
 *
 * It needs a little flash outside the partition, the scratch: a journal
 * block, then the partition's first blocks, copied there because LittleFS's
 * superblock has to be in blocks 0 and 1. Every OTA layout has 56 or 64 KB
 * no partition covers. With a scratch as big as the partition (the spare app
 * slot) all of it is copied and nothing is held: the way out for a /state too
 * full to move in place, on an image with no SPIFFS to fall back on.
 *
 * Power: nothing of the SPIFFS is written before its first blocks are in the
 * scratch, read back, and the journal's header, written last, says so. A
 * block is let go in the journal (a bit cleared, no erase) after what it held
 * is synced to LittleFS and before LittleFS may erase it. So the boot after a
 * cut reads the journal, finds the files still to go in the blocks still
 * held, and goes on where each file's length on LittleFS says.
 *
 * Pure: the flash and the new file system are functions. Host test:
 * tests/test_fos_state_migrate.c, with ESP-IDF's SPIFFS, the image's
 * LittleFS and a power cut at every write. */

#include <stdbool.h>
#include <stdint.h>

#include "fos_spiffs_read.h"

#define FOS_MIGRATE_BLOCK 4096u
#define FOS_MIGRATE_PATH 48u

/* Each function: 0 when done, -1 when not, but where it says otherwise. */
typedef struct {
    void *ctx;
    uint32_t state_size;   /* the partition's, in bytes */
    uint32_t scratch_size; /* whole blocks of flash no one else uses */
    uint32_t inline_max;   /* the largest file LittleFS keeps in its folder's block */
    int (*state_read)(void *ctx, uint32_t offset, void *out, uint32_t len);
    int (*scratch_read)(void *ctx, uint32_t offset, void *out, uint32_t len);
    int (*scratch_write)(void *ctx, uint32_t offset, const void *in, uint32_t len);
    int (*scratch_erase)(void *ctx, uint32_t offset, uint32_t len);
    /* Called once before anything is written. */
    void (*before)(void *ctx);
    /* LittleFS mounted on /state: made empty (`fresh`), or as it is, never
     * formatted, and then 1 when there is none that can be read. */
    int (*begin)(void *ctx, bool fresh);
    /* One folder, its parent there; 0 also when it is there already. */
    int (*mkdir)(void *ctx, const char *path);
    /* A file's length, or -1 when it is not there. */
    int32_t (*length)(void *ctx, const char *path);
    /* A file to write at its end, made when it is not there. */
    int (*open)(void *ctx, const char *path);
    int (*write)(void *ctx, const void *data, uint32_t len);
    int (*sync)(void *ctx);
    int (*close)(void *ctx);
    /* What there was no room for: LittleFS mounted again (a commit it had no
     * room to finish leaves its cache dirty, and the next one would write
     * that), then whatever there is of the file removed. */
    int (*drop)(void *ctx, const char *path);
} fos_migrate_io_t;

typedef struct {
    int moved;
    int left; /* files that did not go across: no room, or SPIFFS's own pages did not hold together */
} fos_migrate_result_t;

typedef struct {
    const fos_migrate_io_t *io;
    fos_spiffs_t fs;
    uint32_t blocks, out;  /* the partition's, and how many of the first are in the scratch */
    bool copied, unread;   /* those are read there; a flash read failed */
    uint8_t *lookups;      /* every block's page ids, or NULL */
    uint8_t *held;         /* the pages in each block still to go */
    uint8_t *journal;      /* as in the scratch: a bit set is a block not let go */
    uint8_t *work;
    struct fos_migrate_file *files;
    uint32_t count;
} fos_migrate_t;

enum {
    FOS_MIGRATE_STOPPED = -1, /* a flash error, no memory: the next boot goes on */
    FOS_MIGRATE_DONE = 0,     /* /state is LittleFS, mounted, with what the SPIFFS held */
    FOS_MIGRATE_NONE = 1,     /* no SPIFFS on /state and no move under way */
    FOS_MIGRATE_NO_FIT = 2,   /* not with this scratch; nothing was written */
};

/* 1 when a move that began in this scratch is not done, -1 when the flash
 * was not read: that says nothing of what /state is. */
int fos_state_migrate_pending(const fos_migrate_io_t *io);

/* `m` is the caller's, and is what fos_state_migrate_holds reads while this
 * runs. */
int fos_state_migrate(const fos_migrate_io_t *io, fos_migrate_t *m, fos_migrate_result_t *result);

/* Whether LittleFS may not erase this block of /state yet. */
bool fos_state_migrate_holds(const fos_migrate_t *m, uint32_t block);

/* The name LittleFS has for a SPIFFS file ("/scene-3.json" is
 * "/s/scene-3.json", an asset keeps its path), into `out` of
 * FOS_MIGRATE_PATH bytes; `folder` when it is a folder's marker and `out`
 * the folder. False for a name nothing of the firmware wrote. */
bool fos_state_migrate_path(const char *name, char *out, bool *folder);
