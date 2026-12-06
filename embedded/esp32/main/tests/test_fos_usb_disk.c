/*
 * Host tests for the disk a display reads its picture from
 * (components/frameos_display/usb_disk_volume.c). The disk is read back the
 * way a host would: the partition table, the boot sector's numbers, the root
 * folder, the folder by its long name (SAMSUNG_E-Paper, a Samsung EMDX's) or
 * none, the picture by its long name, its clusters along the FAT, and the
 * BMP's pixels against the panel buffer, unturned and turned, or a file
 * handed in byte for byte. Then the names, what the host writes and whether
 * it read it all.
 *
 * Build and run (from embedded/esp32/):
 *
 *   cc -std=c11 -Wall -Wextra -Werror -O2 -Icomponents/frameos_display/include \
 *      components/frameos_display/usb_disk_volume.c main/tests/test_fos_usb_disk.c \
 *      -o /tmp/test_fos_usb_disk && /tmp/test_fos_usb_disk
 *
 * (backend/app/tasks/tests/test_esp32_usb_disk.py does exactly that in CI.)
 */
#include <stdbool.h>
#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>

#include "usb_disk_volume.h"

static int g_failures = 0;
static int g_checks = 0;

#define CHECK(cond, ...)                                                       \
    do {                                                                       \
        g_checks++;                                                            \
        if (!(cond)) {                                                         \
            g_failures++;                                                      \
            fprintf(stderr, "FAIL %s:%d: ", __FILE__, __LINE__);               \
            fprintf(stderr, __VA_ARGS__);                                      \
            fprintf(stderr, "\n");                                             \
        }                                                                      \
    } while (0)

#define SECTOR FOS_USB_VOLUME_SECTOR

static uint32_t u16(const uint8_t *p) { return (uint32_t)p[0] | ((uint32_t)p[1] << 8); }
static uint32_t u32(const uint8_t *p) { return u16(p) | (u16(p + 2) << 16); }

/* ------------------------------------------------------------------ a FAT reader */

typedef struct {
    fos_usb_volume_t *v;
    uint32_t part, spc, fat, root, root_sectors, data;
} reader_t;

static void sector(reader_t *r, uint32_t lba, uint8_t *out) { fos_usb_volume_read(r->v, lba, out); }

static bool mount(reader_t *r, fos_usb_volume_t *v)
{
    uint8_t s[SECTOR];
    r->v = v;
    fos_usb_volume_read(v, 0, s);
    if (s[510] != 0x55 || s[511] != 0xAA) return false;
    if (s[446 + 4] != 0x06) return false;
    r->part = u32(s + 446 + 8);
    uint32_t part_sectors = u32(s + 446 + 12);
    if (r->part + part_sectors != FOS_USB_VOLUME_SECTORS) return false;
    sector(r, r->part, s);
    if (s[510] != 0x55 || s[511] != 0xAA || u16(s + 11) != SECTOR) return false;
    if (memcmp(s + 54, "FAT16   ", 8) != 0) return false;
    r->spc = s[13];
    uint32_t reserved = u16(s + 14), fats = s[16], entries = u16(s + 17), fat_sectors = u16(s + 22);
    r->fat = r->part + reserved;
    r->root = r->fat + fats * fat_sectors;
    r->root_sectors = entries * 32u / SECTOR;
    r->data = r->root + r->root_sectors;
    /* FAT16 by the count of clusters, as a host decides it. */
    uint32_t clusters = (part_sectors - (r->data - r->part)) / r->spc;
    return clusters >= 4085 && clusters < 65525;
}

static uint32_t next_cluster(reader_t *r, uint32_t cluster)
{
    uint8_t s[SECTOR];
    sector(r, r->fat + cluster * 2u / SECTOR, s);
    return u16(s + (cluster * 2u) % SECTOR);
}

/* The entry named `name` (by its long name) in `count` entries; its first
 * cluster and size. */
static bool find(const uint8_t *entries, size_t count, const char *name, uint32_t *cluster, uint32_t *size,
                 uint8_t *attr)
{
    char lfn[256];
    int lfn_len = 0;
    memset(lfn, 0, sizeof(lfn));
    for (size_t i = 0; i < count; i++) {
        const uint8_t *e = entries + 32 * i;
        if (e[0] == 0) break;
        if (e[0] == 0xE5) continue;
        if (e[11] == 0x0F) {
            static const int pos[13] = {1, 3, 5, 7, 9, 14, 16, 18, 20, 22, 24, 28, 30};
            int part = (e[0] & 0x1F) - 1;
            for (int j = 0; j < 13; j++) {
                uint32_t c = u16(e + pos[j]);
                if (c == 0 || c == 0xFFFF) continue;
                int at = part * 13 + j;
                if (at < 255) {
                    lfn[at] = (char)c;
                    if (at + 1 > lfn_len) lfn_len = at + 1;
                }
            }
            continue;
        }
        bool match = lfn_len > 0 && strcmp(lfn, name) == 0;
        memset(lfn, 0, sizeof(lfn));
        lfn_len = 0;
        if (match) {
            *cluster = u16(e + 26);
            *size = u32(e + 28);
            *attr = e[11];
            return true;
        }
    }
    return false;
}

/* A file's bytes along its chain. */
static uint8_t *read_file(reader_t *r, uint32_t cluster, uint32_t size)
{
    uint8_t *out = malloc(size + SECTOR);
    uint32_t got = 0;
    while (got < size && cluster >= 2 && cluster < 0xFFF8) {
        for (uint32_t i = 0; i < r->spc && got < size; i++) {
            sector(r, r->data + (cluster - 2u) * r->spc + i, out + got);
            got += SECTOR;
        }
        cluster = next_cluster(r, cluster);
    }
    if (got < size) {
        free(out);
        return NULL;
    }
    return out;
}

/* The file `name` as a host finds it: the root, `folder` ("" none), the file. */
static uint8_t *picture_named(fos_usb_volume_t *v, const char *folder_name, const char *name, uint32_t *size)
{
    reader_t r;
    if (!mount(&r, v)) return NULL;
    uint8_t *root = malloc(r.root_sectors * SECTOR);
    for (uint32_t i = 0; i < r.root_sectors; i++) sector(&r, r.root + i, root + i * SECTOR);
    uint32_t cluster = 0, ignored = 0;
    uint8_t attr = 0;
    uint8_t *folder = root;
    size_t entries = r.root_sectors * SECTOR / 32;
    if (folder_name[0]) {
        bool found = find(root, entries, folder_name, &cluster, &ignored, &attr);
        free(root);
        if (!found || !(attr & 0x10)) return NULL;
        folder = read_file(&r, cluster, r.spc * SECTOR);
        if (!folder) return NULL;
        entries = r.spc * SECTOR / 32;
    }
    uint32_t file_cluster = 0;
    bool found = find(folder, entries, name, &file_cluster, size, &attr);
    free(folder);
    if (!found || (attr & 0x10)) return NULL;
    return read_file(&r, file_cluster, *size);
}

/* The picture as a Samsung EMDX finds it, in SAMSUNG_E-Paper. */
static uint8_t *picture(fos_usb_volume_t *v, uint32_t *size, char *name_out)
{
    char name[96];
    fos_usb_volume_file_name(v->pic.name, v->pic.number, "bmp", name, sizeof(name));
    if (name_out) strcpy(name_out, name);
    return picture_named(v, "SAMSUNG_E-Paper", name, size);
}

/* ------------------------------------------------------------------ pictures */

static uint16_t rgb565(int r, int g, int b) { return (uint16_t)(((r >> 3) << 11) | ((g >> 2) << 5) | (b >> 3)); }

static uint8_t *panel(int width, int height)
{
    uint8_t *p = malloc((size_t)width * height * 2);
    for (int y = 0; y < height; y++) {
        for (int x = 0; x < width; x++) {
            uint16_t w = rgb565((x * 37 + y) & 0xFF, (y * 53 + x * 3) & 0xFF, (x * y + 91) & 0xFF);
            p[((size_t)y * width + x) * 2] = (uint8_t)w;
            p[((size_t)y * width + x) * 2 + 1] = (uint8_t)(w >> 8);
        }
    }
    return p;
}

static void expand(uint16_t w, uint8_t bgr[3])
{
    uint8_t r5 = (w >> 11) & 0x1F, g6 = (w >> 5) & 0x3F, b5 = w & 0x1F;
    bgr[0] = (uint8_t)((b5 << 3) | (b5 >> 2));
    bgr[1] = (uint8_t)((g6 << 2) | (g6 >> 4));
    bgr[2] = (uint8_t)((r5 << 3) | (r5 >> 2));
}

static uint16_t panel_at(const uint8_t *p, int width, int x, int y)
{
    const uint8_t *at = p + ((size_t)y * width + x) * 2;
    return (uint16_t)(at[0] | (at[1] << 8));
}

/* The panel pixel the upright picture's (x, y) comes from: what the runtime's
 * pack (embedded_main.nim) did, undone. */
static void source(int turn, int width, int height, int x, int y, int *px, int *py)
{
    switch (turn) {
        case 90: *px = y; *py = height - 1 - x; break;
        case 180: *px = width - 1 - x; *py = height - 1 - y; break;
        case 270: *px = width - 1 - y; *py = x; break;
        default: *px = x; *py = y; break;
    }
}

static void check_picture_at(int width, int height, int turn, int scale)
{
    uint8_t *pixels = panel(width, height);
    fos_usb_picture_t pic = {
        .pixels = pixels, .width = (uint16_t)width, .height = (uint16_t)height, .turn = (uint16_t)turn,
        .scale = (uint8_t)scale,
        .folder = "SAMSUNG_E-Paper", .number = 4242, .serial = 0x1234ABCD, .fat_date = (46u << 9) | (12u << 5) | 6u, .fat_time = 12u << 11,
    };
    int k = scale ? scale : 1;
    uint8_t *seen = calloc(1, fos_usb_volume_seen_bytes(width * k, height * k));
    fos_usb_volume_t v;
    fos_usb_volume_begin(&v, &pic, seen, NULL, 0);
    uint32_t size = 0;
    char name[64] = "";
    uint8_t *file = picture(&v, &size, name);
    CHECK(file != NULL, "%dx%d turned %d: the host finds %s in %s", width, height, turn, name,
          "SAMSUNG_E-Paper");
    if (!file) {
        free(pixels);
        free(seen);
        return;
    }
    bool sideways = turn == 90 || turn == 270;
    /* At `scale`, the display's own size: each pixel a block of that side. */
    int bw = (sideways ? height : width) * k, bh = (sideways ? width : height) * k;
    uint32_t row = ((uint32_t)bw * 3u + 3u) & ~3u;
    CHECK(strcmp(name, "frameos-4242.bmp") == 0, "named %s", name);
    CHECK(size == 54u + row * (uint32_t)bh, "%dx%d turned %d: %u bytes", width, height, turn, size);
    CHECK(file[0] == 'B' && file[1] == 'M' && u32(file + 2) == size, "a BMP of its own size");
    CHECK(u32(file + 10) == 54 && u32(file + 14) == 40, "pixels at 54, a 40-byte header");
    CHECK((int)u32(file + 18) == bw && (int)u32(file + 22) == bh, "%dx%d turned %d: %ux%u", width, height,
          turn, u32(file + 18), u32(file + 22));
    CHECK(u16(file + 26) == 1 && u16(file + 28) == 24 && u32(file + 30) == 0, "24 bits, not compressed");
    CHECK(u32(file + 34) == row * (uint32_t)bh, "the pixels' size");
    int wrong = 0;
    for (int y = 0; y < bh && wrong < 5; y++) {
        const uint8_t *r = file + 54 + (size_t)(bh - 1 - y) * row;
        for (int x = 0; x < bw && wrong < 5; x++) {
            int px, py;
            source(turn, width, height, x / k, y / k, &px, &py);
            uint8_t want[3];
            expand(panel_at(pixels, width, px, py), want);
            if (memcmp(r + x * 3, want, 3) != 0) {
                wrong++;
                CHECK(false, "%dx%d turned %d: pixel %d,%d is %02x%02x%02x, not %02x%02x%02x", width, height,
                      turn, x, y, r[x * 3 + 2], r[x * 3 + 1], r[x * 3], want[2], want[1], want[0]);
            }
        }
        for (uint32_t pad = (uint32_t)bw * 3u; pad < row; pad++) {
            if (r[pad] != 0) {
                wrong++;
                CHECK(false, "row %d's padding is zero", y);
            }
        }
    }
    CHECK(wrong == 0, "%dx%d turned %d: every pixel the panel's", width, height, turn);
    /* Clockwise, as every panel's picture: the canvas's top left is the
     * picture's top right at 90, its bottom left at 270. */
    if (turn == 90 || turn == 270) {
        int cx = turn == 90 ? bw - k : 0, cy = turn == 90 ? 0 : bh - k;
        uint8_t want[3];
        expand(panel_at(pixels, width, 0, 0), want);
        CHECK(memcmp(file + 54 + (size_t)(bh - 1 - cy) * row + cx * 3, want, 3) == 0,
              "%dx%d turned %d: the canvas's top left at %d,%d", width, height, turn, cx, cy);
    }
    CHECK(fos_usb_volume_read_whole(&v), "%dx%d turned %d: read whole once the host has read it all", width,
          height, turn);
    free(file);
    free(pixels);
    free(seen);
}

static void check_picture(int width, int height, int turn)
{
    check_picture_at(width, height, turn, 1);
}

/* ------------------------------------------------------------------ the tests */

static void test_pictures(void)
{
    check_picture(7, 5, 0); /* rows padded to four bytes */
    check_picture(7, 5, 90);
    check_picture(7, 5, 180);
    check_picture(7, 5, 270);
    check_picture(720, 1280, 0); /* the 8 MB boards' picture: a FAT chain over many FAT sectors */
    check_picture(720, 1280, 90);
    /* Served at the display's size, each pixel a block: rows padded, turned,
     * and the 8 MB boards' picture as an EM32DX's 1440x2560. */
    check_picture_at(7, 5, 0, 2);
    check_picture_at(7, 5, 90, 3);
    check_picture_at(7, 5, 270, 2);
    check_picture_at(720, 1280, 0, 2);
    check_picture_at(720, 1280, 90, 2);
}

static void test_read_whole(void)
{
    uint8_t *pixels = panel(64, 48);
    fos_usb_picture_t pic = {.pixels = pixels, .width = 64, .height = 48, .folder = "SAMSUNG_E-Paper", .number = 1,
                             .serial = 1};
    uint8_t *seen = calloc(1, fos_usb_volume_seen_bytes(64, 48));
    fos_usb_volume_t v;
    fos_usb_volume_begin(&v, &pic, seen, NULL, 0);
    uint8_t s[SECTOR];
    uint32_t first = fos_usb_volume_file_lba(&v);
    CHECK(!fos_usb_volume_read_whole(&v), "nothing read yet");
    for (uint32_t i = 0; i + 1 < v.file_sectors; i++) fos_usb_volume_read(&v, first + i, s);
    CHECK(!fos_usb_volume_read_whole(&v), "all but the last sector: not whole");
    fos_usb_volume_read(&v, first, s);
    fos_usb_volume_read(&v, 0, s);
    CHECK(!fos_usb_volume_read_whole(&v), "a sector read twice, and the MBR, count once and not at all");
    fos_usb_volume_read(&v, first + v.file_sectors - 1, s);
    CHECK(fos_usb_volume_read_whole(&v), "whole once the last sector is read");
    CHECK(s[0] == 0 || v.file_bytes % SECTOR != 0, "past the file's end its last sector is zero");
    /* A new picture starts again. */
    pic.number = 2;
    fos_usb_volume_begin(&v, &pic, seen, NULL, 0);
    CHECK(!fos_usb_volume_read_whole(&v), "a new picture is unread");
    free(seen);
    free(pixels);
}

static void test_fit(void)
{
    const size_t reserve = 1536u * 1024u, mb = 1024u * 1024u;
    int w = 2560, h = 1440;
    fos_usb_volume_fit(&w, &h, 16u * mb, reserve);
    CHECK(w == 2560 && h == 1440, "an EM32DX on 16 MB at its own size: %dx%d", w, h);
    fos_usb_volume_fit(&w, &h, 8u * mb, reserve);
    CHECK(w == 1280 && h == 720, "and halved on 8 MB: %dx%d", w, h);
    w = 1440, h = 2560;
    fos_usb_volume_fit(&w, &h, 8u * mb, reserve);
    CHECK(w == 720 && h == 1280, "upright too: %dx%d", w, h);
    w = 1920, h = 1080;
    fos_usb_volume_fit(&w, &h, 8u * mb, reserve);
    CHECK(w == 1920 && h == 1080, "1920x1080 fits 8 MB: %dx%d", w, h);
    w = 101, h = 4000;
    fos_usb_volume_fit(&w, &h, 0, reserve);
    CHECK(w == 101 && h == 4000, "never under 64 a side: %dx%d", w, h);
}

static void test_root_and_files(void)
{
    /* No folder: the picture in the root. */
    uint8_t *pixels = panel(9, 4);
    fos_usb_picture_t pic = {.pixels = pixels, .width = 9, .height = 4, .folder = "", .name = "now {n}",
                             .number = 77, .serial = 3};
    fos_usb_volume_t v;
    fos_usb_volume_begin(&v, &pic, NULL, NULL, 0);
    uint32_t size = 0;
    uint8_t *file = picture_named(&v, "", "now 77.bmp", &size);
    CHECK(file != NULL && size == 54u + 28u * 4u, "a BMP in the root, %u bytes", size);
    free(file);
    /* A folder that is no name: the root too. */
    pic.folder = "a/b";
    fos_usb_volume_begin(&v, &pic, NULL, NULL, 0);
    file = picture_named(&v, "", "now 77.bmp", &size);
    CHECK(file != NULL, "a bad folder is the root");
    free(file);
    /* A file handed in, byte for byte, over several clusters. */
    uint32_t len = 3u * 8192u + 777u;
    uint8_t *png = malloc(len);
    for (uint32_t i = 0; i < len; i++) png[i] = (uint8_t)(i * 7u + (i >> 9));
    fos_usb_picture_t given = {.file = png, .file_len = len, .extension = "png", .folder = "Pictures",
                               .number = 9, .serial = 4};
    uint8_t *seen = calloc(1, (len / 512u + 8u) / 8u);
    fos_usb_volume_begin(&v, &given, seen, NULL, 0);
    file = picture_named(&v, "Pictures", "frameos-9.png", &size);
    CHECK(file != NULL && size == len && memcmp(file, png, len) == 0, "the file as handed in, %u bytes", size);
    CHECK(fos_usb_volume_read_whole(&v), "and read whole");
    free(file);
    /* Another picture, another short name: a host keying on it sees a new file. */
    uint8_t first[11];
    memcpy(first, v.short_name, 11);
    given.number = 10;
    fos_usb_volume_begin(&v, &given, seen, NULL, 0);
    CHECK(memcmp(first, v.short_name, 11) != 0, "a new short name for a new picture");
    CHECK(memcmp(v.short_name + 8, "PNG", 3) == 0, "with its extension");
    free(seen);
    free(png);
    free(pixels);
}

static void test_writes(void)
{
    uint8_t *pixels = panel(16, 16);
    fos_usb_picture_t pic = {.pixels = pixels, .width = 16, .height = 16, .folder = "SAMSUNG_E-Paper", .number = 7,
                             .serial = 9};
    uint32_t capacity = 4;
    void *overlay = malloc(fos_usb_volume_overlay_bytes(capacity));
    fos_usb_volume_t v;
    fos_usb_volume_begin(&v, &pic, NULL, overlay, capacity);
    reader_t r;
    CHECK(mount(&r, &v), "mounts");
    uint8_t s[SECTOR], back[SECTOR];
    /* The EMDX's test file: a root entry, a FAT entry, a cluster. */
    fos_usb_volume_read(&v, r.root, s);
    memcpy(s + 32 * 5, ".DEVICE_TXT", 11);
    CHECK(fos_usb_volume_write(&v, r.root, s), "the root folder written");
    fos_usb_volume_read(&v, r.root, back);
    CHECK(memcmp(s, back, SECTOR) == 0, "and read back as written");
    memset(s, 0xA5, SECTOR);
    CHECK(fos_usb_volume_write(&v, r.data + 4000, s), "a free cluster written");
    fos_usb_volume_read(&v, r.data + 4000, back);
    CHECK(memcmp(s, back, SECTOR) == 0, "and read back");
    memset(s, 0x5A, SECTOR);
    CHECK(fos_usb_volume_write(&v, r.data + 4000, s), "written again: the same slot");
    fos_usb_volume_read(&v, r.data + 4000, back);
    CHECK(back[0] == 0x5A && v.used == 2, "the newer bytes, %u slots used", v.used);
    CHECK(fos_usb_volume_write(&v, r.data + 4001, s) && fos_usb_volume_write(&v, r.data + 4002, s),
          "up to its capacity");
    CHECK(!fos_usb_volume_write(&v, r.data + 4003, s) && v.overflowed, "and no further");
    fos_usb_volume_read(&v, r.data + 4003, back);
    CHECK(back[0] == 0, "a dropped write reads as the disk's own");
    /* A new stick forgets what the host wrote. */
    fos_usb_volume_begin(&v, &pic, NULL, overlay, capacity);
    fos_usb_volume_read(&v, r.data + 4000, back);
    CHECK(back[0] == 0 && v.used == 0, "a new stick holds nothing the host wrote");
    /* No overlay: writes are dropped. */
    fos_usb_volume_begin(&v, &pic, NULL, NULL, 0);
    CHECK(!fos_usb_volume_write(&v, r.root, s), "no overlay, no write");
    free(overlay);
    free(pixels);
}

static void test_names(void)
{
    char name[96];
    fos_usb_volume_file_name(NULL, 0, "bmp", name, sizeof(name));
    CHECK(strcmp(name, "frameos-0.bmp") == 0, "%s", name);
    fos_usb_volume_file_name("", 4294967295u, "bmp", name, sizeof(name));
    CHECK(strcmp(name, "frameos-4294967295.bmp") == 0, "%s", name);
    fos_usb_volume_file_name("picture", 12, "png", name, sizeof(name));
    CHECK(strcmp(name, "picture.png") == 0, "a name without {n} stays: %s", name);
    fos_usb_volume_file_name("kitchen {n} of {n}", 3, "jpg", name, sizeof(name));
    CHECK(strcmp(name, "kitchen 3 of 3.jpg") == 0, "every {n}: %s", name);
    fos_usb_volume_file_name("a/b", 5, "bmp", name, sizeof(name));
    CHECK(strcmp(name, "frameos-5.bmp") == 0, "a name FAT refuses is the default: %s", name);
    fos_usb_volume_file_name("{n", 5, "bmp", name, sizeof(name));
    CHECK(strcmp(name, "{n.bmp") == 0, "half a {n} is letters: %s", name);
    char longest[80];
    memset(longest, 'x', 70);
    longest[70] = 0;
    fos_usb_volume_file_name(longest, 5, "bmp", name, sizeof(name));
    CHECK(strcmp(name, "frameos-5.bmp") == 0, "a name too long is the default: %s", name);
    CHECK(fos_usb_volume_pattern_ok("frameos-{n}") && fos_usb_volume_pattern_ok("picture"), "patterns");
    CHECK(!fos_usb_volume_pattern_ok("") && !fos_usb_volume_pattern_ok("a/{n}") && !fos_usb_volume_pattern_ok("x."),
          "patterns FAT refuses");
    CHECK(!fos_usb_volume_pattern_ok("{n}{n}{n}{n}{n}{n}"), "a pattern whose numbers make it too long");
    CHECK(fos_usb_volume_pattern_ok("{n}{n}{n}{n}"), "one whose numbers fit");
    CHECK(fos_usb_volume_name_ok("SAMSUNG_E-Paper"), "the EMDX's folder");
    CHECK(fos_usb_volume_name_ok("My pictures (2)"), "spaces and brackets");
    CHECK(!fos_usb_volume_name_ok(""), "empty");
    CHECK(!fos_usb_volume_name_ok(".") && !fos_usb_volume_name_ok(".."), "dots");
    CHECK(!fos_usb_volume_name_ok(" x") && !fos_usb_volume_name_ok("x ") && !fos_usb_volume_name_ok("x."),
          "a leading or trailing space or dot");
    CHECK(!fos_usb_volume_name_ok("a/b") && !fos_usb_volume_name_ok("a\\b") && !fos_usb_volume_name_ok("a:b") &&
              !fos_usb_volume_name_ok("a*b") && !fos_usb_volume_name_ok("a?b") && !fos_usb_volume_name_ok("a\"b") &&
              !fos_usb_volume_name_ok("a<b") && !fos_usb_volume_name_ok("a>b") && !fos_usb_volume_name_ok("a|b"),
          "what FAT refuses");
    CHECK(!fos_usb_volume_name_ok("caf\xc3\xa9"), "ASCII only");
    /* The 32 MiB of a 1440x2560 picture's BMP fits the disk. */
    CHECK(fos_usb_volume_seen_bytes(1440, 2560) == ((54u + 4320u * 2560u + 511u) / 512u + 7u) / 8u,
          "the full-size map");
}

int main(void)
{
    test_pictures();
    test_read_whole();
    test_root_and_files();
    test_fit();
    test_writes();
    test_names();
    printf("%d checks, %d failures\n", g_checks, g_failures);
    return g_failures ? 1 : 0;
}
