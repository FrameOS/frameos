/* A frame whose sound another program plays (docs/audio.md "The browser",
 * "The Android frame"): the browser page of the preview and the playground,
 * and the Android frame's app. The runtime keeps the
 * sources and answers fos_audio_linux.h here (fos_audio_remote.c): the keys,
 * the owner's levels, background, the stop times and their fade, what each
 * one says of itself and what was heard of it, for its bars, wave and peaks.
 * The player plays, and listens for a recording (fos_audio_remote_records:
 * the runtime writes the file). It is handed each source as plain values
 * (fos_audio_remote_plays: where it is, where to start, paused or not, its
 * gain, its equalizer's filters and its balance's sides, all worked out
 * here) and says how each one goes (fos_audio_remote_heard, _said,
 * _samples). Nothing it says is a rule of its own.
 *
 * Off until the player says it is there (fos_audio_remote_start): a runtime
 * nobody plays for (a plane rendering for a board, a virtual frame, the AI's
 * render check) lists no output, starts no player and costs nothing.
 *
 * No I/O but a recording's file, no allocation but a player's or a
 * recording's own. Tests:
 * frameos/src/frameos/tests/test_sound_remote.nim. */
#ifndef FOS_AUDIO_REMOTE_H
#define FOS_AUDIO_REMOTE_H

#include <stdbool.h>
#include <stddef.h>
#include <stdint.h>

#include "fos_audio_linux.h"
#include "fos_mix.h"
#include "fos_sound_rules.h"

#ifdef __cplusplus
extern "C" {
#endif

/* The player is there and mixes at `rate` frames a second (its own: the
 * page's AudioContext's, Android's output's), its output named `name` of
 * `kind` (fos_output_kind_t): FOS_OUT_BROWSER, "This browser";
 * FOS_OUT_ANDROID, the route Android plays to ("Speaker", "Bluetooth: ...").
 * Said again, the rate and name are its new ones. */
void fos_audio_remote_start(uint32_t rate, int kind, const char *name);
/* It is gone: every player ends (FOS_PLAYER_FAILED, "the player went"). */
void fos_audio_remote_stop(void);
bool fos_audio_remote_on(void);

#define FOS_REMOTE_SRC_MAX 2048
#define FOS_REMOTE_HOST_MAX 256

/* A player of `src` (a URL, or a path in the runtime's own files) from
 * `start` seconds, `loop`ed or not (a file plays again from its start), the
 * mixer's source `key` of `source_kind` at `share_q16` of the frame's volume,
 * `paused` or not. `host` ("" or NULL none) is the name to say (HTTP's Host,
 * TLS's) where `src` names the address the runtime's network guard checked
 * and pinned (spawn_guard.nim): the player connects there and nowhere else.
 * NULL when the player is not there, `src` is longer than
 * FOS_REMOTE_SRC_MAX - 1 or the mixer has no room (fos_audio_last_error says
 * why). Every start is a player of its own with an id of its own: a seek is
 * a new player of the same key and src. */
fos_audio_player_t *fos_audio_remote_play(const char *src, const char *host, double start, bool loop,
                                          const char *key, int source_kind, uint32_t share_q16, bool paused);

/* What the player is told of each source: everything it needs to sound as
 * fos_mix_take would. `shape.gain` leaves the frame's volume out: the
 * player's own volume is the frame's (a page's level, Android's media
 * volume), never applied twice. */
typedef struct {
    uint32_t id;              /* the player's, never used again */
    char key[FOS_MIX_KEY_MAX];
    char src[FOS_REMOTE_SRC_MAX];
    char host[FOS_REMOTE_HOST_MAX]; /* "" none: see fos_audio_remote_play */
    double start;
    bool loop;
    bool paused;              /* paused, its scene away (background: false), or stopped */
    bool analyse;             /* its bars, wave or peaks were asked lately: send what is heard */
    fos_mix_shape_t shape;
} fos_remote_play_t;
/* The players now, the stop times moved on to `now_ms` (the wall clock's
 * epoch ms) first: their count, at most `max`. */
int fos_audio_remote_plays(fos_remote_play_t *out, int max, int64_t now_ms);
/* What changed since the last fos_audio_remote_plays, counted: a player
 * asks again only when this moved, or a fade runs. */
uint32_t fos_audio_remote_generation(void);
/* A stop time is near (its fade runs): ask again soon. */
bool fos_audio_remote_fading(int64_t now_ms);

/* The frame's volume and mute as the runtime last set them
 * (fos_audio_configure): a player whose own volume is the frame's (Android's
 * media volume) is told it. Never applied to a source here. The count of
 * changes, which moves when either does. */
uint32_t fos_audio_remote_volume(uint8_t *volume, bool *muted);

/* What the player says of one (by id; an id it no longer has is ignored):
 * its state (fos_player_state_t: LOADING, PLAYING, ENDED, FAILED), seconds
 * into its src heard now, its length (-1 live, -2 not known yet), why it
 * failed ("" none) and what a person may want to know ("" none: that it
 * waits for a click, plays with no equalizer). */
void fos_audio_remote_heard(uint32_t id, int state, double time, double duration, const char *error,
                            const char *note);
/* What it says of itself (its tags, a radio's name and song). */
void fos_audio_remote_said(uint32_t id, const fos_sound_meta_t *meta);
/* What was heard of it (stereo s16 interleaved, after its equalizer and
 * balance, before any volume, at the player's rate): its meters' history. */
void fos_audio_remote_samples(uint32_t id, const int16_t *frames, uint32_t count);
/* Nothing is heard until a person clicks (a browser's autoplay rule): no
 * player is routed meanwhile. */
void fos_audio_remote_waiting(bool waiting);

/* The player's microphone (docs/audio.md "The browser"): one input,
 * "browser", of kind FOS_IN_BROWSER, while `present` (the page may ask for
 * one), named `name` ("" for "Microphone"). Without it fos_audio_record_start
 * answers "No microphone here". True when it came, went or was renamed: what
 * a scene reads of the frame's inputs moved. */
bool fos_audio_remote_microphone(bool present, const char *name);

/* A recording the player hears for: the runtime writes its file (a 16-bit
 * PCM WAV) from what the player hands over; the player only listens, at the
 * recording's rate and channels (it resamples). */
typedef struct {
    uint32_t id;              /* never used again */
    uint32_t rate;
    uint32_t channels;        /* 1 or 2 */
    bool paused;              /* nothing is kept meanwhile: the player may stop listening */
} fos_remote_record_t;
/* The recordings now: their count, at most `max`. They move
 * fos_audio_remote_generation when one starts, pauses or ends. */
int fos_audio_remote_records(fos_remote_record_t *out, int max);
/* The player opened its microphone for one (`opened`), or could not
 * (`error`, "" none: the recording ends with it). */
void fos_audio_remote_record_heard(uint32_t id, bool opened, const char *error);
/* What it heard for one: `count` frames of s16, interleaved at its channels
 * and rate. Kept while it records, not paused; its longest ends it. */
void fos_audio_remote_record_samples(uint32_t id, const int16_t *frames, uint32_t count);

/* The note the player gave a player of the runtime's ("" none). */
void fos_audio_player_note(fos_audio_player_t *player, char *out, size_t cap);

#ifdef __cplusplus
}
#endif

#endif
