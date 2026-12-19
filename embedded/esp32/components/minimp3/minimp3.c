/*
 * minimp3 (https://github.com/lieff/minimp3, by lieff), vendored unmodified
 * at commit 1e6bba12c4 (2026-12-18): minimp3.h is upstream's file, byte for
 * byte; this file is where its implementation is compiled, once. CC0 1.0
 * (LICENSE here and docs/licenses/minimp3/LICENSE).
 *
 * The ESP32's MP3 decoder (docs/audio.md "ESP32"): MPEG-1, 2 and 2.5, layers
 * 1 to 3, into 16-bit PCM. No SIMD on Xtensa or RISC-V: the plain C paths.
 */
#define MINIMP3_IMPLEMENTATION
#define MINIMP3_NO_SIMD
#include "minimp3.h"
