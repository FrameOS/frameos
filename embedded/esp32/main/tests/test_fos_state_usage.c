/* fos_state_usage.c against LittleFS itself, on a partition in RAM.
 * Built and run by backend/app/tasks/tests/test_esp32_state_fs.py. */
#include <assert.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>

#include "fos_state_usage.h"
#include "lfs.h"

#define BLOCK FOS_LITTLEFS_BLOCK_BYTES
#define BLOCKS 2048 /* 8 MB */
#define INLINE_MAX 512

static uint8_t *s_flash;
static fos_state_usage_t s_usage;

static int bd_read(const struct lfs_config *c, lfs_block_t block, lfs_off_t off, void *buffer, lfs_size_t size)
{
    (void)c;
    memcpy(buffer, s_flash + block * BLOCK + off, size);
    return 0;
}

static int bd_prog(const struct lfs_config *c, lfs_block_t block, lfs_off_t off, const void *buffer, lfs_size_t size)
{
    (void)c;
    memcpy(s_flash + block * BLOCK + off, buffer, size);
    return 0;
}

static int bd_erase(const struct lfs_config *c, lfs_block_t block)
{
    (void)c;
    memset(s_flash + block * BLOCK, 0xff, BLOCK);
    fos_state_usage_erased(&s_usage); /* what __wrap_littlefs_esp_part_erase does */
    return 0;
}

static int bd_sync(const struct lfs_config *c)
{
    (void)c;
    return 0;
}

/* As the firmware configures the component (its Kconfig defaults). */
static struct lfs_config s_config = {
    .read = bd_read, .prog = bd_prog, .erase = bd_erase, .sync = bd_sync,
    .read_size = 128, .prog_size = 128, .block_size = BLOCK, .block_count = BLOCKS,
    .block_cycles = 512, .cache_size = 512, .lookahead_size = 128,
};

static size_t used_now(lfs_t *lfs)
{
    lfs_ssize_t blocks = lfs_fs_size(lfs);
    assert(blocks > 0);
    return (size_t)blocks * BLOCK;
}

static void walk(lfs_t *lfs)
{
    uint32_t began = fos_state_usage_walk(&s_usage);
    fos_state_usage_walked(&s_usage, began, BLOCKS * BLOCK, used_now(lfs));
}

static void write_file(lfs_t *lfs, const char *name, size_t bytes)
{
    static uint8_t chunk[1024];
    memset(chunk, 'x', sizeof(chunk));
    lfs_file_t file;
    assert(lfs_file_open(lfs, &file, name, LFS_O_WRONLY | LFS_O_CREAT | LFS_O_TRUNC) == 0);
    for (size_t left = bytes; left > 0;) {
        size_t n = left < sizeof(chunk) ? left : sizeof(chunk);
        assert(lfs_file_write(lfs, &file, chunk, (lfs_size_t)n) == (lfs_ssize_t)n);
        left -= n;
    }
    assert(lfs_file_close(lfs, &file) == 0);
}

static void test_a_superblock_is_known(void)
{
    memset(s_flash, 0xff, 2 * BLOCK);
    assert(!fos_littlefs_superblock(s_flash));
    memset(s_flash, 0, BLOCK);
    assert(!fos_littlefs_superblock(s_flash));
    lfs_t lfs;
    assert(lfs_format(&lfs, &s_config) == 0);
    /* Either block may be the one a power cut leaves. */
    assert(fos_littlefs_superblock(s_flash) || fos_littlefs_superblock(s_flash + BLOCK));
}

static void test_a_files_cost_is_littlefs_own(void)
{
    lfs_t lfs;
    assert(lfs_format(&lfs, &s_config) == 0 && lfs_mount(&lfs, &s_config) == 0);
    const size_t sizes[] = {0, 1, 512, 513, 4096, 4097, 8188, 8189, 12280, 12281, 40000, 119000, 300001, 1500000};
    for (size_t i = 0; i < sizeof(sizes) / sizeof(sizes[0]); i++) {
        write_file(&lfs, "f", 0);
        size_t before = used_now(&lfs);
        write_file(&lfs, "f", sizes[i]);
        size_t cost = used_now(&lfs) - before;
        if (cost != fos_littlefs_footprint(sizes[i], INLINE_MAX)) {
            printf("%zu bytes: LittleFS took %zu, counted %zu\n", sizes[i], cost,
                   fos_littlefs_footprint(sizes[i], INLINE_MAX));
            abort();
        }
    }
    lfs_unmount(&lfs);
}

static void test_the_kept_figure_is_never_under(void)
{
    lfs_t lfs;
    assert(lfs_format(&lfs, &s_config) == 0 && lfs_mount(&lfs, &s_config) == 0);
    assert(lfs_mkdir(&lfs, "s") == 0);
    memset(&s_usage, 0, sizeof(s_usage));
    assert(!fos_state_usage_get(&s_usage, NULL, NULL));
    srand(7);
    int answered = 0, walked = 0;
    for (int i = 0; i < 3000; i++) {
        char name[24];
        snprintf(name, sizeof(name), "s/scene-%d.json", rand() % 60);
        if (rand() % 5 == 0) {
            if (lfs_remove(&lfs, name) == 0 && rand() % 2) fos_state_usage_freed(&s_usage);
        } else {
            write_file(&lfs, name, (size_t)(rand() % 40000));
        }
        size_t total = 0, used = 0, truth = used_now(&lfs);
        if (fos_state_usage_get(&s_usage, &total, &used)) {
            answered++;
            assert(total == BLOCKS * BLOCK);
            assert(used >= truth);
            /* A sixty-fourth is what the count may add to the last walk. */
            assert(used <= s_usage.used + total / 64);
        } else {
            walked++;
            walk(&lfs);
            assert(fos_state_usage_get(&s_usage, &total, &used) && used == truth);
        }
    }
    assert(answered > walked);
    lfs_unmount(&lfs);
}

static void test_room_given_back_during_a_walk_is_not_lost(void)
{
    memset(&s_usage, 0, sizeof(s_usage));
    uint32_t began = fos_state_usage_walk(&s_usage);
    fos_state_usage_freed(&s_usage);
    fos_state_usage_walked(&s_usage, began, BLOCKS * BLOCK, 40960);
    assert(!fos_state_usage_get(&s_usage, NULL, NULL));
    began = fos_state_usage_walk(&s_usage);
    fos_state_usage_erased(&s_usage); /* a write beside the walk counts on top */
    fos_state_usage_walked(&s_usage, began, BLOCKS * BLOCK, 40960);
    size_t used = 0;
    assert(fos_state_usage_get(&s_usage, NULL, &used) && used == 40960 + BLOCK);
}

int main(void)
{
    s_flash = malloc(BLOCKS * BLOCK);
    assert(s_flash != NULL);
    test_a_superblock_is_known();
    test_a_files_cost_is_littlefs_own();
    test_the_kept_figure_is_never_under();
    test_room_given_back_during_a_walk_is_not_lost();
    free(s_flash);
    printf("fos_state_usage: ok\n");
    return 0;
}
