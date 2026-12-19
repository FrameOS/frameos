/* A Linux frame's sound: fos_audio_linux.h says what it is, docs/audio.md
 * why. Everything shared is under one lock (g_lock): the streams, the
 * outputs, the mixer's core (g_mix, fos_mix.c), the mixers' positions. A
 * mixer holds it while it takes 10 ms of its output from the core
 * (microseconds), never while it writes to ALSA. */
#define _GNU_SOURCE
#include "fos_audio_linux.h"

#include <dlfcn.h>
#include <errno.h>
#include <fcntl.h>
#include <math.h>
#include <poll.h>
#include <pthread.h>
#include <signal.h>
#include <spawn.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/resource.h>
#include <sys/types.h>
#include <sys/wait.h>
#include <time.h>
#include <unistd.h>

#include "fos_mix.h"
#include "fos_volume.h"
#include "fos_wav.h"

extern char **environ;

#define PERIOD_FRAMES 480                     /* 10 ms */
#define RING_FRAMES (FOS_AUDIO_RATE * 2)      /* 2 s a stream */
#define QUIET_CLOSE_US 3000000                /* a device quiet this long is closed */
#define REFRESH_US 5000000                    /* the outputs read again this often while something sounds */
#define FRESH_US 250000                       /* a stream the mixer took from this recently is heard now */
#define LATENCY_US 100000                     /* what ALSA holds ahead */
#define MIXERS_MAX 4
#define KILL_AFTER_US 1500000
#define HISTORY_FRAMES 8192                   /* what is heard of a source, for its meter: 170 ms */
#define TONE_RING_FRAMES 4800                 /* a tone, made 100 ms ahead */
#define LEVELS_MAX 64                         /* the owner's levels the engine holds, by key */
#define STOP_FADE_MS 2000                     /* a source that stops at a time fades out over this */

/* ---------------------------------------------------------- the state */

struct fos_audio_stream {
    fos_audio_stream_t *next;
    int kind;              /* where it goes: media or feedback (fos_sound_route) */
    int slot;              /* its source in g_mix, -1 once closed */
    char key[FOS_MIX_KEY_MAX];
    int source_kind;       /* fos_source_kind_t */
    bool background;       /* the host's: it plays on without its scene */
    char label[96];        /* what it plays, as the frame page shows it */
    int64_t stop_at_ms;    /* it ends then (the clock's epoch ms), faded out before; 0 never */
    bool expired;          /* ... and that time came */
    bool paused;
    int64_t deadline_us;   /* heard only until then; 0 always */
    int16_t *ring;         /* RING_FRAMES stereo frames (TONE_RING_FRAMES a tone's) */
    int16_t *history;      /* HISTORY_FRAMES: what was heard of it */
    uint64_t taken;        /* frames the mixer took (the core's count, kept past its close) */
    uint64_t taken_end;    /* ... as of its last take, */
    uint64_t pos_end;      /* ... which ends at this frame of its device */
    int64_t taken_at_us;   /* when the mixer last took some */
    int mixer;             /* the mixer it plays through, -1 none */
    int writers;           /* a player's thread writing into it */
    bool producer_done;    /* nothing more will be written */
    bool closed;           /* its owner let it go, or a newer sound took its key */
    bool held;             /* its opener (a player) still points at it: never swept */
    char title[96], artist[96], song[128], name[96]; /* its player's meta, for the listing */
    bool tone;
    fos_tone_synth_t synth;
};

typedef struct {
    bool running;
    char output_id[FOS_SOUND_ID_MAX];
    char device[FOS_SOUND_ID_MAX + 16];
    uint64_t written;      /* frames written to the device */
    long delay;            /* frames the device still held after the last write */
} mixer_t;

struct fos_audio_player {
    fos_audio_stream_t *stream;
    pid_t pid;             /* its ffmpeg, 0 a pipe another process writes (fos_audio_player_adopt) */
    int out_fd, err_fd;
    bool stop, released, exited;
    int exit_code;
    double duration;
    fos_sound_meta_t meta; /* what ffmpeg's log said of it (fos_sound_log_line) */
    char error[160];
};

static pthread_mutex_t g_lock = PTHREAD_MUTEX_INITIALIZER;
static pthread_cond_t g_room = PTHREAD_COND_INITIALIZER;
static pthread_cond_t g_work = PTHREAD_COND_INITIALIZER;
static fos_audio_stream_t *g_streams;
static fos_mix_t g_mix;
static bool g_mix_ready;
typedef struct {
    char key[FOS_MIX_KEY_MAX];
    uint8_t level;
    bool muted;
    uint32_t used;         /* the order it was last set or heard in: the oldest goes first */
} level_t;
static level_t g_levels[LEVELS_MAX];
static uint32_t g_levels_clock;
static char g_chosen[2][FOS_SOUND_ID_MAX];
static fos_sound_output_t g_outputs[FOS_SOUND_OUTPUTS_MAX];
static int g_count;
static int g_route[2] = {-1, -1};
static uint32_t g_generation;
static int64_t g_refreshed_us;
static bool g_refreshed_once;
static mixer_t g_mixers[MIXERS_MAX];
static char g_error[160];
static fos_audio_stream_t *g_tone;
static void (*g_spawn_lock)(void);
static void (*g_spawn_unlock)(void);

/* An output whose device would not open (an HDMI monitor without speakers,
 * a card another program holds) is passed over for a while: the route falls
 * back, and tries it again after BROKEN_US. */
#define BROKEN_US 30000000
static char g_broken_id[FOS_SOUND_ID_MAX];
static int64_t g_broken_until_us;

static bool g_test;
static char g_test_cards[1024];
static char g_test_pcm[1024];
static char g_test_hdmi[8];
static uint64_t g_test_frames;
static int g_test_peak;

static int64_t now_us(void)
{
    struct timespec ts;
    clock_gettime(CLOCK_MONOTONIC, &ts);
    return (int64_t)ts.tv_sec * 1000000 + ts.tv_nsec / 1000;
}

/* The wall clock, in ms since 1970: a stop time is the scene's "21:30". */
static int64_t wall_ms(void)
{
    struct timespec ts;
    clock_gettime(CLOCK_REALTIME, &ts);
    return (int64_t)ts.tv_sec * 1000 + ts.tv_nsec / 1000000;
}

static void set_error(const char *text)
{
    snprintf(g_error, sizeof(g_error), "%s", text ? text : "");
}

const char *fos_audio_last_error(void)
{
    return g_error;
}

void fos_audio_set_spawn_lock(void (*lock)(void), void (*unlock)(void))
{
    g_spawn_lock = lock;
    g_spawn_unlock = unlock;
}

/* -------------------------------------------- the recordings' state */

#define RECORD_CHUNK_MAX 4800                 /* 100 ms at 48 kHz: what one read takes at most */
#define RECORD_METER_RING 16                  /* a recording's source has no ring of use: it is heard nowhere */

#define RECORDERS_MAX 8

struct fos_audio_recorder {
    pthread_t thread;
    bool started;
    char device[96];       /* the ALSA device; a test frame's is a tone */
    char key[FOS_MIX_KEY_MAX];
    int slot;              /* its meter, a source of kind record; -1 none */
    int16_t meter_ring[RECORD_METER_RING * 2];
    int16_t *history;      /* HISTORY_FRAMES stereo */
    unsigned rate, channels;
    int out_fd;            /* the WAV file, or its encoder's stdin */
    bool wav;              /* write a WAV header round the data */
    pid_t encoder;         /* the encoder (ffmpeg), 0 none */
    uint32_t gain_q16;
    bool paused, stop, opened, done, failed;
    uint64_t frames;       /* recorded */
    uint64_t max_frames;
    uint64_t bytes;
    char error[160];
};

static int g_recording;   /* recordings from their start to their file made whole: the recording mark */
static fos_audio_recorder_t *g_recorders[RECORDERS_MAX];
static bool g_microphone_off;

/* ---------------------------------------------------------------- ALSA */

typedef struct snd_pcm snd_pcm_t;
static void *g_alsa;
static bool g_alsa_tried;
static int (*a_open)(snd_pcm_t **, const char *, int, int);
static int (*a_set_params)(snd_pcm_t *, int, int, unsigned, unsigned, int, unsigned);
static long (*a_writei)(snd_pcm_t *, const void *, unsigned long);
static int (*a_recover)(snd_pcm_t *, int, int);
static int (*a_delay)(snd_pcm_t *, long *);
static int (*a_close)(snd_pcm_t *);
static const char *(*a_strerror)(int);
static long (*a_readi)(snd_pcm_t *, void *, unsigned long);

#define SND_PCM_STREAM_PLAYBACK 0
#define SND_PCM_STREAM_CAPTURE 1
#define SND_PCM_FORMAT_S16_LE 2
#define SND_PCM_ACCESS_RW_INTERLEAVED 3

static bool alsa_load(void)
{
    if (g_alsa_tried) return g_alsa != NULL;
    g_alsa_tried = true;
    g_alsa = dlopen("libasound.so.2", RTLD_NOW | RTLD_LOCAL);
    if (g_alsa == NULL) {
        set_error("no ALSA on this frame (libasound.so.2)");
        return false;
    }
    a_open = (int (*)(snd_pcm_t **, const char *, int, int))dlsym(g_alsa, "snd_pcm_open");
    a_set_params = (int (*)(snd_pcm_t *, int, int, unsigned, unsigned, int, unsigned))dlsym(g_alsa, "snd_pcm_set_params");
    a_writei = (long (*)(snd_pcm_t *, const void *, unsigned long))dlsym(g_alsa, "snd_pcm_writei");
    a_recover = (int (*)(snd_pcm_t *, int, int))dlsym(g_alsa, "snd_pcm_recover");
    a_delay = (int (*)(snd_pcm_t *, long *))dlsym(g_alsa, "snd_pcm_delay");
    a_close = (int (*)(snd_pcm_t *))dlsym(g_alsa, "snd_pcm_close");
    a_strerror = (const char *(*)(int))dlsym(g_alsa, "snd_strerror");
    a_readi = (long (*)(snd_pcm_t *, void *, unsigned long))dlsym(g_alsa, "snd_pcm_readi");
    if (!a_open || !a_set_params || !a_writei || !a_recover || !a_delay || !a_close || !a_strerror || !a_readi) {
        set_error("this frame's libasound lacks what FrameOS needs");
        dlclose(g_alsa);
        g_alsa = NULL;
        return false;
    }
    return true;
}

/* ------------------------------------------------------------ outputs */

static size_t read_small_file(const char *path, char *out, size_t cap)
{
    FILE *f = fopen(path, "r");
    if (f == NULL) {
        out[0] = '\0';
        return 0;
    }
    size_t n = fread(out, 1, cap - 1, f);
    fclose(f);
    out[n] = '\0';
    return n;
}

/* 1 a monitor on HDMI `port`, 0 none, -1 no DRM connector to ask. */
static int hdmi_connected(int port)
{
    if (g_test) {
        if (strchr(g_test_hdmi, '?') != NULL) return -1;
        return port > 0 && port < 10 && strchr(g_test_hdmi, '0' + port) != NULL;
    }
    char path[64], status[32];
    for (int card = 0; card < 4; card++) {
        snprintf(path, sizeof(path), "/sys/class/drm/card%d-HDMI-A-%d/status", card, port);
        if (read_small_file(path, status, sizeof(status)) > 0) return fos_sound_drm_connected(status) ? 1 : 0;
    }
    return -1;
}

static bool same_outputs(const fos_sound_output_t *a, int na, const fos_sound_output_t *b, int nb)
{
    if (na != nb) return false;
    for (int i = 0; i < na; i++) {
        if (strcmp(a[i].id, b[i].id) != 0 || a[i].present != b[i].present || a[i].unsure != b[i].unsure) return false;
    }
    return true;
}

static void route_streams_locked(void);

static void refresh_locked(void)
{
    char cards[4096], pcm[4096];
    if (g_test) {
        snprintf(cards, sizeof(cards), "%s", g_test_cards);
        snprintf(pcm, sizeof(pcm), "%s", g_test_pcm);
    } else {
        read_small_file("/proc/asound/cards", cards, sizeof(cards));
        read_small_file("/proc/asound/pcm", pcm, sizeof(pcm));
    }
    fos_sound_output_t next[FOS_SOUND_OUTPUTS_MAX];
    int n = fos_sound_parse_outputs(cards, pcm, next, FOS_SOUND_OUTPUTS_MAX);
    bool broken = g_broken_id[0] != '\0' && now_us() < g_broken_until_us;
    for (int i = 0; i < n; i++) {
        if (next[i].kind == FOS_OUT_HDMI) fos_sound_set_hdmi(&next[i], hdmi_connected(next[i].hdmi_port));
        if (broken && strcmp(next[i].id, g_broken_id) == 0) next[i].present = false;
    }
    /* A chosen output that is gone stays on the list, not present: a person
     * sees what the frame waits for. */
    for (int k = 0; k < 2; k++) {
        if (g_chosen[k][0] == '\0' || n >= FOS_SOUND_OUTPUTS_MAX) continue;
        bool listed = false;
        for (int i = 0; i < n; i++) {
            if (strcmp(next[i].id, g_chosen[k]) == 0) listed = true;
        }
        if (!listed) fos_sound_missing_output(g_chosen[k], &next[n++]);
    }
    if (!g_refreshed_once || !same_outputs(g_outputs, g_count, next, n)) {
        memcpy(g_outputs, next, sizeof(next[0]) * (size_t)n);
        g_count = n;
        g_generation++;
    }
    g_refreshed_once = true;
    g_refreshed_us = now_us();
    route_streams_locked();
}

void fos_audio_refresh(void)
{
    pthread_mutex_lock(&g_lock);
    refresh_locked();
    pthread_mutex_unlock(&g_lock);
}

uint32_t fos_audio_outputs_generation(void)
{
    pthread_mutex_lock(&g_lock);
    uint32_t generation = g_generation;
    pthread_mutex_unlock(&g_lock);
    return generation;
}

int fos_audio_outputs(fos_sound_output_t *out, int max, int *media_at, int *feedback_at)
{
    pthread_mutex_lock(&g_lock);
    if (!g_refreshed_once) refresh_locked();
    int n = g_count < max ? g_count : max;
    if (out != NULL && n > 0) memcpy(out, g_outputs, sizeof(out[0]) * (size_t)n);
    if (media_at) *media_at = g_route[FOS_SOUND_MEDIA] < n ? g_route[FOS_SOUND_MEDIA] : -1;
    if (feedback_at) *feedback_at = g_route[FOS_SOUND_FEEDBACK] < n ? g_route[FOS_SOUND_FEEDBACK] : -1;
    pthread_mutex_unlock(&g_lock);
    return n;
}

/* ------------------------------------------------------------- mixers */

static void *mixer_main(void *arg);

static int mixer_for_locked(const char *output_id)
{
    for (int m = 0; m < MIXERS_MAX; m++) {
        if (g_mixers[m].running && strcmp(g_mixers[m].output_id, output_id) == 0) return m;
    }
    if (!g_test && !alsa_load()) return -1;
    for (int m = 0; m < MIXERS_MAX; m++) {
        if (g_mixers[m].running) continue;
        mixer_t *mx = &g_mixers[m];
        memset(mx, 0, sizeof(*mx));
        snprintf(mx->output_id, sizeof(mx->output_id), "%s", output_id);
        const char *card = strncmp(output_id, "alsa:", 5) == 0 ? output_id + 5 : output_id;
        snprintf(mx->device, sizeof(mx->device), "default:CARD=%s", card);
        mx->running = true;
        pthread_t thread;
        pthread_attr_t attr;
        pthread_attr_init(&attr);
        pthread_attr_setdetachstate(&attr, PTHREAD_CREATE_DETACHED);
        pthread_attr_setstacksize(&attr, 256 * 1024);
        if (pthread_create(&thread, &attr, mixer_main, (void *)(intptr_t)m) != 0) {
            mx->running = false;
            pthread_attr_destroy(&attr);
            set_error("no thread for the sound");
            return -1;
        }
        pthread_attr_destroy(&attr);
        return m;
    }
    return -1;
}

static void route_one_locked(fos_audio_stream_t *s)
{
    if (s->closed) return;
    int at = g_route[s->kind];
    int mixer = at >= 0 && at < g_count ? mixer_for_locked(g_outputs[at].id) : -1;
    if (mixer != s->mixer) {
        s->mixer = mixer;
        /* Heard by another device from here: what the last one held is counted heard. */
        s->pos_end = 0;
        s->taken_end = s->taken;
    }
    if (s->slot >= 0) fos_mix_route(&g_mix, s->slot, mixer >= 0 ? (uint8_t)mixer : FOS_MIX_NOWHERE);
}

static void route_streams_locked(void)
{
    for (int k = 0; k < 2; k++) {
        g_route[k] = fos_sound_route(g_outputs, g_count, (fos_sound_kind_t)k,
                                     g_chosen[k], g_chosen[FOS_SOUND_MEDIA]);
    }
    for (fos_audio_stream_t *s = g_streams; s != NULL; s = s->next) route_one_locked(s);
    pthread_cond_broadcast(&g_work);
}

static void free_stream(fos_audio_stream_t *s)
{
    free(s->ring);
    free(s->history);
    free(s);
}

/* Its source leaves the core at once (its slot is another's from here); the
 * stream itself goes at the next sweep, once nobody writes into it. */
static void close_locked(fos_audio_stream_t *s)
{
    s->closed = true;
    if (s->slot >= 0) {
        s->taken = fos_mix_taken(&g_mix, s->slot);
        fos_mix_close(&g_mix, s->slot);
        s->slot = -1;
    }
}

static void mix_ready_locked(void)
{
    if (!g_mix_ready) {
        fos_mix_init(&g_mix, FOS_AUDIO_RATE);
        g_mix_ready = true;
    }
}

/* ------------------------------------------------------- the owner's levels */

static level_t *level_find_locked(const char *key)
{
    for (int i = 0; i < LEVELS_MAX; i++) {
        if (g_levels[i].key[0] != '\0' && strncmp(g_levels[i].key, key, FOS_MIX_KEY_MAX) == 0) return &g_levels[i];
    }
    return NULL;
}

static void level_apply_locked(fos_audio_stream_t *s)
{
    if (s->slot < 0) return;
    level_t *level = level_find_locked(s->key);
    /* Heard again: the last to be let go of the 64. */
    if (level != NULL) level->used = ++g_levels_clock;
    fos_mix_level(&g_mix, s->slot, level ? level->level : 100, level ? level->muted : false);
}

void fos_audio_set_level(const char *key, uint8_t level, bool muted)
{
    if (key == NULL || key[0] == '\0') return;
    pthread_mutex_lock(&g_lock);
    mix_ready_locked();
    level_t *at = level_find_locked(key);
    if (at == NULL) {
        /* A free one, else the one set longest ago. */
        at = &g_levels[0];
        for (int i = 0; i < LEVELS_MAX; i++) {
            if (g_levels[i].key[0] == '\0') {
                at = &g_levels[i];
                break;
            }
            if (g_levels[i].used < at->used) at = &g_levels[i];
        }
        snprintf(at->key, sizeof(at->key), "%s", key);
    }
    at->level = level > FOS_VOLUME_MAX ? FOS_VOLUME_MAX : level;
    at->muted = muted;
    at->used = ++g_levels_clock;
    for (fos_audio_stream_t *s = g_streams; s != NULL; s = s->next) {
        if (!s->closed && strncmp(s->key, key, FOS_MIX_KEY_MAX) == 0) level_apply_locked(s);
    }
    pthread_mutex_unlock(&g_lock);
}

/* Closed streams nobody writes into let go. Under g_lock. */
static void sweep_locked(void)
{
    for (fos_audio_stream_t **link = &g_streams; *link != NULL;) {
        fos_audio_stream_t *s = *link;
        if (s->closed && s->writers == 0 && !s->held) {
            if (s->slot >= 0) close_locked(s);
            *link = s->next;
            if (g_tone == s) g_tone = NULL;
            free_stream(s);
        } else {
            link = &s->next;
        }
    }
}

static bool live_locked(const fos_audio_stream_t *s, int64_t now)
{
    return !s->closed && !s->paused && !s->expired && (s->deadline_us == 0 || now < s->deadline_us);
}

/* A source with a stop time: faded as it nears, ended once it came. */
static void stop_time_locked(fos_audio_stream_t *s, int64_t wall)
{
    if (s->stop_at_ms <= 0 || s->slot < 0) return;
    int64_t left = s->stop_at_ms - wall;
    if (left <= 0) {
        s->expired = true;
        fos_mix_fade(&g_mix, s->slot, 0.0f);
    } else {
        fos_mix_fade(&g_mix, s->slot, left >= STOP_FADE_MS ? 1.0f : (float)left / STOP_FADE_MS);
    }
}

/* The test device: takes 10 ms every 10 ms by the clock. */
static void null_write(const int16_t *out, int64_t *next_at)
{
    int64_t now = now_us();
    if (*next_at == 0 || *next_at < now - 100000) *next_at = now;
    *next_at += 10000;
    int64_t wait = *next_at - now;
    if (wait > 0) {
        struct timespec ts = {(time_t)(wait / 1000000), (long)(wait % 1000000) * 1000};
        nanosleep(&ts, NULL);
    }
    int peak = 0;
    for (int i = 0; i < PERIOD_FRAMES * FOS_AUDIO_CHANNELS; i++) {
        int v = out[i] < 0 ? -out[i] : out[i];
        if (v > peak) peak = v;
    }
    pthread_mutex_lock(&g_lock);
    g_test_frames += PERIOD_FRAMES;
    if (peak > g_test_peak) g_test_peak = peak;
    pthread_mutex_unlock(&g_lock);
}

/* A tone's next frames into its ring, from its synth: made just ahead of
 * the take. Its end once the synth has no more. Under g_lock. */
static void tone_fill_locked(fos_audio_stream_t *s, int16_t *tmp)
{
    if (s->producer_done) return;
    uint32_t room = fos_mix_room(&g_mix, s->slot);
    while (room > 0) {
        uint32_t want = room > PERIOD_FRAMES ? PERIOD_FRAMES : room;
        uint32_t n = fos_tone_synth_run(&s->synth, tmp, want);
        if (n > 0) fos_mix_write(&g_mix, s->slot, tmp, n);
        if (n < want) {
            s->producer_done = true;
            fos_mix_end(&g_mix, s->slot);
            return;
        }
        room -= n;
    }
}

static void *mixer_main(void *arg)
{
    const int m = (int)(intptr_t)arg;
    mixer_t *mx = &g_mixers[m];
    static __thread int16_t tmp[PERIOD_FRAMES * FOS_AUDIO_CHANNELS];
    static __thread int16_t out[PERIOD_FRAMES * FOS_AUDIO_CHANNELS];
    snd_pcm_t *pcm = NULL;
    int64_t null_next = 0;
    int64_t quiet_since = now_us();
    /* Ahead of the render thread: a late period is a gap heard. Best effort. */
    (void)setpriority(PRIO_PROCESS, 0, -5);
    pthread_mutex_lock(&g_lock);
    for (;;) {
        int64_t now = now_us();
        if (now - g_refreshed_us > REFRESH_US) refresh_locked();
        sweep_locked();
        if (!g_test && pcm == NULL) {
            /* Opened before anything is taken: a device that will not open
             * leaves the streams where they are, their clocks still. */
            bool wanted = false;
            for (fos_audio_stream_t *s = g_streams; s != NULL; s = s->next) {
                if (s->mixer == m && s->slot >= 0 && live_locked(s, now) &&
                    (s->tone || fos_mix_buffered(&g_mix, s->slot) > 0))
                    wanted = true;
            }
            if (wanted) {
                char device[sizeof(mx->device)];
                snprintf(device, sizeof(device), "%s", mx->device);
                pthread_mutex_unlock(&g_lock);
                int rc = a_open(&pcm, device, SND_PCM_STREAM_PLAYBACK, 0);
                if (rc >= 0) {
                    rc = a_set_params(pcm, SND_PCM_FORMAT_S16_LE, SND_PCM_ACCESS_RW_INTERLEAVED, FOS_AUDIO_CHANNELS,
                                      FOS_AUDIO_RATE, 1, LATENCY_US);
                    if (rc < 0) {
                        a_close(pcm);
                        pcm = NULL;
                    }
                }
                pthread_mutex_lock(&g_lock);
                if (pcm == NULL) {
                    char text[160];
                    snprintf(text, sizeof(text), "%s would not open: %s", mx->output_id, a_strerror(rc));
                    set_error(text);
                    snprintf(g_broken_id, sizeof(g_broken_id), "%s", mx->output_id);
                    g_broken_until_us = now_us() + BROKEN_US;
                    /* Its streams go where the route says now; this mixer ends. */
                    refresh_locked();
                    bool mine = false;
                    for (fos_audio_stream_t *s = g_streams; s != NULL; s = s->next) {
                        if (s->mixer == m && !s->closed) mine = true;
                    }
                    if (!mine) break;
                    pthread_mutex_unlock(&g_lock);
                    sleep(1);
                    pthread_mutex_lock(&g_lock);
                    continue;
                }
                quiet_since = now_us();
            }
        }
        bool has_streams = false;
        int64_t wall = wall_ms();
        for (fos_audio_stream_t *s = g_streams; s != NULL; s = s->next) {
            if (s->mixer != m || s->closed || s->slot < 0) continue;
            has_streams = true;
            stop_time_locked(s, wall);
            /* Not live (paused, its picture not drawn): it waits where it is. */
            fos_mix_pause(&g_mix, s->slot, !live_locked(s, now));
            if (s->tone) tone_fill_locked(s, tmp);
        }
        /* The core mixes what goes here: each source at its levels, through
         * its equalizer, a picture's sound at its pace and moved to it. */
        bool any = fos_mix_take(&g_mix, (uint8_t)m, out, PERIOD_FRAMES) > 0;
        for (fos_audio_stream_t *s = g_streams; s != NULL; s = s->next) {
            if (s->mixer != m || s->closed || s->slot < 0) continue;
            uint64_t taken = fos_mix_taken(&g_mix, s->slot);
            if (taken != s->taken) {
                uint64_t made = taken - s->taken;
                s->taken = taken;
                s->taken_end = taken;
                s->pos_end = mx->written + (made < PERIOD_FRAMES ? made : PERIOD_FRAMES);
                s->taken_at_us = now;
            }
            /* A tone is nobody's to close: it goes once it was all heard. */
            if (s->tone && fos_mix_drained(&g_mix, s->slot)) close_locked(s);
        }
        pthread_cond_broadcast(&g_room);
        if (any) quiet_since = now;
        if (!any && now - quiet_since > QUIET_CLOSE_US) {
            if (pcm != NULL) {
                pthread_mutex_unlock(&g_lock);
                a_close(pcm);
                pthread_mutex_lock(&g_lock);
                pcm = NULL;
                mx->delay = 0;
            }
            if (!has_streams) break;
            /* Streams that wait (paused, not drawn): the device stays closed
             * until one has something to say. */
            struct timespec until;
            clock_gettime(CLOCK_REALTIME, &until);
            until.tv_nsec += 200 * 1000000L;
            if (until.tv_nsec >= 1000000000L) {
                until.tv_sec += 1;
                until.tv_nsec -= 1000000000L;
            }
            pthread_cond_timedwait(&g_work, &g_lock, &until);
            continue;
        }
        pthread_mutex_unlock(&g_lock);
        long delay = 0;
        if (g_test) {
            null_write(out, &null_next);
        } else if (pcm != NULL) {
            long wrote = a_writei(pcm, out, PERIOD_FRAMES);
            if (wrote < 0) {
                /* An underrun (the mixer late) or a suspend: start again. */
                if (a_recover(pcm, (int)wrote, 1) < 0) {
                    a_close(pcm);
                    pcm = NULL;
                }
            }
            if (pcm != NULL && a_delay(pcm, &delay) < 0) delay = 0;
        } else {
            /* Nothing was live when it would have opened: 10 ms of nothing. */
            usleep(10000);
        }
        pthread_mutex_lock(&g_lock);
        mx->written += PERIOD_FRAMES;
        mx->delay = delay < 0 ? 0 : delay;
    }
    for (fos_audio_stream_t *s = g_streams; s != NULL; s = s->next) {
        if (s->mixer == m) s->mixer = -1;
    }
    mx->running = false;
    pthread_mutex_unlock(&g_lock);
    if (pcm != NULL) a_close(pcm);
    return NULL;
}

/* ------------------------------------------------------------ streams */

void fos_audio_configure(uint8_t volume, bool muted, const char *media_output, const char *feedback_output)
{
    pthread_mutex_lock(&g_lock);
    mix_ready_locked();
    fos_mix_frame(&g_mix, volume > FOS_VOLUME_MAX ? FOS_VOLUME_MAX : volume, muted);
    snprintf(g_chosen[FOS_SOUND_MEDIA], FOS_SOUND_ID_MAX, "%s", media_output ? media_output : "");
    snprintf(g_chosen[FOS_SOUND_FEEDBACK], FOS_SOUND_ID_MAX, "%s", feedback_output ? feedback_output : "");
    if (g_refreshed_once) refresh_locked();
    pthread_mutex_unlock(&g_lock);
}

bool fos_audio_can_play(fos_sound_kind_t kind)
{
    pthread_mutex_lock(&g_lock);
    if (!g_refreshed_once || now_us() - g_refreshed_us > REFRESH_US) refresh_locked();
    bool can = g_route[kind] >= 0 && (g_test || g_alsa != NULL || alsa_load());
    pthread_mutex_unlock(&g_lock);
    return can;
}

static fos_audio_stream_t *stream_new_locked(fos_sound_kind_t kind, const char *key, int source_kind,
                                             uint32_t share_q16, bool paused, bool tone)
{
    mix_ready_locked();
    if (key == NULL || key[0] == '\0') key = tone ? FOS_MIX_FEEDBACK_KEY : "sound";
    /* One source a key: what still plays under it stops. */
    for (fos_audio_stream_t *o = g_streams; o != NULL; o = o->next) {
        if (!o->closed && o->slot >= 0 && strncmp(o->key, key, FOS_MIX_KEY_MAX) == 0) close_locked(o);
    }
    fos_audio_stream_t *s = calloc(1, sizeof(*s));
    if (s == NULL) return NULL;
    uint32_t ring_frames = tone ? TONE_RING_FRAMES : RING_FRAMES;
    s->ring = malloc((size_t)ring_frames * FOS_AUDIO_CHANNELS * sizeof(int16_t));
    /* A tone is too short for a meter. */
    s->history = tone ? NULL : malloc((size_t)HISTORY_FRAMES * FOS_AUDIO_CHANNELS * sizeof(int16_t));
    if (s->ring == NULL || (!tone && s->history == NULL)) {
        free_stream(s);
        return NULL;
    }
    s->slot = fos_mix_open(&g_mix, key, (fos_source_kind_t)source_kind, FOS_AUDIO_RATE, s->ring, ring_frames,
                           s->history, s->history ? HISTORY_FRAMES : 0);
    if (s->slot < 0) {
        set_error("too many sounds at once");
        free_stream(s);
        return NULL;
    }
    snprintf(s->key, sizeof(s->key), "%s", key);
    s->source_kind = source_kind;
    s->kind = kind == FOS_SOUND_MEDIA ? FOS_SOUND_MEDIA : FOS_SOUND_FEEDBACK;
    fos_mix_share(&g_mix, s->slot, (float)(share_q16 > FOS_GAIN_ONE ? FOS_GAIN_ONE : share_q16) / 65536.0f, false);
    level_apply_locked(s);
    s->paused = paused;
    s->mixer = -1;
    s->tone = tone;
    s->next = g_streams;
    g_streams = s;
    /* A sound starting reads the outputs again: an HDMI monitor plugged in
     * since the last one is heard. */
    if (!g_refreshed_once || now_us() - g_refreshed_us > 1000000) refresh_locked();
    route_one_locked(s);
    return s;
}

fos_audio_stream_t *fos_audio_stream_open(fos_sound_kind_t kind, const char *key, int source_kind,
                                          uint32_t share_q16, bool paused)
{
    pthread_mutex_lock(&g_lock);
    fos_audio_stream_t *s = stream_new_locked(kind, key, source_kind, share_q16, paused, false);
    /* Its opener's until fos_audio_stream_close: a newer sound under its key
     * closes it, and its opener still reads it then. */
    if (s != NULL) s->held = true;
    pthread_mutex_unlock(&g_lock);
    return s;
}

size_t fos_audio_stream_write(fos_audio_stream_t *s, const int16_t *frames, size_t count, int timeout_ms)
{
    if (s == NULL || frames == NULL) return 0;
    size_t done = 0;
    int64_t until = now_us() + (int64_t)timeout_ms * 1000;
    pthread_mutex_lock(&g_lock);
    while (done < count && !s->closed && s->slot >= 0) {
        uint32_t room = fos_mix_room(&g_mix, s->slot);
        if (room == 0) {
            if (now_us() >= until) break;
            struct timespec ts;
            clock_gettime(CLOCK_REALTIME, &ts);
            ts.tv_nsec += 50 * 1000000L;
            if (ts.tv_nsec >= 1000000000L) {
                ts.tv_sec += 1;
                ts.tv_nsec -= 1000000000L;
            }
            pthread_cond_timedwait(&g_room, &g_lock, &ts);
            continue;
        }
        uint32_t run = room;
        if (run > count - done) run = (uint32_t)(count - done);
        done += fos_mix_write(&g_mix, s->slot, frames + done * 2, run);
        if (s->mixer < 0 || !g_mixers[s->mixer].running) route_one_locked(s);
    }
    pthread_cond_broadcast(&g_work);
    pthread_mutex_unlock(&g_lock);
    return done;
}

void fos_audio_stream_close(fos_audio_stream_t *s)
{
    if (s == NULL) return;
    pthread_mutex_lock(&g_lock);
    s->held = false;
    close_locked(s);
    sweep_locked();
    pthread_cond_broadcast(&g_room);
    pthread_mutex_unlock(&g_lock);
}

bool fos_audio_tone(const uint16_t *hz, const uint16_t *ms, int count)
{
    pthread_mutex_lock(&g_lock);
    if (g_tone != NULL) {
        close_locked(g_tone);
        g_tone = NULL;
        sweep_locked();
    }
    fos_audio_stream_t *s = stream_new_locked(FOS_SOUND_FEEDBACK, FOS_MIX_FEEDBACK_KEY, FOS_SOURCE_FEEDBACK,
                                              FOS_GAIN_ONE, false, true);
    bool heard = false;
    if (s != NULL) {
        fos_tone_synth_init(&s->synth, hz, ms, count, FOS_AUDIO_RATE);
        heard = s->mixer >= 0;
        if (!heard) {
            close_locked(s);
            sweep_locked();
        } else {
            g_tone = s;
        }
    }
    pthread_cond_broadcast(&g_work);
    pthread_mutex_unlock(&g_lock);
    return heard;
}

/* ------------------------------------------------------------ players */

static pid_t spawn_ffmpeg(const char *const *argv, int *out_fd, int *err_fd)
{
    int po[2] = {-1, -1}, pe[2] = {-1, -1};
    pid_t pid = -1;
    if (g_spawn_lock) g_spawn_lock();
    if (pipe(po) != 0 || pipe(pe) != 0) goto done;
    for (int i = 0; i < 2; i++) {
        fcntl(po[i], F_SETFD, FD_CLOEXEC);
        fcntl(pe[i], F_SETFD, FD_CLOEXEC);
    }
    posix_spawn_file_actions_t actions;
    posix_spawnattr_t attr;
    posix_spawn_file_actions_init(&actions);
    posix_spawnattr_init(&attr);
    posix_spawn_file_actions_addopen(&actions, 0, "/dev/null", O_RDONLY, 0);
    posix_spawn_file_actions_adddup2(&actions, po[1], 1);
    posix_spawn_file_actions_adddup2(&actions, pe[1], 2);
#if defined(__GLIBC__) && (__GLIBC__ > 2 || (__GLIBC__ == 2 && __GLIBC_MINOR__ >= 34))
    /* The runtime's other pipes are not close-on-exec (osproc): none of them
     * goes into this child. */
    posix_spawn_file_actions_addclosefrom_np(&actions, 3);
#endif
    sigset_t none, defaults;
    sigemptyset(&none);
    sigemptyset(&defaults);
    sigaddset(&defaults, SIGPIPE);
    posix_spawnattr_setsigmask(&attr, &none);
    posix_spawnattr_setsigdefault(&attr, &defaults);
    posix_spawnattr_setflags(&attr, POSIX_SPAWN_SETSIGMASK | POSIX_SPAWN_SETSIGDEF);
    if (posix_spawnp(&pid, argv[0], &actions, &attr, (char *const *)argv, environ) != 0) pid = -1;
    posix_spawn_file_actions_destroy(&actions);
    posix_spawnattr_destroy(&attr);
done:
    if (po[1] >= 0) close(po[1]);
    if (pe[1] >= 0) close(pe[1]);
    if (pid < 0) {
        if (po[0] >= 0) close(po[0]);
        if (pe[0] >= 0) close(pe[0]);
    } else {
        *out_fd = po[0];
        *err_fd = pe[0];
    }
    if (g_spawn_unlock) g_spawn_unlock();
    return pid;
}

static void note_error_line(fos_audio_player_t *p, const char *line, size_t len)
{
    while (len > 0 && (line[len - 1] == '\r' || line[len - 1] == ' ')) len--;
    if (len == 0) return;
    char text[512];
    size_t n = len < sizeof(text) - 1 ? len : sizeof(text) - 1;
    memcpy(text, line, n);
    text[n] = '\0';
    double duration = fos_sound_parse_duration(text);
    pthread_mutex_lock(&g_lock);
    if (duration > -2 && p->duration <= -2) p->duration = duration;
    /* Its tags and a radio's song, and ffmpeg's reason when it fails: the
     * log's levels say which is which (`-loglevel repeat+level+verbose`). */
    fos_sound_log_line(&p->meta, text, p->error, sizeof(p->error));
    if (!p->released) {
        /* What the frame page shows of it (fos_audio_sources). */
        fos_audio_stream_t *s = p->stream;
        snprintf(s->title, sizeof(s->title), "%s", p->meta.title);
        snprintf(s->artist, sizeof(s->artist), "%s", p->meta.artist);
        snprintf(s->song, sizeof(s->song), "%s", p->meta.stream);
        snprintf(s->name, sizeof(s->name), "%s", p->meta.name);
    }
    pthread_mutex_unlock(&g_lock);
}

static void *player_main(void *arg)
{
    fos_audio_player_t *p = arg;
    char buf[8192];
    size_t have = 0;
    char line[512];
    size_t line_len = 0;
    bool out_open = true, err_open = p->err_fd >= 0;
    int64_t kill_at = 0;
    bool killed_hard = false;
    while (out_open || err_open) {
        bool stop;
        pthread_mutex_lock(&g_lock);
        /* Its stop time came (said here too: a source no output takes is
         * no mixer's to end). */
        if (p->stream->stop_at_ms > 0 && wall_ms() >= p->stream->stop_at_ms) p->stream->expired = true;
        /* Closed (a newer sound under its key) is stopped too: what comes
         * is read and dropped. */
        stop = p->stop || p->stream->expired || p->stream->closed;
        pthread_mutex_unlock(&g_lock);
        /* A pipe another process writes (one read: the video's ffmpeg) is
         * read to its end and let go: closed early, that ffmpeg would fail
         * on its next write and take its picture with it. */
        if (stop && p->pid > 0) {
            if (kill_at == 0) {
                kill(p->pid, SIGTERM);
                kill_at = now_us() + KILL_AFTER_US;
            } else if (!killed_hard && now_us() > kill_at) {
                kill(p->pid, SIGKILL);
                killed_hard = true;
            }
        }
        struct pollfd fds[2] = {{.fd = out_open ? p->out_fd : -1, .events = POLLIN},
                                {.fd = err_open ? p->err_fd : -1, .events = POLLIN}};
        int ready = poll(fds, 2, 100);
        if (ready < 0 && errno != EINTR) break;
        if (err_open && (fds[1].revents & (POLLIN | POLLHUP | POLLERR))) {
            char tmp[512];
            ssize_t n = read(p->err_fd, tmp, sizeof(tmp));
            if (n <= 0) {
                err_open = false;
            } else {
                for (ssize_t i = 0; i < n; i++) {
                    if (tmp[i] == '\n' || line_len == sizeof(line) - 1) {
                        note_error_line(p, line, line_len);
                        line_len = 0;
                    } else {
                        line[line_len++] = tmp[i];
                    }
                }
            }
        }
        if (out_open && (fds[0].revents & (POLLIN | POLLHUP | POLLERR))) {
            ssize_t n = read(p->out_fd, buf + have, sizeof(buf) - have);
            if (n <= 0) {
                out_open = false;
            } else if (!stop) {
                have += (size_t)n;
                size_t frames = have / 4;
                size_t written = 0;
                while (written < frames) {
                    size_t w = fos_audio_stream_write(p->stream, (const int16_t *)(void *)buf + written * 2,
                                                      frames - written, 200);
                    written += w;
                    pthread_mutex_lock(&g_lock);
                    stop = p->stop || p->stream->closed;
                    pthread_mutex_unlock(&g_lock);
                    if (stop) break;
                }
                size_t used = written * 4;
                memmove(buf, buf + used, have - used);
                have -= used;
            }
        }
    }
    if (line_len > 0) note_error_line(p, line, line_len);
    close(p->out_fd);
    if (p->err_fd >= 0) close(p->err_fd);
    int status = 0;
    int64_t give_up = now_us() + 3 * KILL_AFTER_US;
    while (p->pid > 0) {
        pid_t r = waitpid(p->pid, &status, WNOHANG);
        if (r == p->pid || (r < 0 && errno != EINTR)) break;
        if (now_us() > give_up) {
            kill(p->pid, SIGKILL);
            waitpid(p->pid, &status, 0);
            break;
        }
        usleep(20000);
    }
    pthread_mutex_lock(&g_lock);
    p->exited = true;
    p->exit_code = p->pid <= 0 ? 0 : WIFEXITED(status) ? WEXITSTATUS(status) : -1;
    p->stream->producer_done = true;
    if (p->stream->slot >= 0) fos_mix_end(&g_mix, p->stream->slot);
    /* Ended by its stop time: its place in the mixer is free at once. */
    if (p->stream->expired) close_locked(p->stream);
    p->stream->writers--;
    bool released = p->released;
    if (released) {
        close_locked(p->stream);
        sweep_locked();
    }
    pthread_mutex_unlock(&g_lock);
    if (released) free(p);
    return NULL;
}

/* Its thread, reading `p->out_fd` (and ffmpeg's errors) into its stream. */
static fos_audio_player_t *player_run(fos_audio_player_t *p)
{
    pthread_mutex_lock(&g_lock);
    p->stream->writers++;
    pthread_mutex_unlock(&g_lock);
    pthread_t thread;
    pthread_attr_t attr;
    pthread_attr_init(&attr);
    pthread_attr_setdetachstate(&attr, PTHREAD_CREATE_DETACHED);
    pthread_attr_setstacksize(&attr, 128 * 1024);
    if (pthread_create(&thread, &attr, player_main, p) != 0) {
        pthread_attr_destroy(&attr);
        if (p->pid > 0) {
            kill(p->pid, SIGKILL);
            waitpid(p->pid, NULL, 0);
        }
        close(p->out_fd);
        if (p->err_fd >= 0) close(p->err_fd);
        pthread_mutex_lock(&g_lock);
        p->stream->writers--;
        pthread_mutex_unlock(&g_lock);
        fos_audio_stream_close(p->stream);
        free(p);
        return NULL;
    }
    pthread_attr_destroy(&attr);
    return p;
}

fos_audio_player_t *fos_audio_player_start(const char *const *argv, const char *key, int source_kind,
                                           fos_sound_kind_t kind, uint32_t share_q16, bool paused)
{
    if (argv == NULL || argv[0] == NULL) return NULL;
    fos_audio_player_t *p = calloc(1, sizeof(*p));
    if (p == NULL) return NULL;
    p->duration = -2;
    p->stream = fos_audio_stream_open(kind, key, source_kind, share_q16, paused);
    if (p->stream == NULL) {
        free(p);
        return NULL;
    }
    p->pid = spawn_ffmpeg(argv, &p->out_fd, &p->err_fd);
    if (p->pid < 0) {
        pthread_mutex_lock(&g_lock);
        set_error("ffmpeg is not installed on this frame");
        pthread_mutex_unlock(&g_lock);
        fos_audio_stream_close(p->stream);
        free(p);
        return NULL;
    }
    return player_run(p);
}

static void *drain_main(void *arg)
{
    int fd = (int)(intptr_t)arg;
    char buf[4096];
    for (;;) {
        ssize_t n = read(fd, buf, sizeof(buf));
        if (n > 0 || (n < 0 && errno == EINTR)) continue;
        break;
    }
    close(fd);
    return NULL;
}

/* A pipe no sound takes is still read to its end: its writer (a video's
 * ffmpeg) fails on a closed one, and its picture with it. */
static void drain_detached(int fd)
{
    pthread_t thread;
    pthread_attr_t attr;
    pthread_attr_init(&attr);
    pthread_attr_setdetachstate(&attr, PTHREAD_CREATE_DETACHED);
    pthread_attr_setstacksize(&attr, 32 * 1024);
    if (pthread_create(&thread, &attr, drain_main, (void *)(intptr_t)fd) != 0) close(fd);
    pthread_attr_destroy(&attr);
}

fos_audio_player_t *fos_audio_player_adopt(int fd, const char *key, int source_kind, fos_sound_kind_t kind,
                                           uint32_t share_q16, bool paused, double duration)
{
    if (fd < 0) return NULL;
    fcntl(fd, F_SETFD, FD_CLOEXEC);
    fos_audio_player_t *p = calloc(1, sizeof(*p));
    if (p == NULL) {
        drain_detached(fd);
        return NULL;
    }
    p->duration = duration > 0 || duration == -1 ? duration : -2;
    p->stream = fos_audio_stream_open(kind, key, source_kind, share_q16, paused);
    if (p->stream == NULL) {
        drain_detached(fd);
        free(p);
        return NULL;
    }
    fcntl(fd, F_SETFD, FD_CLOEXEC);
    p->pid = 0;
    p->out_fd = fd;
    p->err_fd = -1;
    return player_run(p);
}

void fos_audio_player_pause(fos_audio_player_t *p, bool paused)
{
    if (p == NULL) return;
    pthread_mutex_lock(&g_lock);
    p->stream->paused = paused;
    if (!paused && (p->stream->mixer < 0 || !g_mixers[p->stream->mixer].running)) route_one_locked(p->stream);
    pthread_cond_broadcast(&g_work);
    pthread_mutex_unlock(&g_lock);
}

void fos_audio_player_set_share(fos_audio_player_t *p, uint32_t share_q16)
{
    if (p == NULL) return;
    pthread_mutex_lock(&g_lock);
    if (p->stream->slot >= 0)
        fos_mix_share(&g_mix, p->stream->slot, (float)(share_q16 > FOS_GAIN_ONE ? FOS_GAIN_ONE : share_q16) / 65536.0f,
                      false);
    pthread_mutex_unlock(&g_lock);
}

void fos_audio_player_keepalive(fos_audio_player_t *p, double seconds)
{
    if (p == NULL) return;
    pthread_mutex_lock(&g_lock);
    bool was = p->stream->deadline_us != 0 && now_us() >= p->stream->deadline_us;
    p->stream->deadline_us = seconds > 0 ? now_us() + (int64_t)(seconds * 1e6) : 0;
    if (was && (p->stream->mixer < 0 || !g_mixers[p->stream->mixer].running)) route_one_locked(p->stream);
    pthread_cond_broadcast(&g_work);
    pthread_mutex_unlock(&g_lock);
}

static uint64_t heard_frames_locked(const fos_audio_stream_t *s)
{
    if (s->mixer < 0 || !g_mixers[s->mixer].running) return s->taken;
    const mixer_t *mx = &g_mixers[s->mixer];
    int64_t played = (int64_t)mx->written - (int64_t)mx->delay;
    int64_t ahead = (int64_t)s->pos_end - played;
    if (ahead <= 0) return s->taken_end;
    return s->taken_end > (uint64_t)ahead ? s->taken_end - (uint64_t)ahead : 0;
}

double fos_audio_player_heard(fos_audio_player_t *p)
{
    if (p == NULL) return 0;
    pthread_mutex_lock(&g_lock);
    double heard = (double)heard_frames_locked(p->stream) / FOS_AUDIO_RATE;
    pthread_mutex_unlock(&g_lock);
    return heard;
}

void fos_audio_player_shift(fos_audio_player_t *p, double seconds)
{
    if (p == NULL) return;
    pthread_mutex_lock(&g_lock);
    double frames = (seconds < 0 ? -seconds : seconds) * FOS_AUDIO_RATE;
    int32_t count = frames > RING_FRAMES * 4.0 ? RING_FRAMES * 4 : (int32_t)frames;
    if (p->stream->slot >= 0) fos_mix_shift(&g_mix, p->stream->slot, seconds > 0 ? count : -count);
    pthread_cond_broadcast(&g_work);
    pthread_mutex_unlock(&g_lock);
}

void fos_audio_player_rate(fos_audio_player_t *p, uint32_t rate_q16)
{
    if (p == NULL) return;
    pthread_mutex_lock(&g_lock);
    if (p->stream->slot >= 0)
        fos_mix_trim(&g_mix, p->stream->slot, rate_q16 < 60000 ? 60000 : rate_q16 > 71000 ? 71000 : rate_q16);
    pthread_mutex_unlock(&g_lock);
}

bool fos_audio_player_settled(fos_audio_player_t *p)
{
    if (p == NULL) return false;
    pthread_mutex_lock(&g_lock);
    const fos_audio_stream_t *s = p->stream;
    const fos_mix_source_t *src = s->slot >= 0 ? &g_mix.source[s->slot] : NULL;
    bool settled = src != NULL && src->hold == 0 && src->skip == 0 && s->taken_at_us > 0 &&
                   now_us() - s->taken_at_us < FRESH_US;
    pthread_mutex_unlock(&g_lock);
    return settled;
}

double fos_audio_player_buffered(fos_audio_player_t *p)
{
    if (p == NULL) return 0;
    pthread_mutex_lock(&g_lock);
    double seconds = p->stream->slot >= 0 ? (double)fos_mix_buffered(&g_mix, p->stream->slot) / FOS_AUDIO_RATE : 0;
    pthread_mutex_unlock(&g_lock);
    return seconds;
}

void fos_audio_player_meta(fos_audio_player_t *p, fos_sound_meta_t *out)
{
    if (out == NULL) return;
    if (p == NULL) {
        memset(out, 0, sizeof(*out));
        return;
    }
    pthread_mutex_lock(&g_lock);
    *out = p->meta;
    pthread_mutex_unlock(&g_lock);
}

double fos_audio_player_duration(fos_audio_player_t *p)
{
    if (p == NULL) return -2;
    pthread_mutex_lock(&g_lock);
    double duration = p->duration;
    pthread_mutex_unlock(&g_lock);
    return duration;
}

fos_player_state_t fos_audio_player_state(fos_audio_player_t *p)
{
    if (p == NULL) return FOS_PLAYER_FAILED;
    pthread_mutex_lock(&g_lock);
    fos_audio_stream_t *s = p->stream;
    fos_player_state_t state;
    uint32_t count = s->slot >= 0 ? fos_mix_buffered(&g_mix, s->slot) : 0;
    if (s->expired) {
        state = FOS_PLAYER_STOPPED;
    } else if (p->exited && s->taken == 0 && count == 0) {
        state = p->exit_code != 0 || p->error[0] != '\0' ? FOS_PLAYER_FAILED : FOS_PLAYER_ENDED;
    } else if (s->taken == 0) {
        state = FOS_PLAYER_LOADING;
    } else if (s->producer_done && count == 0 && heard_frames_locked(s) >= s->taken) {
        state = FOS_PLAYER_ENDED;
    } else {
        state = FOS_PLAYER_PLAYING;
    }
    pthread_mutex_unlock(&g_lock);
    return state;
}

bool fos_audio_player_routed(fos_audio_player_t *p)
{
    if (p == NULL) return false;
    pthread_mutex_lock(&g_lock);
    bool routed = g_route[p->stream->kind] >= 0;
    pthread_mutex_unlock(&g_lock);
    return routed;
}

bool fos_audio_player_fresh(fos_audio_player_t *p)
{
    if (p == NULL) return false;
    pthread_mutex_lock(&g_lock);
    bool fresh = p->stream->taken_at_us > 0 && now_us() - p->stream->taken_at_us < FRESH_US;
    pthread_mutex_unlock(&g_lock);
    return fresh;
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
    p->stop = true;
    p->released = true;
    p->stream->held = false;
    close_locked(p->stream);
    /* Its thread stops ffmpeg (it looks every 100 ms) and frees it; one
     * that is done already is freed here. */
    bool exited = p->exited;
    if (exited) sweep_locked();
    pthread_cond_broadcast(&g_room);
    pthread_mutex_unlock(&g_lock);
    if (exited) free(p);
}

/* ------------------------------------------------ the mixer's settings */

void fos_audio_player_eq(fos_audio_player_t *p, float preamp_db, const float *band_db)
{
    if (p == NULL) return;
    fos_eq_t eq;
    memset(&eq, 0, sizeof(eq));
    eq.preamp_db = preamp_db;
    if (band_db != NULL) memcpy(eq.band_db, band_db, sizeof(eq.band_db));
    pthread_mutex_lock(&g_lock);
    if (p->stream->slot >= 0) fos_mix_eq(&g_mix, p->stream->slot, &eq);
    pthread_mutex_unlock(&g_lock);
}

void fos_audio_player_balance(fos_audio_player_t *p, float balance)
{
    if (p == NULL) return;
    pthread_mutex_lock(&g_lock);
    if (p->stream->slot >= 0) fos_mix_balance(&g_mix, p->stream->slot, balance);
    pthread_mutex_unlock(&g_lock);
}

void fos_audio_player_label(fos_audio_player_t *p, const char *label, bool background)
{
    if (p == NULL) return;
    pthread_mutex_lock(&g_lock);
    snprintf(p->stream->label, sizeof(p->stream->label), "%s", label ? label : "");
    p->stream->background = background;
    pthread_mutex_unlock(&g_lock);
}

void fos_audio_player_stop_at(fos_audio_player_t *p, int64_t epoch_ms)
{
    if (p == NULL) return;
    pthread_mutex_lock(&g_lock);
    if (!p->stream->expired) {
        p->stream->stop_at_ms = epoch_ms > 0 ? epoch_ms : 0;
        if (p->stream->slot >= 0) {
            if (p->stream->stop_at_ms == 0) fos_mix_fade(&g_mix, p->stream->slot, 1.0f);
            else stop_time_locked(p->stream, wall_ms());
        }
    }
    pthread_cond_broadcast(&g_work);
    pthread_mutex_unlock(&g_lock);
}

bool fos_audio_stop_source(const char *key, int fade_ms)
{
    bool found = false;
    if (key == NULL || key[0] == '\0') return false;
    pthread_mutex_lock(&g_lock);
    int64_t wall = wall_ms();
    for (fos_audio_stream_t *s = g_streams; s != NULL; s = s->next) {
        if (s->closed || s->tone || s->expired || strncmp(s->key, key, sizeof(s->key) - 1) != 0) continue;
        int64_t at = wall + (fade_ms > 0 ? fade_ms : 0);
        if (s->stop_at_ms == 0 || s->stop_at_ms > at) s->stop_at_ms = at;
        if (s->slot >= 0) stop_time_locked(s, wall);
        found = true;
    }
    pthread_cond_broadcast(&g_work);
    pthread_mutex_unlock(&g_lock);
    return found;
}

int fos_audio_levels(fos_audio_level_t *out, int max)
{
    int n = 0;
    pthread_mutex_lock(&g_lock);
    uint32_t below = UINT32_MAX;
    /* Newest first: each round the newest older than the last one taken. */
    while (n < max) {
        level_t *best = NULL;
        for (int i = 0; i < LEVELS_MAX; i++) {
            if (g_levels[i].key[0] == '\0' || g_levels[i].used >= below) continue;
            if (best == NULL || g_levels[i].used > best->used) best = &g_levels[i];
        }
        if (best == NULL) break;
        snprintf(out[n].key, sizeof(out[n].key), "%s", best->key);
        out[n].level = best->level;
        out[n].muted = best->muted;
        n++;
        below = best->used;
    }
    pthread_mutex_unlock(&g_lock);
    return n;
}

/* What the device still holds of what was taken for `s`: the frames between
 * the take and the speaker. */
static uint32_t device_delay_locked(const fos_audio_stream_t *s)
{
    if (s->mixer < 0 || !g_mixers[s->mixer].running) return 0;
    long delay = g_mixers[s->mixer].delay;
    return delay > 0 ? (uint32_t)delay : 0;
}

void fos_audio_player_analyse(fos_audio_player_t *p, float *bars, int nbars, float *wave, int nwave, float *peak)
{
    float none[2];
    if (peak == NULL) peak = none;
    pthread_mutex_lock(&g_lock);
    if (p == NULL || p->stream->slot < 0) {
        fos_mix_analyse(&g_mix, -1, 0, bars, nbars, wave, nwave, peak);
    } else {
        fos_mix_analyse(&g_mix, p->stream->slot, device_delay_locked(p->stream), bars, nbars, wave, nwave, peak);
    }
    pthread_mutex_unlock(&g_lock);
}

int fos_audio_sources(fos_audio_source_t *out, int max)
{
    int n = 0;
    int64_t now = now_us();
    pthread_mutex_lock(&g_lock);
    for (fos_audio_stream_t *s = g_streams; s != NULL && n < max; s = s->next) {
        if (s->closed || s->slot < 0 || s->tone) continue;
        fos_audio_source_t *o = &out[n++];
        memset(o, 0, sizeof(*o));
        const fos_mix_source_t *src = &g_mix.source[s->slot];
        snprintf(o->key, sizeof(o->key), "%s", s->key);
        snprintf(o->label, sizeof(o->label), "%s", s->label);
        o->kind = (uint8_t)s->source_kind;
        o->level = src->level;
        o->level_muted = src->level_muted;
        o->share = src->share;
        o->background = s->background;
        o->paused = !live_locked(s, now);
        o->sounding = s->taken_at_us > 0 && now - s->taken_at_us < FRESH_US;
        o->stop_at_ms = s->stop_at_ms;
        snprintf(o->title, sizeof(o->title), "%s", s->title);
        snprintf(o->artist, sizeof(o->artist), "%s", s->artist);
        snprintf(o->song, sizeof(o->song), "%s", s->song);
        snprintf(o->name, sizeof(o->name), "%s", s->name);
        fos_mix_analyse(&g_mix, s->slot, device_delay_locked(s), NULL, 0, NULL, 0, o->peak);
    }
    /* The recordings: heard nowhere, listed with their meter. */
    for (int i = 0; i < RECORDERS_MAX && n < max; i++) {
        const fos_audio_recorder_t *r = g_recorders[i];
        if (r == NULL || r->done || r->slot < 0) continue;
        fos_audio_source_t *o = &out[n++];
        memset(o, 0, sizeof(*o));
        snprintf(o->key, sizeof(o->key), "%s", r->key);
        o->kind = FOS_SOURCE_RECORD;
        o->level = 100;
        o->share = 1.0f;
        o->paused = r->paused;
        o->sounding = r->opened && !r->paused;
        fos_mix_analyse(&g_mix, r->slot, 0, NULL, 0, NULL, 0, o->peak);
    }
    pthread_mutex_unlock(&g_lock);
    return n;
}

/* --------------------------------------------------------- the inputs */

int fos_audio_inputs(fos_sound_input_t *out, int max)
{
    char cards[4096], pcm[4096];
    pthread_mutex_lock(&g_lock);
    bool test = g_test;
    if (test) {
        snprintf(cards, sizeof(cards), "%s", g_test_cards);
        snprintf(pcm, sizeof(pcm), "%s", g_test_pcm);
    }
    pthread_mutex_unlock(&g_lock);
    if (!test) {
        read_small_file("/proc/asound/cards", cards, sizeof(cards));
        read_small_file("/proc/asound/pcm", pcm, sizeof(pcm));
    }
    return fos_sound_parse_inputs(cards, pcm, out, max);
}

/* ------------------------------------------------------- the recordings */

static pid_t spawn_encoder(const char *const *argv, int *in_fd)
{
    int pi[2] = {-1, -1};
    pid_t pid = -1;
    if (g_spawn_lock) g_spawn_lock();
    if (pipe(pi) != 0) goto done;
    fcntl(pi[0], F_SETFD, FD_CLOEXEC);
    fcntl(pi[1], F_SETFD, FD_CLOEXEC);
    posix_spawn_file_actions_t actions;
    posix_spawnattr_t attr;
    posix_spawn_file_actions_init(&actions);
    posix_spawnattr_init(&attr);
    posix_spawn_file_actions_adddup2(&actions, pi[0], 0);
    posix_spawn_file_actions_addopen(&actions, 1, "/dev/null", O_WRONLY, 0);
    posix_spawn_file_actions_addopen(&actions, 2, "/dev/null", O_WRONLY, 0);
#if defined(__GLIBC__) && (__GLIBC__ > 2 || (__GLIBC__ == 2 && __GLIBC_MINOR__ >= 34))
    posix_spawn_file_actions_addclosefrom_np(&actions, 3);
#endif
    sigset_t none, defaults;
    sigemptyset(&none);
    sigemptyset(&defaults);
    sigaddset(&defaults, SIGPIPE);
    posix_spawnattr_setsigmask(&attr, &none);
    posix_spawnattr_setsigdefault(&attr, &defaults);
    posix_spawnattr_setflags(&attr, POSIX_SPAWN_SETSIGMASK | POSIX_SPAWN_SETSIGDEF);
    if (posix_spawnp(&pid, argv[0], &actions, &attr, (char *const *)argv, environ) != 0) pid = -1;
    posix_spawn_file_actions_destroy(&actions);
    posix_spawnattr_destroy(&attr);
done:
    if (pi[0] >= 0) close(pi[0]);
    if (pid < 0) {
        if (pi[1] >= 0) close(pi[1]);
    } else {
        *in_fd = pi[1];
    }
    if (g_spawn_unlock) g_spawn_unlock();
    return pid;
}

static bool write_all(int fd, const void *data, size_t len)
{
    const uint8_t *at = data;
    while (len > 0) {
        ssize_t n = write(fd, at, len);
        if (n < 0) {
            if (errno == EINTR) continue;
            return false;
        }
        at += n;
        len -= (size_t)n;
    }
    return true;
}

static void record_fail_locked(fos_audio_recorder_t *r, const char *text)
{
    if (r->error[0] == '\0') snprintf(r->error, sizeof(r->error), "%s", text);
}

static void *recorder_main(void *arg)
{
    fos_audio_recorder_t *r = arg;
    snd_pcm_t *pcm = NULL;
    const unsigned chunk = r->rate / 100;          /* 10 ms */
    int16_t *buf = malloc((size_t)RECORD_CHUNK_MAX * 2 * sizeof(int16_t));
    int16_t *stereo = malloc((size_t)RECORD_CHUNK_MAX * 2 * sizeof(int16_t));
    uint32_t phase = 0;
    int64_t next_us = 0;
    bool full = false;
    if (buf == NULL || stereo == NULL) {
        pthread_mutex_lock(&g_lock);
        record_fail_locked(r, "no memory to record");
        r->failed = true;
        pthread_mutex_unlock(&g_lock);
        goto end;
    }
    if (!g_test) {
        int rc = a_open(&pcm, r->device, SND_PCM_STREAM_CAPTURE, 0);
        if (rc >= 0) {
            rc = a_set_params(pcm, SND_PCM_FORMAT_S16_LE, SND_PCM_ACCESS_RW_INTERLEAVED, r->channels, r->rate, 1,
                              LATENCY_US);
            if (rc < 0) {
                a_close(pcm);
                pcm = NULL;
            }
        }
        if (pcm == NULL) {
            char text[160];
            snprintf(text, sizeof(text), "the microphone would not open: %s", a_strerror(rc));
            pthread_mutex_lock(&g_lock);
            record_fail_locked(r, text);
            r->failed = true;
            pthread_mutex_unlock(&g_lock);
            goto end;
        }
    }
    pthread_mutex_lock(&g_lock);
    r->opened = true;
    pthread_mutex_unlock(&g_lock);
    for (;;) {
        long got;
        if (g_test) {
            /* A test frame hears a 440 Hz tone at a quarter of full scale,
             * 10 ms every 10 ms by the clock. */
            int64_t now = now_us();
            if (next_us == 0) next_us = now;
            next_us += 10000;
            if (next_us > now) {
                struct timespec ts = {0, (long)(next_us - now) * 1000};
                nanosleep(&ts, NULL);
            }
            for (unsigned i = 0; i < chunk; i++) {
                float v = sinf((float)phase * 6.2831853f * 440.0f / (float)r->rate) * 8192.0f;
                phase++;
                for (unsigned c = 0; c < r->channels; c++) buf[i * r->channels + c] = (int16_t)v;
            }
            got = (long)chunk;
        } else {
            got = a_readi(pcm, buf, chunk);
            if (got < 0) {
                if (a_recover(pcm, (int)got, 1) < 0) {
                    pthread_mutex_lock(&g_lock);
                    record_fail_locked(r, "the microphone stopped");
                    pthread_mutex_unlock(&g_lock);
                    break;
                }
                continue;
            }
        }
        pthread_mutex_lock(&g_lock);
        bool stop = r->stop;
        bool paused = r->paused;
        uint32_t gain = r->gain_q16;
        uint64_t room = r->max_frames > r->frames ? r->max_frames - r->frames : 0;
        pthread_mutex_unlock(&g_lock);
        if (stop) break;
        if (paused || got <= 0) continue;
        if ((uint64_t)got > room) got = (long)room;
        size_t samples = (size_t)got * r->channels;
        for (size_t i = 0; i < samples; i++) {
            int64_t v = ((int64_t)buf[i] * gain) >> 16;
            buf[i] = (int16_t)(v > 32767 ? 32767 : v < -32768 ? -32768 : v);
        }
        if (!write_all(r->out_fd, buf, samples * sizeof(int16_t))) {
            full = errno == ENOSPC || errno == EDQUOT;
            pthread_mutex_lock(&g_lock);
            record_fail_locked(r, full ? "the frame's storage is full" : "the recording could not be written");
            pthread_mutex_unlock(&g_lock);
            break;
        }
        for (long i = 0; i < got; i++) {
            stereo[i * 2] = buf[i * r->channels];
            stereo[i * 2 + 1] = buf[i * r->channels + (r->channels > 1 ? 1 : 0)];
        }
        pthread_mutex_lock(&g_lock);
        if (r->slot >= 0) fos_mix_monitor(&g_mix, r->slot, stereo, (uint32_t)got);
        r->frames += (uint64_t)got;
        r->bytes += samples * sizeof(int16_t);
        bool ended = r->frames >= r->max_frames;
        pthread_mutex_unlock(&g_lock);
        if (ended) break;
    }
    if (pcm != NULL) a_close(pcm);
end:
    free(buf);
    free(stereo);
    /* The file made whole: the WAV's sizes, or the encoder's end. */
    if (r->wav && r->out_fd >= 0) {
        uint8_t head[FOS_WAV_HEADER_MAX];
        uint64_t data = r->bytes > 0xFFFFFFF0u ? 0xFFFFFFF0u : r->bytes;
        size_t n = fos_wav_header(head, r->rate, (uint8_t)r->channels, false, (uint32_t)data, (uint32_t)r->frames);
        if (pwrite(r->out_fd, head, n, 0) != (ssize_t)n) {
            pthread_mutex_lock(&g_lock);
            record_fail_locked(r, "the recording could not be written");
            pthread_mutex_unlock(&g_lock);
        }
        fsync(r->out_fd);
    }
    if (r->out_fd >= 0) close(r->out_fd);
    r->out_fd = -1;
    if (r->encoder > 0) {
        int status = 0;
        while (waitpid(r->encoder, &status, 0) < 0 && errno == EINTR) {
        }
        if (!WIFEXITED(status) || WEXITSTATUS(status) != 0) {
            pthread_mutex_lock(&g_lock);
            record_fail_locked(r, "the recording could not be encoded");
            pthread_mutex_unlock(&g_lock);
        }
        r->encoder = 0;
    }
    pthread_mutex_lock(&g_lock);
    if (r->slot >= 0) fos_mix_close(&g_mix, r->slot);
    r->slot = -1;
    if (r->frames == 0 && !r->failed && r->error[0] != '\0') r->failed = true;
    r->done = true;
    g_recording--;
    for (int i = 0; i < RECORDERS_MAX; i++) {
        if (g_recorders[i] == r) g_recorders[i] = NULL;
    }
    pthread_mutex_unlock(&g_lock);
    return NULL;
}

fos_audio_recorder_t *fos_audio_record_start(const char *device, const char *key, const char *path,
                                             const char *const *encoder_argv, unsigned rate, unsigned channels,
                                             double max_seconds, int gain_db)
{
    if (key == NULL || (encoder_argv == NULL && path == NULL)) return NULL;
    pthread_mutex_lock(&g_lock);
    bool off = g_microphone_off;
    int free_at = -1;
    for (int i = 0; i < RECORDERS_MAX; i++) {
        if (g_recorders[i] == NULL) {
            free_at = i;
            break;
        }
    }
    if (off) set_error("the microphone is off");
    else if (free_at < 0) set_error("too many recordings at once");
    pthread_mutex_unlock(&g_lock);
    if (off || free_at < 0) return NULL;
    if (!g_test && !alsa_load()) return NULL;
    fos_audio_recorder_t *r = calloc(1, sizeof(*r));
    if (r == NULL) return NULL;
    r->rate = rate < 8000 ? 8000 : rate > 48000 ? 48000 : rate;
    r->channels = channels == 2 ? 2 : 1;
    r->out_fd = -1;
    r->slot = -1;
    if (max_seconds <= 0) max_seconds = 300;
    if (max_seconds > 3600) max_seconds = 3600;
    r->max_frames = (uint64_t)(max_seconds * r->rate);
    r->gain_q16 = fos_input_gain_q16(gain_db);
    snprintf(r->device, sizeof(r->device), "%s", device ? device : "");
    snprintf(r->key, sizeof(r->key), "%s", key);
    r->history = malloc((size_t)HISTORY_FRAMES * 2 * sizeof(int16_t));
    if (r->history == NULL) {
        free(r);
        return NULL;
    }
    if (encoder_argv != NULL) {
        r->encoder = spawn_encoder(encoder_argv, &r->out_fd);
        if (r->encoder < 0) {
            pthread_mutex_lock(&g_lock);
            set_error("ffmpeg is not installed on this frame");
            pthread_mutex_unlock(&g_lock);
            free(r->history);
            free(r);
            return NULL;
        }
    } else {
        r->wav = true;
        r->out_fd = open(path, O_WRONLY | O_CREAT | O_TRUNC | O_CLOEXEC, 0644);
        uint8_t head[FOS_WAV_HEADER_MAX];
        size_t n = fos_wav_header(head, r->rate, (uint8_t)r->channels, false, 0, 0);
        if (r->out_fd < 0 || !write_all(r->out_fd, head, n)) {
            pthread_mutex_lock(&g_lock);
            set_error("the recording's file could not be made");
            pthread_mutex_unlock(&g_lock);
            if (r->out_fd >= 0) close(r->out_fd);
            free(r->history);
            free(r);
            return NULL;
        }
    }
    pthread_mutex_lock(&g_lock);
    mix_ready_locked();
    r->slot = fos_mix_open(&g_mix, key, FOS_SOURCE_RECORD, r->rate, r->meter_ring, RECORD_METER_RING, r->history,
                           HISTORY_FRAMES);
    r->gain_q16 = fos_input_gain_q16(gain_db);
    g_recording++;
    int at = -1;
    for (int i = 0; i < RECORDERS_MAX; i++) {
        if (g_recorders[i] == NULL) {
            g_recorders[i] = r;
            at = i;
            break;
        }
    }
    pthread_mutex_unlock(&g_lock);
    if (pthread_create(&r->thread, NULL, recorder_main, r) != 0) {
        pthread_mutex_lock(&g_lock);
        if (r->slot >= 0) fos_mix_close(&g_mix, r->slot);
        g_recording--;
        if (at >= 0) g_recorders[at] = NULL;
        set_error("the recording could not start");
        pthread_mutex_unlock(&g_lock);
        close(r->out_fd);
        if (r->encoder > 0) waitpid(r->encoder, NULL, 0);
        free(r->history);
        free(r);
        return NULL;
    }
    r->started = true;
    return r;
}

void fos_audio_record_pause(fos_audio_recorder_t *r, bool paused)
{
    if (r == NULL) return;
    pthread_mutex_lock(&g_lock);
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
              : !r->opened ? (r->failed ? FOS_RECORD_ERROR : FOS_RECORD_STARTING)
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
    uint64_t bytes = r->bytes + (r->wav ? 44 : 0);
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
    fos_mix_analyse(&g_mix, r != NULL && !r->done ? r->slot : -1, 0, bars, nbars, wave, nwave, peak);
    pthread_mutex_unlock(&g_lock);
}

void fos_audio_record_finish(fos_audio_recorder_t *r)
{
    if (r == NULL || !r->started) return;
    pthread_mutex_lock(&g_lock);
    r->stop = true;
    pthread_mutex_unlock(&g_lock);
    pthread_join(r->thread, NULL);
    r->started = false;
}

void fos_audio_record_free(fos_audio_recorder_t *r)
{
    if (r == NULL) return;
    fos_audio_record_finish(r);
    free(r->history);
    free(r);
}

void fos_audio_configure_input(bool microphone_off, int gain_db)
{
    pthread_mutex_lock(&g_lock);
    g_microphone_off = microphone_off;
    /* Off: every recording ends, its file made whole; its owner sees done.
     * The gain is every recording's at once. */
    for (int i = 0; i < RECORDERS_MAX; i++) {
        fos_audio_recorder_t *r = g_recorders[i];
        if (r == NULL) continue;
        r->gain_q16 = fos_input_gain_q16(gain_db);
        if (microphone_off) {
            r->stop = true;
            if (r->error[0] == '\0') snprintf(r->error, sizeof(r->error), "%s", "the microphone was turned off");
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

/* -------------------------------------------------------------- tests */

void fos_audio_test_inputs(const char *pcm_text)
{
    pthread_mutex_lock(&g_lock);
    snprintf(g_test_pcm, sizeof(g_test_pcm), "%s", pcm_text ? pcm_text : "");
    pthread_mutex_unlock(&g_lock);
}

void fos_audio_test_mode(const char *cards_text, const char *hdmi_connected_ports)
{
    pthread_mutex_lock(&g_lock);
    g_test = true;
    snprintf(g_test_cards, sizeof(g_test_cards), "%s", cards_text ? cards_text : "");
    snprintf(g_test_hdmi, sizeof(g_test_hdmi), "%s", hdmi_connected_ports ? hdmi_connected_ports : "");
    g_test_frames = 0;
    g_test_peak = 0;
    refresh_locked();
    pthread_mutex_unlock(&g_lock);
}

uint64_t fos_audio_test_frames(void)
{
    pthread_mutex_lock(&g_lock);
    uint64_t frames = g_test_frames;
    pthread_mutex_unlock(&g_lock);
    return frames;
}

int fos_audio_test_peak(void)
{
    pthread_mutex_lock(&g_lock);
    int peak = g_test_peak;
    g_test_peak = 0;
    pthread_mutex_unlock(&g_lock);
    return peak;
}
