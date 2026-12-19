/*
 * A ring of bytes between two tasks (docs/audio.md "ESP32"): one writes, one
 * reads, nothing locks. A sound's compressed bytes go from the task that
 * reads them off the network or the card to the decoder through one; its
 * PCM goes from the decoder to the output task through another. The buffer
 * is the caller's (PSRAM: a ring holds seconds of sound); a ring uses the
 * largest power of two of it (`cap`).
 *
 * The two counts only ever grow (32-bit, wrapping), each written by its own
 * side alone and read by the other with acquire/release ordering, so the
 * writer never sees room the reader has not finished with and the reader
 * never sees bytes the writer has not finished writing. `reset` is neither
 * side's: call it only while both are stopped.
 *
 * Pure C: tests/test_fos_audio_ring.c (two threads included).
 */
#pragma once

#include <stdbool.h>
#include <stddef.h>
#include <stdint.h>

typedef struct {
    uint8_t *buf;
    uint32_t cap;
    uint32_t written; /* the writer's count */
    uint32_t taken;   /* the reader's count */
} fos_audio_ring_t;

void fos_audio_ring_init(fos_audio_ring_t *ring, uint8_t *buf, uint32_t cap);
void fos_audio_ring_reset(fos_audio_ring_t *ring);

/* Bytes waiting to be read; room for bytes to write. Either side may ask. */
uint32_t fos_audio_ring_used(const fos_audio_ring_t *ring);
uint32_t fos_audio_ring_free(const fos_audio_ring_t *ring);

/* The writer: up to `len` bytes in, as many as there is room for. */
uint32_t fos_audio_ring_write(fos_audio_ring_t *ring, const void *src, uint32_t len);

/* The reader: up to `len` bytes out (`dst` NULL drops them), as many as wait. */
uint32_t fos_audio_ring_read(fos_audio_ring_t *ring, void *dst, uint32_t len);

/* The reader: the bytes from `offset` on, copied without taking them (a
 * decoder looks at a frame before it knows its length). */
uint32_t fos_audio_ring_peek(const fos_audio_ring_t *ring, uint32_t offset, void *dst, uint32_t len);
