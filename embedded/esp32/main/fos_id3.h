/*
 * An MP3's ID3v2 tag (docs/audio.md "ESP32"): how long it is, so the decoder
 * passes over it (a tag with a cover is hundreds of kilobytes, and none of it
 * is sound), and the title, artist and album its text frames say, as UTF-8.
 * Versions 2.2 to 2.4, every text encoding they have (Latin-1, UTF-16 with
 * and without its byte order mark, UTF-8), the unsynchronisation of 2.3 (the
 * whole tag) and 2.4 (each frame), an extended header passed over. ID3v1 (128
 * bytes at the end of a file) is not read: a stream has no end to read it at.
 *
 * Pure C, no allocation: tests/test_fos_id3.c.
 */
#pragma once

#include <stdbool.h>
#include <stddef.h>
#include <stdint.h>

#define FOS_ID3_HEADER_BYTES 10
#define FOS_ID3_TEXT_MAX 128

typedef struct {
    char title[FOS_ID3_TEXT_MAX];
    char artist[FOS_ID3_TEXT_MAX];
    char album[FOS_ID3_TEXT_MAX];
} fos_id3_info_t;

/* The whole tag's length (header, frames and a 2.4 footer) when `data`
 * starts with an ID3v2 header; 0 when it does not, or when fewer than
 * FOS_ID3_HEADER_BYTES are there to tell. */
uint32_t fos_id3_tag_len(const uint8_t *data, size_t len);

/* The text frames of a tag's first `len` bytes (the tag may go on past
 * them: a frame cut off is left out). `out` is cleared first. True when any
 * of the three was found. */
bool fos_id3_read(const uint8_t *tag, size_t len, fos_id3_info_t *out);
