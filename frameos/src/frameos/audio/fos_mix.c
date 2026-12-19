/* The frame's mixer (fos_mix.h, docs/audio.md "The mixer"). */
#include "fos_mix.h"

#include <math.h>
#include <string.h>

#include "fos_volume.h"

const float fos_mix_band_hz[FOS_MIX_BANDS] = {60, 170, 310, 600, 1000, 3000, 6000, 12000, 14000, 16000};

#define MIX_CHUNK 256      /* output frames mixed at a time, in a float buffer on the stack */
#define MIX_BAND_Q 1.41f   /* each band's width, about an octave */
#define MIX_PI 3.14159265358979f
#define MIX_BARS_FLOOR_DB 60.0f
#define MIX_BARS_LOW_HZ 40.0f
#define MIX_BARS_HIGH_HZ 16000.0f
#define MIX_PEAK_FRAMES 1024

const char *fos_source_kind_name(int kind) {
    switch (kind) {
    case FOS_SOURCE_FEEDBACK: return "feedback";
    case FOS_SOURCE_AUDIO: return "audio";
    case FOS_SOURCE_VIDEO: return "video";
    case FOS_SOURCE_RECORD: return "record";
    default: return "";
    }
}

/* Decibels to a gain. The math is libm's double `pow`, which every runtime
 * links already (QuickJS's Math): `powf`, `expf`, `logf` and `log10f` were
 * 3.4 KB of an ESP32's flash for this file alone (docs/esp32-image-size.md
 * "Sound on the codec boards"). None of this runs per sample. */
static float gain_of_db(float db, float per) {
    return (float)pow(10.0, (double)db / per);
}

/* log10 of a positive normal float, to 0.005 in log2 (0.03 dB): its
 * exponent and a quadratic on its mantissa. A bar's height needs no more,
 * and it runs for every bar of every picture of a visualizer. */
static float log10_near(float x) {
    union {
        float f;
        uint32_t u;
    } v = {x};
    float e = (float)((int)((v.u >> 23) & 0xFF) - 128);
    v.u = (v.u & 0x007FFFFFu) | 0x3F800000u; /* the mantissa, in [1, 2) */
    float m = v.f;
    return (e + (-0.34484843f * m + 2.02466578f) * m - 0.67487759f) * 0.30103f;
}

static bool slot_ok(const fos_mix_t *mix, int slot) {
    return mix && slot >= 0 && slot < FOS_MIX_SOURCES && mix->source[slot].used;
}

void fos_mix_init(fos_mix_t *mix, uint32_t rate) {
    memset(mix, 0, sizeof(*mix));
    mix->rate = rate ? rate : 48000;
    mix->volume = FOS_VOLUME_DEFAULT;
}

void fos_mix_frame(fos_mix_t *mix, uint8_t volume, bool muted) {
    mix->volume = volume > FOS_VOLUME_MAX ? FOS_VOLUME_MAX : volume;
    mix->muted = muted;
}

int fos_mix_find(const fos_mix_t *mix, const char *key) {
    if (!mix || !key) return -1;
    for (int i = 0; i < FOS_MIX_SOURCES; i++) {
        if (mix->source[i].used && strncmp(mix->source[i].key, key, FOS_MIX_KEY_MAX) == 0) return i;
    }
    return -1;
}

int fos_mix_open(fos_mix_t *mix, const char *key, fos_source_kind_t kind, uint32_t rate, int16_t *ring,
                 uint32_t ring_frames, int16_t *history, uint32_t history_frames) {
    if (!mix || !key || !ring || ring_frames < 2) return -1;
    int in_use = fos_mix_find(mix, key);
    if (in_use >= 0) fos_mix_close(mix, in_use);
    for (int i = 0; i < FOS_MIX_SOURCES; i++) {
        fos_mix_source_t *s = &mix->source[i];
        if (s->used) continue;
        memset(s, 0, sizeof(*s));
        s->used = true;
        size_t n = strlen(key);
        if (n >= FOS_MIX_KEY_MAX) n = FOS_MIX_KEY_MAX - 1;
        memcpy(s->key, key, n);
        s->key[n] = '\0';
        s->kind = (uint8_t)kind;
        s->output = FOS_MIX_NOWHERE;
        s->rate = rate ? rate : mix->rate;
        s->ring = ring;
        s->ring_frames = ring_frames;
        s->trim_q16 = 65536;
        s->level = 100;
        s->share = 1.0f;
        s->fade = 1.0f;
        s->preamp = 1.0f;
        s->history = history_frames ? history : NULL;
        s->history_frames = history ? history_frames : 0;
        s->gain_now = -1.0f;
        return i;
    }
    return -1;
}

void fos_mix_close(fos_mix_t *mix, int slot) {
    if (!slot_ok(mix, slot)) return;
    memset(&mix->source[slot], 0, sizeof(mix->source[slot]));
}

uint32_t fos_mix_room(const fos_mix_t *mix, int slot) {
    if (!slot_ok(mix, slot)) return 0;
    const fos_mix_source_t *s = &mix->source[slot];
    return s->ring_frames - s->count;
}

uint32_t fos_mix_write(fos_mix_t *mix, int slot, const int16_t *frames, uint32_t count) {
    if (!slot_ok(mix, slot) || !frames) return 0;
    fos_mix_source_t *s = &mix->source[slot];
    uint32_t room = s->ring_frames - s->count;
    if (count > room) count = room;
    uint32_t at = (s->rd + s->count) % s->ring_frames;
    uint32_t done = 0;
    while (done < count) {
        uint32_t run = s->ring_frames - at;
        if (run > count - done) run = count - done;
        memcpy(s->ring + (size_t)at * 2, frames + (size_t)done * 2, (size_t)run * 2 * sizeof(int16_t));
        done += run;
        at = (at + run) % s->ring_frames;
    }
    s->count += count;
    return count;
}

void fos_mix_end(fos_mix_t *mix, int slot) {
    if (slot_ok(mix, slot)) mix->source[slot].ended = true;
}

void fos_mix_flush(fos_mix_t *mix, int slot) {
    if (!slot_ok(mix, slot)) return;
    fos_mix_source_t *s = &mix->source[slot];
    s->rd = 0;
    s->count = 0;
    s->pos_q16 = 0;
    s->hold = 0;
    s->skip = 0;
    s->taken = 0;
    s->ended = false;
    memset(s->eq_z, 0, sizeof(s->eq_z));
}

void fos_mix_route(fos_mix_t *mix, int slot, uint8_t output) {
    if (slot_ok(mix, slot)) mix->source[slot].output = output;
}

void fos_mix_level(fos_mix_t *mix, int slot, uint8_t level, bool muted) {
    if (!slot_ok(mix, slot)) return;
    mix->source[slot].level = level > FOS_VOLUME_MAX ? FOS_VOLUME_MAX : level;
    mix->source[slot].level_muted = muted;
}

void fos_mix_share(fos_mix_t *mix, int slot, float share, bool muted) {
    if (!slot_ok(mix, slot)) return;
    if (!(share >= 0.0f)) share = 0.0f; /* NaN too */
    if (share > 1.0f) share = 1.0f;
    mix->source[slot].share = share;
    mix->source[slot].muted = muted;
}

void fos_mix_pause(fos_mix_t *mix, int slot, bool paused) {
    if (slot_ok(mix, slot)) mix->source[slot].paused = paused;
}

void fos_mix_balance(fos_mix_t *mix, int slot, float balance) {
    if (!slot_ok(mix, slot)) return;
    if (!(balance >= -1.0f)) balance = balance > 0 ? 1.0f : (balance < 0 ? -1.0f : 0.0f);
    if (balance > 1.0f) balance = 1.0f;
    mix->source[slot].balance = balance;
}

void fos_mix_fade(fos_mix_t *mix, int slot, float fade) {
    if (!slot_ok(mix, slot)) return;
    if (!(fade >= 0.0f)) fade = 0.0f;
    if (fade > 1.0f) fade = 1.0f;
    mix->source[slot].fade = fade;
}

static float clamp_db(float db) {
    if (!(db >= -FOS_MIX_EQ_DB)) return db > 0 ? FOS_MIX_EQ_DB : (db < 0 ? -FOS_MIX_EQ_DB : 0.0f);
    return db > FOS_MIX_EQ_DB ? FOS_MIX_EQ_DB : db;
}

/* A peaking filter (the RBJ cookbook's) of `db` at `hz`, `width` its Q, for
 * `rate`. */
static fos_biquad_t peaking(float hz, float width, float db, float rate) {
    fos_biquad_t q;
    float a = gain_of_db(db, 40.0f);
    float w0 = 2.0f * MIX_PI * hz / rate;
    float alpha = sinf(w0) / (2.0f * width);
    float c = cosf(w0);
    float a0 = 1.0f + alpha / a;
    q.b0 = (1.0f + alpha * a) / a0;
    q.b1 = (-2.0f * c) / a0;
    q.b2 = (1.0f - alpha * a) / a0;
    q.a1 = (-2.0f * c) / a0;
    q.a2 = (1.0f - alpha / a) / a0;
    return q;
}

void fos_mix_eq(fos_mix_t *mix, int slot, const fos_eq_t *eq) {
    if (!slot_ok(mix, slot)) return;
    fos_mix_source_t *s = &mix->source[slot];
    fos_eq_t flat;
    memset(&flat, 0, sizeof(flat));
    if (!eq) eq = &flat;
    s->eq.preamp_db = clamp_db(eq->preamp_db);
    s->preamp = s->eq.preamp_db == 0.0f ? 1.0f : gain_of_db(s->eq.preamp_db, 20.0f);
    uint16_t on = 0;
    for (int b = 0; b < FOS_MIX_BANDS; b++) {
        float db = clamp_db(eq->band_db[b]);
        s->eq.band_db[b] = db;
        /* A band at or past half the rate cannot be made: it is left out. */
        if (db != 0.0f && fos_mix_band_hz[b] < (float)mix->rate * 0.45f) {
            bool was = (s->bands_on >> b) & 1u;
            s->band[b] = peaking(fos_mix_band_hz[b], MIX_BAND_Q, db, (float)mix->rate);
            if (!was) memset(s->eq_z[b], 0, sizeof(s->eq_z[b]));
            on |= (uint16_t)(1u << b);
        }
    }
    s->bands_on = on;
    s->eq_on = on != 0 || s->preamp != 1.0f;
}

void fos_mix_trim(fos_mix_t *mix, int slot, uint32_t rate_q16) {
    if (!slot_ok(mix, slot)) return;
    if (rate_q16 < 32768) rate_q16 = 32768;
    if (rate_q16 > 131072) rate_q16 = 131072;
    mix->source[slot].trim_q16 = rate_q16;
}

void fos_mix_shift(fos_mix_t *mix, int slot, int32_t frames) {
    if (!slot_ok(mix, slot)) return;
    fos_mix_source_t *s = &mix->source[slot];
    if (frames > 0) {
        s->hold = (uint32_t)frames;
        s->skip = 0;
    } else {
        s->skip = (uint32_t)(-(int64_t)frames);
        s->hold = 0;
    }
}

static float gain_of(const fos_mix_t *mix, const fos_mix_source_t *s) {
    if (mix->muted || s->level_muted || s->muted) return 0.0f;
    float frame = (float)fos_volume_gain_q16(mix->volume) / 65536.0f;
    float level = (float)fos_volume_gain_q16(s->level) / 65536.0f;
    return frame * level * s->share * s->fade;
}

uint32_t fos_mix_gain(const fos_mix_t *mix, int slot) {
    if (!slot_ok(mix, slot)) return 0;
    return (uint32_t)(gain_of(mix, &mix->source[slot]) * 65536.0f + 0.5f);
}

/* The frame `i` frames after the one to read, as floats. */
static void frame_at(const fos_mix_source_t *s, uint32_t i, float *l, float *r) {
    uint32_t at = (s->rd + i) % s->ring_frames;
    *l = (float)s->ring[(size_t)at * 2];
    *r = (float)s->ring[(size_t)at * 2 + 1];
}

static void drop(fos_mix_source_t *s, uint32_t n) {
    if (n > s->count) n = s->count;
    s->rd = (s->rd + n) % s->ring_frames;
    s->count -= n;
    s->taken += n;
}

/* What was heard of a source, kept for its meter: stereo s16, after its
 * equalizer and balance. */
static void remember(fos_mix_source_t *s, const float *frames, uint32_t n) {
    if (!s->history || s->history_frames == 0) return;
    for (uint32_t i = 0; i < n; i++) {
        for (int c = 0; c < 2; c++) {
            float v = frames[i * 2 + c];
            int32_t x = v > 32767.0f ? 32767 : (v < -32768.0f ? -32768 : (int32_t)v);
            s->history[(size_t)s->history_at * 2 + c] = (int16_t)x;
        }
        s->history_at = (s->history_at + 1) % s->history_frames;
    }
    s->history_total += n;
}

/* Up to `frames` frames of a source as floats into `out` (its own sound, the
 * resample and its moves done): how many, with silence for a hold. Stops
 * early when its ring runs dry. */
static uint32_t pull(const fos_mix_t *mix, fos_mix_source_t *s, float *out, uint32_t frames) {
    uint32_t made = 0;
    while (made < frames && s->hold > 0) {
        out[made * 2] = 0.0f;
        out[made * 2 + 1] = 0.0f;
        made++;
        s->hold--;
    }
    if (s->skip > 0) {
        uint32_t n = s->skip < s->count ? s->skip : s->count;
        drop(s, n);
        s->skip -= n;
        if (s->skip > 0) return made; /* still dropping: nothing to play yet */
    }
    uint64_t step = ((uint64_t)s->rate << 16) / mix->rate;
    step = (step * s->trim_q16) >> 16;
    if (step == 0) step = 1;
    if (step == 65536 && s->pos_q16 == 0) {
        uint32_t n = frames - made;
        if (n > s->count) n = s->count;
        for (uint32_t i = 0; i < n; i++) frame_at(s, i, &out[(made + i) * 2], &out[(made + i) * 2 + 1]);
        drop(s, n);
        return made + n;
    }
    while (made < frames) {
        /* Two frames to go between, or the last one once nothing more comes. */
        if (s->count == 0) break;
        if (s->count < 2 && !s->ended) break;
        float l0, r0, l1, r1;
        frame_at(s, 0, &l0, &r0);
        if (s->count >= 2) {
            frame_at(s, 1, &l1, &r1);
        } else {
            l1 = l0;
            r1 = r0;
        }
        float t = (float)s->pos_q16 / 65536.0f;
        out[made * 2] = l0 + (l1 - l0) * t;
        out[made * 2 + 1] = r0 + (r1 - r0) * t;
        made++;
        uint64_t pos = (uint64_t)s->pos_q16 + step;
        drop(s, (uint32_t)(pos >> 16));
        s->pos_q16 = (uint32_t)(pos & 0xFFFFu);
    }
    return made;
}

/* A balance as each side's gain: the other side turned down, never panned. */
static void sides(float balance, float *left, float *right) {
    *left = balance > 0 ? 1.0f - balance : 1.0f;
    *right = balance < 0 ? 1.0f + balance : 1.0f;
}

/* The balance whose sides are `left` and `right`: sides() the other way. */
static float balance_of(float left, float right) {
    if (left < 1.0f && left >= 0.0f) return 1.0f - left;
    if (right < 1.0f && right >= 0.0f) return right - 1.0f;
    return 0.0f;
}

static void shape(fos_mix_source_t *s, float *buf, uint32_t n) {
    if (s->eq_on) {
        for (uint32_t i = 0; i < n; i++) {
            for (int c = 0; c < 2; c++) {
                float x = buf[i * 2 + c] * s->preamp;
                for (int b = 0; b < FOS_MIX_BANDS; b++) {
                    if (!((s->bands_on >> b) & 1u)) continue;
                    const fos_biquad_t *q = &s->band[b];
                    float *z = s->eq_z[b][c];
                    float y = q->b0 * x + z[0];
                    z[0] = q->b1 * x - q->a1 * y + z[1];
                    z[1] = q->b2 * x - q->a2 * y;
                    x = y;
                }
                buf[i * 2 + c] = x;
            }
        }
    }
    if (s->balance != 0.0f) {
        float left, right;
        sides(s->balance, &left, &right);
        for (uint32_t i = 0; i < n; i++) {
            buf[i * 2] *= left;
            buf[i * 2 + 1] *= right;
        }
    }
}

int fos_mix_take(fos_mix_t *mix, uint8_t output, int16_t *out, uint32_t frames) {
    int sounded = 0;
    float acc[MIX_CHUNK * 2];
    float buf[MIX_CHUNK * 2];
    uint32_t done = 0;
    bool seen[FOS_MIX_SOURCES] = {false};
    while (done < frames) {
        uint32_t n = frames - done;
        if (n > MIX_CHUNK) n = MIX_CHUNK;
        memset(acc, 0, sizeof(float) * n * 2);
        for (int i = 0; i < FOS_MIX_SOURCES; i++) {
            fos_mix_source_t *s = &mix->source[i];
            if (!s->used || s->output != output || s->paused || s->kind == FOS_SOURCE_RECORD) continue;
            uint32_t got = pull(mix, s, buf, n);
            if (got == 0) continue;
            if (!seen[i]) {
                seen[i] = true;
                sounded++;
            }
            shape(s, buf, got);
            remember(s, buf, got);
            float target = gain_of(mix, s);
            float from = s->gain_now < 0 ? target : s->gain_now;
            if (from == target) {
                if (target != 0.0f) {
                    for (uint32_t k = 0; k < got * 2; k++) acc[k] += buf[k] * target;
                }
            } else {
                float stepg = (target - from) / (float)got;
                for (uint32_t k = 0; k < got; k++) {
                    float g = from + stepg * (float)(k + 1);
                    acc[k * 2] += buf[k * 2] * g;
                    acc[k * 2 + 1] += buf[k * 2 + 1] * g;
                }
            }
            s->gain_now = target;
        }
        for (uint32_t k = 0; k < n * 2; k++) {
            float v = acc[k];
            out[(size_t)done * 2 + k] = (int16_t)(v > 32767.0f ? 32767 : (v < -32768.0f ? -32768 : (int32_t)v));
        }
        done += n;
    }
    return sounded;
}

void fos_mix_monitor(fos_mix_t *mix, int slot, const int16_t *frames, uint32_t count) {
    if (!slot_ok(mix, slot) || !frames) return;
    fos_mix_source_t *s = &mix->source[slot];
    float buf[MIX_CHUNK * 2];
    uint32_t done = 0;
    while (done < count) {
        uint32_t n = count - done;
        if (n > MIX_CHUNK) n = MIX_CHUNK;
        for (uint32_t k = 0; k < n * 2; k++) buf[k] = (float)frames[(size_t)done * 2 + k];
        remember(s, buf, n);
        done += n;
    }
    s->taken += count;
}

uint64_t fos_mix_taken(const fos_mix_t *mix, int slot) {
    return slot_ok(mix, slot) ? mix->source[slot].taken : 0;
}

uint32_t fos_mix_buffered(const fos_mix_t *mix, int slot) {
    return slot_ok(mix, slot) ? mix->source[slot].count : 0;
}

bool fos_mix_drained(const fos_mix_t *mix, int slot) {
    if (!slot_ok(mix, slot)) return true;
    return mix->source[slot].ended && mix->source[slot].count == 0;
}

/* An in-place radix-2 FFT of `n` (a power of two) points. */
static void fft(float *re, float *im, int n) {
    for (int i = 1, j = 0; i < n; i++) {
        int bit = n >> 1;
        for (; j & bit; bit >>= 1) j ^= bit;
        j ^= bit;
        if (i < j) {
            float t = re[i];
            re[i] = re[j];
            re[j] = t;
            t = im[i];
            im[i] = im[j];
            im[j] = t;
        }
    }
    for (int len = 2; len <= n; len <<= 1) {
        float ang = -2.0f * MIX_PI / (float)len;
        float wr = cosf(ang), wi = sinf(ang);
        for (int i = 0; i < n; i += len) {
            float cr = 1.0f, ci = 0.0f;
            for (int k = 0; k < len / 2; k++) {
                int a = i + k, b = i + k + len / 2;
                float tr = re[b] * cr - im[b] * ci;
                float ti = re[b] * ci + im[b] * cr;
                re[b] = re[a] - tr;
                im[b] = im[a] - ti;
                re[a] += tr;
                im[a] += ti;
                float nr = cr * wr - ci * wi;
                ci = cr * wi + ci * wr;
                cr = nr;
            }
        }
    }
}

/* Frame `back` frames before the newest heard (0 the newest), both channels;
 * silence before the first. */
static void heard_frame(const fos_mix_source_t *s, uint64_t back, float *l, float *r) {
    if (back >= s->history_total || back >= s->history_frames) {
        *l = 0.0f;
        *r = 0.0f;
        return;
    }
    uint32_t at = (uint32_t)((s->history_at + s->history_frames - 1 - (uint32_t)back) % s->history_frames);
    *l = (float)s->history[(size_t)at * 2] / 32768.0f;
    *r = (float)s->history[(size_t)at * 2 + 1] / 32768.0f;
}

void fos_mix_analyse(const fos_mix_t *mix, int slot, uint32_t delay, float *bars, int nbars, float *wave,
                     int nwave, float peak[2]) {
    if (nbars > FOS_MIX_BARS_MAX) nbars = FOS_MIX_BARS_MAX;
    if (nwave > FOS_MIX_WAVE_MAX) nwave = FOS_MIX_WAVE_MAX;
    if (bars)
        for (int i = 0; i < nbars; i++) bars[i] = 0.0f;
    if (wave)
        for (int i = 0; i < nwave; i++) wave[i] = 0.0f;
    if (peak) peak[0] = peak[1] = 0.0f;
    if (!slot_ok(mix, slot)) return;
    const fos_mix_source_t *s = &mix->source[slot];
    if (!s->history || s->history_frames == 0) return;
    /* The source's kind of sound: a recording's history is at its own rate,
     * any other's at the mix's. */
    uint32_t rate = s->kind == FOS_SOURCE_RECORD ? s->rate : mix->rate;
    uint64_t lag = s->kind == FOS_SOURCE_RECORD ? 0 : delay;
    if (peak) {
        for (uint64_t i = 0; i < MIX_PEAK_FRAMES; i++) {
            float l, r;
            heard_frame(s, lag + i, &l, &r);
            if (fabsf(l) > peak[0]) peak[0] = fabsf(l);
            if (fabsf(r) > peak[1]) peak[1] = fabsf(r);
        }
        if (peak[0] > 1.0f) peak[0] = 1.0f;
        if (peak[1] > 1.0f) peak[1] = 1.0f;
    }
    if (wave && nwave > 0) {
        for (int i = 0; i < nwave; i++) {
            float l, r;
            heard_frame(s, lag + (uint64_t)(nwave - 1 - i), &l, &r);
            wave[i] = (l + r) * 0.5f;
        }
    }
    if (bars && nbars > 0) {
        float re[FOS_MIX_FFT], im[FOS_MIX_FFT];
        for (int i = 0; i < FOS_MIX_FFT; i++) {
            float l, r;
            heard_frame(s, lag + (uint64_t)(FOS_MIX_FFT - 1 - i), &l, &r);
            float hann = 0.5f - 0.5f * cosf(2.0f * MIX_PI * (float)i / (float)(FOS_MIX_FFT - 1));
            re[i] = (l + r) * 0.5f * hann;
            im[i] = 0.0f;
        }
        fft(re, im, FOS_MIX_FFT);
        float high = MIX_BARS_HIGH_HZ;
        if (high > (float)rate * 0.5f) high = (float)rate * 0.5f;
        float low = MIX_BARS_LOW_HZ;
        /* The bars' edges go from low to high in equal ratios: one ratio,
         * multiplied along. */
        float step = (float)pow((double)(high / low), 1.0 / nbars);
        float bin_hz = (float)rate / (float)FOS_MIX_FFT;
        float f1 = low;
        for (int b = 0; b < nbars; b++) {
            float f0 = f1;
            f1 = f0 * step;
            int k0 = (int)(f0 / bin_hz + 0.5f);
            int k1 = (int)(f1 / bin_hz + 0.5f);
            if (k0 < 1) k0 = 1;
            if (k1 < k0) k1 = k0;
            if (k1 > FOS_MIX_FFT / 2 - 1) k1 = FOS_MIX_FFT / 2 - 1;
            if (k0 > k1) k0 = k1;
            float m = 0.0f;
            for (int k = k0; k <= k1; k++) {
                float mag = sqrtf(re[k] * re[k] + im[k] * im[k]);
                if (mag > m) m = mag;
            }
            /* A full-scale sine is 1: the window halves it, a bin has half
             * its power. */
            float amp = m * 4.0f / (float)FOS_MIX_FFT;
            float db = amp > 1e-6f ? 20.0f * log10_near(amp) : -120.0f;
            float v = (db + MIX_BARS_FLOOR_DB) / MIX_BARS_FLOOR_DB;
            bars[b] = v < 0.0f ? 0.0f : (v > 1.0f ? 1.0f : v);
        }
    }
}

int fos_mix_shape_of(const fos_mix_t *mix, int slot, fos_mix_shape_t *out) {
    if (!out) return 0;
    memset(out, 0, sizeof(*out));
    out->preamp = 1.0f;
    out->left = out->right = 1.0f;
    if (!slot_ok(mix, slot)) return 0;
    const fos_mix_source_t *s = &mix->source[slot];
    out->gain = gain_of(mix, s);
    out->preamp = s->preamp;
    sides(s->balance, &out->left, &out->right);
    for (int b = 0; b < FOS_MIX_BANDS; b++) {
        if (!((s->bands_on >> b) & 1u)) continue;
        out->hz[out->bands] = fos_mix_band_hz[b];
        out->q[out->bands] = MIX_BAND_Q;
        out->db[out->bands] = s->eq.band_db[b];
        out->bands++;
    }
    return out->bands;
}

void fos_mix_shape(fos_mix_t *mix, int slot, const fos_mix_shape_t *shape) {
    if (!slot_ok(mix, slot) || !shape) return;
    fos_mix_source_t *s = &mix->source[slot];
    /* The gain is the whole of it: the owner's level, the share and the fade
     * were the runtime's to put in. */
    s->level = FOS_VOLUME_MAX;
    s->level_muted = false;
    s->muted = false;
    s->fade = 1.0f;
    s->share = shape->gain >= 0.0f ? (shape->gain > 1.0f ? 1.0f : shape->gain) : 0.0f;
    float preamp = shape->preamp >= 0.0f ? shape->preamp : 1.0f;
    float most = powf(10.0f, FOS_MIX_EQ_DB / 20.0f);
    if (preamp > most) preamp = most;
    s->preamp = preamp;
    s->eq.preamp_db = preamp > 0.0f ? 20.0f * log10f(preamp) : -FOS_MIX_EQ_DB;
    /* Each band in the place of the band of its centre, so a filter that
     * stays on keeps its state as the others come and go. */
    uint16_t on = 0;
    int n = shape->bands < 0 ? 0 : (shape->bands > FOS_MIX_BANDS ? FOS_MIX_BANDS : shape->bands);
    for (int i = 0; i < n; i++) {
        float hz = shape->hz[i], q = shape->q[i], db = clamp_db(shape->db[i]);
        if (!(hz > 0.0f) || hz >= (float)mix->rate * 0.45f || !(q > 0.0f) || db == 0.0f) continue;
        int at = -1;
        for (int b = 0; b < FOS_MIX_BANDS && at < 0; b++) {
            if (!((on >> b) & 1u) && fabsf(fos_mix_band_hz[b] - hz) < 0.5f) at = b;
        }
        for (int b = 0; b < FOS_MIX_BANDS && at < 0; b++) {
            if (!((on >> b) & 1u)) at = b;
        }
        if (at < 0) break;
        bool was = (s->bands_on >> at) & 1u;
        s->band[at] = peaking(hz, q, db, (float)mix->rate);
        if (!was) memset(s->eq_z[at], 0, sizeof(s->eq_z[at]));
        s->eq.band_db[at] = db;
        on |= (uint16_t)(1u << at);
    }
    for (int b = 0; b < FOS_MIX_BANDS; b++) {
        if (!((on >> b) & 1u)) s->eq.band_db[b] = 0.0f;
    }
    s->bands_on = on;
    s->eq_on = on != 0 || s->preamp != 1.0f;
    s->balance = balance_of(shape->left, shape->right);
}

uint32_t fos_input_gain_q16(int db) {
    if (db < -12) db = -12;
    if (db > 24) db = 24;
    return (uint32_t)(gain_of_db((float)db, 20.0f) * 65536.0f + 0.5f);
}
