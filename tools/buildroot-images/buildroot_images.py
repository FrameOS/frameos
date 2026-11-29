#!/usr/bin/env python3
"""Build and publish cached Buildroot base SD images for FrameOS."""

from __future__ import annotations

import argparse
import asyncio
import gzip
import hashlib
import json
import os
import re
import shutil
import subprocess
import sys
import tarfile
import tempfile
import uuid
from dataclasses import dataclass, field
from datetime import datetime, timezone
from pathlib import Path
from typing import Any

REPO_ROOT = Path(__file__).resolve().parents[2]
BACKEND_ROOT = REPO_ROOT / "backend"
sys.path.insert(0, str(BACKEND_ROOT))
# tools/ holds update_versions.py, whose CalVer helpers decide what the next
# release is called; base images are stamped with that (see
# base_version.next_frameos_version) rather than duplicating the rules here.
sys.path.insert(0, str(REPO_ROOT / "tools"))
# ...and this file's own directory, for base_version. Not implied by sys.path[0]:
# the backend tests load this module through importlib.spec_from_file_location,
# where sys.path[0] is the test runner's cwd, not tools/buildroot-images.
sys.path.insert(0, str(Path(__file__).resolve().parent))

from app.tasks.buildroot_image import (  # noqa: E402
    BUILDROOT_ASSETS_PARTITION_SIZE,
    BUILDROOT_DOCKER_APT_DEPS_LINE,
    BUILDROOT_DOCKER_IMAGE,
    BUILDROOT_DOCKER_NOFILE_LIMIT,
    BUILDROOT_BOOTSTRAP_SCRIPT_VERSION,
    BUILDROOT_EXPAND_SD_CARD_SCRIPT_PATH,
    BUILDROOT_EXPAND_SD_CARD_SERVICE_NAME,
    BUILDROOT_FRAMEOS_PARTITION_SIZE,
    BUILDROOT_FSTAB_CONTENT,
    BUILDROOT_NETWORK_MANAGER_CONNECTIONS_DIR,
    BUILDROOT_NETWORK_MANAGER_CONNECTIONS_FSTAB_LINE,
    BUILDROOT_NETWORK_MANAGER_STATE_CONNECTIONS_DIR,
    BUILDROOT_VERSION,
    BuildrootImageBuilder,
    stage_buildroot_dropbear_dropin,
    SUPPORTED_BUILDROOT_PLATFORM,
    _mbr_partitions,
    ensure_buildroot_base_image,
    resolve_buildroot_base_entry,
    buildroot_base_cache_dir,
    render_expand_sd_card_script,
    render_expand_sd_card_service,
    stage_buildroot_frameos_service,
    _gzip_file,
    _sha256,
    stage_buildroot_network_manager_state,
    BUILDROOT_USERS_TABLE_WORK_PATH,
    buildroot_frameos_service_user_for_platform,
    stage_buildroot_privileged_units,
)
from app.tasks.buildroot_platforms import (  # noqa: E402
    BuildrootPlatform,
    enabled_buildroot_platforms,
    get_buildroot_platform,
)
from app.models.frame import (  # noqa: E402
    DEFAULT_ERROR_BEHAVIOR,
    DEFAULT_INPUT_SETTINGS,
    DEFAULT_MAX_HTTP_RESPONSE_BYTES,
    get_frame_json,
)
from app.tasks.binary_builder import FrameBinaryBuildResult  # noqa: E402
# Re-exported: the CalVer rules live in base_version.py so CI can resolve the
# stamped version on a bare checkout, without installing the backend deps that
# importing this module requires.
from base_version import (  # noqa: E402,F401
    next_frameos_version,
    published_frameos_version,
)
from app.utils.cross_compile import TargetMetadata  # noqa: E402
from app.tasks.setup_json_reset import (  # noqa: E402
    BOOT_CLOUD_CONFIG_FILE,
    BOOT_SETUP_BLOB_FILE,
    SETUP_JSON_RESET_SCRIPT_PATH,
    SETUP_JSON_RESET_SERVICE_NAME,
    render_cloud_config_placeholder,
    render_setup_blob_placeholder,
    render_setup_json_reset_script,
    render_setup_json_reset_service,
)
from app.utils.build_executor import create_build_executor  # noqa: E402

BUILD_DIR = REPO_ROOT / "build" / "buildroot-images"
LOCAL_MANIFEST_PATH = REPO_ROOT / "tools" / "buildroot-images" / "manifest.json"
DEFAULT_BUCKET = os.environ.get("R2_BUCKET", "frameos-archive")
DEFAULT_PREFIX = os.environ.get("R2_PREFIX", "buildroot-images")


def parse_args() -> argparse.Namespace:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument(
        "--platform",
        default=SUPPORTED_BUILDROOT_PLATFORM,
        choices=sorted(platform.key for platform in enabled_buildroot_platforms()),
    )
    parser.add_argument("--bucket", default=DEFAULT_BUCKET)
    parser.add_argument("--prefix", default=DEFAULT_PREFIX)
    parser.add_argument("--manifest-key", default=None)
    parser.add_argument(
        "--cache-dir",
        default=os.environ.get("FRAMEOS_BUILDROOT_CACHE_DIR"),
        help="Host cache root mounted at /cache for Buildroot downloads. Defaults to build/buildroot-images/cache.",
    )
    parser.add_argument(
        "--source-cache-dir",
        default=os.environ.get("FRAMEOS_BUILDROOT_SOURCE_CACHE_DIR"),
        help="Optional host directory mounted at /build/buildroot for the extracted Buildroot source tree.",
    )
    parser.add_argument(
        "--output-cache-dir",
        default=os.environ.get("FRAMEOS_BUILDROOT_OUTPUT_CACHE_DIR"),
        help="Optional host directory root for cached /build/output directories.",
    )
    parser.add_argument(
        "--no-output-cache",
        action="store_true",
        default=os.environ.get("FRAMEOS_BUILDROOT_NO_OUTPUT_CACHE", "").lower() in {"1", "true", "yes", "on"},
        help="Disable the persistent /build/output cache.",
    )
    parser.add_argument(
        "--clean-output-cache",
        action="store_true",
        help="Delete the selected /build/output cache entry before building.",
    )
    parser.add_argument(
        "--skip-apt-install",
        action="store_true",
        default=os.environ.get("FRAMEOS_BUILDROOT_SKIP_APT_INSTALL", "").lower() in {"1", "true", "yes", "on"},
        help="Skip apt dependency installation inside the build container. Use only with a prebuilt helper image.",
    )
    sub = parser.add_subparsers(dest="command", required=True)

    sub.add_parser("build", help="Build the reusable base image locally")
    upload = sub.add_parser("upload", help="Upload a locally built base image to R2")
    upload.add_argument("-y", "--yes", action="store_true")
    upload.add_argument("--force", action="store_true")
    release = sub.add_parser("release-image", help="Build a release-ready SD image from precompiled artifacts")
    release.add_argument("--prebuilt-cross-dir", default=str(REPO_ROOT / "build" / "prebuilt-cross"))
    release.add_argument("--release-assets-dir", default=str(REPO_ROOT / "release-assets"))
    release.add_argument(
        "--target",
        default=None,
        help="Precompiled release slug; defaults to the platform's release target",
    )
    release.add_argument("--version", default=None)
    sub.add_parser("list", help="List manifest entries in R2")
    sub.add_parser("platforms", help="Print enabled platforms as a JSON matrix for CI")
    download = sub.add_parser("download", help="Download the manifest to the repo")
    download.add_argument("--force", action="store_true")
    args = parser.parse_args()
    if args.manifest_key is None:
        args.manifest_key = f"{args.prefix}/manifest.json"
    return args


def load_env_file() -> None:
    for path in (Path.cwd() / ".env", REPO_ROOT / ".env", Path(__file__).resolve().parent / ".env"):
        if not path.is_file():
            continue
        for raw_line in path.read_text(encoding="utf-8").splitlines():
            line = raw_line.strip()
            if not line or line.startswith("#") or "=" not in line:
                continue
            key, value = line.split("=", 1)
            os.environ.setdefault(key.strip(), value.strip().strip('"').strip("'"))
        return


def s3_client():
    try:
        import boto3
    except ModuleNotFoundError as exc:
        raise SystemExit("Install boto3 to upload, list, or download Buildroot images") from exc

    access_key = os.environ.get("R2_ACCESS_KEY_ID")
    secret_key = os.environ.get("R2_SECRET_ACCESS_KEY")
    if not access_key or not secret_key:
        raise SystemExit("R2_ACCESS_KEY_ID and R2_SECRET_ACCESS_KEY must be set")
    endpoint = os.environ.get("R2_ENDPOINT")
    if not endpoint:
        account_id = os.environ.get("R2_ACCOUNT_ID")
        if not account_id:
            raise SystemExit("Set R2_ENDPOINT or R2_ACCOUNT_ID")
        endpoint = f"https://{account_id}.r2.cloudflarestorage.com"
    return boto3.session.Session().client(
        "s3",
        endpoint_url=endpoint,
        aws_access_key_id=access_key,
        aws_secret_access_key=secret_key,
        region_name=os.environ.get("R2_REGION", "auto"),
    )


def is_client_error(exc: Exception) -> bool:
    try:
        from botocore.exceptions import ClientError
    except ModuleNotFoundError:
        return False
    return isinstance(exc, ClientError)


def frameos_version() -> str:
    payload = json.loads((REPO_ROOT / "versions.json").read_text(encoding="utf-8"))
    return published_frameos_version(str(payload.get("frameos") or ""))


def raw_frameos_version() -> str:
    payload = json.loads((REPO_ROOT / "versions.json").read_text(encoding="utf-8"))
    return str(payload.get("frameos") or "")


def release_version() -> str:
    payload = json.loads((REPO_ROOT / "versions.json").read_text(encoding="utf-8"))
    version = str(payload.get("docker") or payload.get("frameos") or "")
    return published_frameos_version(version)


def sha256(path: Path) -> str:
    digest = hashlib.sha256()
    with path.open("rb") as handle:
        for chunk in iter(lambda: handle.read(1024 * 1024), b""):
            digest.update(chunk)
    return digest.hexdigest()


def build_inputs_digest(paths: list[Path]) -> str:
    digest = hashlib.sha256()
    for base_path in paths:
        if base_path.is_dir():
            entries = sorted(base_path.rglob("*"), key=lambda item: item.relative_to(base_path).as_posix())
        else:
            entries = [base_path]
        for path in entries:
            relpath = path.relative_to(base_path).as_posix() if base_path.is_dir() else path.name
            digest.update(relpath.encode("utf-8") + b"\0")
            if path.is_symlink():
                digest.update(b"symlink\0")
                digest.update(os.readlink(path).encode("utf-8") + b"\0")
            elif path.is_file():
                digest.update(b"file\0")
                digest.update(oct(path.stat().st_mode & 0o777).encode("ascii") + b"\0")
                digest.update(path.read_bytes())
            elif path.is_dir():
                digest.update(b"dir\0")
    return digest.hexdigest()


def read_phase_timings(path: Path) -> list[dict[str, Any]]:
    if not path.is_file():
        return []
    timings: list[dict[str, Any]] = []
    for raw_line in path.read_text(encoding="utf-8").splitlines():
        parts = raw_line.split("\t")
        if len(parts) != 3:
            continue
        phase, started_raw, ended_raw = parts
        try:
            started_ns = int(started_raw)
            ended_ns = int(ended_raw)
        except ValueError:
            continue
        duration = max(0.0, (ended_ns - started_ns) / 1_000_000_000)
        timings.append(
            {
                "phase": phase,
                "seconds": round(duration, 3),
            }
        )
    return timings


def read_json_file(path: Path) -> Any:
    if not path.is_file():
        return None
    return json.loads(path.read_text(encoding="utf-8"))


def safe_segment(value: str) -> str:
    return re.sub(r"[^A-Za-z0-9_.-]+", "_", value)


@dataclass
class ReleaseImageFrame:
    id: int = 0
    project_id: int | None = None
    name: str = "FrameOS Setup"
    mode: str = "buildroot"
    frame_host: str = "frame.local"
    frame_port: int = 8787
    # Empty on purpose: the image is everyone's, so a key here would be every
    # card's. The frame mints its own at first start
    # (frameos/src/frameos/frame_access_key.nim).
    frame_access_key: str = ""
    frame_access: str = "private"
    frame_admin_auth: dict[str, Any] = field(default_factory=lambda: {"enabled": False, "user": "", "pass": ""})
    https_proxy: dict[str, Any] = field(
        default_factory=lambda: {
            "enable": False,
            "port": 8443,
            "expose_only_port": True,
            "certs": {"server": "", "server_key": "", "client_ca": ""},
        }
    )
    ssh_user: str = "root"
    ssh_pass: str | None = None
    ssh_port: int = 22
    ssh_keys: list[str] = field(default_factory=list)
    # Empty on purpose: no self-hosted backend controls a generic release
    # image. A non-empty serverHost blocks cloud enrollment on the frame
    # (frameos cloud/enrollment.nim, otherControlPlaneActive) and used to make
    # the setup portal demand a bogus localhost:8989 backend.
    server_host: str = ""
    server_port: int = 8989
    server_api_key: str = ""
    server_send_logs: bool = False
    status: str = "ready"
    archived: bool = False
    version: str | None = None
    width: int = 800
    height: int = 480
    device: str = "framebuffer"
    device_config: dict[str, Any] = field(default_factory=dict)
    color: str | None = None
    timezone: str = "UTC"
    timezone_updater: dict[str, Any] | None = None
    metrics_interval: float = 60.0
    max_http_response_bytes: int = DEFAULT_MAX_HTTP_RESPONSE_BYTES
    scaling_mode: str = "contain"
    render_scale: float = 0.0
    frame_settings_on_screen: bool = True
    rotate: int = 0
    flip: str | None = None
    debug: bool = False
    last_log_at: str | None = None
    log_to_file: str | None = "/srv/frameos/logs/frameos-{date}.log"
    assets_path: str = "/srv/assets"
    save_assets: bool = True
    upload_fonts: str = ""
    reboot: dict[str, Any] = field(default_factory=lambda: {"enabled": "true", "crontab": "0 4 * * *"})
    control_code: dict[str, Any] = field(default_factory=lambda: {"enabled": "false", "position": "top-right"})
    scenes: list[dict[str, Any]] = field(default_factory=list)
    schedule: dict[str, Any] = field(default_factory=lambda: {"events": []})
    gpio_buttons: list[dict[str, Any]] = field(default_factory=list)
    network: dict[str, Any] = field(
        default_factory=lambda: {
            "networkCheck": True,
            "networkCheckTimeoutSeconds": 30,
            "networkCheckUrl": "https://networkcheck.frameos.net/",
            "wifiHotspot": "bootOnly",
            # Blank: FrameOS-XXXX from the Wi-Fi MAC, like an ESP32. The
            # password is fixed: a first boot may have no screen to show one.
            "wifiHotspotSsid": "",
            "wifiHotspotPassword": "frame1234",
            "wifiHotspotTimeoutSeconds": 300,
        }
    )
    # FrameOS Remote ships OFF on a generic release image (audit:
    # docs/buildroot-privileges.md §2). The image has no backend to talk to:
    # `serverHost` is empty on purpose so cloud enrollment stays possible, so
    # an enabled agent is a resident root process dialling ws://:8989 forever
    # and failing. A backend that adopts the card writes its own frame.json
    # with the flag on and a real shared secret (`_ensure_frame_bootstrap_enabled`
    # / `buildroot_agent_defaults`), and `frameos setup` installs and enables
    # the unit then — the moment it becomes useful. The secret stays empty
    # here because empty is the fail-closed state: `doHandshake` refuses to
    # connect at all without one.
    agent: dict[str, Any] = field(
        default_factory=lambda: {
            "agentEnabled": False,
            "agentRunCommands": True,
            "deployWithAgent": True,
            "agentSharedSecret": "",
        }
    )
    mountpoints: dict[str, Any] = field(default_factory=lambda: {"enabled": False, "items": []})
    error_behavior: dict[str, Any] = field(default_factory=lambda: DEFAULT_ERROR_BEHAVIOR.copy())
    input_settings: dict[str, Any] = field(default_factory=lambda: DEFAULT_INPUT_SETTINGS.copy())
    palette: dict[str, Any] = field(default_factory=dict)
    colors: dict[str, Any] = field(default_factory=dict)
    buildroot: dict[str, Any] = field(default_factory=lambda: {"platform": SUPPORTED_BUILDROOT_PLATFORM})
    rpios: dict[str, Any] | None = None
    terminal_history: list[str] = field(default_factory=list)
    last_successful_deploy: dict[str, Any] | None = None
    last_successful_deploy_at: str | None = None

    def to_dict(self) -> dict[str, Any]:
        return dict(self.__dict__)


def local_dir(platform: str) -> Path:
    return BUILD_DIR / platform / frameos_version()


def default_buildroot_cache_dir() -> Path:
    return BUILD_DIR / "cache"


def default_buildroot_source_cache_root() -> Path:
    return BUILD_DIR / "source-cache"


def default_buildroot_output_cache_root() -> Path:
    return BUILD_DIR / "output-cache"


def resolve_host_dir(path: str | Path | None, default: Path | None = None) -> Path:
    resolved = Path(path).expanduser() if path else default
    if resolved is None:
        raise ValueError("A host directory path is required")
    return resolved.resolve()


def docker_mount_arg(source: Path, target: str) -> list[str]:
    source.mkdir(parents=True, exist_ok=True)
    return ["--volume", f"{source}:{target}"]


def docker_cache_mount_args(cache_dir: str | None) -> list[str]:
    path = resolve_host_dir(cache_dir, default_buildroot_cache_dir())
    path.mkdir(parents=True, exist_ok=True)
    return docker_mount_arg(path, "/cache")


def buildroot_source_cache_dir(args: argparse.Namespace, cache_root: Path) -> Path:
    default = default_buildroot_source_cache_root() / f"buildroot-{BUILDROOT_VERSION}-bootstrap-{BUILDROOT_BOOTSTRAP_SCRIPT_VERSION}"
    return resolve_host_dir(args.source_cache_dir, default)


def buildroot_output_cache_root(args: argparse.Namespace, cache_root: Path) -> Path:
    return resolve_host_dir(args.output_cache_dir, default_buildroot_output_cache_root())


def base_build_cache_key(paths: list[Path], *, platform: BuildrootPlatform, docker_image: str, skip_apt_install: bool) -> str:
    digest = hashlib.sha256()
    digest.update(f"platform={platform.key}\n".encode("utf-8"))
    digest.update(f"build-host-machine={os.uname().machine}\n".encode("utf-8"))
    digest.update(f"buildroot-version={BUILDROOT_VERSION}\n".encode("utf-8"))
    digest.update(f"buildroot-defconfig={platform.defconfig}\n".encode("utf-8"))
    digest.update(f"bootstrap-script-version={BUILDROOT_BOOTSTRAP_SCRIPT_VERSION}\n".encode("utf-8"))
    digest.update(f"docker-image={docker_image}\n".encode("utf-8"))
    digest.update(f"skip-apt-install={skip_apt_install}\n".encode("utf-8"))
    digest.update(f"apt-deps={BUILDROOT_DOCKER_APT_DEPS_LINE}\n".encode("utf-8"))
    digest.update(build_inputs_digest(paths).encode("ascii"))
    return digest.hexdigest()


def legacy_local_dir(platform: str) -> Path:
    return BUILD_DIR / platform / raw_frameos_version()


def write_base_bootstrap_overlay(overlay: Path, platform: BuildrootPlatform | None = None) -> None:
    systemd = overlay / "etc" / "systemd" / "system"
    wants = systemd / "multi-user.target.wants"
    local_fs_pre_wants = systemd / "local-fs-pre.target.wants"
    wants.mkdir(parents=True, exist_ok=True)
    local_fs_pre_wants.mkdir(parents=True, exist_ok=True)
    script_path = overlay / SETUP_JSON_RESET_SCRIPT_PATH.lstrip("/")
    script_path.parent.mkdir(parents=True, exist_ok=True)
    script_path.write_text(render_setup_json_reset_script("/boot/frameos-setup.json"), encoding="utf-8")
    os.chmod(script_path, 0o755)
    uses_network_manager = platform is None or platform.uses_network_manager
    # Base images are generic by definition: frameos.service runs as the
    # `frameos` user wherever NetworkManager exists (docs/buildroot-privileges.md §3).
    stage_buildroot_frameos_service(
        overlay,
        uses_network_manager,
        user=buildroot_frameos_service_user_for_platform(platform, generic_image=True)
        if platform is not None
        else "frameos",
    )
    stage_buildroot_privileged_units(overlay)
    (systemd / SETUP_JSON_RESET_SERVICE_NAME).write_text(
        render_setup_json_reset_service(
            "/boot/frameos-setup.json",
            script_path=SETUP_JSON_RESET_SCRIPT_PATH,
        ),
        encoding="utf-8",
    )
    for service in (SETUP_JSON_RESET_SERVICE_NAME,):
        link = wants / service
        if link.exists() or link.is_symlink():
            link.unlink()
        link.symlink_to(f"../{service}")
    enabled_services = ["dropbear.service", "dcron.service", "systemd-timesyncd.service"]
    # Only enable NetworkManager where Buildroot actually builds it — otherwise
    # the image boots with an enabled unit that does not exist.
    if platform is None or platform.uses_network_manager:
        enabled_services.insert(0, "NetworkManager.service")
    for service in enabled_services:
        link = wants / service
        if link.exists() or link.is_symlink():
            link.unlink()
        link.symlink_to(f"/usr/lib/systemd/system/{service}")
    stage_buildroot_network_manager_state(overlay)
    resize_script = overlay / BUILDROOT_EXPAND_SD_CARD_SCRIPT_PATH.lstrip("/")
    resize_script.parent.mkdir(parents=True, exist_ok=True)
    resize_script.write_text(render_expand_sd_card_script(), encoding="utf-8")
    os.chmod(resize_script, 0o755)
    (systemd / BUILDROOT_EXPAND_SD_CARD_SERVICE_NAME).write_text(
        render_expand_sd_card_service(),
        encoding="utf-8",
    )
    link = local_fs_pre_wants / BUILDROOT_EXPAND_SD_CARD_SERVICE_NAME
    if link.exists() or link.is_symlink():
        link.unlink()
    link.symlink_to(f"../{BUILDROOT_EXPAND_SD_CARD_SERVICE_NAME}")
    (overlay / "etc" / "NetworkManager" / "conf.d").mkdir(parents=True, exist_ok=True)
    (overlay / "etc" / "NetworkManager" / "conf.d" / "frameos.conf").write_text(
        "[main]\nplugins=keyfile\n\n[device]\nwifi.scan-rand-mac-address=no\n",
        encoding="utf-8",
    )
    (overlay / "etc" / "default").mkdir(parents=True, exist_ok=True)
    (overlay / "etc" / "default" / "dropbear").write_text('DROPBEAR_ARGS="-s -g"\n', encoding="utf-8")
    # The rootfs is read-only, so dropbear's own -R can never write a host
    # key into /etc/dropbear and every SSH connection would die at key
    # exchange. Generate an ed25519 key on the persistent FrameOS partition
    # before start and hand it to dropbear with -r ($DROPBEAR_ARGS still
    # carries the key-only / root-password toggle from /etc/default/dropbear).
    # `frameos setup` installs the same drop-in on frames flashed before this.
    stage_buildroot_dropbear_dropin(overlay)
    (overlay / "etc" / "fstab").write_text(BUILDROOT_FSTAB_CONTENT, encoding="utf-8")
    (overlay / "etc" / "profile.d").mkdir(parents=True, exist_ok=True)
    (overlay / "etc" / "profile.d" / "frameos.sh").write_text(
        "export FRAMEOS_HOME=/srv/frameos/current\n",
        encoding="utf-8",
    )
    (overlay / "srv" / "frameos").mkdir(parents=True, exist_ok=True)
    (overlay / "srv" / "assets").mkdir(parents=True, exist_ok=True)


def build(args: argparse.Namespace) -> None:
    platform = get_buildroot_platform(args.platform)
    out_dir = local_dir(args.platform)
    out_dir.mkdir(parents=True, exist_ok=True)
    image_path = out_dir / "base.img"
    timings_path = out_dir / "buildroot-timings.tsv"
    package_timings_path = out_dir / "buildroot-package-timings.json"
    image_path.unlink(missing_ok=True)
    timings_path.unlink(missing_ok=True)
    package_timings_path.unlink(missing_ok=True)
    with tempfile.TemporaryDirectory(prefix="frameos-buildroot-base-") as tmp:
        tmp_path = Path(tmp)
        overlay = tmp_path / "overlay"
        write_base_bootstrap_overlay(overlay, platform)
        config_path = tmp_path / "frameos-buildroot.config"
        kernel_fragment_path = tmp_path / "linux-fragment.config"
        post_build_path = tmp_path / "post-build.sh"
        partition_post_build_path = tmp_path / "partition-post-build.sh"
        post_image_path = tmp_path / "post-image.sh"
        boot_logo_path = tmp_path / "frameos-boot-logo.png"
        build_script_path = tmp_path / "buildroot-build.sh"
        users_table_path = tmp_path / Path(BUILDROOT_USERS_TABLE_WORK_PATH).name
        BuildrootImageBuilder._write_buildroot_config(config_path, platform)
        BuildrootImageBuilder._write_users_table(users_table_path)
        BuildrootImageBuilder._write_kernel_config_fragment(kernel_fragment_path, platform)
        BuildrootImageBuilder._write_post_build_script(post_build_path, platform)
        BuildrootImageBuilder._write_partition_post_build_script(partition_post_build_path)
        BuildrootImageBuilder._write_post_image_script(post_image_path, platform)
        BuildrootImageBuilder._write_boot_logo(boot_logo_path)
        BuildrootImageBuilder._write_build_script(build_script_path, "base.img", platform)
        cache_root = resolve_host_dir(args.cache_dir, default_buildroot_cache_dir())
        source_cache = buildroot_source_cache_dir(args, cache_root)
        cache_key = base_build_cache_key(
            [
                overlay,
                config_path,
                kernel_fragment_path,
                post_build_path,
                partition_post_build_path,
                post_image_path,
                boot_logo_path,
                build_script_path,
                users_table_path,
            ],
            platform=platform,
            docker_image=BUILDROOT_DOCKER_IMAGE,
            skip_apt_install=args.skip_apt_install,
        )
        output_cache = buildroot_output_cache_root(args, cache_root) / cache_key[:24]
        if args.clean_output_cache and output_cache.exists():
            shutil.rmtree(output_cache)
        container_name = f"frameos-buildroot-base-{uuid.uuid4().hex[:12]}"
        container_id = subprocess.check_output(
            [
                "docker",
                "create",
                "--name",
                container_name,
                "--ulimit",
                f"nofile={BUILDROOT_DOCKER_NOFILE_LIMIT}:{BUILDROOT_DOCKER_NOFILE_LIMIT}",
                "-e",
                "FORCE_UNSAFE_CONFIGURE=1",
                *(["-e", "BUILDROOT_SKIP_APT_INSTALL=1"] if args.skip_apt_install else []),
                *docker_cache_mount_args(args.cache_dir),
                *docker_mount_arg(source_cache, "/build/buildroot"),
                *([] if args.no_output_cache else docker_mount_arg(output_cache, "/build/output")),
                BUILDROOT_DOCKER_IMAGE,
                "bash",
                "/work/buildroot-build.sh",
            ],
            text=True,
        ).strip()
        try:
            subprocess.run(["docker", "cp", f"{tmp_path}/.", f"{container_id}:/work"], check=True)
            subprocess.run(["docker", "start", "--attach", container_id], check=True)
            subprocess.run(["docker", "cp", f"{container_id}:/artifacts/base.img", str(image_path)], check=True)
            subprocess.run(
                ["docker", "cp", f"{container_id}:/artifacts/buildroot-timings.tsv", str(timings_path)],
                check=False,
                stdout=subprocess.DEVNULL,
                stderr=subprocess.DEVNULL,
            )
            subprocess.run(
                [
                    "docker",
                    "cp",
                    f"{container_id}:/artifacts/buildroot-package-timings.json",
                    str(package_timings_path),
                ],
                check=False,
                stdout=subprocess.DEVNULL,
                stderr=subprocess.DEVNULL,
            )
        finally:
            subprocess.run(["docker", "rm", "--force", container_id], check=False)
    phase_timings = read_phase_timings(timings_path)
    package_timings = read_json_file(package_timings_path) or {}
    metadata = {
        "platform": args.platform,
        "frameos_version": next_frameos_version(),
        "buildroot_version": BUILDROOT_VERSION,
        "defconfig": platform.defconfig,
        "docker_image": BUILDROOT_DOCKER_IMAGE,
        "buildroot_apt_deps": BUILDROOT_DOCKER_APT_DEPS_LINE,
        "frameos_partition_size": BUILDROOT_FRAMEOS_PARTITION_SIZE,
        "assets_partition_size": BUILDROOT_ASSETS_PARTITION_SIZE,
        "sha256": sha256(image_path),
        "size": image_path.stat().st_size,
        "partitions": _mbr_partitions(image_path),
        "cache": {
            "cache_dir": str(cache_root),
            "source_cache_dir": str(source_cache),
            "output_cache_enabled": not args.no_output_cache,
            "output_cache_dir": None if args.no_output_cache else str(output_cache),
            "output_cache_key": cache_key,
            "skip_apt_install": args.skip_apt_install,
        },
        "phase_timings": phase_timings,
        "package_timings": package_timings,
        "created_at": datetime.now(timezone.utc).isoformat(),
    }
    (out_dir / "metadata.json").write_text(json.dumps(metadata, indent=2, sort_keys=True) + "\n", encoding="utf-8")
    print(f"Built {image_path}")


def load_manifest(client, bucket: str, key: str) -> dict[str, Any]:
    try:
        response = client.get_object(Bucket=bucket, Key=key)
    except Exception as exc:
        if is_client_error(exc) and exc.response["Error"].get("Code") in {"NoSuchKey", "404"}:
            return {"entries": []}
        raise
    return json.loads(response["Body"].read().decode("utf-8"))


def save_manifest(client, bucket: str, key: str, manifest: dict[str, Any]) -> None:
    body = json.dumps(manifest, indent=2, sort_keys=True).encode("utf-8")
    client.put_object(Bucket=bucket, Key=key, Body=body, ContentType="application/json")
    LOCAL_MANIFEST_PATH.parent.mkdir(parents=True, exist_ok=True)
    LOCAL_MANIFEST_PATH.write_bytes(body)


def upload(args: argparse.Namespace) -> None:
    out_dir = local_dir(args.platform)
    if not (out_dir / "base.img").is_file() and legacy_local_dir(args.platform).is_dir():
        out_dir = legacy_local_dir(args.platform)
    image_path = out_dir / "base.img"
    metadata_path = out_dir / "metadata.json"
    if not image_path.is_file() or not metadata_path.is_file():
        raise SystemExit(f"Run build first; missing {image_path} or metadata.json")
    metadata = json.loads(metadata_path.read_text(encoding="utf-8"))
    metadata["frameos_version"] = published_frameos_version(
        str(metadata.get("frameos_version") or next_frameos_version())
    )
    archive_name = f"{args.platform}-{safe_segment(metadata['frameos_version'])}-{metadata['sha256'][:16]}.img.gz"
    object_key = f"{args.prefix}/{args.platform}/{metadata['frameos_version']}/{archive_name}"
    if not args.yes:
        raise SystemExit(f"Re-run with --yes to upload {object_key}")
    client = s3_client()
    entry = {**metadata, "object_key": object_key, "updated_at": datetime.now(timezone.utc).isoformat()}
    remote_exists = False
    if not args.force:
        try:
            client.head_object(Bucket=args.bucket, Key=object_key)
            remote_exists = True
        except Exception as exc:
            if not is_client_error(exc) or exc.response["Error"].get("Code") not in {"404", "NoSuchKey"}:
                raise
    if remote_exists:
        print(f"Remote already has s3://{args.bucket}/{object_key}")
    else:
        archive_path = out_dir / archive_name
        with image_path.open("rb") as source, archive_path.open("wb") as raw:
            with gzip.GzipFile(filename="", mode="wb", fileobj=raw, mtime=0) as output:
                shutil.copyfileobj(source, output)
        client.upload_file(str(archive_path), args.bucket, object_key, ExtraArgs={"ContentType": "application/gzip"})
        print(f"Uploaded s3://{args.bucket}/{object_key}")
    # Replace only this platform's entry; other platforms keep theirs.
    manifest = load_manifest(client, args.bucket, args.manifest_key)
    entries = [
        existing
        for existing in manifest.get("entries", [])
        if existing.get("platform") != args.platform
    ]
    entries.append(entry)
    entries.sort(key=lambda item: str(item.get("platform", "")))
    save_manifest(client, args.bucket, args.manifest_key, {"entries": entries})


def _safe_extract(tar: tarfile.TarFile, path: Path) -> None:
    root = path.resolve()
    for member in tar.getmembers():
        member_path = (path / member.name).resolve()
        if os.path.commonpath([str(root), str(member_path)]) != str(root):
            raise RuntimeError("Tar file attempted to escape target directory")
    tar.extractall(path=path, filter="data")


def _find_precompiled_artifact_root(extract_dir: Path, target: str) -> Path:
    candidates: list[Path] = []
    for metadata_path in extract_dir.rglob("metadata.json"):
        root = metadata_path.parent
        if not (root / "frameos").is_file():
            continue
        try:
            metadata = json.loads(metadata_path.read_text(encoding="utf-8"))
        except (json.JSONDecodeError, OSError):
            metadata = {}
        if metadata.get("slug") == target:
            return root
        candidates.append(root)

    legacy = extract_dir / "prebuilt-cross" / target
    if (legacy / "frameos").is_file():
        return legacy
    if len(candidates) == 1:
        return candidates[0]
    raise RuntimeError(f"Could not find precompiled release artifact for {target}")


def _precompiled_archive_path(prebuilt_cross_dir: Path, target: str, version: str) -> Path:
    target_dir = prebuilt_cross_dir / target
    if (target_dir / "frameos").is_file():
        return target_dir

    candidates = sorted(prebuilt_cross_dir.glob(f"frameos-*-{target}.tar.gz"))
    exact = prebuilt_cross_dir / f"frameos-{version}-{target}.tar.gz"
    if exact.is_file():
        return exact
    if len(candidates) == 1:
        return candidates[0]
    if candidates:
        return candidates[-1]
    raise RuntimeError(f"Missing precompiled release archive for {target} in {prebuilt_cross_dir}")


def _copy_release_vendor_folders(artifact_root: Path, release_dir: Path) -> None:
    vendor_root = artifact_root / "vendor"
    if not vendor_root.is_dir():
        return
    destination = release_dir / "vendor"
    destination.mkdir(parents=True, exist_ok=True)
    for vendor in sorted(vendor_root.iterdir()):
        if vendor.is_dir():
            shutil.copytree(vendor, destination / vendor.name, dirs_exist_ok=True)


class ReleaseBuildrootImageBuilder(BuildrootImageBuilder):
    @property
    def frameos_service_user(self) -> str:
        # A generic release image has no backend deploying as root into it,
        # so the runtime drops to the `frameos` user where the platform
        # allows (docs/buildroot-privileges.md §3).
        return buildroot_frameos_service_user_for_platform(self.platform, generic_image=True)

    async def _log(self, type: str, line: str) -> None:
        print(f"[{type}] {line}")

    def _copy_runtime_libraries(self, overlay_dir: Path) -> None:
        # Release images are composed from cached base images. The base rootfs
        # already contains runtime libraries; composition only replaces BOOT,
        # FRAMEOS, and ASSETS partitions.
        return None


async def build_release_image(args: argparse.Namespace) -> None:
    buildroot_platform = get_buildroot_platform(args.platform)
    platform = buildroot_platform.key
    version = safe_segment(args.version or release_version())
    if not version:
        raise SystemExit("Unable to determine release version")

    target = str(args.target or buildroot_platform.release_target)
    prebuilt_cross_dir = Path(args.prebuilt_cross_dir)
    release_assets_dir = Path(args.release_assets_dir)
    release_assets_dir.mkdir(parents=True, exist_ok=True)
    archive_or_dir = _precompiled_archive_path(prebuilt_cross_dir, target, version)

    with tempfile.TemporaryDirectory(prefix="frameos-buildroot-release-") as tmp:
        temp_dir = Path(tmp)
        if archive_or_dir.is_dir():
            artifact_root = archive_or_dir
        else:
            extract_dir = temp_dir / "extract"
            extract_dir.mkdir()
            with tarfile.open(archive_or_dir, "r:gz") as tar:
                _safe_extract(tar, extract_dir)
            artifact_root = _find_precompiled_artifact_root(extract_dir, target)

        metadata = json.loads((artifact_root / "metadata.json").read_text(encoding="utf-8"))
        frame = ReleaseImageFrame()
        frame.buildroot = {"platform": platform}
        build_id = safe_segment(version)
        raw_output_path = release_assets_dir / f"frameos-{version}-{platform}-buildroot.img"
        output_path = release_assets_dir / f"{raw_output_path.name}.gz"
        raw_output_path.unlink(missing_ok=True)
        output_path.unlink(missing_ok=True)

        build_target = buildroot_platform.build_target_copy()
        frameos_build = FrameBinaryBuildResult(
            build_id=build_id,
            target=TargetMetadata(
                arch=build_target.arch,
                distro=build_target.distro,
                version=build_target.version,
                platform=buildroot_platform.docker_platform,
                image="debian:bookworm",
            ),
            compilation_mode=str(metadata.get("compilation_mode") or "precompiled"),
            source_dir=str(artifact_root),
            build_dir=str(artifact_root),
            archive_path=str(archive_or_dir),
            binary_path=str(artifact_root / "frameos"),
            driver_library_paths=[str(path) for path in sorted((artifact_root / "drivers").glob("*.so"))],
            driver_library_names=list(metadata.get("driver_libraries") or []),
            cross_compiled=True,
            prebuilt_entry=None,
            prebuilt_target=target,
            log_path=None,
            precompiled=True,
        )

        builder = ReleaseBuildrootImageBuilder(db=None, redis=None, frame=frame)
        overlay_dir = temp_dir / "overlay"
        builder._stage_overlay(
            overlay_dir=overlay_dir,
            build_id=build_id,
            bootstrap_frame=frame,
            setup_payload=get_frame_json(None, frame),
            frameos_build=frameos_build,
            # FrameOS Remote — the root agent with `shell` and file verbs —
            # does not ship on generic images at all (docs/buildroot-privileges.md
            # §2): nothing here talks to it, and a self-hosted backend that
            # adopts the card installs its own copy with its first deploy.
            remote_binary=None,
        )
        release_dir = overlay_dir / "srv" / "frameos" / "releases" / f"release_{build_id}"
        _copy_release_vendor_folders(artifact_root, release_dir)
        # Generic release images carry no per-frame setup payload. The
        # first-boot service and script staged above stay in place, dormant
        # until a user (or the cloud provider) drops /boot/frameos-setup.json
        # or personalizes the cloud config /boot/frameos-cloud.txt on the FAT
        # boot partition.
        (overlay_dir / "boot" / "frameos-setup.json").unlink(missing_ok=True)
        # Every generic release image ships the 4096-byte all-comments
        # frameos-cloud.txt placeholder. First boot treats a placeholder with
        # no KEY=value lines as "not personalized" and exits before doing any
        # work at all, so it stays in place and costs nothing per boot,
        # and the provider's in-browser "Download SD image" flow overwrites
        # the placeholder's bytes in place inside the raw image (locating it
        # by its magic first line, "# FRAMEOS-CLOUD-CONFIG-V1"). In-place
        # patching assumes the file's clusters are contiguous in the BOOT
        # FAT; _patch_boot_partition mcopy's this file first, before anything
        # else can fragment the fresh FAT's free-cluster run (see the
        # contiguity comment in backend/app/tasks/buildroot_image.py).
        (overlay_dir / "boot" / Path(BOOT_CLOUD_CONFIG_FILE).name).write_bytes(
            render_cloud_config_placeholder()
        )
        # And the big sibling: the 8 MiB frameos-setup.bin placeholder that
        # lets a SELF-HOSTED backend personalize this image by pure in-place
        # byte patching (backend/app/tasks/sd_image_blob_patch.py) — full
        # frameos-setup.json payload plus the hostname/WiFi/SSH/root-password
        # boot files, no mtools/debugfs anywhere. Same contiguity reasoning
        # as above; a genimage-fresh FAT lays both out contiguously.
        (overlay_dir / "boot" / Path(BOOT_SETUP_BLOB_FILE).name).write_bytes(
            render_setup_blob_placeholder()
        )

        base_entry = await resolve_buildroot_base_entry(platform)
        base_image_path = await ensure_buildroot_base_image(base_entry, buildroot_base_cache_dir())
        executor = create_build_executor(
            None,
            db=None,
            redis=None,
            frame=frame,
            logger=builder._log,
            workspace_prefix="frameos-buildroot-release-",
        )
        async with executor:
            builder.executor = executor
            try:
                compose_image = None
                if not builder._host_has_compose_tools():
                    compose_image = await builder._ensure_buildroot_image()
                await builder._compose_sd_image_from_base(
                    temp_dir=temp_dir,
                    base_image_path=base_image_path,
                    output_path=raw_output_path,
                    image=compose_image,
                )
            finally:
                builder.executor = None

        raw_size = raw_output_path.stat().st_size
        raw_sha256 = _sha256(raw_output_path)
        _gzip_file(raw_output_path, output_path)
        raw_output_path.unlink(missing_ok=True)

        release_metadata = {
            "platform": platform,
            "release_version": version,
            "precompiled_target": target,
            "precompiled_artifact": str(archive_or_dir),
            "buildroot_version": BUILDROOT_VERSION,
            "base_image": {
                "frameos_version": base_entry.get("frameos_version"),
                "object_key": base_entry.get("object_key"),
                "sha256": base_entry.get("sha256"),
                "updated_at": base_entry.get("updated_at"),
            },
            "network": frame.network,
            "device": frame.device,
            "raw_size": raw_size,
            "raw_sha256": raw_sha256,
            "size": output_path.stat().st_size,
            "sha256": _sha256(output_path),
            "created_at": datetime.now(timezone.utc).isoformat(),
        }
        metadata_path = release_assets_dir / f"{raw_output_path.name}.metadata.json"
        metadata_path.write_text(json.dumps(release_metadata, indent=2, sort_keys=True) + "\n", encoding="utf-8")
        print(f"Built {output_path}")
        print(f"Wrote {metadata_path}")


def list_remote(args: argparse.Namespace) -> None:
    manifest = load_manifest(s3_client(), args.bucket, args.manifest_key)
    for entry in sorted(manifest.get("entries", []), key=lambda item: (item.get("platform", ""), item.get("updated_at", ""))):
        print(f"{entry.get('platform')} {entry.get('frameos_version')} {entry.get('object_key')}")


def download_manifest(args: argparse.Namespace) -> None:
    manifest = load_manifest(s3_client(), args.bucket, args.manifest_key)
    if LOCAL_MANIFEST_PATH.exists() and not args.force:
        raise SystemExit(f"{LOCAL_MANIFEST_PATH} exists; use --force to overwrite")
    LOCAL_MANIFEST_PATH.parent.mkdir(parents=True, exist_ok=True)
    LOCAL_MANIFEST_PATH.write_text(json.dumps(manifest, indent=2, sort_keys=True) + "\n", encoding="utf-8")
    print(f"Wrote {LOCAL_MANIFEST_PATH}")


def print_platform_matrix() -> None:
    matrix = {
        "include": [
            {
                "platform": platform.key,
                "label": platform.label,
                "defconfig": platform.defconfig,
                "release_target": platform.release_target,
                "runner": platform.default_runner_label,
            }
            for platform in enabled_buildroot_platforms()
        ]
    }
    print(json.dumps(matrix, separators=(",", ":")))


def main() -> None:
    load_env_file()
    args = parse_args()
    if args.command == "build":
        build(args)
    elif args.command == "upload":
        upload(args)
    elif args.command == "release-image":
        asyncio.run(build_release_image(args))
    elif args.command == "list":
        list_remote(args)
    elif args.command == "platforms":
        print_platform_matrix()
    elif args.command == "download":
        download_manifest(args)


if __name__ == "__main__":
    main()
