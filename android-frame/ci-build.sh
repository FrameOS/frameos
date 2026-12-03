#!/bin/bash
# One ABI's APK on a Linux x86_64 host, from the checkout this sits in: the
# runtime (build-runtime-inner.sh, natively, no image), then the APK
# (build.sh). What the release (docker-publish-multi.yml) and pull-request
# (pull-request-tests.yml) jobs run, and what runs on a Linux laptop too.
#
#   ./ci-build.sh armeabi-v7a|arm64-v8a
#
# Needs on PATH: Nim 2.2.4, pnpm (the web assets), a JDK (javac, keytool),
# python3, rsync; ANDROID_NDK_ROOT (r26d) and ANDROID_HOME with build-tools
# and platforms;android-36. Signs with ANDROID_KEYSTORE when it is set (see
# build.sh), else with a throwaway key. Writes out/frameos-frame-<abi>.apk.
set -euo pipefail
cd "$(dirname "$0")"
ABI="${1:?usage: $0 armeabi-v7a|arm64-v8a}"
case "$ABI" in
  armeabi-v7a) RT_ABI=armv7 ;;
  arm64-v8a)   RT_ABI=arm64 ;;
  *) echo "usage: $0 armeabi-v7a|arm64-v8a" >&2; exit 2 ;;
esac
: "${ANDROID_NDK_ROOT:?set ANDROID_NDK_ROOT to an NDK r26d}"
nim -v | head -1 | grep -q ' 2\.2\.4 ' || { echo "Nim 2.2.4 is not on PATH" >&2; exit 1; }

ANDROID_RUNTIME_NATIVE=1 ./build-runtime-android.sh "$RT_ABI"
./build.sh "$ABI"
