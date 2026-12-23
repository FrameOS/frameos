#include "fos_piezo.h"

#include <math.h>
#include <stdbool.h>
#include <string.h>

/* The level speech and music are held near; under FLOOR of full scale, and
 * under QUIET of the loudest of the last seconds, the gain grows no more: a
 * room's hiss in a memo's pauses stays below its words. */
#define LEVEL 0.55f
#define FLOOR 0.004f
#define QUIET 0.03f
/* The mean duty at a low volume: narrower pulses may not open the buzzer's
 * transistor at this carrier. */
#define BIAS_MIN 0.5f

/* The audio EQ cookbook's low-pass and high-pass. */
static fos_piezo_biquad_t pass(bool high, float hz, float rate, float q)
{
    float w = 2.0f * 3.14159265f * hz / rate, c = cosf(w), alpha = sinf(w) / (2.0f * q), a0 = 1.0f + alpha;
    float b = (high ? 1.0f + c : 1.0f - c) / a0;
    return (fos_piezo_biquad_t){.b0 = b / 2.0f, .b1 = high ? -b : b, .b2 = b / 2.0f,
                                .a1 = -2.0f * c / a0, .a2 = (1.0f - alpha) / a0};
}

static float run(fos_piezo_biquad_t *f, float x)
{
    float y = f->b0 * x + f->z1;
    f->z1 = f->b1 * x - f->a1 * y + f->z2;
    f->z2 = f->b2 * x - f->a2 * y;
    return y;
}

/* A one-pole's step for a time constant. */
static float pole(float seconds, float rate)
{
    return 1.0f - expf(-1.0f / (seconds * rate));
}

void fos_piezo_rates(uint32_t rate, uint32_t *mix, uint32_t *out)
{
    if (rate < 8000) rate = 8000;
    if (rate > 48000) rate = 48000;
    while (rate < 16000) rate *= 2;
    *mix = rate;
    *out = rate > 24000 ? rate / 2 : rate;
}

void fos_piezo_init(fos_piezo_t *p, uint32_t mix, uint32_t out)
{
    memset(p, 0, sizeof(*p));
    const float rate = (float)out;
    p->step = mix / out;
    /* Fourth-order Butterworths, as two sections each. */
    const float q[2] = {0.5412f, 1.3066f};
    for (int i = 0; i < 2; i++) {
        p->low[i] = pass(false, 0.36f * rate, (float)mix, q[i]);
        p->high[i] = pass(true, 450.0f, rate, q[i]);
    }
    p->attack = pole(0.002f, rate);
    p->release = pole(0.080f, rate);
    p->fade = pole(3.0f, rate);
    p->slide = pole(0.010f, rate);
    p->hold = out + out / 2;
    p->quiet = p->hold;
}

size_t fos_piezo_shape(fos_piezo_t *p, const int16_t *stereo, size_t frames, float level, float volume,
                       uint16_t *duty)
{
    const float half = (float)(1u << (FOS_PIEZO_BITS - 1));
    const float in = level > 0.0f ? 1.0f / (65536.0f * (level > 0.01f ? level : 0.01f)) : 0.0f;
    const bool heard = level > 0.0f && volume > 0.0f;
    size_t n = 0;
    for (size_t i = 0; i + p->step <= frames; i += p->step) {
        float x = 0.0f;
        for (uint32_t k = 0; k < p->step; k++) {
            const int16_t *frame = stereo + 2 * (i + k);
            x = (float)(frame[0] + frame[1]) * in;
            if (p->step > 1) x = run(&p->low[1], run(&p->low[0], x));
        }
        x = run(&p->high[1], run(&p->high[0], x));
        const float size = fabsf(x);
        p->envelope += (size - p->envelope) * (size > p->envelope ? p->attack : p->release);
        if (p->envelope > p->loud) p->loud = p->envelope;
        else p->loud -= p->loud * p->fade;
        float floor = p->loud * QUIET;
        if (floor < FLOOR) floor = FLOOR;
        x *= LEVEL / (p->envelope > floor ? p->envelope : floor);
        x /= 1.0f + 0.35f * fabsf(x); /* peaks over the envelope rounded, not cut */
        if (size > FLOOR / 2 && heard) p->quiet = 0;
        else if (p->quiet < p->hold) p->quiet++;
        float bias = 0.0f;
        if (p->quiet < p->hold) bias = volume > BIAS_MIN ? volume : BIAS_MIN;
        p->bias += (bias - p->bias) * p->slide;
        p->gain += (volume - p->gain) * p->slide;
        float v = (p->bias + x * p->gain) * half;
        if (!(v > 0.0f)) v = 0.0f;
        if (v > 2.0f * half - 1.0f) v = 2.0f * half - 1.0f;
        duty[n++] = (uint16_t)v;
    }
    return n;
}
