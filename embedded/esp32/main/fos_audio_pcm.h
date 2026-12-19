/*
 * The sound player's arithmetic (docs/audio.md "ESP32"), pure so it is
 * tested on a laptop: samples of a WAV into the mixer's stereo 16-bit
 * frames, the mix down to the codec's one channel, which of the codec's DMA
 * buffers are owed (and how many were played before they were filled), how
 * long a sound is from its size, and when a sound waits for its bytes.
 *
 * tests/test_fos_audio_pcm.c.
 */
#pragma once

#include <stdbool.h>
#include <stddef.h>
#include <stdint.h>

/* `frames` of PCM, `bits` 8 (unsigned), 16 or 24 (signed, little endian)
 * and `channels` 1 or 2, into stereo 16-bit frames (mono doubled). */
void fos_pcm_to_stereo(const uint8_t *in, size_t frames, int bits, int channels, int16_t *out);
/* Mono frames doubled into stereo, in place where `out` == the end of a
 * buffer twice their size is not needed: `out` holds 2 x `frames`. */
void fos_pcm_mono_to_stereo(const int16_t *mono, size_t frames, int16_t *out);
/* A gain (Q16, 65536 is 1) on `n` samples, held to 16 bits: the input's. */
void fos_pcm_gain(int16_t *samples, size_t n, uint32_t gain_q16);
/* Stereo into the codec's one channel: the two averaged. */
void fos_pcm_downmix(const int16_t *stereo, size_t frames, int16_t *mono);

/* The codec's ring of `bufs` buffers: `played` of them played so far (its
 * interrupt's count), `*filled` filled so far. The first buffer to fill
 * (its count) and how many are owed, at most `bufs` - 1 (the one playing is
 * never written); a feeder that fell further behind than that is moved on,
 * the buffers it missed counted in `*late` (they played as silence). */
uint32_t fos_audio_slots_owed(uint32_t played, uint32_t *filled, uint32_t bufs, uint32_t *late);

/* Seconds of `bytes` of a sound at `kbps` (a constant bitrate's estimate,
 * an MP3's from its first frame); < 0 when either is unknown. */
double fos_audio_seconds_of(long long bytes, int kbps);

/* Whether a sound plays or waits for its bytes. A sound starts once it has
 * `start_ms` of compressed bytes read ahead (or its reader is done: a short
 * file); one whose PCM ran dry while it played waits again until it has
 * `again_ms` read ahead, so a radio over a slow link stops for a moment
 * rather than stuttering. `byte_rate` is its bytes a second (0 unknown: a
 * second's worth is 16 KB). */
typedef struct {
    bool holding;      /* waiting for its bytes */
    bool started;      /* it played once */
    uint32_t stalls;   /* times it ran dry */
} fos_audio_pace_t;

#define FOS_AUDIO_START_MS 500u
#define FOS_AUDIO_AGAIN_MS 2000u

/* The pace after this look: true it plays, false it waits. */
bool fos_audio_pace(fos_audio_pace_t *pace, uint32_t compressed_bytes, uint32_t byte_rate, uint32_t pcm_frames,
                    bool reader_done, uint32_t start_ms, uint32_t again_ms);
