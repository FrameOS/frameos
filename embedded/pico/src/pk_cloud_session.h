// What a Pico says to FrameOS Cloud and what it does with what the cloud
// says (docs/cloud-frames.md "Session start", "Commands"): the enrollment
// request, the hello and the signed answer to a challenge, the verbs of the
// contract's pico profile and their acks, the sleep announcement.
//
// A Pico is a thin client: its plane renders its scenes and holds their
// state, so a scene set, a switch and an event are things it acks and then
// asks for a new picture after. The verbs it serves are the profile's
// (pk_cloud_contract.h); the rules of the link every client follows (what a
// nonce may be, the id of a message that does not parse) are asked of
// fos_cloud_link.h, never written here again.
//
// No socket, no clock, no flash: the transport is pk_ws.c and the turns are
// pk_cloud.c's. Portable, host-tested (tests/test_pk_cloud_session.c).
#ifndef PK_CLOUD_SESSION_H
#define PK_CLOUD_SESSION_H

#include <stdbool.h>
#include <stddef.h>
#include <stdint.h>

#include "pk_config.h"

// The longest message the link keeps of what the provider sends: a set of
// one empty scene, a settings push with a palette and a button map. Past it
// a message is answered `message_too_large` by its id.
#define PK_CLOUD_MESSAGE_MAX 6144
// The longest the board writes: a hello.
#define PK_CLOUD_REPLY_MAX 1024
#define PK_CLOUD_PUBLIC_KEY_B64_LEN 45
#define PK_CLOUD_REASON_CHECKIN "checkin"

// What the board says of itself.
typedef struct {
    const char *version;  // the firmware's
    const char *platform; // "pico-w" or "pico-2w"
    const char *panel;    // its panel key, "" for none
    const char *preset;   // its hardware preset, "" for none
    const char *name;     // its host name
    const char *backend;  // the origin of a backend that owns its content, "" for none
    int width;            // the panel's, 0 for none
    int height;
    int pixel_format;
    int rotate;           // degrees
    bool rtc;
} pk_cloud_device_t;

// The key's public half, as enrollment sends it.
void pk_cloud_public_key(const uint8_t seed[32], char out[PK_CLOUD_PUBLIC_KEY_B64_LEN]);

// Every builder writes one JSON message and returns its length, 0 when
// `cap` cannot hold it.
size_t pk_cloud_build_enroll(char *out, size_t cap, const pk_cloud_device_t *device,
                             const char *claim_token, const uint8_t seed[32]);
size_t pk_cloud_build_hello(char *out, size_t cap, const pk_cloud_device_t *device);
// `wake_in_seconds` is when the board is back; `next_render_at` (unix
// seconds, 0 for unknown) when its panel next changes.
size_t pk_cloud_build_sleep(char *out, size_t cap, uint32_t wake_in_seconds, uint32_t next_render_at,
                            const char *reason);
// {"type":"metrics","metrics":<object>}: `metrics` is one JSON object.
size_t pk_cloud_build_metrics(char *out, size_t cap, const char *metrics);

// An enrollment's answer read: the three things a link is made of, and the
// socket's address where the provider keeps it elsewhere. False when the
// answer is no enrollment (a field missing, or longer than the link holds).
typedef struct {
    char access_token[128];
    char frame_id[64];
    char ws_path[128];
    char ws_url[160];
} pk_cloud_enrollment_t;
bool pk_cloud_read_enrollment(const char *body, size_t len, pk_cloud_enrollment_t *out);

// What one message from the provider came to.
typedef struct {
    bool challenge;       // answered: the reply is the `auth`
    bool ready;           // the session is open
    int pending;          // the commands the hub said it queued (with `ready`)
    bool logs_granted;    // the scopes `ready` carried
    bool metrics_granted;
    bool verb;            // a command: the reply is its answer
    bool render;          // a new picture is owed
    bool reboot;          // once the answer is out
    bool changed;         // the config changed: save it
    char type[32];
} pk_cloud_outcome_t;

// Reads one message and writes its answer into `reply` (its length is the
// result; 0 for nothing to say). `truncated`: the message was longer than
// the link keeps, and `message` is its start. Settings a `set_settings`
// carries are applied to `config`.
size_t pk_cloud_handle(const char *message, size_t len, bool truncated, pk_config_t *config,
                       const pk_cloud_device_t *device, const uint8_t seed[32], char *reply,
                       size_t cap, pk_cloud_outcome_t *outcome);

// The refusal of a message by the id read off its bytes (fos_cloud_link.h),
// for one that could not be parsed or whose doing failed after the fact
// (`persist_failed`). 0 when it has no id to answer by.
size_t pk_cloud_build_refusal(const char *message, size_t len, const char *error, char *out, size_t cap);

#endif // PK_CLOUD_SESSION_H
