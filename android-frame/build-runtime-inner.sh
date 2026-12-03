#!/bin/bash
# The runtime build itself, for one ABI: run by build-runtime-android.sh, in
# the image (Dockerfile.android-runtime) or straight on a Linux host that has
# Nim 2.2.4, pnpm and the NDK (CI: ci-build.sh). Reads ABI, CPU, TRIPLE,
# OPENSSL_TARGET, WORK (the build root, the tree in $WORK/repo), OUTDIR, APP
# (this directory) and ANDROID_NDK_ROOT.
set -euo pipefail
mkdir -p "$TMPDIR"
NDK="$ANDROID_NDK_ROOT"
BIN="$NDK/toolchains/llvm/prebuilt/linux-x86_64/bin"
CLANG="$BIN/${TRIPLE}21-clang"
cd "$WORK/repo/frameos"
VERSION=$(python3 tools/frameos_version.py ../versions.json)
echo "== deps ($VERSION)"
nimble setup 2>&1 | tail -2
echo "== registry (android.frame)"
# static: the driver is one module of this binary, not a .so it dlopens.
python3 tools/generate_driver_sources.py --config "$APP/frame-android.json" \
    --compilation-mode static
echo "== app loaders"
python3 tools/makeapploaders.py
echo "== quickjs $ABI"
QJS="$WORK/quickjs-$ABI"
# QuickJS is compiled outside this script, so the armv7 FPU choice has to be
# on its compiler line: the NDK default for armeabi-v7a is NEON.
QJS_FLAGS=""
if [ "$ABI" = armv7 ]; then
  QJS_FLAGS="-march=armv7-a -mfpu=vfpv3-d16 -mfloat-abi=softfp"
fi
if [ ! -f "$QJS/libquickjs.a" ]; then
  rm -rf "$QJS" && mkdir -p "$QJS" && cd "$QJS"
  curl -sL -o q.tar.xz https://archive.frameos.net/source/vendor/quickjs-2026-06-04-quickts.2.tar.xz
  echo "9d6435424992bd710b28b67e6de10fac57813da8b37ce26913c78343c83d463e  q.tar.xz" | sha256sum -c -
  tar xf q.tar.xz && rm q.tar.xz && mv quickjs-2026-06-04-quickts.2 src
  cd src
  # Only the library: qjsc is not used by this build, and bionic has no
  # libpthread (its symbols are in libc), so LIBS is overridden by hand.
  make -j4 libquickjs.a CC="$CLANG $QJS_FLAGS" AR="$BIN/llvm-ar" LIBS="-lm -ldl" >/dev/null
  cp libquickjs.a "$QJS/"
  cd "$WORK/repo/frameos"
fi
# The generated C includes "quickjs/quickjs.h": $QJS is on the include path.
ln -sfn src "$QJS/quickjs"
echo "== openssl ($OPENSSL_TARGET)"
SSLDIR="$WORK/openssl-$ABI"
# The OpenSSL android config finds the NDK by looking for `clang` on $PATH,
# then uses the per-triple wrapper in that directory.
export PATH="$BIN:$PATH"
# Built again when a build root's copy predates the 16 KB link flag below
# (the stamp is written after it): a cached 4 KB OpenSSL would otherwise be
# copied into every APK from that root.
if [ ! -f "$SSLDIR/lib/libssl.a" ] || [ ! -f "$SSLDIR/.max-page-size-16384" ]; then
  curl -sL -o "$WORK/openssl.tar.gz" https://github.com/openssl/openssl/releases/download/openssl-3.0.16/openssl-3.0.16.tar.gz
  rm -rf "$WORK/openssl-src" && mkdir -p "$WORK/openssl-src"
  tar xf "$WORK/openssl.tar.gz" -C "$WORK/openssl-src" --strip-components=1
  rm "$WORK/openssl.tar.gz"
  cd "$WORK/openssl-src"
  ./Configure "$OPENSSL_TARGET" no-tests shared \
    -D__ANDROID_API__=21 --prefix="$SSLDIR" >/dev/null
  # 16 KB pages: Play requires it of every app targeting Android 15+, and
  # the linker default segment alignment is 4 KB.
  # CNF_LDFLAGS, not LDFLAGS: that one would replace whatever Configure put
  # there; this is appended to the shared libraries link line.
  make -j4 CNF_LDFLAGS="-Wl,-z,max-page-size=16384" >/dev/null
  make install_sw >/dev/null
  touch "$SSLDIR/.max-page-size-16384"
  cd "$WORK/repo/frameos"
fi
echo "== glob (bionic has none)"
# bionic has <glob.h> but its libc defines no glob(3), and walkFiles and
# walkPattern use it; the header is forced in because the call is emitted in
# the calling module, not where glob is declared.
"$CLANG" $QJS_FLAGS -c -O2 -fPIC -I "$APP/board" -o "$WORK/glob-$ABI.o" "$APP/board/glob.c"
echo "== assets (pnpm)"
python3 tools/prepare_assets.py 2>&1 | tail -3

# armv7 is softfp, and the FPU is named: arm64 has none of these flags.
ARCH_ARGS=()
if [ "$ABI" = armv7 ]; then
  EXTRA_C="-march=armv7-a -mfpu=vfpv3-d16 -mfloat-abi=softfp"
  ARCH_ARGS=(--passC:"$EXTRA_C" --passL:"$EXTRA_C")
fi
echo "== runtime $ABI"
nim c --out:"$OUTDIR/frameos-android-$ABI" --nimcache:"$WORK/nimcache-$ABI" \
  -d:useMalloc -d:ssl -d:nimNoGetRandom -d:frameosVersion:"$VERSION" \
  --cpu:$CPU --os:android --cc:clang \
  --clang.exe:"$CLANG" --clang.linkerexe:"$CLANG" \
  --passC:-I"$APP/board" --passC:-include --passC:glob.h \
  --passL:"$WORK/glob-$ABI.o" \
  --passC:-I"$QJS" -d:frameosQuickjsLib:"$QJS/libquickjs.a" --passL:-lm \
  "${ARCH_ARGS[@]}" \
  --passC:-O2 --passC:-ffunction-sections --passC:-fdata-sections \
  --passL:-Wl,--gc-sections --passL:-s \
  --passL:-Wl,-z,max-page-size=16384 \
  src/frameos.nim 2>&1 | tail -40
# OpenSSL is loaded at run time (the Nim static-link branch predates the 1.1
# API that mummy TLS server uses), so both shared libraries travel with the
# runtime: libssl.so.3 for HTTPS and libcrypto.so.3, which the cloud key also
# dlopens.
cp -L "$SSLDIR/lib/libssl.so" "$OUTDIR/frameos-android-$ABI.libssl.so"
cp -L "$SSLDIR/lib/libcrypto.so" "$OUTDIR/frameos-android-$ABI.libcrypto.so"
