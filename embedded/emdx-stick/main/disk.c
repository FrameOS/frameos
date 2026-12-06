/* A USB stick made up on the fly: a 64 MiB disk, one FAT16 partition, a
 * SAMSUNG_E-Paper folder and the pictures in it: one the stick draws at the
 * moment the host first reads it, and the ones uploaded to its flash. Every
 * sector is computed when the host reads it. What the host writes is kept in
 * RAM until the next plug-in, so it reads back what it wrote, and what it
 * makes in a folder (a file, a folder, a deletion) is logged by name with its
 * first bytes. Every request is logged, reads and writes as runs. */

#include <stdio.h>
#include <string.h>
#include <time.h>

#include "esp_heap_caps.h"
#include "esp_random.h"
#include "freertos/FreeRTOS.h"
#include "freertos/semphr.h"
#include "tusb.h"

#include "stick.h"

#define SECTOR        512u
#define DISK_SECTORS  131072u /* 64 MiB */
#define PART_START    2048u
#define PART_SECTORS  (DISK_SECTORS - PART_START)
#define RESERVED      4u
#define NUM_FATS      2u
#define ROOT_ENTRIES  512u
#define ROOT_SECTORS  (ROOT_ENTRIES * 32u / SECTOR)
#define SPC           16u /* 8 KiB clusters */
#define CLUSTER_BYTES (SPC * SECTOR)
#define DIR_CLUSTER   2u
#define FILE_CLUSTER  3u
#define MAXF          (PICS_MAX + 1)
#define HD_MAX        16u
#define OV_MAX        1024u /* sectors the host may write: 512 KiB */
#define OV_SLOTS      2048u

static uint32_t fat_secs, fat1, fat2, root_lba, data_lba, clusters;

typedef struct {
    char name[64];
    uint8_t sn[11];
    uint32_t size, clus, nclus, lba;
    const uint8_t *data; /* NULL: the drawn picture */
    uint32_t hi;
    uint64_t bytes;
    bool whole, started;
} file_t;

typedef struct {
    uint32_t plug, serial;
    file_t f[MAXF];
    int nf;
    uint16_t fdate, ftime;
    int w, h, bpp;
    uint32_t off, stride, gsize;
    uint8_t hdr[14 + 40 + 256 * 4];
    bool drawn;
    int64_t plugged_us, touched_us, ready_at;
} vol_t;

/* What the host made in a folder: a folder's cluster is read as a folder. */
typedef struct {
    uint32_t clus;
    bool dir, shown;
    uint32_t size;
    char name[96];
} made_t;

static vol_t V;
static made_t HD[HD_MAX];
static uint32_t nhd;
static uint8_t *idx;
static uint32_t idx_px;
static uint8_t *root_buf, *dir_buf;
static uint32_t *ov_key;
static uint16_t *ov_slot;
static uint8_t *ov_data;
static uint32_t ov_used;
static bool ov_full_logged;
static volatile bool s_present = true, s_attention = false;

static void put16(uint8_t *p, uint32_t v) { p[0] = (uint8_t)v; p[1] = (uint8_t)(v >> 8); }
static void put32(uint8_t *p, uint32_t v) { put16(p, v); put16(p + 2, v >> 16); }
static uint32_t umin(uint32_t a, uint32_t b) { return a < b ? a : b; }
static double secs_since(int64_t t) { return (now_us() - t) / 1e6; }

/* ------------------------------------------------------------ writes kept */

static void ov_clear(void)
{
    memset(ov_key, 0xFF, OV_SLOTS * sizeof *ov_key);
    ov_used = 0;
    ov_full_logged = false;
}

static int ov_find(uint32_t lba, bool insert)
{
    uint32_t h = (lba * 2654435761u) & (OV_SLOTS - 1);
    for (;;) {
        if (ov_key[h] == lba) return (int)h;
        if (ov_key[h] == 0xFFFFFFFFu) {
            if (!insert || ov_used >= OV_MAX) return -1;
            ov_key[h] = lba;
            ov_slot[h] = (uint16_t)ov_used++;
            return (int)h;
        }
        h = (h + 1) & (OV_SLOTS - 1);
    }
}

/* ------------------------------------------------------------ the log of runs */

enum { K_MBR, K_GAP, K_BOOT, K_RSV, K_FAT1, K_FAT2, K_ROOT, K_DIR, K_FREE, K_END, K_FILE };
static const char *KN[] = {"the partition table", "the gap before the partition", "the boot sector",
                           "the reserved sectors", "FAT 1", "FAT 2", "the root folder",
                           "the SAMSUNG_E-Paper folder", "free space", "past the end"};

static int file_of_clus(uint32_t c)
{
    for (int i = 0; i < V.nf; i++)
        if (c >= V.f[i].clus && c < V.f[i].clus + V.f[i].nclus) return i;
    return -1;
}

static int kind_of(uint32_t lba)
{
    if (lba == 0) return K_MBR;
    if (lba < PART_START) return K_GAP;
    if (lba == PART_START) return K_BOOT;
    if (lba < fat1) return K_RSV;
    if (lba < fat2) return K_FAT1;
    if (lba < root_lba) return K_FAT2;
    if (lba < data_lba) return K_ROOT;
    if (lba >= DISK_SECTORS) return K_END;
    uint32_t c = 2 + (lba - data_lba) / SPC;
    if (c == DIR_CLUSTER) return K_DIR;
    int f = file_of_clus(c);
    return f >= 0 ? K_FILE + f : K_FREE;
}

static uint32_t kind_start(int k)
{
    switch (k) {
    case K_GAP: return 1;
    case K_BOOT: return PART_START;
    case K_RSV: return PART_START + 1;
    case K_FAT1: return fat1;
    case K_FAT2: return fat2;
    case K_ROOT: return root_lba;
    case K_DIR: return data_lba;
    case K_FREE: return data_lba;
    default: return k >= K_FILE ? V.f[k - K_FILE].lba : 0;
    }
}

typedef struct {
    bool on, write;
    int kind;
    uint32_t first, next, chunks;
    int64_t t0, t1;
} run_t;

static run_t RR, RW;
static uint32_t tur_n, tur_fail;
static int64_t tur_t0;

static void run_flush(run_t *r)
{
    if (!r->on) return;
    r->on = false;
    double ms = (r->t1 - r->t0) / 1000.0;
    const char *verb = r->write ? "wrote" : "read";
    if (r->kind >= K_FILE) {
        const file_t *f = &V.f[r->kind - K_FILE];
        uint64_t b0 = (uint64_t)(r->first - f->lba) * SECTOR;
        uint64_t b1 = (uint64_t)(r->next - f->lba) * SECTOR;
        if (b1 > f->size) b1 = f->size;
        double kb = (b1 - b0) / 1024.0;
        lg("%s %s, bytes %llu-%llu of %u (%u%%), %.0f ms, %.0f KB/s", verb, f->name, (unsigned long long)b0,
           (unsigned long long)b1, (unsigned)f->size, (unsigned)(f->size ? b1 * 100 / f->size : 0), ms,
           ms > 0 ? kb / (ms / 1000.0) : 0.0);
    } else {
        uint32_t s0 = r->first - kind_start(r->kind), s1 = r->next - 1 - kind_start(r->kind);
        if (s0 == s1) lg("%s %s, sector %u", verb, KN[r->kind], (unsigned)s0);
        else lg("%s %s, sectors %u-%u", verb, KN[r->kind], (unsigned)s0, (unsigned)s1);
    }
}

static void tur_flush(void)
{
    if (!tur_n) return;
    if (tur_n == 1) lg("asked if the disk is ready: %s", tur_fail ? "no" : "yes");
    else lg("asked if the disk is ready %u times over %.1f s (%u said no)", (unsigned)tur_n, secs_since(tur_t0),
            (unsigned)tur_fail);
    tur_n = tur_fail = 0;
}

void disk_flush(void)
{
    tur_flush();
    run_t *a = &RR, *b = &RW;
    if (b->on && (!a->on || b->t0 < a->t0)) { a = &RW; b = &RR; }
    run_flush(a);
    run_flush(b);
}

static void touched(void)
{
    if (V.touched_us) return;
    V.touched_us = now_us();
    disk_flush();
    lg("the host's first look at the disk, %.2f s after plug-in", (V.touched_us - V.plugged_us) / 1e6);
}

static void note(uint32_t lba, uint32_t n, bool write)
{
    touched();
    int64_t t = now_us();
    run_t *r = write ? &RW : &RR;
    int k = kind_of(lba);
    if (r->on && r->kind == k && r->next == lba) {
        r->next = lba + n;
        r->t1 = t;
        r->chunks++;
        return;
    }
    tur_flush();
    run_flush(r);
    *r = (run_t){.on = true, .write = write, .kind = k, .first = lba, .next = lba + n, .t0 = t, .t1 = t, .chunks = 1};
}

void disk_idle(void)
{
    int64_t t = now_us();
    if (RR.on && t - RR.t1 > 400000) run_flush(&RR);
    if (RW.on && t - RW.t1 > 400000) run_flush(&RW);
    if (tur_n && t - tur_t0 > 60000000) tur_flush();
    if (!s_present && V.ready_at && t >= V.ready_at) {
        V.ready_at = 0;
        s_present = true;
        s_attention = true;
        disk_flush();
        lg("the disk is in now, %.1f s after plug-in", (t - V.plugged_us) / 1e6);
    }
}

/* ------------------------------------------------------------ the picture */

static void draw_now(void)
{
    int64_t t = now_us();
    char l0[32], l1[32], l2[64], l3[64];
    snprintf(l0, sizeof l0, "PLUG %u", (unsigned)V.plug);
    local_hms(l1, sizeof l1);
    snprintf(l2, sizeof l2, "DRAWN %.1f S AFTER PLUG-IN", (t - V.plugged_us) / 1e6);
    snprintf(l3, sizeof l3, "BOOT %u  %dX%d  %d BIT BMP", (unsigned)g_boot, V.w, V.h, V.bpp);
    const char *name = "";
    for (int i = 0; i < V.nf; i++)
        if (!V.f[i].data) name = V.f[i].name;
    const char *lines[] = {l0, l1, l2, l3, name};
    draw_picture(idx, V.w, V.h, lines, 5);
    V.drawn = true;
    disk_flush();
    lg("drew the picture when the host first read it: %.1f s after plug-in, %s, in %u ms", (t - V.plugged_us) / 1e6, l1,
       (unsigned)((now_us() - t) / 1000));
}

static void bmp_header(void)
{
    uint32_t pal = V.bpp == 24 ? 0 : (1u << V.bpp);
    V.off = 14 + 40 + pal * 4;
    V.stride = ((uint32_t)V.w * V.bpp + 31) / 32 * 4;
    V.gsize = V.off + V.stride * V.h;
    uint8_t *p = V.hdr;
    memset(p, 0, sizeof V.hdr);
    p[0] = 'B';
    p[1] = 'M';
    put32(p + 2, V.gsize);
    put32(p + 10, V.off);
    put32(p + 14, 40);
    put32(p + 18, V.w);
    put32(p + 22, V.h); /* positive: rows bottom up */
    put16(p + 26, 1);
    put16(p + 28, V.bpp);
    put32(p + 34, V.stride * V.h);
    put32(p + 38, 2835);
    put32(p + 42, 2835);
    put32(p + 46, pal);
    for (uint32_t i = 0; i < pal && i < PALETTE_N; i++) {
        p[54 + i * 4 + 0] = PALETTE[i][2];
        p[54 + i * 4 + 1] = PALETTE[i][1];
        p[54 + i * 4 + 2] = PALETTE[i][0];
    }
}

static void gen_bytes(uint32_t off, uint8_t *out, uint32_t n)
{
    if (!V.drawn) draw_now();
    while (n) {
        if (off >= V.gsize) {
            memset(out, 0, n);
            return;
        }
        uint32_t k;
        if (off < V.off) {
            k = umin(n, V.off - off);
            memcpy(out, V.hdr + off, k);
        } else {
            uint32_t p = off - V.off, row = p / V.stride, col = p % V.stride;
            k = umin(n, V.stride - col);
            const uint8_t *src = idx + (size_t)(V.h - 1 - row) * V.w;
            uint32_t w = (uint32_t)V.w;
            if (V.bpp == 8) {
                for (uint32_t i = 0; i < k; i++) out[i] = col + i < w ? src[col + i] : 0;
            } else if (V.bpp == 4) {
                for (uint32_t i = 0; i < k; i++) {
                    uint32_t x = (col + i) * 2;
                    uint8_t a = x < w ? src[x] : 0, b = x + 1 < w ? src[x + 1] : 0;
                    out[i] = (uint8_t)(a << 4 | b);
                }
            } else {
                for (uint32_t i = 0; i < k; i++) {
                    uint32_t b = col + i, x = b / 3;
                    out[i] = x < w ? PALETTE[src[x]][2 - b % 3] : 0;
                }
            }
        }
        off += k;
        out += k;
        n -= k;
    }
}

static void file_bytes(const file_t *f, uint32_t off, uint8_t *out, uint32_t n)
{
    if (!f->data) {
        gen_bytes(off, out, n);
        return;
    }
    if (off >= f->size) {
        memset(out, 0, n);
        return;
    }
    uint32_t k = umin(n, f->size - off);
    memcpy(out, f->data + off, k);
    if (k < n) memset(out + k, 0, n - k);
}

/* ------------------------------------------------------------ the sectors */

static void mbr(uint8_t *s)
{
    put32(s + 440, V.serial);
    uint8_t *e = s + 446;
    e[1] = 0xFE; e[2] = 0xFF; e[3] = 0xFF; /* CHS: use the LBA */
    e[4] = 0x06;                           /* FAT16 */
    e[5] = 0xFE; e[6] = 0xFF; e[7] = 0xFF;
    put32(e + 8, PART_START);
    put32(e + 12, PART_SECTORS);
    s[510] = 0x55;
    s[511] = 0xAA;
}

static void boot(uint8_t *s)
{
    s[0] = 0xEB; s[1] = 0x3C; s[2] = 0x90;
    memcpy(s + 3, "MSDOS5.0", 8);
    put16(s + 11, SECTOR);
    s[13] = SPC;
    put16(s + 14, RESERVED);
    s[16] = NUM_FATS;
    put16(s + 17, ROOT_ENTRIES);
    s[21] = 0xF8;
    put16(s + 22, fat_secs);
    put16(s + 24, 63);
    put16(s + 26, 255);
    put32(s + 28, PART_START);
    put32(s + 32, PART_SECTORS);
    s[36] = 0x80;
    s[38] = 0x29;
    put32(s + 39, V.serial);
    memcpy(s + 43, "EMDX STICK ", 11);
    memcpy(s + 54, "FAT16   ", 8);
    s[62] = 0xEB; s[63] = 0xFE; /* boot code: wait forever */
    s[510] = 0x55;
    s[511] = 0xAA;
}

static void fat_sector(uint32_t rel, uint8_t *s)
{
    for (uint32_t i = 0; i < SECTOR / 2; i++) {
        uint32_t e = rel * (SECTOR / 2) + i, v = 0;
        if (e == 0) v = 0xFFF8;
        else if (e == 1 || e == DIR_CLUSTER) v = 0xFFFF;
        else {
            int f = file_of_clus(e);
            if (f >= 0) v = e == V.f[f].clus + V.f[f].nclus - 1 ? 0xFFFF : e + 1;
        }
        put16(s + 2 * i, v);
    }
}

static void sector(uint32_t lba, uint8_t *out)
{
    int h = ov_find(lba, false);
    if (h >= 0) {
        memcpy(out, ov_data + (size_t)ov_slot[h] * SECTOR, SECTOR);
        return;
    }
    memset(out, 0, SECTOR);
    if (lba == 0) { mbr(out); return; }
    if (lba < PART_START) return;
    if (lba == PART_START) { boot(out); return; }
    if (lba < fat1) return;
    if (lba < root_lba) { fat_sector((lba - fat1) % fat_secs, out); return; }
    if (lba < data_lba) { memcpy(out, root_buf + (size_t)(lba - root_lba) * SECTOR, SECTOR); return; }
    if (lba >= DISK_SECTORS) return;
    uint32_t c = 2 + (lba - data_lba) / SPC, s = (lba - data_lba) % SPC;
    if (c == DIR_CLUSTER) { memcpy(out, dir_buf + (size_t)s * SECTOR, SECTOR); return; }
    int f = file_of_clus(c);
    if (f >= 0) file_bytes(&V.f[f], (c - V.f[f].clus) * CLUSTER_BYTES + s * SECTOR, out, SECTOR);
}

void disk_read(uint32_t lba, uint8_t *out)
{
    sector(lba, out);
}

/* ------------------------------------------------------------ the folders */

static void dirent(uint8_t *e, const char sn[11], uint8_t attr, uint32_t clus, uint32_t size)
{
    memset(e, 0, 32);
    memcpy(e, sn, 11);
    e[11] = attr;
    put16(e + 14, V.ftime);
    put16(e + 16, V.fdate);
    put16(e + 18, V.fdate);
    put16(e + 22, V.ftime);
    put16(e + 24, V.fdate);
    put16(e + 26, clus);
    put32(e + 28, size);
}

/* The long name's entries, written before the short one's: returns how many. */
static int lfn(uint8_t *dst, const char *name, const char sn[11])
{
    static const int pos[13] = {1, 3, 5, 7, 9, 14, 16, 18, 20, 22, 24, 28, 30};
    int len = (int)strlen(name), n = (len + 12) / 13;
    uint8_t sum = 0;
    for (int i = 0; i < 11; i++) sum = (uint8_t)(((sum & 1) << 7) + (sum >> 1) + (uint8_t)sn[i]);
    for (int k = 0; k < n; k++) {
        int chunk = n - 1 - k;
        uint8_t *e = dst + 32 * k;
        memset(e, 0, 32);
        e[0] = (uint8_t)((chunk + 1) | (k == 0 ? 0x40 : 0));
        e[11] = 0x0F;
        e[13] = sum;
        for (int j = 0; j < 13; j++) {
            int ci = chunk * 13 + j;
            uint32_t c = ci < len ? (uint8_t)name[ci] : ci == len ? 0x0000 : 0xFFFF;
            put16(e + pos[j], c);
        }
    }
    return n;
}

static void stamp_dates(void)
{
    struct tm tm = {.tm_year = 126, .tm_mon = 0, .tm_mday = 1};
    if (clock_valid()) {
        time_t t = time(NULL);
        localtime_r(&t, &tm);
    }
    V.fdate = (uint16_t)(((tm.tm_year - 80) << 9) | ((tm.tm_mon + 1) << 5) | tm.tm_mday);
    V.ftime = (uint16_t)((tm.tm_hour << 11) | (tm.tm_min << 5) | (tm.tm_sec / 2));
}

static void build_folders(void)
{
    memset(root_buf, 0, ROOT_SECTORS * SECTOR);
    memset(dir_buf, 0, CLUSTER_BYTES);
    static const char folder_sn[11] = {'S', 'A', 'M', 'S', 'U', 'N', '~', '1', ' ', ' ', ' '};
    uint8_t *e = root_buf;
    dirent(e, "EMDX STICK ", 0x08, 0, 0);
    e += 32;
    e += 32 * lfn(e, "SAMSUNG_E-Paper", folder_sn);
    dirent(e, folder_sn, 0x10, DIR_CLUSTER, 0);

    e = dir_buf;
    dirent(e, ".          ", 0x10, DIR_CLUSTER, 0);
    e += 32;
    dirent(e, "..         ", 0x10, 0, 0);
    for (int i = 0; i < V.nf; i++) {
        file_t *f = &V.f[i];
        e += 32;
        e += 32 * lfn(e, f->name, (const char *)f->sn);
        dirent(e, (const char *)f->sn, 0x20, f->nclus ? f->clus : 0, f->size);
    }
}

static void short_name(file_t *f, int i)
{
    char base[12];
    snprintf(base, sizeof base, "F%u%06u", (unsigned)i, (unsigned)(V.plug % 1000000u));
    memset(f->sn, ' ', 11);
    memcpy(f->sn, base, 8);
    const char *dot = strrchr(f->name, '.');
    for (int k = 0; dot && dot[1 + k] && k < 3; k++) {
        char c = dot[1 + k];
        f->sn[8 + k] = (uint8_t)(c >= 'a' && c <= 'z' ? c - 32 : c);
    }
}

/* ------------------------------------------------------------ a new stick */

void disk_init(void)
{
    uint32_t fat = 1;
    for (int i = 0; i < 8; i++) {
        uint32_t data = PART_SECTORS - RESERVED - NUM_FATS * fat - ROOT_SECTORS;
        uint32_t need = ((data / SPC + 2) * 2 + SECTOR - 1) / SECTOR;
        if (need == fat) break;
        fat = need;
    }
    fat_secs = fat;
    fat1 = PART_START + RESERVED;
    fat2 = fat1 + fat;
    root_lba = fat2 + fat;
    data_lba = root_lba + ROOT_SECTORS;
    clusters = (DISK_SECTORS - data_lba) / SPC;
    root_buf = heap_caps_malloc(ROOT_SECTORS * SECTOR, MALLOC_CAP_SPIRAM);
    dir_buf = heap_caps_malloc(CLUSTER_BYTES, MALLOC_CAP_SPIRAM);
    ov_key = heap_caps_malloc(OV_SLOTS * sizeof *ov_key, MALLOC_CAP_SPIRAM);
    ov_slot = heap_caps_malloc(OV_SLOTS * sizeof *ov_slot, MALLOC_CAP_SPIRAM);
    ov_data = heap_caps_malloc(OV_MAX * SECTOR, MALLOC_CAP_SPIRAM);
    lg("disk: 64 MiB, FAT16 with %u clusters of 8 KiB, FATs of %u sectors", (unsigned)clusters, (unsigned)fat_secs);
}

void disk_new_volume(void)
{
    disk_flush();
    memset(&V, 0, sizeof V);
    memset(HD, 0, sizeof HD);
    nhd = 0;
    g_plugs++;
    plugs_save();
    V.plug = g_plugs;
    V.serial = esp_random();
    V.plugged_us = now_us();
    stamp_dates();
    ov_clear();

    if (C.files != FILES_UPLOADS) {
        file_t *f = &V.f[V.nf++];
        V.w = (int)C.w;
        V.h = (int)C.h;
        V.bpp = (int)C.bpp;
        if (!idx || idx_px != C.w * C.h) {
            free(idx);
            idx_px = C.w * C.h;
            idx = heap_caps_malloc(idx_px, MALLOC_CAP_SPIRAM);
            if (!idx) {
                lg("no room for a %ux%u picture; making it 640x360", (unsigned)C.w, (unsigned)C.h);
                V.w = 640;
                V.h = 360;
                idx_px = 640 * 360;
                idx = heap_caps_malloc(idx_px, MALLOC_CAP_SPIRAM);
            }
        }
        bmp_header();
        snprintf(f->name, sizeof f->name, "frameos-%04u.bmp", (unsigned)V.plug);
        f->size = V.gsize;
    } else {
        free(idx);
        idx = NULL;
        idx_px = 0;
    }
    if (C.files != FILES_DRAWN) {
        pic_t P[PICS_MAX];
        int n = pics_list(P, PICS_MAX);
        for (int i = 0; i < n && V.nf < MAXF; i++) {
            file_t *f = &V.f[V.nf++];
            memcpy(f->name, P[i].name, sizeof P[i].name);
            f->name[sizeof P[i].name - 1] = 0;
            f->data = P[i].data;
            f->size = P[i].len;
        }
    }
    uint32_t next = FILE_CLUSTER;
    for (int i = 0; i < V.nf; i++) {
        file_t *f = &V.f[i];
        short_name(f, i);
        f->nclus = (f->size + CLUSTER_BYTES - 1) / CLUSTER_BYTES;
        if (next + f->nclus > clusters + 2) f->nclus = clusters + 2 - next;
        f->clus = next;
        f->lba = data_lba + (next - 2) * SPC;
        next += f->nclus;
    }
    build_folders();

    s_present = C.ready_ms == 0;
    s_attention = false;
    V.ready_at = C.ready_ms ? V.plugged_us + (int64_t)C.ready_ms * 1000 : 0;
    char list[400];
    size_t k = 0;
    list[0] = 0;
    for (int i = 0; i < V.nf && k < sizeof list - 80; i++)
        k += (size_t)snprintf(list + k, sizeof list - k, "%s%s (%u bytes)", i ? ", " : "", V.f[i].name,
                              (unsigned)V.f[i].size);
    lg("plug %u: SAMSUNG_E-Paper holds %s%s", (unsigned)V.plug, V.nf ? list : "nothing",
       C.ready_ms ? "; the disk comes in later" : "");
}

void disk_eject(void)
{
    V.ready_at = 0;
    s_present = false;
    s_attention = false;
    disk_flush();
    lg("the disk is out (an empty card reader)");
}

void disk_insert(void)
{
    s_present = true;
    s_attention = true;
    disk_flush();
    lg("the disk is in (a card in the reader)");
}

void disk_status(char *out, size_t n)
{
    size_t k = (size_t)snprintf(out, n, "plug %u: disk %s; host first looked %.2f s after plug-in; writes kept: %u sectors\n",
                                (unsigned)V.plug, s_present ? "in" : "out",
                                V.touched_us ? (V.touched_us - V.plugged_us) / 1e6 : -1.0, (unsigned)ov_used);
    for (int i = 0; i < V.nf && k < n; i++) {
        const file_t *f = &V.f[i];
        k += (size_t)snprintf(out + k, n - k, "  SAMSUNG_E-Paper/%s, %u bytes, %s; read up to %u (%llu read in all)%s\n",
                              f->name, (unsigned)f->size, f->data ? "uploaded" : "drawn by the stick", (unsigned)f->hi,
                              (unsigned long long)f->bytes, f->whole ? ", whole" : "");
    }
    for (uint32_t i = 0; i < nhd && k < n; i++)
        k += (size_t)snprintf(out + k, n - k, "  the host made %s\n", HD[i].name);
}

/* ------------------------------------------------------------ what the host makes */

/* The folder a sector belongs to ("" the root), or NULL when it is no folder. */
static const char *folder_at(uint32_t lba)
{
    if (lba >= root_lba && lba < data_lba) return "";
    if (lba < data_lba || lba >= DISK_SECTORS) return NULL;
    uint32_t c = 2 + (lba - data_lba) / SPC;
    if (c == DIR_CLUSTER) return "SAMSUNG_E-Paper/";
    for (uint32_t i = 0; i < nhd; i++)
        if (HD[i].dir && HD[i].clus == c) return HD[i].name;
    return NULL;
}

static void printable(const uint8_t *b, uint32_t n, char *out, size_t cap)
{
    size_t k = 0;
    for (uint32_t i = 0; i < n && k + 4 < cap; i++) {
        uint8_t c = b[i];
        if (c == '\n') { out[k++] = '\\'; out[k++] = 'n'; }
        else if (c >= 32 && c < 127) out[k++] = (char)c;
        else out[k++] = '.';
    }
    out[k] = 0;
}

static void show_first_bytes(made_t *m)
{
    if (m->dir || m->shown || !m->clus) return;
    uint32_t lba = data_lba + (m->clus - 2) * SPC;
    int h = ov_find(lba, false);
    if (h < 0) return;
    m->shown = true;
    char text[200];
    printable(ov_data + (size_t)ov_slot[h] * SECTOR, m->size < 120 ? m->size : 120, text, sizeof text);
    disk_flush();
    lg("%s begins: %s", m->name, text);
}

/* A write into the first sector of a file the host made: its first bytes. */
static void made_data(uint32_t lba)
{
    if (lba < data_lba) return;
    if ((lba - data_lba) % SPC) return;
    uint32_t c = 2 + (lba - data_lba) / SPC;
    for (uint32_t i = 0; i < nhd; i++)
        if (HD[i].clus == c) show_first_bytes(&HD[i]);
}

static void entry_name(const uint8_t *e, char *out, size_t cap)
{
    size_t k = 0;
    for (int i = 0; i < 8 && e[i] != ' '; i++) out[k++] = (char)(i == 0 && e[0] == 0x05 ? 0xE5 : e[i]);
    if (e[8] != ' ') {
        out[k++] = '.';
        for (int i = 8; i < 11 && e[i] != ' '; i++) out[k++] = (char)e[i];
    }
    out[k < cap ? k : cap - 1] = 0;
}

/* Compares a folder's sector before and after the host's write and logs the
 * entries it made, changed or deleted, with their long names. */
static void folder_changed(const char *folder, const uint8_t *old, const uint8_t *now)
{
    static const int pos[13] = {1, 3, 5, 7, 9, 14, 16, 18, 20, 22, 24, 28, 30};
    char lname[132];
    bool have_lfn = false;
    memset(lname, 0, sizeof lname);
    for (int i = 0; i < SECTOR / 32; i++) {
        const uint8_t *e = now + 32 * i, *o = old + 32 * i;
        if (e[0] == 0) break;
        if (e[11] == 0x0F && e[0] == 0xE5) continue; /* a long name's piece, deleted */
        if (e[11] == 0x0F) {
            int seq = (e[0] & 0x1F) - 1;
            for (int j = 0; j < 13 && seq >= 0 && seq * 13 + j < (int)sizeof lname - 1; j++) {
                uint16_t ch = (uint16_t)(e[pos[j]] | e[pos[j] + 1] << 8);
                if (ch == 0 || ch == 0xFFFF) continue;
                lname[seq * 13 + j] = ch < 128 ? (char)ch : '?';
            }
            have_lfn = true;
            continue;
        }
        char name[132];
        if (have_lfn) {
            for (size_t j = 0; j < sizeof lname - 1; j++)
                if (!lname[j]) lname[j] = lname[j + 1] ? '?' : 0;
            snprintf(name, sizeof name, "%s", lname);
        } else {
            entry_name(e, name, sizeof name);
        }
        have_lfn = false;
        memset(lname, 0, sizeof lname);
        if (memcmp(e, o, 32) == 0) continue;
        if (name[0] == '.' && (name[1] == 0 || (name[1] == '.' && name[2] == 0))) continue;
        disk_flush();
        if (e[0] == 0xE5) {
            char oname[16];
            entry_name(o, oname, sizeof oname);
            if (o[0] != 0 && o[0] != 0xE5 && o[11] != 0x0F) lg("the host deleted %s%s", folder, oname);
            continue;
        }
        uint32_t clus = (uint32_t)(e[26] | e[27] << 8), size = (uint32_t)(e[28] | e[29] << 8 | e[30] << 16) |
                                                             (uint32_t)e[31] << 24;
        uint16_t d = (uint16_t)(e[24] | e[25] << 8), t = (uint16_t)(e[22] | e[23] << 8);
        bool fresh = o[0] == 0 || o[0] == 0xE5;
        if (e[11] & 0x08) {
            if (memcmp(e, o, 11) != 0) lg("the host named the volume %.11s", (const char *)e);
            continue;
        }
        bool dir = e[11] & 0x10;
        lg("the host %s %s%s: %s, cluster %u, attributes 0x%02X, dated %04u-%02u-%02u %02u:%02u:%02u",
           fresh ? "made" : "changed", folder, name, dir ? "a folder" : "a file", (unsigned)clus, e[11],
           1980u + (d >> 9), (d >> 5) & 15u, d & 31u, t >> 11, (t >> 5) & 63u, (t & 31u) * 2);
        if (!dir) lg("  %s%s is %u bytes", folder, name, (unsigned)size);
        if (!clus) continue;
        made_t *m = NULL;
        for (uint32_t j = 0; j < nhd; j++)
            if (HD[j].clus == clus) m = &HD[j];
        if (!m && nhd < HD_MAX) m = &HD[nhd++];
        if (!m) continue;
        if (m->clus != clus) memset(m, 0, sizeof *m);
        bool was_dir = m->clus == clus && m->dir;
        m->clus = clus;
        m->dir = dir;
        m->size = size;
        snprintf(m->name, sizeof m->name, "%.60s%.33s%s", folder, name, dir ? "/" : "");
        if (!dir && size) show_first_bytes(m);
        static int depth;
        if (dir && !was_dir && depth == 0) {
            /* A folder whose sector the host wrote before naming it: what is in it. */
            static uint8_t in[SECTOR], none[SECTOR];
            sector(data_lba + (clus - 2) * SPC, in);
            depth++;
            folder_changed(m->name, none, in);
            depth--;
        }
    }
}

/* ------------------------------------------------------------ SCSI */

void tud_msc_inquiry_cb(uint8_t lun, uint8_t vendor_id[8], uint8_t product_id[16], uint8_t product_rev[4])
{
    (void)lun;
    touched();
    tur_flush();
    lg("the host asked what the stick is");
    memcpy(vendor_id, "FrameOS ", 8);
    memcpy(product_id, "EMDX stick      ", 16);
    memcpy(product_rev, "1.0 ", 4);
}

bool tud_msc_test_unit_ready_cb(uint8_t lun)
{
    touched();
    if (!tur_n) tur_t0 = now_us();
    tur_n++;
    if (!s_present) {
        tur_fail++;
        tud_msc_set_sense(lun, SCSI_SENSE_NOT_READY, 0x3A, 0x00);
        return false;
    }
    if (s_attention) {
        s_attention = false;
        tur_fail++;
        tud_msc_set_sense(lun, SCSI_SENSE_UNIT_ATTENTION, 0x28, 0x00);
        return false;
    }
    return true;
}

void tud_msc_capacity_cb(uint8_t lun, uint32_t *block_count, uint16_t *block_size)
{
    (void)lun;
    touched();
    tur_flush();
    lg("the host asked the disk's size: %s", s_present ? "64 MiB" : "no disk");
    *block_count = s_present ? DISK_SECTORS : 0;
    *block_size = s_present ? SECTOR : 0;
}

int32_t tud_msc_read10_cb(uint8_t lun, uint32_t lba, uint32_t offset, void *buffer, uint32_t bufsize)
{
    if (!s_present) {
        tud_msc_set_sense(lun, SCSI_SENSE_NOT_READY, 0x3A, 0x00);
        return -1;
    }
    uint32_t first = lba + offset / SECTOR, n = bufsize / SECTOR;
    note(first, n, false);
    uint8_t *out = buffer;
    for (uint32_t i = 0; i < n; i++) sector(first + i, out + i * SECTOR);
    int k = kind_of(first + n - 1);
    if (k >= K_FILE) {
        file_t *f = &V.f[k - K_FILE];
        uint32_t end = (first + n - f->lba) * SECTOR;
        if (end > f->size) end = f->size;
        if (end > f->hi) f->hi = end;
        f->bytes += bufsize;
        if (!f->whole && f->hi >= f->size) {
            f->whole = true;
            run_flush(&RR);
            lg("the host has read %s to its end, %.1f s after plug-in", f->name, secs_since(V.plugged_us));
        }
    }
    return (int32_t)bufsize;
}

int32_t tud_msc_write10_cb(uint8_t lun, uint32_t lba, uint32_t offset, uint8_t *buffer, uint32_t bufsize)
{
    if (!s_present) {
        tud_msc_set_sense(lun, SCSI_SENSE_NOT_READY, 0x3A, 0x00);
        return -1;
    }
    uint32_t first = lba + offset / SECTOR, n = bufsize / SECTOR;
    note(first, n, true);
    for (uint32_t i = 0; i < n; i++) {
        const char *folder = folder_at(first + i);
        static uint8_t old[SECTOR];
        if (folder) sector(first + i, old);
        int h = ov_find(first + i, true);
        if (h < 0) {
            if (!ov_full_logged) {
                ov_full_logged = true;
                lg("no room to keep more writes: later ones are dropped");
            }
            continue;
        }
        memcpy(ov_data + (size_t)ov_slot[h] * SECTOR, buffer + i * SECTOR, SECTOR);
        if (folder) folder_changed(folder, old, buffer + i * SECTOR);
        made_data(first + i);
    }
    return (int32_t)bufsize;
}

bool tud_msc_is_writable_cb(uint8_t lun)
{
    (void)lun;
    return C.writable != 0;
}

bool tud_msc_start_stop_cb(uint8_t lun, uint8_t power_condition, bool start, bool load_eject)
{
    (void)lun;
    disk_flush();
    if (load_eject && !start) lg("the host ejected the stick");
    else if (load_eject) lg("the host asked to load the disk");
    else lg("the host asked the disk to %s (power condition %u)", start ? "start" : "stop", power_condition);
    return true;
}

bool tud_msc_prevent_allow_medium_removal_cb(uint8_t lun, uint8_t prohibit_removal, uint8_t control)
{
    (void)lun;
    (void)control;
    disk_flush();
    lg("the host %s taking the disk out", prohibit_removal ? "forbade" : "allowed");
    return true;
}

int32_t tud_msc_scsi_cb(uint8_t lun, uint8_t const scsi_cmd[16], void *buffer, uint16_t bufsize)
{
    disk_flush();
    switch (scsi_cmd[0]) {
    case 0x35: /* SYNCHRONIZE CACHE */
        lg("the host flushed its writes");
        return 0;
    case 0x5A: { /* MODE SENSE (10) */
        uint8_t *b = buffer;
        uint16_t want = (uint16_t)(scsi_cmd[7] << 8 | scsi_cmd[8]);
        memset(b, 0, 8);
        b[1] = 6;
        b[3] = C.writable ? 0 : 0x80;
        lg("the host asked the disk's modes (10)");
        return want < 8 ? want : (bufsize < 8 ? bufsize : 8);
    }
    default:
        lg("the host sent SCSI command 0x%02X, which the stick does not take", scsi_cmd[0]);
        tud_msc_set_sense(lun, SCSI_SENSE_ILLEGAL_REQUEST, 0x20, 0x00);
        return -1;
    }
}
