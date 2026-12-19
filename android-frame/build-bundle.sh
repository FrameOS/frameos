#!/bin/bash
# Builds the Google Play App Bundle without Gradle: aapt2 links the module in
# proto format, bundletool wraps it, jarsigner signs it with the upload key.
# The APK build stays the one to run on a frame; this is what Play takes.
# Before signing it builds the APKs Play would make of the bundle and checks
# them. The release runs it (docker-publish-multi.yml build-android-bundle).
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

# Play's build does not update itself, which Play forbids: the manifest
# without what is marked `github` in it, and play/ in place of github/.
python3 - AndroidManifest.xml "$B/AndroidManifest.xml" <<'PY'
import re, sys
text, parts = re.subn(r"<!-- github -->.*?<!-- /github -->", "", open(sys.argv[1]).read(), flags=re.S)
if parts != 2 or "REQUEST_INSTALL_PACKAGES" in text or "UpdateFile" in text:
    sys.exit("AndroidManifest.xml: the marked parts are not what they were")
open(sys.argv[2], "w").write(text)
PY

# The module in proto format: resources.pb instead of resources.arsc.
"$BT/aapt2" compile --dir res -o "$B/res.zip"
"$BT/aapt2" link --proto-format -o "$B/base.apk" -I "$JAR" \
  --manifest "$B/AndroidManifest.xml" -A "$B/assets" "$B/res.zip" \
  --min-sdk-version 24 --target-sdk-version 36 \
  --version-code "$VERSION_CODE" --version-name "$VERSION_NAME"
python3 -c 'import sys, zipfile; zipfile.ZipFile(sys.argv[1]).extractall(sys.argv[2])' \
  "$B/base.apk" "$B/base"
mv "$B/base/AndroidManifest.xml" "$B/base/manifest/"

javac --release 8 -classpath "$JAR" -d "$B/classes" src/net/frameos/frame/*.java play/net/frameos/frame/*.java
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
  "$CLANG/${TRIPLE}21-clang" -shared -fPIC -O2 \
    -Wl,-z,max-page-size=16384 -Wl,--no-undefined -I ../frameos/src/frameos/audio \
    -o "$B/base/lib/$abi/libframeossound.so" jni/frameossound.c \
    ../frameos/src/frameos/audio/fos_mix.c ../frameos/src/frameos/audio/fos_volume.c -lm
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
# bundle-config.json: Play's APKs keep the libraries compressed and extracted
# at install, as the manifest asks, instead of bundletool's default (stored,
# and android:extractNativeLibs="false" on Android 6 and later).
java -jar "$BUNDLETOOL" build-bundle --modules="$B/base.zip" --config=bundle-config.json \
  --output="$B/app.aab"

# What Play makes of it: the APKs bundletool generates from the bundle, as
# Play's servers do (unsigned here). The runtime is executed from
# nativeLibraryDir, so none may say extractNativeLibs="false": a Play install
# would start and never run FrameOS. And each ABI's runtime is in one of them.
java -jar "$BUNDLETOOL" build-apks --bundle="$B/app.aab" --output="$B/check.apks" 2>&1 \
  | { grep -v '^WARNING' || true; }
python3 -c 'import sys, zipfile; zipfile.ZipFile(sys.argv[1]).extractall(sys.argv[2])' \
  "$B/check.apks" "$B/check"
for apk in "$B"/check/splits/*.apk; do
  manifest=$("$BT/aapt2" dump xmltree --file AndroidManifest.xml "$apk")
  if grep -qE 'extractNativeLibs\([^)]*\)=false' <<<"$manifest"; then
    echo "$(basename "$apk") says extractNativeLibs=false: FrameOS would not run from Play" >&2
    exit 1
  fi
  if grep -q REQUEST_INSTALL_PACKAGES <<<"$manifest"; then
    echo "$(basename "$apk") asks to install packages: Play's build does not update itself" >&2
    exit 1
  fi
  # Each base APK carries the application element, and the manifest's
  # explicit true must reach it (a check that only looks for false would
  # pass on a dump it cannot read).
  case "$(basename "$apk")" in
    base-master*.apk)
      grep -qE 'extractNativeLibs\([^)]*\)=true' <<<"$manifest" || {
        echo "$(basename "$apk") does not say extractNativeLibs=true" >&2
        exit 1
      } ;;
  esac
done
python3 - "$B/check/splits" "${ABIS[@]}" <<'PY'
import glob, os, sys, zipfile
splits, abis = sys.argv[1], sys.argv[2:]
names = set()
for apk in glob.glob(os.path.join(splits, "*.apk")):
    names.update(zipfile.ZipFile(apk).namelist())
missing = [abi for abi in abis if f"lib/{abi}/libframeosrt.so" not in names]
if missing:
    sys.exit("no runtime in Play's APKs for " + ", ".join(missing))
print("Play's APKs:", ", ".join(sorted(os.path.basename(p) for p in glob.glob(os.path.join(splits, "*.apk")))))
PY
rm -rf "$B/check" "$B/check.apks"

[ -f "$KEYSTORE" ] || { echo "no keystore at $KEYSTORE" >&2; exit 1; }
# The password through the environment, not the command line.
FOS_BUNDLE_KEYPASS="$KEYPASS" jarsigner -keystore "$KEYSTORE" \
  -storepass:env FOS_BUNDLE_KEYPASS -keypass:env FOS_BUNDLE_KEYPASS \
  "$B/app.aab" "$ALIAS" >/dev/null

# validate fails the script itself; its summary is printed without the warnings.
java -jar "$BUNDLETOOL" validate --bundle="$B/app.aab" 2>&1 | { grep -v '^WARNING' || true; } | tail -3
ls -lh "$B/app.aab"
echo "versionName $VERSION_NAME, versionCode $VERSION_CODE"
# Play Console shows the upload key's certificate in this form (App
# integrity): the two must match, or Play refuses the upload.
echo "signed by the certificate with SHA-256 $(keytool -printcert -jarfile "$B/app.aab" \
  | sed -n 's/^[[:space:]]*SHA256: //p' | head -1)"
