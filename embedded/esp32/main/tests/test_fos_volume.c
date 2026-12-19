/*
 * Host tests for the frame's volume (frameos/src/frameos/audio/fos_volume.c,
 * docs/audio.md "One volume, one mute"): the curve, a buzzer's duty, a
 * scene's share, the mute, and the four volume commands' one rule.
 *
 * Build and run (from the repository root):
 *
 *   cc -std=c11 -Wall -Wextra -Werror -O2 -Iframeos/src/frameos/audio \
 *      frameos/src/frameos/audio/fos_volume.c \
 *      embedded/esp32/main/tests/test_fos_volume.c \
 *      -o /tmp/test_fos_volume && /tmp/test_fos_volume
 *
 * (backend/app/tasks/tests/test_esp32_volume.py does exactly that in CI.)
 */
#include <stdio.h>

#include "fos_volume.h"

static int checks = 0;
static int failures = 0;

#define CHECK_INT(actual, expected)                                                       \
    do {                                                                                  \
        checks++;                                                                         \
        long a = (long)(actual), e = (long)(expected);                                    \
        if (a != e) {                                                                     \
            failures++;                                                                   \
            printf("FAIL %s:%d: %s = %ld, expected %ld\n", __FILE__, __LINE__, #actual, a, e); \
        }                                                                                 \
    } while (0)

static fos_volume_t vol(int volume, int muted)
{
    fos_volume_t v = {(uint8_t)volume, muted != 0};
    return v;
}

static void test_the_curve(void)
{
    CHECK_INT(fos_volume_gain_q16(100), 65536);
    CHECK_INT(fos_volume_gain_q16(0), 0);
    CHECK_INT(fos_volume_gain_q16(50), 8192);  /* -18 dB */
    CHECK_INT(fos_volume_gain_q16(20), 524);   /* 0.008: -42 dB */
    CHECK_INT(fos_volume_gain_q16(200), 65536); /* over 100 is 100 */
    /* It only ever grows. */
    uint32_t last = 0;
    int grows = 1;
    for (int v = 1; v <= 100; v++) {
        uint32_t g = fos_volume_gain_q16((uint8_t)v);
        if (g < last) grows = 0;
        last = g;
    }
    CHECK_INT(grows, 1);
}

static void test_a_scene_s_share_and_the_mute(void)
{
    CHECK_INT(fos_volume_effective_q16(vol(100, 0), FOS_GAIN_ONE), 65536);
    CHECK_INT(fos_volume_effective_q16(vol(100, 0), FOS_GAIN_ONE / 2), 32768);
    CHECK_INT(fos_volume_effective_q16(vol(50, 0), FOS_GAIN_ONE / 2), 4096);
    /* A share over one is one: a scene is never louder than the frame. */
    CHECK_INT(fos_volume_effective_q16(vol(50, 0), FOS_GAIN_ONE * 4), 8192);
    CHECK_INT(fos_volume_effective_q16(vol(100, 1), FOS_GAIN_ONE), 0);
}

static void test_a_buzzer_s_duty(void)
{
    /* The ESP32's LEDC at 12 bits: half duty, 2048, is as loud as before. */
    CHECK_INT(fos_volume_duty(vol(100, 0), 2048), 2048);
    CHECK_INT(fos_volume_duty(vol(100, 1), 2048), 0);
    CHECK_INT(fos_volume_duty(vol(0, 0), 2048), 0);
    /* asin(1/8) / pi of the period: 81.7 ticks of 4096. */
    CHECK_INT(fos_volume_duty(vol(50, 0), 2048), 163);
    /* While anything sounds, at least one tick. */
    CHECK_INT(fos_volume_duty(vol(1, 0), 2048), 1);
    CHECK_INT(fos_volume_duty(vol(100, 0), 0), 0);
}

static void test_a_sample(void)
{
    CHECK_INT(fos_volume_scale(10000, FOS_GAIN_ONE), 10000);
    CHECK_INT(fos_volume_scale(10000, FOS_GAIN_ONE / 2), 5000);
    CHECK_INT(fos_volume_scale(-10000, FOS_GAIN_ONE / 2), -5000);
    /* Two loud streams mixed are held to 16 bits. */
    CHECK_INT(fos_volume_scale(60000, FOS_GAIN_ONE), 32767);
    CHECK_INT(fos_volume_scale(-60000, FOS_GAIN_ONE), -32768);
}

static void test_the_commands(void)
{
    CHECK_INT(fos_volume_command_of("volumeUp"), FOS_VOLUME_CMD_UP);
    CHECK_INT(fos_volume_command_of("volumeDown"), FOS_VOLUME_CMD_DOWN);
    CHECK_INT(fos_volume_command_of("setVolume"), FOS_VOLUME_CMD_SET);
    CHECK_INT(fos_volume_command_of("toggleMute"), FOS_VOLUME_CMD_TOGGLE_MUTE);
    CHECK_INT(fos_volume_command_of("toggleLight"), FOS_VOLUME_CMD_NONE);
    CHECK_INT(fos_volume_command_of(NULL), FOS_VOLUME_CMD_NONE);

    fos_volume_t v = vol(50, 1);
    /* Up by the default step, and unmuted. */
    CHECK_INT(fos_volume_command(&v, FOS_VOLUME_CMD_UP, 0, -1, -1), 1);
    CHECK_INT(v.volume, 60);
    CHECK_INT(v.muted, 0);
    CHECK_INT(fos_volume_command(&v, FOS_VOLUME_CMD_UP, 55, -1, -1), 1);
    CHECK_INT(v.volume, 100);
    /* At the top, up changes nothing. */
    CHECK_INT(fos_volume_command(&v, FOS_VOLUME_CMD_UP, 5, -1, -1), 0);
    /* Down to 0 at least; 0 is quiet, not muted, and down keeps the mute. */
    CHECK_INT(fos_volume_command(&v, FOS_VOLUME_CMD_DOWN, 250, -1, -1), 1);
    CHECK_INT(v.volume, 0);
    CHECK_INT(v.muted, 0);
    v = vol(30, 1);
    CHECK_INT(fos_volume_command(&v, FOS_VOLUME_CMD_DOWN, 5, -1, -1), 1);
    CHECK_INT(v.volume, 25);
    CHECK_INT(v.muted, 1);
    /* Set either or both; nothing said changes nothing. */
    CHECK_INT(fos_volume_command(&v, FOS_VOLUME_CMD_SET, 0, -1, -1), 0);
    CHECK_INT(fos_volume_command(&v, FOS_VOLUME_CMD_SET, 0, 70, -1), 1);
    CHECK_INT(v.volume, 70);
    CHECK_INT(v.muted, 1);
    CHECK_INT(fos_volume_command(&v, FOS_VOLUME_CMD_SET, 0, -1, 0), 1);
    CHECK_INT(v.muted, 0);
    CHECK_INT(fos_volume_command(&v, FOS_VOLUME_CMD_SET, 0, 140, 1), 1);
    CHECK_INT(v.volume, 100);
    CHECK_INT(v.muted, 1);
    /* Toggle, twice, and the volume is kept. */
    CHECK_INT(fos_volume_command(&v, FOS_VOLUME_CMD_TOGGLE_MUTE, 0, -1, -1), 1);
    CHECK_INT(v.muted, 0);
    CHECK_INT(fos_volume_command(&v, FOS_VOLUME_CMD_TOGGLE_MUTE, 0, -1, -1), 1);
    CHECK_INT(v.muted, 1);
    CHECK_INT(v.volume, 100);
    CHECK_INT(fos_volume_command(&v, FOS_VOLUME_CMD_NONE, 0, -1, -1), 0);
    CHECK_INT(fos_volume_command(NULL, FOS_VOLUME_CMD_UP, 0, -1, -1), 0);
}

int main(void)
{
    test_the_curve();
    test_a_scene_s_share_and_the_mute();
    test_a_buzzer_s_duty();
    test_a_sample();
    test_the_commands();
    printf("%d checks, %d failures\n", checks, failures);
    return failures == 0 ? 0 : 1;
}
