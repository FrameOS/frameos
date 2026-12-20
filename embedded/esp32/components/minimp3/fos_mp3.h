/* What FrameOS adds to minimp3 (minimp3.c, beside its implementation):
 * decoding a stream as its bytes come (main/fos_audio_player.c). Pure: host
 * tested by main/tests/test_fos_mp3.c. */
#ifndef FOS_MP3_H
#define FOS_MP3_H

#include <stdbool.h>
#include <stddef.h>
#include <stdint.h>

#include "minimp3.h"

/* The next frame of the window `in` (its `len` bytes) decoded into `pcm`,
 * its bytes taken off the window's front: its samples a channel, 0 for a
 * frame with none (its bit reservoir still filling) or bytes that are no
 * frame, dropped (`info->layer` 0); -1 to wait for `more` bytes, with
 * nothing taken. `more`: bytes still to come and room in the window for
 * them. A frame of another layer is taken and said (`info->layer`), not
 * decoded (Layer III alone, minimp3.c). */
int fos_mp3_take(mp3dec_t *dec, uint8_t *in, size_t *len, bool more, int16_t *pcm, mp3dec_frame_info_t *info);

#endif
