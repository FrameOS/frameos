/* The frame's mixer (docs/audio.md "The mixer"): every sound that plays is
 * a source, and this is the one core that mixes them, for every host. A
 * source has its own volume and mute (the owner's, kept by its key), the
 * app's share, a balance, a 10-band equalizer with a preamp, and what was
 * heard of it for a meter, a spectrum and a wave.
 *
 * Portable C99: no allocation, no threads, no I/O, no ALSA, no FreeRTOS, no
 * libm in what runs per sample (the equalizer's coefficients use it when a
 * setting changes). The host owns every byte (one fos_mix_t, each source's
 * ring and history), takes its own lock around every call, writes each
 * source's PCM in (ffmpeg on a Pi, a decoder on an ESP32, the tone synth)
 * and takes each output's mix out (an ALSA period, an I2S DMA buffer). The
 * Linux host is audio/fos_audio_linux.c; the ESP32's compiles this file
 * too. Tests: frameos/src/frameos/tests/test_sound.nim. */
#ifndef FOS_MIX_H
#define FOS_MIX_H

#include <stdbool.h>
#include <stddef.h>
#include <stdint.h>

#ifdef __cplusplus
extern "C" {
#endif

#define FOS_MIX_SOURCES 12      /* playing at once, the feedback and recordings included */
#define FOS_MIX_KEY_MAX 80      /* "<scene id>/<key>", "feedback" */
#define FOS_MIX_BANDS 10        /* Winamp's: 60 170 310 600 1k 3k 6k 12k 14k 16k Hz */
#define FOS_MIX_EQ_DB 12.0f     /* a band and the preamp: -12 to +12 dB */
#define FOS_MIX_BARS_MAX 75     /* a spectrum's bars at most */
#define FOS_MIX_WAVE_MAX 576    /* a wave's samples at most */
#define FOS_MIX_FFT 512         /* the spectrum's window, in frames */
#define FOS_MIX_NOWHERE 0xFFu   /* an output index: heard nowhere */
#define FOS_MIX_FEEDBACK_KEY "feedback"

/* The bands' centres, in Hz. */
extern const float fos_mix_band_hz[FOS_MIX_BANDS];

/* What a source is (the contract's words: fos_source_kind_name). */
typedef enum {
    FOS_SOURCE_FEEDBACK = 0, /* the frame's signals: taps, keys, cues, a scene's tones */
    FOS_SOURCE_AUDIO = 1,    /* frameos.audio */
    FOS_SOURCE_VIDEO = 2,    /* a video's soundtrack */
    FOS_SOURCE_RECORD = 3,   /* frameos.record: heard nowhere, analysed for its meter */
} fos_source_kind_t;

const char *fos_source_kind_name(int kind);

/* An equalizer: each band and the preamp in dB, -12 to +12. All 0 is flat,
 * and a flat one costs nothing. */
typedef struct {
    float preamp_db;
    float band_db[FOS_MIX_BANDS];
} fos_eq_t;

typedef struct {
    float b0, b1, b2, a1, a2;
} fos_biquad_t;

typedef struct {
    /* What it is. */
    bool used;
    char key[FOS_MIX_KEY_MAX];
    uint8_t kind;           /* fos_source_kind_t */
    uint8_t output;         /* the host's index of the output its sound goes to, FOS_MIX_NOWHERE none */
    uint32_t rate;          /* its PCM's frames a second */
    /* Its PCM, stereo s16 interleaved, in the host's ring. */
    int16_t *ring;
    uint32_t ring_frames, rd, count;
    bool ended;             /* no more will come: done once the ring is empty */
    /* Where it is. */
    uint64_t taken;         /* frames of its own PCM taken so far (skipped ones included) */
    uint32_t pos_q16;       /* the resampler's place between two frames */
    uint32_t trim_q16;      /* its pace: 65536 its own (fos_av_t's rate_q16) */
    uint32_t hold;          /* output frames of silence before it plays on */
    uint32_t skip;          /* frames of its own to drop as they come */
    bool paused;
    /* How loud. */
    uint8_t level;          /* the owner's, 0..100, by its key (fos_volume_gain_q16) */
    bool level_muted;
    float share;            /* the app's, 0..1 */
    bool muted;             /* the app's */
    float balance;          /* -1 left alone .. 0 both .. 1 right alone */
    float fade;             /* the host's, 0..1: a source that ends at a time fades out (1 none) */
    bool eq_on;
    fos_eq_t eq;
    uint16_t bands_on;      /* a bit a band that is not 0 dB */
    fos_biquad_t band[FOS_MIX_BANDS];
    float preamp;
    float eq_z[FOS_MIX_BANDS][2][2]; /* each band's state, a channel's two */
    float gain_now;         /* the gain it was last mixed at: a change ramps over 256 frames */
    /* What was heard of it: stereo s16 after its equalizer and balance and
     * before any volume, the host's buffer, a ring that `taken` indexes. */
    int16_t *history;
    uint32_t history_frames;
    uint32_t history_at;
    uint64_t history_total;
} fos_mix_source_t;

typedef struct {
    uint32_t rate;          /* the outputs' frames a second */
    uint8_t volume;         /* the frame's, 0..100 */
    bool muted;             /* the frame's */
    fos_mix_source_t source[FOS_MIX_SOURCES];
} fos_mix_t;

void fos_mix_init(fos_mix_t *mix, uint32_t rate);
/* The frame's volume and mute, applied last to every source. */
void fos_mix_frame(fos_mix_t *mix, uint8_t volume, bool muted);

/* A source called `key` of `kind`, its PCM at `rate` (resampled to the
 * mix's), into the host's `ring` of `ring_frames` stereo frames, and what is
 * heard of it into `history` (NULL: no meter, spectrum or wave). Its slot, or
 * -1 when all are in use. A key in use is closed first: one source a key. It
 * starts at the owner's level 100, unmuted: the host sets what it keeps. */
int fos_mix_open(fos_mix_t *mix, const char *key, fos_source_kind_t kind, uint32_t rate, int16_t *ring,
                 uint32_t ring_frames, int16_t *history, uint32_t history_frames);
void fos_mix_close(fos_mix_t *mix, int slot);
/* The slot playing `key`, -1 none. */
int fos_mix_find(const fos_mix_t *mix, const char *key);

/* Room for frames in its ring, frames into it (how many went in), the end of
 * them, and what it holds dropped (a seek). */
uint32_t fos_mix_room(const fos_mix_t *mix, int slot);
uint32_t fos_mix_write(fos_mix_t *mix, int slot, const int16_t *frames, uint32_t count);
void fos_mix_end(fos_mix_t *mix, int slot);
void fos_mix_flush(fos_mix_t *mix, int slot);

/* Its settings, each at once. */
void fos_mix_route(fos_mix_t *mix, int slot, uint8_t output);
void fos_mix_level(fos_mix_t *mix, int slot, uint8_t level, bool muted);
void fos_mix_share(fos_mix_t *mix, int slot, float share, bool muted);
void fos_mix_pause(fos_mix_t *mix, int slot, bool paused);
void fos_mix_balance(fos_mix_t *mix, int slot, float balance);
/* A fade the host moves with its clock (a source stopping at a time): 1 as it
 * is, 0 silent. Ramped like any change of gain. */
void fos_mix_fade(fos_mix_t *mix, int slot, float fade);
void fos_mix_eq(fos_mix_t *mix, int slot, const fos_eq_t *eq); /* NULL: flat */
/* Kept with a picture (fos_av_look): its pace, and a move: `frames` > 0 that
 * many output frames of silence first, < 0 that many of its own dropped. */
void fos_mix_trim(fos_mix_t *mix, int slot, uint32_t rate_q16);
void fos_mix_shift(fos_mix_t *mix, int slot, int32_t frames);

/* An output's next `frames` stereo frames into `out`: every source routed to
 * `output`, resampled, through its equalizer and balance, at its gain (the
 * frame's volume, its level, its share and its fade: fos_mix_gain), summed
 * and held to 16 bits. The number of sources that sounded; `out` is silence when none. */
int fos_mix_take(fos_mix_t *mix, uint8_t output, int16_t *out, uint32_t frames);
/* A recording's frames as they come (kind FOS_SOURCE_RECORD): into its
 * history, for its meter, never into an output. */
void fos_mix_monitor(fos_mix_t *mix, int slot, const int16_t *frames, uint32_t count);

/* Where it is: frames of its own taken, frames waiting in its ring, whether
 * it ended and was all taken, and its gain now in Q16 (0 when anything mutes
 * it). */
uint64_t fos_mix_taken(const fos_mix_t *mix, int slot);
uint32_t fos_mix_buffered(const fos_mix_t *mix, int slot);
bool fos_mix_drained(const fos_mix_t *mix, int slot);
uint32_t fos_mix_gain(const fos_mix_t *mix, int slot);

/* What is heard of it now, `delay` frames of the output behind what was
 * taken (what the device still holds): `nbars` bars of its spectrum (0..1,
 * log-spaced from 40 Hz to 16 kHz or half its rate), `nwave` samples of its
 * wave (-1..1, both channels averaged), and each channel's peak (0..1). Any
 * of them NULL or 0 is not made. Before its volume: a quiet frame still shows
 * the music. Zeros where it keeps no history. */
void fos_mix_analyse(const fos_mix_t *mix, int slot, uint32_t delay, float *bars, int nbars, float *wave,
                     int nwave, float peak[2]);

/* What a host whose own engine plays a source (the browser's Web Audio, the
 * Android frame's app: docs/audio.md "Other hosts") builds to sound as
 * fos_mix_take would: its gain (fos_mix_gain, as a float), its preamp as a
 * gain, each band that is on as the RBJ peaking filter fos_mix_take runs
 * (centre, width as a Q, dB; a band at or past half the rate left out), and
 * each side's gain of its balance. The number of bands on. */
typedef struct {
    float gain;
    float preamp;
    int bands;
    float hz[FOS_MIX_BANDS], q[FOS_MIX_BANDS], db[FOS_MIX_BANDS];
    float left, right;
} fos_mix_shape_t;
int fos_mix_shape_of(const fos_mix_t *mix, int slot, fos_mix_shape_t *out);
/* A host whose engine is this core (the Android frame's app) plays a source
 * shaped in the runtime: what fos_mix_shape_of said of it there becomes its
 * gain (the owner's level, the share and the fade in it), its filters and its
 * balance here, so fos_mix_take sounds as the runtime's own core would at the
 * frame's volume of 100. */
void fos_mix_shape(fos_mix_t *mix, int slot, const fos_mix_shape_t *shape);

/* An input's gain in dB (-12..24) in Q16, for a host's capture. */
uint32_t fos_input_gain_q16(int db);

#ifdef __cplusplus
}
#endif

#endif
