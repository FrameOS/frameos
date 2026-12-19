/* A recording as a WAV file (fos_wav.h, docs/audio.md "Recording"). */
#include "fos_wav.h"

#include <string.h>

static uint8_t *put16(uint8_t *p, uint16_t v) {
    p[0] = (uint8_t)(v & 0xFF);
    p[1] = (uint8_t)(v >> 8);
    return p + 2;
}

static uint8_t *put32(uint8_t *p, uint32_t v) {
    p[0] = (uint8_t)(v & 0xFF);
    p[1] = (uint8_t)((v >> 8) & 0xFF);
    p[2] = (uint8_t)((v >> 16) & 0xFF);
    p[3] = (uint8_t)(v >> 24);
    return p + 4;
}

static uint8_t *put4(uint8_t *p, const char *tag) {
    memcpy(p, tag, 4);
    return p + 4;
}

size_t fos_wav_header(uint8_t *out, uint32_t rate, uint8_t channels, bool adpcm, uint32_t data_bytes,
                      uint32_t frames) {
    if (channels < 1) channels = 1;
    if (channels > 2) channels = 2;
    uint8_t *p = out;
    size_t fmt_size = adpcm ? 20 : 16;
    size_t fact_size = adpcm ? 12 : 0;
    size_t header = 12 + 8 + fmt_size + fact_size + 8;
    p = put4(p, "RIFF");
    p = put32(p, (uint32_t)(header - 8 + data_bytes));
    p = put4(p, "WAVE");
    p = put4(p, "fmt ");
    p = put32(p, (uint32_t)fmt_size);
    if (adpcm) {
        uint16_t block_align = (uint16_t)(FOS_IMA_BLOCK_BYTES * channels);
        p = put16(p, 0x11); /* IMA ADPCM */
        p = put16(p, channels);
        p = put32(p, rate);
        /* Bytes a second: the blocks' bytes over the samples a block holds. */
        p = put32(p, (uint32_t)(((uint64_t)rate * block_align) / FOS_IMA_BLOCK_SAMPLES));
        p = put16(p, block_align);
        p = put16(p, 4);
        p = put16(p, 2); /* the extra: samples a block */
        p = put16(p, FOS_IMA_BLOCK_SAMPLES);
        p = put4(p, "fact");
        p = put32(p, 4);
        p = put32(p, frames);
    } else {
        p = put16(p, 1); /* PCM */
        p = put16(p, channels);
        p = put32(p, rate);
        p = put32(p, rate * channels * 2);
        p = put16(p, (uint16_t)(channels * 2));
        p = put16(p, 16);
    }
    p = put4(p, "data");
    p = put32(p, data_bytes);
    return (size_t)(p - out);
}

static const int16_t ima_steps[89] = {
    7,     8,     9,     10,    11,    12,    13,    14,    16,    17,    19,    21,    23,    25,    28,
    31,    34,    37,    41,    45,    50,    55,    60,    66,    73,    80,    88,    97,    107,   118,
    130,   143,   157,   173,   190,   209,   230,   253,   279,   307,   337,   371,   408,   449,   494,
    544,   598,   658,   724,   796,   876,   963,   1060,  1166,  1282,  1411,  1552,  1707,  1878,  2066,
    2272,  2499,  2749,  3024,  3327,  3660,  4026,  4428,  4871,  5358,  5894,  6484,  7132,  7845,  8630,
    9493,  10442, 11487, 12635, 13899, 15289, 16818, 18500, 20350, 22385, 24623, 27086, 29794, 32767};

static const int8_t ima_index[8] = {-1, -1, -1, -1, 2, 4, 6, 8};

void fos_ima_init(fos_ima_t *ima) {
    ima->predicted = 0;
    ima->index = 0;
}

static uint8_t ima_nibble(fos_ima_t *ima, int16_t sample) {
    int step = ima_steps[ima->index];
    int diff = (int)sample - (int)ima->predicted;
    uint8_t code = 0;
    if (diff < 0) {
        code = 8;
        diff = -diff;
    }
    int delta = step >> 3;
    if (diff >= step) {
        code |= 4;
        diff -= step;
        delta += step;
    }
    step >>= 1;
    if (diff >= step) {
        code |= 2;
        diff -= step;
        delta += step;
    }
    step >>= 1;
    if (diff >= step) {
        code |= 1;
        delta += step;
    }
    int predicted = ima->predicted + ((code & 8) ? -delta : delta);
    if (predicted > 32767) predicted = 32767;
    if (predicted < -32768) predicted = -32768;
    ima->predicted = (int16_t)predicted;
    int index = ima->index + ima_index[code & 7];
    if (index < 0) index = 0;
    if (index > 88) index = 88;
    ima->index = (int8_t)index;
    return code;
}

size_t fos_ima_encode_block(fos_ima_t *ima, const int16_t *samples, uint32_t count, uint8_t *out) {
    if (count == 0) return 0;
    if (count > FOS_IMA_BLOCK_SAMPLES) count = FOS_IMA_BLOCK_SAMPLES;
    /* The header: the first sample as it is, and where the step stands. */
    ima->predicted = samples[0];
    out[0] = (uint8_t)(samples[0] & 0xFF);
    out[1] = (uint8_t)((uint16_t)samples[0] >> 8);
    out[2] = (uint8_t)ima->index;
    out[3] = 0;
    size_t at = 4;
    /* A block is always whole: the samples after the last are silence. */
    for (uint32_t i = 1; i < FOS_IMA_BLOCK_SAMPLES; i += 2) {
        int16_t a = i < count ? samples[i] : 0;
        int16_t b = i + 1 < count ? samples[i + 1] : 0;
        uint8_t lo = ima_nibble(ima, a);
        uint8_t hi = ima_nibble(ima, b);
        out[at++] = (uint8_t)(lo | (hi << 4));
    }
    return at;
}
