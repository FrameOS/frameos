#include "pk_base64.h"

static const char k_alphabet[] = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";

size_t pk_base64_encode(const uint8_t *src, size_t len, char *dst, size_t cap)
{
    if (dst == NULL || cap == 0) return 0;
    dst[0] = '\0';
    size_t need = PK_BASE64_ENCODED_LEN(len);
    if (src == NULL || need + 1 > cap) return 0;
    size_t out = 0;
    for (size_t i = 0; i < len; i += 3) {
        uint32_t chunk = (uint32_t)src[i] << 16;
        if (i + 1 < len) chunk |= (uint32_t)src[i + 1] << 8;
        if (i + 2 < len) chunk |= src[i + 2];
        dst[out++] = k_alphabet[(chunk >> 18) & 0x3F];
        dst[out++] = k_alphabet[(chunk >> 12) & 0x3F];
        dst[out++] = i + 1 < len ? k_alphabet[(chunk >> 6) & 0x3F] : '=';
        dst[out++] = i + 2 < len ? k_alphabet[chunk & 0x3F] : '=';
    }
    dst[out] = '\0';
    return out;
}

static int value_of(char c)
{
    if (c >= 'A' && c <= 'Z') return c - 'A';
    if (c >= 'a' && c <= 'z') return c - 'a' + 26;
    if (c >= '0' && c <= '9') return c - '0' + 52;
    if (c == '+') return 62;
    if (c == '/') return 63;
    return -1;
}

bool pk_base64_decode_strict(const char *src, size_t len, uint8_t *dst, size_t cap, size_t *out_len)
{
    if (out_len) *out_len = 0;
    if (src == NULL || dst == NULL || len % 4 != 0) return false;
    size_t out = 0;
    for (size_t i = 0; i < len; i += 4) {
        bool last = i + 4 == len;
        int a = value_of(src[i]);
        int b = value_of(src[i + 1]);
        int pad = 0;
        int c = 0;
        int d = 0;
        if (src[i + 3] == '=') {
            if (!last) return false;
            pad = src[i + 2] == '=' ? 2 : 1;
        }
        if (pad < 2) c = value_of(src[i + 2]);
        if (pad < 1) d = value_of(src[i + 3]);
        if (a < 0 || b < 0 || c < 0 || d < 0) return false;
        // The bits an encoder leaves at zero behind the last byte.
        if ((pad == 2 && (b & 0x0F)) || (pad == 1 && (c & 0x03))) return false;
        uint32_t chunk = ((uint32_t)a << 18) | ((uint32_t)b << 12) | ((uint32_t)c << 6) | (uint32_t)d;
        size_t bytes = (size_t)(3 - pad);
        if (out + bytes > cap) return false;
        dst[out++] = (uint8_t)(chunk >> 16);
        if (bytes > 1) dst[out++] = (uint8_t)(chunk >> 8);
        if (bytes > 2) dst[out++] = (uint8_t)chunk;
    }
    if (out_len) *out_len = out;
    return true;
}
