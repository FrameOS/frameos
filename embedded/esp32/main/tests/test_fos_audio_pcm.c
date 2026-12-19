/*
 * Host tests for the sound player's arithmetic (fos_audio_pcm.c,
 * docs/audio.md "ESP32"): WAV samples into stereo, the mix down to one
 * channel, the codec's buffers owed and the ones played late, a sound's
 * length from its size, and when a sound waits for its bytes.
 *
 *   cc -std=c11 -Wall -Wextra -Werror -O2 -Imain main/fos_audio_pcm.c \
 *      main/tests/test_fos_audio_pcm.c -o /tmp/t && /tmp/t
 *
 * (backend/app/tasks/tests/test_esp32_audio_player.py runs it.)
 */
#include <stdio.h>

#include "fos_audio_pcm.h"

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

static void test_samples(void)
{
    int16_t out[8];
    const uint8_t u8[] = {0, 128, 255};
    fos_pcm_to_stereo(u8, 3, 8, 1, out);
    CHECK_INT(out[0], -32768);
    CHECK_INT(out[1], -32768);
    CHECK_INT(out[2], 0);
    CHECK_INT(out[4], 32512);
    const uint8_t s16[] = {0x34, 0x12, 0xFF, 0xFF};
    fos_pcm_to_stereo(s16, 1, 16, 2, out);
    CHECK_INT(out[0], 0x1234);
    CHECK_INT(out[1], -1);
    const uint8_t s24[] = {0xAA, 0x00, 0x80};
    fos_pcm_to_stereo(s24, 1, 24, 1, out);
    CHECK_INT(out[0], -32768);
    CHECK_INT(out[1], -32768);
    int16_t buf[8] = {1, -2, 3, 4};
    fos_pcm_mono_to_stereo(buf, 4, buf);
    CHECK_INT(buf[0], 1);
    CHECK_INT(buf[1], 1);
    CHECK_INT(buf[2], -2);
    CHECK_INT(buf[3], -2);
    CHECK_INT(buf[6], 4);
    CHECK_INT(buf[7], 4);
    int16_t loud[4] = {1000, -1000, 20000, -20000};
    fos_pcm_gain(loud, 4, 65536u * 2);
    CHECK_INT(loud[0], 2000);
    CHECK_INT(loud[1], -2000);
    CHECK_INT(loud[2], 32767);
    CHECK_INT(loud[3], -32768);
    fos_pcm_gain(loud, 2, 32768u);
    CHECK_INT(loud[0], 1000);
    CHECK_INT(loud[1], -1000);
    const int16_t stereo[] = {32767, 32767, -32768, -32768, 100, -101};
    int16_t mono[3];
    fos_pcm_downmix(stereo, 3, mono);
    CHECK_INT(mono[0], 32767);
    CHECK_INT(mono[1], -32768);
    CHECK_INT(mono[2], -1);
}

static void test_slots(void)
{
    uint32_t filled = 0, late = 0;
    CHECK_INT(fos_audio_slots_owed(0, &filled, 8, &late), 0);
    CHECK_INT(fos_audio_slots_owed(3, &filled, 8, &late), 3);
    filled = 3;
    CHECK_INT(fos_audio_slots_owed(10, &filled, 8, &late), 7);
    CHECK_INT(late, 0);
    /* A whole ring and more behind: moved on, the missed ones counted. */
    filled = 10;
    CHECK_INT(fos_audio_slots_owed(30, &filled, 8, &late), 7);
    CHECK_INT(filled, 23);
    CHECK_INT(late, 13);
    /* Across the count's wrap. */
    filled = 0xFFFFFFFEu;
    late = 0;
    CHECK_INT(fos_audio_slots_owed(2, &filled, 8, &late), 4);
    CHECK_INT(late, 0);
}

static void test_lengths(void)
{
    CHECK_INT((long long)(fos_audio_seconds_of(4800000, 128) * 1000), 300000);
    CHECK_INT(fos_audio_seconds_of(0, 128) < 0, 1);
    CHECK_INT(fos_audio_seconds_of(100, 0) < 0, 1);
}

static void test_pace(void)
{
    fos_audio_pace_t pace = {0};
    /* 128 kbps: 16000 bytes a second, 8000 to start. */
    CHECK_INT(fos_audio_pace(&pace, 4000, 16000, 0, false, 500, 2000), 0);
    CHECK_INT(fos_audio_pace(&pace, 8000, 16000, 0, false, 500, 2000), 1);
    CHECK_INT(fos_audio_pace(&pace, 0, 16000, 100, false, 500, 2000), 1); /* PCM still to play */
    CHECK_INT(fos_audio_pace(&pace, 0, 16000, 0, false, 500, 2000), 0);   /* dry: wait */
    CHECK_INT(pace.stalls, 1);
    CHECK_INT(fos_audio_pace(&pace, 16000, 16000, 0, false, 500, 2000), 0); /* again: 2 s */
    CHECK_INT(fos_audio_pace(&pace, 32000, 16000, 0, false, 500, 2000), 1);
    /* A short file: its reader done before it had enough. */
    fos_audio_pace_t file = {0};
    CHECK_INT(fos_audio_pace(&file, 300, 16000, 0, true, 500, 2000), 1);
    CHECK_INT(fos_audio_pace(&file, 0, 16000, 0, true, 500, 2000), 1); /* the end, not a stall */
    CHECK_INT(file.stalls, 0);
    /* An unknown rate: 16 KB a second. */
    fos_audio_pace_t unknown = {0};
    CHECK_INT(fos_audio_pace(&unknown, 7999, 0, 0, false, 500, 2000), 0);
    CHECK_INT(fos_audio_pace(&unknown, 8000, 0, 0, false, 500, 2000), 1);
}

int main(void)
{
    test_samples();
    test_slots();
    test_lengths();
    test_pace();
    printf("%d checks, %d failures\n", checks, failures);
    return failures ? 1 : 0;
}
