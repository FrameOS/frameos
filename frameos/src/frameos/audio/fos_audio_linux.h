/* A Linux frame's sound (docs/audio.md "Linux"): one mixer in the runtime
 * over ALSA, the host of the mixer's core (fos_mix.h). A stream is one
 * source of the core (a scene's tones, a video's soundtrack, an audio
 * source), under a key; an output in use is a thread that takes its mix
 * from the core (the streams routed to it, fos_sound_route, each at the
 * frame's volume, its owner's level and its app's share) and writes 10 ms at
 * a time. A player is an ffmpeg whose PCM goes into a stream, or a pipe
 * another process writes (a video's ffmpeg: one read).
 *
 * ALSA is opened with dlopen when a sound first needs it: a frame without
 * libasound lists no output and answers every sound "not heard". Nothing
 * here calls into Nim: what Nim wants to know it asks (the outputs'
 * generation, a player's state), from any thread. */
#ifndef FOS_AUDIO_LINUX_H
#define FOS_AUDIO_LINUX_H

#include <stdbool.h>
#include <stddef.h>
#include <stdint.h>

#include "fos_sound_rules.h"

#ifdef __cplusplus
extern "C" {
#endif

#define FOS_AUDIO_RATE 48000
#define FOS_AUDIO_CHANNELS 2

typedef struct fos_audio_stream fos_audio_stream_t;
typedef struct fos_audio_player fos_audio_player_t;

/* Spawns are serialized with the Nim runtime's (utils/process.nim): its
 * pipes are not close-on-exec, and a child spawned beside one of them keeps
 * the other's pipe open. Set once at start. */
void fos_audio_set_spawn_lock(void (*lock)(void), void (*unlock)(void));

/* The frame's volume and mute, and where each kind of sound goes ("" for
 * automatic): applied to what sounds now. */
void fos_audio_configure(uint8_t volume, bool muted, const char *media_output, const char *feedback_output);

/* Read the outputs again (/proc/asound/cards, the HDMI connectors) and route
 * every stream by them. The list moved: its generation moves. */
void fos_audio_refresh(void);
uint32_t fos_audio_outputs_generation(void);

/* The outputs as last read, the chosen ones that are gone among them (not
 * present); the index each kind of sound goes to (-1 none). Returns the
 * count, at most `max`. */
int fos_audio_outputs(fos_sound_output_t *out, int max, int *media_at, int *feedback_at);

/* Whether something would be heard for a kind of sound now. */
bool fos_audio_can_play(fos_sound_kind_t kind);

/* A tone (fos_sound_rules.h) on the feedback output; a tone while one
 * sounds replaces it. False when nothing would hear it. */
bool fos_audio_tone(const uint16_t *hz, const uint16_t *ms, int count);

/* A stream of PCM (48 kHz, 16-bit, stereo, interleaved) of `kind`, the
 * mixer's source `key` (one a key: what plays under it stops) of
 * `source_kind` (fos_source_kind_t), at a `share_q16` of the frame's volume,
 * `paused` or not. NULL when the mixer has no room (FOS_MIX_SOURCES). */
fos_audio_stream_t *fos_audio_stream_open(fos_sound_kind_t kind, const char *key, int source_kind,
                                          uint32_t share_q16, bool paused);
/* Frames into it, waiting up to `timeout_ms` for room; how many went in. */
size_t fos_audio_stream_write(fos_audio_stream_t *stream, const int16_t *frames, size_t count, int timeout_ms);
void fos_audio_stream_close(fos_audio_stream_t *stream);

/* ffmpeg (`argv`, NULL-ended, its PCM on stdout as s16le 48 kHz stereo;
 * `char *const *` as posix_spawn takes it, so Nim's cstringArray is one
 * without a cast: GCC 14 refuses a `char **` for a `const char *const *`)
 * into a new stream (fos_audio_stream_open). NULL when it could not start
 * (fos_audio_last_error says why). */
fos_audio_player_t *fos_audio_player_start(char *const *argv, const char *key, int source_kind,
                                           fos_sound_kind_t kind, uint32_t share_q16, bool paused);
/* The same from a pipe another process writes, the player's to read and
 * close (`fd`): a video's ffmpeg's sound (one read). Stopped, closed by a
 * newer sound under its key, or not made at all (NULL), it reads the pipe
 * to its end, so the writer never fails on it. `duration` as
 * fos_audio_player_duration says it, when known. */
fos_audio_player_t *fos_audio_player_adopt(int fd, const char *key, int source_kind, fos_sound_kind_t kind,
                                           uint32_t share_q16, bool paused, double duration);
void fos_audio_player_pause(fos_audio_player_t *player, bool paused);
void fos_audio_player_set_share(fos_audio_player_t *player, uint32_t share_q16);
/* The player is heard only until `seconds` from now unless this is said
 * again (a video's takes say it); 0 for no such limit. */
void fos_audio_player_keepalive(fos_audio_player_t *player, double seconds);
/* Seconds of its sound heard: the mixer's take less what the device holds. */
double fos_audio_player_heard(fos_audio_player_t *player);
/* The mixer took from it in the last quarter second: its `heard` moves with
 * the clock (not paused, not waiting for data, its device writing). */
bool fos_audio_player_fresh(fos_audio_player_t *player);
/* Moved to its picture (fos_av_look): `seconds` > 0 held back that long
 * (silence, nothing heard), < 0 skipped forward (dropped as it comes, counted
 * heard). A new shift replaces one not done. */
void fos_audio_player_shift(fos_audio_player_t *player, double seconds);
/* Its pace, 65536 its own (fos_av_t's rate_q16). */
void fos_audio_player_rate(fos_audio_player_t *player, uint32_t rate_q16);
/* Heard now and not being moved: where its `heard` can be compared. */
bool fos_audio_player_settled(fos_audio_player_t *player);
/* Seconds of its sound made and not yet taken by the mixer. */
double fos_audio_player_buffered(fos_audio_player_t *player);
/* Seconds ffmpeg said its input lasts, -1 for a live stream, -2 not said yet. */
double fos_audio_player_duration(fos_audio_player_t *player);
/* What its ffmpeg said of it so far: tags, codec, a radio's song. */
void fos_audio_player_meta(fos_audio_player_t *player, fos_sound_meta_t *out);

typedef enum {
    FOS_PLAYER_LOADING = 0, /* nothing heard yet */
    FOS_PLAYER_PLAYING,
    FOS_PLAYER_ENDED,       /* ffmpeg ended and all it made was heard */
    FOS_PLAYER_FAILED,      /* ffmpeg ended with nothing heard and an error */
    FOS_PLAYER_STOPPED,     /* its stop time came (fos_audio_player_stop_at) */
} fos_player_state_t;
fos_player_state_t fos_audio_player_state(fos_audio_player_t *player);
/* Whether the output its kind goes to is there: false, it plays to no one. */
bool fos_audio_player_routed(fos_audio_player_t *player);
/* The last line ffmpeg wrote on its error output, into `out`. */
void fos_audio_player_error(fos_audio_player_t *player, char *out, size_t cap);
/* Stop it and let it go: ffmpeg is stopped and reaped by the player's own
 * thread, which frees it. Never waits. */
void fos_audio_player_stop(fos_audio_player_t *player);

const char *fos_audio_last_error(void);

/* The mixer (docs/audio.md "The mixer"). The owner's level of the source
 * `key`, 0..100, and its mute: held for the last 64 keys set (the runtime
 * keeps them across restarts and sets them at the start), applied to what
 * plays under it now and when it starts. */
void fos_audio_set_level(const char *key, uint8_t level, bool muted);
typedef struct {
    char key[80];          /* FOS_MIX_KEY_MAX */
    uint8_t level;
    bool muted;
} fos_audio_level_t;
/* The levels held, the one set or heard last first: what the runtime keeps. */
int fos_audio_levels(fos_audio_level_t *out, int max);
/* The source `key` ends, faded over `fade_ms` (the frame page's Stop): its
 * player says FOS_PLAYER_STOPPED. False when nothing plays under it. */
bool fos_audio_stop_source(const char *key, int fade_ms);
/* An app's equalizer (`band_db` 10 bands, NULL flat) and balance. */
void fos_audio_player_eq(fos_audio_player_t *player, float preamp_db, const float *band_db);
void fos_audio_player_balance(fos_audio_player_t *player, float balance);
/* What the frame page says of it, and whether it plays without its scene. */
void fos_audio_player_label(fos_audio_player_t *player, const char *label, bool background);
/* It ends at `epoch_ms` (the wall clock), faded out over the 2 s before,
 * whatever its scene does; 0 never. Ended, its ffmpeg is stopped and its
 * state is FOS_PLAYER_STOPPED. */
void fos_audio_player_stop_at(fos_audio_player_t *player, int64_t epoch_ms);
/* What is heard of it now (fos_mix_analyse): bars, wave and peaks, any NULL. */
void fos_audio_player_analyse(fos_audio_player_t *player, float *bars, int nbars, float *wave, int nwave,
                              float *peak);

typedef struct {
    char key[80];          /* FOS_MIX_KEY_MAX */
    char label[96];
    uint8_t kind;          /* fos_source_kind_t */
    uint8_t level;         /* the owner's */
    bool level_muted;
    float share;           /* the app's */
    bool background;
    bool paused;           /* not heard now: paused, or its picture not drawn */
    bool sounding;         /* the mixer took from it in the last quarter second */
    int64_t stop_at_ms;
    float peak[2];
    char title[96], artist[96], song[128], name[96]; /* its tags, a radio's song and name */
} fos_audio_source_t;
/* The sources playing (a tone, which is no source of its own, left out).
 * The count, at most `max`. */
int fos_audio_sources(fos_audio_source_t *out, int max);

/* Tests: no ALSA, a device that takes 10 ms of sound every 10 ms; the cards
 * and the HDMI connectors as given (`hdmi_connected` "12": both ports with a
 * monitor, "?": no connector to ask). */
/* The inputs (docs/audio.md "Inputs"): every ALSA card that captures, as
 * /proc/asound/cards and /proc/asound/pcm say. The count, at most `max`. */
int fos_audio_inputs(fos_sound_input_t *out, int max);

/* A recording (docs/audio.md "Recording"): `device` (an ALSA name,
 * "plughw:CARD=<id>") into a 16-bit PCM WAV at `path`, or into an encoder's
 * stdin (`encoder_argv`, NULL-ended: ffmpeg reading s16le at `rate` and
 * `channels`, writing the file itself), at most `max_seconds`, `gain_db`
 * added. It is the mixer's source `key` (kind record: heard nowhere, its
 * meter analysed). NULL when it could not start (fos_audio_last_error).
 * A test frame hears a 440 Hz tone. */
typedef struct fos_audio_recorder fos_audio_recorder_t;
typedef enum {
    FOS_RECORD_STARTING = 0,
    FOS_RECORD_RECORDING = 1,
    FOS_RECORD_PAUSED = 2,
    FOS_RECORD_DONE = 3,
    FOS_RECORD_ERROR = 4,
} fos_record_state_t;
fos_audio_recorder_t *fos_audio_record_start(const char *device, const char *key, const char *path,
                                             char *const *encoder_argv, unsigned rate, unsigned channels,
                                             double max_seconds, int gain_db);
void fos_audio_record_pause(fos_audio_recorder_t *recorder, bool paused);
void fos_audio_record_gain(fos_audio_recorder_t *recorder, int gain_db);
int fos_audio_record_state(fos_audio_recorder_t *recorder);
double fos_audio_record_seconds(fos_audio_recorder_t *recorder);
uint64_t fos_audio_record_bytes(fos_audio_recorder_t *recorder);
void fos_audio_record_error(fos_audio_recorder_t *recorder, char *buf, size_t cap);
void fos_audio_record_analyse(fos_audio_recorder_t *recorder, float *bars, int nbars, float *wave, int nwave,
                              float *peak);
/* Ends it and makes the file whole (its header, the encoder's end): done
 * when this returns. Free lets it go. */
void fos_audio_record_finish(fos_audio_recorder_t *recorder);
void fos_audio_record_free(fos_audio_recorder_t *recorder);
/* The microphone's switch and gain (docs/audio.md "Inputs"): off, nothing
 * records (a recording that runs ends, its file whole) and nothing starts. */
void fos_audio_configure_input(bool microphone_off, int gain_db);
/* How many recordings hear now, from their start until their file is made
 * whole: the recording mark is drawn while any does. */
int fos_audio_recording(void);

/* A test frame's /proc/asound/pcm, for its inputs. */
void fos_audio_test_inputs(const char *pcm_text);

void fos_audio_test_mode(const char *cards_text, const char *hdmi_connected);
/* Frames the test device took for a kind's output so far, and the loudest
 * sample in them. */
uint64_t fos_audio_test_frames(void);
int fos_audio_test_peak(void);

#ifdef __cplusplus
}
#endif

#endif
