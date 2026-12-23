/* What fos_ui_events.c asks of its host: a string, a list, or a handler in an
 * app's JavaScript. Apart from fos_ui_events.h because the Nim compiler writes
 * the definitions (ui/events.nim), with its own names for the same types. */
#pragma once

#include "fos_ui_events.h"

/* A pointer handler of the UI's last render, number `handler`, on the element
 * at `region`: the event as it came, and where in the element it landed
 * (`hit`: localX, localY, width, height). */
void fos_ui_host_call(fos_ui_target_t *t, const fos_ui_event_t *e, fos_int handler, fos_int region,
                      const float hit[4]);
/* An element pressed as a tap at lx, ly (the UI's pixels) would run its tap
 * handler: `key` in its event when a key pressed it (the ring's Enter), ""
 * for a touch (`uiAction`). */
void fos_ui_host_tap(fos_ui_target_t *t, fos_int handler, fos_int region, float lx, float ly, const char *key);
/* The box at `region` scrolled: its onScroll hears where to. `unheard`: only
 * when it is not where it last heard. */
void fos_ui_host_scrolled(fos_ui_target_t *t, fos_int region, bool unheard);
/* The elements under lx, ly (fos_ui_under) are the ones hovered from now on
 * (the ones pressed, with `active`). */
void fos_ui_host_over(fos_ui_target_t *t, float lx, float ly, bool active);
/* How far the box at `key` is scrolled, and that set. */
void fos_ui_host_scroll(const fos_ui_input_t *in, fos_int key, float at[2]);
void fos_ui_host_scroll_to(fos_ui_input_t *in, fos_int key, float x, float y);
/* The focused field's onKeyDown hears `key`. */
void fos_ui_host_key(fos_ui_target_t *t, const char *key);
/* The start of the character after (before) byte `at` of the field's text. */
fos_int fos_ui_host_step(const fos_ui_input_t *in, fos_int at, bool forward);
/* What a key of the keyboard on the screen holds on `page`: how many forms
 * its held row has, 256 more when the first is a symbol drawn in its corner. */
int fos_ui_host_forms(fos_int code, int page);

/* What only the host can do to a field's text and the like. */
enum {
    FOS_UI_DO_TEXT_INPUT, /* the event's text typed at the caret */
    FOS_UI_DO_KEY_EVENT,  /* the focused field's onKeyDown hears the event */
    FOS_UI_DO_ERASE,      /* backspace; delete with `arg` */
    FOS_UI_DO_NEWLINE,
    FOS_UI_DO_TYPE,       /* the key `arg` of the keyboard on the screen typed */
    FOS_UI_DO_ACCENT,     /* form `arg` of the held key typed */
    FOS_UI_DO_COPY,       /* cut with `arg` */
    FOS_UI_DO_PASTE,
    FOS_UI_DO_OPTION,     /* option `arg` of the open <select> picked */
    FOS_UI_DO_LINK,       /* the link at key `arg` opened: true when its QR code goes up for it */
    FOS_UI_DO_FOCUS_TEXT, /* the text of the field at key `arg` is the input's */
};
bool fos_ui_host_do(fos_ui_target_t *t, int what, fos_int arg, const fos_ui_event_t *e);
