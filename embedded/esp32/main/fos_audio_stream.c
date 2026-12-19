#include "fos_audio_stream.h"

#include <stdio.h>
#include <string.h>

/* ---------------------------------------------------------------- text */

static char lower(char c)
{
    return (c >= 'A' && c <= 'Z') ? (char)(c - 'A' + 'a') : c;
}

/* `s` (of `len`, or to its NUL) starts with `prefix`, case ignored. */
static bool starts_with(const char *s, size_t len, const char *prefix)
{
    size_t n = strlen(prefix);
    if (len < n) return false;
    for (size_t i = 0; i < n; i++) {
        if (lower(s[i]) != lower(prefix[i])) return false;
    }
    return true;
}

static bool same(const char *a, size_t a_len, const char *b)
{
    return strlen(b) == a_len && starts_with(a, a_len, b);
}

static bool is_space(char c)
{
    return c == ' ' || c == '\t' || c == '\r' || c == '\n';
}

/* ------------------------------------------------------------ the codecs */

const char *fos_audio_codec_name(fos_audio_codec_t codec)
{
    switch (codec) {
    case FOS_AUDIO_CODEC_MP3: return "mp3";
    case FOS_AUDIO_CODEC_AAC: return "aac";
    case FOS_AUDIO_CODEC_WAV: return "wav";
    case FOS_AUDIO_CODEC_PLAYLIST: return "playlist";
    case FOS_AUDIO_CODEC_HLS: return "hls";
    case FOS_AUDIO_CODEC_OTHER: return "other";
    default: return "unknown";
    }
}

fos_audio_codec_t fos_audio_codec_of_type(const char *content_type)
{
    static const struct {
        const char *type;
        fos_audio_codec_t codec;
    } types[] = {
        /* Before audio/mpeg's own: an M3U is "audio/mpegurl". */
        {"audio/mpegurl", FOS_AUDIO_CODEC_PLAYLIST},
        {"audio/x-mpegurl", FOS_AUDIO_CODEC_PLAYLIST},
        {"application/x-mpegurl", FOS_AUDIO_CODEC_PLAYLIST},
        {"application/vnd.apple.mpegurl", FOS_AUDIO_CODEC_PLAYLIST},
        {"audio/x-scpls", FOS_AUDIO_CODEC_PLAYLIST},
        {"audio/scpls", FOS_AUDIO_CODEC_PLAYLIST},
        {"application/pls+xml", FOS_AUDIO_CODEC_PLAYLIST},
        {"audio/mpeg", FOS_AUDIO_CODEC_MP3},
        {"audio/mp3", FOS_AUDIO_CODEC_MP3},
        {"audio/mpeg3", FOS_AUDIO_CODEC_MP3},
        {"audio/x-mpeg", FOS_AUDIO_CODEC_MP3},
        {"audio/x-mp3", FOS_AUDIO_CODEC_MP3},
        {"audio/mpg", FOS_AUDIO_CODEC_MP3},
        {"audio/aac", FOS_AUDIO_CODEC_AAC},
        {"audio/aacp", FOS_AUDIO_CODEC_AAC},
        {"audio/x-aac", FOS_AUDIO_CODEC_AAC},
        {"audio/aac-adts", FOS_AUDIO_CODEC_AAC},
        {"audio/x-hx-aac-adts", FOS_AUDIO_CODEC_AAC},
        {"audio/wav", FOS_AUDIO_CODEC_WAV},
        {"audio/x-wav", FOS_AUDIO_CODEC_WAV},
        {"audio/wave", FOS_AUDIO_CODEC_WAV},
        {"audio/vnd.wave", FOS_AUDIO_CODEC_WAV},
        {"audio/ogg", FOS_AUDIO_CODEC_OTHER},
        {"application/ogg", FOS_AUDIO_CODEC_OTHER},
        {"audio/opus", FOS_AUDIO_CODEC_OTHER},
        {"audio/flac", FOS_AUDIO_CODEC_OTHER},
        {"audio/x-flac", FOS_AUDIO_CODEC_OTHER},
        {"audio/mp4", FOS_AUDIO_CODEC_OTHER},
        {"audio/x-m4a", FOS_AUDIO_CODEC_OTHER},
        {"audio/m4a", FOS_AUDIO_CODEC_OTHER},
        {"audio/webm", FOS_AUDIO_CODEC_OTHER},
        {"video/", FOS_AUDIO_CODEC_OTHER},
        {"text/html", FOS_AUDIO_CODEC_OTHER},
        {"image/", FOS_AUDIO_CODEC_OTHER},
    };
    if (content_type == NULL) return FOS_AUDIO_CODEC_UNKNOWN;
    while (is_space(*content_type)) content_type++;
    size_t len = 0;
    while (content_type[len] && content_type[len] != ';' && !is_space(content_type[len])) len++;
    for (size_t i = 0; i < sizeof(types) / sizeof(types[0]); i++) {
        size_t n = strlen(types[i].type);
        /* A whole type, or a family ("video/") by its prefix. */
        if (types[i].type[n - 1] == '/' ? starts_with(content_type, len, types[i].type)
                                         : same(content_type, len, types[i].type)) {
            return types[i].codec;
        }
    }
    return FOS_AUDIO_CODEC_UNKNOWN;
}

fos_audio_codec_t fos_audio_codec_of_path(const char *path)
{
    static const struct {
        const char *ext;
        fos_audio_codec_t codec;
    } exts[] = {
        {"mp3", FOS_AUDIO_CODEC_MP3},  {"mp2", FOS_AUDIO_CODEC_OTHER},    {"mpga", FOS_AUDIO_CODEC_MP3},
        {"aac", FOS_AUDIO_CODEC_AAC},  {"adts", FOS_AUDIO_CODEC_AAC},     {"wav", FOS_AUDIO_CODEC_WAV},
        {"wave", FOS_AUDIO_CODEC_WAV}, {"pls", FOS_AUDIO_CODEC_PLAYLIST}, {"m3u", FOS_AUDIO_CODEC_PLAYLIST},
        {"m3u8", FOS_AUDIO_CODEC_PLAYLIST}, {"ogg", FOS_AUDIO_CODEC_OTHER}, {"oga", FOS_AUDIO_CODEC_OTHER},
        {"opus", FOS_AUDIO_CODEC_OTHER}, {"flac", FOS_AUDIO_CODEC_OTHER}, {"m4a", FOS_AUDIO_CODEC_OTHER},
        {"m4b", FOS_AUDIO_CODEC_OTHER},  {"mp4", FOS_AUDIO_CODEC_OTHER},  {"webm", FOS_AUDIO_CODEC_OTHER},
    };
    if (path == NULL) return FOS_AUDIO_CODEC_UNKNOWN;
    size_t end = 0;
    while (path[end] && path[end] != '?' && path[end] != '#') end++;
    size_t dot = end;
    while (dot > 0 && path[dot - 1] != '.' && path[dot - 1] != '/') dot--;
    if (dot == 0 || path[dot - 1] != '.') return FOS_AUDIO_CODEC_UNKNOWN;
    for (size_t i = 0; i < sizeof(exts) / sizeof(exts[0]); i++) {
        if (same(path + dot, end - dot, exts[i].ext)) return exts[i].codec;
    }
    return FOS_AUDIO_CODEC_UNKNOWN;
}

fos_audio_codec_t fos_audio_codec_sniff(const uint8_t *data, size_t len)
{
    if (data == NULL || len < 4) return FOS_AUDIO_CODEC_UNKNOWN;
    if (memcmp(data, "ID3", 3) == 0) return FOS_AUDIO_CODEC_MP3;
    if (memcmp(data, "OggS", 4) == 0 || memcmp(data, "fLaC", 4) == 0) return FOS_AUDIO_CODEC_OTHER;
    if (len >= 8 && memcmp(data + 4, "ftyp", 4) == 0) return FOS_AUDIO_CODEC_OTHER;
    if (memcmp(data, "RIFF", 4) == 0) {
        if (len < 12) return FOS_AUDIO_CODEC_UNKNOWN;
        return memcmp(data + 8, "WAVE", 4) == 0 ? FOS_AUDIO_CODEC_WAV : FOS_AUDIO_CODEC_OTHER;
    }
    if (data[0] == 0xFF && (data[1] & 0xF6) == 0xF0) {
        /* ADTS: twelve ones, the MPEG id, layer 00, a sampling index it has. */
        return ((data[2] >> 2) & 0x0F) < 13 ? FOS_AUDIO_CODEC_AAC : FOS_AUDIO_CODEC_UNKNOWN;
    }
    if (data[0] == 0xFF && (data[1] & 0xE0) == 0xE0) {
        /* MPEG audio: eleven ones, a version and a layer it has, a bitrate
         * and a sampling rate that are not the reserved ones. */
        int version = (data[1] >> 3) & 3, layer = (data[1] >> 1) & 3;
        int bitrate = data[2] >> 4, rate = (data[2] >> 2) & 3;
        if (version != 1 && layer != 0 && bitrate != 15 && rate != 3) return FOS_AUDIO_CODEC_MP3;
        return FOS_AUDIO_CODEC_UNKNOWN;
    }
    /* A playlist: past a byte order mark and white space, its first word. */
    const char *text = (const char *)data;
    size_t at = 0;
    if (len >= 3 && data[0] == 0xEF && data[1] == 0xBB && data[2] == 0xBF) at = 3;
    while (at < len && is_space(text[at])) at++;
    if (starts_with(text + at, len - at, "[playlist]") || starts_with(text + at, len - at, "#EXTM3U") ||
        starts_with(text + at, len - at, "http://") || starts_with(text + at, len - at, "https://")) {
        return FOS_AUDIO_CODEC_PLAYLIST;
    }
    if (at < len && text[at] == '<') return FOS_AUDIO_CODEC_OTHER; /* a page, not a sound */
    return FOS_AUDIO_CODEC_UNKNOWN;
}

/* ----------------------------------------------------------------- URLs */

bool fos_audio_url_parse(const char *url, fos_audio_url_t *out)
{
    memset(out, 0, sizeof(*out));
    if (url == NULL) return false;
    size_t len = strlen(url);
    const char *at;
    if (starts_with(url, len, "http://")) {
        at = url + 7;
    } else if (starts_with(url, len, "https://")) {
        at = url + 8;
        out->tls = true;
    } else {
        return false;
    }
    size_t auth = 0;
    while (at[auth] && at[auth] != '/' && at[auth] != '?' && at[auth] != '#') auth++;
    /* No user and password in a sound's URL: nothing here would send them. */
    if (memchr(at, '@', auth) != NULL || auth == 0) return false;
    size_t host_len = auth;
    out->port = out->tls ? 443 : 80;
    const char *colon = NULL;
    if (at[0] == '[') {
        const char *close = memchr(at, ']', auth);
        if (close == NULL) return false;
        host_len = (size_t)(close - at) + 1;
        if (host_len < auth) {
            if (at[host_len] != ':') return false;
            colon = at + host_len;
        }
    } else {
        colon = memchr(at, ':', auth);
        if (colon) host_len = (size_t)(colon - at);
    }
    if (colon) {
        long port = 0;
        const char *p = colon + 1;
        if (p == at + auth) return false;
        for (; p < at + auth; p++) {
            if (*p < '0' || *p > '9') return false;
            port = port * 10 + (*p - '0');
            if (port > 65535) return false;
        }
        if (port == 0) return false;
        out->port = (int)port;
    }
    if (host_len == 0 || host_len >= sizeof(out->host)) return false;
    memcpy(out->host, at, host_len);
    const char *path = at + auth;
    size_t path_len = 0;
    while (path[path_len] && path[path_len] != '#') path_len++;
    if (path_len == 0 || path[0] != '/') {
        /* "http://host?x" asks for "/?x". */
        if (path_len + 2 > sizeof(out->path)) return false;
        out->path[0] = '/';
        memcpy(out->path + 1, path, path_len);
        return true;
    }
    if (path_len + 1 > sizeof(out->path)) return false;
    memcpy(out->path, path, path_len);
    return true;
}

/* scheme://host[:port], the port only when it is not the scheme's own. */
static int origin_of(const fos_audio_url_t *url, char *out, size_t cap)
{
    bool default_port = url->port == (url->tls ? 443 : 80);
    int n = default_port ? snprintf(out, cap, "%s://%s", url->tls ? "https" : "http", url->host)
                         : snprintf(out, cap, "%s://%s:%d", url->tls ? "https" : "http", url->host, url->port);
    return n < 0 || (size_t)n >= cap ? -1 : n;
}

/* `ref` starts with a scheme (RFC 3986: a letter, then letters, digits, '+',
 * '-' or '.', then ':'). */
static bool has_scheme(const char *ref, size_t len)
{
    if (len == 0 || !((ref[0] >= 'a' && ref[0] <= 'z') || (ref[0] >= 'A' && ref[0] <= 'Z'))) return false;
    for (size_t i = 1; i < len; i++) {
        char c = ref[i];
        if (c == ':') return true;
        if (!((c >= 'a' && c <= 'z') || (c >= 'A' && c <= 'Z') || (c >= '0' && c <= '9') || c == '+' || c == '-' ||
              c == '.')) {
            return false;
        }
    }
    return false;
}

bool fos_audio_url_join(const char *base, const char *ref, char *out, size_t cap)
{
    fos_audio_url_t url;
    if (ref == NULL || cap == 0) return false;
    while (is_space(*ref)) ref++;
    size_t ref_len = strlen(ref);
    while (ref_len > 0 && is_space(ref[ref_len - 1])) ref_len--;
    if (ref_len == 0) return false;
    char joined[FOS_AUDIO_URL_MAX];
    int n;
    if (starts_with(ref, ref_len, "http://") || starts_with(ref, ref_len, "https://")) {
        n = snprintf(joined, sizeof(joined), "%.*s", (int)ref_len, ref);
    } else if (has_scheme(ref, ref_len)) {
        return false; /* another scheme (ftp:, file:, data:) */
    } else {
        if (!fos_audio_url_parse(base, &url)) return false;
        if (ref_len >= 2 && ref[0] == '/' && ref[1] == '/') {
            n = snprintf(joined, sizeof(joined), "%s:%.*s", url.tls ? "https" : "http", (int)ref_len, ref);
        } else {
            int origin = origin_of(&url, joined, sizeof(joined));
            if (origin < 0) return false;
            if (ref[0] == '/') {
                n = snprintf(joined + origin, sizeof(joined) - (size_t)origin, "%.*s", (int)ref_len, ref);
            } else {
                /* The base's folder: its path to the last '/' before any query. */
                size_t dir = 0;
                while (url.path[dir] && url.path[dir] != '?') dir++;
                while (dir > 0 && url.path[dir - 1] != '/') dir--;
                n = snprintf(joined + origin, sizeof(joined) - (size_t)origin, "%.*s%.*s", (int)dir, url.path,
                             (int)ref_len, ref);
            }
            if (n >= 0) n += origin;
        }
    }
    if (n < 0 || (size_t)n >= sizeof(joined) || (size_t)n >= cap) return false;
    if (!fos_audio_url_parse(joined, &url)) return false;
    memcpy(out, joined, (size_t)n + 1);
    return true;
}

int fos_audio_http_request(const fos_audio_url_t *url, long long range_from, char *out, size_t cap)
{
    char host[FOS_AUDIO_HOST_MAX + 8];
    bool default_port = url->port == (url->tls ? 443 : 80);
    if (default_port) {
        snprintf(host, sizeof(host), "%s", url->host);
    } else {
        snprintf(host, sizeof(host), "%s:%d", url->host, url->port);
    }
    char range[48] = "";
    if (range_from > 0) snprintf(range, sizeof(range), "Range: bytes=%lld-\r\n", range_from);
    int n = snprintf(out, cap,
                     "GET %s HTTP/1.0\r\n"
                     "Host: %s\r\n"
                     "User-Agent: FrameOS\r\n"
                     "Accept: */*\r\n"
                     "Icy-MetaData: 1\r\n"
                     "%s"
                     "Connection: close\r\n"
                     "\r\n",
                     url->path, host, range);
    return n < 0 || (size_t)n >= cap ? -1 : n;
}

/* ------------------------------------------------- the answer's head */

void fos_audio_http_head_init(fos_audio_http_head_t *head)
{
    memset(head, 0, sizeof(*head));
    head->content_length = -1;
}

static void copy_value(char *dst, size_t cap, const char *src, size_t len)
{
    if (len >= cap) len = cap - 1;
    memcpy(dst, src, len);
    dst[len] = '\0';
}

static long long number_of(const char *s, size_t len)
{
    long long n = 0;
    size_t i = 0;
    if (len == 0 || s[0] < '0' || s[0] > '9') return -1;
    for (; i < len && s[i] >= '0' && s[i] <= '9'; i++) {
        if (n > 1000000000000LL) return -1;
        n = n * 10 + (s[i] - '0');
    }
    return n;
}

static void head_line(fos_audio_http_head_t *head, const char *line, size_t len, bool whole)
{
    if (head->lines++ == 0) {
        /* "HTTP/1.1 200 OK", or SHOUTcast's "ICY 200 OK". */
        size_t code_at;
        if (starts_with(line, len, "HTTP/") && len > 5) {
            code_at = 5;
            while (code_at < len && line[code_at] != ' ') code_at++;
        } else if (starts_with(line, len, "ICY ")) {
            code_at = 3;
            head->icy = true;
        } else {
            head->bad = true;
            return;
        }
        while (code_at < len && line[code_at] == ' ') code_at++;
        long long code = len - code_at >= 3 ? number_of(line + code_at, 3) : -1;
        if (code < 100 || code > 599) {
            head->bad = true;
            return;
        }
        head->status = (int)code;
        return;
    }
    if (len == 0) {
        head->done = true;
        return;
    }
    if (head->lines > FOS_AUDIO_HEAD_LINES_MAX) {
        head->bad = true;
        return;
    }
    if (!whole) return; /* a line longer than the buffer: none of ours */
    const char *colon = memchr(line, ':', len);
    if (colon == NULL) return;
    size_t name_len = (size_t)(colon - line);
    const char *value = colon + 1;
    size_t value_len = len - name_len - 1;
    while (value_len > 0 && is_space(*value)) value++, value_len--;
    while (value_len > 0 && is_space(value[value_len - 1])) value_len--;
    if (same(line, name_len, "content-type")) {
        copy_value(head->content_type, sizeof(head->content_type), value, value_len);
    } else if (same(line, name_len, "content-length")) {
        head->content_length = number_of(value, value_len);
    } else if (same(line, name_len, "icy-metaint")) {
        long long metaint = number_of(value, value_len);
        /* A station's interval is 8 KB or 16 KB; past 1 MB it is no interval. */
        head->metaint = metaint > 0 && metaint <= 1048576 ? (uint32_t)metaint : 0;
    } else if (same(line, name_len, "icy-br")) {
        long long br = number_of(value, value_len);
        head->bitrate_kbps = br > 0 && br < 10000 ? (int)br : 0;
    } else if (same(line, name_len, "icy-name")) {
        fos_audio_text_utf8((const uint8_t *)value, value_len, head->name, sizeof(head->name));
    } else if (same(line, name_len, "location")) {
        copy_value(head->location, sizeof(head->location), value, value_len);
    } else if (same(line, name_len, "transfer-encoding")) {
        head->chunked = starts_with(value, value_len, "chunked");
    }
}

size_t fos_audio_http_head_feed(fos_audio_http_head_t *head, const uint8_t *data, size_t len)
{
    size_t used = 0;
    while (used < len && !head->done && !head->bad) {
        char c = (char)data[used++];
        if (c == '\n') {
            size_t n = head->line_len;
            bool whole = n < sizeof(head->line);
            if (!whole) n = sizeof(head->line) - 1;
            if (n > 0 && head->line[n - 1] == '\r') n--;
            head_line(head, head->line, n, whole);
            head->line_len = 0;
            continue;
        }
        if (head->line_len < sizeof(head->line)) head->line[head->line_len] = c;
        if (head->line_len <= sizeof(head->line)) head->line_len++;
    }
    return used;
}

/* ------------------------------------------------------- ICY metadata */

void fos_audio_icy_init(fos_audio_icy_t *icy, uint32_t metaint)
{
    memset(icy, 0, sizeof(*icy));
    icy->metaint = metaint;
    icy->until = metaint;
}

size_t fos_audio_icy_feed(fos_audio_icy_t *icy, uint8_t *data, size_t len)
{
    if (icy->metaint == 0) return len;
    size_t out = 0, at = 0;
    while (at < len) {
        if (!icy->in_meta) {
            if (icy->until > 0) {
                size_t n = len - at < icy->until ? len - at : icy->until;
                if (out != at) memmove(data + out, data + at, n);
                out += n;
                at += n;
                icy->until -= (uint32_t)n;
                continue;
            }
            /* The length byte: that many 16-byte pieces of metadata, 0 none. */
            icy->meta_left = (uint32_t)data[at++] * 16;
            icy->meta_len = 0;
            icy->in_meta = icy->meta_left > 0;
            if (!icy->in_meta) icy->until = icy->metaint;
            continue;
        }
        size_t n = len - at < icy->meta_left ? len - at : icy->meta_left;
        memcpy(icy->block + icy->meta_len, data + at, n);
        icy->meta_len += (uint32_t)n;
        icy->meta_left -= (uint32_t)n;
        at += n;
        if (icy->meta_left == 0) {
            icy->block[icy->meta_len] = '\0';
            char title[FOS_AUDIO_TITLE_MAX];
            if (fos_audio_icy_title(icy->block, icy->meta_len, title, sizeof(title)) &&
                strcmp(title, icy->title) != 0) {
                memcpy(icy->title, title, sizeof(title));
                icy->titles++;
            }
            icy->in_meta = false;
            icy->until = icy->metaint;
        }
    }
    return out;
}

bool fos_audio_icy_title(const char *block, size_t len, char *out, size_t cap)
{
    static const char key[] = "StreamTitle='";
    const size_t key_len = sizeof(key) - 1;
    if (cap == 0) return false;
    out[0] = '\0';
    size_t end = 0;
    while (end < len && block[end] != '\0') end++; /* the block is padded with NULs */
    for (size_t at = 0; at + key_len <= end; at++) {
        if (memcmp(block + at, key, key_len) != 0) continue;
        size_t from = at + key_len, to = from;
        /* The value ends at "';" (a title may hold a quote: "Guns N' Roses"),
         * or at the block's end, a lone closing quote dropped. */
        while (to < end && !(block[to] == '\'' && (to + 1 == end || block[to + 1] == ';'))) to++;
        fos_audio_text_utf8((const uint8_t *)block + from, to - from, out, cap);
        return true;
    }
    return false;
}

/* The length of the UTF-8 sequence at `p` (at most `len` bytes), 0 when it
 * is no well-formed one (bad continuation, overlong, past U+10FFFF). */
static size_t utf8_sequence(const uint8_t *p, size_t len)
{
    uint8_t c = p[0];
    size_t n;
    uint32_t min, cp;
    if (c >= 0xC2 && c <= 0xDF) n = 2, min = 0x80, cp = c & 0x1F;
    else if (c >= 0xE0 && c <= 0xEF) n = 3, min = 0x800, cp = c & 0x0F;
    else if (c >= 0xF0 && c <= 0xF4) n = 4, min = 0x10000, cp = c & 0x07;
    else return 0;
    if (len < n) return 0;
    for (size_t i = 1; i < n; i++) {
        if ((p[i] & 0xC0) != 0x80) return 0;
        cp = (cp << 6) | (p[i] & 0x3F);
    }
    if (cp < min || cp > 0x10FFFF || (cp >= 0xD800 && cp <= 0xDFFF)) return 0;
    return n;
}

size_t fos_audio_text_utf8(const uint8_t *in, size_t len, char *out, size_t cap)
{
    size_t used = 0;
    if (cap == 0) return 0;
    for (size_t at = 0; at < len;) {
        uint8_t c = in[at];
        uint8_t piece[4];
        size_t n;
        if (c < 0x80) {
            at++;
            if (c == '\t' || c == '\n' || c == '\r') c = ' ';
            if (c < 0x20 || c == 0x7F) continue;
            if (c == ' ' && used == 0) continue; /* white space at the start */
            piece[0] = c;
            n = 1;
        } else if ((n = utf8_sequence(in + at, len - at)) > 0) {
            memcpy(piece, in + at, n);
            at += n;
        } else {
            /* Latin-1, which an old station or tag writes. */
            at++;
            if (c < 0xA0) continue; /* C1 controls */
            piece[0] = (uint8_t)(0xC0 | (c >> 6));
            piece[1] = (uint8_t)(0x80 | (c & 0x3F));
            n = 2;
        }
        if (used + n >= cap) break; /* never half a character */
        memcpy(out + used, piece, n);
        used += n;
    }
    while (used > 0 && out[used - 1] == ' ') used--;
    out[used] = '\0';
    return used;
}

/* ------------------------------------------------------------ playlists */

fos_playlist_t fos_audio_playlist_first(const char *text, size_t len, const char *base, char *out, size_t cap)
{
    if (text == NULL || cap == 0) return FOS_PLAYLIST_NONE;
    out[0] = '\0';
    size_t at = 0;
    if (len >= 3 && (uint8_t)text[0] == 0xEF && (uint8_t)text[1] == 0xBB && (uint8_t)text[2] == 0xBF) at = 3;
    /* An HLS playlist anywhere wins: its entries are segments, not a stream. */
    for (size_t line = at; line < len;) {
        size_t end = line;
        while (end < len && text[end] != '\n') end++;
        if (starts_with(text + line, end - line, "#EXT-X-")) return FOS_PLAYLIST_HLS;
        line = end + 1;
    }
    /* A .pls names its streams File1=, File2=...: the first that joins. Any
     * other line that is no comment is an .m3u's entry. */
    bool pls = false;
    for (size_t line = at; line < len;) {
        size_t end = line;
        while (end < len && text[end] != '\n') end++;
        if (starts_with(text + line, end - line, "[playlist]")) pls = true;
        line = end + 1;
    }
    for (size_t line = at; line < len;) {
        size_t end = line;
        while (end < len && text[end] != '\n') end++;
        const char *s = text + line;
        size_t n = end - line;
        line = end + 1;
        while (n > 0 && is_space(*s)) s++, n--;
        while (n > 0 && is_space(s[n - 1])) n--;
        if (n == 0 || s[0] == '#' || s[0] == '[' || s[0] == ';') continue;
        const char *entry = s;
        size_t entry_len = n;
        if (starts_with(s, n, "file")) {
            size_t i = 4;
            while (i < n && s[i] >= '0' && s[i] <= '9') i++;
            if (i == 4 || i >= n || s[i] != '=') continue;
            entry = s + i + 1;
            entry_len = n - i - 1;
        } else if (pls) {
            continue; /* Title1=, Length1=, NumberOfEntries=, Version= */
        }
        char ref[FOS_AUDIO_URL_MAX];
        if (entry_len == 0 || entry_len >= sizeof(ref)) continue;
        memcpy(ref, entry, entry_len);
        ref[entry_len] = '\0';
        if (fos_audio_url_join(base, ref, out, cap)) return FOS_PLAYLIST_URL;
    }
    out[0] = '\0';
    return FOS_PLAYLIST_NONE;
}
