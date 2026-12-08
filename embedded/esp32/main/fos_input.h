#pragma once

/* An input event the firmware's own devices made, as values (fos_input_t,
 * components/frameos_nim/include/frameos_nim.h): what the touch panel, the
 * keys and a Bluetooth keyboard or mouse hand to fos_events_dispatch_input.
 * JSON is written of it only where it leaves the render task: the next render
 * pull of a board its plane renders for (fos_render_relay.c,
 * docs/server-rendering.md), or the render task's queue for one made on
 * another task. Pure and IDF-free, host-tested
 * by main/tests/test_fos_input.c. */

#include <stddef.h>

#include "fos_events_gen.h"
#include "frameos_nim.h"

/* The contract's name of the event (`pointerMove`, `gpio`, ...); NULL for an
 * id that is none of the contract's. */
const char *fos_input_name(const fos_input_t *input);

/* The event's payload as the frame's producers have always written it
 * (docs/events.md: a touch's wire position, `pointerId`, `pointerType`,
 * `button`, `buttons`, `atMs` and `points`; a key's `linuxCode`; a button's
 * `pin`, `label`, `role`, `level`, `action`), into `buf`
 * (NUL-terminated). Its length, or -1 when it did not fit. */
/* Room enough for any of them: a move's 32 positions included. */
#define FOS_INPUT_JSON_MAX (256 + 12 * FOS_INPUT_TRAIL_MAX)

int fos_input_json(const fos_input_t *input, char *buf, size_t len);
