#include "pk_cloud.h"

#include <stdarg.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>

#include "mbedtls/sha256.h"
#include "pico/rand.h"
#include "pico/stdlib.h"

#include "fos_checkin.h"
#include "fos_cloud_link.h"
#include "fos_url_guard.h"
#include "pk_cloud_store.h"
#include "pk_config.h"
#include "pk_display.h"
#include "pk_http.h"
#include "pk_json.h"
#include "pk_log.h"
#include "pk_platform.h"
#include "pk_render.h"
#include "pk_rtc.h"
#include "pk_wifi.h"
#include "pk_ws.h"

#define ENROLL_TIMEOUT_MS 30000
#define ENROLL_ANSWER_MAX 2048
#define ENROLL_RETRY_MIN_MS 15000u
#define ENROLL_RETRY_MAX_MS (10u * 60u * 1000u)
#define DIAL_TIMEOUT_MS 20000
#define LOG_BATCH_BYTES 4096u
#define LOG_MAX_BATCHES 6

static char s_error[96];
static bool s_session_open = false;
static bool s_enrolling = false;
static int64_t s_last_checkin_end_us = -1;
static fos_cloud_redial_t s_enroll_redial = {.window_ms = ENROLL_RETRY_MIN_MS};
static absolute_time_t s_next_enroll;
static bool s_enroll_tried = false;

static void set_error(const char *fmt, ...) __attribute__((format(printf, 1, 2)));
static void set_error(const char *fmt, ...)
{
    va_list args;
    va_start(args, fmt);
    vsnprintf(s_error, sizeof(s_error), fmt, args);
    va_end(args);
}

static int64_t now_us(void)
{
    return (int64_t)to_us_since_boot(get_absolute_time());
}

const char *pk_cloud_error(void)
{
    return s_error;
}

bool pk_cloud_session_open(void)
{
    return s_session_open;
}

bool pk_cloud_busy(void)
{
    return s_session_open || s_enrolling;
}

bool pk_cloud_enrolled(void)
{
    const pk_cloud_link_t *link = pk_cloud_link();
    // A new claim token waiting does not take the identity the board has.
    return link->cloud_url[0] && link->access_token[0] && link->frame_id[0];
}

bool pk_cloud_renders(void)
{
    return pk_cloud_enrolled() && pk_config()->backend_url[0] == '\0';
}

void pk_cloud_device(pk_cloud_device_t *device)
{
    static char backend[FOS_URL_GUARD_LEN];
    const pk_config_t *config = pk_config();
    const pk_panel_t *panel = pk_display_current();
    memset(device, 0, sizeof(*device));
    device->version = FRAMEOS_VERSION;
    device->platform = pk_platform_name();
    device->panel = config->panel;
    device->preset = config->hardware_preset;
    device->name = config->name[0] ? config->name : config->hostname;
    device->width = panel ? panel->width : 0;
    device->height = panel ? panel->height : 0;
    device->pixel_format = panel ? panel->format : 0;
    device->rotate = (config->rotate_quarters & 3) * 90;
    device->rtc = pk_rtc_present();
    // Its origin alone, never a path; a URL that cannot be read still says a
    // backend is there (the ESP32's add_hardware_json).
    backend[0] = '\0';
    if (config->backend_url[0] && !fos_url_origin(config->backend_url, backend, sizeof(backend))) {
        snprintf(backend, sizeof(backend), "unknown");
    }
    device->backend = backend;
}

// The board's key, made once and kept through every link it ever has: 32
// bytes hashed from 64 draws of the SDK's generator, each of which mixes in
// fresh samples of the ring oscillator (the RP2350's TRNG), the clock and a
// bus counter. The seed never leaves the board.
static bool ensure_key(pk_cloud_link_t *link)
{
    if (link->has_key) return true;
    uint64_t draws[64];
    for (size_t i = 0; i < sizeof(draws) / sizeof(draws[0]); i++) draws[i] = get_rand_64();
    int failed = mbedtls_sha256_ret((const unsigned char *)draws, sizeof(draws), link->seed, 0);
    memset(draws, 0, sizeof(draws));
    if (failed) return false;
    link->has_key = 1;
    return pk_config_save();
}

static void log_cloud(const char *event, const char *status, const char *detail)
{
    char escaped[160];
    pk_json_escape(detail ? detail : "", escaped, sizeof(escaped));
    char line[PK_LOG_LINE_MAX];
    snprintf(line, sizeof(line), "{\"event\":\"%s\",\"source\":\"pico\",\"status\":\"%s\"%s%s%s}", event, status,
             escaped[0] ? ",\"message\":\"" : "", escaped, escaped[0] ? "\"" : "");
    pk_log_event(line);
}

// ------------------------------------------------------------ enrollment

bool pk_cloud_enroll_poll(void)
{
    pk_cloud_link_t *link = pk_cloud_link();
    if (pk_cloud_link_state(link) != PK_CLOUD_PENDING || !pk_wifi_connected()) return false;
    // The cloud does not take a frame another plane holds.
    if (pk_config()->backend_url[0]) {
        set_error("not enrolling: a backend is set on this frame");
        return false;
    }
    if (s_enroll_tried && absolute_time_diff_us(get_absolute_time(), s_next_enroll) > 0) return false;
    s_enroll_tried = true;
    fos_cloud_redial_attempt(&s_enroll_redial);
    if (!ensure_key(link)) {
        set_error("could not make or keep the frame's key");
        s_next_enroll = make_timeout_time_ms(ENROLL_RETRY_MAX_MS);
        return false;
    }

    static char body[PK_CLOUD_REPLY_MAX];
    static char answer[ENROLL_ANSWER_MAX];
    pk_cloud_device_t device;
    pk_cloud_device(&device);
    size_t len = pk_cloud_build_enroll(body, sizeof(body), &device, link->claim_token, link->seed);
    char url[PK_URL_LEN + 32];
    snprintf(url, sizeof(url), "%s/api/frames/enroll", link->cloud_url);
    answer[0] = '\0';
    pk_http_buffer_t buffer = {.data = answer, .cap = sizeof(answer), .len = 0};
    pk_http_request_t request = {
        .method = "POST",
        .url = url,
        .content_type = "application/json",
        .body = body,
        .body_len = len,
        .timeout_ms = ENROLL_TIMEOUT_MS,
        .sink = pk_http_buffer_sink,
        .sink_arg = &buffer,
    };
    // A console line that writes the link or restarts the board waits for
    // the answer (pk_console.c): the request reads the token where it lies,
    // and a restart in the middle of it leaves the enrollment to a replay.
    s_enrolling = true;
    pk_http_result_t result = pk_http_request(&request);
    s_enrolling = false;
    // The sink only sees the body of a 200; what a refusal said is in the
    // status alone.
    int status = len > 0 && result.status > 0 ? result.status : 0;
    fos_cloud_answer_t verdict = fos_cloud_enroll_answer(status, false);
    static pk_cloud_enrollment_t enrollment;
    if (verdict == FOS_CLOUD_ANSWER_OK) {
        if (result.complete && pk_cloud_read_enrollment(answer, buffer.len, &enrollment)) {
            // Where the socket is, when it is not the provider's own host:
            // kept only while the shared rules take it.
            if (enrollment.ws_url[0] && (!fos_url_transport_ok(enrollment.ws_url, true, NULL) ||
                                         !fos_ws_url_matches_provider(enrollment.ws_url, link->cloud_url))) {
                enrollment.ws_url[0] = '\0';
            }
            pk_cloud_link_enrolled(link, enrollment.access_token, enrollment.frame_id, enrollment.ws_path,
                                   enrollment.ws_url);
            memset(&enrollment, 0, sizeof(enrollment));
            memset(answer, 0, sizeof(answer));
            bool saved = pk_config_save();
            s_error[0] = '\0';
            fos_cloud_redial_reset(&s_enroll_redial, ENROLL_RETRY_MIN_MS);
            s_last_checkin_end_us = -1; // the first pass checks in
            log_cloud("cloud:enroll", saved ? "enrolled" : "enrolled_unsaved", link->frame_id);
            return true;
        }
        set_error("the cloud's answer was no enrollment");
        verdict = FOS_CLOUD_ANSWER_AGAIN;
    } else if (verdict == FOS_CLOUD_ANSWER_REFUSED) {
        // Unknown, expired or spent: the same token is never tried again.
        char ignored[32];
        pk_cloud_link_set(link, "claim_token", "", ignored, sizeof(ignored));
        pk_config_save();
        set_error("the claim code was refused (HTTP %d): make a new one", status);
        log_cloud("cloud:enroll", "refused", s_error);
        return true;
    } else if (status == 0) {
        set_error("cannot reach %s to enroll", link->cloud_url);
    } else if (status == 403) {
        // The account's plan has no room for a frame the cloud draws for
        // (or for a frame at all): the token keeps, and so does the try.
        set_error("the account's plan has no room for this frame (HTTP 403)");
    } else {
        set_error("enrollment answered HTTP %d", status);
    }
    uint32_t delay = fos_cloud_redial_delay(&s_enroll_redial, ENROLL_RETRY_MAX_MS, pk_random32());
    s_next_enroll = make_timeout_time_ms(delay ? delay : ENROLL_RETRY_MIN_MS);
    log_cloud("cloud:enroll", "waiting", s_error);
    return false;
}

// -------------------------------------------------------------- check-in

bool pk_cloud_checkin_due(void)
{
    return fos_checkin_due(now_us(), s_last_checkin_end_us, false);
}

// The socket's address: where enrollment said it is, else the provider's
// own host at the path it gave.
static bool socket_url(const pk_cloud_link_t *link, char *out, size_t cap)
{
    // The enrollment's own address for the socket, held to the rule again as
    // it is dialed (the rule every client follows, fos_ws_url_matches_provider);
    // one that no longer passes is the ws_path flow, never an error.
    if (link->ws_url[0] && fos_url_transport_ok(link->ws_url, true, NULL) &&
        fos_ws_url_matches_provider(link->ws_url, link->cloud_url)) {
        int len = snprintf(out, cap, "%s", link->ws_url);
        return len > 0 && (size_t)len < cap;
    }
    const char *rest = NULL;
    const char *scheme = NULL;
    if (strncmp(link->cloud_url, "https://", 8) == 0) {
        scheme = "wss://";
        rest = link->cloud_url + 8;
    } else if (strncmp(link->cloud_url, "http://", 7) == 0) {
        scheme = "ws://";
        rest = link->cloud_url + 7;
    } else {
        return false;
    }
    int len = snprintf(out, cap, "%s%s%s", scheme, rest, link->ws_path[0] ? link->ws_path : PK_CLOUD_DEFAULT_WS_PATH);
    return len > 0 && (size_t)len < cap;
}

// One more rejection of the frame's credentials; at the third in a row the
// board goes back to having a provider and nothing to join it with.
static void rejected(pk_cloud_link_t *link, const char *how)
{
    fos_cloud_redial_t count = {.rejections = link->rejections};
    if (fos_cloud_rejected(&count)) {
        pk_cloud_link_forget_identity(link);
        set_error("the cloud no longer knows this frame: link it again");
        log_cloud("cloud:link", "demoted", how);
    } else {
        link->rejections = count.rejections;
        set_error("the cloud refused the frame's credentials (%s)", how);
        log_cloud("cloud:link", "rejected", how);
    }
    pk_config_save();
}

static void send_logs(void)
{
    char *body = malloc(LOG_BATCH_BYTES);
    if (body == NULL) return;
    for (int batch = 0; batch < LOG_MAX_BATCHES && pk_ws_is_open(); batch++) {
        uint32_t cursor = 0;
        size_t len = pk_log_build_cloud_batch(body, LOG_BATCH_BYTES, &cursor);
        if (len == 0 || !pk_ws_send(body, len)) break;
        pk_log_mark_uploaded(cursor);
    }
    free(body);
}

static void send_metrics(void)
{
    const pk_render_stats_t *render = pk_render_stats();
    char metrics[200];
    snprintf(metrics, sizeof(metrics),
             "{\"uptimeSeconds\":%lu,\"freeHeapKB\":%lu,\"wifiRssi\":%d,\"renders\":%lu,\"renderLastMs\":%lu,"
             "\"onBattery\":%s}",
             (unsigned long)pk_uptime_seconds(), (unsigned long)(pk_free_heap() / 1024u), pk_wifi_rssi_cached(),
             (unsigned long)render->count, (unsigned long)render->last_ms, pk_usb_powered() ? "false" : "true");
    char message[260];
    size_t len = pk_cloud_build_metrics(message, sizeof(message), metrics);
    if (len > 0) pk_ws_send(message, len);
}

pk_cloud_checkin_t pk_cloud_checkin(uint32_t render_in_seconds, bool power_off, bool always)
{
    pk_cloud_checkin_t out = {0};
    pk_cloud_link_t *link = pk_cloud_link();
    pk_config_t *config = pk_config();
    if (!pk_cloud_enrolled() || !pk_wifi_connected()) return out;
    static char url[PK_URL_LEN + PK_CLOUD_PATH_LEN + 8];
    if (!socket_url(link, url, sizeof(url))) return out;

    out.ran = true;
    int64_t opened_us = now_us();
    int http_status = 0;
    if (!pk_ws_open(url, link->access_token, PK_CLOUD_MESSAGE_MAX, DIAL_TIMEOUT_MS, &http_status)) {
        if (fos_cloud_dial_rejected(http_status)) {
            char how[24];
            snprintf(how, sizeof(how), "HTTP %d", http_status);
            rejected(link, how);
        } else if (http_status != 0) {
            set_error("the cloud's socket answered HTTP %d", http_status);
            log_cloud("cloud:checkin", "refused", s_error);
        } else {
            set_error("cannot reach the cloud's socket");
            log_cloud("cloud:checkin", "unreachable", NULL);
        }
        s_last_checkin_end_us = now_us();
        return out;
    }
    s_session_open = true;

    static char reply[PK_CLOUD_REPLY_MAX];
    pk_cloud_device_t device;
    pk_cloud_device(&device);
    size_t hello = pk_cloud_build_hello(reply, sizeof(reply), &device);
    if (hello > 0) pk_ws_send(reply, hello);

    bool ready = false, logs = false, metrics = false;
    int pending = -1, handled = 0;
    int64_t last_verb_us = opened_us;
    fos_checkin_progress_t progress = FOS_CHECKIN_WAITING;
    while (pk_ws_is_open()) {
        pk_ws_message_t message;
        while (pk_ws_next(&message)) {
            pk_cloud_outcome_t outcome;
            size_t len = 0;
            if (message.kind == PK_WS_OP_TEXT) {
                len = pk_cloud_handle(message.data, message.len, message.truncated, config, &device, link->seed,
                                      reply, sizeof(reply), &outcome);
                // Kept before it is acknowledged, or not acknowledged.
                if (outcome.changed && !pk_config_save()) {
                    len = pk_cloud_build_refusal(message.data, message.len, "persist_failed", reply, sizeof(reply));
                }
            } else {
                memset(&outcome, 0, sizeof(outcome));
            }
            pk_ws_pop();
            if (outcome.changed) pk_cloud_device(&device); // a `state` after it says the new rotation
            if (len > 0) pk_ws_send(reply, len);
            if (outcome.ready) {
                ready = true;
                pending = outcome.pending;
                logs = outcome.logs_granted;
                metrics = outcome.metrics_granted;
                last_verb_us = now_us();
                s_error[0] = '\0';
                // The provider took the credentials: the row of rejections is over.
                if (link->rejections) {
                    link->rejections = 0;
                    pk_config_save();
                }
            }
            if (outcome.verb) {
                handled++;
                last_verb_us = now_us();
                out.render = out.render || outcome.render;
                out.reboot = out.reboot || outcome.reboot;
                if (config->debug) pk_logf("cloud: %s", outcome.type);
            }
        }
        progress = fos_checkin_progress(ready, pending, handled, false, now_us(), opened_us, last_verb_us);
        if (progress != FOS_CHECKIN_WAITING) break;
        pk_wait_ms(2);
    }

    // What the hub hears last is when the board is back. One about to cut
    // its power sleeps until its next pass; one that stays up (or has a pass
    // to run first) is only between two check-ins, a minute apart.
    bool sleeps = power_off && !out.render && !out.reboot;
    uint32_t back_in = sleeps ? render_in_seconds : fos_checkin_back_in_seconds(0);
    if (back_in < 1) back_in = 1;
    if (ready && pk_ws_is_open()) {
        // A frame with a backend sends that its log (pk_render_flush_logs).
        if (logs && config->send_logs && config->backend_url[0] == '\0') send_logs();
        if (metrics) send_metrics();
        uint32_t now = pk_epoch_or_zero();
        // When its next picture is due, so the cloud has it drawn by then;
        // not said when that is now, or the clock was never set.
        uint32_t next_render_at = now && !out.render && !out.reboot ? now + render_in_seconds : 0;
        size_t len = pk_cloud_build_sleep(reply, sizeof(reply), back_in, next_render_at,
                                          !sleeps ? PK_CLOUD_REASON_CHECKIN : always ? "always" : "battery");
        if (len > 0) pk_ws_send(reply, len);
    }
    // The hub drops the socket once it has the `sleep`; a hub that does not
    // answer is not waited for.
    pk_ws_close(FOS_CHECKIN_CLOSE_WAIT_MS);
    s_session_open = false;
    s_last_checkin_end_us = now_us();

    int code = pk_ws_closed_with();
    if (fos_cloud_close_rejected(code)) {
        char how[24];
        snprintf(how, sizeof(how), "close %d", code);
        rejected(link, how);
    } else if (!ready) {
        set_error("the cloud's socket closed before the session opened (%d)", code);
    }
    char line[PK_LOG_LINE_MAX];
    snprintf(line, sizeof(line),
             "{\"event\":\"cloud:checkin\",\"source\":\"pico\",\"status\":\"%s\",\"pending\":%d,\"handled\":%d,"
             "\"ms\":%ld,\"backIn\":%lu}",
             !ready ? "no_session" : progress == FOS_CHECKIN_DRAINED ? "drained" : progress == FOS_CHECKIN_TIMED_OUT ? "timeout" : "closed",
             pending, handled, (long)((now_us() - opened_us) / 1000), (unsigned long)back_in);
    pk_log_event(line);
    return out;
}
