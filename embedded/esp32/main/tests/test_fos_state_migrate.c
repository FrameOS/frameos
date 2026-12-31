/*
 * Host test for fos_state_migrate.c: a /state that ESP-IDF's SPIFFS wrote
 * comes out as the LittleFS the image links, file for file, whatever write
 * the power went at.
 *
 * SPIFFS (built for the host with the firmware's settings, tests/spiffs_shim)
 * fills a partition in memory as a frame does: slot files, the index, scene
 * state, assets in folders, an empty folder, an empty file, a big one. Then
 * the frame "boots" as fos_state_fs.c mounts: a move under way first, else
 * LittleFS when the partition holds one, else the move. The power is cut at
 * each write and erase of the move in turn (and at random later ones); the
 * boots after it have to end with every file on LittleFS under its new name,
 * byte for byte, and nothing else there. LittleFS writing to a block the
 * SPIFFS still holds is a failure where it happens.
 *
 * The layouts: the 8 MB one's 1 MB with 64 KB of flash beside it (and over
 * the spare slot when it is too full), the 16 MB one's 8 MB and the 32 MB
 * one's 24 MB (512-byte pages) with 56 KB. Then partitions filled at random
 * to the brim: a move that says it fits leaves nothing behind, one that says
 * it does not has written nothing.
 *
 * Build and run (from the repository's root, IDF_PATH set, after a
 * firmware build fetched the LittleFS component):
 *
 *   S=$IDF_PATH/components/spiffs
 *   L=embedded/esp32/managed_components/joltwallet__littlefs/src/littlefs
 *   cc -std=gnu11 -O2 -w -DLFS_NO_ERROR -DLFS_NO_WARN -DLFS_NO_DEBUG -Iembedded/esp32/main -Iembedded/esp32/main/tests/spiffs_shim \
 *      -I$S/include -I$S/spiffs/src -I$L \
 *      embedded/esp32/main/fos_state_migrate.c embedded/esp32/main/fos_spiffs_read.c \
 *      embedded/esp32/main/fos_state_usage.c embedded/esp32/main/tests/test_fos_state_migrate.c \
 *      $S/spiffs/src/spiffs_nucleus.c $S/spiffs/src/spiffs_cache.c $S/spiffs/src/spiffs_check.c \
 *      $S/spiffs/src/spiffs_gc.c $S/spiffs/src/spiffs_hydrogen.c $L/lfs.c $L/lfs_util.c \
 *      -o /tmp/test_fos_state_migrate && /tmp/test_fos_state_migrate
 *
 * With a file's name it moves that instead: 1 MB of /state off a board.
 *
 * (.github/workflows/e2e-docker.yml runs exactly that in CI.)
 */
#include <setjmp.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/wait.h>
#include <unistd.h>

#include "lfs.h"
#include "spiffs.h"

#include "fos_state_migrate.h"
#include "fos_state_usage.h"

#define MB (1024u * 1024u)
#define STATE_MAX (24u * MB)
#define SPARE (3520u * 1024u)
#define GAP (64u * 1024u)
#define BLOCK 4096u
#define MAX_FILES 1200

static uint32_t STATE = MB, page_size = 256;
static uint8_t state[STATE_MAX], spare[SPARE], state_before[STATE_MAX], spare_before[SPARE];
static int failures = 0, checks = 0;

static uint64_t seed = 0x9E3779B97F4A7C15ull;
static uint32_t next(void)
{
    seed ^= seed << 13;
    seed ^= seed >> 7;
    seed ^= seed << 17;
    return (uint32_t)(seed >> 11);
}

static void check(int ok, const char *what, const char *name)
{
    checks++;
    if (ok) return;
    failures++;
    if (failures <= 25) printf("FAIL %s: %s\n", what, name);
}

/* ------------------------------------------------------------ the power */

static long ops = 0, cut_at = -1;
static jmp_buf cut;

/* A write or an erase of the move: counted, and the one the power goes at
 * is left half done (an erase half done holds anything). */
static void flash_write(uint8_t *flash, uint32_t offset, const uint8_t *data, uint32_t len)
{
    if (ops++ == cut_at) {
        for (uint32_t i = 0; i < len / 2; i++) flash[offset + i] &= data[i];
        longjmp(cut, 1);
    }
    for (uint32_t i = 0; i < len; i++) flash[offset + i] &= data[i];
}

static void flash_erase(uint8_t *flash, uint32_t offset)
{
    if (ops++ == cut_at) {
        for (uint32_t i = 0; i < BLOCK; i++) flash[offset + i] |= (uint8_t)next();
        longjmp(cut, 1);
    }
    memset(flash + offset, 0xFF, BLOCK);
}

/* ---------------------------------------------------------------- SPIFFS */

static spiffs sfs;
static uint8_t s_work[2 * 512], s_fds[32 * 8 * 8], s_cache[(512 + 32) * 8 + 64];

void spiffs_api_lock(struct spiffs_t *f) { (void)f; }
void spiffs_api_unlock(struct spiffs_t *f) { (void)f; }

static s32_t s_read(struct spiffs_t *f, u32_t addr, u32_t size, u8_t *dst)
{
    (void)f;
    memcpy(dst, state + addr, size);
    return 0;
}

static s32_t s_write(struct spiffs_t *f, u32_t addr, u32_t size, u8_t *src)
{
    (void)f;
    for (u32_t i = 0; i < size; i++) state[addr + i] &= src[i];
    return 0;
}

static s32_t s_erase(struct spiffs_t *f, u32_t addr, u32_t size)
{
    (void)f;
    memset(state + addr, 0xFF, size);
    return 0;
}

static s32_t spiffs_mount_now(void)
{
    spiffs_config cfg = {0};
    cfg.hal_read_f = s_read;
    cfg.hal_write_f = s_write;
    cfg.hal_erase_f = s_erase;
    cfg.phys_size = STATE;
    cfg.phys_erase_block = BLOCK;
    cfg.log_block_size = BLOCK;
    cfg.log_page_size = page_size;
    return SPIFFS_mount(&sfs, &cfg, s_work, s_fds, sizeof(s_fds), s_cache, sizeof(s_cache), NULL);
}

/* What the frame had: a SPIFFS name and its bytes. */
typedef struct {
    char name[33];
    uint8_t *data;
    uint32_t size;
} had_t;
static had_t had[MAX_FILES];
static int had_count = 0;

/* False, and nothing of it there, when SPIFFS has no room for it. */
static bool try_put(const char *name, uint32_t size)
{
    had_t *file = &had[had_count];
    snprintf(file->name, sizeof(file->name), "%s", name);
    file->size = size;
    file->data = malloc(size + 1);
    for (uint32_t i = 0; i < size; i++) file->data[i] = (uint8_t)next();
    /* SPIFFS takes a write it has just enough free pages for and then has
     * none for the file's index: the firmware collects ahead of a write
     * (fos_spiffs_gc.c), and so does another try here. */
    bool taken = false;
    for (int tries = 0; tries < 8 && !taken; tries++) {
        spiffs_file fd = SPIFFS_open(&sfs, name, SPIFFS_CREAT | SPIFFS_TRUNC | SPIFFS_WRONLY, 0);
        taken = fd >= 0 && (size == 0 || SPIFFS_write(&sfs, fd, file->data, (s32_t)size) == (s32_t)size);
        if (fd >= 0 && SPIFFS_close(&sfs, fd) != 0) taken = false;
        if (!taken) {
            SPIFFS_remove(&sfs, name);
            SPIFFS_gc(&sfs, size * 2 + 8192);
        }
    }
    if (!taken) {
        free(file->data);
        return false;
    }
    had_count++;
    return true;
}

static void put(const char *name, uint32_t size)
{
    if (try_put(name, size)) return;
    printf("FAIL: SPIFFS did not take %s (%d)\n", name, (int)SPIFFS_errno(&sfs));
    exit(1);
}

static void fresh_spiffs(void)
{
    for (int i = 0; i < had_count; i++) free(had[i].data);
    had_count = 0;
    memset(state, 0xFF, STATE);
    spiffs_mount_now();
    SPIFFS_unmount(&sfs);
    if (SPIFFS_format(&sfs) != 0 || spiffs_mount_now() != 0) {
        printf("FAIL: SPIFFS did not format on the host\n");
        exit(1);
    }
}

/* A frame's /state: scenes rewritten a few times, so the pages lie about. */
static void a_frame(int scenes, int assets, uint32_t big)
{
    fresh_spiffs();
    char name[40];
    for (int round = 0; round < 3; round++) {
        had_count = 0;
        if (big > 0) put("/a/big.bin", big);
        put("/scenes-index.json", 600 + next() % 3000);
        for (int i = 0; i < scenes; i++) {
            snprintf(name, sizeof(name), "/scene-%d.json", i * 3 + round);
            put(name, 200 + next() % 6000);
        }
        for (int i = 0; i < scenes / 3; i++) {
            snprintf(name, sizeof(name), "/state-%08x.json", (unsigned)(i * 2654435761u));
            put(name, next() % 400);
        }
        put("/a/books/.k", 0);
        put("/a/empty/.k", 0);
        put("/a/note.txt", 0);
        put("/a/photos/a/deep/one/x.bin", 3000);
        for (int i = 0; i < assets; i++) {
            snprintf(name, sizeof(name), "/a/photos/p%d.jpg", i);
            put(name, 10000 + next() % 60000);
        }
        if (round < 2) {
            for (int i = 0; i < had_count; i++) {
                SPIFFS_remove(&sfs, had[i].name);
                free(had[i].data);
            }
        }
    }
    SPIFFS_unmount(&sfs);
}

/* ------------------------------------------------- LittleFS and the move */

static lfs_t lfs;
static lfs_file_t open_file;
static fos_migrate_t move;
static int mounted = 0, warned = 0;

static int bd_read(const struct lfs_config *c, lfs_block_t block, lfs_off_t off, void *buffer, lfs_size_t size)
{
    (void)c;
    memcpy(buffer, state + block * BLOCK + off, size);
    return 0;
}

static int bd_prog(const struct lfs_config *c, lfs_block_t block, lfs_off_t off, const void *buffer, lfs_size_t size)
{
    (void)c;
    check(!fos_state_migrate_holds(&move, block), "LittleFS writes where the SPIFFS still is", "");
    flash_write(state, block * BLOCK + off, buffer, size);
    return 0;
}

static int bd_erase(const struct lfs_config *c, lfs_block_t block)
{
    (void)c;
    if (fos_state_migrate_holds(&move, block)) return LFS_ERR_CORRUPT; /* as fos_state_fs.c's wrap */
    flash_erase(state, block * BLOCK);
    return 0;
}

static int bd_sync(const struct lfs_config *c)
{
    (void)c;
    return 0;
}

/* As the firmware configures the component (its Kconfig defaults). */
static struct lfs_config lfs_config_now = {
    .read = bd_read, .prog = bd_prog, .erase = bd_erase, .sync = bd_sync,
    .read_size = 128, .prog_size = 128, .block_size = BLOCK, .block_count = 0,
    .block_cycles = 512, .cache_size = 512, .lookahead_size = 128,
};

static int io_state_read(void *ctx, uint32_t offset, void *out, uint32_t len)
{
    (void)ctx;
    if (offset > STATE || len > STATE - offset) return -1;
    memcpy(out, state + offset, len);
    return 0;
}

static uint32_t spare_size = GAP;

static int io_spare_read(void *ctx, uint32_t offset, void *out, uint32_t len)
{
    (void)ctx;
    if (offset > spare_size || len > spare_size - offset) return -1;
    memcpy(out, spare + offset, len);
    return 0;
}

static int io_spare_write(void *ctx, uint32_t offset, const void *in, uint32_t len)
{
    (void)ctx;
    if (!warned) check(0, "the scratch written before the frame was told", "");
    if (offset > spare_size || len > spare_size - offset) return -1;
    flash_write(spare, offset, in, len);
    return 0;
}

static int io_spare_erase(void *ctx, uint32_t offset, uint32_t len)
{
    (void)ctx;
    if (offset % BLOCK != 0 || len % BLOCK != 0 || offset > spare_size || len > spare_size - offset) return -1;
    for (uint32_t at = 0; at < len; at += BLOCK) flash_erase(spare, offset + at);
    return 0;
}

static void io_before_copy(void *ctx)
{
    (void)ctx;
    warned = 1;
}

static int io_begin(void *ctx, bool fresh)
{
    (void)ctx;
    lfs_config_now.block_count = STATE / BLOCK;
    if (fresh && lfs_format(&lfs, &lfs_config_now) != 0) return -1;
    if (lfs_mount(&lfs, &lfs_config_now) != 0) return fresh ? -1 : 1;
    mounted = 1;
    return 0;
}

static int32_t io_length(void *ctx, const char *path)
{
    (void)ctx;
    struct lfs_info info;
    return lfs_stat(&lfs, path, &info) == 0 && info.type == LFS_TYPE_REG ? (int32_t)info.size : -1;
}

static int io_sync(void *ctx)
{
    (void)ctx;
    return lfs_file_sync(&lfs, &open_file) == 0 ? 0 : -1;
}

static int io_mkdir(void *ctx, const char *path)
{
    (void)ctx;
    int err = lfs_mkdir(&lfs, path);
    return err == 0 || err == LFS_ERR_EXIST ? 0 : -1;
}

static int io_open(void *ctx, const char *path)
{
    (void)ctx;
    int err = lfs_file_open(&lfs, &open_file, path, LFS_O_WRONLY | LFS_O_CREAT | LFS_O_APPEND);
    return err == 0 ? 0 : -1;
}

static int io_write(void *ctx, const void *data, uint32_t len)
{
    (void)ctx;
    return lfs_file_write(&lfs, &open_file, data, len) == (lfs_ssize_t)len ? 0 : -1;
}

static int io_close(void *ctx)
{
    (void)ctx;
    return lfs_file_close(&lfs, &open_file) == 0 ? 0 : -1;
}

static int io_drop(void *ctx, const char *path)
{
    (void)ctx;
    lfs_unmount(&lfs);
    if (lfs_mount(&lfs, &lfs_config_now) != 0) return -1;
    lfs_remove(&lfs, path);
    return 0;
}

static fos_migrate_io_t io_now(void)
{
    fos_migrate_io_t io = {
        .state_size = STATE, .scratch_size = spare_size, .inline_max = 512,
        .state_read = io_state_read, .scratch_read = io_spare_read, .scratch_write = io_spare_write,
        .scratch_erase = io_spare_erase, .before = io_before_copy,
        .begin = io_begin, .mkdir = io_mkdir, .length = io_length, .open = io_open, .write = io_write,
        .sync = io_sync, .close = io_close, .drop = io_drop,
    };
    return io;
}

/* A boot, as fos_state_fs_mount goes: 0 with LittleFS mounted, else what
 * fos_state_migrate said. */
static int boot(fos_migrate_result_t *result)
{
    fos_migrate_io_t io = io_now();
    mounted = 0;
    warned = fos_state_migrate_pending(&io) == 1; /* told before the cut */
    memset(&lfs, 0, sizeof(lfs));
    memset(&move, 0, sizeof(move)); /* RAM does not outlive a cut */
    bool holds = fos_littlefs_superblock(state) || fos_littlefs_superblock(state + BLOCK);
    if (holds && !fos_state_migrate_pending(&io)) {
        result->moved = result->left = 0;
        lfs_config_now.block_count = STATE / BLOCK;
        if (lfs_mount(&lfs, &lfs_config_now) != 0) return -1;
        mounted = 1;
        return 0;
    }
    return fos_state_migrate(&io, &move, result);
}

/* How many files and folders LittleFS holds below `path`. */
static int count_below(const char *path)
{
    lfs_dir_t dir;
    struct lfs_info info;
    int count = 0;
    if (lfs_dir_open(&lfs, &dir, path) != 0) return 0;
    while (lfs_dir_read(&lfs, &dir, &info) > 0) {
        if (strcmp(info.name, ".") == 0 || strcmp(info.name, "..") == 0) continue;
        char below[256];
        snprintf(below, sizeof(below), "%s/%s", strcmp(path, "/") == 0 ? "" : path, info.name);
        if (info.type == LFS_TYPE_DIR) count += count_below(below);
        else count++;
    }
    lfs_dir_close(&lfs, &dir);
    return count;
}

/* Every file the frame had is on LittleFS under its new name, and nothing
 * else is. `left` files may be missing, assets alone. */
static void all_across(const char *when, int left)
{
    static uint8_t got[1400001];
    int missing = 0, files = 0;
    for (int i = 0; i < had_count; i++) {
        char path[FOS_MIGRATE_PATH];
        bool folder;
        check(fos_state_migrate_path(had[i].name, path, &folder), "a name of the frame's has no path", had[i].name);
        struct lfs_info info;
        int err = lfs_stat(&lfs, path, &info);
        if (folder) {
            check(err == 0 && info.type == LFS_TYPE_DIR, "a folder is not there", when);
            continue;
        }
        files++;
        if (err != 0) {
            missing++;
            check(strncmp(had[i].name, "/a/", 3) == 0 && left > 0, "a file is not there", had[i].name);
            continue;
        }
        lfs_file_t file;
        lfs_ssize_t size = -1;
        if (lfs_file_open(&lfs, &file, path, LFS_O_RDONLY) == 0) {
            size = lfs_file_read(&lfs, &file, got, sizeof(got));
            lfs_file_close(&lfs, &file);
        }
        check(size == (lfs_ssize_t)had[i].size && memcmp(got, had[i].data, had[i].size) == 0, "a file has other bytes", had[i].name);
    }
    check(missing == left, "as many left behind as said", when);
    check(count_below("/") == files - missing, "nothing else on LittleFS", when);
    uint8_t head[16];
    io_spare_read(NULL, 0, head, sizeof(head));
    fos_migrate_io_t io = io_now();
    check(!fos_state_migrate_pending(&io), "no move left under way", when);
}

static void paths(void)
{
    static const struct {
        const char *name, *path;
        int folder;
    } cases[] = {
        {"/scene-12.json", "/s/scene-12.json", 0},
        {"/scenes-index.json", "/scenes-index.json", 0},
        {"/state-00ff.json", "/state-00ff.json", 0},
        {"/a/photos/p1.jpg", "/a/photos/p1.jpg", 0},
        {"/a/photos/.k", "/a/photos", 1},
        {"/a/x/y/.k", "/a/x/y", 1},
        {"/a/.k", NULL, 0},
        {"/.k", NULL, 0},
        {"/a/.hidden", NULL, 0},
        {"/a/../scene-1.json", NULL, 0},
        {"/a//x", NULL, 0},
        {"/a/x/", NULL, 0},
        {"scene-1.json", NULL, 0},
        {"/", NULL, 0},
        {"", NULL, 0},
        {"/a/0123456789012345678901234567", "/a/0123456789012345678901234567", 0},
    };
    for (size_t i = 0; i < sizeof(cases) / sizeof(cases[0]); i++) {
        char path[FOS_MIGRATE_PATH] = "";
        bool folder = false;
        bool ok = fos_state_migrate_path(cases[i].name, path, &folder);
        check(ok == (cases[i].path != NULL), "a name taken or refused", cases[i].name);
        if (ok && cases[i].path != NULL) check(strcmp(path, cases[i].path) == 0 && folder == (cases[i].folder != 0), "another path", cases[i].name);
    }
}

/* A layout: a set of files on a partition and the scratch beside it. */
typedef struct {
    const char *name;
    uint32_t state, page, scratch;
    int scenes, assets;
    uint32_t big; /* one more asset, of this many bytes */
    int cuts;                /* 0: at every write */
} layout_t;

static void fill_scratch(void)
{
    /* What was there before: bits a write cannot set. */
    for (uint32_t i = 0; i < SPARE; i++) spare[i] = (uint8_t)next();
    memcpy(spare_before, spare, SPARE);
}

static void cuts(const layout_t *layout, int worker, int workers)
{
    fos_migrate_result_t result;
    STATE = layout->state;
    page_size = layout->page;
    a_frame(layout->scenes, layout->assets, layout->big);
    memcpy(state_before, state, STATE);
    fill_scratch();
    spare_size = layout->scratch;
    ops = 0;
    cut_at = -1;
    check(boot(&result) == 0 && mounted, "the move, no power cut", layout->name);
    long total = ops;
    check(result.left == 0 && result.moved == had_count - 2, "every file moved (two of the names are folders)", layout->name);
    all_across("no power cut", 0);
    ops = 0;
    check(boot(&result) == 0 && mounted && ops == 0, "the next boot only mounts", layout->name);
    all_across("the next boot", 0);
    if (worker == 0) printf("%s: %d files in %ld writes and erases\n", layout->name, had_count - 2, total);

    seed += (uint64_t)worker * 7919;
    long step = layout->cuts > 0 && total > layout->cuts ? total / layout->cuts : 1;
    int boots = 0;
    for (long at = worker * step; at < total && failures < 25; at += step * workers) {
        memcpy(state, state_before, STATE);
        memcpy(spare, spare_before, SPARE);
        cut_at = at;
        int again = (int)(next() % 4);
        for (int tries = 0; tries < 6; tries++) {
            ops = 0;
            boots++;
            if (setjmp(cut) == 0) {
                check(boot(&result) == 0 && mounted, "a boot with the power on ends the move", layout->name);
                break;
            }
            /* And again, soon or later in the boots after; then it stays. */
            cut_at = again-- > 0 ? (long)(next() % (uint32_t)(next() % 2 ? total + 1 : 60)) : -1;
        }
        cut_at = -1;
        char when[40];
        snprintf(when, sizeof(when), "power cut at write %ld", at);
        if (mounted) all_across(when, 0);
        else check(0, "LittleFS mounted after the cuts", when);
    }
    printf("%s: %d boots with the power cut\n", layout->name, boots);
}

/* Partitions filled and emptied at random, some to the last page. */
static void brim(int rounds)
{
    fos_migrate_result_t result;
    int fit = 0, refused = 0, timid = 0;
    uint32_t refused_least = 100, fit_most = 0;
    STATE = MB;
    page_size = 256;
    spare_size = GAP;
    for (int round = 0; round < rounds && failures < 25; round++) {
        fresh_spiffs();
        uint32_t aim = 30 + next() % 70, typical = 1u << (8 + next() % 10);
        char name[40];
        for (int i = 0; i < 900; i++) {
            u32_t total, used;
            SPIFFS_info(&sfs, &total, &used);
            if (had_count > 4 && next() % 5 == 0) {
                int gone = (int)(next() % (uint32_t)had_count);
                SPIFFS_remove(&sfs, had[gone].name);
                free(had[gone].data);
                had[gone] = had[--had_count];
                continue;
            }
            if (used * 100ull / total >= aim) break;
            snprintf(name, sizeof(name), next() % 2 ? "/scene-%d.json" : "/a/f%d.bin", i);
            if (!try_put(name, next() % (typical * 2))) break;
        }
        u32_t total, used;
        SPIFFS_info(&sfs, &total, &used);
        uint32_t full = (uint32_t)(used * 100ull / total);
        SPIFFS_unmount(&sfs);
        memcpy(state_before, state, STATE);
        fill_scratch();
        ops = 0;
        cut_at = -1;
        int said = boot(&result);
        if (said == FOS_MIGRATE_NO_FIT) {
            refused++;
            if (full < refused_least) refused_least = full;
            check(ops == 0 && memcmp(state, state_before, STATE) == 0, "no fit, and nothing written", "");
            /* Whether LittleFS has the room when nothing is in its way. */
            spare_size = SPARE;
            if (boot(&result) == 0 && result.left == 0) timid++;
            spare_size = GAP;
            continue;
        }
        fit++;
        if (full > fit_most) fit_most = full;
        check(said == 0 && mounted && result.left == 0, "what fits goes across whole", "");
        if (mounted) all_across("filled at random", 0);
        /* The same with cuts wherever they fall. */
        long all = ops;
        memcpy(state, state_before, STATE);
        memcpy(spare, spare_before, SPARE);
        for (volatile int tries = 0; tries < 9; tries++) {
            ops = 0;
            cut_at = tries < 8 ? (long)(next() % (uint32_t)(all / 3 + 1)) : -1;
            if (setjmp(cut) == 0) {
                check(boot(&result) == 0 && mounted, "a boot with the power on ends the move", "filled at random");
                break;
            }
        }
        cut_at = -1;
        if (mounted) all_across("filled at random, cut", 0);
    }
    printf("filled at random: %d moved (up to %u%% full), %d too full (from %u%%), %d of them for the move alone\n", fit, (unsigned)fit_most, refused, (unsigned)refused_least, timid);
}

static void rest(void)
{
    fos_migrate_result_t result;
    paths();

    /* Nothing to move: an erased partition, noise. Not a byte is written. */
    for (int kind = 0; kind < 2; kind++) {
        for (uint32_t i = 0; i < STATE; i++) state[i] = kind == 0 ? 0xFF : (uint8_t)next();
        memset(spare, 0x5A, SPARE);
        memcpy(state_before, state, STATE);
        ops = 0;
        check(boot(&result) == FOS_MIGRATE_NONE && ops == 0, "what is no SPIFFS is left alone", kind == 0 ? "erased" : "noise");
        check(memcmp(state, state_before, STATE) == 0, "what is no SPIFFS is left as it was", "");
    }

    /* Two files of one name, as SPIFFS leaves after a write that failed: the
     * first is the file, and stays it when the power goes after it moved. */
    fresh_spiffs();
    put("/scene-1.json", 3000);
    put("/scene-2.json", 90000);
    for (int i = 0; i < 12; i++) {
        char name[40];
        snprintf(name, sizeof(name), "/a/pad%d", i);
        put(name, 40000);
    }
    put("/scene-3.json", 9000);
    SPIFFS_unmount(&sfs);
    for (uint32_t i = 0; i + 13 < STATE; i++) {
        if (memcmp(state + i, "/scene-3.json", 13) == 0) state[i + 7] = '1';
    }
    had_count--; /* the second /scene-1.json is nobody's */
    memcpy(state_before, state, STATE);
    fill_scratch();
    ops = 0;
    check(boot(&result) == 0 && result.left == 0, "two files of one name", "");
    all_across("two files of one name", 0);
    long total = ops;
    for (long at = 0; at < total && failures < 25; at += 3) {
        memcpy(state, state_before, STATE);
        memcpy(spare, spare_before, SPARE);
        ops = 0;
        cut_at = at;
        if (setjmp(cut) == 0) boot(&result);
        cut_at = -1;
        check(boot(&result) == 0, "two files of one name, cut", "");
        all_across("two files of one name, cut", 0);
    }

    /* The partition erased by hand with a move under way: no one's journal. */
    memcpy(state, state_before, STATE);
    memcpy(spare, spare_before, SPARE);
    ops = 0;
    cut_at = total * 3 / 4;
    if (setjmp(cut) == 0) boot(&result);
    cut_at = -1;
    fos_migrate_io_t io = io_now();
    check(fos_state_migrate_pending(&io) == 1, "a move under way says so", "");
    memset(state, 0xFF, STATE);
    check(boot(&result) == FOS_MIGRATE_NONE && !fos_state_migrate_pending(&io), "an erased partition ends the move", "");

    /* More small files than LittleFS has blocks for. In place it does not
     * fit and nothing is written; over the spare slot the scenes and the
     * state go first and all arrive, assets stay behind and are counted. */
    fresh_spiffs();
    char name[40];
    for (int i = 0; i < 300; i++) {
        snprintf(name, sizeof(name), i < 150 ? "/scene-%d.json" : "/a/n/note-%d.txt", i);
        put(name, 600 + next() % 700);
    }
    SPIFFS_unmount(&sfs);
    fill_scratch();
    memcpy(state_before, state, STATE);
    ops = 0;
    check(boot(&result) == FOS_MIGRATE_NO_FIT && ops == 0 && !warned, "too many small files to move in place", "");
    spare_size = SPARE;
    ops = 0;
    check(boot(&result) == 0 && mounted, "the move of a set LittleFS has no room for", "");
    check(result.left > 0 && result.moved >= 150, "the scenes arrive, assets stay behind", "");
    all_across("no room", result.left);
    printf("no room: %d moved, %d left behind\n", result.moved, result.left);
    spare_size = GAP;
}

static const layout_t layouts[] = {
    {"8 MB, in place", MB, 256, GAP, 40, 4, 150000, 0},
    {"8 MB, over the spare slot", MB, 256, SPARE, 40, 6, 0, 600},
    {"16 MB, in place", 8 * MB, 256, 56 * 1024, 100, 60, 600000, 300},
    {"32 MB, in place", 24 * MB, 512, 56 * 1024, 200, 120, 1300000, 120},
};

/* A partition read off a board (`esptool read_flash`), its 1 MB moved and
 * then moved again with cuts: what SPIFFS reads of it is what arrives. */
static int dump(const char *path)
{
    fos_migrate_result_t result;
    static uint8_t bytes[MB];
    FILE *in = fopen(path, "rb");
    if (in == NULL || fread(state, 1, MB, in) != MB) return 1;
    fclose(in);
    memcpy(state_before, state, MB);
    if (spiffs_mount_now() != 0) {
        printf("%s: no SPIFFS\n", path);
        return 1;
    }
    int unread = 0;
    u32_t total, used;
    SPIFFS_info(&sfs, &total, &used);
    spiffs_DIR dir;
    struct spiffs_dirent entry;
    SPIFFS_opendir(&sfs, "/", &dir);
    while (SPIFFS_readdir(&dir, &entry) != NULL) {
        had_t *file = &had[had_count];
        spiffs_file fd = SPIFFS_open(&sfs, (char *)entry.name, SPIFFS_RDONLY, 0);
        s32_t got = entry.size > 0 ? SPIFFS_read(&sfs, fd, bytes, (s32_t)entry.size) : 0;
        SPIFFS_close(&sfs, fd);
        if (got != (s32_t)entry.size) {
            unread++;
            continue;
        }
        snprintf(file->name, sizeof(file->name), "%s", entry.name);
        file->size = entry.size;
        file->data = malloc(entry.size + 1);
        memcpy(file->data, bytes, entry.size);
        had_count++;
    }
    SPIFFS_closedir(&dir);
    SPIFFS_unmount(&sfs);
    memcpy(state, state_before, MB); /* as it was before SPIFFS looked */
    fill_scratch();
    ops = 0;
    int said = boot(&result);
    printf("%s: %d files, %u%% full: %s", path, had_count, (unsigned)(used * 100ull / total),
           said == 0 ? "in place" : said == FOS_MIGRATE_NO_FIT ? "too full in place" : "stopped");
    if (said == FOS_MIGRATE_NO_FIT) {
        spare_size = SPARE;
        said = boot(&result);
    }
    long all = ops;
    printf(", %d moved, %d left behind, %ld writes and erases\n", result.moved, result.left, all);
    check(said == 0, "the move", path);
    int left = result.left - unread; /* what SPIFFS cannot read either */
    if (said == 0) all_across(path, left);
    for (long at = 0; at < all && failures < 25; at += all / 400 + 1) {
        memcpy(state, state_before, MB);
        memcpy(spare, spare_before, SPARE);
        ops = 0;
        cut_at = at;
        if (setjmp(cut) == 0) boot(&result);
        cut_at = -1;
        check(boot(&result) == 0, "the move, cut", path);
        all_across("a dump, cut", left);
    }
    return failures > 0;
}

/* The jobs side by side: the memory is a process's own. */
int main(int argc, char **argv)
{
    if (argc > 1) return dump(argv[1]);
    enum { WORKERS = 4, LAYOUTS = sizeof(layouts) / sizeof(layouts[0]) };
    int children = 0, bad = 0;
    fflush(stdout);
    for (int job = 0; job < LAYOUTS * WORKERS + 1 + 2; job++) {
        children++;
        pid_t child = fork();
        if (child != 0) {
            if (child < 0) return 1;
            /* As many at a time as a small machine takes. */
            while (children >= 8) {
                int status;
                if (wait(&status) < 0) break;
                bad += status != 0;
                children--;
            }
            continue;
        }
        if (job < LAYOUTS * WORKERS) cuts(&layouts[job / WORKERS], job % WORKERS, WORKERS);
        else if (job == LAYOUTS * WORKERS) rest();
        else {
            seed += (uint64_t)job * 104729;
            brim(150);
        }
        if (failures > 0) printf("job %d: %d of %d checks failed\n", job, failures, checks);
        fflush(stdout);
        _exit(failures > 0 || checks == 0);
    }
    for (int status; wait(&status) > 0;) bad += status != 0;
    printf("%d jobs failed, %d failures\n", bad, bad);
    return bad == 0 ? 0 : 1;
}
