/*
 * A scene's recording on an ESP32 (docs/audio.md "Recording"):
 * frameos.record's file, heard through the frame's microphone (fos_mic.c: a
 * PDM microphone, or the codec's ADC) at 16 kHz mono, the input's gain
 * applied (`input_gain`), coded as IMA ADPCM (the shared fos_wav.c: a
 * quarter of PCM's bytes, 8 KB a second) and written into the assets as a
 * WAV every host plays, its header written again when it ends so the file
 * is whole. What it hears is a source of kind `record` in the mixer, for a
 * meter (fos_player_monitor).
 *
 * One microphone, one listener: while the voice chat listens a recording
 * waits (state starting), and while a scene records the voice key is
 * declined (fos_voice_available asks fos_mic_active). With the microphone
 * off nothing records, and a recording that runs ends, its file whole.
 *
 * The writes: 4 KB at a time (half a second), from the recorder's own task
 * on an internal stack; on a board whose assets are the flash, each is a
 * flash write that stalls both cores for a few milliseconds, which the
 * microphone's DMA ring (190 ms) and the speaker's (93 ms) ride over.
 */
#pragma once

#include <stdbool.h>
#include <stdint.h>

#include "fos_audio_player.h"

typedef enum {
    FOS_REC_NONE = 0,
    FOS_REC_STARTING,
    FOS_REC_RECORDING,
    FOS_REC_PAUSED,
    FOS_REC_DONE,
    FOS_REC_ERROR,
} fos_rec_state_t;

typedef struct {
    const char *scene;
    const char *key;
    const char *to;      /* a path in the assets; NULL or "" recordings/<key> <date> <time>.wav */
    const char *storage; /* "assets" or "internal" */
    uint32_t max_seconds;
    bool paused;
} fos_record_args_t;

/* Pinned for sound_embedded.nim, which declares the same fields. */
#define FOS_RECORD_ARGS_BYTES (4 * sizeof(void *) + 8)
_Static_assert(sizeof(fos_record_args_t) == FOS_RECORD_ARGS_BYTES, "sound_embedded.nim reads this layout");

/* What frameos.record returns: plain values for the Nim side
 * (sound_embedded.nim declares the same; the size pins it). */
typedef struct {
    int32_t id;
    int32_t state;   /* fos_rec_state_t */
    uint32_t bytes;  /* of the file so far */
    uint32_t rate;
    double time;     /* seconds heard */
    char to[192];
    char storage[16];
    char input[8];   /* "pdm", "codec" */
    char error[96];
} fos_record_view_t;

#define FOS_RECORD_VIEW_BYTES 336
_Static_assert(sizeof(fos_record_view_t) == FOS_RECORD_VIEW_BYTES, "sound_embedded.nim reads this layout");

/* A microphone to record with, and it not switched off. */
bool fos_record_available(void);
/* frameos.record(key, options): started at the first call, its options
 * (paused) applied at every one. Its id, 0 when it could not start. */
int32_t fos_record(const fos_record_args_t *args, fos_record_view_t *out);
/* frameos.record(key) alone, and frameos.stopRecord(key): the recording of
 * that key (stopped first, its file whole when this returns). */
int32_t fos_record_find(const char *scene, const char *key, bool stop, fos_record_view_t *out);
/* What it hears now, for a meter. */
void fos_record_analyse(int32_t id, float *bars, int nbars, float *wave, int nwave, float *peak);
/* A recording runs (or waits for the microphone). */
bool fos_record_active(void);
/* The microphone is open for a scene's recording now: what the recording
 * mark is drawn for (fos_client.c, docs/audio.md "Privacy"). */
bool fos_record_hearing(void);
/* The microphone switched off: a recording that runs ends. */
void fos_record_microphone_off(void);
/* The recording as a source of the mixer's list (kind FOS_SOURCE_RECORD,
 * app.frame.sound.sources and the frame page's): 1 while one runs, else 0. */
int fos_record_sources(fos_play_source_t *out, int max);
