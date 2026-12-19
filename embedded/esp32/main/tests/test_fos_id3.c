/*
 * Host tests for an MP3's ID3v2 tag (fos_id3.c, docs/audio.md "ESP32"): its
 * length, and the title, artist and album of versions 2.2, 2.3 and 2.4 in
 * every text encoding, unsynchronised, with an extended header and cut off.
 *
 *   cc -std=c11 -Wall -Wextra -Werror -O2 -Imain main/fos_id3.c \
 *      main/fos_audio_stream.c main/tests/test_fos_id3.c -o /tmp/t && /tmp/t
 *
 * (backend/app/tasks/tests/test_esp32_audio_player.py runs it.)
 */
#include <stdio.h>
#include <stdlib.h>
#include <string.h>

#include "fos_id3.h"

static int checks = 0;
static int failures = 0;

#define CHECK_INT(actual, expected)                                                            \
    do {                                                                                       \
        checks++;                                                                              \
        long long a = (long long)(actual), e = (long long)(expected);                          \
        if (a != e) {                                                                          \
            failures++;                                                                        \
            printf("FAIL %s:%d: %s = %lld, expected %lld\n", __FILE__, __LINE__, #actual, a, e); \
        }                                                                                      \
    } while (0)

#define CHECK_STR(actual, expected)                                                        \
    do {                                                                                   \
        checks++;                                                                          \
        const char *a = (actual), *e = (expected);                                         \
        if (strcmp(a, e) != 0) {                                                           \
            failures++;                                                                    \
            printf("FAIL %s:%d: %s = \"%s\", expected \"%s\"\n", __FILE__, __LINE__, #actual, a, e); \
        }                                                                                  \
    } while (0)

static uint8_t tag[4096];
static size_t at;

static void put(const void *p, size_t n)
{
    memcpy(tag + at, p, n);
    at += n;
}

static void put_size(uint32_t v, int synchsafe, int bytes)
{
    for (int i = bytes - 1; i >= 0; i--) tag[at++] = (uint8_t)(synchsafe ? (v >> (7 * i)) & 0x7F : (v >> (8 * i)) & 0xFF);
}

static void begin(int version, uint8_t flags)
{
    at = 0;
    put("ID3", 3);
    tag[at++] = (uint8_t)version;
    tag[at++] = 0;
    tag[at++] = flags;
    at += 4; /* the size, at the end */
}

static size_t end(int padding)
{
    memset(tag + at, 0, (size_t)padding);
    at += (size_t)padding;
    uint32_t size = (uint32_t)at - 10;
    for (int i = 0; i < 4; i++) tag[6 + i] = (uint8_t)((size >> (7 * (3 - i))) & 0x7F);
    return at;
}

static void frame(int version, const char *id, const uint8_t *content, size_t len, uint8_t flags2)
{
    put(id, version == 2 ? 3 : 4);
    if (version == 2) {
        put_size((uint32_t)len, 0, 3);
    } else {
        put_size((uint32_t)len, version == 4, 4);
        tag[at++] = 0;
        tag[at++] = flags2;
    }
    put(content, len);
}

static void test_lengths(void)
{
    uint8_t head[10] = {'I', 'D', '3', 3, 0, 0, 0, 0, 0x02, 0x01};
    CHECK_INT(fos_id3_tag_len(head, 10), 10 + 257);
    head[3] = 4;
    head[5] = 0x10; /* a footer */
    CHECK_INT(fos_id3_tag_len(head, 10), 20 + 257);
    head[8] = 0x80; /* not synchsafe */
    CHECK_INT(fos_id3_tag_len(head, 10), 0);
    head[8] = 0;
    CHECK_INT(fos_id3_tag_len(head, 9), 0);
    head[3] = 5;
    CHECK_INT(fos_id3_tag_len(head, 10), 0);
    CHECK_INT(fos_id3_tag_len((const uint8_t *)"\xFF\xFB\x90\x64xxxxxx", 10), 0);
}

static void test_v23_encodings(void)
{
    fos_id3_info_t info;
    begin(3, 0);
    frame(3, "TIT2", (const uint8_t *)"\0Caf\xE9 Bleu", 10, 0);
    /* UTF-16 with a little-endian byte order mark: "Ali ☀" */
    const uint8_t artist[] = {1, 0xFF, 0xFE, 'A', 0, 'l', 0, 'i', 0, ' ', 0, 0x00, 0x26, 0, 0};
    frame(3, "TPE1", artist, sizeof(artist), 0);
    frame(3, "APIC", (const uint8_t *)"\0image/jpeg\0\3\0xxxx", 18, 0);
    /* UTF-16 big-endian with a pair: "\U0001F3B5" */
    const uint8_t album[] = {1, 0xFE, 0xFF, 0xD8, 0x3C, 0xDF, 0xB5};
    frame(3, "TALB", album, sizeof(album), 0);
    size_t len = end(64);
    CHECK_INT(fos_id3_tag_len(tag, len), len);
    CHECK_INT(fos_id3_read(tag, len, &info), 1);
    CHECK_STR(info.title, "Caf\xC3\xA9 Bleu");
    CHECK_STR(info.artist, "Ali \xE2\x98\x80");
    CHECK_STR(info.album, "\xF0\x9F\x8E\xB5");
    /* Cut off in the album: what came before is read. */
    CHECK_INT(fos_id3_read(tag, len - 64 - 3, &info), 1);
    CHECK_STR(info.title, "Caf\xC3\xA9 Bleu");
    CHECK_STR(info.album, "");
}

static void test_v24_and_v22(void)
{
    fos_id3_info_t info;
    begin(4, 0x40);
    /* An extended header of 6 bytes, its size synchsafe and counted. */
    put_size(6, 1, 4);
    put("\x01\x00", 2);
    frame(4, "TIT2", (const uint8_t *)"\3Na\xC3\xAFve\0Second", 13, 0);
    /* A frame with a data length indicator and unsynchronised: 0xFF 0x00 made 0xFF. */
    const uint8_t artist[] = {0, 0, 0, 5, 0, 'A', 0xFF, 0x00, 'B'};
    frame(4, "TPE1", artist, sizeof(artist), 0x03);
    size_t len = end(10);
    CHECK_INT(fos_id3_read(tag, len, &info), 1);
    CHECK_STR(info.title, "Na\xC3\xAFve");
    CHECK_STR(info.artist, "A\xC3\xBF" "B");

    begin(2, 0);
    frame(2, "TT2", (const uint8_t *)"\0Old Tag", 8, 0);
    frame(2, "TP1", (const uint8_t *)"\0Someone ", 9, 0);
    len = end(0);
    CHECK_INT(fos_id3_read(tag, len, &info), 1);
    CHECK_STR(info.title, "Old Tag");
    CHECK_STR(info.artist, "Someone");

    /* 2.3 unsynchronised as a whole. */
    begin(3, 0x80);
    const uint8_t title[] = {0, 'X', 0xFF, 0x00, 'Y'};
    put("TIT2", 4);
    put_size(5, 0, 4);
    tag[at++] = 0;
    tag[at++] = 0;
    put(title, sizeof(title));
    len = end(4);
    CHECK_INT(fos_id3_read(tag, len, &info), 1);
    CHECK_STR(info.title, "X\xC3\xBFY");

    /* No frames of ours. */
    begin(3, 0);
    frame(3, "TXXX", (const uint8_t *)"\0a\0b", 4, 0);
    len = end(0);
    CHECK_INT(fos_id3_read(tag, len, &info), 0);
}

static void test_noise(void)
{
    srand(3);
    for (int round = 0; round < 3000; round++) {
        size_t len = 10 + (size_t)(rand() % 400);
        uint8_t *data = malloc(len);
        for (size_t i = 0; i < len; i++) data[i] = (uint8_t)rand();
        memcpy(data, "ID3", 3);
        data[3] = (uint8_t)(2 + rand() % 3);
        data[4] = 0;
        for (int i = 6; i < 10; i++) data[i] &= 0x7F;
        if (rand() % 2) data[6] = data[7] = 0;
        fos_id3_info_t info;
        fos_id3_read(data, len, &info);
        free(data);
    }
    checks++;
}

int main(void)
{
    test_lengths();
    test_v23_encodings();
    test_v24_and_v22();
    test_noise();
    printf("%d checks, %d failures\n", checks, failures);
    return failures ? 1 : 0;
}
