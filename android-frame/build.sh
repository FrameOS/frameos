#!/bin/bash
# Builds and signs the APK with the SDK tools (no Gradle: one Activity, no
# libraries, one drawable), one ABI per APK. The runtime is a native bionic
# binary built by build-runtime-android.sh and travels inside the APK as
# a native library, lib/<abi>/libframeosrt.so: since Android 10 an app may
# execute only what the installer put in nativeLibraryDir. No proot, no rootfs.
#
#   ./build.sh [armeabi-v7a|arm64-v8a]
#
# The signing key is never in the repository: pass ANDROID_KEYSTORE
# (+ ANDROID_KEYSTORE_PASS / ANDROID_KEY_ALIAS), or a throwaway key is
# generated beside the sources for a local build. A release is signed with the
# project's key (the release job in docker-publish-multi.yml): an APK signed with
# another key cannot be installed over it, only after an uninstall, which
# takes the frame's settings, scenes and cloud link with it.
#
# Writes out/frameos-frame-<abi>.apk. Its version is FrameOS's
# (versions.json): versionName 2026.11.17, versionCode 202611017, so every
# release installs over the one before.
set -e
cd "$(dirname "$0")"
SDK="${ANDROID_HOME:-${ANDROID_SDK_ROOT:-$HOME/Library/Android/sdk}}"
[ -d "$SDK" ] || SDK="$HOME/Android/Sdk"
BT=$(ls -d "$SDK"/build-tools/* | sort -V | tail -1)
# The newest numbered platform jar, not 24: the sources compile against the
# current SDK surface, while targetSdk is 36 for Play. Only numbered platforms:
# the preview sandboxes (android-UpsideDownCake…) sort after android-36 and
# carry stubs that may not be the release surface.
JAR="${ANDROID_JAR:-$(ls -d "$SDK"/platforms/android-* | grep -E "/android-[0-9]+$" | sort -V | tail -1)/android.jar}"
ABI="${1:-armeabi-v7a}"
# FrameOS's version: VERSION_NAME and VERSION_CODE (the bundle's too).
. ./app-version.sh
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
# One ABI per APK: a lib/ left from another build would be packed as well.
rm -rf out/lib
mkdir -p out/classes out/assets out/lib/$ABI
[ -d assets ] && cp -a assets/. out/assets/
# aapt2 packs a file in lib/ only if it is named lib*.so; the runtime is an
# executable and OpenSSL is dlopened by soname, the installer is what puts
# them in nativeLibraryDir (and a .so there is read-only, which Android 14's
# dynamic code loading wants).
cp "$RUNTIME" out/lib/$ABI/libframeosrt.so
cp "$LIBSSL" out/lib/$ABI/libssl.so
cp "$LIBCRYPTO" out/lib/$ABI/libcrypto.so
mkdir -p out/assets/frameos
# The source build's default scene draws this (src/scenes/default.nim,
# "./assets/bird.png"); the release ships it in /srv/assets. It is the only
# asset left: OpenSSL is in lib/<abi>/ now.
cp ../e2e/assets/bird.png out/assets/frameos/bird.png
# Only the launcher icon (adaptive, and a PNG before Android 8). aapt2 compiles the still resources, then
# links them into the APK.
"$BT/aapt2" compile --dir res -o out/res.zip
"$BT/aapt2" link -o out/app-unsigned.apk -I "$JAR" --manifest AndroidManifest.xml \
  -A out/assets out/res.zip --min-sdk-version 24 --target-sdk-version 36 \
  --version-code "$VERSION_CODE" --version-name "$VERSION_NAME"
# github/: the updater, which Google Play's build (build-bundle.sh) has not.
javac --release 8 -classpath "$JAR" -d out/classes src/net/frameos/frame/*.java github/net/frameos/frame/*.java
"$BT/d8" --lib "$JAR" --min-api 24 --output out out/classes/net/frameos/frame/*.class

# The native pieces (jni/): passing the frame's fd to the runtime, and the
# frame's sound, the runtime's own mixer core (docs/audio.md "The Android frame").
if [ -n "${ANDROID_NDK_ROOT:-}" ]; then
  CLANG=$(ls -d "$ANDROID_NDK_ROOT"/toolchains/llvm/prebuilt/*/bin | head -1)
else
  CLANG=$(ls -d "$SDK"/ndk/*/toolchains/llvm/prebuilt/*/bin | sort -V | tail -1)
fi
mkdir -p "out/lib/$ABI"
"$CLANG/${TRIPLE}21-clang" -shared -fPIC -O2 -o "out/lib/$ABI/libframeosshm.so" \
  -Wl,-z,max-page-size=16384 jni/frameosshm.c
AUDIO=../frameos/src/frameos/audio
"$CLANG/${TRIPLE}21-clang" -shared -fPIC -O2 -o "out/lib/$ABI/libframeossound.so" \
  -Wl,-z,max-page-size=16384 -Wl,--no-undefined -I "$AUDIO" \
  jni/frameossound.c "$AUDIO/fos_mix.c" "$AUDIO/fos_volume.c" -lm

cd out
# The dex and lib/<abi>/ (the runtime, OpenSSL, the JNI library) into the APK
# aapt2 made (python3, which the build needs anyway, rather than zip, which not
# every host has).
python3 - app-unsigned.apk classes.dex lib <<'PY'
import os, sys, zipfile
with zipfile.ZipFile(sys.argv[1], "a", zipfile.ZIP_DEFLATED) as apk:
    for top in sys.argv[2:]:
        for root, _, files in os.walk(top) if os.path.isdir(top) else [("", None, [top])]:
            for name in sorted(files):
                apk.write(os.path.join(root, name))
PY

if [ ! -f "$KEYSTORE" ]; then
  keytool -genkeypair -keystore "$KEYSTORE" -storepass "$KEYPASS" -keypass "$KEYPASS" \
    -alias "$ALIAS" -keyalg RSA -keysize 2048 -validity 10000 -dname "CN=FrameOS" >/dev/null 2>&1
fi
"$BT/zipalign" -f -P 16 4 app-unsigned.apk app-aligned.apk
APK="frameos-frame-$ABI.apk"
"$BT/apksigner" sign --ks "$KEYSTORE" --ks-pass "pass:$KEYPASS" --key-pass "pass:$KEYPASS" \
  --ks-key-alias "$ALIAS" --out "$APK" app-aligned.apk

# Leave only the signed APK: everything else is a build step.
cd ..
rm -rf out/classes out/classes.dex out/app-unsigned.apk out/app-aligned.apk out/*.apk.idsig out/assets out/res.zip out/lib
# Every library in it is linked for 16 KB pages (Play's rule; a 4 KB one
# would load on every device at hand all the same).
./check-page-size.sh "out/$APK"
ls -lh "out/$APK"
echo "versionName $VERSION_NAME, versionCode $VERSION_CODE"
