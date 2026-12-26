#!/usr/bin/env bash
# Compile the FrameOS embedded Nim runtime (frameos/src/embedded) to C and
# drop it into components/frameos_nim/nimcache for the IDF build.
#
#   ./build_nim.sh          # build nimcache
#   ./build_nim.sh clean    # remove nimcache (firmware falls back to stub)
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
REPO_ROOT="$(cd "$SCRIPT_DIR/../.." && pwd)"
FRAMEOS_DIR="$REPO_ROOT/frameos"
NIMCACHE="$SCRIPT_DIR/components/frameos_nim/nimcache"

if [[ "${1:-}" == "clean" ]]; then
    rm -rf "$NIMCACHE"
    echo "removed $NIMCACHE"
    exit 0
fi

command -v nim >/dev/null || { echo "nim not found on PATH" >&2; exit 1; }

rm -rf "$NIMCACHE"
mkdir -p "$NIMCACHE"

# Extra Nim defines for a measurement build (e.g. "-d:memProbe"); empty for
# the release image.
EXTRA_NIM_FLAGS="${FRAMEOS_EXTRA_NIM_FLAGS:-}"
# nimble.paths at nimble.lock's packages, every one of them (nimble setup
# when it is missing or older than the lock).
python3 "$FRAMEOS_DIR/tools/nimble_paths.py"

if [[ -n "${FRAMEOS_PIXIE_PATH:-}" ]]; then
    if [[ ! -d "$FRAMEOS_PIXIE_PATH/src/pixie" ]]; then
        echo "FRAMEOS_PIXIE_PATH must point to a pixie checkout with src/pixie/" >&2
        exit 1
    fi
    echo "using explicit FRAMEOS_PIXIE_PATH=$FRAMEOS_PIXIE_PATH"
fi

cd "$FRAMEOS_DIR"

# The JS preludes and the scene programs' kit as bytecode built into the image
# (src/assets/prelude_bytecode.nim, docs/perf-todo.md): a host build of the
# same QuickJS compiles them once here instead of the device compiling ~10 KB
# of JavaScript at every interpreter start and scene program. The tool links quickjs/libquickjs.a, the host library beside the
# sources the firmware compiles; their VERSION is one file.
echo "compiling the JS preludes to bytecode"
# A host QuickJS from the same sources the firmware compiles, without
# quickjs-libc (the tool needs none of it), so the tool links whatever libc
# this host has: the prebuilt quickjs/libquickjs.a was built elsewhere and
# did not link in the CI image (glibc's __isoc23_strtol, 2026-11-07).
HOST_QJS="build/quickjs-host"
mkdir -p "$HOST_QJS"
QJS_VERSION="$(tr -d '[:space:]' < quickjs/VERSION)"
# Side by side, and through ccache when the caller keeps one (CI's firmware
# legs set CCACHE_DIR): quickjs.c alone is most of the ~30 s these took one
# after another in a fresh CI checkout, every leg, every run (2026-11-14).
host_cc=(gcc)
if [[ -n "${CCACHE_DIR:-}" ]] && command -v ccache >/dev/null; then
    host_cc=(ccache gcc)
fi
pids=()
for src in quickjs libregexp libunicode cutils dtoa; do
    if [[ ! -f "$HOST_QJS/$src.o" || quickjs/$src.c -nt "$HOST_QJS/$src.o" ]]; then
        "${host_cc[@]}" -O2 -D_GNU_SOURCE -DCONFIG_VERSION="\"$QJS_VERSION\"" -Iquickjs -c "quickjs/$src.c" -o "$HOST_QJS/$src.o" &
        pids+=("$!")
    fi
done
# (The guarded expansion: an empty array is "unbound" to macOS's bash 3.2.)
for pid in ${pids[@]+"${pids[@]}"}; do
    wait "$pid"
done
rm -f "$HOST_QJS/libquickjs.a"
ar rcs "$HOST_QJS/libquickjs.a" "$HOST_QJS"/*.o
nim c --hints:off -d:release -d:frameosQuickjsNoLibc -d:frameosQuickjsLib="$HOST_QJS/libquickjs.a" \
    -o:build/prelude_bytecode tools/prelude_bytecode.nim
./build/prelude_bytecode

# -d:pixieNoPpm drops pixie's Netpbm (P3/P6) codec, ~7.4 KB of an image that
# runs at 93% of its OTA slot. No frame is ever handed a .ppm: the format has
# no place in a web fetch, a scene asset or an upload, and every other decoder
# stays. Pi builds keep it (flash is not scarce there).
# -d:pixieNoQoi drops the QOI codec the same way, for the same reason.
# -d:pixieNoOpenType drops pixie's whole-parse OpenType reader: every font on
# an ESP32 is read where it lies (the built-in indexed face, the card's
# TrueType files), so no typeface ever had an OpenType, but each accessor
# still asked for one, and that kept 14 KB of the reader in the image.
# -d:nimStringHash2 hashes strings with murmur instead of FarmHash, whose
# 64-bit arithmetic is 3 KB on a 32-bit core. No string hash leaves the
# runtime, so only the order a string-keyed Table iterates in changes.
# shellcheck disable=SC2086
nim c \
    $EXTRA_NIM_FLAGS \
    --compileOnly \
    --os:freertos \
    --cpu:esp \
    --mm:orc \
    --threads:off \
    --exceptions:goto \
    --noMain \
    --opt:size \
    -d:release \
    -d:useMalloc \
    -d:noSignalHandler \
    -d:frameosEmbedded \
    -d:frameosPreludeBytecode \
    -d:pixieNoPpm \
    -d:pixieNoQoi \
    -d:pixieNoOpenType \
    -d:nimStringHash2 \
    --nimcache:"$NIMCACHE" \
    src/embedded/embedded_main.nim

# The generated C includes nimbase.h from the compiler's lib dir
NIM_LIB="$(nim --hints:off dump --dump.format:json dummy 2>/dev/null | python3 -c 'import json,sys; print(json.load(sys.stdin)["libpath"])')"
cp "$NIM_LIB/nimbase.h" "$NIMCACHE/"
# (A Nim from a read-only store, flox's or nix's, copies a read-only file.)
chmod u+w "$NIMCACHE/nimbase.h"
# ...and ends with the firmware's own macros over it (~45 KB of flash).
echo '#include "../fos_nimbase.h"' >> "$NIMCACHE/nimbase.h"
# They read the error flag as the word src/embedded/patched_excpt.nim makes it,
# through a macro nothing else may use: a Nim that writes either another way
# stops the build here.
if ! grep -qE '^N_LIB_PRIVATE NU32 nimInErrorMode__\w+;' "$NIMCACHE"/*.c; then
    echo "build_nim.sh: the error flag is not the word fos_nimbase.h reads" >&2
    exit 1
fi
other_uses="$(grep -hoE 'NIM_UNLIKELY\(.{9}' "$NIMCACHE"/*.c | sort -u | grep -vF 'NIM_UNLIKELY(*nimErr_)' || true)"
if [[ -n "$other_uses" ]]; then
    # Nim's `unlikely` (std/deques has one) is NIM_UNLIKELY too: the macro
    # reads its argument's address, which a comparison has not.
    echo "build_nim.sh: NIM_UNLIKELY is used for more than the error flag, which fos_nimbase.h's macro reads as a word: $other_uses" >&2
    exit 1
fi
# A failed index, range or field check goes to the raisers of
# src/embedded/patched_excpt.nim, which take no values: fos_nimbase.h has a
# macro per raiser of Nim's. A Nim that names its own another way would leave
# those macros matching nothing and the image 13 KB bigger without a word.
for raiser in 'raiseIndexError2)(NI ' 'raiseRangeErrorI)(NI64 ' 'raiseFieldErrorStr)(NimStringV2 ' \
    'fosIndexDefect)(void)' 'fosRangeDefect)(void)' 'fosFieldDefect)(void)'; do
    if ! grep -qF "N_LIB_PRIVATE N_NOINLINE(void, $raiser" "$NIMCACHE"/*.c; then
        echo "build_nim.sh: no '$raiser' in the generated C: fos_nimbase.h's macros for a failed check match nothing" >&2
        exit 1
    fi
done

# Only *.c is compiled; drop the json metadata to keep the component clean
rm -f "$NIMCACHE"/*.json

# No error check after a call that cannot raise (~22 KB of flash; see the
# script). Before the folds: it only takes lines out of function bodies.
python3 "$SCRIPT_DIR/tools/drop_nim_dead_checks.py" "$NIMCACHE"

# A string or a seq let go is one call, not two tests and a call written out
# (~12 KB of flash; see the script). After the pass above, to which a call it
# does not know may raise; the -O2 modules stay as Nim wrote them (the
# component's FRAMEOS_NIM_HOT_MODULES, the same names).
python3 "$SCRIPT_DIR/tools/call_nim_frees.py" \
    --keep=@spixie@spaths.nim.c --keep=@fcvkvr@fcnguf.nim.c \
    --keep=@spixie@simages.nim.c --keep=@fcvkvr@fvzntrf.nim.c \
    --keep=@spixie@sblends.nim.c --keep=@fcvkvr@foyraqf.nim.c \
    --keep=@spixie@sinternal.nim.c --keep=@fcvkvr@fvagreany.nim.c \
    --keep=@spixie@srgb565.nim.c --keep=@fcvkvr@feto565.nim.c \
    --keep=@spixie@scommon.nim.c --keep=@fcvkvr@fpbzzba.nim.c \
    --keep=@spixie@spaints.nim.c --keep=@fcvkvr@fcnvagf.nim.c \
    --keep=@sframeos@sutils@sresample.nim.c --keep=@fsenzrbf@fhgvyf@ferfnzcyr.nim.c \
    --keep=@sframeos@sjs_runtime@spixel_ops.nim.c --keep=@fsenzrbf@fwf_ehagvzr@fcvkry_bcf.nim.c \
    --keep=@sframeos@sjs_runtime@styped_ops.nim.c --keep=@fsenzrbf@fwf_ehagvzr@fglcrq_bcf.nim.c \
    "$NIMCACHE"

# One out-of-line copy of each inline helper instead of one per C file
# (~30 KB of flash; see the script).
python3 "$SCRIPT_DIR/tools/fold_nim_inlines.py" "$NIMCACHE"

# One copy of each string literal that several modules hold, instead of one
# per C file (~28 KB of flash; see the script).
python3 "$SCRIPT_DIR/tools/fold_nim_strings.py" "$NIMCACHE"

echo "nimcache ready: $(ls "$NIMCACHE" | wc -l | tr -d ' ') files in $NIMCACHE"
