/*
 * A sound made ready for a small buzzer (docs/audio.md "Playing on a
 * buzzer"): the mix into the PWM duties fos_buzzer_pcm.c plays. A buzzer
 * gives next to nothing under about 500 Hz and is quiet, so the lows go and
 * the level is held up; that would undo every volume before it, so the
 * volume is applied here, last. The coil draws its current with the mean
 * duty: it rises only while something sounds and is none in a silence.
 *
 * Pure C, no allocation: tests/test_fos_piezo.c.
 */
#pragma once

#include <stddef.h>
#include <stdint.h>

/* 10 bits on the 80 MHz clock: a 78 kHz carrier, picked by ear on the
 * reTerminal Sticky over 9 and 8 bits (2026-12-23). */
#define FOS_PIEZO_BITS 10

typedef struct {
    float b0, b1, b2, a1, a2;
    float z1, z2;
} fos_piezo_biquad_t;

typedef struct {
    fos_piezo_biquad_t low[2];  /* before every other sample is dropped */
    fos_piezo_biquad_t high[2]; /* the lows off */
    uint32_t step;              /* mix frames a duty: 1 or 2 */
    float attack, release, fade, slide;
    float envelope, loud;
    float gain;                 /* the volume, following what is asked */
    float bias;                 /* the mean duty, 0 to 1 of half */
    uint32_t quiet, hold;       /* duties since something sounded, and how many keep the bias */
} fos_piezo_t;

/* The mixer's rate for a sound of `rate`, and the duties a second it is
 * played at, 16000 to 24000: nothing over 8 kHz is heard, and each duty is
 * an interrupt. */
void fos_piezo_rates(uint32_t rate, uint32_t *mix, uint32_t *out);
void fos_piezo_init(fos_piezo_t *p, uint32_t mix, uint32_t out);
/* `frames` stereo frames of the mix (a multiple of the rates' ratio) into
 * duties, 0 to (1 << FOS_PIEZO_BITS) - 1; how many. `level` (0 to 1) is the
 * gain the mix has in it, `volume` (0 to 1) the frame's. */
size_t fos_piezo_shape(fos_piezo_t *p, const int16_t *stereo, size_t frames, float level, float volume,
                       uint16_t *duty);
