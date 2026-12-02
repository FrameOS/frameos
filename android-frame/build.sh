#!/bin/bash
# Builds and signs the APK with the SDK tools (no Gradle: one Activity, no
# libraries, one drawable), one ABI per APK. The runtime is a native bionic
# binary built by stand/build-runtime-android.sh and travels inside the
# APK as an asset: no proot, no rootfs.
#
#   ./build.sh [armeabi-v7a|arm64-v8a]
#
# The signing key is never in the repository: pass ANDROID_KEYSTORE
# (+ ANDROID_KEYSTORE_PASS / ANDROID_KEY_ALIAS), or a throwaway key is
# generated in out/ for a local build.
set -e
cd "$(dirname "$0")"
SDK="${ANDROID_HOME:-$HOME/Library/Android/sdk}"
BT=$(ls -d "$SDK"/build-tools/* | sort -V | tail -1)
JAR="$SDK/platforms/android-24/android.jar"
ABI="${1:-armeabi-v7a}"
case "$ABI" in
  armeabi-v7a) RT_ABI=armv7; TRIPLE=armv7a-linux-androideabi ;;
  arm64-v8a)   RT_ABI=arm64; TRIPLE=aarch64-linux-android ;;
  *) echo "usage: $0 [armeabi-v7a|arm64-v8a]" >&2; exit 2 ;;
esac

# The native runtime and the libcrypto its cloud key dlopens, beside the app.
# build-runtime-android.sh writes them to out/; FRAMEOS_RUNTIME /
# FRAMEOS_LIBCRYPTO point at another build.
RUNTIME="${FRAMEOS_RUNTIME:-$PWD/out/frameos-android-$RT_ABI}"
LIBSSL="${FRAMEOS_LIBSSL:-$RUNTIME.libssl.so}"
LIBCRYPTO="${FRAMEOS_LIBCRYPTO:-$RUNTIME.libcrypto.so}"
[ -f "$RUNTIME" ] || { echo "no runtime at $RUNTIME (run build-runtime-android.sh $RT_ABI)" >&2; exit 1; }
[ -f "$LIBSSL" ] || { echo "no libssl at $LIBSSL" >&2; exit 1; }

# Beside the sources, not in out/: the build clears out/ and a fresh key every
# time makes every update INSTALL_FAILED_UPDATE_INCOMPATIBLE.
KEYSTORE="${ANDROID_KEYSTORE:-$PWD/.debug.keystore}"
KEYPASS="${ANDROID_KEYSTORE_PASS:-android}"
ALIAS="${ANDROID_KEY_ALIAS:-androiddebugkey}"

# out/ also holds the runtime build-runtime-android.sh made: only this
# script's own steps are cleared.
mkdir -p out/classes out/assets
[ -d assets ] && cp -a assets/. out/assets/
mkdir -p out/assets/frameos
cp "$RUNTIME" out/assets/frameos/frameos
cp "$LIBSSL" out/assets/frameos/libssl.so
cp "$LIBCRYPTO" out/assets/frameos/libcrypto.so
# The source build's default scene draws this (src/scenes/default.nim,
# "./assets/bird.png"); the release ships it in /srv/assets.
cp ../e2e/assets/bird.png out/assets/frameos/bird.png
# One drawable: the launcher icon. aapt2 compiles the still resources, then
# links them into the APK.
"$BT/aapt2" compile --dir res -o out/res.zip
"$BT/aapt2" link -o out/app-unsigned.apk -I "$JAR" --manifest AndroidManifest.xml \
  -A out/assets out/res.zip --min-sdk-version 21 --target-sdk-version 24
javac --release 8 -classpath "$JAR" -d out/classes src/net/frameos/frameview/*.java
"$BT/d8" --lib "$JAR" --min-api 21 --output out out/classes/net/frameos/frameview/*.class

# The one native piece: passing the frame's fd to the runtime (jni/).
CLANG=$(ls -d "$SDK"/ndk/*/toolchains/llvm/prebuilt/darwin-*/bin | sort -V | tail -1)
mkdir -p "out/lib/$ABI"
"$CLANG/${TRIPLE}21-clang" -shared -fPIC -O2 -o "out/lib/$ABI/libframeosshm.so" jni/frameosshm.c

cd out
zip -q app-unsigned.apk classes.dex
zip -qr app-unsigned.apk lib

if [ ! -f "$KEYSTORE" ]; then
  keytool -genkeypair -keystore "$KEYSTORE" -storepass "$KEYPASS" -keypass "$KEYPASS" \
    -alias "$ALIAS" -keyalg RSA -keysize 2048 -validity 10000 -dname "CN=FrameOS" >/dev/null 2>&1
fi
"$BT/zipalign" -f 4 app-unsigned.apk app-aligned.apk
"$BT/apksigner" sign --ks "$KEYSTORE" --ks-pass "pass:$KEYPASS" --key-pass "pass:$KEYPASS" \
  --out app.apk app-aligned.apk 2>/dev/null || \
"$BT/apksigner" sign --ks "$KEYSTORE" --ks-pass "pass:$KEYPASS" --key-pass "pass:$KEYPASS" \
  --out app.apk app-aligned.apk

# Leave only the signed APK: everything else is a build step.
cd ..
rm -rf out/classes out/classes.dex out/app-unsigned.apk out/app-aligned.apk out/app.apk.idsig out/assets out/res.zip
ls -lh out/app.apk
