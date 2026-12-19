/*
 * Drawing straight into a packed panel buffer, without Nim or pixie: the
 * 5x7 font and the rectangles behind the boot/portal status screen
 * (fos_status_screen.c) and the local network access code the render task draws over a
 * render for the panel only (fos_client.c, docs/lan-access.md).
 *
 * A surface is a packed buffer in PANEL orientation (what the packers write
 * and the driver sends) plus the frame's rotation; every coordinate below is
 * in SCENE orientation and lands where the packers would have put that scene
 * pixel (embedded_main.nim panelCoords, fos_http.c's BMP rows), so text
 * reads upright on a rotated frame.
 *
 * Plain C over the buffer: main/tests/test_fos_panel_draw.c checks every
 * pixel format and rotation on a laptop, including that a saved box comes
 * back byte for byte.
 */
#pragma once

#include <stdbool.h>
#include <stddef.h>
#include <stdint.h>

#include "frameos_display.h"

#ifdef __cplusplus
extern "C" {
#endif

typedef struct {
    uint8_t *buf;
    int width;  /* panel pixels: the packed buffer's own geometry */
    int height;
    fos_pixel_format_t format;
    int rotate; /* 0 / 90 / 180 / 270 */
    bool round; /* only the inscribed circle shows (fos_display_round) */
} fos_panel_surface_t;

int fos_panel_scene_width(const fos_panel_surface_t *s);
int fos_panel_scene_height(const fos_panel_surface_t *s);

/* The byte a whole buffer is memset to for white. */
uint8_t fos_panel_white_fill(fos_pixel_format_t format);

void fos_panel_fill_rect(const fos_panel_surface_t *s, int x, int y, int w, int h, bool black);
int fos_panel_text_width(const char *text, int scale);
/* The largest scale (at most `scale`) at which `text` fits in `avail` px. */
int fos_panel_fit_scale(const char *text, int scale, int avail);
/* Black 5x7 glyphs, `scale` px per font pixel; unknown characters (and
 * spaces) advance without ink. */
void fos_panel_draw_text(const fos_panel_surface_t *s, const char *text, int x, int y, int scale);

/* The local network access code's box: centred, white, a black border, a title line
 * (dropped when it cannot fit, on a tiny panel) and the digits as large as
 * the panel allows. */
typedef struct {
    int x, y, w, h;     /* scene coordinates */
    int px, py, pw, ph; /* the same rectangle on the panel */
    int pad;
    int gap;
    int title_scale;    /* 0 = no title */
    int digit_scale;
} fos_panel_code_box_t;

bool fos_panel_code_box(const fos_panel_surface_t *s, const char *title, size_t code_len,
                        fos_panel_code_box_t *box);

/* The packed bytes under the box (whole bytes per row, both planes of a
 * two-plane format), for taking the code out again before anything reads
 * the buffer as an image: copied into `buf` (`restore` false) or from it
 * back onto the panel (`restore` true). Returns how many bytes that is; a
 * NULL `buf` only counts them. */
size_t fos_panel_box_copy(const fos_panel_surface_t *s, const fos_panel_code_box_t *box,
                          uint8_t *buf, bool restore);

void fos_panel_draw_code(const fos_panel_surface_t *s, const fos_panel_code_box_t *box,
                         const char *title, const char *code);

/* A notice: a few lines of text in a white box with a black border across
 * the bottom of the scene (the voice chat's transcript and reply,
 * docs/voice-chat.md). `text` is word-wrapped at the largest scale (at most
 * `scale`, at least 1) that fits `max_lines` lines; a `\n` starts a new line.
 * The same box struct and fos_panel_box_copy as the code box: `title_scale`
 * is the text scale, `digit_scale` the line count. False when nothing fits. */
#define FOS_PANEL_NOTICE_MAX_LINES 8
bool fos_panel_notice_box(const fos_panel_surface_t *s, const char *text, int scale, int max_lines,
                          fos_panel_code_box_t *box);
void fos_panel_draw_notice(const fos_panel_surface_t *s, const fos_panel_code_box_t *box,
                           const char *text);
/* Whether the panel pixel (px, py) is under the box: what a tap on the
 * notice is tested against (fos_client_notice_takes), in panel pixels, as the
 * touch wire scales to, so no rotation is involved. */
bool fos_panel_box_hit(const fos_panel_code_box_t *box, int px, int py);

/* The deep sleep mark: a crescent moon with a "z", black on a white tile
 * with a black border, in the scene's top-right corner, sized to the
 * panel's shorter side (32 px on a 480 px one). Drawn over the last picture
 * as a frame goes to sleep (fos_client.c), so someone at the frame sees it
 * is asleep, not frozen; the first render after the wake draws over it.
 * Fills `box` (may be NULL) with where it went. False when the surface is
 * too small for it. */
bool fos_panel_draw_sleep_mark(const fos_panel_surface_t *s, fos_panel_code_box_t *box);
/* The same tile while a sleeping frame wakes to a tap or a key: a loading
 * ring of eight dots, `frame` the leading one (any int, taken mod 8), drawn
 * over the moon until the scene's first picture (fos_client.c, once: every
 * partial update after a deep sleep greys the picture around it). Same placement and
 * size as the sleep mark; false when that does not fit. */
bool fos_panel_draw_wake_mark(const fos_panel_surface_t *s, int frame, fos_panel_code_box_t *box);
/* Where those marks go, without drawing: the tile's box, `px`..`ph` its
 * rectangle on the panel (for fos_panel_box_copy and a partial update). */
bool fos_panel_mark_box(const fos_panel_surface_t *s, fos_panel_code_box_t *box);

/* The recording mark (docs/audio.md "Privacy"): while a scene records, a red
 * dot in a white ring in the scene's top right, as a Pi draws it (the dot's
 * radius a 48th of the shorter side, 6 px at least; its centre 2.4 radii
 * from both edges). Red where the panel has a red (RGB565, the 7-color and
 * Spectra 6 palettes, BWYR, a red accent plane), black elsewhere. Drawn over
 * a finished render for the panel only (fos_client.c), and `box` is the
 * ring's square, for fos_panel_box_copy. False when it does not fit. */
bool fos_panel_draw_record_mark(const fos_panel_surface_t *s, fos_panel_code_box_t *box);
/* Its box without drawing it (for the copy of what lies under it). */
bool fos_panel_record_mark_box(const fos_panel_surface_t *s, fos_panel_code_box_t *box);

/* What the panel does when the microphone opens or shuts (a recording, the
 * voice chat): the mark is drawn over every render while it hears, and
 * besides that only where putting it on the glass is cheap. */
typedef enum {
    FOS_MARK_KEEP = 0,     /* nothing now: the glass is right, or the next render brings it */
    FOS_MARK_SHOW,         /* the last image again with the mark (an LCD, a partial e-paper) */
    FOS_MARK_CLEAR_REPAINT, /* the last image again without it */
    FOS_MARK_CLEAR_RENDER, /* a render: it is on a glass that refreshes whole */
} fos_mark_step_t;
/* `hearing`: the microphone is open. `on_glass`: the panel shows the mark.
 * `cheap`: the panel puts a picture up quickly (fos_display_fast, or an
 * e-paper with a partial update). A glass that refreshes whole and slowly
 * gets no refresh for the mark alone (it comes with the scene's next render,
 * the LED says the microphone is on meanwhile), but once it shows it, one
 * render takes it away: never left up after the microphone shuts. */
fos_mark_step_t fos_record_mark_step(bool hearing, bool on_glass, bool cheap);

#ifdef __cplusplus
}
#endif
