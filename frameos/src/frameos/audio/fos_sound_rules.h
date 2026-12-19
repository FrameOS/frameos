/* What a frame sounds through and where each kind of sound goes
 * (docs/audio.md "Outputs", "Where sounds go"): the outputs as ALSA lists
 * them, the one rule that picks an output for a kind of sound and falls back
 * when the chosen one is gone, a tone's notes as a wave, and the small reads
 * of ffmpeg's words the players need.
 *
 * Pure C: no ALSA, no threads, no allocation. The Linux engine
 * (fos_audio_linux.c) is its user; another host's engine (Bluetooth, the
 * Android frame) routes with the same function. Tests:
 * frameos/src/frameos/tests/test_sound.nim. */
#ifndef FOS_SOUND_RULES_H
#define FOS_SOUND_RULES_H

#include <stdbool.h>
#include <stddef.h>
#include <stdint.h>

#ifdef __cplusplus
extern "C" {
#endif

#define FOS_SOUND_OUTPUTS_MAX 12
#define FOS_SOUND_ID_MAX 48
#define FOS_SOUND_NAME_MAX 64

/* The kinds of output, in the contract's words (fos_sound_kind_name). */
typedef enum {
    FOS_OUT_BUZZER = 0,
    FOS_OUT_SPEAKER,
    FOS_OUT_HDMI,
    FOS_OUT_HEADPHONES,
    FOS_OUT_I2S,
    FOS_OUT_USB,
    FOS_OUT_BLUETOOTH,
    FOS_OUT_ANDROID,
    FOS_OUT_BROWSER,
    FOS_OUT_KINDS
} fos_output_kind_t;

/* The two kinds of sound. */
typedef enum {
    FOS_SOUND_FEEDBACK = 0, /* a tap, a key, a chirp, a cue, a scene's tones */
    FOS_SOUND_MEDIA = 1,    /* a soundtrack, a radio, later a spoken reply */
} fos_sound_kind_t;

typedef struct {
    char id[FOS_SOUND_ID_MAX];     /* stable: "alsa:<card id>", "buzzer" */
    char name[FOS_SOUND_NAME_MAX]; /* what a person reads */
    uint8_t kind;                  /* fos_output_kind_t */
    bool present;                  /* heard now */
    bool unsure;                   /* present as far as anyone can tell: an HDMI port with no connector to ask */
    int hdmi_port;                 /* an HDMI output's port, 1 or 2; 0 else */
} fos_sound_output_t;

const char *fos_output_kind_name(int kind);

/* /proc/asound/cards as outputs, in its order: "alsa:<id>" each, a Pi's
 * HDMI as HDMI 1 or 2 (vc4hdmi0 and 1 under KMS, the firmware's b1 and b2
 * without it, as a Buildroot Pi has them), not present: whether a monitor is
 * there is its DRM connector's (fos_sound_drm_connected); its Headphones as
 * the jack, a USB-Audio card as USB, any other card as an I2S HAT, all of
 * them present but HDMI. The number of outputs, at most `max`. */
int fos_sound_parse_cards(const char *text, fos_sound_output_t *out, int max);
/* The same, but a card /proc/asound/pcm (`pcm_text`) lists no playback
 * device of is left out: a USB microphone or a webcam plays nothing. With
 * no `pcm_text` ("" or NULL), fos_sound_parse_cards. */
int fos_sound_parse_outputs(const char *cards_text, const char *pcm_text, fos_sound_output_t *out, int max);

/* A DRM connector's `status` file says something is plugged in. */
bool fos_sound_drm_connected(const char *status_text);

/* An HDMI output's presence: 1 a monitor there, 0 none, -1 nothing to ask
 * (no DRM connector: a Pi without KMS). Unknown is present and `unsure`,
 * which the route puts after the jack. */
void fos_sound_set_hdmi(fos_sound_output_t *output, int connected);

/* A chosen output's id that is not on the list now (a USB card pulled): the
 * output as the list will show it, not present, its kind read off the id. */
void fos_sound_missing_output(const char *id, fos_sound_output_t *out);

/* The one rule of where a sound goes: the index in `outputs` of the output
 * that plays `kind`, or -1 for none. The chosen one (`chosen`, an id, "" or
 * NULL automatic) when it is present; else the automatic one among the
 * present: feedback a buzzer, a codec speaker, else what media gets (with
 * `media_chosen`, never a Bluetooth speaker: a tap would sound late); media
 * a Bluetooth speaker, a codec speaker, a USB card, an I2S HAT, HDMI with a
 * monitor, the jack, HDMI that cannot tell, the Android frame, the browser,
 * in that order.
 * Run again when the list changes, so a sound on a fallback goes back to the
 * chosen output when it returns. */
int fos_sound_route(const fos_sound_output_t *outputs, int n, fos_sound_kind_t kind,
                    const char *chosen, const char *media_chosen);

/* The inputs (docs/audio.md "Inputs"): what a frame hears through, beside
 * its outputs. */
#define FOS_SOUND_INPUTS_MAX 8

typedef enum {
    FOS_IN_PDM = 0,   /* an ESP32's PDM microphone */
    FOS_IN_CODEC,     /* an ESP32 codec's ADC (ES7210, an ES8311's own) */
    FOS_IN_USB,       /* a USB microphone, a webcam's */
    FOS_IN_I2S,       /* a microphone HAT on a Pi's I2S pins */
    FOS_IN_BLUETOOTH, /* a headset (HFP), later */
    FOS_IN_ANDROID,   /* the Android frame's, later */
    FOS_IN_BROWSER,   /* the page's (fos_audio_remote_microphone) */
    FOS_IN_KINDS
} fos_input_kind_t;

/* What an input is used for. */
typedef enum {
    FOS_INPUT_RECORD = 0, /* a scene's frameos.record */
    FOS_INPUT_VOICE = 1,  /* the voice chat */
} fos_input_use_t;

typedef struct {
    char id[FOS_SOUND_ID_MAX];     /* stable: "alsa:<card id>", "pdm", "codec" */
    char name[FOS_SOUND_NAME_MAX]; /* what a person reads */
    uint8_t kind;                  /* fos_input_kind_t */
    bool present;
} fos_sound_input_t;

const char *fos_input_kind_name(int kind);

/* /proc/asound/cards and /proc/asound/pcm as inputs: each card with a
 * capture device ("capture 1" on its pcm line), "alsa:<id>", a USB-Audio
 * card as USB, any other as an I2S HAT, present. The number, at most `max`. */
int fos_sound_parse_inputs(const char *cards_text, const char *pcm_text, fos_sound_input_t *out, int max);

/* The one rule of what a frame hears with, as fos_sound_route is for what
 * it sounds through: the index in `inputs` of the input `use` takes, -1 for
 * none (and always none while the microphone is off). The chosen one
 * (`chosen`, an id, "" or NULL automatic) when it is present; else among the
 * present a USB microphone, an I2S HAT, a codec's ADC, a PDM microphone, a
 * Bluetooth headset, the Android frame's, the browser's, in that order (what
 * a person added beats what the board came with). */
int fos_input_route(const fos_sound_input_t *inputs, int n, fos_input_use_t use, const char *chosen,
                    bool microphone_off);

/* A tone's notes as a soft triangle wave (the browser preview's), 48 kHz
 * stereo, each note faded in and out over 4 ms so none clicks. */
#define FOS_TONE_NOTES_MAX 16
typedef struct {
    uint16_t hz[FOS_TONE_NOTES_MAX];
    uint16_t ms[FOS_TONE_NOTES_MAX];
    int count;
    int note;            /* the note sounding */
    uint32_t at;         /* frames into it */
    uint32_t phase_q32;  /* the wave's phase */
    uint32_t rate;
} fos_tone_synth_t;

/* `count` notes (at most FOS_TONE_NOTES_MAX; 0 Hz a rest), as tones.nim's
 * normalizeTones checked them, into a synth at `rate` frames a second. */
void fos_tone_synth_init(fos_tone_synth_t *synth, const uint16_t *hz, const uint16_t *ms, int count,
                         uint32_t rate);

/* Up to `frames` stereo frames into `out`; the number made, 0 once done. */
uint32_t fos_tone_synth_run(fos_tone_synth_t *synth, int16_t *out, uint32_t frames);

/* Samples added into a mix at a Q16 gain, and the mix held to 16 bits. */
void fos_sound_mix_into(int32_t *acc, const int16_t *src, size_t samples, uint32_t gain_q16);
void fos_sound_clip(const int32_t *acc, int16_t *out, size_t samples);

/* A video's soundtrack follows its picture (docs/audio.md "A video's
 * soundtrack"): the picture keeps its own clock, as it did before it had
 * sound, and the sound is moved to it. Each look compares where the sound is
 * heard with the picture on show and says what to do:
 * - more than 2 s apart (a seek, a loop the player started again, a picture
 *   that waited): start the sound again where the picture is;
 * - more than 0.2 s apart twice running: hold the sound back (it is ahead)
 *   or skip it forward (it is behind) by that much;
 * - more than 40 ms apart: play it 0.5% slower or faster until it is within
 *   10 ms, which nobody hears (a device's clock and the frame's drift apart
 *   by a few hundredths of a percent, a speaker's delay is a few tens of ms).
 * `duration` > 0: a file that loops, the two compared round its end. */
#define FOS_AV_RESTART_S 2.0
#define FOS_AV_SHIFT_S 0.2
#define FOS_AV_TRIM_S 0.04
#define FOS_AV_ALIGNED_S 0.01
#define FOS_AV_TRIM_Q16 328 /* 0.5% of 65536 */

typedef enum {
    FOS_AV_KEEP = 0,
    FOS_AV_SHIFT,   /* `amount` seconds: > 0 hold the sound back, < 0 skip it forward */
    FOS_AV_RESTART, /* start it again where the picture is */
} fos_av_action_t;

typedef struct {
    double smoothed;   /* the difference, averaged over the last looks */
    int outside;       /* looks in a row more than FOS_AV_SHIFT_S apart */
    uint32_t rate_q16; /* the sound's pace: 65536 its own */
    bool primed;
} fos_av_t;

typedef struct {
    fos_av_action_t action;
    double amount;
} fos_av_step_t;

void fos_av_init(fos_av_t *av);
/* `sound_at` and `picture_at`: seconds into the source of what is heard and
 * of what shows now. Sets av->rate_q16 for the mixer. */
fos_av_step_t fos_av_look(fos_av_t *av, double sound_at, double picture_at, double duration);

/* An ffmpeg input dump's "Duration: 00:03:12.34, ..." in seconds: -1 for
 * "N/A" (a live stream), -2 when the line says no duration. */
double fos_sound_parse_duration(const char *line);

/* What a sound says of itself (docs/audio.md "What a sound says of
 * itself"), read off ffmpeg's log as it comes, run with `-loglevel
 * repeat+level+verbose` (every line tagged "[info]", "[error]", ...): the
 * input dump's tags, codec, rate and channels, and a radio's StreamTitle
 * from each "Metadata update" the http reader says. */
#define FOS_META_TEXT 96
typedef struct {
    char title[FOS_META_TEXT], artist[FOS_META_TEXT], album[FOS_META_TEXT];
    char genre[48], date[24], track[16];
    char stream[128];      /* a radio's current song (ICY StreamTitle) */
    char name[FOS_META_TEXT]; /* a radio's name (icy-name) */
    char codec[24];
    int bitrate;           /* kbit/s, 0 not said */
    int rate;              /* Hz */
    int channels;
    int section;           /* the reader's place in the dump */
    bool stream_bitrate;   /* the bitrate is the sound stream's own */
    bool fatal;            /* the error kept is ffmpeg's fatal one */
} fos_sound_meta_t;

typedef enum {
    FOS_LOG_OTHER = 0,     /* chatter, or a line of the dump */
    FOS_LOG_ERROR = 1,     /* ffmpeg's reason it failed: kept in `error` */
} fos_log_kind_t;

/* One line of ffmpeg's log into `meta`; an "[error]" or "[fatal]" line's
 * words (no tag, no "[ctx @ 0x..]") into `error` (the first fatal one, else
 * the last error). */
fos_log_kind_t fos_sound_log_line(fos_sound_meta_t *meta, const char *line, char *error, size_t error_size);

/* The owner's level of each source of the mixer, by its key (docs/audio.md
 * "The mixer"): every host's engine holds one table, the last
 * FOS_SOUND_LEVELS_MAX keys set or heard, and lets the one used longest ago
 * go first. The host takes its own lock around these. */
#define FOS_SOUND_LEVELS_MAX 64
#define FOS_SOUND_LEVEL_KEY 80 /* FOS_MIX_KEY_MAX */
typedef struct {
    char key[FOS_SOUND_LEVEL_KEY];
    uint8_t level;         /* 0..100 */
    bool muted;
    uint32_t used;         /* the order it was last set or heard in */
} fos_sound_level_t;
typedef struct {
    fos_sound_level_t at[FOS_SOUND_LEVELS_MAX];
    uint32_t clock;
} fos_sound_levels_t;

/* The level held for `key`, NULL for none (100, not muted). `heard`: a
 * source plays under it now, which makes it the last to be let go. */
fos_sound_level_t *fos_sound_levels_find(fos_sound_levels_t *levels, const char *key, bool heard);
/* The level of `key` set (0..100), in a free place or the one used longest ago. */
void fos_sound_levels_set(fos_sound_levels_t *levels, const char *key, uint8_t level, bool muted);
/* The levels held, newest first, into `out`: their count, at most `max`. */
int fos_sound_levels_list(const fos_sound_levels_t *levels, fos_sound_level_t *out, int max);

/* A source that stops at a time (docs/audio.md "Stopping at a time") fades
 * out over the FOS_SOUND_STOP_FADE_MS before it: its fade at `now_ms` (1 as
 * it is, 0 silent) into `fade`, and true once its time came. `stop_at_ms` 0
 * never stops: 1, false. */
#define FOS_SOUND_STOP_FADE_MS 2000
bool fos_sound_stop_fade(int64_t stop_at_ms, int64_t now_ms, float *fade);

#ifdef __cplusplus
}
#endif

#endif
