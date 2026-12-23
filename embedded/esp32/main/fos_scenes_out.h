/* Where the stored scenes go as one JSON array, a piece at a time
 * (fos_scene_store_stream, fos_scenes_json_stream). `begin` gets the array's
 * length first, then `write` its bytes in order; a false from it ends the
 * read. */
#pragma once

#include <stdbool.h>
#include <stddef.h>

typedef struct {
    void (*begin)(void *ctx, size_t total);
    bool (*write)(void *ctx, const char *data, size_t len);
} fos_scenes_out_t;
