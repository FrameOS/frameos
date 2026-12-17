/* What fos_input_state.c asks of its host. Apart from fos_input_state.h because
 * the Nim compiler writes the definitions (frameos/input_state.nim), with its
 * own names for the same types. */
#pragma once

#include "fos_input_state.h"

/* `ctx` is what the call was given. */
void fos_input_emit(void *ctx, const fos_input_event_t *event);
/* Whether a rule of the event maps binds `action` of this key. */
bool fos_input_bound(void *ctx, int pin, const char *label, const char *role, const char *action);
/* Whether the keyboard on the screen is under (x, y). */
bool fos_input_on_keyboard(void *ctx, int x, int y);
/* Whether (x, y) is inside a round screen's circle, `inset` in from its rim. */
bool fos_input_inside_round(int width, int height, int x, int y, int inset);
/* What a key means under the frame's keyboard layout. */
const char *fos_input_key_text(void *ctx, const char *code, bool shift, bool caps_lock, bool alt_gr);
