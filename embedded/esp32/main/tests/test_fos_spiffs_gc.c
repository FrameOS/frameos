/*
 * Host test for fos_spiffs_gc.c, run against ESP-IDF's own SPIFFS sources
 * on a 1 MB partition in RAM laid out like the SenseCAP Indicator's /state
 * (256-byte pages, 4 KB blocks, the firmware's SPIFFS settings in
 * spiffs_shim/sdkconfig.h).
 *
 * Build and run (from embedded/esp32/, with an ESP-IDF checkout):
 *
 *   S=$IDF_PATH/components/spiffs
 *   cc -std=c11 -O2 -Imain -Imain/tests/spiffs_shim -I$S/include \
 *      -I$S/spiffs/src -D__real_SPIFFS_gc=SPIFFS_gc \
 *      main/fos_spiffs_gc.c main/tests/test_fos_spiffs_gc.c \
 *      $S/spiffs/src/spiffs_*.c -o /tmp/test_fos_spiffs_gc \
 *      && /tmp/test_fos_spiffs_gc
 *
 * (backend/app/tasks/tests/test_esp32_spiffs_gc.py does that in CI when it
 * finds ESP-IDF.) The firmware's linker sends SPIFFS_gc to the wrapper;
 * macOS's has no --wrap, so here the wrapper's __real_SPIFFS_gc is
 * SPIFFS_gc itself and the test calls the wrapper where esp_spiffs_gc would.
 *
 * The workload is the bench board's: five photos written once, then scene
 * uploads the way fos_scenes.c stores them (the combined payload, then one
 * file per scene, each through a temporary name and a rename, room asked
 * for as make_room does) with scene state written in between. The
 * same workload runs twice from the same image, with SPIFFS's collector
 * and with the wrapper.
 */
#include <stdbool.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>

#include "fos_spiffs_footprint.h"
#include "spiffs.h"
#include "spiffs_nucleus.h"

s32_t __wrap_SPIFFS_gc(spiffs *fs, u32_t size);

static int g_failures = 0;
static int g_checks = 0;

#define CHECK(cond, ...)                                                       \
    do {                                                                       \
        g_checks++;                                                            \
        if (!(cond)) {                                                         \
            g_failures++;                                                      \
            printf("FAIL %s:%d: ", __func__, __LINE__);                        \
            printf(__VA_ARGS__);                                               \
            printf("\n");                                                      \
        }                                                                      \
    } while (0)

void spiffs_api_lock(struct spiffs_t *fs) { (void)fs; }
void spiffs_api_unlock(struct spiffs_t *fs) { (void)fs; }

#define FLASH_SIZE (1024 * 1024)
#define BLOCK_SIZE 4096
#define PAGE_SIZE 256
#define BLOCKS (FLASH_SIZE / BLOCK_SIZE)

static u8_t g_flash[FLASH_SIZE];
static long g_block_erases[BLOCKS];
static long g_read_bytes = 0;

static s32_t hal_read(struct spiffs_t *fs, u32_t addr, u32_t size, u8_t *dst)
{
    (void)fs;
    memcpy(dst, g_flash + addr, size);
    g_read_bytes += size;
    return SPIFFS_OK;
}

/* NOR flash: a write only clears bits. */
static s32_t hal_write(struct spiffs_t *fs, u32_t addr, u32_t size, u8_t *src)
{
    (void)fs;
    for (u32_t i = 0; i < size; i++) g_flash[addr + i] &= src[i];
    return SPIFFS_OK;
}

static s32_t hal_erase(struct spiffs_t *fs, u32_t addr, u32_t size)
{
    (void)fs;
    memset(g_flash + addr, 0xff, size);
    g_block_erases[addr / BLOCK_SIZE]++;
    return SPIFFS_OK;
}

static spiffs g_fs;
static u8_t g_work[2 * PAGE_SIZE];
static u8_t g_fds[8 * sizeof(spiffs_fd)];
static u8_t g_cache[sizeof(spiffs_cache) + 8 * (sizeof(spiffs_cache_page) + PAGE_SIZE)];

static bool mount(void)
{
    spiffs_config cfg = {0};
    cfg.phys_size = FLASH_SIZE;
    cfg.phys_addr = 0;
    cfg.phys_erase_block = BLOCK_SIZE;
    cfg.log_block_size = BLOCK_SIZE;
    cfg.log_page_size = PAGE_SIZE;
    cfg.hal_read_f = hal_read;
    cfg.hal_write_f = hal_write;
    cfg.hal_erase_f = hal_erase;
    return SPIFFS_mount(&g_fs, &cfg, g_work, g_fds, sizeof(g_fds), g_cache, sizeof(g_cache),
                        NULL) == SPIFFS_OK;
}

typedef s32_t (*gc_fn)(spiffs *fs, u32_t size);

/* fos_scenes.c: room first (esp_spiffs_gc for the payload and 4 KB, up to
 * four times), then the payload to a temporary name, the old file out, and
 * the rename. esp_spiffs's open stamps the mtime, so that is here too. */
static bool write_file(gc_fn gc, const char *path, const char *tmp, const u8_t *data, size_t len)
{
    SPIFFS_remove(&g_fs, tmp);
    SPIFFS_clearerr(&g_fs);
    for (int round = 0; round < 4; round++) {
        if (gc(&g_fs, (u32_t)len + 4096) == SPIFFS_OK) break;
        SPIFFS_clearerr(&g_fs);
    }
    spiffs_file f = SPIFFS_open(&g_fs, tmp, SPIFFS_O_CREAT | SPIFFS_O_TRUNC | SPIFFS_O_WRONLY, 0);
    if (f < 0) {
        SPIFFS_clearerr(&g_fs);
        return false;
    }
    u8_t meta[SPIFFS_OBJ_META_LEN] = {1, 2, 3, 4};
    SPIFFS_fupdate_meta(&g_fs, f, meta);
    bool ok = true;
    for (size_t done = 0; ok && done < len;) {
        size_t chunk = len - done > 2048 ? 2048 : len - done;
        ok = SPIFFS_write(&g_fs, f, (void *)(data + done), (s32_t)chunk) == (s32_t)chunk;
        done += chunk;
    }
    SPIFFS_close(&g_fs, f);
    if (!ok) {
        SPIFFS_clearerr(&g_fs);
        SPIFFS_remove(&g_fs, tmp);
        SPIFFS_clearerr(&g_fs);
        return false;
    }
    SPIFFS_remove(&g_fs, path);
    SPIFFS_clearerr(&g_fs);
    if (SPIFFS_rename(&g_fs, tmp, path) != SPIFFS_OK) {
        SPIFFS_clearerr(&g_fs);
        return false;
    }
    return true;
}

/* The bench board's photos and scenes, in bytes (2026-10-26). */
static const size_t PHOTOS[] = {60587, 113163, 112775, 74953, 99664};
static const size_t SLOTS[] = {5020, 4408, 3212, 6050, 3529, 2861, 3472,
                               2972, 4533, 3803, 4664, 23974, 5741};
#define SLOT_COUNT (sizeof(SLOTS) / sizeof(SLOTS[0]))

static u8_t g_data[128 * 1024];

static void fresh_image_with_photos(void)
{
    memset(g_flash, 0xff, sizeof(g_flash));
    CHECK(!mount(), "a blank partition is not a file system yet");
    SPIFFS_clearerr(&g_fs);
    CHECK(SPIFFS_format(&g_fs) == SPIFFS_OK, "format");
    CHECK(mount(), "mount after format");
    for (size_t i = 0; i < sizeof(PHOTOS) / sizeof(PHOTOS[0]); i++) {
        char path[32];
        snprintf(path, sizeof(path), "/a/photos/p%zu.jpg", i);
        CHECK(write_file(SPIFFS_gc, path, "/a/.u", g_data, PHOTOS[i]), "photo %zu", i);
    }
    SPIFFS_unmount(&g_fs);
}

typedef struct {
    int failed_writes;
    long erases;
    long most_erases_on_one_block;
} run_result;

static run_result run_uploads(gc_fn gc, const u8_t *image, int uploads)
{
    memcpy(g_flash, image, sizeof(g_flash));
    memset(g_block_erases, 0, sizeof(g_block_erases));
    run_result result = {0};
    CHECK(mount(), "mount the photo image");
    size_t payload = 0;
    for (size_t i = 0; i < SLOT_COUNT; i++) payload += SLOTS[i];
    for (int upload = 0; upload < uploads; upload++) {
        if (!write_file(gc, "/scenes.json", "/scenes.json.tmp", g_data, payload)) {
            result.failed_writes++;
            continue;
        }
        for (size_t i = 0; i < SLOT_COUNT; i++) {
            char path[32];
            snprintf(path, sizeof(path), "/scene-%zu.json", i);
            if (!write_file(gc, path, "/scene-slot.tmp", g_data, SLOTS[i])) result.failed_writes++;
        }
        if (!write_file(gc, "/scene-index.json", "/scene-index.tmp", g_data, 730)) result.failed_writes++;
        SPIFFS_remove(&g_fs, "/scenes.json");
        SPIFFS_clearerr(&g_fs);
        for (int i = 0; i < 60; i++) {
            char path[32];
            snprintf(path, sizeof(path), "/st-%08x.json", i % 3);
            if (!write_file(gc, path, "/st.tmp", g_data, 40)) result.failed_writes++;
        }
    }
    SPIFFS_unmount(&g_fs);
    for (int b = 0; b < BLOCKS; b++) {
        result.erases += g_block_erases[b];
        if (g_block_erases[b] > result.most_erases_on_one_block) {
            result.most_erases_on_one_block = g_block_erases[b];
        }
    }
    return result;
}

static u8_t g_image[FLASH_SIZE];

static void test_scene_uploads_beside_photos(void)
{
    for (size_t i = 0; i < sizeof(g_data); i++) g_data[i] = (u8_t)(i * 31 + 7);
    fresh_image_with_photos();
    memcpy(g_image, g_flash, sizeof(g_image));

    const int uploads = 30;
    run_result stock = run_uploads(SPIFFS_gc, g_image, uploads);
    run_result wrapped = run_uploads(__wrap_SPIFFS_gc, g_image, uploads);
    printf("  SPIFFS's collector: %d failed writes, %ld erases, at most %ld on one block\n",
           stock.failed_writes, stock.erases, stock.most_erases_on_one_block);
    printf("  deleted blocks first: %d failed writes, %ld erases, at most %ld on one block\n",
           wrapped.failed_writes, wrapped.erases, wrapped.most_erases_on_one_block);
    /* The workload has to show the failure, or the next check proves nothing. */
    CHECK(stock.failed_writes > 0,
          "SPIFFS's collector no longer fails this workload: revisit fos_spiffs_gc.c");
    CHECK(wrapped.failed_writes == 0, "%d writes failed with deleted blocks erased first",
          wrapped.failed_writes);
    CHECK(wrapped.erases < stock.erases, "erases: %ld, SPIFFS alone %ld", wrapped.erases,
          stock.erases);
}

/* The reTerminal E1002's 20-scene set (2026-11-10): eleven slot sizes read off
 * the board, the other nine sharing what is left of the 389,616-byte push. */
static const size_t E1002_SCENES[] = {7682, 8218, 7007, 15370, 88903, 26641, 73893,
                                      40478, 35217, 1346, 12268, 8063, 8063, 8063,
                                      8063, 8063, 8063, 8063, 8063, 8068};
#define E1002_COUNT (sizeof(E1002_SCENES) / sizeof(E1002_SCENES[0]))
static u8_t g_big[400 * 1024];

static void remove_slots(void)
{
    for (int i = 0; i < 32; i++) {
        char path[32];
        snprintf(path, sizeof(path), "/scene-%d.json", i);
        if (SPIFFS_remove(&g_fs, path) != SPIFFS_OK) {
            SPIFFS_clearerr(&g_fs);
            break;
        }
    }
}

/* fos_scenes.c split_scenes: one file per scene through a temporary name,
 * the index, then the combined file goes. False on the first write that
 * fails (the store then removes every slot and loads the payload whole). */
static bool split(bool old_slots_first)
{
    if (old_slots_first) remove_slots();
    for (size_t i = 0; i < E1002_COUNT; i++) {
        char path[32];
        snprintf(path, sizeof(path), "/scene-%zu.json", i);
        if (!write_file(__wrap_SPIFFS_gc, path, "/scene-slot.tmp", g_big, E1002_SCENES[i])) {
            remove_slots();
            return false;
        }
    }
    bool ok = write_file(__wrap_SPIFFS_gc, "/scene-index.json", "/scene-index.tmp", g_big, 2400);
    SPIFFS_remove(&g_fs, "/scenes.json");
    SPIFFS_clearerr(&g_fs);
    return ok;
}

/* A set close to half the partition, pushed again over itself. The combined
 * payload is stored beside the set on flash (the old set stays until the new
 * one is whole), and the split then held the combined file, the new slots
 * and the old ones not yet replaced: out of room at the fifth scene, every
 * time, and the frame loaded the payload whole instead. The old slots are
 * redundant once the combined file is on flash: removed before the split,
 * the same push splits. */
static void test_a_big_set_pushed_over_itself_splits(void)
{
    for (size_t i = 0; i < sizeof(g_big); i++) g_big[i] = (u8_t)(i * 13 + 5);
    size_t payload = 21; /* the brackets and the commas */
    for (size_t i = 0; i < E1002_COUNT; i++) payload += E1002_SCENES[i];
    CHECK(payload == 389616, "the E1002's push was 389,616 bytes, this is %zu", payload);

    memset(g_flash, 0xff, sizeof(g_flash));
    CHECK(!mount(), "a blank partition is not a file system yet");
    SPIFFS_clearerr(&g_fs);
    CHECK(SPIFFS_format(&g_fs) == SPIFFS_OK, "format");
    CHECK(mount(), "mount after format");
    CHECK(write_file(__wrap_SPIFFS_gc, "/tz.json", "/tz.tmp", g_big, 1432), "tz.json");
    CHECK(write_file(__wrap_SPIFFS_gc, "/scenes.json", "/scenes.json.tmp", g_big, payload),
          "the first push fits an empty partition");
    CHECK(split(true), "and splits");
    /* The same set again, over the one on flash. */
    CHECK(write_file(__wrap_SPIFFS_gc, "/scenes.json", "/scenes.json.tmp", g_big, payload),
          "the push is stored beside the set");
    SPIFFS_unmount(&g_fs);
    memcpy(g_image, g_flash, sizeof(g_image));

    CHECK(mount(), "mount");
    /* The workload has to show the failure, or the next check proves nothing. */
    CHECK(!split(false), "in place, the split now fits: revisit split_scenes");
    SPIFFS_unmount(&g_fs);

    memcpy(g_flash, g_image, sizeof(g_flash));
    CHECK(mount(), "mount");
    CHECK(split(true), "with the old slots removed first, the push splits");
    spiffs_stat st;
    CHECK(SPIFFS_stat(&g_fs, "/scene-19.json", &st) == SPIFFS_OK && st.size == E1002_SCENES[19],
          "the last scene is whole");
    SPIFFS_clearerr(&g_fs);
    CHECK(SPIFFS_stat(&g_fs, "/scenes.json", &st) != SPIFFS_OK, "and the combined file is gone");
    SPIFFS_clearerr(&g_fs);
    SPIFFS_unmount(&g_fs);
}

/* Room already there: nothing is erased. */
static void test_nothing_erased_when_the_write_fits(void)
{
    fresh_image_with_photos();
    memset(g_block_erases, 0, sizeof(g_block_erases));
    CHECK(mount(), "mount");
    CHECK(__wrap_SPIFFS_gc(&g_fs, 30 * 1024) == SPIFFS_OK, "30 KB fits");
    long erases = 0;
    for (int b = 0; b < BLOCKS; b++) erases += g_block_erases[b];
    CHECK(erases == 0, "%ld blocks erased with the room already there", erases);
    SPIFFS_unmount(&g_fs);
}

static long erases_now(int *first, int *last)
{
    long erases = 0;
    if (first) *first = -1;
    for (int b = 0; b < BLOCKS; b++) {
        if (!g_block_erases[b]) continue;
        erases += g_block_erases[b];
        if (first && *first < 0) *first = b;
        if (last) *last = b;
    }
    return erases;
}

/* Room is made in one walk of the partition, which goes on from where the
 * last one stopped: SPIFFS_gc_quick, called once a block as this used to,
 * reads its way from block 0 past every live block for each one it erases
 * (48 of the 71 seconds a 529 KB set took to store on a 24 MB /state, the
 * reTerminal Sticky, 2026-11-18). */
static void test_room_is_made_in_one_walk(void)
{
    for (size_t i = 0; i < sizeof(g_big); i++) g_big[i] = (u8_t)(i * 13 + 5);
    memset(g_flash, 0xff, sizeof(g_flash));
    CHECK(!mount(), "a blank partition is not a file system yet");
    SPIFFS_clearerr(&g_fs);
    CHECK(SPIFFS_format(&g_fs) == SPIFFS_OK, "format");
    CHECK(mount(), "mount after format");
    /* Live files at the front, a big one behind them deleted: its blocks hold
     * nothing but deleted pages, and the partition is nearly out of erased ones. */
    CHECK(write_file(SPIFFS_gc, "/front", "/front.tmp", g_big, 150 * 1024), "front");
    CHECK(write_file(SPIFFS_gc, "/gone", "/gone.tmp", g_big, 380 * 1024), "the file to delete");
    CHECK(write_file(SPIFFS_gc, "/back", "/back.tmp", g_big, 150 * 1024), "back");
    CHECK(write_file(SPIFFS_gc, "/fill", "/fill.tmp", g_big, 150 * 1024), "fill");
    CHECK(SPIFFS_remove(&g_fs, "/gone") == SPIFFS_OK, "delete it");
    SPIFFS_unmount(&g_fs);
    memcpy(g_image, g_flash, sizeof(g_image));

    /* Room for 60 KB, then for 60 KB more. */
    CHECK(mount(), "mount");
    memset(g_block_erases, 0, sizeof(g_block_erases));
    g_read_bytes = 0;
    CHECK(__wrap_SPIFFS_gc(&g_fs, 60 * 1024) == SPIFFS_OK, "room for 60 KB");
    int first = 0, last = 0;
    long erased = erases_now(&first, &last);
    long walk_bytes = g_read_bytes;
    CHECK(erased >= 10, "%ld blocks erased: the image was to be short of erased blocks", erased);
    /* Every block looked at once at most, by its lookup entries alone. */
    long entry_bytes = (long)((BLOCK_SIZE / PAGE_SIZE - 1) * sizeof(spiffs_obj_id));
    CHECK(walk_bytes <= BLOCKS * entry_bytes + 4 * PAGE_SIZE, "%ld bytes read to erase %ld blocks", walk_bytes, erased);
    /* The write it made room for goes in without a collection of its own. */
    long before_write = erases_now(NULL, NULL);
    CHECK(write_file(SPIFFS_gc, "/new", "/new.tmp", g_big, 56 * 1024), "the 56 KB write");
    CHECK(erases_now(NULL, NULL) == before_write, "the write erased %ld more blocks",
          erases_now(NULL, NULL) - before_write);
    /* The next walk goes on behind the last block this one erased. */
    memset(g_block_erases, 0, sizeof(g_block_erases));
    CHECK(__wrap_SPIFFS_gc(&g_fs, 60 * 1024) == SPIFFS_OK, "room for 60 KB more");
    int next_first = 0, next_last = 0;
    CHECK(erases_now(&next_first, &next_last) >= 10, "the second walk erased too");
    CHECK(next_first > last, "the second walk began at block %d, the first ended at %d", next_first, last);
    SPIFFS_unmount(&g_fs);

    /* The same blocks through SPIFFS_gc_quick, one call each. */
    memcpy(g_flash, g_image, sizeof(g_flash));
    CHECK(mount(), "mount the image again");
    g_read_bytes = 0;
    for (long i = 0; i < erased; i++) CHECK(SPIFFS_gc_quick(&g_fs, 0) == SPIFFS_OK, "quick %ld", i);
    printf("  room for 60 KB (%ld blocks erased): %ld bytes read in one walk, %ld by SPIFFS_gc_quick a block\n", erased,
           walk_bytes, g_read_bytes);
    CHECK(g_read_bytes > 20 * walk_bytes, "one walk read %ld bytes, a quick collection a block %ld", walk_bytes,
          g_read_bytes);
    SPIFFS_unmount(&g_fs);
}

/* More than the partition holds: SPIFFS's answer comes back. */
static void test_too_big_is_still_full(void)
{
    fresh_image_with_photos();
    CHECK(mount(), "mount");
    CHECK(__wrap_SPIFFS_gc(&g_fs, FLASH_SIZE) == SPIFFS_ERR_FULL, "1 MB does not fit in 1 MB");
    SPIFFS_clearerr(&g_fs);
    SPIFFS_unmount(&g_fs);
}

/* Blocks half of whose pages are deleted, none of them all: pairs of small
 * files written one after the other, then one of each pair removed (a scene
 * rewritten beside one that stays). SPIFFS's own pick is the photos' blocks,
 * erased longest ago, with nothing deleted in them; the wrapper cleans the
 * half-deleted ones (the SenseCAP Indicator's /state, 2026-12-18). */
static size_t half_deleted_write(gc_fn gc, const u8_t *image)
{
    memcpy(g_flash, image, sizeof(g_flash));
    CHECK(mount(), "mount");
    size_t lo = 0, hi = 256 * 1024;
    u8_t *saved = malloc(FLASH_SIZE);
    memcpy(saved, g_flash, FLASH_SIZE);
    SPIFFS_unmount(&g_fs);
    /* The biggest file that goes in, each try from the same image. */
    while (hi - lo > 1024) {
        size_t mid = (lo + hi) / 2;
        memcpy(g_flash, saved, FLASH_SIZE);
        CHECK(mount(), "mount");
        bool ok = write_file(gc, "/s/big", "/s/big.tmp", g_big, mid);
        SPIFFS_unmount(&g_fs);
        if (ok) lo = mid; else hi = mid;
    }
    free(saved);
    return lo;
}

static void test_half_deleted_blocks_are_cleaned(void)
{
    fresh_image_with_photos();
    CHECK(mount(), "mount");
    /* Months of scenes coming and going: the blocks beside the photos erased
     * again and again, the photos' not, so SPIFFS's pick (erase age first)
     * is a photo's block. */
    for (int round = 0; round < 40; round++) {
        CHECK(write_file(__wrap_SPIFFS_gc, "/s/churn", "/s/churn.tmp", g_big, 64 * 1024), "churn %d", round);
        CHECK(SPIFFS_remove(&g_fs, "/s/churn") == SPIFFS_OK, "remove churn %d", round);
    }
    int pairs = 0;
    for (; pairs < 200; pairs++) {
        u32_t total = 0, used = 0;
        SPIFFS_info(&g_fs, &total, &used);
        if (used > total * 85 / 100) break;
        char path[32];
        snprintf(path, sizeof(path), "/s/a-%d", pairs);
        CHECK(write_file(__wrap_SPIFFS_gc, path, "/s/a.tmp", g_data, 1800), "a %d", pairs);
        snprintf(path, sizeof(path), "/s/b-%d", pairs);
        CHECK(write_file(__wrap_SPIFFS_gc, path, "/s/b.tmp", g_data, 1800), "b %d", pairs);
    }
    for (int i = 0; i < pairs; i++) {
        char path[32];
        snprintf(path, sizeof(path), "/s/a-%d", i);
        CHECK(SPIFFS_remove(&g_fs, path) == SPIFFS_OK, "remove a %d", i);
    }
    SPIFFS_unmount(&g_fs);
    memcpy(g_image, g_flash, sizeof(g_image));
    for (size_t i = 0; i < sizeof(g_big); i++) g_big[i] = (u8_t)(i * 13 + 5);

    size_t stock = half_deleted_write(SPIFFS_gc, g_image);
    size_t wrapped = half_deleted_write(__wrap_SPIFFS_gc, g_image);
    printf("  half-deleted blocks: the biggest write %zu KB with SPIFFS's collector, %zu KB with the wrapper\n",
           stock / 1024, wrapped / 1024);
    CHECK(wrapped >= stock + 64 * 1024, "the wrapper wrote %zu KB, SPIFFS alone %zu KB", wrapped / 1024,
          stock / 1024);
}

/* fos_scene_store.c write_parts: a file to its own name, "wb", 8 KB pieces,
 * room asked for it before the open or once the open let its old bytes go. */
static int g_failed_rooms = 0;
static bool store_write(bool room_after_open, const char *path, const u8_t *data, size_t len)
{
    for (int round = 0; !room_after_open && round < 4; round++) {
        if (__wrap_SPIFFS_gc(&g_fs, (u32_t)len + 4096) == SPIFFS_OK) break;
        g_failed_rooms++;
        SPIFFS_clearerr(&g_fs);
    }
    spiffs_file f = SPIFFS_open(&g_fs, path, SPIFFS_O_CREAT | SPIFFS_O_TRUNC | SPIFFS_O_WRONLY, 0);
    if (f < 0) {
        SPIFFS_clearerr(&g_fs);
        return false;
    }
    for (int round = 0; room_after_open && round < 4; round++) {
        if (__wrap_SPIFFS_gc(&g_fs, (u32_t)len + 4096) == SPIFFS_OK) break;
        g_failed_rooms++;
        SPIFFS_clearerr(&g_fs);
    }
    bool ok = true;
    for (size_t done = 0; ok && done < len;) {
        size_t chunk = len - done > 8192 ? 8192 : len - done;
        ok = SPIFFS_write(&g_fs, f, (void *)(data + done), (s32_t)chunk) == (s32_t)chunk;
        done += chunk;
    }
    SPIFFS_close(&g_fs, f);
    if (!ok) {
        SPIFFS_clearerr(&g_fs);
        SPIFFS_remove(&g_fs, path);
        SPIFFS_clearerr(&g_fs);
    }
    return ok;
}

/* Scenes put one after another, each a slot file and then the index twice
 * (its copy, then in place), until one does not go in. */
static int puts_until_full(bool room_after_open, const u8_t *image, int *failed_rooms)
{
    memcpy(g_flash, image, sizeof(g_flash));
    CHECK(mount(), "mount");
    g_failed_rooms = 0;
    int n = 0;
    for (; n < 400; n++) {
        char path[32];
        snprintf(path, sizeof(path), "/scene-%d.json", n);
        size_t index = 12 * 1024 + (size_t)n * 64;
        if (!store_write(room_after_open, path, g_big, SLOTS[n % (sizeof(SLOTS) / sizeof(SLOTS[0]))]) ||
            !store_write(room_after_open, "/scene-index.json.tmp", g_data, index) ||
            !store_write(room_after_open, "/scene-index.json", g_data, index)) {
            break;
        }
    }
    *failed_rooms = g_failed_rooms;
    SPIFFS_unmount(&g_fs);
    return n;
}

/* The index written again in place on a partition with no room left but
 * its own bytes: asked for before the open, the room is not there (the old
 * index is still live) and four collections come up short, each a walk and
 * ten blocks cleaned for nothing (6 s and four error lines on the SenseCAP
 * Indicator); asked once the open let the old bytes go, they are deleted
 * blocks, which the wrapper erases first. Then scenes put until one does not
 * go in, from the same image both ways (2026-12-18). */
static void test_a_file_written_again_has_its_own_room(void)
{
    const size_t index = 16 * 1024;
    fresh_image_with_photos();
    for (size_t i = 0; i < sizeof(g_big); i++) g_big[i] = (u8_t)(i * 7 + 3);
    CHECK(mount(), "mount");
    CHECK(store_write(false, "/scene-index.json", g_data, index), "the index");
    /* Filled until the store's question for the index is no: it would ask
     * room for its next copy beside this one. */
    for (int n = 0; n < 1000; n++) {
        u32_t total = 0, used = 0;
        SPIFFS_info(&g_fs, &total, &used);
        if (__wrap_SPIFFS_gc(&g_fs, (u32_t)index + 4096) != SPIFFS_OK) {
            SPIFFS_clearerr(&g_fs);
            printf("  filled with %d files: %u of %u used\n", n, used, total);
            break;
        }
        char path[32];
        snprintf(path, sizeof(path), "/f-%d", n);
        spiffs_file f = SPIFFS_open(&g_fs, path, SPIFFS_O_CREAT | SPIFFS_O_TRUNC | SPIFFS_O_WRONLY, 0);
        bool wrote = f >= 0 && SPIFFS_write(&g_fs, f, g_big, 1024) == 1024;
        SPIFFS_close(&g_fs, f);
        if (!wrote) {
            printf("  filler stopped at %d: %u of %u used\n", n, used, total);
            break;
        }
    }
    SPIFFS_unmount(&g_fs);
    memcpy(g_image, g_flash, sizeof(g_image));
    for (int after = 0; after < 2; after++) {
        memcpy(g_flash, g_image, sizeof(g_flash));
        CHECK(mount(), "mount");
        g_failed_rooms = 0;
        bool ok = store_write(after, "/scene-index.json", g_data, index);
        printf("  the index written again, room asked %s the open: %s, %d collections short\n",
               after ? "after" : "before", ok ? "written" : "NOT WRITTEN", g_failed_rooms);
        CHECK(ok || !after, "the index once the open let it go");
        CHECK(after ? g_failed_rooms == 0 : g_failed_rooms == 4, "%d collections short", g_failed_rooms);
        SPIFFS_unmount(&g_fs);
    }

    fresh_image_with_photos();
    memcpy(g_image, g_flash, sizeof(g_image));
    int short_before = 0, short_after = 0;
    int before = puts_until_full(false, g_image, &short_before);
    int after = puts_until_full(true, g_image, &short_after);
    printf("  scenes put beside the photos: %d with room asked before the open (%d collections short), "
           "%d after (%d short)\n", before, short_before, after, short_after);
    CHECK(after >= before && short_after < short_before, "%d and %d short, %d and %d scenes", short_before,
          short_after, before, after);
}

/* fos_spiffs_footprint.c, against this SPIFFS: what each file adds to the
 * partition's own `used`, at both page sizes the firmware uses (256 on the
 * 8 MB layout's 1 MB /state, 512 on the 32 MB one's). */
#define FOOTPRINT_MAX_PAGE 512
static u8_t g_fp_work[2 * FOOTPRINT_MAX_PAGE];
static u8_t g_fp_fds[4 * sizeof(spiffs_fd)];
static u8_t g_fp_cache[sizeof(spiffs_cache) + 4 * (sizeof(spiffs_cache_page) + FOOTPRINT_MAX_PAGE)];

static void footprint_at(u32_t page)
{
    static const size_t sizes[] = {0, 1, 250, 251, 252, 502, 503, 1000, 5000, 25000, 25853, 25854,
                                   26000, 60000, 59000, 117000, 120000, 200000};
    memset(g_flash, 0xff, sizeof(g_flash));
    spiffs fs;
    spiffs_config cfg = {0};
    cfg.phys_size = FLASH_SIZE;
    cfg.phys_erase_block = BLOCK_SIZE;
    cfg.log_block_size = BLOCK_SIZE;
    cfg.log_page_size = page;
    cfg.hal_read_f = hal_read;
    cfg.hal_write_f = hal_write;
    cfg.hal_erase_f = hal_erase;
    SPIFFS_mount(&fs, &cfg, g_fp_work, g_fp_fds, sizeof(g_fp_fds), g_fp_cache, sizeof(g_fp_cache), NULL);
    SPIFFS_unmount(&fs);
    CHECK(SPIFFS_format(&fs) == SPIFFS_OK, "format at %u", (unsigned)page);
    CHECK(SPIFFS_mount(&fs, &cfg, g_fp_work, g_fp_fds, sizeof(g_fp_fds), g_fp_cache, sizeof(g_fp_cache),
                       NULL) == SPIFFS_OK, "mount at %u", (unsigned)page);
    static u8_t body[200000];
    memset(body, 'x', sizeof(body));
    for (size_t i = 0; i < sizeof(sizes) / sizeof(sizes[0]); i++) {
        char name[32];
        snprintf(name, sizeof(name), "scene-%u.json", (unsigned)i);
        u32_t total = 0, before = 0, after = 0;
        SPIFFS_info(&fs, &total, &before);
        spiffs_file f = SPIFFS_open(&fs, name, SPIFFS_O_CREAT | SPIFFS_O_TRUNC | SPIFFS_O_WRONLY, 0);
        CHECK(f >= 0, "open %s", name);
        for (size_t done = 0; done < sizes[i];) {
            size_t chunk = sizes[i] - done > 2048 ? 2048 : sizes[i] - done;
            SPIFFS_write(&fs, f, body + done, (s32_t)chunk);
            done += chunk;
        }
        SPIFFS_close(&fs, f);
        SPIFFS_info(&fs, &total, &after);
        size_t expected = fos_spiffs_footprint(sizes[i], page, SPIFFS_OBJ_NAME_LEN, SPIFFS_OBJ_META_LEN);
        CHECK(after - before == expected, "%u-byte file at %u-byte pages: SPIFFS used +%u, footprint %u",
              (unsigned)sizes[i], (unsigned)page, (unsigned)(after - before), (unsigned)expected);
        SPIFFS_remove(&fs, name);
    }
    SPIFFS_unmount(&fs);
}

static void test_footprint_is_what_spiffs_counts(void)
{
    footprint_at(256);
    footprint_at(512);
}

int main(void)
{
    test_nothing_erased_when_the_write_fits();
    test_room_is_made_in_one_walk();
    test_too_big_is_still_full();
    test_half_deleted_blocks_are_cleaned();
    test_a_file_written_again_has_its_own_room();
    test_scene_uploads_beside_photos();
    test_a_big_set_pushed_over_itself_splits();
    test_footprint_is_what_spiffs_counts();
    printf("%d checks, %d failures\n", g_checks, g_failures);
    return g_failures == 0 ? 0 : 1;
}
