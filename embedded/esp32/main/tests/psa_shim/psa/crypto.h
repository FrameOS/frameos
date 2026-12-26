/*
 * The three PSA calls monocypher-ed25519.c makes under MONOCYPHER_SHA512_PSA
 * (the ESP32-S31's build, Mbed TLS 4), for a host that has no PSA:
 * test_monocypher_sha512.c makes them of Mbed TLS's SHA-512 and can tell each
 * to fail. Names and values are PSA's own (psa/crypto_values.h).
 */
#ifndef FOS_TEST_PSA_CRYPTO_H
#define FOS_TEST_PSA_CRYPTO_H

#include <stddef.h>
#include <stdint.h>

#include "mbedtls/sha512.h"

typedef int32_t psa_status_t;
typedef uint32_t psa_algorithm_t;

#define PSA_SUCCESS ((psa_status_t)0)
#define PSA_ERROR_BAD_STATE ((psa_status_t)-137)
#define PSA_ALG_SHA_512 ((psa_algorithm_t)0x0200000b)

typedef struct {
    int active;
    mbedtls_sha512_context sha512;
} psa_hash_operation_t;

static inline psa_hash_operation_t psa_hash_operation_init(void)
{
    const psa_hash_operation_t none = { 0 };
    return none;
}

psa_status_t psa_hash_setup(psa_hash_operation_t *operation, psa_algorithm_t alg);
psa_status_t psa_hash_update(psa_hash_operation_t *operation, const uint8_t *input, size_t input_length);
psa_status_t psa_hash_finish(psa_hash_operation_t *operation, uint8_t *hash, size_t hash_size,
                             size_t *hash_length);

#endif
