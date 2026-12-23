/*
 * A sound through the buzzer (docs/audio.md "Playing on a buzzer"): its PWM
 * at an inaudible carrier, a duty a sample from a timer's interrupt. The
 * interrupt and what it reads are in internal RAM, so a flash write does not
 * stop it; one that finds nothing to play holds the last duty, which is
 * silence and no click. The sound player's (fos_audio_player.c), on its one
 * task, and an ESP32-S3's alone.
 */
#pragma once

#include <stdbool.h>
#include <stdint.h>

#define FOS_BUZZER_PCM_BUFS 8
#define FOS_BUZZER_PCM_SAMPLES 256 /* 128 ms at 16 kHz in all */

/* The buzzer taken from its notes, `rate` duties a second. `tone` hears the
 * notes meanwhile, for the mix. False when it cannot be had. */
bool fos_buzzer_pcm_begin(uint32_t rate, void (*tone)(uint32_t freq_hz));
/* The next buffer to fill with FOS_BUZZER_PCM_SAMPLES duties, NULL while all
 * are full; then _filled. */
uint16_t *fos_buzzer_pcm_next(void);
void fos_buzzer_pcm_filled(void);
/* Times it ran dry since it began. */
uint32_t fos_buzzer_pcm_late(void);
/* Down to silence (20 ms) and back to its notes. */
void fos_buzzer_pcm_end(void);
