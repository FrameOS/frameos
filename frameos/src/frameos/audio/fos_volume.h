/* The frame's volume (docs/audio.md "One volume, one mute"): one curve and
 * one rule for the four volume commands, for every host. The ESP32 compiles
 * it (embedded/esp32/main/CMakeLists.txt), the Linux runtime too (sound.nim):
 * a change here is a change on both, never a copy in either.
 *
 * Pure C: no IDF, no ALSA, no allocation, no libm. Host test:
 * embedded/esp32/main/tests/test_fos_volume.c (test_esp32_volume.py). */
#ifndef FOS_VOLUME_H
#define FOS_VOLUME_H

#include <stdbool.h>
#include <stdint.h>

#ifdef __cplusplus
extern "C" {
#endif

#define FOS_VOLUME_MAX 100u
#define FOS_VOLUME_DEFAULT 100u
#define FOS_VOLUME_STEP 10
/* A gain of one in Q16: the source as it was made. */
#define FOS_GAIN_ONE 65536u

typedef struct {
    uint8_t volume; /* 0..100 */
    bool muted;
} fos_volume_t;

typedef enum {
    FOS_VOLUME_CMD_NONE = -1,
    FOS_VOLUME_CMD_UP = 0,
    FOS_VOLUME_CMD_DOWN,
    FOS_VOLUME_CMD_SET,
    FOS_VOLUME_CMD_TOGGLE_MUTE,
} fos_volume_command_t;

/* (volume / 100)^3 in Q16: 65536 at 100, 8192 at 50 (-18 dB), 0 at 0. A
 * volume over 100 counts as 100. */
uint32_t fos_volume_gain_q16(uint8_t volume);

/* What a sound is played at: the frame's gain times a scene's share (Q16, at
 * most one; FOS_GAIN_ONE when it has none), 0 when muted. */
uint32_t fos_volume_effective_q16(fos_volume_t volume, uint32_t share_q16);

/* A square wave's duty whose fundamental has the frame's gain, for a buzzer
 * that has no sample to scale: `half` (the period's half, the loudest) at
 * 100, asin(gain) / pi of the period below, at least one tick while anything
 * sounds, 0 when muted or at 0. */
uint32_t fos_volume_duty(fos_volume_t volume, uint32_t half);

/* One sample scaled by a Q16 gain and held to 16 bits. */
int16_t fos_volume_scale(int32_t sample, uint32_t gain_q16);

/* The command an event's name is, FOS_VOLUME_CMD_NONE for any other. */
fos_volume_command_t fos_volume_command_of(const char *name);

/* The four commands' rule (docs/events-contract.json): `volumeUp` raises by
 * `step` (FOS_VOLUME_STEP when it is 0 or less; at most 100) and unmutes,
 * `volumeDown` lowers by it to 0 at least and leaves the mute, `setVolume`
 * sets `set_volume` (when 0 or more; held to 100) and `set_muted` (when 0 or
 * 1), `toggleMute` turns the mute round. True when `now` changed. */
bool fos_volume_command(fos_volume_t *now, fos_volume_command_t command, int step,
                        int set_volume, int set_muted);

#ifdef __cplusplus
}
#endif

#endif
