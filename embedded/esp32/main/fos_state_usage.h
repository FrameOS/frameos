#pragma once

/* What /state holds, without asking the file system each time, and what a
 * file costs on LittleFS. Pure: no IDF (host test: tests/test_fos_state_usage.c,
 * against LittleFS itself).
 *
 * SPIFFS keeps its used figure in RAM. LittleFS keeps none: lfs_fs_size walks
 * every file's blocks, 0.4 s for 3 MB of scenes on a 24 MB /state (the
 * reTerminal Sticky, 2026-11-29), and the figure is asked for at every boot,
 * check-in and asset write. So the last walk's answer is kept, and the blocks
 * erased since are counted on top: LittleFS erases every block before it
 * writes one, so the sum is never under what is used. It can be over (a file
 * rewritten lets its old blocks go), so past 1/64 of the partition it is no
 * answer and the caller walks again, and whoever gives room back on purpose
 * (a scene or an asset removed) says so with fos_state_usage_freed. */

#include <stdbool.h>
#include <stddef.h>
#include <stdint.h>

#define FOS_LITTLEFS_BLOCK_BYTES 4096u

typedef struct {
    uint32_t total;  /* bytes */
    uint32_t used;   /* bytes, as the last walk found them */
    uint32_t erased; /* blocks since that walk began */
    uint32_t freed;  /* moved by fos_state_usage_freed */
    bool known;
} fos_state_usage_t;

/* A walk is about to begin: returns what to hand fos_state_usage_walked. */
uint32_t fos_state_usage_walk(fos_state_usage_t *usage);
void fos_state_usage_walked(fos_state_usage_t *usage, uint32_t walk, size_t total, size_t used);
/* A block was erased. */
void fos_state_usage_erased(fos_state_usage_t *usage);
/* Room was given back: the next answer is a walk's. */
void fos_state_usage_freed(fos_state_usage_t *usage);
/* False: not known (well enough), walk. `*used` is never under the truth. */
bool fos_state_usage_get(const fos_state_usage_t *usage, size_t *total, size_t *used);

/* The bytes a file of `bytes` takes on LittleFS in whole blocks: 0 for one
 * small enough to lie in its folder's own block (`inline_max`), else its data
 * and the pointers each block after the first begins with (littlefs DESIGN.md,
 * "CTZ skip-lists"). */
size_t fos_littlefs_footprint(size_t bytes, size_t inline_max);

/* Whether a partition's first bytes of block 0 or 1 are a LittleFS
 * superblock's: "littlefs" at offset 8 (littlefs SPEC.md). `head` holds
 * FOS_LITTLEFS_HEAD_BYTES. */
#define FOS_LITTLEFS_HEAD_BYTES 16
bool fos_littlefs_superblock(const uint8_t *head);
