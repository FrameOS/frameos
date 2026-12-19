/*
 * Host tests for what a sound's bytes are and where they come from
 * (fos_audio_stream.c, docs/audio.md "ESP32"): codecs by type, name and
 * first bytes, URLs and their joins, the request, an answer's head (HTTP and
 * SHOUTcast's ICY), ICY metadata a byte at a time and whole, text as UTF-8,
 * and the stream a playlist names.
 *
 *   cc -std=c11 -Wall -Wextra -Werror -O2 -Imain \
 *      main/fos_audio_stream.c main/tests/test_fos_audio_stream.c -o /tmp/t && /tmp/t
 *
 * (backend/app/tasks/tests/test_esp32_audio_player.py runs it.)
 */
#include <stdio.h>
#include <stdlib.h>
#include <string.h>

#include "fos_audio_stream.h"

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

static void test_codecs(void)
{
    CHECK_INT(fos_audio_codec_of_type("audio/mpeg"), FOS_AUDIO_CODEC_MP3);
    CHECK_INT(fos_audio_codec_of_type(" Audio/MPEG; charset=x"), FOS_AUDIO_CODEC_MP3);
    CHECK_INT(fos_audio_codec_of_type("audio/aacp"), FOS_AUDIO_CODEC_AAC);
    CHECK_INT(fos_audio_codec_of_type("audio/x-mpegurl"), FOS_AUDIO_CODEC_PLAYLIST);
    CHECK_INT(fos_audio_codec_of_type("audio/mpegurl"), FOS_AUDIO_CODEC_PLAYLIST);
    CHECK_INT(fos_audio_codec_of_type("audio/x-scpls"), FOS_AUDIO_CODEC_PLAYLIST);
    CHECK_INT(fos_audio_codec_of_type("audio/wav"), FOS_AUDIO_CODEC_WAV);
    CHECK_INT(fos_audio_codec_of_type("audio/ogg"), FOS_AUDIO_CODEC_OTHER);
    CHECK_INT(fos_audio_codec_of_type("video/mp4"), FOS_AUDIO_CODEC_OTHER);
    CHECK_INT(fos_audio_codec_of_type("text/html; charset=utf-8"), FOS_AUDIO_CODEC_OTHER);
    CHECK_INT(fos_audio_codec_of_type("application/octet-stream"), FOS_AUDIO_CODEC_UNKNOWN);
    CHECK_INT(fos_audio_codec_of_type(""), FOS_AUDIO_CODEC_UNKNOWN);
    CHECK_INT(fos_audio_codec_of_type(NULL), FOS_AUDIO_CODEC_UNKNOWN);
    CHECK_INT(fos_audio_codec_of_type("audio/mpeg3x"), FOS_AUDIO_CODEC_UNKNOWN);

    CHECK_INT(fos_audio_codec_of_path("music/Song.MP3"), FOS_AUDIO_CODEC_MP3);
    CHECK_INT(fos_audio_codec_of_path("https://ice1.radio.example/station-128-mp3"), FOS_AUDIO_CODEC_UNKNOWN);
    CHECK_INT(fos_audio_codec_of_path("https://radio.example/station.pls?x=1#y"), FOS_AUDIO_CODEC_PLAYLIST);
    CHECK_INT(fos_audio_codec_of_path("live.m3u8"), FOS_AUDIO_CODEC_PLAYLIST);
    CHECK_INT(fos_audio_codec_of_path("memo.wav"), FOS_AUDIO_CODEC_WAV);
    CHECK_INT(fos_audio_codec_of_path("a.b/c"), FOS_AUDIO_CODEC_UNKNOWN);
    CHECK_INT(fos_audio_codec_of_path("song.flac"), FOS_AUDIO_CODEC_OTHER);
    CHECK_INT(fos_audio_codec_of_path("talk.mp2"), FOS_AUDIO_CODEC_OTHER); /* Layer III alone */

    const uint8_t id3[] = {'I', 'D', '3', 4, 0};
    const uint8_t mpeg[] = {0xFF, 0xFB, 0x90, 0x64}; /* MPEG-1 layer 3, 128 kbps, 44.1 kHz */
    const uint8_t mpeg_bad[] = {0xFF, 0xFB, 0xF0, 0x64}; /* bitrate 15 */
    const uint8_t adts[] = {0xFF, 0xF1, 0x50, 0x80}; /* AAC LC, 44.1 kHz */
    const uint8_t riff[] = {'R', 'I', 'F', 'F', 0, 0, 0, 0, 'W', 'A', 'V', 'E'};
    const uint8_t ogg[] = {'O', 'g', 'g', 'S'};
    const char *pls = "\xEF\xBB\xBF\r\n[playlist]\nFile1=http://x/";
    const char *page = "  <!doctype html>";
    CHECK_INT(fos_audio_codec_sniff(id3, sizeof(id3)), FOS_AUDIO_CODEC_MP3);
    CHECK_INT(fos_audio_codec_sniff(mpeg, sizeof(mpeg)), FOS_AUDIO_CODEC_MP3);
    CHECK_INT(fos_audio_codec_sniff(mpeg_bad, sizeof(mpeg_bad)), FOS_AUDIO_CODEC_UNKNOWN);
    CHECK_INT(fos_audio_codec_sniff(adts, sizeof(adts)), FOS_AUDIO_CODEC_AAC);
    CHECK_INT(fos_audio_codec_sniff(riff, sizeof(riff)), FOS_AUDIO_CODEC_WAV);
    CHECK_INT(fos_audio_codec_sniff(riff, 8), FOS_AUDIO_CODEC_UNKNOWN);
    CHECK_INT(fos_audio_codec_sniff(ogg, sizeof(ogg)), FOS_AUDIO_CODEC_OTHER);
    CHECK_INT(fos_audio_codec_sniff((const uint8_t *)pls, strlen(pls)), FOS_AUDIO_CODEC_PLAYLIST);
    CHECK_INT(fos_audio_codec_sniff((const uint8_t *)"#EXTM3U\n", 8), FOS_AUDIO_CODEC_PLAYLIST);
    CHECK_INT(fos_audio_codec_sniff((const uint8_t *)page, strlen(page)), FOS_AUDIO_CODEC_OTHER);
    CHECK_INT(fos_audio_codec_sniff(mpeg, 3), FOS_AUDIO_CODEC_UNKNOWN);
    CHECK_STR(fos_audio_codec_name(FOS_AUDIO_CODEC_AAC), "aac");
}

static void test_urls(void)
{
    fos_audio_url_t url;
    CHECK_INT(fos_audio_url_parse("http://ice1.radio.example/station-128-mp3", &url), 1);
    CHECK_INT(url.tls, 0);
    CHECK_STR(url.host, "ice1.radio.example");
    CHECK_INT(url.port, 80);
    CHECK_STR(url.path, "/station-128-mp3");
    CHECK_INT(fos_audio_url_parse("HTTPS://Host:8443?a=b#frag", &url), 1);
    CHECK_INT(url.tls, 1);
    CHECK_STR(url.host, "Host");
    CHECK_INT(url.port, 8443);
    CHECK_STR(url.path, "/?a=b");
    CHECK_INT(fos_audio_url_parse("http://[fd00::1]:8000/x", &url), 1);
    CHECK_STR(url.host, "[fd00::1]");
    CHECK_INT(url.port, 8000);
    CHECK_INT(fos_audio_url_parse("http://h", &url), 1);
    CHECK_STR(url.path, "/");
    CHECK_INT(fos_audio_url_parse("ftp://h/x", &url), 0);
    CHECK_INT(fos_audio_url_parse("http://user:pw@h/x", &url), 0);
    CHECK_INT(fos_audio_url_parse("http://h:0/", &url), 0);
    CHECK_INT(fos_audio_url_parse("http://h:65536/", &url), 0);
    CHECK_INT(fos_audio_url_parse("http://h:/", &url), 0);
    CHECK_INT(fos_audio_url_parse("http:///x", &url), 0);
    CHECK_INT(fos_audio_url_parse("http://[fd00::1/x", &url), 0);

    char out[FOS_AUDIO_URL_MAX];
    CHECK_INT(fos_audio_url_join("https://radio.example/a/b.pls?x", "c.mp3", out, sizeof(out)), 1);
    CHECK_STR(out, "https://radio.example/a/c.mp3");
    CHECK_INT(fos_audio_url_join("https://radio.example:444/a/b.pls", "/root", out, sizeof(out)), 1);
    CHECK_STR(out, "https://radio.example:444/root");
    CHECK_INT(fos_audio_url_join("https://radio.example/a", "//ice2.radio.example/x", out, sizeof(out)), 1);
    CHECK_STR(out, "https://ice2.radio.example/x");
    CHECK_INT(fos_audio_url_join("https://radio.example/a", " http://ice4.radio.example/y \r", out, sizeof(out)), 1);
    CHECK_STR(out, "http://ice4.radio.example/y");
    CHECK_INT(fos_audio_url_join("https://radio.example/a", "file:///etc/passwd", out, sizeof(out)), 0);
    CHECK_INT(fos_audio_url_join("https://radio.example/a", "data:audio/mpeg,xx", out, sizeof(out)), 0);
    CHECK_INT(fos_audio_url_join("https://radio.example/a", "", out, sizeof(out)), 0);
    CHECK_INT(fos_audio_url_join("https://radio.example/a", "http://x/y", out, 10), 0);
    CHECK_INT(fos_audio_url_join("https://radio.example/a", "a:b/c", out, sizeof(out)), 0);
    CHECK_INT(fos_audio_url_join("https://radio.example/a/", "x/y:z", out, sizeof(out)), 1);
    CHECK_STR(out, "https://radio.example/a/x/y:z");

    char request[512];
    fos_audio_url_parse("http://ice1.radio.example:8000/station", &url);
    int n = fos_audio_http_request(&url, 0, request, sizeof(request));
    CHECK_INT(n, (int)strlen(request));
    CHECK_STR(request, "GET /station HTTP/1.0\r\nHost: ice1.radio.example:8000\r\nUser-Agent: FrameOS\r\n"
                       "Accept: */*\r\nIcy-MetaData: 1\r\nConnection: close\r\n\r\n");
    fos_audio_url_parse("https://h/f.mp3", &url);
    fos_audio_http_request(&url, 1234, request, sizeof(request));
    CHECK_INT(strstr(request, "Host: h\r\n") != NULL, 1);
    CHECK_INT(strstr(request, "Range: bytes=1234-\r\n") != NULL, 1);
    CHECK_INT(fos_audio_http_request(&url, 0, request, 20), -1);
}

static size_t feed_bytewise(fos_audio_http_head_t *head, const char *text)
{
    size_t used = 0, len = strlen(text);
    while (used < len && !head->done && !head->bad) used += fos_audio_http_head_feed(head, (const uint8_t *)text + used, 1);
    return used;
}

static void test_heads(void)
{
    const char *icecast = "HTTP/1.0 200 OK\r\nContent-Type: audio/mpeg\r\nicy-br:128\r\n"
                          "icy-metaint:16000\r\nicy-name:Night Harbor FM: slow songs after dark\r\n"
                          "Server: Icecast 2.4.0\r\n\r\nAUDIO";
    fos_audio_http_head_t head;
    fos_audio_http_head_init(&head);
    size_t used = fos_audio_http_head_feed(&head, (const uint8_t *)icecast, strlen(icecast));
    CHECK_INT(used, strlen(icecast) - 5);
    CHECK_INT(head.done, 1);
    CHECK_INT(head.status, 200);
    CHECK_INT(head.icy, 0);
    CHECK_INT(head.metaint, 16000);
    CHECK_INT(head.bitrate_kbps, 128);
    CHECK_STR(head.content_type, "audio/mpeg");
    CHECK_STR(head.name, "Night Harbor FM: slow songs after dark");
    CHECK_INT(head.content_length, -1);
    /* The same a byte at a time. */
    fos_audio_http_head_init(&head);
    CHECK_INT(feed_bytewise(&head, icecast), strlen(icecast) - 5);
    CHECK_INT(head.metaint, 16000);

    const char *shoutcast = "ICY 200 OK\nicy-notice1:<BR>x\nicy-name:Old\xE9 Radio\ncontent-type:audio/aacp\n"
                            "icy-metaint:8192\n\n";
    fos_audio_http_head_init(&head);
    CHECK_INT(feed_bytewise(&head, shoutcast), strlen(shoutcast));
    CHECK_INT(head.icy, 1);
    CHECK_INT(head.status, 200);
    CHECK_STR(head.name, "Old\xC3\xA9 Radio");
    CHECK_STR(head.content_type, "audio/aacp");
    CHECK_INT(head.metaint, 8192);

    const char *redirect = "HTTP/1.1 302 Found\r\nLocation: https://ice6.radio.example/x\r\nContent-Length: 0\r\n"
                           "Transfer-Encoding: chunked\r\n\r\n";
    fos_audio_http_head_init(&head);
    fos_audio_http_head_feed(&head, (const uint8_t *)redirect, strlen(redirect));
    CHECK_INT(head.status, 302);
    CHECK_STR(head.location, "https://ice6.radio.example/x");
    CHECK_INT(head.content_length, 0);
    CHECK_INT(head.chunked, 1);

    fos_audio_http_head_init(&head);
    fos_audio_http_head_feed(&head, (const uint8_t *)"SSH-2.0-OpenSSH\r\n", 17);
    CHECK_INT(head.bad, 1);
    fos_audio_http_head_init(&head);
    fos_audio_http_head_feed(&head, (const uint8_t *)"HTTP/1.1 2x0 OK\r\n", 17);
    CHECK_INT(head.bad, 1);
    /* A head that never ends. */
    fos_audio_http_head_init(&head);
    fos_audio_http_head_feed(&head, (const uint8_t *)"HTTP/1.1 200 OK\r\n", 17);
    for (int i = 0; i < 100 && !head.bad; i++) fos_audio_http_head_feed(&head, (const uint8_t *)"X: y\r\n", 6);
    CHECK_INT(head.bad, 1);
    /* A line longer than the buffer is passed over, not cut into a header. */
    fos_audio_http_head_init(&head);
    fos_audio_http_head_feed(&head, (const uint8_t *)"HTTP/1.1 200 OK\r\nX-Long: ", 25);
    for (int i = 0; i < 100; i++) fos_audio_http_head_feed(&head, (const uint8_t *)"0123456789", 10);
    fos_audio_http_head_feed(&head, (const uint8_t *)"\r\nicy-metaint:100\r\n\r\n", 21);
    CHECK_INT(head.done, 1);
    CHECK_INT(head.metaint, 100);
    fos_audio_http_head_init(&head);
    const char *huge = "HTTP/1.1 200 OK\r\nicy-metaint: 99999999\r\nicy-br: -5\r\n\r\n";
    fos_audio_http_head_feed(&head, (const uint8_t *)huge, strlen(huge));
    CHECK_INT(head.metaint, 0);
    CHECK_INT(head.bitrate_kbps, 0);
}

/* A station's body: `blocks` stretches of `metaint` audio bytes (counting
 * up), each followed by a metadata block of `meta` (or the 0 byte). */
static size_t make_body(uint8_t *out, uint32_t metaint, int blocks, const char *const *meta)
{
    size_t at = 0;
    uint32_t audio = 0;
    for (int b = 0; b < blocks; b++) {
        for (uint32_t i = 0; i < metaint; i++) out[at++] = (uint8_t)(audio++ * 13);
        size_t len = meta[b] ? strlen(meta[b]) : 0;
        size_t pieces = (len + 15) / 16;
        out[at++] = (uint8_t)pieces;
        memset(out + at, 0, pieces * 16);
        if (len) memcpy(out + at, meta[b], len);
        at += pieces * 16;
    }
    return at;
}

static void test_icy(void)
{
    static uint8_t body[8192], copy[8192];
    const char *meta[] = {"StreamTitle='Boards of Canada - Roygbiv';StreamUrl='';", NULL,
                          "StreamTitle='Guns N' Roses - Patience';", "StreamTitle='Guns N' Roses - Patience';",
                          "StreamTitle='Caf\xE9 del Mar';"};
    size_t len = make_body(body, 1000, 5, meta);
    for (int step = 1; step <= 2000; step = step < 10 ? step + 1 : step * 3) {
        fos_audio_icy_t icy;
        fos_audio_icy_init(&icy, 1000);
        memcpy(copy, body, len);
        size_t audio = 0, bad = 0;
        uint32_t titles_seen = 0;
        char first[FOS_AUDIO_TITLE_MAX] = "";
        for (size_t at = 0; at < len; at += (size_t)step) {
            size_t n = len - at < (size_t)step ? len - at : (size_t)step;
            size_t got = fos_audio_icy_feed(&icy, copy + at, n);
            for (size_t i = 0; i < got; i++) {
                if (copy[at + i] != (uint8_t)((audio + i) * 13)) bad++;
            }
            audio += got;
            if (icy.titles == 1 && titles_seen == 0) strcpy(first, icy.title);
            if (icy.titles != titles_seen) titles_seen = icy.titles;
        }
        CHECK_INT(audio, 5000);
        CHECK_INT(bad, 0);
        CHECK_INT(icy.titles, 3); /* the same title twice is one */
        CHECK_STR(first, "Boards of Canada - Roygbiv");
        CHECK_STR(icy.title, "Caf\xC3\xA9 del Mar");
    }
    fos_audio_icy_t none;
    fos_audio_icy_init(&none, 0);
    CHECK_INT(fos_audio_icy_feed(&none, body, 100), 100);

    char title[64];
    CHECK_INT(fos_audio_icy_title("StreamTitle='Guns N' Roses - Patience';", 39, title, sizeof(title)), 1);
    CHECK_STR(title, "Guns N' Roses - Patience");
    CHECK_INT(fos_audio_icy_title("StreamTitle='cut off", 20, title, sizeof(title)), 1);
    CHECK_STR(title, "cut off");
    CHECK_INT(fos_audio_icy_title("StreamUrl='x';", 14, title, sizeof(title)), 0);
    CHECK_INT(fos_audio_icy_title("StreamTitle='';", 15, title, sizeof(title)), 1);
    CHECK_STR(title, "");
    /* Text: UTF-8 kept, Latin-1 made UTF-8, controls dropped, ends trimmed,
     * never half a character at the end of the room. */
    char text[16];
    fos_audio_text_utf8((const uint8_t *)"  a\x01\tb\xC3\xA9 \xE9 ", 11, text, sizeof(text));
    CHECK_STR(text, "a b\xC3\xA9 \xC3\xA9");
    fos_audio_text_utf8((const uint8_t *)"abcdefghijklm\xC3\xA9", 15, text, 15);
    CHECK_STR(text, "abcdefghijklm");
    fos_audio_text_utf8((const uint8_t *)"\xE2\x82", 2, text, sizeof(text)); /* a cut sequence: Latin-1 */
    CHECK_STR(text, "\xC3\xA2");
    fos_audio_text_utf8((const uint8_t *)"\xED\xA0\x80", 3, text, sizeof(text)); /* a surrogate */
    CHECK_INT(strlen(text), 4);
}

static void test_playlists(void)
{
    char out[FOS_AUDIO_URL_MAX];
    const char *pls = "[playlist]\r\nnumberofentries=2\r\nFile1=https://ice1.radio.example/station-128-aac\r\n"
                      "Title1=Night Harbor FM\r\nLength1=-1\r\nFile2=https://ice2.radio.example/x\r\nVersion=2\r\n";
    CHECK_INT(fos_audio_playlist_first(pls, strlen(pls), "https://radio.example/station.pls", out, sizeof(out)),
              FOS_PLAYLIST_URL);
    CHECK_STR(out, "https://ice1.radio.example/station-128-aac");
    const char *m3u = "#EXTM3U\n#EXTINF:-1,Radio\n\nstream/live.mp3\n";
    CHECK_INT(fos_audio_playlist_first(m3u, strlen(m3u), "http://radio.example/lists/a.m3u", out, sizeof(out)),
              FOS_PLAYLIST_URL);
    CHECK_STR(out, "http://radio.example/lists/stream/live.mp3");
    const char *hls = "#EXTM3U\n#EXT-X-VERSION:3\n#EXT-X-TARGETDURATION:10\nseg1.aac\n";
    CHECK_INT(fos_audio_playlist_first(hls, strlen(hls), "http://x/a.m3u8", out, sizeof(out)), FOS_PLAYLIST_HLS);
    const char *bad = "[playlist]\nFile1=file:///etc/passwd\nFile2=rtsp://x/y\n";
    CHECK_INT(fos_audio_playlist_first(bad, strlen(bad), "http://x/a.pls", out, sizeof(out)), FOS_PLAYLIST_NONE);
    CHECK_STR(out, "");
    const char *skip = "[playlist]\nFile1=ftp://x/y\nFile2=http://ok/z\n";
    CHECK_INT(fos_audio_playlist_first(skip, strlen(skip), "http://x/a.pls", out, sizeof(out)), FOS_PLAYLIST_URL);
    CHECK_STR(out, "http://ok/z");
    CHECK_INT(fos_audio_playlist_first("", 0, "http://x/", out, sizeof(out)), FOS_PLAYLIST_NONE);
}

/* Random bytes into every reader: nothing reads past what it was given
 * (run under -fsanitize=address by the pytest runner). */
static void test_noise(void)
{
    srand(7);
    for (int round = 0; round < 2000; round++) {
        size_t len = (size_t)(rand() % 600);
        uint8_t *data = malloc(len ? len : 1);
        for (size_t i = 0; i < len; i++) data[i] = (uint8_t)(rand() % 4 ? rand() : "\r\n:='[]F#"[rand() % 9]);
        fos_audio_http_head_t head;
        fos_audio_http_head_init(&head);
        fos_audio_http_head_feed(&head, data, len);
        fos_audio_icy_t *icy = malloc(sizeof(*icy));
        fos_audio_icy_init(icy, 1 + (uint32_t)(rand() % 40));
        fos_audio_icy_feed(icy, data, len);
        free(icy);
        char out[FOS_AUDIO_URL_MAX];
        fos_audio_playlist_first((const char *)data, len, "http://x/y", out, sizeof(out));
        fos_audio_codec_sniff(data, len);
        char text[64];
        fos_audio_text_utf8(data, len, text, sizeof(text));
        char title[64];
        fos_audio_icy_title((const char *)data, len, title, sizeof(title));
        free(data);
    }
    checks++;
}

int main(void)
{
    test_codecs();
    test_urls();
    test_heads();
    test_icy();
    test_playlists();
    test_noise();
    printf("%d checks, %d failures\n", checks, failures);
    return failures ? 1 : 0;
}
