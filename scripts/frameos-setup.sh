#!/bin/sh
set -eu

# The release the installer downloads. A provider serving this script stamps
# the marked line with the newest published release at request time
# (cloud/apps/auth-web/app/install.sh/route.ts), so fresh installs track
# releases without anyone editing this pin — it went stale once already and
# installed a months-old build. An explicit FRAMEOS_RELEASE_VERSION always
# wins; the pin is only the fallback for running this script straight from
# the repo. Keep the marker comment: the route refuses to serve the script
# without it.
FRAMEOS_RELEASE_VERSION_DEFAULT="2026.12.10" # __FRAMEOS_RELEASE_VERSION_DEFAULT__
FRAMEOS_RELEASE_VERSION="${FRAMEOS_RELEASE_VERSION:-$FRAMEOS_RELEASE_VERSION_DEFAULT}"
FRAMEOS_RELEASE_BASE_URL="${FRAMEOS_RELEASE_BASE_URL:-https://github.com/FrameOS/frameos/releases/download/}"
# The FrameOS release signing key (minisign Ed25519, as an RFC 8410 SPKI so
# openssl can read it) — byte-for-byte the key in frameos/src/frameos/ota_pubkey.nim
# and backend/app/utils/release_signing.py, which a backend test pins. Not an
# environment override on purpose: whoever can set the installer's environment
# already runs as root, and a hostile mirror behind FRAMEOS_RELEASE_BASE_URL
# must never be able to bring its own key along.
FRAMEOS_RELEASE_SIGNING_KEY_SPKI="MCowBQYDK2VwAyEA0LvFbK8ePu0fSujVkabbyzo0gEppxSV3qhyBHQfaoMw="
# Test builds only (scripts/tests/test_frameos_setup.py signs its fake
# release with a throwaway key). Whoever can set this runs the script as
# root already, so it takes nothing away — but it is announced, every time.
if [ -n "${FRAMEOS_RELEASE_SIGNING_KEY_SPKI_OVERRIDE:-}" ]; then
  FRAMEOS_RELEASE_SIGNING_KEY_SPKI="$FRAMEOS_RELEASE_SIGNING_KEY_SPKI_OVERRIDE"
  echo "WARNING: release signing key overridden by FRAMEOS_RELEASE_SIGNING_KEY_SPKI_OVERRIDE — test builds only" >&2
fi
FRAMEOS_DIR="${FRAMEOS_DIR:-/srv/frameos}"
FRAMEOS_REMOTE_DIR="${FRAMEOS_REMOTE_DIR:-${FRAMEOS_AGENT_DIR:-/srv/frameos/remote}}"
FRAMEOS_ASSETS_DIR="${FRAMEOS_ASSETS_DIR:-/srv/assets}"
# Cloud-managed enrollment (docs/cloud-frames.md, flow "install script"):
# a single-use claim token from the account's "Add frame" panel. When set,
# the frame enrolls with the cloud on first start and the self-hosted
# backend connection is disabled — a frame has exactly one control plane.
FRAMEOS_CLAIM_TOKEN="${FRAMEOS_CLAIM_TOKEN:-}"
# A provider serving this script rewrites the marked line below to its own
# origin (cloud/apps/auth-web/app/install.sh/route.ts), so its install command
# does not have to repeat the URL the script was just downloaded from. An
# explicit FRAMEOS_CLOUD_URL always wins. Keep the marker comment: the route
# refuses to serve the script without it rather than silently pointing a frame
# at the wrong provider.
FRAMEOS_CLOUD_URL_DEFAULT="https://cloud.frameos.net" # __FRAMEOS_CLOUD_URL_DEFAULT__
FRAMEOS_CLOUD_URL="${FRAMEOS_CLOUD_URL:-$FRAMEOS_CLOUD_URL_DEFAULT}"
# One entry per release tarball (backend/app/utils/release_targets.py keeps
# the matrix; a test holds this line to it). Older releases cannot borrow a
# newer build: bookworm's binary needs glibc 2.34+, bullseye ships 2.31.
SUPPORTED_RELEASES="debian:bookworm debian:trixie ubuntu:24.04 ubuntu:26.04"
SUPPORTED_ARCHES="arm64 armhf armv6 amd64"
TTY="/dev/tty"
GENERATED_ADMIN_PASSWORD=""

if [ ! -r "$TTY" ] || [ ! -w "$TTY" ] || ! ( : <"$TTY" ) 2>/dev/null; then
  TTY=""
fi

# Where prompts read from and print to. Ubuntu ships sudo with
# `Defaults use_pty`: the command runs on a freshly created pty, and
# depending on how the terminal session was set up (seen with `sudo sh
# install.sh` inside an OrbStack VM terminal), /dev/tty there can be a
# device the relay never feeds — the first question then hangs with nothing
# on screen. When stdin IS a terminal, use stdin/stderr for the dialogue:
# they are the streams sudo's relay demonstrably serves (all the apt output
# arrived through them). /dev/tty remains for `curl | sudo sh`, where stdin
# is the script pipe. Empty TTY still means "unattended" below.
TTY_READ="$TTY"
if [ -t 0 ]; then
  TTY_READ=""
fi

# Unattended installs answer nothing: every question takes its default. This is
# opt-in, NOT implied by a claim token — a cloud install is still a person at a
# terminal who wants to pick the display and set an admin password, and reading
# from /dev/tty works fine there even though stdin is the curl pipe.
case "$(printf '%s' "${FRAMEOS_UNATTENDED:-}" | tr '[:upper:]' '[:lower:]')" in
  1|y|yes|true|on) TTY="" ;;
esac

say() {
  printf '%s\n' "$*"
}

warn() {
  printf '%s\n' "$*" >&2
}

die() {
  warn "$*"
  exit 1
}

need_cmd() {
  if ! command -v "$1" >/dev/null 2>&1; then
    die "Missing required command: $1"
  fi
}

# The device's reachable IPv4, so the closing message can print an admin URL
# someone can actually click instead of "http://<frame-ip>:8787/". Empty when
# nothing is routable yet (e.g. WiFi comes up after a reboot).
frame_lan_ip() {
  lan_ip=""
  if command -v hostname >/dev/null 2>&1; then
    # hostname -I is Debian/Ubuntu-specific but present on every supported OS;
    # the first entry is the primary interface address.
    lan_ip="$(hostname -I 2>/dev/null | awk '{print $1}')" || lan_ip=""
  fi
  if [ -z "$lan_ip" ] && command -v ip >/dev/null 2>&1; then
    lan_ip="$(ip -4 route get 1.1.1.1 2>/dev/null | awk '{for (i = 1; i < NF; i++) if ($i == "src") { print $(i + 1); exit }}')" || lan_ip=""
  fi
  printf '%s' "$lan_ip"
}

say_admin_panel_url() {
  panel_ip="$(frame_lan_ip)"
  if [ -n "$panel_ip" ]; then
    say "Open the local admin panel at http://$panel_ip:$FRAMEOS_FRAME_PORT/"
    # mDNS usually resolves on home networks; offer it as the stable name.
    panel_host="$(hostname 2>/dev/null || true)"
    if [ -n "$panel_host" ]; then
      say "  (or http://$panel_host.local:$FRAMEOS_FRAME_PORT/ if your network resolves mDNS)"
    fi
  else
    say "Open the local admin panel at http://<frame-ip>:$FRAMEOS_FRAME_PORT/ once the device is on the network."
  fi
}

prompt_out() {
  if [ -n "$TTY" ] && [ -n "$TTY_READ" ]; then
    printf '%s' "$*" >"$TTY_READ"
  else
    printf '%s' "$*" >&2
  fi
}

prompt_line() {
  if [ -n "$TTY" ] && [ -n "$TTY_READ" ]; then
    printf '%s\n' "$*" >"$TTY_READ"
  else
    printf '%s\n' "$*" >&2
  fi
}

ask() {
  prompt="$1"
  default="${2:-}"
  answer=""
  if [ -n "$default" ]; then
    prompt_out "$prompt [$default]: "
  else
    prompt_out "$prompt: "
  fi
  if [ -n "$TTY" ]; then
    if [ -n "$TTY_READ" ]; then
      IFS= read -r answer <"$TTY_READ" || answer=""
    else
      IFS= read -r answer || answer=""
    fi
  fi
  if [ -z "$answer" ]; then
    answer="$default"
  fi
  printf '%s\n' "$answer"
}

ask_required() {
  prompt="$1"
  default="${2:-}"
  while :; do
    answer="$(ask "$prompt" "$default")"
    if [ -n "$answer" ]; then
      printf '%s\n' "$answer"
      return
    fi
    if [ -z "$TTY" ]; then
      die "No terminal is available to ask: $prompt"
    fi
    warn "A value is required."
  done
}

ask_yes_no() {
  prompt="$1"
  default="${2:-n}"
  while :; do
    case "$default" in
      y|Y|yes|YES|true|1) suffix="Y/n" ;;
      *) suffix="y/N" ;;
    esac
    answer="$(ask "$prompt ($suffix)" "")"
    if [ -z "$answer" ]; then
      answer="$default"
    fi
    case "$answer" in
      y|Y|yes|YES|true|TRUE|1) printf '%s\n' "true"; return ;;
      n|N|no|NO|false|FALSE|0) printf '%s\n' "false"; return ;;
      *) warn "Please answer yes or no." ;;
    esac
  done
}

ask_secret() {
  prompt="$1"
  default_marker="${2:-}"
  answer=""
  if [ -n "$default_marker" ]; then
    prompt_out "$prompt [$default_marker]: "
  else
    prompt_out "$prompt: "
  fi
  if [ -n "$TTY" ]; then
    if [ -n "$TTY_READ" ]; then
      old_stty="$(stty -g <"$TTY_READ" 2>/dev/null || true)"
      stty -echo <"$TTY_READ" 2>/dev/null || true
      IFS= read -r answer <"$TTY_READ" || answer=""
      if [ -n "$old_stty" ]; then
        stty "$old_stty" <"$TTY_READ" 2>/dev/null || true
      else
        stty echo <"$TTY_READ" 2>/dev/null || true
      fi
    else
      old_stty="$(stty -g 2>/dev/null || true)"
      stty -echo 2>/dev/null || true
      IFS= read -r answer || answer=""
      if [ -n "$old_stty" ]; then
        stty "$old_stty" 2>/dev/null || true
      else
        stty echo 2>/dev/null || true
      fi
    fi
    prompt_line ""
  fi
  printf '%s\n' "$answer"
}

ask_int() {
  prompt="$1"
  default="$2"
  while :; do
    answer="$(ask "$prompt" "$default")"
    case "$answer" in
      ''|*[!0-9]*) warn "Please enter a whole number." ;;
      *) printf '%s\n' "$answer"; return ;;
    esac
  done
}

ask_float() {
  prompt="$1"
  default="$2"
  while :; do
    answer="$(ask "$prompt" "$default")"
    if python3 - "$answer" <<'PY'
import sys
try:
    value = float(sys.argv[1])
    raise SystemExit(0 if value > 0 else 1)
except Exception:
    raise SystemExit(1)
PY
    then
      printf '%s\n' "$answer"
      return
    fi
    warn "Please enter a positive number."
  done
}

install_packages() {
  if ! command -v apt-get >/dev/null 2>&1; then
    warn "apt-get not found; skipping package install: $*"
    return 0
  fi

  missing=""
  for package in "$@"; do
    if dpkg-query -W -f='${Status}' "$package" 2>/dev/null | grep -q '^install ok installed$'; then
      continue
    fi
    missing="$missing $package"
  done
  if [ -z "$missing" ]; then
    return 0
  fi

  if ! env DEBIAN_FRONTEND=noninteractive apt-get install -y --no-install-recommends $missing; then
    env DEBIAN_FRONTEND=noninteractive apt-get update
    env DEBIAN_FRONTEND=noninteractive apt-get install -y --no-install-recommends $missing
  fi
}

install_optional_packages() {
  if ! command -v apt-get >/dev/null 2>&1; then
    return 0
  fi
  if ! install_packages "$@"; then
    warn "Optional package install failed: $*"
  fi
}

download_file() {
  url="$1"
  destination="$2"
  if command -v curl >/dev/null 2>&1; then
    curl -fsSL "$url" -o "$destination"
  elif command -v wget >/dev/null 2>&1; then
    wget -qO "$destination" "$url"
  else
    die "Missing required command: curl or wget"
  fi
}

# The release archive is signed (minisign, prehashed Ed25519 over the
# BLAKE2b-512 of the file) with the FrameOS release key baked into every
# device runtime; this is the same check frameos performs on its own OTA
# (frameos/src/frameos/upgrade.nim verifyReleaseArchiveSignature) and the one
# the backend-generated bootstrap runs (backend/app/api/frame_bootstrap.py
# VERIFY_RELEASE_SIGNATURE_SH — keep the two in step, a backend test runs
# both). Done with openssl because nothing FrameOS-built is trusted before it
# passes: a hostile mirror or a tampered download can at most refuse the
# install, never run other bytes as root.
verify_release_signature() {
  archive="$1"
  minisig="$2"
  expected_asset="${3:-}"
  sig_dir="$work_dir/sig"
  mkdir -p "$sig_dir"
  # First non-comment line: base64(ED || keyid8 || sig64).
  # `|| true`: under `set -e` a pipeline that finds nothing would end the
  # script before the message below names the problem.
  sig_line="$(grep -v '^untrusted comment:' "$minisig" | grep -v '^trusted comment:' | grep -m1 . | tr -d '\r' || true)"
  if [ -z "$sig_line" ]; then
    die "Release signature file is empty or malformed: $minisig"
  fi
  if ! printf '%s' "$sig_line" | base64 -d > "$sig_dir/blob" 2>/dev/null; then
    die "Release signature is not valid base64"
  fi
  if [ "$(wc -c < "$sig_dir/blob" | tr -d ' ')" -ne 74 ]; then
    die "Release signature blob has the wrong length (expected 74 bytes)"
  fi
  if [ "$(head -c 2 "$sig_dir/blob")" != "ED" ]; then
    die "Release signature is not the prehashed Ed25519 form FrameOS uses"
  fi
  tail -c 64 "$sig_dir/blob" > "$sig_dir/sig.bin"
  openssl dgst -blake2b512 -binary "$archive" > "$sig_dir/digest.bin"
  printf '%s\n%s\n%s\n' "-----BEGIN PUBLIC KEY-----" "$FRAMEOS_RELEASE_SIGNING_KEY_SPKI" "-----END PUBLIC KEY-----" > "$sig_dir/release.pub.pem"
  if ! openssl pkeyutl -verify -pubin -inkey "$sig_dir/release.pub.pem" -rawin -in "$sig_dir/digest.bin" -sigfile "$sig_dir/sig.bin" >/dev/null 2>&1; then
    die "Release signature does not verify against the FrameOS signing key — refusing to install $archive"
  fi
  # What the archive was signed AS. The signature above covers the bytes
  # only: every archive the release key ever signed passes it, so an older
  # release (or another architecture's) re-uploaded under this version's
  # name would install with a valid signature — no signing key needed, only
  # release-upload rights or a hostile mirror. The trusted comment is
  # `frameos <asset name>` (tools/sign_firmware.py) and minisign's global
  # signature is Ed25519 over sig64 || comment, so: exactly one comment, the
  # global signature verifies, and the comment names the asset asked for.
  if [ "$(grep -c '^trusted comment: ' "$minisig" || true)" != "1" ]; then
    die "Release signature does not say which release it is for (no trusted comment): $minisig"
  fi
  trusted_comment="$(sed -n 's/^trusted comment: //p' "$minisig" | tr -d '\r')"
  global_line="$(grep -v '^untrusted comment:' "$minisig" | grep -v '^trusted comment:' | grep . | sed -n 2p | tr -d '\r' || true)"
  if ! printf '%s' "$global_line" | base64 -d > "$sig_dir/global.bin" 2>/dev/null ||
     [ "$(wc -c < "$sig_dir/global.bin" | tr -d ' ')" -ne 64 ]; then
    die "Release signature has no valid global signature: $minisig"
  fi
  cp "$sig_dir/sig.bin" "$sig_dir/signed-comment.bin"
  printf '%s' "$trusted_comment" >> "$sig_dir/signed-comment.bin"
  if ! openssl pkeyutl -verify -pubin -inkey "$sig_dir/release.pub.pem" -rawin -in "$sig_dir/signed-comment.bin" -sigfile "$sig_dir/global.bin" >/dev/null 2>&1; then
    die "Release signature's trusted comment is not signed by the FrameOS signing key"
  fi
  if [ -z "$expected_asset" ] || [ "$trusted_comment" != "frameos $expected_asset" ]; then
    die "Release signature is for \"$trusted_comment\", not for $expected_asset — refusing a signed archive offered as a different version or target"
  fi
  say "Release signature verified"
}

detect_arch() {
  case "$(uname -m)" in
    aarch64|arm64|armv8) echo arm64 ;;
    armv8l|armv7l|armhf) echo armhf ;;
    # ARMv6 (Pi Zero W / Pi 1) must never fall back to armhf: those release
    # artifacts are built for ARMv7 and SIGILL on the ARM1176. Mirrors the
    # mapping in backend app/tasks/prebuilt_deps.py:resolve_prebuilt_target.
    armv6l|armv6) echo armv6 ;;
    x86_64|amd64) echo amd64 ;;
    *) die "Unsupported CPU architecture: $(uname -m). Supported architectures: $SUPPORTED_ARCHES" ;;
  esac
}

release_supported() {
  candidate="$1:$2"
  for supported in $SUPPORTED_RELEASES; do
    if [ "$candidate" = "$supported" ]; then
      return 0
    fi
  done
  return 1
}

print_supported_targets() {
  warn "Supported OS releases:"
  warn "  Debian / Raspberry Pi OS: bookworm, trixie"
  warn "  Ubuntu: 24.04, 26.04"
  warn "Older releases (bullseye, buster, 22.04) have no FrameOS build; upgrade the OS first."
  warn "Supported architectures: $SUPPORTED_ARCHES"
}

detect_os_target() {
  arch="$(detect_arch)"
  if [ -n "${FRAMEOS_TARGET:-}" ]; then
    echo "$FRAMEOS_TARGET"
    return
  fi

  if [ ! -r /etc/os-release ]; then
    die "Cannot read /etc/os-release."
  fi

  # shellcheck disable=SC1091
  . /etc/os-release
  distro="${FRAMEOS_DISTRO_OVERRIDE:-${ID:-}}"
  release="${FRAMEOS_OS_RELEASE_OVERRIDE:-}"

  if [ -z "$release" ]; then
    release="${VERSION_CODENAME:-}"
  fi
  if [ -z "$release" ]; then
    release="${UBUNTU_CODENAME:-}"
  fi
  if [ -z "$release" ]; then
    release="${VERSION_ID:-}"
  fi

  case "$distro" in
    raspbian|raspios) distro=debian ;;
    debian|ubuntu) ;;
    *)
      case "${ID_LIKE:-}" in
        *debian*) distro=debian ;;
      esac
      ;;
  esac

  if [ "$distro" = "ubuntu" ]; then
    case "$release" in
      jammy|22.04*) release=22.04 ;;
      noble|24.04*) release=24.04 ;;
      resolute|26.04*) release=26.04 ;;
    esac
  fi

  if release_supported "$distro" "$release"; then
    echo "$distro-$release-$arch"
    return
  fi

  warn "Unsupported OS detected: ${PRETTY_NAME:-${ID:-unknown}} (${distro:-unknown} ${release:-unknown})"
  print_supported_targets
  if [ "${FRAMEOS_ALLOW_UNSUPPORTED:-}" = "1" ]; then
    override_release="${FRAMEOS_OS_RELEASE_OVERRIDE:-}"
    override_distro="${FRAMEOS_DISTRO_OVERRIDE:-$distro}"
  else
    if [ -z "$TTY" ]; then
      die "No terminal is available for an OS override. Set FRAMEOS_TARGET, or set FRAMEOS_DISTRO_OVERRIDE and FRAMEOS_OS_RELEASE_OVERRIDE."
    fi
    override_distro="$(ask "Use release builds for distro" "${distro:-debian}")"
    override_release="$(ask "Use release build version/codename" "bookworm")"
  fi
  if ! release_supported "$override_distro" "$override_release"; then
    die "Unsupported override: $override_distro $override_release"
  fi
  echo "$override_distro-$override_release-$arch"
}

json_get() {
  file="$1"
  path="$2"
  default="$3"
  if [ ! -f "$file" ]; then
    printf '%s\n' "$default"
    return
  fi
  python3 - "$file" "$path" "$default" <<'PY'
import json
import sys

filename, path, default = sys.argv[1], sys.argv[2], sys.argv[3]
try:
    with open(filename, "r", encoding="utf-8") as fh:
        data = json.load(fh)
except Exception:
    print(default)
    raise SystemExit(0)

node = data
for key in path.split("."):
    if isinstance(node, dict) and key in node:
        node = node[key]
    else:
        print(default)
        raise SystemExit(0)

if node is None:
    print(default)
elif isinstance(node, bool):
    print("true" if node else "false")
elif isinstance(node, (int, float, str)):
    print(node)
else:
    print(default)
PY
}

random_secret() {
  python3 - <<'PY'
import secrets
print(secrets.token_urlsafe(32))
PY
}

detect_timezone() {
  if command -v timedatectl >/dev/null 2>&1; then
    zone="$(timedatectl show -p Timezone --value 2>/dev/null || true)"
    if [ -n "$zone" ]; then
      echo "$zone"
      return
    fi
  fi
  if [ -r /etc/timezone ]; then
    zone="$(sed -n '1p' /etc/timezone 2>/dev/null || true)"
    if [ -n "$zone" ]; then
      echo "$zone"
      return
    fi
  fi
  echo "UTC"
}

device_dimensions() {
  device="$1"
  python3 - "$device" <<'PY'
import sys

device = sys.argv[1]
raw = """
hdmi.waveshare_5in0_1080x1080:1080x1080
hdmi.waveshare_7in0_1080x1080:1080x1080
hdmi.waveshare_8in2_1080x1080:1080x1080
pimoroni.hyperpixel2r:480x480
pimoroni.hyperpixel4:480x800
pimoroni.hyperpixel4_touch:480x800
pimoroni.hyperpixel4sq:720x720
pimoroni.hyperpixel4sq_touch:720x720
pimoroni.inky_impression_13:1600x1200
pimoroni.inky_impression_13_2025:1600x1200
pimoroni.inky_impression_4:600x400
pimoroni.inky_impression_4_2025:600x400
pimoroni.inky_impression_4_7_color:640x400
pimoroni.inky_impression_4_spectra6:600x400
pimoroni.inky_impression_5_7:600x448
pimoroni.inky_impression_5_7_color:600x448
pimoroni.inky_impression_7:800x480
pimoroni.inky_impression_7_2025:800x480
pimoroni.inky_impression_7_3:800x480
pimoroni.inky_impression_7_color:800x480
pimoroni.inky_phat_4:250x122
pimoroni.inky_phat_4_color:250x122
pimoroni.inky_phat_black:212x104
pimoroni.inky_phat_jd79661:250x122
pimoroni.inky_phat_red:212x104
pimoroni.inky_phat_red_ht:212x104
pimoroni.inky_phat_ssd1608:250x122
pimoroni.inky_phat_ssd1608_black:250x122
pimoroni.inky_phat_ssd1608_red:250x122
pimoroni.inky_phat_ssd1608_yellow:250x122
pimoroni.inky_phat_yellow:212x104
pimoroni.inky_what_4:400x300
pimoroni.inky_what_4_color:400x300
pimoroni.inky_what_black:400x300
pimoroni.inky_what_jd79668:400x300
pimoroni.inky_what_legacy_yellow:400x300
pimoroni.inky_what_red:400x300
pimoroni.inky_what_red_ht:400x300
pimoroni.inky_what_ssd1683:400x300
pimoroni.inky_what_ssd1683_black:400x300
pimoroni.inky_what_ssd1683_red:400x300
pimoroni.inky_what_ssd1683_yellow:400x300
pimoroni.inky_what_yellow:400x300
waveshare.EPD_10in2b:960x640
waveshare.EPD_10in3:1872x1404
waveshare.EPD_12in48:1304x984
waveshare.EPD_12in48b:1304x984
waveshare.EPD_12in48b_V2:1304x984
waveshare.EPD_13in3b:960x680
waveshare.EPD_13in3e:1200x1600
waveshare.EPD_13in3k:960x680
waveshare.EPD_1in02d:80x128
waveshare.EPD_1in54:200x200
waveshare.EPD_1in54_DES:152x152
waveshare.EPD_1in54_V2:200x200
waveshare.EPD_1in54b:200x200
waveshare.EPD_1in54b_V2:200x200
waveshare.EPD_1in54c:152x152
waveshare.EPD_1in64g:168x168
waveshare.EPD_2in13:122x250
waveshare.EPD_2in13_DES:104x212
waveshare.EPD_2in13_V2:122x250
waveshare.EPD_2in13_V3:122x250
waveshare.EPD_2in13_V4:122x250
waveshare.EPD_2in13b:104x212
waveshare.EPD_2in13b_V3:104x212
waveshare.EPD_2in13b_V4:122x250
waveshare.EPD_2in13bc:104x212
waveshare.EPD_2in13c:104x212
waveshare.EPD_2in13d:104x212
waveshare.EPD_2in13g:122x250
waveshare.EPD_2in13g_V2:122x250
waveshare.EPD_2in15b:160x296
waveshare.EPD_2in15g:160x296
waveshare.EPD_2in36g:168x296
waveshare.EPD_2in66:152x296
waveshare.EPD_2in66b:152x296
waveshare.EPD_2in66g:184x360
waveshare.EPD_2in7:176x264
waveshare.EPD_2in7_V2:176x264
waveshare.EPD_2in7b:176x264
waveshare.EPD_2in7b_V2:176x264
waveshare.EPD_2in9:128x296
waveshare.EPD_2in9_DES:128x296
waveshare.EPD_2in9_V2:128x296
waveshare.EPD_2in9b:128x296
waveshare.EPD_2in9b_V3:128x296
waveshare.EPD_2in9b_V4:128x296
waveshare.EPD_2in9bc:128x296
waveshare.EPD_2in9c:128x296
waveshare.EPD_2in9d:128x296
waveshare.EPD_3in0g:168x400
waveshare.EPD_3in52:240x360
waveshare.EPD_3in52b:240x360
waveshare.EPD_3in7:280x480
waveshare.EPD_4in01f:640x400
waveshare.EPD_4in0e:400x600
waveshare.EPD_4in2:400x300
waveshare.EPD_4in26:800x480
waveshare.EPD_4in2_V2:400x300
waveshare.EPD_4in2b:400x300
waveshare.EPD_4in2b_V2:400x300
waveshare.EPD_4in2b_V2_old:400x300
waveshare.EPD_4in2bc:400x300
waveshare.EPD_4in2c:400x300
waveshare.EPD_4in37b:176x480
waveshare.EPD_4in37g:512x368
waveshare.EPD_5in65f:600x448
waveshare.EPD_5in79:792x272
waveshare.EPD_5in79b:792x272
waveshare.EPD_5in79g:792x272
waveshare.EPD_5in83:600x448
waveshare.EPD_5in83_V2:648x480
waveshare.EPD_5in83b:600x448
waveshare.EPD_5in83b_V2:648x480
waveshare.EPD_5in83bc:600x448
waveshare.EPD_5in83c:600x448
waveshare.EPD_5in84:768x256
waveshare.EPD_7in3e:800x480
waveshare.rpi_zero_photopainter_7in3e:800x480
waveshare.EPD_7in3f:800x480
waveshare.EPD_7in3g:800x480
waveshare.EPD_7in5:640x384
waveshare.EPD_7in5_HD:880x528
waveshare.EPD_7in5_V2:800x480
waveshare.EPD_7in5_V2_gray:800x480
waveshare.EPD_7in5b:640x384
waveshare.EPD_7in5b_HD:880x528
waveshare.EPD_7in5b_V2:800x480
waveshare.EPD_7in5b_V2_old:800x480
waveshare.EPD_7in5bc:640x384
waveshare.EPD_7in5c:640x384
waveshare.EPD_9in7e:1120x784
web_only:800x480
framebuffer:800x480
http.upload:800x480
"""
for line in raw.splitlines():
    if not line or ":" not in line:
        continue
    key, dims = line.split(":", 1)
    if key == device:
        print(dims.replace("x", " "))
        raise SystemExit(0)
raise SystemExit(1)
PY
}

print_pimoroni_devices() {
  cat <<'EOF'
  pimoroni.inky_impression_13
  pimoroni.inky_impression_13_2025
  pimoroni.inky_impression_7_3
  pimoroni.inky_impression_7_color
  pimoroni.inky_impression_7
  pimoroni.inky_impression_7_2025
  pimoroni.inky_impression_5_7
  pimoroni.inky_impression_5_7_color
  pimoroni.inky_impression_4
  pimoroni.inky_impression_4_2025
  pimoroni.inky_impression_4_7_color
  pimoroni.inky_impression_4_spectra6
  pimoroni.inky_phat_black
  pimoroni.inky_phat_red
  pimoroni.inky_phat_yellow
  pimoroni.inky_phat_4
  pimoroni.inky_what_black
  pimoroni.inky_what_red
  pimoroni.inky_what_yellow
  pimoroni.inky_what_4
  pimoroni.hyperpixel2r
  pimoroni.hyperpixel4
  pimoroni.hyperpixel4_touch
  pimoroni.hyperpixel4sq
  pimoroni.hyperpixel4sq_touch
EOF
}

print_waveshare_devices() {
  cat <<'EOF'
  hdmi.waveshare_5in0_1080x1080
  hdmi.waveshare_7in0_1080x1080
  hdmi.waveshare_8in2_1080x1080
  waveshare.EPD_1in02d
  waveshare.EPD_1in54
  waveshare.EPD_2in13
  waveshare.EPD_2in13_V3
  waveshare.EPD_2in13_V4
  waveshare.EPD_2in66
  waveshare.EPD_2in7
  waveshare.EPD_2in9
  waveshare.EPD_2in9_V2
  waveshare.EPD_3in7
  waveshare.EPD_4in2
  waveshare.EPD_4in2_V2
  waveshare.EPD_4in26
  waveshare.EPD_5in65f
  waveshare.EPD_5in83
  waveshare.EPD_5in83_V2
  waveshare.EPD_7in3e
  waveshare.rpi_zero_photopainter_7in3e
  waveshare.EPD_7in3f
  waveshare.EPD_7in3g
  waveshare.EPD_7in5
  waveshare.EPD_7in5_HD
  waveshare.EPD_7in5_V2
  waveshare.EPD_7in5b
  waveshare.EPD_7in5b_V2
  waveshare.EPD_10in3
  waveshare.EPD_12in48
  waveshare.EPD_13in3e
EOF
}

choose_device() {
  default="$1"
  while :; do
    prompt_line ""
    prompt_line "Device choices:"
    prompt_line "  1) web_only (browser/admin preview only)"
    prompt_line "  2) framebuffer (HDMI or Linux framebuffer)"
    prompt_line "  3) http.upload (POST rendered PNG to an HTTP endpoint)"
    prompt_line "  4) pimoroni.inky_impression_7_2025"
    prompt_line "  5) pimoroni.inky_impression_13_2025"
    prompt_line "  6) waveshare.EPD_7in3e"
    prompt_line "  7) waveshare.EPD_13in3e"
    prompt_line "  8) waveshare.EPD_7in5_V2"
    prompt_line "  9) waveshare.rpi_zero_photopainter_7in3e"
    prompt_line "  p) list Pimoroni devices"
    prompt_line "  w) list Waveshare examples"
    prompt_line "  c) custom device key"
    answer="$(ask "Device" "$default")"
    case "$answer" in
      1) echo "web_only"; return ;;
      2) echo "framebuffer"; return ;;
      3) echo "http.upload"; return ;;
      4) echo "pimoroni.inky_impression_7_2025"; return ;;
      5) echo "pimoroni.inky_impression_13_2025"; return ;;
      6) echo "waveshare.EPD_7in3e"; return ;;
      7) echo "waveshare.EPD_13in3e"; return ;;
      8) echo "waveshare.EPD_7in5_V2"; return ;;
      9) echo "waveshare.rpi_zero_photopainter_7in3e"; return ;;
      p|P)
        print_pimoroni_devices >&2
        ;;
      w|W)
        print_waveshare_devices >&2
        ;;
      c|C|custom)
        custom="$(ask_required "Custom device key" "$default")"
        echo "$custom"
        return
        ;;
      EPD_*)
        echo "waveshare.$answer"
        return
        ;;
      *)
        if [ -n "$answer" ]; then
          echo "$answer"
          return
        fi
        ;;
    esac
  done
}

copy_scene_payloads() {
  release_dir="$1"
  old_dir="$2"
  mkdir -p "$release_dir"

  if [ -n "$old_dir" ] && [ -f "$old_dir/scenes.json.gz" ]; then
    cp "$old_dir/scenes.json.gz" "$release_dir/scenes.json.gz"
  elif [ -n "$old_dir" ] && [ -f "$old_dir/scenes.json" ]; then
    gzip -c "$old_dir/scenes.json" > "$release_dir/scenes.json.gz"
  else
    printf '[]\n' | gzip -c > "$release_dir/scenes.json.gz"
  fi
}

write_frame_config() {
  existing_config="$1"
  destination="$2"
  FRAMEOS_EXISTING_CONFIG="$existing_config" FRAMEOS_CONFIG_DESTINATION="$destination" python3 - <<'PY'
import json
import os
from pathlib import Path

def env(name, default=""):
    return os.environ.get(name, default)

def env_bool(name):
    return env(name).lower() in {"1", "true", "yes", "y", "on"}

def env_int(name, default):
    try:
        return int(env(name, str(default)))
    except Exception:
        return default

def env_float(name, default):
    try:
        return float(env(name, str(default)))
    except Exception:
        return default

source = Path(env("FRAMEOS_EXISTING_CONFIG"))
if source.is_file():
    try:
        data = json.loads(source.read_text(encoding="utf-8"))
        if not isinstance(data, dict):
            data = {}
    except Exception:
        data = {}
else:
    data = {}

device_config = dict(data.get("deviceConfig") or {})
photopainter_device = "waveshare.rpi_zero_photopainter_7in3e"
photopainter_pins = {"rst": 17, "dc": 25, "cs": 8, "busy": 24, "sclk": 11, "mosi": 10, "pwr": 27}
if env("FRAMEOS_DEVICE") == photopainter_device:
    pins = dict(device_config.get("pins") or {})
    for key, value in photopainter_pins.items():
        pins.setdefault(key, value)
    device_config["pins"] = pins
if env("FRAMEOS_DEVICE") == "http.upload":
    device_config["uploadUrl"] = env("FRAMEOS_HTTP_UPLOAD_URL")
else:
    device_config.pop("uploadUrl", None)
if env("FRAMEOS_DEVICE_VCOM"):
    device_config["vcom"] = env_float("FRAMEOS_DEVICE_VCOM", 0)

https_proxy = dict(data.get("httpsProxy") or {})
https_proxy.setdefault("enable", False)
https_proxy.setdefault("port", 8443)
https_proxy.setdefault("exposeOnlyPort", False)

network = dict(data.get("network") or {})
network.update({
    "networkCheck": env_bool("FRAMEOS_NETWORK_CHECK"),
    "networkCheckTimeoutSeconds": env_int("FRAMEOS_NETWORK_CHECK_TIMEOUT_SECONDS", 30),
    "networkCheckUrl": env("FRAMEOS_NETWORK_CHECK_URL", "https://networkcheck.frameos.net/"),
    "wifiHotspot": env("FRAMEOS_WIFI_HOTSPOT", "disabled"),
    "wifiHotspotSsid": env("FRAMEOS_WIFI_HOTSPOT_SSID"),
    "wifiHotspotPassword": env("FRAMEOS_WIFI_HOTSPOT_PASSWORD"),
    "wifiHotspotTimeoutSeconds": env_int("FRAMEOS_WIFI_HOTSPOT_TIMEOUT_SECONDS", 300),
})

remote_enabled = env_bool("FRAMEOS_BACKEND_ENABLED")
remote_config = dict(data.get("agent") or {})
remote_config.update({
    "agentEnabled": remote_enabled,
    "agentRunCommands": env_bool("FRAMEOS_AGENT_RUN_COMMANDS") if remote_enabled else False,
    "agentSharedSecret": env("FRAMEOS_AGENT_SHARED_SECRET") if remote_enabled else remote_config.get("agentSharedSecret", ""),
})

frame_admin_auth = dict(data.get("frameAdminAuth") or {})
frame_admin_auth.update({
    "enabled": env_bool("FRAMEOS_ADMIN_AUTH_ENABLED"),
    "user": env("FRAMEOS_ADMIN_USER"),
    "pass": env("FRAMEOS_ADMIN_PASSWORD"),
})

data.update({
    "frameosVersion": env("FRAMEOS_RELEASE_VERSION"),
    "name": env("FRAMEOS_NAME"),
    "mode": "rpios",
    "frameHost": env("FRAMEOS_FRAME_HOST", "localhost"),
    "framePort": env_int("FRAMEOS_FRAME_PORT", 8787),
    "frameAccessKey": env("FRAMEOS_FRAME_ACCESS_KEY"),
    "frameAccess": env("FRAMEOS_FRAME_ACCESS", "private"),
    "httpsProxy": https_proxy,
    "serverHost": env("FRAMEOS_SERVER_HOST"),
    "serverPort": env_int("FRAMEOS_SERVER_PORT", 8989),
    "serverScheme": env("FRAMEOS_SERVER_SCHEME", "http"),
    "serverApiKey": env("FRAMEOS_SERVER_API_KEY"),
    "serverSendLogs": env_bool("FRAMEOS_SERVER_SEND_LOGS") if remote_enabled else False,
    "width": env_int("FRAMEOS_WIDTH", 800),
    "height": env_int("FRAMEOS_HEIGHT", 480),
    "device": env("FRAMEOS_DEVICE"),
    "deviceConfig": device_config,
    "metricsInterval": env_float("FRAMEOS_METRICS_INTERVAL", 60),
    "maxHttpResponseBytes": env_int("FRAMEOS_MAX_HTTP_RESPONSE_BYTES", 67108864),
    "debug": env_bool("FRAMEOS_DEBUG"),
    "scalingMode": env("FRAMEOS_SCALING_MODE", "contain"),
    "rotate": env_int("FRAMEOS_ROTATE", 0),
    "flip": env("FRAMEOS_FLIP", ""),
    "logToFile": env("FRAMEOS_LOG_TO_FILE"),
    "assetsPath": env("FRAMEOS_ASSETS_PATH", "/srv/assets"),
    "saveAssets": env_bool("FRAMEOS_SAVE_ASSETS"),
    "schedule": data.get("schedule") if isinstance(data.get("schedule"), dict) else {"events": []},
    "gpioButtons": data.get("gpioButtons") if isinstance(data.get("gpioButtons"), list) else [],
    "palette": data.get("palette") if isinstance(data.get("palette"), dict) else {},
    "controlCode": data.get("controlCode") if isinstance(data.get("controlCode"), dict) else {"enabled": False},
    "network": network,
    "agent": remote_config,
    "mountpoints": data.get("mountpoints") if isinstance(data.get("mountpoints"), dict) else {"enabled": False, "items": []},
    "errorBehavior": data.get("errorBehavior") if isinstance(data.get("errorBehavior"), dict) else {
        "mode": "show_error_retry",
        "retrySeconds": 60,
        "silentRetrySeconds": 60,
        "silentRetryForever": False,
        "silentWindowMinutes": 10,
        "showErrorRetrySeconds": 60,
    },
    "timeZone": env("FRAMEOS_TIME_ZONE"),
    "timeZoneUpdates": data.get("timeZoneUpdates") if isinstance(data.get("timeZoneUpdates"), dict) else {
        "enabled": True,
        "hour": 3,
        "url": "https://tz.frameos.net/tzdata.json.gz",
    },
    "frameAdminAuth": frame_admin_auth,
    "settings": data.get("settings") if isinstance(data.get("settings"), dict) else {},
})

# The frame's keys, passwords and Wi-Fi: 0600 before a byte is written, and
# for a file that was there before too.
fd = os.open(env("FRAMEOS_CONFIG_DESTINATION"), os.O_WRONLY | os.O_CREAT | os.O_TRUNC, 0o600)
os.fchmod(fd, 0o600)
with os.fdopen(fd, "w", encoding="utf-8") as fh:
    fh.write(json.dumps(data, indent=2, sort_keys=True) + "\n")
PY
}

# Hand the claim token to the runtime: frameos reads
# ./state/cloud_enroll_pending.json on start and exchanges it for a cloud
# link (see frameos/src/frameos/cloud/enrollment.nim). 0600 in a 0700 dir —
# the token is a secret until redeemed.
write_cloud_enrollment() {
  release_dir="$1"
  install -d -m 0700 "$release_dir/state"
  FRAMEOS_CLAIM_TOKEN="$FRAMEOS_CLAIM_TOKEN" \
  FRAMEOS_CLOUD_URL="$FRAMEOS_CLOUD_URL" \
  FRAMEOS_NAME="$FRAMEOS_NAME" \
  python3 - "$release_dir/state/cloud_enroll_pending.json" <<'PY'
import json
import os
import sys

path = sys.argv[1]
data = {
    "claim_token": os.environ["FRAMEOS_CLAIM_TOKEN"],
    "provider_url": os.environ["FRAMEOS_CLOUD_URL"].rstrip("/"),
}
name = os.environ.get("FRAMEOS_NAME", "")
if name:
    data["name"] = name
fd = os.open(path, os.O_WRONLY | os.O_CREAT | os.O_TRUNC, 0o600)
with os.fdopen(fd, "w", encoding="utf-8") as fh:
    json.dump(data, fh)
    fh.write("\n")
PY
}

if [ "$(id -u)" -ne 0 ]; then
  die "Run this setup script as root, for example: curl -fsSL https://frameos.net/setup.sh | sudo sh"
fi

need_cmd uname
need_cmd tar
need_cmd find
need_cmd gzip
need_cmd install
need_cmd mktemp
need_cmd systemctl
need_cmd awk

target="$(detect_os_target)"
if ! command -v python3 >/dev/null 2>&1; then
  install_packages python3
fi
need_cmd python3
# openssl verifies the release signature below; it is on every supported
# image already, the install is belt and braces.
install_packages ca-certificates hostapd openssl
need_cmd openssl
need_cmd base64
# HTTPS is served by the runtime itself. A Pi set up before 2026.9.14 got the
# caddy apt package, whose own caddy.service must not sit on :8443; drop this
# line once every frame has been through a newer release.
systemctl disable --now caddy.service >/dev/null 2>&1 || true

existing_config=""
existing_release_dir=""
if [ -f "$FRAMEOS_DIR/current/frame.json" ]; then
  existing_config="$FRAMEOS_DIR/current/frame.json"
  existing_release_dir="$(readlink -f "$FRAMEOS_DIR/current" 2>/dev/null || printf '%s' "$FRAMEOS_DIR/current")"
elif [ -f "$FRAMEOS_DIR/frame.json" ]; then
  existing_config="$FRAMEOS_DIR/frame.json"
fi

say "FrameOS standalone setup"
say "Target release: FrameOS $FRAMEOS_RELEASE_VERSION for $target"
if [ -n "$existing_config" ]; then
  say "Using existing defaults from $existing_config"
fi

default_name="$(json_get "$existing_config" name "$(hostname)")"
default_device="$(json_get "$existing_config" device "web_only")"
default_width="$(json_get "$existing_config" width "800")"
default_height="$(json_get "$existing_config" height "480")"
default_frame_port="$(json_get "$existing_config" framePort "8787")"
default_metrics_interval="$(json_get "$existing_config" metricsInterval "60")"
default_rotate="$(json_get "$existing_config" rotate "0")"
default_timezone="$(json_get "$existing_config" timeZone "$(detect_timezone)")"
default_admin_enabled="$(json_get "$existing_config" frameAdminAuth.enabled "true")"
default_admin_user="$(json_get "$existing_config" frameAdminAuth.user "admin")"
existing_admin_password="$(json_get "$existing_config" frameAdminAuth.pass "")"
default_frame_access_key="$(json_get "$existing_config" frameAccessKey "$(random_secret)")"
default_server_host="$(json_get "$existing_config" serverHost "")"
default_server_port="$(json_get "$existing_config" serverPort "8989")"
default_server_scheme="$(json_get "$existing_config" serverScheme "")"
default_server_api_key="$(json_get "$existing_config" serverApiKey "")"
default_remote_secret="$(json_get "$existing_config" agent.agentSharedSecret "")"
default_remote_enabled="$(json_get "$existing_config" agent.agentEnabled "false")"
default_remote_run_commands="$(json_get "$existing_config" agent.agentRunCommands "true")"
default_server_send_logs="$(json_get "$existing_config" serverSendLogs "true")"
default_network_check="$(json_get "$existing_config" network.networkCheck "true")"
default_wifi_hotspot="$(json_get "$existing_config" network.wifiHotspot "disabled")"
default_wifi_ssid="$(json_get "$existing_config" network.wifiHotspotSsid "")"
default_wifi_password="$(json_get "$existing_config" network.wifiHotspotPassword "")"
default_log_to_file="$(json_get "$existing_config" logToFile "")"
default_save_assets="$(json_get "$existing_config" saveAssets "true")"

# `curl … | sudo sh` and interactive prompts do not mix on every distribution.
# With sudo's stdin a pipe, a sudo built with `Defaults use_pty` (Ubuntu ships
# it on) does not relay the terminal into the pty it creates for the command:
# the read below blocks forever, keystrokes echo on the real terminal and reach
# nobody, and the install looks frozen. Warn before the first question rather
# than let someone sit there — we cannot detect sudo's pty setting reliably,
# and on hosts without use_pty the pipe works fine.
if [ -n "$TTY" ] && [ ! -t 0 ]; then
  warn "Note: this script is being piped into a shell, so questions below may"
  warn "not receive your typing on some systems (sudo's use_pty). If a prompt"
  warn "does not respond, press Ctrl-C and run it from a file instead:"
  warn "  curl -fsSL '${FRAMEOS_CLOUD_URL%/}/install.sh' -o /tmp/frameos-install.sh"
  warn "  sudo sh /tmp/frameos-install.sh"
  warn "Or set FRAMEOS_UNATTENDED=1 to accept every default without asking."
  warn ""
fi

FRAMEOS_NAME="${FRAMEOS_NAME:-$(ask_required "Frame name" "$default_name")}"
FRAMEOS_DEVICE="${FRAMEOS_DEVICE:-$(choose_device "$default_device")}"

dims="$(device_dimensions "$FRAMEOS_DEVICE" 2>/dev/null || true)"
if [ -n "$dims" ]; then
  detected_width="$(printf '%s' "$dims" | awk '{print $1}')"
  detected_height="$(printf '%s' "$dims" | awk '{print $2}')"
else
  detected_width="$default_width"
  detected_height="$default_height"
fi

FRAMEOS_WIDTH="${FRAMEOS_WIDTH:-$(ask_int "Display width" "$detected_width")}"
FRAMEOS_HEIGHT="${FRAMEOS_HEIGHT:-$(ask_int "Display height" "$detected_height")}"
FRAMEOS_ROTATE="${FRAMEOS_ROTATE:-$(ask "Rotation (0, 90, 180, 270)" "$default_rotate")}"
case "$FRAMEOS_ROTATE" in
  0|90|180|270) ;;
  *) die "Unsupported rotation: $FRAMEOS_ROTATE" ;;
esac
FRAMEOS_FRAME_PORT="${FRAMEOS_FRAME_PORT:-$(ask_int "Local admin panel port" "$default_frame_port")}"
FRAMEOS_TIME_ZONE="${FRAMEOS_TIME_ZONE:-$(ask "Timezone" "$default_timezone")}"
FRAMEOS_METRICS_INTERVAL="${FRAMEOS_METRICS_INTERVAL:-$default_metrics_interval}"
FRAMEOS_ADMIN_AUTH_ENABLED="${FRAMEOS_ADMIN_AUTH_ENABLED:-$(ask_yes_no "Require admin login for the local panel" "$default_admin_enabled")}"
FRAMEOS_ADMIN_USER="${FRAMEOS_ADMIN_USER:-$(ask_required "Admin username" "$default_admin_user")}"

if [ -n "${FRAMEOS_ADMIN_PASSWORD:-}" ]; then
  : # provided through environment
elif [ -n "$existing_admin_password" ]; then
  entered_password="$(ask_secret "Admin password" "keep existing")"
  if [ -n "$entered_password" ]; then
    FRAMEOS_ADMIN_PASSWORD="$entered_password"
  else
    FRAMEOS_ADMIN_PASSWORD="$existing_admin_password"
  fi
else
  entered_password="$(ask_secret "Admin password (blank generates one)" "")"
  if [ -n "$entered_password" ]; then
    confirm_password="$(ask_secret "Confirm admin password" "")"
    if [ "$entered_password" != "$confirm_password" ]; then
      die "Admin passwords did not match."
    fi
    FRAMEOS_ADMIN_PASSWORD="$entered_password"
  else
    FRAMEOS_ADMIN_PASSWORD="$(random_secret)"
    GENERATED_ADMIN_PASSWORD="$FRAMEOS_ADMIN_PASSWORD"
  fi
fi

if [ "$FRAMEOS_DEVICE" = "http.upload" ]; then
  default_upload_url="$(json_get "$existing_config" deviceConfig.uploadUrl "")"
  FRAMEOS_HTTP_UPLOAD_URL="${FRAMEOS_HTTP_UPLOAD_URL:-$(ask_required "HTTP upload URL" "$default_upload_url")}"
else
  FRAMEOS_HTTP_UPLOAD_URL="${FRAMEOS_HTTP_UPLOAD_URL:-}"
fi

case "$FRAMEOS_DEVICE" in
  waveshare.*)
    default_vcom="$(json_get "$existing_config" deviceConfig.vcom "")"
    FRAMEOS_DEVICE_VCOM="${FRAMEOS_DEVICE_VCOM:-$(ask "Waveshare VCOM override, if needed" "$default_vcom")}"
    ;;
  *)
    FRAMEOS_DEVICE_VCOM="${FRAMEOS_DEVICE_VCOM:-}"
    ;;
esac

if [ -n "$FRAMEOS_CLAIM_TOKEN" ]; then
  # One control plane at a time: a cloud-managed frame never also connects
  # to a self-hosted backend. Refuse loudly instead of silently ignoring one.
  # Case-folded so every truthy spelling ("True", "ON", "Yes") dies here
  # rather than being quietly coerced to "false" a few lines down.
  case "$(printf '%s' "${FRAMEOS_BACKEND_ENABLED:-}" | tr '[:upper:]' '[:lower:]')" in
    y|yes|true|on|1)
      die "FRAMEOS_CLAIM_TOKEN and FRAMEOS_BACKEND_ENABLED=true are mutually exclusive: a frame has exactly one control plane. Drop one of them."
      ;;
  esac
  FRAMEOS_BACKEND_ENABLED="false"
  case "$FRAMEOS_CLOUD_URL" in
    https://*) ;;
    http://*)
      warn "FRAMEOS_CLOUD_URL uses plain http; only do this for local development providers."
      ;;
    *) die "FRAMEOS_CLOUD_URL must be an http(s) origin, got: $FRAMEOS_CLOUD_URL" ;;
  esac
  case "$FRAMEOS_CLAIM_TOKEN" in
    FRCT_*) ;;
    *) warn "Claim token does not start with FRCT_ — continuing, but double-check it was copied correctly." ;;
  esac
fi

backend_default="n"
if [ "$default_remote_enabled" = "true" ] || { [ -n "$default_server_host" ] && [ "$default_server_host" != "localhost" ]; }; then
  backend_default="y"
fi
FRAMEOS_BACKEND_ENABLED="${FRAMEOS_BACKEND_ENABLED:-$(ask_yes_no "Connect this frame to a FrameOS backend" "$backend_default")}"

if [ "$FRAMEOS_BACKEND_ENABLED" = "true" ]; then
  FRAMEOS_SERVER_HOST="${FRAMEOS_SERVER_HOST:-$(ask_required "Backend host" "$default_server_host")}"
  FRAMEOS_SERVER_PORT="${FRAMEOS_SERVER_PORT:-$(ask_int "Backend port" "$default_server_port")}"
  # Stated, never guessed from the port: the log shipper, FrameOS Remote and
  # the local admin page all read serverScheme. A config from before the key
  # existed defaults the prompt the way the old heuristic read it.
  if [ -z "$default_server_scheme" ]; then
    if [ "$FRAMEOS_SERVER_PORT" = "443" ] || [ "$FRAMEOS_SERVER_PORT" = "8443" ]; then default_server_scheme="y"; else default_server_scheme="n"; fi
  elif [ "$default_server_scheme" = "https" ]; then default_server_scheme="y"; else default_server_scheme="n"; fi
  if [ -z "${FRAMEOS_SERVER_SCHEME:-}" ]; then
    if [ "$(ask_yes_no "Backend uses HTTPS (TLS)" "$default_server_scheme")" = "true" ]; then FRAMEOS_SERVER_SCHEME="https"; else FRAMEOS_SERVER_SCHEME="http"; fi
  fi
  FRAMEOS_SERVER_API_KEY="${FRAMEOS_SERVER_API_KEY:-$(ask_required "Backend server API key" "$default_server_api_key")}"
  FRAMEOS_AGENT_SHARED_SECRET="${FRAMEOS_AGENT_SHARED_SECRET:-$(ask_required "FrameOS Remote shared secret" "$default_remote_secret")}"
  FRAMEOS_AGENT_RUN_COMMANDS="${FRAMEOS_AGENT_RUN_COMMANDS:-$(ask_yes_no "Allow backend terminal/deploy commands through FrameOS Remote" "$default_remote_run_commands")}"
  FRAMEOS_SERVER_SEND_LOGS="${FRAMEOS_SERVER_SEND_LOGS:-$(ask_yes_no "Send logs to the backend" "$default_server_send_logs")}"
else
  FRAMEOS_SERVER_HOST="${FRAMEOS_SERVER_HOST:-}"
  FRAMEOS_SERVER_PORT="${FRAMEOS_SERVER_PORT:-8989}"
  FRAMEOS_SERVER_SCHEME="${FRAMEOS_SERVER_SCHEME:-http}"
  FRAMEOS_SERVER_API_KEY="${FRAMEOS_SERVER_API_KEY:-}"
  FRAMEOS_AGENT_SHARED_SECRET="${FRAMEOS_AGENT_SHARED_SECRET:-$default_remote_secret}"
  FRAMEOS_AGENT_RUN_COMMANDS="${FRAMEOS_AGENT_RUN_COMMANDS:-false}"
  FRAMEOS_SERVER_SEND_LOGS="${FRAMEOS_SERVER_SEND_LOGS:-false}"
fi

FRAMEOS_FRAME_HOST="${FRAMEOS_FRAME_HOST:-$(json_get "$existing_config" frameHost "localhost")}"
FRAMEOS_FRAME_ACCESS="${FRAMEOS_FRAME_ACCESS:-$(json_get "$existing_config" frameAccess "private")}"
FRAMEOS_FRAME_ACCESS_KEY="${FRAMEOS_FRAME_ACCESS_KEY:-$default_frame_access_key}"
FRAMEOS_NETWORK_CHECK="${FRAMEOS_NETWORK_CHECK:-$(ask_yes_no "Enable network check before rendering" "$default_network_check")}"
FRAMEOS_NETWORK_CHECK_TIMEOUT_SECONDS="${FRAMEOS_NETWORK_CHECK_TIMEOUT_SECONDS:-30}"
FRAMEOS_NETWORK_CHECK_URL="${FRAMEOS_NETWORK_CHECK_URL:-https://networkcheck.frameos.net/}"
FRAMEOS_WIFI_HOTSPOT="${FRAMEOS_WIFI_HOTSPOT:-$(ask "WiFi setup hotspot mode (disabled/bootOnly)" "$default_wifi_hotspot")}"
case "$FRAMEOS_WIFI_HOTSPOT" in
  disabled|bootOnly) ;;
  *) die "Unsupported WiFi setup hotspot mode: $FRAMEOS_WIFI_HOTSPOT" ;;
esac
if [ "$FRAMEOS_WIFI_HOTSPOT" = "bootOnly" ]; then
  FRAMEOS_WIFI_HOTSPOT_SSID="${FRAMEOS_WIFI_HOTSPOT_SSID:-$(ask "WiFi setup hotspot SSID (blank: the frame makes one up)" "$default_wifi_ssid")}"
  FRAMEOS_WIFI_HOTSPOT_PASSWORD="${FRAMEOS_WIFI_HOTSPOT_PASSWORD:-$(ask "WiFi setup hotspot password (blank: the frame makes one up)" "$default_wifi_password")}"
else
  FRAMEOS_WIFI_HOTSPOT_SSID="${FRAMEOS_WIFI_HOTSPOT_SSID:-$default_wifi_ssid}"
  FRAMEOS_WIFI_HOTSPOT_PASSWORD="${FRAMEOS_WIFI_HOTSPOT_PASSWORD:-$default_wifi_password}"
fi
FRAMEOS_WIFI_HOTSPOT_TIMEOUT_SECONDS="${FRAMEOS_WIFI_HOTSPOT_TIMEOUT_SECONDS:-300}"
FRAMEOS_LOG_TO_FILE="${FRAMEOS_LOG_TO_FILE:-$default_log_to_file}"
FRAMEOS_ASSETS_PATH="${FRAMEOS_ASSETS_PATH:-$FRAMEOS_ASSETS_DIR}"
# A new install's assets folder must be inside these roots: scenes write
# there, so never into the runtime's own state (frameos/src/frameos/config.nim,
# AssetsPathRoots). FRAMEOS_ALLOW_ANY_ASSETS_PATH=1 is for the setup tests'
# sandbox.
assets_path_rule="the assets path must be /srv/assets, /mnt or /media, or a folder inside one of them"
if [ "${FRAMEOS_ALLOW_ANY_ASSETS_PATH:-}" != "1" ]; then
  case "${FRAMEOS_ASSETS_PATH%/}/" in
    */../*|*/./*|*//*) die "FRAMEOS_ASSETS_PATH=$FRAMEOS_ASSETS_PATH: $assets_path_rule" ;;
  esac
  case "${FRAMEOS_ASSETS_PATH%/}" in
    /srv/assets|/srv/assets/*|/mnt|/mnt/*|/media|/media/*) ;;
    *) die "FRAMEOS_ASSETS_PATH=$FRAMEOS_ASSETS_PATH: $assets_path_rule" ;;
  esac
fi
FRAMEOS_SAVE_ASSETS="${FRAMEOS_SAVE_ASSETS:-$default_save_assets}"
FRAMEOS_MAX_HTTP_RESPONSE_BYTES="${FRAMEOS_MAX_HTTP_RESPONSE_BYTES:-67108864}"
FRAMEOS_DEBUG="${FRAMEOS_DEBUG:-false}"
FRAMEOS_SCALING_MODE="${FRAMEOS_SCALING_MODE:-$(json_get "$existing_config" scalingMode "contain")}"
FRAMEOS_FLIP="${FRAMEOS_FLIP:-$(json_get "$existing_config" flip "")}"

export FRAMEOS_RELEASE_VERSION
export FRAMEOS_NAME FRAMEOS_DEVICE FRAMEOS_WIDTH FRAMEOS_HEIGHT FRAMEOS_ROTATE
export FRAMEOS_FRAME_HOST FRAMEOS_FRAME_PORT FRAMEOS_FRAME_ACCESS FRAMEOS_FRAME_ACCESS_KEY
export FRAMEOS_SERVER_HOST FRAMEOS_SERVER_PORT FRAMEOS_SERVER_SCHEME FRAMEOS_SERVER_API_KEY FRAMEOS_SERVER_SEND_LOGS
export FRAMEOS_BACKEND_ENABLED FRAMEOS_AGENT_SHARED_SECRET FRAMEOS_AGENT_RUN_COMMANDS
export FRAMEOS_ADMIN_AUTH_ENABLED FRAMEOS_ADMIN_USER FRAMEOS_ADMIN_PASSWORD
export FRAMEOS_HTTP_UPLOAD_URL FRAMEOS_DEVICE_VCOM
export FRAMEOS_NETWORK_CHECK FRAMEOS_NETWORK_CHECK_TIMEOUT_SECONDS FRAMEOS_NETWORK_CHECK_URL
export FRAMEOS_WIFI_HOTSPOT FRAMEOS_WIFI_HOTSPOT_SSID FRAMEOS_WIFI_HOTSPOT_PASSWORD FRAMEOS_WIFI_HOTSPOT_TIMEOUT_SECONDS
export FRAMEOS_LOG_TO_FILE FRAMEOS_ASSETS_PATH FRAMEOS_SAVE_ASSETS
export FRAMEOS_MAX_HTTP_RESPONSE_BYTES FRAMEOS_DEBUG FRAMEOS_SCALING_MODE FRAMEOS_FLIP
export FRAMEOS_METRICS_INTERVAL FRAMEOS_TIME_ZONE

say ""
say "Installing FrameOS..."
base_url="${FRAMEOS_RELEASE_BASE_URL%/}"
archive_url="$base_url/v$FRAMEOS_RELEASE_VERSION/frameos-$FRAMEOS_RELEASE_VERSION-$target.tar.gz"
work_dir="$(mktemp -d)"
release_name="release_setup_$(date +%Y%m%d%H%M%S)"
frameos_release_dir="$FRAMEOS_DIR/releases/$release_name"
remote_release_dir="$FRAMEOS_REMOTE_DIR/releases/$release_name"
trap 'rm -rf "$work_dir"' EXIT

download_file "$archive_url" "$work_dir/frameos.tar.gz"
download_file "$archive_url.minisig" "$work_dir/frameos.tar.gz.minisig"
verify_release_signature "$work_dir/frameos.tar.gz" "$work_dir/frameos.tar.gz.minisig" "${archive_url##*/}"
mkdir -p "$work_dir/extract" "$frameos_release_dir" "$remote_release_dir" "$FRAMEOS_REMOTE_DIR/logs" "$FRAMEOS_DIR/logs" "$FRAMEOS_DIR/state" "$FRAMEOS_ASSETS_PATH"
tar -xzf "$work_dir/frameos.tar.gz" -C "$work_dir/extract"

frameos_binary="$(find "$work_dir/extract" -type f -name frameos | head -n 1)"
remote_binary="$(find "$work_dir/extract" -type f -name frameos_remote | head -n 1)"
if [ -z "$remote_binary" ]; then
  remote_binary="$(find "$work_dir/extract" -type f -name frameos_agent | head -n 1)"
fi
if [ -z "$frameos_binary" ]; then
  die "The precompiled FrameOS release did not contain a frameos binary for $target."
fi
if [ -z "$remote_binary" ]; then
  die "The precompiled FrameOS release did not contain a frameos_remote binary for $target."
fi
artifact_root="${frameos_binary%/*}"

install -m 0755 "$frameos_binary" "$frameos_release_dir/frameos"
install -m 0755 "$remote_binary" "$remote_release_dir/frameos_remote"

if [ -d "$artifact_root/drivers" ]; then
  cp -R "$artifact_root/drivers" "$frameos_release_dir/drivers"
fi
if [ -d "$artifact_root/scenes" ]; then
  cp -R "$artifact_root/scenes" "$frameos_release_dir/scenes"
fi
if [ -d "$artifact_root/vendor" ]; then
  mkdir -p "$FRAMEOS_DIR/vendor"
  cp -R "$artifact_root/vendor/." "$FRAMEOS_DIR/vendor/"
fi

write_frame_config "$existing_config" "$frameos_release_dir/frame.json"
install -m 0600 "$frameos_release_dir/frame.json" "$remote_release_dir/frame.json"
copy_scene_payloads "$frameos_release_dir" "$existing_release_dir"
if [ -n "$FRAMEOS_CLAIM_TOKEN" ]; then
  write_cloud_enrollment "$frameos_release_dir"
fi

remote_user="${SUDO_USER:-}"
if [ -z "$remote_user" ] || [ "$remote_user" = "root" ]; then
  if id pi >/dev/null 2>&1; then
    remote_user=pi
  else
    remote_user="$(id -un)"
  fi
fi
if ! id "$remote_user" >/dev/null 2>&1; then
  remote_user=root
fi

frameos_service_after="After=network.target"
frameos_service_conflicts=""
frameos_service_tty=""
if [ "$FRAMEOS_DEVICE" = "framebuffer" ] || [ "${FRAMEOS_DEVICE#hdmi.}" != "$FRAMEOS_DEVICE" ]; then
  frameos_service_after="After=network.target getty@tty1.service"
  frameos_service_conflicts="Conflicts=getty@tty1.service"
  frameos_service_tty="TTYPath=/dev/tty1
StandardInput=tty-force
TTYReset=yes
ExecStopPost=-+/bin/systemd-run --quiet --collect --on-active=10 /bin/sh -lc '/bin/systemctl show -p ActiveState --value frameos.service 2>/dev/null | /bin/grep -xq -e active -e activating -e reloading && exit 0; /bin/systemctl reset-failed getty@tty1.service; /bin/systemctl start getty@tty1.service'"
fi

# Type=notify only when the downloaded binary can actually send READY=1
# (releases before 2026.6.14 predate the sd_notify code). Probe the binary,
# not the version string: with Type=notify and a mute binary, systemd times
# the start out after five minutes and kills a perfectly healthy frame —
# then does it again after every restart, forever.
if LC_ALL=C grep -aq NOTIFY_SOCKET "$frameos_release_dir/frameos" 2>/dev/null; then
  frameos_service_startup="Type=notify
TimeoutStartSec=300
# Restart if the runner loop stops sending WATCHDOG=1 heartbeats. 15 minutes
# tolerates the slowest legitimate renders (chromium retries, e-ink refresh).
WatchdogSec=900"
else
  frameos_service_startup="Type=simple"
fi

# Memory caps for frameos.service: everything except a small OS reserve, so a
# leak OOM-kills frameos instead of swap-thrashing the device. Computed from
# MemTotal because percentages cannot express a fixed reserve on 128MB..8GB.
mem_total_kb=$(awk '/^MemTotal:/ {print $2}' /proc/meminfo)
mem_reserve_kb=$((mem_total_kb / 8))
if [ "$mem_reserve_kb" -lt 40960 ]; then mem_reserve_kb=40960; fi
if [ "$mem_reserve_kb" -gt 262144 ]; then mem_reserve_kb=262144; fi
mem_max_kb=$((mem_total_kb - mem_reserve_kb))
if [ "$mem_max_kb" -lt 32768 ]; then mem_max_kb=32768; fi
mem_high_margin_kb=$((mem_max_kb / 16))
if [ "$mem_high_margin_kb" -lt 16384 ]; then mem_high_margin_kb=16384; fi
mem_high_kb=$((mem_max_kb - mem_high_margin_kb))

cat > "$frameos_release_dir/frameos.service" <<EOF
[Unit]
Description=FrameOS Service
$frameos_service_after
$frameos_service_conflicts

[Service]
User=$remote_user
WorkingDirectory=$FRAMEOS_DIR/current
ExecStart=$FRAMEOS_DIR/current/frameos
Restart=always
RestartSec=5
$frameos_service_startup
# If FrameOS leaks memory, OOM-kill and restart it instead of letting the
# device swap itself into an unreachable state.
MemoryHigh=${mem_high_kb}K
MemoryMax=${mem_max_kb}K
MemorySwapMax=64M
# Port 80 for the setup hotspot's captive portal, so a phone that joins it
# opens the setup page by itself (setup.nim frameosServiceContents).
AmbientCapabilities=CAP_NET_BIND_SERVICE
ExecStopPost=-+/bin/sh -lc 'mkdir -p "$FRAMEOS_DIR/runtime"; umask 022; printf "serviceResult=%s\nexitCode=%s\nexitStatus=%s\n" "\$SERVICE_RESULT" "\$EXIT_CODE" "\$EXIT_STATUS" > "$FRAMEOS_DIR/runtime/frameos-last-exit"'
$frameos_service_tty

[Install]
WantedBy=multi-user.target
EOF

cat > "$remote_release_dir/frameos-remote.service" <<EOF
[Unit]
Description=FrameOS Remote (auto-reconnect, hardened)
After=network-online.target
Wants=network-online.target

[Service]
Type=simple
User=$remote_user
WorkingDirectory=$FRAMEOS_REMOTE_DIR/current
ExecStart=$FRAMEOS_REMOTE_DIR/current/frameos_remote
Restart=always
RestartSec=5
LimitNOFILE=65536
PrivateTmp=yes
ProtectSystem=full
ReadWritePaths=/etc/systemd/system /etc/cron.d /boot

[Install]
WantedBy=multi-user.target
EOF

rm -rf "$FRAMEOS_DIR/current" "$FRAMEOS_REMOTE_DIR/current"
ln -s "$frameos_release_dir" "$FRAMEOS_DIR/current"
ln -s "$remote_release_dir" "$FRAMEOS_REMOTE_DIR/current"
chown -R "$remote_user" "$FRAMEOS_DIR" "$FRAMEOS_ASSETS_PATH"

set +e
cd "$frameos_release_dir" && ./frameos setup
setup_status=$?
set -e

if [ "$setup_status" -ne 0 ] && [ "$setup_status" -ne 2 ]; then
  die "FrameOS setup failed with exit code $setup_status."
fi

install -d -m 0755 /etc/systemd/system
install -m 0644 "$frameos_release_dir/frameos.service" /etc/systemd/system/frameos.service
if [ "$FRAMEOS_BACKEND_ENABLED" = "true" ]; then
  install -m 0644 "$remote_release_dir/frameos-remote.service" /etc/systemd/system/frameos-remote.service
else
  systemctl disable --now frameos-remote.service >/dev/null 2>&1 || true
fi
systemctl daemon-reload
systemctl enable frameos.service >/dev/null
if [ "$FRAMEOS_BACKEND_ENABLED" = "true" ]; then
  systemctl enable frameos-remote.service >/dev/null
fi

legacy_disable_script="sleep 1; for service in frameos_agent.service frameos-agent.service; do systemctl disable --now \"\$service\" >/dev/null 2>&1 || true; systemctl reset-failed \"\$service\" >/dev/null 2>&1 || true; done; rm -f /etc/systemd/system/frameos_agent.service /etc/systemd/system/frameos-agent.service /etc/systemd/system/multi-user.target.wants/frameos_agent.service /etc/systemd/system/multi-user.target.wants/frameos-agent.service /etc/systemd/system/default.target.wants/frameos_agent.service /etc/systemd/system/default.target.wants/frameos-agent.service /lib/systemd/system/frameos_agent.service /lib/systemd/system/frameos-agent.service /usr/lib/systemd/system/frameos_agent.service /usr/lib/systemd/system/frameos-agent.service >/dev/null 2>&1 || true; if command -v pgrep >/dev/null 2>&1; then for pid in \$(pgrep -f '[f]rameos_agent' 2>/dev/null || true); do exe=\$(readlink -f \"/proc/\$pid/exe\" 2>/dev/null || true); case \"\$exe\" in /srv/frameos/agent/*/frameos_agent) kill \"\$pid\" >/dev/null 2>&1 || true ;; esac; done; fi; systemctl daemon-reload >/dev/null 2>&1 || true"
if command -v systemd-run >/dev/null 2>&1; then
  systemd-run --quiet --unit=frameos-remote-disable-legacy-service --collect /bin/sh -lc "$legacy_disable_script" >/dev/null 2>&1 || true
else
  nohup sh -c "$legacy_disable_script" >/dev/null 2>&1 &
fi

if [ "$setup_status" -eq 2 ]; then
  say ""
  say "FrameOS is installed, but hardware setup requested a reboot before the service starts."
  say "Reboot this device, then:"
  say_admin_panel_url
else
  # --no-block, then poll: frameos.service is Type=notify with
  # TimeoutStartSec=300, so a plain `systemctl restart` blocks until the new
  # instance signals readiness — up to five minutes with no output, which reads
  # as a hung installer. It is worst on a box that already runs FrameOS, where
  # the outgoing instance may still hold the admin port while the new one waits
  # for it. Kick the job off, watch briefly, and always hand the terminal back.
  if [ "$FRAMEOS_BACKEND_ENABLED" = "true" ]; then
    systemctl restart --no-block frameos-remote.service
  fi
  systemctl restart --no-block frameos.service
  frameos_started=""
  waited=0
  # Twenty silent seconds reads as a hung installer — narrate the wait.
  say ""
  prompt_out "Waiting for the FrameOS service to start (up to 20s) "
  while [ "$waited" -lt 20 ]; do
    if [ "$(systemctl is-active frameos.service 2>/dev/null || true)" = "active" ]; then
      frameos_started="yes"
      break
    fi
    if [ "$(systemctl is-failed frameos.service 2>/dev/null || true)" = "failed" ]; then
      break
    fi
    prompt_out "."
    sleep 1
    waited=$((waited + 1))
  done
  prompt_out "
"
  say ""
  if [ -n "$frameos_started" ]; then
    say "FrameOS is installed and started."
  else
    # Not an error: a first render can take a while. Say what is true and how
    # to look, instead of waiting in silence or claiming success.
    say "FrameOS is installed. The service is still starting — check it with:"
    say "  systemctl status frameos"
    say "  journalctl -u frameos -f"
  fi
  say_admin_panel_url
fi

say ""
say "Summary:"
say "  Release: $FRAMEOS_RELEASE_VERSION ($target)"
say "  Config: $frameos_release_dir/frame.json"
say "  Current release: $FRAMEOS_DIR/current"
say "  Device: $FRAMEOS_DEVICE ($FRAMEOS_WIDTH x $FRAMEOS_HEIGHT, rotate $FRAMEOS_ROTATE)"
say "  Admin user: $FRAMEOS_ADMIN_USER"
if [ -n "$GENERATED_ADMIN_PASSWORD" ]; then
  say "  Generated admin password: $GENERATED_ADMIN_PASSWORD"
fi
if [ "$FRAMEOS_BACKEND_ENABLED" = "true" ]; then
  say "  Backend: $FRAMEOS_SERVER_SCHEME://$FRAMEOS_SERVER_HOST:$FRAMEOS_SERVER_PORT"
elif [ -n "$FRAMEOS_CLAIM_TOKEN" ]; then
  # %/ strips a trailing slash: the URL is user-supplied and "https://x/" would
  # otherwise print "https://x//frames". The pending-enrollment file normalizes
  # the same way.
  say "  Cloud: enrolling with ${FRAMEOS_CLOUD_URL%/}"
  say "         The frame appears as PENDING in your account once it enrolls,"
  say "         which happens when the service starts. Confirm it there to"
  say "         finish — nothing is pushed to the frame until you do:"
  say "         ${FRAMEOS_CLOUD_URL%/}/frames"
else
  say "  Backend: not configured; FrameOS will run standalone."
fi
say ""
say "You should see FrameOS render soon. If the display stays blank or distorted, run this setup again and try a different device driver."
say "Logs:"
say "  journalctl -u frameos -f"
if [ "$FRAMEOS_BACKEND_ENABLED" = "true" ]; then
  say "  journalctl -u frameos-remote -f"
fi
