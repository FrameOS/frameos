/* The thin client's log lines to its backend: fos_stub_log.h. */
#include "fos_stub_log.h"

#include <string.h>
#include <strings.h>

void fos_stub_log_init(fos_stub_log_t *log, char *bootup, size_t bootup_cap, char *revision, size_t revision_cap,
                       char *done, size_t done_cap, char *metrics, size_t metrics_cap, fos_stub_log_kept_t *kept)
{
    memset(log, 0, sizeof(*log));
    log->slots[FOS_STUB_LOG_BOOTUP].line = bootup;
    log->slots[FOS_STUB_LOG_BOOTUP].cap = bootup_cap;
    log->slots[FOS_STUB_LOG_REVISION].line = revision;
    log->slots[FOS_STUB_LOG_REVISION].cap = revision_cap;
    log->slots[FOS_STUB_LOG_DONE].line = done;
    log->slots[FOS_STUB_LOG_DONE].cap = done_cap;
    log->slots[FOS_STUB_LOG_METRICS].line = metrics;
    log->slots[FOS_STUB_LOG_METRICS].cap = metrics_cap;
    log->kept = kept;
    log->done_armed = true;
}

static bool has(const char *msg, const char *part) { return strstr(msg, part) != NULL; }

fos_stub_line_kind_t fos_stub_log_kind(const char *msg)
{
    if (!msg) return FOS_STUB_LINE_OTHER;
    /* Each name with its closing quote: "sleep" is not "sleep:held". */
    if (has(msg, "\"event\":\"bootup\"")) return FOS_STUB_LINE_BOOTUP;
    if (has(msg, "\"event\":\"display:revision\"")) return FOS_STUB_LINE_REVISION;
    if (has(msg, "\"event\":\"render:done\"")) return FOS_STUB_LINE_DONE;
    if (has(msg, "\"event\":\"metrics\"")) return FOS_STUB_LINE_METRICS;
    if (has(msg, "\"event\":\"sleep\"")) return FOS_STUB_LINE_SLEEP;
    if (has(msg, "\"event\":\"commands:sync\"")) return FOS_STUB_LINE_ARMS;
    if (has(msg, "\"event\":\"settings:sync\"") && has(msg, "\"status\":\"applied\"")) return FOS_STUB_LINE_ARMS;
    if (has(msg, "\"event\":\"scenes:sync\"") && has(msg, "\"status\":\"updated\"")) return FOS_STUB_LINE_ARMS;
    return FOS_STUB_LINE_OTHER;
}

int fos_stub_log_slot_of(fos_stub_line_kind_t kind)
{
    switch (kind) {
    case FOS_STUB_LINE_BOOTUP: return FOS_STUB_LOG_BOOTUP;
    case FOS_STUB_LINE_REVISION: return FOS_STUB_LOG_REVISION;
    case FOS_STUB_LINE_DONE: return FOS_STUB_LOG_DONE;
    case FOS_STUB_LINE_METRICS: return FOS_STUB_LOG_METRICS;
    default: return -1;
    }
}

static void wait_for_post(fos_stub_log_line_t *s, uint8_t tries, bool held, int64_t now_us)
{
    s->tries_left = tries;
    s->held = held;
    s->waiting_us = now_us;
    s->retry_us = 0;
}

static void keep(fos_stub_log_line_t *s, const char *msg, size_t len) { memcpy(s->line, msg, len + 1); }

bool fos_stub_log_take(fos_stub_log_t *log, fos_stub_line_kind_t kind, const char *msg, size_t len,
                       int64_t now_us, uint64_t rtc_us, bool woke)
{
    if (kind == FOS_STUB_LINE_ARMS) {
        log->done_armed = true;
        return true;
    }
    if (kind == FOS_STUB_LINE_METRICS || kind == FOS_STUB_LINE_SLEEP) {
        /* The pass's lines are all in: none waits for more. */
        for (int i = 0; i < FOS_STUB_LOG_SLOTS; i++) log->slots[i].held = false;
    }
    int slot = fos_stub_log_slot_of(kind);
    if (slot < 0 || !msg) return true;
    fos_stub_log_line_t *s = &log->slots[slot];
    if (len >= s->cap) return false;
    if (s->in_flight) return true;
    if (kind == FOS_STUB_LINE_BOOTUP) {
        if (log->bootup_taken) return true;
        keep(s, msg, len);
        wait_for_post(s, 1, woke, now_us);
        log->bootup_taken = true;
    } else if (kind == FOS_STUB_LINE_REVISION) {
        keep(s, msg, len);
        wait_for_post(s, FOS_STUB_LOG_DONE_TRIES, true, now_us);
    } else if (kind == FOS_STUB_LINE_DONE) {
        /* The newest is kept, for the metrics sample to take along. */
        keep(s, msg, len);
        log->done_unsent = true;
        if (log->done_armed) {
            log->done_armed = false;
            wait_for_post(s, FOS_STUB_LOG_DONE_TRIES, true, now_us);
        } else if (s->tries_left > 0) {
            s->held = true; /* the newer line waits with its pass */
        }
    } else {
        fos_stub_log_kept_t *k = log->kept;
        bool sample = !k->metrics_kept || rtc_us < k->metrics_rtc_us ||
                      rtc_us - k->metrics_rtc_us >= FOS_STUB_LOG_METRICS_EVERY_US;
        if (!sample) return true;
        keep(s, msg, len);
        wait_for_post(s, 1, false, now_us);
        k->metrics_kept = true;
        k->metrics_rtc_us = rtc_us;
        fos_stub_log_line_t *done = &log->slots[FOS_STUB_LOG_DONE];
        if (log->done_unsent && done->tries_left == 0 && !done->in_flight) wait_for_post(done, 1, false, now_us);
    }
    return true;
}

static bool ready(const fos_stub_log_line_t *s, int64_t now_us)
{
    return s->tries_left > 0 && !s->in_flight && now_us >= s->retry_us;
}

bool fos_stub_log_due(const fos_stub_log_t *log, int64_t now_us)
{
    for (int i = 0; i < FOS_STUB_LOG_SLOTS; i++) {
        const fos_stub_log_line_t *s = &log->slots[i];
        if (ready(s, now_us) && (!s->held || now_us - s->waiting_us >= FOS_STUB_LOG_HOLD_US)) return true;
    }
    return false;
}

int fos_stub_log_pick(fos_stub_log_t *log, int64_t now_us, bool roomy, bool picked[FOS_STUB_LOG_SLOTS])
{
    int count = 0;
    bool due = fos_stub_log_due(log, now_us);
    for (int i = 0; i < FOS_STUB_LOG_SLOTS; i++) {
        /* Once one line is due, every one ready goes with it. */
        picked[i] = due && ready(&log->slots[i], now_us) && (roomy || i == FOS_STUB_LOG_BOOTUP);
        if (!picked[i]) continue;
        log->slots[i].in_flight = true;
        count++;
    }
    return count;
}

bool fos_stub_log_needs_tls(const char *backend_url)
{
    return !backend_url || strncasecmp(backend_url, "http://", 7) != 0;
}

void fos_stub_log_settle(fos_stub_log_t *log, const bool picked[FOS_STUB_LOG_SLOTS], bool ok, int64_t now_us)
{
    for (int i = 0; i < FOS_STUB_LOG_SLOTS; i++) {
        if (!picked[i]) continue;
        fos_stub_log_line_t *s = &log->slots[i];
        s->in_flight = false;
        if (ok) {
            s->tries_left = 0;
            if (i == FOS_STUB_LOG_DONE) log->done_unsent = false;
        } else if (s->tries_left > 0) {
            s->tries_left--;
            s->retry_us = now_us + FOS_STUB_LOG_RETRY_US;
        }
    }
}
