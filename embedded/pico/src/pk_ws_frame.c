#include "pk_ws_frame.h"

#include <stdio.h>
#include <string.h>

#include "pk_base64.h"
#include "pk_sha1.h"

// ------------------------------------------------------------ the upgrade

void pk_ws_make_key(const uint8_t nonce[16], char key[PK_WS_KEY_LEN])
{
    pk_base64_encode(nonce, 16, key, PK_WS_KEY_LEN);
}

void pk_ws_accept_for(const char *key, char accept[PK_WS_ACCEPT_LEN])
{
    static const char k_guid[] = "258EAFA5-E914-47DA-95CA-C5AB0DC85B11";
    char joined[PK_WS_KEY_LEN + sizeof(k_guid)];
    int len = snprintf(joined, sizeof(joined), "%.*s%s", PK_WS_KEY_LEN - 1, key ? key : "", k_guid);
    uint8_t digest[PK_SHA1_LEN];
    pk_sha1((const uint8_t *)joined, (size_t)len, digest);
    pk_base64_encode(digest, sizeof(digest), accept, PK_WS_ACCEPT_LEN);
}

size_t pk_ws_build_request(char *out, size_t cap, const char *host, const char *path,
                           const char *key, const char *bearer, const char *user_agent)
{
    if (out == NULL || cap == 0 || host == NULL || path == NULL || key == NULL) return 0;
    int len = snprintf(out, cap,
                       "GET %s HTTP/1.1\r\n"
                       "Host: %s\r\n"
                       "Upgrade: websocket\r\n"
                       "Connection: Upgrade\r\n"
                       "Sec-WebSocket-Key: %s\r\n"
                       "Sec-WebSocket-Version: 13\r\n"
                       "User-Agent: %s\r\n",
                       path[0] ? path : "/", host, key, user_agent ? user_agent : "frameos-pico");
    if (len < 0 || (size_t)len >= cap) return 0;
    size_t total = (size_t)len;
    if (bearer && bearer[0]) {
        len = snprintf(out + total, cap - total, "Authorization: Bearer %s\r\n", bearer);
        if (len < 0 || (size_t)len >= cap - total) return 0;
        total += (size_t)len;
    }
    if (cap - total < 3) return 0;
    memcpy(out + total, "\r\n", 3);
    return total + 2;
}

void pk_ws_head_init(pk_ws_head_t *head)
{
    memset(head, 0, sizeof(*head));
}

static char lower(char c)
{
    return (c >= 'A' && c <= 'Z') ? (char)(c + 32) : c;
}

// The value of a header of the head, by its lowercase name with the colon.
static void header_value(const pk_ws_head_t *head, const char *name, char *out, size_t cap)
{
    out[0] = '\0';
    size_t name_len = strlen(name);
    const char *line = head->text;
    const char *end = head->text + head->len;
    while (line < end) {
        const char *eol = memchr(line, '\n', (size_t)(end - line));
        if (eol == NULL) eol = end;
        if ((size_t)(eol - line) > name_len) {
            size_t i = 0;
            while (i < name_len && lower(line[i]) == name[i]) i++;
            if (i == name_len) {
                const char *value = line + name_len;
                const char *value_end = eol;
                while (value < value_end && (*value == ' ' || *value == '\t')) value++;
                while (value_end > value &&
                       (value_end[-1] == '\r' || value_end[-1] == ' ' || value_end[-1] == '\t')) {
                    value_end--;
                }
                size_t len = (size_t)(value_end - value);
                if (len < cap) {
                    memcpy(out, value, len);
                    out[len] = '\0';
                }
                return;
            }
        }
        line = eol + 1;
    }
}

static void head_parse(pk_ws_head_t *head)
{
    const char *t = head->text;
    // "HTTP/1.1 101 Switching Protocols"
    if (head->len >= 12 && memcmp(t, "HTTP/1.", 7) == 0 && t[8] == ' ' && t[9] >= '1' && t[9] <= '9' &&
        t[10] >= '0' && t[10] <= '9' && t[11] >= '0' && t[11] <= '9') {
        head->status = (t[9] - '0') * 100 + (t[10] - '0') * 10 + (t[11] - '0');
    }
    header_value(head, "sec-websocket-accept:", head->accept, sizeof(head->accept));
}

size_t pk_ws_head_feed(pk_ws_head_t *head, const uint8_t *data, size_t len)
{
    size_t taken = 0;
    while (taken < len && !head->done && !head->failed) {
        if (head->len + 1 >= sizeof(head->text)) {
            head->failed = true;
            break;
        }
        head->text[head->len++] = (char)data[taken++];
        if (head->len >= 4 && memcmp(head->text + head->len - 4, "\r\n\r\n", 4) == 0) {
            head->text[head->len] = '\0';
            head->done = true;
            head_parse(head);
        }
    }
    return head->failed ? len : taken;
}

bool pk_ws_head_accepted(const pk_ws_head_t *head, const char *key)
{
    if (!head->done || head->failed || head->status != 101) return false;
    char expected[PK_WS_ACCEPT_LEN];
    pk_ws_accept_for(key, expected);
    return expected[0] != '\0' && strcmp(expected, head->accept) == 0;
}

// --------------------------------------------------------------- writing

size_t pk_ws_frame_header(uint8_t out[PK_WS_HEADER_MAX], uint8_t opcode, size_t len,
                          const uint8_t mask[4])
{
    size_t at = 0;
    out[at++] = (uint8_t)(0x80u | (opcode & 0x0Fu));
    if (len < 126) {
        out[at++] = (uint8_t)(0x80u | len);
    } else if (len <= 0xFFFFu) {
        out[at++] = 0x80u | 126u;
        out[at++] = (uint8_t)(len >> 8);
        out[at++] = (uint8_t)len;
    } else {
        out[at++] = 0x80u | 127u;
        uint64_t wide = (uint64_t)len;
        for (int shift = 56; shift >= 0; shift -= 8) out[at++] = (uint8_t)(wide >> shift);
    }
    memcpy(out + at, mask, 4);
    return at + 4;
}

void pk_ws_mask(uint8_t *data, size_t len, const uint8_t mask[4], size_t offset)
{
    for (size_t i = 0; i < len; i++) data[i] ^= mask[(offset + i) & 3u];
}

// --------------------------------------------------------------- reading

#define RECORD_HEADER 4u

void pk_ws_rx_init(pk_ws_rx_t *rx, uint8_t *buf, size_t cap, size_t max_message)
{
    memset(rx, 0, sizeof(*rx));
    rx->buf = buf;
    rx->cap = cap;
    rx->max_message = max_message > 0xFFFFu ? 0xFFFFu : max_message;
}

static void write_record(uint8_t *record, uint8_t kind, bool truncated, size_t len)
{
    record[0] = (uint8_t)len;
    record[1] = (uint8_t)(len >> 8);
    record[2] = kind;
    record[3] = truncated ? 1 : 0;
    record[RECORD_HEADER + len] = 0;
}

static void message_begin(pk_ws_rx_t *rx, uint8_t kind)
{
    rx->in_message = true;
    rx->message_kind = kind;
    rx->truncated = false;
    // A record is its header, what is kept of the payload and a terminator.
    rx->skipping = rx->cap - rx->used < RECORD_HEADER + 1;
    rx->tail = rx->skipping ? 0 : RECORD_HEADER;
}

static void message_bytes(pk_ws_rx_t *rx, const uint8_t *data, size_t len)
{
    if (rx->skipping) return;
    size_t kept = rx->tail - RECORD_HEADER;
    size_t room = rx->cap - rx->used - rx->tail - 1;
    if (room > rx->max_message - kept) room = rx->max_message - kept;
    size_t take = len < room ? len : room;
    memcpy(rx->buf + rx->used + rx->tail, data, take);
    rx->tail += take;
    if (take < len) rx->truncated = true;
}

static void message_end(pk_ws_rx_t *rx)
{
    rx->in_message = false;
    if (rx->skipping) {
        rx->skipping = false;
        rx->dropped++;
        return;
    }
    size_t len = rx->tail - RECORD_HEADER;
    write_record(rx->buf + rx->used, rx->message_kind, rx->truncated, len);
    rx->used += RECORD_HEADER + len + 1;
    rx->tail = 0;
}

static void control_end(pk_ws_rx_t *rx)
{
    size_t size = RECORD_HEADER + rx->control_len + 1;
    // The message arriving keeps the byte its terminator goes in.
    size_t held = rx->tail ? rx->tail + 1 : 0;
    if (rx->cap - rx->used < held + size) {
        rx->dropped++;
        return;
    }
    // Ahead of a message whose fragments it came between: that record is
    // not whole yet.
    uint8_t *at = rx->buf + rx->used;
    if (rx->tail) memmove(at + size, at, rx->tail);
    memcpy(at + RECORD_HEADER, rx->control, rx->control_len);
    write_record(at, rx->opcode, false, rx->control_len);
    rx->used += size;
}

static bool is_control(uint8_t opcode)
{
    return (opcode & 0x8u) != 0;
}

static void frame_end(pk_ws_rx_t *rx)
{
    if (is_control(rx->opcode)) control_end(rx);
    else if (rx->fin) message_end(rx);
}

// The header is whole: what frame is it?
static bool frame_begin(pk_ws_rx_t *rx)
{
    const uint8_t *h = rx->header;
    rx->fin = (h[0] & 0x80u) != 0;
    rx->opcode = h[0] & 0x0Fu;
    uint8_t short_len = h[1] & 0x7Fu;
    uint64_t len = short_len;
    if (short_len == 126) {
        len = ((uint64_t)h[2] << 8) | h[3];
    } else if (short_len == 127) {
        len = 0;
        for (int i = 0; i < 8; i++) len = (len << 8) | h[2 + i];
    }
    rx->frame_left = len;
    if (is_control(rx->opcode)) {
        if (!rx->fin || short_len > PK_WS_CONTROL_MAX) return false;
        if (rx->opcode != PK_WS_OP_CLOSE && rx->opcode != PK_WS_OP_PING && rx->opcode != PK_WS_OP_PONG) {
            return false;
        }
        rx->control_len = 0;
    } else if (rx->opcode == PK_WS_OP_CONTINUATION) {
        if (!rx->in_message) return false;
    } else if (rx->opcode == PK_WS_OP_TEXT || rx->opcode == PK_WS_OP_BINARY) {
        if (rx->in_message) return false;
        message_begin(rx, rx->opcode);
    } else {
        return false;
    }
    if (rx->frame_left == 0) frame_end(rx);
    return true;
}

bool pk_ws_rx_feed(pk_ws_rx_t *rx, const uint8_t *data, size_t len)
{
    while (len > 0 && !rx->failed) {
        if (rx->frame_left == 0) {
            // A header: two bytes say how many more it has.
            rx->header[rx->header_len++] = *data++;
            len--;
            if (rx->header_len < 2) continue;
            // A server never masks, and nothing was negotiated that would
            // give a reserved bit a meaning.
            if ((rx->header[1] & 0x80u) || (rx->header[0] & 0x70u)) {
                rx->failed = true;
                break;
            }
            uint8_t short_len = rx->header[1] & 0x7Fu;
            uint8_t need = (uint8_t)(2 + (short_len == 126 ? 2 : short_len == 127 ? 8 : 0));
            if (rx->header_len < need) continue;
            rx->header_len = 0;
            if (!frame_begin(rx)) rx->failed = true;
            continue;
        }
        size_t take = rx->frame_left < len ? (size_t)rx->frame_left : len;
        if (is_control(rx->opcode)) {
            memcpy(rx->control + rx->control_len, data, take);
            rx->control_len = (uint8_t)(rx->control_len + take);
        } else {
            message_bytes(rx, data, take);
        }
        data += take;
        len -= take;
        rx->frame_left -= take;
        if (rx->frame_left == 0) frame_end(rx);
    }
    return !rx->failed;
}

bool pk_ws_rx_peek(const pk_ws_rx_t *rx, pk_ws_message_t *message)
{
    if (rx->used == 0) return false;
    const uint8_t *record = rx->buf;
    message->len = (size_t)record[0] | ((size_t)record[1] << 8);
    message->kind = record[2];
    message->truncated = record[3] != 0;
    message->data = (const char *)record + RECORD_HEADER;
    return true;
}

void pk_ws_rx_pop(pk_ws_rx_t *rx)
{
    if (rx->used == 0) return;
    size_t size = RECORD_HEADER + ((size_t)rx->buf[0] | ((size_t)rx->buf[1] << 8)) + 1;
    memmove(rx->buf, rx->buf + size, rx->used - size + rx->tail);
    rx->used -= size;
}

int pk_ws_close_code(const pk_ws_message_t *message)
{
    if (message->len < 2) return 1005;
    return ((int)(uint8_t)message->data[0] << 8) | (uint8_t)message->data[1];
}
