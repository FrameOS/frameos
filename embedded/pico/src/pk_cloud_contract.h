// The cloud verb contract as the Pico reads it (docs/cloud-frames-contract.json
// -> pk_cloud_contract_gen.h, the pico profile's tables): which keys a
// set_settings may carry and what their values may be, and which verbs this
// firmware serves. The ESP32's walker (embedded/esp32/main/fos_cloud_contract.c)
// over the JSON walker in place of a tree: nothing is allocated.
//
// Portable; tests/test_pk_cloud_contract.c replays docs/cloud-frames-fixtures.json,
// the corpus the Linux runtime, the ESP32 and both planes run too.
#ifndef PK_CLOUD_CONTRACT_H
#define PK_CLOUD_CONTRACT_H

#include <stdbool.h>

#include "pk_json.h"

// The verdict on a set_settings `settings` object: NULL when every key is one
// this profile takes and every value satisfies its rule, else the error token
// to ack ("invalid_settings" or "setting_not_allowed"). One bad key refuses
// the whole push, so provider and device never disagree about what got set.
const char *pk_cloud_contract_check_settings(pk_json_slice_t settings);

// Does the firmware take this key at all?
bool pk_cloud_contract_setting_allowed(const char *key);

typedef enum {
    PK_VERB_UNKNOWN = 0, // not in the contract: `unknown_verb`
    PK_VERB_UNSUPPORTED, // another profile's: `unsupported_verb`
    PK_VERB_SERVED,
} pk_verb_standing_t;

// Where `verb` stands for this firmware. *scope (may be NULL) is the scope it
// requires and *content says whether it is a content verb, refused
// `backend_managed` when a self-hosted backend owns the frame.
pk_verb_standing_t pk_cloud_contract_verb(const char *verb, const char **scope, bool *content);

#endif // PK_CLOUD_CONTRACT_H
