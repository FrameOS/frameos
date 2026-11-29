from __future__ import annotations

import asyncio
from dataclasses import dataclass, field
from datetime import datetime, timezone
from functools import partial
import hashlib
import json
import os
import re
import shlex
import time
from typing import Any
from uuid import uuid4

from arq import ArqRedis as Redis
from sqlalchemy.orm import Session

from app.drivers.devices import drivers_for_frame
from app.codegen.drivers_nim import COMPILATION_MODE_PRECOMPILED, normalize_compilation_mode
from app.models.assets import sync_assets
from app.models.frame import (
    Frame,
    frame_has_shell_access,
    normalize_https_proxy,
    normalize_reboot_crontab,
    record_successful_deploy,
    update_frame,
)
from app.utils.frame_secrets import deployed_frame_snapshot
from app.models.log import new_log as log
from app.models.settings import get_settings_dict
from app.tasks._frame_deployer import FrameDeployer
from app.tasks.binary_builder import FrameBinaryBuilder, FrameBinaryBuildResult, FrameBinaryPlan
from app.tasks.frame_deploy_helpers import (
    DEFAULT_QUICKJS_VERSION,
    ensure_ntp_installed,
    ensure_quickjs,
    ensure_sudo_available,
    icon,
    install_if_necessary,
    sync_vendor_dir,
    upload_binary,
)
from app.tasks.deploy_remote import RemoteDeployer
from app.tasks.utils import get_fresh_frame
from app.tasks.setup_json_reset import (
    SETUP_JSON_RESET_SCRIPT_NAME,
    SETUP_JSON_RESET_SCRIPT_PATH,
    SETUP_JSON_RESET_SERVICE_NAME,
    SETUP_JSON_RESET_SERVICE_PATH,
    render_setup_json_reset_script,
    render_setup_json_reset_service,
    setup_json_reset_file_path,
)
from app.utils.build_environment import selected_build_environment_provider
from app.utils import embedded_assets
from app.utils.frame_http import _fetch_frame_http_bytes
from app.utils.remote_exec import upload_file
from app.utils.ssh_authorized_keys import _install_authorized_keys
from app.utils.ssh_key_utils import normalize_ssh_keys, select_ssh_keys_for_frame
from app.utils.retired_apps import frame_runtime_version, scenes_for_embedded_runtime
from app.utils.versions import current_frameos_version, current_remote_version, version_tuple
from app.utils.upgrade_stops import linux_deploy_upgrade_stop

REMOTE_RUNTIME_APT_PACKAGES = ("hostapd",)
# The last FrameOS release whose runtime ran Caddy as its HTTPS proxy. Newer
# runtimes terminate TLS themselves (docs/native-https.md) and the `caddy`
# apt package is no longer installed. A Pi that ran Caddy can still have the
# package's own caddy.service enabled next to the runtime, so the first full
# deploy that takes such a frame past this version disables it; a frame
# whose deploy baseline already says it runs something newer is never probed
# again.
LAST_CADDY_FRAMEOS_VERSION = "2026.9.13"
REMOTE_BUILD_APT_PACKAGES = ("build-essential",)

HELPER_ENSURE_NTP = "ensure_ntp"
FRAMEOS_AVAILABLE_COMMANDS = ("start", "check", "setup", "help")
FRAME_SYNC_CURRENT_REVISION_KEY = "frame_sync_current_revision"
FRAME_SYNC_DEPLOYED_REVISION_KEY = "frame_sync_deployed_revision"
REMOTE_BUILD_FEATURE_CFLAGS = {
    "amd64": ("-mavx2", "-mavx", "-msse4.1", "-mssse3", "-mpclmul", "-mvpclmulqdq"),
    "x86_64": ("-mavx2", "-mavx", "-msse4.1", "-mssse3", "-mpclmul", "-mvpclmulqdq"),
}


def _new_frame_sync_deploy_revision(frame_dict: dict[str, Any]) -> str:
    revision_payload = {
        key: value
        for key, value in frame_dict.items()
        if key not in {FRAME_SYNC_CURRENT_REVISION_KEY, FRAME_SYNC_DEPLOYED_REVISION_KEY}
    }
    encoded = json.dumps(revision_payload, sort_keys=True, separators=(",", ":"), default=str).encode("utf-8")
    return f"deploy-sha256-{hashlib.sha256(encoded).hexdigest()[:32]}"


def _apply_frame_sync_deploy_revision(frame: Frame, frame_dict: dict[str, Any]) -> None:
    revision = _new_frame_sync_deploy_revision(frame_dict)
    frame_dict[FRAME_SYNC_CURRENT_REVISION_KEY] = revision
    frame_dict[FRAME_SYNC_DEPLOYED_REVISION_KEY] = revision
    setattr(frame, "_frame_sync_deploy_revision", revision)


def _embedded_status_failure_context(body: bytes) -> str | None:
    try:
        status = json.loads(body.decode("utf-8", errors="replace"))
    except Exception:
        return None
    if not isinstance(status, dict):
        return None

    parts: list[str] = []
    version = status.get("version")
    if isinstance(version, str) and version:
        parts.append(f"version={version}")

    storage = status.get("storage")
    if isinstance(storage, dict):
        state_bytes = storage.get("stateBytes")
        flash_bytes = storage.get("flashBytes")
        if isinstance(state_bytes, int):
            parts.append(f"stateBytes={state_bytes}")
        if isinstance(flash_bytes, int):
            parts.append(f"flashBytes={flash_bytes}")

    memory = status.get("memory")
    if isinstance(memory, dict):
        internal_free = memory.get("internalFree")
        # Free bytes alone read as "plenty of room" on a board that just failed
        # to allocate: a PSRAM-less C3 can report 120 KB free and still have no
        # single block big enough for a 96 KB framebuffer. Carry the largest
        # block whenever the firmware reports it.
        internal_largest = memory.get("internalLargestBlock")
        psram_free = memory.get("psramFree")
        if isinstance(internal_free, int):
            parts.append(f"internalFree={internal_free}")
        if isinstance(internal_largest, int):
            parts.append(f"internalLargestBlock={internal_largest}")
        if isinstance(psram_free, int):
            parts.append(f"psramFree={psram_free}")

    scenes = status.get("scenes")
    if isinstance(scenes, dict):
        for key in ("loaded", "available"):
            value = scenes.get(key)
            if isinstance(value, int):
                parts.append(f"scenes.{key}={value}")

    return ", ".join(parts) if parts else None


async def _embedded_status_failure_context_for_frame(frame: Frame, redis: Redis) -> str | None:
    try:
        status, body, _headers = await _fetch_frame_http_bytes(
            frame,
            redis,
            path="/status",
            method="GET",
        )
    except Exception as exc:
        return f"status unavailable: {exc}"
    if status >= 300:
        return f"status endpoint returned HTTP {status}"
    return _embedded_status_failure_context(body)


def deploy_lock_key(frame_id: int) -> str:
    return f"frame:deploy:lock:{frame_id}"


def active_deploy_job_key(frame_id: int) -> str:
    return f"frame:deploy:job:{frame_id}"


def _deploy_uses_remote(frame: Frame) -> bool:
    agent = getattr(frame, "agent", None)
    if not isinstance(agent, dict):
        agent = {}
    return bool(
        agent.get("agentEnabled")
        and agent.get("agentRunCommands")
        and agent.get("deployWithAgent") is not False
    )


def _remote_agent(frame: Frame) -> dict[str, Any]:
    agent = getattr(frame, "agent", None)
    return agent if isinstance(agent, dict) else {}


def _normalize_version(value: Any) -> str | None:
    if not isinstance(value, str):
        return None
    version = value.strip()
    if not version:
        return None
    return version.split("+", 1)[0]


def _remote_upgrade_plan(frame: Frame) -> RemoteUpgradePlan | None:
    current_version = _normalize_version(current_remote_version())
    if not current_version or current_version == "dev":
        return None

    agent = _remote_agent(frame)
    if not agent.get("agentEnabled") or not str(agent.get("agentSharedSecret") or "").strip():
        return None

    previous_version = _normalize_version(agent.get("agentVersion"))
    if previous_version == current_version:
        return None

    return RemoteUpgradePlan(
        previous_version=previous_version,
        current_version=current_version,
        transport="remote" if _deploy_uses_remote(frame) else "ssh",
    )


# A scene that plays video or reads its frames (docs/video.md), or the RTSP
# snapshot app: what needs ffmpeg on the frame. The same calls as the SPA's
# scene need `video` (frontend/src/utils/sceneNeeds.ts VIDEO_CALL).
_VIDEO_CALL = re.compile(r"\bframeos\s*\.\s*video(?:Frame|Info)?\s*\(")


def _scenes_use_ffmpeg(frame: Frame) -> bool:
    scenes = getattr(frame, "scenes", None)
    for scene in scenes if isinstance(scenes, list) else []:
        if not isinstance(scene, dict):
            continue
        apps = scene.get("apps")
        for app in apps.values() if isinstance(apps, dict) else []:
            sources = app.get("sources") if isinstance(app, dict) else None
            for name, text in sources.items() if isinstance(sources, dict) else []:
                if isinstance(text, str) and not str(name).endswith(".json") and _VIDEO_CALL.search(text):
                    return True
        nodes = scene.get("nodes")
        for node in nodes if isinstance(nodes, list) else []:
            if not isinstance(node, dict):
                continue
            data = node.get("data")
            if not isinstance(data, dict):
                continue
            if node.get("type") == "app" and str(data.get("keyword") or "").endswith("rstpSnapshot"):
                return True
            for key in ("code", "codeJS"):
                code = data.get(key)
                if isinstance(code, str) and _VIDEO_CALL.search(code):
                    return True
    return False


def _mountpoints_enabled(frame: Frame) -> bool:
    raw_mountpoints = getattr(frame, "mountpoints", None)
    mountpoints = raw_mountpoints if isinstance(raw_mountpoints, dict) else {}
    if not mountpoints.get("enabled"):
        return False

    for item in mountpoints.get("items") or []:
        if not isinstance(item, dict) or item.get("enabled") is False:
            continue
        if str(item.get("source") or "").strip() and str(item.get("target") or "").strip():
            return True
    return False


def frame_may_still_run_caddy(previous_frameos_version: str | None) -> bool:
    """Whether the frame's last known FrameOS version is one that shipped
    with Caddy. Unknown or unparseable versions count as "may": the probe is
    one `systemctl is-enabled`, a stray Caddy on :8443 is a frame that
    silently serves the wrong thing."""
    previous = version_tuple(previous_frameos_version)
    if previous is None:
        return True
    last_caddy = version_tuple(LAST_CADDY_FRAMEOS_VERSION)
    assert last_caddy is not None
    return previous <= last_caddy


def _is_buildroot_frame(frame: Frame) -> bool:
    return (getattr(frame, "mode", None) or "rpios") == "buildroot"


def _get_frame_settings(db: Session | None, frame: Frame) -> dict:
    return get_settings_dict(db, project_id=getattr(frame, "project_id", None))


def _mode_for_detected_distro(distro: str) -> str | None:
    if distro == "buildroot":
        return "buildroot"
    if distro in {"raspios", "debian", "ubuntu"}:
        return "rpios"
    return None


@dataclass(slots=True)
class PackagePlan:
    name: str
    reason: str
    installed: bool
    run_after_install: str | None = None

    def to_dict(self) -> dict[str, Any]:
        return {
            "name": self.name,
            "reason": self.reason,
            "installed": self.installed,
            "needs_install": not self.installed,
        }


@dataclass(slots=True)
class PackageAlternativePlan:
    names: list[str]
    reason: str
    installed_package: str | None = None

    def to_dict(self) -> dict[str, Any]:
        return {
            "names": self.names,
            "reason": self.reason,
            "installed_package": self.installed_package,
            "satisfied": self.installed_package is not None,
        }


@dataclass(slots=True)
class HelperActionPlan:
    helper: str
    reason: str


@dataclass(slots=True)
class VendorSyncPlan:
    key: str
    vendor_folder: str
    label: str
    preserve_remote_paths: tuple[str, ...] = field(default_factory=tuple)


@dataclass(slots=True)
class FastDeployPlan:
    reload_supported: bool
    tls_settings_changed: bool
    action: str

    def to_dict(self) -> dict[str, Any]:
        return {
            "reload_supported": self.reload_supported,
            "tls_settings_changed": self.tls_settings_changed,
            "action": self.action,
        }


@dataclass(slots=True)
class RemoteUpgradePlan:
    previous_version: str | None
    current_version: str
    transport: str

    def to_dict(self) -> dict[str, Any]:
        return {
            "previous_version": self.previous_version,
            "current_version": self.current_version,
            "transport": self.transport,
        }


@dataclass(slots=True)
class FullDeployPlan:
    target: dict[str, Any]
    low_memory: bool
    drivers: list[str]
    binary_plan: FrameBinaryPlan
    package_plans: list[PackagePlan] = field(default_factory=list)
    package_alternatives: list[PackageAlternativePlan] = field(default_factory=list)
    dependency_helper_plans: list[HelperActionPlan] = field(default_factory=list)
    remote_build_fallback_package_plans: list[PackagePlan] = field(default_factory=list)
    vendor_sync_plans: list[VendorSyncPlan] = field(default_factory=list)
    quickjs_required_if_remote_build: bool = False
    quickjs_dirname: str | None = None
    quickjs_installed: bool = False
    ssh_keys_need_install: bool = False
    selected_public_keys: list[str] = field(default_factory=list)
    known_public_keys: list[str] = field(default_factory=list)
    remote_upgrade: RemoteUpgradePlan | None = None
    post_deploy: dict[str, Any] = field(default_factory=dict)
    # A required upgrade stop between the release the frame runs and this
    # backend's (docs/upgrade-stops.md): {version, reason, message}. The full
    # deploy refuses while it is set.
    upgrade_stop: dict[str, str] | None = None

    def to_dict(self) -> dict[str, Any]:
        return {
            "target": self.target,
            "low_memory": self.low_memory,
            "drivers": self.drivers,
            "binary": self.binary_plan.to_dict(),
            "packages": [pkg.to_dict() for pkg in self.package_plans],
            "package_alternatives": [pkg.to_dict() for pkg in self.package_alternatives],
            "quickjs": {
                "required_if_remote_build": self.quickjs_required_if_remote_build,
                "dirname": self.quickjs_dirname,
                "installed": self.quickjs_installed,
            },
            "ssh_keys_need_install": self.ssh_keys_need_install,
            "remote_upgrade": self.remote_upgrade.to_dict() if self.remote_upgrade else None,
            "post_deploy": self.post_deploy,
            "upgrade_stop": self.upgrade_stop,
        }


@dataclass(slots=True)
class EmbeddedFullDeployPlan:
    """An ESP32 full deploy: the board installs the latest FrameOS release
    over the air (the release image for its own flash layout, verified
    against the release signing key on the device), then the scenes are
    re-uploaded. The backend builds nothing and holds no image."""

    platform: str
    idf_target: str
    flash_size: str
    psram_mb: int
    ota_supported: bool
    release_platform: str | None
    release_version: str | None
    action: str = "release_ota_upload_scenes"

    def to_dict(self) -> dict[str, Any]:
        return {
            "target": {
                "arch": self.platform,
                "distro": "esp-idf",
                "version": self.idf_target,
                "total_memory_mb": self.psram_mb,
            },
            "low_memory": False,
            "drivers": [],
            "binary": {
                "will_attempt_cross_compile": False,
                "will_attempt_precompiled": False,
                "cross_compile_supported": False,
                "build_host_configured": False,
            },
            "packages": [],
            "package_alternatives": [],
            "quickjs": {
                "required_if_remote_build": False,
                "dirname": None,
                "installed": False,
            },
            "ssh_keys_need_install": False,
            "remote_upgrade": None,
            "post_deploy": {},
            "embedded": {
                "platform": self.platform,
                "idfTarget": self.idf_target,
                "flashSize": self.flash_size,
                "otaSupported": self.ota_supported,
                "releasePlatform": self.release_platform,
                "releaseVersion": self.release_version,
                "action": self.action,
            },
        }


@dataclass(slots=True)
class FrameDeployPlan:
    mode: str
    frame_id: int
    frame_name: str
    build_id: str
    frame_dict: dict[str, Any]
    previous_frameos_version: str | None
    full_deploy: FullDeployPlan | EmbeddedFullDeployPlan | None = None
    fast_deploy: FastDeployPlan | None = None
    notes: list[str] = field(default_factory=list)

    def to_dict(self) -> dict[str, Any]:
        return {
            "mode": self.mode,
            "frame_id": self.frame_id,
            "frame_name": self.frame_name,
            "build_id": self.build_id,
            "previous_frameos_version": self.previous_frameos_version,
            "notes": self.notes,
            "fast_deploy": self.fast_deploy.to_dict() if self.fast_deploy else None,
            "full_deploy": self.full_deploy.to_dict() if self.full_deploy else None,
        }


def tls_settings_changed(frame: Frame) -> bool:
    if not frame.last_successful_deploy:
        return False

    # The stored snapshot carries no TLS key; the current one is filled back
    # in when it still matches, so only a real change reads as a change.
    previous_deploy = deployed_frame_snapshot(frame) or {}
    previous_proxy = normalize_https_proxy(previous_deploy.get("https_proxy"))
    current_proxy = normalize_https_proxy(frame.https_proxy)
    return previous_proxy != current_proxy


class FrameDeployWorkflow:
    def __init__(
        self,
        *,
        db: Session,
        redis: Redis,
        frame: Frame,
        deployer: FrameDeployer,
        temp_dir: str,
        binary_builder: FrameBinaryBuilder | None = None,
        persist_detected_mode: bool = True,
    ) -> None:
        self.db = db
        self.redis = redis
        self.frame = frame
        self.deployer = deployer
        self.temp_dir = temp_dir
        # A plan computed for display (GET /deploy_plan) must not write to the
        # frame row: the detected distro still shapes the plan, but the mode
        # change is reported in `pending_mode_change` and applied by the
        # deploy itself. The deploy jobs keep the default and persist it.
        self.persist_detected_mode = persist_detected_mode
        self.pending_mode_change: str | None = None
        # An embedded deploy the frame did not pull before the wait ran out:
        # it is on the frame's command queue, and the task line says so.
        self.queued_for_frame = False
        self.binary_builder = binary_builder or FrameBinaryBuilder(
            db=db,
            redis=redis,
            frame=frame,
            deployer=deployer,
            temp_dir=temp_dir,
        )

    def _previous_frameos_commands(self) -> list[str]:
        previous_deploy = self.frame.last_successful_deploy
        if not isinstance(previous_deploy, dict):
            return []
        commands = previous_deploy.get("frameos_commands")
        if not isinstance(commands, list):
            return []
        return [command for command in commands if isinstance(command, str)]

    def _current_frameos_supports_command(self, command: str) -> bool:
        return command in self._previous_frameos_commands()

    async def _sync_frame_mode_with_detected_distro(self, distro: str) -> None:
        detected_mode = _mode_for_detected_distro(distro)
        if not detected_mode or (getattr(self.frame, "mode", None) or "rpios") == detected_mode:
            return

        previous_mode = getattr(self.frame, "mode", None) or "rpios"
        self.frame.mode = detected_mode
        if (
            previous_mode == "buildroot"
            and detected_mode == "rpios"
            and getattr(self.frame, "ssh_user", None) == "root"
        ):
            self.frame.ssh_user = "pi"
        message = f"{icon} Detected {distro}; updating frame deployment mode from {previous_mode} to {detected_mode}"
        if not self.persist_detected_mode:
            self.pending_mode_change = (
                f"Detected {distro}: the frame is configured as {previous_mode}; "
                f"the next deploy switches it to {detected_mode}"
            )
            return
        if self.db is not None and self.redis is not None:
            await log(self.db, self.redis, int(self.frame.id), "stdinfo", message)
        else:
            await self.deployer.log("stdinfo", message)
        if isinstance(self.frame, Frame) and self.db is not None and self.redis is not None:
            await update_frame(self.db, self.redis, self.frame)

    async def plan(self, mode: str) -> FrameDeployPlan:
        frame_dict = self.frame.to_dict()
        # A fast deploy leaves the installed binary alone, so the build kind
        # of the last full deploy still describes it.
        previous_deploy = getattr(self.frame, "last_successful_deploy", None)
        if isinstance(previous_deploy, dict) and previous_deploy.get("build_kind"):
            frame_dict["build_kind"] = previous_deploy["build_kind"]
        frame_dict.pop("last_successful_deploy", None)
        frame_dict.pop("last_successful_deploy_at", None)
        previous_frameos_version = (self.frame.last_successful_deploy or {}).get("frameos_version")

        if (getattr(self.frame, "mode", None) or "rpios") != "embedded" and not frame_has_shell_access(self.frame):
            # No SSH, no Remote: probing the distro over SSH is the very step
            # that fails. The admin API is the whole deploy story here.
            if mode == "full":
                raise ValueError("This frame has no shell access; only a fast deploy over its admin API is possible")
            plan = self._plan_http_admin(
                mode=mode, frame_dict=frame_dict, previous_frameos_version=previous_frameos_version
            )
        elif mode == "combined":
            plan = await self._plan_combined(frame_dict=frame_dict, previous_frameos_version=previous_frameos_version)
        elif mode == "fast":
            # The kind guard makes this a no-op for an ESP32's record.
            await self._progress("connecting", kind="linux_fast")
            plan = await self._plan_fast(frame_dict=frame_dict, previous_frameos_version=previous_frameos_version)
        elif mode == "full":
            await self._progress("connecting", kind="linux_full")
            plan = await self._plan_full(frame_dict=frame_dict, previous_frameos_version=previous_frameos_version)
        else:
            raise ValueError(f"Unsupported deploy mode: {mode}")
        _apply_frame_sync_deploy_revision(self.frame, plan.frame_dict)
        return plan

    # Matches the arq job_timeout, so a crashed worker can never wedge a
    # frame's deploys for longer than the job itself could have run.
    DEPLOY_LOCK_TTL_SECONDS = 21600

    async def execute(self, plan: FrameDeployPlan) -> None:
        # The frame.status == "deploying" check is a read-modify-write on a DB
        # column: two jobs enqueued close together can both pass it and race
        # on the same remote /srv/frameos. Take a real lock per frame.
        lock_key = deploy_lock_key(int(self.frame.id))
        lock_token = uuid4().hex
        acquired = await self.redis.set(lock_key, lock_token, nx=True, ex=self.DEPLOY_LOCK_TTL_SECONDS)
        if not acquired:
            await log(self.db, self.redis, int(self.frame.id), "stderr",
                      f"{icon} Another deploy is already running for this frame; aborting this one. "
                      "If it is stuck, use \"Cancel deploy\" in the frame menu to clear it.")
            raise RuntimeError(f"Deploy already in progress for frame {self.frame.id}")
        try:
            if plan.mode == "fast":
                if (getattr(self.frame, "mode", None) or "rpios") == "embedded":
                    await self._execute_embedded_fast(plan)
                    return
                await self._execute_fast(plan)
                return
            if plan.mode == "full":
                if (getattr(self.frame, "mode", None) or "rpios") == "embedded":
                    await self._execute_embedded_full(plan)
                    return
                await self._execute_full(plan)
                return
            raise ValueError(f"Unsupported deploy mode: {plan.mode}")
        finally:
            # Release only our own lock: the TTL may have expired and another
            # deploy may legitimately hold it now.
            current = await self.redis.get(lock_key)
            if current is not None and current.decode(errors="replace") == lock_token:
                await self.redis.delete(lock_key)

    async def _plan_combined(
        self,
        *,
        frame_dict: dict[str, Any],
        previous_frameos_version: str | None,
    ) -> FrameDeployPlan:
        if (getattr(self.frame, "mode", None) or "rpios") == "embedded":
            fast_plan = await self._plan_fast(
                frame_dict=dict(frame_dict),
                previous_frameos_version=previous_frameos_version,
            )
            full_deploy: EmbeddedFullDeployPlan | None = None
            full_notes: list[str] = []
            try:
                full_plan = await self._plan_full(
                    frame_dict=dict(frame_dict),
                    previous_frameos_version=previous_frameos_version,
                )
                if isinstance(full_plan.full_deploy, EmbeddedFullDeployPlan):
                    full_deploy = full_plan.full_deploy
                    full_notes = [note for note in full_plan.notes if note not in fast_plan.notes]
            except ValueError as exc:
                # Pico family (no backend build), virtual frames, and no-OTA
                # flash profiles have no full-deploy story; the fast plan alone
                # stays valid.
                full_notes = [f"Full deploy unavailable: {exc}"]
            return FrameDeployPlan(
                mode="combined",
                frame_id=int(self.frame.id),
                frame_name=self.frame.name,
                build_id=self.deployer.build_id,
                frame_dict=fast_plan.frame_dict,
                previous_frameos_version=previous_frameos_version if isinstance(previous_frameos_version, str) else None,
                fast_deploy=fast_plan.fast_deploy,
                full_deploy=full_deploy,
                notes=[
                    "Embedded fast deploy uploads the interpreted scene payload over HTTP, then asks the frame to reload.",
                    (
                        "Embedded full deploy rebuilds the firmware image and updates the frame over the air (OTA)."
                        if full_deploy
                        else "Embedded firmware flashing is handled by the browser flasher instead of the Linux deploy workflow."
                    ),
                    *fast_plan.notes,
                    *full_notes,
                ],
            )

        fast_plan = await self._plan_fast(frame_dict=dict(frame_dict), previous_frameos_version=previous_frameos_version)
        full_plan = await self._plan_full(frame_dict=dict(frame_dict), previous_frameos_version=previous_frameos_version)

        notes = [
            "Fast deploy keeps the frame configuration and interpreted scenes up to date without rebuilding FrameOS.",
            "Full deploy additionally rebuilds or uploads the FrameOS binary, installs any missing dependencies, and applies system-level changes.",
            *fast_plan.notes,
            *[note for note in full_plan.notes if note not in fast_plan.notes],
        ]

        return FrameDeployPlan(
            mode="combined",
            frame_id=int(self.frame.id),
            frame_name=self.frame.name,
            build_id=self.deployer.build_id,
            frame_dict=full_plan.frame_dict,
            previous_frameos_version=previous_frameos_version if isinstance(previous_frameos_version, str) else None,
            fast_deploy=fast_plan.fast_deploy,
            full_deploy=full_plan.full_deploy,
            notes=notes,
        )

    def _plan_http_admin(
        self, *, mode: str, frame_dict: dict[str, Any], previous_frameos_version: str | None
    ) -> FrameDeployPlan:
        """The plan for a frame the backend only reaches over its admin API:
        one fast section (scenes + settings pushed, runtime reloaded), no
        full section, nothing probed."""
        frame_dict["mode"] = getattr(self.frame, "mode", frame_dict.get("mode"))
        if isinstance(previous_frameos_version, str):
            frame_dict["frameos_version"] = previous_frameos_version
        else:
            frame_dict["frameos_version"] = current_frameos_version()
        return FrameDeployPlan(
            mode=mode,
            frame_id=int(self.frame.id),
            frame_name=self.frame.name,
            build_id=self.deployer.build_id,
            frame_dict=frame_dict,
            previous_frameos_version=previous_frameos_version if isinstance(previous_frameos_version, str) else None,
            fast_deploy=FastDeployPlan(reload_supported=True, tls_settings_changed=False, action="http_admin_api"),
            full_deploy=None,
            notes=[
                "No shell on this frame (no SSH key, password or FrameOS Remote): fast deploy pushes scenes and "
                "settings over the frame's admin API and reloads the runtime. FrameOS itself updates through the "
                "frame's own signed release upgrade.",
            ],
        )

    async def _plan_fast(self, *, frame_dict: dict[str, Any], previous_frameos_version: str | None) -> FrameDeployPlan:
        if (getattr(self.frame, "mode", None) or "rpios") == "embedded":
            frame_dict["mode"] = "embedded"
            if isinstance(previous_frameos_version, str):
                frame_dict["frameos_version"] = previous_frameos_version
            else:
                frame_dict["frameos_version"] = current_frameos_version()
            previous_commands = self._previous_frameos_commands()
            if previous_commands:
                frame_dict["frameos_commands"] = previous_commands
            return FrameDeployPlan(
                mode="fast",
                frame_id=int(self.frame.id),
                frame_name=self.frame.name,
                build_id=self.deployer.build_id,
                frame_dict=frame_dict,
                previous_frameos_version=previous_frameos_version if isinstance(previous_frameos_version, str) else None,
                fast_deploy=FastDeployPlan(
                    reload_supported=True,
                    tls_settings_changed=False,
                    action="http_upload_scenes_reload",
                ),
                notes=[
                    "Embedded target: fast deploy uploads scenes over HTTP and reloads the on-device runtime.",
                ],
            )

        distro = await self.deployer.get_distro()
        await self._sync_frame_mode_with_detected_distro(distro)
        frame_dict["mode"] = getattr(self.frame, "mode", frame_dict.get("mode"))
        frame_dict["ssh_user"] = getattr(self.frame, "ssh_user", frame_dict.get("ssh_user"))
        if distro not in {"raspios", "debian", "ubuntu", "buildroot"}:
            raise Exception(f"Unsupported target distro '{distro}'")

        tls_changed = tls_settings_changed(self.frame)
        fast_plan = FastDeployPlan(
            reload_supported=not tls_changed,
            tls_settings_changed=tls_changed,
            action="restart_service" if tls_changed else "reload_then_restart_on_failure",
        )

        if isinstance(previous_frameos_version, str):
            frame_dict["frameos_version"] = previous_frameos_version
        else:
            frame_dict["frameos_version"] = current_frameos_version()
        previous_commands = self._previous_frameos_commands()
        if previous_commands:
            frame_dict["frameos_commands"] = previous_commands

        notes = [
            f"Detected distro: {distro}",
            "Fast deploy updates frame metadata and scene payloads, runs FrameOS setup when supported, then reloads FrameOS.",
        ]
        if tls_changed:
            notes.append("TLS settings changed; plan will restart FrameOS instead of using the reload endpoint.")
        return FrameDeployPlan(
            mode="fast",
            frame_id=int(self.frame.id),
            frame_name=self.frame.name,
            build_id=self.deployer.build_id,
            frame_dict=frame_dict,
            previous_frameos_version=previous_frameos_version if isinstance(previous_frameos_version, str) else None,
            fast_deploy=fast_plan,
            notes=notes,
        )

    async def _plan_full(self, *, frame_dict: dict[str, Any], previous_frameos_version: str | None) -> FrameDeployPlan:
        if (getattr(self.frame, "mode", None) or "rpios") == "embedded":
            return await self._plan_embedded_full(
                frame_dict=frame_dict,
                previous_frameos_version=previous_frameos_version,
            )

        arch = await self.deployer.get_cpu_architecture()
        distro = await self.deployer.get_distro()
        distro_version = await self.deployer.get_distro_version()
        total_memory = await self.deployer.get_total_memory_mb()
        low_memory = total_memory < 512

        await self._sync_frame_mode_with_detected_distro(distro)
        frame_dict["mode"] = getattr(self.frame, "mode", frame_dict.get("mode"))
        frame_dict["ssh_user"] = getattr(self.frame, "ssh_user", frame_dict.get("ssh_user"))
        is_buildroot = _is_buildroot_frame(self.frame)
        if distro not in {"raspios", "debian", "ubuntu"} and not (is_buildroot and distro == "buildroot"):
            raise Exception(f"Unsupported target distro '{distro}'")
        frame_dict["frameos_version"] = current_frameos_version()
        frame_dict["frameos_commands"] = list(FRAMEOS_AVAILABLE_COMMANDS)

        drivers = drivers_for_frame(self.frame)
        driver_names = sorted(drivers.keys())

        settings = _get_frame_settings(self.db, self.frame)
        build_environment_provider = selected_build_environment_provider(settings)
        compile_settings = (self.frame.buildroot if is_buildroot else self.frame.rpios) or {}
        compilation_mode = normalize_compilation_mode(compile_settings.get("compilationMode"))
        buildroot_precompiled_requested = is_buildroot and compilation_mode == COMPILATION_MODE_PRECOMPILED
        cross_compilation_setting = "always" if is_buildroot and not buildroot_precompiled_requested else "global"

        if build_environment_provider == "none" and cross_compilation_setting == "always":
            raise RuntimeError(
                "Server-side compilation is disabled in global settings. Buildroot source deploys require Docker, "
                "a build host, or Modal sandboxes because Buildroot targets cannot compile on device."
            )

        allow_cross_compile = build_environment_provider != "none"
        force_cross_compile = (
            is_buildroot and not buildroot_precompiled_requested
        )
        allow_on_device_fallback = False if is_buildroot else build_environment_provider == "none"
        binary_plan = await self.binary_builder.plan_build(
            allow_cross_compile=allow_cross_compile,
            force_cross_compile=force_cross_compile,
            allow_on_device_fallback=allow_on_device_fallback,
            compilation_mode=compilation_mode,
        )
        # Lands in `last_successful_deploy`, so "which frames still get a
        # source build" is one query (docs/legacy-source-builds.md).
        frame_dict["build_kind"] = binary_plan.build_kind
        if is_buildroot and not binary_plan.will_attempt_precompiled:
            binary_plan.force_cross_compile = True
            if not binary_plan.cross_compile_supported:
                raise RuntimeError(
                    "Buildroot source deploys require cross-compilation, but this target architecture is not supported."
                )
            if build_environment_provider == "none":
                raise RuntimeError(
                    "Server-side compilation is disabled in global settings. Buildroot deploys can use a "
                    "precompiled FrameOS release only when no compiled scenes are configured and a matching "
                    "release binary exists. Choose Docker, build host, or Modal sandboxes as the build environment, "
                    "or remove compiled scenes and use precompiled binaries."
                )

        selected_keys = select_ssh_keys_for_frame(self.frame, settings)
        selected_public_keys = [key.get("public") for key in selected_keys if key.get("public")]
        known_public_keys = [key.get("public") for key in normalize_ssh_keys(settings) if key.get("public")]
        previous_ssh_keys = self.frame.last_successful_deploy.get("ssh_keys") if isinstance(self.frame.last_successful_deploy, dict) else None
        ssh_keys_need_install = list(getattr(self.frame, "ssh_keys", None) or []) != list(previous_ssh_keys or [])

        package_plans: list[PackagePlan] = []
        package_alternatives = (
            []
            if is_buildroot
            else [
                await self._plan_package_alternatives(["ntp", "ntpsec"], "time synchronization"),
            ]
        )
        dependency_helper_plans = [
            HelperActionPlan(helper=HELPER_ENSURE_NTP, reason=alternative.reason)
            for alternative in package_alternatives
            if alternative.names == ["ntp", "ntpsec"] and not alternative.installed_package
        ]
        remote_build_fallback_package_plans: list[PackagePlan] = []

        if not is_buildroot:
            for pkg_name in REMOTE_RUNTIME_APT_PACKAGES:
                package_plans.append(await self._plan_package(pkg_name, "base remote deploy dependency"))

        if not is_buildroot and not binary_plan.will_attempt_precompiled:
            for pkg_name in REMOTE_BUILD_APT_PACKAGES:
                package_plans.append(await self._plan_package(pkg_name, "base remote build dependency"))
            if not binary_plan.will_attempt_cross_compile:
                package_plans.append(await self._plan_package("libssl-dev", "OpenSSL headers for on-device FrameOS build"))
            else:
                remote_build_fallback_package_plans.append(
                    await self._plan_package("libssl-dev", "OpenSSL headers if cross-compilation falls back to an on-device build")
                )
        if not is_buildroot and _mountpoints_enabled(self.frame):
            package_plans.append(await self._plan_package("cifs-utils", "Samba/CIFS mountpoint support"))

        # Buildroot images have ffmpeg; Raspberry Pi OS gets it when a scene needs it.
        if not is_buildroot and _scenes_use_ffmpeg(self.frame):
            package_plans.append(await self._plan_package("ffmpeg", "video playback (docs/video.md)"))

        if not is_buildroot and drivers.get("evdev"):
            package_plans.append(await self._plan_package("libevdev-dev", "evdev driver support"))

        if not is_buildroot and drivers.get("inkyPython"):
            package_plans.extend(
                [
                    await self._plan_package("python3-pip", "inkyPython vendor setup"),
                    await self._plan_package("python3-venv", "inkyPython vendor setup"),
                ]
            )

        vendor_sync_plans: list[VendorSyncPlan] = []
        if inky_python := drivers.get("inkyPython"):
            vendor_sync_plans.append(
                VendorSyncPlan(
                    key="inkyPython",
                    vendor_folder=inky_python.vendor_folder or "",
                    label="inkyPython vendor files",
                    preserve_remote_paths=("env", "requirements.txt.sha256sum"),
                )
            )

        quickjs_required_if_remote_build = not is_buildroot and not force_cross_compile and not binary_plan.will_attempt_precompiled
        quickjs_dirname = None
        quickjs_installed = False
        if quickjs_required_if_remote_build:
            quickjs_version = (
                binary_plan.prebuilt_entry.version_for("quickjs", DEFAULT_QUICKJS_VERSION)
                if binary_plan.prebuilt_entry
                else DEFAULT_QUICKJS_VERSION
            )
            quickjs_dirname = f"quickjs-{quickjs_version}"
            quickjs_installed = await self._path_exists(f"/srv/frameos/vendor/quickjs/{quickjs_dirname}")
            if not quickjs_installed and not binary_plan.will_attempt_cross_compile:
                for pkg_name in (
                    "libunistring-dev",
                    "libtool",
                    "cmake",
                    "pkg-config",
                    "libatomic-ops-dev",
                    "libicu-dev",
                    "zlib1g-dev",
                ):
                    package_plans.append(await self._plan_package(pkg_name, "QuickJS build dependency"))

        notes = [
            f"Detected distro: {distro} ({distro_version}), architecture: {arch}, total memory: {total_memory} MiB",
            f"Cross compilation setting: {cross_compilation_setting}",
            f"Compilation mode: {compilation_mode}",
        ]
        if compilation_mode == COMPILATION_MODE_PRECOMPILED:
            if binary_plan.will_attempt_precompiled:
                notes.append("Precompiled FrameOS release will be used because all scenes are interpreted.")
            else:
                notes.append(
                    "Precompiled FrameOS release will be skipped"
                    + (
                        f": {binary_plan.precompiled_skip_reason}."
                        if binary_plan.precompiled_skip_reason
                        else "."
                    )
                    + " Falling back to a single executable built from source."
                )
        if low_memory and not binary_plan.will_attempt_precompiled:
            notes.append("Device is low memory; on-device build path will stop FrameOS before compilation.")
        if not selected_public_keys:
            notes.append("No SSH public keys selected for deployment.")
        elif ssh_keys_need_install:
            notes.append("SSH public keys changed since the last deploy and will be installed on the frame.")

        remote_upgrade = _remote_upgrade_plan(self.frame)
        if remote_upgrade:
            notes.append(
                "FrameOS Remote "
                f"{remote_upgrade.previous_version or 'unreported'} -> {remote_upgrade.current_version} "
                "will be deployed before the FrameOS full deploy."
            )

        post_deploy = await self._plan_post_deploy_cleanup(
            drivers=drivers, low_memory=low_memory, previous_frameos_version=previous_frameos_version
        )

        # A full deploy installs this backend's release; a required stop
        # between it and the frame's (docs/upgrade-stops.md) holds it back.
        # The baseline's version is what the device last reported
        # (remember_device_reported_frameos_version keeps it current).
        upgrade_stop = linux_deploy_upgrade_stop(previous_frameos_version, current_frameos_version())
        if upgrade_stop:
            notes.append(upgrade_stop["message"])

        return FrameDeployPlan(
            mode="full",
            frame_id=int(self.frame.id),
            frame_name=self.frame.name,
            build_id=self.deployer.build_id,
            frame_dict=frame_dict,
            previous_frameos_version=previous_frameos_version if isinstance(previous_frameos_version, str) else None,
            full_deploy=FullDeployPlan(
                target={
                    "arch": arch,
                    "distro": distro,
                    "version": distro_version,
                    "total_memory_mb": total_memory,
                },
                low_memory=low_memory,
                drivers=driver_names,
                binary_plan=binary_plan,
                package_plans=package_plans,
                package_alternatives=package_alternatives,
                dependency_helper_plans=dependency_helper_plans,
                remote_build_fallback_package_plans=remote_build_fallback_package_plans,
                vendor_sync_plans=vendor_sync_plans,
                quickjs_required_if_remote_build=quickjs_required_if_remote_build,
                quickjs_dirname=quickjs_dirname,
                quickjs_installed=quickjs_installed,
                ssh_keys_need_install=ssh_keys_need_install,
                selected_public_keys=selected_public_keys,
                known_public_keys=known_public_keys,
                remote_upgrade=remote_upgrade,
                post_deploy=post_deploy,
                upgrade_stop=upgrade_stop,
            ),
            notes=notes,
        )

    async def _plan_embedded_full(
        self,
        *,
        frame_dict: dict[str, Any],
        previous_frameos_version: str | None,
    ) -> FrameDeployPlan:
        from app.api.firmware_release import latest_release_summary
        from app.tasks.embedded_firmware import (
            embedded_flash_size_for_frame,
            embedded_module_psram_bytes,
            embedded_ota_supported_for_frame,
            embedded_platform_for_frame,
            embedded_platform_spec_for_frame,
            embedded_release_firmware_for_frame,
        )

        frame = self.frame
        spec = embedded_platform_spec_for_frame(frame)
        family = spec["family"]
        if family == "virtual":
            raise ValueError(
                "Virtual frames have no firmware to deploy — deploying renders the frame on the backend."
            )
        if family == "pico":
            raise ValueError(
                "Full deploy is not available for Pico-family frames: they run the generic "
                "prebuilt UF2 firmware, flashed over BOOTSEL."
            )
        if not embedded_ota_supported_for_frame(frame):
            raise ValueError(
                "Full deploy delivers new firmware over the air, but this flash profile has a "
                "single app slot without OTA support. Flash the firmware over USB instead."
            )

        frame_dict["mode"] = "embedded"
        frame_dict["frameos_version"] = current_frameos_version()

        # The release the device will be offered: named here for the plan,
        # decided on the device (it asks the manifest for its own flash
        # layout). GitHub being unreachable does not block the plan — the
        # device may still have the manifest cached, or answer up-to-date.
        release = await latest_release_summary()
        release_version = release["version"] if release else None
        release_platform = embedded_release_firmware_for_frame(
            frame, release["platforms"] if release else None
        )

        platform = embedded_platform_for_frame(frame)
        full_deploy = EmbeddedFullDeployPlan(
            platform=platform,
            idf_target=str(spec.get("idfTarget") or ""),
            flash_size=embedded_flash_size_for_frame(frame),
            psram_mb=embedded_module_psram_bytes(frame) // (1024 * 1024),
            ota_supported=True,
            release_platform=release_platform["asset"] if release_platform else None,
            release_version=release_version,
        )

        notes = [
            f"Embedded target: {platform} ({full_deploy.flash_size} flash).",
            "Full deploy asks the frame to install the latest FrameOS release over the air (OTA) — "
            "the signed release image for its flash layout, verified on the device — then re-uploads "
            "the interpreted scenes.",
        ]
        if release_version:
            notes.append(f"Latest published release: {release_version}; the frame skips the download if it already runs it.")
        else:
            notes.append("The release listing could not be fetched right now; the frame checks the release itself.")

        return FrameDeployPlan(
            mode="full",
            frame_id=int(self.frame.id),
            frame_name=self.frame.name,
            build_id=self.deployer.build_id,
            frame_dict=frame_dict,
            previous_frameos_version=previous_frameos_version if isinstance(previous_frameos_version, str) else None,
            full_deploy=full_deploy,
            notes=notes,
        )

    # Bounded waits for the embedded full deploy: the device downloads the
    # release image on its own and reports back with a boot. Class attributes
    # so tests (and desperate operators) can shorten them.
    EMBEDDED_OTA_BOOT_TIMEOUT_SECONDS = 10 * 60
    EMBEDDED_POLL_INTERVAL_SECONDS = 5.0

    async def _progress(self, stage: str, detail: str | None = None, *, kind: str | None = None) -> None:
        """The deploy's bar (docs/deploy-progress-contract.json): this
        workflow reached `stage`. Forward only; the device's own lines may
        already have carried the record further."""
        from app.tasks.utils import advance_deploy_progress

        await advance_deploy_progress(self.db, self.redis, self.frame, stage, detail=detail, kind=kind)

    def _refresh_frame(self) -> Frame:
        if self.db is None:
            return self.frame
        fresh = get_fresh_frame(self.db, int(self.frame.id))
        if fresh is not None:
            self.frame = fresh
        return self.frame

    @staticmethod
    def _embedded_last_boot_at(frame: Frame) -> datetime | None:
        embedded = getattr(frame, "embedded", None)
        last_boot = embedded.get("lastBoot") if isinstance(embedded, dict) else None
        raw = last_boot.get("at") if isinstance(last_boot, dict) else None
        if not isinstance(raw, str) or not raw:
            return None
        try:
            parsed = datetime.fromisoformat(raw.replace("Z", "+00:00"))
        except ValueError:
            return None
        return parsed if parsed.tzinfo else parsed.replace(tzinfo=timezone.utc)

    @classmethod
    def _embedded_device_active_after(cls, frame: Frame, since: datetime) -> bool:
        boot_at = cls._embedded_last_boot_at(frame)
        if boot_at is not None and boot_at > since:
            return True
        last_log_at = getattr(frame, "last_log_at", None)
        if isinstance(last_log_at, datetime):
            aware = last_log_at if last_log_at.tzinfo else last_log_at.replace(tzinfo=timezone.utc)
            if aware > since:
                return True
        return False

    async def _await_embedded_boot(self, since: datetime) -> bool:
        deadline = time.monotonic() + self.EMBEDDED_OTA_BOOT_TIMEOUT_SECONDS
        while True:
            frame = self._refresh_frame()
            if self._embedded_device_active_after(frame, since):
                return True
            if time.monotonic() >= deadline:
                return False
            await asyncio.sleep(self.EMBEDDED_POLL_INTERVAL_SECONDS)

    async def _nudge_thin_client_render(self, frame: Frame) -> None:
        """A thin client keeps no scenes: the backend renders the saved ones
        on its next pull, so there is nothing to upload. Ask it to pull now.
        A board that does not answer (asleep on battery, between networks)
        shows them on its next wake, which is not a failed deploy."""
        try:
            status, body, _headers = await _fetch_frame_http_bytes(
                frame, self.redis, path="/reload", method="POST", attempts=1
            )
        except Exception as exc:  # noqa: BLE001 - unreachable is the expected failure
            reason = str(exc) or type(exc).__name__
        else:
            if status < 300:
                await log(self.db, self.redis, int(frame.id), "stdinfo", f"{icon} The frame is rendering the saved scenes")
                return
            reason = f"status {status}: {body.decode('utf-8', errors='replace').strip()}"
        await log(
            self.db,
            self.redis,
            int(frame.id),
            "stdinfo",
            f"{icon} The frame did not answer ({reason}); it shows the saved scenes on its next render",
        )

    async def _upload_embedded_scenes_and_reload(self, frame: Frame) -> None:
        # As this firmware reads them: one that predates a retired Nim app's
        # replacement gets the Nim keyword (utils/retired_apps.py).
        scenes = scenes_for_embedded_runtime(
            frame.scenes if isinstance(frame.scenes, list) else [], frame_runtime_version(frame)
        )
        payload = json.dumps(scenes, separators=(",", ":")).encode("utf-8")
        await log(
            self.db,
            self.redis,
            int(frame.id),
            "stdinfo",
            f"{icon} Uploading {len(scenes)} scene(s) to embedded frame over HTTP",
        )
        # Scene payloads reach a few hundred KB; on a weak link the default
        # 20s frame timeout is not enough (observed 408s at ~114KB).
        status, body, _headers = await _fetch_frame_http_bytes(
            frame,
            self.redis,
            path="/uploadScenes",
            method="POST",
            body=payload,
            headers={"Content-Type": "application/json"},
            timeout=embedded_assets.UPLOAD_TIMEOUT,
        )
        if status >= 300:
            message = body.decode("utf-8", errors="replace").strip()
            context = await _embedded_status_failure_context_for_frame(frame, self.redis)
            if context:
                message = f"{message} ({context})" if message else context
            raise RuntimeError(f"Scene upload failed with status {status}: {message}")

        status, body, _headers = await _fetch_frame_http_bytes(
            frame,
            self.redis,
            path="/reload",
            method="POST",
        )
        if status >= 300:
            message = body.decode("utf-8", errors="replace")
            raise RuntimeError(f"Reload failed with status {status}: {message}")

    # How long a deploy waits for an awake frame to pull it before reporting
    # it as queued. A pass on an awake ESP32 takes a few seconds; a sleeping
    # one does not answer the nudge at all.
    EMBEDDED_DEPLOY_WAIT_SECONDS = 20.0

    async def _queue_embedded_deploy(self, frame: Frame, plan: FrameDeployPlan) -> str:
        """Record the deploy on the frame's command queue — the cloud's
        set_scenes + set_settings, as the intention the "Waiting for the
        frame" panel shows. Nothing is pushed: the device pulls its scenes and
        settings on every pass, and the rows are acked when its pull reports
        the ETags the backend serves now (app/api/embedded_commands.py),
        which is also when the deploy snapshot becomes the frame's baseline.
        Returns the deploy id the rows share."""
        from app.utils.frame_commands import enqueue_frame_command

        deploy_id = uuid4().hex
        scenes = frame.scenes if isinstance(frame.scenes, list) else []
        enqueue_frame_command(
            self.db,
            frame,
            "set_scenes",
            {"_deploy": {"id": deploy_id, "snapshot": plan.frame_dict}},
            detail=f"{len(scenes)} scene{'' if len(scenes) == 1 else 's'}",
        )
        enqueue_frame_command(
            self.db,
            frame,
            "set_settings",
            {"_deploy": {"id": deploy_id}},
            detail="live settings",
        )
        return deploy_id

    async def _await_embedded_deploy(self, frame: Frame, deploy_id: str, timeout_seconds: float) -> bool:
        """True once every row of the deploy is acked (the frame pulled it)."""
        from app.utils.frame_commands import deploy_commands_settled

        deadline = time.monotonic() + timeout_seconds
        while True:
            if self.db is not None:
                self.db.expire_all()
            if deploy_commands_settled(self.db, frame, deploy_id):
                return True
            if time.monotonic() >= deadline:
                return False
            await asyncio.sleep(0.5)

    async def _execute_embedded_fast_direct(self, plan: FrameDeployPlan, frame: Frame) -> None:
        """Firmware from before the command queue (2026.10.5): push the scenes
        over the board's HTTP server and ask it to reload. The board has to be
        awake. A thin client without the queue (the Pico) gets no scenes at
        all, only the nudge."""
        from app.tasks.embedded_firmware import is_thin_client_frame

        if is_thin_client_frame(frame):
            from app.api.embedded_device import clear_thin_client_preview

            await self._progress("receiving", "asking the frame to render the saved scenes", kind="esp32_fast")
            # A deploy ends a "Preview on frame": the saved scenes are back.
            if self.redis is not None:
                await clear_thin_client_preview(self.redis, frame)
            await self._nudge_thin_client_render(frame)
        else:
            await self._progress("receiving", "sending the scenes over the board's HTTP server", kind="esp32_fast")
            await self._upload_embedded_scenes_and_reload(frame)
        frame.status = "starting"
        record_successful_deploy(frame, plan.frame_dict)
        await update_frame(self.db, self.redis, frame)
        await self._progress("rendering", kind="esp32_fast")
        await log(
            self.db,
            self.redis,
            int(frame.id),
            "stdinfo",
            f"{icon} Embedded fast deploy complete; reload queued",
        )

    async def _execute_embedded_fast(self, plan: FrameDeployPlan) -> None:
        from app.utils.embedded_commands import embedded_frame_pulls_commands, nudge_embedded_frame

        frame = self.frame
        previous_status = frame.status
        frame.status = "deploying"
        await update_frame(self.db, self.redis, frame)

        try:
            if not getattr(frame, "last_log_at", None):
                raise RuntimeError(
                    "Embedded fast deploy is available after the device has sent at least one boot or render log."
                )
            if not plan.fast_deploy:
                raise RuntimeError("Fast deploy plan missing")
            if not embedded_frame_pulls_commands(frame):
                await self._execute_embedded_fast_direct(plan, frame)
                return

            scenes = frame.scenes if isinstance(frame.scenes, list) else []
            await log(
                self.db,
                self.redis,
                int(frame.id),
                "stdinfo",
                f"{icon} Queued {len(scenes)} scene(s) and the live settings for the frame to pull",
            )
            deploy_id = await self._queue_embedded_deploy(frame, plan)
            await self._progress("waiting", "the frame pulls the scenes on its next pass", kind="esp32_fast")
            nudged = await nudge_embedded_frame(frame, self.redis)
            applied = nudged and await self._await_embedded_deploy(frame, deploy_id, self.EMBEDDED_DEPLOY_WAIT_SECONDS)
            frame = self._refresh_frame()
            if applied:
                # The device route recorded the baseline on the frame's ack.
                frame.status = "starting"
                await update_frame(self.db, self.redis, frame)
                await log(
                    self.db,
                    self.redis,
                    int(frame.id),
                    "stdinfo",
                    f"{icon} Embedded fast deploy complete; the frame pulled the scenes and settings",
                )
            else:
                self.queued_for_frame = True
                frame.status = previous_status if previous_status not in ("deploying", "uninitialized") else "ready"
                await update_frame(self.db, self.redis, frame)
                await log(
                    self.db,
                    self.redis,
                    int(frame.id),
                    "stdinfo",
                    f"{icon} Deploy queued; the frame picks it up on its next check-in",
                )
        except Exception:
            frame.status = "uninitialized"
            await update_frame(self.db, self.redis, frame)
            raise

    async def _execute_embedded_full_direct(self, plan: FrameDeployPlan, frame: Frame) -> None:
        """Firmware from before the command queue (2026.10.5): the direct OTA
        poke, the wait for the boot, the scene upload. The board has to be
        awake; its first boot on the new firmware pulls the queue from then on."""
        from app.tasks.embedded_firmware import request_embedded_firmware_update

        ota_requested_at = datetime.now(timezone.utc)
        try:
            await request_embedded_firmware_update(self.db, self.redis, frame)
        except ValueError as exc:
            raise RuntimeError(
                f"Could not start the OTA update: {exc}. "
                "Check that the frame is powered on and reachable on the network."
            )
        frame = self._refresh_frame()
        await self._progress("downloading", "the board fetches the release image", kind="esp32_full")
        await log(self.db, self.redis, int(frame.id), "stdout",
                  f"{icon} Update requested; waiting for the frame to boot")
        if not await self._await_embedded_boot(ota_requested_at):
            raise RuntimeError(
                "Update requested, but the frame did not report a new boot within "
                f"{int(self.EMBEDDED_OTA_BOOT_TIMEOUT_SECONDS // 60)} minutes. "
                "The device retries the download on its own, so the update may still "
                "complete; check the frame logs (ota:backend lines) and re-run the deploy to confirm."
            )
        frame = self._refresh_frame()
        await log(self.db, self.redis, int(frame.id), "stdout", f"{icon} Frame booted")
        await self._progress("receiving", "sending the scenes over the board's HTTP server", kind="esp32_full")
        await self._upload_embedded_scenes_and_reload(frame)
        frame.status = "starting"
        record_successful_deploy(frame, plan.frame_dict)
        await update_frame(self.db, self.redis, frame)
        await self._progress("rendering", kind="esp32_full")
        await log(self.db, self.redis, int(frame.id), "stdinfo", f"{icon} Embedded full deploy complete")

    async def _execute_embedded_full(self, plan: FrameDeployPlan) -> None:
        from app.tasks.embedded_firmware import request_embedded_firmware_update
        from app.utils.embedded_commands import embedded_frame_pulls_commands

        if not isinstance(plan.full_deploy, EmbeddedFullDeployPlan):
            raise RuntimeError("Embedded full deploy plan missing")

        frame = self.frame
        frame.status = "deploying"
        await update_frame(self.db, self.redis, frame)

        try:
            if not getattr(frame, "last_log_at", None):
                raise RuntimeError(
                    "Embedded full deploy is available after the device has sent at least one boot or "
                    "render log. Flash the first firmware over USB from the deploy drawer."
                )

            if not embedded_frame_pulls_commands(frame):
                await self._execute_embedded_full_direct(plan, frame)
                return

            # 1. The scenes and settings, as a fast deploy records them: the
            #    rows ack when the frame pulls them (after the update, on the
            #    pass that follows its boot), and that ack records the deploy.
            deploy_id = await self._queue_embedded_deploy(frame, plan)
            await self._progress(
                "waiting", "the frame installs the release and pulls the scenes on its next pass",
                kind="esp32_full",
            )

            # 2. Deliver over the air: the device reboots into its updater,
            #    pulls this backend's relay of the release manifest and, when
            #    its version differs, the signed release image. Queued, so a
            #    sleeping frame takes it on its next check-in.
            ota_requested_at = datetime.now(timezone.utc)
            try:
                outcome = await request_embedded_firmware_update(
                    self.db, self.redis, frame, wait_seconds=self.EMBEDDED_DEPLOY_WAIT_SECONDS
                )
            except ValueError as exc:
                raise RuntimeError(f"Could not start the OTA update: {exc}")
            frame = self._refresh_frame()
            if not outcome["applied"]:
                self.queued_for_frame = True
                frame.status = "ready"
                await update_frame(self.db, self.redis, frame)
                await log(
                    self.db,
                    self.redis,
                    int(frame.id),
                    "stdinfo",
                    f"{icon} Full deploy queued; the frame installs the update and pulls the scenes on its next check-in",
                )
                return

            # 3. Confirm via the device's post-update bootup. The updater
            #    always reboots (an up-to-date frame just comes straight back).
            await log(self.db, self.redis, int(frame.id), "stdout",
                      f"{icon} Update requested; waiting for the frame to boot")
            if not await self._await_embedded_boot(ota_requested_at):
                raise RuntimeError(
                    "Update requested, but the frame did not report a new boot within "
                    f"{int(self.EMBEDDED_OTA_BOOT_TIMEOUT_SECONDS // 60)} minutes. "
                    "The device retries the download on its own, so the update may still "
                    "complete; check the frame logs (ota:backend lines) and re-run the deploy to confirm."
                )
            frame = self._refresh_frame()
            await log(self.db, self.redis, int(frame.id), "stdout", f"{icon} Frame booted")

            # 4. The boot's first pass pulls the scenes and settings; its
            #    commands pull acks the deploy rows.
            if await self._await_embedded_deploy(frame, deploy_id, self.EMBEDDED_DEPLOY_WAIT_SECONDS):
                frame = self._refresh_frame()
                frame.status = "starting"
                await update_frame(self.db, self.redis, frame)
                await log(
                    self.db,
                    self.redis,
                    int(frame.id),
                    "stdinfo",
                    f"{icon} Embedded full deploy complete",
                )
            else:
                self.queued_for_frame = True
                frame = self._refresh_frame()
                frame.status = "ready"
                await update_frame(self.db, self.redis, frame)
                await log(
                    self.db,
                    self.redis,
                    int(frame.id),
                    "stdinfo",
                    f"{icon} Frame booted on the new firmware; the scenes and settings are recorded when it pulls them",
                )
        except Exception:
            frame = self._refresh_frame()
            frame.status = "uninitialized"
            await update_frame(self.db, self.redis, frame)
            raise

    async def _execute_fast(self, plan: FrameDeployPlan) -> None:
        frame = self.frame
        frame.status = "deploying"
        await update_frame(self.db, self.redis, frame)

        try:
            await self._progress("uploading", "frame.json and the scenes", kind="linux_fast")
            await self.deployer._upload_frame_json_atomically("/srv/frameos/current/frame.json")
            # A fast deploy keeps the runtime the frame already runs, so the
            # scenes go out as that version reads them (utils/retired_apps.py).
            await self.deployer._upload_scenes_json_atomically(
                "/srv/frameos/current/scenes.json.gz",
                gzip=True,
                runtime_version=plan.frame_dict.get("frameos_version"),
            )
            # all_scenes.json is no longer uploaded, but a runtime from before
            # it was dropped still prefers one over scenes.json when `frameos
            # setup` (below) picks the apps' apt packages — and a fast deploy
            # never replaces the release directory an older deploy left it in.
            # Best effort: a copy first-boot setup wrote as root in Buildroot's
            # sticky release directory is not ours to remove.
            await self.deployer.exec_command(
                "rm -f /srv/frameos/current/all_scenes.json.gz /srv/frameos/current/all_scenes.json",
                raise_on_error=False,
                log_command=False,
                log_output=False,
            )
            # A fast deploy rewrites the live release in place, so there is no
            # older release to fall back to: get these on the card before the
            # frame is asked to read them. The temp-plus-rename above makes the
            # swap atomic against a reader, not against a reset — ext4 can hold
            # the contents in delayed allocation for another 30 s, and a frame
            # that resets in that window reads back a file with a size and no
            # blocks (ukseraamike, 2026-09-14).
            await self.deployer.exec_command("sync")

            if not plan.fast_deploy:
                raise RuntimeError("Fast deploy plan missing")

            await self._progress("installing", "frameos setup", kind="linux_fast")
            setup_requires_reboot = await self._run_current_setup()
            if setup_requires_reboot:
                frame.status = "starting"
                record_successful_deploy(frame, plan.frame_dict)
                await update_frame(self.db, self.redis, frame)
                await self._progress("reloading", "rebooting the device after setup changes", kind="linux_fast")
                await self.deployer.exec_command("sudo -n systemctl enable frameos.service")
                await log(self.db, self.redis, int(frame.id), "stdinfo", f"{icon} Deployed! Rebooting device after setup changes")
                await self.deployer.exec_command("sudo -n reboot")
                return

            if plan.fast_deploy.tls_settings_changed:
                await log(self.db, self.redis, int(frame.id), "stdout", "- TLS settings changed, restarting FrameOS service")
                await self._progress("reloading", "restarting FrameOS for the TLS change", kind="linux_fast")
                await self.deployer.restart_service("frameos")
            else:
                await self._progress("reloading", "the runtime re-reads its files", kind="linux_fast")
                try:
                    status, body, _headers = await _fetch_frame_http_bytes(frame, self.redis, path="/reload", method="POST")
                    if status >= 300:
                        message = body.decode("utf-8", errors="replace")
                        await log(self.db, self.redis, int(frame.id), "stderr", f"Reload failed with status {status}: {message}. Restarting service.")
                        await self.deployer.restart_service("frameos")
                except Exception as exc:
                    await log(self.db, self.redis, int(frame.id), "stderr", f"Reload request failed: {str(exc)}. Restarting service.")
                    await self.deployer.restart_service("frameos")

            frame.status = "starting"
            record_successful_deploy(frame, plan.frame_dict)
            await update_frame(self.db, self.redis, frame)
        except Exception:
            frame.status = "uninitialized"
            await update_frame(self.db, self.redis, frame)
            raise

    async def _execute_full(self, plan: FrameDeployPlan) -> None:
        if self.frame.status == "deploying":
            # A previous deploy died without resetting the row (a killed
            # worker, a lost cancellation). The per-frame Redis lock above is
            # what guards against a CONCURRENT deploy, so this is stale state,
            # not a running one: note it and carry on rather than returning —
            # returning here logged "completed" for a deploy that never ran
            # and made the user click a third time.
            await self._mark_stuck_deploy_as_undeployed()
        if not plan.full_deploy:
            raise RuntimeError("Full deploy plan missing")

        full_plan = plan.full_deploy
        upgrade_stop = full_plan.upgrade_stop if isinstance(full_plan, FullDeployPlan) else None
        if upgrade_stop:
            # Before anything touches the frame: the release it runs is below
            # a required stop this backend's release is past.
            message = upgrade_stop["message"]
            await log(self.db, self.redis, int(self.frame.id), "stderr", f"{icon} {message}")
            raise RuntimeError(message)
        frame = self.frame
        frame.status = "deploying"
        await update_frame(self.db, self.redis, frame)
        build_id = plan.build_id
        stopped_frameos_for_setup = False

        await self.deployer.log("stdout", f"{icon} Deploying frame {frame.name} with build id {build_id}")

        try:
            await self._deploy_remote_for_full_deploy_if_needed(full_plan)
            await ensure_sudo_available(self.deployer)
            await self._install_authorized_keys_for_full_deploy(full_plan)
            await self._progress("building", self._build_stage_detail(full_plan), kind="linux_full")
            build_result = await self._build_full_release_binary(full_plan)
            await self._progress("uploading", "dependencies and the release", kind="linux_full")
            quickjs_dirname = await self._prepare_remote_for_full_release(
                full_plan=full_plan,
                build_result=build_result,
                build_id=build_id,
            )
            await self._prepare_release_directory(build_id)
            await self._publish_release_binary(
                build_result=build_result,
                build_id=build_id,
                quickjs_dirname=quickjs_dirname,
            )
            await self._upload_release_metadata(build_id)
            await self._sync_vendor_dependencies(
                full_plan=full_plan,
                build_result=build_result,
                build_id=build_id,
            )
            await self._progress("installing", "frameos setup on the new release", kind="linux_full")
            stopped_frameos_for_setup = await self._stop_frameos_for_release_setup()
            await self._run_release_setup(build_id=build_id, post_deploy=full_plan.post_deploy)
            await sync_assets(self.db, self.redis, frame)
            await self._cleanup_release_artifacts()
            await self._run_post_deploy_cleanup(post_deploy=full_plan.post_deploy)

            frame.status = "starting"
            plan.frame_dict["frameos_version"] = current_frameos_version()
            plan.frame_dict["frameos_commands"] = list(FRAMEOS_AVAILABLE_COMMANDS)
            record_successful_deploy(frame, plan.frame_dict)
            await update_frame(self.db, self.redis, frame)
        except Exception:
            frame.status = "uninitialized"
            await update_frame(self.db, self.redis, frame)
            if stopped_frameos_for_setup:
                try:
                    await self.deployer.log("stdout", f"{icon} Restarting previous FrameOS service after failed deploy")
                    await self.deployer.restart_service("frameos")
                except Exception as restart_error:
                    await self.deployer.log(
                        "stderr",
                        f"Failed to restart previous FrameOS service after failed deploy: {restart_error}",
                    )
            raise

    @staticmethod
    def _build_stage_detail(full_plan: FullDeployPlan | EmbeddedFullDeployPlan) -> str:
        if not isinstance(full_plan, FullDeployPlan):
            return "fetching the release"
        binary = full_plan.binary_plan.to_dict() if hasattr(full_plan.binary_plan, "to_dict") else {}
        if binary.get("will_attempt_precompiled"):
            return "fetching the precompiled release"
        if binary.get("will_attempt_cross_compile"):
            return "cross-compiling FrameOS"
        return "building FrameOS on the frame"

    async def _deploy_remote_for_full_deploy_if_needed(self, full_plan: FullDeployPlan) -> None:
        if not full_plan.remote_upgrade:
            return

        remote_upgrade = _remote_upgrade_plan(self.frame)
        if not remote_upgrade:
            await self.deployer.log("stdout", f"{icon} FrameOS Remote is already up to date")
            return

        await self.deployer.log(
            "stdout",
            f"{icon} Updating FrameOS Remote "
            f"{remote_upgrade.previous_version or 'unreported'} -> {remote_upgrade.current_version} "
            "before FrameOS full deploy",
        )
        remote_deployer = RemoteDeployer(
            self.db,
            self.redis,
            self.frame,
            "",
            self.temp_dir,
            transport=remote_upgrade.transport,
        )
        await remote_deployer.run()

    async def _mark_stuck_deploy_as_undeployed(self) -> None:
        self.frame.status = "uninitialized"
        await update_frame(self.db, self.redis, self.frame)
        await self.deployer.log("stderr", 'A previous deploy left the frame marked "deploying"; cleared it and continuing with this one.')

    async def _install_authorized_keys_for_full_deploy(self, full_plan: FullDeployPlan) -> None:
        if full_plan.selected_public_keys and full_plan.ssh_keys_need_install:
            if _deploy_uses_remote(self.frame):
                await self.deployer.log(
                    "stdout",
                    f"{icon} Remote deploy selected; skipping SSH authorized_keys install",
                )
                return
            await self.deployer.log("stdout", f"{icon} Checking SSH keys on device")
            await _install_authorized_keys(
                self.db,
                self.redis,
                self.frame,
                full_plan.selected_public_keys,
                full_plan.known_public_keys,
            )
        elif not full_plan.selected_public_keys:
            await self.deployer.log("stdout", f"{icon} No SSH public keys configured; skipping authorized_keys install")
        else:
            await self.deployer.log("stdout", f"{icon} SSH public keys already match the last deploy; skipping authorized_keys install")

    async def _build_full_release_binary(self, full_plan: FullDeployPlan) -> FrameBinaryBuildResult:
        return await self.binary_builder.build(full_plan.binary_plan)

    async def _prepare_remote_for_full_release(
        self,
        *,
        full_plan: FullDeployPlan,
        build_result: FrameBinaryBuildResult,
        build_id: str,
    ) -> str | None:
        await self._stop_frameos_for_remote_build_if_needed(
            full_plan=full_plan,
            cross_compiled=build_result.cross_compiled,
        )
        await self._install_planned_remote_dependencies(
            full_plan=full_plan,
            cross_compiled=build_result.cross_compiled,
        )
        return await ensure_quickjs(
            self.deployer,
            prebuilt_entry=build_result.prebuilt_entry,
            build_id=build_id,
            cross_compiled=build_result.cross_compiled,
            quickjs_installed=full_plan.quickjs_installed,
            quickjs_dirname=full_plan.quickjs_dirname or f"quickjs-{DEFAULT_QUICKJS_VERSION}",
        )

    async def _stop_frameos_for_remote_build_if_needed(self, *, full_plan: FullDeployPlan, cross_compiled: bool) -> None:
        if full_plan.low_memory and not cross_compiled:
            await self.deployer.log("stdout", f"{icon} Low memory device, stopping FrameOS for compilation")
            await self.deployer.exec_command("sudo -n systemctl stop frameos.service", raise_on_error=False)

    async def _install_planned_remote_dependencies(self, *, full_plan: FullDeployPlan, cross_compiled: bool) -> None:
        await self.deployer.log("stdout", f"{icon} Installing dependencies on remote")
        await self._run_dependency_helper_plans(full_plan.dependency_helper_plans)
        await self._install_package_plans(full_plan.package_plans)
        if not cross_compiled:
            await self._install_package_plans(full_plan.remote_build_fallback_package_plans)

    async def _run_dependency_helper_plans(self, helper_plans: list[HelperActionPlan]) -> None:
        for helper_plan in helper_plans:
            if helper_plan.helper == HELPER_ENSURE_NTP:
                await ensure_ntp_installed(self.deployer)
                continue
            raise ValueError(f"Unknown dependency helper plan: {helper_plan.helper}")

    async def _install_package_plans(self, package_plans: list[PackagePlan]) -> None:
        install_package = partial(install_if_necessary, self.deployer)
        for package_plan in package_plans:
            if package_plan.installed:
                continue
            await install_package(
                package_plan.name,
                run_after_install=package_plan.run_after_install,
            )

    async def _prepare_release_directory(self, build_id: str) -> None:
        await self.deployer.exec_command("sudo -n mkdir -p /srv/frameos && sudo -n chown $(whoami):$(whoami) /srv/frameos")
        await self.deployer.exec_command("mkdir -p /srv/frameos/build/ /srv/frameos/logs/")
        await self.deployer.exec_command(f"mkdir -p {self._release_dir(build_id)}")

    async def _publish_release_binary(
        self,
        *,
        build_result: FrameBinaryBuildResult,
        build_id: str,
        quickjs_dirname: str | None,
    ) -> None:
        release_frameos_path = self._release_frameos_path(build_id)
        if build_result.cross_compiled:
            await self._publish_cross_compiled_binary(build_result, release_frameos_path)
            await self._publish_cross_compiled_driver_libraries(build_result, build_id)
            return
        await self._publish_remote_built_binary(build_result, build_id, release_frameos_path, quickjs_dirname)

    async def _publish_cross_compiled_binary(
        self,
        build_result: FrameBinaryBuildResult,
        release_frameos_path: str,
    ) -> None:
        message = "Using precompiled FrameOS binary" if build_result.precompiled else "Using cross-compiled binary"
        await self.deployer.log("stdout", f"{icon} {message}")
        if not build_result.binary_path:
            raise RuntimeError("Cross compilation succeeded but binary path is unknown")
        await upload_binary(self.deployer, build_result.binary_path, release_frameos_path)

    async def _publish_cross_compiled_driver_libraries(
        self,
        build_result: FrameBinaryBuildResult,
        build_id: str,
    ) -> None:
        await self._publish_cross_compiled_libraries(
            local_paths=build_result.driver_library_paths,
            label="driver",
            remote_dir=self._release_driver_dir(build_id),
        )

    async def _publish_cross_compiled_libraries(
        self,
        *,
        local_paths: list[str],
        label: str,
        remote_dir: str,
    ) -> None:
        if not local_paths:
            return
        await self.deployer.log("stdout", f"{icon} Uploading shared {label} libraries")
        await self.deployer.exec_command(f"mkdir -p {shlex.quote(remote_dir)}")
        for local_path in local_paths:
            if not os.path.isfile(local_path):
                raise RuntimeError(f"Shared {label} library missing after cross compilation: {local_path}")
            remote_path = f"{remote_dir}/{os.path.basename(local_path)}"
            await upload_binary(self.deployer, local_path, remote_path)

    async def _publish_remote_built_binary(
        self,
        build_result: FrameBinaryBuildResult,
        build_id: str,
        release_frameos_path: str,
        quickjs_dirname: str | None,
    ) -> None:
        await self.deployer.log("stdout", f"{icon} Building FrameOS on remote, no cross-compilation")
        remote_archive_path = self._remote_build_archive_path(build_id)
        remote_build_dir = self._remote_build_dir(build_id)
        await self.deployer.log("stdout", f"> add {remote_archive_path}")

        with open(build_result.archive_path, "rb") as fh:
            data = fh.read()
        await upload_file(
            self.deployer.db,
            self.deployer.redis,
            self.deployer.frame,
            remote_archive_path,
            data,
        )

        await self.deployer.exec_command(
            f"cd /srv/frameos/build && tar -xzf build_{build_id}.tar.gz && rm build_{build_id}.tar.gz"
        )
        if quickjs_dirname:
            await self.deployer.exec_command(
                f"ln -s /srv/frameos/vendor/quickjs/{quickjs_dirname} {remote_build_dir}/quickjs",
            )
        extra_cflags = " ".join(REMOTE_BUILD_FEATURE_CFLAGS.get(build_result.target.arch.lower(), ()))
        make_prefix = f"EXTRA_CFLAGS={shlex.quote(extra_cflags)} " if extra_cflags else ""
        await self.deployer.exec_command(
            f"cd {remote_build_dir} && "
            "PARALLEL_MEM=$(awk '/MemTotal/{printf \"%.0f\\n\", $2/1024/250}' /proc/meminfo) && "
            "PARALLEL=$(($PARALLEL_MEM < $(nproc) ? $PARALLEL_MEM : $(nproc))) && "
            f"{make_prefix}make -j$PARALLEL",
            timeout=3600,
        )
        await self.deployer.exec_command(
            f"cp {remote_build_dir}/frameos {release_frameos_path}"
        )
        local_paths = build_result.driver_library_paths
        if local_paths:
            release_dir = self._release_driver_dir(build_id)
            await self.deployer.exec_command(f"mkdir -p {shlex.quote(release_dir)}")
            for local_path in local_paths:
                relative_path = os.path.relpath(local_path, build_result.build_dir)
                remote_source = f"{remote_build_dir}/{relative_path}"
                remote_dest = f"{release_dir}/{os.path.basename(local_path)}"
                await self.deployer.exec_command(
                    f"cp {shlex.quote(remote_source)} {shlex.quote(remote_dest)}"
                )

    async def _upload_release_metadata(self, build_id: str) -> None:
        # The release directory gets this backend's own FrameOS: the scenes go
        # out as that version reads them (utils/retired_apps.py).
        await self.deployer._upload_scenes_json(
            f"{self._release_dir(build_id)}/scenes.json.gz",
            gzip=True,
            runtime_version=current_frameos_version(),
        )
        await self.deployer._upload_frame_json(f"{self._release_dir(build_id)}/frame.json")

    async def _sync_vendor_dependencies(
        self,
        *,
        full_plan: FullDeployPlan,
        build_result: FrameBinaryBuildResult,
        build_id: str,
    ) -> None:
        for vendor_plan in full_plan.vendor_sync_plans:
            await sync_vendor_dir(
                self.deployer,
                os.path.join(build_result.build_dir, "vendor", vendor_plan.vendor_folder),
                vendor_plan.vendor_folder,
                vendor_plan.label,
                build_result.cross_compiled,
                build_id,
                vendor_plan.preserve_remote_paths,
            )

    async def _run_release_setup(self, *, build_id: str, post_deploy: dict[str, Any]) -> None:
        setup_requires_reboot = await self._run_setup_in_directory(self._release_dir(build_id))
        if setup_requires_reboot:
            post_deploy["final_action"] = "reboot"

    async def _stop_frameos_for_release_setup(self) -> bool:
        await self.deployer.log("stdout", f"{icon} Stopping running FrameOS before device setup")
        statuses = [
            await self.deployer.exec_command("sudo -n systemctl stop frameos.service", raise_on_error=False),
            await self.deployer.exec_command(
                "sudo -n sh -c 'killall frameos 2>/dev/null || true'",
                raise_on_error=False,
            ),
        ]
        if statuses[0] != 0:
            if statuses[0] == 5 and statuses[1] == 0:
                await self.deployer.log(
                    "stdout",
                    "FrameOS service was not loaded before device setup; stopped any matching process and continuing",
                )
                return False
            await self.deployer.log(
                "stderr",
                f"Could not stop FrameOS service before device setup; continuing with setup anyway (exit code {statuses[0]})",
            )
            return False
        return True

    async def _run_current_setup(self) -> bool:
        if not self._current_frameos_supports_command("setup"):
            await self.deployer.log(
                "stdout",
                f"{icon} Skipping FrameOS device setup; current FrameOS does not list the setup command",
            )
            return False
        return await self._run_setup_in_directory("/srv/frameos/current")

    async def _run_setup_in_directory(self, path: str) -> bool:
        await self.deployer.log("stdout", f"{icon} Running FrameOS device setup")
        root_remounted_rw = await self._remount_root_rw_if_needed("setup")
        try:
            setup_output: list[str] = []
            setup_status = await self.deployer.exec_command(
                self._frameos_setup_command(path),
                output=setup_output,
                raise_on_error=False,
                log_command="sudo -n ./frameos setup",
            )
        finally:
            if root_remounted_rw:
                await self._remount_root_ro("setup")
        if self._setup_completed_before_legacy_shared_driver_segfault(setup_status, setup_output):
            await self.deployer.log(
                "stderr",
                "FrameOS setup completed, then exited during legacy shared-driver teardown; continuing deploy.",
            )
            return False
        if path == "/srv/frameos/current" and self._setup_failed_after_buildroot_systemd_service_install(
            setup_status,
            setup_output,
        ):
            await self.deployer.log(
                "stderr",
                "FrameOS setup completed device changes but failed refreshing the Buildroot systemd service file; continuing deploy.",
            )
            return False
        if setup_status == 2:
            return True
        if setup_status != 0:
            await self._log_setup_failure_diagnostics(setup_status)
            raise RuntimeError(f"FrameOS setup failed with exit code {setup_status}")
        return False

    def _frameos_setup_command(self, path: str) -> str:
        quoted_path = shlex.quote(path)
        if not _deploy_uses_remote(self.frame):
            return f"cd {quoted_path} && sudo -n ./frameos setup"

        systemd_inner = shlex.quote(
            'set -eu; export FRAMEOS_SETUP_UNDER_REMOTE=1; export FRAMEOS_SERVICE_USER="$1"; cd "$2"; ./frameos setup'
        )
        fallback_inner = shlex.quote('set -eu; cd "$1"; ./frameos setup')
        return (
            'remote_user="$(id -un)"; '
            "if command -v systemd-run >/dev/null 2>&1; then "
            "sudo -n systemd-run --quiet --wait --pipe --collect /bin/sh -lc "
            f"{systemd_inner} frameos-setup \"$remote_user\" {quoted_path}; "
            "else "
            "sudo -n env FRAMEOS_SETUP_UNDER_REMOTE=1 FRAMEOS_SERVICE_USER=\"$remote_user\" "
            f"/bin/sh -lc {fallback_inner} frameos-setup {quoted_path}; "
            "fi"
        )

    async def _remount_root_rw_if_needed(self, context: str) -> bool:
        status = await self.deployer.exec_command(
            "awk '$2 == \"/\" { split($4, opts, \",\"); for (i in opts) if (opts[i] == \"ro\") found=1 } END { exit found ? 0 : 1 }' /proc/mounts",
            raise_on_error=False,
            log_output=False,
            log_command=False,
        )
        if status != 0:
            return False

        await self.deployer.log("stdout", f"Root filesystem is read-only; remounting read-write for {context}")
        await self._exec_host_root_command("mount -o remount,rw /", fallback_command="sudo -n mount -o remount,rw /")
        return True

    async def _remount_root_ro(self, context: str) -> None:
        await self.deployer.log("stdout", f"Restoring root filesystem to read-only after {context}")
        await self._exec_host_root_command("sync", fallback_command="sudo -n sync", raise_on_error=False, timeout=30)
        status = await self._exec_host_root_command(
            "mount -o remount,ro /",
            fallback_command="sudo -n mount -o remount,ro /",
            raise_on_error=False,
            timeout=30,
        )
        if status != 0:
            await self.deployer.log("stderr", "Failed to remount root filesystem read-only; it stays read-write until reboot")

    def _host_root_command(self, command: str, *, fallback_command: str | None = None) -> str:
        if not _deploy_uses_remote(self.frame):
            return fallback_command or f"sudo -n sh -lc {shlex.quote(command)}"

        inner = shlex.quote(f"set -eu; {command}")
        return (
            "if command -v systemd-run >/dev/null 2>&1; then "
            "sudo -n systemd-run --quiet --wait --pipe --collect /bin/sh -lc "
            f"{inner}; "
            "else "
            f"sudo -n sh -lc {inner}; "
            "fi"
        )

    async def _exec_host_root_command(
        self,
        command: str,
        *,
        fallback_command: str | None = None,
        **kwargs: Any,
    ) -> int:
        return await self.deployer.exec_command(
            self._host_root_command(command, fallback_command=fallback_command),
            **kwargs,
        )

    @staticmethod
    def _setup_completed_before_legacy_shared_driver_segfault(setup_status: int, setup_output: list[str]) -> bool:
        if setup_status not in {-1, 139}:
            return False
        setup_failed = any(": failed:" in line for line in setup_output)
        if setup_failed:
            return False
        return any(
            line.strip() == "FrameOS setup: complete"
            or (line.startswith("FrameOS setup: shared driver ") and line.endswith(": setup complete"))
            for line in setup_output
        )

    def _setup_failed_after_buildroot_systemd_service_install(self, setup_status: int, setup_output: list[str]) -> bool:
        if setup_status == 0 or (getattr(self.frame, "mode", None) or "rpios") != "buildroot":
            return False

        driver_setup_complete = any(line.strip() == "FrameOS setup: driver setup: complete" for line in setup_output)
        installing_frameos_service = any(
            line.strip() == "FrameOS setup: systemd services: installing frameos.service"
            for line in setup_output
        )
        service_write_failed = any(
            "/etc/systemd/system/frameos.service" in line and "cannot open" in line
            for line in setup_output
        )
        return driver_setup_complete and installing_frameos_service and service_write_failed

    async def _log_setup_failure_diagnostics(self, setup_status: int) -> None:
        await self.deployer.log("stderr", f"FrameOS setup exited with code {setup_status}; collecting diagnostics")
        diagnostics = (
            ("memory usage", "free -m"),
            (
                "FrameOS processes",
                "ps -eo pid,ppid,stat,rss,comm,args | grep -E '[f]rameos|[f]rameos_agent'",
            ),
            ("kernel messages", "sudo -n sh -c 'dmesg -T 2>/dev/null || dmesg' | tail -80"),
        )
        for label, command in diagnostics:
            await self.deployer.exec_command(
                command,
                raise_on_error=False,
                log_command=f"diagnostics: {label}",
            )

    async def _cleanup_release_artifacts(self) -> None:
        # This runs AFTER the symlink swap, so a spurious failure here would flip
        # an already-live, healthy deploy to "uninitialized". Never raise on
        # cleanup, and use `xargs -r` so an empty candidate list (the common case
        # of <=10 release dirs) doesn't run `rm -rf` with no args and exit 1.
        await self.deployer.exec_command(
            "if [ -d /srv/frameos/build ] && cd /srv/frameos/build && ls -dt1 build_* >/dev/null 2>&1; then "
            "ls -dt1 build_* | tail -n +11 | xargs -r rm -rf; "
            "fi",
            raise_on_error=False,
        )
        await self.deployer.exec_command(
            "mkdir -p /srv/frameos/build/cache && cd /srv/frameos/build/cache && find . -type f \\( -atime +0 -a -mtime +0 \\) | xargs -r rm -rf",
            raise_on_error=False,
        )
        await self.deployer.exec_command(
            "cd /srv/frameos/releases && "
            "ls -dt1 release_* | grep -v \"$(basename $(readlink ../current))\" | tail -n +11 | xargs -r rm -rf",
            raise_on_error=False,
        )

    @staticmethod
    def _release_dir(build_id: str) -> str:
        return f"/srv/frameos/releases/release_{build_id}"

    @classmethod
    def _release_frameos_path(cls, build_id: str) -> str:
        return f"{cls._release_dir(build_id)}/frameos"

    @classmethod
    def _release_driver_dir(cls, build_id: str) -> str:
        return f"{cls._release_dir(build_id)}/drivers"

    @staticmethod
    def _remote_build_dir(build_id: str) -> str:
        return f"/srv/frameos/build/build_{build_id}"

    @staticmethod
    def _remote_build_archive_path(build_id: str) -> str:
        return f"/srv/frameos/build/build_{build_id}.tar.gz"

    async def _run_post_deploy_cleanup(self, *, post_deploy: dict[str, Any]) -> None:
        await self.deployer.log("stdout", f"{icon} Running final cleanup scripts")
        boot_config = str(post_deploy.get("boot_config_path") or "/boot/config.txt")

        root_remounted_rw = await self._remount_root_rw_if_needed("final cleanup")
        try:
            await self._run_post_deploy_cleanup_writes(post_deploy=post_deploy, boot_config=boot_config)
        finally:
            if root_remounted_rw:
                await self._remount_root_ro("final cleanup")

        if post_deploy.get("final_action") == "reboot":
            await self._progress("restarting", "rebooting the device", kind="linux_full")
            await self.deployer.log("stdinfo", f"{icon} Deployed! Rebooting device after boot config changes")
            await self.deployer.exec_command("sudo -n reboot")
        else:
            await self._progress("restarting", "restarting FrameOS", kind="linux_full")
            await self.deployer.exec_command("sudo -n systemctl daemon-reload")
            await self.deployer.log("stdinfo", f"{icon} Deployed! Restarting FrameOS")
            await self.deployer.exec_command("sudo -n systemctl restart frameos.service")
            await self.deployer.exec_command("sudo -n systemctl status frameos.service")

    async def _run_post_deploy_cleanup_writes(self, *, post_deploy: dict[str, Any], boot_config: str) -> None:
        if post_deploy.get("low_memory_masks_apt_daily"):
            await self.deployer.exec_command(
                "sudo -n systemctl mask apt-daily-upgrade && "
                "sudo -n systemctl mask apt-daily && "
                "sudo -n systemctl disable apt-daily.service apt-daily.timer apt-daily-upgrade.timer apt-daily-upgrade.service"
            )

        reboot_schedule = post_deploy.get("reboot_schedule") or {}
        if reboot_schedule.get("needs_update"):
            # Normalised again at the write: this string lands in a root cron file.
            cron_schedule = normalize_reboot_crontab(reboot_schedule.get("crontab", "0 0 * * *"))
            reboot_command = reboot_schedule.get("command", "systemctl restart frameos.service")
            crontab = f"{cron_schedule} root {reboot_command}"
            await self._exec_host_root_command(
                f"printf '%s\\n' {shlex.quote(crontab)} > /etc/cron.d/frameos-reboot",
                fallback_command=f"printf '%s\\n' {shlex.quote(crontab)} | sudo -n tee /etc/cron.d/frameos-reboot",
            )
        elif reboot_schedule.get("needs_remove"):
            await self._exec_host_root_command(
                "rm -f /etc/cron.d/frameos-reboot",
                fallback_command="sudo -n rm -f /etc/cron.d/frameos-reboot",
            )

        for change in post_deploy.get("bootconfig_changes") or []:
            line = change.get("line")
            if not line:
                continue
            if change.get("action") == "remove":
                to_remove = str(line)
                await self._exec_host_root_command(
                    f'grep -q "^{to_remove}" {boot_config} && sed -i "/^{to_remove}/d" {boot_config}',
                    fallback_command=f'grep -q "^{to_remove}" {boot_config} && sudo -n sed -i "/^{to_remove}/d" {boot_config}',
                    raise_on_error=False,
                )
            elif change.get("action") == "add":
                if (await self.deployer.exec_command(f'grep -q "^{line}" {boot_config}', raise_on_error=False)) != 0:
                    await self._exec_host_root_command(
                        f"printf '%s\\n' {shlex.quote(str(line))} >> {boot_config}",
                        fallback_command=f"printf '%s\\n' {shlex.quote(str(line))} | sudo -n tee -a " + boot_config,
                        log_output=False,
                    )

        if post_deploy.get("disable_userconfig"):
            await self.deployer.exec_command("sudo -n systemctl disable userconfig || true")

        if post_deploy.get("disable_caddy_service"):
            await self.deployer.log(
                "stdout",
                f"{icon} Disabling the caddy.service an older FrameOS installed (HTTPS is served by the runtime now)",
            )
            await self.deployer.exec_command("sudo -n systemctl disable --now caddy.service", raise_on_error=False)

        setup_json_reset_path = setup_json_reset_file_path(self.frame)
        if setup_json_reset_path:
            await self._install_setup_json_reset_helper(setup_json_reset_path)
        else:
            await self._remove_setup_json_reset_helper()

    async def _install_setup_json_reset_helper(self, setup_json_reset_path: str) -> None:
        await self.deployer.log("stdout", f"{icon} Installing setup JSON reset helper")
        script_path = f"/srv/frameos/build/{SETUP_JSON_RESET_SCRIPT_NAME}"
        service_path = f"/srv/frameos/build/{SETUP_JSON_RESET_SERVICE_NAME}"
        await upload_file(
            self.deployer.db,
            self.deployer.redis,
            self.deployer.frame,
            script_path,
            render_setup_json_reset_script(setup_json_reset_path).encode("utf-8"),
        )
        await upload_file(
            self.deployer.db,
            self.deployer.redis,
            self.deployer.frame,
            service_path,
            render_setup_json_reset_service(
                setup_json_reset_path,
                script_path=SETUP_JSON_RESET_SCRIPT_PATH,
            ).encode("utf-8"),
        )
        await self._exec_host_root_command(
            f"install -m 755 {shlex.quote(script_path)} {shlex.quote(SETUP_JSON_RESET_SCRIPT_PATH)}",
            fallback_command=f"sudo -n install -m 755 {shlex.quote(script_path)} {shlex.quote(SETUP_JSON_RESET_SCRIPT_PATH)}",
        )
        await self._exec_host_root_command(
            f"install -m 644 {shlex.quote(service_path)} {shlex.quote(SETUP_JSON_RESET_SERVICE_PATH)}",
            fallback_command=f"sudo -n install -m 644 {shlex.quote(service_path)} {shlex.quote(SETUP_JSON_RESET_SERVICE_PATH)}",
        )
        await self.deployer.exec_command("sudo -n systemctl daemon-reload")
        await self.deployer.exec_command(f"sudo -n systemctl enable {SETUP_JSON_RESET_SERVICE_NAME}", raise_on_error=False)

    async def _remove_setup_json_reset_helper(self) -> None:
        status = await self.deployer.exec_command(
            "test -e /etc/systemd/system/frameos-firstboot-setup.service "
            "|| test -e /usr/local/bin/frameos-setup-reset.sh "
            "|| test -e /srv/frameos/build/frameos-firstboot-setup.service "
            "|| test -e /srv/frameos/build/frameos-setup-reset.sh",
            log_command=False,
            log_output=False,
            raise_on_error=False,
        )
        if status != 0:
            return

        await self.deployer.log("stdout", f"{icon} Removing setup JSON reset helper")
        await self.deployer.exec_command(
            f"if systemctl list-unit-files --type=service --no-legend {SETUP_JSON_RESET_SERVICE_NAME} "
            f"| grep -q '^{SETUP_JSON_RESET_SERVICE_NAME}'; then "
            f"sudo -n systemctl disable {SETUP_JSON_RESET_SERVICE_NAME}; "
            "fi",
            raise_on_error=False,
        )
        await self._exec_host_root_command(
            f"rm -f {shlex.quote(SETUP_JSON_RESET_SERVICE_PATH)} {shlex.quote(SETUP_JSON_RESET_SCRIPT_PATH)}",
            fallback_command=f"sudo -n rm -f {shlex.quote(SETUP_JSON_RESET_SERVICE_PATH)} {shlex.quote(SETUP_JSON_RESET_SCRIPT_PATH)}",
            raise_on_error=False,
        )
        await self.deployer.exec_command(
            f"rm -f /srv/frameos/build/{SETUP_JSON_RESET_SERVICE_NAME} /srv/frameos/build/{SETUP_JSON_RESET_SCRIPT_NAME}",
            raise_on_error=False,
        )

    async def _plan_post_deploy_cleanup(
        self, *, drivers: dict[str, Any], low_memory: bool, previous_frameos_version: str | None = None
    ) -> dict[str, Any]:
        boot_config = "/boot/config.txt"
        if await self._command_succeeds(
            "test -f /boot/config.txt && grep -Eq '^(kernel=Image|start_file=|fixup_file=)' /boot/config.txt"
        ):
            boot_config = "/boot/config.txt"
        elif await self.deployer.exec_command("test -f /boot/firmware/config.txt", raise_on_error=False) == 0:
            boot_config = "/boot/firmware/config.txt"

        i2c_needs_boot_config_line = False
        i2c_needs_runtime_enable = False
        if drivers.get("i2c"):
            i2c_needs_boot_config_line = not await self._command_succeeds(
                f'grep -q "^dtparam=i2c_vc=on$" {shlex.quote(boot_config)}'
            )
            i2c_needs_runtime_enable = await self._command_succeeds(
                'command -v raspi-config > /dev/null && sudo -n raspi-config nonint get_i2c | grep -q "1"'
            )

        spi_action = "unchanged"
        if drivers.get("spi") and await self._command_succeeds(
            'command -v raspi-config > /dev/null && sudo -n raspi-config nonint get_spi | grep -q "1"'
        ):
            spi_action = "enable"
        elif drivers.get("noSpi") and await self._command_succeeds(
            'command -v raspi-config > /dev/null && sudo -n raspi-config nonint get_spi | grep -q "0"'
        ):
            spi_action = "disable"

        low_memory_masks_apt_daily = False
        if low_memory and not _is_buildroot_frame(self.frame):
            apt_daily_masked = await self._command_succeeds("systemctl is-enabled apt-daily.service | grep -q masked")
            apt_daily_upgrade_masked = await self._command_succeeds(
                "systemctl is-enabled apt-daily-upgrade.service | grep -q masked"
            )
            low_memory_masks_apt_daily = not (apt_daily_masked and apt_daily_upgrade_masked)

        reboot_schedule: dict[str, Any] = {"enabled": False, "needs_update": False, "needs_remove": False}
        if self.frame.reboot and self.frame.reboot.get("enabled") == "true":
            cron_schedule = normalize_reboot_crontab(self.frame.reboot.get("crontab", "0 0 * * *"))
            reboot_type = self.frame.reboot.get("type")
            reboot_command = "/sbin/shutdown -r now" if reboot_type == "raspberry" else "systemctl restart frameos.service"
            desired_crontab = f"{cron_schedule} root {reboot_command}"
            reboot_schedule = {
                "enabled": True,
                "crontab": cron_schedule,
                "type": reboot_type,
                "command": reboot_command,
                "needs_update": not await self._command_succeeds(
                    f"test -f /etc/cron.d/frameos-reboot && grep -Fxq {shlex.quote(desired_crontab)} /etc/cron.d/frameos-reboot"
                ),
                "needs_remove": False,
            }
        else:
            reboot_schedule["needs_remove"] = await self._path_exists("/etc/cron.d/frameos-reboot")

        bootconfig_changes: list[dict[str, str]] = []
        for line in list((drivers.get("bootconfig").lines or [])) if drivers.get("bootconfig") else []:
            if line.startswith("#"):
                to_remove = line[1:]
                if await self._command_succeeds(f'grep -q "^{to_remove}" {shlex.quote(boot_config)}'):
                    bootconfig_changes.append({"action": "remove", "line": to_remove})
            elif not await self._command_succeeds(f'grep -q "^{line}" {shlex.quote(boot_config)}'):
                bootconfig_changes.append({"action": "add", "line": line})

        last_successful_deploy_at = getattr(self.frame, "last_successful_deploy_at", None)
        disable_userconfig = last_successful_deploy_at is None and await self._command_succeeds(
            "systemctl is-enabled userconfig >/dev/null 2>&1"
        )
        # Only a frame coming from a Caddy-era FrameOS (or one of unknown
        # version) is probed for a leftover caddy.service; see
        # LAST_CADDY_FRAMEOS_VERSION.
        disable_caddy_service = frame_may_still_run_caddy(previous_frameos_version) and await self._command_succeeds(
            "systemctl is-enabled caddy.service >/dev/null 2>&1 || systemctl is-active caddy.service >/dev/null 2>&1"
        )
        must_reboot = (
            bool(bootconfig_changes)
            or disable_userconfig
            or i2c_needs_boot_config_line
            or i2c_needs_runtime_enable
            or spi_action != "unchanged"
        )

        return {
            "boot_config_path": boot_config,
            "i2c": {
                "requested": bool(drivers.get("i2c")),
                "needs_boot_config_line": i2c_needs_boot_config_line,
                "needs_runtime_enable": i2c_needs_runtime_enable,
            },
            "spi_action": spi_action,
            "low_memory_masks_apt_daily": low_memory_masks_apt_daily,
            "reboot_schedule": reboot_schedule,
            "bootconfig_changes": bootconfig_changes,
            "disable_userconfig": disable_userconfig,
            "disable_caddy_service": disable_caddy_service,
            "final_action": "reboot" if must_reboot else "restart_frameos",
        }

    async def _plan_package(self, name: str, reason: str, run_after_install: str | None = None) -> PackagePlan:
        installed = await self._is_package_installed(name)
        return PackagePlan(name=name, reason=reason, installed=installed, run_after_install=run_after_install)

    async def _plan_package_alternatives(self, names: list[str], reason: str) -> PackageAlternativePlan:
        for name in names:
            if await self._is_package_installed(name):
                return PackageAlternativePlan(names=names, reason=reason, installed_package=name)
        return PackageAlternativePlan(names=names, reason=reason)

    async def _is_package_installed(self, name: str) -> bool:
        status = await self.deployer.exec_command(
            f"dpkg-query -W -f='${{Status}}' {shlex.quote(name)} 2>/dev/null | grep -q '^install ok installed$'",
            raise_on_error=False,
            log_command=False,
            log_output=False,
        )
        return status == 0

    async def _path_exists(self, path: str) -> bool:
        status = await self.deployer.exec_command(
            f"test -e {shlex.quote(path)}",
            raise_on_error=False,
            log_command=False,
            log_output=False,
        )
        return status == 0

    async def _command_succeeds(self, command: str) -> bool:
        status = await self.deployer.exec_command(
            command,
            raise_on_error=False,
            log_command=False,
            log_output=False,
        )
        return status == 0
