/* What the image holds deflated, inflated by the ROM's tinfl (docs/esp32-image-size.md). */
#pragma once

#include <stdbool.h>
#include <stddef.h>
#include <stdint.h>

/* A raw deflate stream from the image inflated whole into `out` (`out_len`
 * bytes, what it inflates to): the bytecode the image holds deflated
 * (runtime.nim `imageInflated`: the graph interpreter's files and the system
 * apps, docs/system-apps.md). The decompressor's state is in PSRAM for the
 * call. True when exactly `out_len` bytes came out. */
bool fos_inflate_image(const uint8_t *in, size_t in_len, uint8_t *out, size_t out_len);

/* The same into a block of PSRAM of its own, which the caller frees with
 * free(): NULL where there is no room, or the stream is not `out_len` bytes. */
uint8_t *fos_inflated_image(const uint8_t *in, size_t in_len, size_t out_len);
