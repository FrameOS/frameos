/* A Linux frame's sound: fos_audio_linux.h says what it is, docs/audio.md
 * why. Everything shared is under one lock (g_lock): the streams, the
 * outputs, the mixers' positions. A mixer holds it while it takes 10 ms from
 * each stream and mixes them (microseconds), never while it writes to ALSA. */
#define _GNU_SOURCE
#include "fos_audio_linux.h"

#include <dlfcn.h>
#include <errno.h>
#include <fcntl.h>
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

#include "fos_volume.h"

extern char **environ;

#define PERIOD_FRAMES 480                     /* 10 ms */
#define RING_FRAMES (FOS_AUDIO_RATE * 2)      /* 2 s a stream */
#define QUIET_CLOSE_US 3000000                /* a device quiet this long is closed */
#define REFRESH_US 5000000                    /* the outputs read again this often while something sounds */
#define FRESH_US 250000                       /* a stream the mixer took from this recently is heard now */
#define LATENCY_US 100000                     /* what ALSA holds ahead */
#define MIXERS_MAX 4
#define KILL_AFTER_US 1500000

/* ---------------------------------------------------------- the state */

struct fos_audio_stream {
    fos_audio_stream_t *next;
    int kind;
    uint32_t share_q16;
    bool paused;
    int64_t deadline_us;   /* heard only until then; 0 always */
    int16_t *ring;         /* RING_FRAMES stereo frames */
    uint32_t rd, count;
    uint64_t taken;        /* frames the mixer took */
    uint64_t taken_end;    /* ... as of its last take, */
    uint64_t pos_end;      /* ... which ends at this frame of its device */
    int64_t taken_at_us;   /* when the mixer last took some */
    int mixer;             /* the mixer it plays through, -1 none */
    int writers;           /* a player's thread writing into it */
    bool producer_done;    /* nothing more will be written */
    bool closed;           /* its owner let it go */
    bool tone;
    fos_tone_synth_t synth;
    /* A soundtrack moved to its picture (fos_av_look): */
    uint32_t hold;         /* frames of silence before it goes on */
    uint32_t skip;         /* frames to drop as they come */
    uint32_t rate_q16;     /* its pace, 65536 its own */
    uint32_t frac_q16;     /* where between two frames it is at another pace */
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
    pid_t pid;
    int out_fd, err_fd;
    bool stop, released, exited;
    int exit_code;
    double duration;
    char error[160];
};

static pthread_mutex_t g_lock = PTHREAD_MUTEX_INITIALIZER;
static pthread_cond_t g_room = PTHREAD_COND_INITIALIZER;
static pthread_cond_t g_work = PTHREAD_COND_INITIALIZER;
static fos_audio_stream_t *g_streams;
static fos_volume_t g_volume = {FOS_VOLUME_DEFAULT, false};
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
static char g_test_hdmi[8];
static uint64_t g_test_frames;
static int g_test_peak;

static int64_t now_us(void)
{
    struct timespec ts;
    clock_gettime(CLOCK_MONOTONIC, &ts);
    return (int64_t)ts.tv_sec * 1000000 + ts.tv_nsec / 1000;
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

#define SND_PCM_STREAM_PLAYBACK 0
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
    if (!a_open || !a_set_params || !a_writei || !a_recover || !a_delay || !a_close || !a_strerror) {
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
    char cards[4096];
    if (g_test) {
        snprintf(cards, sizeof(cards), "%s", g_test_cards);
    } else {
        read_small_file("/proc/asound/cards", cards, sizeof(cards));
    }
    fos_sound_output_t next[FOS_SOUND_OUTPUTS_MAX];
    int n = fos_sound_parse_cards(cards, next, FOS_SOUND_OUTPUTS_MAX);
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
    free(s);
}

/* Closed streams nobody writes into let go. Under g_lock. */
static void sweep_locked(void)
{
    for (fos_audio_stream_t **link = &g_streams; *link != NULL;) {
        fos_audio_stream_t *s = *link;
        if (s->closed && s->writers == 0) {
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
    return !s->closed && !s->paused && (s->deadline_us == 0 || now < s->deadline_us);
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

/* Up to a period of a stream's frames into `out`, at its pace: the frames
 * made in the high half of the answer, the stream's frames used in the low
 * half (a period at most 0.5% over itself fits in 16 bits). Under g_lock. */
static uint32_t take_frames(fos_audio_stream_t *s, int16_t *out)
{
    uint32_t n = 0;
    if (s->rate_q16 == 0 || s->rate_q16 == 65536) {
        s->frac_q16 = 0;
        while (n < PERIOD_FRAMES && s->count > 0) {
            uint32_t run = RING_FRAMES - s->rd;
            if (run > s->count) run = s->count;
            if (run > PERIOD_FRAMES - n) run = PERIOD_FRAMES - n;
            memcpy(out + n * 2, s->ring + s->rd * 2, (size_t)run * 2 * sizeof(int16_t));
            s->rd = (s->rd + run) % RING_FRAMES;
            s->count -= run;
            n += run;
        }
        return (n << 16) | n;
    }
    /* Another pace: each frame made between two of the stream's, by where it falls. */
    uint64_t at = s->frac_q16;
    while (n < PERIOD_FRAMES) {
        uint32_t i = (uint32_t)(at >> 16);
        if (i + 1 >= s->count) break;
        const int16_t *a = s->ring + ((s->rd + i) % RING_FRAMES) * 2;
        const int16_t *b = s->ring + ((s->rd + i + 1) % RING_FRAMES) * 2;
        int32_t f = (int32_t)(at & 0xffff);
        out[n * 2] = (int16_t)(a[0] + (((int32_t)b[0] - a[0]) * f >> 16));
        out[n * 2 + 1] = (int16_t)(a[1] + (((int32_t)b[1] - a[1]) * f >> 16));
        at += s->rate_q16;
        n++;
    }
    uint32_t used = (uint32_t)(at >> 16);
    if (used > s->count) used = s->count;
    s->rd = (s->rd + used) % RING_FRAMES;
    s->count -= used;
    s->frac_q16 = (uint32_t)(at & 0xffff);
    return (n << 16) | used;
}

static void *mixer_main(void *arg)
{
    const int m = (int)(intptr_t)arg;
    mixer_t *mx = &g_mixers[m];
    static __thread int32_t acc[PERIOD_FRAMES * FOS_AUDIO_CHANNELS];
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
                if (s->mixer == m && live_locked(s, now) && (s->tone || s->count > 0)) wanted = true;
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
        bool has_streams = false, any = false;
        memset(acc, 0, sizeof(acc));
        for (fos_audio_stream_t *s = g_streams; s != NULL; s = s->next) {
            if (s->mixer != m || s->closed) continue;
            has_streams = true;
            if (!live_locked(s, now)) continue;
            uint32_t n = 0;
            if (s->tone) {
                n = fos_tone_synth_run(&s->synth, tmp, PERIOD_FRAMES);
                if (n == 0) {
                    s->producer_done = true;
                    s->closed = true; /* a tone is nobody's to close */
                }
            } else if (s->hold > 0) {
                /* Held back for its picture: silence, and nothing of it heard. */
                s->hold = s->hold > PERIOD_FRAMES ? s->hold - PERIOD_FRAMES : 0;
                any = true;
                continue;
            } else {
                if (s->skip > 0) {
                    uint32_t drop = s->skip < s->count ? s->skip : s->count;
                    s->rd = (s->rd + drop) % RING_FRAMES;
                    s->count -= drop;
                    s->skip -= drop;
                    s->taken += drop;
                    s->taken_end += drop;
                }
                uint32_t used = take_frames(s, tmp);
                n = used >> 16;
                used &= 0xffff;
                s->taken += used;
            }
            if (n == 0) continue;
            fos_sound_mix_into(acc, tmp, (size_t)n * 2, fos_volume_effective_q16(g_volume, s->share_q16));
            if (s->tone) s->taken += n;
            s->taken_end = s->taken;
            s->pos_end = mx->written + n;
            s->taken_at_us = now;
            any = true;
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
        fos_sound_clip(acc, out, PERIOD_FRAMES * FOS_AUDIO_CHANNELS);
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
    g_volume.volume = volume > FOS_VOLUME_MAX ? FOS_VOLUME_MAX : volume;
    g_volume.muted = muted;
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

static fos_audio_stream_t *stream_new_locked(fos_sound_kind_t kind, uint32_t share_q16, bool paused, bool tone)
{
    fos_audio_stream_t *s = calloc(1, sizeof(*s));
    if (s == NULL) return NULL;
    if (!tone) {
        s->ring = malloc((size_t)RING_FRAMES * FOS_AUDIO_CHANNELS * sizeof(int16_t));
        if (s->ring == NULL) {
            free(s);
            return NULL;
        }
    }
    s->kind = kind == FOS_SOUND_MEDIA ? FOS_SOUND_MEDIA : FOS_SOUND_FEEDBACK;
    s->share_q16 = share_q16 > FOS_GAIN_ONE ? FOS_GAIN_ONE : share_q16;
    s->paused = paused;
    s->rate_q16 = 65536;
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

fos_audio_stream_t *fos_audio_stream_open(fos_sound_kind_t kind, uint32_t share_q16, bool paused)
{
    pthread_mutex_lock(&g_lock);
    fos_audio_stream_t *s = stream_new_locked(kind, share_q16, paused, false);
    pthread_mutex_unlock(&g_lock);
    return s;
}

size_t fos_audio_stream_write(fos_audio_stream_t *s, const int16_t *frames, size_t count, int timeout_ms)
{
    if (s == NULL || frames == NULL) return 0;
    size_t done = 0;
    int64_t until = now_us() + (int64_t)timeout_ms * 1000;
    pthread_mutex_lock(&g_lock);
    while (done < count && !s->closed) {
        uint32_t room = RING_FRAMES - s->count;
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
        uint32_t wr = (s->rd + s->count) % RING_FRAMES;
        uint32_t run = RING_FRAMES - wr;
        if (run > room) run = room;
        if (run > count - done) run = (uint32_t)(count - done);
        memcpy(s->ring + wr * 2, frames + done * 2, (size_t)run * 2 * sizeof(int16_t));
        s->count += run;
        done += run;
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
    s->closed = true;
    sweep_locked();
    pthread_cond_broadcast(&g_room);
    pthread_mutex_unlock(&g_lock);
}

bool fos_audio_tone(const uint16_t *hz, const uint16_t *ms, int count)
{
    pthread_mutex_lock(&g_lock);
    if (g_tone != NULL) {
        g_tone->closed = true;
        g_tone = NULL;
        sweep_locked();
    }
    fos_audio_stream_t *s = stream_new_locked(FOS_SOUND_FEEDBACK, FOS_GAIN_ONE, false, true);
    bool heard = false;
    if (s != NULL) {
        fos_tone_synth_init(&s->synth, hz, ms, count, FOS_AUDIO_RATE);
        heard = s->mixer >= 0;
        if (!heard) {
            s->closed = true;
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
    char text[256];
    size_t n = len < sizeof(text) - 1 ? len : sizeof(text) - 1;
    memcpy(text, line, n);
    text[n] = '\0';
    double duration = fos_sound_parse_duration(text);
    pthread_mutex_lock(&g_lock);
    if (duration > -2) {
        if (p->duration <= -2) p->duration = duration;
    } else if (strstr(text, "Input #") == NULL && strncmp(text, "  ", 2) != 0 && strstr(text, "Output #") == NULL &&
               strstr(text, "Stream mapping") == NULL && strstr(text, "Press [q]") == NULL) {
        /* ffmpeg's own words, not the dump of what it reads: the reason it failed. */
        snprintf(p->error, sizeof(p->error), "%s", text);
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
    bool out_open = true, err_open = true;
    int64_t kill_at = 0;
    bool killed_hard = false;
    while (out_open || err_open) {
        bool stop;
        pthread_mutex_lock(&g_lock);
        stop = p->stop;
        pthread_mutex_unlock(&g_lock);
        if (stop) {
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
    close(p->err_fd);
    int status = 0;
    int64_t give_up = now_us() + 3 * KILL_AFTER_US;
    for (;;) {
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
    p->exit_code = WIFEXITED(status) ? WEXITSTATUS(status) : -1;
    p->stream->producer_done = true;
    p->stream->writers--;
    bool released = p->released;
    if (released) {
        p->stream->closed = true;
        sweep_locked();
    }
    pthread_mutex_unlock(&g_lock);
    if (released) free(p);
    return NULL;
}

fos_audio_player_t *fos_audio_player_start(const char *const *argv, fos_sound_kind_t kind, uint32_t share_q16,
                                           bool paused)
{
    if (argv == NULL || argv[0] == NULL) return NULL;
    fos_audio_player_t *p = calloc(1, sizeof(*p));
    if (p == NULL) return NULL;
    p->duration = -2;
    p->stream = fos_audio_stream_open(kind, share_q16, paused);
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
        kill(p->pid, SIGKILL);
        waitpid(p->pid, NULL, 0);
        close(p->out_fd);
        close(p->err_fd);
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
    p->stream->share_q16 = share_q16 > FOS_GAIN_ONE ? FOS_GAIN_ONE : share_q16;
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
    uint32_t count = frames > RING_FRAMES * 4.0 ? RING_FRAMES * 4u : (uint32_t)frames;
    if (seconds > 0) {
        p->stream->hold = count;
        p->stream->skip = 0;
    } else {
        p->stream->skip = count;
        p->stream->hold = 0;
    }
    pthread_cond_broadcast(&g_work);
    pthread_mutex_unlock(&g_lock);
}

void fos_audio_player_rate(fos_audio_player_t *p, uint32_t rate_q16)
{
    if (p == NULL) return;
    pthread_mutex_lock(&g_lock);
    p->stream->rate_q16 = rate_q16 < 60000 ? 60000 : rate_q16 > 71000 ? 71000 : rate_q16;
    pthread_mutex_unlock(&g_lock);
}

bool fos_audio_player_settled(fos_audio_player_t *p)
{
    if (p == NULL) return false;
    pthread_mutex_lock(&g_lock);
    const fos_audio_stream_t *s = p->stream;
    bool settled = s->hold == 0 && s->skip == 0 && s->taken_at_us > 0 && now_us() - s->taken_at_us < FRESH_US;
    pthread_mutex_unlock(&g_lock);
    return settled;
}

double fos_audio_player_buffered(fos_audio_player_t *p)
{
    if (p == NULL) return 0;
    pthread_mutex_lock(&g_lock);
    double seconds = (double)p->stream->count / FOS_AUDIO_RATE;
    pthread_mutex_unlock(&g_lock);
    return seconds;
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
    if (p->exited && s->taken == 0 && s->count == 0) {
        state = p->exit_code != 0 || p->error[0] != '\0' ? FOS_PLAYER_FAILED : FOS_PLAYER_ENDED;
    } else if (s->taken == 0) {
        state = FOS_PLAYER_LOADING;
    } else if (s->producer_done && s->count == 0 && heard_frames_locked(s) >= s->taken) {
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
    p->stream->closed = true;
    /* Its thread stops ffmpeg (it looks every 100 ms) and frees it; one
     * that is done already is freed here. */
    bool exited = p->exited;
    if (exited) sweep_locked();
    pthread_cond_broadcast(&g_room);
    pthread_mutex_unlock(&g_lock);
    if (exited) free(p);
}

/* -------------------------------------------------------------- tests */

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
