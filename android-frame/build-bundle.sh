#!/bin/bash
# Builds the Google Play App Bundle without Gradle: aapt2 links the module in
# proto format, bundletool wraps it, jarsigner signs it with the upload key.
# The APK build stays the one to run on a frame; this is what Play takes.
#
#   ./build-bundle.sh [arm64-v8a|armeabi-v7a ...]   (default: both)
#
# The runtimes come from out/ (build-runtime-android.sh arm64|armv7). The
# upload key is never in the repository and is never the .debug.keystore:
# pass ANDROID_KEYSTORE, ANDROID_KEYSTORE_PASS and ANDROID_KEY_ALIAS. For a
# local check only, ANDROID_KEYSTORE=$PWD/.debug.keystore works.
set -eo pipefail
cd "$(dirname "$0")"
# The SDK, the platform jar and the NDK are found as build.sh finds them.
SDK="${ANDROID_HOME:-${ANDROID_SDK_ROOT:-$HOME/Library/Android/sdk}}"
[ -d "$SDK" ] || SDK="$HOME/Android/Sdk"
BT=$(ls -d "$SDK"/build-tools/* | sort -V | tail -1)
JAR="${ANDROID_JAR:-$(ls -d "$SDK"/platforms/android-* | grep -E "/android-[0-9]+$" | sort -V | tail -1)/android.jar}"
# FrameOS's version: VERSION_NAME and VERSION_CODE, the APK's own, so Play
# takes each release's bundle once.
. ./app-version.sh
BUNDLETOOL="${BUNDLETOOL_JAR:-$(ls "$HOME/Library/Caches/frameos"/bundletool-*.jar 2>/dev/null | sort -V | tail -1)}"
[ -f "$BUNDLETOOL" ] || {
  echo "no bundletool: set BUNDLETOOL_JAR to bundletool-all-<version>.jar" >&2
  echo "  https://github.com/google/bundletool/releases" >&2
  exit 1
}

KEYSTORE="${ANDROID_KEYSTORE:?set ANDROID_KEYSTORE to the upload key}"
KEYPASS="${ANDROID_KEYSTORE_PASS:-android}"
ALIAS="${ANDROID_KEY_ALIAS:-androiddebugkey}"

ABIS=("$@")
[ ${#ABIS[@]} -eq 0 ] && ABIS=(arm64-v8a armeabi-v7a)
for abi in "${ABIS[@]}"; do
  case "$abi" in
    armeabi-v7a) RT=armv7; TRIPLE=armv7a-linux-androideabi ;;
    arm64-v8a)   RT=arm64; TRIPLE=aarch64-linux-android ;;
    *) echo "usage: $0 [arm64-v8a|armeabi-v7a ...]" >&2; exit 2 ;;
  esac
  [ -f "out/frameos-android-$RT" ] || {
    echo "no runtime for $abi (run build-runtime-android.sh $RT)" >&2; exit 1; }
done

B=out/bundle
rm -rf "$B"
mkdir -p "$B/assets/frameos" "$B/base/manifest" "$B/base/dex" "$B/base/lib" "$B/classes"

# The one asset: the default scene's first picture (src/scenes/default.nim).
cp ../e2e/assets/bird.png "$B/assets/frameos/bird.png"

# The module in proto format: resources.pb instead of resources.arsc.
"$BT/aapt2" compile --dir res -o "$B/res.zip"
"$BT/aapt2" link --proto-format -o "$B/base.apk" -I "$JAR" \
  --manifest AndroidManifest.xml -A "$B/assets" "$B/res.zip" \
  --min-sdk-version 24 --target-sdk-version 36 \
  --version-code "$VERSION_CODE" --version-name "$VERSION_NAME"
python3 -c 'import sys, zipfile; zipfile.ZipFile(sys.argv[1]).extractall(sys.argv[2])' \
  "$B/base.apk" "$B/base"
mv "$B/base/AndroidManifest.xml" "$B/base/manifest/"

javac --release 8 -classpath "$JAR" -d "$B/classes" src/net/frameos/frame/*.java
"$BT/d8" --lib "$JAR" --min-api 24 --output "$B" "$B/classes/net/frameos/frame/"*.class
mv "$B/classes.dex" "$B/base/dex/classes.dex"

# The runtime and OpenSSL travel in lib/<abi>/, the one place Android runs and
# loads code from; the JNI piece is built here so the bundle needs no APK run.
if [ -n "${ANDROID_NDK_ROOT:-}" ]; then
  CLANG=$(ls -d "$ANDROID_NDK_ROOT"/toolchains/llvm/prebuilt/*/bin | head -1)
else
  CLANG=$(ls -d "$SDK"/ndk/*/toolchains/llvm/prebuilt/*/bin | sort -V | tail -1)
fi
for abi in "${ABIS[@]}"; do
  case "$abi" in
    armeabi-v7a) RT=armv7; TRIPLE=armv7a-linux-androideabi ;;
    arm64-v8a)   RT=arm64; TRIPLE=aarch64-linux-android ;;
  esac
  mkdir -p "$B/base/lib/$abi"
  cp "out/frameos-android-$RT" "$B/base/lib/$abi/libframeosrt.so"
  cp "out/frameos-android-$RT.libssl.so" "$B/base/lib/$abi/libssl.so"
  cp "out/frameos-android-$RT.libcrypto.so" "$B/base/lib/$abi/libcrypto.so"
  "$CLANG/${TRIPLE}21-clang" -shared -fPIC -O2 \
    -Wl,-z,max-page-size=16384 -o "$B/base/lib/$abi/libframeosshm.so" jni/frameosshm.c
done

# bundletool takes the module's files at the root of the zip (python3, as in
# build.sh, rather than zip, which not every host has).
python3 - "$B/base" "$B/base.zip" <<'PY'
import os, sys, zipfile
base = sys.argv[1]
with zipfile.ZipFile(sys.argv[2], "w", zipfile.ZIP_DEFLATED) as out:
    for root, _, files in sorted(os.walk(base)):
        for name in sorted(files):
            path = os.path.join(root, name)
            out.write(path, os.path.relpath(path, base))
PY
./check-page-size.sh "$B/base.zip"
java -jar "$BUNDLETOOL" build-bundle --modules="$B/base.zip" --output="$B/app.aab"

[ -f "$KEYSTORE" ] || { echo "no keystore at $KEYSTORE" >&2; exit 1; }
jarsigner -keystore "$KEYSTORE" -storepass "$KEYPASS" -keypass "$KEYPASS" \
  "$B/app.aab" "$ALIAS" >/dev/null

# validate fails the script itself; its summary is printed without the warnings.
java -jar "$BUNDLETOOL" validate --bundle="$B/app.aab" 2>&1 | { grep -v '^WARNING' || true; } | tail -3
ls -lh "$B/app.aab"
echo "versionName $VERSION_NAME, versionCode $VERSION_CODE"
