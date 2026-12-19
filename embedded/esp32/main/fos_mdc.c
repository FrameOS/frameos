/* Samsung MDC with no network (fos_mdc.h). */

#include "fos_mdc.h"

#include <stdio.h>
#include <string.h>

#define HEADER 0xAA
#define RESPONSE 0xFF

static uint8_t checksum(const uint8_t *bytes, size_t len)
{
    unsigned sum = 0;
    for (size_t i = 0; i < len; i++) sum += bytes[i];
    return (uint8_t)(sum & 0xFFu);
}

size_t fos_mdc_command(uint8_t command, const uint8_t *data, uint8_t len, uint8_t *out, size_t out_len)
{
    size_t total = 5u + len;
    if (!out || out_len < total || (len && !data)) return 0;
    out[0] = HEADER;
    out[1] = command;
    out[2] = 0; /* the display's id: 0 on a display of its own */
    out[3] = len;
    if (len) memcpy(out + 4, data, len);
    out[4 + len] = checksum(out + 1, 3u + len);
    return total;
}

size_t fos_mdc_content_download(const char *url, uint8_t *out, size_t out_len)
{
    size_t n = url ? strlen(url) : 0;
    if (n == 0 || n > FOS_MDC_URL_MAX) return 0;
    uint8_t data[3 + FOS_MDC_URL_MAX];
    data[0] = 0x53;
    data[1] = 0x80;
    data[2] = (uint8_t)n;
    for (size_t i = 0; i < n; i++) {
        unsigned char c = (unsigned char)url[i];
        if (c <= 32 || c >= 127) return 0;
        data[3 + i] = c;
    }
    return fos_mdc_command(FOS_MDC_CONTENT_DOWNLOAD, data, (uint8_t)(3 + n), out, out_len);
}

int fos_mdc_reply_rest(const uint8_t header[4])
{
    if (!header || header[0] != HEADER || header[1] != RESPONSE) return -1;
    return header[3] + 1;
}

bool fos_mdc_parse_reply(const uint8_t header[4], const uint8_t *rest, size_t rest_len, fos_mdc_reply_t *out)
{
    if (!out || fos_mdc_reply_rest(header) < 0 || !rest) return false;
    uint8_t len = header[3];
    if (len < 2 || rest_len != (size_t)len + 1u) return false;
    unsigned sum = (unsigned)header[1] + header[2] + header[3];
    for (uint8_t i = 0; i < len; i++) sum += rest[i];
    if ((uint8_t)(sum & 0xFFu) != rest[len]) return false;
    if (rest[0] != 'A' && rest[0] != 'N') return false;
    out->ack = rest[0] == 'A';
    out->command = rest[1];
    out->payload = rest + 2;
    out->payload_len = (uint8_t)(len - 2);
    return true;
}

bool fos_mdc_battery(const fos_mdc_reply_t *reply, int *percent, bool *plugged_in)
{
    if (!reply || !reply->ack || reply->command != FOS_MDC_BATTERY || reply->payload_len < 7) return false;
    const uint8_t *p = reply->payload;
    if (p[0] != FOS_MDC_BATTERY_QUERY || p[4] > 100) return false;
    if (percent) *percent = p[4];
    if (plugged_in) *plugged_in = p[6] == 2;
    return true;
}

void fos_mdc_text(const fos_mdc_reply_t *reply, char *out, size_t out_len)
{
    if (!out || out_len == 0) return;
    size_t n = 0;
    if (reply && reply->ack) {
        for (uint8_t i = 0; i < reply->payload_len && n + 1 < out_len; i++) {
            uint8_t c = reply->payload[i];
            if (c >= 32 && c < 127 && c != '"' && c != '\\') out[n++] = (char)c;
        }
    }
    /* No space at either end: what the display pads with is not its name. */
    while (n > 0 && out[n - 1] == ' ') n--;
    out[n] = '\0';
}

int fos_mdc_network_standby(const fos_mdc_reply_t *reply)
{
    if (!reply || !reply->ack || reply->command != FOS_MDC_NETWORK_STANDBY || reply->payload_len < 1) return -1;
    return reply->payload[0] == 0 ? 0 : reply->payload[0] == 1 ? 1 : -1;
}

int fos_mdc_content_source(const fos_mdc_reply_t *reply)
{
    if (!reply || !reply->ack || reply->command != FOS_MDC_CONTENT_DOWNLOAD || reply->payload_len < 2 ||
        reply->payload[0] != FOS_MDC_CONTENT_SOURCE) {
        return -1;
    }
    return reply->payload[1];
}

fos_mdc_auth_t fos_mdc_auth_answer(const char *answer, size_t len)
{
    static const char fail[] = "MDCAUTH<<FAIL";
    if (!answer || len < FOS_MDC_BANNER_LEN) return FOS_MDC_AUTH_UNKNOWN;
    if (memcmp(answer, FOS_MDC_AUTH_PASS, FOS_MDC_BANNER_LEN) == 0) return FOS_MDC_AUTH_OK;
    if (memcmp(answer, fail, sizeof(fail) - 1) != 0) return FOS_MDC_AUTH_UNKNOWN;
    /* `MDCAUTH<<FAIL:0x01>>`: the code after the colon. */
    const char *code = answer + sizeof(fail) - 1;
    size_t left = len - (sizeof(fail) - 1);
    if (left >= 5 && memcmp(code, ":0x01", 5) == 0) return FOS_MDC_AUTH_BAD_PIN;
    if (left >= 5 && memcmp(code, ":0x02", 5) == 0) return FOS_MDC_AUTH_BLOCKED;
    return FOS_MDC_AUTH_REFUSED;
}

bool fos_mdc_pin_ok(const char *pin)
{
    size_t n = pin ? strlen(pin) : 0;
    if (n == 0 || n > 16) return false;
    for (size_t i = 0; i < n; i++) {
        if (pin[i] < '0' || pin[i] > '9') return false;
    }
    return true;
}

bool fos_mdc_host_ok(const char *host)
{
    size_t n = host ? strlen(host) : 0;
    if (n == 0 || n > 63) return false;
    for (size_t i = 0; i < n; i++) {
        char c = host[i];
        bool ok = (c >= 'a' && c <= 'z') || (c >= 'A' && c <= 'Z') || (c >= '0' && c <= '9') || c == '.' || c == '-';
        if (!ok) return false;
    }
    return host[0] != '.' && host[0] != '-';
}

static bool json_safe(const char *s)
{
    for (; s && *s; s++) {
        unsigned char c = (unsigned char)*s;
        if (c < 32 || c == '"' || c == '\\') return false;
    }
    return s != NULL;
}

/* `s` with every `/` written `\/`, as the app writes them. */
static size_t put_escaped(char *out, size_t at, size_t out_len, const char *s)
{
    for (; *s && at < out_len; s++) {
        if (*s == '/') {
            if (at + 2 > out_len) return out_len;
            out[at++] = '\\';
        }
        out[at++] = *s;
    }
    return at;
}

size_t fos_mdc_content_json(char *out, size_t out_len, const char *image_url, const char *file_id,
                            const char *file_name, uint32_t file_size, const char *created)
{
    if (!out || out_len == 0 || !json_safe(image_url) || !json_safe(file_id) || !json_safe(file_name) ||
        !json_safe(created)) {
        return 0;
    }
    char size[12];
    snprintf(size, sizeof(size), "%lu", (unsigned long)file_size);
    /* Pieces in order, the variable ones between; every piece escaped. */
    const char *pieces[] = {
        "{\"schedule\":[{\"start_date\":\"1970-01-01\",\"stop_date\":\"2999-12-31\",\"start_time\":\"00:00:00\",",
        "\"contents\":[{\"image_url\":\"", image_url,
        "\",\"file_id\":\"", file_id,
        "\",\"file_path\":\"/home/owner/content/Downloads/vxtplayer/epaper/mobile/contents/", file_id, "/", file_name,
        "\",\"duration\":91326,\"file_size\":\"", size,
        "\",\"file_name\":\"", file_name,
        "\"}]}],\"name\":\"FrameOS\",\"version\":1,\"create_time\":\"", created,
        "\",\"id\":\"", file_id,
        "\",\"program_id\":\"com.samsung.ios.ePaper\",\"content_type\":\"ImageContent\",\"deploy_type\":\"MOBILE\"}",
    };
    size_t at = 0;
    for (size_t i = 0; i < sizeof(pieces) / sizeof(pieces[0]); i++) {
        at = put_escaped(out, at, out_len, pieces[i]);
        if (at >= out_len) {
            out[0] = '\0';
            return 0;
        }
    }
    out[at] = '\0';
    return at;
}

void fos_mdc_file_id(const uint8_t random[16], char out[37])
{
    static const char hex[] = "0123456789ABCDEF";
    uint8_t b[16];
    memcpy(b, random, sizeof(b));
    b[6] = (uint8_t)((b[6] & 0x0Fu) | 0x40u); /* version 4 */
    b[8] = (uint8_t)((b[8] & 0x3Fu) | 0x80u); /* the variant */
    size_t at = 0;
    for (int i = 0; i < 16; i++) {
        if (i == 4 || i == 6 || i == 8 || i == 10) out[at++] = '-';
        out[at++] = hex[b[i] >> 4];
        out[at++] = hex[b[i] & 0x0Fu];
    }
    out[at] = '\0';
}

static bool starts_with_nocase(const char *s, size_t len, const char *prefix)
{
    size_t n = strlen(prefix);
    if (len < n) return false;
    for (size_t i = 0; i < n; i++) {
        char a = s[i], b = prefix[i];
        if (a >= 'A' && a <= 'Z') a = (char)(a - 'A' + 'a');
        if (a != b) return false;
    }
    return true;
}

/* A decimal number of `s[0..len)`, all of it digits; false when it is not
 * one or does not fit. */
static bool read_number(const char *s, size_t len, uint64_t *out);

/* A header's value, its spaces trimmed, into `out`; false when it does not fit. */
static bool header_value(const char *line, size_t line_len, size_t name_len, char *out, size_t out_len)
{
    size_t v = name_len, end = line_len, k = 0;
    while (v < end && (line[v] == ' ' || line[v] == '\t')) v++;
    while (end > v && (line[end - 1] == ' ' || line[end - 1] == '\t')) end--;
    if (end - v >= out_len) return false;
    while (v < end) out[k++] = line[v++];
    out[k] = '\0';
    return true;
}

int fos_mdc_http_request(const char *head, size_t len, char *path, size_t path_len, char *range, size_t range_len,
                         uint32_t *content_length)
{
    if (!head || !path || path_len == 0 || !range || range_len == 0) return 0;
    path[0] = '\0';
    range[0] = '\0';
    if (content_length) *content_length = 0;
    int method;
    size_t at;
    if (len >= 4 && memcmp(head, "GET ", 4) == 0) {
        method = FOS_MDC_HTTP_GET;
        at = 4;
    } else if (len >= 5 && memcmp(head, "HEAD ", 5) == 0) {
        method = FOS_MDC_HTTP_HEAD;
        at = 5;
    } else if (len >= 5 && memcmp(head, "POST ", 5) == 0) {
        method = FOS_MDC_HTTP_POST;
        at = 5;
    } else {
        return 0;
    }
    size_t n = 0;
    while (at < len && head[at] != ' ' && head[at] != '?' && head[at] != '\r' && head[at] != '\n') {
        if (n + 1 >= path_len) return 0;
        path[n++] = head[at++];
    }
    path[n] = '\0';
    if (n == 0 || path[0] != '/') return 0;
    /* The headers: Range and Content-Length alone matter. */
    while (at < len && head[at] != '\n') at++;
    while (at < len) {
        at++; /* past the line's \n */
        size_t line = at;
        while (at < len && head[at] != '\n') at++;
        size_t line_len = at - line;
        if (line_len > 0 && head[line + line_len - 1] == '\r') line_len--;
        if (line_len == 0) break;
        if (starts_with_nocase(head + line, line_len, "range:")) {
            /* Too long to be one range: none. */
            if (!header_value(head + line, line_len, 6, range, range_len)) range[0] = '\0';
        } else if (starts_with_nocase(head + line, line_len, "content-length:")) {
            char digits[16];
            uint64_t value = 0;
            if (!header_value(head + line, line_len, 15, digits, sizeof(digits)) ||
                !read_number(digits, strlen(digits), &value) || value > 0xFFFFFFFFu) {
                return 0;
            }
            if (content_length) *content_length = (uint32_t)value;
        }
    }
    return method;
}

/* A decimal number of `s[0..len)`, all of it digits; false when it is not
 * one or does not fit. */
static bool read_number(const char *s, size_t len, uint64_t *out)
{
    if (len == 0 || len > 12) return false;
    uint64_t v = 0;
    for (size_t i = 0; i < len; i++) {
        if (s[i] < '0' || s[i] > '9') return false;
        v = v * 10u + (uint64_t)(s[i] - '0');
    }
    *out = v;
    return true;
}

bool fos_mdc_byte_range(const char *value, uint32_t total, uint32_t *first, uint32_t *last)
{
    if (!value || total == 0 || !first || !last) return false;
    size_t len = strlen(value);
    if (!starts_with_nocase(value, len, "bytes=") || memchr(value, ',', len)) return false;
    const char *spec = value + 6;
    size_t spec_len = len - 6;
    while (spec_len && *spec == ' ') {
        spec++;
        spec_len--;
    }
    while (spec_len && spec[spec_len - 1] == ' ') spec_len--;
    const char *dash = memchr(spec, '-', spec_len);
    if (!dash) return false;
    size_t a_len = (size_t)(dash - spec), b_len = spec_len - a_len - 1;
    uint64_t a = 0, b = 0, f, l;
    if (a_len == 0) {
        if (!read_number(dash + 1, b_len, &b)) return false;
        f = b >= total ? 0 : total - b;
        l = total - 1u;
    } else {
        if (!read_number(spec, a_len, &a)) return false;
        f = a;
        if (b_len == 0) {
            l = total - 1u;
        } else {
            if (!read_number(dash + 1, b_len, &b)) return false;
            l = b < total - 1u ? b : total - 1u;
        }
    }
    if (f > l || f >= total) return false;
    *first = (uint32_t)f;
    *last = (uint32_t)l;
    return true;
}
