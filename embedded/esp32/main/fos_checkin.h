/*
 * The cloud check-in of a board without PSRAM (docs/cloud-frames.md "A board
 * without PSRAM"): an ESP32-C3 or a classic ESP32, which the cloud draws for.
 *
 * Such a board does its TLS on the internal heap, which holds one session at
 * a time: its picture pull, its settings pull, an update's downloads and the
 * management WebSocket take turns. The socket is not kept open. After a pass
 * (the pull done) the render task opens it, the hub delivers what it queued,
 * and once that is through the board says when it is back (the `sleep`
 * message, reason "checkin") and closes it. Before the next pass's pulls an
 * open session is closed first. A pass that ends in a deep sleep checks in
 * every time: its wake is the only chance, and its sleep is announced on that
 * socket.
 *
 * Pure rules, host-tested (tests/test_fos_checkin.c); the socket, the clock
 * and the turns are fos_cloud.c's.
 */
#pragma once

#include <stdbool.h>
#include <stddef.h>
#include <stdint.h>

/* At most one check-in a minute while the board stays awake: a press or a
 * tap is a pass too, and each would otherwise open a session. */
#define FOS_CHECKIN_GAP_US (60LL * 1000000LL)
/* A session that has not delivered its queue by then closes anyway: the next
 * pass's pull must not wait on a hub that does not answer. */
#define FOS_CHECKIN_BUDGET_US (30LL * 1000000LL)
/* How long a pass waits for a check-in it closes to be gone before its
 * pulls: the client's stop, a lwIP close. */
#define FOS_CHECKIN_CLOSE_WAIT_MS 3000
/* A verb that asks for a render (a switch, `render`) starts the next pass
 * while the session may have more queued behind it: the pass lets the queue
 * finish first, this long at most, so its pull draws after all of it. Nothing
 * in that queue waits for the render task on a board the cloud draws for. */
#define FOS_CHECKIN_FINISH_WAIT_MS 5000
/* After the queue is through (or the `ready` frame, with nothing queued),
 * this much quiet before the socket closes: a verb the owner sends while it
 * is open lands in this session. */
#define FOS_CHECKIN_SETTLE_US (1500LL * 1000LL)

/* Internal-RAM floors for dialing on such a board, in place of the PSRAM
 * board's (fos_cloud.h): the client's 10 KB task stack and 2 x 4 KB buffers,
 * and mbedTLS on this heap, whose records take up to 16 KB in one block
 * (CONFIG_MBEDTLS_SSL_IN_CONTENT_LEN). A starting point, not a measurement:
 * a classic ESP32 driving a 7.5" B idled at ~73 KB free, ~37 KB in one block,
 * and pulled over HTTPS steadily (#1217). Measure on a board and correct
 * these, with docs/esp32-memory.md. */
#define FOS_CHECKIN_MIN_INTERNAL_FREE (48 * 1024)
#define FOS_CHECKIN_MIN_INTERNAL_BLOCK (20 * 1024)

typedef enum {
    FOS_CHECKIN_WAITING = 0,
    FOS_CHECKIN_DRAINED,
    FOS_CHECKIN_TIMED_OUT,
} fos_checkin_progress_t;

/* Whether a pass that does not end in a deep sleep opens a session:
 * `last_end_us` is when the last one closed (negative: none since the boot),
 * `input_held` whether someone is pressing or tapping (the session waits for
 * the hold to end, as the other chores do). */
bool fos_checkin_due(int64_t now_us, int64_t last_end_us, bool input_held);

/* Whether a session has handled everything the hub said it queued (and
 * anything since) with no answer still owed; `pending` negative: no `ready`
 * frame yet. */
bool fos_checkin_queue_through(int pending, int dispatched, bool busy);

/* How far an open session is: `ready` the hub's ready frame came,
 * `pending` the verbs it said it queued (negative: not known yet),
 * `dispatched` how many have been handled, `busy` work this session owes an
 * answer to (a scene payload's ack, an asset reply), `opened_us` when the
 * session was asked for, `last_verb_us` when `ready` or the last verb came. */
fos_checkin_progress_t fos_checkin_progress(bool ready, int pending, int dispatched, bool busy,
                                            int64_t now_us, int64_t opened_us, int64_t last_verb_us);

/* The `wake_in_seconds` a closing session announces: when the next one is,
 * the pass's wait but never under the gap (the hub refuses under 1 s). */
uint32_t fos_checkin_back_in_seconds(uint32_t wait_seconds);

/* Whether the WebSocket may dial with this much memory: a PSRAM board by
 * its PSRAM and internal floors, a board without by the internal floors
 * above alone. */
bool fos_checkin_dial_memory_ok(bool in_turns, size_t free_internal, size_t largest_internal,
                                size_t free_psram, size_t psram_floor, size_t internal_floor,
                                size_t block_floor);
