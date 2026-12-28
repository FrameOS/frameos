/*
 * Host tests for the log lines a thin client without the Nim runtime sends
 * its backend (fos_stub_log.c, used by frameos_nim_stub.c).
 *
 * Build and run (from embedded/esp32/):
 *
 *   cc -std=c11 -Wall -Wextra -Werror -O2 -Icomponents/frameos_nim/include \
 *      components/frameos_nim/fos_stub_log.c main/tests/test_fos_stub_log.c \
 *      -o /tmp/test_fos_stub_log && /tmp/test_fos_stub_log
 *
 * (backend/app/tasks/tests/test_esp32_stub_log.py does exactly that in CI.)
 *
 * What is pinned: a pass's lines go up in one POST (render:done waits for
 * the metrics sample or the sleep line, a minute at most; so does the bootup
 * of a deep-sleep wake, and any other bootup goes at once); the render:done
 * a deploy waits for (the first after a boot, the first after settings were
 * applied, scenes updated or commands run) is tried three times, 30 s apart,
 * and any other rides along with a metrics sample; metrics go once in 15
 * minutes on the RTC, through a deep sleep; a line in flight is not changed
 * or sent twice; the panel's revision goes with its pass; without room for
 * TLS only bootup goes, and a plain http:// backend needs none; a retry count
 * never wraps.
 */
#include <stdio.h>
#include <string.h>

#include "fos_stub_log.h"

static int checks = 0;
static int failures = 0;

#define CHECK(cond)                                                                    \
    do {                                                                               \
        checks++;                                                                      \
        if (!(cond)) {                                                                 \
            failures++;                                                                \
            printf("FAIL %s:%d: %s\n", __FILE__, __LINE__, #cond);                    \
        }                                                                              \
    } while (0)

#define S (1000000LL)
#define MIN (60 * S)

static const char *BOOTUP = "{\"event\":\"bootup\",\"source\":\"esp32\",\"version\":\"2026.12.7\"}";
static const char *REVISION = "{\"event\":\"display:revision\",\"source\":\"esp32\",\"revision\":\"0123456789abcd\"}";
static const char *DONE_A = "{\"event\":\"render:done\",\"source\":\"esp32\",\"sceneId\":\"a\",\"status\":\"ok\"}";
static const char *DONE_B = "{\"event\":\"render:done\",\"source\":\"esp32\",\"sceneId\":\"b\",\"status\":\"ok\"}";
static const char *DONE_C = "{\"event\":\"render:done\",\"source\":\"esp32\",\"sceneId\":\"c\",\"status\":\"ok\"}";
static const char *METRICS = "{\"event\":\"metrics\",\"source\":\"esp32\",\"freeHeap\":73000}";
static const char *SLEEP = "{\"event\":\"sleep\",\"source\":\"esp32\",\"wakeInSeconds\":300}";

typedef struct {
    fos_stub_log_t log;
    fos_stub_log_kept_t *kept;
    /* As frameos_nim_stub.c has them. */
    char bootup[384];
    char revision[96];
    char done[832];
    char metrics[768];
} rig_t;

/* A boot: what RTC memory keeps is passed in. */
static void boot(rig_t *r, fos_stub_log_kept_t *kept)
{
    memset(r->bootup, 0, sizeof(r->bootup));
    memset(r->revision, 0, sizeof(r->revision));
    memset(r->done, 0, sizeof(r->done));
    memset(r->metrics, 0, sizeof(r->metrics));
    r->kept = kept;
    fos_stub_log_init(&r->log, r->bootup, sizeof(r->bootup), r->revision, sizeof(r->revision), r->done,
                      sizeof(r->done), r->metrics, sizeof(r->metrics), kept);
}

static bool take(rig_t *r, const char *msg, int64_t now, uint64_t rtc, bool woke)
{
    fos_stub_line_kind_t kind = fos_stub_log_kind(msg);
    return fos_stub_log_take(&r->log, kind, msg, strlen(msg), now, rtc, woke);
}

/* A flush: the body the stub would stream, and what the POST did. Returns
 * the lines sent, 0 when nothing was due. */
static int flush(rig_t *r, int64_t now, bool roomy, bool ok, char *body, size_t body_len)
{
    bool picked[FOS_STUB_LOG_SLOTS];
    int count = fos_stub_log_pick(&r->log, now, roomy, picked);
    if (body && body_len) body[0] = '\0';
    if (count == 0) return 0;
    if (body) {
        snprintf(body, body_len, "{\"logs\":[");
        bool first = true;
        for (int i = 0; i < FOS_STUB_LOG_SLOTS; i++) {
            if (!picked[i]) continue;
            if (!first) strncat(body, ",", body_len - strlen(body) - 1);
            first = false;
            strncat(body, r->log.slots[i].line, body_len - strlen(body) - 1);
        }
        strncat(body, "]}", body_len - strlen(body) - 1);
    }
    fos_stub_log_settle(&r->log, picked, ok, now);
    return count;
}

static void test_kinds(void)
{
    CHECK(fos_stub_log_kind(BOOTUP) == FOS_STUB_LINE_BOOTUP);
    CHECK(fos_stub_log_kind(REVISION) == FOS_STUB_LINE_REVISION);
    CHECK(fos_stub_log_kind(DONE_A) == FOS_STUB_LINE_DONE);
    CHECK(fos_stub_log_kind(METRICS) == FOS_STUB_LINE_METRICS);
    CHECK(fos_stub_log_kind(SLEEP) == FOS_STUB_LINE_SLEEP);
    CHECK(fos_stub_log_kind("{\"event\":\"sleep:held\",\"source\":\"esp32\"}") == FOS_STUB_LINE_OTHER);
    CHECK(fos_stub_log_kind("{\"event\":\"render:error\",\"status\":\"error\",\"stage\":\"complete\"}") ==
          FOS_STUB_LINE_OTHER);
    CHECK(fos_stub_log_kind("{\"event\":\"render:skipped\",\"status\":\"skipped\",\"stage\":\"guard\"}") ==
          FOS_STUB_LINE_OTHER);
    CHECK(fos_stub_log_kind("{\"event\":\"metrics:held\"}") == FOS_STUB_LINE_OTHER);
    CHECK(fos_stub_log_kind("{\"event\":\"settings:sync\",\"source\":\"esp32\",\"status\":\"applied\","
                            "\"detail\":\"\",\"changed\":\"rotate\"}") == FOS_STUB_LINE_ARMS);
    CHECK(fos_stub_log_kind("{\"event\":\"settings:sync\",\"source\":\"esp32\",\"status\":\"unchanged\"}") ==
          FOS_STUB_LINE_OTHER);
    CHECK(fos_stub_log_kind("{\"event\":\"scenes:sync\",\"status\":\"updated\",\"origin\":\"backend\"}") ==
          FOS_STUB_LINE_ARMS);
    CHECK(fos_stub_log_kind("{\"event\":\"scenes:sync\",\"status\":\"ok\",\"detail\":\"unchanged\"}") ==
          FOS_STUB_LINE_OTHER);
    CHECK(fos_stub_log_kind("{\"event\":\"commands:sync\",\"source\":\"esp32\",\"received\":1,\"applied\":1}") ==
          FOS_STUB_LINE_ARMS);
    CHECK(fos_stub_log_kind("{\"event\":\"render:scene\",\"status\":\"rendering\"}") == FOS_STUB_LINE_OTHER);
    CHECK(fos_stub_log_kind(NULL) == FOS_STUB_LINE_OTHER);
    CHECK(fos_stub_log_slot_of(FOS_STUB_LINE_SLEEP) == -1);
    CHECK(fos_stub_log_slot_of(FOS_STUB_LINE_ARMS) == -1);
}

/* A boot after a reset: bootup goes at once, alone; the pass after it is one
 * POST of render:done and metrics. */
static void test_cold_boot_then_one_post_a_pass(void)
{
    fos_stub_log_kept_t kept = { 0 };
    rig_t r;
    boot(&r, &kept);
    char body[2048];
    CHECK(!fos_stub_log_due(&r.log, 0));
    CHECK(take(&r, BOOTUP, 1 * S, 0, false));
    CHECK(fos_stub_log_due(&r.log, 1 * S));
    CHECK(flush(&r, 1 * S, true, true, body, sizeof(body)) == 1);
    CHECK(strcmp(body, "{\"logs\":[{\"event\":\"bootup\",\"source\":\"esp32\",\"version\":\"2026.12.7\"}]}") == 0);
    /* Once a boot. */
    take(&r, BOOTUP, 2 * S, 0, false);
    CHECK(!fos_stub_log_due(&r.log, 2 * S));

    /* The pass: render:done waits for the metrics sample. */
    take(&r, DONE_A, 30 * S, 0, false);
    CHECK(!fos_stub_log_due(&r.log, 30 * S));
    CHECK(flush(&r, 30 * S, true, true, body, sizeof(body)) == 0);
    take(&r, METRICS, 31 * S, 31 * S, false);
    CHECK(fos_stub_log_due(&r.log, 31 * S));
    CHECK(flush(&r, 31 * S, true, true, body, sizeof(body)) == 2);
    CHECK(strstr(body, "\"sceneId\":\"a\"") != NULL);
    CHECK(strstr(body, "\"event\":\"metrics\"") != NULL);
    CHECK(strstr(body, "render:done") < strstr(body, "metrics"));
    CHECK(!fos_stub_log_due(&r.log, 32 * S));

    /* The next pass's render:done is no deploy's: it waits for a sample. */
    take(&r, DONE_B, 90 * S, 0, false);
    take(&r, METRICS, 91 * S, 91 * S, false); /* inside the 15 minutes: not taken */
    CHECK(!fos_stub_log_due(&r.log, 91 * S));
    CHECK(!fos_stub_log_due(&r.log, 91 * S + 2 * MIN));
}

/* A deep-sleep wake is one POST: bootup, render:done, metrics, in that order. */
static void test_deep_sleep_wake_is_one_post(void)
{
    fos_stub_log_kept_t kept = { 0 };
    rig_t r;
    boot(&r, &kept);
    char body[2048];
    take(&r, BOOTUP, 1 * S, 0, true);
    CHECK(!fos_stub_log_due(&r.log, 1 * S));
    CHECK(flush(&r, 1 * S, true, true, body, sizeof(body)) == 0);
    take(&r, DONE_A, 8 * S, 0, false);
    CHECK(!fos_stub_log_due(&r.log, 8 * S));
    take(&r, METRICS, 9 * S, 1000 * S, false);
    CHECK(flush(&r, 9 * S, true, true, body, sizeof(body)) == 3);
    const char *b = strstr(body, "bootup"), *d = strstr(body, "render:done"), *m = strstr(body, "metrics");
    CHECK(b && d && m && b < d && d < m);
    CHECK(!fos_stub_log_due(&r.log, 10 * S));

    /* The next wake, five minutes on: bootup and render:done, no metrics yet,
     * and the sleep line ends the pass. */
    boot(&r, &kept);
    take(&r, BOOTUP, 1 * S, 0, true);
    take(&r, DONE_B, 8 * S, 0, false);
    take(&r, METRICS, 9 * S, 1300 * S, false); /* inside the 15 minutes */
    CHECK(fos_stub_log_due(&r.log, 9 * S));
    CHECK(flush(&r, 9 * S, true, true, body, sizeof(body)) == 2);
    CHECK(strstr(body, "bootup") && strstr(body, "\"sceneId\":\"b\"") && !strstr(body, "metrics"));

    /* A pass that logs no sample: its sleep line lets the lines go. */
    boot(&r, &kept);
    take(&r, BOOTUP, 1 * S, 0, true);
    take(&r, DONE_C, 8 * S, 0, false);
    CHECK(!fos_stub_log_due(&r.log, 8 * S));
    take(&r, SLEEP, 9 * S, 0, false);
    CHECK(fos_stub_log_due(&r.log, 9 * S));
    CHECK(flush(&r, 9 * S, true, true, body, sizeof(body)) == 2);
}

/* A held line goes by itself after a minute. */
static void test_hold_ends_after_a_minute(void)
{
    fos_stub_log_kept_t kept = { 0 };
    rig_t r;
    boot(&r, &kept);
    take(&r, BOOTUP, 0, 0, true);
    take(&r, DONE_A, 5 * S, 0, false);
    CHECK(!fos_stub_log_due(&r.log, 59 * S));
    CHECK(fos_stub_log_due(&r.log, 60 * S)); /* the bootup's minute */
    char body[2048];
    CHECK(flush(&r, 60 * S, true, true, body, sizeof(body)) == 2);

    boot(&r, &kept);
    take(&r, DONE_A, 5 * S, 0, false);
    CHECK(!fos_stub_log_due(&r.log, 64 * S));
    CHECK(fos_stub_log_due(&r.log, 65 * S));
    /* A newer line in the meantime does not start the minute again. */
    boot(&r, &kept);
    take(&r, DONE_A, 5 * S, 0, false);
    take(&r, DONE_B, 50 * S, 0, false);
    CHECK(fos_stub_log_due(&r.log, 65 * S));
    CHECK(flush(&r, 65 * S, true, true, body, sizeof(body)) == 1);
    CHECK(strstr(body, "\"sceneId\":\"b\"") != NULL);
}

/* What arms the next render:done: what a deploy that does not reboot waits on. */
static void test_backend_changes_arm_render_done(void)
{
    const char *armers[] = {
        "{\"event\":\"settings:sync\",\"source\":\"esp32\",\"status\":\"applied\",\"detail\":\"\",\"changed\":\"x\"}",
        "{\"event\":\"scenes:sync\",\"source\":\"esp32\",\"status\":\"updated\",\"origin\":\"backend\"}",
        "{\"event\":\"commands:sync\",\"source\":\"esp32\",\"received\":1,\"applied\":1}",
    };
    for (size_t a = 0; a < sizeof(armers) / sizeof(armers[0]); a++) {
        fos_stub_log_kept_t kept = { 0 };
        rig_t r;
        boot(&r, &kept);
        char body[2048];
        take(&r, DONE_A, 1 * S, 0, false);
        take(&r, METRICS, 2 * S, 2 * S, false);
        CHECK(flush(&r, 2 * S, true, true, body, sizeof(body)) == 2);
        /* Not armed: the next one waits for a sample. */
        take(&r, DONE_B, 60 * S, 0, false);
        take(&r, METRICS, 61 * S, 61 * S, false);
        CHECK(!fos_stub_log_due(&r.log, 61 * S));
        /* The backend changed something; the render after it is the one. */
        CHECK(take(&r, armers[a], 70 * S, 0, false));
        CHECK(!fos_stub_log_due(&r.log, 70 * S));
        take(&r, DONE_C, 80 * S, 0, false);
        take(&r, METRICS, 81 * S, 81 * S, false);
        CHECK(flush(&r, 81 * S, true, true, body, sizeof(body)) == 1);
        CHECK(strstr(body, "\"sceneId\":\"c\"") != NULL);
        /* And only that one. */
        take(&r, DONE_A, 140 * S, 0, false);
        take(&r, METRICS, 141 * S, 141 * S, false);
        CHECK(!fos_stub_log_due(&r.log, 141 * S));
    }
}

/* A render:done a deploy waits for: three tries, 30 s apart, never more. */
static void test_render_done_retries(void)
{
    fos_stub_log_kept_t kept = { 0 };
    rig_t r;
    boot(&r, &kept);
    char body[2048];
    take(&r, DONE_A, 1 * S, 0, false);
    take(&r, SLEEP, 2 * S, 0, false);
    CHECK(flush(&r, 2 * S, true, false, body, sizeof(body)) == 1);
    CHECK(r.log.slots[FOS_STUB_LOG_DONE].tries_left == 2);
    CHECK(!fos_stub_log_due(&r.log, 31 * S));
    CHECK(flush(&r, 31 * S, true, false, body, sizeof(body)) == 0);
    CHECK(fos_stub_log_due(&r.log, 32 * S));
    CHECK(flush(&r, 32 * S, true, false, body, sizeof(body)) == 1);
    CHECK(flush(&r, 50 * S, true, false, body, sizeof(body)) == 0);
    CHECK(flush(&r, 62 * S, true, false, body, sizeof(body)) == 1);
    CHECK(r.log.slots[FOS_STUB_LOG_DONE].tries_left == 0);
    CHECK(!fos_stub_log_due(&r.log, 200 * S));
    CHECK(flush(&r, 200 * S, true, false, body, sizeof(body)) == 0);
    CHECK(r.log.slots[FOS_STUB_LOG_DONE].tries_left == 0);
    /* Never posted: the next sample takes it along. */
    take(&r, METRICS, 300 * S, 300 * S, false);
    CHECK(flush(&r, 300 * S, true, true, body, sizeof(body)) == 2);
    CHECK(strstr(body, "\"sceneId\":\"a\"") != NULL);
    CHECK(r.log.slots[FOS_STUB_LOG_DONE].tries_left == 0);

    /* A tried-once line that fails is gone, its count at 0 and not below,
     * even settled twice (two flushes once sent one line together, #1473). */
    boot(&r, &kept);
    take(&r, BOOTUP, 1 * S, 0, false);
    bool picked[FOS_STUB_LOG_SLOTS];
    CHECK(fos_stub_log_pick(&r.log, 1 * S, true, picked) == 1);
    fos_stub_log_settle(&r.log, picked, false, 2 * S);
    fos_stub_log_settle(&r.log, picked, false, 2 * S);
    CHECK(r.log.slots[FOS_STUB_LOG_BOOTUP].tries_left == 0);
    CHECK(!fos_stub_log_due(&r.log, 10 * MIN));
}

/* Metrics once in 15 minutes, on the RTC, through a deep sleep. */
static void test_metrics_every_fifteen_minutes_on_the_rtc(void)
{
    fos_stub_log_kept_t kept = { 0 };
    rig_t r;
    boot(&r, &kept);
    char body[2048];
    take(&r, METRICS, 1 * S, 100 * S, false);
    CHECK(flush(&r, 1 * S, true, true, body, sizeof(body)) == 1);
    CHECK(kept.metrics_kept && kept.metrics_rtc_us == 100 * S);
    take(&r, METRICS, 2 * S, 100 * S + 14 * MIN, false);
    CHECK(!fos_stub_log_due(&r.log, 2 * S));

    /* A wake five minutes later (the boot's clock starts again, the RTC's
     * does not): still inside the 15 minutes. */
    boot(&r, &kept);
    take(&r, METRICS, 1 * S, 100 * S + 5 * MIN, false);
    CHECK(!fos_stub_log_due(&r.log, 1 * S));
    boot(&r, &kept);
    take(&r, METRICS, 1 * S, 100 * S + 15 * MIN, false);
    CHECK(flush(&r, 1 * S, true, true, body, sizeof(body)) == 1);
    CHECK(kept.metrics_rtc_us == 100 * S + 15 * MIN);

    /* A power-on clears RTC memory: the first sample goes. */
    fos_stub_log_kept_t fresh = { 0 };
    boot(&r, &fresh);
    take(&r, METRICS, 1 * S, 2 * S, false);
    CHECK(flush(&r, 1 * S, true, true, body, sizeof(body)) == 1);
    /* An RTC behind the stamp (a reset that kept the memory): it goes too. */
    kept.metrics_rtc_us = 900 * S;
    boot(&r, &kept);
    take(&r, METRICS, 1 * S, 10 * S, false);
    CHECK(flush(&r, 1 * S, true, true, body, sizeof(body)) == 1);
}

/* The newest render:done rides with a sample, once. */
static void test_metrics_take_the_newest_render_done(void)
{
    fos_stub_log_kept_t kept = { 0 };
    rig_t r;
    boot(&r, &kept);
    char body[2048];
    take(&r, DONE_A, 1 * S, 0, false);
    take(&r, METRICS, 2 * S, 0, false);
    CHECK(flush(&r, 2 * S, true, true, body, sizeof(body)) == 2);
    take(&r, DONE_B, 5 * MIN, 0, false);
    take(&r, DONE_C, 10 * MIN, 0, false);
    take(&r, METRICS, 15 * MIN, 15 * MIN, false);
    CHECK(flush(&r, 15 * MIN, true, true, body, sizeof(body)) == 2);
    CHECK(strstr(body, "\"sceneId\":\"c\"") != NULL && strstr(body, "\"sceneId\":\"b\"") == NULL);
    /* Nothing new: the next sample goes alone. */
    take(&r, METRICS, 30 * MIN, 30 * MIN, false);
    CHECK(flush(&r, 30 * MIN, true, true, body, sizeof(body)) == 1);
    CHECK(strstr(body, "render:done") == NULL);
}

/* A line in flight is neither changed nor sent again. */
static void test_in_flight(void)
{
    fos_stub_log_kept_t kept = { 0 };
    rig_t r;
    boot(&r, &kept);
    take(&r, DONE_A, 1 * S, 0, false);
    take(&r, METRICS, 2 * S, 0, false);
    bool picked[FOS_STUB_LOG_SLOTS], again[FOS_STUB_LOG_SLOTS];
    CHECK(fos_stub_log_pick(&r.log, 2 * S, true, picked) == 2);
    /* A second flush meanwhile finds nothing to send. */
    CHECK(!fos_stub_log_due(&r.log, 3 * S));
    CHECK(fos_stub_log_pick(&r.log, 3 * S, true, again) == 0);
    /* The hook leaves the lines being sent as they are, and an armed
     * render:done waits for the next line. */
    take(&r, "{\"event\":\"commands:sync\",\"received\":1,\"applied\":1}", 3 * S, 0, false);
    take(&r, DONE_B, 3 * S, 0, false);
    take(&r, METRICS, 3 * S, 20 * MIN, false);
    CHECK(strstr(r.done, "\"sceneId\":\"a\"") != NULL);
    CHECK(kept.metrics_rtc_us == 0);
    /* It fails: render:done tries again in 30 s, the sample is gone. */
    fos_stub_log_settle(&r.log, picked, false, 4 * S);
    CHECK(r.log.slots[FOS_STUB_LOG_DONE].tries_left == 2);
    CHECK(r.log.slots[FOS_STUB_LOG_METRICS].tries_left == 0);
    /* The armed render:done after it is the newest, with three tries again. */
    take(&r, DONE_C, 5 * S, 0, false);
    CHECK(strstr(r.done, "\"sceneId\":\"c\"") != NULL);
    CHECK(r.log.slots[FOS_STUB_LOG_DONE].tries_left == 3);
}

/* Without room for a TLS session only bootup goes; the rest waits. */
static void test_no_room_sends_bootup_alone(void)
{
    fos_stub_log_kept_t kept = { 0 };
    rig_t r;
    boot(&r, &kept);
    char body[2048];
    take(&r, BOOTUP, 0, 0, true);
    take(&r, DONE_A, 1 * S, 0, false);
    take(&r, METRICS, 2 * S, 0, false);
    CHECK(flush(&r, 2 * S, false, true, body, sizeof(body)) == 1);
    CHECK(strstr(body, "bootup") != NULL && strstr(body, "render:done") == NULL);
    CHECK(fos_stub_log_due(&r.log, 3 * S));
    CHECK(flush(&r, 3 * S, false, true, body, sizeof(body)) == 0);
    CHECK(flush(&r, 4 * S, true, true, body, sizeof(body)) == 2);
}

/* The panel's revision, logged as the first picture goes up, goes with that
 * picture's render:done and sample; a POST that failed is tried again. */
static void test_revision_goes_with_its_pass(void)
{
    fos_stub_log_kept_t kept = { 0 };
    rig_t r;
    boot(&r, &kept);
    char body[2048];
    CHECK(take(&r, REVISION, 1 * S, 0, false));
    CHECK(!fos_stub_log_due(&r.log, 1 * S));
    take(&r, DONE_A, 2 * S, 0, false);
    take(&r, METRICS, 3 * S, 3 * S, false);
    CHECK(flush(&r, 3 * S, true, false, body, sizeof(body)) == 3);
    CHECK(flush(&r, 33 * S, true, true, body, sizeof(body)) == 2);
    CHECK(strstr(body, "\"revision\":\"0123456789abcd\"") != NULL && strstr(body, "render:done") != NULL);
    CHECK(!fos_stub_log_due(&r.log, 10 * MIN));
}

static void test_only_https_needs_room_for_tls(void)
{
    CHECK(!fos_stub_log_needs_tls("http://192.168.1.10:8989"));
    CHECK(!fos_stub_log_needs_tls("HTTP://frameos.local"));
    CHECK(fos_stub_log_needs_tls("https://frameos.example"));
    CHECK(fos_stub_log_needs_tls("frameos.example"));
}

/* A line too long for its slot is dropped and said so; the longest
 * render:done there can be fits the stub's slot. */
static void test_too_long(void)
{
    fos_stub_log_kept_t kept = { 0 };
    rig_t r;
    boot(&r, &kept);
    char line[1024];
    snprintf(line, sizeof(line), "{\"event\":\"render:done\",\"sceneName\":\"%0*d\"}", 900, 0);
    CHECK(!take(&r, line, 1 * S, 0, false));
    CHECK(r.log.slots[FOS_STUB_LOG_DONE].tries_left == 0);
    CHECK(r.done[0] == '\0');
    /* log_render_event's line with an id and a name of 191 bytes each (what
     * their 192-byte escapes hold), a refresh word of 63 and ten digits a
     * number. */
    snprintf(line, sizeof(line),
             "{\"event\":\"render:done\",\"source\":\"esp32\",\"sceneId\":\"%0*d\",\"sceneName\":\"%0*d\","
             "\"status\":\"ok\",\"stage\":\"complete\",\"mode\":\"remote\",\"refresh\":\"%0*d\","
             "\"reason\":\"\",\"count\":4294967295,\"ms\":9999999999,\"durationMs\":9999999999,"
             "\"width\":65535,\"height\":65535,\"pixelFormat\":99,\"bytes\":4294967295,\"loadedScenes\":999,"
             "\"freeHeap\":4294967295,\"freePsram\":4294967295,\"espErr\":0,\"espErrName\":\"OK\"}",
             191, 0, 191, 0, 63, 0);
    CHECK(strlen(line) == 804);
    CHECK(take(&r, line, 1 * S, 0, false));
    CHECK(r.log.slots[FOS_STUB_LOG_DONE].tries_left == 3);
}

int main(void)
{
    test_kinds();
    test_cold_boot_then_one_post_a_pass();
    test_deep_sleep_wake_is_one_post();
    test_hold_ends_after_a_minute();
    test_backend_changes_arm_render_done();
    test_render_done_retries();
    test_metrics_every_fifteen_minutes_on_the_rtc();
    test_metrics_take_the_newest_render_done();
    test_in_flight();
    test_no_room_sends_bootup_alone();
    test_revision_goes_with_its_pass();
    test_only_https_needs_room_for_tls();
    test_too_long();
    printf("%d checks, %d failures\n", checks, failures);
    return failures ? 1 : 0;
}
