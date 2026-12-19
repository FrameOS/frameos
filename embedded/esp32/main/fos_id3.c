#include "fos_id3.h"

#include <string.h>

#include "fos_audio_stream.h"

/* An unsynchronised 2.3 tag is read from a copy this long at most: its text
 * frames come first, a cover after them. On the reader task's stack. */
#define UNSYNC_COPY_MAX 1024

static uint32_t synchsafe(const uint8_t *p)
{
    return ((uint32_t)(p[0] & 0x7F) << 21) | ((uint32_t)(p[1] & 0x7F) << 14) | ((uint32_t)(p[2] & 0x7F) << 7) |
           (uint32_t)(p[3] & 0x7F);
}

static uint32_t big_endian(const uint8_t *p, int n)
{
    uint32_t v = 0;
    for (int i = 0; i < n; i++) v = (v << 8) | p[i];
    return v;
}

uint32_t fos_id3_tag_len(const uint8_t *data, size_t len)
{
    if (data == NULL || len < FOS_ID3_HEADER_BYTES || memcmp(data, "ID3", 3) != 0) return 0;
    if (data[3] < 2 || data[3] > 4 || data[4] == 0xFF) return 0;
    for (int i = 6; i < 10; i++) {
        if (data[i] & 0x80) return 0; /* not synchsafe: no tag */
    }
    uint32_t size = synchsafe(data + 6);
    bool footer = data[3] == 4 && (data[5] & 0x10);
    return FOS_ID3_HEADER_BYTES + size + (footer ? FOS_ID3_HEADER_BYTES : 0);
}

/* One UTF-16 text, `big` or little endian, as UTF-8 into `out`. */
static void utf16_text(const uint8_t *p, size_t len, bool big, char *out, size_t cap)
{
    size_t used = 0;
    for (size_t at = 0; at + 1 < len;) {
        uint32_t cp = big ? (uint32_t)(p[at] << 8 | p[at + 1]) : (uint32_t)(p[at + 1] << 8 | p[at]);
        at += 2;
        if (cp == 0) break;
        if (cp >= 0xD800 && cp <= 0xDBFF && at + 1 < len) {
            uint32_t low = big ? (uint32_t)(p[at] << 8 | p[at + 1]) : (uint32_t)(p[at + 1] << 8 | p[at]);
            if (low >= 0xDC00 && low <= 0xDFFF) {
                cp = 0x10000 + ((cp - 0xD800) << 10) + (low - 0xDC00);
                at += 2;
            }
        }
        if (cp >= 0xD800 && cp <= 0xDFFF) continue; /* a half pair */
        if (cp < 0x20) continue;
        uint8_t piece[4];
        size_t n;
        if (cp < 0x80) {
            piece[0] = (uint8_t)cp;
            n = 1;
        } else if (cp < 0x800) {
            piece[0] = (uint8_t)(0xC0 | (cp >> 6));
            piece[1] = (uint8_t)(0x80 | (cp & 0x3F));
            n = 2;
        } else if (cp < 0x10000) {
            piece[0] = (uint8_t)(0xE0 | (cp >> 12));
            piece[1] = (uint8_t)(0x80 | ((cp >> 6) & 0x3F));
            piece[2] = (uint8_t)(0x80 | (cp & 0x3F));
            n = 3;
        } else {
            piece[0] = (uint8_t)(0xF0 | (cp >> 18));
            piece[1] = (uint8_t)(0x80 | ((cp >> 12) & 0x3F));
            piece[2] = (uint8_t)(0x80 | ((cp >> 6) & 0x3F));
            piece[3] = (uint8_t)(0x80 | (cp & 0x3F));
            n = 4;
        }
        if (used + n >= cap) break;
        memcpy(out + used, piece, n);
        used += n;
    }
    while (used > 0 && out[used - 1] == ' ') used--;
    out[used] = '\0';
    /* The start's white space, as the 8-bit texts lose it. */
    size_t lead = 0;
    while (out[lead] == ' ') lead++;
    if (lead) memmove(out, out + lead, used - lead + 1);
}

/* A text frame's content (its encoding byte, then the text) into `out`:
 * the first of its texts (2.4 separates several with NULs). */
static void text_frame(const uint8_t *p, size_t len, char *out, size_t cap)
{
    if (len < 1) return;
    uint8_t encoding = p[0];
    p++;
    len--;
    if (encoding == 1 || encoding == 2) {
        bool big = encoding == 2;
        if (len >= 2 && p[0] == 0xFF && p[1] == 0xFE) big = false, p += 2, len -= 2;
        else if (len >= 2 && p[0] == 0xFE && p[1] == 0xFF) big = true, p += 2, len -= 2;
        utf16_text(p, len, big, out, cap);
        return;
    }
    size_t end = 0;
    while (end < len && p[end] != 0) end++;
    /* Latin-1 (0) and UTF-8 (3) both: a tagger that wrote UTF-8 and called
     * it Latin-1 is read as it meant. */
    fos_audio_text_utf8(p, end, out, cap);
}

/* The frame's content made whole again where its 2.4 flag says it was
 * unsynchronised: into `copy`, at most `cap`. Its new length. */
static size_t resync(const uint8_t *p, size_t len, uint8_t *copy, size_t cap)
{
    size_t used = 0;
    for (size_t i = 0; i < len && used < cap; i++) {
        copy[used++] = p[i];
        if (p[i] == 0xFF && i + 1 < len && p[i + 1] == 0x00) i++;
    }
    return used;
}

bool fos_id3_read(const uint8_t *tag, size_t len, fos_id3_info_t *out)
{
    memset(out, 0, sizeof(*out));
    uint32_t tag_len = fos_id3_tag_len(tag, len);
    if (tag_len == 0) return false;
    int version = tag[3];
    uint8_t flags = tag[5];
    const uint8_t *body = tag + FOS_ID3_HEADER_BYTES;
    size_t body_len = len - FOS_ID3_HEADER_BYTES;
    uint32_t declared = tag_len - FOS_ID3_HEADER_BYTES - ((version == 4 && (flags & 0x10)) ? FOS_ID3_HEADER_BYTES : 0);
    if (body_len > declared) body_len = declared;
    uint8_t copy[UNSYNC_COPY_MAX];
    if (version < 4 && (flags & 0x80)) {
        /* 2.2 and 2.3 unsynchronise the whole tag: one copy, made whole. */
        body_len = resync(body, body_len, copy, sizeof(copy));
        body = copy;
    }
    size_t at = 0;
    if (version >= 3 && (flags & 0x40) && body_len >= 4) {
        /* An extended header: 2.3 says its size after the size, 2.4 with it. */
        uint32_t ext = version == 3 ? big_endian(body, 4) + 4 : synchsafe(body);
        at = ext;
    }
    const size_t header = version == 2 ? 6 : 10;
    const size_t id_len = version == 2 ? 3 : 4;
    bool found = false;
    while (at + header <= body_len) {
        const uint8_t *f = body + at;
        if (f[0] == 0) break; /* padding */
        uint32_t size = version == 2 ? big_endian(f + 3, 3) : version == 3 ? big_endian(f + 4, 4) : synchsafe(f + 4);
        at += header;
        if (size > body_len - at) break; /* cut off: past what we were given */
        const uint8_t *content = body + at;
        size_t content_len = size;
        at += size;
        char *target = NULL;
        if (memcmp(f, version == 2 ? "TT2" : "TIT2", id_len) == 0) target = out->title;
        else if (memcmp(f, version == 2 ? "TP1" : "TPE1", id_len) == 0) target = out->artist;
        else if (memcmp(f, version == 2 ? "TAL" : "TALB", id_len) == 0) target = out->album;
        if (target == NULL || target[0] != '\0') continue;
        uint8_t local[256];
        if (version == 3) {
            if (f[9] & 0xC0) continue; /* compressed or encrypted */
            if (f[9] & 0x20) {         /* a group id byte first */
                if (content_len < 1) continue;
                content++, content_len--;
            }
        } else if (version == 4) {
            if (f[9] & 0x0C) continue; /* compressed or encrypted */
            if (f[9] & 0x40) {         /* a group id byte */
                if (content_len < 1) continue;
                content++, content_len--;
            }
            if (f[9] & 0x01) { /* a data length indicator */
                if (content_len < 4) continue;
                content += 4, content_len -= 4;
            }
            if (f[9] & 0x02) {
                content_len = resync(content, content_len, local, sizeof(local));
                content = local;
            }
        }
        text_frame(content, content_len, target, FOS_ID3_TEXT_MAX);
        found = found || target[0] != '\0';
    }
    return found;
}
