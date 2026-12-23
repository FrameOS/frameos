/*
 * Host tests for a sound made ready for a buzzer (main/fos_piezo.c,
 * docs/audio.md "Playing on a buzzer"): the rates, the lows gone, the level
 * held up and the volume still obeyed, silence that draws nothing, and duties
 * that never leave the PWM's range.
 *
 * backend/app/tasks/tests/test_esp32_audio_player.py runs it.
 */
#include <math.h>
#include <stdio.h>
#include <stdlib.h>

#include "fos_piezo.h"

static int checks = 0, failures = 0;
#define CHECK(cond)                                                \
    do {                                                           \
        checks++;                                                  \
        if (!(cond)) {                                             \
            failures++;                                            \
            printf("FAIL %s:%d: %s\n", __FILE__, __LINE__, #cond); \
        }                                                          \
    } while (0)

#define MAX 48000
static int16_t s_in[MAX * 2];
static uint16_t s_out[MAX];

/* A second of a tone at `hz`, `amp` of full scale. */
static void tone(uint32_t rate, float hz, float amp)
{
    for (uint32_t i = 0; i < rate; i++) {
        s_in[2 * i] = s_in[2 * i + 1] = (int16_t)(32767.0f * amp * sinf(6.2831853f * hz * (float)i / (float)rate));
    }
}

/* The swing about its mean of the second's last quarter, 0 to 1 of half. */
static float swing(size_t n)
{
    float mean = 0, sum = 0;
    size_t from = n * 3 / 4;
    for (size_t i = from; i < n; i++) mean += s_out[i];
    mean /= (float)(n - from);
    for (size_t i = from; i < n; i++) sum += ((float)s_out[i] - mean) * ((float)s_out[i] - mean);
    return sqrtf(sum / (float)(n - from)) / 512.0f;
}

static float played(uint32_t rate, float hz, float amp, float level, float volume)
{
    uint32_t mix, out;
    fos_piezo_t p;
    fos_piezo_rates(rate, &mix, &out);
    fos_piezo_init(&p, mix, out);
    tone(mix, hz, amp * level);
    return swing(fos_piezo_shape(&p, s_in, mix, level, volume, s_out));
}

static void test_rates(void)
{
    static const uint32_t cases[][3] = {{8000, 16000, 16000},  {11025, 22050, 22050}, {12000, 24000, 24000},
                                        {16000, 16000, 16000}, {22050, 22050, 22050}, {24000, 24000, 24000},
                                        {32000, 32000, 16000}, {44100, 44100, 22050}, {48000, 48000, 24000},
                                        {0, 16000, 16000},     {96000, 48000, 24000}};
    for (size_t i = 0; i < sizeof(cases) / sizeof(cases[0]); i++) {
        uint32_t mix, out;
        fos_piezo_rates(cases[i][0], &mix, &out);
        CHECK(mix == cases[i][1] && out == cases[i][2]);
    }
}

static void test_shape(void)
{
    const float loud = played(16000, 1000, 0.5f, 1, 1);
    CHECK(loud > 0.25f && loud < 0.6f);
    /* Quiet or loud, it is held near one level, at every rate. */
    CHECK(fabsf(played(16000, 1000, 0.05f, 1, 1) / loud - 1) < 0.1f);
    CHECK(fabsf(played(44100, 1000, 0.5f, 1, 1) / loud - 1) < 0.1f);
    CHECK(fabsf(played(48000, 3000, 0.5f, 1, 1) / loud - 1) < 0.15f);
    /* The volume is still the frame's. */
    CHECK(fabsf(played(16000, 1000, 0.5f, 1, 0.125f) / loud - 0.125f) < 0.02f);
    /* A gain already in the mix is not taken for a quiet sound. */
    CHECK(fabsf(played(16000, 1000, 0.5f, 0.1f, 0.1f) / loud - 0.1f) < 0.02f);
    CHECK(played(16000, 1000, 0.5f, 1, 0) == 0);
    /* Over what is played at 22050: gone before it folds down. */
    CHECK(played(44100, 18000, 0.02f, 1, 1) < loud * 0.35f);
}

static void test_silence(void)
{
    fos_piezo_t p;
    fos_piezo_init(&p, 16000, 16000);
    tone(16000, 1000, 0);
    size_t n = fos_piezo_shape(&p, s_in, 16000, 1, 1, s_out);
    CHECK(n == 16000);
    for (size_t i = 0; i < n; i++) CHECK(s_out[i] == 0);
    /* A sound, then nothing: the coil's current stays for a pause and ends. */
    tone(16000, 1000, 0.5f);
    fos_piezo_shape(&p, s_in, 16000, 1, 1, s_out);
    tone(16000, 1000, 0);
    fos_piezo_shape(&p, s_in, 16000, 1, 1, s_out);
    CHECK(s_out[8000] > 480 && s_out[8000] < 530);
    fos_piezo_shape(&p, s_in, 16000, 1, 1, s_out);
    CHECK(s_out[15999] == 0);
    /* No step between two duties of a silence is a click. */
    for (size_t i = 1; i < 16000; i++) CHECK(abs((int)s_out[i] - (int)s_out[i - 1]) < 8);
}

static void test_range(void)
{
    uint32_t seed = 1;
    fos_piezo_t p;
    fos_piezo_init(&p, 48000, 24000);
    for (int i = 0; i < 2 * MAX; i++) {
        seed = seed * 1664525u + 1013904223u;
        s_in[i] = (seed >> 16) & 1 ? 32767 : -32768;
    }
    size_t n = fos_piezo_shape(&p, s_in, MAX, 0.001f, 1, s_out);
    CHECK(n == 24000);
    for (size_t i = 0; i < n; i++) CHECK(s_out[i] < 1u << FOS_PIEZO_BITS);
}

int main(void)
{
    test_rates();
    test_shape();
    test_silence();
    test_range();
    printf("%d checks, %d failures\n", checks, failures);
    return failures == 0 ? 0 : 1;
}
