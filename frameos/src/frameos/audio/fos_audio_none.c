/* A frame with no sound: fos_audio_linux.h answered by a host that has none
 * (docs/audio.md "Other hosts": the Android frame, whose runtime is the Linux
 * one built for --os:android, with no ALSA and no posix_spawn before API 28).
 * No outputs, nothing heard, no player started: frameos.audio answers state
 * "error", a video plays without its soundtrack, frameos.tone answers false.
 * Compiled in fos_audio_linux.c's place (sound.nim). */
#include "fos_audio_linux.h"

#include <string.h>
#include <unistd.h>

void fos_audio_set_spawn_lock(void (*lock)(void), void (*unlock)(void)) {
    (void)lock;
    (void)unlock;
}

void fos_audio_configure(uint8_t volume, bool muted, const char *media_output, const char *feedback_output) {
    (void)volume;
    (void)muted;
    (void)media_output;
    (void)feedback_output;
}

void fos_audio_refresh(void) {}

uint32_t fos_audio_outputs_generation(void) { return 0; }

int fos_audio_outputs(fos_sound_output_t *out, int max, int *media_at, int *feedback_at) {
    (void)out;
    (void)max;
    if (media_at) *media_at = -1;
    if (feedback_at) *feedback_at = -1;
    return 0;
}

bool fos_audio_can_play(fos_sound_kind_t kind) {
    (void)kind;
    return false;
}

bool fos_audio_tone(const uint16_t *hz, const uint16_t *ms, int count) {
    (void)hz;
    (void)ms;
    (void)count;
    return false;
}

fos_audio_stream_t *fos_audio_stream_open(fos_sound_kind_t kind, const char *key, int source_kind,
                                          uint32_t share_q16, bool paused) {
    (void)kind;
    (void)key;
    (void)source_kind;
    (void)share_q16;
    (void)paused;
    return NULL;
}

size_t fos_audio_stream_write(fos_audio_stream_t *stream, const int16_t *frames, size_t count, int timeout_ms) {
    (void)stream;
    (void)frames;
    (void)count;
    (void)timeout_ms;
    return 0;
}

void fos_audio_stream_close(fos_audio_stream_t *stream) { (void)stream; }

fos_audio_player_t *fos_audio_player_start(const char *const *argv, const char *key, int source_kind,
                                           fos_sound_kind_t kind, uint32_t share_q16, bool paused) {
    (void)argv;
    (void)key;
    (void)source_kind;
    (void)kind;
    (void)share_q16;
    (void)paused;
    return NULL;
}

fos_audio_player_t *fos_audio_player_adopt(int fd, const char *key, int source_kind, fos_sound_kind_t kind,
                                           uint32_t share_q16, bool paused, double duration) {
    /* Nothing reads it here, so nobody makes it: one read asks
     * fos_audio_can_play first. Closed, its writer stops on it. */
    if (fd >= 0) close(fd);
    (void)key;
    (void)source_kind;
    (void)kind;
    (void)share_q16;
    (void)paused;
    (void)duration;
    return NULL;
}

void fos_audio_player_pause(fos_audio_player_t *player, bool paused) {
    (void)player;
    (void)paused;
}
void fos_audio_player_set_share(fos_audio_player_t *player, uint32_t share_q16) {
    (void)player;
    (void)share_q16;
}
void fos_audio_player_keepalive(fos_audio_player_t *player, double seconds) {
    (void)player;
    (void)seconds;
}
double fos_audio_player_heard(fos_audio_player_t *player) {
    (void)player;
    return 0;
}
bool fos_audio_player_fresh(fos_audio_player_t *player) {
    (void)player;
    return false;
}
void fos_audio_player_shift(fos_audio_player_t *player, double seconds) {
    (void)player;
    (void)seconds;
}
void fos_audio_player_rate(fos_audio_player_t *player, uint32_t rate_q16) {
    (void)player;
    (void)rate_q16;
}
bool fos_audio_player_settled(fos_audio_player_t *player) {
    (void)player;
    return false;
}
double fos_audio_player_buffered(fos_audio_player_t *player) {
    (void)player;
    return 0;
}
double fos_audio_player_duration(fos_audio_player_t *player) {
    (void)player;
    return -2;
}
void fos_audio_player_meta(fos_audio_player_t *player, fos_sound_meta_t *out) {
    (void)player;
    if (out != NULL) memset(out, 0, sizeof(*out));
}
fos_player_state_t fos_audio_player_state(fos_audio_player_t *player) {
    (void)player;
    return FOS_PLAYER_FAILED;
}
bool fos_audio_player_routed(fos_audio_player_t *player) {
    (void)player;
    return false;
}
void fos_audio_player_error(fos_audio_player_t *player, char *out, size_t cap) {
    (void)player;
    if (out && cap > 0) out[0] = '\0';
}
void fos_audio_player_stop(fos_audio_player_t *player) { (void)player; }

const char *fos_audio_last_error(void) { return "This frame has no sound"; }

void fos_audio_set_level(const char *key, uint8_t level, bool muted) {
    (void)key;
    (void)level;
    (void)muted;
}
void fos_audio_player_eq(fos_audio_player_t *player, float preamp_db, const float *band_db) {
    (void)player;
    (void)preamp_db;
    (void)band_db;
}
void fos_audio_player_balance(fos_audio_player_t *player, float balance) {
    (void)player;
    (void)balance;
}
void fos_audio_player_label(fos_audio_player_t *player, const char *label, bool background) {
    (void)player;
    (void)label;
    (void)background;
}
void fos_audio_player_stop_at(fos_audio_player_t *player, int64_t epoch_ms) {
    (void)player;
    (void)epoch_ms;
}
void fos_audio_player_analyse(fos_audio_player_t *player, float *bars, int nbars, float *wave, int nwave,
                              float *peak) {
    (void)player;
    for (int i = 0; bars && i < nbars; i++) bars[i] = 0;
    for (int i = 0; wave && i < nwave; i++) wave[i] = 0;
    if (peak) peak[0] = peak[1] = 0;
}
bool fos_audio_stop_source(const char *key, int fade_ms) {
    (void)key;
    (void)fade_ms;
    return false;
}
int fos_audio_levels(fos_audio_level_t *out, int max) {
    (void)out;
    (void)max;
    return 0;
}
int fos_audio_sources(fos_audio_source_t *out, int max) {
    (void)out;
    (void)max;
    return 0;
}

void fos_audio_test_mode(const char *cards_text, const char *hdmi_connected) {
    (void)cards_text;
    (void)hdmi_connected;
}
uint64_t fos_audio_test_frames(void) { return 0; }
int fos_audio_test_peak(void) { return 0; }

int fos_audio_inputs(fos_sound_input_t *out, int max) {
    (void)out;
    (void)max;
    return 0;
}
fos_audio_recorder_t *fos_audio_record_start(const char *device, const char *key, const char *path,
                                             const char *const *encoder_argv, unsigned rate, unsigned channels,
                                             double max_seconds, int gain_db) {
    (void)device;
    (void)key;
    (void)path;
    (void)encoder_argv;
    (void)rate;
    (void)channels;
    (void)max_seconds;
    (void)gain_db;
    return NULL;
}
void fos_audio_record_pause(fos_audio_recorder_t *recorder, bool paused) {
    (void)recorder;
    (void)paused;
}
void fos_audio_record_gain(fos_audio_recorder_t *recorder, int gain_db) {
    (void)recorder;
    (void)gain_db;
}
int fos_audio_record_state(fos_audio_recorder_t *recorder) {
    (void)recorder;
    return FOS_RECORD_ERROR;
}
double fos_audio_record_seconds(fos_audio_recorder_t *recorder) {
    (void)recorder;
    return 0;
}
uint64_t fos_audio_record_bytes(fos_audio_recorder_t *recorder) {
    (void)recorder;
    return 0;
}
void fos_audio_record_error(fos_audio_recorder_t *recorder, char *buf, size_t cap) {
    (void)recorder;
    if (buf != NULL && cap > 0) buf[0] = '\0';
}
void fos_audio_record_analyse(fos_audio_recorder_t *recorder, float *bars, int nbars, float *wave, int nwave,
                              float *peak) {
    (void)recorder;
    for (int i = 0; bars != NULL && i < nbars; i++) bars[i] = 0;
    for (int i = 0; wave != NULL && i < nwave; i++) wave[i] = 0;
    if (peak != NULL) peak[0] = peak[1] = 0;
}
void fos_audio_record_finish(fos_audio_recorder_t *recorder) {
    (void)recorder;
}
void fos_audio_record_free(fos_audio_recorder_t *recorder) {
    (void)recorder;
}
void fos_audio_configure_input(bool microphone_off, int gain_db) {
    (void)microphone_off;
    (void)gain_db;
}
int fos_audio_recording(void) {
    return 0;
}
void fos_audio_test_inputs(const char *pcm_text) {
    (void)pcm_text;
}
