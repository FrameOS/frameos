/* A video's packets from the ffmpeg that reads it to the ffmpeg that decodes
 * it (docs/audio.md "One read"): bytes from one pipe into another, held up
 * to a cap between them, on a thread of their own. The reading ffmpeg also
 * writes the video's sound, and a decoder whose frames wait for a render
 * stops reading: what is held here keeps the sound coming meanwhile. The
 * buffer starts at 1 MB and grows, doubled, to the cap, only when it fills.
 *
 * Plain C: no allocation but the buffer, no Nim, no log. */
#ifndef FOS_RELAY_H
#define FOS_RELAY_H

#include <stddef.h>

typedef struct fos_relay fos_relay_t;

/* Both fds become the relay's (closed by fos_relay_stop; `out_fd` also once
 * `in_fd` ended and everything held was written, which is the decoder's
 * end of input). NULL when there is no memory or thread for it, both
 * closed then too. */
fos_relay_t *fos_relay_start(int in_fd, int out_fd, size_t cap);

/* Bytes held now. */
size_t fos_relay_held(fos_relay_t *r);

/* Ended: its input at its end and all of it written, or its output gone. */
int fos_relay_done(fos_relay_t *r);

/* Stopped, its thread joined, its fds closed, freed. */
void fos_relay_stop(fos_relay_t *r);

#endif
