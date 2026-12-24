/*
 * Host test for fos_state_migrate.c: a /state that ESP-IDF's SPIFFS wrote
 * comes out as the LittleFS the image links, file for file, whatever write
 * the power went at.
 *
 * SPIFFS (built for the host with the firmware's settings, tests/spiffs_shim)
 * fills a 1 MB partition in memory as a frame does: slot files, the index,
 * scene state, assets in folders, an empty folder, an empty file, a big
 * one. Then the frame "boots" as fos_state_fs.c mounts: a copy waiting in
 * the spare slot first, else LittleFS when the partition holds one, else
 * the move. The power is cut at each write and erase of the move in turn
 * (and once more at a random later one); the boots after it have to end
 * with every file on LittleFS under its new name, byte for byte, and
 * nothing else there.
 *
 * Build and run (from the repository's root, IDF_PATH set, after a
 * firmware build fetched the LittleFS component):
 *
 *   S=$IDF_PATH/components/spiffs
 *   L=embedded/esp32/managed_components/joltwallet__littlefs/src/littlefs
 *   cc -std=gnu11 -O2 -w -DLFS_NO_ERROR -Iembedded/esp32/main -Iembedded/esp32/main/tests/spiffs_shim \
 *      -I$S/include -I$S/spiffs/src -I$L \
 *      embedded/esp32/main/fos_state_migrate.c embedded/esp32/main/fos_spiffs_read.c \
 *      embedded/esp32/main/fos_state_usage.c embedded/esp32/main/tests/test_fos_state_migrate.c \
 *      $S/spiffs/src/spiffs_nucleus.c $S/spiffs/src/spiffs_cache.c $S/spiffs/src/spiffs_check.c \
 *      $S/spiffs/src/spiffs_gc.c $S/spiffs/src/spiffs_hydrogen.c $L/lfs.c $L/lfs_util.c \
 *      -o /tmp/test_fos_state_migrate && /tmp/test_fos_state_migrate
 *
 * (.github/workflows/e2e-docker.yml runs exactly that in CI.)
 */
#include <setjmp.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>

#include "lfs.h"
#include "spiffs.h"

#include "fos_state_migrate.h"
#include "fos_state_usage.h"

#define STATE (1024u * 1024u)
#define SPARE (3520u * 1024u)
#define BLOCK 4096u
#define MAX_FILES 400

static uint8_t state[STATE], spare[SPARE], state_before[STATE], spare_before[SPARE];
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
static uint8_t s_work[2 * 256], s_fds[32 * 8 * 8], s_cache[(256 + 32) * 8 + 64];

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
    cfg.log_page_size = 256;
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

static void put(const char *name, uint32_t size)
{
    had_t *file = &had[had_count];
    snprintf(file->name, sizeof(file->name), "%s", name);
    file->size = size;
    file->data = malloc(size + 1);
    for (uint32_t i = 0; i < size; i++) file->data[i] = (uint8_t)next();
    /* SPIFFS takes a write it has just enough free pages for and then has
     * none for the file's index: the firmware collects ahead of a write
     * (fos_spiffs_gc.c), and so does a second try here. */
    bool taken = false;
    for (int tries = 0; tries < 2 && !taken; tries++) {
        spiffs_file fd = SPIFFS_open(&sfs, name, SPIFFS_CREAT | SPIFFS_TRUNC | SPIFFS_WRONLY, 0);
        taken = fd >= 0 && (size == 0 || SPIFFS_write(&sfs, fd, file->data, (s32_t)size) == (s32_t)size);
        if (fd >= 0 && SPIFFS_close(&sfs, fd) != 0) taken = false;
        if (!taken) {
            SPIFFS_remove(&sfs, name);
            SPIFFS_gc(&sfs, size * 2 + 8192);
        }
    }
    if (!taken) {
        printf("FAIL: SPIFFS did not take %s (%d)\n", name, (int)SPIFFS_errno(&sfs));
        exit(1);
    }
    had_count++;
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
static void a_frame(int scenes, int assets)
{
    fresh_spiffs();
    char name[40];
    for (int round = 0; round < 3; round++) {
        had_count = 0;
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
static char open_path[FOS_MIGRATE_PATH];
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
    flash_write(state, block * BLOCK + off, buffer, size);
    return 0;
}

static int bd_erase(const struct lfs_config *c, lfs_block_t block)
{
    (void)c;
    flash_erase(state, block * BLOCK);
    return 0;
}

static int bd_sync(const struct lfs_config *c)
{
    (void)c;
    return 0;
}

/* As the firmware configures the component (its Kconfig defaults). */
static const struct lfs_config lfs_config_now = {
    .read = bd_read, .prog = bd_prog, .erase = bd_erase, .sync = bd_sync,
    .read_size = 128, .prog_size = 128, .block_size = BLOCK, .block_count = STATE / BLOCK,
    .block_cycles = 512, .cache_size = 512, .lookahead_size = 128,
};

static int io_state_read(void *ctx, uint32_t offset, void *out, uint32_t len)
{
    (void)ctx;
    if (offset > STATE || len > STATE - offset) return -1;
    memcpy(out, state + offset, len);
    return 0;
}

static uint32_t spare_size = SPARE;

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
    if (!warned) check(0, "the spare slot written before the frame was told", "");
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

static int io_begin(void *ctx)
{
    (void)ctx;
    if (lfs_format(&lfs, &lfs_config_now) != 0 || lfs_mount(&lfs, &lfs_config_now) != 0) return -1;
    mounted = 1;
    return 0;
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
    int err = lfs_file_open(&lfs, &open_file, path, LFS_O_WRONLY | LFS_O_CREAT | LFS_O_EXCL);
    if (err == LFS_ERR_EXIST) return 1;
    snprintf(open_path, sizeof(open_path), "%s", path);
    return err == 0 ? 0 : -1;
}

static int io_write(void *ctx, const void *data, uint32_t len)
{
    (void)ctx;
    return lfs_file_write(&lfs, &open_file, data, len) == (lfs_ssize_t)len ? 0 : -1;
}

static int io_close(void *ctx, bool keep)
{
    (void)ctx;
    int err = lfs_file_close(&lfs, &open_file);
    if (!keep || err != 0) lfs_remove(&lfs, open_path);
    return err == 0 ? 0 : -1;
}

static uint8_t work[FOS_MIGRATE_WORK];

static fos_migrate_io_t io_now(void)
{
    fos_migrate_io_t io = {
        .state_size = STATE, .spare_size = spare_size, .work = work,
        .state_read = io_state_read, .spare_read = io_spare_read, .spare_write = io_spare_write,
        .spare_erase = io_spare_erase, .before_copy = io_before_copy,
        .begin = io_begin, .mkdir = io_mkdir, .open = io_open, .write = io_write, .close = io_close,
    };
    return io;
}

/* A boot, as fos_state_fs_mount goes: 0 with LittleFS mounted, 1 when there
 * was nothing to move and none to mount, -1 when the move stopped. */
static int boot(fos_migrate_result_t *result)
{
    fos_migrate_io_t io = io_now();
    mounted = 0;
    warned = 0;
    memset(&lfs, 0, sizeof(lfs));
    bool holds = fos_littlefs_superblock(state) || fos_littlefs_superblock(state + BLOCK);
    if (holds && !fos_state_migrate_pending(&io)) {
        result->moved = result->left = 0;
        if (lfs_mount(&lfs, &lfs_config_now) != 0) return -1;
        mounted = 1;
        return 0;
    }
    return fos_state_migrate(&io, result);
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
    static uint8_t got[70001];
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
    check(!fos_state_migrate_pending(&io), "no copy left waiting", when);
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

int main(void)
{
    fos_migrate_result_t result;
    paths();

    /* Nothing to move: an erased partition, noise, a LittleFS. Not a byte
     * is written anywhere. */
    for (int kind = 0; kind < 2; kind++) {
        for (uint32_t i = 0; i < STATE; i++) state[i] = kind == 0 ? 0xFF : (uint8_t)next();
        memset(spare, 0x5A, SPARE);
        memcpy(state_before, state, STATE);
        ops = 0;
        check(boot(&result) == 1 && ops == 0, "what is no SPIFFS is left alone", kind == 0 ? "erased" : "noise");
        check(memcmp(state, state_before, STATE) == 0, "what is no SPIFFS is left as it was", "");
    }

    /* The frame's own. */
    a_frame(40, 6);
    memcpy(state_before, state, STATE);
    memset(spare, 0, SPARE); /* an image: bits a write cannot set */
    for (uint32_t i = 0; i < SPARE; i += 7) spare[i] = (uint8_t)next();
    memcpy(spare_before, spare, SPARE);

    /* A spare slot too small for the copy: nothing is touched. */
    spare_size = STATE;
    ops = 0;
    check(boot(&result) == -1 && ops == 0 && memcmp(state, state_before, STATE) == 0, "no room for the copy, nothing written", "");
    spare_size = SPARE;

    ops = 0;
    cut_at = -1;
    check(boot(&result) == 0 && mounted, "the move, no power cut", "");
    long total = ops;
    check(result.left == 0 && result.moved == had_count - 2, "every file moved (two of the names are folders)", "");
    all_across("no power cut", 0);
    printf("the move: %d files in %ld writes and erases\n", result.moved, total);
    /* The boot after it mounts LittleFS and writes nothing. */
    ops = 0;
    check(boot(&result) == 0 && mounted && ops == 0, "the next boot only mounts", "");
    all_across("the next boot", 0);

    /* The power goes at each write in turn. */
    long step = total > 4000 ? total / 4000 + 1 : 1;
    int boots = 0;
    for (long at = 0; at < total; at += step) {
        memcpy(state, state_before, STATE);
        memcpy(spare, spare_before, SPARE);
        cut_at = at;
        int again = 1;
        for (int tries = 0; tries < 4; tries++) {
            ops = 0;
            boots++;
            if (setjmp(cut) == 0) {
                int said = boot(&result);
                check(said == 0 && mounted, "a boot with the power on ends the move", "");
                break;
            }
            /* Once more, later in the boot after; then the power stays. */
            cut_at = again-- > 0 ? (long)(next() % (uint32_t)(total + 1)) : -1;
        }
        cut_at = -1;
        char when[40];
        snprintf(when, sizeof(when), "power cut at write %ld", at);
        if (!mounted) {
            check(0, "LittleFS mounted after the cuts", when);
            continue;
        }
        all_across(when, 0);
        if (failures > 25) break;
    }
    printf("%d boots with the power cut at one of %ld writes\n", boots, total);

    /* More small files than LittleFS has blocks for: the scenes and the
     * state go first and all arrive, assets stay behind and are counted. */
    fresh_spiffs();
    char name[40];
    for (int i = 0; i < 150; i++) {
        snprintf(name, sizeof(name), "/scene-%d.json", i);
        put(name, 600 + next() % 700);
    }
    for (int i = 0; i < 150; i++) {
        snprintf(name, sizeof(name), "/a/n/note-%d.txt", i);
        put(name, 600 + next() % 700);
    }
    SPIFFS_unmount(&sfs);
    memset(spare, 0xA5, SPARE);
    ops = 0;
    check(boot(&result) == 0 && mounted, "the move of a set LittleFS has no room for", "");
    check(result.left > 0 && result.moved >= 150, "the scenes arrive, assets stay behind", "");
    all_across("no room", result.left);
    printf("no room: %d moved, %d left behind\n", result.moved, result.left);

    printf("%d checks, %d failures\n", checks, failures);
    return failures == 0 ? 0 : 1;
}
