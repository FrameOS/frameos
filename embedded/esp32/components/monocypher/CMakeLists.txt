## Monocypher 4.0.2 (vendored) — https://monocypher.org
## Dual-licensed 2-clause BSD / CC0-1.0, see LICENCE.md.
##
## Used for Ed25519 (SHA-512 flavor, monocypher-ed25519.c) key generation and
## signing in the cloud-frame enrollment/WS-auth flow: mbedTLS in ESP-IDF does
## not expose Ed25519.
##
## One change to upstream's source, marked there: monocypher-ed25519.c takes
## SHA-512 from Mbed TLS under the defines below. Without them (the host
## tests' first build) both files are upstream's.
idf_component_register(
    SRCS
        "monocypher.c"
        "monocypher-ed25519.c"
    INCLUDE_DIRS
        "."
    REQUIRES
        mbedtls
)

## SHA-512 is in the image for TLS already (the chip's SHA engine on an S3),
## so Ed25519 hashes through it, not through a second copy of the hash
## (2.7 KB: "SHA 512" in monocypher-ed25519.c). Mbed TLS 4 (ESP-IDF 6, the
## ESP32-S31) has no mbedtls_sha512_*: its hashes are PSA's. PUBLIC: the
## hash's context is in the header.
if(IDF_VERSION_MAJOR LESS 6)
    target_compile_definitions(${COMPONENT_LIB} PUBLIC MONOCYPHER_SHA512_MBEDTLS)
else()
    target_compile_definitions(${COMPONENT_LIB} PUBLIC MONOCYPHER_SHA512_PSA)
endif()

## BLAKE2b (fos_ota.c's hash of a signed image) with its twelve rounds as a
## loop, Monocypher's own switch: blake2b_compress goes from 17,845 bytes of
## Xtensa to 2,137, and the hash it computes is the same.
target_compile_definitions(${COMPONENT_LIB} PRIVATE BLAKE2_NO_UNROLLING)
