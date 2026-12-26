#ifndef FOS_PARTIAL_REFRESH_H
#define FOS_PARTIAL_REFRESH_H

/*
 * Whether an e-paper panel with a partial waveform takes this picture as a
 * partial update or a full refresh (fos_display_update), and how worn the
 * glass is (docs/realtime-rendering.md "Partial refresh on e-paper").
 *
 * A partial update moves only the pixels that differ between the panel's two
 * RAM planes, with no flash, and needs the picture on the glass to be known
 * exactly. Each pixel it moves stops a little short of black or white, and
 * the next move starts from there: a pixel's error grows with the times it
 * moved, and one that never moved has none. So the ghosts are counted where
 * they are: the pixels the partial updates flipped since the last full
 * refresh, per tile of FOS_GHOST_TILE pixels a side, a tile's depth being its
 * flips over its pixels (one flip of every pixel is 1.0, a page of text
 * turned about 0.2 in the text).
 *
 * The glass is due a full refresh when a quarter of its tiles are worn
 * (FOS_GHOST_WORN deep: a book on the reTerminal Sticky every fifth page, as
 * e-readers and the panel makers' "five or six partial updates" have it) or
 * when one tile is FOS_GHOST_DEEP deep (a digit rewritten in place, some 27
 * times on the Sticky's tap counter). A new scene, a picture that mostly
 * changed and an unknown glass are full refreshes anyway. A waveform that
 * leaves fewer ghosts than the panel's own partial update may stand more of
 * them: its `wear` (docs/epaper-waveforms.json, `tolerance` here)
 * multiplies both depths.
 *
 * That refresh is seconds in which a tap goes unanswered, so while someone is
 * tapping, or pictures come quickly (fos_pictures_fast: `input_recent` says
 * either), a deep tile waits for the idle frame (fos_display_park_if_idle) up
 * to twice as deep; a worn quarter does not wait, as an e-reader's page turn
 * does not. No count of updates flashes the glass, and no timer on a glass
 * with no ghosts, but for the one below.
 *
 * The voltages are the other wear, and no count of flips sees it: a glass
 * left with them on goes muddy by itself (the reTerminal Sticky's SSD2677:
 * darker stains in the white after 10 s of them, 2026-12-21; a muddy picture
 * after minutes of a progress bar on the pulse waveform, 2026-12-26), and
 * they stay on for as long as pictures keep coming, since a driver takes them
 * down only once nothing was drawn for a while. So where a driver says how
 * long they have been on in one stretch (`voltages_on_us`), a stretch of
 * FOS_VOLTAGES_ON_OWED_US owes the glass a full refresh, which takes them
 * down and draws the picture clean, whatever the tiles' wear. Owed, not
 * taken: a tap answered with a flash is the slow update a fast waveform was
 * picked to be rid of, so it waits for a quiet moment, FOS_VOLTAGES_QUIET_MS
 * with nothing drawn and nobody at the frame (the quiet a waveform's stock
 * refresh waits for: fos_display_stock_wait_ms), and it stays owed once the
 * voltages are down again, since that quiet takes them down and the glass
 * has had them all the same. A frame that never goes quiet (a progress bar,
 * somebody typing) gets it at FOS_VOLTAGES_ON_MOST_US, whoever is tapping:
 * in the place of the next update, or of the same picture when none comes
 * (fos_display_park_if_idle).
 *
 * A controller that keeps the picture (the IT8951) is not counted here: it
 * settles its own ghosts (GC16 after DU) and takes a full refresh after
 * FOS_PARTIAL_MAX_BEFORE_FULL of its partial updates (FOS_PARTIAL_MAX_WHILE_INPUT
 * while someone taps).
 *
 * Pure: no IDF, so main/tests/test_fos_partial_refresh.c runs it on the host.
 */

#include <stdbool.h>
#include <stddef.h>
#include <stdint.h>

/* A tile's side, in pixels: a few millimetres of glass, a glyph. */
#define FOS_GHOST_TILE 16
#define FOS_GHOST_TILE_PIXELS (FOS_GHOST_TILE * FOS_GHOST_TILE)
/* Depths in tenths of a flip per pixel. */
#define FOS_GHOST_WORN 10
#define FOS_GHOST_WORN_SHARE 4 /* one tile in this many is a worn glass */
#define FOS_GHOST_DEEP 160
/* The deepest a tolerance makes it: twice it (while someone taps) still fits
 * a tile's count, which stops at UINT16_MAX flips. */
#define FOS_GHOST_DEEP_MOST (65535u * 10 / FOS_GHOST_TILE_PIXELS / 2)
#define FOS_GHOST_TOLERANCE_MOST 8

#define FOS_PARTIAL_MAX_BEFORE_FULL 20
#define FOS_PARTIAL_MAX_WHILE_INPUT 120

/* The longest a glass has its voltages on in one stretch (the owner's
 * number, 2026-12-26), from when in it a full refresh is owed, and the quiet
 * that refresh waits for until then. */
#define FOS_VOLTAGES_ON_MOST_US (30 * 1000000LL)
#define FOS_VOLTAGES_ON_OWED_US (20 * 1000000LL)
#define FOS_VOLTAGES_QUIET_MS 1000
/* A stretch of `on_us` owes the glass a full refresh, in a quiet moment. */
bool fos_voltages_owed(int64_t on_us);
/* A stretch of `on_us` is over: the next thing on the glass is a full
 * refresh. */
bool fos_voltages_due(int64_t on_us);

/* The tiles of a 1-bit picture `row_bytes` wide and `rows` high. */
typedef struct {
    uint16_t *flips; /* per tile, row by row: pixels flipped since the last full refresh */
    size_t row_bytes;
    size_t rows;
    size_t cols;      /* tiles across */
    size_t tile_rows; /* tiles down */
    unsigned tolerance; /* how many times FOS_GHOST_WORN and FOS_GHOST_DEEP are worn: 1 (init) to FOS_GHOST_TOLERANCE_MOST */
} fos_ghost_t;

typedef struct {
    uint32_t deepest; /* the most worn tile's depth, tenths of a flip per pixel */
    uint32_t worn;    /* tiles FOS_GHOST_WORN deep or more, times the tolerance */
    uint32_t tiles;
    uint32_t deep;    /* the depth that is due: FOS_GHOST_DEEP times the tolerance */
} fos_ghost_wear_t;

/* How many tiles `fos_ghost_t.flips` needs. */
size_t fos_ghost_tiles(size_t row_bytes, size_t rows);
void fos_ghost_init(fos_ghost_t *ghost, uint16_t *flips, size_t row_bytes, size_t rows);
void fos_ghost_clear(fos_ghost_t *ghost);
/* The waveform's `wear` (0 or anything below 1 is 1): read by the next
 * fos_ghost_wear. */
void fos_ghost_set_tolerance(fos_ghost_t *ghost, int tolerance);
/* Counts what a partial update from `glass` to `next` flips; returns how many
 * bytes differ. */
size_t fos_ghost_add(fos_ghost_t *ghost, const uint8_t *glass, const uint8_t *next);
/* The same where the update does not put `next` on the glass as it is:
 * `drawn` says what it leaves there for a byte that changes (its byte `byte`
 * of row `row`), as the SSD2677's grey partial halftones its greys while
 * pictures come quickly (fos_ssd2677_grey_drawn). */
size_t fos_ghost_add_drawn(fos_ghost_t *ghost, const uint8_t *glass, const uint8_t *next,
                           uint8_t (*drawn)(uint8_t was, uint8_t now, size_t byte, size_t row));
void fos_ghost_wear(const fos_ghost_t *ghost, fos_ghost_wear_t *wear);
/* Worn enough for a full refresh. */
bool fos_ghost_due(const fos_ghost_wear_t *wear);

typedef enum {
    FOS_REFRESH_PARTIAL = 0,
    FOS_REFRESH_FULL_UNSUPPORTED, /* no partial waveform, or the glass is not known */
    FOS_REFRESH_FULL_NEW_SCENE,
    FOS_REFRESH_FULL_CHANGED,     /* half the picture or more changed */
    FOS_REFRESH_FULL_GHOSTS,      /* worn (fos_ghost_due), or a controller's count ran out */
    FOS_REFRESH_FULL_VOLTAGES,    /* the voltages on for FOS_VOLTAGES_ON_MOST_US (fos_voltages_due) */
} fos_refresh_kind_t;

typedef struct {
    bool supported;    /* the panel has a partial waveform */
    bool glass_known;  /* the bytes on the glass are held in memory */
    bool same_scene;   /* the scene the last picture on the glass came from */
    bool input_recent; /* someone is tapping */
    /* With this update counted: the tiles' wear, or for a controller that
     * keeps the picture (`counted` false) its partial updates since the last
     * full refresh. */
    bool counted;
    fos_ghost_wear_t wear;
    uint32_t partials_since_full;
    size_t changed_bytes;
    size_t total_bytes;
    /* The controller keeps the picture and settles its own ghosts (the
     * IT8951): while someone taps, any change goes up as one DU, however big
     * (greys as a halftone, settled when the tapping stops), not a GC16 of the
     * whole panel that flashes for 580 ms. */
    bool controller_keeps;
    /* How long the glass's voltages have been on in one stretch; 0 while
     * they are off and where no driver says. */
    int64_t voltages_on_us;
} fos_partial_refresh_input_t;

fos_refresh_kind_t fos_partial_refresh_kind(const fos_partial_refresh_input_t *input);

#endif
