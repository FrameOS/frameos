#include "fos_audio_pcm.h"

void fos_pcm_to_stereo(const uint8_t *in, size_t frames, int bits, int channels, int16_t *out)
{
    size_t samples = frames * (size_t)channels;
    int bytes = bits / 8;
    for (size_t i = 0; i < samples; i++) {
        const uint8_t *p = in + i * (size_t)bytes;
        int16_t v;
        if (bits == 8) {
            v = (int16_t)(((int)p[0] - 128) * 256);
        } else if (bits == 16) {
            v = (int16_t)(p[0] | p[1] << 8);
        } else {
            v = (int16_t)(p[1] | p[2] << 8); /* 24-bit: its top 16 */
        }
        if (channels == 2) {
            out[i] = v;
        } else {
            out[2 * i] = v;
            out[2 * i + 1] = v;
        }
    }
}

void fos_pcm_mono_to_stereo(const int16_t *mono, size_t frames, int16_t *out)
{
    /* Back to front, so `out` may start where `mono` does. */
    for (size_t i = frames; i > 0; i--) {
        int16_t v = mono[i - 1];
        out[2 * (i - 1)] = v;
        out[2 * (i - 1) + 1] = v;
    }
}

void fos_pcm_gain(int16_t *samples, size_t n, uint32_t gain_q16)
{
    if (gain_q16 == 65536u) return;
    for (size_t i = 0; i < n; i++) {
        int64_t v = ((int64_t)samples[i] * gain_q16) >> 16;
        samples[i] = (int16_t)(v > 32767 ? 32767 : v < -32768 ? -32768 : v);
    }
}

void fos_pcm_downmix(const int16_t *stereo, size_t frames, int16_t *mono)
{
    for (size_t i = 0; i < frames; i++) mono[i] = (int16_t)(((int32_t)stereo[2 * i] + stereo[2 * i + 1]) >> 1);
}

uint32_t fos_audio_slots_owed(uint32_t played, uint32_t *filled, uint32_t bufs, uint32_t *late)
{
    uint32_t behind = played - *filled;
    if (bufs < 2) return 0;
    if (behind > bufs - 1) {
        if (late) *late += behind - (bufs - 1);
        *filled = played - (bufs - 1);
        behind = bufs - 1;
    }
    return behind;
}

double fos_audio_seconds_of(long long bytes, int kbps)
{
    if (bytes <= 0 || kbps <= 0) return -1.0;
    return (double)bytes * 8.0 / ((double)kbps * 1000.0);
}

bool fos_audio_pace(fos_audio_pace_t *pace, uint32_t compressed_bytes, uint32_t byte_rate, uint32_t pcm_frames,
                    bool reader_done, uint32_t start_ms, uint32_t again_ms)
{
    if (byte_rate == 0) byte_rate = 16000;
    if (pace->holding || !pace->started) {
        uint32_t wanted_ms = pace->started ? again_ms : start_ms;
        uint64_t wanted = (uint64_t)byte_rate * wanted_ms / 1000;
        if (reader_done || compressed_bytes >= wanted) {
            pace->holding = false;
            pace->started = true;
        }
        return !pace->holding && pace->started;
    }
    if (pcm_frames == 0 && compressed_bytes == 0 && !reader_done) {
        pace->holding = true;
        pace->stalls++;
        return false;
    }
    return true;
}
