#include "fos_schedule.h"
#include "fos_schedule_catchup.h"
#include "fos_tz.h"

#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <time.h>
#include <unistd.h>

#include "esp_attr.h"
#include "esp_log.h"
#include "esp_system.h"

#include "freertos/FreeRTOS.h"
#include "freertos/semphr.h"
#include "freertos/task.h"

#include "nvs.h"

#include "cJSON.h"
#include "fos_events.h"
#include "fos_events_gen.h"
#include "fos_wifi.h"
#include "frameos_nim.h"

static const char *TAG = "fos_schedule";

#define SCHEDULE_PATH "/state/schedule.json"
#define SCHEDULE_TMP_PATH "/state/schedule.json.tmp"
#define SCHEDULE_MAX_BYTES (32 * 1024)
#define SCHEDULE_MAX_EVENTS 64
/* The longest event name of the contract (docs/events-contract.json), NUL included. */
#define SCHEDULE_EVENT_NAME_LEN (FOS_CUSTOM_EVENT_MAX_NAME_LENGTH + 1)
#define SCHEDULE_PAYLOAD_LEN 512

typedef struct {
    int8_t minute;   /* 0-59 */
    int8_t hour;     /* 0-23 */
    int8_t weekday;  /* 0 daily, 1-7 mon-sun, 8 weekdays, 9 weekends */
    char event[SCHEDULE_EVENT_NAME_LEN];
    char payload[SCHEDULE_PAYLOAD_LEN];
} schedule_event_t;

static SemaphoreHandle_t s_lock = NULL;
static schedule_event_t *s_events = NULL;
static int s_event_count = 0;
static int s_utc_offset_minutes = 0;
/* The last evaluated minute survives a deep sleep: the tick loops that call
 * fos_schedule_tick run only while the frame stays awake, so on a battery
 * frame's wake this cursor is what the catch-up window replays from — events
 * whose minutes fell inside the sleep fire late here, oldest first (the slow
 * render's rule in fos_schedule_catchup.h, now also the deep-sleep's), instead
 * of being lost with a fresh boot's volatile zero. */
RTC_DATA_ATTR static int64_t s_last_fired_minute = -1;

/* The reboot marker + catch-up window rules live in fos_schedule_catchup.h
 * (host-tested); this file persists the marker and applies the window. */
#define SCHEDULE_FIRED_NVS_KEY "sched_fired"

static void persist_fired_minute(int64_t minute)
{
    nvs_handle_t nvs;
    if (nvs_open("frameos", NVS_READWRITE, &nvs) == ESP_OK) {
        nvs_set_i64(nvs, SCHEDULE_FIRED_NVS_KEY, minute);
        nvs_commit(nvs);
        nvs_close(nvs);
    }
}

static int64_t load_persisted_fired_minute(void)
{
    int64_t minute = -1;
    nvs_handle_t nvs;
    if (nvs_open("frameos", NVS_READONLY, &nvs) == ESP_OK) {
        if (nvs_get_i64(nvs, SCHEDULE_FIRED_NVS_KEY, &minute) != ESP_OK) minute = -1;
        nvs_close(nvs);
    }
    return minute;
}

static bool ensure_lock(void)
{
    if (s_lock == NULL) s_lock = xSemaphoreCreateMutex();
    return s_lock != NULL;
}

void fos_schedule_set_utc_offset_minutes(int minutes)
{
    if (minutes < -14 * 60 || minutes > 14 * 60) return;
    if (s_utc_offset_minutes == minutes) return;
    s_utc_offset_minutes = minutes;
    nvs_handle_t nvs;
    if (nvs_open("frameos", NVS_READWRITE, &nvs) == ESP_OK) {
        nvs_set_i32(nvs, "utc_offset_min", minutes);
        nvs_commit(nvs);
        nvs_close(nvs);
    }
}

int fos_schedule_utc_offset_minutes(void)
{
    return s_utc_offset_minutes;
}

int fos_schedule_event_count(void)
{
    return s_event_count;
}

/* Parse into a fresh array; returns count or -1 on structural failure.
 * Individual malformed events are skipped, mirroring the tolerant Pi
 * loader. Accepts either the events object or {"schedule": {...}}. */
static int parse_events(const char *json, size_t len, schedule_event_t **out)
{
    *out = NULL;
    cJSON *root = cJSON_ParseWithLength(json, len);
    if (root == NULL) return -1;
    const cJSON *container = cJSON_GetObjectItem(root, "schedule");
    if (!cJSON_IsObject(container)) container = root;
    const cJSON *events = cJSON_GetObjectItem(container, "events");
    if (!cJSON_IsArray(events)) {
        cJSON_Delete(root);
        return cJSON_IsNull(events) || events == NULL ? 0 : -1;
    }
    int cap = cJSON_GetArraySize(events);
    if (cap > SCHEDULE_MAX_EVENTS) cap = SCHEDULE_MAX_EVENTS;
    schedule_event_t *parsed = cap > 0 ? calloc(cap, sizeof(*parsed)) : NULL;
    if (cap > 0 && parsed == NULL) {
        cJSON_Delete(root);
        return -1;
    }
    int count = 0;
    const cJSON *item = NULL;
    cJSON_ArrayForEach(item, events) {
        if (count >= cap) break;
        const cJSON *minute = cJSON_GetObjectItem(item, "minute");
        const cJSON *hour = cJSON_GetObjectItem(item, "hour");
        const cJSON *weekday = cJSON_GetObjectItem(item, "weekday");
        const cJSON *event = cJSON_GetObjectItem(item, "event");
        if (!cJSON_IsNumber(minute) || minute->valuedouble < 0 || minute->valuedouble > 59 ||
            !cJSON_IsNumber(hour) || hour->valuedouble < 0 || hour->valuedouble > 23 ||
            !cJSON_IsString(event) || !event->valuestring[0] ||
            strlen(event->valuestring) >= SCHEDULE_EVENT_NAME_LEN) {
            continue;
        }
        int wd = cJSON_IsNumber(weekday) ? (int)weekday->valuedouble : 0;
        if (wd < 0 || wd > 9) continue;
        schedule_event_t *dst = &parsed[count];
        dst->minute = (int8_t)minute->valuedouble;
        dst->hour = (int8_t)hour->valuedouble;
        dst->weekday = (int8_t)wd;
        strlcpy(dst->event, event->valuestring, sizeof(dst->event));
        const cJSON *payload = cJSON_GetObjectItem(item, "payload");
        if (cJSON_IsObject(payload)) {
            char *printed = cJSON_PrintUnformatted(payload);
            if (printed != NULL) {
                if (strlen(printed) < SCHEDULE_PAYLOAD_LEN) {
                    strlcpy(dst->payload, printed, sizeof(dst->payload));
                } else {
                    ESP_LOGW(TAG, "event \"%s\" payload over %d bytes, dropped",
                             dst->event, SCHEDULE_PAYLOAD_LEN);
                    cJSON_free(printed);
                    continue;
                }
                cJSON_free(printed);
            }
        }
        if (dst->payload[0] == '\0') strlcpy(dst->payload, "{}", sizeof(dst->payload));
        count++;
    }
    cJSON_Delete(root);
    *out = parsed;
    return count;
}

static void swap_events(schedule_event_t *events, int count)
{
    if (!ensure_lock()) {
        free(events);
        return;
    }
    xSemaphoreTake(s_lock, portMAX_DELAY);
    schedule_event_t *old = s_events;
    s_events = events;
    s_event_count = count;
    xSemaphoreGive(s_lock);
    free(old);
}

/* What /state/schedule.json holds, by length and FNV-1a of its bytes, so a
 * set that changes nothing writes nothing. Every settings fetch and every
 * cloud set_schedule carries the whole schedule, and a write is an open, two
 * unlinks and a rename on SPIFFS: a name lookup each, ~0.5 s apiece on the
 * 32 MB boards' /state. That was about 2 s on the render task after every
 * scene push, in front of whatever was asked next (the bench, 2026-11-22:
 * a switch to a scene waited 7 s). Unknown (false) until init has looked,
 * and again after a write that failed; a length of 0 is no file. In RTC
 * memory: a deep-sleep wake trusts what the frame knew when it went to sleep,
 * so a frame with no schedule does not look for the file again (a lookup of
 * a name that is not there walks the whole partition: 0.55 s of every wake
 * on the reTerminal Sticky, 2026-11-28). */
RTC_DATA_ATTR static bool s_stored_known = false;
RTC_DATA_ATTR static size_t s_stored_len = 0;
RTC_DATA_ATTR static uint32_t s_stored_hash = 0;
/* How many events the stored schedule holds (-1: not parsed): a schedule
 * with none (what a frame without one is sent, `[]`) is not read again after
 * a deep sleep either. */
RTC_DATA_ATTR static int s_stored_events = -1;

static uint32_t fnv1a(const char *bytes, size_t len)
{
    uint32_t h = 2166136261u;
    for (size_t i = 0; i < len; i++) {
        h ^= (uint8_t)bytes[i];
        h *= 16777619u;
    }
    return h;
}

static void remember_stored(const char *json, size_t len, int events)
{
    s_stored_len = json ? len : 0;
    s_stored_hash = json ? fnv1a(json, len) : 0;
    s_stored_events = json ? events : 0;
    s_stored_known = true;
}

static bool stored_already(const char *json, size_t len)
{
    if (!s_stored_known) return false;
    if (json == NULL || len == 0) return s_stored_len == 0;
    return s_stored_len == len && s_stored_hash == fnv1a(json, len);
}

static esp_err_t persist(const char *json, size_t len)
{
    if (json == NULL || len == 0) {
        unlink(SCHEDULE_PATH);
        return ESP_OK;
    }
    FILE *f = fopen(SCHEDULE_TMP_PATH, "wb");
    if (f == NULL) return ESP_FAIL;
    bool ok = fwrite(json, 1, len, f) == len;
    ok = (fclose(f) == 0) && ok;
    if (!ok) {
        unlink(SCHEDULE_TMP_PATH);
        return ESP_FAIL;
    }
    unlink(SCHEDULE_PATH);
    if (rename(SCHEDULE_TMP_PATH, SCHEDULE_PATH) != 0) {
        unlink(SCHEDULE_TMP_PATH);
        return ESP_FAIL;
    }
    return ESP_OK;
}

esp_err_t fos_schedule_set_json(const char *json, size_t len)
{
    if (json == NULL || len == 0) {
        swap_events(NULL, 0);
        if (!stored_already(NULL, 0)) {
            persist(NULL, 0);
            remember_stored(NULL, 0, 0);
        }
        return ESP_OK;
    }
    if (len > SCHEDULE_MAX_BYTES) return ESP_ERR_INVALID_SIZE;
    schedule_event_t *events = NULL;
    int count = parse_events(json, len, &events);
    if (count < 0) return ESP_ERR_INVALID_ARG;
    swap_events(events, count);
    bool unchanged = stored_already(json, len);
    esp_err_t err = ESP_OK;
    if (!unchanged) {
        err = persist(json, len);
        if (err == ESP_OK) {
            remember_stored(json, len, count);
        } else {
            s_stored_known = false;
        }
    }
    char line[176];
    snprintf(line, sizeof(line),
             "{\"event\":\"schedule:set\",\"source\":\"esp32\",\"events\":%d,"
             "\"utcOffsetMinutes\":%d,\"persisted\":%s,\"unchanged\":%s}",
             count, s_utc_offset_minutes, err == ESP_OK ? "true" : "false",
             unchanged ? "true" : "false");
    frameos_nim_log_hook(line);
    return err;
}

esp_err_t fos_schedule_init(void)
{
    if (!ensure_lock()) return ESP_ERR_NO_MEM;
    nvs_handle_t nvs;
    if (nvs_open("frameos", NVS_READONLY, &nvs) == ESP_OK) {
        int32_t offset = 0;
        if (nvs_get_i32(nvs, "utc_offset_min", &offset) == ESP_OK &&
            offset >= -14 * 60 && offset <= 14 * 60) {
            s_utc_offset_minutes = (int)offset;
        }
        nvs_close(nvs);
    }
    if (esp_reset_reason() == ESP_RST_DEEPSLEEP && s_stored_known && s_stored_events == 0) return ESP_OK;
    FILE *f = fopen(SCHEDULE_PATH, "rb");
    if (f == NULL) {
        remember_stored(NULL, 0, 0); /* no schedule stored */
        return ESP_OK;
    }
    fseek(f, 0, SEEK_END);
    long size = ftell(f);
    fseek(f, 0, SEEK_SET);
    if (size <= 0 || size > SCHEDULE_MAX_BYTES) {
        fclose(f);
        return ESP_OK;
    }
    char *buf = malloc((size_t)size + 1);
    if (buf == NULL) {
        fclose(f);
        return ESP_ERR_NO_MEM;
    }
    size_t got = fread(buf, 1, (size_t)size, f);
    fclose(f);
    buf[got] = '\0';
    schedule_event_t *events = NULL;
    int count = parse_events(buf, got, &events);
    if (got == (size_t)size) remember_stored(buf, got, count);
    free(buf);
    if (count < 0) {
        ESP_LOGW(TAG, "stored schedule unparseable, ignoring");
        return ESP_OK;
    }
    swap_events(events, count);
    if (count > 0) ESP_LOGI(TAG, "schedule loaded: %d event(s)", count);
    return ESP_OK;
}

/* 1=Monday..7=Sunday, from a local-time struct tm (tm_wday: 0=Sunday). */
static int weekday_mon_sun(const struct tm *tm_local)
{
    return tm_local->tm_wday == 0 ? 7 : tm_local->tm_wday;
}

static bool weekday_matches(int event_weekday, int today)
{
    switch (event_weekday) {
        case 0: return true;
        case 1: case 2: case 3: case 4: case 5: case 6: case 7:
            return event_weekday == today;
        case 8: return today >= 1 && today <= 5;
        case 9: return today >= 6 && today <= 7;
        default: return false;
    }
}

static void fire_event(const schedule_event_t *event)
{
    char line[256];
    snprintf(line, sizeof(line),
             "{\"event\":\"schedule:fire\",\"source\":\"esp32\","
             "\"name\":\"%s\",\"hour\":%d,\"minute\":%d}",
             event->event, event->hour, event->minute);
    frameos_nim_log_hook(line);
    /* `restart` and `reboot` (the contract's schedule.endsRuntime): the
     * firmware does not come back from the dispatch below, so the minute is
     * remembered first — otherwise the boot that follows catches up on this
     * very entry and reboots again (fos_schedule_catchup.h). The line above is
     * what the owner sees; fos_events.c flushes it before the reset. */
    if (fos_event_spec(event->event)->ends_runtime) {
        persist_fired_minute(s_last_fired_minute);
    }
    /* What the entry means, and whether a schedule may say it at all, is
     * fos_events.c's — the same answer scheduler.nim gets from the shared
     * dispatcher on a Pi. A schedule is data nobody validated: it may switch,
     * render and reboot, it may not replace the installed scenes. This runs on
     * the render task (fos_schedule_tick), so the hand-off to the scene never
     * waits for a render. */
    switch (fos_events_dispatch(FOS_ORIGIN_SCHEDULE, event->event, event->payload)) {
        case FOS_EVENT_REFUSED:
            snprintf(line, sizeof(line),
                     "{\"event\":\"schedule:refused\",\"source\":\"esp32\","
                     "\"name\":\"%s\",\"reason\":\"runtime-only event is not schedulable\"}",
                     event->event);
            frameos_nim_log_hook(line);
            break;
        case FOS_EVENT_FAILED:
            /* A scene id that names nothing, a custom event the scene showing
             * never declared for schedules (the dispatcher logged which). */
            ESP_LOGW(TAG, "scheduled event \"%s\" came to nothing", event->event);
            break;
        default:
            break;
    }
}


bool fos_schedule_tick(void)
{
    if (s_event_count == 0) return false;
    /* Trust the clock itself, not the SNTP flag: the RTC survives soft
     * reboots, so time() can be valid on a boot whose own SNTP timed out. */
    time_t now = time(NULL);
    if (now < 1000000000) return false; /* clock not actually set */
    /* A configured zone (fos_tz, DST-aware) beats the pushed flat offset,
     * which only the backend/cloud can refresh when DST flips. */
    int offset_minutes = fos_tz_active() ? fos_tz_offset_minutes(now) : s_utc_offset_minutes;
    time_t local = now + (time_t)offset_minutes * 60;
    int64_t minute_key = (int64_t)local / 60;
    /* Which minutes to evaluate: fos_schedule_catchup.h (first-tick arming,
     * the reboot marker, the bounded catch-up, a clock stepped backwards). */
    int64_t from = 0;
    if (!fos_schedule_catch_up_window(minute_key,
                                      s_last_fired_minute < 0 ? load_persisted_fired_minute() : -1,
                                      &s_last_fired_minute, &from)) {
        return false;
    }

    bool fired = false;
    if (!ensure_lock()) return false;
    xSemaphoreTake(s_lock, portMAX_DELAY);
    for (int64_t key = from; key <= minute_key; key++) {
        time_t minute_local = (time_t)key * 60;
        struct tm tm_local;
        gmtime_r(&minute_local, &tm_local); /* offset already applied */
        int today = weekday_mon_sun(&tm_local);
        for (int i = 0; i < s_event_count; i++) {
            const schedule_event_t *event = &s_events[i];
            if (event->minute == tm_local.tm_min && event->hour == tm_local.tm_hour &&
                weekday_matches(event->weekday, today)) {
                fire_event(event);
                fired = true;
            }
        }
    }
    xSemaphoreGive(s_lock);
    return fired;
}
