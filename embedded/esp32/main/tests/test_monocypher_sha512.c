/*
 * Host tests for the SHA-512 under Monocypher's Ed25519
 * (components/monocypher/monocypher-ed25519.c): the hash every OTA
 * signature, every minisign trusted comment and the cloud identity's
 * signatures go through. The firmware builds that file with
 * MONOCYPHER_SHA512_MBEDTLS (ESP-IDF 5) or MONOCYPHER_SHA512_PSA (ESP-IDF 6),
 * where the three crypto_sha512_* functions are Mbed TLS's hash, not
 * Monocypher's own. The same known answers are asked of all three builds, so
 * they are one hash and one Ed25519.
 *
 * Build and run (from embedded/esp32/):
 *
 *   # upstream Monocypher, its own SHA-512
 *   cc -std=c11 -Wall -Wextra -Werror -O2 -Icomponents/monocypher \
 *      main/tests/test_monocypher_sha512.c \
 *      components/monocypher/monocypher.c components/monocypher/monocypher-ed25519.c \
 *      -o /tmp/test_monocypher_sha512 && /tmp/test_monocypher_sha512
 *
 *   # as ESP-IDF 5 builds it, over Mbed TLS's own SHA-512 (the software one:
 *   # the chips' SHA engines are behind the same four calls)
 *   M="$IDF_PATH/components/mbedtls/mbedtls"
 *   cc -std=c11 -Wall -Wextra -Werror -O2 -DMONOCYPHER_SHA512_MBEDTLS \
 *      -Icomponents/monocypher -I"$M/include" \
 *      main/tests/test_monocypher_sha512.c \
 *      components/monocypher/monocypher.c components/monocypher/monocypher-ed25519.c \
 *      "$M/library/sha512.c" "$M/library/platform_util.c" \
 *      -o /tmp/test_monocypher_sha512_mbedtls && /tmp/test_monocypher_sha512_mbedtls
 *
 *   # as ESP-IDF 6 builds it, over PSA: a PSA of three calls that this file
 *   # makes of the same Mbed TLS hash (main/tests/psa_shim), and that can be
 *   # told to fail, which is how "a hash that fails stops the program" is run
 *   cc -std=c11 -Wall -Wextra -Werror -O2 -D_POSIX_C_SOURCE=200809L -DMONOCYPHER_SHA512_PSA \
 *      -Icomponents/monocypher -Imain/tests/psa_shim -I"$M/include" \
 *      main/tests/test_monocypher_sha512.c \
 *      components/monocypher/monocypher.c components/monocypher/monocypher-ed25519.c \
 *      "$M/library/sha512.c" "$M/library/platform_util.c" \
 *      -o /tmp/test_monocypher_sha512_psa && /tmp/test_monocypher_sha512_psa
 *
 * (.github/workflows/e2e-docker.yml runs the three in CI, and
 * test_fos_minisig.c, a real release signature, both ways.)
 *
 * The digests are Python's hashlib's and the signatures RFC 8032's and
 * python-cryptography's, none of them made by the code under test.
 */
#include <stdint.h>
#include <stdio.h>
#include <string.h>

#include "monocypher-ed25519.h"

static int g_failures = 0;
static int g_checks = 0;

#define CHECK(cond, ...)                                                       \
    do {                                                                       \
        g_checks++;                                                            \
        if (!(cond)) {                                                         \
            g_failures++;                                                      \
            printf("FAIL %s:%d: ", __func__, __LINE__);                        \
            printf(__VA_ARGS__);                                               \
            printf("\n");                                                      \
        }                                                                      \
    } while (0)

/* The file also builds into an ESP-IDF app (its `main` given another name),
 * which is how it was run on the chips' own SHA-512 under QEMU: there PSA is
 * the real one, and nothing can tell it to fail. */
#if defined(MONOCYPHER_SHA512_PSA) && !defined(ESP_PLATFORM)
#define PSA_IS_THE_SHIM 1
#endif

#if defined(PSA_IS_THE_SHIM)
/* The PSA of main/tests/psa_shim/psa/crypto.h: Mbed TLS's SHA-512 behind
 * PSA's three calls, each of which fails when its turn comes. */
#include <signal.h>
#include <stdlib.h>
#include <sys/wait.h>
#include <unistd.h>

static int g_psa_calls = 0;    /* PSA calls made so far */
static int g_psa_fail_at = -1; /* the call that fails, counted from 0 */

static int psa_turn_fails(void)
{
    return g_psa_calls++ == g_psa_fail_at;
}

psa_status_t psa_hash_setup(psa_hash_operation_t *operation, psa_algorithm_t alg)
{
    if (psa_turn_fails() || alg != PSA_ALG_SHA_512 || operation->active) return PSA_ERROR_BAD_STATE;
    mbedtls_sha512_init(&operation->sha512);
    if (mbedtls_sha512_starts(&operation->sha512, 0) != 0) return PSA_ERROR_BAD_STATE;
    operation->active = 1;
    return PSA_SUCCESS;
}

psa_status_t psa_hash_update(psa_hash_operation_t *operation, const uint8_t *input, size_t input_length)
{
    if (psa_turn_fails() || !operation->active) return PSA_ERROR_BAD_STATE;
    return mbedtls_sha512_update(&operation->sha512, input, input_length) == 0 ? PSA_SUCCESS
                                                                                : PSA_ERROR_BAD_STATE;
}

psa_status_t psa_hash_finish(psa_hash_operation_t *operation, uint8_t *hash, size_t hash_size,
                             size_t *hash_length)
{
    if (psa_turn_fails() || !operation->active || hash_size < 64) return PSA_ERROR_BAD_STATE;
    if (mbedtls_sha512_finish(&operation->sha512, hash) != 0) return PSA_ERROR_BAD_STATE;
    mbedtls_sha512_free(&operation->sha512);
    operation->active = 0;
    *hash_length = 64;
    return PSA_SUCCESS;
}
#endif

static int unhex(const char *hex, uint8_t *out, size_t out_len)
{
    if (strlen(hex) != out_len * 2) return 0;
    for (size_t i = 0; i < out_len; i++) {
        unsigned v = 0;
        if (sscanf(hex + i * 2, "%2x", &v) != 1) return 0;
        out[i] = (uint8_t)v;
    }
    return 1;
}

static int is_hex(const uint8_t *bytes, size_t len, const char *hex)
{
    uint8_t want[128];
    return len <= sizeof(want) && unhex(hex, want, len) && memcmp(bytes, want, len) == 0;
}

/* The message every digest below is of: 10007 bytes, none of it a pattern a
 * block long. Python: bytes(((i*7 + (i>>8)*13 + 5) & 255) for i in range(10007)) */
#define MESSAGE_LEN 10007
static uint8_t g_message[MESSAGE_LEN];

static void make_message(void)
{
    for (size_t i = 0; i < MESSAGE_LEN; i++) {
        g_message[i] = (uint8_t)((i * 7 + (i >> 8) * 13 + 5) & 255);
    }
}

static const char *const WHOLE_MESSAGE_SHA512 =
    "b5a161f89aa0cd32c01ec277cc37a266c0b7eb9a16f762b87a83b3936984699a"
    "2cfbe586b122d3482ebb0cdd544cc89c74e13a4dde405438b8f0bd0059472e9c";

static void test_known_answers(void)
{
    uint8_t hash[64];
    crypto_sha512(hash, (const uint8_t *)"", 0);
    CHECK(is_hex(hash, 64,
                 "cf83e1357eefb8bdf1542850d66d8007d620e4050b5715dc83f4a921d36ce9ce"
                 "47d0d13c5d85f2b0ff8318d2877eec2f63b931bd47417a81a538327af927da3e"),
          "the empty message");
    crypto_sha512(hash, (const uint8_t *)"abc", 3);
    CHECK(is_hex(hash, 64,
                 "ddaf35a193617abacc417349ae20413112e6fa4e89a97ea20a9eeee64b55d39a"
                 "2192992a274fc1a836ba3c23a3feebbd454d4423643ce80e2a9ac94fa54ca49f"),
          "abc");
    const char *two_blocks = "abcdefghbcdefghicdefghijdefghijkefghijklfghijklmghijklmn"
                             "hijklmnoijklmnopjklmnopqklmnopqrlmnopqrsmnopqrstnopqrstu";
    crypto_sha512(hash, (const uint8_t *)two_blocks, strlen(two_blocks));
    CHECK(is_hex(hash, 64,
                 "8e959b75dae313da8cf4f72814fc143f8f7779c6eb9f7fa17299aeadb6889018"
                 "501d289e4900f7e4331b99dec4b5433ac7d329eeb6dd26545e96e55b874be909"),
          "FIPS 180's two blocks");

    /* A million 'a', a thousand at a time. */
    uint8_t as[1000];
    memset(as, 'a', sizeof(as));
    crypto_sha512_ctx ctx;
    crypto_sha512_init(&ctx);
    for (int i = 0; i < 1000; i++) crypto_sha512_update(&ctx, as, sizeof(as));
    crypto_sha512_final(&ctx, hash);
    CHECK(is_hex(hash, 64,
                 "e718483d0ce769644e2e42c7bc15b4638e1f98b13b2044285632a803afa973eb"
                 "de0ff244877ea60a4cb0432ce577c31beb009c5c2c49aa2e4eadb217ad8cc09b"),
          "a million a");

    /* Around where the padding takes one block or two, and around a block
     * and two: the lengths a hash gets wrong first. */
    static const struct {
        size_t len;
        const char *sha512;
    } prefixes[] = {
        { 111, "8a9e4eeb208b7a757132ea725c00a2a45cd5b4a76aeb0826e6ad9b5df24841ae"
               "f7f93cf1680a53650d79e762407d7c7dff6502c523ff54456d11ba019b424d0c" },
        { 112, "1f462cd36d26587200c7d6f8c5af96aee2e50eee5d8a86f346ad1a670ac41e62"
               "9007a1ec3c080d0d545a3d8383bc1020bea2dc3d6d3e38960f5d012478cdcf5f" },
        { 113, "6175c5bfe33dcbba2b972b8347b4aef122dedb6340e2021054b617745bd7af67"
               "31d28b257dcc1e268d8cbc53d8af65f1fd643b610620843c5c86040ffaada906" },
        { 127, "364d5a90d13e28371fc7ed13646b781de8dea00f3220c23b8c152b21c48f1153"
               "9c6f9a88acdd332e4b20080703eb644764357a5eed884bca021438d2748c8cc7" },
        { 128, "b50c028fc8bf0cf304a2700bcb53f9272dbd87d9649ab1b8b572ea18c147f67c"
               "06a4bcead075a21eee4af8b43d33e4e546472ba2bfa30cfb7b06a71f78fcb6e7" },
        { 129, "e44f7ff42389a951dc8f96c79599a103e2f4e78261122bad05f802771df14522"
               "f1406efc256115bf64247a8440f81cd5dae2bb62aac3240b36ec56cf4f2cae12" },
        { 239, "b7b40b7dd24e862bc902cbc967d6d9e489ed4637669962fc92de6afeefa40830"
               "f6545165ab389de65e2b0952b5a1872d07b5add8077bc77d68e1d51b1f9e4acb" },
        { 240, "97cae750a879656bc1c449ab7108daece29253865a8ba53d98b38eb977e799a0"
               "c001eaf27ab8d71e0e41e7c10c27830b7c19e31390d6531ba1152ceb307f91c1" },
        { 241, "d44096ad464eefd6e5fc572299d317b350be7a22036932993d1a288f0b4e6e1c"
               "e6486b6daf2ae2ee877e1f78daf17a709b01dbb1782d6e927f01359929952659" },
        { 255, "1428069fb25d0d1fbaa72ce3e1970ad94f1e80d9b44e93ae9eb5b5d5e3d383a8"
               "1304d55eced696cbb4bdeca0732aaa517eb22749d5db75de1eae622755c9051c" },
        { 256, "888c4d53967aeac5b39d9cbae701427d11aa50387198524e8709d4e41e60e67f"
               "2381ca615572c1d66903d08a58793be57c5a0e2eebb97751c62196a3f577a443" },
        { 257, "9cca570c90b521a95023cad704c0dce6b591aaca8af83e1cfa6a3ede65a06d55"
               "44997eb1402fcde0d4b7d7e2361f9c969e9ae18b8959f7ed1044588a6435d75a" },
        { MESSAGE_LEN, NULL },
    };
    for (size_t i = 0; i < sizeof(prefixes) / sizeof(prefixes[0]); i++) {
        crypto_sha512(hash, g_message, prefixes[i].len);
        CHECK(is_hex(hash, 64, prefixes[i].sha512 ? prefixes[i].sha512 : WHOLE_MESSAGE_SHA512),
              "the first %zu bytes", prefixes[i].len);
    }
}

/* The message in pieces of `piece` bytes (0: sizes of a generator's own
 * choosing, some of them nothing), with a context that was used before. */
static void hash_in_pieces(size_t piece, uint8_t hash[64])
{
    crypto_sha512_ctx ctx;
    /* A context that has hashed something else starts again clean. */
    crypto_sha512_init(&ctx);
    crypto_sha512_update(&ctx, g_message, 300);
    crypto_sha512_final(&ctx, hash);

    crypto_sha512_init(&ctx);
    uint32_t seed = 12345;
    size_t at = 0;
    while (at < MESSAGE_LEN) {
        size_t n = piece;
        if (piece == 0) {
            seed = seed * 1664525u + 1013904223u;
            n = (seed >> 16) % 700; /* 0 to 699: under, at and over a block and two */
        }
        if (n > MESSAGE_LEN - at) n = MESSAGE_LEN - at;
        crypto_sha512_update(&ctx, g_message + at, n);
        at += n;
    }
    crypto_sha512_update(&ctx, g_message, 0);
    crypto_sha512_final(&ctx, hash);
}

static void test_pieces(void)
{
    static const size_t pieces[] = { 0, 1, 3, 7, 8, 63, 64, 65, 111, 127, 128, 129,
                                     255, 256, 257, 383, 384, 385, 1000, 4096, MESSAGE_LEN };
    for (size_t i = 0; i < sizeof(pieces) / sizeof(pieces[0]); i++) {
        uint8_t hash[64];
        hash_in_pieces(pieces[i], hash);
        CHECK(is_hex(hash, 64, WHOLE_MESSAGE_SHA512), "in pieces of %zu", pieces[i]);
    }
}

static void test_hmac(void)
{
    /* RFC 4231, cases 1, 2 and 6: the HMAC starts a context again after it
     * was finished, and hashes a key longer than a block first. */
    uint8_t mac[64];
    uint8_t key[131];
    memset(key, 0x0b, 20);
    crypto_sha512_hmac(mac, key, 20, (const uint8_t *)"Hi There", 8);
    CHECK(is_hex(mac, 64,
                 "87aa7cdea5ef619d4ff0b4241a1d6cb02379f4e2ce4ec2787ad0b30545e17cde"
                 "daa833b7d6b8a702038b274eaea3f4e4be9d914eeb61f1702e696c203a126854"),
          "RFC 4231 case 1");
    crypto_sha512_hmac(mac, (const uint8_t *)"Jefe", 4, (const uint8_t *)"what do ya want for nothing?", 28);
    CHECK(is_hex(mac, 64,
                 "164b7a7bfcf819e2e395fbe73b56e0a387bd64222e831fd610270cd7ea250554"
                 "9758bf75c05a994a6d034f65f8f0e6fdcaeab1a34d4a6b4b636e070a38bce737"),
          "RFC 4231 case 2");
    memset(key, 0xaa, 131);
    const char *text = "Test Using Larger Than Block-Size Key - Hash Key First";
    crypto_sha512_hmac(mac, key, 131, (const uint8_t *)text, strlen(text));
    CHECK(is_hex(mac, 64,
                 "80b24263c7c1a3ebb71493c1dd7be8b49b46d1f41b4aeec1121b013783f8f352"
                 "6b56d037e05f2598bd0fd2215d6a1e5295e64f73f63f0aec8b915a985d786598"),
          "RFC 4231 case 6");
}

static const struct {
    const char *seed, *public_key;
    size_t message_len; /* of g_message, unless `message` */
    const char *message; /* hex, or NULL */
    const char *signature;
} ED25519[] = {
    /* RFC 8032 section 7.1, tests 1 to 3. */
    { "9d61b19deffd5a60ba844af492ec2cc44449c5697b326919703bac031cae7f60",
      "d75a980182b10ab7d54bfed3c964073a0ee172f3daa62325af021a68f707511a", 0, "",
      "e5564300c360ac729086e2cc806e828a84877f1eb8e5d974d873e06522490155"
      "5fb8821590a33bacc61e39701cf9b46bd25bf5f0595bbe24655141438e7a100b" },
    { "4ccd089b28ff96da9db6c346ec114e0f5b8a319f35aba624da8cf6ed4fb8a6fb",
      "3d4017c3e843895a92b70aa74d1b7ebc9c982ccf2ec4968cc0cd55f12af4660c", 1, "72",
      "92a009a9f0d4cab8720e820b5f642540a2b27b5416503f8fb3762223ebdb69da"
      "085ac1e43e15996e458f3613d0f11d8c387b2eaeb4302aeeb00d291612bb0c00" },
    { "c5aa8df43f9f837bedb7442f31dcb7b166d38535076f094b85ce3a2e0b4458f7",
      "fc51cd8e6218a1a38da47ed00230f0580816ed13ba3303ac5deb911548908025", 2, "af82",
      "6291d657deec24024827e69c3abe01a30ce548a284743a445e3680d7db5ac3ac"
      "18ff9b538d16f290ae67f760984dc6594a7c15e9716ed28dc027beceea1ec40a" },
    /* python-cryptography's, over the first 1023 and 300 bytes of the
     * message: longer than the 256 bytes an ESP32-S3 hashes without DMA. */
    { "833fe62409237b9d62ec77587520911e9a759cec1d19755b7da901b96dca3d42",
      "ec172b93ad5e563bf4932c70e1245034c35467ef2efd4d64ebf819683467e2bf", 1023, NULL,
      "896a4e3e7ac7fce98140cd904871670ed094cea52e4bd0ed2d4fcb0996577a17"
      "a4e14c27e13e71f9be031a9ddce74028269a19bfe09ea71fd26fa64e83810d00" },
    { "833fe62409237b9d62ec77587520911e9a759cec1d19755b7da901b96dca3d42",
      "ec172b93ad5e563bf4932c70e1245034c35467ef2efd4d64ebf819683467e2bf", 300, NULL,
      "60e1a24feaf952aa1ad05e5c104956d7d26a81720294bee2b4e007edc7d7400a"
      "4f887d3ef963f13ac88d2fa02120f1c15953978071451067149f2215a7c15101" },
};

static void test_ed25519(void)
{
    for (size_t i = 0; i < sizeof(ED25519) / sizeof(ED25519[0]); i++) {
        uint8_t seed[32], secret_key[64], public_key[32], signature[64], want[64];
        uint8_t short_message[4] = { 0 };
        const uint8_t *message = g_message;
        size_t len = ED25519[i].message_len;
        if (ED25519[i].message) {
            CHECK(unhex(ED25519[i].message, short_message, len), "vector %zu's message", i);
            message = short_message;
        }
        CHECK(unhex(ED25519[i].seed, seed, 32) && unhex(ED25519[i].signature, want, 64),
              "vector %zu", i);

        crypto_ed25519_key_pair(secret_key, public_key, seed);
        CHECK(is_hex(public_key, 32, ED25519[i].public_key), "vector %zu: the public key", i);
        crypto_ed25519_sign(signature, secret_key, message, len);
        CHECK(memcmp(signature, want, 64) == 0, "vector %zu: the signature", i);
        CHECK(crypto_ed25519_check(want, public_key, message, len) == 0, "vector %zu: checks", i);

        /* One bit of the signature, of the key or of the message, and it is
         * no signature. */
        uint8_t other[64];
        memcpy(other, want, 64);
        other[7] ^= 0x10;
        CHECK(crypto_ed25519_check(other, public_key, message, len) != 0,
              "vector %zu: another R accepted", i);
        memcpy(other, want, 64);
        other[40] ^= 0x01;
        CHECK(crypto_ed25519_check(other, public_key, message, len) != 0,
              "vector %zu: another s accepted", i);
        uint8_t other_key[32];
        memcpy(other_key, public_key, 32);
        other_key[3] ^= 0x04;
        CHECK(crypto_ed25519_check(want, other_key, message, len) != 0,
              "vector %zu: another key accepted", i);
        if (len > 0 && !ED25519[i].message) {
            CHECK(crypto_ed25519_check(want, public_key, message, len - 1) != 0,
                  "vector %zu: a shorter message accepted", i);
            CHECK(crypto_ed25519_check(want, public_key, message + 1, len) != 0,
                  "vector %zu: another message accepted", i);
        }
    }
}

#if defined(PSA_IS_THE_SHIM)
/* 0: the check came back (with any answer). 1: the program stopped at
 * abort(). The check runs in a child, whose `fail_at`th PSA call fails. */
static int check_stops(int fail_at, int *calls)
{
    int pipe_fd[2];
    if (pipe(pipe_fd) != 0) return -1;
    fflush(stdout);
    pid_t child = fork();
    if (child < 0) return -1;
    if (child == 0) {
        uint8_t seed[32], secret_key[64], public_key[32], signature[64];
        unhex(ED25519[4].seed, seed, 32);
        unhex(ED25519[4].signature, signature, 64);
        g_psa_fail_at = -1;
        crypto_ed25519_key_pair(secret_key, public_key, seed);
        g_psa_calls = 0;
        g_psa_fail_at = fail_at;
        int answer = crypto_ed25519_check(signature, public_key, g_message, 300);
        int said[2] = { answer, g_psa_calls };
        if (write(pipe_fd[1], said, sizeof(said)) != (ssize_t)sizeof(said)) _exit(3);
        _exit(0);
    }
    close(pipe_fd[1]);
    int said[2] = { -99, 0 };
    ssize_t got = read(pipe_fd[0], said, sizeof(said));
    close(pipe_fd[0]);
    int status = 0;
    waitpid(child, &status, 0);
    if (WIFSIGNALED(status) && WTERMSIG(status) == SIGABRT) return 1;
    if (got == (ssize_t)sizeof(said) && WIFEXITED(status) && WEXITSTATUS(status) == 0) {
        if (calls) *calls = said[1];
        return said[0] == 0 ? 0 : -2;
    }
    return -1;
}

static void test_a_failed_hash_stops_the_program(void)
{
    /* With no failure the check comes back, accepted, and says how many PSA
     * calls it made: a setup, an update for each block or part of one of
     * R (32), the key (32) and the message (300), and a finish. */
    int calls = 0;
    CHECK(check_stops(-1, &calls) == 0, "the check alone");
    CHECK(calls == 1 + 1 + 1 + 3 + 1, "%d PSA calls in a check", calls);
    /* Whichever of them fails, no answer comes back at all: not a refusal
     * a caller could ignore, and never a signature taken as good. */
    for (int fail_at = 0; fail_at < calls; fail_at++) {
        CHECK(check_stops(fail_at, NULL) == 1, "PSA call %d failed and the check went on", fail_at);
    }
}
#endif

int main(void)
{
    make_message();
    test_known_answers();
    test_pieces();
    test_hmac();
    test_ed25519();
#if defined(PSA_IS_THE_SHIM)
    test_a_failed_hash_stops_the_program();
#endif

#if defined(MONOCYPHER_SHA512_MBEDTLS)
    const char *built = "Mbed TLS's SHA-512";
#elif defined(MONOCYPHER_SHA512_PSA)
    const char *built = "PSA's SHA-512";
#else
    const char *built = "Monocypher's own SHA-512";
#endif
    printf("%s: %d checks, %d failures\n", built, g_checks, g_failures);
    return g_failures == 0 ? 0 : 1;
}
