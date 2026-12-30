/*
 * Host tests for the cloud link's rules (frameos/src/frameos/cloud/
 * fos_cloud_link.h, one file for the ESP32's client and the Linux runtime's):
 * the redial window, the rejections that demote, the challenge's nonce, what
 * a status of the provider means, and the one reader of bytes the frame did
 * not make, the id of a message nothing could parse.
 *
 * Build and run (from the repository's root; the sanitizers are the point of
 * the fuzz at the end, which hands the reader buffers of exactly the size it
 * is told):
 *
 *   cc -std=c11 -Wall -Wextra -Werror -O1 -g -fsanitize=address,undefined \
 *      -Iframeos/src/frameos/cloud embedded/esp32/main/tests/test_fos_cloud_link.c \
 *      -o /tmp/test_fos_cloud_link && /tmp/test_fos_cloud_link
 *
 * (The backend suite's test_esp32_cloud_link.py runs exactly that; the
 * firmware job of .github/workflows/e2e-docker.yml builds it plain, with
 * -O2.) An argument is the number of fuzzed messages; a second one the seed.
 */
#include <stdio.h>
#include <stdlib.h>
#include <string.h>

#include "fos_cloud_link.h"

static int g_failures = 0;
static int g_checks = 0;

#define CHECK(cond, ...)                                                       \
    do {                                                                       \
        g_checks++;                                                            \
        if (!(cond)) {                                                         \
            g_failures++;                                                      \
            printf("FAIL %s:%d: ", __func__, __LINE__);                        \
            printf(__VA_ARGS__);                                               \
            printf("\n");                                                      \
        }                                                                      \
    } while (0)

/* --------------------------------------------------------------- redial */

static void test_redial_window(void)
{
    fos_cloud_redial_t r = { 0 };
    fos_cloud_redial_reset(&r, 5000);
    CHECK(r.window_ms == 5000 && !r.counted, "reset");

    /* The delay is in the window's upper half, both ends included. */
    uint32_t d = fos_cloud_redial_delay(&r, 300000, 0);
    CHECK(d == 2500, "lowest delay %u", (unsigned)d);
    CHECK(r.window_ms == 10000, "window doubled to %u", (unsigned)r.window_ms);

    /* The same attempt ending again (an error, then a disconnect) is one end. */
    CHECK(fos_cloud_redial_delay(&r, 300000, 7) == 0, "counted twice");
    CHECK(r.window_ms == 10000, "window moved on a second end");

    fos_cloud_redial_attempt(&r);
    d = fos_cloud_redial_delay(&r, 300000, 5000);
    CHECK(d == 10000, "highest delay %u", (unsigned)d);
    CHECK(r.window_ms == 20000, "window %u", (unsigned)r.window_ms);

    /* Doubles up to the ceiling and stays there. */
    uint32_t want[] = { 40000, 80000, 160000, 300000, 300000, 300000 };
    for (size_t i = 0; i < sizeof(want) / sizeof(want[0]); i++) {
        fos_cloud_redial_attempt(&r);
        uint32_t before = r.window_ms;
        d = fos_cloud_redial_delay(&r, 300000, 0xDEADBEEFu + (uint32_t)i);
        CHECK(d >= before / 2 && d <= before, "delay %u outside [%u, %u]", (unsigned)d,
              (unsigned)(before / 2), (unsigned)before);
        CHECK(r.window_ms == want[i], "step %u: window %u, want %u", (unsigned)i,
              (unsigned)r.window_ms, (unsigned)want[i]);
    }

    /* A settled link starts over; the rejections are another count. */
    r.rejections = 2;
    fos_cloud_redial_reset(&r, 3000);
    CHECK(r.window_ms == 3000 && !r.counted && r.rejections == 2, "reset touched the rejections");

    /* Every random value lands inside the half, for the Linux runtime's
     * numbers too (3 s to 60 s). */
    for (uint32_t random = 0; random < 200000; random += 37) {
        fos_cloud_redial_t one = { 0 };
        fos_cloud_redial_reset(&one, 3000);
        d = fos_cloud_redial_delay(&one, 60000, random * 2654435761u);
        if (d < 1500 || d > 3000) {
            CHECK(false, "delay %u outside [1500, 3000]", (unsigned)d);
            break;
        }
    }
    g_checks++;

    /* No overflow where the ceiling is near the top of the range. */
    fos_cloud_redial_t wide = { 0 };
    fos_cloud_redial_reset(&wide, 0xC0000000u);
    d = fos_cloud_redial_delay(&wide, 0xFFFFFFFFu, 0xFFFFFFFFu);
    CHECK(d >= 0x60000000u && d <= 0xC0000000u, "wide delay %u", (unsigned)d);
    CHECK(wide.window_ms == 0xFFFFFFFFu, "wide window %u", (unsigned)wide.window_ms);

    /* A window that small is still a wait. */
    fos_cloud_redial_t tiny = { 0 };
    fos_cloud_redial_reset(&tiny, 2);
    CHECK(fos_cloud_redial_delay(&tiny, 60000, 0) == 1, "a 2 ms window waits no 1 ms");
}

static void test_rejections(void)
{
    CHECK(fos_cloud_dial_rejected(401) && fos_cloud_dial_rejected(403), "401/403");
    CHECK(!fos_cloud_dial_rejected(0) && !fos_cloud_dial_rejected(101) &&
          !fos_cloud_dial_rejected(400) && !fos_cloud_dial_rejected(404) &&
          !fos_cloud_dial_rejected(429) && !fos_cloud_dial_rejected(500) &&
          !fos_cloud_dial_rejected(502) && !fos_cloud_dial_rejected(-1), "other statuses");

    CHECK(fos_cloud_close_rejected(4401), "4401");
    /* 4408 is a challenge nobody answered in time, 1013 a provider shedding
     * load: neither is about the frame's credentials. */
    CHECK(!fos_cloud_close_rejected(4408) && !fos_cloud_close_rejected(1013) &&
          !fos_cloud_close_rejected(1000) && !fos_cloud_close_rejected(1006) &&
          !fos_cloud_close_rejected(0) && !fos_cloud_close_rejected(-1) &&
          !fos_cloud_close_rejected(401), "other close codes");

    fos_cloud_redial_t r = { 0 };
    CHECK(!fos_cloud_rejected(&r), "demoted at the first");
    CHECK(!fos_cloud_rejected(&r), "demoted at the second");
    CHECK(fos_cloud_rejected(&r), "not demoted at the third");
    CHECK(r.rejections == 3, "count %u", (unsigned)r.rejections);

    /* An accepted session ends the row. */
    fos_cloud_accepted(&r);
    CHECK(r.rejections == 0, "accepted left %u", (unsigned)r.rejections);
    CHECK(!fos_cloud_rejected(&r) && !fos_cloud_rejected(&r), "row not started over");
    fos_cloud_accepted(&r);
    CHECK(!fos_cloud_rejected(&r), "two before an accepted one still count");

    /* The count stops at the top of its byte. */
    r.rejections = 0xFE;
    CHECK(fos_cloud_rejected(&r) && r.rejections == 0xFF, "0xFE");
    CHECK(fos_cloud_rejected(&r) && r.rejections == 0xFF, "wrapped");

    /* The window's reset is no acceptance, and the other way round. */
    fos_cloud_redial_t both = { 0 };
    fos_cloud_redial_reset(&both, 5000);
    (void)fos_cloud_redial_delay(&both, 300000, 1);
    (void)fos_cloud_rejected(&both);
    fos_cloud_accepted(&both);
    CHECK(both.window_ms == 10000 && both.counted, "accepted moved the window");
}

static void test_nonce(void)
{
    CHECK(!fos_cloud_nonce_ok(0) && !fos_cloud_nonce_ok(1) && !fos_cloud_nonce_ok(31), "short");
    CHECK(fos_cloud_nonce_ok(32) && fos_cloud_nonce_ok(64) && fos_cloud_nonce_ok(256), "in range");
    CHECK(!fos_cloud_nonce_ok(257) && !fos_cloud_nonce_ok((size_t)-1), "long");
}

static void test_answers(void)
{
    /* A claim token: 400 alone is the end of it. */
    CHECK(fos_cloud_enroll_answer(200, false) == FOS_CLOUD_ANSWER_OK, "200");
    CHECK(fos_cloud_enroll_answer(400, false) == FOS_CLOUD_ANSWER_REFUSED, "400");
    int again[] = { 0, 401, 403, 404, 409, 429, 500, 502, 503, 301, -1 };
    for (size_t i = 0; i < sizeof(again) / sizeof(again[0]); i++) {
        CHECK(fos_cloud_enroll_answer(again[i], false) == FOS_CLOUD_ANSWER_AGAIN,
              "claim token, %d", again[i]);
    }
    /* A link token: any 4xx but the rate limit. */
    CHECK(fos_cloud_enroll_answer(200, true) == FOS_CLOUD_ANSWER_OK, "200 link");
    int refused[] = { 400, 401, 403, 404, 409, 422, 499 };
    for (size_t i = 0; i < sizeof(refused) / sizeof(refused[0]); i++) {
        CHECK(fos_cloud_enroll_answer(refused[i], true) == FOS_CLOUD_ANSWER_REFUSED,
              "link token, %d", refused[i]);
    }
    int later[] = { 0, 429, 500, 503, 301 };
    for (size_t i = 0; i < sizeof(later) / sizeof(later[0]); i++) {
        CHECK(fos_cloud_enroll_answer(later[i], true) == FOS_CLOUD_ANSWER_AGAIN,
              "link token, %d", later[i]);
    }

    CHECK(fos_cloud_poll_answer(200) == FOS_CLOUD_ANSWER_OK, "poll 200");
    int waits[] = { 0, 428, 429, 500, 502, 503, 599 };
    for (size_t i = 0; i < sizeof(waits) / sizeof(waits[0]); i++) {
        CHECK(fos_cloud_poll_answer(waits[i]) == FOS_CLOUD_ANSWER_AGAIN, "poll %d", waits[i]);
    }
    int ends[] = { 400, 401, 403, 404, 410, 301, 204, -1 };
    for (size_t i = 0; i < sizeof(ends) / sizeof(ends[0]); i++) {
        CHECK(fos_cloud_poll_answer(ends[i]) == FOS_CLOUD_ANSWER_REFUSED, "poll %d", ends[i]);
    }

    CHECK(fos_cloud_poll_interval_s(5) == 5 && fos_cloud_poll_interval_s(1) == 1 &&
          fos_cloud_poll_interval_s(60) == 60, "intervals kept");
    CHECK(fos_cloud_poll_interval_s(0) == 5 && fos_cloud_poll_interval_s(-3) == 5 &&
          fos_cloud_poll_interval_s(61) == 5 && fos_cloud_poll_interval_s(3600) == 5 &&
          fos_cloud_poll_interval_s(2147483647) == 5 && fos_cloud_poll_interval_s(-2147483647 - 1) == 5,
          "intervals out of range");
}

/* ------------------------------------------------------- the message id */

static void expect_id(const char *text, const char *want, bool want_number)
{
    char out[80];
    bool is_number = !want_number;
    memset(out, 'x', sizeof(out));
    bool ok = fos_cloud_message_id(text, strlen(text), out, sizeof(out), &is_number);
    g_checks++;
    if (want == NULL) {
        if (ok || out[0] != '\0' || is_number) {
            g_failures++;
            printf("FAIL id of %-44s -> \"%s\", want none\n", text, ok ? out : "(refused, out not empty)");
        }
    } else if (!ok || strcmp(out, want) != 0 || is_number != want_number) {
        g_failures++;
        printf("FAIL id of %-44s -> %s \"%s\"%s, want \"%s\"%s\n", text, ok ? "ok" : "none", out,
               is_number ? " (number)" : "", want, want_number ? " (number)" : "");
    }
}

static void test_message_id(void)
{
    expect_id("{\"id\":\"abc\",\"type\":\"set_scenes\"}", "abc", false);
    expect_id("{\"type\":\"set_scenes\",\"id\":\"7f3c2e1a-0000-4000-8000-000000000001\"}",
              "7f3c2e1a-0000-4000-8000-000000000001", false);
    expect_id("  \r\n\t{ \"id\" : \"spaced\" , \"x\" : 1 }", "spaced", false);
    expect_id("{\"id\":42}", "42", true);
    expect_id("{\"id\": -1.5e3 ,\"x\":1}", "-1.5e3", true);
    expect_id("{\"id\":7", "7", true); /* a number's end is the delimiter or the end */

    /* Only a key of the outermost object: an id inside a scene is not it. */
    expect_id("{\"scenes\":[{\"id\":\"inner\"}],\"id\":\"outer\"}", "outer", false);
    expect_id("{\"state\":{\"id\":\"inner\"}}", NULL, false);
    expect_id("{\"scenes\":[{\"id\":\"inner\"}]", NULL, false);
    expect_id("{\"a\":\"}\",\"b\":\"]\",\"c\":[\"{\",\"\\\"\"],\"id\":\"after\"}", "after", false);
    expect_id("{\"a\":{\"b\":[1,{\"c\":\"\\\\\"}]},\"id\":\"deep\"}", "deep", false);
    /* The first one counts. */
    expect_id("{\"id\":\"first\",\"id\":\"second\"}", "first", false);

    /* A message cut short: half an id is no id. */
    expect_id("{\"id\":\"abc", NULL, false);
    expect_id("{\"id\":\"abc\\\"", NULL, false);
    expect_id("{\"id\":\"", NULL, false);
    expect_id("{\"id\":", NULL, false);
    expect_id("{\"id\"", NULL, false);
    expect_id("{\"id", NULL, false);
    expect_id("{\"scenes\":[{\"x\":\"", NULL, false);
    expect_id("{", NULL, false);
    expect_id("", NULL, false);

    /* What is no id. */
    expect_id("{\"id\":\"\"}", NULL, false);
    expect_id("{\"id\":\"a\\nb\"}", NULL, false);   /* an escape */
    expect_id("{\"id\":\"a\\u0041\"}", NULL, false);
    expect_id("{\"id\":\"a\tb\"}", NULL, false);    /* a control byte as it is */
    expect_id("{\"id\":null}", NULL, false);
    expect_id("{\"id\":true}", NULL, false);
    expect_id("{\"id\":{\"x\":1}}", NULL, false);
    expect_id("{\"id\":[1]}", NULL, false);
    expect_id("{\"id\":0x10}", NULL, false);
    expect_id("{\"ID\":\"upper\"}", NULL, false);
    expect_id("{\"idx\":\"longer\"}", NULL, false);
    expect_id("{\"i\":\"shorter\"}", NULL, false);
    expect_id("{\"\\u0069d\":\"escaped key\"}", NULL, false);
    expect_id("[{\"id\":\"in an array\"}]", NULL, false);
    expect_id("\"id\"", NULL, false);
    expect_id("{id:\"bare key\"}", NULL, false);
    expect_id("{\"x\" \"id\":\"no colon\"}", NULL, false);
    expect_id("{}", NULL, false);
    expect_id("not json at all", NULL, false);

    /* What does not fit is no id: never a shortened one. */
    char out[8];
    bool is_number = true;
    CHECK(fos_cloud_message_id("{\"id\":\"1234567\"}", 16, out, sizeof(out), &is_number) &&
          strcmp(out, "1234567") == 0 && !is_number, "seven bytes fit in eight");
    CHECK(!fos_cloud_message_id("{\"id\":\"12345678\"}", 17, out, sizeof(out), &is_number) &&
          out[0] == '\0', "eight bytes shortened to \"%s\"", out);
    CHECK(!fos_cloud_message_id("{\"id\":12345678}", 15, out, sizeof(out), &is_number) &&
          out[0] == '\0' && !is_number, "a long number shortened to \"%s\"", out);

    /* No room and nothing to read. */
    CHECK(!fos_cloud_message_id("{\"id\":\"a\"}", 10, out, 0, &is_number), "no room");
    CHECK(!fos_cloud_message_id("{\"id\":\"a\"}", 10, NULL, 8, &is_number), "no buffer");
    CHECK(!fos_cloud_message_id(NULL, 0, out, sizeof(out), &is_number) && out[0] == '\0', "no data");
    CHECK(!fos_cloud_message_id("{\"id\":\"a\"}", 0, out, sizeof(out), &is_number), "no length");

    /* The length is the message's end, whatever stands after it. */
    const char *two = "{\"x\":1}{\"id\":\"next message\"}";
    CHECK(!fos_cloud_message_id(two, 7, out, sizeof(out), &is_number), "read past the length");
    /* The first fragment of a message too large to hold has the id when the
     * provider wrote it first. */
    const char *fragment = "{\"id\":\"frag\",\"type\":\"set_scenes\",\"scenes\":[{\"id\":\"s1\",\"nodes\":[{\"da";
    CHECK(fos_cloud_message_id(fragment, strlen(fragment), out, sizeof(out), &is_number) &&
          strcmp(out, "frag") == 0, "a first fragment's id");
}

/* -------------------------------------------------------------- the fuzz
 *
 * The reader fos_cloud.c had until the two hosts shared one, word for word:
 * the one the new reader is held to. They part in one place, said in the
 * header: a string id with a control byte in it is no id now (strchr stopped
 * at a NUL, so a backslash after one went unseen). */
static void old_skip_value(const char *data, size_t len, size_t *i)
{
    if (*i >= len) return;
    char c = data[*i];
    if (c == '"') {
        (*i)++;
        while (*i < len && data[*i] != '"') {
            if (data[*i] == '\\' && *i + 1 < len) (*i)++;
            (*i)++;
        }
        if (*i < len) (*i)++;
        return;
    }
    if (c == '{' || c == '[') {
        int depth = 0;
        bool in_string = false;
        while (*i < len) {
            char k = data[*i];
            if (in_string) {
                if (k == '\\' && *i + 1 < len) (*i)++;
                else if (k == '"') in_string = false;
            } else if (k == '"') {
                in_string = true;
            } else if (k == '{' || k == '[') {
                depth++;
            } else if (k == '}' || k == ']') {
                depth--;
                if (depth == 0) { (*i)++; return; }
            }
            (*i)++;
        }
        return;
    }
    while (*i < len && data[*i] != ',' && data[*i] != '}' && data[*i] != ']') (*i)++;
}

static bool old_message_id(const char *data, size_t len, char *out, size_t out_len, bool *is_number)
{
    size_t i = 0;
    out[0] = '\0';
    *is_number = false;
    while (i < len && (unsigned char)data[i] <= ' ') i++;
    if (i >= len || data[i] != '{') return false;
    i++;

    while (i < len) {
        while (i < len && ((unsigned char)data[i] <= ' ' || data[i] == ',')) i++;
        if (i >= len || data[i] == '}') return false;
        if (data[i] != '"') return false;
        size_t key_start = ++i;
        while (i < len && data[i] != '"') {
            if (data[i] == '\\' && i + 1 < len) i++;
            i++;
        }
        if (i >= len) return false;
        size_t key_len = i - key_start;
        i++;
        while (i < len && (unsigned char)data[i] <= ' ') i++;
        if (i >= len || data[i] != ':') return false;
        i++;
        while (i < len && (unsigned char)data[i] <= ' ') i++;
        if (i >= len) return false;

        if (key_len == 2 && strncmp(data + key_start, "id", 2) == 0) {
            size_t value_start = i;
            old_skip_value(data, len, &i);
            size_t value_len = i - value_start;
            if (value_len >= 2 && data[value_start] == '"' &&
                data[value_start + value_len - 1] == '"') {
                value_start++;
                value_len -= 2;
                if (value_len == 0 || value_len >= out_len) return false;
                memcpy(out, data + value_start, value_len);
                out[value_len] = '\0';
                return strchr(out, '\\') == NULL;
            }
            while (value_len > 0 && (unsigned char)data[value_start + value_len - 1] <= ' ') {
                value_len--;
            }
            if (value_len == 0 || value_len >= out_len) return false;
            for (size_t k = 0; k < value_len; k++) {
                char v = data[value_start + k];
                if (!((v >= '0' && v <= '9') || v == '-' || v == '+' || v == '.' ||
                      v == 'e' || v == 'E')) {
                    return false;
                }
            }
            memcpy(out, data + value_start, value_len);
            out[value_len] = '\0';
            *is_number = true;
            return true;
        }
        old_skip_value(data, len, &i);
    }
    return false;
}

static uint64_t g_rng = 0x9E3779B97F4A7C15ull;

static uint32_t rnd(void)
{
    g_rng ^= g_rng << 13;
    g_rng ^= g_rng >> 7;
    g_rng ^= g_rng << 17;
    return (uint32_t)(g_rng >> 16);
}

/* Bytes a JSON message is made of, so that most inputs get past the first
 * check; one in a few is any byte at all. */
static char fuzz_byte(void)
{
    static const char alphabet[] = "{}[]\":,\\ idxe0159-+.\t\ntrufalsn";
    uint32_t r = rnd();
    if ((r & 15) == 0) return (char)(r >> 8);
    return alphabet[(r >> 8) % (sizeof(alphabet) - 1)];
}

static const char *const k_seeds[] = {
    "{\"id\":\"7f3c2e1a-0000-4000-8000-000000000001\",\"type\":\"set_scenes\",\"scenes\":[{\"id\":\"a\"}]}",
    "{\"type\":\"render\",\"id\":\"abc\"}",
    "{\"scenes\":[{\"id\":\"inner\",\"nodes\":[{\"data\":{\"keyword\":\"x\\\"y\"}}]}],\"id\":12345}",
    "{ \"a\" : [ 1 , 2 , { \"b\" : \"]\" } ] , \"id\" : \"spaced\" }",
    "{\"id\":-1.5e+3,\"x\":null}",
    "{\"x\":\"\\\\\",\"id\":\"after a backslash\"}",
};

static bool has_control_byte(const char *data, size_t len)
{
    for (size_t i = 0; i < len; i++) {
        if ((unsigned char)data[i] < ' ') return true;
    }
    return false;
}

static void fuzz_message_id(long rounds)
{
    long agreed_ids = 0, stricter = 0;
    for (long round = 0; round < rounds; round++) {
        /* A buffer of exactly the message's size, with no terminator: one
         * byte read past it is the sanitizer's to report. */
        size_t len;
        char *data;
        uint32_t how = rnd() % 4;
        if (how == 0) {
            len = rnd() % 96;
            data = malloc(len ? len : 1);
            for (size_t i = 0; i < len; i++) data[i] = fuzz_byte();
        } else {
            const char *seed = k_seeds[rnd() % (sizeof(k_seeds) / sizeof(k_seeds[0]))];
            size_t seed_len = strlen(seed);
            /* Cut anywhere (a first fragment), then change a few bytes. */
            len = how == 1 ? seed_len : rnd() % (seed_len + 1);
            data = malloc(len ? len : 1);
            memcpy(data, seed, len);
            for (uint32_t changes = rnd() % 4; changes > 0 && len > 0; changes--) {
                data[rnd() % len] = fuzz_byte();
            }
        }
        /* The room for the id varies too: 1 is room for the terminator alone. */
        size_t out_len = 1 + rnd() % 48;
        char *got = malloc(out_len);
        char *want = malloc(out_len);
        bool got_number = false, want_number = false;
        bool got_ok = fos_cloud_message_id(data, len, got, out_len, &got_number);
        bool want_ok = old_message_id(data, len, want, out_len, &want_number);

        if (got_ok) {
            /* Everything it hands over is an id as the header says. */
            size_t id_len = strlen(got);
            bool sound = id_len > 0 && id_len < out_len;
            for (size_t i = 0; sound && i < id_len; i++) {
                unsigned char c = (unsigned char)got[i];
                if (c < ' ' || c == '\\') sound = false;
                if (!got_number && c == '"') sound = false;
            }
            if (!sound) {
                g_failures++;
                printf("FAIL fuzz round %ld: an id that is none: \"%s\"\n", round, got);
            }
        } else if (got[0] != '\0' || got_number) {
            g_failures++;
            printf("FAIL fuzz round %ld: refused, with \"%s\" left behind\n", round, got);
        }

        if (got_ok && want_ok) {
            agreed_ids++;
            if (strcmp(got, want) != 0 || got_number != want_number) {
                g_failures++;
                printf("FAIL fuzz round %ld: \"%s\"%s, the reader before said \"%s\"%s\n", round, got,
                       got_number ? " (number)" : "", want, want_number ? " (number)" : "");
            }
        } else if (got_ok != want_ok) {
            /* The one place they part: the reader before took a string id
             * with a control byte in it. */
            if (got_ok || !has_control_byte(data, len)) {
                g_failures++;
                printf("FAIL fuzz round %ld: %s, the reader before %s (len %u)\n", round,
                       got_ok ? "an id" : "none", want_ok ? "had one" : "had none", (unsigned)len);
            } else {
                stricter++;
            }
        }
        free(want);
        free(got);
        free(data);
        if (g_failures > 20) break;
    }
    g_checks++;
    printf("fuzz: %ld messages, %ld ids both readers agree on, %ld refused for a control byte\n",
           rounds, agreed_ids, stricter);
    /* A fuzz that never gets an id out has tested the refusals alone. */
    CHECK(rounds < 1000 || agreed_ids > rounds / 50, "only %ld ids in %ld messages", agreed_ids, rounds);
}

int main(int argc, char **argv)
{
    long rounds = argc > 1 ? strtol(argv[1], NULL, 10) : 400000;
    if (argc > 2) g_rng = strtoull(argv[2], NULL, 10) | 1;

    test_redial_window();
    test_rejections();
    test_nonce();
    test_answers();
    test_message_id();
    fuzz_message_id(rounds);

    printf("%d checks, %d failures\n", g_checks, g_failures);
    return g_failures == 0 ? 0 : 1;
}
