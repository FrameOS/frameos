#!/bin/bash
# Builds the FrameOS runtime natively for Android (bionic, NDK clang), one ABI
# per run: no proot, no rootfs, no glibc shim.
#
#   ./build-runtime-android.sh [armv7|arm64]
#
# FRAMEOS_DIR is the checkout to build (default the repo itself, two levels
# worktree). The driver is compiled INTO the binary from frame-android.json;
# there is no .so and no dlopen. OpenSSL is built here and shipped as two
# shared libraries beside the runtime (see the note where they are copied).
#
# The tree is rsynced to $BUILD_ROOT (outside both checkouts, default
# ../.build) and everything generated -- nimble packages, the pnpm store,
# quickjs, openssl, nimcache -- lands there too, so neither checkout is
# touched and a rerun is incremental.
set -euo pipefail
cd "$(dirname "$0")"
ABI="${1:-armv7}"
REPO="$(cd "${FRAMEOS_DIR:-..}" && pwd)"
OUT="$PWD/out"
BUILD_ROOT="${ANDROID_BUILD_DIR:-$PWD/../../.build}"
SRC="$BUILD_ROOT/repo"
mkdir -p "$OUT" "$BUILD_ROOT" "$SRC"

case "$ABI" in
  armv7) CPU=arm;  TRIPLE=armv7a-linux-androideabi; OPENSSL_TARGET=android-arm ;;
  arm64) CPU=arm64; TRIPLE=aarch64-linux-android;    OPENSSL_TARGET=android-arm64 ;;
  *) echo "usage: $0 [armv7|arm64]" >&2; exit 2 ;;
esac

rsync -a --delete --exclude .git --exclude node_modules --exclude quickjs \
  --exclude '.nimcache*' --exclude build --exclude '.pnpm-store' \
  "$REPO"/ "$SRC"/

if [ "${ANDROID_RUNTIME_NATIVE:-}" = 1 ]; then
  # On this host: Nim 2.2.4, pnpm and ANDROID_NDK_ROOT are already here (CI).
  ABI="$ABI" CPU="$CPU" TRIPLE="$TRIPLE" OPENSSL_TARGET="$OPENSSL_TARGET" \
    WORK="$BUILD_ROOT" OUTDIR="$OUT" APP="$PWD" TMPDIR="$BUILD_ROOT/tmp" \
    bash "$PWD/build-runtime-inner.sh"
else
  # nimble, pnpm and $TMPDIR write under the build root: the container's HOME
  # and /tmp are not writable by the host uid this runs as.
  docker run --rm --platform linux/amd64 \
    -u "$(id -u):$(id -g)" \
    -e ABI="$ABI" -e CPU="$CPU" -e TRIPLE="$TRIPLE" -e OPENSSL_TARGET="$OPENSSL_TARGET" \
    -e WORK="$BUILD_ROOT" -e OUTDIR="$OUT" -e APP="$PWD" \
    -e HOME="$BUILD_ROOT/home" -e NIMBLE_DIR="$BUILD_ROOT/nimble" \
    -e PNPM_HOME="$BUILD_ROOT/home/.local/share/pnpm" -e TMPDIR="$BUILD_ROOT/tmp" \
    -v "$BUILD_ROOT:$BUILD_ROOT" -v "$OUT:$OUT" -v "$PWD:$PWD" \
    frameos-android-build bash -c 'mkdir -p "$HOME" "$NIMBLE_DIR" && bash "$APP/build-runtime-inner.sh"' 2>&1 | tail -25
fi

ls -l "$OUT/frameos-android-$ABI" "$OUT/frameos-android-$ABI.libssl.so" \
  "$OUT/frameos-android-$ABI.libcrypto.so"
file "$OUT/frameos-android-$ABI"
