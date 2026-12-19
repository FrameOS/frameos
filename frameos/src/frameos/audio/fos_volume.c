/* The frame's volume: fos_volume.h says what each function is. */
#include "fos_volume.h"

#include <string.h>

/* (2 / pi) * asin((v / 100)^3) in Q15, v = 0..100: the share of a square
 * wave's half period whose fundamental is that gain (its amplitude goes as
 * sin(pi * duty)). A table, so no libm in the image. */
static const uint16_t k_duty_q15[FOS_VOLUME_MAX + 1] = {
    0, 0, 0, 1, 1, 3, 5, 7, 11, 15,
    21, 28, 36, 46, 57, 70, 85, 102, 122, 143,
    167, 193, 222, 254, 288, 326, 367, 411, 458, 509,
    563, 622, 684, 750, 820, 895, 974, 1057, 1145, 1238,
    1336, 1439, 1547, 1660, 1779, 1904, 2034, 2170, 2312, 2460,
    2614, 2775, 2943, 3117, 3299, 3487, 3683, 3886, 4096, 4315,
    4542, 4777, 5020, 5272, 5533, 5803, 6083, 6373, 6672, 6983,
    7304, 7636, 7979, 8335, 8704, 9085, 9480, 9890, 10315, 10755,
    11213, 11688, 12183, 12698, 13234, 13795, 14381, 14995, 15641, 16321,
    17040, 17804, 18620, 19496, 20447, 21490, 22653, 23985, 25578, 27671,
    32768,
};

static uint8_t held(uint8_t volume)
{
    return volume > FOS_VOLUME_MAX ? FOS_VOLUME_MAX : volume;
}

uint32_t fos_volume_gain_q16(uint8_t volume)
{
    uint32_t v = held(volume);
    /* v^3 is at most 1e6; times 65536 needs 64 bits. Rounded to nearest. */
    return (uint32_t)(((uint64_t)v * v * v * FOS_GAIN_ONE + 500000u) / 1000000u);
}

uint32_t fos_volume_effective_q16(fos_volume_t volume, uint32_t share_q16)
{
    if (volume.muted) return 0;
    if (share_q16 > FOS_GAIN_ONE) share_q16 = FOS_GAIN_ONE;
    return (uint32_t)(((uint64_t)fos_volume_gain_q16(volume.volume) * share_q16 + (FOS_GAIN_ONE / 2)) / FOS_GAIN_ONE);
}

uint32_t fos_volume_duty(fos_volume_t volume, uint32_t half)
{
    uint8_t v = held(volume.volume);
    if (volume.muted || v == 0 || half == 0) return 0;
    uint32_t duty = (uint32_t)(((uint64_t)half * k_duty_q15[v] + 16384u) >> 15);
    return duty == 0 ? 1 : duty;
}

int16_t fos_volume_scale(int32_t sample, uint32_t gain_q16)
{
    int64_t scaled = ((int64_t)sample * gain_q16) / (int64_t)FOS_GAIN_ONE;
    if (scaled > 32767) return 32767;
    if (scaled < -32768) return -32768;
    return (int16_t)scaled;
}

fos_volume_command_t fos_volume_command_of(const char *name)
{
    if (name == NULL) return FOS_VOLUME_CMD_NONE;
    if (strcmp(name, "volumeUp") == 0) return FOS_VOLUME_CMD_UP;
    if (strcmp(name, "volumeDown") == 0) return FOS_VOLUME_CMD_DOWN;
    if (strcmp(name, "setVolume") == 0) return FOS_VOLUME_CMD_SET;
    if (strcmp(name, "toggleMute") == 0) return FOS_VOLUME_CMD_TOGGLE_MUTE;
    return FOS_VOLUME_CMD_NONE;
}

bool fos_volume_command(fos_volume_t *now, fos_volume_command_t command, int step,
                        int set_volume, int set_muted)
{
    if (now == NULL) return false;
    fos_volume_t was = *now;
    int volume = held(now->volume);
    if (step <= 0) step = FOS_VOLUME_STEP;
    if (step > (int)FOS_VOLUME_MAX) step = FOS_VOLUME_MAX;
    switch (command) {
        case FOS_VOLUME_CMD_UP:
            volume += step;
            now->muted = false;
            break;
        case FOS_VOLUME_CMD_DOWN:
            volume -= step;
            break;
        case FOS_VOLUME_CMD_SET:
            if (set_volume >= 0) volume = set_volume;
            if (set_muted == 0 || set_muted == 1) now->muted = set_muted == 1;
            break;
        case FOS_VOLUME_CMD_TOGGLE_MUTE:
            now->muted = !now->muted;
            break;
        default:
            return false;
    }
    if (volume < 0) volume = 0;
    if (volume > (int)FOS_VOLUME_MAX) volume = FOS_VOLUME_MAX;
    now->volume = (uint8_t)volume;
    return now->volume != was.volume || now->muted != was.muted;
}
