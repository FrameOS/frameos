// The FrameOS Cloud link of a Pico (docs/cloud-frames.md, embedded/pico
// README "FrameOS Cloud"): the board enrolls with a claim token and a key it
// makes itself, pulls its picture from the cloud with the token enrollment
// gave it, and checks in over the management WebSocket after a pass.
//
// The socket is a check-in, not a standing connection, as on an ESP32
// without PSRAM ("A board without PSRAM"; the rules are that board's,
// ../esp32/main/fos_checkin.c): the heap holds one TLS session, and a frame
// on cells is off between passes anyway. After its pull the board dials,
// answers the challenge, takes what the hub queued for it, sends its log,
// says when it is back and closes.
//
// What is said on the link is pk_cloud_session.c, what is kept pk_cloud_store.c,
// the socket pk_ws.c. Here are the clock and the turns.
#ifndef PK_CLOUD_H
#define PK_CLOUD_H

#include <stdbool.h>
#include <stdint.h>

#include "pk_cloud_session.h"

// The board holds an identity a provider gave it.
bool pk_cloud_enrolled(void);
// Its picture comes from the cloud: enrolled, and no backend set on the
// board (one that is owns what it shows).
bool pk_cloud_renders(void);
// What the board says of itself, from its config and its panel.
void pk_cloud_device(pk_cloud_device_t *device);

// Spends a waiting claim token once Wi-Fi is up, again after a while when
// the provider did not decide. True when something changed (enrolled, or the
// token is dead): the next pass should not wait.
bool pk_cloud_enroll_poll(void);

typedef struct {
    bool ran;    // a session was dialed
    bool render; // a verb asked for a new picture: the next pass is now
    bool reboot;
} pk_cloud_checkin_t;

// Whether a pass that stays awake checks in (at most once a minute).
bool pk_cloud_checkin_due(void);
// One check-in. `render_in_seconds` is when the next pass is; `power_off`
// that the board cuts its power until then, with `always` saying whether
// that is its setting or its cells. Blocks, turning pk_poll(), for a few
// seconds (fos_checkin.h's budget at most).
pk_cloud_checkin_t pk_cloud_checkin(uint32_t render_in_seconds, bool power_off, bool always);

// For the console and the status document.
bool pk_cloud_session_open(void);
// A request of the link is under way (an enrollment, a check-in): what a
// console line may not change under it.
bool pk_cloud_busy(void);
const char *pk_cloud_error(void);

#endif // PK_CLOUD_H
