#include "fos_audio_ring.h"

#include <string.h>

/* Each count is written by one side only; the other side reads it with
 * acquire, after which the bytes it covers are seen as written (or as
 * finished with). */
static uint32_t load(const uint32_t *count)
{
    return __atomic_load_n(count, __ATOMIC_ACQUIRE);
}

static void store(uint32_t *count, uint32_t value)
{
    __atomic_store_n(count, value, __ATOMIC_RELEASE);
}

void fos_audio_ring_init(fos_audio_ring_t *ring, uint8_t *buf, uint32_t cap)
{
    /* A power of two, so a place is the count's low bits whichever way the
     * count wraps (a radio's PCM wraps 32 bits in under seven hours). */
    uint32_t pow2 = 1;
    while (pow2 <= cap / 2) pow2 <<= 1;
    ring->buf = buf;
    ring->cap = buf && cap ? pow2 : 0;
    ring->written = 0;
    ring->taken = 0;
}

void fos_audio_ring_reset(fos_audio_ring_t *ring)
{
    store(&ring->written, 0);
    store(&ring->taken, 0);
}

uint32_t fos_audio_ring_used(const fos_audio_ring_t *ring)
{
    return load(&ring->written) - load(&ring->taken);
}

uint32_t fos_audio_ring_free(const fos_audio_ring_t *ring)
{
    return ring->cap - fos_audio_ring_used(ring);
}

/* `len` bytes between `src` and the ring at count `at`, in at most two
 * pieces round the end. */
static void copy_in(fos_audio_ring_t *ring, uint32_t at, const uint8_t *src, uint32_t len)
{
    uint32_t pos = at & (ring->cap - 1);
    uint32_t first = ring->cap - pos < len ? ring->cap - pos : len;
    memcpy(ring->buf + pos, src, first);
    if (len > first) memcpy(ring->buf, src + first, len - first);
}

static void copy_out(const fos_audio_ring_t *ring, uint32_t at, uint8_t *dst, uint32_t len)
{
    uint32_t pos = at & (ring->cap - 1);
    uint32_t first = ring->cap - pos < len ? ring->cap - pos : len;
    memcpy(dst, ring->buf + pos, first);
    if (len > first) memcpy(dst + first, ring->buf, len - first);
}

uint32_t fos_audio_ring_write(fos_audio_ring_t *ring, const void *src, uint32_t len)
{
    if (ring->cap == 0 || len == 0) return 0;
    uint32_t written = ring->written; /* ours */
    uint32_t room = ring->cap - (written - load(&ring->taken));
    if (len > room) len = room;
    if (len == 0) return 0;
    copy_in(ring, written, src, len);
    store(&ring->written, written + len);
    return len;
}

uint32_t fos_audio_ring_read(fos_audio_ring_t *ring, void *dst, uint32_t len)
{
    if (ring->cap == 0 || len == 0) return 0;
    uint32_t taken = ring->taken; /* ours */
    uint32_t waiting = load(&ring->written) - taken;
    if (len > waiting) len = waiting;
    if (len == 0) return 0;
    if (dst) copy_out(ring, taken, dst, len);
    store(&ring->taken, taken + len);
    return len;
}

uint32_t fos_audio_ring_peek(const fos_audio_ring_t *ring, uint32_t offset, void *dst, uint32_t len)
{
    if (ring->cap == 0 || len == 0) return 0;
    uint32_t taken = ring->taken;
    uint32_t waiting = load(&ring->written) - taken;
    if (offset >= waiting) return 0;
    if (len > waiting - offset) len = waiting - offset;
    copy_out(ring, taken + offset, dst, len);
    return len;
}
