/*
 * Host tests for the panic note's wake-line fields (fos_panic_note.c).
 *
 * Build and run (from embedded/esp32/):
 *
 *   cc -std=c11 -Wall -Wextra -Werror -O2 -Imain \
 *      main/fos_panic_note.c main/fos_json_guard.c main/tests/test_fos_panic_note.c \
 *      -o /tmp/test_fos_panic_note && /tmp/test_fos_panic_note
 */
#include <stdio.h>
#include <string.h>

#include "fos_panic_note.h"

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

static fos_panic_note_t note_of(const char *reason, const char *task, uint32_t pc, uint32_t n)
{
    fos_panic_note_t note;
    memset(&note, 0, sizeof(note));
    note.magic = FOS_PANIC_NOTE_MAGIC;
    strncpy(note.reason, reason, sizeof(note.reason) - 1);
    strncpy(note.task, task, sizeof(note.task) - 1);
    note.pc = pc;
    note.trace_len = n;
    for (uint32_t i = 0; i < FOS_PANIC_NOTE_TRACE; i++) note.trace[i] = 0x42000000u + i * 0x10u;
    return note;
}

static void test_no_note_says_nothing(void)
{
    char out[256] = "x";
    fos_panic_note_t note = note_of("Load access fault", "render", 0x4209e3a2u, 2);
    note.magic = 0;
    CHECK(fos_panic_note_fields(&note, out, sizeof(out)) == 0 && out[0] == '\0', "no magic: \"%s\"", out);
    CHECK(fos_panic_note_fields(NULL, out, sizeof(out)) == 0 && out[0] == '\0', "no note");
}

static void test_fields(void)
{
    char out[512];
    fos_panic_note_t note = note_of("Load access fault", "render", 0x4209e3a2u, 3);
    size_t n = fos_panic_note_fields(&note, out, sizeof(out));
    const char *want = ",\"reason\":\"Load access fault\",\"task\":\"render\",\"pc\":\"0x4209e3a2\","
                       "\"trace\":\"0x42000000 0x42000010 0x42000020\"";
    CHECK(strcmp(out, want) == 0, "got %s", out);
    CHECK(n == strlen(out), "length %zu of %zu", n, strlen(out));
}

static void test_text_escaped_and_cut(void)
{
    char out[512];
    fos_panic_note_t note = note_of("", "", 0, 0);
    /* What RTC memory held may be anything: no terminator, quotes, control. */
    memset(note.reason, 'a', sizeof(note.reason));
    note.reason[0] = '"';
    note.reason[1] = '\n';
    memset(note.task, 'b', sizeof(note.task));
    fos_panic_note_fields(&note, out, sizeof(out));
    CHECK(strstr(out, "\"reason\":\"\\\"\\n") != NULL, "escaped: %s", out);
    char task[64];
    snprintf(task, sizeof(task), "\"task\":\"%.*s\"", FOS_PANIC_NOTE_TASK - 1, "bbbbbbbbbbbbbbbbbbbbbbbb");
    CHECK(strstr(out, task) != NULL, "task cut to %d: %s", FOS_PANIC_NOTE_TASK - 1, out);
    CHECK(strstr(out, "\"trace\":\"\"") != NULL, "empty trace: %s", out);
}

static void test_trace_bounded(void)
{
    char out[512];
    fos_panic_note_t note = note_of("abort() was called", "loopTask", 0x40380000u, 1000);
    fos_panic_note_fields(&note, out, sizeof(out));
    int words = 0;
    for (const char *p = strstr(out, "\"trace\":\""); p && (p = strstr(p, "0x")); p += 2) words++;
    CHECK(words == FOS_PANIC_NOTE_TRACE, "%d words: %s", words, out);
    /* A buffer too small for all of it keeps whole words and a closing quote. */
    char small[110];
    fos_panic_note_fields(&note, small, sizeof(small));
    size_t len = strlen(small);
    CHECK(len > 0 && len < sizeof(small) && small[len - 1] == '"', "closed: %s", small);
    CHECK(strstr(small, "0x4200") != NULL && small[len - 2] != ' ', "whole words: %s", small);
    char tiny[16] = "x";
    CHECK(fos_panic_note_fields(&note, tiny, sizeof(tiny)) == 0 && tiny[0] == '\0', "too small: \"%s\"", tiny);
}

/* fos_json_guard.c's fos_log_event ends here; nothing this test runs logs. */
void frameos_nim_log_hook(const char *msg) { (void)msg; }

int main(void)
{
    test_no_note_says_nothing();
    test_fields();
    test_text_escaped_and_cut();
    test_trace_bounded();
    printf("%d checks, %d failures\n", g_checks, g_failures);
    return g_failures ? 1 : 0;
}
