/* The test pictures kept on flash, so they outlive a power cut (the display
 * cuts its USB port's power when it sleeps). The "pics" partition holds a
 * catalog in its first 4 KB and the files after it, each from a 4 KB
 * boundary. The whole partition is mapped, so a file is served straight from
 * flash through the cache. A file replaced or cleared keeps its bytes until
 * "clear" lets the space be used again. */

#include <stdio.h>
#include <string.h>

#include "esp_partition.h"

#include "stick.h"

#define PICS_MAGIC 0x53434950u /* "PICS" */
#define CAT_BYTES  4096u

typedef struct {
    char name[56];
    uint32_t off, len;
} ent_t;

typedef struct {
    uint32_t magic, count, end, pad[13];
    ent_t e[PICS_MAX];
} cat_t;

static const esp_partition_t *s_part;
static const uint8_t *s_map;
static cat_t s_cat;
static uint32_t s_wr_off, s_wr_len, s_wr_got;
static char s_wr_name[56];

static bool cat_save(void)
{
    if (esp_partition_erase_range(s_part, 0, CAT_BYTES) != ESP_OK) return false;
    return esp_partition_write(s_part, 0, &s_cat, sizeof s_cat) == ESP_OK;
}

void pics_init(void)
{
    s_part = esp_partition_find_first(ESP_PARTITION_TYPE_DATA, 0x40, "pics");
    if (!s_part) {
        lg("no pics partition: pictures can not be kept on flash");
        return;
    }
    esp_partition_mmap_handle_t h;
    const void *p = NULL;
    if (esp_partition_mmap(s_part, 0, s_part->size, ESP_PARTITION_MMAP_DATA, &p, &h) != ESP_OK) {
        lg("the pics partition does not map");
        s_part = NULL;
        return;
    }
    s_map = p;
    esp_partition_read(s_part, 0, &s_cat, sizeof s_cat);
    if (s_cat.magic != PICS_MAGIC || s_cat.count > PICS_MAX || s_cat.end > s_part->size) {
        memset(&s_cat, 0, sizeof s_cat);
        s_cat.magic = PICS_MAGIC;
        s_cat.end = CAT_BYTES;
    }
    lg("pictures on flash: %u, %u KB free", (unsigned)s_cat.count, (unsigned)(pics_room() / 1024));
}

uint32_t pics_room(void)
{
    return s_part ? s_part->size - s_cat.end : 0;
}

int pics_list(pic_t *out, int max)
{
    int n = 0;
    for (uint32_t i = 0; s_part && i < s_cat.count && n < max; i++, n++) {
        snprintf(out[n].name, sizeof out[n].name, "%s", s_cat.e[i].name);
        out[n].data = s_map + s_cat.e[i].off;
        out[n].len = s_cat.e[i].len;
    }
    return n;
}

const char *pics_begin(const char *name, uint32_t len)
{
    if (!s_part) return "no pics partition";
    if (len > pics_room()) return "no room on flash: clear first";
    bool known = false;
    for (uint32_t i = 0; i < s_cat.count; i++) known |= strcmp(s_cat.e[i].name, name) == 0;
    if (!known && s_cat.count >= PICS_MAX) return "the catalog is full: clear first";
    s_wr_off = s_cat.end;
    s_wr_len = len;
    s_wr_got = 0;
    snprintf(s_wr_name, sizeof s_wr_name, "%s", name);
    uint32_t span = (len + 4095u) & ~4095u;
    if (esp_partition_erase_range(s_part, s_wr_off, span) != ESP_OK) return "the flash did not erase";
    return NULL;
}

bool pics_write(const uint8_t *data, uint32_t n)
{
    if (s_wr_got + n > s_wr_len) return false;
    if (esp_partition_write(s_part, s_wr_off + s_wr_got, data, n) != ESP_OK) return false;
    s_wr_got += n;
    return true;
}

bool pics_end(void)
{
    if (s_wr_got != s_wr_len) return false;
    uint32_t i = 0;
    while (i < s_cat.count && strcmp(s_cat.e[i].name, s_wr_name) != 0) i++;
    if (i == s_cat.count) s_cat.count++;
    snprintf(s_cat.e[i].name, sizeof s_cat.e[i].name, "%s", s_wr_name);
    s_cat.e[i].off = s_wr_off;
    s_cat.e[i].len = s_wr_len;
    s_cat.end = (s_wr_off + s_wr_len + 4095u) & ~4095u;
    return cat_save();
}

bool pics_remove(const char *name)
{
    for (uint32_t i = 0; i < s_cat.count; i++) {
        if (strcmp(s_cat.e[i].name, name) != 0) continue;
        memmove(&s_cat.e[i], &s_cat.e[i + 1], (s_cat.count - i - 1) * sizeof s_cat.e[0]);
        s_cat.count--;
        return cat_save();
    }
    return false;
}

bool pics_clear(void)
{
    if (!s_part) return false;
    memset(&s_cat, 0, sizeof s_cat);
    s_cat.magic = PICS_MAGIC;
    s_cat.end = CAT_BYTES;
    return cat_save();
}
