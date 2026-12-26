#include "fos_state_migrate.h"

#include <stdlib.h>
#include <string.h>

#include "fos_state_usage.h"

/* The journal is the scratch's first block. Its header:
 *
 *    0  the mark           8  the partition's length   12  SPIFFS's page
 *   14  blocks copied     16  how many ids follow
 *   20  the ids of files another of the same name hides (a write that failed
 *       leaves such): once the first has gone, nothing else tells them
 *  148  a CRC of all that
 *
 * and at 1024 a bit for each block of the partition, cleared when it is let
 * go. */
static const char k_mark[8] = {'F', 'O', 'S', 'm', 'o', 'v', 'e', '1'};
#define HIDDEN_MAX 64u
#define HEADER_CRC_AT 148u
#define HEADER_BYTES 152u
#define BITS_AT 1024u
#define BITS_MAX (FOS_MIGRATE_BLOCK - BITS_AT)

#define BLOCK FOS_MIGRATE_BLOCK
/* A big file lets its blocks go this often. */
#define PIECE (8u * BLOCK)
/* The room LittleFS keeps to move its own blocks about in. */
#define SPARE_BLOCKS 8u
#define FOLDERS_MAX 256u

enum { ASSET = 1, FOLDER = 2, GONE = 4 };

struct fos_migrate_file {
    uint16_t page, id;
    uint32_t size, hash;
    uint8_t is;
};
typedef struct fos_migrate_file entry_t;

static void put(uint8_t *at, uint32_t value, int bytes)
{
    for (int i = 0; i < bytes; i++) at[i] = (uint8_t)(value >> (8 * i));
}

static uint32_t get(const uint8_t *at, int bytes)
{
    uint32_t value = 0;
    for (int i = 0; i < bytes; i++) value |= (uint32_t)at[i] << (8 * i);
    return value;
}

static uint32_t crc(const uint8_t *data, uint32_t len)
{
    uint32_t sum = 0xFFFFFFFFu;
    while (len-- > 0) {
        sum ^= *data++;
        for (int i = 0; i < 8; i++) sum = (sum >> 1) ^ (0xEDB88320u & (0u - (sum & 1)));
    }
    return ~sum;
}

static uint32_t hash(const char *text, size_t len)
{
    return crc((const uint8_t *)text, (uint32_t)len);
}

/* 1 with a journal's header in `head`, 0 when there is none, -1 unread. */
static int header_read(const fos_migrate_io_t *io, uint8_t *head)
{
    uint32_t blocks = io->state_size / BLOCK;
    if (io->scratch_size < 3 * BLOCK) return 0;
    if (io->scratch_read(io->ctx, 0, head, HEADER_BYTES) != 0) return -1;
    return memcmp(head, k_mark, sizeof(k_mark)) == 0 && get(head + HEADER_CRC_AT, 4) == crc(head, HEADER_CRC_AT) &&
           get(head + 8, 4) == io->state_size && get(head + 14, 2) <= blocks &&
           (get(head + 14, 2) + 1) * BLOCK <= io->scratch_size && get(head + 16, 2) <= HIDDEN_MAX;
}

int fos_state_migrate_pending(const fos_migrate_io_t *io)
{
    uint8_t head[HEADER_BYTES];
    return header_read(io, head);
}

static bool let_go(const fos_migrate_t *m, uint32_t block)
{
    return (m->journal[block / 8] & (1u << (block % 8))) == 0;
}

bool fos_state_migrate_holds(const fos_migrate_t *m, uint32_t block)
{
    return block >= m->out && block < m->blocks && !let_go(m, block);
}

/* The SPIFFS as it was: a copied block from the scratch, and one let go is
 * LittleFS's now, so it reads as erased. */
static int spiffs_flash(void *ctx, uint32_t offset, void *out, uint32_t len)
{
    fos_migrate_t *m = ctx;
    uint32_t block = offset / BLOCK, within = offset % BLOCK, ids = BLOCK / m->fs.page * 2 - 2;
    if (block >= m->blocks || within + len > BLOCK) return -1;
    if (m->lookups != NULL && within + len <= ids) {
        memcpy(out, m->lookups + block * ids + within, len);
        return 0;
    }
    if (m->copied && let_go(m, block)) {
        memset(out, 0xFF, len);
        return 0;
    }
    const fos_migrate_io_t *io = m->io;
    int err = m->copied && block < m->out ? io->scratch_read(io->ctx, BLOCK + offset, out, len)
                                          : io->state_read(io->ctx, offset, out, len);
    if (err != 0) m->unread = true;
    return err;
}

bool fos_state_migrate_path(const char *name, char *out, bool *folder)
{
    size_t len = strlen(name);
    *folder = false;
    if (name[0] != '/' || len < 2 || len > FOS_SPIFFS_NAME) return false;
    bool asset = strncmp(name, "/a/", 3) == 0;
    /* A folder's marker is the one hidden name the firmware writes. */
    bool marker = asset && len > 5 && strcmp(name + len - 3, "/.k") == 0;
    if (marker) len -= 3;
    for (size_t i = 0; i + 1 < len; i++) {
        if (name[i] == '/' && (name[i + 1] == '/' || name[i + 1] == '.')) return false;
    }
    if (name[len - 1] == '/') return false;
    bool slot = strncmp(name, "/scene-", 7) == 0 && len > 5 && strcmp(name + len - 5, ".json") == 0;
    size_t at = 0;
    if (slot) {
        out[0] = '/';
        out[1] = 's';
        at = 2;
    }
    memcpy(out + at, name, len);
    out[at + len] = '\0';
    *folder = marker;
    return true;
}

/* ------------------------------------------------------- what is to go */

static int entry_open(const fos_migrate_t *m, const entry_t *entry, fos_spiffs_file_t *file, char *path)
{
    bool folder;
    if (fos_spiffs_at(&m->fs, entry->page, entry->id, file) != 1) return -1;
    return fos_state_migrate_path(file->name, path, &folder) ? 0 : -1;
}

/* The pages of the file's data spans from `from` up to `to`, and the index
 * pages that name nothing after them, added to `held` or taken off. How far
 * it got: `to`, but where the pages do not hold together. */
static uint32_t count_pages(const fos_migrate_t *m, fos_spiffs_file_t *file, uint32_t from, uint32_t to, int by,
                            uint8_t *held)
{
    uint32_t per_block = BLOCK / m->fs.page;
    for (uint32_t span = from; span < to; span++) {
        uint16_t index;
        int32_t page = fos_spiffs_page(&m->fs, file, span, &index);
        if (page < 0) return span;
        held[(uint32_t)page / per_block] += by;
        if (index != 0) held[index / per_block] += by;
    }
    return to;
}

static uint32_t spans(const fos_migrate_t *m, uint32_t size)
{
    uint32_t each = fos_spiffs_span_bytes(&m->fs);
    return (size + each - 1) / each;
}

/* The files into m->files and their pages into m->held. A name nothing of
 * the firmware wrote and a file SPIFFS could not have read stay behind; a
 * second file of one name is not there, as for SPIFFS. `hidden` are the ids
 * of those: found here at the start of a move, given after a cut. */
static int find_files(fos_migrate_t *m, uint16_t *hidden, uint32_t *hidden_count, bool first, int *left)
{
    fos_spiffs_file_t file;
    uint32_t cursor = 0, count = 0;
    int found;
    while ((found = fos_spiffs_next(&m->fs, &cursor, &file)) == 1) count++;
    if (found < 0) return -1;
    m->files = calloc(count + 1, sizeof(entry_t));
    if (m->files == NULL) return -1;
    cursor = 0;
    while (m->count < count && (found = fos_spiffs_next(&m->fs, &cursor, &file)) == 1) {
        char path[FOS_MIGRATE_PATH], other[FOS_MIGRATE_PATH];
        bool folder, hides = false;
        for (uint32_t i = 0; i < *hidden_count && !hides; i++) hides = hidden[i] == file.id;
        if (hides) continue;
        if (!fos_state_migrate_path(file.name, path, &folder)) {
            (*left)++;
            continue;
        }
        uint32_t sum = hash(path, strlen(path));
        for (uint32_t i = 0; i < m->count && !hides; i++) {
            fos_spiffs_file_t was;
            hides = m->files[i].hash == sum && entry_open(m, &m->files[i], &was, other) == 0 && strcmp(path, other) == 0;
        }
        if (hides) {
            if (first) {
                /* With all of the SPIFFS in the scratch the first one stays
                 * to be found. */
                if (*hidden_count < HIDDEN_MAX) hidden[(*hidden_count)++] = file.id;
                else if (m->out < m->blocks) return FOS_MIGRATE_NO_FIT;
            }
            continue;
        }
        m->files[m->count++] = (entry_t){
            .page = file.page, .id = file.id, .size = folder ? 0 : file.size, .hash = sum,
            .is = (uint8_t)((strncmp(path, "/a/", 3) == 0 ? ASSET : 0) | (folder ? FOLDER : 0)),
        };
    }
    return found < 0 ? -1 : 0;
}

/* Every file still to go: what of it is on LittleFS already (`mounted`), and
 * its other pages held. */
static int hold_files(fos_migrate_t *m, bool mounted, fos_migrate_result_t *result)
{
    uint32_t per_block = BLOCK / m->fs.page;
    for (uint32_t i = 0; i < m->count; i++) {
        entry_t *entry = &m->files[i];
        fos_spiffs_file_t file;
        char path[FOS_MIGRATE_PATH];
        if (entry_open(m, entry, &file, path) != 0) return -1;
        int32_t there = mounted && (entry->is & FOLDER) == 0 ? m->io->length(m->io->ctx, path) : -1;
        if (there >= 0 && (uint32_t)there >= entry->size) {
            entry->is |= GONE;
            result->moved++;
            continue;
        }
        uint32_t from = there > 0 ? (uint32_t)there / fos_spiffs_span_bytes(&m->fs) : 0;
        uint32_t to = spans(m, entry->size), got = count_pages(m, &file, from, to, 1, m->held);
        if (m->unread) return -1;
        if (got < to) {
            if (entry_open(m, entry, &file, path) != 0) return -1;
            count_pages(m, &file, from, got, -1, m->held);
            entry->is |= GONE;
            result->left++;
            continue;
        }
        m->held[entry->page / per_block]++;
    }
    return m->unread ? -1 : 0;
}

/* ------------------------------------------------------- whether it fits */

static uint32_t data_blocks(const fos_migrate_t *m, uint32_t bytes)
{
    return (uint32_t)(fos_littlefs_footprint(bytes, m->io->inline_max) / BLOCK);
}

/* The move gone through on paper: at each piece the blocks LittleFS may take
 * against those it needs. Its folders' blocks are reckoned high: a pair is
 * split when it is half full, so one holds 800 bytes at the least. */
static int fits(const fos_migrate_t *m)
{
    uint32_t each = fos_spiffs_span_bytes(&m->fs), per_block = BLOCK / m->fs.page;
    uint8_t *held = malloc(m->blocks);
    uint32_t *folders = malloc(FOLDERS_MAX * sizeof(*folders));
    uint32_t used = 4, names = 0, known = 0;
    int answer = held != NULL && folders != NULL ? FOS_MIGRATE_DONE : FOS_MIGRATE_STOPPED;
    if (answer == FOS_MIGRATE_DONE) memcpy(held, m->held, m->blocks);
    for (int pass = 0; pass < 2; pass++) {
        for (uint32_t i = 0; i < m->count && answer == FOS_MIGRATE_DONE; i++) {
            const entry_t *entry = &m->files[i];
            if ((entry->is & GONE) != 0 || ((entry->is & ASSET) != 0) != (pass == 1)) continue;
            fos_spiffs_file_t file;
            char path[FOS_MIGRATE_PATH];
            if (entry_open(m, entry, &file, path) != 0) {
                answer = FOS_MIGRATE_STOPPED;
                break;
            }
            size_t len = strlen(path);
            for (size_t at = 1; at <= len; at++) {
                if (path[at] != '/' && !(at == len && (entry->is & FOLDER) != 0)) continue;
                uint32_t sum = hash(path, at), seen = 0;
                while (seen < known && folders[seen] != sum) seen++;
                if (seen < known) continue;
                if (known < FOLDERS_MAX) folders[known++] = sum;
                used += 2;
                names += 64;
            }
            names += 24 + (uint32_t)len + (entry->size <= m->io->inline_max ? entry->size : 0);
            uint32_t span = 0;
            for (uint32_t at = 0;;) {
                uint32_t next = entry->size - at > PIECE ? at + PIECE : entry->size, room = 0;
                for (uint32_t block = 0; block < m->blocks; block++) room += block < m->out || held[block] == 0;
                if (used + names / 800 * 2 + data_blocks(m, next) + SPARE_BLOCKS > room) {
                    answer = FOS_MIGRATE_NO_FIT;
                    break;
                }
                uint32_t to = next == entry->size ? spans(m, next) : next / each;
                if (count_pages(m, &file, span, to, -1, held) != to) {
                    answer = FOS_MIGRATE_STOPPED;
                    break;
                }
                span = to;
                at = next;
                if (at == entry->size) break;
            }
            used += data_blocks(m, entry->size);
            held[entry->page / per_block]--;
        }
    }
    free(held);
    free(folders);
    return answer;
}

/* ------------------------------------------------------------ the journal */

static int start_journal(fos_migrate_t *m, const uint16_t *hidden, uint32_t hidden_count)
{
    const fos_migrate_io_t *io = m->io;
    uint32_t half = BLOCK / 2;
    if (io->before != NULL) io->before(io->ctx);
    if (io->scratch_erase(io->ctx, 0, (1 + m->out) * BLOCK) != 0) return -1;
    for (uint32_t offset = 0; offset < m->out * BLOCK; offset += BLOCK) {
        if (io->state_read(io->ctx, offset, m->work, BLOCK) != 0) return -1;
        if (io->scratch_write(io->ctx, BLOCK + offset, m->work, BLOCK) != 0) return -1;
    }
    for (uint32_t offset = 0; offset < m->out * BLOCK; offset += half) {
        if (io->state_read(io->ctx, offset, m->work, half) != 0) return -1;
        if (io->scratch_read(io->ctx, BLOCK + offset, m->work + half, half) != 0) return -1;
        if (memcmp(m->work, m->work + half, half) != 0) return -1;
    }
    uint8_t head[HEADER_BYTES] = {0};
    memcpy(head, k_mark, sizeof(k_mark));
    put(head + 8, io->state_size, 4);
    put(head + 12, m->fs.page, 2);
    put(head + 14, m->out, 2);
    put(head + 16, hidden_count, 2);
    for (uint32_t i = 0; i < hidden_count; i++) put(head + 20 + 2 * i, hidden[i], 2);
    put(head + HEADER_CRC_AT, crc(head, HEADER_CRC_AT), 4);
    return io->scratch_write(io->ctx, 0, head, sizeof(head));
}

/* The mark is written over before the block is erased: an erase cut short
 * can leave a header that reads and bits that do not say the truth. */
static int end_journal(const fos_migrate_io_t *io)
{
    uint8_t zero[HEADER_BYTES] = {0};
    if (io->scratch_write(io->ctx, 0, zero, sizeof(zero)) != 0) return -1;
    return io->scratch_erase(io->ctx, 0, BLOCK);
}

/* Lets go of every block nothing still to go has a page in: in the scratch
 * first, read back, and only then for LittleFS. */
static int release(fos_migrate_t *m)
{
    const fos_migrate_io_t *io = m->io;
    uint32_t ids = BLOCK / m->fs.page * 2 - 2, bytes = (m->blocks + 7) / 8;
    for (uint32_t at = 0; at < bytes;) {
        uint32_t len = 0;
        for (; at + len < bytes && len < BLOCK; len++) {
            uint8_t now = m->journal[at + len];
            for (uint32_t bit = 0; bit < 8; bit++) {
                uint32_t block = (at + len) * 8 + bit;
                if (block >= m->out && block < m->blocks && m->held[block] == 0) now &= (uint8_t)~(1u << bit);
            }
            if (now == m->journal[at + len]) break;
            m->work[len] = now;
        }
        if (len == 0) {
            at++;
            continue;
        }
        if (io->scratch_write(io->ctx, BITS_AT + at, m->work, len) != 0) return -1;
        for (uint32_t i = 0; i < len; i++) {
            uint8_t said;
            if (io->scratch_read(io->ctx, BITS_AT + at + i, &said, 1) != 0 || said != m->work[i]) return -1;
        }
        memcpy(m->journal + at, m->work, len);
        for (uint32_t block = at * 8; block < (at + len) * 8 && block < m->blocks; block++) {
            if (let_go(m, block)) memset(m->lookups + block * ids, 0xFF, ids);
        }
        at += len;
    }
    return 0;
}

/* ---------------------------------------------------------------- the move */

/* 0 across, 1 left behind, -1 stopped. */
static int move_file(fos_migrate_t *m, entry_t *entry)
{
    const fos_migrate_io_t *io = m->io;
    fos_spiffs_file_t file, pages;
    char path[FOS_MIGRATE_PATH];
    if (entry_open(m, entry, &file, path) != 0) return -1;
    pages = file;
    for (char *slash = strchr(path + 1, '/'); slash != NULL; slash = strchr(slash + 1, '/')) {
        *slash = '\0';
        io->mkdir(io->ctx, path);
        *slash = '/';
    }
    uint32_t each = fos_spiffs_span_bytes(&m->fs), end = spans(m, entry->size), at = 0;
    int said = 0;
    if ((entry->is & FOLDER) != 0) {
        said = io->mkdir(io->ctx, path) == 0 ? 0 : 1;
    } else {
        int32_t there = io->length(io->ctx, path);
        if (there > 0) at = (uint32_t)there;
        uint32_t span = at / each;
        said = io->open(io->ctx, path) == 0 ? 0 : 1;
        bool opened = said == 0;
        while (said == 0 && at < entry->size) {
            uint32_t want = PIECE - at % PIECE;
            int32_t len = fos_spiffs_read(&m->fs, &file, at, m->work, want < BLOCK ? want : BLOCK);
            if (len <= 0) said = -1;
            else if (io->write(io->ctx, m->work, (uint32_t)len) != 0) said = 1;
            else at += (uint32_t)len;
            if (said != 0 || at % PIECE != 0 || at >= entry->size) continue;
            if (io->sync(io->ctx) != 0) {
                said = 1;
                break;
            }
            if (m->out == m->blocks) continue;
            uint32_t to = at / each;
            if (count_pages(m, &pages, span, to, -1, m->held) != to || release(m) != 0) said = -1;
            span = to;
        }
        if (opened && io->close(io->ctx) != 0 && said == 0) said = 1;
        /* Across or left behind, its other pages are nobody's now. */
        if (said >= 0 && count_pages(m, &pages, span, end, -1, m->held) != end) said = -1;
    }
    if (said < 0 || (said == 1 && io->drop(io->ctx, path) != 0)) return -1;
    entry->is |= GONE;
    m->held[entry->page / (BLOCK / m->fs.page)]--;
    return m->out < m->blocks && release(m) != 0 ? -1 : said;
}

static int run(fos_migrate_t *m, fos_migrate_result_t *result)
{
    const fos_migrate_io_t *io = m->io;
    uint8_t head[HEADER_BYTES];
    uint16_t hidden[HIDDEN_MAX];
    uint32_t hidden_count = 0, bits = (m->blocks + 7) / 8;
    int pending = header_read(io, head);
    bool begun = false;
    if (pending < 0) return FOS_MIGRATE_STOPPED;
    if (pending) {
        m->fs.page = get(head + 12, 2);
        if (m->fs.page != 256 && m->fs.page != 512) return FOS_MIGRATE_STOPPED;
        m->out = get(head + 14, 2);
        hidden_count = get(head + 16, 2);
        for (uint32_t i = 0; i < hidden_count; i++) hidden[i] = (uint16_t)get(head + 20 + 2 * i, 2);
    } else {
        int present = 0;
        for (m->fs.page = 256; m->fs.page <= 512; m->fs.page *= 2) {
            present = fos_spiffs_present(&m->fs);
            if (present != 0) break;
        }
        if (present != 1) return present < 0 ? FOS_MIGRATE_STOPPED : FOS_MIGRATE_NONE;
        m->out = io->scratch_size / BLOCK;
        if (m->out < 3 || bits > BITS_MAX) return FOS_MIGRATE_NO_FIT;
        m->out = m->out - 1 < m->blocks ? m->out - 1 : m->blocks;
    }
    uint32_t ids = BLOCK / m->fs.page * 2 - 2;
    uint8_t *lookups = malloc(m->blocks * ids);
    m->held = calloc(m->blocks, 1);
    m->journal = malloc(bits);
    m->work = malloc(BLOCK);
    if (lookups == NULL || m->held == NULL || m->journal == NULL || m->work == NULL) {
        free(lookups);
        return FOS_MIGRATE_STOPPED;
    }
    memset(m->journal, 0xFF, bits);
    if (pending) {
        if (io->scratch_read(io->ctx, BITS_AT, m->journal, bits) != 0) {
            free(lookups);
            return FOS_MIGRATE_STOPPED;
        }
        for (uint32_t block = 0; block < m->blocks && !begun; block++) begun = let_go(m, block);
        m->copied = true;
    }
    int err = 0;
    for (uint32_t block = 0; block < m->blocks && err == 0; block++) {
        err = spiffs_flash(m, block * BLOCK, lookups + block * ids, ids);
    }
    m->lookups = lookups; /* freed with the rest, read from here on */
    if (err != 0) return FOS_MIGRATE_STOPPED;

    /* Until the first block is let go the SPIFFS is whole, and the LittleFS
     * is made again; from then on it holds what the SPIFFS does not. */
    if (begun) {
        int mounted = io->begin(io->ctx, false);
        if (mounted == 1) return end_journal(io) == 0 ? FOS_MIGRATE_NONE : FOS_MIGRATE_STOPPED;
        if (mounted != 0) return FOS_MIGRATE_STOPPED;
    }
    int said = find_files(m, hidden, &hidden_count, !pending, &result->left);
    if (said != 0) return said;
    if (hold_files(m, begun, result) != 0) return FOS_MIGRATE_STOPPED;
    if (!pending) {
        if (m->out < m->blocks && (said = fits(m)) != FOS_MIGRATE_DONE) return said;
        if (start_journal(m, hidden, hidden_count) != 0) return FOS_MIGRATE_STOPPED;
        m->copied = true;
    }
    if (!begun && io->begin(io->ctx, true) != 0) return FOS_MIGRATE_STOPPED;
    if (m->out < m->blocks && release(m) != 0) return FOS_MIGRATE_STOPPED;
    /* What the frame cannot do without first: where LittleFS has no room for
     * all of it (a small file costs a block there), an asset stays behind. */
    for (int pass = 0; pass < 2; pass++) {
        for (uint32_t i = 0; i < m->count; i++) {
            entry_t *entry = &m->files[i];
            if ((entry->is & GONE) != 0 || ((entry->is & ASSET) != 0) != (pass == 1)) continue;
            int went = move_file(m, entry);
            if (went < 0) return FOS_MIGRATE_STOPPED;
            if (went > 0) result->left++;
            else if ((entry->is & FOLDER) == 0) result->moved++;
        }
    }
    return end_journal(io) == 0 ? FOS_MIGRATE_DONE : FOS_MIGRATE_STOPPED;
}

int fos_state_migrate(const fos_migrate_io_t *io, fos_migrate_t *m, fos_migrate_result_t *result)
{
    memset(m, 0, sizeof(*m));
    memset(result, 0, sizeof(*result));
    m->io = io;
    m->blocks = io->state_size / BLOCK;
    m->fs = (fos_spiffs_t){spiffs_flash, m, io->state_size, 256};
    int said = run(m, result);
    free(m->lookups);
    free(m->held);
    free(m->journal);
    free(m->work);
    free(m->files);
    memset(m, 0, sizeof(*m));
    return said;
}
