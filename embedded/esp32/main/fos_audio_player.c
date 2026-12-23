#include "fos_audio_player.h"

#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/stat.h>
#include <sys/time.h>

#include "freertos/FreeRTOS.h"
#include "freertos/idf_additions.h"
#include "freertos/semphr.h"
#include "freertos/task.h"

#include "esp_heap_caps.h"
#include "sdkconfig.h"
#if CONFIG_PM_ENABLE
#include "esp_pm.h"
#endif
#include "esp_timer.h"
#include "nvs.h"

#include "fos_assets.h"
#include "fos_assets_path.h"
#include "fos_audio_net.h"
#include "fos_audio_pcm.h"
#include "fos_audio_ring.h"
#include "fos_audio_stream.h"
#include "fos_buzzer.h"
#include "fos_buzzer_pcm.h"
#include "fos_codec.h"
#include "fos_config.h"
#include "fos_id3.h"
#include "fos_mic.h"
#include "fos_netguard.h"
#include "fos_piezo.h"
#include "fos_scenes.h"
#include "fos_volume.h"
#include "fos_wav_read.h"
#include "fos_mp3.h"

#define OUTPUT 0                 /* the speaker or the buzzer: the one output an ESP32 has */
#define COMPRESSED_BYTES 65536   /* a sound's bytes read ahead: 4 s of a 128 kbps radio */
#define PCM_FRAMES 16384         /* a source's PCM in the mixer: 0.37 s at 44.1 kHz */
#define HISTORY_FRAMES 4608      /* what was heard: the peak's 1024 frames behind the codec's 3584 */
#define MONITOR_HISTORY 1024     /* a recording's: heard as it comes, no codec between */
#define STOP_FADE_MS 2000        /* a sound with a stop time fades out over this (fos_audio_linux.c's) */
#define FEEDBACK_FRAMES 2048     /* the buzzer's notes in the mix */
#define MP3_IN_BYTES 8192        /* the decoder's window: a few frames */
#define DEFAULT_RATE 44100
#define IDLE_END_US (3 * 1000000LL) /* nothing heard this long: the codec's stream ends, the amplifier off */
#define DECODE_BUDGET_US 8000    /* a pass's decoding at most, then the codec's buffers again */
#define READ_PIECE 2048
#define RETRIES_MAX 6            /* a radio dropped: tried again this many times */
#define TONE_AMPLITUDE 6000

/* ------------------------------------------------------------- a reader */

/* A reader is its task's: it holds its own ring and connection and frees
 * them as it ends. Its sound lets go of it by setting `cancel` (under the
 * lock) and forgetting it; everything a reader writes into its sound it
 * writes under the lock, after checking `cancel`. */
typedef struct source source_t;

typedef struct {
    source_t *sound;
    volatile bool cancel;
    volatile bool done;       /* no more bytes will come */
    volatile bool failed;
    char url[FOS_AUDIO_URL_MAX]; /* or the path */
    char storage[16];
    bool file;
    long long from;           /* the byte to start at */
    uint32_t wav_skip;        /* a WAV's data bytes to pass over (a seek) */
    fos_audio_ring_t ring;
    uint8_t *ring_buf;
    fos_audio_conn_t *conn;
    fos_audio_icy_t *icy;
    uint32_t reconnects;
} reader_t;

struct source {
    bool used;
    int32_t id;
    char scene[FOS_PLAYER_KEY_MAX];
    char key[FOS_PLAYER_KEY_MAX];
    char source[FOS_MIX_KEY_MAX];
    char src[FOS_AUDIO_URL_MAX];
    char storage[16];
    /* What its app says. */
    bool loop, paused, background, muted, eq_on;
    float share, balance;
    fos_eq_t eq;
    /* Where it is. */
    fos_play_state_t state;
    char error[96];
    bool stopped;             /* Stop on the frame page, or its stop time: the same src stays stopped */
    int64_t stop_at_ms;       /* stopAt: it stops then (ms since 1970), faded out before; 0 never */
    int64_t started_at;
    double start_s;           /* seconds the reader started at */
    reader_t *reader;
    fos_audio_pace_t pace;
    /* What it is. */
    fos_audio_codec_t codec;
    fos_wav_info_t wav;
    uint32_t data_left;       /* a WAV's data bytes still to decode */
    bool live;
    long long length;         /* its bytes after the reader's start (no tag), -1 unknown */
    int bitrate;
    uint32_t rate;
    int channels;
    char title[128], artist[128], album[128], stream[256], name[96];
    /* The decoder. */
    mp3dec_t *mp3;
    uint8_t *in;
    size_t in_len;
    int slot;                 /* in the mixer, -1 until its first frames */
    int16_t *pcm;
    int16_t *history;
    uint8_t level;
    bool level_muted;
    uint32_t stalls;
    uint8_t away_looks;       /* passes its scene did not show, in a row */
};

static SemaphoreHandle_t s_lock = NULL;
static TaskHandle_t s_task = NULL;
static fos_mix_t *s_mix = NULL;
/* In PSRAM, made at the first sound or recording: nothing of the player is
 * in internal RAM until then, and only the codec's DMA buffers after. */
static source_t *s_sounds = NULL;
static int32_t s_next_id = 1;
static uint32_t s_rate = 0;           /* the output's stream now, 0 off */
static uint32_t s_behind = 0;         /* mix frames the output holds, not heard yet */
/* The buzzer's shaping while it is the output, NULL for the codec's speaker. */
static fos_piezo_t *s_piezo = NULL;
static uint32_t s_filled = 0;
static uint32_t s_late = 0;           /* buffers the speaker played before the player filled them */
static int64_t s_heard_at = 0;        /* the last time anything sounded */
static int s_feedback = -1;
static int16_t *s_feedback_ring = NULL;
/* The frame's own signals' level, read from NVS on the task that starts the
 * player (ensure_started): the player's stack is in PSRAM, and a read of the
 * flash, which turns the cache off, aborts on such a stack. */
static uint8_t s_feedback_level = 100;
static bool s_feedback_muted = false;
static volatile uint32_t s_tone_hz = 0;
static volatile uint32_t s_tone_missed = 0; /* a note no buffer has had yet: a click may end between two */
static uint32_t s_tone_phase = 0;
static int64_t s_decode_us = 0, s_decode_frames = 0;
#define PCMBUF_SAMPLES (MINIMP3_MAX_SAMPLES_PER_FRAME * 2) /* stereo samples: 2304 frames */
static int16_t *s_mixbuf = NULL;      /* FOS_CODEC_STREAM_SAMPLES stereo frames */
static int16_t *s_pcmbuf = NULL;      /* PCMBUF_SAMPLES */
static int16_t *s_monitor_buf = NULL; /* 512 stereo frames of a recording */
#if CONFIG_PM_ENABLE
/* The CPU at its full clock while it decodes: a waiting S3 runs at 80 MHz
 * (fos_cpu.c), where an MP3 is a third of a core. */
static esp_pm_lock_handle_t s_pm = NULL;
#endif

static void lock(void)
{
    xSemaphoreTake(s_lock, portMAX_DELAY);
}

static void unlock(void)
{
    xSemaphoreGive(s_lock);
}

static void *psram(size_t bytes)
{
    return heap_caps_malloc(bytes, MALLOC_CAP_SPIRAM | MALLOC_CAP_8BIT);
}

/* --------------------------------------------------------- the owner's level */

/* An NVS key of 15 characters at most for a source's key: its FNV-1a. */
static void level_key(const char *source, char out[12])
{
    uint32_t h = 2166136261u;
    for (const char *p = source; *p; p++) h = (h ^ (uint8_t)*p) * 16777619u;
    snprintf(out, 12, "l%08lx", (unsigned long)h);
}

static void level_load(const char *source, uint8_t *level, bool *muted)
{
    *level = 100;
    *muted = false;
    nvs_handle_t nvs;
    if (nvs_open("fos_sound", NVS_READONLY, &nvs) != ESP_OK) return;
    char key[12];
    level_key(source, key);
    uint8_t v;
    if (nvs_get_u8(nvs, key, &v) == ESP_OK) {
        *level = (uint8_t)((v & 0x7F) > 100 ? 100 : (v & 0x7F));
        *muted = (v & 0x80) != 0;
    }
    nvs_close(nvs);
}

static void level_save(const char *source, uint8_t level, bool muted)
{
    nvs_handle_t nvs;
    if (nvs_open("fos_sound", NVS_READWRITE, &nvs) != ESP_OK) return;
    char key[12];
    level_key(source, key);
    nvs_set_u8(nvs, key, (uint8_t)(level | (muted ? 0x80 : 0)));
    nvs_commit(nvs);
    nvs_close(nvs);
}

/* ---------------------------------------------------------------- readers */

/* Its sound learned something (under the lock, if it still has the reader). */
static bool tell(reader_t *r, void (*what)(source_t *, void *), void *arg)
{
    lock();
    bool kept = !r->cancel && r->sound != NULL;
    if (kept) what(r->sound, arg);
    unlock();
    return kept;
}

static void tell_error(source_t *s, void *arg)
{
    snprintf(s->error, sizeof(s->error), "%s", (const char *)arg);
}

typedef struct {
    fos_audio_codec_t codec;
    bool live;
    long long length;
    int bitrate;
    const char *name;
    const fos_wav_info_t *wav;
    const fos_id3_info_t *id3;
    const char *stream;
} facts_t;

static void tell_facts(source_t *s, void *arg)
{
    const facts_t *f = arg;
    if (f->codec) s->codec = f->codec;
    s->live = f->live;
    s->length = f->length;
    if (f->bitrate) s->bitrate = f->bitrate;
    if (f->name && f->name[0]) snprintf(s->name, sizeof(s->name), "%s", f->name);
    if (f->wav) {
        s->wav = *f->wav;
        s->data_left = f->wav->data_len;
        s->rate = f->wav->rate;
        s->channels = f->wav->channels;
    }
    if (f->id3) {
        if (f->id3->title[0]) snprintf(s->title, sizeof(s->title), "%s", f->id3->title);
        if (f->id3->artist[0]) snprintf(s->artist, sizeof(s->artist), "%s", f->id3->artist);
        if (f->id3->album[0]) snprintf(s->album, sizeof(s->album), "%s", f->id3->album);
    }
    if (f->stream) snprintf(s->stream, sizeof(s->stream), "%s", f->stream);
}

/* Bytes into the reader's ring, waiting for room. False when it was let go. */
static bool put(reader_t *r, const uint8_t *data, size_t len)
{
    while (len > 0) {
        if (r->cancel) return false;
        uint32_t n = fos_audio_ring_write(&r->ring, data, (uint32_t)len);
        data += n;
        len -= n;
        if (len > 0) vTaskDelay(pdMS_TO_TICKS(40));
    }
    return true;
}

typedef struct {
    reader_t *r;
    FILE *file;
    uint8_t buf[READ_PIECE];
} source_io_t;

/* The next bytes of the body (ICY metadata taken out and read). */
static int next_bytes(source_io_t *io)
{
    reader_t *r = io->r;
    if (io->file) return (int)fread(io->buf, 1, sizeof(io->buf), io->file);
    for (;;) {
        int got = fos_audio_net_read(r->conn, io->buf, sizeof(io->buf));
        if (got <= 0) return got;
        uint32_t titles = r->icy->titles;
        size_t audio = fos_audio_icy_feed(r->icy, io->buf, (size_t)got);
        if (r->icy->titles != titles) {
            facts_t f = {.codec = FOS_AUDIO_CODEC_UNKNOWN, .live = true, .length = -1, .stream = r->icy->title};
            tell(r, tell_facts, &f);
        }
        if (audio > 0) return (int)audio;
    }
}

static bool open_url(reader_t *r, char *error, size_t error_len, facts_t *facts)
{
    char url[FOS_AUDIO_URL_MAX];
    snprintf(url, sizeof(url), "%s", r->url);
    /* A playlist names the stream: followed twice at most. */
    for (int hops = 0; hops < 3; hops++) {
        if (!fos_audio_net_open(r->conn, url, r->from, &r->cancel, error, error_len)) return false;
        fos_audio_http_head_t *head = &r->conn->head;
        fos_audio_codec_t codec = fos_audio_codec_of_type(head->content_type);
        if (codec == FOS_AUDIO_CODEC_UNKNOWN) codec = fos_audio_codec_of_path(url);
        if (codec != FOS_AUDIO_CODEC_PLAYLIST && codec != FOS_AUDIO_CODEC_HLS) {
            /* A radio that drops is opened again at its stream: its
             * playlist is read into the ring, which holds sound by then. */
            if (hops > 0) snprintf(r->url, sizeof(r->url), "%s", url);
            fos_audio_icy_init(r->icy, head->metaint);
            facts->codec = codec;
            facts->bitrate = head->bitrate_kbps;
            facts->length = head->content_length > 0 ? head->content_length : -1;
            facts->live = head->content_length <= 0;
            facts->name = head->name;
            return true;
        }
        /* The playlist's text, 8 KB at most, read into the ring's buffer. */
        size_t len = 0;
        while (len < 8192 && !r->cancel) {
            int got = fos_audio_net_read(r->conn, r->ring_buf + len, 8192 - len);
            if (got <= 0) break;
            len += (size_t)got;
        }
        fos_audio_net_close(r->conn);
        char next[FOS_AUDIO_URL_MAX];
        fos_playlist_t kind = fos_audio_playlist_first((const char *)r->ring_buf, len, url, next, sizeof(next));
        if (kind == FOS_PLAYLIST_HLS || codec == FOS_AUDIO_CODEC_HLS) {
            snprintf(error, error_len, "an HLS stream, which this frame does not play");
            return false;
        }
        if (kind != FOS_PLAYLIST_URL) {
            snprintf(error, error_len, "a playlist with no stream in it");
            return false;
        }
        snprintf(url, sizeof(url), "%s", next);
    }
    snprintf(error, error_len, "a playlist of playlists");
    return false;
}

static bool open_file(reader_t *r, char *error, size_t error_len, facts_t *facts, FILE **out)
{
    char rel[FOS_ASSETS_FULL_PATH_MAX];
    if (!fos_assets_sanitize_path(r->url, rel, sizeof(rel))) {
        snprintf(error, error_len, "not a path in the assets");
        return false;
    }
    if (!fos_assets_use_storage(r->storage[0] ? r->storage : NULL) || !fos_assets_available()) {
        fos_assets_use_storage(NULL);
        snprintf(error, error_len, "no such storage on this frame");
        return false;
    }
    char path[FOS_ASSETS_FULL_PATH_MAX + 32];
    fos_assets_full_path(path, sizeof(path), rel);
    fos_assets_use_storage(NULL);
    FILE *f = fopen(path, "rb");
    if (!f) {
        snprintf(error, error_len, "no such file");
        return false;
    }
    struct stat st;
    long long size = fstat(fileno(f), &st) == 0 ? (long long)st.st_size : -1;
    if (r->from > 0 && fseek(f, (long)r->from, SEEK_SET) != 0) r->from = 0;
    setvbuf(f, NULL, _IOFBF, 4096);
    facts->codec = fos_audio_codec_of_path(rel);
    facts->length = size > r->from ? size - r->from : -1;
    facts->live = false;
    *out = f;
    return true;
}

static void reader_task(void *arg)
{
    reader_t *r = arg;
    char error[160] = "";
    source_io_t *io = heap_caps_calloc(1, sizeof(source_io_t), MALLOC_CAP_INTERNAL | MALLOC_CAP_8BIT);
    if (io == NULL) {
        r->failed = true;
        goto out;
    }
    io->r = r;
    bool first = true;
    for (;;) {
        facts_t facts = {.length = -1};
        bool opened = r->file ? open_file(r, error, sizeof(error), &facts, &io->file)
                              : open_url(r, error, sizeof(error), &facts);
        if (!opened) {
            if (!r->file && !first && r->reconnects++ < RETRIES_MAX && !r->cancel) {
                vTaskDelay(pdMS_TO_TICKS(1000u << (r->reconnects < 4 ? r->reconnects : 4)));
                continue;
            }
            r->failed = true;
            tell(r, tell_error, error);
            break;
        }
        /* The head of the sound: what it is, past an ID3 tag, a WAV's header. */
        int got = next_bytes(io);
        if (got <= 0) {
            snprintf(error, sizeof(error), "nothing came");
            r->failed = true;
            tell(r, tell_error, error);
            break;
        }
        size_t len = (size_t)got;
        if (first) {
            fos_audio_codec_t sniffed = fos_audio_codec_sniff(io->buf, len);
            if (sniffed != FOS_AUDIO_CODEC_UNKNOWN) facts.codec = sniffed;
            uint32_t tag = fos_id3_tag_len(io->buf, len);
            if (tag > 0) {
                /* Its text from what came; the rest of it (a cover) read past. */
                fos_id3_info_t *id3 = heap_caps_calloc(1, sizeof(*id3), MALLOC_CAP_8BIT);
                if (id3 && fos_id3_read(io->buf, len, id3)) {
                    facts.id3 = id3;
                }
                if (facts.length > 0) facts.length -= tag;
                size_t skip = tag;
                while (skip >= len && !r->cancel) {
                    skip -= len;
                    got = next_bytes(io);
                    if (got <= 0) break;
                    len = (size_t)got;
                }
                if (got > 0 && skip < len) {
                    memmove(io->buf, io->buf + skip, len - skip);
                    len -= skip;
                } else {
                    len = 0;
                }
                if (facts.codec == FOS_AUDIO_CODEC_UNKNOWN) facts.codec = FOS_AUDIO_CODEC_MP3;
                tell(r, tell_facts, &facts);
                facts.id3 = NULL;
                free(id3);
            }
            if (facts.codec == FOS_AUDIO_CODEC_WAV) {
                fos_wav_info_t wav;
                int read = fos_wav_parse(io->buf, len, &wav);
                if (read != 1 || wav.data_offset > len) {
                    snprintf(error, sizeof(error), read < 0 ? "a WAV this frame does not play" : "a WAV with a long header");
                    r->failed = true;
                    tell(r, tell_error, error);
                    break;
                }
                if (wav.format == FOS_WAV_FORMAT_IMA_ADPCM &&
                    (wav.block_align > MP3_IN_BYTES || wav.samples_per_block * 2 > PCMBUF_SAMPLES)) {
                    snprintf(error, sizeof(error), "an IMA ADPCM WAV with blocks too big");
                    r->failed = true;
                    tell(r, tell_error, error);
                    break;
                }
                uint32_t skip = r->wav_skip;
                if (wav.data_len != 0xFFFFFFFFu) skip = skip < wav.data_len ? skip : wav.data_len;
                if (wav.data_len != 0xFFFFFFFFu) wav.data_len -= skip;
                facts.wav = &wav;
                if (facts.length > 0) facts.length -= wav.data_offset;
                memmove(io->buf, io->buf + wav.data_offset, len - wav.data_offset);
                len -= wav.data_offset;
                if (skip > 0 && io->file) {
                    fseek(io->file, (long)(wav.data_offset + skip), SEEK_SET);
                    len = 0;
                } else {
                    /* Over the network: what is skipped is read and dropped. */
                    while (skip > 0 && !r->cancel) {
                        if (len > skip) {
                            memmove(io->buf, io->buf + skip, len - skip);
                            len -= skip;
                            skip = 0;
                            break;
                        }
                        skip -= (uint32_t)len;
                        got = next_bytes(io);
                        if (got <= 0) break;
                        len = (size_t)got;
                    }
                    if (skip > 0) len = 0;
                }
                tell(r, tell_facts, &facts);
                facts.wav = NULL;
            } else if (facts.codec != FOS_AUDIO_CODEC_MP3) {
                snprintf(error, sizeof(error), "%s",
                         facts.codec == FOS_AUDIO_CODEC_AAC ? "an AAC stream: this frame plays MP3 and WAV"
                                                            : "not a sound this frame plays (MP3 or WAV)");
                r->failed = true;
                tell(r, tell_error, error);
                break;
            } else {
                tell(r, tell_facts, &facts);
            }
            first = false;
        }
        bool ok = put(r, io->buf, len);
        while (ok) {
            got = next_bytes(io);
            if (got <= 0) break;
            ok = put(r, io->buf, (size_t)got);
            r->reconnects = 0;
        }
        if (io->file) {
            fclose(io->file);
            io->file = NULL;
            break;
        }
        fos_audio_net_close(r->conn);
        if (!ok || r->cancel) break;
        /* A radio that dropped: again, from where it is (a file over HTTP
         * from its next byte). */
        if (got < 0 && !facts.live) {
            snprintf(error, sizeof(error), "the download stopped");
            r->failed = true;
            tell(r, tell_error, error);
            break;
        }
        if (facts.live) {
            if (r->reconnects++ >= RETRIES_MAX) {
                snprintf(error, sizeof(error), "the stream stopped");
                r->failed = true;
                tell(r, tell_error, error);
                break;
            }
            vTaskDelay(pdMS_TO_TICKS(1000u << (r->reconnects < 4 ? r->reconnects : 4)));
            continue;
        }
        break;
    }
out:
    if (io && io->file) fclose(io->file);
    free(io);
    r->done = true;
    /* Let go of by its sound: nobody reads the ring any more. */
    while (!r->cancel) vTaskDelay(pdMS_TO_TICKS(100));
    fos_audio_net_close(r->conn);
    heap_caps_free(r->conn);
    heap_caps_free(r->icy);
    heap_caps_free(r->ring_buf);
    heap_caps_free(r);
    vTaskDelete(NULL);
}

/* A reader for `s` from byte `from`, started; false with its error said. */
static bool start_reader(source_t *s, long long from, uint32_t wav_skip)
{
    reader_t *r = heap_caps_calloc(1, sizeof(reader_t), MALLOC_CAP_SPIRAM | MALLOC_CAP_8BIT);
    if (r) {
        r->ring_buf = psram(COMPRESSED_BYTES);
        r->conn = heap_caps_calloc(1, sizeof(fos_audio_conn_t), MALLOC_CAP_SPIRAM | MALLOC_CAP_8BIT);
        r->icy = heap_caps_calloc(1, sizeof(fos_audio_icy_t), MALLOC_CAP_SPIRAM | MALLOC_CAP_8BIT);
    }
    if (!r || !r->ring_buf || !r->conn || !r->icy) {
        if (r) {
            heap_caps_free(r->ring_buf);
            heap_caps_free(r->conn);
            heap_caps_free(r->icy);
        }
        heap_caps_free(r);
        snprintf(s->error, sizeof(s->error), "no memory for the sound");
        return false;
    }
    fos_audio_ring_init(&r->ring, r->ring_buf, COMPRESSED_BYTES);
    r->sound = s;
    r->from = from;
    r->wav_skip = wav_skip;
    r->file = strncmp(s->src, "http://", 7) != 0 && strncmp(s->src, "https://", 8) != 0;
    snprintf(r->url, sizeof(r->url), "%s", s->src);
    snprintf(r->storage, sizeof(r->storage), "%s", s->storage);
    /* Internal stack: a file on the flash is read with the cache off, and
     * mbedTLS wants one (fos_voice.c's relay). TLS needs the 8 KB. */
    if (xTaskCreate(reader_task, "fos_audio_rd", r->file ? 6144 : 8192, r, 6, NULL) != pdPASS) {
        heap_caps_free(r->ring_buf);
        heap_caps_free(r->conn);
        heap_caps_free(r->icy);
        heap_caps_free(r);
        snprintf(s->error, sizeof(s->error), "no memory for the sound");
        return false;
    }
    s->reader = r;
    return true;
}

static void drop_reader(source_t *s)
{
    if (s->reader) s->reader->cancel = true; /* it frees itself */
    s->reader = NULL;
}

/* ---------------------------------------------------------------- sources */

static void close_slot(source_t *s)
{
    if (s->slot >= 0) fos_mix_close(s_mix, s->slot);
    s->slot = -1;
}

static void free_buffers(source_t *s)
{
    heap_caps_free(s->mp3);
    heap_caps_free(s->in);
    heap_caps_free(s->pcm);
    heap_caps_free(s->history);
    s->mp3 = NULL;
    s->in = NULL;
    s->pcm = NULL;
    s->history = NULL;
}

/* Stopped where it is: reader, mixer and buffers let go; the entry stays
 * for its state. */
static void halt(source_t *s, fos_play_state_t state)
{
    drop_reader(s);
    close_slot(s);
    free_buffers(s);
    s->state = state;
}

static void forget(source_t *s)
{
    halt(s, FOS_PLAY_NONE);
    memset(s, 0, sizeof(*s));
    s->slot = -1;
}

/* From `at` seconds: a new reader, the decoder from nothing. */
static void restart(source_t *s, double at)
{
    halt(s, FOS_PLAY_LOADING);
    s->error[0] = '\0';
    s->stopped = false;
    s->in_len = 0;
    memset(&s->pace, 0, sizeof(s->pace));
    if (at < 0) at = 0;
    long long from = 0;
    /* A file's place by its rate: exact for a WAV, a CBR MP3's estimate. */
    if (at > 0 && s->codec == FOS_AUDIO_CODEC_WAV && s->wav.rate && s->wav.block_align) {
        uint32_t per_block = s->wav.format == FOS_WAV_FORMAT_IMA_ADPCM ? s->wav.samples_per_block : 1;
        from = (long long)(at * s->wav.rate / per_block) * s->wav.block_align;
        at = (double)from / s->wav.block_align * per_block / s->wav.rate;
        from += s->wav.data_offset;
    } else if (at > 0 && s->bitrate > 0 && !s->live) {
        from = (long long)(at * s->bitrate * 125.0);
    } else {
        at = 0;
    }
    s->start_s = at;
    s->mp3 = psram(sizeof(mp3dec_t));
    s->in = psram(MP3_IN_BYTES);
    s->pcm = psram(PCM_FRAMES * 4);
    s->history = psram(HISTORY_FRAMES * 4);
    if (!s->mp3 || !s->in || !s->pcm || !s->history) {
        free_buffers(s);
        s->state = FOS_PLAY_ERROR;
        snprintf(s->error, sizeof(s->error), "no memory for the sound");
        return;
    }
    mp3dec_init(s->mp3);
    /* A WAV is read from its start for its header, its data then from the
     * place asked (the reader passes over the rest). */
    bool wav = s->codec == FOS_AUDIO_CODEC_WAV;
    uint32_t skip = wav && from > 0 ? (uint32_t)(from - s->wav.data_offset) : 0;
    if (!start_reader(s, wav ? 0 : from, skip)) {
        free_buffers(s);
        s->state = FOS_PLAY_ERROR;
        return;
    }
    s->started_at = esp_timer_get_time();
}

static void apply_options(source_t *s)
{
    if (s->slot < 0) return;
    fos_mix_share(s_mix, s->slot, s->share, s->muted);
    fos_mix_level(s_mix, s->slot, s->level, s->level_muted);
    fos_mix_balance(s_mix, s->slot, s->balance);
    fos_mix_eq(s_mix, s->slot, s->eq_on ? &s->eq : NULL);
}

static source_t *by_key(const char *scene, const char *key)
{
    for (int i = 0; i < FOS_PLAYER_SOUNDS; i++) {
        if (s_sounds[i].used && strcmp(s_sounds[i].scene, scene) == 0 && strcmp(s_sounds[i].key, key) == 0) {
            return &s_sounds[i];
        }
    }
    return NULL;
}

static source_t *by_id(int32_t id)
{
    for (int i = 0; i < FOS_PLAYER_SOUNDS; i++) {
        if (s_sounds[i].used && s_sounds[i].id == id && id > 0) return &s_sounds[i];
    }
    return NULL;
}

static double heard_seconds(const source_t *s)
{
    if (s->slot < 0 || s->rate == 0) return s->start_s;
    /* What the speaker plays now: the output still holds a few buffers of
     * it. */
    uint64_t taken = fos_mix_taken(s_mix, s->slot);
    uint64_t held = (uint64_t)s_behind * s->rate / (s_rate ? s_rate : s->rate);
    return s->start_s + (double)(taken > held ? taken - held : 0) / s->rate;
}

static double duration_of(const source_t *s)
{
    if (s->live) return -1;
    if (s->codec == FOS_AUDIO_CODEC_WAV && s->wav.rate && s->wav.block_align && s->wav.data_len != 0xFFFFFFFFu) {
        uint32_t per_block = s->wav.format == FOS_WAV_FORMAT_IMA_ADPCM ? s->wav.samples_per_block : 1;
        if (s->wav.frames) return (double)s->wav.frames / s->wav.rate;
        return (double)(s->wav.data_len / s->wav.block_align) * per_block / s->wav.rate;
    }
    double rest = fos_audio_seconds_of(s->length, s->bitrate);
    return rest < 0 ? -1 : s->start_s + rest;
}

static void view_of(const source_t *s, fos_play_view_t *out)
{
    memset(out, 0, sizeof(*out));
    out->id = s->id;
    out->state = s->state;
    out->level = s->level;
    out->level_muted = s->level_muted;
    out->background = s->background;
    out->live = s->live;
    out->bitrate = s->bitrate;
    out->rate = (int32_t)s->rate;
    out->channels = s->channels;
    out->audible = s->state == FOS_PLAY_PLAYING && s_rate != 0 && s->slot >= 0 && fos_mix_gain(s_mix, s->slot) > 0;
    out->time = s->state == FOS_PLAY_ENDED ? (duration_of(s) > 0 ? duration_of(s) : heard_seconds(s)) : heard_seconds(s);
    out->duration = duration_of(s);
    out->stop_at = s->stop_at_ms;
    snprintf(out->codec, sizeof(out->codec), "%s", s->codec ? fos_audio_codec_name(s->codec) : "");
    snprintf(out->error, sizeof(out->error), "%s", s->error);
    memcpy(out->title, s->title, sizeof(out->title));
    memcpy(out->artist, s->artist, sizeof(out->artist));
    memcpy(out->album, s->album, sizeof(out->album));
    memcpy(out->stream, s->stream, sizeof(out->stream));
    memcpy(out->name, s->name, sizeof(out->name));
}

/* ---------------------------------------------------------------- decoding */

/* Its first frames name its rate: its source in the mixer opens then. */
static bool open_slot(source_t *s, uint32_t rate, int channels)
{
    if (s->slot >= 0) return true;
    s->rate = rate;
    s->channels = channels;
    s->slot = fos_mix_open(s_mix, s->source, FOS_SOURCE_AUDIO, rate, s->pcm, PCM_FRAMES, s->history, HISTORY_FRAMES);
    if (s->slot < 0) return false;
    fos_mix_route(s_mix, s->slot, OUTPUT);
    apply_options(s);
    fos_mix_pause(s_mix, s->slot, true); /* until its pace says it plays */
    return true;
}

static uint32_t compressed_waiting(const source_t *s)
{
    return s->reader ? fos_audio_ring_used(&s->reader->ring) : 0;
}

/* One step of `s`'s decoding: frames into the mixer. False when there is
 * nothing to do now (no room, no bytes). */
static bool decode_step(source_t *s)
{
    reader_t *r = s->reader;
    if (r == NULL || s->state == FOS_PLAY_ERROR) return false;
    uint32_t room = s->slot >= 0 ? fos_mix_room(s_mix, s->slot) : PCM_FRAMES;
    if (s->codec == FOS_AUDIO_CODEC_MP3) {
        if (room < MINIMP3_MAX_SAMPLES_PER_FRAME / 2) return false;
        s->in_len += fos_audio_ring_read(&r->ring, s->in + s->in_len, (uint32_t)(MP3_IN_BYTES - s->in_len));
        mp3dec_frame_info_t info;
        int64_t t0 = esp_timer_get_time();
        int samples = fos_mp3_take(s->mp3, s->in, &s->in_len, !r->done && s->in_len < MP3_IN_BYTES, s_pcmbuf, &info);
        s_decode_us += esp_timer_get_time() - t0;
        if (samples < 0) return false; /* a frame not all here yet */
        if (info.layer == 0) return true; /* no frame: dropped */
        if (info.layer != 3) {
            /* MP1 or MP2: the decoder has Layer III alone (components/minimp3). */
            snprintf(s->error, sizeof(s->error), "an MP%d stream: this frame plays MP3 and WAV", info.layer);
            halt(s, FOS_PLAY_ERROR);
            return false;
        }
        if (samples <= 0) return true;
        s_decode_frames++;
        if (!s->bitrate && info.bitrate_kbps) s->bitrate = info.bitrate_kbps;
        if (!open_slot(s, (uint32_t)info.hz, info.channels)) return false;
        if (info.channels == 1) fos_pcm_mono_to_stereo(s_pcmbuf, (size_t)samples, s_pcmbuf);
        fos_mix_write(s_mix, s->slot, s_pcmbuf, (uint32_t)samples);
        return true;
    }
    if (s->codec == FOS_AUDIO_CODEC_WAV && s->wav.rate) {
        if (!open_slot(s, s->wav.rate, s->wav.channels)) return false;
        uint32_t block = s->wav.block_align;
        uint32_t waiting = fos_audio_ring_used(&r->ring);
        bool adpcm = s->wav.format == FOS_WAV_FORMAT_IMA_ADPCM;
        if (adpcm ? s->data_left == 0 : s->data_left < block || (r->done && waiting < block)) {
            /* What follows its data (another chunk, a pad byte) and a last
             * frame cut short are no sound: read past, so the sound ends. */
            if (waiting == 0) return false;
            fos_audio_ring_read(&r->ring, s->in, waiting < MP3_IN_BYTES ? waiting : MP3_IN_BYTES);
            return true;
        }
        uint32_t want;
        if (adpcm) {
            if (room < s->wav.samples_per_block) return false;
            want = block;
        } else {
            uint32_t frames = PCMBUF_SAMPLES / 2; /* stereo frames that fit */
            if (frames > room) frames = room;
            if (frames < 256) return false;
            want = frames * block;
        }
        if (want > s->data_left) want = s->data_left;
        if (waiting < want) {
            if (!r->done || waiting == 0) return false;
            want = waiting; /* the file's last, short block */
        }
        if (s->wav.format != FOS_WAV_FORMAT_IMA_ADPCM) want -= want % block;
        if (want == 0) return false;
        uint8_t *raw = s->in; /* the MP3 window is free for a WAV */
        if (want > MP3_IN_BYTES) want = MP3_IN_BYTES - MP3_IN_BYTES % block;
        fos_audio_ring_read(&r->ring, raw, want);
        if (s->data_left != 0xFFFFFFFFu) s->data_left -= want;
        size_t frames;
        if (s->wav.format == FOS_WAV_FORMAT_IMA_ADPCM) {
            frames = fos_ima_decode_block(raw, want, s->wav.channels, s_pcmbuf, s->wav.samples_per_block);
            if (s->wav.channels == 1) fos_pcm_mono_to_stereo(s_pcmbuf, frames, s_pcmbuf);
        } else {
            frames = want / block;
            fos_pcm_to_stereo(raw, frames, s->wav.bits, s->wav.channels, s_pcmbuf);
        }
        fos_mix_write(s_mix, s->slot, s_pcmbuf, (uint32_t)frames);
        return true;
    }
    return false;
}

/* Where each sound stands after a pass: pace, end, loop, error. */
static int64_t wall_ms(void)
{
    struct timeval now;
    gettimeofday(&now, NULL);
    return (int64_t)now.tv_sec * 1000 + now.tv_usec / 1000;
}

/* Stopped where it is (the frame page's Stop, its stop time): a seek or
 * another src starts it again. */
static void stop_here(source_t *s)
{
    if (s->state != FOS_PLAY_STOPPED && s->state != FOS_PLAY_ENDED && s->state != FOS_PLAY_ERROR) {
        s->start_s = heard_seconds(s);
    }
    halt(s, FOS_PLAY_STOPPED);
    s->stopped = true;
    s->stop_at_ms = 0;
}

/* A sound with a stop time: faded over the 2 s before it, stopped at it
 * (docs/audio.md "A stop time"). The player keeps it, not the scene. */
static void stop_time(source_t *s)
{
    if (s->stopped || s->stop_at_ms <= 0) return;
    int64_t left = s->stop_at_ms - wall_ms();
    if (left <= 0) {
        printf("sound: %s stopped at its stop time\n", s->source);
        stop_here(s);
        return;
    }
    if (s->slot >= 0) fos_mix_fade(s_mix, s->slot, left >= STOP_FADE_MS ? 1.0f : (float)left / STOP_FADE_MS);
}

static void settle(source_t *s)
{
    if (!s->used) return;
    stop_time(s);
    reader_t *r = s->reader;
    if (s->state == FOS_PLAY_LOADING || s->state == FOS_PLAY_PLAYING || s->state == FOS_PLAY_PAUSED) {
        bool done = r == NULL || r->done;
        if (r && r->failed && s->slot < 0) {
            halt(s, FOS_PLAY_ERROR);
            if (!s->error[0]) snprintf(s->error, sizeof(s->error), "the sound could not be played");
            return;
        }
        uint32_t buffered = s->slot >= 0 ? fos_mix_buffered(s_mix, s->slot) : 0;
        uint32_t byte_rate = s->bitrate > 0 ? (uint32_t)s->bitrate * 125u
                             : s->codec == FOS_AUDIO_CODEC_WAV ? s->wav.rate * s->wav.block_align /
                                   (s->wav.format == FOS_WAV_FORMAT_IMA_ADPCM ? s->wav.samples_per_block : 1)
                                                               : 0;
        bool plays = fos_audio_pace(&s->pace, compressed_waiting(s), byte_rate, buffered,
                                    done && (s->codec != FOS_AUDIO_CODEC_MP3 || s->in_len == 0), FOS_AUDIO_START_MS,
                                    FOS_AUDIO_AGAIN_MS);
        s->stalls = s->pace.stalls;
        /* background: false pauses it while its scene does not show (two
         * looks in a row: the render task writes what shows unlocked). */
        if (s->background || fos_scenes_showing(s->scene)) {
            s->away_looks = 0;
        } else if (s->away_looks < 2) {
            s->away_looks++;
        }
        bool away = s->away_looks >= 2;
        bool wanted = !s->paused && !away;
        if (s->slot >= 0) fos_mix_pause(s_mix, s->slot, !(plays && wanted));
        /* Away from its scene it is paused, as on a Pi: it lets the frame
         * sleep and the speaker go. */
        if (!wanted) {
            s->state = FOS_PLAY_PAUSED;
        } else if (s->slot >= 0 && plays && fos_mix_taken(s_mix, s->slot) > 0) {
            s->state = FOS_PLAY_PLAYING;
        } else if (s->state == FOS_PLAY_PAUSED) {
            s->state = FOS_PLAY_LOADING;
        }
        /* Its end: the reader done and every byte decoded (the mixer told,
         * or a source it resamples keeps its last frame for the next), then
         * every frame heard. */
        bool fed = done && compressed_waiting(s) == 0 && (s->codec != FOS_AUDIO_CODEC_MP3 || s->in_len == 0);
        if (fed && s->slot >= 0) fos_mix_end(s_mix, s->slot);
        bool drained = fed && (s->slot < 0 || fos_mix_buffered(s_mix, s->slot) == 0);
        if (drained && r && r->failed && !s->live) {
            halt(s, s->slot >= 0 ? FOS_PLAY_ENDED : FOS_PLAY_ERROR);
        } else if (drained) {
            if (s->loop) {
                restart(s, 0);
            } else {
                halt(s, FOS_PLAY_ENDED);
            }
        }
    }
}

/* ------------------------------------------------------------- the speaker */

static void tone_hook(uint32_t freq_hz)
{
    s_tone_hz = freq_hz;
    if (freq_hz) s_tone_missed = freq_hz;
}

/* The buzzer's note now, `frames` of it into the feedback source. */
static void feed_tone(uint32_t frames)
{
    uint32_t hz = s_tone_hz ? s_tone_hz : s_tone_missed;
    s_tone_missed = 0;
    if (s_feedback < 0 || hz == 0 || s_rate == 0) return;
    if (fos_mix_room(s_mix, s_feedback) < frames) return;
    uint32_t half = s_rate / (2 * hz);
    if (half == 0) half = 1;
    for (uint32_t i = 0; i < frames; i++) {
        int16_t v = ((s_tone_phase / half) & 1) ? (int16_t)-TONE_AMPLITUDE : TONE_AMPLITUDE;
        s_mixbuf[2 * i] = v;
        s_mixbuf[2 * i + 1] = v;
        s_tone_phase++;
    }
    fos_mix_write(s_mix, s_feedback, s_mixbuf, frames);
}

static bool wants_speaker(void)
{
    for (int i = 0; i < FOS_PLAYER_SOUNDS; i++) {
        const source_t *s = &s_sounds[i];
        if (s->used && s->slot >= 0 && (s->state == FOS_PLAY_LOADING || s->state == FOS_PLAY_PLAYING)) return true;
    }
    return false;
}

static void stream_start(void)
{
    uint32_t rate = DEFAULT_RATE;
    for (int i = 0; i < FOS_PLAYER_SOUNDS; i++) {
        if (s_sounds[i].used && s_sounds[i].slot >= 0 && s_sounds[i].rate) {
            rate = s_sounds[i].rate;
            break;
        }
    }
    if (fos_codec_has_speaker()) {
        if (fos_codec_stream_begin(rate, s_task, tone_hook) != ESP_OK) return;
        s_behind = (FOS_CODEC_STREAM_BUFS - 1) * FOS_CODEC_STREAM_SAMPLES;
    } else {
        uint32_t out;
        fos_piezo_rates(rate, &rate, &out);
        s_piezo = heap_caps_malloc(sizeof(*s_piezo), MALLOC_CAP_INTERNAL | MALLOC_CAP_8BIT);
        if (!s_piezo || !fos_buzzer_pcm_begin(out, tone_hook)) {
            heap_caps_free(s_piezo);
            s_piezo = NULL;
            return;
        }
        fos_piezo_init(s_piezo, rate, out);
        s_behind = (FOS_BUZZER_PCM_BUFS - 1) * FOS_BUZZER_PCM_SAMPLES * s_piezo->step;
    }
    s_rate = rate;
    s_mix->rate = rate;
    s_filled = 0;
    s_heard_at = esp_timer_get_time();
    s_feedback = fos_mix_open(s_mix, FOS_MIX_FEEDBACK_KEY, FOS_SOURCE_FEEDBACK, rate, s_feedback_ring, FEEDBACK_FRAMES, NULL, 0);
    if (s_feedback >= 0) {
        fos_mix_route(s_mix, s_feedback, OUTPUT);
        fos_mix_level(s_mix, s_feedback, s_feedback_level, s_feedback_muted);
    }
    printf("sound: speaker on at %lu Hz\n", (unsigned long)rate);
}

static void stream_stop(void)
{
    if (s_feedback >= 0) fos_mix_close(s_mix, s_feedback);
    s_feedback = -1;
    if (s_piezo) {
        s_late += fos_buzzer_pcm_late();
        fos_buzzer_pcm_end();
        heap_caps_free(s_piezo);
        s_piezo = NULL;
    } else {
        fos_codec_stream_end();
    }
    s_tone_hz = s_tone_missed = 0;
    s_rate = 0;
    printf("sound: speaker off (%lu buffers late)\n", (unsigned long)s_late);
}

/* The output was taken from the sound: the codec's clock by the microphone,
 * the buzzer (it would be recorded) by an open one or by a pin moved. */
static bool output_lost(void)
{
    return s_piezo ? fos_mic_active() || !fos_buzzer_plays() : !fos_codec_streaming();
}

/* The buzzer's empty buffers filled from the mix. The shaping holds the
 * level up, so what would lower it (the frame's volume, the loudest source's
 * own gain) is left out of the mix or taken out of it, and applied last. */
static void feed_buzzer(void)
{
    const fos_config_t *config = fos_config();
    fos_mix_frame(s_mix, config->volume ? 100 : 0, config->muted);
    const uint32_t frames = FOS_BUZZER_PCM_SAMPLES * s_piezo->step;
    uint16_t *duty;
    while ((duty = fos_buzzer_pcm_next()) != NULL) {
        feed_tone(frames);
        uint32_t level = 0;
        for (int i = 0; i < FOS_MIX_SOURCES; i++) {
            const fos_mix_source_t *m = &s_mix->source[i];
            if (!m->used || m->paused || m->kind == FOS_SOURCE_RECORD || fos_mix_buffered(s_mix, i) == 0) continue;
            const uint32_t gain = fos_mix_gain(s_mix, i);
            if (gain > level) level = gain;
        }
        if (fos_mix_take(s_mix, OUTPUT, s_mixbuf, frames) > 0) s_heard_at = esp_timer_get_time();
        const float gain = (float)level / 65536.0f;
        fos_piezo_shape(s_piezo, s_mixbuf, frames, gain,
                        gain * (float)fos_volume_gain_q16(config->volume) / 65536.0f, duty);
        fos_buzzer_pcm_filled();
    }
}

/* The codec's played buffers filled again from the mix. */
static void feed_speaker(void)
{
    if (s_piezo) {
        feed_buzzer();
        return;
    }
    const fos_config_t *config = fos_config();
    fos_mix_frame(s_mix, config->volume, config->muted);
    uint32_t owed = fos_audio_slots_owed(fos_codec_stream_played(), &s_filled, FOS_CODEC_STREAM_BUFS, &s_late);
    for (uint32_t i = 0; i < owed; i++) {
        feed_tone(FOS_CODEC_STREAM_SAMPLES);
        int16_t *dst = fos_codec_stream_buffer(s_filled + i);
        if (dst == NULL) break;
        int sounded = fos_mix_take(s_mix, OUTPUT, s_mixbuf, FOS_CODEC_STREAM_SAMPLES);
        fos_pcm_downmix(s_mixbuf, FOS_CODEC_STREAM_SAMPLES, dst);
        if (sounded > 0) s_heard_at = esp_timer_get_time();
    }
    s_filled += owed;
}

static void player_task(void *arg)
{
    (void)arg;
    for (;;) {
        ulTaskNotifyTake(pdTRUE, pdMS_TO_TICKS(s_rate ? 20 : 100));
        lock();
        bool want = wants_speaker();
        /* The sound waits, and the stream's buffers go back until it can
         * play again. */
        if (s_rate && output_lost()) stream_stop();
        if (want && !s_rate && !fos_codec_rx_on() && !(fos_buzzer_plays() && fos_mic_active())) stream_start();
        if (s_rate) feed_speaker();
        /* Decode ahead, each sound in turn, until all are full or the pass's
         * budget is spent (the speaker's buffers come first). */
        int64_t until = esp_timer_get_time() + DECODE_BUDGET_US;
        bool more = true;
#if CONFIG_PM_ENABLE
        if (s_pm) esp_pm_lock_acquire(s_pm);
#endif
        while (more && esp_timer_get_time() < until) {
            more = false;
            for (int i = 0; i < FOS_PLAYER_SOUNDS; i++) {
                source_t *s = &s_sounds[i];
                if (s->used && s->reader && s->state != FOS_PLAY_PAUSED) more |= decode_step(s);
            }
            if (s_rate) feed_speaker();
        }
#if CONFIG_PM_ENABLE
        if (s_pm) esp_pm_lock_release(s_pm);
#endif
        for (int i = 0; i < FOS_PLAYER_SOUNDS; i++) settle(&s_sounds[i]);
        if (s_rate && !wants_speaker() && esp_timer_get_time() - s_heard_at > IDLE_END_US) stream_stop();
        unlock();
    }
}

/* The lock and the mixer: a recording's meter needs them on a board with no
 * speaker too. */
static bool ensure_mix(void)
{
    if (s_mix) return true;
    if (!s_lock) s_lock = xSemaphoreCreateMutex();
    if (!s_lock) return false;
    if (!s_sounds) s_sounds = heap_caps_calloc(FOS_PLAYER_SOUNDS, sizeof(source_t), MALLOC_CAP_SPIRAM | MALLOC_CAP_8BIT);
    if (!s_monitor_buf) s_monitor_buf = psram(512 * 4);
    fos_mix_t *mix = heap_caps_calloc(1, sizeof(fos_mix_t), MALLOC_CAP_SPIRAM | MALLOC_CAP_8BIT);
    if (!mix || !s_sounds || !s_monitor_buf) {
        heap_caps_free(mix);
        return false;
    }
    fos_mix_init(mix, DEFAULT_RATE);
    for (int i = 0; i < FOS_PLAYER_SOUNDS; i++) s_sounds[i].slot = -1;
    s_mix = mix; /* last: what every call asks first */
    return true;
}

static bool ensure_started(void)
{
    if (s_task) return true;
    if (!fos_player_available() || !ensure_mix()) return false;
    if (!s_feedback_ring) s_feedback_ring = psram(FEEDBACK_FRAMES * 4);
    if (!s_mixbuf) s_mixbuf = psram(FOS_CODEC_STREAM_SAMPLES * 4);
    if (!s_pcmbuf) s_pcmbuf = psram(PCMBUF_SAMPLES * 2);
    if (!s_feedback_ring || !s_mixbuf || !s_pcmbuf) return false;
#if CONFIG_PM_ENABLE
    if (!s_pm && esp_pm_lock_create(ESP_PM_CPU_FREQ_MAX, 0, "fos_audio", &s_pm) != ESP_OK) s_pm = NULL;
#endif
    level_load(FOS_MIX_FEEDBACK_KEY, &s_feedback_level, &s_feedback_muted);
    /* A stack in PSRAM: an MP3 frame's scratch is 16 KB of it and the
     * mixer's 4 KB. It never touches the flash (a reader does). Above the
     * render task (5), which may run a scene's JavaScript for seconds, and
     * below Wi-Fi (23). */
    if (xTaskCreatePinnedToCoreWithCaps(player_task, "fos_audio", 28 * 1024, NULL, 10, &s_task, tskNO_AFFINITY,
                                        MALLOC_CAP_SPIRAM | MALLOC_CAP_8BIT) != pdPASS) {
        s_task = NULL;
        return false;
    }
    return true;
}

/* ------------------------------------------------------------------- API */

bool fos_player_available(void)
{
    return fos_codec_has_speaker() || fos_buzzer_plays();
}

int32_t fos_player_play(const fos_play_args_t *a, fos_play_view_t *out)
{
    memset(out, 0, sizeof(*out));
    out->state = FOS_PLAY_ERROR;
    if (!ensure_started()) {
        snprintf(out->error, sizeof(out->error), "No sound here");
        return 0;
    }
    const char *src = a->src ? a->src : "";
    const char *storage = a->storage && a->storage[0] ? a->storage : "assets";
    lock();
    source_t *s = by_key(a->scene, a->key);
    if (s && (strcmp(s->src, src) != 0 || strcmp(s->storage, storage) != 0)) {
        forget(s);
        s = NULL;
    }
    if (s == NULL) {
        for (int i = 0; i < FOS_PLAYER_SOUNDS && !s; i++) {
            if (!s_sounds[i].used) s = &s_sounds[i];
        }
        if (s == NULL) {
            /* The background one started first makes room. */
            source_t *oldest = NULL;
            for (int i = 0; i < FOS_PLAYER_SOUNDS; i++) {
                if (!oldest || s_sounds[i].started_at < oldest->started_at) oldest = &s_sounds[i];
            }
            printf("sound: %s stopped for %s/%s\n", oldest->source, a->scene, a->key);
            forget(oldest);
            s = oldest;
        }
        memset(s, 0, sizeof(*s));
        s->used = true;
        s->slot = -1;
        s->id = s_next_id++;
        snprintf(s->scene, sizeof(s->scene), "%s", a->scene);
        snprintf(s->key, sizeof(s->key), "%s", a->key);
        snprintf(s->source, sizeof(s->source), "%s/%s", a->scene, a->key);
        snprintf(s->src, sizeof(s->src), "%s", src);
        snprintf(s->storage, sizeof(s->storage), "%s", storage);
        level_load(s->source, &s->level, &s->level_muted);
        s->codec = fos_audio_codec_of_path(src);
        if (!src[0]) {
            s->state = FOS_PLAY_ERROR;
            snprintf(s->error, sizeof(s->error), "no src");
        } else {
            restart(s, a->start > 0 ? a->start : 0);
        }
    }
    s->loop = a->loop;
    s->paused = a->paused;
    s->background = a->background;
    s->muted = a->muted;
    s->share = a->volume < 0 ? 0 : a->volume > 1 ? 1 : a->volume;
    s->balance = a->balance;
    s->eq_on = a->eq_on;
    s->eq = a->eq;
    /* Left out, it stays; null or 0 clears it; a time gone stops it at once
     * (the next pass). Stopped, it stays stopped. */
    if (a->stop_at >= 0 && !s->stopped) {
        s->stop_at_ms = a->stop_at;
        if (s->stop_at_ms == 0 && s->slot >= 0) fos_mix_fade(s_mix, s->slot, 1.0f);
    }
    apply_options(s);
    view_of(s, out);
    int32_t id = s->state == FOS_PLAY_ERROR && s->slot < 0 && !s->reader ? 0 : s->id;
    unlock();
    if (s_task) xTaskNotifyGive(s_task);
    return id;
}

int32_t fos_player_find(const char *scene, const char *key, fos_play_view_t *out)
{
    memset(out, 0, sizeof(*out));
    out->state = FOS_PLAY_STOPPED;
    if (!s_mix) return 0;
    lock();
    source_t *s = by_key(scene, key);
    if (s) view_of(s, out);
    int32_t id = s ? s->id : 0;
    unlock();
    return id;
}

bool fos_player_seek(int32_t id, double at)
{
    if (!s_mix) return false;
    lock();
    source_t *s = by_id(id);
    if (s) restart(s, at);
    unlock();
    if (s && s_task) xTaskNotifyGive(s_task);
    return s != NULL;
}

bool fos_player_release(int32_t id)
{
    if (!s_mix) return false;
    lock();
    source_t *s = by_id(id);
    if (s) forget(s);
    unlock();
    return s != NULL;
}

bool fos_player_analyse(int32_t id, float *bars, int nbars, float *wave, int nwave, float *peak)
{
    if (!s_mix) return false;
    lock();
    source_t *s = by_id(id);
    bool ok = s && s->slot >= 0;
    if (ok) fos_mix_analyse(s_mix, s->slot, s_behind, bars, nbars, wave, nwave, peak);
    unlock();
    if (!ok) {
        if (bars) memset(bars, 0, sizeof(float) * (size_t)(nbars > 0 ? nbars : 0));
        if (wave) memset(wave, 0, sizeof(float) * (size_t)(nwave > 0 ? nwave : 0));
        if (peak) peak[0] = peak[1] = 0;
    }
    return s != NULL;
}

bool fos_player_set_level(const char *source, int level, bool muted, bool save)
{
    if (level < 0) level = 0;
    if (level > 100) level = 100;
    if (save) level_save(source, (uint8_t)level, muted);
    if (!s_mix) return true;
    lock();
    for (int i = 0; i < FOS_PLAYER_SOUNDS; i++) {
        source_t *s = &s_sounds[i];
        if (s->used && strcmp(s->source, source) == 0) {
            s->level = (uint8_t)level;
            s->level_muted = muted;
            apply_options(s);
        }
    }
    if (strcmp(source, FOS_MIX_FEEDBACK_KEY) == 0) {
        s_feedback_level = (uint8_t)level;
        s_feedback_muted = muted;
        if (s_feedback >= 0) fos_mix_level(s_mix, s_feedback, (uint8_t)level, muted);
    }
    unlock();
    return true;
}

bool fos_player_stop(const char *source)
{
    if (!s_mix) return false;
    bool found = false;
    lock();
    for (int i = 0; i < FOS_PLAYER_SOUNDS; i++) {
        source_t *s = &s_sounds[i];
        if (s->used && strcmp(s->source, source) == 0) {
            stop_here(s);
            found = true;
            printf("sound: %s stopped on the frame\n", source);
        }
    }
    unlock();
    return found;
}

void fos_player_keep_only(bool (*held)(const char *scene))
{
    if (!s_mix) return;
    lock();
    for (int i = 0; i < FOS_PLAYER_SOUNDS; i++) {
        source_t *s = &s_sounds[i];
        if (s->used && s->scene[0] && !held(s->scene)) {
            printf("sound: %s stopped: its scene left the frame\n", s->source);
            forget(s);
        }
    }
    unlock();
}

int fos_player_sources(fos_play_source_t *out, int max)
{
    if (!s_mix || max <= 0) return 0;
    int n = 0;
    lock();
    for (int i = 0; i < FOS_PLAYER_SOUNDS && n < max; i++) {
        const source_t *s = &s_sounds[i];
        if (!s->used) continue;
        fos_play_source_t *o = &out[n++];
        memset(o, 0, sizeof(*o));
        memcpy(o->source, s->source, sizeof(o->source));
        memcpy(o->scene, s->scene, sizeof(o->scene));
        memcpy(o->key, s->key, sizeof(o->key));
        o->kind = FOS_SOURCE_AUDIO;
        o->state = s->state;
        o->background = s->background;
        o->level = s->level;
        o->level_muted = s->level_muted;
        o->stop_at = s->stop_at_ms;
        /* A URL by its origin, a file by its name (player.nim shownName). */
        if (strstr(s->src, "://")) {
            fos_netguard_url_origin(s->src, o->label, sizeof(o->label));
        } else {
            const char *name = strrchr(s->src, '/');
            strlcpy(o->label, name ? name + 1 : s->src, sizeof(o->label));
        }
        memcpy(o->title, s->title, sizeof(o->title));
        memcpy(o->artist, s->artist, sizeof(o->artist));
        memcpy(o->stream, s->stream, sizeof(o->stream));
        memcpy(o->name, s->name, sizeof(o->name));
    }
    /* The frame's own signals while the speaker plays them, at their level. */
    if (s_feedback >= 0 && n < max) {
        fos_play_source_t *o = &out[n++];
        memset(o, 0, sizeof(*o));
        snprintf(o->source, sizeof(o->source), "%s", FOS_MIX_FEEDBACK_KEY);
        snprintf(o->key, sizeof(o->key), "%s", FOS_MIX_FEEDBACK_KEY);
        o->kind = FOS_SOURCE_FEEDBACK;
        o->state = s_tone_hz ? FOS_PLAY_PLAYING : FOS_PLAY_PAUSED;
        o->level = s_mix->source[s_feedback].level;
        o->level_muted = s_mix->source[s_feedback].level_muted;
    }
    unlock();
    return n;
}

bool fos_player_keeps_awake(void)
{
    if (!s_mix) return false;
    for (int i = 0; i < FOS_PLAYER_SOUNDS; i++) {
        const source_t *s = &s_sounds[i];
        if (s->used && (s->state == FOS_PLAY_LOADING || s->state == FOS_PLAY_PLAYING)) return true;
    }
    return false;
}

void fos_player_print_stats(void)
{
    if (!s_mix) {
        printf("sound: nothing played since boot\n");
        return;
    }
    lock();
    printf("sound: speaker %s%lu Hz, %lu buffers late, decode %lld us a frame over %lld frames\n",
           s_rate ? "on at " : "off, last ", (unsigned long)(s_rate ? s_rate : s_mix->rate),
           (unsigned long)(s_late + (s_piezo ? fos_buzzer_pcm_late() : 0)),
           s_decode_frames ? s_decode_us / s_decode_frames : 0, s_decode_frames);
    for (int i = 0; i < FOS_PLAYER_SOUNDS; i++) {
        const source_t *s = &s_sounds[i];
        if (!s->used) continue;
        printf("  %s: state %d %s %lu Hz %d kbps, %.1f s, read ahead %lu B, PCM %lu frames, %lu stalls%s%s\n",
               s->source, (int)s->state, fos_audio_codec_name(s->codec), (unsigned long)s->rate, s->bitrate,
               heard_seconds(s), (unsigned long)compressed_waiting(s),
               (unsigned long)(s->slot >= 0 ? fos_mix_buffered(s_mix, s->slot) : 0), (unsigned long)s->stalls,
               s->error[0] ? ", " : "", s->error);
    }
    unlock();
}

int fos_player_monitor_open(const char *source)
{
    static int16_t *ring = NULL, *history = NULL;
    if (!ensure_mix()) return -1;
    if (!ring) ring = psram(2 * 4);
    if (!history) history = psram(MONITOR_HISTORY * 4);
    if (!ring || !history) return -1;
    lock();
    int slot = fos_mix_open(s_mix, source, FOS_SOURCE_RECORD, 16000, ring, 2, history, MONITOR_HISTORY);
    unlock();
    return slot;
}

void fos_player_monitor(int slot, const int16_t *mono, uint32_t count)
{
    if (slot < 0 || !s_mix) return;
    int16_t *stereo = s_monitor_buf;
    lock();
    while (count > 0) {
        uint32_t n = count > 512 ? 512 : count;
        for (uint32_t i = 0; i < n; i++) stereo[2 * i] = stereo[2 * i + 1] = mono[i];
        fos_mix_monitor(s_mix, slot, stereo, n);
        mono += n;
        count -= n;
    }
    unlock();
}

void fos_player_monitor_analyse(int slot, float *bars, int nbars, float *wave, int nwave, float *peak)
{
    if (slot < 0 || !s_mix) return;
    lock();
    fos_mix_analyse(s_mix, slot, 0, bars, nbars, wave, nwave, peak);
    unlock();
}

void fos_player_monitor_close(int slot)
{
    if (slot < 0 || !s_mix) return;
    lock();
    fos_mix_close(s_mix, slot);
    unlock();
}
