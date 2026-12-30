/*
 * What mbedTLS is built with beyond sdkconfig: what ESP-IDF turns on with no
 * option for it and nothing in the firmware reads (the end of this file), and
 * its PSA crypto held to what a TLS 1.3 client asks of it (sdkconfig.defaults,
 * "TLS 1.3").
 *
 * mbedTLS 3.6 does the key schedule and the key exchange of TLS 1.3 through
 * PSA, and left alone PSA offers everything the rest of the library can do:
 * RSA keys made and written, ciphers, the TLS 1.2 PRF, about 5 KB that
 * nothing in the firmware calls. With MBEDTLS_PSA_CRYPTO_CONFIG it has what is
 * named here and no more. The records themselves, the certificates and all of
 * TLS 1.2 do not go through PSA and lose nothing.
 *
 * Read by every file that includes an mbedTLS header (MBEDTLS_USER_CONFIG_FILE,
 * the project's CMakeLists.txt; ESP-IDF 5.5 alone), and again as the PSA
 * configuration itself.
 */
#pragma once

#define MBEDTLS_PSA_CRYPTO_CONFIG
#define MBEDTLS_PSA_CRYPTO_CONFIG_FILE MBEDTLS_USER_CONFIG_FILE

/* A handshake holds a few keys at once, and one runs at a time
 * (frameos_nim_glue.c, s_tls13_lock). The slots are static internal RAM. */
#define MBEDTLS_PSA_KEY_SLOT_COUNT 8

/* The key schedule, the Finished messages, the transcript. SHA-512 is for a
 * server that signs with it. */
#define PSA_WANT_ALG_HKDF_EXTRACT 1
#define PSA_WANT_ALG_HKDF_EXPAND 1
#define PSA_WANT_ALG_HMAC 1
#define PSA_WANT_ALG_SHA_256 1
#define PSA_WANT_ALG_SHA_384 1
#define PSA_WANT_ALG_SHA_512 1
#define PSA_WANT_KEY_TYPE_DERIVE 1
#define PSA_WANT_KEY_TYPE_HMAC 1
#define PSA_WANT_KEY_TYPE_RAW_DATA 1

/* The key exchange, over the curves the sdkconfig keeps. */
#define PSA_WANT_ALG_ECDH 1
#define PSA_WANT_ECC_MONTGOMERY_255 1
#define PSA_WANT_ECC_SECP_R1_256 1
#define PSA_WANT_ECC_SECP_R1_384 1
#define PSA_WANT_ECC_SECP_R1_521 1
#define PSA_WANT_KEY_TYPE_ECC_PUBLIC_KEY 1
#define PSA_WANT_KEY_TYPE_ECC_KEY_PAIR_BASIC 1
#define PSA_WANT_KEY_TYPE_ECC_KEY_PAIR_IMPORT 1
#define PSA_WANT_KEY_TYPE_ECC_KEY_PAIR_EXPORT 1
#define PSA_WANT_KEY_TYPE_ECC_KEY_PAIR_GENERATE 1

/* What ESP-IDF's esp_config.h turns on with no option for it, and nothing in
 * the firmware can reach (docs/esp32-image-size.md "What mbedTLS kept and
 * nothing read"). */

/* The name and the description of every OID, for the functions that print a
 * certificate as text: ESP-IDF calls one at a debug log level alone. */
#define MBEDTLS_X509_REMOVE_INFO

/* A private key locked with a password in PKCS#12's way: no caller has a
 * password to give. (PKCS#5 stays: WPA makes its key with it.) */
#undef MBEDTLS_PKCS12_C

/* Cipher modes and paddings TLS, WPA and Bluetooth have no use for. */
#undef MBEDTLS_CIPHER_MODE_CFB
#undef MBEDTLS_CIPHER_MODE_OFB
#undef MBEDTLS_CIPHER_PADDING_ONE_AND_ZEROS
#undef MBEDTLS_CIPHER_PADDING_ZEROS_AND_LEN
#undef MBEDTLS_CIPHER_PADDING_ZEROS
