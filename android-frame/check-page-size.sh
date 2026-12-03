#!/bin/bash
# Every ELF under lib/ in an APK, or in an App Bundle's module zip, has its
# LOAD segments aligned for 16 KB pages: Google Play requires it of an app
# targeting Android 15 and later, and the devices at hand run 4 KB pages, where
# a 4 KB-aligned library loads just as well, so nothing else would notice one.
# build.sh and build-bundle.sh run it on what they made.
#
#   ./check-page-size.sh out/frameos-frame-armeabi-v7a.apk
#
# llvm-readelf comes from ANDROID_NDK_ROOT, else the SDK's newest NDK.
set -euo pipefail
ZIP="${1:?usage: $0 <apk or module zip>}"
SDK="${ANDROID_HOME:-${ANDROID_SDK_ROOT:-$HOME/Library/Android/sdk}}"
[ -d "$SDK" ] || SDK="$HOME/Android/Sdk"
if [ -n "${ANDROID_NDK_ROOT:-}" ]; then
  BIN=$(ls -d "$ANDROID_NDK_ROOT"/toolchains/llvm/prebuilt/*/bin | head -1)
else
  BIN=$(ls -d "$SDK"/ndk/*/toolchains/llvm/prebuilt/*/bin | sort -V | tail -1)
fi
READELF="$BIN/llvm-readelf"
[ -x "$READELF" ] || { echo "no llvm-readelf at $READELF" >&2; exit 1; }

TMP=$(mktemp -d)
trap 'rm -rf "$TMP"' EXIT
python3 - "$ZIP" "$TMP" <<'PY'
import sys, zipfile
with zipfile.ZipFile(sys.argv[1]) as z:
    for name in z.namelist():
        if name.startswith("lib/") and not name.endswith("/"):
            z.extract(name, sys.argv[2])
PY

checked=0
bad=0
for f in "$TMP"/lib/*/*; do
  [ -f "$f" ] || continue
  name="${f#"$TMP"/}"
  # A LOAD line's last column is its alignment (p_align), in hex.
  aligns=$("$READELF" -lW "$f" | awk '$1 == "LOAD" { print $NF }' | sort -u)
  if [ -z "$aligns" ]; then
    echo "$name: no LOAD segments" >&2
    bad=1
    continue
  fi
  for align in $aligns; do
    if (( align < 0x4000 )); then
      echo "$name: a LOAD segment is aligned to $align, not 16 KB (link with -Wl,-z,max-page-size=16384)" >&2
      bad=1
    fi
  done
  checked=$((checked + 1))
done
[ "$checked" -gt 0 ] || { echo "no libraries under lib/ in $ZIP" >&2; exit 1; }
[ "$bad" -eq 0 ] || exit 1
echo "16 KB pages: $checked libraries in $(basename "$ZIP")"
