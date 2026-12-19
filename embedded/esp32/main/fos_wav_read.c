#include "fos_wav_read.h"

#include <string.h>

static uint16_t le16(const uint8_t *p)
{
    return (uint16_t)(p[0] | p[1] << 8);
}

static uint32_t le32(const uint8_t *p)
{
    return (uint32_t)p[0] | (uint32_t)p[1] << 8 | (uint32_t)p[2] << 16 | (uint32_t)p[3] << 24;
}

int fos_wav_parse(const uint8_t *data, size_t len, fos_wav_info_t *out)
{
    memset(out, 0, sizeof(*out));
    if (len < 12) return 0;
    if (memcmp(data, "RIFF", 4) != 0 || memcmp(data + 8, "WAVE", 4) != 0) return -1;
    bool have_fmt = false;
    size_t at = 12;
    while (at + 8 <= len) {
        const uint8_t *chunk = data + at;
        uint32_t size = le32(chunk + 4);
        if (memcmp(chunk, "fmt ", 4) == 0) {
            if (size < 16) return -1;
            if (size > len - at - 8) return 0;
            const uint8_t *f = chunk + 8;
            out->format = le16(f);
            out->channels = le16(f + 2);
            out->rate = le32(f + 4);
            out->block_align = le16(f + 12);
            out->bits = le16(f + 14);
            if (out->format == FOS_WAV_FORMAT_EXTENSIBLE) {
                /* The sub-format GUID's first two bytes are the format. */
                if (size < 40) return -1;
                out->format = le16(f + 24);
            }
            if (out->format == FOS_WAV_FORMAT_IMA_ADPCM && size >= 20) out->samples_per_block = le16(f + 18);
            have_fmt = true;
        } else if (memcmp(chunk, "fact", 4) == 0 && size >= 4) {
            if (size > len - at - 8) return 0;
            out->frames = le32(chunk + 8);
        } else if (memcmp(chunk, "data", 4) == 0) {
            if (!have_fmt) return -1;
            out->data_offset = (uint32_t)at + 8;
            /* A stream, or a recording cut off before its header was
             * written again, says 0 (or all ones). */
            out->data_len = size == 0 ? 0xFFFFFFFFu : size;
            break;
        }
        /* Chunks are padded to an even length. */
        if ((uint64_t)at + 8 + size + (size & 1) > 0xFFFFFFFFu) return -1;
        at += 8 + (size_t)size + (size & 1);
    }
    if (out->data_offset == 0) return at > 65536 ? -1 : 0; /* a WAV's head is never that long */
    if (out->channels < 1 || out->channels > 2 || out->rate < 8000 || out->rate > 48000) return -1;
    if (out->format == FOS_WAV_FORMAT_PCM) {
        if (out->bits != 8 && out->bits != 16 && out->bits != 24) return -1;
        if (out->block_align != out->channels * (out->bits / 8)) return -1;
        return 1;
    }
    if (out->format == FOS_WAV_FORMAT_IMA_ADPCM) {
        if (out->bits != 4 || out->block_align < 4 * out->channels + 1) return -1;
        if (out->channels == 2 && (out->block_align % 8) != 0) return -1;
        uint32_t samples = FOS_IMA_SAMPLES_IN((uint32_t)out->block_align, out->channels);
        /* What the header says, or what a block holds where it says nothing. */
        if (out->samples_per_block == 0 || out->samples_per_block > samples) out->samples_per_block = (uint16_t)samples;
        return 1;
    }
    return -1;
}

static const int16_t k_steps[89] = {
    7,     8,     9,     10,    11,    12,    13,    14,    16,    17,    19,    21,    23,    25,    28,
    31,    34,    37,    41,    45,    50,    55,    60,    66,    73,    80,    88,    97,    107,   118,
    130,   143,   157,   173,   190,   209,   230,   253,   279,   307,   337,   371,   408,   449,   494,
    544,   598,   658,   724,   796,   876,   963,   1060,  1166,  1282,  1411,  1552,  1707,  1878,  2066,
    2272,  2499,  2749,  3024,  3327,  3660,  4026,  4428,  4871,  5358,  5894,  6484,  7132,  7845,  8630,
    9493,  10442, 11487, 12635, 13899, 15289, 16818, 18500, 20350, 22385, 24623, 27086, 29794, 32767,
};

static const int8_t k_index[8] = {-1, -1, -1, -1, 2, 4, 6, 8};

typedef struct {
    int32_t predictor;
    int32_t index;
} ima_state_t;

static int16_t decode_nibble(ima_state_t *s, uint8_t nibble)
{
    int32_t step = k_steps[s->index];
    int32_t diff = step >> 3;
    if (nibble & 4) diff += step;
    if (nibble & 2) diff += step >> 1;
    if (nibble & 1) diff += step >> 2;
    int32_t p = nibble & 8 ? s->predictor - diff : s->predictor + diff;
    s->predictor = p > 32767 ? 32767 : p < -32768 ? -32768 : p;
    int32_t i = s->index + k_index[nibble & 7];
    s->index = i < 0 ? 0 : i > 88 ? 88 : i;
    return (int16_t)s->predictor;
}

size_t fos_ima_decode_block(const uint8_t *block, size_t len, int channels, int16_t *pcm, size_t max_frames)
{
    if (channels < 1 || channels > 2 || len < 4u * (size_t)channels || max_frames == 0) return 0;
    ima_state_t state[2];
    for (int c = 0; c < channels; c++) {
        state[c].predictor = (int16_t)le16(block + 4 * c);
        state[c].index = block[4 * c + 2] > 88 ? 88 : block[4 * c + 2];
        pcm[c] = (int16_t)state[c].predictor;
    }
    size_t frames = 1;
    const uint8_t *p = block + 4 * channels;
    size_t left = len - 4 * (size_t)channels;
    if (channels == 1) {
        for (size_t i = 0; i < left && frames < max_frames; i++) {
            pcm[frames++] = decode_nibble(&state[0], p[i] & 0x0F);
            if (frames < max_frames) pcm[frames++] = decode_nibble(&state[0], p[i] >> 4);
        }
        return frames;
    }
    /* Stereo: four bytes (eight samples) of the left, then four of the right. */
    while (left >= 8 && frames + 8 <= max_frames) {
        for (int c = 0; c < 2; c++) {
            for (int i = 0; i < 4; i++) {
                uint8_t byte = p[4 * c + i];
                pcm[2 * (frames + 2 * (size_t)i) + (size_t)c] = decode_nibble(&state[c], byte & 0x0F);
                pcm[2 * (frames + 2 * (size_t)i + 1) + (size_t)c] = decode_nibble(&state[c], byte >> 4);
            }
        }
        frames += 8;
        p += 8;
        left -= 8;
    }
    return frames;
}
