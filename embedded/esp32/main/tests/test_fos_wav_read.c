/*
 * Host tests for a WAV file played (fos_wav_read.c, docs/audio.md "ESP32"):
 * headers of PCM, IMA ADPCM and WAVE_FORMAT_EXTENSIBLE, a header cut short,
 * what is no WAV, and IMA ADPCM decoded, mono and stereo, against the
 * format's own encoder written out here from the specification (and the
 * shared writer, fos_wav.c, once it codes: a recording plays back).
 *
 *   cc -std=c11 -Wall -Wextra -Werror -O2 -Imain main/fos_wav_read.c \
 *      main/tests/test_fos_wav_read.c -o /tmp/t && /tmp/t
 *
 * (backend/app/tasks/tests/test_esp32_audio_player.py runs it.)
 */
#include <math.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>

#include "fos_wav_read.h"

static int checks = 0;
static int failures = 0;

#define CHECK_INT(actual, expected)                                                            \
    do {                                                                                       \
        checks++;                                                                              \
        long long a = (long long)(actual), e = (long long)(expected);                          \
        if (a != e) {                                                                          \
            failures++;                                                                        \
            printf("FAIL %s:%d: %s = %lld, expected %lld\n", __FILE__, __LINE__, #actual, a, e); \
        }                                                                                      \
    } while (0)

static void put16(uint8_t *p, unsigned v)
{
    p[0] = (uint8_t)v;
    p[1] = (uint8_t)(v >> 8);
}

static void put32(uint8_t *p, unsigned v)
{
    for (int i = 0; i < 4; i++) p[i] = (uint8_t)(v >> (8 * i));
}

/* A header: RIFF, an optional LIST chunk of `list` bytes, fmt of `fmt_len`,
 * an optional fact, data. Its length. */
static size_t header(uint8_t *out, unsigned format, unsigned channels, unsigned rate, unsigned bits,
                     unsigned align, unsigned fmt_len, unsigned list, unsigned data_len)
{
    size_t at = 0;
    memcpy(out, "RIFF\0\0\0\0WAVE", 12);
    at = 12;
    if (list) {
        memcpy(out + at, "LIST", 4);
        put32(out + at + 4, list);
        memset(out + at + 8, 'x', list + (list & 1));
        at += 8 + list + (list & 1);
    }
    memcpy(out + at, "fmt ", 4);
    put32(out + at + 4, fmt_len);
    uint8_t *f = out + at + 8;
    memset(f, 0, fmt_len);
    put16(f, format);
    put16(f + 2, channels);
    put32(f + 4, rate);
    put32(f + 8, rate * align);
    put16(f + 12, align);
    put16(f + 14, bits);
    if (format == 0xFFFE) put16(f + 24, 1);
    if (format == 0x11) put16(f + 18, 1017);
    at += 8 + fmt_len;
    if (format == 0x11) {
        memcpy(out + at, "fact", 4);
        put32(out + at + 4, 4);
        put32(out + at + 8, 5000);
        at += 12;
    }
    memcpy(out + at, "data", 4);
    put32(out + at + 4, data_len);
    return at + 8;
}

static void test_headers(void)
{
    uint8_t buf[512];
    fos_wav_info_t info;
    size_t len = header(buf, 1, 2, 44100, 16, 4, 16, 0, 1000);
    CHECK_INT(fos_wav_parse(buf, len, &info), 1);
    CHECK_INT(info.format, FOS_WAV_FORMAT_PCM);
    CHECK_INT(info.channels, 2);
    CHECK_INT(info.rate, 44100);
    CHECK_INT(info.data_offset, 44);
    CHECK_INT(info.data_len, 1000);
    for (size_t cut = 0; cut < len; cut++) CHECK_INT(fos_wav_parse(buf, cut, &info), 0);

    len = header(buf, 0x11, 1, 16000, 4, 512, 20, 33, 0);
    CHECK_INT(fos_wav_parse(buf, len, &info), 1);
    CHECK_INT(info.format, FOS_WAV_FORMAT_IMA_ADPCM);
    CHECK_INT(info.samples_per_block, 1017);
    CHECK_INT(info.frames, 5000);
    CHECK_INT(info.data_len, 0xFFFFFFFFu); /* a recording cut off: to the end of the file */
    CHECK_INT(info.data_offset, len);

    len = header(buf, 0xFFFE, 1, 48000, 24, 3, 40, 0, 300);
    CHECK_INT(fos_wav_parse(buf, len, &info), 1);
    CHECK_INT(info.format, FOS_WAV_FORMAT_PCM);
    CHECK_INT(info.bits, 24);

    len = header(buf, 3, 1, 48000, 32, 4, 16, 0, 300); /* float */
    CHECK_INT(fos_wav_parse(buf, len, &info), -1);
    len = header(buf, 1, 3, 48000, 16, 6, 16, 0, 300);
    CHECK_INT(fos_wav_parse(buf, len, &info), -1);
    len = header(buf, 1, 1, 96000, 16, 2, 16, 0, 300);
    CHECK_INT(fos_wav_parse(buf, len, &info), -1);
    len = header(buf, 1, 1, 8000, 16, 4, 16, 0, 300); /* a block that is not the frame's */
    CHECK_INT(fos_wav_parse(buf, len, &info), -1);
    CHECK_INT(fos_wav_parse((const uint8_t *)"RIFF\0\0\0\0AVI LIST", 16, &info), -1);
    /* data before fmt */
    memcpy(buf, "RIFF\0\0\0\0WAVEdata\4\0\0\0abcd", 24);
    CHECK_INT(fos_wav_parse(buf, 24, &info), -1);
}

/* The IMA ADPCM encoder of the format's specification (IMA, 1992, "Recommended
 * practices for enhancing digital audio compatibility"), as plainly as it is
 * written there. */
static const int steps[89] = {7, 8, 9, 10, 11, 12, 13, 14, 16, 17, 19, 21, 23, 25, 28, 31, 34, 37, 41, 45, 50, 55, 60, 66,
                              73, 80, 88, 97, 107, 118, 130, 143, 157, 173, 190, 209, 230, 253, 279, 307, 337, 371, 408,
                              449, 494, 544, 598, 658, 724, 796, 876, 963, 1060, 1166, 1282, 1411, 1552, 1707, 1878,
                              2066, 2272, 2499, 2749, 3024, 3327, 3660, 4026, 4428, 4871, 5358, 5894, 6484, 7132, 7845,
                              8630, 9493, 10442, 11487, 12635, 13899, 15289, 16818, 18500, 20350, 22385, 24623, 27086,
                              29794, 32767};
static const int index_table[16] = {-1, -1, -1, -1, 2, 4, 6, 8, -1, -1, -1, -1, 2, 4, 6, 8};

static int ref_encode(int *predicted, int *index, int sample)
{
    int step = steps[*index], diff = sample - *predicted, code = 0;
    if (diff < 0) code = 8, diff = -diff;
    int delta = step >> 3;
    if (diff >= step) code |= 4, diff -= step, delta += step;
    step >>= 1;
    if (diff >= step) code |= 2, diff -= step, delta += step;
    step >>= 1;
    if (diff >= step) code |= 1, delta += step;
    *predicted += code & 8 ? -delta : delta;
    if (*predicted > 32767) *predicted = 32767;
    if (*predicted < -32768) *predicted = -32768;
    *index += index_table[code];
    if (*index < 0) *index = 0;
    if (*index > 88) *index = 88;
    return code;
}

static void test_mono_blocks(void)
{
    enum { N = 1017 };
    int16_t pcm[N], out[N + 10];
    uint8_t block[512];
    for (int i = 0; i < N; i++) pcm[i] = (int16_t)(12000 * sin(i * 0.07) + 3000 * sin(i * 1.3));
    int predicted = pcm[0], index = 20;
    put16(block, (uint16_t)pcm[0]);
    block[2] = (uint8_t)index;
    block[3] = 0;
    int expected[N];
    expected[0] = pcm[0];
    for (int i = 1; i < N; i += 2) {
        int lo = ref_encode(&predicted, &index, pcm[i]);
        expected[i] = predicted;
        int hi = ref_encode(&predicted, &index, pcm[i + 1]);
        expected[i + 1] = predicted;
        block[4 + (i - 1) / 2] = (uint8_t)(lo | hi << 4);
    }
    CHECK_INT(fos_ima_decode_block(block, sizeof(block), 1, out, N + 10), N);
    int bad = 0;
    long err = 0;
    for (int i = 0; i < N; i++) {
        if (out[i] != expected[i]) bad++;
        err += labs((long)out[i] - pcm[i]);
    }
    CHECK_INT(bad, 0);
    CHECK_INT(err / N < 400, 1); /* and it is the sound: within a few hundred of it */
    /* A short block, and a short room. */
    CHECK_INT(fos_ima_decode_block(block, 10, 1, out, N), 13);
    CHECK_INT(fos_ima_decode_block(block, sizeof(block), 1, out, 6), 6);
    CHECK_INT(out[5], expected[5]);
    CHECK_INT(fos_ima_decode_block(block, 3, 1, out, N), 0);
    CHECK_INT(fos_ima_decode_block(block, sizeof(block), 3, out, N), 0);
    /* An index past the table is held to it. */
    block[2] = 200;
    CHECK_INT(fos_ima_decode_block(block, sizeof(block), 1, out, N), N);
}

static void test_stereo_blocks(void)
{
    enum { BLOCK = 1024, N = (BLOCK / 2 - 4) * 2 + 1 };
    static int16_t pcm[2][N], out[2 * N];
    static uint8_t block[BLOCK];
    static int expected[2][N];
    for (int i = 0; i < N; i++) {
        pcm[0][i] = (int16_t)(9000 * sin(i * 0.05));
        pcm[1][i] = (int16_t)(-7000 * sin(i * 0.11));
    }
    int predicted[2], index[2] = {0, 30};
    for (int c = 0; c < 2; c++) {
        predicted[c] = pcm[c][0];
        expected[c][0] = pcm[c][0];
        put16(block + 4 * c, (uint16_t)pcm[c][0]);
        block[4 * c + 2] = (uint8_t)index[c];
        block[4 * c + 3] = 0;
    }
    /* Eight samples of a channel in four bytes, the left's then the right's. */
    size_t at = 8;
    for (int i = 1; i < N; i += 8) {
        for (int c = 0; c < 2; c++) {
            for (int b = 0; b < 4; b++) {
                int lo = ref_encode(&predicted[c], &index[c], pcm[c][i + 2 * b]);
                expected[c][i + 2 * b] = predicted[c];
                int hi = ref_encode(&predicted[c], &index[c], pcm[c][i + 2 * b + 1]);
                expected[c][i + 2 * b + 1] = predicted[c];
                block[at++] = (uint8_t)(lo | hi << 4);
            }
        }
    }
    CHECK_INT(at, BLOCK);
    CHECK_INT(fos_ima_decode_block(block, BLOCK, 2, out, N), N);
    int bad = 0;
    for (int i = 0; i < N; i++) {
        for (int c = 0; c < 2; c++) bad += out[2 * i + c] != expected[c][i];
    }
    CHECK_INT(bad, 0);
}

int main(void)
{
    test_headers();
    test_mono_blocks();
    test_stereo_blocks();
    printf("%d checks, %d failures\n", checks, failures);
    return failures ? 1 : 0;
}
