#include "fos_state_usage.h"

#include <string.h>

uint32_t fos_state_usage_walk(fos_state_usage_t *usage)
{
    /* Not known while it walks: a reader meanwhile must not take the old
     * figure with the count begun again. */
    usage->known = false;
    usage->erased = 0;
    return usage->freed;
}

void fos_state_usage_walked(fos_state_usage_t *usage, uint32_t walk, size_t total, size_t used)
{
    usage->total = (uint32_t)total;
    usage->used = (uint32_t)used;
    usage->known = usage->freed == walk;
}

void fos_state_usage_erased(fos_state_usage_t *usage)
{
    usage->erased++;
}

void fos_state_usage_freed(fos_state_usage_t *usage)
{
    usage->freed++;
    usage->known = false;
}

bool fos_state_usage_get(const fos_state_usage_t *usage, size_t *total, size_t *used)
{
    uint32_t erased = usage->erased;
    if (!usage->known || erased > usage->total / 64 / FOS_LITTLEFS_BLOCK_BYTES) return false;
    uint32_t sum = usage->used + erased * FOS_LITTLEFS_BLOCK_BYTES;
    if (total) *total = usage->total;
    if (used) *used = sum < usage->total ? sum : usage->total;
    return true;
}

size_t fos_littlefs_footprint(size_t bytes, size_t inline_max)
{
    if (bytes <= inline_max) return 0;
    size_t blocks = 0;
    for (size_t held = 0; held < bytes; blocks++) {
        /* Block n begins with a pointer for each power of two that divides n. */
        size_t pointers = blocks == 0 ? 0 : 4u * ((size_t)__builtin_ctz((unsigned)blocks) + 1);
        held += FOS_LITTLEFS_BLOCK_BYTES - pointers;
    }
    return blocks * FOS_LITTLEFS_BLOCK_BYTES;
}

bool fos_littlefs_superblock(const uint8_t *head)
{
    return memcmp(head + 8, "littlefs", 8) == 0;
}
