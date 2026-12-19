/*
 * A WAV file played (docs/audio.md "ESP32"): its header read, and IMA ADPCM
 * decoded, the format an ESP32's recording is written in. The writer is the
 * shared one (frameos/src/frameos/audio/fos_wav.h); a Pi plays WAV through
 * ffmpeg, so this half is the ESP32 player's alone.
 *
 * Mono or stereo, 8 to 48 kHz, 8-, 16- or 24-bit PCM or IMA ADPCM (format
 * 0x11, the Microsoft WAV flavour every recorder writes), WAVE_FORMAT_
 * EXTENSIBLE with either inside.
 *
 * Pure C, no allocation: tests/test_fos_wav_read.c.
 */
#pragma once

#include <stdbool.h>
#include <stddef.h>
#include <stdint.h>

#define FOS_WAV_FORMAT_PCM 1
#define FOS_WAV_FORMAT_IMA_ADPCM 0x11
#define FOS_WAV_FORMAT_EXTENSIBLE 0xFFFE

/* Samples a block of `block_bytes` holds for each of `channels`. */
#define FOS_IMA_SAMPLES_IN(block_bytes, channels) ((((block_bytes) / (channels)) - 4) * 2 + 1)

typedef struct {
    uint16_t format;            /* FOS_WAV_FORMAT_PCM or FOS_WAV_FORMAT_IMA_ADPCM */
    uint16_t channels;          /* 1 or 2 */
    uint32_t rate;              /* frames a second */
    uint16_t bits;              /* 8, 16 or 24 for PCM; 4 for ADPCM */
    uint16_t block_align;       /* bytes a frame (PCM) or a block (ADPCM) */
    uint16_t samples_per_block; /* ADPCM: frames a block */
    uint32_t data_offset;       /* where the samples start */
    uint32_t data_len;          /* their bytes; 0xFFFFFFFF when the header did not say */
    uint32_t frames;            /* ADPCM's fact chunk, 0 when there is none */
} fos_wav_info_t;

/* The header in the first `len` bytes: 1 read (`out` filled), 0 more bytes
 * needed, -1 no WAV this frame plays. */
int fos_wav_parse(const uint8_t *data, size_t len, fos_wav_info_t *out);

/* One IMA ADPCM block of `channels` (1 or 2) into interleaved 16-bit PCM:
 * the frames made, at most `max_frames`. A block shorter than its header
 * makes none; a short last block makes what it holds. */
size_t fos_ima_decode_block(const uint8_t *block, size_t len, int channels, int16_t *pcm, size_t max_frames);
