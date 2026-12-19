/*
 * Host tests for the byte ring between two tasks (fos_audio_ring.c,
 * docs/audio.md "ESP32"): room and waiting bytes, a write and a read round
 * the end, a peek, a drop, the counts wrapping past 2^32, and a writer and a
 * reader on two threads moving a known sequence through a small ring.
 *
 *   cc -std=c11 -Wall -Wextra -Werror -O2 -pthread -Imain \
 *      main/fos_audio_ring.c main/tests/test_fos_audio_ring.c -o /tmp/t && /tmp/t
 *
 * (backend/app/tasks/tests/test_esp32_audio_player.py runs it.)
 */
#include <pthread.h>
#include <stdio.h>
#include <string.h>

#include "fos_audio_ring.h"

static int checks = 0;
static int failures = 0;

#define CHECK_INT(actual, expected)                                                            \
    do {                                                                                       \
        checks++;                                                                              \
        long long a = (long long)(actual), e = (long long)(expected);                          \
        if (a != e) {                                                                          \
            failures++;                                                                        \
            printf("FAIL %s:%d: %s = %lld, expected %lld\n", __FILE__, __LINE__, #actual, a, e); \
        }                                                                                      \
    } while (0)

static void test_a_ring_uses_a_power_of_two(void)
{
    static uint8_t buf[100];
    fos_audio_ring_t ring;
    fos_audio_ring_init(&ring, buf, sizeof(buf));
    CHECK_INT(ring.cap, 64);
    CHECK_INT(fos_audio_ring_free(&ring), 64);
    CHECK_INT(fos_audio_ring_used(&ring), 0);
    fos_audio_ring_init(&ring, buf, 64);
    CHECK_INT(ring.cap, 64);
    fos_audio_ring_init(&ring, buf, 1);
    CHECK_INT(ring.cap, 1);
    fos_audio_ring_init(&ring, NULL, 64);
    CHECK_INT(ring.cap, 0);
    CHECK_INT(fos_audio_ring_write(&ring, "x", 1), 0);
}

static void test_bytes_go_round_the_end(void)
{
    static uint8_t buf[16];
    fos_audio_ring_t ring;
    fos_audio_ring_init(&ring, buf, sizeof(buf));
    uint8_t in[32], out[32];
    for (int i = 0; i < 32; i++) in[i] = (uint8_t)(i + 1);
    CHECK_INT(fos_audio_ring_write(&ring, in, 10), 10);
    CHECK_INT(fos_audio_ring_read(&ring, out, 10), 10);
    CHECK_INT(memcmp(in, out, 10), 0);
    /* Six bytes left before the end: twelve go in, six of them round it. */
    CHECK_INT(fos_audio_ring_write(&ring, in, 12), 12);
    CHECK_INT(fos_audio_ring_used(&ring), 12);
    CHECK_INT(fos_audio_ring_free(&ring), 4);
    /* Only the room there is goes in. */
    CHECK_INT(fos_audio_ring_write(&ring, in + 12, 20), 4);
    CHECK_INT(fos_audio_ring_free(&ring), 0);
    memset(out, 0, sizeof(out));
    CHECK_INT(fos_audio_ring_peek(&ring, 3, out, 4), 4);
    CHECK_INT(out[0], 4);
    CHECK_INT(out[3], 7);
    CHECK_INT(fos_audio_ring_peek(&ring, 14, out, 4), 2); /* only what waits past the offset */
    CHECK_INT(fos_audio_ring_used(&ring), 16);
    CHECK_INT(fos_audio_ring_read(&ring, NULL, 2), 2); /* a drop */
    CHECK_INT(fos_audio_ring_read(&ring, out, 32), 14);
    CHECK_INT(out[0], 3);
    CHECK_INT(out[9], 12);
    CHECK_INT(out[13], 16);
    CHECK_INT(fos_audio_ring_read(&ring, out, 1), 0);
}

static void test_the_counts_wrap(void)
{
    static uint8_t buf[8];
    fos_audio_ring_t ring;
    fos_audio_ring_init(&ring, buf, sizeof(buf));
    /* Seven hours of 44.1 kHz stereo PCM: the counts pass 2^32. */
    ring.written = ring.taken = 0xFFFFFFFCu;
    uint8_t in[6] = {1, 2, 3, 4, 5, 6}, out[6] = {0};
    CHECK_INT(fos_audio_ring_write(&ring, in, 6), 6);
    CHECK_INT(ring.written, 2);
    CHECK_INT(fos_audio_ring_used(&ring), 6);
    CHECK_INT(fos_audio_ring_free(&ring), 2);
    CHECK_INT(fos_audio_ring_read(&ring, out, 6), 6);
    CHECK_INT(memcmp(in, out, 6), 0);
    CHECK_INT(fos_audio_ring_used(&ring), 0);
    ring.written = ring.taken = 5;
    fos_audio_ring_reset(&ring);
    CHECK_INT(ring.written, 0);
    CHECK_INT(ring.taken, 0);
}

#define STRESS_BYTES 4000000u
static fos_audio_ring_t s_ring;
static uint8_t s_buf[97]; /* 64 used */

static void *writer(void *arg)
{
    (void)arg;
    uint32_t next = 0;
    uint8_t piece[23];
    while (next < STRESS_BYTES) {
        uint32_t n = 1 + next % 23;
        if (n > STRESS_BYTES - next) n = STRESS_BYTES - next;
        for (uint32_t i = 0; i < n; i++) piece[i] = (uint8_t)((next + i) * 7 + ((next + i) >> 8));
        uint32_t put = fos_audio_ring_write(&s_ring, piece, n);
        next += put;
    }
    return NULL;
}

static void test_two_threads_move_every_byte_in_order(void)
{
    s_ring.written = s_ring.taken = 0;
    fos_audio_ring_init(&s_ring, s_buf, sizeof(s_buf));
    /* Start just short of the wrap, so the stress crosses it. */
    s_ring.written = s_ring.taken = 0xFFFF0000u;
    pthread_t thread;
    pthread_create(&thread, NULL, writer, NULL);
    uint32_t got = 0, bad = 0;
    uint8_t piece[31];
    while (got < STRESS_BYTES) {
        uint32_t n = fos_audio_ring_read(&s_ring, piece, 1 + got % 31);
        for (uint32_t i = 0; i < n; i++) {
            if (piece[i] != (uint8_t)((got + i) * 7 + ((got + i) >> 8))) bad++;
        }
        got += n;
    }
    pthread_join(thread, NULL);
    CHECK_INT(got, STRESS_BYTES);
    CHECK_INT(bad, 0);
    CHECK_INT(fos_audio_ring_used(&s_ring), 0);
}

int main(void)
{
    test_a_ring_uses_a_power_of_two();
    test_bytes_go_round_the_end();
    test_the_counts_wrap();
    test_two_threads_move_every_byte_in_order();
    printf("%d checks, %d failures\n", checks, failures);
    return failures ? 1 : 0;
}
