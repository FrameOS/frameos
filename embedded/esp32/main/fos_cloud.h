/*
 * Cloud-managed frame client (docs/cloud-frames.md).
 *
 * Enrollment flow A: when the config holds cloud_url + claim_token and Wi-Fi
 * is connected, POST {cloud_url}/api/frames/enroll with a device-generated
 * Ed25519 public key. On success the access token / frame id / ws_path are
 * persisted in NVS and the single-use claim token is erased. A permanent
 * rejection (400, e.g. invalid_claim_token) also erases the claim token —
 * the token is dead after one use, success or failure — and the state is
 * surfaced as "error" until a fresh token is provisioned.
 *
 * Flow B: the frame page's link code (fos_cloud_link_start below). The
 * owner's approval of the device flow gives a Bearer token, the frame
 * enrolls with it in place of a claim token, and that token is the access
 * token from then on.
 *
 * NVS keys (namespace "frameos", all managed here, never printed):
 *   cloud_sk    32-byte Ed25519 seed (blob)
 *   cloud_token opaque bearer access token
 *   cloud_fid   provider frame id
 *   cloud_ws    management WebSocket path (e.g. /api/frames/ws)
 *   cloud_wsurl optional full ws(s):// WebSocket URL from enrollment,
 *               used instead of cloud_url + cloud_ws when present (dev
 *               providers whose frame hub is a separate port); held to
 *               the same transport rule as cloud_url
 *
 * When enrolled and the firmware is built with esp_websocket_client, the
 * management WebSocket session (hello / challenge / auth / ready) runs with
 * the small allowlisted verb set. Documented verbs outside the esp32 profile
 * (set_schedule, set_settings, get_logs, get_metrics,
 * notify_update_available) are acked `unsupported_verb`; anything not in the
 * protocol at all is acked `unknown_verb`. Redials use jittered exponential
 * backoff (5 s → 5 min) and three consecutive authentication rejections
 * demote the device back to standalone, keeping the device key and the last
 * pushed scenes.
 */
#pragma once

#include "cJSON.h"

#include <stdbool.h>
#include <stddef.h>
#include <stdint.h>
#include "esp_err.h"

typedef enum {
    FOS_CLOUD_NONE = 0,  /* no cloud provider configured */
    FOS_CLOUD_PENDING,   /* claim token stored, enrollment not yet succeeded */
    FOS_CLOUD_ENROLLED,  /* access token + keypair persisted */
    FOS_CLOUD_ERROR,     /* enrollment permanently failed (claim token dead) */
} fos_cloud_state_t;

/* Load the stored link state, arm the private-network policy, and start the
 * background enrollment/WS task when there is something for it to do
 * (enrolled, a claim token stored, or the cloud's scenes still resident).
 * Called at boot, and again whenever cloud_url or claim_token is set (the
 * console's `set`, USB provisioning): a frame that was never on the cloud
 * runs no task until then. */
esp_err_t fos_cloud_start(void);

/* Read the stored link (the access token, the frame id, the socket path) out
 * of NVS and set the state from it, once: no task, no network, no scene
 * store. app_main calls it right after the config, before the buttons, so a
 * key held to wake the chip finds the frame enrolled: voice chat's
 * plane check (fos_voice.c) and fos_cloud_api_access answer from it, and
 * fos_cloud_start runs seconds later, after the panel and the runtime.
 * Before it, an enrolled frame looked unlinked for those seconds, and a voice
 * hold that woke it was refused ("Voice chat needs a backend or FrameOS
 * Cloud"), where a backend's fields come with the config. */
void fos_cloud_load_stored(void);

#define FOS_CLOUD_TOKEN_LEN 256

/* Internal-RAM floors for STARTING a management WebSocket session (the
 * mbedTLS side lives in PSRAM; these pay for the client's task stack, lwIP's
 * socket and pbufs). Measured against heap_caps_get_free_size(MALLOC_CAP_INTERNAL),
 * i.e. INCLUDING the DMA reserve pool — see fos_mem.h. Shared with the
 * console's `status` line and mirrored by frontend/src/utils/frameMemory.ts;
 * change all three together. */
#define FOS_CLOUD_WS_MIN_INTERNAL_FREE (24 * 1024)
#define FOS_CLOUD_WS_MIN_INTERNAL_BLOCK (12 * 1024)

/* A board without PSRAM (fos_checkin.h): its TLS is on the internal heap, one
 * session at a time, and the management socket is a check-in after a pass,
 * not a link kept open. */
bool fos_cloud_link_in_turns(void);
/* The link's one turn on such a board (always granted on any other): the
 * check-in holds it while its socket is open, an update's run while it
 * fetches. wait_ms 0 = only if free now. */
bool fos_cloud_link_turn_take(uint32_t wait_ms);
void fos_cloud_link_turn_give(void);
/* Render task. Opens a check-in after a pass, if one is due (always before a
 * deep sleep) and the turn is free; true while one is open. back_in_s and
 * next_render_at are what its close announces (the latest call's). */
bool fos_cloud_checkin_open(uint32_t back_in_s, int64_t next_render_at, bool before_sleep,
                            bool input_held);
/* Render task, each slice of the idle wait: closes an open check-in once its
 * queue is through and quiet, or its budget is spent. */
void fos_cloud_checkin_poll(void);
/* Render task, before a deep sleep: waits for the queue (true) or gives up
 * at the budget or timeout_ms (false). The session stays open for the sleep
 * announce. */
bool fos_cloud_checkin_wait(uint32_t timeout_ms);
/* Render task, before a pass's pulls: closes an open check-in and waits for
 * its client to be gone, up to timeout_ms. */
void fos_cloud_checkin_end(uint32_t timeout_ms);

fos_cloud_state_t fos_cloud_state(void);
/* "none" | "pending" | "enrolled" | "error" */
const char *fos_cloud_state_name(void);
/* Short, secret-free error detail; "" when none. */
const char *fos_cloud_last_error(void);
/* Provider-assigned frame id, "" when not enrolled. */
const char *fos_cloud_frame_id(void);
/* True while the management WebSocket is connected and past `ready`. */
bool fos_cloud_ws_connected(void);

/* Block until the management session is up and has dispatched every verb
 * the hub's ready frame announced as queued (`pending_commands`), or until
 * timeout_ms. True when nothing is left to wait for — a frame without a
 * cloud counts — false on timeout or a Wi-Fi drop. `pending_out` receives
 * the announced count once known (-1 before). The render loop's first pass
 * calls this so a scene switch queued while the frame slept lands in that
 * pass's render instead of after a wasted one. */
bool fos_cloud_wait_initial_commands(uint32_t timeout_ms, int *pending_out);
/* Lowest-ever free bytes on the cloud task's own stack (FreeRTOS high-water
 * mark), 0 before the task exists. Internal RAM pays for every task stack,
 * so this is how oversized stacks get found without a debugger. */
size_t fos_cloud_task_stack_free(void);
/* Tell the provider the frame is about to deep sleep: it wakes (and redials)
 * in `wake_in_seconds`; `next_render_at` is the unix time of the next panel
 * refresh (0 = unknown, no synced clock); `wake_check` says this wake is
 * only a command check-in, not a render. Sent synchronously — call it right
 * before esp_deep_sleep. False when there is no live session. */
bool fos_cloud_announce_sleep(uint32_t wake_in_seconds, int64_t next_render_at,
                              const char *reason, bool wake_check);
/* Tell the provider the panel just got a fresh render of `scene_id` (the
 * `render` message, docs/cloud-frames.md "Previews"). The provider decides
 * whether anyone is looking and, if so, queues an `image_get` — this
 * profile keeps no snapshot files, so the message says the image is to be
 * fetched with image_get rather than asset_get. False without a session. */
bool fos_cloud_announce_render(const char *scene_id);
/* An asset job (an image_get streaming the frame's image, a card read or
 * write) is queued or running on the cloud task. A deep sleep waits for
 * these — bounded — so an image the provider asked for on this very pass is
 * delivered before the CPU halts. */
bool fos_cloud_asset_jobs_pending(void);
/* Wait (up to timeout_ms) for every log line queued for the live session,
 * and the newest metrics sample, to be handed to the socket — the cloud task
 * batches both on a 1 s tick, so a caller about to halt the CPU has to give
 * that tick a chance. Returns true when everything went out, false on
 * timeout or with no live session (telemetry queued for a dead session is
 * not deliverable anyway). Call BEFORE fos_cloud_announce_sleep: the hub
 * drops the socket on `sleep`. */
bool fos_cloud_flush_logs(uint32_t timeout_ms);
/* The enrollment-supplied ws_url override, or "" when the frame dials
 * cloud_url + ws_path (the normal case). Surfaced by `status` because a
 * leftover dev override is otherwise invisible and makes every dial fail
 * with an instant TCP reset. */
const char *fos_cloud_ws_url(void);
/* Forget that override (NVS + live copy) and go back to cloud_url + ws_path. */
void fos_cloud_clear_ws_url(void);

/* Provider REST access for device-authed routes (cloud OTA manifest and
 * download): fills the provider base URL, the provider-assigned frame id and
 * a "Bearer …" Authorization value. False unless enrolled. The token is a
 * secret — callers must only send it to `url`'s origin. */
bool fos_cloud_api_access(char *url, size_t url_len,
                          char *frame_id, size_t frame_id_len,
                          char *auth_header, size_t auth_len);

/* Is this provider URL safe to carry the claim token, the bearer token and
 * the management session? https:// always is; http:// (and the ws://
 * downgrade it implies) only for localhost, `.local`/`.localhost` names and
 * private-network literals, matching docs/cloud-link.md. On false, *reason
 * (when non-NULL) is set to a short, user-facing explanation. */
bool fos_cloud_url_transport_ok(const char *url, const char **reason);

/* Run one command from the backend's queue (fos_commands.c) through the same
 * verb handlers a cloud verb takes — set_current_scene, scene_event, render,
 * reboot, restart_runtime, notify_update_available; anything else
 * is acked unsupported_verb. Every reply the handler makes (the ack, a `state`
 * message) goes to `reply` instead of the socket, synchronously, on the
 * calling task. `root` is the command frame `{id, type, ...}` and stays the
 * caller's. Serialised with the socket's own dispatch. */
void fos_cloud_dispatch_backend_command(cJSON *root, void (*reply)(cJSON *msg, void *ctx), void *ctx);
/* The hello's state fields — frameos_version, active_scene, states (keyed by
 * scene id), scenes_checksum — on `msg`, from one bounded look at the runtime
 * (left out when it is busy). What the backend's commands pull reports too. */
/* What can change on the frame itself (the settings on its screen, the
 * console), for the cloud's settings mirror: its rotation and render scale,
 * on every hello and `state` (docs/scene-settings.md "What a control plane
 * learns"). Never its Wi-Fi: no plane is told the network. */
void fos_cloud_add_device_report(cJSON *msg);
/* A `state` to the cloud soon, with that report: from any task, the render
 * task's frame page included (it runs under the runtime lock, and a state
 * takes a runtime snapshot, so the cloud task sends it). */
void fos_cloud_request_state(void);

/* The link code (flow B, docs/cloud-frames.md "B. Link code on the device"),
 * asked for by the frame page's Link to cloud: the cloud task
 * starts the device flow against cloud_url (else https://cloud.frameos.net),
 * polls it and enrolls with its Bearer token once the owner approves; a
 * window that lapses unclaimed just ends. Start and cancel from any task
 * (cancel never touches an enrolled link). */
void fos_cloud_link_start(void);
void fos_cloud_link_cancel(void);
/* The frame page went away: a code waiting to be entered (or a link that
 * failed) ends with it; one already approved and enrolling finishes. */
void fos_cloud_link_leave(void);
/* The frame page's Unlink on a frame the cloud manages: the cloud task tells
 * the cloud (POST /api/backends/unlink, best effort) and forgets the link;
 * the scenes the frame holds stay. */
void fos_cloud_unlink(void);
/* True while a link is pending, from the start until it ends, and while one
 * that failed is on the page; `code` and `uri` get the code to enter and the
 * page with it in (verification_uri_complete), "" while the provider has not
 * answered yet, after the approval and after a failure. */
bool fos_cloud_link_code(char *code, size_t code_len, char *uri, size_t uri_len);
/* Why the link failed, as the frame page's word for it ("reach",
 * "address", "refused", "lapsed", "enroll"), with what the network or the
 * provider said in `detail`; NULL while none failed. A failed link stays
 * until the next start or a cancel. */
const char *fos_cloud_link_failure(char *detail, size_t detail_len);
/* Where a link goes: cloud_url, else https://cloud.frameos.net. */
const char *fos_cloud_link_server(void);
/* How long a pending link holds the frame awake, 0 when none (a failed one
 * included). */
uint32_t fos_cloud_link_seconds_left(void);
/* "esp32-s3" | "esp32-c3" | "esp32-s31" | "esp32": the platform a frame
 * reports. */
const char *fos_platform_name(void);

/* A scene changed here (USB, HTTP): the checksum the cloud knows no longer
 * says what this frame holds, so the next hello must not report it. */
void fos_cloud_forget_applied_scenes(void);
void fos_cloud_add_state_fields(cJSON *msg);
