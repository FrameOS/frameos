// The WebSocket protocol (RFC 6455) as far as the cloud link needs it, with
// no socket in it: the upgrade request and the reading of its answer, the
// frames a client writes (always masked, never fragmented) and a reader that
// turns the bytes a server sends into a queue of whole messages.
//
// The reader runs where the bytes arrive, inside a lwIP callback, so it only
// copies: a message is a record in the queue the main loop takes when it gets
// there. A message longer than the reader keeps is cut and marked
// (`truncated`): the link still answers it by its id. A message there is no
// room for at all is dropped and counted; the provider sends a command it got
// no ack for again at the next session.
//
// Portable, host-tested (tests/test_pk_ws_frame.c). The transport is pk_ws.c.
#ifndef PK_WS_FRAME_H
#define PK_WS_FRAME_H

#include <stdbool.h>
#include <stddef.h>
#include <stdint.h>

#define PK_WS_KEY_LEN 25    // 16 random bytes in base64, and the terminator
#define PK_WS_ACCEPT_LEN 29 // a SHA-1 in base64, and the terminator
#define PK_WS_HEAD_MAX 1024 // the response head: a status line and its headers
#define PK_WS_HEADER_MAX 14 // the longest frame header a client writes
#define PK_WS_CONTROL_MAX 125

#define PK_WS_OP_CONTINUATION 0x0
#define PK_WS_OP_TEXT 0x1
#define PK_WS_OP_BINARY 0x2
#define PK_WS_OP_CLOSE 0x8
#define PK_WS_OP_PING 0x9
#define PK_WS_OP_PONG 0xA

// ------------------------------------------------------------ the upgrade

// The `Sec-WebSocket-Key` for 16 random bytes.
void pk_ws_make_key(const uint8_t nonce[16], char key[PK_WS_KEY_LEN]);
// The `Sec-WebSocket-Accept` a server must answer `key` with.
void pk_ws_accept_for(const char *key, char accept[PK_WS_ACCEPT_LEN]);

// The upgrade request. `host` is the Host header's value (a port only where
// it is not the scheme's own), `bearer` the frame's access token ("" or NULL
// for none). Returns its length, 0 when `cap` cannot hold it.
size_t pk_ws_build_request(char *out, size_t cap, const char *host, const char *path,
                           const char *key, const char *bearer, const char *user_agent);

typedef struct {
    char text[PK_WS_HEAD_MAX];
    size_t len;
    bool done;   // the blank line came: `status` and `accept` are set
    bool failed; // no head an HTTP server writes fits in here
    int status;  // 101 for an upgrade; 0 when the status line is not one
    char accept[PK_WS_ACCEPT_LEN];
} pk_ws_head_t;

void pk_ws_head_init(pk_ws_head_t *head);
// Takes bytes until the head ends and returns how many it took: what is left
// of `data` after a head that is `done` belongs to the first frame.
size_t pk_ws_head_feed(pk_ws_head_t *head, const uint8_t *data, size_t len);
// A head that is done, says 101 and answers `key` as the RFC asks.
bool pk_ws_head_accepted(const pk_ws_head_t *head, const char *key);

// --------------------------------------------------------------- writing

// The header of one unfragmented frame from a client: FIN, the opcode, the
// length and the mask. Returns its length (6, 8 or 14).
size_t pk_ws_frame_header(uint8_t out[PK_WS_HEADER_MAX], uint8_t opcode, size_t len,
                          const uint8_t mask[4]);
// Masks (or unmasks) `len` bytes that start `offset` bytes into the payload.
void pk_ws_mask(uint8_t *data, size_t len, const uint8_t mask[4], size_t offset);

// --------------------------------------------------------------- reading

typedef struct {
    uint8_t kind;   // PK_WS_OP_TEXT, _BINARY, _CLOSE, _PING or _PONG
    bool truncated; // longer than the reader keeps: `data` is its start
    const char *data; // terminated; inside the reader's buffer until the pop
    size_t len;
} pk_ws_message_t;

typedef struct {
    uint8_t *buf;       // the queue: whole records, then the one arriving
    size_t cap;
    size_t max_message; // payload bytes kept of one message
    size_t used;        // bytes of whole records
    size_t tail;        // bytes of the record arriving (its header included)
    // The frame being read.
    uint8_t header[10];
    uint8_t header_len;
    uint64_t frame_left;
    uint8_t opcode;
    bool fin;
    // The data message being put together, which may come in fragments.
    bool in_message;
    bool skipping; // no room for it: its bytes are read and let go
    bool truncated;
    uint8_t message_kind;
    // A control frame, which may come between a message's fragments.
    uint8_t control[PK_WS_CONTROL_MAX];
    uint8_t control_len;
    bool failed; // the peer broke the protocol: the socket is to be closed
    uint32_t dropped;
} pk_ws_rx_t;

void pk_ws_rx_init(pk_ws_rx_t *rx, uint8_t *buf, size_t cap, size_t max_message);
// Reads bytes off the socket. False once the peer broke the protocol (a
// masked frame, a reserved bit, a fragmented or oversized control frame, a
// continuation of nothing): nothing after that is read.
bool pk_ws_rx_feed(pk_ws_rx_t *rx, const uint8_t *data, size_t len);
// The oldest whole message, until pk_ws_rx_pop().
bool pk_ws_rx_peek(const pk_ws_rx_t *rx, pk_ws_message_t *message);
void pk_ws_rx_pop(pk_ws_rx_t *rx);

// The status code of a close frame's payload; 1005 when it has none.
int pk_ws_close_code(const pk_ws_message_t *message);

#endif // PK_WS_FRAME_H
