// A WebSocket client over lwIP: the socket under the cloud link's check-in
// (pk_cloud.c). The protocol itself is pk_ws_frame.c; here is the dial, the
// TLS session (pk_http.c's config: the same roots, the same hostname check)
// and the bytes in and out.
//
// One socket at a time, and never beside an HTTP request: the board's heap
// holds one TLS session. Everything but the receive callback runs from the
// main loop; a message is read where it arrived and handled when the caller
// asks for it.
#ifndef PK_WS_H
#define PK_WS_H

#include <stdbool.h>
#include <stddef.h>
#include <stdint.h>

#include "pk_ws_frame.h"

// Dials `url` (wss://, or ws:// where the link's rule allowed it) and
// upgrades, turning pk_poll() while it waits. `max_message` is the longest
// message kept whole. False when no socket came of it: `*http_status` is
// then the status the upgrade was refused with (401, 403, 502...), 0 when
// there was no answer at all.
bool pk_ws_open(const char *url, const char *bearer, size_t max_message, uint32_t timeout_ms,
                int *http_status);
// The socket is up and neither side has closed it.
bool pk_ws_is_open(void);
// One text message. False when it could not be handed to the socket.
bool pk_ws_send(const char *text, size_t len);
// The next message the provider sent (pings are answered here and never
// seen), valid until pk_ws_pop().
bool pk_ws_next(pk_ws_message_t *message);
void pk_ws_pop(void);
// The code the provider closed with: 0 while it has not, 1005 for a close
// with none, 1006 for a connection that just went away.
int pk_ws_closed_with(void);
// Says goodbye (1000), waits up to `wait_ms` for the provider's own close,
// and lets the socket and its memory go. Safe when nothing is open.
void pk_ws_close(uint32_t wait_ms);

#endif // PK_WS_H
