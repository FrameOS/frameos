// Base64 (RFC 4648, the standard alphabet with padding) for the cloud link:
// the frame's public key and its signature go out encoded, the provider's
// challenge nonce comes in encoded, and the WebSocket handshake's key and
// accept are base64 too. Portable, host-tested (tests/test_pk_base64.c).
#ifndef PK_BASE64_H
#define PK_BASE64_H

#include <stdbool.h>
#include <stddef.h>
#include <stdint.h>

// The characters `len` bytes encode to, the terminator not counted.
#define PK_BASE64_ENCODED_LEN(len) ((((len) + 2u) / 3u) * 4u)

// Encodes into dst (NUL-terminated) and returns the characters written; 0
// when `cap` cannot hold them and the terminator (dst is then "").
size_t pk_base64_encode(const uint8_t *src, size_t len, char *dst, size_t cap);

// Decodes `len` characters. False for anything that is not base64 as an
// encoder writes it, which is what a nonce to be signed has to be (the
// device's own HTTP login reads its header with the forgiving decoder in
// pk_httpd_parse.c): a character outside the alphabet, a length that is no
// multiple of four, padding anywhere but the end, bits left over, or a
// result longer than `cap`.
bool pk_base64_decode_strict(const char *src, size_t len, uint8_t *dst, size_t cap, size_t *out_len);

#endif // PK_BASE64_H
