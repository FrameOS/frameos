#include "fos_client.h"
#include "fos_frontlight.h"
#include "fos_cpu.h"
#include "fos_heap_walk.h"
#include "fos_json_guard.h"

#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <strings.h>
#include <sys/time.h>
#include <time.h>

#include "freertos/FreeRTOS.h"
#include "freertos/event_groups.h"
#include "freertos/semphr.h"
#include "freertos/task.h"

#include "esp_crt_bundle.h"
#include "esp_err.h"
#include "esp_app_desc.h"
#include "esp_attr.h"
#include "esp_heap_caps.h"
#include "esp_http_client.h"
#include "fos_http_read.h"
#include "esp_log.h"
#include "esp_system.h"
#include "nvs.h"
#include "esp_sleep.h"
#include "esp_timer.h"
#include "esp_idf_version.h"
#if ESP_IDF_VERSION_MAJOR >= 6
/* Mbed TLS 4 (ESP-IDF 6, the S31's build) hashes through PSA only. */
#include "psa/crypto.h"
#else
#include "mbedtls/sha256.h"
#endif
/* The ROM's inflater (tinfl), for a FOSB version 2 picture. */
#include "miniz.h"

#include "fos_animation.h"
#include "fos_backend_http.h"
#include "fos_battery.h"
#include "fos_buttons.h"
#include "fos_gauge.h"
#include "fos_buzzer.h"
#include "fos_tone.h"
#include "fos_touch.h"
#include "fos_bt.h"
#include "fos_imu.h"
#include "fos_charger.h"
#include "fos_codec.h"
#include "fos_rtc.h"
#include "fos_cloud.h"
#include "fos_checkin.h"
#include "fos_audio_player.h"
#include "fos_config.h"
#include "fos_record.h"
#include "fos_rotation.h"
#include "fos_emdx.h"
#include "fos_events.h"
#include "fos_framebuffer.h"
#include "fos_frame_settings.h"
#include "fos_http.h"
#include "fos_lan_access.h"
#include "fos_mem.h"
#include "fos_ota.h"
#include "fos_panel_draw.h"
#include "fos_press.h"
#include "fos_led.h"
#include "fos_mic.h"
#include "fos_power.h"
#include "fos_panic_note.h"
#include "fos_render_pull.h"
#include "fos_render_relay.h"
#include "cJSON.h"
#include "fos_scenes.h"
#include "fos_scene_state.h"
#include "fos_schedule.h"
#include "fos_settings.h"
#include "fos_status_screen.h"
#include "fos_tz.h"
#include "fos_wake.h"
#include "fos_wifi.h"
#include "frameos_display.h"
#include "usb_disk_panel.h"
#include "frameos_nim.h"
#include "fos_log_ring.h"
#include "fos_commands.h"
#include "fos_restart.h"

static const char *TAG = "fos_client";

#define RENDER_NOW_BIT BIT0
#define INPUT_EVENTS_BIT BIT1
#define COMMANDS_BIT BIT2
/* A voice session ended (fos_client_release_render): its answer goes on the
 * panel now, with the render its tools asked for when there is one. */
#define RELEASE_BIT BIT3
/* Animation mode's frame timer (fos_animation.h): the next frame is due. */
#define FRAME_DUE_BIT BIT4
/* The scene asked for a render (its render rule, after a touch or a key):
 * rendered like RENDER_NOW_BIT, but a run of them is a burst
 * (fos_animation.h), not one loud frame each. */
#define SCENE_RENDER_BIT BIT5
/* The backend link task (below) has something for the render task: commands
 * it pulled, or scenes or settings it saw change. */
#define LINK_BIT BIT6
/* app_main is done booting (fos_client_resume): the scenes are queued, the
 * cloud and the HTTP server are up, and the render task may begin. Its own
 * bit since 2026-11-11; from #509 it was INPUT_EVENTS_BIT's. A key pressed or
 * the glass touched while the frame booted (a button wake, mostly) started
 * the render task before fos_scenes_init: its first pass found no scene and
 * put the "No scenes installed yet" status screen on the panel, the pass
 * after it the scene (E1002, E1003). And left set, it was a key to
 * image_push_write, so every boot's first picture push to a backend gave up. */
#define START_RENDER_LOOP_BIT BIT7
/* A restart is coming and its notice waits for this task (fos_restart_notice). */
#define RESTART_NOTICE_BIT BIT8
/* One bit each: the sum of distinct powers of two is their OR. */
_Static_assert((RENDER_NOW_BIT + INPUT_EVENTS_BIT + COMMANDS_BIT + RELEASE_BIT + FRAME_DUE_BIT +
                SCENE_RENDER_BIT + LINK_BIT + START_RENDER_LOOP_BIT + RESTART_NOTICE_BIT) ==
                   (RENDER_NOW_BIT | INPUT_EVENTS_BIT | COMMANDS_BIT | RELEASE_BIT | FRAME_DUE_BIT |
                    SCENE_RENDER_BIT | LINK_BIT | START_RENDER_LOOP_BIT | RESTART_NOTICE_BIT),
               "fos_client event group bits must be distinct");
/* The classic ESP32 has about 300 KB of internal RAM and no PSRAM, and its
 * thin client holds an 800x480 three-color picture (96 KB) beside Wi-Fi and
 * a TLS session: its render task gets the stack a thin client's pass uses
 * (no Nim, no QuickJS). The C3 keeps the stack it has always had. */
#if CONFIG_IDF_TARGET_ESP32
#define CLIENT_TASK_STACK_BYTES 12288
#else
#define CLIENT_TASK_STACK_BYTES 40960
#endif

/* Below FOS_POWER_CRITICAL_MV (fos_power.h) for two passes running we stop
 * rendering and sleep this long to protect the cell. */
#define FOS_BATTERY_CRITICAL_SLEEP_SEC (6 * 3600)
/* The two ADC bursts behind one pass-start reading are this far apart; a
 * Wi-Fi TX burst that sagged the first one has moved on by the second. */
#define FOS_BATTERY_RESAMPLE_GAP_MS 60
/* How old a battery and charger reading a pass that answers input may reuse:
 * an idle frame runs no pass to refresh it, and the pass after the input hold
 * releases reads a new one. */
#define FOS_POWER_READING_REUSE_US (600 * 1000000LL)
/* And a pass of a steady run (an animation, a burst): its housekeeping comes
 * once a second, and a fresh reading is the gap above on the render task,
 * plus the gauge and the charger over I2C (a frame and more of every second
 * of the AMOLED 1.75's animations, 2026-11-26). A cell does not go critical
 * in half a minute. */
#define FOS_POWER_READING_STEADY_REUSE_US (30 * 1000000LL)

/* How long a deep sleep waits for the cloud task to finish streaming the
 * frame's image (an `image_get` the provider queued on this pass's `render`
 * announcement, or one that waited out the sleep in the command queue). The
 * 960 KB E1004 BMP takes a few seconds; the cap is for a stalled socket. */
#define FOS_ASSET_SLEEP_HOLD_MAX_SEC 45

/* How long to hold the boot open for the provider's management socket before
 * a deep sleep, so queued commands can land (each arriving verb arms the
 * keep-awake hold and cancels this pass's sleep). */
#define FOS_CLOUD_SLEEP_GRACE_SEC 20

/* A touch board joins Wi-Fi in the background while it draws its first
 * picture (main.c, touch_setup). A deep sleep before the join lands would
 * leave that picture without its data and the backend without the frame
 * until the next wake: the sleep waits for the join this long after boot,
 * the classic boot's own connect timeout (WIFI_CONNECT_TIMEOUT_MS). */
#define FOS_WIFI_JOIN_SLEEP_HOLD_SEC 45
static bool s_wifi_join_waited = false;
/* How this boot treats Wi-Fi (main.c, fos_wake_wifi_plan): the first picture
 * before its pulls; the first render after the join (a timer wake), until
 * a touch or a key; the frame page on the first pass when there is nothing
 * to join and no scene. */
static bool s_render_first = false;
static bool s_join_first = false;
static bool s_frame_page_first = false;
/* A render began this boot: a join after it draws again (fos_client_render_after_join). */
static bool s_render_begun = false;

void fos_client_set_boot_wifi(bool render_first, bool join_first, bool frame_page)
{
    s_render_first = render_first;
    s_join_first = join_first;
    s_frame_page_first = frame_page;
}

void fos_client_render_after_join(void)
{
    if (__atomic_load_n(&s_render_begun, __ATOMIC_SEQ_CST)) fos_client_render_now();
}

/* How long the first pass of a boot waits for the provider's session to
 * come up and deliver what waited out the sleep (the hub's ready frame says
 * how many verbs that is) before it renders. Observed on an E1004: the
 * session was ready 6 s after boot and the queued switch landed 3 s later,
 * by which time the previous scene was 10 s into a 34 s render that the
 * switch then threw away. Bounded for a cloud that does not answer; the
 * pass-end grace is skipped when this already waited the socket out. */
#define FOS_CLOUD_BOOT_COMMANDS_WAIT_MS 20000

/* A deep sleep must not cut an OTA short. The cloud OTA runs in its own task
 * for minutes (a 3 MB image over TLS plus flash writes), while the verb that
 * started it holds the frame awake for 15 s — so a battery frame used to
 * halt the CPU mid-download every wake, come back on the old image, be told
 * again, and repeat forever, each cycle costing a couple of minutes of
 * battery and leaving no trace but "downloading". Hold the sleep while the
 * OTA is busy, up to this long; a finished OTA reboots, a failed one clears
 * the busy flag and the sleep proceeds. */
#define FOS_OTA_SLEEP_HOLD_MAX_SEC (15 * 60)

/* How long to wait for the cloud log queue to reach the wire before the CPU
 * halts. Everything logged after the panel refresh — render:done, the
 * metrics sample with the battery reading, the sleep forecast — used to be
 * lost: the tap queues lines for the cloud task's 1 s tick, and
 * esp_deep_sleep came first. Observed on a v2026.8.40 E1004: not one battery
 * sample in 20 hours of deep-sleep cycles. */
#define FOS_SLEEP_LOG_DRAIN_MS 2500

/* A deep-sleeping frame's wake this close to the render renders instead of
 * sleeping again, and a render wake sleeps 1/64 long (1.6%, past the timer's
 * ~1% fast drift), by at most this much. */
#define FOS_SLEEP_EARLY_WAKE_SEC 60
#define FOS_SLEEP_MAX_STRETCH_SEC 300

/* When a deep-sleeping frame wakes only to check for commands
 * (wake_check_seconds), the scheduled render survives the reboot here; the
 * RTC domain keeps both this variable and the system clock through deep
 * sleep. 0 = unknown, render on the next pass. */
RTC_DATA_ATTR static time_t s_next_render_due;
/* The pass-start power decision's memory (fos_power.h): the last believed
 * cell reading and the confirmation streaks that keep one bad ADC burst
 * from switching deep sleep off or parking the frame for six hours. */
RTC_DATA_ATTR static fos_power_state_t s_power_state;
/* The gauge's last word on the input (fos_gauge_on_input): -1 none since a
 * cold boot, 0 the cell, 1 USB. Kept through a deep sleep, so the first
 * reading after it knows the sleep began on the cell. */
RTC_DATA_ATTR static int8_t s_gauge_input = -1;

/* USB in or not, by the fuel gauge (a board with no charger to ask). */
static bool gauge_on_input(const fos_gauge_status_t *gauge)
{
    bool asleep = s_gauge_input == 0 && esp_reset_reason() == ESP_RST_DEEPSLEEP &&
                  esp_timer_get_time() < (int64_t)FOS_GAUGE_STALE_AFTER_WAKE_MS * 1000;
    bool on_input = fos_gauge_on_input(gauge, asleep);
    s_gauge_input = on_input ? 1 : 0;
    return on_input;
}

/* Rendering on the server (docs/server-rendering.md, fos_render_pull.h). The
 * picture the last pull put on the panel, so a wake asks for it with
 * If-None-Match and an unchanged picture costs no download and no refresh.
 * A deep sleep keeps it; a reset forgets it (the stored display hash still
 * skips the refresh then). */
RTC_DATA_ATTR static fos_render_pull_shown_t s_pull_shown;
/* The cloud refused to render for this frame (403): a board with a runtime
 * renders itself until then (wall-clock seconds); 0 when it has not, which
 * is also what says a refusal was logged (note_pull_refused). */
RTC_DATA_ATTR static uint32_t s_pull_refused_until;
/* The deep sleep mark is on the glass over the last picture (draw_sleep_mark):
 * the stored picture's hash no longer describes what the panel shows, and a
 * check-in wake that drew nothing need not draw it again. A picture put on
 * the glass clears it. */
RTC_DATA_ATTR static bool s_sleep_mark_on_glass;
/* Whether this board can run its scenes (main.c, at boot). */
static bool s_local_render_capable = false;
/* The render mode the board booted with. A USB disk has a canvas only where
 * it renders, made at boot at a size by its memory (main.c): it renders the
 * way it booted until the restart a change of mode takes. Rendered the other
 * way, a thin client's 1440x2560 asked an 8 MB board for a 7.4 MB canvas (an
 * OOM abort, 2026-12-06). */
static fos_render_mode_t s_boot_render_mode = FOS_RENDER_REMOTE;
/* Something other than a render drew the panel (fos_client_note_panel_drawn). */
static bool s_panel_drawn_elsewhere = false;
/* The lines the plain status screen last put on the panel (show_plain_status),
 * as a sum of their text: 0 once anything else drew it. Kept through a deep
 * sleep, so a frame that wakes to the same lines leaves its e-paper alone. */
RTC_DATA_ATTR static uint32_t s_plain_status;
/* How long the last good pass took to produce its picture: the scene on
 * this frame, or the pull. Metrics `renderSceneMs`; the battery forecast's
 * estimate of what rendering on the server would save. */
static int64_t s_last_scene_ms = 0;

/* FrameOS embedded bitmap wire format ("FOSB"):
 * magic[4] ver(u8) format(u8) width(u16le) height(u16le) reserved(u16le),
 * then the packed payload bytes for the current FOS_PIXEL_* format. */
#define FOSB_HEADER_LEN 12
#define FOS_DISPLAY_STATE_MAGIC 0x46534453u /* "FSDS" */
#define FOS_DISPLAY_HASH_LEN 32
#define FOS_DISPLAY_STATE_PANEL_LEN 32
#define FOS_SNAPSHOT_MIN_PSRAM_AFTER_COPY (1024u * 1024u)

typedef struct {
    uint32_t magic;
    uint16_t width;
    uint16_t height;
    uint8_t format;
    uint8_t reserved[3];
    uint32_t len;
    char panel[FOS_DISPLAY_STATE_PANEL_LEN];
    uint8_t sha256[FOS_DISPLAY_HASH_LEN];
} fos_display_state_t;

static EventGroupHandle_t s_events;
static SemaphoreHandle_t s_snapshot_lock;
static portMUX_TYPE s_keep_awake_lock = portMUX_INITIALIZER_UNLOCKED;
static uint32_t s_render_count = 0;
/* Passes that reached render_once this boot, failed or not: what
 * fos_client_render_pending() means by "the wake's render is still owed". */
static uint32_t s_render_attempts = 0;
static int64_t s_last_render_ms = 0;
static uint8_t *s_last_frame = NULL;
/* True when s_last_frame IS the boot-time framebuffer reservation (borrowed,
 * never freed here) rather than a copy this file owns. The reservation holds
 * the last packed render until someone borrows it again, so a preview costs
 * no PSRAM at all — the 8 MB E1004 could never afford the 960 KB copy and
 * shipped "hash only" snapshots, i.e. no image, on every render. */
static bool s_last_frame_borrowed = false;
static size_t s_last_frame_len = 0;
static int s_last_frame_width = 0;
static int s_last_frame_height = 0;
static fos_pixel_format_t s_last_frame_format = FOS_PIXEL_1BPP;
static uint32_t s_last_frame_render_count = 0;
static int64_t s_last_frame_render_ms = 0;
static int64_t s_keep_awake_until_us = 0;
static bool s_display_state_loaded = false;
static bool s_display_state_valid = false;
static bool s_last_refresh_skipped = false;
/* The scene whose picture is on the glass: a new one gets a full refresh. */
static char s_refresh_scene_id[128] = "";
static fos_display_state_t s_display_state;
/* While somebody taps an e-paper with a partial waveform, the hash of each
 * picture is not written to flash after its update (an NVS commit, 12 ms with
 * the cache off on both cores, every tap), and where the controller keeps the
 * picture (the IT8951) it is not even worked out: a SHA-256 of 1.3 MB was 40
 * ms between the render and the upload (2026-11-24), and the controller's
 * tile digests skip an unchanged picture anyway. What is owed is written once
 * the tapping stops (the input hold's release) and before a deep sleep
 * (pay_display_state). Flash holds no hash in between (erased at the first
 * picture that owes one): a reset meanwhile refreshes the first picture after
 * it instead of skipping it under a hash of one the glass no longer shows.
 * Pictures that come quickly without a tap (fos_pictures_fast: a clock's
 * seconds) owe theirs the same way, until 2.5 s bring no new one. */
static bool s_display_state_owed = false;
static uint32_t s_display_state_owed_render = 0;
static bool s_display_state_in_flash = true; /* not known at boot: as if */

static void load_display_state(void);

uint32_t fos_client_render_count(void) { return s_render_count; }

static TaskHandle_t s_client_task = NULL;

bool fos_client_on_render_task(void)
{
    return s_client_task != NULL && xTaskGetCurrentTaskHandle() == s_client_task;
}

size_t fos_client_task_stack_free(void)
{
    return s_client_task != NULL ? (size_t)uxTaskGetStackHighWaterMark(s_client_task) : 0;
}
int64_t fos_client_last_render_ms(void) { return s_last_render_ms; }
bool fos_client_last_refresh_skipped(void) { return s_last_refresh_skipped; }

/* ------------------------------------------------- rendering on the server */

void fos_client_set_local_render_capable(bool capable)
{
    s_local_render_capable = capable;
    s_boot_render_mode = fos_config()->render_mode;
}
bool fos_client_local_render_capable(void) { return s_local_render_capable; }

const char *fos_client_render_mode_name(void)
{
    return (s_local_render_capable && fos_config()->render_mode == FOS_RENDER_LOCAL) ? "local" : "remote";
}

void fos_client_render_mode_changed(void)
{
    __atomic_store_n(&s_pull_refused_until, 0u, __ATOMIC_RELAXED);
    fos_client_render_now();
}

void fos_client_note_panel_drawn(void)
{
    __atomic_store_n(&s_panel_drawn_elsewhere, true, __ATOMIC_RELAXED);
    __atomic_store_n(&s_plain_status, 0u, __ATOMIC_RELAXED);
}

/* Whether this pass runs the scene here: the frame's own setting, or the
 * cloud refused to render for it and this board can (docs/server-rendering.md).
 * Everything that only a local render needs — the scene store's apply, the
 * scene events, keys and touch, the schedule, animation — asks this. A
 * board whose runtime never started (a panel too large for its PSRAM) never
 * renders here, whatever a plane's settings push says. */
static bool renders_locally(const fos_config_t *config)
{
    if (!frameos_nim_available() || !s_local_render_capable) return false;
    /* A USB disk renders the way it booted, its plane's refusal included:
     * where it booted a thin client it has no canvas (s_boot_render_mode). */
    if (fos_display_present() && fos_display_usb_disk()) return s_boot_render_mode == FOS_RENDER_LOCAL;
    if (config->render_mode == FOS_RENDER_LOCAL) return true;
    return fos_render_pull_refused_now((int64_t)__atomic_load_n(&s_pull_refused_until, __ATOMIC_RELAXED),
                                       (int64_t)time(NULL));
}

bool fos_client_renders_locally(void)
{
    return renders_locally(fos_config());
}

/* ------------------------------------------------------------- metrics */

/* One sample per render pass, kept in a small ring for GET /metrics and the
 * cloud get_metrics verb; each sample is also emitted as an `event: metrics`
 * log line, which is how the backend's Metrics panel ingests it. */
#define FOS_METRICS_RING_CAP 32

/* A sample's copy, in PSRAM where there is any: malloc() serves everything
 * under 16 KB from internal RAM (CONFIG_SPIRAM_MALLOC_ALWAYSINTERNAL), and
 * the ring's 32 samples of ~470 B were 15.5 KB of it once full. It fills
 * over the first 32 renders after a boot, which read as a leak on the
 * reTerminal E1002 (1.9 KB of internal RAM a soak round, then flat: the
 * hardware bench, 2026-11-25). Freed with free() like any other block. */
static char *metrics_copy(const char *json)
{
    size_t len = strlen(json) + 1;
    char *copy = heap_caps_malloc_prefer(len, 2, MALLOC_CAP_SPIRAM | MALLOC_CAP_8BIT, MALLOC_CAP_DEFAULT);
    if (copy != NULL) memcpy(copy, json, len);
    return copy;
}

static SemaphoreHandle_t s_metrics_lock = NULL;
static fos_metrics_sample_t s_metrics_ring[FOS_METRICS_RING_CAP];
static size_t s_metrics_next = 0;
static size_t s_metrics_count = 0;

/* The charge the last metrics sample believed (-1: none yet), for a scene and
 * the frame page: a panel ticking every second then costs no ADC reads of its
 * own, and a read is 25-45 ms on a board with an enable pin. */
static int s_battery_percent = -1;

int fos_client_battery_percent(void)
{
    if (!fos_battery_present()) return -1;
    int percent = __atomic_load_n(&s_battery_percent, __ATOMIC_RELAXED);
    if (percent < 0) {
        /* Before the first sample, as on every wake of a deep sleeper. */
        fos_battery_read(NULL, &percent);
        __atomic_store_n(&s_battery_percent, percent, __ATOMIC_RELAXED);
    }
    return percent;
}

/* Whether the cell takes charge, as the charger or the gauge last said
 * (power_source_read): 1 or 0, -1 not known. And what this render's apps were
 * told (app.frame.batteryCharging), FOS_CHARGING_NOT_ASKED when none asked: a
 * scene that says it is drawn again when the cable goes in or comes out
 * (usb_left_while_waiting). */
#define FOS_CHARGING_NOT_ASKED (-2)
static int s_battery_charging = -1;
static int s_charging_told = FOS_CHARGING_NOT_ASKED;

int fos_client_battery_charging(void)
{
    s_charging_told = s_battery_charging;
    return s_battery_charging;
}

int fos_client_wifi_rssi(void)
{
    return fos_wifi_state() == FOS_WIFI_CONNECTED ? fos_wifi_rssi() : 1;
}

/* Why this boot happened, for the metrics sample and the wake log line: a
 * deep-sleep frame's battery story is unreadable without knowing which wakes
 * were the timer, which a button, and which a crash. */
static const char *wake_cause_name(void)
{
    switch (esp_sleep_get_wakeup_cause()) {
        case ESP_SLEEP_WAKEUP_TIMER: return "timer";
        case ESP_SLEEP_WAKEUP_EXT0:
        case ESP_SLEEP_WAKEUP_EXT1:
        case ESP_SLEEP_WAKEUP_GPIO: return "button";
        case ESP_SLEEP_WAKEUP_UNDEFINED: break;
        default: return "other";
    }
    switch (esp_reset_reason()) {
        case ESP_RST_POWERON: return "power_on";
        case ESP_RST_SW: return "restart";
        case ESP_RST_PANIC: return "panic";
        case ESP_RST_INT_WDT:
        case ESP_RST_TASK_WDT:
        case ESP_RST_WDT: return "watchdog";
        case ESP_RST_BROWNOUT: return "brownout";
        case ESP_RST_DEEPSLEEP: return "deep_sleep";
        default: return "reset";
    }
}

static bool input_hold_on(void);
/* What the cell gave during the last wait, in mA; 0: on USB, or no gauge
 * that measures it (usb_left_while_waiting). */
static int s_idle_draw_ma = 0;

/* The PSRAM's largest free block, for the metrics sample and the animation line. */
static unsigned psram_largest_kb_for_log(void)
{
    return (unsigned)(fos_heap_largest_free_block(MALLOC_CAP_SPIRAM | MALLOC_CAP_8BIT) / 1024);
}

static void log_metrics_sample(void)
{
    char json[768];
    int battery_pct = -1, battery_mv = 0, battery_raw_mv = 0;
    if (fos_battery_present()) {
        fos_battery_read(&battery_raw_mv, &battery_pct);
        battery_mv = battery_raw_mv;
        /* Report what the pass BELIEVED, not the bare sample. fos_power.h's
         * hysteresis already refuses to act on a reading that drops
         * implausibly far in one pass, but this line went straight to the
         * ADC — so a frame that correctly kept rendering still told the
         * cloud it was at 1 %, and the graph grew a cliff that never
         * happened (E1004 reported 3062 mV at 16:38 and 3942 mV fifteen
         * minutes later, 2026-08-31). Same test, same answer, one source of
         * truth. The raw sample is still reported when the two differ, so a
         * misbehaving divider stays visible rather than being smoothed into
         * silence. */
        int believed = s_power_state.last_good_mv;
        if (believed >= FOS_POWER_PRESENT_MV &&
            battery_raw_mv < believed - FOS_POWER_GLITCH_DROP_MV) {
            battery_mv = believed;
            battery_pct = fos_battery_percent_for(believed);
        }
        __atomic_store_n(&s_battery_percent, battery_pct, __ATOMIC_RELAXED);
    }
    size_t used = (size_t)snprintf(
        json, sizeof(json),
        "{\"event\":\"metrics\",\"source\":\"esp32\","
        "\"wakeCause\":\"%s\","
        "\"uptimeSeconds\":%lld,"
        "\"freeHeapKB\":%u,\"largestHeapBlockKB\":%u,"
        "\"freeHeapMallocKB\":%u,\"largestHeapMallocBlockKB\":%u,"
        "\"freePsramKB\":%u,\"largestPsramBlockKB\":%u,"
        "\"cloudStackFreeBytes\":%u,"
        "\"wifiRssi\":%d,\"renders\":%lu,\"renderLastMs\":%lld,\"renderSceneMs\":%lld,"
        "\"loadedScenes\":%d,\"httpConnectRetries\":%lu",
        wake_cause_name(),
        (long long)(esp_timer_get_time() / 1000000),
        (unsigned)(heap_caps_get_free_size(MALLOC_CAP_INTERNAL) / 1024),
        /* Internal fragmentation, not just the total: TLS wants a contiguous
         * block, so a frame with 50 KB free in 4 KB pieces still cannot open
         * the cloud link. This is the number that explains such a frame. */
        (unsigned)(fos_heap_largest_free_block(MALLOC_CAP_INTERNAL | MALLOC_CAP_8BIT) / 1024),
        /* The same two numbers as malloc() sees them — without the DMA
         * reserve pool that the plain INTERNAL figures above include but a
         * TLS dial cannot touch (fos_mem.h). A frame whose freeHeapKB looks
         * healthy while this pair is near zero is one dial away from
         * "connection reset by peer". */
        (unsigned)(fos_mem_internal_malloc_free() / 1024),
        (unsigned)(fos_heap_largest_free_block(MALLOC_CAP_INTERNAL | MALLOC_CAP_DEFAULT | MALLOC_CAP_8BIT) / 1024),
        (unsigned)(heap_caps_get_free_size(MALLOC_CAP_SPIRAM | MALLOC_CAP_8BIT) / 1024),
        psram_largest_kb_for_log(),
        (unsigned)fos_cloud_task_stack_free(),
        fos_wifi_rssi(), (unsigned long)s_render_count, s_last_render_ms,
        /* The picture alone (the scene here, or the pull), without the
         * refresh: what rendering on the server would take off a wake. */
        s_last_scene_ms,
        fos_scenes_loaded(),
        (unsigned long)(fos_http_connect_retries() + fos_nim_http_connect_retries()));
    /* The render task's lowest-ever free stack, in bytes: the 40 KB
     * CLIENT_TASK_STACK_BYTES that internal RAM pays for whether the renderer
     * ever needed it or not. By its handle, because a sample may be taken on
     * another task (fos_client_sample_metrics), and left out before the task
     * runs. */
    if (s_client_task != NULL && used < sizeof(json) - 40) {
        used += (size_t)snprintf(json + used, sizeof(json) - used, ",\"renderStackFreeBytes\":%u",
                                 (unsigned)uxTaskGetStackHighWaterMark(s_client_task));
    }
    /* The charger's word, where the board has one: USB in or not, charging
     * or not. It also decides onBattery below, as it does the deep sleep. */
    fos_charger_status_t charger;
    bool charger_known = fos_charger_present() && fos_charger_read(&charger) == ESP_OK;
    /* Or the fuel gauge's (the Sticky, fos_gauge.c): current flowing in is
     * an input, discharging is the cell on its own. */
    fos_gauge_status_t gauge;
    if (!charger_known && fos_gauge_present() && fos_gauge_read(&gauge) == ESP_OK && gauge.present) {
        memset(&charger, 0, sizeof(charger));
        charger.usb_power = gauge_on_input(&gauge);
        charger.charging = gauge.charging;
        charger.charge_done = gauge.full;
        charger_known = true;
    }
    if (battery_pct >= 0 && used < sizeof(json) - 128) {
        /* onBattery is the same test the deep-sleep decision uses — the
         * charger's "no input", or without one, "a cell is present" — so a
         * provider can tell whether deep_sleep_on_battery is in force right
         * now instead of guessing from the percentage. */
        bool on_battery = charger_known ? !charger.usb_power : battery_mv >= FOS_POWER_PRESENT_MV;
        used += (size_t)snprintf(json + used, sizeof(json) - used,
                                 ",\"batteryPercent\":%d,\"batteryMillivolts\":%d,\"onBattery\":%s",
                                 battery_pct, battery_mv, on_battery ? "true" : "false");
        if (battery_raw_mv != battery_mv && used < sizeof(json) - 40) {
            used += (size_t)snprintf(json + used, sizeof(json) - used,
                                     ",\"batteryRawMillivolts\":%d", battery_raw_mv);
        }
        if (s_idle_draw_ma > 0 && used < sizeof(json) - 40) {
            used += (size_t)snprintf(json + used, sizeof(json) - used, ",\"batteryIdleMilliamps\":%d",
                                     s_idle_draw_ma);
        }
    }
    /* A USB disk board has no cell of its own: the frame's battery is its
     * display's, as the display said over the network (fos_emdx.h), and on
     * battery is off its charger. */
    fos_emdx_status_t display;
    if (battery_pct < 0 && fos_display_usb_disk() && fos_emdx_status(&display) && display.battery >= 0 &&
        used < sizeof(json) - 96) {
        used += (size_t)snprintf(json + used, sizeof(json) - used,
                                 ",\"batteryPercent\":%d,\"onBattery\":%s,\"batterySource\":\"display\"",
                                 display.battery, display.plugged_in ? "false" : "true");
    }
    if (charger_known && used < sizeof(json) - 48) {
        used += (size_t)snprintf(json + used, sizeof(json) - used, ",\"usbPower\":%s,\"charging\":%s",
                                 charger.usb_power ? "true" : "false", charger.charging ? "true" : "false");
    }
    uint32_t wifi_drops = 0, wifi_down_ms = 0;
    uint8_t wifi_drop_reason = 0;
    fos_wifi_drop_stats(&wifi_drops, &wifi_drop_reason, &wifi_down_ms);
    if (wifi_drops > 0 && used < sizeof(json) - 80) {
        /* Only when the link went away this boot: the reason is the 802.11
         * code (WIFI_REASON_*: 200 beacon timeout, 2/4 the AP expired us,
         * 15 a key handshake timed out), which tells a bad signal from an
         * access point that dropped the frame. */
        used += (size_t)snprintf(json + used, sizeof(json) - used,
                                 ",\"wifiDrops\":%lu,\"wifiDropReason\":%u,\"wifiDownMs\":%lu",
                                 (unsigned long)wifi_drops, (unsigned)wifi_drop_reason,
                                 (unsigned long)wifi_down_ms);
    }
    if (used < sizeof(json) - 2) {
        snprintf(json + used, sizeof(json) - used, "}");
    } else {
        return; /* truncated JSON is worse than a missing sample */
    }
    frameos_nim_log_hook(json);

    if (s_metrics_lock == NULL) s_metrics_lock = xSemaphoreCreateMutex();
    if (s_metrics_lock == NULL) return;
    char *copy = metrics_copy(json);
    if (copy == NULL) return;
    double now = (double)time(NULL);
    xSemaphoreTake(s_metrics_lock, portMAX_DELAY);
    free(s_metrics_ring[s_metrics_next].json);
    s_metrics_ring[s_metrics_next].json = copy;
    s_metrics_ring[s_metrics_next].timestamp = now;
    s_metrics_next = (s_metrics_next + 1) % FOS_METRICS_RING_CAP;
    if (s_metrics_count < FOS_METRICS_RING_CAP) s_metrics_count++;
    xSemaphoreGive(s_metrics_lock);
}

void fos_client_sample_metrics(void)
{
    log_metrics_sample();
}

double fos_client_metrics_newest_timestamp(void)
{
    if (s_metrics_lock == NULL) return 0;
    xSemaphoreTake(s_metrics_lock, portMAX_DELAY);
    double ts = 0;
    if (s_metrics_count > 0) {
        size_t newest = (s_metrics_next + FOS_METRICS_RING_CAP - 1) % FOS_METRICS_RING_CAP;
        ts = s_metrics_ring[newest].timestamp;
    }
    xSemaphoreGive(s_metrics_lock);
    return ts;
}

size_t fos_client_metrics_recent(fos_metrics_sample_t *out, size_t max)
{
    if (out == NULL || max == 0 || s_metrics_lock == NULL) return 0;
    xSemaphoreTake(s_metrics_lock, portMAX_DELAY);
    size_t take = s_metrics_count < max ? s_metrics_count : max;
    size_t start = (s_metrics_next + FOS_METRICS_RING_CAP - take) % FOS_METRICS_RING_CAP;
    size_t copied = 0;
    for (size_t i = 0; i < take; i++) {
        const fos_metrics_sample_t *src = &s_metrics_ring[(start + i) % FOS_METRICS_RING_CAP];
        if (src->json == NULL) continue;
        char *copy = metrics_copy(src->json);
        if (copy == NULL) break;
        out[copied].json = copy;
        out[copied].timestamp = src->timestamp;
        copied++;
    }
    xSemaphoreGive(s_metrics_lock);
    return copied;
}

const char *fos_client_snapshot_mode(void)
{
    if (!s_snapshot_lock) return "none";
    xSemaphoreTake(s_snapshot_lock, portMAX_DELAY);
    bool has_packed = s_last_frame && s_last_frame_len > 0;
    xSemaphoreGive(s_snapshot_lock);
    if (has_packed) return "packed";
    load_display_state();
    return s_display_state_valid ? "hash-only" : "none";
}

bool fos_client_display_state_ready(void)
{
    load_display_state();
    return s_display_state_valid;
}

static void sha256_hex(const uint8_t sha[FOS_DISPLAY_HASH_LEN], char out[FOS_DISPLAY_HASH_LEN * 2 + 1])
{
    static const char hex[] = "0123456789abcdef";
    for (size_t i = 0; i < FOS_DISPLAY_HASH_LEN; i++) {
        out[i * 2] = hex[(sha[i] >> 4) & 0x0F];
        out[i * 2 + 1] = hex[sha[i] & 0x0F];
    }
    out[FOS_DISPLAY_HASH_LEN * 2] = '\0';
}

static esp_err_t sha256_buffer(const uint8_t *buf, size_t len, uint8_t out[FOS_DISPLAY_HASH_LEN])
{
    if (!buf || !out) return ESP_ERR_INVALID_ARG;
#if ESP_IDF_VERSION_MAJOR >= 6
    size_t hashed = 0;
    psa_status_t status = psa_hash_compute(PSA_ALG_SHA_256, buf, len, out, 32, &hashed);
    return status == PSA_SUCCESS && hashed == 32 ? ESP_OK : ESP_FAIL;
#else
    mbedtls_sha256_context ctx;
    mbedtls_sha256_init(&ctx);
    int rc = mbedtls_sha256_starts(&ctx, false);
    if (rc == 0) rc = mbedtls_sha256_update(&ctx, buf, len);
    if (rc == 0) rc = mbedtls_sha256_finish(&ctx, out);
    mbedtls_sha256_free(&ctx);
    return rc == 0 ? ESP_OK : ESP_FAIL;
#endif
}

/* `sha256`: the buffer's, when it is known already (a pull checked it); NULL
 * to work it out. */
static bool display_state_for_buffer_sha(const uint8_t *buf, size_t len, int width, int height,
                                         fos_pixel_format_t format, const uint8_t *sha256,
                                         fos_display_state_t *state)
{
    memset(state, 0, sizeof(*state));
    state->magic = FOS_DISPLAY_STATE_MAGIC;
    state->width = (uint16_t)width;
    state->height = (uint16_t)height;
    state->format = (uint8_t)format;
    state->len = (uint32_t)len;
    strlcpy(state->panel, fos_display_selected_panel(), sizeof(state->panel));
    if (sha256) {
        memcpy(state->sha256, sha256, FOS_DISPLAY_HASH_LEN);
        return true;
    }
    if (sha256_buffer(buf, len, state->sha256) != ESP_OK) {
        memset(state, 0, sizeof(*state));
        return false;
    }
    return true;
}

static bool display_state_for_buffer(const uint8_t *buf, size_t len, int width, int height,
                                     fos_pixel_format_t format, fos_display_state_t *state)
{
    return display_state_for_buffer_sha(buf, len, width, height, format, NULL, state);
}

static bool display_state_matches(const fos_display_state_t *a, const fos_display_state_t *b)
{
    return a && b &&
        a->magic == FOS_DISPLAY_STATE_MAGIC &&
        b->magic == FOS_DISPLAY_STATE_MAGIC &&
        a->width == b->width &&
        a->height == b->height &&
        a->format == b->format &&
        a->len == b->len &&
        strncmp(a->panel, b->panel, sizeof(a->panel)) == 0 &&
        memcmp(a->sha256, b->sha256, FOS_DISPLAY_HASH_LEN) == 0;
}

/* The stored hash is an e-paper fact: the glass keeps the picture through
 * a reboot or a deep sleep, so an unchanged render need not refresh it. An
 * LCD comes up blank (white) at every boot — a stored hash would skip the
 * first render's blit and leave it white — and writing the hash after every
 * render is a flash write, which holds off the LCD's scan-out refill (the
 * cache is off) for a visibly jumped frame (the SenseCAP Indicator,
 * 2026-10-25). So on an LCD the hash lives in RAM only: an unchanged render
 * within one boot still skips its copy. The RLCD's controller is reset at
 * every boot too (rlcd_st7305.c), so it is the LCDs' case: fos_display_fast.
 * So is a USB disk: its stick holds no picture at a boot, and the board may
 * have been moved to another display since (set up at a computer, then
 * plugged into the EMDX), so its first render always goes in. */
static bool display_state_persists(void)
{
    return !fos_display_fast() && !fos_display_usb_disk();
}

static void load_display_state(void)
{
    if (s_display_state_loaded) return;
    s_display_state_loaded = true;
    s_display_state_valid = false;
    if (!display_state_persists()) return;
    nvs_handle_t nvs;
    if (nvs_open("frameos", NVS_READONLY, &nvs) != ESP_OK) return;
    fos_display_state_t state;
    size_t len = sizeof(state);
    esp_err_t err = nvs_get_blob(nvs, "display_state", &state, &len);
    nvs_close(nvs);
    if (err == ESP_OK && len == sizeof(state) && state.magic == FOS_DISPLAY_STATE_MAGIC) {
        s_display_state = state;
        /* Asleep with the mark over it: the first render draws, unchanged
         * scene or not, or the moon stays on an awake frame. */
        s_display_state_valid = !s_sleep_mark_on_glass;
    }
}

static void save_display_state(const fos_display_state_t *state)
{
    if (!state || state->magic != FOS_DISPLAY_STATE_MAGIC) return;
    /* A picture drawn on the way to a restart never gets to the glass. */
    if (!display_state_persists() || fos_display_restarting()) return;
    nvs_handle_t nvs;
    esp_err_t err = nvs_open("frameos", NVS_READWRITE, &nvs);
    if (err != ESP_OK) {
        ESP_LOGW(TAG, "display state open failed: %s", esp_err_to_name(err));
        return;
    }
    err = nvs_set_blob(nvs, "display_state", state, sizeof(*state));
    if (err == ESP_OK) err = nvs_commit(nvs);
    nvs_close(nvs);
    if (err != ESP_OK) {
        ESP_LOGW(TAG, "display state save failed: %s", esp_err_to_name(err));
        return;
    }
    s_display_state_in_flash = true;
    s_display_state_owed = false;
}

static bool should_keep_packed_snapshot(size_t len)
{
    size_t free_psram = heap_caps_get_free_size(MALLOC_CAP_SPIRAM | MALLOC_CAP_8BIT);
    size_t largest_psram = fos_heap_largest_free_block(MALLOC_CAP_SPIRAM | MALLOC_CAP_8BIT);
    return largest_psram >= len && free_psram >= len + FOS_SNAPSHOT_MIN_PSRAM_AFTER_COPY;
}

/* Set by any task, taken by the render task right before it renders: what a
 * render was asked for beyond its time (frameos_nim_request_*_pass). */
static bool s_render_fresh = false;
static bool s_render_scene = false;

void fos_client_render_now(void)
{
    __atomic_store_n(&s_render_scene, true, __ATOMIC_SEQ_CST);
    if (s_events) {
        xEventGroupSetBits(s_events, RENDER_NOW_BIT);
    }
}

void fos_client_render_fresh(void)
{
    __atomic_store_n(&s_render_fresh, true, __ATOMIC_SEQ_CST);
    fos_client_render_now();
}

void fos_client_render_for_scene(void)
{
    if (s_events) {
        xEventGroupSetBits(s_events, SCENE_RENDER_BIT);
    }
}

/* The render timeline (`set debug 1`): when the input a render answers
 * arrived (the first wake since the last render began: a touch edge, a
 * deferred event, the scene's own request) and when the pass that rendered
 * it began. render_once logs where the time between went. */
static int64_t s_tl_arrival_us = 0;
static int64_t s_tl_pass_us = 0;

void fos_client_wake_for_events(void)
{
    if (s_tl_arrival_us == 0) s_tl_arrival_us = esp_timer_get_time();
    if (s_events) {
        xEventGroupSetBits(s_events, INPUT_EVENTS_BIT);
    }
}

/* turnOn / turnOff / toggleScreen (frameos_nim_set_display_power_hook,
 * called by the dispatcher on this task): an LCD's backlight. While it is
 * dark the frame renders nothing, since nobody would see it, and the pass
 * after it comes back on renders at once. A panel with nothing to switch
 * (e-paper) keeps rendering; the scene still heard the event. */
static bool s_display_dark = false;
/* When the screen last came on from dark: the idle dim counts from it too, so
 * a screen turned on by the schedule, a plane or HTTP is not dark again at
 * once because nobody touched it (fos_client_apply_brightness). */
static int64_t s_screen_on_us = 0;

static void display_power(bool on)
{
    /* A frontlit e-paper's lamp goes with the screen; the glass keeps its
     * picture and renders on, as any e-paper's. */
    fos_frontlight_power(on);
    if (fos_display_power(on) != ESP_OK) return;
    bool was_dark = s_display_dark;
    s_display_dark = !on;
    char line[96];
    snprintf(line, sizeof(line), "{\"event\":\"display\",\"source\":\"esp32\",\"power\":\"%s\"}",
             on ? "on" : "off");
    frameos_nim_log_hook(line);
    if (on && was_dark) {
        s_screen_on_us = esp_timer_get_time();
        fos_client_render_now();
    }
    /* Back at the level it should have now: the press that woke it is input. */
    if (on) fos_client_apply_brightness();
}

bool fos_client_screen_dark(void)
{
    return s_display_dark;
}

void fos_client_set_display_power(int on)
{
    display_power(on < 0 ? s_display_dark : on != 0);
}

/* Slow chores wait while someone is tapping (fos_animation.h), on a panel that
 * answers at once. This task drains the touch queue and also does the pulls,
 * the log uploads and the image push (200-1000 ms a round trip on Wi-Fi) and
 * writes the scene state to flash (up to 3 s): a tap made during one came back
 * late, with the ones behind it in one go. */
static fos_input_hold_t s_input_hold;
static int64_t s_last_input_us = 0;
/* How much longer than the usual 200 ms the loading mark waits for a render
 * that answers somebody: it shows at half a second. */
#define FOS_LOADING_ANSWER_EXTRA_MS 300
/* When somebody last asked the scene for something (input handled, or an
 * event from HTTP, the cloud or the console), and when the last render began:
 * a render begun after such a thing answers it (the loading mark's rule). */
static int64_t s_asked_us = 0;
static int64_t s_render_began_us = 0;
/* When the last rendered picture went to the panel (fos_pictures_fast). */
static int64_t s_last_picture_us = 0;
/* Whether pictures move, for a waveform that draws greys late (fos_grey_moving). */
static fos_grey_pace_t s_grey_pace;
/* How long a render a finger asked for takes from its pass's start to the
 * panel's update call, smoothed (fos_glass_lead_note): glass_slot_wait
 * starts one that far ahead of the glass. */
static int64_t s_glass_lead_us = 0;

static bool input_queued(void)
{
    return fos_touch_pending() || fos_buttons_pending() || fos_bt_pending();
}

/* Who the input hold is for (fos_input_hold_applies). */
static bool hold_applies(void)
{
    return fos_input_hold_applies(fos_display_supports_partial(), fos_touch_present(), fos_buttons_present());
}

static bool input_hold_on(void)
{
    return hold_applies() &&
           (fos_input_hold_engaged(&s_input_hold) || input_queued());
}

/* This task waits out the provisioning portal (the loop's first step): it
 * drains no input meanwhile, and keeps what was queued for the pass after it. */
static volatile bool s_render_parked = false;

/* For the chores off this task (a scene store write's pace, the scene state
 * writer). Not while it is parked: a tap queued then is nobody tapping, and
 * nothing would take it before the portal ends. A scene store write waited
 * for it with no end, and the console with it: one tap on a button board
 * waiting in the portal (a reTerminal Sticky on 2026.11.14, during the
 * flasher's setup) froze it until a reset. */
bool fos_client_input_held(void)
{
    return !s_render_parked && input_hold_on();
}

/* A tap or a key waiting, or one a moment ago (its handler's frame is next):
 * a JS app's answers (a picture's decode, docs/async-js.md) wait a slice.
 * Not the input hold, whose 10 s kept a page's pictures off the screen for
 * as long as somebody kept paging. */
bool fos_client_input_pending(void)
{
    return input_queued() ||
           (s_last_input_us != 0 && esp_timer_get_time() - s_last_input_us < 250000);
}

bool fos_client_press_waiting(void)
{
    return !s_render_parked && (fos_touch_press_pending() || fos_buttons_pending() || fos_bt_pending());
}

/* An event from HTTP, the cloud or the console is somebody using the frame as
 * much as a tap is (a remote, the editor, Home Assistant): the next one is
 * usually close behind, so it holds the slow chores back the same way. */
static bool deliver_deferred_events(void)
{
    bool delivered = fos_events_deliver_deferred();
    if (delivered) s_asked_us = esp_timer_get_time();
    if (delivered && hold_applies()) fos_input_hold_note(&s_input_hold, esp_timer_get_time());
    return delivered;
}

/* The input queues, then time passing, in that order: the buttons' edges and
 * the glass's reports reach the dispatcher before a tick asks what is still
 * held. A release waiting in the touch queue behind the render its press
 * caused would otherwise be a finger held all along: a tap read as a long
 * press. The render task's, like every Nim call. */
/* Someone is at the frame: on battery too it stays up for a while
 * (awake_after_input_sec), or every tap would be another boot. */
static void note_input_awake(void)
{
    s_last_input_us = esp_timer_get_time();
    uint32_t seconds = fos_config()->awake_after_input_sec;
    /* Not a locked screen (docs/buttons.md "The screen lock"): it sleeps
     * whatever is pressed, and the unlock is what brings it up
     * (fos_client_screen_locked). */
    if (seconds > 0 && !fos_screen_locked) fos_client_keep_awake_ms(seconds * 1000);
    fos_client_apply_brightness();
}

/* The screen was locked or unlocked just now (fos_screen_lock, on the render
 * task): the next pass renders it whatever its bookkeeping says. Locked, the
 * frame lets go of what held it awake, the keys that locked it among it, and
 * sleeps as its power settings say a frame nobody uses does; unlocked,
 * somebody is at it. */
static bool s_lock_changed = false;

void fos_client_screen_locked(bool locked)
{
    s_lock_changed = true;
    if (locked) {
        portENTER_CRITICAL(&s_keep_awake_lock);
        s_keep_awake_until_us = 0;
        portEXIT_CRITICAL(&s_keep_awake_lock);
    } else {
        note_input_awake();
    }
}

/* The glass's brightness (the settings `brightness`, `dim_after_seconds`,
 * `dim_brightness`; fos_power_brightness): looked at in every wait slice, a
 * second at most, and at once on input, and sent only when the level changes,
 * so dimming costs no render. A screen turned off stays off.
 *
 * Dimmed to 0 the screen is off, as `turnOff` turns it off: a black glass
 * that drew a picture every second (a clock's second hand: half of every
 * second of a watch's processor, at 240 MHz) only spent its battery. So where
 * this frame runs its scene, a level of 0 is owed to the wait as a `turnOff`
 * from the runtime (`system`), sent from outside any dispatch
 * (wait_brightness): nothing renders while it is dark, and the touch or key
 * that wakes it is the dispatcher's rule for a dark screen, which turns it on
 * and goes nowhere else (fos_dispatch.c), so no tap lands on a button nobody
 * saw. Rendered on the server, the level goes to 0 as before. */
static int s_brightness_pct = -1; /* applied, percent; -1: never set */
static bool s_dark_owed = false;
/* At the dim level (app.frame.dimmed, and dim_render_seconds' pace), on a
 * glass whose level this firmware sets; and whether a scene ever read it. */
static bool s_dimmed = false;
static bool s_dimmed_asked = false;

int fos_client_dimmed(void)
{
    s_dimmed_asked = true;
    if (s_brightness_pct < 0) return -1;
    return s_dimmed ? 1 : 0;
}

void fos_client_apply_brightness(void)
{
    if (s_display_dark) return;
    const fos_config_t *config = fos_config();
    int64_t since = s_last_input_us > s_screen_on_us ? s_last_input_us : s_screen_on_us;
    int64_t idle_us = esp_timer_get_time() - since;
    int pct = fos_power_brightness(config->brightness, config->dim_after_sec, config->dim_brightness, idle_us);
    /* The dim came or went: a scene that reads it (app.frame.dimmed) is drawn
     * again now, in its other look, and so is one the frame drew on the clock
     * while dimmed (dim_render_seconds), whose own pace is back. Nothing else
     * changes: a screen dimmed at night draws as it did. */
    bool dimmed = s_brightness_pct >= 0 && fos_power_dimmed(config->dim_after_sec, idle_us);
    if (dimmed != s_dimmed) {
        s_dimmed = dimmed;
        if (renders_locally(config) && (s_dimmed_asked || (!dimmed && config->dim_render_sec > 0))) {
            fos_client_render_now();
        }
    }
    /* Dimmed to off: the wait turns the screen off at the level it has, which
     * comes back with it. */
    if (fos_power_dims_off(pct, s_brightness_pct, renders_locally(config))) {
        s_dark_owed = true;
        return;
    }
    if (pct != s_brightness_pct && fos_display_brightness((uint8_t)(pct * 255 / 100)) == ESP_OK) {
        s_brightness_pct = pct;
    }
}

/* What the dispatcher was told of the dim (frameos_nim_set_dimmed). */
static bool s_dimmed_told = false;

/* The wait's: the level of the slice, the dim told to the dispatcher, and the
 * screen off if it dimmed to 0. Told from here, never from inside a Nim call
 * (the brightness is set from one, a `turnOn`'s): the dispatcher keeps the
 * input at the frame that brightens a dimmed glass from the scene, so it
 * hears of the dim as it starts, in the slice it does, and lights it again
 * itself at that input (process_input_events lights the glass, then the tick
 * gates the input, the dispatcher's flag still up). A dim ended otherwise (a
 * setting, the screen turned on) is told here in the next slice. */
static void wait_brightness(void)
{
    fos_client_apply_brightness();
    if (s_dimmed != s_dimmed_told && renders_locally(fos_config())) {
        frameos_nim_set_dimmed(s_dimmed);
        s_dimmed_told = s_dimmed;
    }
    if (!s_dark_owed) return;
    s_dark_owed = false;
    if (!s_display_dark) fos_events_dispatch(FOS_ORIGIN_SYSTEM, FOS_EVENT_TURN_OFF, "{}");
}

int fos_client_brightness_now(void)
{
    return s_brightness_pct;
}

static bool input_keeps_awake(void)
{
    uint32_t seconds = fos_config()->awake_after_input_sec;
    return seconds > 0 && s_last_input_us != 0 && !fos_screen_locked &&
           esp_timer_get_time() - s_last_input_us < (int64_t)seconds * 1000000;
}

/* An LCD's loading mark begun for input a handler is running on
 * (process_input_events): ended where it turns out no render follows. */
static bool s_input_mark_open = false;
static void ink_press(void);

static void process_input_events(void)
{
    bool queued = input_queued();
    if (queued) {
        note_input_awake();
        s_asked_us = s_last_input_us;
        if (hold_applies()) fos_input_hold_note(&s_input_hold, s_last_input_us);
    }
    /* A slow scene's press, inked on e-paper before anything hears of it. */
    ink_press();
    bool local = renders_locally(fos_config());
    /* A handler may take its time (a synchronous fetch in an onClick): the
     * loading mark counts from the input's arrival on an LCD, as it does
     * from a render that answers it (FOS_LOADING_ANSWER_EXTRA_MS longer than
     * a switch's), and shows on core 0 while the handler still runs. It goes
     * with the next picture, or where no render follows. */
    if (queued && local && fos_display_is_lcd()) {
        fos_client_loading_begin(xTaskGetTickCount() + pdMS_TO_TICKS(FOS_LOADING_ANSWER_EXTRA_MS));
        s_input_mark_open = true;
    }
    fos_buttons_process_events();
    /* Rendered on the server the edges go to the relay (fos_events.c) and the
     * plane's dispatcher times them. A finger on the glass leaves its gesture
     * in the touch queue until it lifts (its moves folded to the newest
     * there), so the plane gets it whole. */
    if (local || !fos_touch_finger_down()) fos_touch_process_events();
    /* A Bluetooth keyboard's keys and a mouse's motion (fos_bt.c): after the
     * glass, before the tick, like it. */
    fos_bt_process_events();
    /* What the stick did with the last picture, for the plane's log. */
    if (fos_display_present() && fos_display_usb_disk()) fos_usb_disk_report();
    if (local && frameos_nim_tick()) {
        fos_client_wake_for_events();
    }
}

/* A stroke on e-paper (docs/realtime-rendering.md "A stroke on e-paper"):
 * the scene asked for a render after a finger's moves while the glass still
 * runs the last picture's waveform, which nothing can cut short and the next
 * upload would wait out anyway. The render starts only as late as lets its
 * picture be ready as the glass frees (fos_glass_slot_wait_us), and the
 * finger's moves meanwhile go to the scene first, so the picture carries
 * them: on the reTerminal E1003 a DU is ~350 ms, and a render begun at its
 * start drew a stroke as it was 350 ms before it went up. A render somebody
 * else asks for (a command, the console) ends the wait. */
static void glass_slot_wait(void)
{
    if (fos_display_is_lcd()) return;
    int64_t now = esp_timer_get_time();
    int64_t free_at = fos_display_glass_free_at();
    int64_t wait_us = fos_glass_slot_wait_us(now, free_at, s_glass_lead_us);
    if (fos_config()->debug_logging && free_at > 0) {
        char line[160];
        snprintf(line, sizeof(line),
                 "{\"event\":\"render:slot\",\"source\":\"esp32\",\"freeInMs\":%lld,\"leadMs\":%lld,\"waitMs\":%lld}",
                 (long long)((free_at - now) / 1000), (long long)(s_glass_lead_us / 1000), (long long)(wait_us / 1000));
        frameos_nim_log_hook(line);
    }
    if (wait_us <= 0) return;
    int64_t until = now + wait_us;
    while (until - esp_timer_get_time() >= FOS_GLASS_SLOT_MIN_US) {
        EventBits_t bits = xEventGroupWaitBits(s_events, RENDER_NOW_BIT | COMMANDS_BIT | RESTART_NOTICE_BIT, pdFALSE,
                                               pdFALSE, 1);
        if (bits & (RENDER_NOW_BIT | COMMANDS_BIT | RESTART_NOTICE_BIT)) break;
        process_input_events();
    }
    process_input_events();
}

/* Keys on a slow panel (docs/realtime-rendering.md of that name): a render a
 * key asked for on an e-paper that refreshes whole and slowly waits until the
 * keys have been quiet a tenth of its refresh (1 s at most, from the wake a
 * key made too), taking each press meanwhile, so right, right is one
 * refresh of where the second right went. A 13.3" Spectra's refresh is half a
 * minute and more: drawn at the first right, the second waited all of it and
 * then had its own (the reTerminal E1004, 2026-12-02). Not an LCD and not a
 * partial-refresh panel, whose pictures are quick. */
static void key_gather_wait(void)
{
    if (fos_display_fast() || fos_display_supports_partial()) return;
    int64_t quiet_us = fos_key_gather_quiet_us(fos_display_refresh_ms());
    int64_t start = esp_timer_get_time();
    if (!fos_key_gather_goes_on(start, start, fos_buttons_last_edge_us(), quiet_us, fos_buttons_busy())) return;
    int64_t first = fos_buttons_last_edge_us();
    while (fos_key_gather_goes_on(esp_timer_get_time(), start, fos_buttons_last_edge_us(), quiet_us,
                                  fos_buttons_busy())) {
        if (xEventGroupWaitBits(s_events, RESTART_NOTICE_BIT, pdFALSE, pdFALSE, pdMS_TO_TICKS(50)) &
            RESTART_NOTICE_BIT) {
            break;
        }
        process_input_events();
        /* A key's `setCurrentScene` only queued the switch: applied now, so
         * the render shows where the presses went. */
        fos_scenes_apply_pending_selection();
    }
    char line[128];
    snprintf(line, sizeof(line),
             "{\"event\":\"render:keys\",\"source\":\"esp32\",\"waitedMs\":%lld,\"quietMs\":%lld,\"more\":%s}",
             (long long)((esp_timer_get_time() - start) / 1000), (long long)(quiet_us / 1000),
             fos_buttons_last_edge_us() != first ? "true" : "false");
    frameos_nim_log_hook(line);
}

void fos_client_request_commands_sync(void)
{
    if (s_events) {
        xEventGroupSetBits(s_events, COMMANDS_BIT);
    }
}

void fos_client_keep_awake_ms(uint32_t ms)
{
    if (ms == 0) return;
    int64_t until_us = esp_timer_get_time() + (int64_t)ms * 1000;
    portENTER_CRITICAL(&s_keep_awake_lock);
    if (until_us > s_keep_awake_until_us) {
        s_keep_awake_until_us = until_us;
    }
    portEXIT_CRITICAL(&s_keep_awake_lock);
}

static uint32_t keep_awake_remaining_seconds(void)
{
    int64_t until_us;
    portENTER_CRITICAL(&s_keep_awake_lock);
    until_us = s_keep_awake_until_us;
    portEXIT_CRITICAL(&s_keep_awake_lock);

    int64_t now_us = esp_timer_get_time();
    /* A local network access code on the panel holds the deep sleep until it is
     * answered or expires: the person walking to the frame to read it must
     * find the code there, and its end must repaint the panel. Not a
     * keep_awake_ms() window, which an answered code could not shorten.
     * So does a link code (fos_cloud.c): the cloud task polls for it. */
    uint32_t lan_s = fos_lan_access_seconds_left(fos_lan_access_now());
    uint32_t link_s = fos_cloud_link_seconds_left();
    if (link_s > lan_s) lan_s = link_s;
    uint32_t hold_s = 0;
    if (until_us > now_us) hold_s = (uint32_t)((until_us - now_us + 999999) / 1000000);
    return lan_s > hold_s ? lan_s : hold_s;
}

RTC_NOINIT_ATTR static uint32_t s_render_recovery_restarts;
RTC_NOINIT_ATTR static uint32_t s_render_recovery_magic;
#define FOS_RENDER_RECOVERY_MAGIC 0x5245434fu /* "RECO" */

static bool s_render_paused_for_memory = false;
/* True from the moment a pass decides to render until render_once returns
 * (image fetches, the scene, dither, the panel refresh). Read by fos_ota.c:
 * an OTA that starts next to a render shares one Wi-Fi link and ~80 KB of
 * internal heap with a TLS image stream — E1004 2026-10-12 died at 1 MB of
 * 3.2 MB that way — so the download waits for the pass to finish first. */
static volatile bool s_render_in_flight = false;

bool fos_client_render_in_flight(void)
{
    return s_render_in_flight;
}

static void current_scene_details(char *scene_id, size_t scene_id_len,
                                  char *scene_name, size_t scene_name_len)
{
    /* Copied under the runtime lock: the scene info JSON is one shared
     * buffer another task can build again while this one reads it. */
    frameos_nim_current_scene(scene_id, scene_id_len, scene_name, scene_name_len);
}

/* Defined below, next to the other render helpers. */
static void render_failure_recover(const char *scene_name);

static void log_render_event(const char *event, const char *scene_id,
                             const char *scene_name, const char *status,
                             const char *stage, const char *mode,
                             const char *refresh, const char *reason,
                             uint32_t count, int64_t ms, int width, int height,
                             fos_pixel_format_t format, size_t bytes,
                             esp_err_t esp_err)
{
    char event_esc[64];
    char scene_id_esc[192];
    char scene_name_esc[192];
    char status_esc[64];
    char stage_esc[64];
    char mode_esc[64];
    char refresh_esc[64];
    char reason_esc[96];
    char err_name_esc[64];
    fos_json_escape(event, event_esc, sizeof(event_esc));
    fos_json_escape(scene_id, scene_id_esc, sizeof(scene_id_esc));
    fos_json_escape(scene_name, scene_name_esc, sizeof(scene_name_esc));
    fos_json_escape(status, status_esc, sizeof(status_esc));
    fos_json_escape(stage, stage_esc, sizeof(stage_esc));
    fos_json_escape(mode, mode_esc, sizeof(mode_esc));
    fos_json_escape(refresh, refresh_esc, sizeof(refresh_esc));
    fos_json_escape(reason, reason_esc, sizeof(reason_esc));
    fos_json_escape(esp_err == ESP_OK ? "OK" : esp_err_to_name(esp_err),
                    err_name_esc, sizeof(err_name_esc));

    char log_line[1536];
    snprintf(log_line, sizeof(log_line),
             "{\"event\":\"%s\",\"source\":\"esp32\",\"sceneId\":\"%s\",\"sceneName\":\"%s\","
             "\"status\":\"%s\",\"stage\":\"%s\",\"mode\":\"%s\",\"refresh\":\"%s\","
             "\"reason\":\"%s\",\"count\":%lu,\"ms\":%lld,\"durationMs\":%lld,"
             "\"width\":%d,\"height\":%d,\"pixelFormat\":%d,\"bytes\":%u,"
             "\"loadedScenes\":%d,\"freeHeap\":%u,\"freePsram\":%u,"
             "\"espErr\":%d,\"espErrName\":\"%s\"}",
             event_esc, scene_id_esc, scene_name_esc, status_esc, stage_esc,
             mode_esc, refresh_esc, reason_esc, (unsigned long)count, ms, ms,
             width, height, (int)format, (unsigned)bytes, fos_scenes_loaded(),
             (unsigned)heap_caps_get_free_size(MALLOC_CAP_8BIT),
             (unsigned)heap_caps_get_free_size(MALLOC_CAP_SPIRAM | MALLOC_CAP_8BIT),
             (int)esp_err, err_name_esc);
    frameos_nim_log_hook(log_line);

    /* The structured line above only reaches the serial console at INFO,
     * which the firmware log level (WARN) filters out — anyone watching the
     * USB stream during a deploy sees nothing for the minutes a render
     * takes. Print the key lifecycle moments directly. */
    if (strcmp(event, "render:scene") == 0) {
        fos_log_ring_printf("render #%lu started: scene \"%s\"", (unsigned long)count,
                            scene_name && scene_name[0] ? scene_name : scene_id);
    } else if (strcmp(event, "render:device") == 0 &&
               strcmp(status, "refreshing") == 0) {
        fos_log_ring_printf("render #%lu refreshing display (%lld ms so far)",
                            (unsigned long)count, ms);
    } else if (strcmp(event, "render:done") == 0) {
        fos_log_ring_printf("render #%lu done in %lld ms", (unsigned long)count, ms);
    } else if (strcmp(event, "render:error") == 0) {
        fos_log_ring_printf("render #%lu failed at %s: %s", (unsigned long)count,
                            stage && stage[0] ? stage : "?",
                            reason && reason[0] ? reason : esp_err_to_name(esp_err));
    }
}

/* Drop a borrowed snapshot before its buffer is lent out again (the next
 * render, a console display_test, the status screen): whoever borrows the
 * reservation is about to overwrite it. Runs on the borrower's task from
 * fos_framebuffer_acquire; a preview stream holding the lock finishes first
 * (bounded — a stalled socket must not stall the panel). */
static void snapshot_before_lend(void)
{
    if (!s_snapshot_lock) return;
    if (xSemaphoreTake(s_snapshot_lock, pdMS_TO_TICKS(30000)) != pdTRUE) {
        ESP_LOGW(TAG, "preview snapshot still streaming after 30 s; rendering over it");
        return;
    }
    if (s_last_frame_borrowed) {
        s_last_frame = NULL;
        s_last_frame_len = 0;
        s_last_frame_borrowed = false;
    }
    xSemaphoreGive(s_snapshot_lock);
}

/* An LCD frame buffer that is about to be drawn in (fos_display_render_target,
 * a copy into it, a clear): a snapshot pointing at it lets go first. A
 * stream holds the lock only while it copies the snapshot out
 * (fos_http_preview_bmp_stream), so this waits milliseconds at most. */
static void snapshot_before_panel_write(const uint8_t *buf)
{
    if (!s_snapshot_lock || !buf) return;
    if (xSemaphoreTake(s_snapshot_lock, pdMS_TO_TICKS(30000)) != pdTRUE) {
        ESP_LOGW(TAG, "preview snapshot still held after 30 s; drawing over it");
        return;
    }
    if (s_last_frame_borrowed && s_last_frame == buf) {
        s_last_frame = NULL;
        s_last_frame_len = 0;
        s_last_frame_borrowed = false;
    }
    xSemaphoreGive(s_snapshot_lock);
}

/* `borrow`: `buf` is an LCD frame buffer just shown, which stays as it is
 * until it is drawn in again (snapshot_before_panel_write lets go then). */
static void store_snapshot(const uint8_t *buf, size_t len, int width, int height,
                           fos_pixel_format_t format, uint32_t render_count,
                           int64_t render_ms, bool borrow)
{
    if (!buf || len == 0 || width <= 0 || height <= 0 || !s_snapshot_lock) return;
    /* A link code on the frame page (fos_frame_settings.c): no picture of it
     * is kept, as a presence code is never in one (docs/lan-access.md). */
    const bool hide = fos_frame_settings_code_pending();
    if (!hide && (borrow || fos_framebuffer_is_reserved(buf))) {
        /* The packed bytes stay put in the reservation (or the panel's
         * buffer) until the next borrower; point at them instead of
         * copying. */
        xSemaphoreTake(s_snapshot_lock, portMAX_DELAY);
        uint8_t *old = s_last_frame_borrowed ? NULL : s_last_frame;
        s_last_frame = (uint8_t *)buf;
        s_last_frame_borrowed = true;
        s_last_frame_len = len;
        s_last_frame_width = width;
        s_last_frame_height = height;
        s_last_frame_format = format;
        s_last_frame_render_count = render_count;
        s_last_frame_render_ms = render_ms;
        xSemaphoreGive(s_snapshot_lock);
        free(old);
        return;
    }
    if (hide || !should_keep_packed_snapshot(len)) {
        xSemaphoreTake(s_snapshot_lock, portMAX_DELAY);
        uint8_t *old = s_last_frame_borrowed ? NULL : s_last_frame;
        s_last_frame = NULL;
        s_last_frame_borrowed = false;
        s_last_frame_len = 0;
        s_last_frame_width = width;
        s_last_frame_height = height;
        s_last_frame_format = format;
        s_last_frame_render_count = render_count;
        s_last_frame_render_ms = render_ms;
        xSemaphoreGive(s_snapshot_lock);
        free(old);
        if (hide) return;
        ESP_LOGW(TAG, "preview snapshot kept as hash only: need %u bytes, psram free=%u largest=%u",
                 (unsigned)len,
                 (unsigned)heap_caps_get_free_size(MALLOC_CAP_SPIRAM | MALLOC_CAP_8BIT),
                 (unsigned)heap_caps_get_largest_free_block(MALLOC_CAP_SPIRAM | MALLOC_CAP_8BIT));
        return;
    }
    uint8_t *copy = fos_big_malloc(len);
    if (!copy) copy = malloc(len);
    if (!copy) {
        ESP_LOGW(TAG, "preview snapshot skipped: out of memory for %u bytes", (unsigned)len);
        return;
    }
    memcpy(copy, buf, len);

    xSemaphoreTake(s_snapshot_lock, portMAX_DELAY);
    uint8_t *old = s_last_frame_borrowed ? NULL : s_last_frame;
    s_last_frame = copy;
    s_last_frame_borrowed = false;
    s_last_frame_len = len;
    s_last_frame_width = width;
    s_last_frame_height = height;
    s_last_frame_format = format;
    s_last_frame_render_count = render_count;
    s_last_frame_render_ms = render_ms;
    xSemaphoreGive(s_snapshot_lock);
    free(old);
}

/* Whether the preview holds a picture now (its own copy or a borrowed one). */
static bool snapshot_held(void)
{
    if (!s_snapshot_lock) return false;
    xSemaphoreTake(s_snapshot_lock, portMAX_DELAY);
    bool held = s_last_frame != NULL && s_last_frame_len > 0;
    xSemaphoreGive(s_snapshot_lock);
    return held;
}

bool fos_client_snapshot_info(int *width, int *height, fos_pixel_format_t *format,
                              size_t *len, uint32_t *render_count, int64_t *render_ms)
{
    if (!s_snapshot_lock) return false;
    xSemaphoreTake(s_snapshot_lock, portMAX_DELAY);
    bool ok = s_last_frame && s_last_frame_len > 0;
    if (ok) {
        if (width) *width = s_last_frame_width;
        if (height) *height = s_last_frame_height;
        if (format) *format = s_last_frame_format;
        if (len) *len = s_last_frame_len;
        if (render_count) *render_count = s_last_frame_render_count;
        if (render_ms) *render_ms = s_last_frame_render_ms;
    }
    xSemaphoreGive(s_snapshot_lock);
    return ok;
}

esp_err_t fos_client_snapshot_copy(uint8_t *out, size_t out_len, int *width, int *height,
                                   fos_pixel_format_t *format, uint32_t *render_count,
                                   int64_t *render_ms)
{
    if (!out || !s_snapshot_lock) return ESP_ERR_INVALID_ARG;
    xSemaphoreTake(s_snapshot_lock, portMAX_DELAY);
    if (!s_last_frame || s_last_frame_len == 0) {
        xSemaphoreGive(s_snapshot_lock);
        return ESP_ERR_NOT_FOUND;
    }
    if (out_len != s_last_frame_len) {
        xSemaphoreGive(s_snapshot_lock);
        return ESP_ERR_INVALID_SIZE;
    }
    memcpy(out, s_last_frame, s_last_frame_len);
    if (width) *width = s_last_frame_width;
    if (height) *height = s_last_frame_height;
    if (format) *format = s_last_frame_format;
    if (render_count) *render_count = s_last_frame_render_count;
    if (render_ms) *render_ms = s_last_frame_render_ms;
    xSemaphoreGive(s_snapshot_lock);
    return ESP_OK;
}

bool fos_client_snapshot_acquire(uint32_t timeout_ms, const uint8_t **buf, int *width,
                                 int *height, fos_pixel_format_t *format, size_t *len)
{
    if (!buf || !s_snapshot_lock) return false;
    if (xSemaphoreTake(s_snapshot_lock, pdMS_TO_TICKS(timeout_ms)) != pdTRUE) return false;
    if (!s_last_frame || s_last_frame_len == 0) {
        xSemaphoreGive(s_snapshot_lock);
        return false;
    }
    *buf = s_last_frame;
    if (width) *width = s_last_frame_width;
    if (height) *height = s_last_frame_height;
    if (format) *format = s_last_frame_format;
    if (len) *len = s_last_frame_len;
    return true; /* lock held until fos_client_snapshot_release */
}

void fos_client_snapshot_release(void)
{
    if (s_snapshot_lock) xSemaphoreGive(s_snapshot_lock);
}

uint32_t fos_client_snapshot_render_count_locked(void)
{
    return s_last_frame_render_count;
}

bool fos_client_render_pending(void)
{
    /* The first pass of a boot has not run its render yet (a deep-sleep wake
     * renders before it does anything else), or the loop was told to render
     * now. A render that failed counts as run: nothing is coming. */
    /* Not a frame that woke locked: the glass kept its lock's picture, and
     * nothing is drawn for the wake unless it unlocks. */
    if (s_render_attempts == 0 && !s_render_paused_for_memory && !fos_screen_locked) return true;
    return s_events && (xEventGroupGetBits(s_events) & RENDER_NOW_BIT) != 0;
}

/* ------------------------------------------------------------ the relay */

/* What a scene here would have heard while the frame is rendered on the
 * server (fos_render_relay.h, docs/server-rendering.md "Keys, touch and the
 * schedule"): fos_events.c adds to it from every producer's task, the render
 * task sends it with a pull. */
static fos_render_relay_t s_relay;
static SemaphoreHandle_t s_relay_lock;
static StaticSemaphore_t s_relay_lock_buf;
/* Something was added since the last pull took the relay: worth a pull of its
 * own once it is decided. What a failed pull gave back waits for the next
 * pull anyway, and asking again at once would spin on a plane that is down. */
static bool s_relay_unsent = false;
/* Sleeps held for the relay in a row with no pull the plane answered: a
 * plane that does not answer, or passes that cannot pull (a flat cell, an
 * OTA, a dark screen), are not waited for longer. The input is then lost
 * with the RAM. */
static uint8_t s_relay_holds = 0;
#define FOS_RELAY_HOLDS_MAX 3
/* The longest a pull waits for a key or a finger to be decided. */
#define FOS_RELAY_SETTLE_MAX_US (10LL * 1000000LL)

static void relay_lock(void)
{
    xSemaphoreTake(s_relay_lock, portMAX_DELAY);
}

static void relay_unlock(void)
{
    xSemaphoreGive(s_relay_lock);
}

static void log_relay_dropped(unsigned count, const char *reason)
{
    char line[112];
    snprintf(line, sizeof(line), "{\"event\":\"event:dropped\",\"source\":\"esp32\",\"count\":%u,\"reason\":\"%s\"}",
             count, reason);
    frameos_nim_log_hook(line);
}

bool fos_client_relay_event(const char *origin, const char *name, const char *payload_json)
{
    if (s_relay_lock == NULL) return false; /* before the render task: nobody to send it */
    unsigned dropped;
    relay_lock();
    bool kept = fos_render_relay_add(&s_relay, origin, name, payload_json, &dropped);
    s_relay_unsent |= kept;
    relay_unlock();
    if (dropped) log_relay_dropped(dropped, "relay full");
    return kept;
}

/* Something was added since the last pull took the relay. A hint, read
 * without the lock: the adder wakes the render task after it. */
static bool relay_unsent(void)
{
    return s_relay_unsent && s_relay.count > 0;
}

/* A pointer pressed through the frame's HTTP API (the workspace's tap on a
 * backend frame, which forwards it here) and not lifted yet: when, in
 * microseconds, 0 for none. Its down and its up go to the plane in one pull,
 * as a finger's do, or the plane makes no tap of them (two halves in two
 * fresh runtimes). Bounded by the settle wait like any undecided input. */
static int64_t s_http_press_since = 0;

/* A press came over HTTP since the render task last looked: someone using
 * the frame, as a tap on the glass is (the input hold, remote_input_pass). */
static bool s_http_press_seen = false;

void fos_client_http_press(bool down)
{
    __atomic_store_n(&s_http_press_since, down ? esp_timer_get_time() : 0, __ATOMIC_RELAXED);
    __atomic_store_n(&s_http_press_seen, true, __ATOMIC_RELAXED);
}

static bool http_press_open(void)
{
    int64_t since = __atomic_load_n(&s_http_press_since, __ATOMIC_RELAXED);
    return since != 0 && esp_timer_get_time() - since < FOS_RELAY_SETTLE_MAX_US;
}

/* A key still being timed, a report waiting in a queue, or a finger on the
 * glass (it keeps its gesture in the touch queue until it lifts,
 * process_input_events, and one that landed while the queue was being taken
 * has a press in the relay and its lift still to come): what the relay holds
 * is not decided yet. A press split across two pulls would be two halves in
 * two fresh runtimes on the plane, neither of them a press. */
static bool remote_input_undecided(void)
{
    return fos_buttons_busy() || input_queued() || fos_touch_finger_down() || http_press_open();
}

/* ------------------------------------------------------------ remote mode */

/* One pull of the frame's picture from its control plane
 * (docs/server-rendering.md "The render pull"). */
typedef struct {
    int source;                          /* FOS_RENDER_PULL_*; NONE: nowhere to pull from */
    int status;                          /* the HTTP status; 0 when no answer came */
    fos_render_pull_outcome_t outcome;
    char etag[FOS_RENDER_PULL_ETAG_LEN]; /* the answer's ETag, "" when none fit */
    char code[48];                       /* a refusal's `error` */
    char scene[128];                     /* X-FrameOS-Scene: what the plane drew, "" when not said */
    uint32_t next_render_s;              /* X-FrameOS-Next-Render; 0 when not said */
    /* X-FrameOS-Press: where a press on this picture does something
     * (docs/server-rendering.md "The click"); 0 entries when nowhere, or
     * when the plane did not say (one from before it did). */
    fos_press_rect_t press[FOS_PRESS_MAP_MAX];
    int press_count;
    /* A FOSB version 2 answer: the packed picture's sha256, checked against
     * the buffer once written (`sha_checked`), and whether it came as what
     * changed (`delta`, with its runs and its bytes on the wire). */
    bool v2, delta, sha_checked, sha_mismatch;
    uint8_t sha256[FOS_RENDER_PULL_SHA_LEN];
    uint32_t runs;
    size_t wire_bytes;
    /* A USB disk's picture: the plane's PNG, handed to the stick
     * (usb_disk_panel.h) rather than written into a panel buffer. */
    bool file;
} remote_pull_t;

/* Where a press on the picture the panel shows does something, as its plane
 * said (X-FrameOS-Press): the touch task clicks at a press it takes the
 * moment the finger lands, before the plane hears of it. Written by the
 * render task with each answer, read by the touch task: the count is
 * published after the entries, and no lock. A press read during an update
 * clicks or not by a half-written map, nothing worse: the count never
 * passes the array. */
static fos_press_rect_t s_press_map[FOS_PRESS_MAP_MAX];
static int s_press_count = 0;

static void press_map_keep(const remote_pull_t *pull)
{
    int count = pull->press_count > 0 ? pull->press_count : 0;
    __atomic_store_n(&s_press_count, 0, __ATOMIC_RELEASE);
    memcpy(s_press_map, pull->press, (size_t)count * sizeof(s_press_map[0]));
    __atomic_store_n(&s_press_count, count, __ATOMIC_RELEASE);
}

/* The glass's wire position as the panel's pixel, as the runtime reads it
 * (utils/image.nim pointerToScenePoint). */
static void wire_to_panel(int wire_x, int wire_y, int *x, int *y)
{
    int width = fos_display_width(), height = fos_display_height();
    *x = width * wire_x / FOS_TOUCH_WIRE_MAX;
    *y = height * wire_y / FOS_TOUCH_WIRE_MAX;
    if (*x >= width) *x = width - 1;
    if (*y >= height) *y = height - 1;
}

int fos_client_press_taken(int wire_x, int wire_y)
{
    return fos_client_press_find(wire_x, wire_y, NULL);
}

int fos_client_press_find(int wire_x, int wire_y, int box[4])
{
    if (!fos_display_present()) return -1;
    /* A dimmed glass: the touch only lights it (the dispatcher's rule), so
     * nothing under it is shaded or clicks. Read off the render task. */
    if (__atomic_load_n(&s_dimmed, __ATOMIC_RELAXED) && renders_locally(fos_config())) return 0;
    int x, y;
    wire_to_panel(wire_x, wire_y, &x, &y);
    /* A scene that runs here: the map its last render left
     * (frameos_nim_press_map_takes), read without the runtime's lock, which
     * the render holds. */
    if (renders_locally(fos_config())) {
        uint16_t found[4];
        int taken = frameos_nim_press_map_find(x, y, found);
        if (box && taken == 3) {
            for (int i = 0; i < 4; i++) box[i] = found[i];
        }
        return taken;
    }
    return fos_press_map_takes(s_press_map, __atomic_load_n(&s_press_count, __ATOMIC_ACQUIRE), x, y) ? 1 : 0;
}

/* ------------------------------------------- a press shows at once (e-paper)
 *
 * docs/realtime-rendering.md "A press shows at once". The glass takes the
 * better part of a second to draw an answer, so the moment a press lands on
 * something the touch task says so (fos_client_press_seen): the LED lights
 * and stays lit until the waveform that draws the answer has run, and on a
 * scene whose taps are slow to answer the render task inks the element's box
 * (inverted, one DU) before it hands the press on (ink_press). An LCD's
 * press is the touch task's own (fos_display_press_begin). */
static bool render_held(void);
static portMUX_TYPE s_press_lock = portMUX_INITIALIZER_UNLOCKED;
static int s_ink_box[4];
static bool s_ink_pending = false;
/* A taken press waiting for its answer (esp_timer us) and its element's box
 * (s_press_has_box), and how long this scene's elements took to answer, by
 * box (fos_press_answers_t). Under s_press_lock. */
static int64_t s_press_contact_us = 0;
static int s_press_box[4];
static bool s_press_has_box = false;
static fos_press_answers_t s_press_answers;
static char s_press_scene[64];
static esp_timer_handle_t s_press_light_timer = NULL;

static void press_light_off(void *arg)
{
    (void)arg;
    fos_led_busy(false);
}

static void press_light_for(uint32_t ms)
{
    if (!s_press_light_timer) return;
    esp_timer_stop(s_press_light_timer);
    esp_timer_start_once(s_press_light_timer, (uint64_t)ms * 1000);
}

void fos_client_press_seen(int taken, const int box[4])
{
    if (taken <= 0 || fos_display_is_lcd() || !fos_display_present()) return;
    int64_t now_us = esp_timer_get_time();
    bool element = taken == 3 && box;
    bool glass = element && fos_display_glass_supported();
    portENTER_CRITICAL(&s_press_lock);
    s_press_contact_us = now_us;
    s_press_has_box = element;
    if (element) memcpy(s_press_box, box, sizeof(s_press_box));
    if (glass && fos_press_ink_wanted(fos_press_answers_get(&s_press_answers, box))) {
        memcpy(s_ink_box, box, sizeof(s_ink_box));
        s_ink_pending = true;
    }
    portEXIT_CRITICAL(&s_press_lock);
    fos_led_busy(true);
    /* No answer at all (a handler that changed nothing): dark again. */
    press_light_for(4000);
}

/* The picture on the glass, packed, for something drawn over it for an
 * upload alone (ink_press, switch_cue): the snapshot, or where a settle let
 * go of it (settle_panel repacks into the reservation and keeps no snapshot)
 * the reservation, which a sixteen-grey panel's canvas is and which holds the
 * picture the panel took last. With s_snapshot_lock held; NULL for none. */
static uint8_t *glass_picture(void)
{
    if (s_last_frame && s_last_frame_len == fos_display_buffer_size() && s_last_frame_width == fos_display_width() &&
        s_last_frame_height == fos_display_height() && s_last_frame_format == fos_display_format()) {
        return s_last_frame;
    }
    uint8_t *reserved = fos_framebuffer_reserved_buffer();
    return reserved && fos_framebuffer_reserved_bytes() >= fos_display_buffer_size() ? reserved : NULL;
}

/* The render task, before the press is handed on: the pressed box inverted
 * on the glass while its handler and render run. In the picture showing for
 * the upload only, so nothing else ever sees it; the next update puts the
 * box's own pixels back (fos_display_glass_rect). */
static void ink_press(void)
{
    int box[4];
    portENTER_CRITICAL(&s_press_lock);
    bool pending = s_ink_pending;
    s_ink_pending = false;
    memcpy(box, s_ink_box, sizeof(box));
    portEXIT_CRITICAL(&s_press_lock);
    if (!pending || !s_snapshot_lock) return;
    int64_t start_us = esp_timer_get_time();
    /* The waveform running first, outside the lock: the picture is held
     * changed for the upload alone. */
    fos_display_glass_wait();
    int64_t ready_us = esp_timer_get_time();
    esp_err_t err = ESP_ERR_INVALID_STATE;
    xSemaphoreTake(s_snapshot_lock, portMAX_DELAY);
    uint8_t *buf = glass_picture();
    int width = fos_display_width(), height = fos_display_height();
    int x0 = box[0] & ~1, y0 = box[1], x1 = (box[2] + 1) & ~1, y1 = box[3];
    if (x1 > width) x1 = width & ~1;
    if (y1 > height) y1 = height;
    if (buf && fos_display_format() == FOS_PIXEL_4BPP_GRAY && x1 > x0 && y1 > y0) {
        size_t row_bytes = (size_t)width / 2u, span = (size_t)(x1 - x0) / 2u;
        uint8_t *saved = heap_caps_malloc(span * (size_t)(y1 - y0), MALLOC_CAP_SPIRAM | MALLOC_CAP_8BIT);
        if (saved) {
            for (int y = y0; y < y1; y++) {
                uint8_t *row = buf + (size_t)y * row_bytes + (size_t)x0 / 2u;
                memcpy(saved + (size_t)(y - y0) * span, row, span);
                fos_press_ink_gray4(row, span);
            }
            err = fos_display_glass_rect(buf, x0, y0, x1 - x0, y1 - y0);
            /* The glass holds what no stored hash says: the next render
             * updates the panel (and puts the picture back there) even when
             * the scene drew nothing new, as a failed switch's does. In
             * memory only: no flash write on a press. */
            if (err == ESP_OK) s_display_state_valid = false;
            for (int y = y0; y < y1; y++) {
                memcpy(buf + (size_t)y * row_bytes + (size_t)x0 / 2u, saved + (size_t)(y - y0) * span, span);
            }
            heap_caps_free(saved);
        }
    }
    xSemaphoreGive(s_snapshot_lock);
    portENTER_CRITICAL(&s_press_lock);
    uint32_t answer_ms = fos_press_answers_get(&s_press_answers, box);
    portEXIT_CRITICAL(&s_press_lock);
    char line[200];
    snprintf(line, sizeof(line),
             "{\"event\":\"press:ink\",\"source\":\"esp32\",\"status\":\"%s\",\"waitedMs\":%lld,"
             "\"ms\":%lld,\"box\":[%d,%d,%d,%d],\"answerMs\":%u}",
             err == ESP_OK ? "ok" : esp_err_to_name(err), (long long)((ready_us - start_us) / 1000),
             (long long)((esp_timer_get_time() - ready_us) / 1000), x0, y0, x1, y1, (unsigned)answer_ms);
    frameos_nim_log_hook(line);
}

/* A picture went to the panel (`ready_us`: when it was ready, before the
 * panel took it), of the scene `scene_id`: the answer to the press waiting,
 * if one is. Its time joins the scene's (whether its next press is inked),
 * and the LED goes dark once the waveform drawing it has run. */
static void press_answered(int64_t ready_us, const char *scene_id)
{
    if (fos_display_is_lcd()) return;
    bool another = strcmp(scene_id, s_press_scene) != 0;
    if (another) strlcpy(s_press_scene, scene_id, sizeof(s_press_scene));
    portENTER_CRITICAL(&s_press_lock);
    int64_t contact_us = s_press_contact_us;
    bool answers = contact_us > 0 && contact_us <= ready_us;
    if (answers) s_press_contact_us = 0;
    if (another) {
        /* Another scene: its taps are timed afresh. A press that switched to
         * it took the switch's time, which says nothing of them. */
        fos_press_answers_clear(&s_press_answers);
    } else if (answers && s_press_has_box) {
        fos_press_answers_note(&s_press_answers, s_press_box, (uint32_t)((ready_us - contact_us) / 1000));
    }
    portEXIT_CRITICAL(&s_press_lock);
    if (answers) press_light_for(FOS_PRESS_WAVEFORM_MS);
}

/* A switch somebody waits for, on e-paper: the loading tile (the wake ring,
 * fos_panel_draw_wake_mark) goes up in the corner with one DU at once, while
 * the scene loads and renders, and its picture takes it away. Only while
 * somebody is at the frame (input within the hold's quiet time): a schedule's
 * switch at 07:00 shows none. The render task's. */
static void switch_cue(void)
{
    if (fos_display_is_lcd() || !fos_display_glass_supported() || !s_snapshot_lock || render_held()) return;
    if (s_last_input_us == 0 || esp_timer_get_time() - s_last_input_us >= FOS_INPUT_HOLD_QUIET_US) return;
    int64_t start_us = esp_timer_get_time();
    fos_display_glass_wait();
    esp_err_t err = ESP_ERR_INVALID_STATE;
    xSemaphoreTake(s_snapshot_lock, portMAX_DELAY);
    fos_panel_surface_t surface = {
        .buf = glass_picture(), .width = fos_display_width(), .height = fos_display_height(),
        .format = fos_display_format(), .rotate = fos_rotation(),
    };
    fos_panel_code_box_t box;
    if (surface.buf && fos_panel_mark_box(&surface, &box)) {
        size_t bytes = fos_panel_box_copy(&surface, &box, NULL, false);
        uint8_t *saved = bytes ? heap_caps_malloc(bytes, MALLOC_CAP_SPIRAM | MALLOC_CAP_8BIT) : NULL;
        if (saved) {
            fos_panel_box_copy(&surface, &box, saved, false);
            fos_panel_draw_wake_mark(&surface, 0, NULL);
            err = fos_display_glass_rect(surface.buf, box.px, box.py, box.pw, box.ph);
            /* The glass holds what no stored hash says: the next render
             * updates the panel (and puts the picture back there) even when
             * the scene drew nothing new, as a failed switch's does. In
             * memory only: no flash write on a press. */
            if (err == ESP_OK) s_display_state_valid = false;
            fos_panel_box_copy(&surface, &box, saved, true);
            heap_caps_free(saved);
        }
    }
    xSemaphoreGive(s_snapshot_lock);
    char line[128];
    snprintf(line, sizeof(line), "{\"event\":\"press:cue\",\"source\":\"esp32\",\"status\":\"%s\",\"ms\":%lld}",
             err == ESP_OK ? "ok" : esp_err_to_name(err), (long long)((esp_timer_get_time() - start_us) / 1000));
    frameos_nim_log_hook(line);
}

void fos_client_switch_begin(uint32_t since_tick)
{
    fos_client_loading_begin(since_tick);
    switch_cue();
}

/* When the scene the plane drew last wants its next picture (seconds, 0: it
 * has no opinion, or no pull answered): what a frame rendered on the server
 * wakes by, where its own runtime's interval would go. */
static uint32_t s_remote_next_render_s = 0;

/* The scene the plane drew last (X-FrameOS-Scene): what the render lines of a
 * frame rendered on the server name, never its own idle runtime's scene. */
static char s_remote_scene[128] = "";

static bool panel_overlay_pending(void);

static int hex_digit(char c)
{
    if (c >= '0' && c <= '9') return c - '0';
    c = (char)(c | 0x20);
    return c >= 'a' && c <= 'f' ? c - 'a' + 10 : -1;
}

static esp_err_t remote_pull_header(esp_http_client_event_t *evt)
{
    if (evt->event_id != HTTP_EVENT_ON_HEADER || !evt->header_key || !evt->header_value) return ESP_OK;
    remote_pull_t *pull = (remote_pull_t *)evt->user_data;
    if (strcasecmp(evt->header_key, "ETag") == 0) {
        /* Checked before it is kept (fos_render_pull_remember). */
        if (strlcpy(pull->etag, evt->header_value, sizeof(pull->etag)) >= sizeof(pull->etag)) pull->etag[0] = '\0';
    } else if (strcasecmp(evt->header_key, "X-FrameOS-Next-Render") == 0) {
        pull->next_render_s = fos_render_pull_next_render_seconds(evt->header_value);
    } else if (strcasecmp(evt->header_key, FOS_PRESS_HEADER) == 0) {
        int count = fos_press_map_parse(evt->header_value, pull->press, FOS_PRESS_MAP_MAX);
        pull->press_count = count > 0 ? count : 0;
    } else if (strcasecmp(evt->header_key, FOS_TONE_HEADER) == 0) {
        /* The scene's frameos.tone() in the render the plane ran for this
         * board (docs/tones.md): played as it comes, while the picture
         * downloads. Sent once, with the render that asked. */
        fos_buzzer_scene_tone(evt->header_value);
    } else if (strcasecmp(evt->header_key, "X-FrameOS-Scene") == 0) {
        /* Percent-encoded on the wire (a built-in scene's id has a '/'). */
        const char *in = evt->header_value;
        size_t used = 0;
        while (*in && used + 1 < sizeof(pull->scene)) {
            int hi = in[0] == '%' ? hex_digit(in[1]) : -1;
            int lo = hi >= 0 ? hex_digit(in[2]) : -1;
            if (lo >= 0 && (hi << 4 | lo) >= 0x20) {
                pull->scene[used++] = (char)(hi << 4 | lo);
                in += 3;
            } else {
                pull->scene[used++] = *in++;
            }
        }
        pull->scene[*in ? 0 : used] = '\0';
    }
    return ESP_OK;
}

/* Where the picture comes from, with the URL and the Authorization for it: a
 * backend set here, else the cloud this frame is enrolled with — the order
 * of the settings pull (fos_settings.c select_source). */
static int remote_pull_target(char *url, size_t url_len, char *auth, size_t auth_len,
                              int width, int height, int format, int rotate)
{
    const fos_config_t *config = fos_config();
    char base[FOS_URL_LEN];
    char frame[64];
    const char *from = base;
    int source = FOS_RENDER_PULL_CLOUD;
    if (config->backend_url[0] && config->frame_id != 0) {
        from = config->backend_url;
        snprintf(frame, sizeof(frame), "%lu", (unsigned long)config->frame_id);
        snprintf(auth, auth_len, "Bearer %s", config->api_key);
        source = FOS_RENDER_PULL_BACKEND;
    } else if (!fos_cloud_api_access(base, sizeof(base), frame, sizeof(frame), auth, auth_len)) {
        return FOS_RENDER_PULL_NONE;
    }
    return fos_render_pull_url(url, url_len, from, frame, width, height, format, rotate)
               ? source : FOS_RENDER_PULL_NONE;
}

/* A FOSB version 2 answer's inflater (ROM tinfl; docs/server-rendering.md
 * "Only what changed"): its state, the 32 KiB window a deflate stream refers
 * back into, and what comes off the wire. Made for each pull, and version 2
 * is asked for only then: a board that cannot spare it (a C3 with a
 * fragmented heap) pulls version 1, the picture whole and as it is. */
#define PULL_WIRE_CHUNK 4096
typedef struct {
    tinfl_decompressor state;
    uint8_t window[TINFL_LZ_DICT_SIZE];
    uint8_t wire[PULL_WIRE_CHUNK];
} pull_inflater_t;

/* `n` bytes of the answer, however they come. */
static bool read_answer(esp_http_client_handle_t client, uint8_t *into, size_t n)
{
    size_t got = 0;
    while (got < n) {
        int r = fos_http_read(client, (char *)into + got, (int)(n - got));
        if (r <= 0) return false;
        got += (size_t)r;
    }
    return true;
}

/* A version 2 payload (always deflated, fos_fosb_header) into `writer`,
 * inflated through `inflater`. False when the answer ends early, does not
 * inflate or does not fit the picture. */
static bool read_fosb_payload(esp_http_client_handle_t client, pull_inflater_t *inflater,
                              fos_fosb_writer_t *writer, size_t *wire_bytes)
{
    uint8_t *chunk = inflater->wire;
    tinfl_init(&inflater->state);
    size_t window_at = 0, in_at = 0, in_len = 0;
    bool more = true;
    for (;;) {
        if (in_at == in_len && more) {
            int r = fos_http_read(client, (char *)chunk, PULL_WIRE_CHUNK);
            if (r <= 0) {
                more = false;
                r = 0;
            }
            in_at = 0;
            in_len = (size_t)r;
            *wire_bytes += (size_t)r;
        }
        size_t in_size = in_len - in_at;
        size_t out_size = TINFL_LZ_DICT_SIZE - window_at;
        tinfl_status status = tinfl_decompress(&inflater->state, chunk + in_at, &in_size, inflater->window,
                                               inflater->window + window_at, &out_size,
                                               more ? TINFL_FLAG_HAS_MORE_INPUT : 0);
        in_at += in_size;
        if (out_size && !fos_fosb_writer_feed(writer, inflater->window + window_at, out_size)) return false;
        window_at = (window_at + out_size) & (TINFL_LZ_DICT_SIZE - 1);
        if (status == TINFL_STATUS_DONE) return fos_fosb_writer_done(writer);
        if (status < 0) return false;
        /* It wants more and there is no more: the answer ended early. */
        if (status == TINFL_STATUS_NEEDS_MORE_INPUT && !more && in_at == in_len) return false;
    }
}

/* One request of a pull, `body` (the relay's, NULL for none) as a POST, and
 * without the If-None-Match when `whole` (a delta that did not check out).
 * See fetch_remote_bitmap. */
/* A USB disk the plane draws for (render_mode remote): the stick serves the
 * plane's PNG as it is (docs/server-rendering.md "A USB disk"), the scene
 * upright at the frame's size, and the display scales and dithers it. The
 * ETag of the picture the stick serves, for the next pull's If-None-Match. */
static char s_usb_file_etag[FOS_RENDER_PULL_ETAG_LEN] = "";
static int s_usb_file_source = FOS_RENDER_PULL_NONE;

static bool usb_disk_file_mode(void)
{
    return fos_display_present() && fos_display_usb_disk();
}

/* How big a PNG this board takes: the largest PSRAM block, less what the
 * stick and the TLS around it need. The stick holds the picture it serves
 * until the next one is in, so two are alive for a moment. */
static size_t usb_disk_file_max(void)
{
    size_t largest = heap_caps_get_largest_free_block(MALLOC_CAP_SPIRAM | MALLOC_CAP_8BIT);
    size_t margin = 256u * 1024u;
    return largest > margin ? largest - margin : 0;
}

static void usb_disk_file_free(void *bytes)
{
    heap_caps_free(bytes);
}

/* Why a USB disk's picture was not taken, in the frame's log: its console
 * says it too, but a stick board's USB is the stick, so nobody reads that. */
static void log_usb_disk_file_refused(const char *reason, long long bytes)
{
    char line[128];
    snprintf(line, sizeof(line), "{\"event\":\"usb_disk:refused\",\"source\":\"esp32\",\"reason\":\"%s\",\"bytes\":%lld}",
             reason, bytes);
    frameos_nim_log_hook(line);
}

/* The PNG of a 200 into PSRAM and onto the stick. Its size as the answer
 * states it, or, where it states none (sent in chunks: the cloud behind
 * Cloudflare does), read to its end into room for the largest picture this
 * board takes, and the rest of that room given back. */
static bool usb_disk_take_file(esp_http_client_handle_t client, remote_pull_t *pull, size_t max)
{
    int64_t stated = esp_http_client_get_content_length(client);
    if (stated > 0 && (uint64_t)stated > max) {
        ESP_LOGE(TAG, "pull: a USB disk's picture of %lld bytes, %u at most", (long long)stated, (unsigned)max);
        log_usb_disk_file_refused("too-large", (long long)stated);
        return false;
    }
    size_t room = stated > 0 ? (size_t)stated : max;
    uint8_t *bytes = room > 0 ? heap_caps_malloc(room, MALLOC_CAP_SPIRAM | MALLOC_CAP_8BIT) : NULL;
    if (!bytes) {
        ESP_LOGE(TAG, "pull: no room for a %u byte picture", (unsigned)room);
        log_usb_disk_file_refused("no-room", (long long)room);
        return false;
    }
    size_t got = 0;
    bool whole;
    if (stated > 0) {
        whole = read_answer(client, bytes, room);
        got = whole ? room : 0;
    } else {
        int r;
        while (got < room && (r = fos_http_read(client, (char *)bytes + got, (int)(room - got))) > 0) {
            got += (size_t)r;
        }
        /* In chunks, the last one says it is the last. An answer with neither
         * a size nor chunks is read to its close but never complete: refused
         * as ended-early. */
        whole = esp_http_client_is_complete_data_received(client);
        if (!whole && got == room) {
            ESP_LOGE(TAG, "pull: a USB disk's picture over %u bytes", (unsigned)max);
            log_usb_disk_file_refused("too-large", (long long)got);
            heap_caps_free(bytes);
            return false;
        }
        if (whole && got > 8 && got < room) {
            uint8_t *fitted = heap_caps_realloc(bytes, got, MALLOC_CAP_SPIRAM | MALLOC_CAP_8BIT);
            if (fitted) bytes = fitted;
        }
    }
    /* A PNG starts with its signature and ends with its IEND chunk (its
     * length, its name, its CRC): a picture cut short is never put on the
     * stick, however the answer came. */
    static const uint8_t png[8] = {0x89, 'P', 'N', 'G', '\r', '\n', 0x1a, '\n'};
    bool ended = whole && got >= 20 && memcmp(bytes + got - 8, "IEND", 4) == 0;
    if (!ended || memcmp(bytes, png, sizeof(png)) != 0) {
        ESP_LOGE(TAG, "pull: the plane's picture is no PNG, or it ended early");
        log_usb_disk_file_refused(ended ? "not-png" : "ended-early", (long long)got);
        heap_caps_free(bytes);
        return false;
    }
    pull->wire_bytes = got;
    if (!fos_usb_disk_show_file(bytes, got, "png", usb_disk_file_free)) {
        ESP_LOGE(TAG, "pull: the USB disk is not running");
        log_usb_disk_file_refused("stick-stopped", (long long)got);
        heap_caps_free(bytes);
        return false;
    }
    if (strlen(pull->etag) > 0) {
        strlcpy(s_usb_file_etag, pull->etag, sizeof(s_usb_file_etag));
        s_usb_file_source = pull->source;
    } else {
        s_usb_file_etag[0] = '\0';
    }
    /* The display is awake to take it: its battery is read again (over the
     * network a push reads it anyway). */
    if (fos_config()->picture_via != FOS_PICTURE_VIA_NETWORK) fos_emdx_check();
    return true;
}

static esp_err_t pull_remote_bitmap(uint8_t *buf, size_t buf_len, remote_pull_t *pull, const char *body,
                                    size_t body_len, bool whole)
{
    int width = fos_display_present() ? fos_display_width() : 800;
    int height = fos_display_present() ? fos_display_height() : 480;
    int want_format = fos_display_present() ? (int)fos_display_format() : FOS_PIXEL_1BPP;
    int rotate = fos_rotation();
    if (fos_display_usb_disk()) {
        /* A USB disk's display is its own shape and the frame's rotation
         * turns the scene, as on every panel: its buffer is the scene's
         * shape (main.c), so the pull names the display's and the turn, and
         * the plane hands over the picture turned into it (docs/usb-disk.md). */
        rotate = fos_config()->rotate % 360;
        if (rotate == 90 || rotate == 270) {
            int side = width;
            width = height;
            height = side;
        }
    }

    char url[FOS_URL_LEN + 192];
    char auth[FOS_CLOUD_TOKEN_LEN + 16];
    pull->source = remote_pull_target(url, sizeof(url), auth, sizeof(auth), width, height, want_format, rotate);
    if (pull->source == FOS_RENDER_PULL_NONE) {
        ESP_LOGW(TAG, "pull: no plane");
        return ESP_ERR_INVALID_STATE;
    }
    if (fos_wifi_state() != FOS_WIFI_CONNECTED) {
        return ESP_ERR_INVALID_STATE;
    }
    /* The picture the panel shows, by the hash of what it shows: an
     * unchanged one comes back as a 304, no download and no refresh. */
    bool file = usb_disk_file_mode();
    pull->file = file;
    load_display_state();
    const char *if_none_match = whole ? NULL : fos_render_pull_if_none_match(
        &s_pull_shown, pull->source, s_display_state_valid ? s_display_state.sha256 : NULL,
        panel_overlay_pending());
    if (file) {
        /* What the stick serves, while it serves it. */
        fos_usb_disk_status_t stick;
        fos_usb_disk_status(&stick);
        if_none_match = !whole && stick.number > 0 && s_usb_file_etag[0] && s_usb_file_source == pull->source
            ? s_usb_file_etag : NULL;
    }
    /* Version 2 when the inflater fits in PSRAM: deflated, and as what
     * changed since the picture If-None-Match names, which this buffer holds
     * (the hash checks it once written). Not from a C3's internal heap, which
     * the TLS handshake to the cloud lives on; its pictures are 48 KB. */
    pull_inflater_t *inflater = !file && heap_caps_get_total_size(MALLOC_CAP_SPIRAM) > 0
        ? heap_caps_malloc(sizeof(pull_inflater_t), MALLOC_CAP_SPIRAM | MALLOC_CAP_8BIT)
        : NULL;

    esp_http_client_config_t http_config = {
        .url = url,
        .timeout_ms = 60000,
        .crt_bundle_attach = esp_crt_bundle_attach,
#if CONFIG_SPIRAM
        .buffer_size = 4096,
#else
        .buffer_size = 1024,
#endif
        .event_handler = remote_pull_header,
        .user_data = pull,
    };
    esp_http_client_handle_t client = esp_http_client_init(&http_config);
    if (!client) {
        free(inflater);
        return ESP_FAIL;
    }
    esp_http_client_set_header(client, "Authorization", auth);
    if (if_none_match) esp_http_client_set_header(client, "If-None-Match", if_none_match);
    if (inflater) esp_http_client_set_header(client, FOS_FOSB_VERSION_HEADER, "2");
    size_t file_max = file ? usb_disk_file_max() : 0;
    char file_max_text[16];
    if (file) {
        snprintf(file_max_text, sizeof(file_max_text), "%u", (unsigned)file_max);
        esp_http_client_set_header(client, FOS_PICTURE_HEADER, "png");
        esp_http_client_set_header(client, FOS_PICTURE_MAX_HEADER, file_max_text);
    }
    /* What a scene here would have heard (the relay): the same pull, as a
     * POST carrying it. */
    if (body) {
        esp_http_client_set_method(client, HTTP_METHOD_POST);
        esp_http_client_set_header(client, "Content-Type", "application/json");
    }

    esp_err_t err = esp_http_client_open(client, body ? (int)body_len : 0);
    if (err != ESP_OK) {
        ESP_LOGE(TAG, "pull: connect %s", fos_http_err_name(err));
        esp_http_client_cleanup(client);
        free(inflater);
        return err;
    }
    err = ESP_FAIL;
    /* A body is 16 KiB at most: one write, or the request failed. */
    if (body && esp_http_client_write(client, body, (int)body_len) != (int)body_len) goto done;
    esp_http_client_fetch_headers(client);
    pull->status = esp_http_client_get_status_code(client);
    pull->outcome = fos_render_pull_outcome(pull->status, pull->source);
    if (pull->outcome == FOS_RENDER_PULL_UNCHANGED) {
        err = ESP_OK;
        goto done;
    }
    if (pull->outcome == FOS_RENDER_PULL_REFUSED) {
        /* `{"error": "not_server_rendered" | "cloud_rendered_frame_quota_exceeded", …}` */
        char text[192];
        int read = fos_http_read(client, text, sizeof(text) - 1);
        text[read > 0 ? read : 0] = '\0';
        cJSON *answer = cJSON_Parse(text);
        const char *code = cJSON_GetStringValue(cJSON_GetObjectItem(answer, "error"));
        strlcpy(pull->code, code ? code : "forbidden", sizeof(pull->code));
        cJSON_Delete(answer);
        goto done;
    }
    if (pull->status != 200) {
        ESP_LOGE(TAG, "pull: HTTP %d", pull->status);
        goto done;
    }

    pull->outcome = FOS_RENDER_PULL_FAILED;
    if (file) {
        if (usb_disk_take_file(client, pull, file_max)) {
            pull->outcome = FOS_RENDER_PULL_PICTURE;
            err = ESP_OK;
        }
        goto done;
    }
    uint8_t raw[FOS_FOSB_V2_HEADER_LEN];
    fos_fosb_header_t header = {0};
    bool header_ok = read_answer(client, raw, FOS_FOSB_HEADER_LEN) && fos_fosb_header(raw, &header) &&
                     (header.version == 1 ||
                      (inflater && read_answer(client, raw + FOS_FOSB_HEADER_LEN,
                                               FOS_FOSB_V2_HEADER_LEN - FOS_FOSB_HEADER_LEN)));
    size_t expected = fos_display_present()
        ? fos_display_buffer_size()
        : (((size_t)header.width + 7u) / 8u) * (size_t)header.height;
    bool dims_ok = !fos_display_present()
        || (header.width == fos_display_width() && header.height == fos_display_height());
    if (!header_ok || header.format != want_format || expected != buf_len || !dims_ok) {
        ESP_LOGE(TAG, "pull: not this panel's (v%d, %dx%d fmt %d)", header.version, header.width, header.height,
                 header.format);
        goto done;
    }

    if (header.version == 1) {
        size_t received = 0;
        while (received < buf_len) {
            int r = fos_http_read(client, (char *)buf + received, buf_len - received);
            if (r <= 0) break;
            received += r;
        }
        pull->wire_bytes = received;
        if (received != buf_len) {
            ESP_LOGE(TAG, "pull: short %u/%u", (unsigned)received, (unsigned)buf_len);
            goto done;
        }
    } else {
        pull->v2 = true;
        pull->delta = (header.flags & FOS_FOSB_DELTA) != 0;
        memcpy(pull->sha256, raw + FOS_FOSB_HEADER_LEN, FOS_RENDER_PULL_SHA_LEN);
        fos_fosb_writer_t writer;
        fos_fosb_writer_begin(&writer, buf, buf_len, pull->delta);
        bool read_ok = read_fosb_payload(client, inflater, &writer, &pull->wire_bytes);
        pull->runs = writer.runs;
        /* Written into, the buffer holds the picture the ETag names no
         * longer, until the hash says it holds the new one. */
        if (writer.written > 0 || writer.runs > 0) fos_render_pull_forget(&s_pull_shown);
        if (!read_ok) {
            ESP_LOGE(TAG, "pull: picture unreadable");
            goto done;
        }
        /* The plane's hash of the picture against what the buffer holds now:
         * a delta written over anything but the picture it was made against
         * (a buffer lent out and drawn over since, or none named) does not
         * match. */
        uint8_t got[FOS_RENDER_PULL_SHA_LEN];
        pull->sha_checked = sha256_buffer(buf, buf_len, got) == ESP_OK &&
                            memcmp(got, pull->sha256, FOS_RENDER_PULL_SHA_LEN) == 0;
        if (!pull->sha_checked) {
            pull->sha_mismatch = true;
            goto done;
        }
    }
    pull->outcome = FOS_RENDER_PULL_PICTURE;
    err = ESP_OK;
done:
    esp_http_client_close(client);
    esp_http_client_cleanup(client);
    free(inflater);
    return err;
}

/* Pull the picture into `buf`. ESP_OK with outcome PICTURE: `buf` holds it.
 * ESP_OK with outcome UNCHANGED: the panel shows it already (304), `buf` is
 * untouched. Anything else is an error, a refusal (outcome REFUSED, the
 * cloud's 403) among them. `buf` is not cleared first: until a picture
 * arrives it still holds what it held, which a 304 may want back
 * (render_once).
 *
 * Whatever the relay holds goes with it, as a POST. A 200 or a 304 is a plane
 * that ran it, and it goes; so does what a 400 or a 413 answered (a body the
 * plane cannot read would be sent for ever); anything else, no answer
 * included, gives it back for the next pull. One line per pull that carried
 * any. */
static esp_err_t fetch_remote_bitmap(uint8_t *buf, size_t buf_len, remote_pull_t *pull)
{
    memset(pull, 0, sizeof(*pull));
    pull->outcome = FOS_RENDER_PULL_FAILED;
    size_t body_len = 0;
    relay_lock();
    char *body = fos_render_relay_take(&s_relay, esp_timer_get_time() / 1000, &body_len);
    unsigned events = s_relay.in_flight;
    if (body) s_relay_unsent = false;
    relay_unlock();
    int64_t pull_start = esp_timer_get_time();
    esp_err_t err = pull_remote_bitmap(buf, buf_len, pull, body, body_len, false);
    /* What a 200 or 304 answered: the plane heard the input either way. */
    int status = pull->status;
    for (int again = 0; again < 2; again++) {
        /* What came over the wire for a version 2 picture (`ok`), or a delta
         * over a buffer that no longer held the picture it was made against
         * (`mismatch`): then the picture again, whole, carrying no input
         * (it went with the first). */
        if (!pull->sha_mismatch && !(pull->outcome == FOS_RENDER_PULL_PICTURE && pull->v2)) break;
        char line[160];
        snprintf(line, sizeof(line),
                 "{\"event\":\"render:pull\",\"source\":\"esp32\",\"status\":\"%s\",\"delta\":%d,\"runs\":%u,"
                 "\"wireBytes\":%u,\"ms\":%lld}",
                 pull->sha_mismatch ? "mismatch" : "ok", pull->delta, (unsigned)pull->runs,
                 (unsigned)pull->wire_bytes, (long long)((esp_timer_get_time() - pull_start) / 1000));
        frameos_nim_log_hook(line);
        if (!pull->sha_mismatch || again) break;
        memset(pull, 0, sizeof(*pull));
        err = pull_remote_bitmap(buf, buf_len, pull, NULL, 0, true);
    }
    if (pull->outcome == FOS_RENDER_PULL_PICTURE || pull->outcome == FOS_RENDER_PULL_UNCHANGED) {
        /* Where a press on what the panel shows next does something. */
        press_map_keep(pull);
    }
    if (body) {
        free(body);
        bool answered = status == 200 || status == 304 || status == 400 || status == 413;
        relay_lock();
        if (answered) {
            fos_render_relay_drop(&s_relay, s_relay.in_flight);
            s_relay_holds = 0;
        }
        s_relay.in_flight = 0;
        relay_unlock();
        char line[96];
        snprintf(line, sizeof(line), "{\"event\":\"render:relay\",\"source\":\"esp32\",\"events\":%u,\"status\":%d}",
                 events, status);
        frameos_nim_log_hook(line);
    }
    return err;
}

/* The cloud refused to render for this frame: a board with its own runtime
 * renders itself for the next hour, then asks again (docs/server-rendering.md
 * "The switch"). Said once per refusal, not on every pass: the refusal's
 * hour (RTC memory) says whether it was. Without a clock the hour is 1, which
 * is over at once and still says so. */
static void log_pull_refused(const char *reason)
{
    char line[112];
    snprintf(line, sizeof(line), "{\"event\":\"render:remote_refused\",\"source\":\"esp32\",\"reason\":\"%s\"}",
             reason);
    frameos_nim_log_hook(line);
}

static void note_pull_refused(const char *code)
{
    int64_t now = (int64_t)time(NULL);
    uint32_t until = now > 1000000000 ? (uint32_t)(now + FOS_RENDER_PULL_REFUSED_RETRY_S) : 1;
    if (__atomic_exchange_n(&s_pull_refused_until, until, __ATOMIC_RELAXED) == 0) log_pull_refused(code);
}

/* A picture came from the plane again after a refusal. */
static void note_pull_accepted(void)
{
    if (__atomic_exchange_n(&s_pull_refused_until, 0u, __ATOMIC_RELAXED) != 0) log_pull_refused("ended");
}

/* ------------------------------------------------------------ image push */

/* A self-hosted backend pulls GET /image only while it can find and reach
 * the frame awake, which a deep-sleeping battery frame, a `.local` name
 * (there is no mDNS) or a NAT in between all defeat. The frame reaches the
 * backend fine (logs, scenes, settings), so after a render it hands over the
 * image itself: the BMP the preview routes serve, streamed from the packed
 * snapshot. The cloud gets the same image over its socket (image_get). */
#define FOS_IMAGE_PUSH_TIMEOUT_MS 10000
#define FOS_IMAGE_PUSH_CHUNK 4096
/* A fast LCD or OLED scene renders every second; e-paper never gets close. */
#define FOS_IMAGE_PUSH_MIN_INTERVAL_US (10LL * 1000000LL)

/* The panel image the backend last accepted, kept across deep sleeps: an
 * unchanged panel is not sent again, and a failed push is retried after the
 * next render even when the panel did not change. */
RTC_DATA_ATTR static uint8_t s_pushed_image_sha[FOS_DISPLAY_HASH_LEN];
RTC_DATA_ATTR static bool s_pushed_image_valid;
static int64_t s_last_image_push_us = 0;

typedef struct {
    esp_http_client_handle_t client;
    size_t used;
    bool failed;
    bool yielded; /* stopped for the render task (fos_image_push_yields), not failed */
    uint8_t buf[FOS_IMAGE_PUSH_CHUNK];
} image_push_t;

static bool image_push_flush(image_push_t *push)
{
    size_t sent = 0;
    while (sent < push->used) {
        int w = esp_http_client_write(push->client, (const char *)push->buf + sent,
                                      (int)(push->used - sent));
        if (w <= 0) {
            push->failed = true;
            return false;
        }
        sent += (size_t)w;
    }
    push->used = 0;
    return true;
}

static void image_push_begin(void *ctx, size_t total)
{
    image_push_t *push = (image_push_t *)ctx;
    if (esp_http_client_open(push->client, (int)total) != ESP_OK) push->failed = true;
}

/* The stream writes one panel row at a time; batch them so a TLS record is
 * not spent on every 600 bytes. */
static TaskHandle_t s_link_task;

static bool image_push_write(void *ctx, const uint8_t *data, size_t len)
{
    image_push_t *push = (image_push_t *)ctx;
    /* A big panel's picture is 1.3 MB, 8 to 14 s on Wi-Fi with the render
     * task waiting here (the reTerminal E1003, 2026-11-10). Anything that
     * wants the task gets it back, and the push starts over later: a tap or
     * a key, an event from HTTP, the cloud or the console, a render asked for
     * or the scene's own. A console `event` used to wait out the whole push.
     * On the backend link task nobody waits for it. */
    if (fos_image_push_yields(xTaskGetCurrentTaskHandle() == s_link_task, input_queued(),
                              fos_events_deferred_pending(),
                              (xEventGroupGetBits(s_events) & (RENDER_NOW_BIT | SCENE_RENDER_BIT | INPUT_EVENTS_BIT)) != 0)) {
        push->failed = true;
        push->yielded = true;
        s_last_image_push_us = 0;
        return false;
    }
    while (len > 0 && !push->failed) {
        size_t take = sizeof(push->buf) - push->used;
        if (take > len) take = len;
        memcpy(push->buf + push->used, data, take);
        push->used += take;
        data += take;
        len -= take;
        if (push->used == sizeof(push->buf)) image_push_flush(push);
    }
    return !push->failed;
}

static void url_query_escape(const char *src, char *out, size_t out_len)
{
    static const char hex[] = "0123456789ABCDEF";
    size_t used = 0;
    for (; src && *src && used + 4 < out_len; src++) {
        unsigned char c = (unsigned char)*src;
        if ((c >= 'A' && c <= 'Z') || (c >= 'a' && c <= 'z') || (c >= '0' && c <= '9') ||
            c == '-' || c == '_' || c == '.' || c == '~') {
            out[used++] = (char)c;
        } else {
            out[used++] = '%';
            out[used++] = hex[c >> 4];
            out[used++] = hex[c & 0x0F];
        }
    }
    out[used] = '\0';
}

/* The hash of the stored snapshot: what an LCD, which keeps no per-render
 * hash (render_once), pushes and compares by. */
static bool snapshot_display_state(fos_display_state_t *state)
{
    if (!s_snapshot_lock) return false;
    xSemaphoreTake(s_snapshot_lock, portMAX_DELAY);
    bool ok = s_last_frame && s_last_frame_len > 0 &&
              display_state_for_buffer(s_last_frame, s_last_frame_len, s_last_frame_width,
                                       s_last_frame_height, s_last_frame_format, state);
    xSemaphoreGive(s_snapshot_lock);
    return ok;
}

/* `state`: what the panel shows, as the render task recorded it (a copy, on
 * the backend link task). */
/* The scene whose picture last reached the backend (scene_key), written by
 * whoever pushed it, the backend link task as a rule: while an animation runs
 * its scene's picture goes once (fos_animation_push_wanted). */
static uint32_t s_pushed_scene_key = 0; /* __atomic; 0: none */

static uint32_t scene_key(const char *scene_id)
{
    uint32_t hash = 2166136261u; /* FNV-1a */
    for (const char *c = scene_id ? scene_id : ""; *c; c++) hash = (hash ^ (uint8_t)*c) * 16777619u;
    return hash ? hash : 1;
}

static void push_image_state(const char *scene_id, const fos_display_state_t *state, bool state_valid)
{
    fos_config_t *config = fos_config();
    if (!config->backend_url[0] || config->frame_id == 0 || !config->api_key[0]) return;
    /* Rendered on the server: the backend drew this picture and keeps it, so
     * sending it back is a megabyte of Wi-Fi for nothing (and its scene id
     * would be this board's idle runtime's). */
    if (!renders_locally(config)) return;
    if (!fos_display_present()) return;
    bool lcd = fos_display_is_lcd();
    if (!lcd && !state_valid) return;
    if (!lcd && s_pushed_image_valid &&
        memcmp(s_pushed_image_sha, state->sha256, FOS_DISPLAY_HASH_LEN) == 0) {
        return;
    }
    if (fos_wifi_state() != FOS_WIFI_CONNECTED) return;
    int64_t now_us = esp_timer_get_time();
    if (s_last_image_push_us != 0 && now_us - s_last_image_push_us < FOS_IMAGE_PUSH_MIN_INTERVAL_US) {
        return;
    }
    /* No retained snapshot (a hash-only board): nothing to send. */
    if (!fos_client_snapshot_info(NULL, NULL, NULL, NULL, NULL, NULL)) return;
    fos_display_state_t pushed = *state;
    if (lcd) {
        /* Hashed here, at most once per push interval, instead of per frame. */
        if (!snapshot_display_state(&pushed)) return;
        if (s_pushed_image_valid && memcmp(s_pushed_image_sha, pushed.sha256, FOS_DISPLAY_HASH_LEN) == 0) {
            return;
        }
    }
    s_last_image_push_us = now_us;

    char scene_q[3 * 128 + 1];
    url_query_escape(scene_id, scene_q, sizeof(scene_q));
    char url[FOS_URL_LEN + sizeof(scene_q) + 64];
    snprintf(url, sizeof(url), "%s/api/frames/%lu/embedded/image%s%s", config->backend_url,
             (unsigned long)config->frame_id, scene_q[0] ? "?scene_id=" : "", scene_q);
    char auth[FOS_STR_LEN + 16];
    snprintf(auth, sizeof(auth), "Bearer %s", config->api_key);

    image_push_t *push = calloc(1, sizeof(*push));
    if (!push) return;
    esp_http_client_config_t http_config = {
        .url = url,
        .method = HTTP_METHOD_POST,
        .timeout_ms = FOS_IMAGE_PUSH_TIMEOUT_MS,
        .crt_bundle_attach = esp_crt_bundle_attach,
        .buffer_size = 1024,
    };
    push->client = esp_http_client_init(&http_config);
    if (!push->client) {
        free(push);
        return;
    }
    esp_http_client_set_header(push->client, "Authorization", auth);
    esp_http_client_set_header(push->client, "Content-Type", "image/bmp");

    static const fos_preview_sink_t sink = {
        .begin = image_push_begin,
        .write = image_push_write,
    };
    esp_err_t err = fos_http_preview_bmp_stream(&sink, push, 5000, NULL, 0);
    if (err == ESP_OK && !image_push_flush(push)) err = ESP_FAIL;
    int status = 0;
    if (err == ESP_OK && !push->failed) {
        esp_http_client_fetch_headers(push->client);
        status = esp_http_client_get_status_code(push->client);
    }
    esp_http_client_close(push->client);
    esp_http_client_cleanup(push->client);
    bool push_yielded = push->yielded;
    free(push);

    int64_t ms = (esp_timer_get_time() - now_us) / 1000;
    if (status == 200) {
        memcpy(s_pushed_image_sha, pushed.sha256, FOS_DISPLAY_HASH_LEN);
        s_pushed_image_valid = true;
        __atomic_store_n(&s_pushed_scene_key, scene_key(scene_id), __ATOMIC_RELAXED);
        ESP_LOGI(TAG, "image pushed to the backend in %lld ms", ms);
    } else if (err == ESP_ERR_INVALID_STATE) {
        /* A newer picture landed while this one streamed: it goes next. Not a
         * failure (it read as one, "UNKNOWN ERROR, HTTP 0", 44 times in a
         * bench run on the E1003, whose 1.3 MB picture takes seconds to send). */
        ESP_LOGI(TAG, "image push stopped after %lld ms: a newer picture goes next", ms);
    } else if (push_yielded) {
        ESP_LOGI(TAG, "image push gave way to the render task after %lld ms; it goes again later", ms);
    } else {
        ESP_LOGW(TAG, "image push to the backend failed (%s, HTTP %d, %lld ms)",
                 fos_http_err_name(err), status, ms);
    }
}

static void push_image_to_backend(const char *scene_id)
{
    push_image_state(scene_id, &s_display_state, s_display_state_valid);
}

/* ------------------------------------------------------ the backend link */

/* A frame that stays awake does its backend round trips on a task of its own:
 * the log uploads, the picture push, and the scenes, settings and commands
 * pulls. Between two renders of a one-second clock on a reTerminal Sticky
 * they were 2-8 s of the render task (a 1-4 s push, two 0.1-1.4 s log
 * uploads, three 0.1-0.9 s pulls), and the clock stood still for up to ten
 * seconds (2026-11-10). What applies their results stays on the render task:
 * the commands this task pulls are handed over and run there (the backend
 * marks what it hands out `sent`, so a pull is never only a look), and a
 * scene set or settings that changed are downloaded here and only taken in
 * there. A nudge to pull the commands is this task's pull too
 * (serve_commands_nudge), but for the voice relay's. A frame that deep-sleeps
 * does all of it on the render task, and so does the first pass of a boot,
 * whose render waits for what the sleep held. */
#define LINK_POLL_US (10 * 1000000LL)
#define LINK_PERIOD_MS 1000
#define LINK_TASK_STACK 8192
#define LINK_NOTIFY_PUSH 1u
/* A nudge to pull the commands now (serve_commands_nudge), not at the next
 * poll. */
#define LINK_NOTIFY_PULL 2u
static volatile bool s_link_on = false; /* set by the render task, per pass */
/* The next COMMANDS_BIT is pulled on the render task whatever the link does
 * (fos_client_request_commands_pull_here). __atomic. */
static bool s_commands_here = false;
/* The link task's next commands pull reports the ETags of a deploy's set
 * just taken (fos_client_request_report_pull). __atomic. */
static bool s_report_owed = false;
static portMUX_TYPE s_link_mux = portMUX_INITIALIZER_UNLOCKED;
/* Under s_link_mux. */
static void *s_link_answer = NULL;
/* Settings the link task fetched (fos_settings_fetch), for the render task
 * to apply (fos_settings_apply). Under s_link_mux. */
static fos_settings_fetched_t *s_link_settings = NULL;
/* A scene payload the link task downloaded (fos_scenes_backend_fetch): the
 * render task only takes it into the runtime, and the scene store's task
 * writes it. */
static fos_scene_set_t *s_link_payload = NULL;
static char s_link_payload_etag[FOS_SCENES_ETAG_LEN];
/* An answer that came with a deploy's set (fos_commands_answer_fetched) is
 * in the mailbox or running: no scenes or settings poll until it has run.
 * The render task takes a set the poll fetched before the answer's, which is
 * the change from it; a poll between the two takes would name the first and
 * download the second again. Under s_link_mux. */
static bool s_link_sync_running = false;
static bool s_link_push_wanted = false;
static char s_link_scene_id[128];
static fos_display_state_t s_link_state;
static bool s_link_state_valid = false;
/* Held by the link task for each round of its round trips, which it starts
 * only while s_link_on: the render task, taking them back (a deep sleep
 * comes), waits for the round running, or commands it pulled would still be
 * in the mailbox when the chip sleeps, and the backend marked them sent. */
static SemaphoreHandle_t s_link_round = NULL;

/* One commands pull into an empty mailbox: true when an answer is waiting
 * for the render task. One answer at a time: the next pull waits until this
 * one has run. An answer asking for a sync (a deploy waiting) is handed over
 * with the set it asks for, downloaded here by fos_commands_fetch: the render
 * task draws and takes taps meanwhile. `reporting`: fos_commands_fetch's. */
static bool link_pull_commands(bool reporting)
{
    portENTER_CRITICAL(&s_link_mux);
    bool slot_free = s_link_answer == NULL;
    portEXIT_CRITICAL(&s_link_mux);
    if (!slot_free) return false;
    void *answer = fos_commands_fetch(reporting);
    if (answer == NULL) return false;
    bool fetched = fos_commands_answer_fetched(answer);
    portENTER_CRITICAL(&s_link_mux);
    s_link_answer = answer;
    if (fetched) s_link_sync_running = true;
    portEXIT_CRITICAL(&s_link_mux);
    return true;
}

/* `pull_owed`: a nudge asked for the commands. Pulled first, before the logs
 * and the picture push (seconds, at times), and cleared once pulled; while
 * the last answer has not run the next round tries again. */
static void link_round(int64_t *next_poll_us, bool *pull_owed)
{
    if (!s_link_on || fos_wifi_state() != FOS_WIFI_CONNECTED) return;
    if (*pull_owed || __atomic_load_n(&s_report_owed, __ATOMIC_SEQ_CST)) {
        portENTER_CRITICAL(&s_link_mux);
        bool slot_free = s_link_answer == NULL;
        portEXIT_CRITICAL(&s_link_mux);
        if (slot_free) {
            *pull_owed = false;
            bool reporting = __atomic_exchange_n(&s_report_owed, false, __ATOMIC_SEQ_CST);
            if (link_pull_commands(reporting) && s_events) xEventGroupSetBits(s_events, LINK_BIT);
        }
    }
    frameos_nim_flush_logs();
    char scene_id[sizeof(s_link_scene_id)];
    fos_display_state_t state;
    bool push = false;
    bool state_valid = false;
    portENTER_CRITICAL(&s_link_mux);
    if (s_link_push_wanted) {
        push = true;
        s_link_push_wanted = false;
        memcpy(scene_id, s_link_scene_id, sizeof(scene_id));
        state = s_link_state;
        state_valid = s_link_state_valid;
    }
    portEXIT_CRITICAL(&s_link_mux);
    if (push) push_image_state(scene_id, &state, state_valid);
    int64_t now = esp_timer_get_time();
    if (now < *next_poll_us) return;
    *next_poll_us = now + LINK_POLL_US;
    bool wake = false;
    portENTER_CRITICAL(&s_link_mux);
    bool payload_free = s_link_payload == NULL && !s_link_sync_running;
    bool settings_free = s_link_settings == NULL && !s_link_sync_running;
    portEXIT_CRITICAL(&s_link_mux);
    /* One payload at a time, like the commands: the next download waits until
     * the render task has taken this one. */
    if (payload_free) {
        char etag[FOS_SCENES_ETAG_LEN];
        fos_scene_set_t *set = fos_scenes_backend_fetch(false, etag, sizeof(etag), NULL);
        if (set != NULL) {
            portENTER_CRITICAL(&s_link_mux);
            s_link_payload = set;
            memcpy(s_link_payload_etag, etag, sizeof(s_link_payload_etag));
            portEXIT_CRITICAL(&s_link_mux);
            wake = true;
        }
    }
    /* Settings that changed are fetched here too (a conditional GET: a 304
     * while nothing did), and only applied on the render task. */
    if (settings_free) {
        fos_settings_fetched_t *settings = fos_settings_fetch(false);
        if (settings != NULL) {
            portENTER_CRITICAL(&s_link_mux);
            s_link_settings = settings;
            portEXIT_CRITICAL(&s_link_mux);
            wake = true;
        }
    }
    if (link_pull_commands(false)) wake = true;
    if (wake && s_events) xEventGroupSetBits(s_events, LINK_BIT);
}

static void backend_link_task(void *arg)
{
    (void)arg;
    int64_t next_poll_us = 0;
    bool pull_owed = false;
    for (;;) {
        uint32_t notified = 0;
        xTaskNotifyWait(0, UINT32_MAX, &notified, pdMS_TO_TICKS(LINK_PERIOD_MS));
        if (notified & LINK_NOTIFY_PULL) pull_owed = true;
        xSemaphoreTake(s_link_round, portMAX_DELAY);
        link_round(&next_poll_us, &pull_owed);
        xSemaphoreGive(s_link_round);
    }
}

/* The picture just shown, for the link task to push. */
static void link_publish_picture(const char *scene_id)
{
    portENTER_CRITICAL(&s_link_mux);
    strlcpy(s_link_scene_id, scene_id, sizeof(s_link_scene_id));
    s_link_state = s_display_state;
    s_link_state_valid = s_display_state_valid;
    s_link_push_wanted = true;
    portEXIT_CRITICAL(&s_link_mux);
    if (s_link_task) xTaskNotify(s_link_task, LINK_NOTIFY_PUSH, eSetBits);
}

static void *link_take_answer(void)
{
    portENTER_CRITICAL(&s_link_mux);
    void *answer = s_link_answer;
    s_link_answer = NULL;
    portEXIT_CRITICAL(&s_link_mux);
    return answer;
}

/* A pass's pulls: on this task, or, while the link task has the round trips,
 * what it found. An answer it pulled is run whatever the mode. */
bool fos_client_take_link_payload(void)
{
    char etag[FOS_SCENES_ETAG_LEN];
    portENTER_CRITICAL(&s_link_mux);
    fos_scene_set_t *set = s_link_payload;
    memcpy(etag, s_link_payload_etag, sizeof(etag));
    s_link_payload = NULL;
    portEXIT_CRITICAL(&s_link_mux);
    if (set == NULL) return false;
    fos_scenes_take_backend_payload(set, etag);
    return true;
}

static void pass_scenes_sync(void)
{
    if (!fos_client_take_link_payload() && !s_link_on) fos_scenes_sync(false);
}

bool fos_client_take_link_settings(void)
{
    portENTER_CRITICAL(&s_link_mux);
    fos_settings_fetched_t *settings = s_link_settings;
    s_link_settings = NULL;
    portEXIT_CRITICAL(&s_link_mux);
    if (settings == NULL) return false;
    fos_settings_apply(settings);
    return true;
}

static void pass_settings_sync(void)
{
    if (!fos_client_take_link_settings() && !s_link_on) fos_settings_sync(false);
}

bool fos_client_link_on(void)
{
    return s_link_on;
}

void fos_client_request_report_pull(void)
{
    __atomic_store_n(&s_report_owed, true, __ATOMIC_SEQ_CST);
    if (s_link_task) xTaskNotify(s_link_task, LINK_NOTIFY_PULL, eSetBits);
}

static bool pass_commands_sync(void)
{
    void *answer = link_take_answer();
    if (answer != NULL) {
        bool ran = fos_commands_run(answer);
        /* Its set is taken: the link task polls again. */
        portENTER_CRITICAL(&s_link_mux);
        s_link_sync_running = false;
        portEXIT_CRITICAL(&s_link_mux);
        return ran;
    }
    return s_link_on ? false : fos_commands_sync();
}

/* COMMANDS_BIT, on the render task: somebody asked for the commands now.
 * While the link task has the round trips it pulls them (its answer comes
 * back by LINK_BIT): pulled here, a backend that hung held renders and taps
 * for the connect timeout. Pulled here when the link is off, and when the
 * one asking needs the answer in this task's very next render (the voice
 * relay, which releases the panel right after). True when commands ran. */
static bool serve_commands_nudge(void)
{
    bool here = __atomic_exchange_n(&s_commands_here, false, __ATOMIC_SEQ_CST);
    if (fos_commands_nudge_to_link(s_link_on, here) && s_link_task != NULL) {
        xTaskNotify(s_link_task, LINK_NOTIFY_PULL, eSetBits);
        return false;
    }
    return fos_commands_sync();
}

void fos_client_request_commands_pull_here(void)
{
    __atomic_store_n(&s_commands_here, true, __ATOMIC_SEQ_CST);
    fos_client_request_commands_sync();
}

/* The round trips come back to this task (s_link_on just went off: a deep
 * sleep comes). The round the link task is in ends first, and the commands
 * it pulled run now, with a last pull of this task's own, as before a sleep
 * they always did. */
static void link_hand_back(const fos_config_t *config)
{
    if (s_link_round == NULL) return;
    if (xSemaphoreTake(s_link_round, pdMS_TO_TICKS(30000)) == pdTRUE) {
        xSemaphoreGive(s_link_round);
    } else {
        ESP_LOGW(TAG, "backend link: its round trip is still running after 30 s");
    }
    /* A report the link task owed is this task's now: the commands below
     * run with the link off, and report themselves before the sleep. */
    __atomic_store_n(&s_report_owed, false, __ATOMIC_SEQ_CST);
    /* A scene payload it downloaded is taken too: the sleep waits for the
     * store task to write it (fos_scenes_store_wait, before the sleep). */
    pass_scenes_sync();
    if (pass_commands_sync() && renders_locally(config)) {
        fos_scenes_apply_pending_selection();
    }
}

/* What the link task found, served from the idle wait: true when a scene
 * should render for it. A scene set or settings it downloaded are taken in
 * here, on this task, and while someone is at the frame (the input hold) that
 * waits for them to stop, and run_held_network serves it then: a parse and an
 * apply cost a tap too (a 2.8 s settings pull behind a console event on the
 * E1003, 2026-11-10, back when the fetch was this task's). The commands the
 * link task pulled are here already, and run now: the backend marked them
 * sent. */
static bool serve_link(const fos_config_t *config)
{
    bool nim = renders_locally(config);
    if (!input_hold_on()) {
        pass_scenes_sync();
        pass_settings_sync();
    }
    if (pass_commands_sync() && nim) fos_scenes_apply_pending_selection();
    return nim && fos_scenes_work_pending();
}

/* ------------------------------------------------------------- the loop */

/* What the status screen says (the system app system/apps/statusScreen,
 * its facts kept by embedded_scene.nim), pushed into the Nim runtime before
 * a pass that has no scene to draw: name, panel, network, who manages the
 * frame, version. */
static void push_status_info(void)
{
    fos_config_t *config = fos_config();
    const esp_app_desc_t *app = esp_app_get_description();
    fos_status_info_t info = {
        .name = config->hostname,
        .panel = config->panel,
        /* The hotspot's facts are not here: while it is up the portal's own
         * screen shows (show_portal_screen). */
        .ip = fos_wifi_state() == FOS_WIFI_PORTAL ? "" : fos_wifi_ip(),
        .cloud_url = config->cloud_url,
        .cloud_state = fos_cloud_state_name(),
        .backend_url = config->backend_url,
        .version = app ? app->version : "",
        .cloud_connected = fos_cloud_ws_connected(),
        /* main.c's touch_setup: no portal, the settings panel instead
         * (fos_wake_wifi_plan), on every wake. */
        .setup_on_screen = fos_touch_present(),
    };
    frameos_nim_set_status_info(&info);
}

/* A local render failed. With no scene to show, what failed is the status
 * screen's app (embedded_scene.nim renderStatusInto: its bytecode refused,
 * no room for the system runtime, an out-of-memory abort), so the frame's
 * name, its address and who manages it go on the panel as lines of text
 * (fos_status_screen.c). Once for the same lines. */
static void show_plain_status(void)
{
    char scene[4];
    frameos_nim_current_scene_id(scene, sizeof(scene));
    if (scene[0]) return;
    const fos_config_t *config = fos_config();
    const char *lines[3] = {
        config->hostname,
        fos_wifi_state() == FOS_WIFI_PORTAL ? "" : fos_wifi_ip(),
        config->cloud_url[0] ? "FrameOS Cloud" : config->backend_url,
    };
    uint32_t sum = 2166136261u;
    for (int i = 0; i < 3; i++) {
        for (const char *c = lines[i]; *c; c++) sum = (sum ^ (uint8_t)*c) * 16777619u;
        sum = (sum ^ 0xff) * 16777619u;
    }
    if (sum == __atomic_load_n(&s_plain_status, __ATOMIC_RELAXED)) return;
    /* Drawing it notes the panel drawn, which forgets the sum: kept after. */
    if (fos_status_screen_show_status(lines[0], lines[1], lines[2]) == ESP_OK) {
        __atomic_store_n(&s_plain_status, sum, __ATOMIC_RELAXED);
    }
}

/* ------------------------------------------------- the local network access code */

/* The generation of the local network access code (fos_lan_access.h) the render task
 * last answered: drew, or saw end. Render task only. */
static uint32_t s_lan_seen_gen = 0;

/* A code appeared, was replaced or ended since the last render looked: one
 * render, so the panel shows it or loses it. One per change — a render that
 * then fails or is skipped (battery, OTA) does not make this fire again. */
static bool lan_access_panel_changed(void)
{
    if (!fos_display_present()) return false;
    uint32_t generation = fos_lan_access_panel_code(fos_lan_access_now(), FOS_LAN_ACCESS_SCOPE_LAN, NULL);
    if (generation == s_lan_seen_gen) return false;
    s_lan_seen_gen = generation;
    return true;
}

typedef struct {
    bool drawn;
    fos_panel_surface_t surface;
    fos_panel_code_box_t box;
    uint8_t *saved; /* the render under the box; NULL = paint it white */
} lan_overlay_t;

/* The code this render draws, if one is pending: asked once a render, here.
 * Whether the preview needs a copy from before the overlay and whether the
 * overlay goes on are one answer: asked twice, a challenge that began between
 * the two was drawn into a panel buffer with no copy taken, and that buffer
 * was then lent to the preview with the code in it. */
static bool lan_overlay_due(char code[FOS_LAN_ACCESS_CODE_LEN + 1])
{
    uint32_t generation = fos_lan_access_panel_code(fos_lan_access_now(), FOS_LAN_ACCESS_SCOPE_LAN, code);
    s_lan_seen_gen = generation;
    return generation != 0;
}

/* Draw the pending code over a finished render, for the panel only
 * (docs/lan-access.md). Between this and lan_overlay_end() the buffer holds
 * the code, and nothing that reads it as an image may run: the snapshot
 * behind /image, image_get and the backend push is stored after the end. */
static void lan_overlay_begin(lan_overlay_t *ov, const char *code, uint8_t *buf, int width, int height,
                              fos_pixel_format_t format)
{
    memset(ov, 0, sizeof(*ov));
    if (s_last_frame == buf) {
        /* The lend hook could not drop the preview snapshot (a stream stalled
         * past 30 s) so this buffer is still served as the frame's image. */
        ESP_LOGW(TAG, "Local network access code skipped: buffer still lent");
    } else {
        ov->surface = (fos_panel_surface_t){
            .buf = buf, .width = width, .height = height, .format = format,
            .rotate = fos_rotation(),
        };
        if (fos_panel_code_box(&ov->surface, "Local network access code", FOS_LAN_ACCESS_CODE_LEN,
                               &ov->box)) {
            size_t bytes = fos_panel_box_copy(&ov->surface, &ov->box, NULL, false);
            ov->saved = bytes ? fos_big_malloc(bytes) : NULL;
            if (ov->saved) fos_panel_box_copy(&ov->surface, &ov->box, ov->saved, false);
            fos_panel_draw_code(&ov->surface, &ov->box, "Local network access code", code);
            ov->drawn = true;
            frameos_nim_log_hook("{\"event\":\"lan_access:shown\",\"source\":\"esp32\"}");
        }
    }
}

static void lan_overlay_end(lan_overlay_t *ov)
{
    if (!ov->drawn) return;
    /* The display's task may refresh from this buffer as it is (a picture
     * packed in the canvas, fos_display_lend): it takes the overlay first. */
    fos_display_wait_for(ov->surface.buf);
    if (ov->saved) {
        fos_panel_box_copy(&ov->surface, &ov->box, ov->saved, true);
    } else {
        /* No memory for a copy: a white box, still never the code. */
        fos_panel_fill_rect(&ov->surface, ov->box.x, ov->box.y, ov->box.w, ov->box.h, false);
    }
    free(ov->saved);
    ov->saved = NULL;
    ov->drawn = false;
}

/* ------------------------------------------------------------- the notice */

/* The voice chat's answer (fos_voice.c), for the panel (docs/voice-chat.md).
 * Written by any task under s_notice_lock, read by the render task. */
#define NOTICE_TEXT_LEN 640
static portMUX_TYPE s_notice_lock = portMUX_INITIALIZER_UNLOCKED;
static char s_notice_text[NOTICE_TEXT_LEN];
static volatile bool s_notice_pending = false;
/* The hold (fos_client_hold_render): no render starts while it is on. The
 * chat's tools arrive one by one — a scene switch, then the state for the
 * new scene — and the first used to start a 45 s render on the E1002 that
 * the second then waited out, so the answer went on the panel in two
 * refreshes, the first with the old text. Deadline 0 = no hold. */
static int64_t s_render_hold_until_us = 0;
/* A render asked for during the hold, for the release. Render task only. */
static bool s_render_owed = false;
/* A notice is on the panel since this moment (0 = none): it comes off after
 * NOTICE_SHOWN_MS, or with the next render if that is sooner — the next
 * render used to be the scene's own interval, an hour for a photo scene,
 * and the answer sat there all that time. Render task only. */
#define NOTICE_SHOWN_MS 30000
static int64_t s_notice_shown_us = 0;
/* Where the notice is on the glass (panel pixels) while it is there, and
 * whether a tap on it or a key asked it off: the touch task tests a press
 * against the box (fos_client_notice_takes), the render task takes the
 * notice off (notice_dismissal_due). Written under s_notice_lock;
 * s_notice_on_glass by the render task alone. */
static fos_panel_code_box_t s_notice_box;
static bool s_notice_on_glass = false;
static volatile bool s_notice_dismissed = false;

void fos_client_show_notice(const char *text)
{
    if (!text || !text[0]) return;
    portENTER_CRITICAL(&s_notice_lock);
    strlcpy(s_notice_text, text, sizeof(s_notice_text));
    s_notice_pending = true;
    portEXIT_CRITICAL(&s_notice_lock);
    fos_client_keep_awake_ms(60000);
}

void fos_client_hold_render(uint32_t ms)
{
    int64_t until_us = esp_timer_get_time() + (int64_t)ms * 1000;
    portENTER_CRITICAL(&s_notice_lock);
    s_render_hold_until_us = until_us;
    portEXIT_CRITICAL(&s_notice_lock);
}

void fos_client_release_render(void)
{
    portENTER_CRITICAL(&s_notice_lock);
    s_render_hold_until_us = 0;
    portEXIT_CRITICAL(&s_notice_lock);
    if (s_events) xEventGroupSetBits(s_events, RELEASE_BIT);
}

static bool render_held(void)
{
    int64_t until_us;
    portENTER_CRITICAL(&s_notice_lock);
    until_us = s_render_hold_until_us;
    portEXIT_CRITICAL(&s_notice_lock);
    return until_us != 0 && esp_timer_get_time() < until_us;
}

void fos_client_loading_begin(uint32_t since_tick)
{
    fos_display_loading_begin(since_tick, fos_rotation());
    if (fos_loading_taps_wanted(fos_display_is_lcd(), fos_config()->touch_beep, render_held(), s_last_input_us,
                                esp_timer_get_time())) {
        fos_buzzer_loading_begin();
    }
}

void fos_client_loading_end(void)
{
    fos_display_loading_end();
    fos_buzzer_loading_end();
}

typedef struct {
    bool drawn;
    fos_panel_surface_t surface;
    fos_panel_code_box_t box;
    uint8_t *saved;
} notice_overlay_t;

/* Draw the pending notice over a finished render, for the panel only, like
 * the code box: restored before anything reads the buffer as an image. */
static void notice_overlay_begin(notice_overlay_t *ov, uint8_t *buf, int width, int height,
                                 fos_pixel_format_t format)
{
    memset(ov, 0, sizeof(*ov));
    if (!s_notice_pending) return;
    char text[NOTICE_TEXT_LEN];
    portENTER_CRITICAL(&s_notice_lock);
    strlcpy(text, s_notice_text, sizeof(text));
    s_notice_pending = false;
    portEXIT_CRITICAL(&s_notice_lock);
    if (s_last_frame == buf) return; /* see lan_overlay_begin */
    ov->surface = (fos_panel_surface_t){
        .buf = buf, .width = width, .height = height, .format = format,
        .rotate = fos_rotation(),
    };
    /* Glyphs 3 px per font pixel on a big panel (an 800 px line takes ~44
     * characters), smaller where the text would not fit in six lines. */
    if (!fos_panel_notice_box(&ov->surface, text, width >= 600 ? 3 : 2, 6, &ov->box)) return;
    size_t bytes = fos_panel_box_copy(&ov->surface, &ov->box, NULL, false);
    ov->saved = bytes ? fos_big_malloc(bytes) : NULL;
    if (ov->saved) fos_panel_box_copy(&ov->surface, &ov->box, ov->saved, false);
    fos_panel_draw_notice(&ov->surface, &ov->box, text);
    ov->drawn = true;
    s_notice_shown_us = esp_timer_get_time();
    portENTER_CRITICAL(&s_notice_lock);
    s_notice_box = ov->box;
    s_notice_on_glass = true;
    s_notice_dismissed = false;
    portEXIT_CRITICAL(&s_notice_lock);
    /* The bench's proof that the panel got it: the snapshot never does. */
    frameos_nim_log_hook("{\"event\":\"voice:shown\",\"source\":\"esp32\"}");
}

static void notice_overlay_end(notice_overlay_t *ov)
{
    if (!ov->drawn) return;
    /* The display's task may refresh from this buffer as it is (a picture
     * packed in the canvas, fos_display_lend): it takes the overlay first. */
    fos_display_wait_for(ov->surface.buf);
    if (ov->saved) {
        fos_panel_box_copy(&ov->surface, &ov->box, ov->saved, true);
    } else {
        fos_panel_fill_rect(&ov->surface, ov->box.x, ov->box.y, ov->box.w, ov->box.h, false);
    }
    free(ov->saved);
    ov->saved = NULL;
    ov->drawn = false;
}

/* The recording mark (docs/audio.md "Privacy"): while the microphone hears
 * (a scene's recording, the voice chat), over every render for the panel
 * only, like the notice: restored before anything reads the buffer as an
 * image. When it opens and shuts, fos_client_hearing_changed puts the mark
 * on and takes it off the glass where that is cheap (serve_record_mark). */
static bool s_mark_on_glass = false; /* render task's */

static void record_mark_begin(notice_overlay_t *ov, uint8_t *buf, int width, int height,
                              fos_pixel_format_t format)
{
    memset(ov, 0, sizeof(*ov));
    if (s_last_frame == buf) return; /* see lan_overlay_begin */
    ov->surface = (fos_panel_surface_t){
        .buf = buf, .width = width, .height = height, .format = format,
        .rotate = fos_rotation(), .round = fos_display_round(),
    };
    if (!fos_panel_record_mark_box(&ov->surface, &ov->box)) return;
    size_t bytes = fos_panel_box_copy(&ov->surface, &ov->box, NULL, false);
    ov->saved = bytes ? fos_big_malloc(bytes) : NULL;
    if (ov->saved) fos_panel_box_copy(&ov->surface, &ov->box, ov->saved, false);
    fos_panel_draw_record_mark(&ov->surface, NULL);
    ov->drawn = true;
}

/* The mark into a copy of the last image that goes on the glass (a repaint,
 * a band) while the microphone hears: whether it went in. */
static bool record_mark_into(uint8_t *buf, int width, int height, fos_pixel_format_t format)
{
    if (!buf || !fos_mic_active()) return false;
    fos_panel_surface_t surface = {
        .buf = buf, .width = width, .height = height, .format = format, .rotate = fos_rotation(),
        .round = fos_display_round(),
    };
    return fos_panel_draw_record_mark(&surface, NULL);
}

/* The notice is off the glass: a picture without it went up. Render task. */
static void notice_left_glass(void)
{
    s_notice_shown_us = 0;
    if (!s_notice_on_glass) return;
    portENTER_CRITICAL(&s_notice_lock);
    s_notice_on_glass = false;
    s_notice_dismissed = false;
    portEXIT_CRITICAL(&s_notice_lock);
}

bool fos_client_notice_takes(int wire_x, int wire_y)
{
    if (!fos_display_present()) return false;
    int x, y;
    wire_to_panel(wire_x, wire_y, &x, &y);
    portENTER_CRITICAL(&s_notice_lock);
    bool taken = s_notice_on_glass && fos_panel_box_hit(&s_notice_box, x, y);
    if (taken) s_notice_dismissed = true;
    portEXIT_CRITICAL(&s_notice_lock);
    return taken;
}

void fos_client_notice_dismiss(void)
{
    portENTER_CRITICAL(&s_notice_lock);
    if (s_notice_on_glass) s_notice_dismissed = true;
    portEXIT_CRITICAL(&s_notice_lock);
}

/* A tap on the notice or a key asked it off, and that press is over: the
 * finger lifted, the key's `press` delivered (so a render it asked for takes
 * the notice off, not a repaint before it). Not while a voice session holds
 * the panel or a new notice waits: that one replaces it. Taken once: what
 * does not get it off (a failed refresh) leaves it to the next render or its
 * time. Render task. */
static bool notice_dismissal_due(void)
{
    if (!s_notice_dismissed || !s_notice_on_glass || s_notice_pending || render_held() ||
        fos_buttons_busy() || input_queued() || fos_touch_finger_down()) {
        return false;
    }
    portENTER_CRITICAL(&s_notice_lock);
    s_notice_dismissed = false;
    portEXIT_CRITICAL(&s_notice_lock);
    return true;
}

/* The panel shows something no stored hash describes (the render plus a
 * code): the next render must refresh even when the scene did not change,
 * here and after a reboot. */
static void erase_display_state(void)
{
    s_display_state_owed = false;
    if (!display_state_persists() || !s_display_state_in_flash) return;
    nvs_handle_t nvs;
    if (nvs_open("frameos", NVS_READWRITE, &nvs) != ESP_OK) return;
    esp_err_t err = nvs_erase_key(nvs, "display_state");
    if (err == ESP_OK) err = nvs_commit(nvs);
    nvs_close(nvs);
    if (err == ESP_OK || err == ESP_ERR_NVS_NOT_FOUND) s_display_state_in_flash = false;
}

/* The hash is saved when a picture is handed over, not once it shows: of one
 * the restart dropped it would have the boot's first render, the same picture,
 * skip its refresh as unchanged and leave the older one on the glass. */
void fos_client_before_restart(void)
{
    if (fos_display_before_restart()) erase_display_state();
}

static void forget_display_state(void)
{
    s_display_state_loaded = true;
    s_display_state_valid = false;
    erase_display_state();
}

/* A picture went up while somebody taps (s_display_state_owed): its hash is
 * written later. The first one of a session takes the old hash off flash. */
static void owe_display_state(void)
{
    if (!s_display_state_owed) {
        erase_display_state();
        s_display_state_owed = true;
    }
    s_display_state_owed_render = s_render_count + 1; /* this render's, once counted */
}

/* What the taps owed: the hash of the picture on the glass, worked out now
 * if it was not (the snapshot is that picture while no render came since),
 * and written. Nobody is tapping: the 40 ms and the flash write are free. */
static void pay_display_state(void)
{
    if (!s_display_state_owed) return;
    s_display_state_owed = false;
    if (!s_display_state_valid) {
        fos_display_state_t state;
        if (s_last_frame_render_count != s_display_state_owed_render || !snapshot_display_state(&state)) return;
        s_display_state = state;
        s_display_state_valid = true;
    }
    save_display_state(&s_display_state);
}

/* ---------------------------------------------------------- the wake mark */

/* A tap or a key woke a frame asleep under its moon (draw_sleep_mark): the
 * boot to the first picture is seconds (9 on the reTerminal Sticky), and a
 * person at a frame that answers nothing taps again and again. So the moon
 * turns into a loading ring at once, and the quiet loading chirp plays
 * (every 1.3 s) until the first render puts the scene up.
 *
 * Once, not a spinner: the glass outside the tile is unknown after a deep
 * sleep, so both buffers say white there, and the SSD1677 drives the whole
 * panel on every partial update whatever its RAM window says
 * (EPD_3in97.c): each frame nudged the picture's black pixels towards white,
 * and a spinner left the Sticky's picture grey by its end (2026-11-23). */
static volatile bool s_wake_mark_stop = false;
static SemaphoreHandle_t s_wake_mark_done = NULL;

static void wake_mark_task(void *arg)
{
    (void)arg;
    size_t len = fos_display_buffer_size();
    uint8_t *buf = heap_caps_malloc(len, MALLOC_CAP_SPIRAM | MALLOC_CAP_8BIT);
    uint8_t *prev = heap_caps_malloc(len, MALLOC_CAP_SPIRAM | MALLOC_CAP_8BIT);
    if (buf && prev) {
        uint8_t white = fos_panel_white_fill(fos_display_format());
        memset(buf, white, len);
        memset(prev, white, len);
        fos_panel_surface_t on_glass = {
            .buf = prev, .width = fos_display_width(), .height = fos_display_height(),
            .format = fos_display_format(), .rotate = fos_rotation(),
        };
        fos_panel_surface_t next = on_glass;
        next.buf = buf;
        if (fos_panel_draw_sleep_mark(&on_glass, NULL) && !s_wake_mark_stop &&
            fos_panel_draw_wake_mark(&next, 0, NULL)) {
            fos_display_quick_update(buf, prev, len);
        }
    }
    free(buf);
    free(prev);
    xSemaphoreGive(s_wake_mark_done);
    vTaskDelete(NULL);
}

void fos_client_wake_mark_begin(void)
{
    if (!fos_display_present() || fos_display_is_lcd() || !fos_display_supports_partial() ||
        esp_reset_reason() != ESP_RST_DEEPSLEEP) {
        return;
    }
    esp_sleep_wakeup_cause_t cause = esp_sleep_get_wakeup_cause();
    if (cause != ESP_SLEEP_WAKEUP_EXT0 && cause != ESP_SLEEP_WAKEUP_EXT1 && cause != ESP_SLEEP_WAKEUP_GPIO) return;
    if (fos_config()->touch_beep) fos_buzzer_loading_begin(); /* ends with the first render */
    /* No moon to turn into a ring (`sleep_mark` off): the chirp alone. */
    if (!s_sleep_mark_on_glass) return;
    s_wake_mark_done = xSemaphoreCreateBinary();
    if (!s_wake_mark_done) return;
    s_wake_mark_stop = false;
    if (xTaskCreate(wake_mark_task, "fos_wake_mark", 4096, NULL, 4, NULL) != pdPASS) {
        vSemaphoreDelete(s_wake_mark_done);
        s_wake_mark_done = NULL;
    }
}

/* Before anything else puts pixels on the panel: the ring is on the glass
 * and its task is gone. */
static void wake_mark_stop(void)
{
    if (!s_wake_mark_done) return;
    s_wake_mark_stop = true;
    xSemaphoreTake(s_wake_mark_done, pdMS_TO_TICKS(5000));
    vSemaphoreDelete(s_wake_mark_done);
    s_wake_mark_done = NULL;
}

/* The last image again, on a copy of the stored snapshot — no scene render,
 * so a photo scene keeps its photo and the panel refreshes once. With the
 * pending notice over it (an answer that changed nothing), or plain (the
 * notice's time is up: the snapshot never carried it). Render task. False
 * when there is no stored image (kept as a hash only when PSRAM was short)
 * or no copy fits: the caller renders instead. */
static bool repaint_snapshot(bool with_notice)
{
    wake_mark_stop();
    if ((with_notice && !s_notice_pending) || !fos_display_present() || !s_snapshot_lock) return false;
    xSemaphoreTake(s_snapshot_lock, portMAX_DELAY);
    size_t len = s_last_frame ? s_last_frame_len : 0;
    int width = s_last_frame_width, height = s_last_frame_height;
    fos_pixel_format_t format = s_last_frame_format;
    uint8_t *copy = len ? fos_big_malloc(len) : NULL;
    if (copy) memcpy(copy, s_last_frame, len);
    xSemaphoreGive(s_snapshot_lock);
    if (!copy) return false;
    bool mark = false; /* over everything, the notice too */
    notice_overlay_t notice = {0};
    if (with_notice) {
        notice_overlay_begin(&notice, copy, width, height, format);
        if (!notice.drawn) {
            free(copy);
            return false;
        }
        ESP_LOGI(TAG, "repainting the last image with the notice");
        mark = record_mark_into(copy, width, height, format);
        fos_display_blit(copy, len);
        s_last_refresh_skipped = false;
        s_sleep_mark_on_glass = false;
        s_mark_on_glass = mark;
        forget_display_state();
        notice_overlay_end(&notice);
    } else {
        ESP_LOGI(TAG, "repainting the last image without the notice");
        /* Only the notice's rows differ from the glass: a panel with a
         * partial waveform updates those, as after a tap. */
        mark = record_mark_into(copy, width, height, format);
        fos_display_set_moving(false);
        esp_err_t err = fos_display_update(copy, len, true, fos_input_hold_engaged(&s_input_hold), NULL);
        s_last_refresh_skipped = false;
        if (err == ESP_OK) {
            s_sleep_mark_on_glass = false;
            s_mark_on_glass = mark;
        }
        /* The panel shows exactly the snapshot again: its hash is good for
         * the "unchanged, skip the refresh" check once more. */
        fos_display_state_t state;
        if (err == ESP_OK && display_state_for_buffer(copy, len, width, height, format, &state)) {
            s_display_state = state;
            s_display_state_valid = true;
            save_display_state(&state);
        }
        notice_left_glass();
    }
    free(copy);
    return true;
}

/* ------------------------------------------------------ the restart notice */

/* fos_restart.h. The render task starts drawing it within TAKE of the ask or
 * not at all, and the caller waits WAIT at the most: a partial update and the
 * panel's sleep after it are well under a second. */
#define RESTART_NOTICE_TEXT_LEN 24
#define RESTART_NOTICE_TAKE_US 1000000
#define RESTART_NOTICE_WAIT_MS 2000
static char s_restart_notice_text[RESTART_NOTICE_TEXT_LEN];
static volatile int64_t s_restart_notice_asked_us = 0; /* 0: none asked */
static SemaphoreHandle_t s_restart_notice_done = NULL;

static bool restart_notice_drawable(void)
{
    return fos_display_present() && (fos_display_is_lcd() || fos_display_supports_partial());
}

/* The last image with `text` over it in the notice's box (`lines` at most),
 * in the fast waveform (fos_display_quick_update): the restart notice's band
 * and the voice chat's progress. `glass` (may be NULL) holds what the glass
 * shows, for a driver that lost track of it after a quick update: made from
 * the last image when it is NULL (not on an LCD, nor on a controller that
 * keeps its own picture) and given the new picture. ESP_ERR_NOT_FOUND
 * without a stored image to draw over (or no box for the text),
 * ESP_ERR_NO_MEM without a copy, else what the update says. Render task. */
static esp_err_t band_over_last_image(const char *text, int lines, uint8_t **glass)
{
    wake_mark_stop();
    /* Timed: a restart never waits on a reader of the snapshot (/image). */
    if (!s_snapshot_lock || xSemaphoreTake(s_snapshot_lock, pdMS_TO_TICKS(200)) != pdTRUE) return ESP_ERR_NOT_FOUND;
    size_t len = s_last_frame ? s_last_frame_len : 0;
    fos_panel_surface_t surface = {
        .buf = len ? fos_big_malloc(len) : NULL, .width = s_last_frame_width, .height = s_last_frame_height,
        .format = s_last_frame_format, .rotate = fos_rotation(),
    };
    if (surface.buf) memcpy(surface.buf, s_last_frame, len);
    if (glass && !*glass && len && !fos_display_is_lcd() && !fos_display_glass_supported()) {
        *glass = fos_big_malloc(len);
        if (*glass) memcpy(*glass, s_last_frame, len);
    }
    xSemaphoreGive(s_snapshot_lock);
    esp_err_t err = len && !surface.buf ? ESP_ERR_NO_MEM : ESP_ERR_NOT_FOUND;
    fos_panel_code_box_t box;
    if (surface.buf && fos_panel_notice_box(&surface, text, surface.width >= 600 ? 3 : 2, lines, &box)) {
        fos_panel_draw_notice(&surface, &box, text);
        bool mark = record_mark_into(surface.buf, surface.width, surface.height, surface.format);
        err = fos_display_quick_update(surface.buf, NULL, len);
        if (err == ESP_ERR_NOT_SUPPORTED && glass && *glass) err = fos_display_quick_update(surface.buf, *glass, len);
        if (err == ESP_OK) {
            /* The glass shows what no stored hash describes: the next render
             * draws, even an unchanged scene. */
            forget_display_state();
            s_mark_on_glass = mark;
            if (glass && *glass) memcpy(*glass, surface.buf, len);
        }
    }
    free(surface.buf);
    return err;
}

/* The last image with `text` in a band across it, in the fast waveform.
 * Render task. Nothing when there is no stored image to draw it over. */
static void draw_restart_notice(const char *text)
{
    if (!restart_notice_drawable()) {
        wake_mark_stop();
        return;
    }
    esp_err_t err = band_over_last_image(text, 1, NULL);
    /* The image has no esp_err_to_name table: the reasons by name. */
    const char *status = err == ESP_OK ? "ok" : err == ESP_ERR_NOT_FOUND ? "no-snapshot"
                         : err == ESP_ERR_NO_MEM ? "no-memory" : err == ESP_ERR_NOT_SUPPORTED ? "no-fast-waveform"
                         : err == ESP_ERR_INVALID_SIZE ? "size" : err == ESP_ERR_INVALID_STATE ? "no-panel" : "error";
    /* On the console at once (a restart follows), and for the bench. */
    ESP_LOGW(TAG, "restart notice: %s", status);
    char line[96];
    snprintf(line, sizeof(line), "{\"event\":\"restart:notice\",\"source\":\"esp32\",\"status\":\"%s\"}", status);
    frameos_nim_log_hook(line);
}

/* ------------------------------------------------------ the voice progress */

/* What the voice chat's plane says it is doing while the frame waits for the
 * answer (fos_client_voice_progress, docs/voice-chat.md "Progress on the
 * panel"): a band over the last image, as the restart notice's, in the
 * notice's box. Only while the session holds the panel: the answer's render
 * or repaint takes it away. The text is written under s_notice_lock, the rest
 * is the render task's. */
#define PROGRESS_TEXT_LEN 320
static char s_progress_text[PROGRESS_TEXT_LEN];
static volatile bool s_progress_pending = false;
static uint8_t *s_progress_glass = NULL; /* what the glass shows: band_over_last_image */
static int64_t s_progress_hold_us = 0;   /* the session (its hold) the glass belongs to */

void fos_client_voice_progress(const char *text)
{
    if (!text || !text[0] || !s_events || !restart_notice_drawable()) return;
    portENTER_CRITICAL(&s_notice_lock);
    strlcpy(s_progress_text, text, sizeof(s_progress_text));
    s_progress_pending = true;
    portEXIT_CRITICAL(&s_notice_lock);
    xEventGroupSetBits(s_events, RESTART_NOTICE_BIT);
}

static void voice_progress_end(void)
{
    free(s_progress_glass);
    s_progress_glass = NULL;
    s_progress_pending = false;
}

static void draw_voice_progress(void)
{
    if (!s_progress_pending) return;
    char text[PROGRESS_TEXT_LEN];
    int64_t hold_us;
    portENTER_CRITICAL(&s_notice_lock);
    strlcpy(text, s_progress_text, sizeof(text));
    s_progress_pending = false;
    hold_us = s_render_hold_until_us;
    portEXIT_CRITICAL(&s_notice_lock);
    if (!render_held()) return;
    /* A session's first band goes over the last image. */
    if (hold_us != s_progress_hold_us) {
        voice_progress_end();
        s_progress_hold_us = hold_us;
    }
    /* The last picture may still be going up on the display's task. */
    int64_t until_us = esp_timer_get_time() + 5000000LL;
    while (fos_display_refreshing() && esp_timer_get_time() < until_us) vTaskDelay(pdMS_TO_TICKS(50));
    if (band_over_last_image(text, 6, &s_progress_glass) == ESP_OK) s_sleep_mark_on_glass = false;
}

/* The deep sleep mark (fos_panel_draw_sleep_mark) over the last image, in
 * the fast waveform, as the frame goes to sleep: someone at the frame sees it
 * is asleep (a tap or a key wakes it), not frozen. Once a picture: a check-in
 * wake that drew nothing finds it on the glass still. E-paper with a fast
 * waveform only: an LCD goes dark asleep, and a classic panel's full refresh
 * (20 s on a Spectra) is too dear for a mark. Never with `sleep_mark` off.
 * Render task. */
static void draw_sleep_mark(void)
{
    wake_mark_stop();
    if (!fos_config()->sleep_mark || s_sleep_mark_on_glass || !fos_display_present() ||
        fos_display_is_lcd() || !fos_display_supports_partial() || !s_snapshot_lock) {
        return;
    }
    const char *status = "no-snapshot";
    /* The picture this pass drew may still be going up on the display's
     * task (a full refresh): the mark goes over it, not into it. */
    int64_t refresh_until = esp_timer_get_time() + 10000000LL;
    while (fos_display_refreshing() && esp_timer_get_time() < refresh_until) vTaskDelay(pdMS_TO_TICKS(100));
    if (xSemaphoreTake(s_snapshot_lock, pdMS_TO_TICKS(200)) != pdTRUE) return;
    size_t len = s_last_frame ? s_last_frame_len : 0;
    fos_panel_surface_t surface = {
        .buf = NULL, .width = s_last_frame_width, .height = s_last_frame_height,
        .format = s_last_frame_format, .rotate = fos_rotation(),
    };
    uint8_t *copy = len ? fos_big_malloc(len) : NULL;
    uint8_t *glass = len ? fos_big_malloc(len) : NULL;
    if (copy) memcpy(copy, s_last_frame, len);
    if (glass) memcpy(glass, s_last_frame, len);
    xSemaphoreGive(s_snapshot_lock);
    if (len && !copy) status = "no-memory";
    surface.buf = copy;
    if (copy && fos_panel_draw_sleep_mark(&surface, NULL)) {
        /* The copy only: /image, the snapshot and a push stay the picture. */
        esp_err_t err = fos_display_quick_update(copy, NULL, len);
        /* The driver knows the glass only after a full refresh; after
         * partial updates it does not, and the last picture is what the
         * glass shows (a controller that keeps its own copy, the E1003's,
         * takes the first call). */
        if (err == ESP_ERR_NOT_SUPPORTED && glass) err = fos_display_quick_update(copy, glass, len);
        if (err == ESP_OK) s_sleep_mark_on_glass = true;
        status = err == ESP_OK ? "ok" : err == ESP_ERR_NOT_SUPPORTED ? "no-fast-waveform" : "error";
    }
    free(glass);
    free(copy);
    char line[96];
    snprintf(line, sizeof(line), "{\"event\":\"sleep:mark\",\"source\":\"esp32\",\"status\":\"%s\"}", status);
    frameos_nim_log_hook(line);
}

/* The last image again with the recording mark over it (`show`) or without
 * it, in the fast waveform: the microphone opened or shut between renders
 * (fos_record_mark_step). Render task. ESP_ERR_NOT_FOUND without a stored
 * image, or where a render must draw it (a local network access code is due,
 * a notice shows: the snapshot has neither). */
static esp_err_t mark_over_last_image(bool show)
{
    wake_mark_stop();
    char code[FOS_LAN_ACCESS_CODE_LEN + 1];
    bool lan_due = lan_overlay_due(code);
    volatile char *wipe = code;
    for (size_t i = 0; i < sizeof(code); i++) wipe[i] = 0;
    if (lan_due || s_notice_on_glass || !s_snapshot_lock ||
        xSemaphoreTake(s_snapshot_lock, pdMS_TO_TICKS(200)) != pdTRUE) {
        return ESP_ERR_NOT_FOUND;
    }
    size_t len = s_last_frame ? s_last_frame_len : 0;
    fos_panel_surface_t next = {
        .buf = len ? fos_big_malloc(len) : NULL, .width = s_last_frame_width, .height = s_last_frame_height,
        .format = s_last_frame_format, .rotate = fos_rotation(), .round = fos_display_round(),
    };
    /* What the glass shows, for a driver that lost track of it after a quick
     * update (band_over_last_image): the last image, with the mark when it
     * is to come off. */
    fos_panel_surface_t glass = next;
    glass.buf = NULL;
    if (next.buf) memcpy(next.buf, s_last_frame, len);
    if (next.buf && !fos_display_is_lcd() && !fos_display_glass_supported()) {
        glass.buf = fos_big_malloc(len);
        if (glass.buf) memcpy(glass.buf, s_last_frame, len);
    }
    xSemaphoreGive(s_snapshot_lock);
    esp_err_t err = len && !next.buf ? ESP_ERR_NO_MEM : ESP_ERR_NOT_FOUND;
    if (next.buf && (show ? fos_panel_draw_record_mark(&next, NULL) : true)) {
        if (!show && glass.buf) fos_panel_draw_record_mark(&glass, NULL);
        /* The last picture may still be going up on the display's task. */
        int64_t until_us = esp_timer_get_time() + 5000000LL;
        while (fos_display_refreshing() && esp_timer_get_time() < until_us) vTaskDelay(pdMS_TO_TICKS(50));
        err = fos_display_quick_update(next.buf, NULL, len);
        if (err == ESP_ERR_NOT_SUPPORTED && glass.buf) err = fos_display_quick_update(next.buf, glass.buf, len);
        if (err == ESP_OK) {
            /* The glass shows what no stored hash describes. */
            forget_display_state();
            s_mark_on_glass = show;
            s_sleep_mark_on_glass = false;
        }
    }
    free(glass.buf);
    free(next.buf);
    return err;
}

static volatile bool s_mark_asked = false;

void fos_client_hearing_changed(void)
{
    if (!s_events) return;
    s_mark_asked = true;
    xEventGroupSetBits(s_events, RESTART_NOTICE_BIT);
}

/* The microphone opened or shut: the mark on the glass or off it now where
 * that is cheap, and off a glass that refreshes whole by one render. */
static void serve_record_mark(void)
{
    if (!s_mark_asked) return;
    s_mark_asked = false;
    if (!fos_display_present()) return;
    bool cheap = fos_display_fast() || fos_display_supports_partial();
    switch (fos_record_mark_step(fos_mic_active(), s_mark_on_glass, cheap)) {
        case FOS_MARK_SHOW:
            if (mark_over_last_image(true) != ESP_OK) fos_client_render_now();
            break;
        case FOS_MARK_CLEAR_REPAINT:
            if (mark_over_last_image(false) != ESP_OK) fos_client_render_now();
            break;
        case FOS_MARK_CLEAR_RENDER:
            fos_client_render_now();
            break;
        default:
            break;
    }
}

/* A notice another task asked for, from this task's waits: a restart's, or
 * the voice chat's progress, or the recording mark (the same bit). */
static void serve_restart_notice(void)
{
    serve_record_mark();
    draw_voice_progress();
    int64_t asked = s_restart_notice_asked_us;
    if (asked == 0) return;
    s_restart_notice_asked_us = 0;
    if (esp_timer_get_time() - asked <= RESTART_NOTICE_TAKE_US) {
        char text[RESTART_NOTICE_TEXT_LEN];
        portENTER_CRITICAL(&s_notice_lock);
        strlcpy(text, s_restart_notice_text, sizeof(text));
        portEXIT_CRITICAL(&s_notice_lock);
        draw_restart_notice(text);
    }
    if (s_restart_notice_done) xSemaphoreGive(s_restart_notice_done);
}

void fos_restart_notice(const char *text)
{
    if (!text || !text[0] || !restart_notice_drawable()) return;
    if (fos_client_on_render_task()) {
        draw_restart_notice(text);
        return;
    }
    if (!s_events || !s_restart_notice_done) return;
    xSemaphoreTake(s_restart_notice_done, 0); /* one an earlier ask left */
    portENTER_CRITICAL(&s_notice_lock);
    strlcpy(s_restart_notice_text, text, sizeof(s_restart_notice_text));
    portEXIT_CRITICAL(&s_notice_lock);
    s_restart_notice_asked_us = esp_timer_get_time();
    xEventGroupSetBits(s_events, RESTART_NOTICE_BIT);
    xSemaphoreTake(s_restart_notice_done, pdMS_TO_TICKS(RESTART_NOTICE_WAIT_MS));
}

/* The notice has been on the panel long enough. Render task. */
static bool notice_expired(void)
{
    return s_notice_shown_us != 0 && fos_display_present() &&
           esp_timer_get_time() - s_notice_shown_us >= (int64_t)NOTICE_SHOWN_MS * 1000;
}

static bool panel_overlay_pending(void)
{
    return fos_lan_access_panel_code(fos_lan_access_now(), FOS_LAN_ACCESS_SCOPE_LAN, NULL) != 0 || s_notice_pending ||
           fos_mic_active();
}

/* An overlay drawn into an LCD buffer that the panel now shows: it stays on
 * the glass until the next frame, and the snapshot was copied before it went
 * on, so there is nothing to put back. */
static void lan_overlay_forget(lan_overlay_t *ov)
{
    free(ov->saved);
    ov->saved = NULL;
    ov->drawn = false;
}

static void notice_overlay_forget(notice_overlay_t *ov)
{
    free(ov->saved);
    ov->saved = NULL;
    ov->drawn = false;
}

/* `quiet`: an animation's in-between frame (fos_animation.h) — none of the
 * render:* lines, no render announce, no backend push. */
static bool picture_push_wanted(const char *scene_id);

/* The setup hotspot's screen (docs/cloud-frames.md "What the panel shows
 * before a scene arrives"), drawn once when the portal comes up. Through the
 * runtime where there is one: the code a phone joins the hotspot by, in
 * the runtime's font (the status screen's app, system/apps/statusScreen, by
 * embedded_scene.nim). Else, or when that fails, the same facts as lines of
 * text (fos_status_screen.c).
 * Not a render: no snapshot (the passphrase stays off /image and the backend
 * push), no render count, and no OTA mark, since a new image that cannot
 * join the stored network must still roll back (main.c). */
static void show_portal_screen(void)
{
    if (!fos_display_present()) return;
    const char *ssid = fos_wifi_ap_ssid();
    const char *psk = fos_wifi_ap_psk();
    const char *ip = fos_wifi_ip();
    bool shown = false;
    /* The runtime when it is up, whatever renders the scenes: the portal
     * needs no plane, and a frame set to render on its plane has the runtime
     * all the same (main.c starts it wherever the panel fits). */
    if (frameos_nim_set_portal_screen(ssid, psk, ip)) {
        fos_pixel_format_t format = fos_display_format();
        size_t len = fos_display_buffer_size();
        size_t target_len = 0;
        uint32_t generation = 0;
        uint8_t *buf = fos_display_render_target(&target_len, &generation);
        bool in_panel = buf != NULL && target_len == len;
        bool rendered;
        if (in_panel) {
            rendered = frameos_nim_render_panel(buf, len, format, generation) == 0;
            if (!rendered) fos_display_release_render_target();
        } else {
            if (buf) fos_display_release_render_target();
            buf = NULL;
            fos_display_wait_for(fos_framebuffer_reserved_buffer());
            rendered = frameos_nim_render_alloc(&buf, &len, format) == 0;
        }
        frameos_nim_set_portal_screen(NULL, NULL, NULL);
        if (rendered) {
            esp_err_t err = fos_display_blit(buf, len);
            shown = err == ESP_OK;
            if (!shown) ESP_LOGW(TAG, "portal screen: blit failed: %s", esp_err_to_name(err));
        } else {
            ESP_LOGW(TAG, "portal screen: the runtime did not draw it; the plain one instead");
        }
        if (!in_panel && buf) fos_framebuffer_release(buf);
        /* The glass no longer shows the last render (its hash, its ETag). */
        if (rendered) fos_client_note_panel_drawn();
        if (shown) ESP_LOGI(TAG, "portal screen drawn: ssid=%s ip=%s", ssid, ip);
    }
    if (!shown) fos_status_screen_show_portal(ssid, psk, ip);
}

static uint32_t s_renders_dropped = 0; /* renders a press came during (render_once's code 2) */
/* The next render logs in full (below, with the burst's rules). */
static bool s_loud_next;
static uint32_t s_renders_dropped_told = 0; /* ... as the last summary line said */

/* The renders dropped for a press since the last summary line (`render:burst`,
 * `render:animation`), which says them: a quiet frame logs none of its own. */
static unsigned long renders_dropped_since(void)
{
    uint32_t n = s_renders_dropped - s_renders_dropped_told;
    s_renders_dropped_told = s_renders_dropped;
    return (unsigned long)n;
}

static esp_err_t render_once(bool quiet)
{
    fos_config_t *config = fos_config();
    int64_t start = esp_timer_get_time();
    /* What this render answers; input from now on is the next one's. */
    int64_t tl_arrival_us = s_tl_arrival_us;
    s_tl_arrival_us = 0;
    int64_t tl_scene_us = 0, tl_update_us = 0, tl_updated_us = 0;

    int width = fos_display_present() ? fos_display_width() : 800;
    int height = fos_display_present() ? fos_display_height() : 480;
    fos_pixel_format_t format = fos_display_present() ? fos_display_format() : FOS_PIXEL_1BPP;
    size_t buf_len = fos_display_present() ? fos_display_buffer_size()
                                           : (((size_t)width + 7u) / 8u) * (size_t)height;
    bool local_render = renders_locally(config);
    const char *mode = local_render ? "local" : "remote";
    uint32_t render_attempt = s_render_count + 1;
    char scene_id[128];
    char scene_name[128];
    /* Something else drew the panel since (the portal's screen, a console
     * display_test): its stored hash, and the ETag that rides on it, no
     * longer describe the glass. */
    if (__atomic_exchange_n(&s_panel_drawn_elsewhere, false, __ATOMIC_RELAXED)) {
        forget_display_state();
        fos_render_pull_forget(&s_pull_shown);
    }
    if (quiet) {
        scene_id[0] = '\0';
        scene_name[0] = '\0';
    } else {
        if (local_render) {
            current_scene_details(scene_id, sizeof(scene_id), scene_name, sizeof(scene_name));
        } else {
            /* Rendered on the server: the plane's scene, not the idle runtime's. */
            strlcpy(scene_id, s_remote_scene, sizeof(scene_id));
            scene_name[0] = '\0';
        }
        /* `asked`: the pass someone asked for (fos_client_render_fresh, the
         * console's `render`), which takes the ask below. The bench pairs its
         * `render` with this, not with a clock's own tick that starts while
         * the console has not read the command yet. */
        bool asked = local_render && __atomic_load_n(&s_render_fresh, __ATOMIC_SEQ_CST);
        log_render_event("render:scene", scene_id, scene_name, "rendering", "start",
                         mode, fos_display_present() ? "pending" : "none", asked ? "asked" : "",
                         render_attempt, 0, width, height, format, buf_len, ESP_OK);
        if (!s_link_on && !fos_display_supports_partial()) frameos_nim_flush_logs();
    }

    uint8_t *buf = NULL;
    esp_err_t err = ESP_OK;
    /* An LCD's back frame buffer, drawn in place: no pack, no copy, and the
     * blit below is a buffer switch (fos_display_render_target). */
    bool in_panel = false;
    /* Rendered on the server (docs/server-rendering.md): the pull first. A
     * 304 leaves the panel as it is; the cloud's refusal hands this pass to
     * the runtime here, when there is one. */
    remote_pull_t pull = {0};
    bool pulled_unchanged = false;
    /* A USB disk's plane sends a PNG the stick serves: no panel buffer. */
    bool file_pass = !local_render && usb_disk_file_mode();
    if (!local_render) {
        buf = file_pass ? NULL : fos_framebuffer_acquire(buf_len);
        if (!buf && !file_pass) {
            /* Free bytes alone never explained this failure — a C3 with 120 KB
             * free and a largest block of 16 KB cannot hold 96000 contiguous
             * bytes. Print what actually decides it. */
            ESP_LOGE(TAG, "out of memory for %u byte framebuffer "
                          "(internal free=%u largest=%u, psram total=%u, reserved=%u)",
                     (unsigned)buf_len,
                     (unsigned)heap_caps_get_free_size(MALLOC_CAP_INTERNAL | MALLOC_CAP_8BIT),
                     (unsigned)heap_caps_get_largest_free_block(MALLOC_CAP_INTERNAL | MALLOC_CAP_8BIT),
                     (unsigned)heap_caps_get_total_size(MALLOC_CAP_SPIRAM),
                     (unsigned)fos_framebuffer_reserved_bytes());
            log_render_event("render:error", scene_id, scene_name, "error", "allocate",
                             mode, "none", "out-of-memory", render_attempt,
                             (esp_timer_get_time() - start) / 1000, width, height,
                             format, buf_len, ESP_ERR_NO_MEM);
            frameos_nim_flush_logs();
            return ESP_ERR_NO_MEM;
        }
        if (config->render_mode == FOS_RENDER_LOCAL) {
            ESP_LOGW(TAG, "local render requested but nim runtime unavailable; trying remote");
        }
        err = fetch_remote_bitmap(buf, buf_len, &pull);
        /* The scene's next picture, as the plane said for this answer (a 304
         * too); none when nothing answered: the frame's interval then. */
        s_remote_next_render_s = pull.status == 200 || pull.status == 304 ? pull.next_render_s : 0;
        if (pull.scene[0]) {
            strlcpy(s_remote_scene, pull.scene, sizeof(s_remote_scene));
            if (!quiet) {
                strlcpy(scene_id, pull.scene, sizeof(scene_id));
                scene_name[0] = '\0';
            }
        }
        if (pull.outcome == FOS_RENDER_PULL_REFUSED) {
            /* What was held for the plane goes: it will not take it. */
            relay_lock();
            unsigned held = s_relay.count;
            fos_render_relay_drop(&s_relay, held);
            relay_unlock();
            if (held) log_relay_dropped(held, "refused");
        }
        /* Not a USB disk's: it has no canvas while its plane draws (main.c). */
        if (pull.outcome == FOS_RENDER_PULL_REFUSED && s_local_render_capable && frameos_nim_available() &&
            !file_pass) {
            note_pull_refused(pull.code);
            fos_framebuffer_release(buf);
            buf = NULL;
            /* The scene store and a queued switch wait on a local render
             * (renders_locally): this pass is one now, so they go first. */
            fos_scenes_apply_pending();
            fos_scenes_apply_pending_selection();
            local_render = true;
            mode = "local";
            err = ESP_OK;
        } else if (err == ESP_OK && pull.outcome == FOS_RENDER_PULL_UNCHANGED) {
            pulled_unchanged = true;
        }
        if (err == ESP_OK && !local_render) note_pull_accepted();
    }
    if (local_render) {
        if (fos_scenes_loaded() == 0) {
            push_status_info();
        }
        s_charging_told = FOS_CHARGING_NOT_ASKED;
        /* Somebody asked for this render: every scene inside the current
         * one runs, also those not yet due (frameos/scene_rhythm.nim). */
        const bool scene_asked = __atomic_exchange_n(&s_render_scene, false, __ATOMIC_SEQ_CST);
        if (__atomic_exchange_n(&s_render_fresh, false, __ATOMIC_SEQ_CST)) {
            frameos_nim_request_fresh_pass();
        } else if (scene_asked) {
            /* The firmware's own ask: the scene showing alone. In a layout it
             * waited out its interval, and a link's code came up five minutes
             * after it was asked for (a Sticky, 2026-12-23). */
            frameos_nim_request_scene_pass();
        }
        /* Someone tapping: a UI's chrome due only by its clock waits (below). */
        frameos_nim_set_interactive(fos_display_supports_partial() && fos_input_hold_engaged(&s_input_hold));
        /* The canvas is the panel buffer (frameos_nim_share_canvas) and was
         * lent since (a status screen, a display_test): drawn over, so the
         * scene's records of what it holds are wrong. */
        static uint32_t seen_foreign_lends = 0;
        if (frameos_nim_canvas_shared() && fos_framebuffer_foreign_lends() != seen_foreign_lends) {
            seen_foreign_lends = fos_framebuffer_foreign_lends();
            frameos_nim_canvas_forget();
        }
        /* The render at its clock: auto renders at 240 MHz even where it waits
         * at 160 (an e-paper frame's refresh), and goes back down after. */
        const fos_config_t *cpu_config = fos_config();
        int wait_mhz = fos_config_cpu_mhz(cpu_config->cpu_mode, fos_display_is_lcd(), fos_touch_present());
        int render_mhz = fos_config_render_mhz(cpu_config->cpu_mode, fos_display_is_lcd(), fos_touch_present());
        if (render_mhz > wait_mhz) fos_cpu_set_mhz(render_mhz);
        size_t target_len = 0;
        uint32_t generation = 0;
        uint8_t *target = fos_display_present() ? fos_display_render_target(&target_len, &generation) : NULL;
        if (target && target_len == buf_len) {
            buf = target;
            in_panel = true;
            int code = frameos_nim_render_panel(buf, buf_len, format, generation);
            if (code == 2) {
                /* A press, a release or a key came while it ran (fos_client_press_waiting):
                 * the runtime drew nothing, so nothing is shown and the next pass, at
                 * once, answers it (docs/jsx-ui.md "A render dropped for a tap"). */
                fos_display_release_render_target();
                if (render_mhz > wait_mhz) fos_cpu_set_mhz(wait_mhz);
                s_renders_dropped++;
                if (s_events) xEventGroupSetBits(s_events, SCENE_RENDER_BIT);
                if (!quiet) {
                    /* Its `started` line is on the console: the render that
                     * answers the press is logged in full in its place, so a
                     * scene's first picture still says it was drawn (a bench
                     * and a deploy wait for its render:done), even when the
                     * swipe that opened it drops it with its own release. */
                    s_loud_next = true;
                    fos_log_ring_printf("render #%lu dropped for a press", (unsigned long)render_attempt);
                }
                return ESP_OK;
            }
            err = code == 0 ? ESP_OK : ESP_FAIL;
        } else {
            if (target) fos_display_release_render_target();
            /* The picture packed in the canvas (main.c canvas_holds_panel_picture)
             * may still be going onto the glass: the scene draws there once it
             * is. A timed render waited for that already, in slices. */
            fos_display_wait_for(fos_framebuffer_reserved_buffer());
            err = frameos_nim_render_alloc(&buf, &buf_len, fos_display_format()) == 0 ? ESP_OK : ESP_FAIL;
        }
        if (err != ESP_OK) ESP_LOGE(TAG, "nim render failed");
        if (render_mhz > wait_mhz) fos_cpu_set_mhz(wait_mhz);
    }

    tl_scene_us = esp_timer_get_time();
    int64_t framebuffer_ms = (tl_scene_us - start) / 1000;
    if (fos_display_present() && !fos_display_is_lcd()) {
        /* Where the render changed the canvas, for a controller that hashes
         * the picture to find what to send (fos_display_hint_damage); a pull
         * or a render that cannot say could have written anywhere. */
        int dx = 0, dy = 0, dw = -1, dh = -1;
        if (!(err == ESP_OK && local_render && frameos_nim_render_damage(&dx, &dy, &dw, &dh))) dw = dh = -1;
        fos_display_hint_damage(dx, dy, dw, dh);
    }
    /* An LCD's lines go after its buffer switch: formatting the two JSON
     * lines (and reading the heaps for them) sat between a tap's render and
     * the picture, ~1 ms of it on a SenseCAP Indicator. */
    bool lines_after = !quiet && err == ESP_OK && fos_display_is_lcd() && fos_display_present();
    if (!quiet && !lines_after) {
        log_render_event("render:framebuffer", scene_id, scene_name,
                         err == ESP_OK ? "rendered" : "error", "framebuffer",
                         mode, fos_display_present() ? "pending" : "none",
                         err == ESP_OK ? "" : "render-failed", render_attempt,
                         framebuffer_ms, width, height, format, buf_len, err);
        /* On a backend-managed frame a flush is a POST on this task. An
         * e-paper refresh takes seconds, so its lines go out before it; an
         * LCD shows the frame in a buffer switch, and a panel that can take
         * a partial update has a finger waiting for it: their lines go with
         * render:done, after the picture is up (docs/perf-todo.md). The link
         * task uploads them on its own while it has the round trips. */
        if (!s_link_on && !fos_display_is_lcd() && !fos_display_supports_partial()) frameos_nim_flush_logs();
    }

    /* The hash is an e-paper fact: an unchanged picture skips a refresh that
     * takes seconds. An LCD shows a frame by switching a buffer, so there is
     * nothing to skip, and hashing 460 KB cost a frame of its own; the
     * backend push hashes what it sends (push_image_to_backend). */
    /* A 304 brought no picture: `buf` holds whatever it held, and the panel
     * keeps the one it shows. */
    fos_display_state_t rendered_state;
    /* Somebody tapping an e-paper with a partial waveform: the hash waits
     * (s_display_state_owed), and is not even worked out where the
     * controller keeps the picture and skips an unchanged one itself. */
    bool state_waits = local_render && fos_display_supports_partial() && fos_input_hold_engaged(&s_input_hold);
    /* Pictures that follow each other quickly keep their hash in RAM the same
     * way (hash_waits, below), but it is worked out: an unchanged one still
     * skips its refresh. */
    /* A version 2 pull checked the buffer against the plane's hash already. */
    bool rendered_state_valid = err == ESP_OK && !pulled_unchanged && !file_pass && fos_display_present() &&
        !fos_display_is_lcd() && !(state_waits && fos_display_keeps_picture()) &&
        display_state_for_buffer_sha(buf, buf_len, width, height, format,
                                     !local_render && pull.sha_checked ? pull.sha256 : NULL, &rendered_state);
    bool skipped_refresh = false;
    bool snapshot_stored = false;
    const char *refresh = fos_display_present() ? "pending" : "none";
    /* After the hash (which describes the render, not the code) and only for
     * the panel: see lan_overlay_begin. Drawn in place, the buffer is what
     * the panel shows next and keeps the overlay: the snapshot is a copy
     * taken before it goes on. */
    lan_overlay_t lan_overlay = {0};
    notice_overlay_t notice = {0};
    notice_overlay_t record_mark = {0};
    if (err == ESP_OK && !pulled_unchanged && !file_pass && fos_display_present()) {
        char lan_code[FOS_LAN_ACCESS_CODE_LEN + 1];
        bool lan_due = lan_overlay_due(lan_code);
        bool notice_due = s_notice_pending;
        bool mark_due = fos_mic_active();
        if (in_panel && (lan_due || notice_due || mark_due)) {
            store_snapshot(buf, buf_len, width, height, format, s_render_count + 1,
                           (esp_timer_get_time() - start) / 1000, false);
            snapshot_stored = true;
        }
        if (lan_due) lan_overlay_begin(&lan_overlay, lan_code, buf, width, height, format);
        volatile char *wipe = lan_code;
        for (size_t i = 0; i < sizeof(lan_code); i++) wipe[i] = 0;
        /* A notice that came after the look above waits for the next render. */
        if (notice_due) notice_overlay_begin(&notice, buf, width, height, format);
        if (mark_due) record_mark_begin(&record_mark, buf, width, height, format);
        /* Drawn into the buffer the panel shows: the next render in place
         * there must not take it for its own frame. */
        if (in_panel && (lan_overlay.drawn || notice.drawn || record_mark.drawn)) fos_display_mark_written(buf);
    }
    bool overlay_drawn = lan_overlay.drawn || notice.drawn || record_mark.drawn;
    if (err == ESP_OK && file_pass) {
        /* The stick serves the plane's picture already (a 304: the one it
         * serves); the display copies it in its own time. */
        skipped_refresh = pulled_unchanged;
        s_last_refresh_skipped = pulled_unchanged;
        refresh = pulled_unchanged ? "skipped" : "updated";
        if (!pulled_unchanged) strlcpy(s_refresh_scene_id, s_remote_scene, sizeof(s_refresh_scene_id));
        if (!quiet) {
            log_render_event("render:device", scene_id, scene_name, pulled_unchanged ? "skipped" : "refreshing",
                             "display", mode, refresh, pulled_unchanged ? "unchanged" : "", render_attempt,
                             (esp_timer_get_time() - start) / 1000, width, height, format, pull.wire_bytes,
                             ESP_OK);
        }
    } else if (err == ESP_OK && fos_display_present()) {
        load_display_state();
        if (pulled_unchanged || (!overlay_drawn && rendered_state_valid && s_display_state_valid &&
                                 display_state_matches(&rendered_state, &s_display_state))) {
            skipped_refresh = true;
            s_last_refresh_skipped = true;
            refresh = "skipped";
            char sha_hex[FOS_DISPLAY_HASH_LEN * 2 + 1];
            sha256_hex(pulled_unchanged ? s_display_state.sha256 : rendered_state.sha256, sha_hex);
            ESP_LOGI(TAG, "display refresh skipped: %s (%.*s)",
                     pulled_unchanged ? "the plane's picture is unchanged (304)" : "packed image unchanged",
                     12, sha_hex);
            if (!quiet) {
                if (lines_after) {
                    log_render_event("render:framebuffer", scene_id, scene_name, "rendered", "framebuffer",
                                     mode, "pending", "", render_attempt, framebuffer_ms, width, height,
                                     format, buf_len, ESP_OK);
                }
                log_render_event("render:device", scene_id, scene_name, "skipped",
                                 "display", mode, refresh, "unchanged",
                                 render_attempt, (esp_timer_get_time() - start) / 1000,
                                 width, height, format, buf_len, ESP_OK);
                if (!s_link_on) frameos_nim_flush_logs();
            }
        } else {
            refresh = "update";
            if (!quiet && !lines_after) {
                log_render_event("render:device", scene_id, scene_name, "refreshing",
                                 "display", mode, refresh, "", render_attempt,
                                 (esp_timer_get_time() - start) / 1000, width, height,
                                 format, buf_len, ESP_OK);
                if (!s_link_on && !fos_display_is_lcd() && !fos_display_supports_partial()) {
                    frameos_nim_flush_logs();
                }
            }
            char showing_id[sizeof(s_refresh_scene_id)];
            /* A new scene gets a full refresh, not a partial one: the scene the
             * plane drew when it drew it, the idle runtime's is never new. The
             * id alone: this runs for every frame of an animation. */
            if (local_render) {
                frameos_nim_current_scene_id(showing_id, sizeof(showing_id));
            } else {
                strlcpy(showing_id, s_remote_scene, sizeof(showing_id));
            }
            bool partial = false;
            /* Someone tapping, or pictures coming quickly (an animation, a
             * clock's seconds): the fast waveform, the greys settled once
             * they pause (fos_pictures_fast). The settle's own picture goes
             * up the slow way (settle_panel). */
            int64_t picture_us = esp_timer_get_time();
            bool fast = fos_input_hold_engaged(&s_input_hold) ||
                        fos_pictures_fast(local_render ? fos_scene_interval_snap(frameos_nim_scene_interval()) : 0.0,
                                          s_last_picture_us, picture_us);
            fos_display_set_moving(fos_grey_moving(
                &s_grey_pace, fos_touch_finger_down(), input_queued(),
                local_render ? fos_scene_interval_snap(frameos_nim_scene_interval()) : 0.0, s_asked_us, picture_us));
            tl_update_us = esp_timer_get_time();
            wake_mark_stop();
            err = fos_display_update(buf, buf_len, strcmp(showing_id, s_refresh_scene_id) == 0, fast,
                                     &partial);
            tl_updated_us = esp_timer_get_time();
            if (err == ESP_OK) press_answered(tl_update_us, showing_id);
            if (err == ESP_OK && fast && partial && s_tl_pass_us > 0 && s_tl_pass_us <= tl_update_us) {
                s_glass_lead_us = fos_glass_lead_note(s_glass_lead_us, tl_update_us - s_tl_pass_us);
            }
            if (lines_after) {
                log_render_event("render:framebuffer", scene_id, scene_name, "rendered", "framebuffer",
                                 mode, "pending", "", render_attempt, framebuffer_ms, width, height,
                                 format, buf_len, ESP_OK);
                log_render_event("render:device", scene_id, scene_name, "refreshing", "display", mode,
                                 "update", "", render_attempt, (tl_update_us - start) / 1000, width,
                                 height, format, buf_len, ESP_OK);
            }
            s_last_picture_us = picture_us;
            refresh = err != ESP_OK ? "failed" : partial ? "partial" : "updated";
            if (err == ESP_OK) {
                s_mark_on_glass = record_mark.drawn;
                snprintf(s_refresh_scene_id, sizeof(s_refresh_scene_id), "%s", showing_id);
                s_sleep_mark_on_glass = false;
            }
            if (overlay_drawn) {
                if (in_panel) {
                    lan_overlay_forget(&lan_overlay);
                    notice_overlay_forget(&notice);
                    notice_overlay_forget(&record_mark);
                } else {
                    /* The last drawn first: the mark may lie over the notice. */
                    notice_overlay_end(&record_mark);
                    lan_overlay_end(&lan_overlay);
                    notice_overlay_end(&notice);
                }
                s_last_refresh_skipped = false;
                forget_display_state();
                /* Taken off the canvas, still on the glass: the next update
                 * hashes the whole picture, not a render's box. */
                fos_display_hint_forget();
            } else if (err == ESP_OK && state_waits) {
                /* Written when the tapping stops (pay_display_state). */
                if (rendered_state_valid) s_display_state = rendered_state;
                s_display_state_valid = rendered_state_valid;
                s_last_refresh_skipped = false;
                owe_display_state();
            } else if (err == ESP_OK && rendered_state_valid) {
                s_display_state = rendered_state;
                s_display_state_valid = true;
                s_last_refresh_skipped = false;
                /* A clock's seconds wrote NVS once a second, which erased a
                 * page every 25 s: flash worn out in months, and 20 ms of
                 * interrupts held off, in which the console's UART lost 200
                 * bytes of a scene being sent. Written once they pause (the
                 * idle wait) or the frame sleeps. */
                bool hash_waits = local_render && fast && fos_display_supports_partial();
                if (hash_waits) owe_display_state();
                else save_display_state(&rendered_state);
            }
        }
    } else if (err == ESP_OK) {
        ESP_LOGI(TAG, "headless: rendered %u bytes, no panel to blit", (unsigned)buf_len);
        refresh = "none";
    }
    if (in_panel) {
        lan_overlay_forget(&lan_overlay);
        notice_overlay_forget(&notice);
        notice_overlay_forget(&record_mark);
    }
    notice_overlay_end(&record_mark); /* the last drawn first */
    lan_overlay_end(&lan_overlay); /* already out on every path; never into the snapshot */
    notice_overlay_end(&notice);
    /* The ETag rides on the picture the panel took, by the hash of its
     * bytes (an e-paper fact: an LCD keeps no display hash): kept once the
     * glass shows exactly what this pull delivered, with no overlay over it.
     * Nothing else needs forgetting it: the pull sends it only while the
     * panel's hash is that one (fos_render_pull_if_none_match). */
    if (!local_render && err == ESP_OK && pull.outcome == FOS_RENDER_PULL_PICTURE && pull.etag[0] &&
        rendered_state_valid && s_display_state_valid &&
        display_state_matches(&rendered_state, &s_display_state)) {
        fos_render_pull_remember(&s_pull_shown, pull.source, pull.etag, rendered_state.sha256);
    }
    if (err == ESP_OK) {
        if (skipped_refresh && rendered_state_valid) {
            s_display_state = rendered_state;
            s_display_state_valid = true;
        }
        s_render_count++;
        s_last_render_ms = (esp_timer_get_time() - start) / 1000;
        s_last_scene_ms = framebuffer_ms;
        /* A render without the notice took it off the panel. */
        if (!notice.drawn && !skipped_refresh) notice_left_glass();
        if (file_pass) {
            /* No picture of the panel's here: the plane has it. */
        } else if (pulled_unchanged) {
            /* No new bytes. The preview keeps the picture when the buffer still
             * holds it (the reservation, lent to this pull and not written:
             * its bytes are the last picture's until someone writes them). */
            if (!snapshot_held() && fos_framebuffer_is_reserved(buf)) {
                fos_display_state_t held;
                if (display_state_for_buffer(buf, buf_len, width, height, format, &held) &&
                    s_display_state_valid && display_state_matches(&held, &s_display_state)) {
                    store_snapshot(buf, buf_len, width, height, format, s_render_count, s_last_render_ms,
                                   false);
                }
            }
        } else if (!snapshot_stored && !(in_panel && overlay_drawn)) {
            /* Never a panel buffer an overlay went into: its copy was taken
             * before (above), and with none taken the preview keeps the
             * picture it has. */
            store_snapshot(buf, buf_len, width, height, format, s_render_count, s_last_render_ms,
                           in_panel);
        }
        ESP_LOGI(TAG, "render #%lu done in %lld ms",
                 (unsigned long)s_render_count, s_last_render_ms);
        s_render_recovery_restarts = 0; /* a good render clears the streak */
        if (s_render_count == 1) {
            ESP_LOGI(TAG, "render task stack free at low-water mark: %u bytes",
                     (unsigned)uxTaskGetStackHighWaterMark(NULL));
            /* "Reached rendering" is the rollback window: a new image that
             * got this far has booted, brought the panel up, run the Nim
             * runtime and drawn a scene. Before this point any reset rolls
             * back to the previous slot (main.c no longer marks on Wi-Fi). */
            fos_ota_mark_boot_valid();
        }
    }
    int64_t total_ms = (esp_timer_get_time() - start) / 1000;
    s_render_attempts++;
    if (config->debug_logging && !quiet) {
        /* Where a render's time went, from the input it answers (ms):
         * waited (arrival -> the pass began), pass (-> this render began:
         * the pass's chores), scene (the Nim render and pack), before
         * (-> the panel update: hash, overlays, log lines), update (the
         * panel's update call: its wait for the last waveform, then the
         * transfer), after (the rest: state saved, snapshot). */
        int64_t end_us = esp_timer_get_time();
        int64_t from = tl_arrival_us > 0 && tl_arrival_us <= start ? tl_arrival_us : start;
        int64_t pass = s_tl_pass_us > 0 && s_tl_pass_us <= start ? s_tl_pass_us : start;
        if (from > pass) from = pass;
        char line[320];
        snprintf(line, sizeof(line),
                 "{\"event\":\"render:timeline\",\"source\":\"esp32\",\"count\":%lu,"
                 "\"refresh\":\"%s\",\"waited\":%.1f,\"pass\":%.1f,\"scene\":%.1f,"
                 "\"before\":%.1f,\"update\":%.1f,\"after\":%.1f,\"total\":%.1f}",
                 (unsigned long)s_render_count, refresh, (pass - from) / 1000.0, (start - pass) / 1000.0,
                 (tl_scene_us - start) / 1000.0,
                 tl_update_us ? (tl_update_us - tl_scene_us) / 1000.0 : 0.0,
                 tl_update_us ? (tl_updated_us - tl_update_us) / 1000.0 : 0.0,
                 ((tl_update_us ? tl_updated_us : tl_scene_us) > 0 ? (end_us - (tl_update_us ? tl_updated_us : tl_scene_us)) : 0) / 1000.0,
                 (end_us - from) / 1000.0);
        frameos_nim_log_hook(line);
    }
    /* A quiet frame that failed is logged anyway: a broken animation must say
     * why at once, not ten seconds later. */
    if (!quiet || err != ESP_OK) {
        /* A local render may have switched scenes on the way (a handler's
         * setCurrentScene); a pulled one is the scene the plane named. */
        if (local_render) current_scene_details(scene_id, sizeof(scene_id), scene_name, sizeof(scene_name));
        log_render_event(err == ESP_OK ? "render:done" : "render:error", scene_id,
                         scene_name, err == ESP_OK ? "ok" : "error", "complete",
                         mode, refresh, err == ESP_OK ? "" : "render-cycle-failed",
                         err == ESP_OK ? s_render_count : render_attempt, total_ms,
                         width, height, format, buf_len, err);
        if (!s_link_on && (err != ESP_OK || !input_hold_on())) frameos_nim_flush_logs();
    }
    if (err == ESP_OK && !skipped_refresh && !quiet) {
        /* "I drew something new" — the provider decides whether anyone is
         * looking and fetches the image with image_get if so. */
        fos_cloud_announce_render(scene_id);
    }
    if (err == ESP_OK && !quiet && !file_pass && picture_push_wanted(scene_id)) {
        /* Also on a skipped refresh: the last push may have failed. */
        if (s_link_on) {
            link_publish_picture(scene_id);
        } else if (!input_hold_on()) {
            push_image_to_backend(scene_id);
        }
    }
    if (in_panel) {
        /* Shown: fos_display_blit gave the panel back. Not shown (the render
         * failed): give it back with the last picture still on the glass. */
        if (err != ESP_OK) fos_display_release_render_target();
    } else {
        /* Returns the reservation to the pool, or frees a one-off allocation —
         * including the Nim renderer's buffer on the local-render path. */
        fos_framebuffer_release(buf);
    }
    if (err != ESP_OK) {
        if (local_render) show_plain_status();
        render_failure_recover(scene_name);
    } else {
        __atomic_store_n(&s_plain_status, 0u, __ATOMIC_RELAXED);
    }
    return err;
}

/* A render that fails without releasing its PSRAM leaves a frame that can do
 * nothing at all: the next render fails the same way, and mbedTLS cannot
 * handshake either (CONFIG_MBEDTLS_EXTERNAL_MEM_ALLOC puts its buffers in
 * PSRAM), so the cloud link stays down and the frame cannot even be told to
 * switch to a lighter scene. Measured on an 8 MB board rendering a heavy
 * scene: the pool drops to ~4 KB at the moment of failure and stays there
 * indefinitely. The only way out was a power cycle.
 *
 * So: after a failed render, check whether the pool came back. If it did,
 * this was an ordinary failure and the frame carries on. If it did not, the
 * runtime is holding memory it will never return, and a reboot is strictly
 * better than a frame that is silently dead — it comes back able to render,
 * able to connect, and able to receive a different scene.
 *
 * The threshold is deliberately far below any working render (which needs
 * megabytes): only a frame that is genuinely stuck reaches it. */
#define FOS_RENDER_RECOVERY_MIN_PSRAM (256 * 1024)
/* Restarting rescues a wedged frame, but a scene that always exhausts memory
 * would restart it forever. After this many consecutive rescues the frame
 * stops rendering instead and stays up: a reachable frame showing a stale
 * image can be given a lighter scene, a rebooting one cannot. Survives the
 * software reset in RTC memory (not a power cycle, which is the right scope —
 * unplugging is how a person says "try again"). */
#define FOS_RENDER_RECOVERY_MAX_RESTARTS 2

/* Called once at startup, before the first render. */
void fos_client_render_recovery_boot(void)
{
    /* A power-on reset means a person intervened, and intervening is how they
     * say "try again" — so the streak starts over.
     *
     * esp_reset_reason(), not the RTC magic below: RTC memory is NOT reliably
     * cleared by a brief unplug. Observed on hardware — a frame paused after
     * repeated out-of-memory renders was unplugged, replugged, and came back
     * still paused, because the counter survived the power interruption. The
     * magic can only detect memory that was never stamped, which is a
     * different (and rarer) thing than a deliberate power cycle. */
    if (esp_reset_reason() == ESP_RST_POWERON) {
        s_render_recovery_magic = FOS_RENDER_RECOVERY_MAGIC;
        s_render_recovery_restarts = 0;
        return;
    }
    if (heap_caps_get_total_size(MALLOC_CAP_SPIRAM) == 0) {
        /* No PSRAM, so no rescue ever fires (see render_failure_recover) and
         * nothing to stay paused for. Also clears a streak left in RTC memory
         * by a firmware that still counted on such boards: an OTA reboot is a
         * software reset, so that frame would otherwise come up paused. */
        s_render_recovery_magic = FOS_RENDER_RECOVERY_MAGIC;
        s_render_recovery_restarts = 0;
        return;
    }
    if (s_render_recovery_magic != FOS_RENDER_RECOVERY_MAGIC) {
        /* First boot on this board, or RTC memory that was never stamped. */
        s_render_recovery_magic = FOS_RENDER_RECOVERY_MAGIC;
        s_render_recovery_restarts = 0;
        return;
    }
    if (s_render_recovery_restarts >= FOS_RENDER_RECOVERY_MAX_RESTARTS) {
        s_render_paused_for_memory = true;
        ESP_LOGE(TAG, "rendering paused: the active scene exhausted PSRAM %u times in a row. "
                      "The frame stays online so a lighter scene can be assigned; "
                      "select another scene or power-cycle to retry.",
                 (unsigned)s_render_recovery_restarts);
        frameos_nim_log_hook(
            "{\"event\":\"render:paused\",\"source\":\"esp32\","
            "\"reason\":\"psram-exhausted-repeatedly\","
            "\"detail\":\"rendering paused so the frame stays reachable; assign a lighter scene\"}");
        frameos_nim_flush_logs();
    }
}

bool fos_client_render_paused(void) { return s_render_paused_for_memory; }

void fos_client_clear_render_pause(void)
{
    /* A new scene selection or a new payload is the user saying "try this
     * instead", so give rendering another chance. */
    s_render_recovery_restarts = 0;
    if (s_render_paused_for_memory) {
        s_render_paused_for_memory = false;
        ESP_LOGI(TAG, "rendering resumed after a scene change");
    }
}

static void render_failure_recover(const char *scene_name)
{
    /* The rescue exists for boards where a failed render can leave PSRAM
     * held forever. A board with no PSRAM at all (ESP32-C3 thin clients)
     * cannot be in that state, yet its free-PSRAM reading is 0 — below any
     * threshold — so without this check every ordinary render failure (a
     * fetch that timed out, the server not ready yet) counted as a memory
     * rescue: reboot, and after two in a row the frame paused rendering
     * blaming "exhausted PSRAM". Seen in the field on a C3. */
    if (heap_caps_get_total_size(MALLOC_CAP_SPIRAM) == 0) {
        return;
    }
    size_t free_psram = heap_caps_get_free_size(MALLOC_CAP_SPIRAM | MALLOC_CAP_8BIT);
    if (free_psram >= FOS_RENDER_RECOVERY_MIN_PSRAM) {
        return; /* memory came back; nothing to recover from */
    }
    s_render_recovery_restarts += 1;
    ESP_LOGE(TAG, "render failed and PSRAM did not recover (%u bytes free); "
                  "restarting so the frame can render and reconnect",
             (unsigned)free_psram);
    /* Escaped and bounded: a scene name is user-controlled and goes into a
     * JSON log line that the cloud parses. */
    char scene_esc[128];
    fos_json_escape(scene_name ? scene_name : "", scene_esc, sizeof(scene_esc));
    char line[320];
    snprintf(line, sizeof(line),
             "{\"event\":\"render:recover\",\"source\":\"esp32\","
             "\"status\":\"restarting\",\"reason\":\"psram-exhausted\","
             "\"freePsram\":%u,\"sceneName\":\"%s\"}",
             (unsigned)free_psram, scene_esc);
    frameos_nim_log_hook(line);
    frameos_nim_flush_logs();
    /* Give the log upload and any USB reader a moment before the reset. */
    vTaskDelay(pdMS_TO_TICKS(1500));
    fos_restart_notice("Restarting...");
    esp_restart();
}

static void log_render_skipped(const char *reason, int battery_pct)
{
    fos_config_t *config = fos_config();
    int width = fos_display_present() ? fos_display_width() : 800;
    int height = fos_display_present() ? fos_display_height() : 480;
    fos_pixel_format_t format = fos_display_present() ? fos_display_format() : FOS_PIXEL_1BPP;
    size_t buf_len = fos_display_present() ? fos_display_buffer_size()
                                           : (((size_t)width + 7u) / 8u) * (size_t)height;
    bool local_render = renders_locally(config);
    const char *mode = local_render ? "local" : "remote";
    char scene_id[128];
    char scene_name[128];
    char reason_buf[96];
    current_scene_details(scene_id, sizeof(scene_id), scene_name, sizeof(scene_name));
    if (battery_pct >= 0) {
        snprintf(reason_buf, sizeof(reason_buf), "%s:%d%%", reason ? reason : "battery", battery_pct);
    } else {
        snprintf(reason_buf, sizeof(reason_buf), "%s", reason ? reason : "");
    }
    log_render_event("render:skipped", scene_id, scene_name, "skipped", "guard",
                     mode, "none", reason_buf, s_render_count + 1, 0, width,
                     height, format, buf_len, ESP_OK);
    frameos_nim_flush_logs();
}

/* Local minus UTC at `utc`, as the schedule reads it: the configured zone
 * (DST-aware) beats the flat offset a provider pushed. */
static int local_offset_minutes_at(int64_t utc)
{
    return fos_tz_active() ? fos_tz_offset_minutes((time_t)utc) : fos_schedule_utc_offset_minutes();
}

/* How long to wait before the next render, in milliseconds.
 *
 * wake_schedule + a synced clock → align to the LOCAL clock's interval
 * boundaries (a 1h frame wakes at the top of the hour, a 5min frame on
 * :00/:05/..., a daily one at local midnight — fos_wake.h), which is what
 * makes clock faces tick on time. Otherwise an interval from `due_at_us`,
 * when this pass's render was due (the pass's start when nothing scheduled
 * it), so the time spent since (boot + Wi-Fi + render) comes off and the
 * period stays the interval instead of drifting by it. A deep sleep rounds
 * this up to whole seconds; an awake wait keeps the milliseconds: in whole
 * seconds a one-second clock whose render took half of one waited a whole
 * second after it, and showed every other second. */
static uint32_t compute_sleep_ms(uint32_t interval, int64_t due_at_us)
{
    fos_config_t *config = fos_config();
    if (interval == 0) interval = 1;
    int64_t left_ms = -1;
    if (config->wake_schedule && fos_wifi_time_synced()) {
        struct timeval now;
        gettimeofday(&now, NULL);
        if (now.tv_sec > 1000000000) { /* clock actually set, not 1970 */
            left_ms = fos_wake_aligned_sleep_ms((int64_t)now.tv_sec * 1000 + now.tv_usec / 1000, interval,
                                                local_offset_minutes_at);
        }
    }
    if (left_ms < 0) {
        left_ms = (int64_t)interval * 1000 - (esp_timer_get_time() - due_at_us) / 1000;
    }
    if (left_ms < 1) return 1;
    return left_ms > (int64_t)UINT32_MAX ? UINT32_MAX : (uint32_t)left_ms;
}

/* ------------------------------------------------------- animation mode */

/* A scene below a one-second interval on an LCD (fos_animation.h). */
static fos_animation_t s_anim;
/* The nextSleep the last render here asked for, -1 for none (render task's). */
static double s_asked_next_s = -1.0;

/* Whether this frame's picture goes to the backend (fos_animation.h): while
 * an animation runs, once per scene. */
static bool picture_push_wanted(const char *scene_id)
{
    return fos_animation_push_wanted(
        s_anim.active, scene_key(scene_id) == __atomic_load_n(&s_pushed_scene_key, __ATOMIC_RELAXED));
}
static esp_timer_handle_t s_frame_timer = NULL;
static bool s_quiet = false;
/* Somebody asked for a render while an animation ran (a cloud or HTTP
 * render, a scene switch): that frame logs in full, so its render:done and
 * the cloud's render announce do not wait for the next ten seconds. */
static bool s_loud_next = false; /* declared above render_once */
/* The pass about to start renders because the scene asked (SCENE_RENDER_BIT)
 * and nothing else did: a frame of a burst (fos_animation.h). */
static bool s_scene_render = false;
/* The wait that ended just now delivered what was queued on a fast panel:
 * the pass it starts does not look again. Moves that came meanwhile (a finger
 * reports every 10 ms, a move's handler takes ~9 ms on an ESP32-S3) wait,
 * folded into one, for the next frame: delivered at the pass's start as
 * well, every frame of a drag ran two moves' handlers. */
static bool s_input_served = false;
/* Right before esp_deep_sleep: the chips the firmware powered up at boot and
 * the PMIC keeps powered through the ESP32's sleep go dark — the
 * PhotoPainter's panel supply, its audio codec and microphone ADC (bias and
 * all), the speaker amplifier held off, the accelerometer (the Sticky's, the
 * AMOLED 1.75's) in power-down. Every step is undone by the next boot's
 * normal init.
 * On the PhotoPainter (schematic): DCDC1 is VCC3V3 for the ESP32, TF card,
 * clock and sensor; ALDO4 is EPD_VCC, the panel and its booster, cut here;
 * ALDO3 is Audio_VCC, the ES8311 / ES7210 and microphones — powered down by
 * register rather than cut, as their I2C pins share the always-on bus and an
 * unpowered chip would be fed through them; the NS4150B amplifier sits on
 * VSYS with its CTRL (GPIO7) pulled down, held low besides. */
static void deep_sleep_power_down(void)
{
    fos_codec_sleep();
    fos_imu_sleep();
    fos_frontlight_sleep();
    esp_err_t err = fos_display_prepare_deep_sleep();
    if (err != ESP_OK && err != ESP_ERR_NOT_SUPPORTED) {
        ESP_LOGW(TAG, "deep sleep: panel supply stayed on: %s", esp_err_to_name(err));
    }
}

/* The pass-start power decision, kept between the once-a-second passes that
 * make it while animating. */

static bool s_pass_battery_critical = false;
static bool s_pass_deep_sleep = false;
/* The pass would deep-sleep but for a press or tap in the last
 * `awake_input` seconds: its wait ends when that window does. */
static bool s_pass_sleep_held_by_input = false;
/* The pass would deep-sleep but for a sound playing or a recording: it waits
 * the scene's own interval, and its wait ends when the sound does. */
static bool s_pass_sleep_held_by_sound = false;
/* What the last pass knew of the power source: 1 USB, 0 the cell, -1 not known. */
static int s_pass_usb_power = -1;

/* The charger, where the board has one (fos_charger.c), else the fuel gauge's
 * current (the reTerminal Sticky, fos_gauge_on_input): USB in means not on battery,
 * whatever the divider reads of a charging cell. False when neither says. */
static int s_gauge_ma = 0; /* the last reading's: negative is out of the cell */
static bool power_source_read(fos_charger_status_t *charger)
{
    s_gauge_ma = 0;
    if (fos_charger_present() && fos_charger_read(charger) == ESP_OK) {
        s_battery_charging = charger->charging;
        return true;
    }
    fos_gauge_status_t gauge;
    if (fos_gauge_present() && fos_gauge_read(&gauge) == ESP_OK && gauge.present) {
        memset(charger, 0, sizeof(*charger));
        charger->usb_power = gauge_on_input(&gauge);
        charger->charging = gauge.charging;
        charger->charge_done = gauge.full;
        s_gauge_ma = gauge.current_ma;
        s_battery_charging = gauge.charging;
        return true;
    }
    return false;
}

/* USB came out during an idle wait, on a frame that sleeps on battery: the
 * power is only read on a pass, and an idle frame's next one was the scene's
 * next render, an hour away on Form showcase, so an unplugged Sticky stayed
 * up on its cell (2026-11-23). Two I2C reads every 5 s. On the way it notes
 * what the cell gives while the frame waits, where a gauge measures it, lets
 * the radio follow the cable on a frame that stays awake, and has a picture
 * that says whether it charges drawn again when that changed. */
static bool usb_left_while_waiting(const fos_config_t *config)
{
    static int64_t s_checked_us = 0;
    if (s_pass_usb_power < 0 || input_hold_on()) return false;
    int64_t now_us = esp_timer_get_time();
    if (now_us - s_checked_us < 5000000) return false;
    s_checked_us = now_us;
    fos_charger_status_t charger;
    if (!power_source_read(&charger)) return false;
    s_idle_draw_ma = !charger.usb_power && s_gauge_ma < 0 ? -s_gauge_ma : 0;
    fos_wifi_set_on_battery(!charger.usb_power);
    if (s_charging_told != FOS_CHARGING_NOT_ASKED && s_charging_told != s_battery_charging) fos_client_render_now();
    /* A locked screen sleeps on the cell whatever the setting says
     * (fos_power_decide). */
    return (config->deep_sleep_on_battery || fos_screen_locked) && s_pass_usb_power == 1 && !charger.usb_power;
}
static int s_pass_battery_pct = -1;

static void frame_timer_fired(void *arg)
{
    (void)arg;
    if (s_events) xEventGroupSetBits(s_events, FRAME_DUE_BIT);
}

static void set_quiet(bool quiet)
{
    if (quiet == s_quiet) return;
    s_quiet = quiet;
    frameos_nim_set_quiet(quiet);
}

/* `render:animation`: a start, the frames since the last full log (`running`,
 * once every FOS_ANIMATION_LOG_US, before the frame that logs), or a stop. */
static void log_animation(const char *status, bool logged_frame)
{
    fos_animation_stats_t stats;
    bool any = fos_animation_take_stats(&s_anim, esp_timer_get_time(), logged_frame, &stats);
    char line[320];
    if (strcmp(status, "start") == 0) {
        snprintf(line, sizeof(line),
                 "{\"event\":\"render:animation\",\"source\":\"esp32\",\"status\":\"start\","
                 "\"periodMs\":%lu}",
                 (unsigned long)((s_anim.period_us + 500) / 1000));
    } else if (any) {
        /* What an animation costs in memory, beside how fast it runs: the
         * interpreters it keeps between frames, and what is left. */
        snprintf(line, sizeof(line),
                 "{\"event\":\"render:animation\",\"source\":\"esp32\",\"status\":\"%s\","
                 "\"frames\":%lu,\"seconds\":%.1f,\"fps\":%lu.%lu,\"avgMs\":%lu,\"maxMs\":%lu,"
                 "\"periodMs\":%lu,\"dropped\":%lu,\"jsKB\":%u,\"freePsramKB\":%u,\"largestPsramKB\":%u}",
                 status, (unsigned long)stats.frames, (double)stats.window_us / 1000000.0,
                 (unsigned long)(stats.fps_x10 / 10), (unsigned long)(stats.fps_x10 % 10),
                 (unsigned long)stats.avg_ms, (unsigned long)stats.max_ms,
                 (unsigned long)stats.period_ms, renders_dropped_since(),
                 (unsigned)(frameos_nim_js_runtime_bytes() / 1024),
                 (unsigned)(heap_caps_get_free_size(MALLOC_CAP_SPIRAM | MALLOC_CAP_8BIT) / 1024),
                 psram_largest_kb_for_log());
    } else if (strcmp(status, "stop") == 0) {
        snprintf(line, sizeof(line),
                 "{\"event\":\"render:animation\",\"source\":\"esp32\",\"status\":\"stop\"}");
    } else {
        return;
    }
    frameos_nim_log_hook(line);
}

/* A burst (fos_animation.h) a second over: `render:burst` with its frames,
 * and, when its last frame was quiet, the cloud's render announce and the
 * backend push that frame skipped, so neither keeps an older picture. */
static void finish_burst(void)
{
    fos_animation_stats_t stats;
    bool owed = false;
    if (!fos_animation_burst_end(&s_anim, esp_timer_get_time(), &stats, &owed)) return;
    char line[256];
    snprintf(line, sizeof(line),
             "{\"event\":\"render:burst\",\"source\":\"esp32\",\"frames\":%lu,\"seconds\":%.1f,"
             "\"fps\":%lu.%lu,\"avgMs\":%lu,\"maxMs\":%lu,\"dropped\":%lu}",
             (unsigned long)stats.frames, (double)stats.window_us / 1000000.0,
             (unsigned long)(stats.fps_x10 / 10), (unsigned long)(stats.fps_x10 % 10),
             (unsigned long)stats.avg_ms, (unsigned long)stats.max_ms, renders_dropped_since());
    frameos_nim_log_hook(line);
    if (owed) {
        char scene_id[128];
        char scene_name[128];
        current_scene_details(scene_id, sizeof(scene_id), scene_name, sizeof(scene_name));
        fos_cloud_announce_render(scene_id);
        if (!picture_push_wanted(scene_id)) {
            /* this animation's picture is on the backend already */
        } else if (s_link_on) {
            link_publish_picture(scene_id);
        } else if (!input_hold_on()) {
            push_image_to_backend(scene_id);
        }
    }
    if (!s_link_on && !input_hold_on()) frameos_nim_flush_logs();
}

/* A touch or a key while the held work runs: it goes first, and the work
 * starts over at the next quiet. */
static bool input_takes_over(void)
{
    if (!input_queued()) return false;
    fos_input_hold_note(&s_input_hold, esp_timer_get_time());
    return true;
}

/* What the input hold put off, once. One round trip at a time, so a tap waits
 * for one at the most. */
/* The greys a tapping session drew as a halftone, from the canvas as it is:
 * the scene is not run again for this. `fast`: what the check after a tap's
 * waveform found outside its render's box (fos_display_followup_due), in the
 * tap's own waveform. */
static void settle_panel(bool fast)
{
    uint8_t *buf = NULL;
    size_t len = 0;
    if (frameos_nim_repack_alloc(&buf, &len, (int)fos_display_format()) != 0 || !buf) return;
    bool partial = false;
    /* The canvas as the last update left it: nothing new in it. */
    fos_display_hint_damage(0, 0, 0, 0);
    esp_err_t err = fos_display_update(buf, len, true, fast, &partial);
    if (err != ESP_OK) ESP_LOGW(TAG, "settling the panel failed: %s", esp_err_to_name(err));
    fos_framebuffer_release(buf);
}

/* The stock refresh an experimental waveform owes (docs/epaper-waveforms.md
 * "What the driver does"): the picture on the glass again, with the panel's
 * own waveform. Not the answer to anything: the panel has had nothing new to
 * draw, and nobody has touched the frame, for the options' quiet. Returns
 * the milliseconds until one is due (UINT32_MAX: none is owed, or it has
 * just been handed to the panel). */
static uint32_t stock_refresh_if_quiet(void)
{
    uint32_t wait_ms = fos_display_stock_wait_ms(esp_timer_get_time(), s_last_input_us);
    if (wait_ms != 0) return wait_ms;
    esp_err_t err = fos_display_stock_refresh();
    if (err != ESP_OK) ESP_LOGW(TAG, "the waveform's stock refresh failed: %s", esp_err_to_name(err));
    return UINT32_MAX;
}

static void run_held_network(const fos_config_t *config)
{
    if (s_link_on) {
        /* The round trips are the link task's; only what it found is left. */
        serve_link(config);
        return;
    }
    while (frameos_nim_flush_log_batch()) {
        if (input_takes_over()) return;
    }
    if (input_takes_over()) return;
    fos_scenes_sync(false);
    if (input_takes_over()) return;
    fos_settings_sync(false);
    if (input_takes_over()) return;
    if (fos_commands_sync() && renders_locally(config)) {
        fos_scenes_apply_pending_selection();
    }
    if (input_takes_over()) return;
    char scene_id[128];
    char scene_name[128];
    current_scene_details(scene_id, sizeof(scene_id), scene_name, sizeof(scene_name));
    push_image_to_backend(scene_id);
}

/* The wait between two frames of an animation. What arrives meanwhile is
 * served the way the ordinary wait below serves it: a press or a touch goes
 * to the scene, a command pull runs, the schedule ticks, and a render asked
 * for makes the next frame one that logs in full. A frame slower than the
 * interval waits for nothing, but the signals are read all the same. A voice
 * session's hold keeps the panel until its release (whose render carries the
 * notice). Returns when the next frame is due. */
static void animation_wait(fos_config_t *config, int64_t wait_us)
{
    const EventBits_t signals = RENDER_NOW_BIT | INPUT_EVENTS_BIT | COMMANDS_BIT | RELEASE_BIT | SCENE_RENDER_BIT |
                                LINK_BIT | RESTART_NOTICE_BIT;
    bool armed = false;
    if (wait_us > 0 && s_frame_timer) {
        esp_timer_stop(s_frame_timer);
        xEventGroupClearBits(s_events, FRAME_DUE_BIT);
        armed = esp_timer_start_once(s_frame_timer, (uint64_t)wait_us) == ESP_OK;
    }
    while (true) {
        /* The pulses that settle the last frame (the pulse waveform), while
         * the next one is not due: a tick apart. */
        fos_display_pulse_step();
        /* An animation whose picture stands still draws nothing, and the
         * panel is idle as in the wait below: the full refresh a long
         * stretch of voltages owes it comes in that quiet, its voltages go
         * down, and a stretch that ran too long ends in a full refresh
         * (fos_partial_refresh.h). Not under a finger, as there. */
        if (!fos_touch_finger_down() && !input_queued()) {
            stock_refresh_if_quiet();
            fos_display_park_if_idle(esp_timer_get_time());
        }
        TickType_t slice = fos_display_pulses_due() ? 1 : pdMS_TO_TICKS(armed ? 1000 : 100);
        EventBits_t bits = armed || render_held()
            ? xEventGroupWaitBits(s_events, signals | FRAME_DUE_BIT, pdTRUE, pdFALSE, slice)
            : xEventGroupClearBits(s_events, signals); /* the bits before the clear */
        if (bits & RESTART_NOTICE_BIT) serve_restart_notice();
        wait_brightness();
        bool nim = renders_locally(config);
        /* A nudge: the link task's pull while it has the round trips, this
         * task's otherwise and for the voice relay, whose release expects
         * what it queued in the very next render (serve_commands_nudge). */
        if ((bits & COMMANDS_BIT) && serve_commands_nudge() && nim) {
            fos_scenes_apply_pending_selection();
        }
        if (bits & LINK_BIT) serve_link(config);
        if (nim) {
            process_input_events();
            deliver_deferred_events();
            fos_schedule_tick();
            /* A frame asked for by what was just delivered: now, not after
             * the next wait, which would deliver the next move first. */
            bits |= xEventGroupClearBits(s_events, SCENE_RENDER_BIT) & SCENE_RENDER_BIT;
        }
        if (bits & RENDER_NOW_BIT) s_loud_next = true;
        bool due = !armed || (bits & (FRAME_DUE_BIT | RENDER_NOW_BIT | SCENE_RENDER_BIT)) != 0 ||
                   (nim && frameos_nim_render_requested()) ||
                   fos_animation_wait_us(&s_anim, esp_timer_get_time()) == 0;
        if (due && !render_held()) {
            s_input_served = nim && fos_display_fast();
            break;
        }
    }
    if (armed) esp_timer_stop(s_frame_timer);
}

/* Rendered on the server, at the start of a pass (docs/server-rendering.md
 * "Keys, touch and the schedule"): what a scene here would have heard goes
 * into the relay (fos_events.c relays it) — the input queues, a schedule
 * entry come due, an event queued for the runtime before the switch to
 * remote — and a key or a finger still being timed is waited out, 10 s at
 * the most, so the pull carries decided input. The render task's. */
static void remote_input_pass(void)
{
    fos_events_deliver_deferred();
    process_input_events();
    /* A press over HTTP holds the slow chores back and takes the fast
     * waveform, as the glass's own does (process_input_events). */
    if (__atomic_exchange_n(&s_http_press_seen, false, __ATOMIC_RELAXED) && hold_applies()) {
        note_input_awake();
        fos_input_hold_note(&s_input_hold, s_last_input_us);
    }
    fos_schedule_tick();
    if (s_relay.count == 0) return;
    int64_t start = esp_timer_get_time();
    while (remote_input_undecided() && esp_timer_get_time() - start < FOS_RELAY_SETTLE_MAX_US) {
        vTaskDelay(pdMS_TO_TICKS(20));
        process_input_events();
    }
}

/* A timer wake of a sleeping touch e-paper board (fos_wake_wifi_plan): its
 * one picture before the next sleep wants the network, which joins in the
 * background meanwhile. Waited for here, on the first pass, so the runtime
 * and the scenes came up beside the join, and only until somebody touches
 * the glass or a key, or the sleep's own hold runs out: a timer wake used
 * to wait in main.c and then open the setup hotspot, which held a battery
 * frame awake until its network came back. */
static void wait_for_boot_join(void)
{
    int64_t start = esp_timer_get_time();
    const char *result = "timeout";
    while (true) {
        fos_wifi_state_t state = fos_wifi_state();
        if (state == FOS_WIFI_CONNECTED) {
            result = "joined";
            break;
        }
        if (state != FOS_WIFI_CONNECTING) {
            result = "off";
            break;
        }
        if (fos_touch_pending() || fos_touch_finger_down() || fos_buttons_pending() ||
            fos_events_deferred_pending()) {
            result = "input";
            break;
        }
        if (esp_timer_get_time() >= (int64_t)FOS_WIFI_JOIN_SLEEP_HOLD_SEC * 1000000LL) break;
        vTaskDelay(pdMS_TO_TICKS(50));
    }
    char line[112];
    snprintf(line, sizeof(line), "{\"event\":\"wifi:wait\",\"source\":\"esp32\",\"result\":\"%s\",\"ms\":%lld}",
             result, (long long)((esp_timer_get_time() - start) / 1000));
    frameos_nim_log_hook(line);
}

static void client_task(void *arg)
{
    fos_config_t *config = fos_config();
    /* Set when the sleep wait below broke early on an explicit render signal
     * (cloud/HTTP render verb, button, schedule tick, scene request): the
     * next pass must render even if the wake-check bookkeeping says the
     * scheduled render is not due yet. */
    bool force_render = false;
    /* When the last pass's wait ran out, uninterrupted: this pass's render was
     * due then, and the next one is an interval after that, not after this
     * pass began. Counted from each pass, a one-second clock came round every
     * 1.03 s and showed one second twice every half minute. 0 otherwise. */
    int64_t wait_ended_us = 0;
    xEventGroupWaitBits(s_events, START_RENDER_LOOP_BIT, pdFALSE, pdFALSE, portMAX_DELAY);
    {
        /* A button woke the chip: this pass renders, whatever the wake-check
         * bookkeeping says — the person pressing it wants to see something
         * happen, and the replayed press (fos_buttons_start) reaches the scene
         * on this same pass. Say why the frame is up either way: the
         * `bootup` event fires before the cloud session exists and is lost,
         * so this is the first line a wake leaves in cloud retention. */
        int wake_pin = -1;
        char wake_label[FOS_GPIO_BUTTON_LABEL_LEN] = "";
        char label_esc[FOS_GPIO_BUTTON_LABEL_LEN * 2];
        bool button_wake = fos_buttons_woke_by_button(&wake_pin, wake_label, sizeof(wake_label));
        /* It went to sleep locked: locked still (docs/buttons.md "The screen
         * lock"), as the rule of the frame's map it was locked by says, which
         * the dispatcher reads before this boot's first key reaches it.
         * Nothing is drawn for the wake: the glass kept the lock's picture,
         * and a key that does not unlock sends the frame back to sleep. */
        int lock_rule = -1;
        const bool slept_locked = fos_screen_lock_kept(&lock_rule);
        bool woke_locked = slept_locked;
        if (woke_locked) {
            if (renders_locally(config)) {
                frameos_nim_set_event_map(config->event_map);
                frameos_nim_restore_lock(lock_rule, fos_touch_woke_chip());
            }
            /* Not when the rule it was locked by is in the map no more:
             * nothing at the frame would unlock it, and it wakes unlocked. */
            woke_locked = fos_screen_locked;
            s_lock_changed = false;
            if (!woke_locked) {
                /* Its light, which the boot left to the lock (main.c). And
                 * its scene, below: the glass has the lock's picture, and
                 * the render the sleep was counting to is a day away. */
                fos_frontlight_apply();
            } else if (fos_touch_woke_chip()) {
                /* A glass is armed only for a lock no key by its name
                 * undoes: a swipe, a motion, a key by its role. The touch
                 * that woke the chip was over before anything could read
                 * it, so the frame waits a few seconds for the gesture to
                 * be made again, where it would sleep at once. */
                fos_client_keep_awake_ms(FOS_LOCK_MARKS_AWAKE_SEC * 1000);
            }
        }
        force_render = !woke_locked && (button_wake || slept_locked);
        if (button_wake || fos_touch_woke_chip()) note_input_awake();
        fos_json_escape(wake_label, label_esc, sizeof(label_esc));
        /* Read and cleared at every boot; said after a panic only (a power cycle
         * may leave RTC memory as it was). */
        const char *panic_note = fos_panic_note_take();
        esp_reset_reason_t reset = esp_reset_reason();
        if (reset != ESP_RST_PANIC && reset != ESP_RST_INT_WDT && reset != ESP_RST_TASK_WDT) panic_note = "";
        char line[448];
        if (button_wake) {
            /* `mask`: every pad the wake reported low. One bit, and the pin
             * is beyond dispute; a label dispute (E1004, 2026-10-12: "I
             * pressed right, it says refresh") is then about the preset. */
            snprintf(line, sizeof(line),
                     "{\"event\":\"wake\",\"source\":\"esp32\",\"cause\":\"button\","
                     "\"pin\":%d,\"label\":\"%s\",\"mask\":\"0x%llx\"}", wake_pin, label_esc,
                     (unsigned long long)fos_buttons_wake_mask());
        } else {
            snprintf(line, sizeof(line),
                     "{\"event\":\"wake\",\"source\":\"esp32\",\"cause\":\"%s\"%s}",
                     wake_cause_name(), panic_note);
        }
        frameos_nim_log_hook(line);
        /* The verdict of an OTA that restarted the chip before its line
         * could leave (the early-boot updater runs before the uploads
         * exist): logged again now, so the control plane's row ends in
         * `verified` → done, or in the error the device saw. */
        fos_ota_replay_last_line();
        /* The RTC due date is only meaningful across a deep sleep: after an
         * OTA, an OOM restart or a power cycle the panel may show anything,
         * so the first pass renders whatever the old bookkeeping said. */
        if (esp_reset_reason() != ESP_RST_DEEPSLEEP) {
            s_next_render_due = 0;
        }
    }
    bool portal_screen_shown = false;
    while (true) {
        /* The provisioning portal owns the panel: its screen carries the
         * hotspot name and passphrase, and the first scene render painted
         * straight over it (2026-09-04, E1002 showed the word clock while
         * the owner was looking for the hotspot details). Hold here until
         * the stored network answers — on_portal_exit renders — or the
         * portal is left for good. Signals that arrive meanwhile (a button,
         * a schedule tick) are honoured by the pass after that. */
        if (fos_wifi_state() == FOS_WIFI_PORTAL) {
            if (!portal_screen_shown) {
                portal_screen_shown = true;
                show_portal_screen();
            }
            /* No scene renders before the portal ends: the boot's sweep, put
             * off for the first picture, goes now, so the slot files no index
             * names are spares for what a setup sends over USB (the browser
             * flasher's batches ran out of slots on a board whose /state held
             * an earlier set's). Nothing holds a scene file yet. */
            if (!s_render_parked) fos_scenes_first_render_done();
            s_render_parked = true;
            vTaskDelay(pdMS_TO_TICKS(1000));
            continue;
        }
        s_render_parked = false;
        portal_screen_shown = false;
        if (s_join_first) {
            s_join_first = false;
            /* The stored scene loads while Wi-Fi joins: reading it off /state
             * and parsing it needs no network, and was 1.2 s after a 2.5 s
             * join on every timer wake of the reTerminal Sticky (2026-11-28).
             * The pass below still pulls and applies a newer set. */
            if (renders_locally(config)) fos_scenes_apply_pending();
            wait_for_boot_join();
        }
        /* A board without PSRAM holds one TLS session at a time
         * (fos_checkin.h): a cloud check-in still open from the last pass's
         * wait closes before this pass's pulls open theirs. */
        fos_cloud_checkin_end(FOS_CHECKIN_CLOSE_WAIT_MS);
        int64_t cycle_start = esp_timer_get_time();
        s_tl_pass_us = cycle_start;
        int64_t due_at_us = wait_ended_us ? wait_ended_us : cycle_start;
        wait_ended_us = 0;
        /* Animation mode (fos_animation.h): the pulls, the sensors and the
         * settings pushes below run once a second, not once a frame. Outside
         * animation every pass does them. */
        bool housekeeping = fos_animation_housekeeping_due(&s_anim, cycle_start);
        /* A frame the scene asked for after a touch, on a panel that shows it
         * at once or in a partial update: its picture first, the backend
         * pulls after it (below). On
         * a backend-managed frame the scenes ETag GET, the settings GET and
         * the commands POST are three round trips on this task, and they ran
         * in front of every isolated tap's render (docs/perf-todo.md). A
         * command that arrives with the tap lands one frame later. */
        bool pulls_after_render = housekeeping && force_render && s_scene_render &&
                                  (fos_display_fast() || fos_display_supports_partial());
        /* A boot that draws before the network does so on its first pass
         * too: the scenes, settings and commands pulls (three round trips,
         * and the join they wait on) went in front of the picture a tap
         * woke a sleeping Sticky for (2026-11-23: ~11 s to its first render
         * with Wi-Fi in the background). */
        if (housekeeping && s_render_first && s_render_attempts == 0) pulls_after_render = true;
        bool held_for_input = input_hold_on();

        /* First pass of a boot on a cloud-managed frame: the commands that
         * waited out the sleep (a scene switch, a scenes push, a state) are
         * delivered right after the session's ready frame, and the backend
         * equivalent below (fos_commands_sync) already runs before the
         * render for the same reason. Without this the pass rendered the
         * old scene while the socket came up, then rendered again. Not on a
         * boot that draws first (a touch board): its picture does not wait
         * up to 20 s for the socket, and what the socket brings renders. */
        bool cloud_socket_waited_out = false;
        if (s_render_attempts == 0 && !s_render_paused_for_memory && !s_render_first &&
            renders_locally(config) &&
            fos_cloud_state() == FOS_CLOUD_ENROLLED &&
            fos_wifi_state() == FOS_WIFI_CONNECTED) {
            int64_t wait_start = esp_timer_get_time();
            int announced = -1;
            bool drained = fos_cloud_wait_initial_commands(FOS_CLOUD_BOOT_COMMANDS_WAIT_MS,
                                                           &announced);
            cloud_socket_waited_out = !drained && !fos_cloud_ws_connected();
            char line[160];
            snprintf(line, sizeof(line),
                     "{\"event\":\"cloud:boot_commands\",\"source\":\"esp32\","
                     "\"status\":\"%s\",\"pending\":%d,\"waitedMs\":%lld}",
                     drained ? "drained" : fos_cloud_ws_connected() ? "timeout" : "no_session",
                     announced, (long long)((esp_timer_get_time() - wait_start) / 1000));
            frameos_nim_log_hook(line);
        }

        /* Where this pass's backend round trips run, decided BEFORE the
         * pulls below make them. It used to be decided only at the end of the
         * housekeeping, after them, so the pass after a boot's first render
         * still saw the first pass's "not yet" (render_attempts was 0 then)
         * and made all three on this task: a scene selected then waited
         * ~18 s for the scenes pull, its render ~30 s more for the settings
         * and commands pulls, on a frame whose backend did not answer
         * (reTerminal Sticky, the hardware bench, 2026-11-15). The deep-sleep
         * decision is last pass's; the end of the housekeeping decides again
         * with this pass's and hands the round trips back before a sleep. */
        if (housekeeping) {
            bool link_was_on = s_link_on;
            s_link_on = fos_backend_link_on(s_link_task != NULL, s_pass_deep_sleep, s_render_attempts);
            if (link_was_on && !s_link_on) link_hand_back(config);
        }

        /* Interpreted scenes: pick up backend changes and any payload
         * pushed over HTTP/console since the last pass. Both touch the Nim
         * runtime, so they only ever run here on the render task. */
        /* The rotation the picture is drawn at: the frame's, or with
         * auto-rotate the way it stands (fos_rotation.c). Every pass, before
         * its render, and only a compare when nothing turned. */
        fos_rotation_apply();
        if (renders_locally(config)) {
            if (housekeeping && !pulls_after_render && !held_for_input) pass_scenes_sync();
            fos_scenes_apply_pending();
            /* A touch board with no network saved and no scene: its first
             * picture is the frame page, where it joins one, not a status
             * screen that says to swipe for it. */
            if (s_frame_page_first) {
                s_frame_page_first = false;
                if (fos_scenes_loaded() == 0 && fos_config_frame_page_offered()) {
                    fos_events_dispatch(FOS_ORIGIN_SYSTEM, "sceneSettings", "{\"page\":\"frame\"}");
                }
            }
            /* Scene events from HTTP, the cloud or the console since the last
             * look (fos_events_defer): to the scene now, before this pass
             * renders, and the render shows them — as the scene's own render
             * when nothing else forced this pass. Before the queued switch
             * is applied: a `setCurrentScene` with state leaves that state
             * pending here, and the switch opens the scene with it. A locked
             * screen draws for one only when the dispatcher asks (a render
             * from outside, the unlock, the lock's marks): an event the lock
             * stops is no reason to draw the lock's picture again. */
            if (deliver_deferred_events() && !force_render && !fos_screen_locked) {
                force_render = true;
                s_scene_render = true;
            }
            /* The wall-clock schedule, on every pass: a frame that deep-sleeps
             * reaches none of the waits that tick it, so its entries were
             * stored at every wake and never fired. The minutes the sleep
             * covered catch up here (fos_schedule.c keeps its cursor through
             * the sleep), before the queued switch is applied: an entry's
             * setCurrentScene only queues one, and applied after it this
             * pass drew the scene being left, then held the sleep for a
             * second pass and a second refresh. A check-in wake draws what
             * fired; a locked screen only a switch (as above: its wakes are
             * its keys, and a refresh for each would be the lock's picture
             * again). Rendered on the server, remote_input_pass ticks. */
            if (fos_schedule_tick() && !fos_screen_locked) force_render = true;
            fos_scenes_apply_pending_selection();
            if (!s_input_served) process_input_events();
            s_input_served = false;
            /* A press that dispatched `setCurrentScene` (a scene's next/prev
             * button) only queued the switch. Apply it now, so this pass
             * renders the scene it asked for: after a button wake the frame
             * renders once and goes back to deep sleep, which loses the
             * queue. */
            fos_scenes_apply_pending_selection();
            /* A key's render on a slow panel: after the keys go quiet. */
            if (force_render) key_gather_wait();
        } else {
            /* Rendered on the server: keys, the glass, the schedule and the
             * frame's HTTP API go to the plane with this pass's pull, which
             * a check-in wake makes too when they brought something. */
            remote_input_pass();
            if (relay_unsent()) force_render = true;
        }

        /* The once-a-second work while animating starts here and ends with
         * the power decision. */
        if (housekeeping) {
            if (!pulls_after_render && !held_for_input) {
                /* Live settings: pick up backend-side interval/name/render-mode
                 * changes without a rebuild. ETag'd, so steady state is a 304. */
                pass_settings_sync();
                /* The backend's command queue — what the workspace asked for while
                 * this frame slept (a scene switch, a state, a render, an update) —
                 * before the render, so a switch lands in THIS pass's render instead
                 * of costing a second panel refresh. */
                if (pass_commands_sync() && renders_locally(config)) {
                    fos_scenes_apply_pending_selection();
                }
            }
            /* A zone name with no tzdata slice yet (console `set time_zone`,
             * an older provider): one fetch from tz.frameos.net, rate-limited. */
            fos_tz_resolve_pending();

            /* A console `set spill_force` may have changed it since last pass. */
            fos_nim_http_set_spill_force_bytes(config->http_spill_force_bytes);
            /* Same for `set debug`: the per-node memory profile is meant to be
             * switched on over the console mid-flight, without a rebuild. */
            frameos_nim_set_debug(config->debug_logging ? 1 : 0);
            /* Fallback fit for consumers without their own placement — settings
             * sync, cloud set_settings and the console all write it live. */
            frameos_nim_set_scaling_mode(config->scaling_mode);
            /* What JSX from .tsx/.jsx apps is laid out for (0 = automatic),
             * the same way: the apps read it off the config every render. */
            frameos_nim_set_render_scale(config->render_scale_milli / 1000.0);
            /* The colours block (automatic fit switch, frame-wide correction):
             * same contract, the Nim side re-parses only when the text changed. */
            frameos_nim_set_colors(config->colors);
            frameos_nim_set_palette(config->palette);
            /* The frame's button bindings (docs/events.md "Event map"), the same
             * way: the dispatcher reads them off its config on the next press. */
            frameos_nim_set_event_map(config->event_map);
            /* Same contract for the zone name: live, one string per pass. */
            frameos_nim_set_time_zone(config->time_zone);

            /* Battery guardrail: when the cell is nearly empty, skip the (costly)
             * render + panel refresh and sleep long so a low battery can't keep
             * cycling the display down to a damaging voltage. Two bursts a
             * moment apart, the higher one wins (a radio burst can only sag a
             * reading, never inflate it); fos_power_decide then weighs it
             * against the state carried in RTC memory — see fos_power.h for the
             * log this replays. */
            /* A pass that answers somebody (a tap, a key, an event) reuses a
             * reading up to ten minutes old: the two samples and the gap between
             * them, then the charger and the gauge over I2C, were 65-80 ms in
             * front of every tap's render on the reTerminal Sticky (2026-11-21). */
            static int64_t s_power_read_us = 0;
            static int s_power_mv = 0, s_power_pct = -1;
            static bool s_power_charger_known = false;
            static fos_charger_status_t s_power_charger;
            int64_t power_now_us = esp_timer_get_time();
            bool answering = input_hold_on() || s_asked_us > s_render_began_us;
            bool steady = fos_animation_steady(&s_anim, power_now_us);
            int64_t power_age_us = s_power_read_us != 0 ? power_now_us - s_power_read_us : INT64_MAX;
            bool power_reused = (answering && power_age_us < FOS_POWER_READING_REUSE_US) ||
                                (steady && power_age_us < FOS_POWER_READING_STEADY_REUSE_US);
            int battery_pct = -1, battery_mv = 0;
            fos_charger_status_t charger;
            bool charger_known;
            if (power_reused) {
                battery_mv = s_power_mv;
                battery_pct = s_power_pct;
                charger = s_power_charger;
                charger_known = s_power_charger_known;
            } else {
                if (fos_battery_present()) {
                    fos_battery_read(&battery_mv, &battery_pct);
                    vTaskDelay(pdMS_TO_TICKS(FOS_BATTERY_RESAMPLE_GAP_MS));
                    int again_mv = 0, again_pct = -1;
                    fos_battery_read(&again_mv, &again_pct);
                    if (again_mv > battery_mv) {
                        battery_mv = again_mv;
                        battery_pct = again_pct;
                    }
                }
                charger_known = power_source_read(&charger);
                s_power_read_us = power_now_us;
                s_power_mv = battery_mv;
                s_power_pct = battery_pct;
                s_power_charger = charger;
                s_power_charger_known = charger_known;
            }
            /* A clock write SNTP could not land yet (fos_rtc.c). */
            fos_rtc_retry_pending();
            fos_power_input_t power_in = {
                .mv = battery_mv,
                .deep_sleep = config->deep_sleep,
                .deep_sleep_on_battery = config->deep_sleep_on_battery,
                .usb_power = charger_known ? (charger.usb_power ? 1 : 0) : -1,
                .locked = fos_screen_locked,
            };
            fos_power_decision_t power;
            fos_power_decide(&power_in, &s_power_state, &power);
            bool battery_critical = power.critical;
            /* Someone has the frame in hand: the cable just came out (the last
             * pass had USB), or its key switched it on (a cold boot on the
             * cell). They are likely to use it within the minute, so it
             * counts as a tap: up for `awake_input`, not asleep the moment
             * it is unplugged (2026-11-23). */
            if (power_in.usb_power == 0 &&
                (s_pass_usb_power == 1 || (s_pass_usb_power == -1 && esp_reset_reason() == ESP_RST_POWERON))) {
                note_input_awake();
            }
            /* A frame someone is using is an awake frame, its interpreters
             * and its partial updates too. A cell that is nearly flat still
             * goes to sleep. */
            /* A sound playing or a recording keeps it awake too
             * (docs/audio.md "ESP32"): a deep sleep would end them. Said
             * once when it starts holding and once when it lets go. */
            static bool s_sound_held = false;
            bool sounding = fos_player_keeps_awake() || fos_record_active();
            if (sounding != s_sound_held && power.deep_sleep) {
                frameos_nim_log_hook(sounding ? "{\"event\":\"sound:awake\",\"source\":\"esp32\",\"held\":true}"
                                              : "{\"event\":\"sound:awake\",\"source\":\"esp32\",\"held\":false}");
                s_sound_held = sounding;
            }
            /* The recording mark never sleeps on the glass: a pass takes it
             * off first (serve_record_mark). */
            bool mark_owed = s_mark_on_glass && !fos_mic_active();
            if (mark_owed) fos_client_render_now();
            bool deep_sleep_now =
                power.deep_sleep && (power.critical || (!input_keeps_awake() && !sounding && !mark_owed));
            /* (A locked screen has no input that keeps it awake: it sleeps
             * the moment its lock's picture is drawn.) */
            /* Say what this pass decided and from what: the one line that tells
             * "deep sleep silently off" from "the owner switched it off". Only
             * where it can say something — a stay-connected frame without a
             * cell would just repeat "off" every interval. In a steady run (an
             * animation, a burst, a fast loop: a pass a second) only when what
             * it decided changes, not every second with a reading a few
             * millivolts off the last one. */
            static int s_power_logged_decision = -1;
            /* Asleep for the lock alone: a frame set to stay connected
             * that was put away (fos_power_decide). */
            bool lock_sleeps = deep_sleep_now && !config->deep_sleep && !battery_critical &&
                               !config->deep_sleep_on_battery;
            int power_decision = (!deep_sleep_now ? 0 : config->deep_sleep ? 1 : battery_critical ? 2 : lock_sleeps ? 128 : 3) |
                                 (power.on_battery ? 4 : 0) | (power.suspect ? 8 : 0) |
                                 (charger_known ? 16 : 0) | (charger_known && charger.usb_power ? 32 : 0) |
                                 (charger_known && charger.charging ? 64 : 0);
            bool power_line_due = !fos_animation_steady(&s_anim, power_now_us) ||
                                  power_decision != s_power_logged_decision;
            if (power_line_due && (config->deep_sleep || config->deep_sleep_on_battery || power.suspect ||
                                   power.critical || fos_screen_locked)) {
                s_power_logged_decision = power_decision;
                char line[256];
                size_t used = (size_t)snprintf(
                    line, sizeof(line),
                    "{\"event\":\"power\",\"source\":\"esp32\",\"deepSleep\":\"%s\","
                    "\"onBattery\":%s,\"wakeCheckSeconds\":%lu",
                    !deep_sleep_now ? "off" : config->deep_sleep ? "always"
                                      : battery_critical ? "critical" : lock_sleeps ? "locked" : "battery",
                    power.on_battery ? "true" : "false",
                    (unsigned long)config->wake_check_sec);
                if (fos_battery_present() && used < sizeof(line) - 96) {
                    used += (size_t)snprintf(line + used, sizeof(line) - used,
                                             ",\"batteryMillivolts\":%d,\"batteryPercent\":%d",
                                             battery_mv, battery_pct);
                    if (power.mv_used != battery_mv) {
                        used += (size_t)snprintf(line + used, sizeof(line) - used,
                                                 ",\"believedMillivolts\":%d", power.mv_used);
                    }
                }
                if (power.suspect && used < sizeof(line) - 24) {
                    used += (size_t)snprintf(line + used, sizeof(line) - used, ",\"suspect\":true");
                }
                if (charger_known && used < sizeof(line) - 40) {
                    used += (size_t)snprintf(line + used, sizeof(line) - used, ",\"usbPower\":%s,\"charging\":%s",
                                             charger.usb_power ? "true" : "false",
                                             charger.charging ? "true" : "false");
                }
                if (used < sizeof(line) - 2) {
                    snprintf(line + used, sizeof(line) - used, "}");
                    frameos_nim_log_hook(line);
                }
            }
            s_pass_battery_critical = battery_critical;
            s_pass_deep_sleep = deep_sleep_now;
            s_pass_sleep_held_by_sound =
                power.deep_sleep && !power.critical && sounding && !input_keeps_awake() && !mark_owed;
            s_pass_sleep_held_by_input = power.deep_sleep && !deep_sleep_now && !s_pass_sleep_held_by_sound;
            s_pass_usb_power = power_in.usb_power;
            /* On USB the IT8951 is never put in standby between taps: its
             * first waveform after one is 300 ms longer. */
            fos_display_keep_controller_awake(s_pass_usb_power == 1);
            fos_wifi_set_on_battery(s_pass_usb_power == 0);
            /* The backend round trips leave this task while the frame stays
             * awake; a frame about to sleep, and a boot's first pass, do
             * them here (the link task, above). */
            bool link_was_on = s_link_on;
            s_link_on = fos_backend_link_on(s_link_task != NULL, deep_sleep_now, s_render_attempts);
            if (link_was_on && !s_link_on) link_hand_back(config);
            s_pass_battery_pct = battery_pct;
            /* A frame that stays awake keeps its scene's JS interpreters
             * between renders while there is room; a deep sleep ends them
             * anyway. */
            frameos_nim_set_keep_js(!deep_sleep_now);
        }
        bool battery_critical = s_pass_battery_critical;
        bool deep_sleep_now = s_pass_deep_sleep;
        int battery_pct = s_pass_battery_pct;
        /* A wake-check pass: this deep-sleeping frame woke early (or is held
         * awake) only to check the control plane for commands — the panel's
         * scheduled render is not due yet, so skip the costly refresh. An
         * explicit render signal always wins. */
        time_t wall_now = time(NULL);
        /* Not gated on wake_check_seconds: a keep-awake hold (a verb that
         * arrived as the pass ended) also lands here with the due date still
         * ahead, and used to render the same scene a second time. */
        /* This pass switched the resident scene (a cloud "install and
         * activate", a setCurrentScene, a deploy that landed since boot):
         * the panel shows the previous one, so a check-in wake renders
         * after all — without this the switch stayed invisible until the
         * scheduled render, hours later on a battery frame. */
        bool scene_switched = fos_scenes_take_switched();
        if (scene_switched) {
            force_render = true;
            /* Its first picture is never a burst's quiet frame, however soon
             * after the last one: the log says it was drawn (a bench and a
             * deploy wait for its render:done), and the press map is made
             * again. A quiet frame keeps an empty one, and the settings
             * opened a moment after a clock's render had the clock's: no
             * press on them lit or clicked until the next render (the
             * Advance 7.0", 2026-12-17). */
            s_loud_next = true;
        }
        /* A local network access code to show, or one to take off the panel. */
        if (lan_access_panel_changed()) {
            force_render = true;
        }
        /* Locked or unlocked since the last render: this pass shows it. */
        if (s_lock_changed) {
            s_lock_changed = false;
            force_render = true;
            /* What asked for a render with it (the event that locked or
             * unlocked) has this pass for its answer: left standing, it was
             * one pass more of the same picture before a deep sleep. */
            if (s_events) xEventGroupClearBits(s_events, SCENE_RENDER_BIT | RENDER_NOW_BIT);
        }
        /* The sleep mark switched off with the moon still on the glass: a
         * check-in wake draws the scene over it, not the render hours on. */
        if (s_sleep_mark_on_glass && !config->sleep_mark) {
            force_render = true;
        }
        /* A wake up to a minute early renders: the deep-sleep timer runs
         * fast (about 1%: a two-hour sleep lands 60-90 s early), and the
         * check-in pass that skipped it cost a second boot and Wi-Fi join
         * every cycle. */
        /* Whether or not the clock was ever set: the due date and "now" are
         * read off the same counter either way (see where it is stored). */
        bool checkin_pass = deep_sleep_now && !force_render &&
                            s_next_render_due > wall_now + FOS_SLEEP_EARLY_WAKE_SEC &&
                            /* a due date past the longest allowed interval is
                             * garbage (clock jump, stale RTC) — render */
                            s_next_render_due < wall_now + 7 * 86400 + 3600;
        /* A render the scene asked for is not one somebody asked for: a run
         * of them is a burst, logged like an animation, and so is a fast
         * loop's timed render (fos_animation.h). Not on a frame about to
         * deep-sleep, which would never make up a quiet frame's skips. */
        bool scene_render = (s_scene_render || (s_anim.loop && !force_render)) && !deep_sleep_now;
        s_scene_render = false;
        if (force_render && !scene_render) s_loud_next = true;
        force_render = false;
        bool rendered = false;
        bool frame_quiet = false;
        if (s_render_paused_for_memory) {
            /* Paused after repeated PSRAM exhaustion — see
             * fos_client_render_recovery_boot. Skipping the render is what
             * keeps this frame reachable, so it can be handed a lighter
             * scene instead of rebooting forever. */
            log_render_skipped("memory", -1);
        } else if (battery_critical) {
            ESP_LOGW(TAG, "battery critical (%d%%); skipping render to protect the cell", battery_pct);
            log_render_skipped("battery", battery_pct);
        } else if (checkin_pass) {
            ESP_LOGI(TAG, "wake-check pass; next render due in %ld s",
                     (long)(s_next_render_due - wall_now));
            log_render_skipped("wake_check", -1);
        } else if (s_display_dark) {
            /* Dark: nothing to draw for. An animation's next frame is a
             * second away, so its wait blocks (serving input, a touch that
             * wakes the screen) instead of turning straight round. */
            if (s_anim.active) s_anim.next_due_us = esp_timer_get_time() + 1000000;
        } else {
            if (fos_ota_busy()) {
                /* The OTA task waits for a render that is already under way
                 * (fos_client_render_in_flight); a pass that starts while it
                 * is busy yields instead, so the two never share the link. */
                ESP_LOGW(TAG, "OTA in progress; skipping render cycle");
                log_render_skipped("ota", -1);
            } else {
                /* An animation logs one frame in full every so often, with
                 * the summary of the quiet ones before it. */
                int64_t frame_start = esp_timer_get_time();
                bool quiet = !s_loud_next && (fos_animation_frame_quiet(&s_anim, frame_start) ||
                                              (scene_render && fos_animation_burst_quiet(&s_anim, frame_start)));
                frame_quiet = quiet;
                s_loud_next = false;
                if (s_anim.active && !quiet) log_animation("running", true);
                set_quiet(quiet);
                /* Any render that takes a while shows the loading mark, but
                 * not one nobody is waiting for: an animation would blink it
                 * on every frame a little over the delay, and so would a
                 * scene the frame's own clock redraws every few seconds (a
                 * layout's clock bar). A switch begins it itself.
                 * On an LCD a render that answers somebody (input handled
                 * since the last render began) is waited for, an animation's
                 * too: a swipe to the next Color cycling scene draws for a
                 * second or two. Its mark waits FOS_LOADING_ANSWER_EXTRA_MS
                 * longer, since a UI answering a key in 200 to 400 ms
                 * flashed it at the usual 200 ms on most keys (the Form
                 * showcase, 2026-11-14); for the same reason no other render
                 * shows it while somebody taps. */
                int64_t began_us = esp_timer_get_time();
                bool answers = s_asked_us > s_render_began_us;
                s_render_began_us = began_us;
                s_input_mark_open = false; /* this render's picture ends it */
                if (fos_display_is_lcd() && answers) {
                    fos_client_loading_begin(xTaskGetTickCount() + pdMS_TO_TICKS(FOS_LOADING_ANSWER_EXTRA_MS));
                } else if (!s_anim.active && frameos_nim_scene_awaited() &&
                           !(fos_display_is_lcd() && input_hold_on())) {
                    fos_client_loading_begin(xTaskGetTickCount());
                }
                s_render_in_flight = true;
                __atomic_store_n(&s_render_begun, true, __ATOMIC_SEQ_CST);
                /* What this pass delivered before its render (the press that
                 * woke the chip, the ones key_gather_wait took) asked for this
                 * picture: left standing, the ask was a second whole render
                 * the moment the wait below looked, and a photo scene's next
                 * photo (a reTerminal E1004, 2026-12-23). Only this task sets
                 * the bit, and render_once sets it again for a press it is
                 * dropped for. */
                if (s_events) xEventGroupClearBits(s_events, SCENE_RENDER_BIT);
                render_once(quiet);
                s_render_in_flight = false;
                /* A picture shown put a switch's loading mark away; a render
                 * that showed none (it failed) ends it here. */
                fos_client_loading_end();
                rendered = true;
                /* A switch's first render is the scene starting (its code
                 * compiled, its first picture), not a frame of the animation. */
                if (scene_switched) {
                    fos_animation_scene_started(&s_anim, cycle_start, esp_timer_get_time());
                } else {
                    fos_animation_frame_done(&s_anim, cycle_start, esp_timer_get_time());
                }
                if (scene_render) {
                    fos_animation_burst_frame_done(&s_anim, frame_start, esp_timer_get_time(), quiet);
                }
            }
        }
        if (s_render_attempts > 0) fos_scenes_first_render_done();
        if (pulls_after_render && !input_hold_on()) {
            /* The pulls this pass put after its picture: a switch or a state
             * they bring is applied now and rendered by the next pass. */
            pass_scenes_sync();
            pass_settings_sync();
            if (pass_commands_sync() && renders_locally(config)) {
                fos_scenes_apply_pending_selection();
            }
        }
        /* A boot's first pass made its round trips here, its picture waiting
         * for what they brought; the link task has them from its first
         * render on. Decided again only at the next pass, the link stayed off
         * for the scene's whole interval after every boot: a minute without
         * a poll after a restart on a clock, fifteen on a scene that sleeps
         * that long (the hardware bench, 2026-11-25). */
        if (!s_link_on && housekeeping) {
            s_link_on = fos_backend_link_on(s_link_task != NULL, deep_sleep_now, s_render_attempts);
        }
        /* An animation samples with the frame it logs in full, every ten
         * seconds: a sample is three heap walks and a line the provider's
         * Metrics panel stores, and once a second was 3,600 an hour. A pass
         * that renders nothing keeps the once-a-second housekeeping. */
        bool sample_metrics = (s_anim.active || scene_render) && rendered ? !frame_quiet : housekeeping;
        if (sample_metrics) log_metrics_sample();
        if (!s_link_on && !input_hold_on()) frameos_nim_flush_logs(); /* the sample must not wait for next pass */

        /* The scene's refreshInterval paces the frame, as on the Pi runner;
         * a frame has no interval of its own, so no opinion is 300 s.
         * Snapped and clamped (fos_animation.h): a layout's wait of
         * 0.9999 s is the scene's second, not "no opinion" and 300 s, and a
         * bad value must not park the frame for months. */
        /* Rendered on the server, the runtime here holds no scene (or one
         * left from before, whose interval is not the drawn scene's): the
         * plane says when the scene it drew wants its next picture
         * (X-FrameOS-Next-Render, its nextSleep folded in), else 300 s, as
         * on a board with no runtime at all. */
        bool own_scene = renders_locally(config);
        double scene_interval = own_scene ? fos_scene_interval_snap(frameos_nim_scene_interval())
                                          : (double)s_remote_next_render_s;
        uint32_t interval = fos_pass_interval_seconds(scene_interval);
        /* A per-render override from logic/nextSleepDuration beats both
         * intervals, like context.nextSleep on the Pi runner. Only valid
         * right after a render actually ran. */
        if (rendered && own_scene) {
            double next_sleep = frameos_nim_next_sleep();
            s_asked_next_s = next_sleep;
            if (next_sleep >= 0.0) {
                if (next_sleep > 7 * 86400.0) next_sleep = 7 * 86400.0;
                if (next_sleep < 1.0) next_sleep = 1.0;
                interval = (uint32_t)next_sleep;
                /* A locked screen's marks, up for a few seconds after a key
                 * or a touch (the lock's `icons: "touch"`): the frame stays
                 * awake for the pass that takes them off again, rather than
                 * sleep and boot for it. */
                if (fos_screen_locked && interval < FOS_LOCK_MARKS_AWAKE_SEC) {
                    /* A whole second more: the pass comes once they are due
                     * to go, not a moment before. */
                    interval++;
                    fos_client_keep_awake_ms(interval * 1000 + 500);
                }
            }
        }
        if (battery_critical && interval < FOS_BATTERY_CRITICAL_SLEEP_SEC) {
            interval = FOS_BATTERY_CRITICAL_SLEEP_SEC;
        }
        /* Dimmed, a frame set to draw on the clock (dim_render_seconds) draws
         * at its whole ones and no faster: no animation, and the wait below
         * runs to the boundary the scene's own time falls in
         * (fos_power_dim_paced_ms). A touch or press brightens it, and the
         * dim's end draws at once (fos_client_apply_brightness). */
        bool dim_paced = own_scene && s_dimmed && !s_display_dark && !deep_sleep_now && config->dim_render_sec > 0;

        /* A scene that asks for frames faster than once a second, on an LCD
         * (the RLCD's 1-bit glass too: fos_display_fast) or an e-paper on
         * the grey partial (fos_display_animates): paced in
         * microseconds from here, the whole-second sleep below skipped
         * (fos_animation.h). */
        /* Not under a locked screen: the scene sleeps there, whatever its
         * interval, and the lock's picture says when its next one is. */
        /* A scene that asks for its next picture within the second
         * (nextSleep, as the radio's levels do while they move) is paced by
         * that, as on a Pi, though its interval is longer: without this the
         * whole-second loop below made it 1 fps. */
        double pace = scene_interval;
        if (own_scene && s_asked_next_s > 0.0 && s_asked_next_s < 1.0 &&
            !(pace > 0.0 && pace <= s_asked_next_s))
            pace = s_asked_next_s;
        bool animate = renders_locally(config) && !fos_screen_locked && !dim_paced &&
                       !battery_critical && !s_render_paused_for_memory &&
                       fos_animation_wanted(pace, fos_display_animates(), deep_sleep_now);
        if (fos_animation_update(&s_anim, animate, pace, esp_timer_get_time())) {
            if (s_anim.active) {
                log_animation("start", false);
            } else {
                log_animation("stop", false);
                set_quiet(false);
            }
        }
        /* The same scene on e-paper: the whole-second loop below renders it
         * every pass, and its frames are a burst's (fos_animation.h). */
        fos_animation_set_loop(&s_anim, renders_locally(config) && !battery_critical && !fos_screen_locked && !dim_paced &&
                                            !s_render_paused_for_memory && !deep_sleep_now &&
                                            fos_animation_fast_loop(scene_interval, s_anim.active));
        if (s_anim.active) {
            if (rendered) {
                /* logic/nextSleepDuration, else the interval this render
                 * left, in the animation's own units. */
                fos_animation_render_left(&s_anim, cycle_start, frameos_nim_next_sleep(), pace);
            }
            /* Core 1 is the render task's and the refill interrupt's; a frame
             * slower than the panel never blocks, so let the idle task run
             * once a second (the task watchdog watches it). */
            if (housekeeping) vTaskDelay(1);
            animation_wait(config, fos_animation_wait_us(&s_anim, esp_timer_get_time()));
            continue;
        }

        int64_t sleep_decided_us = esp_timer_get_time();
        uint32_t sleep_ms = compute_sleep_ms(interval, due_at_us);
        if (dim_paced) {
            struct timeval tv;
            gettimeofday(&tv, NULL);
            int64_t utc_ms = (int64_t)tv.tv_sec * 1000 + tv.tv_usec / 1000;
            int64_t local_ms = utc_ms + (int64_t)local_offset_minutes_at(tv.tv_sec) * 60000;
            int64_t day_ms = ((local_ms % 86400000) + 86400000) % 86400000;
            sleep_ms = fos_power_dim_paced_ms(sleep_ms, day_ms, config->dim_render_sec);
        }
        if (deep_sleep_now && rendered) {
            /* A pass that outlasted its interval rests as long as it ran
             * (fos_wake_rest_ms) instead of rebooting into the next render. */
            int64_t pass_ms = (sleep_decided_us - due_at_us) / 1000;
            uint32_t rest_ms = fos_wake_rest_ms(sleep_ms, pass_ms);
            if (rest_ms > sleep_ms) {
                char line[192];
                snprintf(line, sizeof(line),
                         "{\"event\":\"render:overrun\",\"source\":\"esp32\","
                         "\"intervalSeconds\":%lu,\"passSeconds\":%lu,\"restSeconds\":%lu}",
                         (unsigned long)interval, (unsigned long)(pass_ms / 1000),
                         (unsigned long)((rest_ms + 999) / 1000));
                frameos_nim_log_hook(line);
                sleep_ms = rest_ms;
            }
        }
        uint32_t sleep_s = (uint32_t)(((uint64_t)sleep_ms + 999) / 1000);
        /* A pass that ran before the scene store finished loading must not
         * park the frame for the whole fallback interval: scenes only load ON
         * a pass, so nothing wakes the loop when they become loadable, and a
         * boot could sit dark for the frame interval looking exactly like a
         * hang (the 2026.8.18 cloud-OTA "stuck frame" report — the panel
         * stayed dark until a manual render command forced a pass). Retry
         * quickly until something is resident; an empty pass costs no panel
         * refresh. Deep-sleep frames are exempt: their wake IS a fresh boot,
         * and short-cycling them would drain the battery. */
        if (!deep_sleep_now && renders_locally(config) && fos_scenes_loaded() == 0 &&
            fos_scenes_state_mounted() && sleep_s > 10) {
            ESP_LOGW(TAG, "no scene loaded yet; retrying in 10 s instead of %lu s",
                     (unsigned long)sleep_s);
            sleep_s = 10;
        }
        if (checkin_pass) {
            /* This pass skipped the render, so sleep until the scheduled one,
             * not an interval from now. Never the shorter of the two: this
             * pass's interval is not the one the render was scheduled by (no
             * scene was built: it is the frame's own, or the scene's declared
             * one), and taken when shorter it moved a render a day away to
             * five minutes after the first check-in (the E1002, 2026-11-18).
             * Only a cell too low to render keeps its own long sleep. */
            int64_t until_due = (int64_t)(s_next_render_due - time(NULL));
            if (until_due < 1) until_due = 1;
            if (!battery_critical || (uint64_t)until_due < sleep_s) sleep_s = (uint32_t)until_due;
        }
        ESP_LOGI(TAG, "next render in %lu s (interval %lu s)",
                 (unsigned long)sleep_s, (unsigned long)interval);
        /* The next panel refresh is due at the end of this wait — whether the
         * wait is a deep sleep (the RTC keeps it) or an awake hold cut short
         * by a keep-awake, whose follow-up pass must then check in, not
         * render again. */
        /* Kept on a frame whose clock was never set too: the chip counts
         * through a deep sleep from wherever it stands, on the oscillator
         * that times the sleep. Such a frame (its network answers no SNTP)
         * used to keep no due date at all, so every check-in wake rendered:
         * a reTerminal E1004 set to one day drew a new photo each 15 minutes,
         * its sleep line saying `nextRenderAt=0` (a user's log, 2026-11-18).
         * A clock set between two passes puts "now" past the date: one
         * render, and the next date is in the new time. */
        s_next_render_due = time(NULL) + (time_t)sleep_s;
        /* A key still down, or a tap inside its double-press window: the
         * dispatcher has a `longPress`, `press` or `doublePress` still to
         * deliver, and only a tick delivers it. A battery frame that slept
         * now would lose it (the tap's window is 350 ms; a held key is let
         * go within seconds, and 10 s caps a stuck one). Wait it out,
         * ticking, and render if the scene asked. */
        if (deep_sleep_now && renders_locally(config) &&
            fos_buttons_busy()) {
            int64_t settle_start_us = esp_timer_get_time();
            while (fos_buttons_busy() && esp_timer_get_time() - settle_start_us < 10 * 1000000LL) {
                vTaskDelay(pdMS_TO_TICKS(20));
                process_input_events();
            }
            process_input_events();
            if (frameos_nim_render_requested()) {
                force_render = true;
                continue;
            }
        }
        /* A locked screen sleeps whatever is pressed, so no keep-awake holds
         * it for what the dispatcher asked to be drawn since this pass
         * looked: the unlock (the two keys held, above), or its marks coming
         * up at a key or a touch. One more pass draws it. */
        if (deep_sleep_now && renders_locally(config) &&
            (s_lock_changed ||
             (fos_screen_locked && ((xEventGroupClearBits(s_events, SCENE_RENDER_BIT) & SCENE_RENDER_BIT) != 0 ||
                                    frameos_nim_render_requested())))) {
            force_render = true;
            continue;
        }
        if (deep_sleep_now && fos_input_hold_engaged(&s_input_hold)) {
            /* Going dark: there is no quiet to wait for. */
            s_input_hold = (fos_input_hold_t){0};
            pay_display_state();
            run_held_network(config);
            if (fos_client_render_pending()) {
                xEventGroupClearBits(s_events, RENDER_NOW_BIT);
                force_render = true;
                continue;
            }
        }
        /* A sound or a recording this pass's render started (an alarm in a
         * scene's get()) holds the sleep as one already playing does: the
         * pass decided before its render. */
        if (deep_sleep_now && !battery_critical && (fos_player_keeps_awake() || fos_record_active())) {
            deep_sleep_now = false;
            s_pass_deep_sleep = false;
            s_pass_sleep_held_by_sound = true;
        }
        uint32_t keep_awake_s = keep_awake_remaining_seconds();
        bool local = renders_locally(config);
        bool button_pending = local && (fos_buttons_pending() || fos_touch_pending() || fos_bt_pending());
        /* Rendered on the server: a key, a touch or a scheduled event waits
         * for the plane (the relay), or arrived since the pull. Held a few
         * times at most (s_relay_holds), and not on a flat cell. */
        bool input_pending = !local && !battery_critical && s_relay_holds < FOS_RELAY_HOLDS_MAX &&
                             (input_queued() || s_relay.count > 0);
        if (deep_sleep_now && fos_display_present() && !render_held() &&
            ((local && (fos_scenes_work_pending() || fos_events_deferred_pending() || button_pending)) ||
             input_pending)) {
            /* A scene payload or a scene switch arrived while this pass was
             * rendering (the cloud delivers them the moment the session is
             * up, and a 13.3" render takes a minute). Sleeping now would
             * leave the old scene on the panel until the next wake — and
             * the switch itself in RAM, lost. One more pass applies and
             * renders it; the apply consumes the work, so this cannot loop.
             * A deferred scene event (a setSceneState the cloud sent during
             * the render) holds the sleep the same way, and so does a button
             * pressed during the render: the queue is drained only at the
             * start of a pass and in the idle wait, neither of which a
             * battery frame reaches between its render and its sleep, so the
             * press vanished without a log line (E1004, 2026-10-12: two
             * right-arrow presses during a refresh, nothing in the log). */
            if (input_pending) s_relay_holds++;
            char held[96];
            snprintf(held, sizeof(held),
                     "{\"event\":\"sleep:held\",\"source\":\"esp32\",\"reason\":\"%s\"}",
                     input_pending ? "input" : button_pending ? "button" : "scenes");
            frameos_nim_log_hook(held);
            /* A locked screen keeps its lock's picture: the pass that
             * follows delivers the key or the event, and draws only if the
             * dispatcher then asks (the unlock, the lock's marks, a render
             * from outside: above). After a wake there is no picture kept,
             * so a pass that drew for every key would be a whole refresh for
             * each one that does not unlock. New scenes are drawn as ever. */
            force_render = !fos_screen_locked || fos_scenes_work_pending();
            continue;
        }
        if (deep_sleep_now && fos_display_present() && fos_cloud_asset_jobs_pending()) {
            /* An image_get is queued or streaming (the provider fetches the
             * frame's image on this pass's `render` announcement while
             * someone is looking). A few seconds now beats an image that is
             * never delivered. */
            int64_t hold_end = esp_timer_get_time() +
                               (int64_t)FOS_ASSET_SLEEP_HOLD_MAX_SEC * 1000000LL;
            frameos_nim_log_hook("{\"event\":\"sleep:held\",\"source\":\"esp32\","
                                 "\"reason\":\"image\"}");
            while (fos_cloud_asset_jobs_pending() && esp_timer_get_time() < hold_end) {
                vTaskDelay(pdMS_TO_TICKS(250));
            }
            keep_awake_s = keep_awake_remaining_seconds();
        }
        if (deep_sleep_now && fos_display_present() && fos_ota_busy()) {
            /* See FOS_OTA_SLEEP_HOLD_MAX_SEC. Success reboots from inside the
             * OTA task; failure clears busy and we fall through to sleep. */
            int64_t hold_end = esp_timer_get_time() +
                               (int64_t)FOS_OTA_SLEEP_HOLD_MAX_SEC * 1000000LL;
            ESP_LOGW(TAG, "OTA in progress; holding deep sleep until it finishes");
            frameos_nim_log_hook("{\"event\":\"sleep:held\",\"source\":\"esp32\","
                                 "\"reason\":\"ota\"}");
            while (fos_ota_busy() && esp_timer_get_time() < hold_end) {
                vTaskDelay(pdMS_TO_TICKS(1000));
            }
            if (fos_ota_busy()) {
                ESP_LOGW(TAG, "OTA still busy after %d s; sleeping anyway",
                         FOS_OTA_SLEEP_HOLD_MAX_SEC);
            }
            keep_awake_s = keep_awake_remaining_seconds();
        }
        if (deep_sleep_now && fos_display_present() && keep_awake_s == 0 && !s_wifi_join_waited &&
            fos_config_wifi_ready() && fos_wifi_state() == FOS_WIFI_CONNECTING &&
            esp_timer_get_time() < (int64_t)FOS_WIFI_JOIN_SLEEP_HOLD_SEC * 1000000LL) {
            /* Rendered before the network came (a touch board's boot): wait
             * for the join, once, then render again with it. A press in the
             * meantime keeps the frame awake anyway. */
            s_wifi_join_waited = true;
            frameos_nim_log_hook("{\"event\":\"sleep:held\",\"source\":\"esp32\","
                                 "\"reason\":\"wifi\"}");
            while (fos_wifi_state() == FOS_WIFI_CONNECTING &&
                   esp_timer_get_time() < (int64_t)FOS_WIFI_JOIN_SLEEP_HOLD_SEC * 1000000LL &&
                   keep_awake_remaining_seconds() == 0) {
                vTaskDelay(pdMS_TO_TICKS(250));
            }
            if (fos_wifi_state() == FOS_WIFI_CONNECTED) {
                /* A locked screen keeps its lock's picture: the pass that
                 * follows only asks the plane what waited out the sleep. */
                force_render = !fos_screen_locked;
                continue;
            }
            keep_awake_s = keep_awake_remaining_seconds();
        }
        if (deep_sleep_now && fos_display_present() && keep_awake_s == 0 &&
            fos_cloud_link_in_turns() && fos_cloud_state() == FOS_CLOUD_ENROLLED &&
            fos_wifi_ip()[0] != '\0') {
            /* A board without PSRAM keeps no socket (fos_checkin.h): it
             * checks in now, the pull done, for what waited out the sleep. An
             * arriving verb arms the keep-awake hold, which cancels this
             * pass's deep sleep below; otherwise the session stays open for
             * the sleep announce. */
            time_t due = fos_wifi_time_synced() && s_next_render_due > 1000000000 ? s_next_render_due : 0;
            if (fos_cloud_checkin_open(sleep_s, (int64_t)due, true, false)) {
                fos_cloud_checkin_wait((uint32_t)(FOS_CHECKIN_BUDGET_US / 1000));
            }
            keep_awake_s = keep_awake_remaining_seconds();
        } else if (deep_sleep_now && fos_display_present() && keep_awake_s == 0 &&
            fos_cloud_state() == FOS_CLOUD_ENROLLED && fos_wifi_ip()[0] != '\0' &&
            !fos_cloud_ws_connected() && !cloud_socket_waited_out) {
            /* Hold the boot open briefly for the provider's management socket
             * so queued commands can land before the deep sleep kills it. An
             * arriving verb arms the keep-awake hold, which cancels this
             * pass's deep sleep below. */
            int64_t grace_end = esp_timer_get_time() +
                                (int64_t)FOS_CLOUD_SLEEP_GRACE_SEC * 1000000LL;
            while (!fos_cloud_ws_connected() && esp_timer_get_time() < grace_end &&
                   keep_awake_remaining_seconds() == 0) {
                vTaskDelay(pdMS_TO_TICKS(500));
            }
            if (fos_cloud_ws_connected()) {
                /* Session is up: give queued verbs a moment to arrive. */
                vTaskDelay(pdMS_TO_TICKS(3000));
            }
            keep_awake_s = keep_awake_remaining_seconds();
        }
        if (deep_sleep_now && fos_display_present() && keep_awake_s == 0) {
            /* What the scene changed is all the next wake has of it. */
            fos_scene_state_flush(true);
            fos_scenes_flush_marks();
            /* Wake early to check the control plane for commands when asked
             * to — the render schedule itself survives in s_next_render_due
             * (RTC memory), so the check-in wake does not refresh the panel. */
            uint32_t chunk = sleep_s;
            if (config->wake_check_sec >= 60 && chunk > config->wake_check_sec) {
                chunk = config->wake_check_sec;
            }
            bool wake_check = chunk < sleep_s;
            /* A render wake sleeps a little long, so a fast timer still
             * wakes after the render is due. */
            if (!wake_check) {
                uint32_t stretch = chunk / 64;
                if (stretch > FOS_SLEEP_MAX_STRETCH_SEC) stretch = FOS_SLEEP_MAX_STRETCH_SEC;
                chunk += stretch;
            }
            ESP_LOGI(TAG, "deep sleeping for %lu s%s%s", (unsigned long)chunk,
                     config->wake_schedule ? " (wake-on-schedule)" : "",
                     wake_check ? " (wake-check)" : "");
            /* Say when we are back before going dark: a structured log line
             * for the backend / Logs panel, and the provider's `sleep`
             * message so the workspace can show "asleep · wakes in 5 min"
             * instead of "last seen just now" for the next six hours. */
            const char *sleep_reason = battery_critical ? "battery_critical"
                                       : config->deep_sleep ? "always"
                                                            : "battery";
            /* Any registered button on a wake-capable pad brings the frame
             * back early (fos_buttons.h); the timer below stays armed too. */
            uint64_t wake_buttons = 0;
            fos_buttons_arm_wake(&wake_buttons);
            /* A plane is told a date only off a clock that was set: one
             * counted from 1970 would read as a render long overdue. */
            time_t announced_due =
                fos_wifi_time_synced() && s_next_render_due > 1000000000 ? s_next_render_due : 0;
            {
                char pins[96] = "";
                size_t used = 0;
                for (int pin = 0; pin < 64 && used + 4 < sizeof(pins); pin++) {
                    if ((wake_buttons & (1ULL << pin)) == 0) continue;
                    used += (size_t)snprintf(pins + used, sizeof(pins) - used, "%s%d",
                                             used ? "," : "", pin);
                }
                char line[288];
                snprintf(line, sizeof(line),
                         "{\"event\":\"sleep\",\"source\":\"esp32\",\"wakeInSeconds\":%lu,"
                         "\"nextRenderAt\":%lld,\"reason\":\"%s\",\"wakeCheck\":%s,"
                         "\"wakeButtons\":[%s]}",
                         (unsigned long)chunk, (long long)announced_due, sleep_reason,
                         wake_check ? "true" : "false", pins);
                frameos_nim_log_hook(line);
                frameos_nim_flush_logs();
            }
            draw_sleep_mark();
            /* Let the cloud task put the queued lines (render:done, metrics,
             * the sleep line above) on the wire BEFORE the sleep announce:
             * the hub terminates the socket the moment it sees `sleep`. */
            fos_cloud_flush_logs(FOS_SLEEP_LOG_DRAIN_MS);
            if (fos_cloud_announce_sleep(chunk, (int64_t)announced_due, sleep_reason,
                                         wake_check)) {
                /* The send returned once the bytes were handed to lwIP; give
                 * the stack a moment to actually put them on the air. */
                vTaskDelay(pdMS_TO_TICKS(250));
            }
            /* An orderly sleep is not a crash: a battery frame whose first
             * render after an update failed for a network reason must not
             * have its own wake-up (a bootloader pass) roll the image back.
             * A Nim panic never gets here — it resets first, and rolls back. */
            fos_ota_mark_boot_valid();
            /* USB console drops in deep sleep; that's the point (battery).
             * What the log ring still holds goes out first. */
            fos_log_ring_flush(FOS_SLEEP_LOG_DRAIN_MS);
            /* The picture's hash the taps put off: the first render after the
             * wake skips the refresh when nothing changed. */
            pay_display_state();
            fos_display_park();
            /* A scene payload the store task is still writing goes to flash
             * first: the next boot loads what is on flash. */
            fos_scenes_store_wait(30000);
            /* A scene's tone (a reminder, docs/tones.md) plays to its end:
             * the sleep below silences the buzzer and the codec mid-note. */
            fos_buzzer_wait_quiet(FOS_TONE_TOTAL_MS_MAX);
            /* What the sleep does not need goes dark too. Last, after the
             * logs are on the wire and the panel is parked — nothing renders
             * or sounds after this. */
            deep_sleep_power_down();
            fos_wifi_leave();
            esp_deep_sleep((uint64_t)chunk * 1000000ULL);
        }
        if (deep_sleep_now && fos_display_present() && keep_awake_s > 0) {
            ESP_LOGI(TAG, "staying awake for %lu s after HTTP/console activity",
                     (unsigned long)keep_awake_s);
            if (sleep_s > keep_awake_s) sleep_s = keep_awake_s;
        }
        /* Awake only because someone pressed or tapped: the next pass comes
         * when that window closes and decides the sleep again. Without it
         * the wait was the scene's whole interval, and a battery Sticky left
         * on Solitaire stayed up for half an hour after the last tap
         * (2026-11-23). */
        if (s_pass_sleep_held_by_input && fos_display_present()) {
            uint32_t left_s = keep_awake_remaining_seconds() + 1;
            if (sleep_s > left_s) sleep_s = left_s;
        }
        /* Wait in 1s slices so scene-dispatched "render" events (QuickJS
         * setting the redraw flag) take effect promptly, until a deadline:
         * the wait decided above, to the millisecond, or what is left of it
         * after a keep-awake or a retry shortened sleep_s. A slice a signal
         * ends early takes off only the time that passed, and none waits 0
         * ticks (fos_wake_slice_ticks): counted in slices of whole ms, the
         * last few ms of a wait were one, and the loop spun until a pass
         * happened to take that long. One pass at least, a tick long when
         * the render ran past its interval: what is queued is served, and
         * the idle task on this core runs between two renders. */
        int64_t wait_ms = (int64_t)sleep_s * 1000 < (int64_t)sleep_ms ? (int64_t)sleep_s * 1000 : sleep_ms;
        int64_t wait_until_us = sleep_decided_us + wait_ms * 1000;
        /* A board without PSRAM checks in with the cloud now, its pull done
         * (fos_checkin.h): at most once a minute, not while someone taps, and
         * closed from the wait below once what was queued has come. */
        {
            time_t due = fos_wifi_time_synced() && s_next_render_due > 1000000000 ? s_next_render_due : 0;
            fos_cloud_checkin_open((uint32_t)(wait_ms / 1000), (int64_t)due, false, input_hold_on());
        }
        /* When a wait below last ran out its ticks (fos_wake_idle_rests). */
        int64_t idle_slept_us = esp_timer_get_time();
        do {
            /* 50 ms while a button is busy: its `press` is due 350 ms after
             * the tap and its `longPress` 1 s into the hold, while it is still
             * down, and only the process_events below delivers them. A finger on the glass the
             * same: its `longPress` (a held key's accents) is the tick's, due
             * 500 ms after it landed, and a second's slice delivered it up to
             * a second late (the reTerminal Sticky, 2026-11-23). */
            uint32_t max_slice = fos_buttons_busy() || fos_touch_finger_down() ? 50 : 1000;
            /* The pulses that settle the last picture (the pulse waveform):
             * the next as soon as the glass is free, a tick apart. */
            if (fos_display_pulses_due()) max_slice = 1;
            /* The grey partial's settle and rest, a second or so off: on time. */
            uint32_t grey_ms = fos_display_grey_due_ms(esp_timer_get_time());
            if (grey_ms < max_slice) max_slice = grey_ms;
            /* A JS app's timer (docs/async-js.md) is run by the tick below,
             * on time: the slice ends when it is due. A request's answer
             * wakes the wait itself (fos_js_io.c). */
            if (renders_locally(config)) {
                int async_ms = frameos_nim_next_async_ms();
                if (async_ms >= 0 && (uint32_t)async_ms < max_slice) max_slice = async_ms > 0 ? (uint32_t)async_ms : 1;
            }
            /* The interval ran out while the panel still refreshes on the
             * display's task (fos_display_blit): the timed render waits for
             * the glass, in quarter seconds that keep serving keys and
             * commands, or it would draw pictures nobody can see, seconds of
             * this task each. A render somebody asks for does not wait. */
            int64_t slice_until_us = wait_until_us;
            if (esp_timer_get_time() >= wait_until_us && fos_display_refreshing()) {
                slice_until_us = esp_timer_get_time() + 250000;
            } else if (esp_timer_get_time() >= wait_until_us && fos_touch_finger_down()) {
                /* A timed render waits for the lift (its wake ends the
                 * slice), in slices, so a finger held stays a tap's. */
                slice_until_us = esp_timer_get_time() + 50000;
            }
            /* Not under a finger or with a press queued: the settle's GC16 is
             * 580 ms a tap landing meanwhile would wait out, and the press's
             * own picture is on its way. Neither is the clean and the park. */
            bool touching = fos_touch_finger_down() || input_queued();
            int64_t now_us = esp_timer_get_time();
            bool still = fos_grey_settles(fos_touch_finger_down(), input_queued(), s_last_input_us, wait_until_us, now_us);
            if (frameos_nim_available() && !touching && fos_display_settle_due(now_us, still)) {
                settle_panel(false);
            }
            /* What the check after a tap's waveform found outside its render's
             * box goes up now, not with the next tap. */
            if (frameos_nim_available() && !input_queued() && fos_display_followup_due()) settle_panel(true);
            /* The chrome a tap's frames left as it was (its clock came due while
             * someone tapped): drawn now that they stopped. */
            if (frameos_nim_available() && !input_hold_on() && !fos_screen_locked && frameos_nim_chrome_owed()) {
                fos_client_render_now();
            }
            fos_display_pulse_step();
            /* The hash of pictures that came quickly, now that they stopped
             * (a tapping session's is paid as its hold ends, below). */
            if (s_display_state_owed && !fos_input_hold_engaged(&s_input_hold)) {
                int64_t quiet_us = esp_timer_get_time() - s_last_picture_us;
                if (quiet_us >= FOS_PICTURES_FAST_US) {
                    pay_display_state();
                } else {
                    uint32_t due_ms = (uint32_t)((FOS_PICTURES_FAST_US - quiet_us) / 1000) + 1;
                    if (due_ms < max_slice) max_slice = due_ms;
                }
            }
            /* An experimental waveform's stock refresh, in a quiet moment;
             * the slice ends when the quiet is over. */
            if (!touching) {
                uint32_t stock_ms = stock_refresh_if_quiet();
                if (stock_ms < max_slice) max_slice = stock_ms;
            }
            if (!touching) fos_display_park_if_idle(esp_timer_get_time());
            wait_brightness();
            /* A box that scrolls has rows to draw before they come into sight
             * (a finger on it, or the way it moved): the wait polls, and each
             * empty poll draws a slice, so a tap still goes first. */
            bool idle_work = renders_locally(config) && frameos_nim_idle_pending();
            /* Whatever keeps the passes coming (that poll, a bit set again at
             * every pass), a loop that has not slept for 50 ms sleeps a tick:
             * the idle task on this core and what shares it get their turn. */
            if (fos_wake_idle_rests(esp_timer_get_time(), idle_slept_us)) {
                vTaskDelay(1);
                idle_slept_us = esp_timer_get_time();
            }
            const EventBits_t waited = RENDER_NOW_BIT | INPUT_EVENTS_BIT | COMMANDS_BIT | RELEASE_BIT |
                                       SCENE_RENDER_BIT | LINK_BIT | RESTART_NOTICE_BIT;
            TickType_t ticks =
                idle_work ? 0 : fos_wake_slice_ticks(slice_until_us - esp_timer_get_time(), max_slice, portTICK_PERIOD_MS);
            /* The wait returns the whole group, START_RENDER_LOOP_BIT (set
             * for good) included: what woke it is the bits it waits for. */
            EventBits_t bits = xEventGroupWaitBits(s_events, waited, pdTRUE, pdFALSE, ticks) & waited;
            if (bits == 0 && ticks > 0) idle_slept_us = esp_timer_get_time();
            if (fos_wake_idle_work_due(idle_work, bits, waited, input_queued())) frameos_nim_idle_work();
            if (bits & RESTART_NOTICE_BIT) serve_restart_notice();
            /* A cloud check-in through its queue (or out of time) closes
             * here, so the socket is down well before the next pull. */
            fos_cloud_checkin_poll();
            bool nim = renders_locally(config);
            /* Somebody wants a render. Decided below: now, or — while a voice
             * session holds the panel — when it releases, in one pass. */
            bool want_render = (bits & RENDER_NOW_BIT) != 0;
            /* The scene's own ask, after a touch or a key: a burst's frame. */
            bool scene_asked = (bits & SCENE_RENDER_BIT) != 0;
            if (bits & COMMANDS_BIT) {
                /* The backend nudged: it just queued something for an awake
                 * frame. Pull now (the link task does while it has the round
                 * trips; what it pulls comes back by LINK_BIT); whatever the
                 * commands asked for (a render, a switch) is picked up by the
                 * checks below. Before the release bit: the voice relay asks
                 * for this pull on this task, then releases, so the pulled
                 * state is in this pass's render. */
                if (serve_commands_nudge() && nim) {
                    fos_scenes_apply_pending_selection();
                }
                if (fos_client_render_pending()) {
                    xEventGroupClearBits(s_events, RENDER_NOW_BIT);
                    want_render = true;
                }
            }
            /* What the backend link task found (commands it pulled, scenes or
             * settings that changed), applied here, on the task that may. */
            if (bits & LINK_BIT) {
                if (serve_link(config)) want_render = true;
                if (fos_client_render_pending()) {
                    xEventGroupClearBits(s_events, RENDER_NOW_BIT);
                    want_render = true;
                }
            }
            /* INPUT_EVENTS_BIT ends the slice early and nothing more: the
             * press is delivered just below, and the render-requested check
             * after it decides whether a frame follows. */
            if (nim && !input_hold_on() && fos_scenes_patch_pending()) {
                /* One scene stored or removed (USB, HTTP, the cloud): the
                 * catalog now, and a render only if it is the scene showing.
                 * Flash reads, so it waits out a tap too. */
                fos_scenes_apply_pending();
                if (fos_scenes_switched_pending()) want_render = true;
            }
            if (nim) {
                process_input_events();
                /* An event from HTTP, the cloud or the console: to the scene
                 * now, not at the next pass an interval away. Whether a frame
                 * follows is the scene's to say, read just below. */
                deliver_deferred_events();
                /* Wall-clock schedule (setCurrentScene at 07:00 etc.) —
                 * evaluated on the render task, like every Nim call. */
                if (fos_schedule_tick()) want_render = true;
                if (frameos_nim_render_requested()) scene_asked = true;
                /* What that input asked for (fos_events.c turns the runtime's
                 * ask into SCENE_RENDER_BIT) is this pass's, not the next
                 * wait's: that wait returned at once with the finger's next
                 * move, delivered it too, and only then drew. Two moves'
                 * handlers a frame, ~9 ms each, were half of a drag's frame
                 * on a SenseCAP Indicator (2026-12-20). */
                if ((xEventGroupClearBits(s_events, SCENE_RENDER_BIT) & SCENE_RENDER_BIT) != 0) scene_asked = true;
                /* Input handled, and nothing to draw: its loading mark, begun
                 * in case the handler took long, goes. */
                if (s_input_mark_open && !scene_asked && !want_render) {
                    s_input_mark_open = false;
                    fos_client_loading_end();
                }
                /* A burst a second over: its summary, and what its last
                 * frame skipped when that one was quiet. */
                finish_burst();
            } else {
                /* Rendered on the server: the same producers fill the relay
                 * (a schedule entry and an HTTP event ask for the pull
                 * themselves), and a key or a touch is sent once decided. */
                process_input_events();
                deliver_deferred_events();
                if (fos_schedule_tick() || (relay_unsent() && !remote_input_undecided())) want_render = true;
            }
            /* Nobody has touched it for a while: what the input hold put
             * off, and whatever that brought is picked up below. */
            if (fos_input_hold_release(&s_input_hold, esp_timer_get_time())) {
                /* The last tap's picture and its hash: on flash now, and to the
                 * backend, which a picture without one was not pushed to. */
                bool owed_state = s_display_state_owed;
                pay_display_state();
                if (owed_state && s_link_on && s_display_state_valid && renders_locally(config)) {
                    char scene_id[128];
                    char scene_name[128];
                    current_scene_details(scene_id, sizeof(scene_id), scene_name, sizeof(scene_name));
                    if (picture_push_wanted(scene_id)) link_publish_picture(scene_id);
                }
                run_held_network(config);
                if (fos_client_render_pending()) {
                    xEventGroupClearBits(s_events, RENDER_NOW_BIT);
                    want_render = true;
                }
                if (nim && fos_scenes_work_pending()) want_render = true;
            }
            /* A code started (the verb wakes this wait), answered, replaced
             * or expired: within a second, whatever the interval. */
            if (lan_access_panel_changed()) want_render = true;
            /* Unplugged: the next pass now, which reads the cell and sleeps. */
            if (usb_left_while_waiting(config)) wait_until_us = esp_timer_get_time();
            /* Awake for a sound alone, and it ended: the next pass now, which
             * sleeps. */
            if (s_pass_sleep_held_by_sound && !fos_player_keeps_awake() && !fos_record_active()) {
                s_pass_sleep_held_by_sound = false;
                wait_until_us = esp_timer_get_time();
            }
            if (render_held() && esp_timer_get_time() >= wait_until_us) {
                /* The interval ran out under the hold: that render is owed
                 * to the release too. */
                s_render_owed = true;
                wait_until_us = esp_timer_get_time() + 1000000;
            }
            if (bits & RELEASE_BIT) {
                voice_progress_end();
                /* The voice session is over and its answer is pending. A
                 * render owed from the hold (the chat's switch, its state, an
                 * interval that ran out) carries the notice; with none, the
                 * last image is repainted with it (repaint_with_notice). */
                if (want_render || s_render_owed || (s_notice_pending && !repaint_snapshot(true))) {
                    want_render = true;
                }
                s_render_owed = false;
            }
            /* A tap on the notice or a key asked it off: the image alone
             * again, unless a render is about to do that anyway. Without a
             * snapshot to repaint, the scene renders. */
            if (!want_render && !scene_asked && notice_dismissal_due()) {
                frameos_nim_log_hook("{\"event\":\"voice:dismissed\",\"source\":\"esp32\"}");
                if (!repaint_snapshot(false)) want_render = true;
            }
            /* The answer has been read: the panel goes back to the image
             * alone, unless a render is about to do that anyway. */
            if (!want_render && !scene_asked && notice_expired() && !render_held() &&
                !repaint_snapshot(false)) {
                s_notice_shown_us = 0; /* no snapshot to repaint from; the next render clears it */
            }
            if (want_render || scene_asked) {
                if (render_held()) {
                    /* A voice session is in flight: the chat's switch takes
                     * effect now (its state, the next command, goes to the
                     * new scene) and the render waits for the answer. */
                    s_render_owed = true;
                    if (nim) fos_scenes_apply_pending_selection();
                } else {
                    s_render_owed = false;
                    s_scene_render = !want_render;
                    if (scene_asked && !want_render && nim) glass_slot_wait();
                    s_input_served = nim && fos_display_fast();
                    force_render = true;
                    break;
                }
            } else if (s_render_owed && !render_held()) {
                /* The hold ran out without a release (the relay task is
                 * gone): render what it held back. */
                s_render_owed = false;
                force_render = true;
                break;
            }
        } while (fos_idle_wait_goes_on(esp_timer_get_time(), wait_until_us, fos_display_refreshing()) ||
                 fos_timed_render_waits_for_finger(esp_timer_get_time(), wait_until_us, fos_touch_finger_down()));
        if (!force_render) wait_ended_us = wait_until_us;
    }
}

void fos_client_start(void)
{
    if (s_events) return;
    s_events = xEventGroupCreate();
    s_snapshot_lock = xSemaphoreCreateMutex();
    const esp_timer_create_args_t press_light_args = {
        .callback = press_light_off,
        .name = "fos_press_led",
    };
    if (esp_timer_create(&press_light_args, &s_press_light_timer) != ESP_OK) s_press_light_timer = NULL;
    s_restart_notice_done = xSemaphoreCreateBinary();
    /* Before any producer: HTTP, the cloud and the console start later. */
    s_relay_lock = xSemaphoreCreateMutexStatic(&s_relay_lock_buf);
    frameos_nim_set_display_power_hook(display_power);
    fos_framebuffer_set_lend_hook(snapshot_before_lend);
    fos_display_set_before_write_hook(snapshot_before_panel_write);
    const esp_timer_create_args_t frame_timer_args = {
        .callback = frame_timer_fired,
        .name = "fos_frame",
    };
    if (esp_timer_create(&frame_timer_args, &s_frame_timer) != ESP_OK) s_frame_timer = NULL;
    if (!s_events || !s_snapshot_lock) {
        ESP_LOGE(TAG, "render task init failed: event group or snapshot lock unavailable");
        if (s_events) {
            vEventGroupDelete(s_events);
            s_events = NULL;
        }
        if (s_snapshot_lock) {
            vSemaphoreDelete(s_snapshot_lock);
            s_snapshot_lock = NULL;
        }
        return;
    }
    /* Nim render + pixie + the QuickJS interpreter share this stack; QuickJS
     * is capped at 20KB (fos_qjs_glue.c), 40KB leaves room beneath it. The
     * stack must stay in internal RAM because scene loading reads SPIFFS while
     * the flash cache may be disabled; reserve it early, then resume after
     * HTTP/HTTPS have started. */
    /* On an RGB LCD the render task shares core 1 with the panel's refill
     * interrupt (lcd_st7701s_rgb.c): its bulk PSRAM copies pause while the
     * refill runs. Every other board leaves it to the scheduler. */
#if CONFIG_FREERTOS_NUMBER_OF_CORES > 1
    BaseType_t core = fos_display_is_lcd() ? 1 : tskNO_AFFINITY;
#else
    BaseType_t core = tskNO_AFFINITY;
#endif
    BaseType_t created = xTaskCreatePinnedToCore(client_task, "fos_client", CLIENT_TASK_STACK_BYTES,
                                                 NULL, 5, &s_client_task, core);
    if (created != pdPASS) {
        ESP_LOGE(TAG, "render task start failed: internal=%u psram=%u",
                 (unsigned)heap_caps_get_free_size(MALLOC_CAP_INTERNAL),
                 (unsigned)heap_caps_get_free_size(MALLOC_CAP_SPIRAM));
        vEventGroupDelete(s_events);
        vSemaphoreDelete(s_snapshot_lock);
        s_events = NULL;
        s_snapshot_lock = NULL;
    } else {
        ESP_LOGI(TAG, "render task allocated");
        /* The backend's round trips, off the render task (the link task,
         * above): only a frame with a backend makes them. Low priority: a
         * render or a tap goes first. Not on the classic ESP32: its internal
         * RAM has no room for a second task's stack beside the picture, and
         * the render task makes the round trips itself, as it does when the
         * task does not start. */
#if !CONFIG_IDF_TARGET_ESP32
        if (fos_config()->backend_url[0]) {
            s_link_round = xSemaphoreCreateMutex();
            if (s_link_round == NULL ||
                xTaskCreatePinnedToCore(backend_link_task, "fos_link", LINK_TASK_STACK, NULL,
                                        tskIDLE_PRIORITY + 2, &s_link_task, tskNO_AFFINITY) != pdPASS) {
                s_link_task = NULL;
                ESP_LOGW(TAG, "backend link task did not start: the render task keeps the round trips");
            }
        }
#endif
    }
}

void fos_client_resume(void)
{
    if (s_events) {
        xEventGroupSetBits(s_events, START_RENDER_LOOP_BIT);
        ESP_LOGI(TAG, "render task started");
    }
}
