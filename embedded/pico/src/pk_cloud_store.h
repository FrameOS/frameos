// What a Pico keeps of its FrameOS Cloud link (docs/cloud-frames.md): the
// provider, the claim token it was handed (until it is spent), the identity
// enrollment gave it, and the Ed25519 key it made for itself and proves at
// every session. It lives in a flash sector of its own beside the config
// (pk_flash_layout.h), written only when the link changes; the flash calls
// are pk_config.c's, so `set`, a factory reset and the settings' one save
// cover it.
//
// Portable, host-tested (tests/test_pk_cloud_store.c).
#ifndef PK_CLOUD_STORE_H
#define PK_CLOUD_STORE_H

#include <stdbool.h>
#include <stddef.h>
#include <stdint.h>

#include "pk_config_keys.h"

#define PK_CLOUD_TOKEN_LEN 128
#define PK_CLOUD_ID_LEN 64
#define PK_CLOUD_PATH_LEN 128
#define PK_CLOUD_SEED_LEN 32
#define PK_CLOUD_DEFAULT_WS_PATH "/api/frames/ws"

typedef struct {
    char cloud_url[PK_URL_LEN];             // the provider, no trailing slash
    char claim_token[PK_CLOUD_TOKEN_LEN];   // spent (erased) by enrollment
    char access_token[PK_CLOUD_TOKEN_LEN];
    char frame_id[PK_CLOUD_ID_LEN];         // the provider's id for this frame
    char ws_path[PK_CLOUD_PATH_LEN];
    char ws_url[PK_URL_LEN];                // the socket, where it is not cloud_url + ws_path
    uint8_t seed[PK_CLOUD_SEED_LEN];        // the Ed25519 private key's seed
    uint8_t has_key;
    uint8_t rejections;                     // in a row (fos_cloud_link.h); three end the link
    uint8_t reserved[2];
} pk_cloud_link_t;

typedef enum {
    PK_CLOUD_NONE = 0, // no provider, or one and nothing to join it with
    PK_CLOUD_PENDING,  // a claim token waits to be spent
    PK_CLOUD_ENROLLED,
} pk_cloud_state_t;

// The link the firmware runs on.
pk_cloud_link_t *pk_cloud_link(void);

void pk_cloud_link_defaults(pk_cloud_link_t *link);
pk_cloud_state_t pk_cloud_link_state(const pk_cloud_link_t *link);
const char *pk_cloud_state_name(pk_cloud_state_t state);

// `set cloud_url` and `set claim_token`. A provider is a URL the shared
// transport rule takes (https anywhere, plain http to a local host alone:
// fos_url_guard.h); another provider than the one enrolled with ends that
// enrollment, and "" unlinks. The key the board made stays through both.
pk_set_result_t pk_cloud_link_set(pk_cloud_link_t *link, const char *key, const char *value,
                                  char *message, size_t message_cap);

// An enrollment's answer taken: the claim token is spent, whatever it said.
void pk_cloud_link_enrolled(pk_cloud_link_t *link, const char *access_token, const char *frame_id,
                            const char *ws_path, const char *ws_url);
// The claim token refused for good, or the provider rejecting the identity
// three times: back to a board with a provider and nothing to join it with.
void pk_cloud_link_forget_identity(pk_cloud_link_t *link);

// The sector's contents: a header, the link, a checksum.
#define PK_CLOUD_BLOB_SIZE (sizeof(pk_cloud_link_t) + 12u)
size_t pk_cloud_link_encode(const pk_cloud_link_t *link, uint8_t *out, size_t cap);
// False for anything that is no blob of this version (an erased sector, a
// torn write): `out` is then the defaults.
bool pk_cloud_link_decode(const uint8_t *data, size_t len, pk_cloud_link_t *out);

#endif // PK_CLOUD_STORE_H
