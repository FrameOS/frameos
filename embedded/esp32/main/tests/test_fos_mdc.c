/* Host test for fos_mdc.c: cc -I.. test_fos_mdc.c ../fos_mdc.c
 * The bytes are the backend's port's (backend/app/utils/samsung_mdc.py) and
 * what an EM32DX answered (firmware S-RSEDWWC-1130.7, 2026-12-19). */
#include <stdio.h>
#include <string.h>

#include "fos_mdc.h"

static int checks = 0, failures = 0;
#define CHECK(cond, msg)                      \
    do {                                      \
        checks++;                             \
        if (!(cond)) {                        \
            printf("FAIL: %s\n", msg);        \
            failures++;                       \
        }                                     \
    } while (0)

static void hex(const uint8_t *b, size_t n, char *out)
{
    static const char digits[] = "0123456789abcdef";
    for (size_t i = 0; i < n; i++) {
        out[2 * i] = digits[b[i] >> 4];
        out[2 * i + 1] = digits[b[i] & 15];
    }
    out[2 * n] = '\0';
}

/* A reply as the display sends it, parsed. */
static bool reply_of(const uint8_t *bytes, size_t n, fos_mdc_reply_t *out)
{
    if (n < 4) return false;
    int rest = fos_mdc_reply_rest(bytes);
    if (rest < 0 || (size_t)rest != n - 4) return false;
    return fos_mdc_parse_reply(bytes, bytes + 4, n - 4, out);
}

/* `AA FF 00 <len> <A|N> <command> <payload> <checksum>` */
static size_t make_reply(char ack, uint8_t command, const uint8_t *payload, uint8_t n, uint8_t *out)
{
    out[0] = 0xAA;
    out[1] = 0xFF;
    out[2] = 0;
    out[3] = (uint8_t)(n + 2);
    out[4] = (uint8_t)ack;
    out[5] = command;
    memcpy(out + 6, payload, n);
    unsigned sum = 0;
    for (size_t i = 1; i < 6u + n; i++) sum += out[i];
    out[6 + n] = (uint8_t)sum;
    return 7u + n;
}

int main(void)
{
    uint8_t buf[FOS_MDC_COMMAND_MAX];
    char text[2 * FOS_MDC_COMMAND_MAX + 1];

    /* Commands, as samsung_mdc.py writes them. */
    static const uint8_t battery_query = FOS_MDC_BATTERY_QUERY;
    size_t n = fos_mdc_command(FOS_MDC_BATTERY, &battery_query, 1, buf, sizeof(buf));
    hex(buf, n, text);
    CHECK(strcmp(text, "aa1b0001738f") == 0, "the battery, asked");
    n = fos_mdc_command(FOS_MDC_NETWORK_STANDBY, NULL, 0, buf, sizeof(buf));
    hex(buf, n, text);
    CHECK(strcmp(text, "aab50000b5") == 0, "network standby, asked");
    static const uint8_t off = 0;
    n = fos_mdc_command(FOS_MDC_NETWORK_STANDBY, &off, 1, buf, sizeof(buf));
    hex(buf, n, text);
    CHECK(strcmp(text, "aab5000100b6") == 0, "network standby, set off");
    static const uint8_t source_query = FOS_MDC_CONTENT_SOURCE;
    n = fos_mdc_command(FOS_MDC_CONTENT_DOWNLOAD, &source_query, 1, buf, sizeof(buf));
    hex(buf, n, text);
    CHECK(strcmp(text, "aac700018149") == 0, "the content source, asked");
    static const uint8_t source_phone[] = {FOS_MDC_CONTENT_SOURCE, FOS_MDC_SOURCE_PHONE};
    n = fos_mdc_command(FOS_MDC_CONTENT_DOWNLOAD, source_phone, 2, buf, sizeof(buf));
    hex(buf, n, text);
    CHECK(strcmp(text, "aac7000281044e") == 0, "the content source, set to Phone");
    CHECK(fos_mdc_command(FOS_MDC_SERIAL, NULL, 0, buf, 4) == 0, "no room: nothing");
    n = fos_mdc_content_download("http://10.4.0.9:8123/ab12/content.json", buf, sizeof(buf));
    hex(buf, n, text);
    CHECK(strcmp(text, "aac70029538026687474703a2f2f31302e342e302e393a383132332f616231322f636f6e74656e742e6a736f6e38") ==
              0,
          "the content download command");
    CHECK(fos_mdc_content_download("", buf, sizeof(buf)) == 0, "no URL: no command");
    CHECK(fos_mdc_content_download("http://a b/c", buf, sizeof(buf)) == 0, "a space: no command");
    char long_url[FOS_MDC_URL_MAX + 2];
    memset(long_url, 'a', sizeof(long_url) - 1);
    long_url[sizeof(long_url) - 1] = '\0';
    CHECK(fos_mdc_content_download(long_url, buf, sizeof(buf)) == 0, "a URL too long: no command");
    long_url[FOS_MDC_URL_MAX] = '\0';
    CHECK(fos_mdc_content_download(long_url, buf, sizeof(buf)) == 5u + 3u + FOS_MDC_URL_MAX, "the longest URL");

    /* Replies the EM32DX gave. */
    fos_mdc_reply_t r;
    static const uint8_t battery_off[] = {0x73, 0x00, 0x01, 0x01, 0x59, 0x02, 0x00};
    uint8_t wire[300];
    n = make_reply('A', FOS_MDC_BATTERY, battery_off, sizeof(battery_off), wire);
    CHECK(reply_of(wire, n, &r) && r.ack && r.command == FOS_MDC_BATTERY, "the battery's reply reads");
    int percent = -1;
    bool plugged = true;
    CHECK(fos_mdc_battery(&r, &percent, &plugged) && percent == 89 && !plugged, "89 %, on its battery");
    static const uint8_t battery_on[] = {0x73, 0x00, 0x01, 0x01, 0x1D, 0x02, 0x02};
    n = make_reply('A', FOS_MDC_BATTERY, battery_on, sizeof(battery_on), wire);
    CHECK(reply_of(wire, n, &r) && fos_mdc_battery(&r, &percent, &plugged) && percent == 29 && plugged,
          "29 %, on the charger");
    static const uint8_t battery_odd[] = {0x73, 0x00, 0x01, 0x01, 0xC8, 0x02, 0x00};
    n = make_reply('A', FOS_MDC_BATTERY, battery_odd, sizeof(battery_odd), wire);
    CHECK(reply_of(wire, n, &r) && !fos_mdc_battery(&r, &percent, &plugged), "200 % is no battery");
    n = make_reply('A', FOS_MDC_BATTERY, battery_off, 5, wire);
    CHECK(reply_of(wire, n, &r) && !fos_mdc_battery(&r, &percent, &plugged), "cut short: no battery");
    static const uint8_t nak[] = {0xFF};
    n = make_reply('N', FOS_MDC_BATTERY, nak, 1, wire);
    CHECK(reply_of(wire, n, &r) && !r.ack && !fos_mdc_battery(&r, &percent, &plugged), "a NAK: no battery");

    static const uint8_t standby_on[] = {0x01};
    n = make_reply('A', FOS_MDC_NETWORK_STANDBY, standby_on, 1, wire);
    CHECK(reply_of(wire, n, &r) && fos_mdc_network_standby(&r) == 1, "network standby on");
    static const uint8_t standby_off[] = {0x00};
    n = make_reply('A', FOS_MDC_NETWORK_STANDBY, standby_off, 1, wire);
    CHECK(reply_of(wire, n, &r) && fos_mdc_network_standby(&r) == 0, "network standby off");
    n = make_reply('N', FOS_MDC_NETWORK_STANDBY, nak, 1, wire);
    CHECK(reply_of(wire, n, &r) && fos_mdc_network_standby(&r) == -1, "network standby refused: not known");

    /* What the EM32DX answered on USB, then on Phone. */
    static const uint8_t source_usb[] = {0x81, 0x03};
    n = make_reply('A', FOS_MDC_CONTENT_DOWNLOAD, source_usb, 2, wire);
    CHECK(reply_of(wire, n, &r) && fos_mdc_content_source(&r) == FOS_MDC_SOURCE_USB, "content source USB");
    n = make_reply('A', FOS_MDC_CONTENT_DOWNLOAD, source_phone, 2, wire);
    CHECK(reply_of(wire, n, &r) && fos_mdc_content_source(&r) == FOS_MDC_SOURCE_PHONE, "content source Phone");
    static const uint8_t download_ack[] = {0x53, 0x01, 0x01};
    n = make_reply('A', FOS_MDC_CONTENT_DOWNLOAD, download_ack, 3, wire);
    CHECK(reply_of(wire, n, &r) && fos_mdc_content_source(&r) == -1, "the content download's answer is no source");
    n = make_reply('N', FOS_MDC_CONTENT_DOWNLOAD, source_usb, 2, wire);
    CHECK(reply_of(wire, n, &r) && fos_mdc_content_source(&r) == -1, "a NAK: no source");
    n = make_reply('A', FOS_MDC_CONTENT_DOWNLOAD, source_usb, 1, wire);
    CHECK(reply_of(wire, n, &r) && fos_mdc_content_source(&r) == -1, "cut short: no source");

    static const char software[] = "S-RSEDWWC-1130.7";
    n = make_reply('A', FOS_MDC_SOFTWARE, (const uint8_t *)software, (uint8_t)strlen(software), wire);
    char got[40];
    CHECK(reply_of(wire, n, &r), "the software's reply reads");
    fos_mdc_text(&r, got, sizeof(got));
    CHECK(strcmp(got, software) == 0, "the software version, as text");
    static const char odd_name[] = "Samsung \"EMDX\" \\019R  ";
    n = make_reply('A', FOS_MDC_DEVICE_NAME, (const uint8_t *)odd_name, (uint8_t)strlen(odd_name), wire);
    CHECK(reply_of(wire, n, &r), "the name's reply reads");
    fos_mdc_text(&r, got, sizeof(got));
    CHECK(strcmp(got, "Samsung EMDX 019R") == 0, "no quote, no backslash, no trailing space");
    fos_mdc_text(&r, got, 8);
    CHECK(strcmp(got, "Samsung") == 0, "cut to the room, trailing space dropped");

    /* A reply that does not read. */
    n = make_reply('A', FOS_MDC_SERIAL, (const uint8_t *)"0WMU", 4, wire);
    wire[n - 1] ^= 1;
    CHECK(!reply_of(wire, n, &r), "a bad checksum");
    n = make_reply('X', FOS_MDC_SERIAL, (const uint8_t *)"0WMU", 4, wire);
    CHECK(!reply_of(wire, n, &r), "neither ACK nor NAK");
    static const uint8_t not_reply[4] = {0xAA, 0x0B, 0x00, 0x00};
    CHECK(fos_mdc_reply_rest(not_reply) == -1, "a command is no reply");
    n = make_reply('A', FOS_MDC_SERIAL, (const uint8_t *)"0WMU", 4, wire);
    CHECK(!fos_mdc_parse_reply(wire, wire + 4, n - 5, &r), "cut short");

    /* The PIN's answer. */
    CHECK(fos_mdc_auth_answer("MDCAUTH<<PASS>>", 15) == FOS_MDC_AUTH_OK, "pass");
    CHECK(fos_mdc_auth_answer("MDCAUTH<<FAIL:0x01>>", 20) == FOS_MDC_AUTH_BAD_PIN, "a wrong PIN");
    CHECK(fos_mdc_auth_answer("MDCAUTH<<FAIL:0x02>>", 20) == FOS_MDC_AUTH_BLOCKED, "blocked");
    CHECK(fos_mdc_auth_answer("MDCAUTH<<FAIL:0x09>>", 20) == FOS_MDC_AUTH_REFUSED, "refused");
    CHECK(fos_mdc_auth_answer("MDCAUTH<<FAIL:0", 15) == FOS_MDC_AUTH_REFUSED, "refused, its code not read");
    CHECK(fos_mdc_auth_answer("HTTP/1.1 400 Ba", 15) == FOS_MDC_AUTH_UNKNOWN, "not MDC");
    CHECK(fos_mdc_auth_answer("MDCAUTH", 7) == FOS_MDC_AUTH_UNKNOWN, "too short");

    CHECK(fos_mdc_pin_ok("123456") && fos_mdc_pin_ok("0") && !fos_mdc_pin_ok("") && !fos_mdc_pin_ok("12 34") &&
              !fos_mdc_pin_ok("12345678901234567"),
          "a PIN is digits, 1 to 16");
    CHECK(fos_mdc_host_ok("10.4.48.172") && fos_mdc_host_ok("emdx-019r.lan") && !fos_mdc_host_ok("") &&
              !fos_mdc_host_ok("10.4.48.172:1515") && !fos_mdc_host_ok("http://x") && !fos_mdc_host_ok("-x"),
          "a host is an address or a name");

    /* The schedule, as samsung_mdc.content_json writes it. */
    char json[1024];
    n = fos_mdc_content_json(json, sizeof(json), "http://10.4.0.9:8123/ab12/frameos-7.png",
                             "1B4E28BA-2FA1-41D2-883F-0016D3CCA427", "frameos-7.png", 837389, "2026-12-19 00:25:00");
    static const char expected[] =
        "{\"schedule\":[{\"start_date\":\"1970-01-01\",\"stop_date\":\"2999-12-31\",\"start_time\":\"00:00:00\","
        "\"contents\":[{\"image_url\":\"http:\\/\\/10.4.0.9:8123\\/ab12\\/frameos-7.png\",\"file_id\":"
        "\"1B4E28BA-2FA1-41D2-883F-0016D3CCA427\",\"file_path\":\"\\/home\\/owner\\/content\\/Downloads\\/vxtplayer"
        "\\/epaper\\/mobile\\/contents\\/1B4E28BA-2FA1-41D2-883F-0016D3CCA427\\/frameos-7.png\",\"duration\":91326,"
        "\"file_size\":\"837389\",\"file_name\":\"frameos-7.png\"}]}],\"name\":\"FrameOS\",\"version\":1,"
        "\"create_time\":\"2026-12-19 00:25:00\",\"id\":\"1B4E28BA-2FA1-41D2-883F-0016D3CCA427\",\"program_id\":"
        "\"com.samsung.ios.ePaper\",\"content_type\":\"ImageContent\",\"deploy_type\":\"MOBILE\"}";
    CHECK(n == strlen(expected) && strcmp(json, expected) == 0, "content.json is the backend's, byte for byte");
    CHECK(fos_mdc_content_json(json, n, "http://a/b.png", "X", "b.png", 1, "t") > 0, "it fits less room");
    CHECK(fos_mdc_content_json(json, 64, "http://a/b.png", "X", "b.png", 1, "t") == 0 && json[0] == '\0',
          "no room: nothing");
    CHECK(fos_mdc_content_json(json, sizeof(json), "http://a/\"b.png", "X", "b.png", 1, "t") == 0,
          "a quote: nothing");

    static const uint8_t zeros[16] = {0};
    char id[37];
    fos_mdc_file_id(zeros, id);
    CHECK(strcmp(id, "00000000-0000-4000-8000-000000000000") == 0, "a version 4 UUID");
    uint8_t ones[16];
    memset(ones, 0xFF, sizeof(ones));
    fos_mdc_file_id(ones, id);
    CHECK(strcmp(id, "FFFFFFFF-FFFF-4FFF-BFFF-FFFFFFFFFFFF") == 0, "upper case, its variant");

    /* The one-push listener's requests. */
    char path[64], range[48];
    uint32_t body = 99;
    static const char get[] =
        "GET /ab12/content.json?x=1 HTTP/1.1\r\nHost: 10.4.0.9:8123\r\nUser-Agent: Samsung\r\n\r\n";
    CHECK(fos_mdc_http_request(get, strlen(get), path, sizeof(path), range, sizeof(range), &body) ==
                  FOS_MDC_HTTP_GET &&
              strcmp(path, "/ab12/content.json") == 0 && range[0] == '\0' && body == 0,
          "a GET, its query dropped");
    static const char ranged[] = "HEAD /ab12/f.png HTTP/1.1\r\nrange:  bytes=100-  \r\nAccept: */*\r\n\r\n";
    CHECK(fos_mdc_http_request(ranged, strlen(ranged), path, sizeof(path), range, sizeof(range), &body) ==
                  FOS_MDC_HTTP_HEAD &&
              strcmp(path, "/ab12/f.png") == 0 && strcmp(range, "bytes=100-") == 0,
          "a HEAD with a range");
    static const char progress[] =
        "POST /content-transfer-progress HTTP/1.1\r\nContent-Type: application/json\r\nContent-Length: 412\r\n\r\n{";
    CHECK(fos_mdc_http_request(progress, strlen(progress), path, sizeof(path), range, sizeof(range), &body) ==
                  FOS_MDC_HTTP_POST &&
              strcmp(path, "/content-transfer-progress") == 0 && body == 412,
          "the display's progress, a POST with its length");
    static const char bad_length[] = "POST /x HTTP/1.1\r\nContent-Length: 12a\r\n\r\n";
    CHECK(fos_mdc_http_request(bad_length, strlen(bad_length), path, sizeof(path), range, sizeof(range), &body) == 0,
          "a length that is no number");
    static const char put[] = "PUT /ab12/f.png HTTP/1.1\r\n\r\n";
    CHECK(fos_mdc_http_request(put, strlen(put), path, sizeof(path), range, sizeof(range), &body) == 0,
          "a PUT is refused");
    static const char bare[] = "GET  HTTP/1.1\r\n\r\n";
    CHECK(fos_mdc_http_request(bare, strlen(bare), path, sizeof(path), range, sizeof(range), &body) == 0, "no path");
    static const char long_path[] =
        "GET /0123456789012345678901234567890123456789012345678901234567890123456789 HTTP/1.1\r\n\r\n";
    CHECK(fos_mdc_http_request(long_path, strlen(long_path), path, sizeof(path), range, sizeof(range), &body) == 0,
          "a path too long");

    uint32_t first = 0, last = 0;
    CHECK(fos_mdc_byte_range("bytes=0-99", 1000, &first, &last) && first == 0 && last == 99, "a-b");
    CHECK(fos_mdc_byte_range("bytes=900-", 1000, &first, &last) && first == 900 && last == 999, "a-");
    CHECK(fos_mdc_byte_range("bytes=-100", 1000, &first, &last) && first == 900 && last == 999, "-n");
    CHECK(fos_mdc_byte_range("bytes=-5000", 1000, &first, &last) && first == 0 && last == 999, "-n past the start");
    CHECK(fos_mdc_byte_range("bytes=990-5000", 1000, &first, &last) && first == 990 && last == 999, "b past the end");
    CHECK(!fos_mdc_byte_range("bytes=1000-", 1000, &first, &last), "a past the end");
    CHECK(!fos_mdc_byte_range("bytes=-0", 1000, &first, &last), "-0 is nothing");
    CHECK(!fos_mdc_byte_range("bytes=5-1", 1000, &first, &last), "backwards");
    CHECK(!fos_mdc_byte_range("bytes=0-1,5-9", 1000, &first, &last), "several");
    CHECK(!fos_mdc_byte_range("items=0-1", 1000, &first, &last), "not bytes");
    CHECK(!fos_mdc_byte_range("bytes=x-1", 1000, &first, &last), "not a number");
    CHECK(!fos_mdc_byte_range("bytes=0-1", 0, &first, &last), "an empty body");

    printf("%d checks, %d failures\n", checks, failures);
    return failures ? 1 : 0;
}
