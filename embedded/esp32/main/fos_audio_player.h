/*
 * The ESP32's sound player (docs/audio.md "ESP32"): frameos.audio on a board
 * with a codec's speaker, or a buzzer that plays sounds (fos_buzzer_plays). A sound is a source of the frame's mixer
 * (frameos/src/frameos/audio/fos_mix.c, the core every host compiles), kept
 * under `<scene id>/<key>` and playing in the background by default, read
 * from the assets (the SD card, the flash) or an http(s) URL (a radio's ICY
 * title read, a .pls or .m3u followed), MP3 decoded by minimp3 and WAV (PCM
 * or IMA ADPCM) read as it is, and played through the codec's stream
 * (fos_codec_stream_begin) with the buzzer's notes in the same mix.
 *
 * The tasks:
 *  - a reader a sound, which reads its bytes into a ring of its own (64 KB
 *    of PSRAM, 4 s of a 128 kbps radio), on an internal stack (the flash is
 *    read with the cache off, and mbedTLS wants one);
 *  - the player, one for every sound, at priority 10 on a stack in PSRAM (an
 *    MP3 frame's scratch is 16 KB of it, the mixer's 4 KB): it fills the
 *    codec's DMA buffers from the mix as they are played (the codec's
 *    interrupt wakes it every 11.6 ms at 44.1 kHz) and decodes ahead into
 *    each source's PCM ring (16384 frames, 0.37 s at 44.1 kHz).
 * On a buzzer the mix goes through fos_piezo.c into fos_buzzer_pcm.c's
 * buffers instead, looked at every 20 ms.
 * What a scene asks of what is heard (bars, wave) is worked out on the
 * scene's own task, the render task, when it asks.
 *
 * Every function here may be called from any task but the player's; one
 * lock keeps the table and the mixer.
 */
#pragma once

#include <stdbool.h>
#include <stddef.h>
#include <stdint.h>

#include "fos_mix.h"

#define FOS_PLAYER_SOUNDS 2 /* sounds of scenes at once: a third stops the background one started first */
#define FOS_PLAYER_KEY_MAX 64

typedef enum {
    FOS_PLAY_NONE = 0,
    FOS_PLAY_LOADING,
    FOS_PLAY_PLAYING,
    FOS_PLAY_PAUSED,
    FOS_PLAY_ENDED,
    FOS_PLAY_STOPPED,
    FOS_PLAY_ERROR,
} fos_play_state_t;

/* What a scene's frameos.audio says. */
typedef struct {
    double start;        /* seconds; <= 0 from its start */
    const char *scene;   /* the scene's id */
    const char *key;     /* the app's key */
    const char *src;     /* an http(s) URL, or a path in `storage` */
    const char *storage; /* "assets" (NULL too) or "internal" */
    bool loop, paused, background, muted;
    float volume;        /* the app's share, 0..1 */
    float balance;       /* -1..1 */
    bool eq_on;
    fos_eq_t eq;
    float reserved;      /* the same size on every target */
    int64_t stop_at;     /* stopAt: ms since 1970, 0 none, -1 left out (as it was) */
} fos_play_args_t;

/* Pinned for sound_embedded.nim, which declares the same fields. */
#define FOS_PLAY_ARGS_BYTES (4 * sizeof(void *) + 80)
_Static_assert(sizeof(fos_play_args_t) == FOS_PLAY_ARGS_BYTES, "sound_embedded.nim reads this layout");

/* What frameos.audio returns of it: plain values, laid out for the Nim side
 * (sound_embedded.nim declares the same; the size pins it). */
typedef struct {
    int32_t id;          /* 0: none */
    int32_t state;       /* fos_play_state_t */
    int32_t level;       /* the owner's, 0..100 */
    int32_t level_muted;
    int32_t audible;     /* the speaker takes it now */
    int32_t background;
    int32_t live;
    int32_t bitrate;     /* kbit/s, 0 unknown */
    int32_t rate;        /* Hz, 0 unknown */
    int32_t channels;
    double time;         /* seconds heard */
    double duration;     /* seconds, < 0 unknown */
    int64_t stop_at;     /* when it stops by itself, ms since 1970; 0 never */
    char codec[8];
    char error[96];
    char title[128];
    char artist[128];
    char album[128];
    char stream[256];    /* the radio's song now (ICY StreamTitle) */
    char name[96];       /* the radio's name (icy-name) */
} fos_play_view_t;

#define FOS_PLAY_VIEW_BYTES 904
_Static_assert(sizeof(fos_play_view_t) == FOS_PLAY_VIEW_BYTES, "sound_embedded.nim reads this layout");

/* A source as app.frame.sound.sources and the frame page list it. */
typedef struct {
    char source[FOS_MIX_KEY_MAX]; /* "<scene id>/<key>", "feedback" */
    char scene[FOS_PLAYER_KEY_MAX];
    char key[FOS_PLAYER_KEY_MAX];
    int32_t kind;        /* fos_source_kind_t */
    int32_t state;       /* fos_play_state_t */
    int32_t background;
    int32_t level;
    int32_t level_muted;
    int32_t reserved;
    int64_t stop_at;     /* ms since 1970, 0 never */
    char label[64];      /* what the frame page names it by: a file's name, a radio's origin */
    char title[128];
    char artist[128];
    char stream[256];
    char name[96];
} fos_play_source_t;

#define FOS_PLAY_SOURCE_BYTES 912
_Static_assert(sizeof(fos_play_source_t) == FOS_PLAY_SOURCE_BYTES, "sound_embedded.nim reads this layout");

/* Something to play on: the codec's speaker, or a buzzer that plays sounds
 * (fos_buzzer_plays). */
bool fos_player_available(void);

/* frameos.audio(key, options): the sound playing under `<scene>/<key>`,
 * started the first time and again when its src or storage changes, its
 * options applied every call. Its view into `out`; its id (0 none). */
int32_t fos_player_play(const fos_play_args_t *args, fos_play_view_t *out);
/* frameos.audio(key) with the key alone: what plays under it, or id 0 and
 * state "stopped". */
int32_t fos_player_find(const char *scene, const char *key, fos_play_view_t *out);
/* seekVideo on its ref: from `at` seconds (a stopped or ended one starts
 * again); releaseVideo: stopped and gone. False for an id nobody has. */
bool fos_player_seek(int32_t id, double at);
bool fos_player_release(int32_t id);
/* bars, wave and peak of what is heard of it now (fos_mix_analyse), on the
 * caller's task: 4 KB of its stack. False for an id nobody has. */
bool fos_player_analyse(int32_t id, float *bars, int nbars, float *wave, int nwave, float *peak);

/* The frame page: the owner's level and mute of a source (kept in NVS by its
 * key when `save`: not while a finger drags its bar), and Stop (where it was
 * kept, the same src staying stopped until a seek or another src). */
bool fos_player_set_level(const char *source, int level, bool muted, bool save);
bool fos_player_stop(const char *source);
/* The frame's scenes changed: the sounds of a scene `held` says is gone
 * stop (a sound of no scene, the console's, plays on). */
void fos_player_keep_only(bool (*held)(const char *scene));

/* The sources now, into `out` (at most `max`): their number. */
int fos_player_sources(fos_play_source_t *out, int max);

/* Something plays (not paused) or records: the frame stays awake. */
bool fos_player_keeps_awake(void);

/* The console's `audio`: what plays and how it goes. */
void fos_player_print_stats(void);

/* For the recorder (fos_record.c): a source of kind FOS_SOURCE_RECORD in the
 * mixer for its meter, its mono frames as they are heard, what is heard of
 * it, and it gone. -1 when there is no room. */
int fos_player_monitor_open(const char *source);
void fos_player_monitor(int slot, const int16_t *mono, uint32_t count);
void fos_player_monitor_analyse(int slot, float *bars, int nbars, float *wave, int nwave, float *peak);
void fos_player_monitor_close(int slot);
