// FrameOS thin client for Raspberry Pi Pico W / Pico 2 W.
//
// Boot: load config → hold the power latch → note what woke the board →
// join Wi-Fi, or open the setup hotspot when there is no network to join.
// Then one loop: pull settings and the rendered panel payload from the
// control plane (a self-hosted backend, or FrameOS Cloud: pk_cloud.h) when
// the scene wants its next picture (or when a button, the console, or the
// plane asks), draw it, ship the log, check in with the cloud, and — in
// battery mode — cut the power until the RTC or a button brings the board
// back.
//
// Everything a person needs is reachable three ways: the USB console (also
// the browser's `usb_api`), the setup hotspot's page, and the HTTP API on the
// LAN. See README.md.
#include <stdio.h>
#include <string.h>

#include "hardware/gpio.h"
#include "pico/stdlib.h"

#include "pk_buttons.h"
#include "pk_cloud.h"
#include "pk_cloud_store.h"
#include "pk_config.h"
#include "pk_console.h"
#include "pk_display.h"
#include "pk_hotspot.h"
#include "pk_httpd.h"
#include "pk_leds.h"
#include "pk_log.h"
#include "pk_platform.h"
#include "pk_render.h"
#include "pk_rtc.h"
#include "pk_shiftreg.h"
#include "pk_time.h"
#include "pk_wifi.h"

#define WIFI_CONNECT_TIMEOUT_MS 30000
#define WIFI_RECONNECT_EVERY_MS 30000
// Offline this long with credentials that used to work: reboot, which ends
// in the setup hotspot if the network is really gone.
#define WIFI_OFFLINE_REBOOT_MS (10u * 60u * 1000u)
// A hotspot opened because the saved network did not answer retries it this
// often, unless somebody is using the setup page.
#define PORTAL_RETRY_MS (5u * 60u * 1000u)
// A console line or a hotspot client holds off the power cut this long.
#define KEEP_AWAKE_MS (3u * 60u * 1000u)
#define FAILED_RENDER_RETRY_SECONDS 60u
#define MAX_BUSY_RETRIES 3u
#define BUTTON_POLL_MS 20
// A key held longer than this (stuck, or a cat on the frame) stops holding
// back the render it is part of.
#define BUTTON_HOLD_GIVE_UP_MS 15000u

// Shift register bits (Pimoroni inky_frame.hpp): buttons A-E are 0-4.
#define SR_BUTTON_MASK 0x1Fu
#define SR_RTC_ALARM (1u << 5)
#define SR_EXTERNAL_TRIGGER (1u << 6)

static bool s_render_requested = false;
static pk_buttons_t s_buttons;
static absolute_time_t s_next_button_poll;

static uint32_t now_ms(void)
{
    return to_ms_since_boot(get_absolute_time());
}

static bool has_shift_register(void)
{
    return pk_config()->pins.sr_clock >= 0;
}

static void log_wake(uint8_t wake_bits)
{
    char line[PK_LOG_LINE_MAX];
    uint8_t buttons = wake_bits & SR_BUTTON_MASK;
    if (buttons) {
        int index = 0;
        while (!(buttons & (1u << index))) index++;
        snprintf(line, sizeof(line),
                 "{\"event\":\"wake\",\"source\":\"pico\",\"cause\":\"button\",\"label\":\"%c\"}", 'A' + index);
    } else {
        const char *cause = (wake_bits & SR_RTC_ALARM) ? "timer"
                            : (wake_bits & SR_EXTERNAL_TRIGGER) ? "external"
                                                                : "power";
        snprintf(line, sizeof(line), "{\"event\":\"wake\",\"source\":\"pico\",\"cause\":\"%s\"}", cause);
    }
    pk_log_event(line);
}

static void log_bootup(void)
{
    const pk_config_t *config = pk_config();
    const pk_panel_t *panel = pk_display_current();
    char line[PK_LOG_LINE_MAX];
    snprintf(line, sizeof(line),
             "{\"event\":\"bootup\",\"source\":\"pico\",\"width\":%d,\"height\":%d,\"pixelFormat\":%d,"
             "\"mode\":\"embedded\",\"renderMode\":\"remote\",\"version\":\"%s\",\"panel\":\"%s\","
             "\"ip\":\"%s\",\"wifi\":\"connected\"}",
             panel ? panel->width : 0, panel ? panel->height : 0, panel ? panel->format : 0,
             FRAMEOS_VERSION, config->panel, pk_wifi_ip());
    pk_log_event(line);
}

// Front buttons, on every pk_poll(): the edges go to the scene with the next
// render pull (pk_buttons.h), which the main loop makes once the press they
// belong to is decided. The backend's log then shows what the scene heard.
static void poll_buttons(void)
{
    if (absolute_time_diff_us(get_absolute_time(), s_next_button_poll) > 0) return;
    s_next_button_poll = make_timeout_time_ms(BUTTON_POLL_MS);
    uint8_t held = pk_shiftreg_read(&pk_config()->pins) & SR_BUTTON_MASK;
    uint8_t pressed = pk_buttons_sample(&s_buttons, held, now_ms());
    for (int index = 0; index < PK_BUTTON_COUNT; index++) {
        if (pressed & (1u << index)) pk_leds_button(index);
    }
}

// A press is still being decided (a key down, a tap inside its double-press
// window): the next render waits for it, and the board does not power off.
static bool buttons_deciding(void)
{
    if (!pk_buttons_busy(&s_buttons, now_ms())) return false;
    uint32_t last = s_buttons.count ? s_buttons.edges[s_buttons.count - 1].at_ms : 0;
    return now_ms() - last < BUTTON_HOLD_GIVE_UP_MS;
}

static void gather_requests(void)
{
    pk_platform_sample();
    if (pk_buttons_ready(&s_buttons, now_ms())) s_render_requested = true;
    if (pk_console_take_render_request()) s_render_requested = true;
    switch (pk_httpd_take_action()) {
        case PK_HTTPD_ACTION_RENDER:
            s_render_requested = true;
            break;
        case PK_HTTPD_ACTION_RESTART:
            pk_wait_ms(1000); // let the response leave first
            pk_reboot();
            break;
        default:
            break;
    }
    // The RTC keeps what SNTP said, for the next cold boot.
    if (pk_time_take_sntp_update()) pk_rtc_write_epoch(pk_epoch_or_zero());
}

static bool somebody_is_here(void)
{
    uint32_t console = pk_console_last_activity_ms();
    return console != 0 && now_ms() - console < KEEP_AWAKE_MS;
}

// For the wait-in-place of a USB-powered "deep sleep": anything a person
// does ends it.
static bool sleep_should_end(void)
{
    gather_requests();
    return s_render_requested || somebody_is_here();
}

static void run_portal(void)
{
    const pk_config_t *config = pk_config();
    if (!pk_wifi_start_portal()) return;
    pk_httpd_start();
    pk_leds_connection(PK_LED_BLINK);
    pk_render_show_portal_screen(pk_wifi_portal_ssid(), pk_wifi_portal_psk(), PK_HOTSPOT_IP_STRING);
    pk_leds_activity(PK_LED_OFF);
    uint32_t started = now_ms();
    for (;;) {
        pk_poll();
        gather_requests();
        s_render_requested = false; // nothing to render from in here
        if (pk_config_wifi_ready()) {
            // The saved network may only have been down for a moment.
            uint32_t client = pk_wifi_portal_last_activity_ms();
            uint32_t quiet_since = client > started ? client : started;
            if (now_ms() - quiet_since > PORTAL_RETRY_MS && !somebody_is_here()) {
                pk_logf("wifi: retrying \"%s\"", config->wifi_ssid);
                pk_reboot();
            }
        }
        sleep_ms(1);
    }
}

// Something draws for this board: a backend set on it, or the cloud it is
// enrolled with.
static bool plane_ready(void)
{
    return pk_config_backend_ready() || pk_cloud_renders();
}

// The cloud's turn (pk_cloud.h): what it queued for the frame, the log, and
// when the board is back. True when a pass is owed now: a verb asked for a
// new picture, or somebody did while the session was open.
//
// A board about to cut its power would otherwise go round for as long as
// every session brought another ask, awake on its cells: after a few such
// passes in one wake it sleeps, and the next wake hears the rest.
#define MAX_CLOUD_PASSES_PER_WAKE 3
// The cloud asked for the pass that comes next: its outcome is told as soon
// as it is over, not at the next minute's check-in. A push's progress on the
// owner's page ends at the board's own `render:done` line
// (docs/deploy-progress.md), and that line is in the log a session carries.
static bool s_cloud_report_owed = false;
static bool cloud_turn(uint32_t render_in_seconds, bool power_off)
{
    static unsigned asked_in_a_row = 0;
    s_cloud_report_owed = false;
    pk_cloud_checkin_t checkin = pk_cloud_checkin(render_in_seconds, power_off, pk_config()->deep_sleep);
    if (!checkin.ran) return false;
    if (checkin.reboot) {
        pk_wait_ms(500); // the answer leaves first
        pk_reboot();
    }
    if (!checkin.render) asked_in_a_row = 0;
    else if (!power_off || ++asked_in_a_row <= MAX_CLOUD_PASSES_PER_WAKE) s_render_requested = true;
    s_cloud_report_owed = checkin.render && s_render_requested;
    // The session took seconds: what a person asked for meanwhile counts too.
    gather_requests();
    return s_render_requested;
}

static void show_render_problem(pk_render_result_t result)
{
    const pk_config_t *config = pk_config();
    const pk_cloud_link_t *link = pk_cloud_link();
    char address[64];
    snprintf(address, sizeof(address), "This frame: http://%s/", pk_wifi_ip());
    if (result == PK_RENDER_NOT_CONFIGURED) {
        if (plane_ready()) return; // no panel selected: nothing to draw on
        if (pk_cloud_link_state(link) == PK_CLOUD_PENDING) {
            // A claim code waits: said while the provider has not answered,
            // or why it has not taken it.
            pk_render_show_message("Joining FrameOS Cloud", link->cloud_url,
                                   pk_cloud_error()[0] ? pk_cloud_error() : "This takes a few seconds.", address);
        } else if (link->cloud_url[0] && !config->backend_url[0]) {
            pk_render_show_message("Not linked to FrameOS Cloud", link->cloud_url, pk_cloud_error(),
                                   "Add the frame again in FrameOS Cloud to link it.");
        } else {
            pk_render_show_message("On Wi-Fi, not linked yet",
                                   "Add the frame in FrameOS and connect it over USB,", "or fill in the form at",
                                   address);
        }
    } else if (!pk_render_panel_shows_scene()) {
        // Only while the glass holds no picture: once it does, a plane that
        // is briefly unreachable is no reason to replace it.
        bool cloud = pk_cloud_renders();
        pk_render_show_message(cloud ? "Cannot get a picture from FrameOS Cloud"
                                     : "Cannot get a picture from the backend",
                               cloud ? link->cloud_url : config->backend_url, pk_render_stats()->last_error,
                               address);
    }
}

int main(void)
{
    pk_config_load();
    pk_config_t *config = pk_config();
    // Inky Frame power latch: on battery the 3V3 rail only stays up while
    // HOLD_VSYS_EN (GP2) is driven high — assert it before anything else,
    // or the board powers off the moment the wake source de-asserts.
    if (config->pins.hold_vsys >= 0) {
        gpio_init(config->pins.hold_vsys);
        gpio_set_dir(config->pins.hold_vsys, GPIO_OUT);
        gpio_put(config->pins.hold_vsys, 1);
    }
    // Next, before the finger lifts: which button (or the RTC) woke us. A key
    // still down is a press like any other, starting at the reset.
    uint8_t wake_bits = has_shift_register() ? pk_shiftreg_read(&config->pins) : 0;
    pk_buttons_init(&s_buttons, wake_bits & SR_BUTTON_MASK, now_ms());

    stdio_init_all();
    pk_log_init(pk_epoch_or_zero, pk_console_print_line);
    pk_leds_init();
    pk_leds_activity(PK_LED_ON);
    pk_render_init();
    pk_rtc_init();
    pk_time_seed(pk_rtc_read_epoch());
    s_next_button_poll = get_absolute_time();
    if (has_shift_register()) pk_platform_set_input_poll(poll_buttons);

    printf("\nFrameOS Pico thin client %s (%s)\nframeos> ", FRAMEOS_VERSION, pk_platform_name());
    if (has_shift_register()) log_wake(wake_bits);

    pk_platform_start_watchdog();
    if (!pk_wifi_init()) {
        // No radio, no product; the console still works for a diagnosis.
        for (;;) {
            pk_poll();
            sleep_ms(5);
        }
    }

    pk_platform_sample(); // VBUS: on battery or not decides what follows
    if (!pk_config_wifi_ready() || !pk_wifi_connect(WIFI_CONNECT_TIMEOUT_MS)) {
        // A provisioned frame running off its cells does not open a hotspot
        // because the router blinked: five minutes of access point per wake
        // would empty them in a day. It keeps its picture, sleeps the interval
        // out and tries again. On USB power (somebody is at the desk) and on
        // a board with no network at all, the hotspot is the way in.
        bool battery_sleeper = pk_config_wifi_ready() && plane_ready() &&
                               (config->deep_sleep || config->deep_sleep_on_battery) &&
                               !pk_usb_powered() && pk_rtc_present() && config->pins.hold_vsys >= 0;
        if (battery_sleeper) {
            pk_logf("wifi: no network on battery, sleeping %us before the next try",
                    (unsigned)PK_INTERVAL_DEFAULT_SECONDS);
            pk_rtc_sleep(PK_INTERVAL_DEFAULT_SECONDS, sleep_should_end);
            // Still here: USB power arrived, or somebody is at the console.
            pk_reboot();
        }
        run_portal(); // never returns: it ends in a reboot
    }
    pk_leds_connection(PK_LED_ON);
    pk_time_start_sntp();
    pk_wifi_start_mdns();
    pk_httpd_start();
    log_bootup();
    pk_leds_activity(PK_LED_OFF);

    absolute_time_t next_render = get_absolute_time(); // render once at boot
    uint32_t offline_since = 0;
    unsigned busy_retries = 0;
    absolute_time_t next_reconnect = get_absolute_time();
    for (;;) {
        pk_poll();
        gather_requests();

        if (!pk_wifi_connected()) {
            pk_leds_connection(PK_LED_BLINK);
            if (offline_since == 0) offline_since = now_ms() ? now_ms() : 1;
            if (now_ms() - offline_since > WIFI_OFFLINE_REBOOT_MS && !somebody_is_here()) {
                pk_logf("wifi: offline for %u minutes, restarting", WIFI_OFFLINE_REBOOT_MS / 60000u);
                pk_reboot();
            }
            if (absolute_time_diff_us(get_absolute_time(), next_reconnect) <= 0) {
                if (pk_wifi_connect(WIFI_CONNECT_TIMEOUT_MS)) offline_since = 0;
                next_reconnect = make_timeout_time_ms(WIFI_RECONNECT_EVERY_MS);
            }
            sleep_ms(1);
            continue;
        }
        offline_since = 0;
        pk_leds_connection(PK_LED_ON);

        // A claim code waiting to be spent: the pass after it shows what
        // came of it (the first picture, or why there is none).
        if (pk_cloud_enroll_poll()) s_render_requested = true;

        bool due = absolute_time_diff_us(get_absolute_time(), next_render) <= 0;
        // A press still being decided is part of this render: wait for it
        // (its double-press window is 350 ms; a panel refresh is 30 s).
        if ((!due && !s_render_requested) || buttons_deciding()) {
            // Between two passes a board that stays awake still hears the
            // cloud once a minute: nothing else can reach it there.
            if (!buttons_deciding() && pk_cloud_enrolled() && pk_cloud_checkin_due()) {
                int64_t left_us = absolute_time_diff_us(get_absolute_time(), next_render);
                cloud_turn(left_us > 0 ? (uint32_t)(left_us / 1000000) : 0, false);
            }
            sleep_ms(1);
            continue;
        }
        s_render_requested = false;

        pk_render_sync_settings();
        uint32_t retry_after = 0;
        uint32_t scene_wants = 0;
        static char input[PK_BUTTONS_JSON_MAX];
        size_t input_edges = 0;
        size_t input_len = pk_buttons_json(&s_buttons, now_ms(), input, sizeof(input), &input_edges);
        bool input_taken = false;
        pk_render_result_t result =
            pk_render_once(&retry_after, &scene_wants, input_edges ? input : NULL, input_edges ? input_len : 0,
                           &input_taken);
        if (input_taken) pk_buttons_consume(&s_buttons, input_edges);
        // The scene paces the frame: the backend says when the scene it drew
        // wants its next picture. A frame has no interval of its own: before
        // any answer said (an older backend, a failed first pass) it is
        // PK_INTERVAL_DEFAULT_SECONDS, and a failed pass keeps the last pace
        // a scene asked for.
        static uint32_t s_scene_seconds = 0;
        if (scene_wants > 0) s_scene_seconds = scene_wants;
        uint32_t interval_seconds = s_scene_seconds > 0 ? s_scene_seconds : PK_INTERVAL_DEFAULT_SECONDS;
        if (interval_seconds < PK_INTERVAL_MIN_SECONDS) interval_seconds = PK_INTERVAL_MIN_SECONDS;
        uint32_t wait_seconds = interval_seconds;
        // A backend whose queue stays full must not keep a battery frame
        // awake: after a few polite retries it counts as a failed pass.
        if (result == PK_RENDER_RETRY_LATER && ++busy_retries > MAX_BUSY_RETRIES) {
            result = PK_RENDER_FAILED;
        }
        if (result != PK_RENDER_RETRY_LATER) busy_retries = 0;
        if (result == PK_RENDER_RETRY_LATER) {
            wait_seconds = retry_after < wait_seconds ? retry_after : wait_seconds;
        } else if (result == PK_RENDER_FAILED || result == PK_RENDER_NOT_CONFIGURED) {
            show_render_problem(result);
            if (wait_seconds > FAILED_RENDER_RETRY_SECONDS) wait_seconds = FAILED_RENDER_RETRY_SECONDS;
        }

        // Battery mode. A failed pass sleeps the full interval all the same:
        // retrying every minute against a backend that is down would empty
        // the cells for nothing.
        bool sleep_wanted = config->deep_sleep || (config->deep_sleep_on_battery && !pk_usb_powered());
        bool can_sleep = pk_rtc_present() && config->pins.hold_vsys >= 0;
        // Presses made during the pass go out before the power does.
        bool buttons_quiet = s_buttons.count == 0 && !buttons_deciding();
        bool sleeping = sleep_wanted && can_sleep && plane_ready() && result != PK_RENDER_RETRY_LATER &&
                        !somebody_is_here() && buttons_quiet;

        // The cloud's turn. Always before the power goes, as that wake is
        // the only chance; else at most once a minute.
        if (pk_cloud_enrolled() && (sleeping || s_cloud_report_owed || pk_cloud_checkin_due())) {
            if (cloud_turn(sleeping ? interval_seconds : wait_seconds, sleeping)) {
                next_render = get_absolute_time();
                continue;
            }
            sleeping = sleeping && !somebody_is_here() && s_buttons.count == 0 && !buttons_deciding();
        }

        if (sleeping) {
            char line[PK_LOG_LINE_MAX];
            snprintf(line, sizeof(line),
                     "{\"event\":\"sleep\",\"source\":\"pico\",\"wakeInSeconds\":%lu,\"onBattery\":%s}",
                     (unsigned long)interval_seconds, pk_usb_powered() ? "false" : "true");
            pk_log_event(line);
            pk_render_flush_logs();
            pk_rtc_sleep(interval_seconds, sleep_should_end);
            // Still here: USB power. Carry on as if freshly woken.
            next_render = get_absolute_time();
            continue;
        }

        pk_render_flush_logs();
        if (wait_seconds > 4000000u) wait_seconds = 4000000u; // make_timeout_time_ms takes 32 bits
        next_render = make_timeout_time_ms(wait_seconds * 1000u);
    }
}
