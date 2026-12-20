/*
 * minimp3 (https://github.com/lieff/minimp3, by lieff), vendored unmodified
 * at commit 1e6bba12c4 (2026-12-18): minimp3.h is upstream's file, byte for
 * byte; this file is where its implementation is compiled, once, with the
 * one thing FrameOS adds beside it (fos_mp3.h: decoding a stream as its bytes
 * come, which needs minimp3's own header readers). CC0 1.0 (LICENSE here and
 * docs/licenses/minimp3/LICENSE).
 *
 * The ESP32's MP3 decoder (docs/audio.md "ESP32"): MPEG-1, 2 and 2.5 Layer
 * III, into 16-bit PCM. No SIMD on Xtensa or RISC-V: the plain C paths. No
 * layers I and II (MP1, MP2: 1.5 KB of flash, and not one station of Radio
 * Browser's directory sends either): the player refuses such a stream by its
 * frame header.
 */
#define MINIMP3_IMPLEMENTATION
#define MINIMP3_NO_SIMD
#define MINIMP3_ONLY_MP3
#include "minimp3.h"
#include "fos_mp3.h"

/* ---- FrameOS (fos_mp3.h): the player's window of a stream ---- */

/* Whether the window starts with a frame not all in it yet.
 * mp3dec_decode_frame needs the frame whole and the next one's header (or
 * the frame alone, filling the window); short of that it takes the window
 * for something else, forgets the bit reservoir the next frame decodes
 * against, and says every byte of it is to be skipped. False where the
 * window starts with no frame header, or one whose length its header does
 * not say (free format): the decoder looks. */
static int frame_short(const mp3dec_t *dec, const uint8_t *mp3, size_t len)
{
    if (len < HDR_SIZE) return 1;
    if (!hdr_valid(mp3)) return 0;
    int size = hdr_frame_bytes(mp3, dec->free_format_bytes) + hdr_padding(mp3);
    return size > HDR_SIZE && (size_t)size != len && (size_t)size + HDR_SIZE > len;
}

int fos_mp3_take(mp3dec_t *dec, uint8_t *in, size_t *len, bool more, int16_t *pcm, mp3dec_frame_info_t *info)
{
    memset(info, 0, sizeof(*info));
    if (*len == 0 || (more && frame_short(dec, in, *len))) return -1;
    int samples = mp3dec_decode_frame(dec, in, (int)*len, pcm, info);
    if (info->layer == 0) {
        /* No frame in it (minimp3 sets no layer and says all of it is to be
         * skipped): more may make one whole (a frame behind something that
         * is no sound); without, none of it is sound. */
        if (more) return -1;
        *len = 0;
        return 0;
    }
    memmove(in, in + info->frame_bytes, *len - (size_t)info->frame_bytes);
    *len -= (size_t)info->frame_bytes;
    return samples;
}
