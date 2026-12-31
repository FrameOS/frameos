// SHA-1, for one thing: the `Sec-WebSocket-Accept` a server answers a
// WebSocket upgrade with (RFC 6455) is the SHA-1 of the client's key and a
// fixed string. Nothing here is a secret or a signature. Portable,
// host-tested (tests/test_pk_ws_frame.c holds it to the RFC's vectors).
#ifndef PK_SHA1_H
#define PK_SHA1_H

#include <stddef.h>
#include <stdint.h>

#define PK_SHA1_LEN 20

void pk_sha1(const uint8_t *data, size_t len, uint8_t out[PK_SHA1_LEN]);

#endif // PK_SHA1_H
