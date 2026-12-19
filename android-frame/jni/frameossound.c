// The frame's sound in the app (docs/audio.md "The Android frame"): the
// runtime's own mixer core, fos_mix.c, compiled into the app, so a sound here
// is resampled, equalized, balanced, faded and measured as on a Pi. The
// runtime keeps the sources and says each one's shape (fos_mix_shape_of
// there, fos_mix_shape here); Android's media volume is the frame's volume,
// so this core mixes at the frame's 100 and never applies it again.
//
// One mixer, one lock. A sound is a slot of the core with a ring its decoder
// writes into and a history its meters read; a handle names a slot and the
// time it was opened, so a decoder that outlived its slot writes nowhere.
#include <jni.h>
#include <pthread.h>
#include <stdlib.h>
#include <string.h>

#include "fos_mix.h"

#define RING_SECONDS_DIV 2   /* half a second of its own frames */
#define HISTORY_FRAMES 4096  /* as the runtime keeps: a spectrum's 512, a peak's 1024 */

static pthread_mutex_t g_lock = PTHREAD_MUTEX_INITIALIZER;
static fos_mix_t g_mix;
static int g_ready;

typedef struct {
    int16_t *ring;
    int16_t *history;
    uint32_t generation;
    uint64_t sent;           /* history frames already handed over */
} slot_t;
static slot_t g_slots[FOS_MIX_SOURCES];

static int slot_of(jint handle) {
    int slot = handle & 0xFF;
    if (handle < 0 || slot >= FOS_MIX_SOURCES || !g_ready) return -1;
    if ((uint32_t)handle >> 8 != (g_slots[slot].generation & 0x7FFFFF)) return -1;
    if (!g_mix.source[slot].used) return -1;
    return slot;
}

static void release(int slot) {
    fos_mix_close(&g_mix, slot);
    free(g_slots[slot].ring);
    free(g_slots[slot].history);
    g_slots[slot].ring = NULL;
    g_slots[slot].history = NULL;
    g_slots[slot].generation++;
}

#define FN(name) Java_net_frameos_frame_Sound_##name

JNIEXPORT void JNICALL FN(mixInit)(JNIEnv *env, jclass clazz, jint rate) {
    (void)env;
    (void)clazz;
    pthread_mutex_lock(&g_lock);
    if (g_ready) {
        for (int i = 0; i < FOS_MIX_SOURCES; i++)
            if (g_mix.source[i].used) release(i);
    }
    fos_mix_init(&g_mix, (uint32_t)rate);
    fos_mix_frame(&g_mix, 100, false);
    g_ready = 1;
    pthread_mutex_unlock(&g_lock);
}

/** A sound called `key` at its own `rate`: its handle, -1 when every slot plays. */
JNIEXPORT jint JNICALL FN(mixOpen)(JNIEnv *env, jclass clazz, jstring key, jint rate) {
    (void)clazz;
    const char *name = (*env)->GetStringUTFChars(env, key, NULL);
    if (name == NULL) return -1;
    jint handle = -1;
    pthread_mutex_lock(&g_lock);
    if (g_ready && rate > 0) {
        int old = fos_mix_find(&g_mix, name);
        if (old >= 0) release(old);
        uint32_t ring_frames = (uint32_t)rate / RING_SECONDS_DIV;
        int16_t *ring = malloc((size_t)ring_frames * 4);
        int16_t *history = calloc(HISTORY_FRAMES, 4);
        int slot = ring && history ? fos_mix_open(&g_mix, name, FOS_SOURCE_AUDIO, (uint32_t)rate, ring, ring_frames,
                                                  history, HISTORY_FRAMES)
                                   : -1;
        if (slot >= 0) {
            fos_mix_route(&g_mix, slot, 0);
            g_slots[slot].ring = ring;
            g_slots[slot].history = history;
            g_slots[slot].sent = 0;
            handle = (jint)(((g_slots[slot].generation & 0x7FFFFF) << 8) | (uint32_t)slot);
        } else {
            free(ring);
            free(history);
        }
    }
    pthread_mutex_unlock(&g_lock);
    (*env)->ReleaseStringUTFChars(env, key, name);
    return handle;
}

JNIEXPORT void JNICALL FN(mixClose)(JNIEnv *env, jclass clazz, jint handle) {
    (void)env;
    (void)clazz;
    pthread_mutex_lock(&g_lock);
    int slot = slot_of(handle);
    if (slot >= 0) release(slot);
    pthread_mutex_unlock(&g_lock);
}

/** Its stereo frames from `offset` (in frames): how many went in, -1 once its slot is gone. */
JNIEXPORT jint JNICALL FN(mixWrite)(JNIEnv *env, jclass clazz, jint handle, jshortArray pcm, jint offset,
                                    jint frames) {
    (void)clazz;
    if (frames <= 0) return 0;
    jint done = -1;
    jshort *data = (*env)->GetPrimitiveArrayCritical(env, pcm, NULL);
    if (data == NULL) return -1;
    pthread_mutex_lock(&g_lock);
    int slot = slot_of(handle);
    if (slot >= 0) done = (jint)fos_mix_write(&g_mix, slot, (const int16_t *)data + (size_t)offset * 2,
                                              (uint32_t)frames);
    pthread_mutex_unlock(&g_lock);
    (*env)->ReleasePrimitiveArrayCritical(env, pcm, data, JNI_ABORT);
    return done;
}

/** 1 end of its frames, 2 what it holds dropped. */
JNIEXPORT void JNICALL FN(mixMark)(JNIEnv *env, jclass clazz, jint handle, jint mark) {
    (void)env;
    (void)clazz;
    pthread_mutex_lock(&g_lock);
    int slot = slot_of(handle);
    if (slot >= 0 && mark == 1) fos_mix_end(&g_mix, slot);
    if (slot >= 0 && mark == 2) fos_mix_flush(&g_mix, slot);
    pthread_mutex_unlock(&g_lock);
}

/** Its shape as the runtime said it (fos_mix_shape_t), and its pause. */
JNIEXPORT void JNICALL FN(mixShape)(JNIEnv *env, jclass clazz, jint handle, jfloat gain, jfloat preamp,
                                    jfloatArray hz, jfloatArray q, jfloatArray db, jint bands, jfloat left,
                                    jfloat right, jboolean paused) {
    (void)clazz;
    fos_mix_shape_t shape;
    memset(&shape, 0, sizeof(shape));
    shape.gain = gain;
    shape.preamp = preamp;
    shape.left = left;
    shape.right = right;
    if (bands < 0) bands = 0;
    if (bands > FOS_MIX_BANDS) bands = FOS_MIX_BANDS;
    if (hz && q && db && (*env)->GetArrayLength(env, hz) >= bands && (*env)->GetArrayLength(env, q) >= bands &&
        (*env)->GetArrayLength(env, db) >= bands) {
        (*env)->GetFloatArrayRegion(env, hz, 0, bands, shape.hz);
        (*env)->GetFloatArrayRegion(env, q, 0, bands, shape.q);
        (*env)->GetFloatArrayRegion(env, db, 0, bands, shape.db);
        shape.bands = bands;
    }
    pthread_mutex_lock(&g_lock);
    int slot = slot_of(handle);
    if (slot >= 0) {
        fos_mix_shape(&g_mix, slot, &shape);
        fos_mix_pause(&g_mix, slot, paused == JNI_TRUE);
    }
    pthread_mutex_unlock(&g_lock);
}

/**
 * The frame's volume applied here, 0 to 100 (`muted` 0): only where
 * Android's media volume is fixed and cannot be it. 100 elsewhere.
 */
JNIEXPORT void JNICALL FN(mixFrame)(JNIEnv *env, jclass clazz, jint volume, jboolean muted) {
    (void)env;
    (void)clazz;
    pthread_mutex_lock(&g_lock);
    if (g_ready) fos_mix_frame(&g_mix, (uint8_t)(volume < 0 ? 0 : volume > 100 ? 100 : volume), muted == JNI_TRUE);
    pthread_mutex_unlock(&g_lock);
}

/** The output's next `frames` stereo frames: how many sounds sounded in them. */
JNIEXPORT jint JNICALL FN(mixTake)(JNIEnv *env, jclass clazz, jshortArray out, jint frames) {
    (void)clazz;
    jshort *data = (*env)->GetPrimitiveArrayCritical(env, out, NULL);
    if (data == NULL) return 0;
    pthread_mutex_lock(&g_lock);
    int sounded = g_ready ? fos_mix_take(&g_mix, 0, (int16_t *)data, (uint32_t)frames) : 0;
    if (!g_ready) memset(data, 0, (size_t)frames * 4);
    pthread_mutex_unlock(&g_lock);
    (*env)->ReleasePrimitiveArrayCritical(env, out, data, 0);
    return sounded;
}

/** Its own frames taken by the output (-1 gone), and 1 when it ended and all was taken. */
JNIEXPORT jlong JNICALL FN(mixTaken)(JNIEnv *env, jclass clazz, jint handle) {
    (void)env;
    (void)clazz;
    pthread_mutex_lock(&g_lock);
    int slot = slot_of(handle);
    jlong taken = slot >= 0 ? (jlong)fos_mix_taken(&g_mix, slot) : -1;
    pthread_mutex_unlock(&g_lock);
    return taken;
}

JNIEXPORT jboolean JNICALL FN(mixDrained)(JNIEnv *env, jclass clazz, jint handle) {
    (void)env;
    (void)clazz;
    pthread_mutex_lock(&g_lock);
    int slot = slot_of(handle);
    jboolean drained = slot < 0 || fos_mix_drained(&g_mix, slot) ? JNI_TRUE : JNI_FALSE;
    pthread_mutex_unlock(&g_lock);
    return drained;
}

/**
 * What was heard of it since the last call, up to `delay` output frames ago
 * (what Android still holds), into `out` (stereo): how many frames. The
 * runtime's meters read it (fos_audio_remote_samples).
 */
JNIEXPORT jint JNICALL FN(mixHeard)(JNIEnv *env, jclass clazz, jint handle, jint delay, jshortArray out) {
    (void)clazz;
    jint cap = (*env)->GetArrayLength(env, out) / 2;
    jint n = 0;
    jshort *data = (*env)->GetPrimitiveArrayCritical(env, out, NULL);
    if (data == NULL) return 0;
    pthread_mutex_lock(&g_lock);
    int slot = slot_of(handle);
    if (slot >= 0) {
        const fos_mix_source_t *s = &g_mix.source[slot];
        slot_t *k = &g_slots[slot];
        uint64_t upto = s->history_total > (uint64_t)(delay > 0 ? delay : 0) ? s->history_total - (uint64_t)delay : 0;
        uint64_t from = k->sent;
        /* Older than the history keeps is gone. */
        if (s->history_total > from + s->history_frames) from = s->history_total - s->history_frames;
        if (upto > from + (uint64_t)cap) from = upto - (uint64_t)cap;
        if (upto > from) {
            n = (jint)(upto - from);
            /* history_at is where the frame after the newest goes. */
            uint64_t back = s->history_total - from;
            uint32_t at = (uint32_t)((s->history_at + s->history_frames - (uint32_t)(back % s->history_frames)) %
                                     s->history_frames);
            for (jint i = 0; i < n; i++) {
                data[i * 2] = s->history[(size_t)at * 2];
                data[i * 2 + 1] = s->history[(size_t)at * 2 + 1];
                at = (at + 1) % s->history_frames;
            }
        }
        if (upto > k->sent) k->sent = upto;
    }
    pthread_mutex_unlock(&g_lock);
    (*env)->ReleasePrimitiveArrayCritical(env, out, data, 0);
    return n;
}
