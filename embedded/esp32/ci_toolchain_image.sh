#!/usr/bin/env bash
# Prints the tag of the image the ESP32 CI job builds firmware in: the
# Dockerfile's `esp-idf-toolchain` stage (ESP-IDF for both chips and QEMU,
# nothing of this repository), named after a hash of the Dockerfile up to the
# first stage that copies sources in. A tag can therefore only name an image
# built from exactly these toolchain lines.
#
# The job runs ci_build_image.sh in it with the checkout, Nim and the nimble
# packages mounted from the runner (.github/workflows/e2e-docker.yml), instead
# of building the `esp32-ci` target, which first rebuilds the app-builder
# stage (pnpm install, the wasm runtime, the frontend: four minutes of a CI
# run spent on things the firmware never reads). The runner pool's VM image
# carries main's toolchain image under this tag
# (tools/gha-runners/bin/gha-image-warm.sh); anywhere else, or after a change
# to these lines, the job builds it from the esp32-ci registry layer cache.
#
# `ci_toolchain_image.sh esp32-s31` prints the ESP32-S31's instead: the
# Dockerfile's `esp32-s31-toolchain` stage (Espressif's ESP-IDF 6.1 image,
# pinned by digest, and the one package the build wants beside it), named
# after a hash of that stage's lines. The job builds it, which is a pull and
# an apt install; the release's `esp32-s31-ci` stage starts from it. One pin,
# read from the Dockerfile by both workflows.
set -euo pipefail

dockerfile="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)/Dockerfile"
python3 - "$dockerfile" "${1:-}" <<'PY'
import hashlib
import re
import sys

dockerfile, chip = sys.argv[1], sys.argv[2]
if chip == "esp32-s31":
    stage = []
    for line in open(dockerfile, encoding="utf-8"):
        if re.match(r"FROM\s+\S+\s+AS\s+esp32-s31-toolchain\s*$", line):
            stage = [line]
        elif stage and re.match(r"FROM\s", line):
            break
        elif stage:
            stage.append(line)
    if not stage:
        sys.exit("no esp32-s31-toolchain stage in " + dockerfile)
    print("frameos-esp32-s31-toolchain:" + hashlib.sha256("".join(stage).encode()).hexdigest()[:16])
    sys.exit(0)
if chip:
    sys.exit("unknown toolchain: " + chip)

lines = []
for line in open(dockerfile, encoding="utf-8"):
    if re.match(r"FROM\s+\S+\s+AS\s+app-builder\s*$", line):
        break
    lines.append(line)
print("frameos-esp32-toolchain:" + hashlib.sha256("".join(lines).encode()).hexdigest()[:16])
PY
