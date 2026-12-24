#include "fos_spiffs_read.h"

#include <string.h>

/* SPIFFS as ESP-IDF sets it up (spiffs_nucleus.h, packed structs):
 *
 *   - a block's first page is its lookup: one 16-bit id for each of its 15
 *     other pages (0xFFFF free, 0 deleted, the top bit an index page), then,
 *     in the page's last four bytes, the magic and the erase count;
 *   - every other page starts with id, span and flags (5 bytes);
 *   - a file's header page (index page of span 0) goes on with its size at
 *     8, its type at 12, its name at 13 and its metadata, then the pages of
 *     its first 103 spans from 49; a later index page has 124 from 8;
 *   - a data page holds 251 bytes after its 5. */
#define PAGES_PER_BLOCK (FOS_SPIFFS_BLOCK / FOS_SPIFFS_PAGE)
#define ENTRIES (PAGES_PER_BLOCK - 1)
#define ID_FREE 0xFFFFu
#define ID_DELETED 0u
#define ID_INDEX 0x8000u
#define FLAG_USED 0x01u   /* 0: in use */
#define FLAG_FINAL 0x02u  /* 0: written whole */
#define FLAG_INDEX 0x04u  /* 0: an index page */
#define FLAG_IXDELE 0x40u /* 0: the file is being removed */
#define FLAG_DELET 0x80u  /* 0: deleted */
#define HEAD 5u
#define DATA (FOS_SPIFFS_PAGE - HEAD)
#define HEADER_SIZE_AT 8u
#define HEADER_NAME_AT 13u
#define HEADER_PAGES_AT 49u
#define HEADER_PAGES ((FOS_SPIFFS_PAGE - HEADER_PAGES_AT) / 2)
#define INDEX_PAGES_AT 8u
#define INDEX_PAGES ((FOS_SPIFFS_PAGE - INDEX_PAGES_AT) / 2)
#define SIZE_UNDEFINED 0xFFFFFFFFu
#define NO_PAGE 0xFFFFu

static uint16_t u16(const uint8_t *at)
{
    return (uint16_t)(at[0] | (at[1] << 8));
}

static uint32_t blocks(const fos_spiffs_t *fs)
{
    return fs->size / FOS_SPIFFS_BLOCK;
}

int fos_spiffs_present(const fos_spiffs_t *fs)
{
    uint32_t count = blocks(fs), looked = 0, said = 0;
    /* A block SPIFFS was erasing when the power went has no magic: one or
     * two of eight may be like that, a LittleFS or an erased chip has none. */
    for (uint32_t block = 0; block < count && looked < 8; block += (count > 8 ? count / 8 : 1), looked++) {
        uint8_t magic[2];
        if (fs->read(fs->ctx, block * FOS_SPIFFS_BLOCK + FOS_SPIFFS_PAGE - 4, magic, 2) != 0) return -1;
        if (u16(magic) == (uint16_t)(0x20140529u ^ FOS_SPIFFS_PAGE ^ (count - block))) said++;
    }
    return looked > 0 && said * 2 > looked;
}

/* A page that is whole and in use, an index page or not as asked, of this
 * span. SPIFFS asks no more of a page it reads (SPIFFS_VALIDATE_OBJIX,
 * _DATA): the id is the lookup's, and what a page's own header says of it
 * is compared only where SPIFFS compares it. The reader takes what SPIFFS
 * would have handed the frame, no less and no more. */
static bool live(const uint8_t *head, uint16_t span, bool index)
{
    uint8_t flags = head[4];
    if ((flags & FLAG_USED) != 0 || (flags & FLAG_FINAL) != 0 || (flags & FLAG_DELET) == 0) return false;
    if (((flags & FLAG_INDEX) == 0) != index) return false;
    return u16(head + 2) == span;
}

int fos_spiffs_next(const fos_spiffs_t *fs, uint32_t *cursor, fos_spiffs_file_t *file)
{
    uint32_t pages = blocks(fs) * PAGES_PER_BLOCK;
    uint8_t lookup[ENTRIES * 2];
    uint32_t have = UINT32_MAX;
    for (uint32_t page = *cursor; page < pages; page++) {
        uint32_t block = page / PAGES_PER_BLOCK, entry = page % PAGES_PER_BLOCK;
        if (entry == 0) continue;
        if (have != block) {
            if (fs->read(fs->ctx, block * FOS_SPIFFS_BLOCK, lookup, sizeof(lookup)) != 0) return -1;
            have = block;
        }
        uint16_t id = u16(lookup + (entry - 1) * 2);
        if (id == ID_FREE || id == ID_DELETED || (id & ID_INDEX) == 0) continue;
        uint8_t head[HEADER_PAGES_AT];
        if (fs->read(fs->ctx, page * FOS_SPIFFS_PAGE, head, sizeof(head)) != 0) return -1;
        if (!live(head, 0, true) || (head[4] & FLAG_IXDELE) == 0) continue;
        uint32_t size = (uint32_t)u16(head + HEADER_SIZE_AT) | ((uint32_t)u16(head + HEADER_SIZE_AT + 2) << 16);
        if (size == SIZE_UNDEFINED) size = 0; /* a file nothing was written to */
        if (size > fs->size) continue;
        file->page = (uint16_t)page;
        file->id = (uint16_t)(id & ~ID_INDEX);
        file->size = size;
        /* A header cut off before its name was written has none. */
        if (head[HEADER_NAME_AT] != '/' || memchr(head + HEADER_NAME_AT, '\0', FOS_SPIFFS_NAME) == NULL) continue;
        memcpy(file->name, head + HEADER_NAME_AT, FOS_SPIFFS_NAME);
        file->name[FOS_SPIFFS_NAME] = '\0';
        file->index_span = 0;
        file->index_page = (uint16_t)page;
        *cursor = page + 1;
        return 1;
    }
    *cursor = pages;
    return 0;
}

/* The file's index page of span `span` (1 and up), or NO_PAGE; -1 unread. */
static int32_t find_index(const fos_spiffs_t *fs, const fos_spiffs_file_t *file, uint16_t span)
{
    uint32_t count = blocks(fs);
    uint16_t want = (uint16_t)(file->id | ID_INDEX);
    for (uint32_t block = 0; block < count; block++) {
        uint8_t lookup[ENTRIES * 2];
        if (fs->read(fs->ctx, block * FOS_SPIFFS_BLOCK, lookup, sizeof(lookup)) != 0) return -1;
        for (uint32_t entry = 0; entry < ENTRIES; entry++) {
            if (u16(lookup + entry * 2) != want) continue;
            uint32_t page = block * PAGES_PER_BLOCK + 1 + entry;
            uint8_t head[HEAD];
            if (fs->read(fs->ctx, page * FOS_SPIFFS_PAGE, head, sizeof(head)) != 0) return -1;
            if (u16(head) == want && live(head, span, true)) return (int32_t)page;
        }
    }
    return NO_PAGE;
}

int32_t fos_spiffs_read(const fos_spiffs_t *fs, fos_spiffs_file_t *file, uint32_t offset, void *out, uint32_t len)
{
    if (offset >= file->size) return 0;
    if (len > file->size - offset) len = file->size - offset;
    uint32_t pages = blocks(fs) * PAGES_PER_BLOCK, done = 0;
    while (done < len) {
        uint32_t span = (offset + done) / DATA, within = (offset + done) % DATA;
        uint16_t index_span = span < HEADER_PAGES ? 0 : (uint16_t)(1 + (span - HEADER_PAGES) / INDEX_PAGES);
        uint32_t entry = span < HEADER_PAGES ? span : (span - HEADER_PAGES) % INDEX_PAGES;
        if (file->index_span != index_span) {
            int32_t found = index_span == 0 ? (int32_t)file->page : find_index(fs, file, index_span);
            if (found < 0 || found == NO_PAGE) return -1;
            file->index_span = index_span;
            file->index_page = (uint16_t)found;
        }
        uint8_t at[2];
        uint32_t table = (index_span == 0 ? HEADER_PAGES_AT : INDEX_PAGES_AT) + entry * 2;
        if (fs->read(fs->ctx, (uint32_t)file->index_page * FOS_SPIFFS_PAGE + table, at, 2) != 0) return -1;
        uint32_t page = u16(at);
        if (page >= pages || page % PAGES_PER_BLOCK == 0) return -1;
        uint8_t head[HEAD];
        if (fs->read(fs->ctx, page * FOS_SPIFFS_PAGE, head, sizeof(head)) != 0) return -1;
        if (!live(head, (uint16_t)span, false)) return -1;
        uint32_t take = DATA - within;
        if (take > len - done) take = len - done;
        if (fs->read(fs->ctx, page * FOS_SPIFFS_PAGE + HEAD + within, (uint8_t *)out + done, take) != 0) return -1;
        done += take;
    }
    return (int32_t)done;
}
