/* The disk a display reads a picture from (usb_disk_volume.h): the layout of
 * embedded/emdx-stick's disk.c, which a Samsung EM32DX read and showed, less
 * its logging and its pictures on flash. */
#include "usb_disk_volume.h"

#include <stdio.h>
#include <string.h>

#define SECTOR FOS_USB_VOLUME_SECTOR
#define DISK_SECTORS FOS_USB_VOLUME_SECTORS
#define PART_START 2048u
#define PART_SECTORS (DISK_SECTORS - PART_START)
#define RESERVED 4u
#define NUM_FATS 2u
#define ROOT_ENTRIES 512u
#define ROOT_SECTORS (ROOT_ENTRIES * 32u / SECTOR)
#define SPC 16u /* 8 KiB clusters */
#define CLUSTER_BYTES (SPC * SECTOR)
#define DIR_CLUSTER 2u
#define FILE_CLUSTER 3u
#define BMP_HEADER 54u

/* The FAT16 geometry of a 64 MiB partition, worked out once: the FAT's size
 * depends on the clusters it covers, which depend on the FAT's size. */
typedef struct {
    uint32_t fat_sectors, fat1, fat2, root, data, clusters;
} geometry_t;

static geometry_t geometry(void)
{
    uint32_t fat = 1;
    for (int i = 0; i < 8; i++) {
        uint32_t data = PART_SECTORS - RESERVED - NUM_FATS * fat - ROOT_SECTORS;
        uint32_t need = ((data / SPC + 2u) * 2u + SECTOR - 1u) / SECTOR;
        if (need == fat) break;
        fat = need;
    }
    geometry_t g;
    g.fat_sectors = fat;
    g.fat1 = PART_START + RESERVED;
    g.fat2 = g.fat1 + fat;
    g.root = g.fat2 + fat;
    g.data = g.root + ROOT_SECTORS;
    g.clusters = (DISK_SECTORS - g.data) / SPC;
    return g;
}

static void put16(uint8_t *p, uint32_t v)
{
    p[0] = (uint8_t)v;
    p[1] = (uint8_t)(v >> 8);
}

static void put32(uint8_t *p, uint32_t v)
{
    put16(p, v);
    put16(p + 2, v >> 16);
}

static uint32_t umin(uint32_t a, uint32_t b) { return a < b ? a : b; }

size_t fos_usb_volume_seen_bytes(int width, int height)
{
    if (width <= 0 || height <= 0) return 0;
    uint32_t row = ((uint32_t)width * 3u + 3u) & ~3u;
    uint32_t sectors = (BMP_HEADER + row * (uint32_t)height + SECTOR - 1u) / SECTOR;
    return (sectors + 7u) / 8u;
}

size_t fos_usb_volume_overlay_bytes(uint32_t capacity)
{
    return (size_t)capacity * (SECTOR + 2u * sizeof(uint32_t) + 2u * sizeof(uint16_t));
}

void fos_usb_volume_fit(int *width, int *height, size_t psram, size_t reserve)
{
    if (!width || !height) return;
    while (*width / 2 >= 64 && *height / 2 >= 64 &&
           (size_t)*width * (size_t)*height * 2u + reserve > psram) {
        *width /= 2;
        *height /= 2;
    }
}

bool fos_usb_volume_name_ok(const char *name)
{
    if (!name) return false;
    size_t len = strlen(name);
    if (len == 0 || len >= FOS_USB_VOLUME_NAME_MAX) return false;
    if (strcmp(name, ".") == 0 || strcmp(name, "..") == 0) return false;
    if (name[0] == ' ' || name[0] == '.' || name[len - 1] == ' ' || name[len - 1] == '.') return false;
    for (size_t i = 0; i < len; i++) {
        unsigned char c = (unsigned char)name[i];
        if (c < 0x20 || c > 0x7E || strchr("\"*/:<>?\\|", c)) return false;
    }
    return true;
}

bool fos_usb_volume_pattern_ok(const char *pattern)
{
    if (!pattern || !*pattern) return false;
    char name[FOS_USB_VOLUME_NAME_MAX + 16];
    size_t at = 0;
    for (const char *p = pattern; *p; p++) {
        if (at + 11 >= sizeof(name)) return false;
        if (p[0] == '{' && p[1] == 'n' && p[2] == '}') {
            memcpy(name + at, "4294967295", 10);
            at += 10;
            p += 2;
        } else {
            name[at++] = *p;
        }
    }
    name[at] = 0;
    return at + 5 < FOS_USB_VOLUME_NAME_MAX && fos_usb_volume_name_ok(name);
}

void fos_usb_volume_file_name(const char *pattern, uint32_t number, const char *extension, char *out,
                              size_t len)
{
    if (!len) return;
    /* The pattern is checked as a name with its number in: "{n}" holds
     * nothing FAT refuses, the number neither. */
    char base[FOS_USB_VOLUME_NAME_MAX + 16];
    const char *from = pattern && *pattern ? pattern : FOS_USB_VOLUME_FILE_DEFAULT;
    for (int attempt = 0; attempt < 2; attempt++) {
        size_t at = 0;
        for (const char *p = from; *p && at + 1 < sizeof(base); p++) {
            if (p[0] == '{' && p[1] == 'n' && p[2] == '}') {
                at += (size_t)snprintf(base + at, sizeof(base) - at, "%lu", (unsigned long)number);
                if (at >= sizeof(base)) at = sizeof(base) - 1;
                p += 2;
            } else {
                base[at++] = *p;
            }
        }
        base[at] = 0;
        if (fos_usb_volume_name_ok(base) && at + 5 < FOS_USB_VOLUME_NAME_MAX) break;
        from = FOS_USB_VOLUME_FILE_DEFAULT;
    }
    snprintf(out, len, "%s.%s", base, extension && *extension ? extension : "bmp");
}

/* An 8.3 name for a long one: its first letters and digits in capitals, then
 * "~1" (the long name is what a host shows), and the extension's three. */
static void short_name_for(const char *name, uint8_t out[11])
{
    memset(out, ' ', 11);
    const char *dot = strrchr(name, '.');
    size_t at = 0;
    for (const char *p = name; *p && p != dot && at < 6; p++) {
        unsigned char c = (unsigned char)*p;
        if (c >= 'a' && c <= 'z') c = (unsigned char)(c - 32);
        if ((c >= 'A' && c <= 'Z') || (c >= '0' && c <= '9')) out[at++] = c;
    }
    if (at == 0) out[at++] = 'F';
    out[at++] = '~';
    out[at++] = '1';
    for (int k = 0; dot && dot[1 + k] && k < 3; k++) {
        unsigned char c = (unsigned char)dot[1 + k];
        if (c >= 'a' && c <= 'z') c = (unsigned char)(c - 32);
        out[8 + k] = c;
    }
}

/* ------------------------------------------------------------------ writes */

static int overlay_find(fos_usb_volume_t *v, uint32_t lba, bool insert)
{
    if (!v->capacity) return -1;
    uint32_t mask = 2u * v->capacity - 1u;
    for (uint32_t h = (lba * 2654435761u) & mask, n = 0; n <= mask; h = (h + 1u) & mask, n++) {
        if (v->keys[h] == lba) return (int)h;
        if (v->keys[h] == UINT32_MAX) {
            if (!insert || v->used >= v->capacity) return -1;
            v->keys[h] = lba;
            v->slots[h] = (uint16_t)v->used++;
            return (int)h;
        }
    }
    return -1;
}

/* ------------------------------------------------------------------ the picture */

static void bmp_header(const fos_usb_volume_t *v, uint8_t *p)
{
    memset(p, 0, BMP_HEADER);
    p[0] = 'B';
    p[1] = 'M';
    put32(p + 2, v->file_bytes);
    put32(p + 10, BMP_HEADER);
    put32(p + 14, 40);
    put32(p + 18, v->bmp_width);
    put32(p + 22, v->bmp_height); /* positive: the rows bottom up */
    put16(p + 26, 1);
    put16(p + 28, 24);
    put32(p + 34, v->row_bytes * v->bmp_height);
    put32(p + 38, 2835); /* 72 dpi */
    put32(p + 42, 2835);
}

/* The panel's pixel at (x, y) of the picture, which is the canvas turned
 * clockwise by `turn`, as every panel's picture is (the packers'
 * panelCoords, the planes' rotate_for_panel): at 90 the canvas's top left is
 * the picture's top right. */
static uint16_t pixel(const fos_usb_volume_t *v, uint32_t x, uint32_t y)
{
    uint32_t w = v->pic.width, h = v->pic.height, px, py, scale = v->pic.scale ? v->pic.scale : 1u;
    x /= scale;
    y /= scale;
    switch (v->pic.turn) {
        case 90: px = y; py = h - 1u - x; break;
        case 180: px = w - 1u - x; py = h - 1u - y; break;
        case 270: px = w - 1u - y; py = x; break;
        default: px = x; py = y; break;
    }
    const uint8_t *at = v->pic.pixels + ((size_t)py * w + px) * 2u;
    return (uint16_t)(at[0] | (at[1] << 8));
}

/* `n` bytes of the file from `off`: the bytes handed in, or the BMP, its
 * pixels in BMP order (B, G, R). */
static void file_bytes(const fos_usb_volume_t *v, uint32_t off, uint8_t *out, uint32_t n)
{
    if (v->pic.file) {
        uint32_t k = off < v->file_bytes ? umin(n, v->file_bytes - off) : 0;
        if (k) memcpy(out, v->pic.file + off, k);
        if (k < n) memset(out + k, 0, n - k);
        return;
    }
    while (n) {
        uint32_t k;
        if (off >= v->file_bytes) {
            memset(out, 0, n);
            return;
        }
        if (off < BMP_HEADER) {
            uint8_t header[BMP_HEADER];
            bmp_header(v, header);
            k = umin(n, BMP_HEADER - off);
            memcpy(out, header + off, k);
        } else {
            uint32_t p = off - BMP_HEADER, row = p / v->row_bytes, col = p % v->row_bytes;
            uint32_t y = v->bmp_height - 1u - row;
            k = umin(n, v->row_bytes - col);
            uint32_t x = col / 3u, channel = col % 3u, used = v->bmp_width * 3u;
            uint16_t word = x < v->bmp_width ? pixel(v, x, y) : 0;
            for (uint32_t i = 0; i < k; i++) {
                if (col + i >= used) {
                    out[i] = 0;
                    continue;
                }
                uint8_t value;
                if (channel == 0) {
                    uint8_t b5 = word & 0x1F;
                    value = (uint8_t)((b5 << 3) | (b5 >> 2));
                } else if (channel == 1) {
                    uint8_t g6 = (word >> 5) & 0x3F;
                    value = (uint8_t)((g6 << 2) | (g6 >> 4));
                } else {
                    uint8_t r5 = (word >> 11) & 0x1F;
                    value = (uint8_t)((r5 << 3) | (r5 >> 2));
                }
                out[i] = value;
                if (++channel == 3u) {
                    channel = 0;
                    if (++x < v->bmp_width) word = pixel(v, x, y);
                }
            }
        }
        off += k;
        out += k;
        n -= k;
    }
}

/* ------------------------------------------------------------------ the folders */

static void dirent(const fos_usb_volume_t *v, uint8_t *e, const uint8_t sn[11], uint8_t attr, uint32_t cluster,
                   uint32_t size)
{
    memset(e, 0, 32);
    memcpy(e, sn, 11);
    e[11] = attr;
    put16(e + 14, v->pic.fat_time);
    put16(e + 16, v->pic.fat_date);
    put16(e + 18, v->pic.fat_date);
    put16(e + 22, v->pic.fat_time);
    put16(e + 24, v->pic.fat_date);
    put16(e + 26, cluster);
    put32(e + 28, size);
}

/* The long name's entries, which go before its short one's: how many. */
static int long_name(uint8_t *dst, const char *name, const uint8_t sn[11])
{
    static const uint8_t pos[13] = {1, 3, 5, 7, 9, 14, 16, 18, 20, 22, 24, 28, 30};
    int len = (int)strlen(name), n = (len + 12) / 13;
    uint8_t sum = 0;
    for (int i = 0; i < 11; i++) sum = (uint8_t)(((sum & 1u) << 7) + (sum >> 1) + sn[i]);
    for (int k = 0; k < n; k++) {
        int part = n - 1 - k;
        uint8_t *e = dst + 32 * k;
        memset(e, 0, 32);
        e[0] = (uint8_t)((part + 1) | (k == 0 ? 0x40 : 0));
        e[11] = 0x0F;
        e[13] = sum;
        for (int j = 0; j < 13; j++) {
            int at = part * 13 + j;
            uint32_t c = at < len ? (uint8_t)name[at] : at == len ? 0x0000u : 0xFFFFu;
            put16(e + pos[j], c);
        }
    }
    return n;
}

static const uint8_t LABEL[11] = {'F', 'R', 'A', 'M', 'E', 'O', 'S', ' ', ' ', ' ', ' '};

/* The file's long name and entry: at most 64 + 5 bytes, six entries. */
static uint8_t *file_entries(const fos_usb_volume_t *v, uint8_t *e)
{
    e += 32 * long_name(e, v->name, v->short_name);
    dirent(v, e, v->short_name, 0x20, FILE_CLUSTER, v->file_bytes);
    return e + 32;
}

static void root_sector(const fos_usb_volume_t *v, uint32_t index, uint8_t *out)
{
    if (index != 0) return;
    uint8_t *e = out;
    dirent(v, e, LABEL, 0x08, 0, 0);
    e += 32;
    if (!v->folder[0]) {
        file_entries(v, e);
        return;
    }
    uint8_t folder_short[11];
    short_name_for(v->folder, folder_short);
    memset(folder_short + 8, ' ', 3);
    e += 32 * long_name(e, v->folder, folder_short);
    dirent(v, e, folder_short, 0x10, DIR_CLUSTER, 0);
}

static void folder_sector(const fos_usb_volume_t *v, uint32_t index, uint8_t *out)
{
    if (index != 0 || !v->folder[0]) return;
    static const uint8_t DOT[11] = {'.', ' ', ' ', ' ', ' ', ' ', ' ', ' ', ' ', ' ', ' '};
    static const uint8_t DOTDOT[11] = {'.', '.', ' ', ' ', ' ', ' ', ' ', ' ', ' ', ' ', ' '};
    uint8_t *e = out;
    dirent(v, e, DOT, 0x10, DIR_CLUSTER, 0);
    e += 32;
    dirent(v, e, DOTDOT, 0x10, 0, 0);
    file_entries(v, e + 32);
}

static void fat_sector(const fos_usb_volume_t *v, uint32_t index, uint8_t *out)
{
    uint32_t last = FILE_CLUSTER + v->file_clusters - 1u;
    for (uint32_t i = 0; i < SECTOR / 2u; i++) {
        uint32_t c = index * (SECTOR / 2u) + i, value = 0;
        if (c == 0) value = 0xFFF8;
        else if (c == 1 || (c == DIR_CLUSTER && v->folder[0])) value = 0xFFFF;
        else if (c >= FILE_CLUSTER && c <= last) value = c == last ? 0xFFFF : c + 1u;
        put16(out + 2u * i, value);
    }
}

static void mbr(const fos_usb_volume_t *v, uint8_t *s)
{
    put32(s + 440, v->pic.serial);
    uint8_t *e = s + 446;
    e[1] = 0xFE; /* CHS: use the LBA */
    e[2] = 0xFF;
    e[3] = 0xFF;
    e[4] = 0x06; /* FAT16 */
    e[5] = 0xFE;
    e[6] = 0xFF;
    e[7] = 0xFF;
    put32(e + 8, PART_START);
    put32(e + 12, PART_SECTORS);
    s[510] = 0x55;
    s[511] = 0xAA;
}

static void boot(const fos_usb_volume_t *v, const geometry_t *g, uint8_t *s)
{
    s[0] = 0xEB;
    s[1] = 0x3C;
    s[2] = 0x90;
    memcpy(s + 3, "MSDOS5.0", 8);
    put16(s + 11, SECTOR);
    s[13] = SPC;
    put16(s + 14, RESERVED);
    s[16] = NUM_FATS;
    put16(s + 17, ROOT_ENTRIES);
    s[21] = 0xF8;
    put16(s + 22, g->fat_sectors);
    put16(s + 24, 63);
    put16(s + 26, 255);
    put32(s + 28, PART_START);
    put32(s + 32, PART_SECTORS);
    s[36] = 0x80;
    s[38] = 0x29;
    put32(s + 39, v->pic.serial);
    memcpy(s + 43, LABEL, 11);
    memcpy(s + 54, "FAT16   ", 8);
    s[62] = 0xEB; /* boot code: wait forever */
    s[63] = 0xFE;
    s[510] = 0x55;
    s[511] = 0xAA;
}

/* ------------------------------------------------------------------ the disk */

void fos_usb_volume_begin(fos_usb_volume_t *v, const fos_usb_picture_t *pic, uint8_t *seen, void *overlay,
                          uint32_t capacity)
{
    memset(v, 0, sizeof(*v));
    v->pic = *pic;
    geometry_t g = geometry();
    /* What the disk has room for after the folder's cluster. */
    uint32_t room = (g.clusters - (FILE_CLUSTER - 2u)) * CLUSTER_BYTES;
    if (pic->file) {
        v->file_bytes = umin(pic->file_len, room);
    } else {
        bool sideways = pic->turn == 90 || pic->turn == 270;
        uint32_t scale = pic->scale ? pic->scale : 1u;
        v->bmp_width = (sideways ? pic->height : pic->width) * scale;
        v->bmp_height = (sideways ? pic->width : pic->height) * scale;
        v->row_bytes = (v->bmp_width * 3u + 3u) & ~3u;
        v->file_bytes = umin(BMP_HEADER + v->row_bytes * v->bmp_height, room);
    }
    v->file_clusters = (v->file_bytes + CLUSTER_BYTES - 1u) / CLUSTER_BYTES;
    v->file_sectors = (v->file_bytes + SECTOR - 1u) / SECTOR;
    if (pic->folder && fos_usb_volume_name_ok(pic->folder)) snprintf(v->folder, sizeof(v->folder), "%s", pic->folder);
    fos_usb_volume_file_name(pic->name, pic->number, pic->file ? pic->extension : "bmp", v->name, sizeof(v->name));
    short_name_for(v->name, v->short_name);
    /* Its own short name per picture: a host that keys on it sees a new file. */
    char digits[7];
    snprintf(digits, sizeof(digits), "%06lu", (unsigned long)(pic->number % 1000000u));
    memcpy(v->short_name, "F", 1);
    memcpy(v->short_name + 1, digits, 6);
    v->short_name[7] = '~';
    v->seen = seen;
    if (seen) memset(seen, 0, (v->file_sectors + 7u) / 8u);
    if (overlay && capacity >= 1u && (capacity & (capacity - 1u)) == 0 && capacity <= 32768u) {
        uint8_t *at = overlay;
        v->data = at;
        at += (size_t)capacity * SECTOR;
        v->keys = (uint32_t *)(void *)at;
        at += 2u * capacity * sizeof(uint32_t);
        v->slots = (uint16_t *)(void *)at;
        v->capacity = capacity;
        memset(v->keys, 0xFF, 2u * capacity * sizeof(uint32_t));
    }
}

uint32_t fos_usb_volume_file_lba(const fos_usb_volume_t *v)
{
    (void)v;
    geometry_t g = geometry();
    return g.data + (FILE_CLUSTER - 2u) * SPC;
}

static void note_seen(fos_usb_volume_t *v, uint32_t sector)
{
    if (!v->seen || sector >= v->file_sectors) return;
    uint8_t bit = (uint8_t)(1u << (sector & 7u));
    if (v->seen[sector >> 3] & bit) return;
    v->seen[sector >> 3] |= bit;
    v->seen_count++;
}

void fos_usb_volume_read(fos_usb_volume_t *v, uint32_t lba, uint8_t *out)
{
    int h = overlay_find(v, lba, false);
    if (h >= 0) {
        memcpy(out, v->data + (size_t)v->slots[h] * SECTOR, SECTOR);
        return;
    }
    memset(out, 0, SECTOR);
    geometry_t g = geometry();
    if (lba == 0) {
        mbr(v, out);
    } else if (lba < PART_START) {
        /* the gap before the partition */
    } else if (lba == PART_START) {
        boot(v, &g, out);
    } else if (lba < g.fat1) {
        /* the reserved sectors */
    } else if (lba < g.root) {
        fat_sector(v, (lba - g.fat1) % g.fat_sectors, out);
    } else if (lba < g.data) {
        root_sector(v, lba - g.root, out);
    } else if (lba < DISK_SECTORS) {
        uint32_t cluster = 2u + (lba - g.data) / SPC, in = (lba - g.data) % SPC;
        if (cluster == DIR_CLUSTER) {
            folder_sector(v, in, out);
        } else if (cluster >= FILE_CLUSTER && cluster < FILE_CLUSTER + v->file_clusters) {
            uint32_t sector = (cluster - FILE_CLUSTER) * SPC + in;
            file_bytes(v, sector * SECTOR, out, SECTOR);
            note_seen(v, sector);
        }
    }
}

bool fos_usb_volume_write(fos_usb_volume_t *v, uint32_t lba, const uint8_t *in)
{
    int h = overlay_find(v, lba, true);
    if (h < 0) {
        v->overflowed = true;
        return false;
    }
    memcpy(v->data + (size_t)v->slots[h] * SECTOR, in, SECTOR);
    return true;
}

bool fos_usb_volume_read_whole(const fos_usb_volume_t *v)
{
    return v->file_sectors > 0 && v->seen_count >= v->file_sectors;
}
