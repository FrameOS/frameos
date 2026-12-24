#pragma once

/* A SPIFFS partition read where it lies, with no SPIFFS: the files a frame
 * from before LittleFS left on /state, for the one move across
 * (fos_state_migrate.h). It reads what ESP-IDF's SPIFFS wrote with this
 * firmware's settings (256-byte pages in 4096-byte blocks, 16-bit ids, names
 * of 32 bytes, 4 bytes of metadata, the magic that knows the partition's
 * length) and writes nothing. Pure: the flash is a function. Host test:
 * tests/test_fos_spiffs_read.c, against SPIFFS's own code. */

#include <stdbool.h>
#include <stdint.h>

#define FOS_SPIFFS_PAGE 256u
#define FOS_SPIFFS_BLOCK 4096u
#define FOS_SPIFFS_NAME 32u

/* 0 when `len` bytes at `offset` were read into `out`. */
typedef int (*fos_spiffs_flash_fn)(void *ctx, uint32_t offset, void *out, uint32_t len);

typedef struct {
    fos_spiffs_flash_fn read;
    void *ctx;
    uint32_t size; /* the partition's, in bytes */
} fos_spiffs_t;

typedef struct {
    uint16_t page; /* its header's page */
    uint16_t id;
    uint32_t size;
    char name[FOS_SPIFFS_NAME + 1];
    /* The index page read last, so a file read in order looks each up once. */
    uint16_t index_span, index_page;
} fos_spiffs_file_t;

/* Whether the partition holds a SPIFFS of this length: most of the blocks
 * looked at say so. 0 or 1, or -1 when the flash was not read. */
int fos_spiffs_present(const fos_spiffs_t *fs);

/* The next file at or after page `*cursor` (0 to begin; moved past it):
 * 1 with `file` filled in, 0 when there is none, -1 when the flash was not
 * read. A file SPIFFS was still writing or removing is passed over. Where
 * two have one name (SPIFFS after a write that failed), the first is the one
 * SPIFFS opens after a mount. */
int fos_spiffs_next(const fos_spiffs_t *fs, uint32_t *cursor, fos_spiffs_file_t *file);

/* Up to `len` bytes of the file from `offset`: how many (0 at its end), or
 * -1 when the flash was not read or the file's pages do not hold together. */
int32_t fos_spiffs_read(const fos_spiffs_t *fs, fos_spiffs_file_t *file, uint32_t offset, void *out, uint32_t len);
