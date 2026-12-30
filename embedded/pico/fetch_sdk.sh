#!/usr/bin/env bash
# Fetches the pico-sdk the Pico firmware is built with into $1 (default
# ~/pico-sdk): one pin for the pull request job and the release, by commit
# because a tag can be moved. Both cache the folder under this file's hash.
#
# mbedTLS is newer than the SDK's own submodule (2.28.8): 2.28.10 is the last
# release of that branch, a drop-in, and does not finish a handshake whose
# Finished message it could not compute for want of memory (CVE-2025-27810).
# The branch gets no fixes any more. The way on is pico-sdk 2.3.1 (mbedTLS
# 3.6), whose linker script refuses the 16 KB stack CMakeLists.txt asks for in
# a 4 KB region: that move needs a memory layout of its own and a bench run.
set -euo pipefail

SDK_TAG=2.1.1
SDK_COMMIT=bddd20f928ce76142793bef434d4f75f4af6e433
MBEDTLS_COMMIT=2fc8413bfcb51354c8e679141b17b3f1a5942561 # v2.28.10

sdk="${1:-$HOME/pico-sdk}"
git clone --depth 1 --branch "$SDK_TAG" https://github.com/raspberrypi/pico-sdk.git "$sdk"
cd "$sdk"
if [ "$(git rev-parse HEAD)" != "$SDK_COMMIT" ]; then
  echo "pico-sdk $SDK_TAG is not $SDK_COMMIT any more: $(git rev-parse HEAD)" >&2
  exit 1
fi
git submodule update --init --depth 1 lib/cyw43-driver lib/lwip lib/mbedtls lib/tinyusb
git -C lib/mbedtls fetch --depth 1 https://github.com/Mbed-TLS/mbedtls.git "$MBEDTLS_COMMIT"
git -C lib/mbedtls checkout -q --detach "$MBEDTLS_COMMIT"
