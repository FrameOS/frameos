/* What fos_dispatch.c asks of its host. Apart from fos_dispatch.h because the
 * Nim compiler writes the definitions (frameos/event_loop.nim), with its own
 * names for the same types. `ctx` is what the call was given. */
#pragma once

#include "fos_dispatch.h"

/* A text of the event at the gate; NULL when it has none. */
const char *fos_dispatch_text(void *ctx, int field);
/* A number of it; -1 when it has none. */
ptrdiff_t fos_dispatch_number(void *ctx, int field);
/* Whether the frame's event map makes it `screenLock`. */
bool fos_dispatch_unlocks(void *ctx);
