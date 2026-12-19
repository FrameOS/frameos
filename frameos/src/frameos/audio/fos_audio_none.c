/* A frame with no sound: fos_audio_linux.h answered by a host that has none
 * (docs/audio.md "Other hosts": the Android frame, whose runtime is the Linux
 * one built for --os:android, with no ALSA and no posix_spawn before API 28).
 * No outputs, nothing heard, no player started: frameos.audio answers state
 * "error", a video plays without its soundtrack, frameos.tone answers false.
 * Compiled in fos_audio_linux.c's place (sound.nim). */
#include "fos_audio_linux.h"

#include <string.h>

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

fos_audio_stream_t *fos_audio_stream_open(fos_sound_kind_t kind, uint32_t share_q16, bool paused) {
    (void)kind;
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

fos_audio_player_t *fos_audio_player_start(const char *const *argv, fos_sound_kind_t kind, uint32_t share_q16,
                                           bool paused) {
    (void)argv;
    (void)kind;
    (void)share_q16;
    (void)paused;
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

void fos_audio_test_mode(const char *cards_text, const char *hdmi_connected) {
    (void)cards_text;
    (void)hdmi_connected;
}
uint64_t fos_audio_test_frames(void) { return 0; }
int fos_audio_test_peak(void) { return 0; }
