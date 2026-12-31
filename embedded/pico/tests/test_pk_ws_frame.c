// The WebSocket pieces against RFC 6455's own examples, and the reader
// against bytes cut anywhere, messages longer than it keeps and a peer that
// breaks the protocol.
#include "pk_sha1.h"
#include "pk_test.h"
#include "pk_ws_frame.h"

static void hex(const uint8_t *data, size_t len, char *out)
{
    static const char digits[] = "0123456789abcdef";
    for (size_t i = 0; i < len; i++) {
        out[i * 2] = digits[data[i] >> 4];
        out[i * 2 + 1] = digits[data[i] & 15];
    }
    out[len * 2] = '\0';
}

static void test_sha1(void)
{
    uint8_t digest[PK_SHA1_LEN];
    char text[PK_SHA1_LEN * 2 + 1];
    pk_sha1((const uint8_t *)"abc", 3, digest);
    hex(digest, sizeof(digest), text);
    CHECK_STR(text, "a9993e364706816aba3e25717850c26c9cd0d89d");
    pk_sha1((const uint8_t *)"", 0, digest);
    hex(digest, sizeof(digest), text);
    CHECK_STR(text, "da39a3ee5e6b4b0d3255bfef95601890afd80709");
    // 56 bytes: the length no longer fits the block the data ends in.
    const char *two = "abcdbcdecdefdefgefghfghighijhijkijkljklmklmnlmnomnopnopq";
    pk_sha1((const uint8_t *)two, strlen(two), digest);
    hex(digest, sizeof(digest), text);
    CHECK_STR(text, "84983e441c3bd26ebaae4aa1f95129e5e54670f1");
    // More than one whole block.
    char many[200];
    memset(many, 'a', sizeof(many));
    pk_sha1((const uint8_t *)many, sizeof(many), digest);
    hex(digest, sizeof(digest), text);
    CHECK_STR(text, "e61cfffe0d9195a525fc6cf06ca2d77119c24a40");
}

static void test_upgrade(void)
{
    // RFC 6455 section 1.3.
    char accept[PK_WS_ACCEPT_LEN];
    pk_ws_accept_for("dGhlIHNhbXBsZSBub25jZQ==", accept);
    CHECK_STR(accept, "s3pPLMBiTxaQ9kYGzzhZRbK+xOo=");

    uint8_t nonce[16];
    for (int i = 0; i < 16; i++) nonce[i] = (uint8_t)(i + 1);
    char key[PK_WS_KEY_LEN];
    pk_ws_make_key(nonce, key);
    CHECK_STR(key, "AQIDBAUGBwgJCgsMDQ4PEA==");

    char request[512];
    size_t len = pk_ws_build_request(request, sizeof(request), "cloud.frameos.net", "/api/frames/ws",
                                     key, "FRAT_secret", "frameos-pico/1");
    CHECK(len == strlen(request));
    CHECK_STR(request,
              "GET /api/frames/ws HTTP/1.1\r\n"
              "Host: cloud.frameos.net\r\n"
              "Upgrade: websocket\r\n"
              "Connection: Upgrade\r\n"
              "Sec-WebSocket-Key: AQIDBAUGBwgJCgsMDQ4PEA==\r\n"
              "Sec-WebSocket-Version: 13\r\n"
              "User-Agent: frameos-pico/1\r\n"
              "Authorization: Bearer FRAT_secret\r\n"
              "\r\n");
    // No token, no header; no room, no request.
    len = pk_ws_build_request(request, sizeof(request), "h", "/", key, "", "ua");
    CHECK(len > 0 && strstr(request, "Authorization") == NULL);
    CHECK(len >= 4 && memcmp(request + len - 4, "\r\n\r\n", 4) == 0);
    char tight[64];
    CHECK(pk_ws_build_request(tight, sizeof(tight), "cloud.frameos.net", "/api/frames/ws", key, "t", "ua") == 0);
    for (size_t cap = 1; cap < 200; cap++) {
        char exact[200];
        size_t wrote = pk_ws_build_request(exact, cap, "host", "/p", key, "tok", "ua");
        CHECK(wrote == 0 || (wrote < cap && exact[wrote] == '\0'));
    }
}

static void test_head(void)
{
    char accept[PK_WS_ACCEPT_LEN];
    pk_ws_accept_for("dGhlIHNhbXBsZSBub25jZQ==", accept);
    char answer[512];
    snprintf(answer, sizeof(answer),
             "HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\n"
             "SEC-WebSocket-Accept:   %s \r\n\r\n\x81\x02hi",
             accept);
    size_t total = strlen(answer);

    // Whole, and a byte at a time: the head ends at its blank line and what
    // follows is left for the frames.
    for (int step = 0; step < 2; step++) {
        pk_ws_head_t head;
        pk_ws_head_init(&head);
        size_t taken = 0;
        if (step == 0) {
            taken = pk_ws_head_feed(&head, (const uint8_t *)answer, total);
        } else {
            while (taken < total && !head.done) {
                taken += pk_ws_head_feed(&head, (const uint8_t *)answer + taken, 1);
            }
        }
        CHECK(head.done && !head.failed);
        CHECK(taken == total - 4);
        CHECK(head.status == 101);
        CHECK_STR(head.accept, accept);
        CHECK(pk_ws_head_accepted(&head, "dGhlIHNhbXBsZSBub25jZQ=="));
        CHECK(!pk_ws_head_accepted(&head, "AQIDBAUGBwgJCgsMDQ4PEA=="));
    }

    // A refusal is a status, never an upgrade.
    pk_ws_head_t head;
    pk_ws_head_init(&head);
    const char *refused = "HTTP/1.1 401 Unauthorized\r\nContent-Length: 0\r\n\r\n";
    pk_ws_head_feed(&head, (const uint8_t *)refused, strlen(refused));
    CHECK(head.done && head.status == 401);
    CHECK(!pk_ws_head_accepted(&head, "dGhlIHNhbXBsZSBub25jZQ=="));

    // 101 without the right accept is not one either.
    pk_ws_head_init(&head);
    const char *bare = "HTTP/1.1 101 Switching Protocols\r\n\r\n";
    pk_ws_head_feed(&head, (const uint8_t *)bare, strlen(bare));
    CHECK(head.done && head.status == 101 && head.accept[0] == '\0');
    CHECK(!pk_ws_head_accepted(&head, "dGhlIHNhbXBsZSBub25jZQ=="));

    // Not HTTP at all.
    pk_ws_head_init(&head);
    const char *junk = "SSH-2.0-OpenSSH\r\n\r\n";
    pk_ws_head_feed(&head, (const uint8_t *)junk, strlen(junk));
    CHECK(head.done && head.status == 0);

    // A head that never ends fails once the buffer is full, and takes the
    // rest so the caller stops feeding it.
    pk_ws_head_init(&head);
    uint8_t flood[PK_WS_HEAD_MAX + 64];
    memset(flood, 'x', sizeof(flood));
    CHECK(pk_ws_head_feed(&head, flood, sizeof(flood)) == sizeof(flood));
    CHECK(head.failed && !head.done);
    CHECK(!pk_ws_head_accepted(&head, "dGhlIHNhbXBsZSBub25jZQ=="));
}

static void test_writing(void)
{
    // RFC 6455 section 5.7: a masked "Hello".
    const uint8_t mask[4] = {0x37, 0xfa, 0x21, 0x3d};
    uint8_t header[PK_WS_HEADER_MAX];
    CHECK(pk_ws_frame_header(header, PK_WS_OP_TEXT, 5, mask) == 6);
    CHECK(header[0] == 0x81 && header[1] == 0x85 && memcmp(header + 2, mask, 4) == 0);
    uint8_t payload[5] = {'H', 'e', 'l', 'l', 'o'};
    pk_ws_mask(payload, 5, mask, 0);
    const uint8_t masked[5] = {0x7f, 0x9f, 0x4d, 0x51, 0x58};
    CHECK(memcmp(payload, masked, 5) == 0);
    // In two pieces, the second knows where it starts.
    uint8_t again[5] = {'H', 'e', 'l', 'l', 'o'};
    pk_ws_mask(again, 3, mask, 0);
    pk_ws_mask(again + 3, 2, mask, 3);
    CHECK(memcmp(again, masked, 5) == 0);

    CHECK(pk_ws_frame_header(header, PK_WS_OP_TEXT, 125, mask) == 6 && header[1] == (0x80 | 125));
    CHECK(pk_ws_frame_header(header, PK_WS_OP_TEXT, 126, mask) == 8);
    CHECK(header[1] == (0x80 | 126) && header[2] == 0 && header[3] == 126);
    CHECK(pk_ws_frame_header(header, PK_WS_OP_TEXT, 0xFFFF, mask) == 8 && header[2] == 0xFF && header[3] == 0xFF);
    CHECK(pk_ws_frame_header(header, PK_WS_OP_BINARY, 0x10000, mask) == 14);
    CHECK(header[0] == 0x82 && header[1] == (0x80 | 127) && header[7] == 1 && header[8] == 0 && header[9] == 0);
    CHECK(memcmp(header + 10, mask, 4) == 0);
    CHECK(pk_ws_frame_header(header, PK_WS_OP_CLOSE, 2, mask) == 6 && header[0] == 0x88);
}

// A server's frame, unmasked.
static size_t frame(uint8_t *out, bool fin, uint8_t opcode, const void *payload, size_t len)
{
    size_t at = 0;
    out[at++] = (uint8_t)((fin ? 0x80 : 0) | opcode);
    if (len < 126) {
        out[at++] = (uint8_t)len;
    } else if (len <= 0xFFFF) {
        out[at++] = 126;
        out[at++] = (uint8_t)(len >> 8);
        out[at++] = (uint8_t)len;
    } else {
        out[at++] = 127;
        for (int shift = 56; shift >= 0; shift -= 8) out[at++] = (uint8_t)((uint64_t)len >> shift);
    }
    if (len) memcpy(out + at, payload, len);
    return at + len;
}

static void test_reading(void)
{
    uint8_t storage[256];
    pk_ws_rx_t rx;
    pk_ws_message_t message;
    uint8_t wire[1024];
    size_t len = 0;

    // Three messages in one read: a text, a fragmented text with a ping
    // between its fragments, a close.
    len += frame(wire + len, true, PK_WS_OP_TEXT, "Hello", 5);
    len += frame(wire + len, false, PK_WS_OP_TEXT, "Hel", 3);
    len += frame(wire + len, true, PK_WS_OP_PING, "pp", 2);
    len += frame(wire + len, false, PK_WS_OP_CONTINUATION, "", 0);
    len += frame(wire + len, true, PK_WS_OP_CONTINUATION, "lo!", 3);
    const uint8_t gone[] = {0x11, 0x31, 'n', 'o'}; // 4401
    len += frame(wire + len, true, PK_WS_OP_CLOSE, gone, sizeof(gone));

    for (size_t piece = 1; piece <= len; piece += (piece < 4 ? 1 : len)) {
        pk_ws_rx_init(&rx, storage, sizeof(storage), 64);
        for (size_t at = 0; at < len; at += piece) {
            size_t take = len - at < piece ? len - at : piece;
            CHECK(pk_ws_rx_feed(&rx, wire + at, take));
        }
        CHECK(pk_ws_rx_peek(&rx, &message) && message.kind == PK_WS_OP_TEXT && message.len == 5);
        CHECK_STR(message.data, "Hello");
        pk_ws_rx_pop(&rx);
        // The ping came whole before the message it interrupted did.
        CHECK(pk_ws_rx_peek(&rx, &message) && message.kind == PK_WS_OP_PING && message.len == 2);
        CHECK_STR(message.data, "pp");
        pk_ws_rx_pop(&rx);
        CHECK(pk_ws_rx_peek(&rx, &message) && message.kind == PK_WS_OP_TEXT && !message.truncated);
        CHECK_STR(message.data, "Hello!");
        pk_ws_rx_pop(&rx);
        CHECK(pk_ws_rx_peek(&rx, &message) && message.kind == PK_WS_OP_CLOSE);
        CHECK(pk_ws_close_code(&message) == 4401);
        pk_ws_rx_pop(&rx);
        CHECK(!pk_ws_rx_peek(&rx, &message));
        CHECK(rx.used == 0 && rx.tail == 0 && rx.dropped == 0);
    }

    // A close with no code.
    pk_ws_rx_init(&rx, storage, sizeof(storage), 64);
    len = frame(wire, true, PK_WS_OP_CLOSE, "", 0);
    CHECK(pk_ws_rx_feed(&rx, wire, len));
    CHECK(pk_ws_rx_peek(&rx, &message) && pk_ws_close_code(&message) == 1005);

    // Longer than the reader keeps: its start, marked, and the next message
    // is read from where it really starts.
    char big[300];
    memset(big, 'x', sizeof(big));
    memcpy(big, "{\"id\":\"abc\",", 12);
    pk_ws_rx_init(&rx, storage, sizeof(storage), 32);
    len = frame(wire, true, PK_WS_OP_TEXT, big, sizeof(big));
    len += frame(wire + len, true, PK_WS_OP_TEXT, "next", 4);
    CHECK(pk_ws_rx_feed(&rx, wire, len));
    CHECK(pk_ws_rx_peek(&rx, &message) && message.truncated && message.len == 32);
    CHECK(memcmp(message.data, big, 32) == 0 && message.data[32] == '\0');
    pk_ws_rx_pop(&rx);
    CHECK(pk_ws_rx_peek(&rx, &message) && !message.truncated);
    CHECK_STR(message.data, "next");

    // A 64-bit length is read as one (and its payload let go).
    pk_ws_rx_init(&rx, storage, sizeof(storage), 16);
    static uint8_t huge[70000 + 16];
    static char filler[70000];
    memset(filler, 'y', sizeof(filler));
    len = frame(huge, true, PK_WS_OP_TEXT, filler, sizeof(filler));
    CHECK(pk_ws_rx_feed(&rx, huge, len));
    CHECK(pk_ws_rx_peek(&rx, &message) && message.truncated && message.len == 16);
    pk_ws_rx_pop(&rx);
    CHECK(!pk_ws_rx_peek(&rx, &message) && rx.frame_left == 0);

    // A queue with no room left: a message is cut to what is free, the next
    // has nowhere to go and is counted; taking one makes room again.
    uint8_t small[24];
    pk_ws_rx_init(&rx, small, sizeof(small), 64);
    len = frame(wire, true, PK_WS_OP_TEXT, "0123456789", 10);          // 15 bytes of queue
    len += frame(wire + len, true, PK_WS_OP_TEXT, "abcdefghij", 10);   // 9 left: cut to 4
    len += frame(wire + len, true, PK_WS_OP_TEXT, "zz", 2);            // none left
    len += frame(wire + len, true, PK_WS_OP_PING, "", 0);              // nor for a ping
    CHECK(pk_ws_rx_feed(&rx, wire, len));
    CHECK(rx.dropped == 2);
    CHECK(pk_ws_rx_peek(&rx, &message) && !message.truncated);
    CHECK_STR(message.data, "0123456789");
    pk_ws_rx_pop(&rx);
    CHECK(pk_ws_rx_peek(&rx, &message) && message.truncated);
    CHECK_STR(message.data, "abcd");
    pk_ws_rx_pop(&rx);
    CHECK(!pk_ws_rx_peek(&rx, &message));
    len = frame(wire, true, PK_WS_OP_TEXT, "again", 5);
    CHECK(pk_ws_rx_feed(&rx, wire, len));
    CHECK(pk_ws_rx_peek(&rx, &message));
    CHECK_STR(message.data, "again");

    // A message taken while the next is still arriving: what has arrived
    // moves down with the queue.
    pk_ws_rx_init(&rx, storage, sizeof(storage), 64);
    len = frame(wire, true, PK_WS_OP_TEXT, "one", 3);
    size_t first = len;
    len += frame(wire + len, true, PK_WS_OP_TEXT, "second", 6);
    CHECK(pk_ws_rx_feed(&rx, wire, first + 5)); // "one" whole, "sec" arrived
    CHECK(pk_ws_rx_peek(&rx, &message));
    CHECK_STR(message.data, "one");
    pk_ws_rx_pop(&rx);
    CHECK(!pk_ws_rx_peek(&rx, &message));
    CHECK(pk_ws_rx_feed(&rx, wire + first + 5, len - first - 5));
    CHECK(pk_ws_rx_peek(&rx, &message));
    CHECK_STR(message.data, "second");
}

static bool breaks(const uint8_t *wire, size_t len)
{
    uint8_t storage[128];
    pk_ws_rx_t rx;
    pk_ws_rx_init(&rx, storage, sizeof(storage), 64);
    bool ok = pk_ws_rx_feed(&rx, wire, len);
    // Once broken, always: nothing after it is read.
    if (!ok) {
        uint8_t fine[8];
        size_t fine_len = frame(fine, true, PK_WS_OP_TEXT, "ok", 2);
        CHECK(!pk_ws_rx_feed(&rx, fine, fine_len));
        pk_ws_message_t message;
        CHECK(!pk_ws_rx_peek(&rx, &message));
    }
    return !ok;
}

static void test_protocol_errors(void)
{
    uint8_t wire[256];
    size_t len;

    const uint8_t masked[] = {0x81, 0x85, 0x37, 0xfa, 0x21, 0x3d, 0x7f, 0x9f, 0x4d, 0x51, 0x58};
    CHECK(breaks(masked, sizeof(masked))); // a server never masks
    const uint8_t reserved[] = {0xC1, 0x00};
    CHECK(breaks(reserved, sizeof(reserved)));
    const uint8_t unknown[] = {0x83, 0x00};
    CHECK(breaks(unknown, sizeof(unknown)));
    const uint8_t unknown_control[] = {0x8B, 0x00};
    CHECK(breaks(unknown_control, sizeof(unknown_control)));
    len = frame(wire, true, PK_WS_OP_CONTINUATION, "x", 1);
    CHECK(breaks(wire, len)); // a continuation of nothing
    len = frame(wire, false, PK_WS_OP_TEXT, "a", 1);
    len += frame(wire + len, true, PK_WS_OP_TEXT, "b", 1);
    CHECK(breaks(wire, len)); // a new message inside one
    len = frame(wire, false, PK_WS_OP_PING, "", 0);
    CHECK(breaks(wire, len)); // a fragmented control frame
    char long_ping[126];
    memset(long_ping, 'p', sizeof(long_ping));
    len = frame(wire, true, PK_WS_OP_PING, long_ping, sizeof(long_ping));
    CHECK(breaks(wire, len)); // a control frame over 125 bytes
    len = frame(wire, true, PK_WS_OP_PING, long_ping, 125);
    CHECK(!breaks(wire, len));
}

// Bytes no server made, cut anywhere: the reader stays inside its buffer
// (the sanitizers watch) and a record it hands over is whole.
static void test_noise(void)
{
    uint32_t seed = 12345;
    uint8_t storage[96];
    for (int round = 0; round < 4000; round++) {
        pk_ws_rx_t rx;
        pk_ws_rx_init(&rx, storage, 8 + (size_t)(round % 88), 1 + (size_t)(round % 40));
        for (int step = 0; step < 24; step++) {
            uint8_t chunk[48];
            size_t len = 0;
            seed = seed * 1664525u + 1013904223u;
            size_t want = 1 + ((seed >> 8) % sizeof(chunk));
            while (len < want) {
                seed = seed * 1664525u + 1013904223u;
                // Mostly small unmasked frames, sometimes anything.
                uint8_t byte = (uint8_t)(seed >> 16);
                if ((seed >> 28) < 12) byte &= 0x8F;
                chunk[len++] = (seed >> 27) % 5 == 0 ? (uint8_t)(byte & 0x07) : byte;
            }
            if (!pk_ws_rx_feed(&rx, chunk, len)) break;
            pk_ws_message_t message;
            while (pk_ws_rx_peek(&rx, &message)) {
                CHECK(message.len <= rx.max_message || message.kind >= PK_WS_OP_CLOSE);
                CHECK(message.data[message.len] == '\0');
                CHECK(rx.used + rx.tail <= rx.cap);
                pk_ws_rx_pop(&rx);
            }
        }
    }
}

int main(void)
{
    test_sha1();
    test_upgrade();
    test_head();
    test_writing();
    test_reading();
    test_protocol_errors();
    test_noise();
    return pk_test_result("test_pk_ws_frame");
}
