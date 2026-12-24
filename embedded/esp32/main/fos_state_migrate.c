#include "fos_state_migrate.h"

#include <string.h>

#include "fos_spiffs_read.h"

/* The header: the mark, the copy's length and that length inverted. Written
 * after the copy was read back, so any part of it missing is no header. */
static const char k_mark[8] = {'F', 'O', 'S', 's', 't', 'a', 't', 'e'};
#define HEADER_BYTES 16u

static void put32(uint8_t *at, uint32_t value)
{
    for (int i = 0; i < 4; i++) at[i] = (uint8_t)(value >> (8 * i));
}

static void header(const fos_migrate_io_t *io, uint8_t *out)
{
    memcpy(out, k_mark, sizeof(k_mark));
    put32(out + 8, io->state_size);
    put32(out + 12, ~io->state_size);
}

bool fos_state_migrate_pending(const fos_migrate_io_t *io)
{
    uint8_t want[HEADER_BYTES], have[HEADER_BYTES];
    header(io, want);
    return io->spare_read(io->ctx, 0, have, sizeof(have)) == 0 && memcmp(want, have, sizeof(have)) == 0;
}

static int copy(const fos_migrate_io_t *io)
{
    uint32_t size = io->state_size, half = FOS_MIGRATE_WORK / 2;
    if (io->spare_size < FOS_MIGRATE_HEAD + size) return -1;
    if (io->before_copy != NULL) io->before_copy(io->ctx);
    if (io->spare_erase(io->ctx, 0, FOS_MIGRATE_HEAD + size) != 0) return -1;
    for (uint32_t offset = 0; offset < size; offset += FOS_MIGRATE_WORK) {
        uint32_t len = size - offset < FOS_MIGRATE_WORK ? size - offset : FOS_MIGRATE_WORK;
        if (io->state_read(io->ctx, offset, io->work, len) != 0) return -1;
        if (io->spare_write(io->ctx, FOS_MIGRATE_HEAD + offset, io->work, len) != 0) return -1;
    }
    for (uint32_t offset = 0; offset < size; offset += half) {
        uint32_t len = size - offset < half ? size - offset : half;
        if (io->state_read(io->ctx, offset, io->work, len) != 0) return -1;
        if (io->spare_read(io->ctx, FOS_MIGRATE_HEAD + offset, io->work + half, len) != 0) return -1;
        if (memcmp(io->work, io->work + half, len) != 0) return -1;
    }
    uint8_t head[HEADER_BYTES];
    header(io, head);
    return io->spare_write(io->ctx, 0, head, sizeof(head));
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

static int copy_read(void *ctx, uint32_t offset, void *out, uint32_t len)
{
    const fos_migrate_io_t *io = ctx;
    return io->spare_read(io->ctx, FOS_MIGRATE_HEAD + offset, out, len);
}

static int restore(const fos_migrate_io_t *io, fos_migrate_result_t *result)
{
    fos_spiffs_t fs = {copy_read, (void *)io, io->state_size};
    if (io->begin(io->ctx) != 0) return -1;
    /* What the frame cannot do without first: when LittleFS has no room for
     * all of it (a small file costs a block there), an asset stays behind. */
    for (int pass = 0; pass < 2; pass++) {
        uint32_t cursor = 0;
        fos_spiffs_file_t file;
        int found;
        while ((found = fos_spiffs_next(&fs, &cursor, &file)) == 1) {
            if ((strncmp(file.name, "/a/", 3) == 0) != (pass == 1)) continue;
            char path[FOS_MIGRATE_PATH];
            bool folder;
            if (!fos_state_migrate_path(file.name, path, &folder)) {
                result->left++;
                continue;
            }
            for (char *slash = strchr(path + 1, '/'); slash != NULL; slash = strchr(slash + 1, '/')) {
                *slash = '\0';
                io->mkdir(io->ctx, path);
                *slash = '/';
            }
            if (folder) {
                io->mkdir(io->ctx, path);
                continue;
            }
            int opened = io->open(io->ctx, path);
            if (opened == 1) continue; /* a second file of the name: SPIFFS opened the first */
            if (opened != 0) {
                result->left++;
                continue;
            }
            bool whole = true;
            for (uint32_t offset = 0; whole && offset < file.size;) {
                int32_t len = fos_spiffs_read(&fs, &file, offset, io->work, FOS_MIGRATE_WORK);
                whole = len > 0 && io->write(io->ctx, io->work, (uint32_t)len) == 0;
                if (whole) offset += (uint32_t)len;
            }
            if (io->close(io->ctx, whole) != 0) whole = false;
            if (whole) result->moved++;
            else result->left++;
        }
        if (found < 0) return -1;
    }
    return io->spare_erase(io->ctx, 0, FOS_MIGRATE_HEAD);
}

int fos_state_migrate(const fos_migrate_io_t *io, fos_migrate_result_t *result)
{
    result->moved = 0;
    result->left = 0;
    if (!fos_state_migrate_pending(io)) {
        fos_spiffs_t fs = {io->state_read, io->ctx, io->state_size};
        int present = fos_spiffs_present(&fs);
        if (present != 1) return present < 0 ? -1 : 1;
        if (copy(io) != 0) return -1;
    }
    return restore(io, result);
}
