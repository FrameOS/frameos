#include "fos_record.h"

#include <stdio.h>
#include <string.h>
#include <time.h>

#include "freertos/FreeRTOS.h"
#include "freertos/semphr.h"
#include "freertos/task.h"

#include "esp_heap_caps.h"

#include "fos_assets.h"
#include "fos_assets_flash.h"
#include "fos_assets_path.h"
#include "fos_audio_pcm.h"
#include "fos_audio_player.h"
#include "fos_client.h"
#include "fos_codec.h"
#include "fos_config.h"
#include "fos_led.h"
#include "fos_mic.h"
#include "fos_mix.h"
#include "fos_scenes.h"
#include "fos_wav.h"

#define RATE FOS_MIC_SAMPLE_RATE_HZ
#define BLOCKS_A_WRITE 8          /* 4 KB, half a second */
#define MAX_SECONDS_DEFAULT 300
#define MAX_SECONDS_MOST 3600

typedef struct {
    bool used;
    int32_t id;
    char scene[FOS_PLAYER_KEY_MAX];
    char key[FOS_PLAYER_KEY_MAX];
    char to[192];
    char storage[16];
    char input[8];
    volatile fos_rec_state_t state;
    volatile bool stop;
    volatile bool paused;
    volatile bool finished;   /* the task let go of the file */
    char error[96];
    uint32_t max_seconds;
    volatile uint32_t frames;
    volatile uint32_t bytes;
    int monitor;
} recording_t;

static SemaphoreHandle_t s_lock = NULL;
static recording_t s_rec;       /* one microphone: one recording */
static int32_t s_next_id = 1;

static bool microphone(void)
{
    const fos_config_t *config = fos_config();
    return (config->mic_pins.clk >= 0 && config->mic_pins.data >= 0) || fos_codec_has_mic();
}

bool fos_record_available(void)
{
    return microphone() && !fos_config()->microphone_off;
}

bool fos_record_active(void)
{
    return s_rec.used && (s_rec.state == FOS_REC_STARTING || s_rec.state == FOS_REC_RECORDING ||
                          s_rec.state == FOS_REC_PAUSED);
}

static void fail(recording_t *r, const char *why)
{
    snprintf(r->error, sizeof(r->error), "%s", why);
    r->state = FOS_REC_ERROR;
    printf("record: %s/%s: %s\n", r->scene, r->key, why);
}

static void record_task(void *arg)
{
    recording_t *r = arg;
    const fos_config_t *config = fos_config();
    int16_t *pcm = heap_caps_malloc(FOS_IMA_BLOCK_SAMPLES * 2, MALLOC_CAP_8BIT);
    uint8_t *out = heap_caps_malloc(FOS_IMA_BLOCK_BYTES * BLOCKS_A_WRITE, MALLOC_CAP_8BIT);
    fos_assets_writer_t *writer = heap_caps_calloc(1, sizeof(*writer), MALLOC_CAP_INTERNAL | MALLOC_CAP_8BIT);
    bool open = false, mic = false, led = false;
    if (!pcm || !out || !writer) {
        fail(r, "no memory to record");
        goto done;
    }
    /* The voice chat listens: the recording waits for the microphone. */
    while (!r->stop) {
        esp_err_t err = fos_mic_start(config->mic_pins.clk, config->mic_pins.data, config->mic_pins.pwr);
        if (err == ESP_OK) {
            mic = true;
            break;
        }
        if (err != ESP_ERR_INVALID_STATE) {
            fail(r, "the microphone did not start");
            goto done;
        }
        vTaskDelay(pdMS_TO_TICKS(200));
    }
    if (!mic) goto done;
    const char *err = NULL;
    fos_assets_use_storage(r->storage);
    esp_err_t opened = fos_assets_write_begin(r->to, writer, &err);
    if (opened != ESP_OK) {
        fos_assets_use_storage(NULL);
        fail(r, err && strcmp(err, "invalid_path") == 0 ? "not a path in the assets" : "could not write the file");
        goto done;
    }
    open = true;
    /* On the flash (no card: the state partition, the scenes' too) it takes
     * half of what is free at its start at most, beside the reserve the
     * flash's files keep for the scene store (fos_assets_flash.c). */
    int64_t flash_free = fos_assets_flash_free_bytes_at(writer->final_path);
    uint32_t max_bytes = flash_free < 0 ? 0 : (uint32_t)(flash_free / 2 > 0x7fffffff ? 0x7fffffff : flash_free / 2);
    uint8_t header[FOS_WAV_HEADER_MAX];
    size_t header_len = fos_wav_header(header, RATE, 1, true, 0, 0);
    fos_assets_write_chunk(writer, header, header_len);
    r->bytes = (uint32_t)header_len;
    r->state = FOS_REC_RECORDING;
    /* The LED on while it hears, and the recording mark on the panel
     * (fos_client.c: over every render, and at once where that is cheap). */
    fos_led_hold(true);
    led = true;
    fos_client_hearing_changed();
    printf("record: %s/%s into %s\n", r->scene, r->key, r->to);
    fos_ima_t ima;
    fos_ima_init(&ima);
    size_t have = 0, queued = 0;
    uint32_t data = 0;
    uint32_t away = 0, paused_heard = 0;
    while (!r->stop) {
        size_t got = 0;
        if (fos_mic_read(pcm + have, (FOS_IMA_BLOCK_SAMPLES - have) * 2, &got, 200) != ESP_OK) {
            fail(r, "the microphone stopped");
            break;
        }
        size_t samples = got / 2;
        if (samples == 0) continue;
        fos_pcm_gain(pcm + have, samples, fos_input_gain_q16(config->input_gain));
        fos_player_monitor(r->monitor, pcm + have, (uint32_t)samples);
        if (r->paused) {
            r->state = FOS_REC_PAUSED;
            /* Heard for the meter, not kept. It still ends when its scene
             * leaves or the microphone is switched off: looked at once a
             * block's worth of it, as below. */
            paused_heard += (uint32_t)samples;
            if (paused_heard < FOS_IMA_BLOCK_SAMPLES) continue;
            paused_heard = 0;
            away = fos_scenes_showing(r->scene) ? 0 : away + 1;
            if (config->microphone_off || away >= 3) break;
            continue;
        }
        r->state = FOS_REC_RECORDING;
        have += samples;
        if (have < FOS_IMA_BLOCK_SAMPLES) continue;
        queued += fos_ima_encode_block(&ima, pcm, (uint32_t)have, out + queued);
        r->frames += (uint32_t)have;
        have = 0;
        if (queued >= (size_t)FOS_IMA_BLOCK_BYTES * BLOCKS_A_WRITE) {
            if (fos_assets_write_chunk(writer, out, queued) != ESP_OK) {
                fail(r, "the storage is full");
                queued = 0;
                break;
            }
            data += (uint32_t)queued;
            r->bytes = (uint32_t)header_len + data;
            queued = 0;
        }
        /* Its scene left the panel, the microphone was switched off, the
         * time it may take is up: it ends. Looked at every block (64 ms);
         * the scene's absence three looks in a row (the render task writes
         * what shows unlocked, and a built-in scene over it is a moment). */
        away = fos_scenes_showing(r->scene) ? 0 : away + 1;
        if (config->microphone_off || r->frames >= r->max_seconds * RATE || away >= 3) break;
        if (flash_free >= 0 && data + queued + FOS_IMA_BLOCK_BYTES * BLOCKS_A_WRITE > max_bytes) {
            printf("record: %s/%s ends: half the flash's free room\n", r->scene, r->key);
            break;
        }
    }
    /* The last of it: a short block, then the header with the sizes. */
    if (have > 0) {
        queued += fos_ima_encode_block(&ima, pcm, (uint32_t)have, out + queued);
        r->frames += (uint32_t)have;
    }
    if (queued > 0 && fos_assets_write_chunk(writer, out, queued) == ESP_OK) data += (uint32_t)queued;
    header_len = fos_wav_header(header, RATE, 1, true, data, r->frames);
    if (fseek(writer->file, 0, SEEK_SET) == 0) fwrite(header, 1, header_len, writer->file);
    if (fos_assets_write_commit(writer, &err) == ESP_OK) {
        r->bytes = (uint32_t)header_len + data;
        if (r->state != FOS_REC_ERROR) r->state = FOS_REC_DONE;
        printf("record: %s/%s done, %.1f s, %lu bytes\n", r->scene, r->key, (double)r->frames / RATE,
               (unsigned long)r->bytes);
    } else if (r->state != FOS_REC_ERROR) {
        fail(r, "could not write the file");
    }
    open = false;
    fos_assets_use_storage(NULL);
done:
    if (open) fos_assets_write_abort(writer);
    if (mic) fos_mic_stop();
    if (led) fos_led_hold(false);
    if (r->state != FOS_REC_ERROR && r->state != FOS_REC_DONE) r->state = FOS_REC_DONE;
    if (mic) fos_client_hearing_changed(); /* the mark off the panel */
    heap_caps_free(pcm);
    heap_caps_free(out);
    heap_caps_free(writer);
    fos_player_monitor_close(r->monitor);
    r->monitor = -1;
    r->finished = true;
    vTaskDelete(NULL);
}

static void view_of(const recording_t *r, fos_record_view_t *out)
{
    memset(out, 0, sizeof(*out));
    out->id = r->id;
    out->state = r->state;
    out->bytes = r->bytes;
    out->rate = RATE;
    out->time = (double)r->frames / RATE;
    snprintf(out->to, sizeof(out->to), "%s", r->to);
    snprintf(out->storage, sizeof(out->storage), "%s", r->storage);
    snprintf(out->input, sizeof(out->input), "%s", r->input);
    snprintf(out->error, sizeof(out->error), "%s", r->error);
}

/* recordings/<key> <date> <time>.wav, or `to` with its extension made .wav. */
/* `most` is the longest path the storage takes: the internal flash's names
 * are short (fos_assets_flash.c), and there a recording named by default is
 * named by its date and time alone, still under recordings/. */
static bool path_for(const char *key, const char *to, size_t most, char *out, size_t cap)
{
    char raw[192];
    if (to && to[0]) {
        snprintf(raw, sizeof(raw), "%s", to);
        char *dot = strrchr(raw, '.');
        char *slash = strrchr(raw, '/');
        if (dot && (!slash || dot > slash)) *dot = '\0';
        strlcat(raw, ".wav", sizeof(raw));
    } else {
        time_t now = time(NULL);
        struct tm tm;
        localtime_r(&now, &tm);
        /* Not strftime: newlib's brings its own formatter (14 KB). */
        snprintf(raw, sizeof(raw), "recordings/%.64s %04d-%02d-%02d %02d-%02d-%02d.wav", key,
                 tm.tm_year + 1900, tm.tm_mon + 1, tm.tm_mday, tm.tm_hour, tm.tm_min, tm.tm_sec);
        if (strlen(raw) > most)
            snprintf(raw, sizeof(raw), "recordings/%02d%02d%02d-%02d%02d%02d.wav", tm.tm_year % 100,
                     tm.tm_mon + 1, tm.tm_mday, tm.tm_hour, tm.tm_min, tm.tm_sec);
    }
    return fos_assets_sanitize_write_path(raw, out, cap);
}

int32_t fos_record(const fos_record_args_t *a, fos_record_view_t *out)
{
    memset(out, 0, sizeof(*out));
    out->state = FOS_REC_ERROR;
    if (!microphone()) {
        snprintf(out->error, sizeof(out->error), "No microphone here");
        return 0;
    }
    if (fos_config()->microphone_off) {
        snprintf(out->error, sizeof(out->error), "The microphone is off");
        return 0;
    }
    if (!s_lock) s_lock = xSemaphoreCreateMutex();
    if (!s_lock) return 0;
    xSemaphoreTake(s_lock, portMAX_DELAY);
    recording_t *r = &s_rec;
    bool same = r->used && strcmp(r->scene, a->scene) == 0 && strcmp(r->key, a->key) == 0;
    if (same && fos_record_active()) {
        r->paused = a->paused;
        view_of(r, out);
        xSemaphoreGive(s_lock);
        return r->id;
    }
    /* Done (or failed after it recorded): it stays so until another key or
     * stopRecord, so a scene that calls every render starts no second file.
     * As on a Pi, one stopped is let go (stopRecord lets it go once the file
     * is whole; this is for one whose file was still being written then), and
     * so is one that failed before it heard anything (its file could not be
     * opened, the microphone did not start): the next call starts again.
     * Kept, one take answered every later press of Voice memos. */
    const bool let_go = r->finished && (r->stop || (r->state == FOS_REC_ERROR && r->frames == 0));
    if (same && !fos_record_active() && !let_go) {
        view_of(r, out);
        xSemaphoreGive(s_lock);
        return r->id;
    }
    if (r->used && fos_record_active()) {
        xSemaphoreGive(s_lock);
        snprintf(out->error, sizeof(out->error), "the microphone is recording for %.40s", r->key);
        return 0;
    }
    if (r->used && !r->finished) {
        xSemaphoreGive(s_lock);
        snprintf(out->error, sizeof(out->error), "the last recording is still being written");
        return 0;
    }
    memset(r, 0, sizeof(*r));
    r->used = true;
    r->id = s_next_id++;
    snprintf(r->scene, sizeof(r->scene), "%s", a->scene);
    snprintf(r->key, sizeof(r->key), "%s", a->key);
    snprintf(r->storage, sizeof(r->storage), "%s", a->storage && a->storage[0] ? a->storage : "assets");
    const fos_config_t *config = fos_config();
    snprintf(r->input, sizeof(r->input), "%s", config->mic_pins.clk >= 0 && config->mic_pins.data >= 0 ? "pdm" : "codec");
    r->max_seconds = a->max_seconds ? (a->max_seconds > MAX_SECONDS_MOST ? MAX_SECONDS_MOST : a->max_seconds)
                                    : MAX_SECONDS_DEFAULT;
    r->paused = a->paused;
    r->state = FOS_REC_STARTING;
    r->monitor = -1;
    const bool flash = strcmp(r->storage, "internal") == 0 || fos_assets_flash_active();
    const size_t most = flash ? fos_assets_flash_path_max() : sizeof(r->to) - 1;
    if (!path_for(a->key, a->to, most, r->to, sizeof(r->to))) {
        fail(r, "not a path in the assets");
        r->finished = true;
    } else if (strlen(r->to) > most) {
        /* Said now: the file would be refused only when it is whole. */
        char why[96];
        snprintf(why, sizeof(why), "a name of %u characters at most on the frame's internal storage", (unsigned)most);
        fail(r, why);
        r->finished = true;
    } else {
        char source[FOS_MIX_KEY_MAX];
        snprintf(source, sizeof(source), "%s/%s", a->scene, a->key);
        r->monitor = fos_player_monitor_open(source);
        /* An internal stack: it writes the file, and the flash is written
         * with the cache off. Above the render task, which may run a scene
         * for seconds while the microphone's 190 ms ring fills. */
        if (xTaskCreate(record_task, "fos_record", 4096, r, 6, NULL) != pdPASS) {
            fos_player_monitor_close(r->monitor);
            fail(r, "no memory to record");
            r->finished = true;
        }
    }
    view_of(r, out);
    int32_t id = r->state == FOS_REC_ERROR ? 0 : r->id;
    xSemaphoreGive(s_lock);
    return id;
}

int32_t fos_record_find(const char *scene, const char *key, bool stop, fos_record_view_t *out)
{
    memset(out, 0, sizeof(*out));
    out->state = FOS_REC_NONE;
    if (!s_lock) return 0;
    xSemaphoreTake(s_lock, portMAX_DELAY);
    recording_t *r = &s_rec;
    bool same = r->used && strcmp(r->scene, scene) == 0 && strcmp(r->key, key) == 0;
    if (same && stop) {
        r->stop = true;
        /* The file is whole when stopRecord returns: its last block and
         * header are written within a block's time (64 ms) and a write. */
        for (int i = 0; i < 100 && !r->finished; i++) vTaskDelay(pdMS_TO_TICKS(20));
    }
    if (same) view_of(r, out);
    int32_t id = same ? r->id : 0;
    /* Stopped and whole, the take is let go, as on a Pi: its key records
     * anew at the next call, and asked alone it is gone. */
    if (same && stop && r->finished) r->used = false;
    xSemaphoreGive(s_lock);
    return id;
}

void fos_record_analyse(int32_t id, float *bars, int nbars, float *wave, int nwave, float *peak)
{
    if (s_rec.used && s_rec.id == id && s_rec.monitor >= 0) {
        fos_player_monitor_analyse(s_rec.monitor, bars, nbars, wave, nwave, peak);
        return;
    }
    if (bars) memset(bars, 0, sizeof(float) * (size_t)(nbars > 0 ? nbars : 0));
    if (wave) memset(wave, 0, sizeof(float) * (size_t)(nwave > 0 ? nwave : 0));
    if (peak) peak[0] = peak[1] = 0;
}

void fos_record_microphone_off(void)
{
    if (fos_record_active()) s_rec.stop = true;
}

int fos_record_sources(fos_play_source_t *out, int max)
{
    if (!s_lock || max <= 0) return 0;
    xSemaphoreTake(s_lock, portMAX_DELAY);
    const recording_t *r = &s_rec;
    int n = 0;
    if (fos_record_active()) {
        memset(out, 0, sizeof(*out));
        strlcpy(out->source, r->scene, sizeof(out->source));
        strlcat(out->source, "/", sizeof(out->source));
        strlcat(out->source, r->key, sizeof(out->source));
        memcpy(out->scene, r->scene, sizeof(out->scene));
        memcpy(out->key, r->key, sizeof(out->key));
        out->kind = FOS_SOURCE_RECORD;
        out->state = r->state == FOS_REC_PAUSED || r->paused ? FOS_PLAY_PAUSED
                     : r->state == FOS_REC_RECORDING          ? FOS_PLAY_PLAYING
                                                              : FOS_PLAY_LOADING;
        out->background = true;
        out->level = 100;
        const char *name = strrchr(r->to, '/');
        strlcpy(out->label, name ? name + 1 : r->to, sizeof(out->label));
        n = 1;
    }
    xSemaphoreGive(s_lock);
    return n;
}
