/* A recording as a WAV file (docs/audio.md "Recording"): the one format
 * every host makes and plays. 16-bit PCM where there is room (a Pi), IMA
 * ADPCM (4 bits a sample, a quarter of the bytes) where there is not (an
 * ESP32); ffmpeg plays both, and so does the ESP32's player.
 *
 * Portable C99: no allocation, no I/O. The host writes the header with the
 * data's size left 0, the data as it comes, and the header again at the end
 * (fos_wav_header over the first FOS_WAV_HEADER_MAX bytes). Tests:
 * frameos/src/frameos/tests/test_sound.nim. */
#ifndef FOS_WAV_H
#define FOS_WAV_H

#include <stdbool.h>
#include <stddef.h>
#include <stdint.h>

#ifdef __cplusplus
extern "C" {
#endif

#define FOS_WAV_HEADER_MAX 60   /* the longest header written (IMA ADPCM's, with its fact chunk) */
#define FOS_IMA_BLOCK_BYTES 512 /* an IMA ADPCM block, a channel */
/* Samples a mono block holds: its header's one, and two a byte after it. */
#define FOS_IMA_BLOCK_SAMPLES ((FOS_IMA_BLOCK_BYTES - 4) * 2 + 1)

/* The header of a WAV of `channels` (1 or 2) at `rate`, PCM or IMA ADPCM,
 * `data_bytes` of data holding `frames` frames (0 and 0 while it is
 * written). Its size in bytes, at most FOS_WAV_HEADER_MAX. */
size_t fos_wav_header(uint8_t *out, uint32_t rate, uint8_t channels, bool adpcm, uint32_t data_bytes,
                      uint32_t frames);

/* IMA ADPCM, a mono block at a time: `count` samples (at most
 * FOS_IMA_BLOCK_SAMPLES; a last block may hold fewer) into `out`, at most
 * FOS_IMA_BLOCK_BYTES bytes. Its size. */
typedef struct {
    int16_t predicted;
    int8_t index;
} fos_ima_t;

void fos_ima_init(fos_ima_t *ima);
size_t fos_ima_encode_block(fos_ima_t *ima, const int16_t *samples, uint32_t count, uint8_t *out);

#ifdef __cplusplus
}
#endif

#endif
