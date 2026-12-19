/* A Linux frame's sound (docs/audio.md "Linux"): one mixer in the runtime
 * over ALSA. A stream is one sound (a scene's tones, a video's soundtrack,
 * an audio source); an output in use is a thread that mixes the streams
 * routed to it (fos_sound_route), scales them by the frame's volume
 * (fos_volume.h), and writes 10 ms at a time. A player is an ffmpeg whose
 * PCM goes into a stream.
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

/* A stream of PCM (48 kHz, 16-bit, stereo, interleaved) of `kind`, at a
 * `share_q16` of the frame's volume, `paused` or not. */
fos_audio_stream_t *fos_audio_stream_open(fos_sound_kind_t kind, uint32_t share_q16, bool paused);
/* Frames into it, waiting up to `timeout_ms` for room; how many went in. */
size_t fos_audio_stream_write(fos_audio_stream_t *stream, const int16_t *frames, size_t count, int timeout_ms);
void fos_audio_stream_close(fos_audio_stream_t *stream);

/* ffmpeg (`argv`, NULL-ended, its PCM on stdout as s16le 48 kHz stereo)
 * into a new stream of `kind`. NULL when it could not start
 * (fos_audio_last_error says why). */
fos_audio_player_t *fos_audio_player_start(const char *const *argv, fos_sound_kind_t kind, uint32_t share_q16,
                                           bool paused);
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

typedef enum {
    FOS_PLAYER_LOADING = 0, /* nothing heard yet */
    FOS_PLAYER_PLAYING,
    FOS_PLAYER_ENDED,       /* ffmpeg ended and all it made was heard */
    FOS_PLAYER_FAILED,      /* ffmpeg ended with nothing heard and an error */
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

/* Tests: no ALSA, a device that takes 10 ms of sound every 10 ms; the cards
 * and the HDMI connectors as given (`hdmi_connected` "12": both ports with a
 * monitor, "?": no connector to ask). */
void fos_audio_test_mode(const char *cards_text, const char *hdmi_connected);
/* Frames the test device took for a kind's output so far, and the loudest
 * sample in them. */
uint64_t fos_audio_test_frames(void);
int fos_audio_test_peak(void);

#ifdef __cplusplus
}
#endif

#endif
