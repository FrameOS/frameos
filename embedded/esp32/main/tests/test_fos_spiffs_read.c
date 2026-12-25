/*
 * Host test for fos_spiffs_read.c: what it reads of a partition is what
 * SPIFFS itself reads of it. ESP-IDF's SPIFFS, built for the host with the
 * firmware's settings (tests/spiffs_shim/sdkconfig.h), writes a 1 MB
 * partition in memory through a few thousand random creates, rewrites,
 * appends, removals and collections; at each stop the reader lists the same
 * files with the same bytes. Then the same after power cuts in the middle
 * of a write (what SPIFFS mounts and reads afterwards, the reader reads the
 * same way or leaves out), and what is no SPIFFS is not taken for one.
 *
 * Build and run (from the repository's root, IDF_PATH set):
 *
 *   S=$IDF_PATH/components/spiffs
 *   cc -std=gnu11 -O2 -w -Iembedded/esp32/main/tests/spiffs_shim -I$S/include -I$S/spiffs/src \
 *      -Iembedded/esp32/main embedded/esp32/main/fos_spiffs_read.c \
 *      embedded/esp32/main/tests/test_fos_spiffs_read.c \
 *      $S/spiffs/src/spiffs_nucleus.c $S/spiffs/src/spiffs_cache.c $S/spiffs/src/spiffs_check.c \
 *      $S/spiffs/src/spiffs_gc.c $S/spiffs/src/spiffs_hydrogen.c \
 *      -o /tmp/test_fos_spiffs_read && /tmp/test_fos_spiffs_read
 *
 * (.github/workflows/e2e-docker.yml runs exactly that in CI.)
 */
#include <setjmp.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>

#include "spiffs.h"

#include "fos_spiffs_read.h"

#define SIZE (1024u * 1024u)

static uint8_t flash[SIZE];
static spiffs fs;
static uint32_t page_size = 256; /* 512 on the 32 MB layout */
static uint8_t work[2 * 512], fds[32 * 8 * 8], cache[(512 + 32) * 8 + 64];
static int failures = 0, checks = 0, phase = 0, round_now = 0, whole = 0;

/* Power: after `cut_after` more writes or erases, the next one is left half
 * done and the run jumps out. */
static long cut_after = -1;
static jmp_buf cut;

void spiffs_api_lock(struct spiffs_t *f) { (void)f; }
void spiffs_api_unlock(struct spiffs_t *f) { (void)f; }

static s32_t hal_read(struct spiffs_t *f, u32_t addr, u32_t size, u8_t *dst)
{
    (void)f;
    if (addr > SIZE || size > SIZE - addr) return -1; /* SPIFFS after a cut, with no check run */
    memcpy(dst, flash + addr, size);
    return 0;
}

static s32_t hal_write(struct spiffs_t *f, u32_t addr, u32_t size, u8_t *src)
{
    (void)f;
    if (addr > SIZE || size > SIZE - addr) return -1;
    u32_t whole = size;
    if (cut_after == 0) whole = size / 2;
    for (u32_t i = 0; i < whole; i++) flash[addr + i] &= src[i];
    if (cut_after == 0) longjmp(cut, 1);
    if (cut_after > 0) cut_after--;
    return 0;
}

static s32_t hal_erase(struct spiffs_t *f, u32_t addr, u32_t size)
{
    (void)f;
    if (addr > SIZE || size > SIZE - addr) return -1;
    if (cut_after == 0) {
        memset(flash + addr, 0xFF, size / 2);
        longjmp(cut, 1);
    }
    if (cut_after > 0) cut_after--;
    memset(flash + addr, 0xFF, size);
    return 0;
}

static s32_t mount(void)
{
    spiffs_config cfg = {0};
    cfg.hal_read_f = hal_read;
    cfg.hal_write_f = hal_write;
    cfg.hal_erase_f = hal_erase;
    cfg.phys_size = SIZE;
    cfg.phys_addr = 0;
    cfg.phys_erase_block = 4096;
    cfg.log_block_size = 4096;
    cfg.log_page_size = page_size;
    return SPIFFS_mount(&fs, &cfg, work, fds, sizeof(fds), cache, sizeof(cache), NULL);
}

static int flash_read(void *ctx, uint32_t offset, void *out, uint32_t len)
{
    (void)ctx;
    if (offset > SIZE || len > SIZE - offset) return -1;
    memcpy(out, flash + offset, len);
    return 0;
}

static fos_spiffs_t reader = {flash_read, NULL, SIZE, 256};

static uint64_t seed = 0x2545F4914F6CDD1Dull;
static uint32_t next(void)
{
    seed ^= seed << 13;
    seed ^= seed >> 7;
    seed ^= seed << 17;
    return (uint32_t)(seed >> 11);
}

static void fail(const char *what, const char *name)
{
    failures++;
    if (failures <= 20) printf("FAIL %s: %s (phase %d, round %d)\n", what, name, phase, round_now);
}

static uint8_t theirs[SIZE], ours[SIZE];

/* Every name the run can make. */
#define SHAPES 6
#define NUMBERS 60u
static const char *const shapes[SHAPES] = {"/scene-%u.json", "/a/photos/p%u.jpg", "/state-%u.json", "/a/d%u/.k", "/s%u", "/a/a-long-folder-name/f%u.bin"};



/* What SPIFFS reads of a name just after a mount, as a boot does: of two
 * files with one name (it leaves such after a write that failed) it opens
 * the first from where it last looked, and a mount looks from the start.
 * The file's length into `theirs`, or -1 when SPIFFS has no such file or
 * does not read it whole. */
static int32_t spiffs_reads(const char *name)
{
    SPIFFS_unmount(&fs);
    if (mount() != 0) return -1;
    spiffs_stat stat;
    spiffs_file fd = SPIFFS_open(&fs, name, SPIFFS_RDONLY, 0);
    if (fd < 0) return -1;
    if (SPIFFS_fstat(&fs, fd, &stat) != 0 || stat.size > SIZE) {
        SPIFFS_close(&fs, fd);
        return -1;
    }
    s32_t got = stat.size > 0 ? SPIFFS_read(&fs, fd, theirs, (s32_t)stat.size) : 0;
    SPIFFS_close(&fs, fd);
    return got == (s32_t)stat.size ? got : -1;
}

/* Every file SPIFFS reads is listed by the reader with the same bytes, and
 * (`exact`) the reader lists no name SPIFFS has not. */
static void same_as_spiffs(int exact)
{
    static char seen[SHAPES][NUMBERS];
    memset(seen, 0, sizeof(seen));
    uint32_t cursor = 0;
    fos_spiffs_file_t file;
    int result;
    while ((result = fos_spiffs_next(&reader, &cursor, &file)) == 1) {
        checks++;
        int shape = -1;
        unsigned number = 0;
        for (int i = 0; i < SHAPES && shape < 0; i++) {
            for (unsigned n = 0; n < NUMBERS; n++) {
                char name[33];
                snprintf(name, 32, shapes[i], n);
                if (strcmp(name, file.name) == 0) {
                    shape = i;
                    number = n;
                    break;
                }
            }
        }
        if (shape < 0) {
            if (exact) fail("the reader lists a name nobody wrote", file.name);
            continue;
        }
        if (seen[shape][number]) continue; /* a second file of the name: SPIFFS opens the first */
        seen[shape][number] = 1;
        int32_t size = spiffs_reads(file.name);
        if (size < 0) {
            /* SPIFFS lists it and stops reading it at a page that is not
             * the file's (it leaves such after a write there was no room
             * for): the reader has to stop too. */
            uint32_t done = 0;
            int32_t n = 0;
            while (done < file.size && (n = fos_spiffs_read(&reader, &file, done, ours, 4096)) > 0) done += (uint32_t)n;
            if (exact && n >= 0 && file.size > 0) fail("the reader reads a file SPIFFS does not", file.name);
            continue;
        }
        if (file.size != (uint32_t)size) {
            fail("another size", file.name);
            continue;
        }
        /* In pieces of odd lengths, as the migration reads. */
        uint32_t done = 0;
        int32_t n = 0;
        while (done < file.size && (n = fos_spiffs_read(&reader, &file, done, ours + done, 1 + next() % 5000)) > 0) done += (uint32_t)n;
        whole++;
        if (n < 0 || done != file.size || memcmp(ours, theirs, file.size) != 0) fail("other bytes", file.name);
    }
    checks++;
    if (result != 0) fail("the listing stopped", "");
    for (int shape = 0; shape < SHAPES; shape++) {
        for (unsigned n = 0; n < NUMBERS; n++) {
            char name[33];
            snprintf(name, 32, shapes[shape], n);
            if (!seen[shape][n] && spiffs_reads(name) >= 0) fail("the reader misses a file SPIFFS reads", name);
        }
    }
}

static void random_name(char *name)
{
    snprintf(name, 32, shapes[next() % SHAPES], next() % NUMBERS);
}

static void one_op(void)
{
    char name[33];
    random_name(name);
    static uint8_t data[70000];
    uint32_t len = next() % 4 == 0 ? next() % 70000 : next() % 3000;
    if (next() % 16 == 0) len = 0;
    for (uint32_t i = 0; i < len; i++) data[i] = (uint8_t)next();
    switch (next() % 8) {
    case 0:
    case 1:
    case 2: {
        spiffs_file fd = SPIFFS_open(&fs, name, SPIFFS_CREAT | SPIFFS_TRUNC | SPIFFS_WRONLY, 0);
        if (fd >= 0) {
            SPIFFS_write(&fs, fd, data, (s32_t)len);
            SPIFFS_close(&fs, fd);
        }
        break;
    }
    case 3: {
        spiffs_file fd = SPIFFS_open(&fs, name, SPIFFS_CREAT | SPIFFS_APPEND | SPIFFS_WRONLY, 0);
        if (fd >= 0) {
            SPIFFS_write(&fs, fd, data, (s32_t)(len % 2000));
            SPIFFS_close(&fs, fd);
        }
        break;
    }
    case 4: {
        /* A write in the middle of a file that is there. */
        spiffs_file fd = SPIFFS_open(&fs, name, SPIFFS_RDWR, 0);
        if (fd >= 0) {
            spiffs_stat stat;
            if (SPIFFS_fstat(&fs, fd, &stat) == 0 && stat.size > 0) {
                SPIFFS_lseek(&fs, fd, (s32_t)(next() % stat.size), SPIFFS_SEEK_SET);
                SPIFFS_write(&fs, fd, data, (s32_t)(len % 700));
            }
            SPIFFS_close(&fs, fd);
        }
        break;
    }
    case 5:
    case 6:
        SPIFFS_remove(&fs, name);
        break;
    default: {
        char other[33];
        random_name(other);
        if (next() % 2 == 0) SPIFFS_rename(&fs, name, other);
        else SPIFFS_gc(&fs, 4096 * (1 + next() % 8));
        break;
    }
    }
}

static int run(void)
{
    reader.page = page_size;
    phase = 0;
    cut_after = -1;
    memset(&fs, 0, sizeof(fs));
    /* What is no SPIFFS. */
    memset(flash, 0xFF, SIZE);
    checks++;
    if (fos_spiffs_present(&reader) != 0) fail("an erased partition taken for SPIFFS", "");
    for (uint32_t i = 0; i < SIZE; i++) flash[i] = (uint8_t)next();
    memcpy(flash + 8, "littlefs", 8);
    checks++;
    if (fos_spiffs_present(&reader) != 0) fail("noise taken for SPIFFS", "");
    uint32_t cursor = 0;
    fos_spiffs_file_t stray;
    int n = 0;
    while (fos_spiffs_next(&reader, &cursor, &stray) == 1 && n < 100000) {
        uint32_t done = 0;
        int32_t got;
        while ((got = fos_spiffs_read(&reader, &stray, done, ours, 4096)) > 0) done += (uint32_t)got;
        n++;
    }
    checks++;
    if (n >= 100000) fail("noise read without end", "");

    memset(flash, 0xFF, SIZE);
    mount();
    SPIFFS_unmount(&fs);
    if (SPIFFS_format(&fs) != 0 || mount() != 0) {
        printf("FAIL: SPIFFS did not format on the host\n");
        return 1;
    }
    checks++;
    if (fos_spiffs_present(&reader) != 1) fail("a fresh SPIFFS not seen", "");
    same_as_spiffs(1);

    phase = 1;
    for (int round = 0; round < 60; round++) {
        round_now = round;
        for (int op = 0; op < 60; op++) one_op();
        same_as_spiffs(1);
        checks++;
        if (fos_spiffs_present(&reader) != 1) fail("a used SPIFFS not seen", "");
    }

    /* Power cuts: the write under way is left half done, SPIFFS mounts what
     * is there, and what it reads the reader reads. */
    phase = 2;
    for (int round = 0; round < 300; round++) {
        round_now = round;
        cut_after = 1 + (long)(next() % 400);
        if (setjmp(cut) == 0) {
            for (int op = 0; op < 40; op++) one_op();
        }
        cut_after = -1;
        memset(&fs, 0, sizeof(fs));
        checks++;
        if (fos_spiffs_present(&reader) != 1) fail("a SPIFFS cut off not seen", "");
        if (mount() != 0) {
            fail("SPIFFS did not mount after a cut", "");
            break;
        }
        same_as_spiffs(0);
    }

    return 0;
}

int main(void)
{
    for (page_size = 256; page_size <= 512; page_size *= 2) {
        if (run() != 0) return 1;
    }
    printf("%d checks, %d files read as SPIFFS reads them, %d failures\n", checks, whole, failures);
    return failures == 0 ? 0 : 1;
}
