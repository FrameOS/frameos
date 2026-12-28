/*
 * The log lines a thin client without the Nim runtime sends its backend
 * (frameos_nim_stub.c): which lines it keeps, when each waits and when it
 * goes. Pure (no IDF), host tested by main/tests/test_fos_stub_log.c; the
 * stub holds its lock around every call here and does the POST.
 *
 * Four slots, so that none displaces another before its POST:
 *  - bootup: the frame is up, its version, its panel and its address. Once a
 *    boot, tried once: a backend that is down hears of the frame from its
 *    next pull.
 *  - display:revision: what the panel's controller says it is, read once a
 *    boot (fos_display_take_revision). It goes with the rest of its pass, tried
 *    as often as render:done.
 *  - render:done: what ends the backend's deploy progress, so the first one
 *    after a boot and the first one after the backend changed something
 *    (settings applied, scenes updated, commands run: what a deploy that does
 *    not reboot waits on) are tried until a POST lands, FOS_STUB_LOG_DONE_TRIES
 *    times at most, FOS_STUB_LOG_RETRY_US apart. Any other goes along with the
 *    next metrics sample, once.
 *  - metrics: one sample per FOS_STUB_LOG_METRICS_EVERY_US at most, counted on
 *    the RTC so that a deep sleep does not start it again. Tried once.
 * Not the rest: each POST is a TLS session, and on a board without PSRAM that
 * is internal RAM the next picture's pull needs (#1217). So what a pass logs
 * goes up in one POST: render:done waits for the pass's metrics sample (or
 * its sleep line), as the bootup of a deep-sleep wake does,
 * FOS_STUB_LOG_HOLD_US at most. A bootup after any other reset goes at once,
 * before the first pull moves anything the backend learns from it.
 */
#pragma once

#include <stdbool.h>
#include <stddef.h>
#include <stdint.h>

#define FOS_STUB_LOG_DONE_TRIES 3
#define FOS_STUB_LOG_RETRY_US (30LL * 1000000)
#define FOS_STUB_LOG_HOLD_US (60LL * 1000000)
#define FOS_STUB_LOG_METRICS_EVERY_US (15ULL * 60 * 1000000)

/* The slots, in the order their lines go in a POST. */
typedef enum {
    FOS_STUB_LOG_BOOTUP,
    FOS_STUB_LOG_REVISION,
    FOS_STUB_LOG_DONE,
    FOS_STUB_LOG_METRICS,
    FOS_STUB_LOG_SLOTS,
} fos_stub_log_slot_t;

/* What a log line is to the stub. */
typedef enum {
    FOS_STUB_LINE_OTHER,   /* not sent */
    FOS_STUB_LINE_BOOTUP,
    FOS_STUB_LINE_REVISION, /* display:revision */
    FOS_STUB_LINE_DONE,    /* render:done */
    FOS_STUB_LINE_METRICS, /* also the end of a pass */
    FOS_STUB_LINE_SLEEP,   /* the end of a pass before a deep sleep */
    FOS_STUB_LINE_ARMS,    /* the backend changed something: arms render:done */
} fos_stub_line_kind_t;

typedef struct {
    char *line;         /* a JSON object */
    size_t cap;
    uint8_t tries_left; /* > 0 while the line waits for its POST */
    bool in_flight;     /* its POST is running: the line is not to change */
    bool held;          /* waits for the rest of its pass */
    int64_t waiting_us; /* when it began to wait */
    int64_t retry_us;   /* not tried again before this */
} fos_stub_log_line_t;

/* What outlives a deep sleep: the stub puts it in RTC memory. */
typedef struct {
    uint64_t metrics_rtc_us; /* when the last sample was taken, on the RTC */
    bool metrics_kept;       /* metrics_rtc_us says something */
} fos_stub_log_kept_t;

typedef struct {
    fos_stub_log_line_t slots[FOS_STUB_LOG_SLOTS];
    fos_stub_log_kept_t *kept;
    bool bootup_taken; /* once a boot, whether its POST landed or not */
    bool done_armed;   /* the next render:done is one the backend may wait for */
    bool done_unsent;  /* the done slot holds a line no POST has carried */
} fos_stub_log_t;

/* A boot's state, the lines in the buffers given. */
void fos_stub_log_init(fos_stub_log_t *log, char *bootup, size_t bootup_cap, char *revision, size_t revision_cap,
                       char *done, size_t done_cap, char *metrics, size_t metrics_cap, fos_stub_log_kept_t *kept);

fos_stub_line_kind_t fos_stub_log_kind(const char *msg);

/* The slot a kind of line goes in, or -1. */
int fos_stub_log_slot_of(fos_stub_line_kind_t kind);

/* Takes a line of that kind (len = strlen(msg)). `now_us` is the boot's
 * clock, `rtc_us` the RTC's (read for metrics alone), `woke` that this boot
 * is a deep-sleep wake (read for bootup alone). False when the line is too
 * long for its slot, and then it is dropped. */
bool fos_stub_log_take(fos_stub_log_t *log, fos_stub_line_kind_t kind, const char *msg, size_t len,
                       int64_t now_us, uint64_t rtc_us, bool woke);

/* A flush now would send something. */
bool fos_stub_log_due(const fos_stub_log_t *log, int64_t now_us);

/* Marks the lines a flush now sends in flight, in `picked`, and counts them.
 * Without `roomy` (a TLS session is needed and there is no room for one) only
 * bootup goes. */
int fos_stub_log_pick(fos_stub_log_t *log, int64_t now_us, bool roomy, bool picked[FOS_STUB_LOG_SLOTS]);

/* A POST to this backend takes a TLS session. */
bool fos_stub_log_needs_tls(const char *backend_url);

/* What the POST of the picked lines did. */
void fos_stub_log_settle(fos_stub_log_t *log, const bool picked[FOS_STUB_LOG_SLOTS], bool ok, int64_t now_us);
