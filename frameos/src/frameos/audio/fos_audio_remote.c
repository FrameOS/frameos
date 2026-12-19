/* A frame whose sound another program plays: fos_audio_remote.h says what is
 * here and what the player does. fos_audio_linux.h is answered the way a
 * host with players of its own would: the mixer's core (fos_mix.c) keeps
 * each source's levels, equalizer, balance and fade, and its history for the
 * meters, and mixes nothing. */
#include "fos_audio_remote.h"
#include "fos_wav.h"

#include <pthread.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <time.h>
#include <unistd.h>

#define HISTORY_FRAMES 4096   /* what is heard of a source, for its meter: a spectrum's 512 and a peak's 1024 */
#define FRESH_MS 1000         /* a report this recent: it plays now, its time moves with the clock */
#define ANALYSE_MS 3000       /* its bars, wave or peaks asked this recently: the player sends what it hears */
#define MOVE_AHEAD_MS 2000    /* how far its time is moved on from its last report */

struct fos_audio_player {
    uint32_t id;
    int slot;                  /* its source in g_mix */
    int16_t ring[4];           /* the core wants one: nothing is written into it */
    int16_t history[HISTORY_FRAMES * 2];
    char key[FOS_MIX_KEY_MAX];
    char *src;
    char host[FOS_REMOTE_HOST_MAX];
    double start;
    bool loop;
    int source_kind;
    bool paused;
    bool background;
    char label[96];
    int64_t stop_at_ms;        /* it ends then, faded out over the 2 s before; 0 never */
    bool expired;              /* ... and that time came */
    int state;                 /* fos_player_state_t, as the player said */
    double time;               /* seconds into its src, as the player said */
    int64_t time_at_ms;        /* when it said so */
    double duration;           /* -1 live, -2 not known */
    char error[160];
    char note[160];
    fos_sound_meta_t meta;
    int64_t analysed_at_ms;
};

static pthread_mutex_t g_lock = PTHREAD_MUTEX_INITIALIZER;
static fos_mix_t g_mix;
static bool g_mix_ready;
static bool g_on;
static bool g_waiting;
static uint32_t g_rate = 48000;
static fos_sound_output_t g_output;
static fos_sound_levels_t g_levels;
static fos_audio_player_t *g_players[FOS_MIX_SOURCES];
static uint32_t g_next_id;
static uint32_t g_generation;
static uint32_t g_outputs_generation;
static uint8_t g_volume = 100;
static bool g_muted;
static uint32_t g_volume_generation;
static char g_error[160];

static void recordings_end_locked(const char *why);

static int64_t wall_ms(void)
{
    struct timespec ts;
    clock_gettime(CLOCK_REALTIME, &ts);
    return (int64_t)ts.tv_sec * 1000 + ts.tv_nsec / 1000000;
}

static void set_error(const char *text)
{
    snprintf(g_error, sizeof(g_error), "%s", text);
}

const char *fos_audio_last_error(void)
{
    return g_error;
}

static void mix_ready_locked(void)
{
    if (!g_mix_ready) {
        /* The frame's volume is the player's own (fos_audio_remote_plays):
         * the core's stays at 100. */
        fos_mix_init(&g_mix, g_rate);
        g_mix_ready = true;
    }
}

static void changed_locked(void)
{
    g_generation++;
}

static void level_apply_locked(fos_audio_player_t *p)
{
    fos_sound_level_t *level = fos_sound_levels_find(&g_levels, p->key, true);
    fos_mix_level(&g_mix, p->slot, level ? level->level : 100, level ? level->muted : false);
}

/* Its stop time moved on to `now`: faded as it nears, ended once it came. */
static void stop_time_locked(fos_audio_player_t *p, int64_t now)
{
    if (p->stop_at_ms <= 0 || p->expired) return;
    float fade;
    if (fos_sound_stop_fade(p->stop_at_ms, now, &fade)) {
        p->expired = true;
        changed_locked();
    }
    fos_mix_fade(&g_mix, p->slot, fade);
}

static int index_of_locked(uint32_t id)
{
    for (int i = 0; i < FOS_MIX_SOURCES; i++) {
        if (g_players[i] != NULL && g_players[i]->id == id) return i;
    }
    return -1;
}

static void free_player_locked(int i)
{
    fos_audio_player_t *p = g_players[i];
    if (p == NULL) return;
    fos_mix_close(&g_mix, p->slot);
    free(p->src);
    free(p);
    g_players[i] = NULL;
    changed_locked();
}

/* --------------------------------------------------------- the player */

void fos_audio_remote_start(uint32_t rate, int kind, const char *name)
{
    pthread_mutex_lock(&g_lock);
    if (rate < 8000 || rate > 384000) rate = 48000;
    if (rate != g_rate) {
        g_rate = rate;
        if (g_mix_ready) {
            /* The core's rate is the player's: its equalizer's bands and its
             * meters' bars are worked out for it. */
            g_mix.rate = rate;
            for (int i = 0; i < FOS_MIX_SOURCES; i++) {
                fos_audio_player_t *p = g_players[i];
                if (p == NULL) continue;
                fos_mix_source_t *s = &g_mix.source[p->slot];
                s->rate = rate;
                fos_eq_t eq = s->eq;
                fos_mix_eq(&g_mix, p->slot, &eq);
            }
        }
    }
    fos_sound_output_t was = g_output;
    memset(&g_output, 0, sizeof(g_output));
    snprintf(g_output.id, sizeof(g_output.id), "%s", fos_output_kind_name(kind));
    snprintf(g_output.name, sizeof(g_output.name), "%s", name && name[0] ? name : fos_output_kind_name(kind));
    g_output.kind = (uint8_t)kind;
    g_output.present = true;
    /* A new output, or the same one by a new name (headphones plugged in):
     * the frame's `sound:outputs` line and the planes' report say so. */
    if (!g_on || was.kind != g_output.kind || strcmp(was.name, g_output.name) != 0) g_outputs_generation++;
    g_on = true;
    changed_locked();
    pthread_mutex_unlock(&g_lock);
}

void fos_audio_remote_stop(void)
{
    pthread_mutex_lock(&g_lock);
    for (int i = 0; i < FOS_MIX_SOURCES; i++) {
        fos_audio_player_t *p = g_players[i];
        if (p == NULL) continue;
        p->state = FOS_PLAYER_FAILED;
        snprintf(p->error, sizeof(p->error), "%s", "the player went");
    }
    if (g_on) g_outputs_generation++;
    g_on = false;
    g_waiting = false;
    recordings_end_locked("the player went");
    changed_locked();
    pthread_mutex_unlock(&g_lock);
}

bool fos_audio_remote_on(void)
{
    pthread_mutex_lock(&g_lock);
    bool on = g_on;
    pthread_mutex_unlock(&g_lock);
    return on;
}

void fos_audio_remote_waiting(bool waiting)
{
    pthread_mutex_lock(&g_lock);
    g_waiting = waiting;
    pthread_mutex_unlock(&g_lock);
}

fos_audio_player_t *fos_audio_remote_play(const char *src, const char *host, double start, bool loop,
                                          const char *key, int source_kind, uint32_t share_q16, bool paused)
{
    if (src == NULL || src[0] == '\0' || key == NULL || key[0] == '\0') {
        set_error("no src");
        return NULL;
    }
    if (strlen(src) >= FOS_REMOTE_SRC_MAX || (host != NULL && strlen(host) >= FOS_REMOTE_HOST_MAX)) {
        set_error("its src is too long");
        return NULL;
    }
    pthread_mutex_lock(&g_lock);
    if (!g_on) {
        pthread_mutex_unlock(&g_lock);
        set_error("No sound here");
        return NULL;
    }
    mix_ready_locked();
    int free_at = -1;
    for (int i = 0; i < FOS_MIX_SOURCES; i++) {
        /* One a key: what played under it stops. */
        if (g_players[i] != NULL && strncmp(g_players[i]->key, key, FOS_MIX_KEY_MAX) == 0) free_player_locked(i);
        if (g_players[i] == NULL && free_at < 0) free_at = i;
    }
    fos_audio_player_t *p = free_at >= 0 ? calloc(1, sizeof(*p)) : NULL;
    if (p != NULL) p->src = strdup(src);
    if (p == NULL || p->src == NULL) {
        if (p != NULL) free(p);
        pthread_mutex_unlock(&g_lock);
        set_error("too many sounds play at once");
        return NULL;
    }
    p->slot = fos_mix_open(&g_mix, key, (fos_source_kind_t)source_kind, g_rate, p->ring, 2, p->history,
                           HISTORY_FRAMES);
    if (p->slot < 0) {
        free(p->src);
        free(p);
        pthread_mutex_unlock(&g_lock);
        set_error("too many sounds play at once");
        return NULL;
    }
    p->id = ++g_next_id;
    snprintf(p->key, sizeof(p->key), "%s", key);
    snprintf(p->host, sizeof(p->host), "%s", host ? host : "");
    p->start = start > 0 ? start : 0;
    p->time = p->start;
    p->loop = loop;
    p->source_kind = source_kind;
    p->paused = paused;
    p->background = true;
    p->duration = -2;
    p->state = FOS_PLAYER_LOADING;
    fos_mix_share(&g_mix, p->slot, (float)(share_q16 > 65536u ? 65536u : share_q16) / 65536.0f, false);
    level_apply_locked(p);
    g_players[free_at] = p;
    changed_locked();
    pthread_mutex_unlock(&g_lock);
    return p;
}

int fos_audio_remote_plays(fos_remote_play_t *out, int max, int64_t now_ms)
{
    int n = 0;
    pthread_mutex_lock(&g_lock);
    /* No player, nothing to play: what failed when it went stays failed. */
    for (int i = 0; g_on && i < FOS_MIX_SOURCES && n < max; i++) {
        fos_audio_player_t *p = g_players[i];
        if (p == NULL) continue;
        stop_time_locked(p, now_ms);
        /* Its stop time came (or Stop on the frame page): the player lets
         * it go, a stream's connection with it, as a Pi closes its source.
         * It plays again only as a new player (a new src, a seek). */
        if (p->expired) continue;
        fos_remote_play_t *o = &out[n++];
        memset(o, 0, sizeof(*o));
        o->id = p->id;
        snprintf(o->key, sizeof(o->key), "%s", p->key);
        /* Copied while held: the runner may let the player go at once. */
        snprintf(o->src, sizeof(o->src), "%s", p->src);
        snprintf(o->host, sizeof(o->host), "%s", p->host);
        o->start = p->start;
        o->loop = p->loop;
        o->paused = p->paused;
        o->analyse = p->analysed_at_ms > 0 && now_ms - p->analysed_at_ms < ANALYSE_MS;
        fos_mix_shape_of(&g_mix, p->slot, &o->shape);
    }
    pthread_mutex_unlock(&g_lock);
    return n;
}

uint32_t fos_audio_remote_generation(void)
{
    pthread_mutex_lock(&g_lock);
    uint32_t generation = g_generation;
    pthread_mutex_unlock(&g_lock);
    return generation;
}

bool fos_audio_remote_fading(int64_t now_ms)
{
    bool fading = false;
    pthread_mutex_lock(&g_lock);
    for (int i = 0; i < FOS_MIX_SOURCES; i++) {
        fos_audio_player_t *p = g_players[i];
        if (p != NULL && p->stop_at_ms > 0 && !p->expired && p->stop_at_ms - now_ms < FOS_SOUND_STOP_FADE_MS + 250)
            fading = true;
    }
    pthread_mutex_unlock(&g_lock);
    return fading;
}

void fos_audio_remote_heard(uint32_t id, int state, double time, double duration, const char *error,
                            const char *note)
{
    pthread_mutex_lock(&g_lock);
    int i = index_of_locked(id);
    if (i >= 0) {
        fos_audio_player_t *p = g_players[i];
        if (state >= FOS_PLAYER_LOADING && state <= FOS_PLAYER_FAILED) p->state = state;
        if (time == time && time >= 0) p->time = time;
        p->time_at_ms = wall_ms();
        if (duration == duration) p->duration = duration > 0 || duration == -1 ? duration : -2;
        snprintf(p->error, sizeof(p->error), "%s", error ? error : "");
        snprintf(p->note, sizeof(p->note), "%s", note ? note : "");
    }
    pthread_mutex_unlock(&g_lock);
}

void fos_audio_remote_said(uint32_t id, const fos_sound_meta_t *meta)
{
    pthread_mutex_lock(&g_lock);
    int i = index_of_locked(id);
    if (i >= 0 && meta != NULL) g_players[i]->meta = *meta;
    pthread_mutex_unlock(&g_lock);
}

void fos_audio_remote_samples(uint32_t id, const int16_t *frames, uint32_t count)
{
    pthread_mutex_lock(&g_lock);
    int i = index_of_locked(id);
    if (i >= 0 && frames != NULL && count > 0) {
        /* The newest are what a meter shows: what the history holds of more
         * would be written over anyway. */
        if (count > HISTORY_FRAMES) {
            frames += (size_t)(count - HISTORY_FRAMES) * 2;
            count = HISTORY_FRAMES;
        }
        fos_mix_monitor(&g_mix, g_players[i]->slot, frames, count);
    }
    pthread_mutex_unlock(&g_lock);
}

void fos_audio_player_note(fos_audio_player_t *p, char *out, size_t cap)
{
    if (out == NULL || cap == 0) return;
    out[0] = '\0';
    if (p == NULL) return;
    pthread_mutex_lock(&g_lock);
    snprintf(out, cap, "%s", p->note);
    pthread_mutex_unlock(&g_lock);
}

/* ------------------------------------------------ fos_audio_linux.h */

void fos_audio_set_spawn_lock(void (*lock)(void), void (*unlock)(void))
{
    (void)lock;
    (void)unlock;
}

void fos_audio_configure(uint8_t volume, bool muted, const char *media_output, const char *feedback_output)
{
    /* The frame's volume and mute are the player's own (a page's level,
     * Android's media volume): never applied here as well, only kept for a
     * player that is told them (fos_audio_remote_volume). */
    (void)media_output;
    (void)feedback_output;
    if (volume > 100) volume = 100;
    pthread_mutex_lock(&g_lock);
    if (volume != g_volume || muted != g_muted) {
        g_volume = volume;
        g_muted = muted;
        g_volume_generation++;
    }
    pthread_mutex_unlock(&g_lock);
}

uint32_t fos_audio_remote_volume(uint8_t *volume, bool *muted)
{
    pthread_mutex_lock(&g_lock);
    if (volume) *volume = g_volume;
    if (muted) *muted = g_muted;
    uint32_t generation = g_volume_generation;
    pthread_mutex_unlock(&g_lock);
    return generation;
}

void fos_audio_refresh(void) {}

uint32_t fos_audio_outputs_generation(void)
{
    pthread_mutex_lock(&g_lock);
    uint32_t generation = g_outputs_generation;
    pthread_mutex_unlock(&g_lock);
    return generation;
}

int fos_audio_outputs(fos_sound_output_t *out, int max, int *media_at, int *feedback_at)
{
    pthread_mutex_lock(&g_lock);
    int n = 0;
    if (g_on && max > 0 && out != NULL) out[n++] = g_output;
    pthread_mutex_unlock(&g_lock);
    if (media_at) *media_at = n > 0 ? 0 : -1;
    if (feedback_at) *feedback_at = n > 0 ? 0 : -1;
    return n;
}

bool fos_audio_can_play(fos_sound_kind_t kind)
{
    /* A sound, where the player is there; never a tone here (below). */
    return kind != FOS_SOUND_FEEDBACK && fos_audio_remote_on();
}

bool fos_audio_tone(const uint16_t *hz, const uint16_t *ms, int count)
{
    /* A host's tones go their own way (the preview's: frameos_wasm_tones);
     * the Android frame has none yet (docs/audio.md "The Android frame"). */
    (void)hz;
    (void)ms;
    (void)count;
    return false;
}

fos_audio_stream_t *fos_audio_stream_open(fos_sound_kind_t kind, const char *key, int source_kind,
                                          uint32_t share_q16, bool paused)
{
    (void)kind;
    (void)key;
    (void)source_kind;
    (void)share_q16;
    (void)paused;
    return NULL;
}

size_t fos_audio_stream_write(fos_audio_stream_t *stream, const int16_t *frames, size_t count, int timeout_ms)
{
    (void)stream;
    (void)frames;
    (void)count;
    (void)timeout_ms;
    return 0;
}

void fos_audio_stream_close(fos_audio_stream_t *stream) { (void)stream; }

fos_audio_player_t *fos_audio_player_start(const char *const *argv, const char *key, int source_kind,
                                           fos_sound_kind_t kind, uint32_t share_q16, bool paused)
{
    (void)argv;
    (void)key;
    (void)source_kind;
    (void)kind;
    (void)share_q16;
    (void)paused;
    set_error("no ffmpeg here: the player plays");
    return NULL;
}

fos_audio_player_t *fos_audio_player_adopt(int fd, const char *key, int source_kind, fos_sound_kind_t kind,
                                           uint32_t share_q16, bool paused, double duration)
{
    /* A video's sound: no video plays here. Closed, its writer stops on it. */
    if (fd >= 0) close(fd);
    (void)key;
    (void)source_kind;
    (void)kind;
    (void)share_q16;
    (void)paused;
    (void)duration;
    return NULL;
}

void fos_audio_player_pause(fos_audio_player_t *p, bool paused)
{
    if (p == NULL) return;
    pthread_mutex_lock(&g_lock);
    if (p->paused != paused) {
        p->paused = paused;
        changed_locked();
    }
    pthread_mutex_unlock(&g_lock);
}

void fos_audio_player_set_share(fos_audio_player_t *p, uint32_t share_q16)
{
    if (p == NULL) return;
    pthread_mutex_lock(&g_lock);
    float share = (float)(share_q16 > 65536u ? 65536u : share_q16) / 65536.0f;
    if (g_mix.source[p->slot].share != share) {
        fos_mix_share(&g_mix, p->slot, share, false);
        changed_locked();
    }
    pthread_mutex_unlock(&g_lock);
}

void fos_audio_player_keepalive(fos_audio_player_t *p, double seconds)
{
    (void)p;
    (void)seconds;
}

/* Seconds into its src now: what the player said, moved on with the clock
 * while it plays. Under g_lock. */
static double time_now_locked(const fos_audio_player_t *p, int64_t now)
{
    double time = p->time;
    if (p->state == FOS_PLAYER_PLAYING && !p->paused && !p->expired && !g_waiting && p->time_at_ms > 0) {
        int64_t since = now - p->time_at_ms;
        if (since > 0) time += (double)(since < MOVE_AHEAD_MS ? since : MOVE_AHEAD_MS) / 1000.0;
    }
    return time;
}

double fos_audio_player_heard(fos_audio_player_t *p)
{
    if (p == NULL) return 0;
    pthread_mutex_lock(&g_lock);
    /* Its time less where it started: the runtime adds the start back. */
    double heard = time_now_locked(p, wall_ms()) - p->start;
    pthread_mutex_unlock(&g_lock);
    return heard;
}

bool fos_audio_player_fresh(fos_audio_player_t *p)
{
    if (p == NULL) return false;
    pthread_mutex_lock(&g_lock);
    bool fresh = p->state == FOS_PLAYER_PLAYING && !p->paused && !g_waiting && wall_ms() - p->time_at_ms < FRESH_MS;
    pthread_mutex_unlock(&g_lock);
    return fresh;
}

void fos_audio_player_shift(fos_audio_player_t *p, double seconds)
{
    (void)p;
    (void)seconds;
}

void fos_audio_player_rate(fos_audio_player_t *p, uint32_t rate_q16)
{
    (void)p;
    (void)rate_q16;
}

bool fos_audio_player_settled(fos_audio_player_t *p)
{
    return fos_audio_player_fresh(p);
}

double fos_audio_player_buffered(fos_audio_player_t *p)
{
    (void)p;
    return 0;
}

double fos_audio_player_duration(fos_audio_player_t *p)
{
    if (p == NULL) return -2;
    pthread_mutex_lock(&g_lock);
    double duration = p->duration;
    pthread_mutex_unlock(&g_lock);
    return duration;
}

void fos_audio_player_meta(fos_audio_player_t *p, fos_sound_meta_t *out)
{
    if (out == NULL) return;
    memset(out, 0, sizeof(*out));
    if (p == NULL) return;
    pthread_mutex_lock(&g_lock);
    *out = p->meta;
    pthread_mutex_unlock(&g_lock);
}

fos_player_state_t fos_audio_player_state(fos_audio_player_t *p)
{
    if (p == NULL) return FOS_PLAYER_FAILED;
    pthread_mutex_lock(&g_lock);
    stop_time_locked(p, wall_ms());
    fos_player_state_t state = p->expired ? FOS_PLAYER_STOPPED : (fos_player_state_t)p->state;
    pthread_mutex_unlock(&g_lock);
    return state;
}

bool fos_audio_player_routed(fos_audio_player_t *p)
{
    if (p == NULL) return false;
    pthread_mutex_lock(&g_lock);
    bool routed = g_on && !g_waiting;
    pthread_mutex_unlock(&g_lock);
    return routed;
}

void fos_audio_player_error(fos_audio_player_t *p, char *out, size_t cap)
{
    if (out == NULL || cap == 0) return;
    out[0] = '\0';
    if (p == NULL) return;
    pthread_mutex_lock(&g_lock);
    snprintf(out, cap, "%s", p->error);
    pthread_mutex_unlock(&g_lock);
}

void fos_audio_player_stop(fos_audio_player_t *p)
{
    if (p == NULL) return;
    pthread_mutex_lock(&g_lock);
    for (int i = 0; i < FOS_MIX_SOURCES; i++) {
        if (g_players[i] == p) free_player_locked(i);
    }
    pthread_mutex_unlock(&g_lock);
}

void fos_audio_set_level(const char *key, uint8_t level, bool muted)
{
    if (key == NULL || key[0] == '\0') return;
    pthread_mutex_lock(&g_lock);
    mix_ready_locked();
    fos_sound_levels_set(&g_levels, key, level > 100 ? 100 : level, muted);
    for (int i = 0; i < FOS_MIX_SOURCES; i++) {
        fos_audio_player_t *p = g_players[i];
        if (p != NULL && strncmp(p->key, key, FOS_MIX_KEY_MAX) == 0) level_apply_locked(p);
    }
    changed_locked();
    pthread_mutex_unlock(&g_lock);
}

int fos_audio_levels(fos_audio_level_t *out, int max)
{
    fos_sound_level_t held[FOS_SOUND_LEVELS_MAX];
    if (max > FOS_SOUND_LEVELS_MAX) max = FOS_SOUND_LEVELS_MAX;
    pthread_mutex_lock(&g_lock);
    int n = fos_sound_levels_list(&g_levels, held, max);
    pthread_mutex_unlock(&g_lock);
    for (int i = 0; i < n; i++) {
        snprintf(out[i].key, sizeof(out[i].key), "%s", held[i].key);
        out[i].level = held[i].level;
        out[i].muted = held[i].muted;
    }
    return n;
}

bool fos_audio_stop_source(const char *key, int fade_ms)
{
    bool found = false;
    if (key == NULL || key[0] == '\0') return false;
    pthread_mutex_lock(&g_lock);
    int64_t now = wall_ms();
    for (int i = 0; i < FOS_MIX_SOURCES; i++) {
        fos_audio_player_t *p = g_players[i];
        if (p == NULL || p->expired || strncmp(p->key, key, FOS_MIX_KEY_MAX) != 0) continue;
        int64_t at = now + (fade_ms > 0 ? fade_ms : 0);
        if (p->stop_at_ms == 0 || p->stop_at_ms > at) p->stop_at_ms = at;
        stop_time_locked(p, now);
        changed_locked();
        found = true;
    }
    pthread_mutex_unlock(&g_lock);
    return found;
}

void fos_audio_player_eq(fos_audio_player_t *p, float preamp_db, const float *band_db)
{
    if (p == NULL) return;
    fos_eq_t eq;
    memset(&eq, 0, sizeof(eq));
    eq.preamp_db = preamp_db;
    if (band_db != NULL) memcpy(eq.band_db, band_db, sizeof(eq.band_db));
    pthread_mutex_lock(&g_lock);
    fos_mix_source_t *s = &g_mix.source[p->slot];
    if (memcmp(&s->eq, &eq, sizeof(eq)) != 0) {
        fos_mix_eq(&g_mix, p->slot, &eq);
        changed_locked();
    }
    pthread_mutex_unlock(&g_lock);
}

void fos_audio_player_balance(fos_audio_player_t *p, float balance)
{
    if (p == NULL) return;
    pthread_mutex_lock(&g_lock);
    float was = g_mix.source[p->slot].balance;
    fos_mix_balance(&g_mix, p->slot, balance);
    if (g_mix.source[p->slot].balance != was) changed_locked();
    pthread_mutex_unlock(&g_lock);
}

void fos_audio_player_label(fos_audio_player_t *p, const char *label, bool background)
{
    if (p == NULL) return;
    pthread_mutex_lock(&g_lock);
    snprintf(p->label, sizeof(p->label), "%s", label ? label : "");
    p->background = background;
    pthread_mutex_unlock(&g_lock);
}

void fos_audio_player_stop_at(fos_audio_player_t *p, int64_t epoch_ms)
{
    if (p == NULL) return;
    pthread_mutex_lock(&g_lock);
    if (!p->expired) {
        int64_t at = epoch_ms > 0 ? epoch_ms : 0;
        if (at != p->stop_at_ms) {
            p->stop_at_ms = at;
            if (at == 0) fos_mix_fade(&g_mix, p->slot, 1.0f);
            else stop_time_locked(p, wall_ms());
            changed_locked();
        }
    }
    pthread_mutex_unlock(&g_lock);
}

void fos_audio_player_analyse(fos_audio_player_t *p, float *bars, int nbars, float *wave, int nwave, float *peak)
{
    if (p == NULL) {
        fos_mix_analyse(&g_mix, -1, 0, bars, nbars, wave, nwave, peak);
        return;
    }
    pthread_mutex_lock(&g_lock);
    p->analysed_at_ms = wall_ms();
    fos_mix_analyse(&g_mix, p->slot, 0, bars, nbars, wave, nwave, peak);
    pthread_mutex_unlock(&g_lock);
}

int fos_audio_sources(fos_audio_source_t *out, int max)
{
    int n = 0;
    pthread_mutex_lock(&g_lock);
    int64_t now = wall_ms();
    for (int i = 0; i < FOS_MIX_SOURCES && n < max; i++) {
        fos_audio_player_t *p = g_players[i];
        /* One that was stopped is no source any more, as on a Pi. */
        if (p == NULL || p->expired) continue;
        fos_audio_source_t *o = &out[n++];
        memset(o, 0, sizeof(*o));
        const fos_mix_source_t *src = &g_mix.source[p->slot];
        snprintf(o->key, sizeof(o->key), "%s", p->key);
        snprintf(o->label, sizeof(o->label), "%s", p->label);
        o->kind = (uint8_t)p->source_kind;
        o->level = src->level;
        o->level_muted = src->level_muted;
        o->share = src->share;
        o->background = p->background;
        o->paused = p->paused;
        o->sounding = p->state == FOS_PLAYER_PLAYING && !o->paused && !g_waiting && now - p->time_at_ms < FRESH_MS;
        o->stop_at_ms = p->stop_at_ms;
        snprintf(o->title, sizeof(o->title), "%s", p->meta.title);
        snprintf(o->artist, sizeof(o->artist), "%s", p->meta.artist);
        snprintf(o->song, sizeof(o->song), "%s", p->meta.stream);
        snprintf(o->name, sizeof(o->name), "%s", p->meta.name);
        p->analysed_at_ms = now;
        fos_mix_analyse(&g_mix, p->slot, 0, NULL, 0, NULL, 0, o->peak);
    }
    pthread_mutex_unlock(&g_lock);
    return n;
}

/* ------------------------------------------------ the player's microphone */

/* A recording the player hears for (docs/audio.md "The browser"): the
 * runtime writes the file (a 16-bit PCM WAV, fos_wav.h) as the player hands
 * over what it heard, at the recording's own rate and channels; the player
 * only listens. Nothing is heard until it says it opened its microphone. */
#define RECORDERS_MAX 2
#define RECORD_PATH_MAX 1024

struct fos_audio_recorder {
    uint32_t id;
    char key[FOS_MIX_KEY_MAX];
    int slot;                  /* its meter: a source of kind record, heard nowhere */
    int16_t ring[4];
    int16_t history[HISTORY_FRAMES * 2];
    FILE *out;
    unsigned rate, channels;
    uint32_t gain_q16;
    bool paused, opened, done, failed, freed;
    uint64_t frames, max_frames, bytes;
    char error[160];
};

static fos_audio_recorder_t *g_recorders[RECORDERS_MAX];
static int g_recording;
static bool g_microphone_off;
static int g_input_gain_db;
static bool g_microphone;
static char g_microphone_name[FOS_SOUND_NAME_MAX];

int fos_audio_inputs(fos_sound_input_t *out, int max)
{
    pthread_mutex_lock(&g_lock);
    int n = 0;
    if (g_microphone && out != NULL && max > 0) {
        memset(&out[0], 0, sizeof(out[0]));
        snprintf(out[0].id, sizeof(out[0].id), "%s", "browser");
        snprintf(out[0].name, sizeof(out[0].name), "%s", g_microphone_name);
        out[0].kind = FOS_IN_BROWSER;
        out[0].present = true;
        n = 1;
    }
    pthread_mutex_unlock(&g_lock);
    return n;
}

static void record_fail_locked(fos_audio_recorder_t *r, const char *text)
{
    if (r->error[0] == '\0') snprintf(r->error, sizeof(r->error), "%s", text);
}

/* Its file made whole and closed, its meter gone, the mark down: done.
 * Under the lock. */
static void record_end_locked(fos_audio_recorder_t *r)
{
    if (r->done) return;
    if (r->out != NULL) {
        uint8_t head[FOS_WAV_HEADER_MAX];
        uint64_t data = r->bytes > 0xFFFFFFF0u ? 0xFFFFFFF0u : r->bytes;
        size_t n = fos_wav_header(head, r->rate, (uint8_t)r->channels, false, (uint32_t)data, (uint32_t)r->frames);
        if (fseek(r->out, 0, SEEK_SET) != 0 || fwrite(head, 1, n, r->out) != n) {
            record_fail_locked(r, "the recording could not be written");
        }
        if (fclose(r->out) != 0) record_fail_locked(r, "the recording could not be written");
        r->out = NULL;
    }
    if (r->slot >= 0) fos_mix_close(&g_mix, r->slot);
    r->slot = -1;
    if (!r->opened || (r->frames == 0 && r->error[0] != '\0')) r->failed = true;
    r->done = true;
    g_recording--;
    for (int i = 0; i < RECORDERS_MAX; i++) {
        if (g_recorders[i] == r) g_recorders[i] = NULL;
    }
    g_generation++;
}

static void recordings_end_locked(const char *why)
{
    for (int i = 0; i < RECORDERS_MAX; i++) {
        fos_audio_recorder_t *r = g_recorders[i];
        if (r == NULL) continue;
        record_fail_locked(r, why);
        record_end_locked(r);
    }
}

bool fos_audio_remote_microphone(bool present, const char *name)
{
    char named[sizeof(g_microphone_name)];
    snprintf(named, sizeof(named), "%s", name && name[0] ? name : "Microphone");
    pthread_mutex_lock(&g_lock);
    bool moved = g_microphone != present || (present && strcmp(named, g_microphone_name) != 0);
    if (moved) g_outputs_generation++;
    g_microphone = present;
    memcpy(g_microphone_name, named, sizeof(named));
    if (!present) recordings_end_locked("the microphone went");
    pthread_mutex_unlock(&g_lock);
    return moved;
}

fos_audio_recorder_t *fos_audio_record_start(const char *device, const char *key, const char *path,
                                             const char *const *encoder_argv, unsigned rate, unsigned channels,
                                             double max_seconds, int gain_db)
{
    (void)device;
    if (key == NULL || path == NULL || encoder_argv != NULL) {
        pthread_mutex_lock(&g_lock);
        set_error(encoder_argv != NULL ? "this frame records wav alone" : "nothing to record into");
        pthread_mutex_unlock(&g_lock);
        return NULL;
    }
    pthread_mutex_lock(&g_lock);
    int at = -1;
    for (int i = 0; i < RECORDERS_MAX && at < 0; i++) {
        if (g_recorders[i] == NULL) at = i;
    }
    const char *refused = !g_microphone ? "No microphone here"
                        : g_microphone_off ? "the microphone is off"
                        : at < 0 ? "too many recordings at once"
                        : NULL;
    if (refused != NULL) {
        set_error(refused);
        pthread_mutex_unlock(&g_lock);
        return NULL;
    }
    pthread_mutex_unlock(&g_lock);
    fos_audio_recorder_t *r = calloc(1, sizeof(*r));
    if (r == NULL) return NULL;
    r->rate = rate < 8000 ? 8000 : rate > 48000 ? 48000 : rate;
    r->channels = channels == 2 ? 2 : 1;
    if (max_seconds <= 0) max_seconds = 300;
    if (max_seconds > 3600) max_seconds = 3600;
    r->max_frames = (uint64_t)(max_seconds * r->rate);
    r->gain_q16 = fos_input_gain_q16(gain_db);
    r->slot = -1;
    snprintf(r->key, sizeof(r->key), "%s", key);
    r->out = fopen(path, "wb");
    uint8_t head[FOS_WAV_HEADER_MAX];
    size_t n = fos_wav_header(head, r->rate, (uint8_t)r->channels, false, 0, 0);
    if (r->out == NULL || fwrite(head, 1, n, r->out) != n) {
        if (r->out != NULL) fclose(r->out);
        free(r);
        pthread_mutex_lock(&g_lock);
        set_error("the recording's file could not be made");
        pthread_mutex_unlock(&g_lock);
        return NULL;
    }
    pthread_mutex_lock(&g_lock);
    mix_ready_locked();
    r->id = ++g_next_id;
    r->slot = fos_mix_open(&g_mix, key, FOS_SOURCE_RECORD, r->rate, r->ring, 4, r->history, HISTORY_FRAMES);
    g_recorders[at] = r;
    g_recording++;
    g_generation++;
    pthread_mutex_unlock(&g_lock);
    return r;
}

int fos_audio_remote_records(fos_remote_record_t *out, int max)
{
    pthread_mutex_lock(&g_lock);
    int n = 0;
    for (int i = 0; i < RECORDERS_MAX && n < max; i++) {
        fos_audio_recorder_t *r = g_recorders[i];
        if (r == NULL || r->done) continue;
        out[n].id = r->id;
        out[n].rate = r->rate;
        out[n].channels = r->channels;
        out[n].paused = r->paused;
        n++;
    }
    pthread_mutex_unlock(&g_lock);
    return n;
}

static fos_audio_recorder_t *recorder_locked(uint32_t id)
{
    for (int i = 0; i < RECORDERS_MAX; i++) {
        if (g_recorders[i] != NULL && g_recorders[i]->id == id) return g_recorders[i];
    }
    return NULL;
}

void fos_audio_remote_record_heard(uint32_t id, bool opened, const char *error)
{
    pthread_mutex_lock(&g_lock);
    fos_audio_recorder_t *r = recorder_locked(id);
    if (r != NULL && !r->done) {
        if (error != NULL && error[0] != '\0') {
            record_fail_locked(r, error);
            record_end_locked(r);
        } else if (opened) {
            r->opened = true;
        }
    }
    pthread_mutex_unlock(&g_lock);
}

void fos_audio_remote_record_samples(uint32_t id, const int16_t *frames, uint32_t count)
{
    if (frames == NULL || count == 0) return;
    pthread_mutex_lock(&g_lock);
    fos_audio_recorder_t *r = recorder_locked(id);
    if (r == NULL || r->done || r->paused || r->out == NULL) {
        pthread_mutex_unlock(&g_lock);
        return;
    }
    r->opened = true;
    uint64_t room = r->max_frames > r->frames ? r->max_frames - r->frames : 0;
    if (count > room) count = (uint32_t)room;
    int16_t buf[512 * 2];
    int16_t stereo[512 * 2];
    uint32_t done = 0;
    while (done < count) {
        uint32_t take = count - done > 512 ? 512 : count - done;
        size_t samples = (size_t)take * r->channels;
        for (size_t i = 0; i < samples; i++) {
            int64_t v = ((int64_t)frames[(size_t)done * r->channels + i] * r->gain_q16) >> 16;
            buf[i] = (int16_t)(v > 32767 ? 32767 : v < -32768 ? -32768 : v);
        }
        if (fwrite(buf, sizeof(int16_t), samples, r->out) != samples) {
            record_fail_locked(r, "the frame's storage is full");
            record_end_locked(r);
            pthread_mutex_unlock(&g_lock);
            return;
        }
        for (uint32_t i = 0; i < take; i++) {
            stereo[i * 2] = buf[i * r->channels];
            stereo[i * 2 + 1] = buf[i * r->channels + (r->channels > 1 ? 1 : 0)];
        }
        if (r->slot >= 0) fos_mix_monitor(&g_mix, r->slot, stereo, take);
        r->frames += take;
        r->bytes += samples * sizeof(int16_t);
        done += take;
    }
    if (r->frames >= r->max_frames) record_end_locked(r);
    pthread_mutex_unlock(&g_lock);
}

void fos_audio_record_pause(fos_audio_recorder_t *r, bool paused)
{
    if (r == NULL) return;
    pthread_mutex_lock(&g_lock);
    if (r->paused != paused) g_generation++;
    r->paused = paused;
    pthread_mutex_unlock(&g_lock);
}

void fos_audio_record_gain(fos_audio_recorder_t *r, int gain_db)
{
    if (r == NULL) return;
    pthread_mutex_lock(&g_lock);
    r->gain_q16 = fos_input_gain_q16(gain_db);
    pthread_mutex_unlock(&g_lock);
}

int fos_audio_record_state(fos_audio_recorder_t *r)
{
    if (r == NULL) return FOS_RECORD_ERROR;
    pthread_mutex_lock(&g_lock);
    int state = r->done ? (r->failed ? FOS_RECORD_ERROR : FOS_RECORD_DONE)
              : !r->opened ? FOS_RECORD_STARTING
              : r->paused ? FOS_RECORD_PAUSED : FOS_RECORD_RECORDING;
    pthread_mutex_unlock(&g_lock);
    return state;
}

double fos_audio_record_seconds(fos_audio_recorder_t *r)
{
    if (r == NULL) return 0;
    pthread_mutex_lock(&g_lock);
    double seconds = (double)r->frames / r->rate;
    pthread_mutex_unlock(&g_lock);
    return seconds;
}

uint64_t fos_audio_record_bytes(fos_audio_recorder_t *r)
{
    if (r == NULL) return 0;
    pthread_mutex_lock(&g_lock);
    uint64_t bytes = r->bytes + 44;
    pthread_mutex_unlock(&g_lock);
    return bytes;
}

void fos_audio_record_error(fos_audio_recorder_t *r, char *buf, size_t cap)
{
    if (buf == NULL || cap == 0) return;
    pthread_mutex_lock(&g_lock);
    snprintf(buf, cap, "%s", r ? r->error : "");
    pthread_mutex_unlock(&g_lock);
}

void fos_audio_record_analyse(fos_audio_recorder_t *r, float *bars, int nbars, float *wave, int nwave, float *peak)
{
    float none[2];
    if (peak == NULL) peak = none;
    pthread_mutex_lock(&g_lock);
    mix_ready_locked();
    fos_mix_analyse(&g_mix, r != NULL && !r->done ? r->slot : -1, 0, bars, nbars, wave, nwave, peak);
    pthread_mutex_unlock(&g_lock);
}

void fos_audio_record_finish(fos_audio_recorder_t *r)
{
    if (r == NULL) return;
    pthread_mutex_lock(&g_lock);
    record_end_locked(r);
    pthread_mutex_unlock(&g_lock);
}

void fos_audio_record_free(fos_audio_recorder_t *r)
{
    if (r == NULL) return;
    fos_audio_record_finish(r);
    free(r);
}

void fos_audio_configure_input(bool microphone_off, int gain_db)
{
    pthread_mutex_lock(&g_lock);
    g_microphone_off = microphone_off;
    g_input_gain_db = gain_db;
    /* Off: every recording ends, its file made whole; its owner sees done.
     * The gain is every recording's at once. */
    for (int i = 0; i < RECORDERS_MAX; i++) {
        fos_audio_recorder_t *r = g_recorders[i];
        if (r == NULL) continue;
        r->gain_q16 = fos_input_gain_q16(gain_db);
        if (microphone_off) {
            record_fail_locked(r, "the microphone was turned off");
            record_end_locked(r);
        }
    }
    pthread_mutex_unlock(&g_lock);
}

int fos_audio_recording(void)
{
    pthread_mutex_lock(&g_lock);
    int n = g_recording;
    pthread_mutex_unlock(&g_lock);
    return n;
}

/* --------------------------------------------------------- tests */

void fos_audio_test_inputs(const char *pcm_text) { (void)pcm_text; }
void fos_audio_test_mode(const char *cards_text, const char *hdmi_connected)
{
    (void)cards_text;
    (void)hdmi_connected;
}
uint64_t fos_audio_test_frames(void) { return 0; }
int fos_audio_test_peak(void) { return 0; }
