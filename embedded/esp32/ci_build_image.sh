#!/usr/bin/env bash
# Build the full ESP32 firmware image and check the flash layout we ship.
#
# CI runs this inside the FrameOS Docker image so the packaged native ESP-IDF
# and Nim toolchains are exercised, not a developer's host setup.
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"

# Boot-time default panel only: every supported panel driver is compiled into
# the image and can be selected at runtime (`set panel <key>` / setup portal).
PANEL="${FRAMEOS_SELECTED_PANEL:-EPD_7in5_V2}"
# FRAMEOS_ESP32_PLATFORM names a chip and a flash layout:
#   esp32-s3            full firmware with the on-device Nim renderer, 8MB
#                       OTA A/B layout (the generic release image)
#   esp32-c3            thin-client firmware (no PSRAM on any supported C3
#                       board → no local rendering), 4MB no-OTA layout (the
#                       generic release image)
#   esp32               the classic ESP32 (WROOM-32, no PSRAM): thin-client
#                       firmware like the C3's, 4MB no-OTA layout (the
#                       generic release image)
#   esp32{,-s3,-c3}-{4mb,8mb,16mb,32mb}
#                       the same firmware on an explicit layout — one release
#                       asset per layout, so a board is flashed with the
#                       partition table its chip actually has instead of the
#                       generic image's (docs/todo.md, "the self-hosted backend
#                       flashes what the cloud flashes")
#   esp32-s31           the full firmware for the ESP32-S31 (the Espressif
#                       ESP-Mosaico), 16MB OTA A/B layout, its one image. The
#                       chip is a preview target of ESP-IDF 6.1, so it builds
#                       there (`idf.py --preview`), never on the 5.5 the S3
#                       and C3 build on: FRAMEOS_ESP32_S31_IDF_PATH names that
#                       tree when IDF_PATH is another (the Dockerfile's
#                       esp32-s31-ci stage is Espressif's own image of it).
# The layouts mirror EMBEDDED_FLASH_PROFILES in
# backend/app/tasks/embedded_firmware.py and the partitions*.csv +
# sdkconfig.defaults.* files next to this script.
PLATFORM="${FRAMEOS_ESP32_PLATFORM:-esp32-s3}"
BUILD_NAME="${FRAMEOS_ESP32_BUILD_DIR:-build-ci}"
if [[ "$BUILD_NAME" = /* ]]; then
    BUILD_DIR="$BUILD_NAME"
else
    BUILD_DIR="$SCRIPT_DIR/$BUILD_NAME"
fi

SDKCONFIG_PATH="${FRAMEOS_ESP32_SDKCONFIG:-$BUILD_DIR/sdkconfig}"
QEMU_SMOKE="${FRAMEOS_ESP32_QEMU:-0}"
QEMU_TIMEOUT_SECONDS="${FRAMEOS_ESP32_QEMU_TIMEOUT_SECONDS:-60}"
case "$PLATFORM" in
    esp32-s3)              CHIP="esp32-s3"; LAYOUT="8mb" ;;
    esp32-c3)              CHIP="esp32-c3"; LAYOUT="4mb" ;;
    esp32)                 CHIP="esp32"; LAYOUT="4mb" ;;
    esp32-s3-4mb|esp32-s3-8mb|esp32-s3-16mb|esp32-s3-32mb)
                           CHIP="esp32-s3"; LAYOUT="${PLATFORM#esp32-s3-}" ;;
    esp32-c3-4mb|esp32-c3-8mb|esp32-c3-16mb|esp32-c3-32mb)
                           CHIP="esp32-c3"; LAYOUT="${PLATFORM#esp32-c3-}" ;;
    esp32-4mb|esp32-8mb|esp32-16mb|esp32-32mb)
                           CHIP="esp32"; LAYOUT="${PLATFORM#esp32-}" ;;
    esp32-s31)             CHIP="esp32-s31"; LAYOUT="16mb" ;;
    *)
        echo "Unsupported FRAMEOS_ESP32_PLATFORM: $PLATFORM (expected esp32-s3, esp32-c3, esp32, esp32-s31, or esp32{,-s3,-c3}-{4mb,8mb,16mb,32mb})" >&2
        exit 1
        ;;
esac

# The flash layout: partition table, sdkconfig overlay, and the sizes the
# checks below hold the build to. APP_SLOT_BYTES is the app partition's size
# (factory on 4MB, ota_0/ota_1 elsewhere); a firmware that outgrows it does
# not fit the chip, whatever the merged image says.
case "$LAYOUT" in
    4mb)
        # 4MB modules cannot hold two app slots plus state: one factory app,
        # no OTA.
        LAYOUT_SDKCONFIG_DEFAULTS="$SCRIPT_DIR/sdkconfig.defaults.4mb-no-ota"
        PARTITION_TABLE="partitions_4mb.csv"
        FLASH_SIZE="4MB"
        OTA_SUPPORTED=0
        APP_SLOT_BYTES=$((3520 * 1024))
        ;;
    8mb)
        LAYOUT_SDKCONFIG_DEFAULTS=""
        PARTITION_TABLE="partitions.csv"
        FLASH_SIZE="8MB"
        OTA_SUPPORTED=1
        APP_SLOT_BYTES=$((3520 * 1024))
        ;;
    16mb)
        LAYOUT_SDKCONFIG_DEFAULTS="$SCRIPT_DIR/sdkconfig.defaults.16mb-ota"
        PARTITION_TABLE="partitions_ota_16mb.csv"
        FLASH_SIZE="16MB"
        OTA_SUPPORTED=1
        APP_SLOT_BYTES=$((4032 * 1024))
        ;;
    32mb)
        # The 32MB/16MB-PSRAM boards (e.g. ESP32-S3-ePaper-13.3E6): bigger
        # OTA slots + a 24M state partition.
        LAYOUT_SDKCONFIG_DEFAULTS="$SCRIPT_DIR/sdkconfig.defaults.32mb-ota"
        PARTITION_TABLE="partitions_ota_32mb.csv"
        FLASH_SIZE="32MB"
        OTA_SUPPORTED=1
        APP_SLOT_BYTES=$((4032 * 1024))
        ;;
esac
FLASH_BYTES=$(( ${FLASH_SIZE%MB} * 1024 * 1024 ))

DEFAULT_SDKCONFIG_DEFAULTS="$SCRIPT_DIR/sdkconfig.defaults"
if [[ -n "$LAYOUT_SDKCONFIG_DEFAULTS" ]]; then
    DEFAULT_SDKCONFIG_DEFAULTS="$DEFAULT_SDKCONFIG_DEFAULTS;$LAYOUT_SDKCONFIG_DEFAULTS"
fi
case "$CHIP" in
    esp32-s3)
        IDF_TARGET_NAME="esp32s3"
        ;;
    esp32-c3)
        IDF_TARGET_NAME="esp32c3"
        # The chip overlay applies LAST, after the flash-size profile.
        DEFAULT_SDKCONFIG_DEFAULTS="$DEFAULT_SDKCONFIG_DEFAULTS;$SCRIPT_DIR/sdkconfig.defaults.esp32c3"
        ;;
    esp32)
        IDF_TARGET_NAME="esp32"
        DEFAULT_SDKCONFIG_DEFAULTS="$DEFAULT_SDKCONFIG_DEFAULTS;$SCRIPT_DIR/sdkconfig.defaults.esp32"
        ;;
    esp32-s31)
        IDF_TARGET_NAME="esp32s31"
        DEFAULT_SDKCONFIG_DEFAULTS="$DEFAULT_SDKCONFIG_DEFAULTS;$SCRIPT_DIR/sdkconfig.defaults.esp32s31"
        if [[ -n "${FRAMEOS_ESP32_S31_IDF_PATH:-}" ]]; then
            IDF_PATH="$FRAMEOS_ESP32_S31_IDF_PATH"
        fi
        ;;
esac
# A preview target builds only when idf.py is told it may.
IDF_PREVIEW=()
if [[ "$CHIP" == "esp32-s31" ]]; then
    IDF_PREVIEW=(--preview)
fi
if [[ "$QEMU_SMOKE" == "1" && "$PLATFORM" != "esp32-s3" ]]; then
    echo "QEMU smoke only covers the 8MB esp32-s3 layout (qemu-xtensa)" >&2
    exit 1
fi
SDKCONFIG_DEFAULTS="${FRAMEOS_ESP32_SDKCONFIG_DEFAULTS:-$DEFAULT_SDKCONFIG_DEFAULTS}"
if [[ "$QEMU_SMOKE" == "1" && -z "${FRAMEOS_ESP32_SDKCONFIG_DEFAULTS:-}" ]]; then
    SDKCONFIG_DEFAULTS="$SCRIPT_DIR/sdkconfig.defaults;$SCRIPT_DIR/sdkconfig.qemu.defaults"
fi

# The app version baked into the image descriptor, reported as
# `frameos_version` at enrollment and in every `hello`, and compared against
# the OTA manifest to decide "am I already on this build"
# (main/fos_ota.c). Resolve it HERE and fail loudly if we cannot, because a
# firmware that reports the wrong version is not a cosmetic problem: the
# manifest comparison is a string compare, so a build whose version never
# matches the release re-downloads and re-flashes the same image on every
# check, forever.
#
# v2026.8.13 shipped exactly that. The esp32-ci Docker stage does not copy
# versions.json (only the app-builder stage does), so CMake fell through to
# its "0.0.0-unknown" fallback and every ESP32 on that release re-flashed
# daily. The release workflow now passes FRAMEOS_VERSION explicitly; this
# check is what stops the silent fallback from shipping again.
if [[ -z "${FRAMEOS_VERSION:-}" ]]; then
    versions_json="$SCRIPT_DIR/../../versions.json"
    if [[ -f "$versions_json" ]]; then
        FRAMEOS_VERSION="$(python3 -c '
import json, sys
print(json.load(open(sys.argv[1]))["frameos"].split("+")[0])
' "$versions_json")"
        export FRAMEOS_VERSION
    else
        echo "Cannot determine the firmware version: FRAMEOS_VERSION is unset and" >&2
        echo "$versions_json is missing. Pass FRAMEOS_VERSION=<version> explicitly." >&2
        exit 1
    fi
fi
echo "firmware version: $FRAMEOS_VERSION"

: "${IDF_PATH:=/opt/esp/esp-idf}"
NIM_BIN_DIR="${FRAMEOS_NIM_BIN_DIR:-/opt/nim/bin}"

if [[ -d "$NIM_BIN_DIR" ]]; then
    export PATH="$NIM_BIN_DIR:$PATH"
fi

if [[ ! -f "$IDF_PATH/export.sh" ]]; then
    echo "IDF_PATH does not point at ESP-IDF: $IDF_PATH" >&2
    exit 1
fi

if [[ -e "$SDKCONFIG_PATH" && "${FRAMEOS_ESP32_REUSE_SDKCONFIG:-0}" != "1" ]]; then
    cat >&2 <<EOF
Refusing to reuse existing generated sdkconfig:
  $SDKCONFIG_PATH
Use a fresh FRAMEOS_ESP32_BUILD_DIR or set FRAMEOS_ESP32_REUSE_SDKCONFIG=1.
EOF
    exit 1
fi

if [[ -d "$BUILD_DIR" && "${FRAMEOS_ESP32_REUSE_BUILD:-0}" != "1" ]]; then
    cat >&2 <<EOF
Refusing to reuse existing ESP32 build directory:
  $BUILD_DIR
Use a fresh FRAMEOS_ESP32_BUILD_DIR or set FRAMEOS_ESP32_REUSE_BUILD=1.
EOF
    exit 1
fi

# shellcheck source=/dev/null
. "$IDF_PATH/export.sh" >/dev/null
if [[ -d "$NIM_BIN_DIR" ]]; then
    export PATH="$NIM_BIN_DIR:$PATH"
fi
if [[ "$CHIP" == "esp32-s31" ]]; then
    # The S31 is a target of ESP-IDF 6.1 and later only, and the firmware's
    # 6.x branches (cJSON from the registry, esp_libc, PSA hashing) are what
    # it builds with: say so rather than fail in CMake.
    idf_version="$(idf.py --version)"
    if [[ ! "$idf_version" =~ ^ESP-IDF\ v(6\.[1-9]|6\.[1-9][0-9]|[7-9]\.) ]]; then
        echo "The ESP32-S31 builds on ESP-IDF 6.1 or later; $IDF_PATH is $idf_version." >&2
        echo "Set FRAMEOS_ESP32_S31_IDF_PATH to a 6.1 tree (or build in the Dockerfile's esp32-s31-ci stage)." >&2
        exit 1
    fi
fi

mkdir -p "$BUILD_DIR"
cd "$SCRIPT_DIR"

export FRAMEOS_SELECTED_PANEL="$PANEL"
export IDF_TARGET="$IDF_TARGET_NAME"
echo "Building FrameOS ESP32 firmware for $PLATFORM ($CHIP, $FLASH_SIZE flash, $PARTITION_TABLE; all panels compiled in, default panel $FRAMEOS_SELECTED_PANEL)"
if [[ "$CHIP" == "esp32-c3" || "$CHIP" == "esp32" ]]; then
    # Thin client: leave nimcache empty so the stub links in. A stale S3
    # nimcache from an earlier build must not leak into another chip's image.
    # The S31 runs the whole runtime, like the S3.
    ./build_nim.sh clean
else
    ./build_nim.sh
fi
idf.py "${IDF_PREVIEW[@]}" -B "$BUILD_DIR" \
    -D SDKCONFIG="$SDKCONFIG_PATH" \
    -D SDKCONFIG_DEFAULTS="$SDKCONFIG_DEFAULTS" \
    reconfigure build merge-bin

# Kconfig drops a setting it does not know without a word, and what it kept out
# of the image comes back. The S3's alone: the other chips' overlays turn
# PSRAM and Bluetooth off under the settings of sdkconfig.defaults, and QEMU's
# is no image anybody runs.
if [[ "$CHIP" == "esp32-s3" && "$QEMU_SMOKE" != "1" ]]; then
    IFS=';' read -r -a asked_defaults <<<"$SDKCONFIG_DEFAULTS"
    python "$SCRIPT_DIR/tools/check_sdkconfig.py" "$SDKCONFIG_PATH" \
        "$BUILD_DIR/config/kconfig_menus.json" "${asked_defaults[@]}"
fi

# link_order.txt may name objects of ESP-IDF's and the toolchain's as well as
# FrameOS's own. One that ESP-IDF's linker script places itself (code it sends
# to IRAM) must not be in it: no image from a build where one is.
if [[ "$CHIP" == "esp32-s3" ]]; then
    python "$SCRIPT_DIR/tools/link_order.py" verify \
        --build-dir "$BUILD_DIR" --order "$SCRIPT_DIR/link_order.txt"
fi

require_line() {
    local pattern="$1"
    local file="$2"
    if ! grep -Eq "$pattern" "$file"; then
        echo "Missing expected pattern in $file: $pattern" >&2
        exit 1
    fi
}

file_size() {
    local path="$1"
    local size
    if size="$(stat -c '%s' "$path" 2>/dev/null)"; then
        echo "$size"
    else
        stat -f '%z' "$path"
    fi
}

require_line '^CONFIG_ESP_MAIN_TASK_STACK_SIZE=8192$' "$SDKCONFIG_PATH"
# The console must answer on UART0 (boards whose USB-C is a USB-UART bridge,
# e.g. Seeed reTerminal E10xx) as well as on the chip's USB-Serial/JTAG port.
# The classic ESP32 has no USB-Serial/JTAG: UART0 is its only console.
require_line '^CONFIG_ESP_CONSOLE_UART_DEFAULT=y$' "$SDKCONFIG_PATH"
if [[ "$QEMU_SMOKE" != "1" && "$CHIP" != "esp32" ]]; then
    require_line '^CONFIG_ESP_CONSOLE_SECONDARY_USB_SERIAL_JTAG=y$' "$SDKCONFIG_PATH"
fi
require_line "^CONFIG_IDF_TARGET=\"$IDF_TARGET_NAME\"\$" "$SDKCONFIG_PATH"
require_line "^CONFIG_ESPTOOLPY_FLASHSIZE=\"$FLASH_SIZE\"\$" "$SDKCONFIG_PATH"
require_line "^CONFIG_PARTITION_TABLE_CUSTOM_FILENAME=\"$PARTITION_TABLE\"\$" "$SDKCONFIG_PATH"

# pixie's raster modules, frameos/utils/resample and js_runtime/pixel_ops compile at -O2
# (components/frameos_nim/CMakeLists.txt FRAMEOS_NIM_HOT_MODULES, matched by
# the generated C file's name). A name the list does not match is silently -Os:
# the list once held only the ROT13'd names nixpkgs' Nim writes, and every
# image built with the official Nim (this one) drew DVD Logo Bounce on the
# SenseCAP Indicator ~5 ms a frame slower, unnoticed (2026-11-10).
if [[ "$CHIP" == "esp32-s3" || "$CHIP" == "esp32-s31" ]]; then
    python3 - "$BUILD_DIR/compile_commands.json" <<'PY'
import json
import sys

commands = json.load(open(sys.argv[1]))
hot = {
    "pixie/paths": ("@spixie@spaths.nim.c", "@fcvkvr@fcnguf.nim.c"),
    "pixie/images": ("@spixie@simages.nim.c", "@fcvkvr@fvzntrf.nim.c"),
    "pixie/blends": ("@spixie@sblends.nim.c", "@fcvkvr@foyraqf.nim.c"),
    "pixie/internal": ("@spixie@sinternal.nim.c", "@fcvkvr@fvagreany.nim.c"),
    "pixie/rgb565": ("@spixie@srgb565.nim.c", "@fcvkvr@feto565.nim.c"),
    "pixie/common": ("@spixie@scommon.nim.c", "@fcvkvr@fpbzzba.nim.c"),
    "pixie/paints": ("@spixie@spaints.nim.c", "@fcvkvr@fcnvagf.nim.c"),
    "frameos/utils/resample": ("@sframeos@sutils@sresample.nim.c", "@fsenzrbf@fhgvyf@ferfnzcyr.nim.c"),
    "frameos/js_runtime/pixel_ops": ("@sframeos@sjs_runtime@spixel_ops.nim.c", "@fsenzrbf@fwf_ehagvzr@fcvkry_bcf.nim.c"),
    "frameos/js_runtime/typed_ops": ("@sframeos@sjs_runtime@styped_ops.nim.c", "@fsenzrbf@fwf_ehagvzr@fglcrq_bcf.nim.c"),
}
problems = []
for module, names in hot.items():
    entries = [c for c in commands if c["file"].endswith(names)]
    if not entries:
        problems.append(f"{module}: no generated C file in the build")
        continue
    for entry in entries:
        command = entry.get("command") or " ".join(entry.get("arguments", []))
        if " -O2" not in f" {command} ":
            problems.append(f"{module}: {entry['file'].rsplit('/', 1)[-1]} built without -O2")
        # FOS_COLD_OPTIONS (the project's CMakeLists.txt) are for the others.
        if "-fno-move-loop-invariants" in command:
            problems.append(f"{module}: {entry['file'].rsplit('/', 1)[-1]} built without the passes its loops need")
if problems:
    print("Hot Nim modules not at -O2 (components/frameos_nim/CMakeLists.txt):", file=sys.stderr)
    for problem in problems:
        print("  " + problem, file=sys.stderr)
    sys.exit(1)
print(f"hot Nim modules at -O2: {len(hot)}")
PY
fi
if [[ "$OTA_SUPPORTED" == "1" ]]; then
    require_line '^CONFIG_BOOTLOADER_APP_ROLLBACK_ENABLE=y$' "$SDKCONFIG_PATH"
elif grep -Eq '^CONFIG_BOOTLOADER_APP_ROLLBACK_ENABLE=y$' "$SDKCONFIG_PATH"; then
    # One factory slot: rollback would have nothing to roll back to.
    echo "Rollback is enabled in $SDKCONFIG_PATH but the $LAYOUT layout has no OTA slot" >&2
    exit 1
fi
if [[ "$LAYOUT" == "32mb" ]]; then
    # 24M SPIFFS needs 512-byte pages; 256-byte pages cap out at 16MB and the
    # mount fails ESP_ERR_INVALID_ARG at runtime (scene upload 500s).
    require_line '^CONFIG_SPIFFS_PAGE_SIZE=512$' "$SDKCONFIG_PATH"
fi
if [[ "$QEMU_SMOKE" == "1" ]]; then
    require_line '^CONFIG_ESP_CONSOLE_UART_DEFAULT=y$' "$SDKCONFIG_PATH"
    require_line '^CONFIG_LOG_DEFAULT_LEVEL_INFO=y$' "$SDKCONFIG_PATH"
    require_line '^# CONFIG_SPIRAM is not set$' "$SDKCONFIG_PATH"
fi

PARTITION_DUMP="$BUILD_DIR/partition-table.generated.csv"
python3 "$IDF_PATH/components/partition_table/gen_esp32part.py" \
    "$BUILD_DIR/partition_table/partition-table.bin" > "$PARTITION_DUMP"

# The partition table the image actually carries, per layout. These are what
# the flasher's write plan (frontend embeddedFlashImage.ts) and the device's
# OTA code assume; a partitions*.csv edit that moves them must show up here.
case "$LAYOUT" in
    4mb)
        require_line '^factory,app,factory,0x10000,3520K,' "$PARTITION_DUMP"
        require_line '^state,data,spiffs,0x380000,512K,' "$PARTITION_DUMP"
        ;;
    8mb)
        require_line '^otadata,data,ota,0xd000,8K,' "$PARTITION_DUMP"
        require_line '^ota_0,app,ota_0,0x10000,3520K,' "$PARTITION_DUMP"
        require_line '^ota_1,app,ota_1,0x380000,3520K,' "$PARTITION_DUMP"
        require_line '^state,data,spiffs,0x6f0000,1M,' "$PARTITION_DUMP"
        ;;
    16mb)
        require_line '^otadata,data,ota,0xf000,8K,' "$PARTITION_DUMP"
        require_line '^ota_0,app,ota_0,0x20000,4032K,' "$PARTITION_DUMP"
        require_line '^ota_1,app,ota_1,0x410000,4032K,' "$PARTITION_DUMP"
        require_line '^state,data,spiffs,0x800000,8M,' "$PARTITION_DUMP"
        ;;
    32mb)
        require_line '^otadata,data,ota,0xf000,8K,' "$PARTITION_DUMP"
        require_line '^ota_0,app,ota_0,0x20000,4032K,' "$PARTITION_DUMP"
        require_line '^ota_1,app,ota_1,0x410000,4032K,' "$PARTITION_DUMP"
        require_line '^state,data,spiffs,0x800000,24M,' "$PARTITION_DUMP"
        ;;
esac

APP_BIN="$BUILD_DIR/frameos_esp32.bin"
MERGED_BIN="$BUILD_DIR/merged-binary.bin"
BOOTLOADER_BIN="$BUILD_DIR/bootloader/bootloader.bin"
PARTITION_BIN="$BUILD_DIR/partition_table/partition-table.bin"

APP_BYTES="$(file_size "$APP_BIN")"
MERGED_BYTES="$(file_size "$MERGED_BIN")"
BOOTLOADER_BYTES="$(file_size "$BOOTLOADER_BIN")"
PARTITION_BYTES="$(file_size "$PARTITION_BIN")"

if (( APP_BYTES > APP_SLOT_BYTES )); then
    echo "App binary is too large: $APP_BYTES bytes > $APP_SLOT_BYTES byte OTA slot" >&2
    exit 1
fi

if (( MERGED_BYTES > FLASH_BYTES )); then
    echo "Merged image is too large: $MERGED_BYTES bytes > $FLASH_BYTES byte flash" >&2
    exit 1
fi

echo "ESP32 app binary: $APP_BYTES bytes ($((APP_SLOT_BYTES - APP_BYTES)) bytes free in OTA slot)"
echo "ESP32 merged image: $MERGED_BYTES bytes"
echo "ESP32 bootloader: $BOOTLOADER_BYTES bytes"
echo "ESP32 partition table: $PARTITION_BYTES bytes"

# One JSON size document per build: totals, OTA-slot headroom and a
# per-subsystem breakdown of the linker map. CI diffs it against the latest
# release in a sticky PR comment and the release workflow publishes it as a
# release asset (the next PR's baseline). Best effort by design — a size
# report must never fail a build that produced a valid image.
SIZE_JSON="$BUILD_DIR/firmware-size.json"
if ! python "$SCRIPT_DIR/tools/firmware_size.py" measure \
    --build-dir "$BUILD_DIR" \
    --platform "$PLATFORM" \
    --version "$FRAMEOS_VERSION" \
    --app-slot-bytes "$APP_SLOT_BYTES" \
    --flash-bytes "$FLASH_BYTES" \
    --out "$SIZE_JSON"; then
    echo "warning: firmware size report failed; continuing without $SIZE_JSON" >&2
fi

# How many calls the link left in their long form (tools/link_order.py, the
# header says what that is), and what link_order.txt no longer matches: the
# sign that the order wants writing again. Best effort, like the size report.
if [[ "$CHIP" == "esp32-s3" ]]; then
    python "$SCRIPT_DIR/tools/link_order.py" measure \
        --build-dir "$BUILD_DIR" --order "$SCRIPT_DIR/link_order.txt" ||
        echo "warning: link order report failed" >&2
fi

if [[ "$QEMU_SMOKE" != "1" ]]; then
    exit 0
fi

if ! command -v qemu-system-xtensa >/dev/null; then
    echo "qemu-system-xtensa not found on PATH; install ESP-IDF qemu-xtensa" >&2
    exit 1
fi

if ! command -v timeout >/dev/null; then
    echo "timeout not found on PATH; QEMU smoke test needs GNU coreutils timeout" >&2
    exit 1
fi

# The image links libm's names to the functions under their errno wrappers
# (CMakeLists.txt, FOS_LIBM_NAMES): newlib itself says whether that is still
# the same numbers, on the toolchain this image was built with.
LIBM_NAMES_ELF="$BUILD_DIR/libm_names.elf"
LIBM_NAMES_LOG="$BUILD_DIR/libm_names.log"
xtensa-esp32s3-elf-gcc -O2 -fno-builtin -specs=sim.elf.specs -specs=sys.qemu.specs \
    "$SCRIPT_DIR/main/tests/libm_names.c" -o "$LIBM_NAMES_ELF" -lm 2> "$BUILD_DIR/libm_names.link.log" || {
    cat "$BUILD_DIR/libm_names.link.log" >&2
    echo "main/tests/libm_names.c did not build against the toolchain's newlib" >&2
    exit 1
}
timeout 300 qemu-system-xtensa -machine esp32s3 -nographic -semihosting \
    -kernel "$LIBM_NAMES_ELF" > "$LIBM_NAMES_LOG" 2>&1 || true
grep '^libm_names:' "$LIBM_NAMES_LOG" || true
if ! grep -Eq '^libm_names: same [0-9]{6,}, different 0\s*$' "$LIBM_NAMES_LOG"; then
    cat "$LIBM_NAMES_LOG" >&2
    echo "libm's names are not the functions under them any more: see CMakeLists.txt FOS_LIBM_NAMES" >&2
    exit 1
fi

QEMU_LOG="$BUILD_DIR/qemu-smoke.log"
set +e
timeout "${QEMU_TIMEOUT_SECONDS}" idf.py -B "$BUILD_DIR" qemu > "$QEMU_LOG" 2>&1
QEMU_STATUS=$?
set -e

cat "$QEMU_LOG"
if [[ "$QEMU_STATUS" != "0" && "$QEMU_STATUS" != "124" ]]; then
    echo "QEMU exited with unexpected status $QEMU_STATUS" >&2
    exit "$QEMU_STATUS"
fi

if grep -Eq 'Guru Meditation|panic_abort|abort\(\)|Backtrace:' "$QEMU_LOG"; then
    echo "QEMU boot log contains a panic or abort" >&2
    exit 1
fi

require_line 'Loaded app from partition at offset 0x10000' "$QEMU_LOG"
require_line 'cpu_start: Multicore app' "$QEMU_LOG"
require_line 'Project name:[[:space:]]+frameos_esp32' "$QEMU_LOG"
if grep -Eq 'frameos: FrameOS .* booting from ota_0' "$QEMU_LOG"; then
    echo "ESP32 QEMU smoke loaded ota_0 and reached FrameOS app_main"
else
    echo "ESP32 QEMU smoke loaded ota_0 and reached ESP-IDF app startup"
fi
