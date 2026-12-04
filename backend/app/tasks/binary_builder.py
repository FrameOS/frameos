"""The FrameOS binary a full deploy installs: always the published release.

Until FrameOS 2026.12.0 a frame with compiled scenes, the `static`
installation mode or a distro outside the release matrix got a per-frame
source build here (cross-compiled or on the device). That path is gone with
compiled scenes (docs/convergence-todo.md): a frame gets the release tarball
for its distro and architecture, its binary and the driver libraries it
needs, or no full deploy at all (the plan says why: upgrade the OS).
"""
from __future__ import annotations

import os
from dataclasses import dataclass
from pathlib import Path
from typing import Awaitable, Callable

from arq import ArqRedis as Redis
from sqlalchemy.orm import Session

from app.models.frame import Frame
from app.models.log import new_log as log
from app.tasks._frame_deployer import FrameDeployer
from app.tasks.precompiled_frameos import (
    download_precompiled_frameos_release,
    precompiled_frameos_release_url,
)
from app.tasks.prebuilt_deps import resolve_prebuilt_target
from app.utils.cross_compile import TargetMetadata
from app.utils.release_targets import precompiled_release_published, release_distro_summary


LogFn = Callable[[str, str], Awaitable[None]]
DEFAULT_BUILD_LOG = "frameos-build.log"
icon = "🔶"


@dataclass(slots=True)
class FrameBinaryPlan:
    build_id: str
    target: TargetMetadata
    prebuilt_target: str | None
    will_attempt_precompiled: bool = False
    precompiled_release_url: str | None = None
    # Why there is no release for this frame (`will_attempt_precompiled`
    # false): the full deploy refuses with it.
    precompiled_skip_reason: str | None = None

    @property
    def build_kind(self) -> str:
        """Recorded in `last_successful_deploy`. Only `precompiled` since
        2026.12.0 (`cross` and `on_device` were the source builds)."""
        return "precompiled"

    def to_dict(self) -> dict[str, object]:
        return {
            "build_id": self.build_id,
            "target": {
                "arch": self.target.arch,
                "distro": self.target.distro,
                "version": self.target.version,
            },
            "prebuilt_target": self.prebuilt_target,
            "will_attempt_precompiled": self.will_attempt_precompiled,
            "precompiled_release_url": self.precompiled_release_url,
            "precompiled_skip_reason": self.precompiled_skip_reason,
            "build_kind": self.build_kind,
        }


@dataclass(slots=True)
class FrameBinaryBuildResult:
    build_id: str
    target: TargetMetadata
    build_dir: str
    archive_path: str
    binary_path: str | None
    driver_library_paths: list[str]
    driver_library_names: list[str]
    prebuilt_target: str | None
    log_path: str | None


def create_build_folder(temp_dir: str, build_id: str) -> str:
    build_dir = os.path.join(temp_dir, f"build_{build_id}")
    os.makedirs(build_dir, exist_ok=True)
    return build_dir


def no_release_reason(target: TargetMetadata, prebuilt_target: str | None) -> str | None:
    """Why no FrameOS release fits this target, or None when one does."""
    if not prebuilt_target:
        return (
            f"no FrameOS release is published for {target.distro} {target.version} on {target.arch} "
            f"(releases cover {release_distro_summary()})"
        )
    if not precompiled_release_published(prebuilt_target):
        # The distro resolves to a slug, but the release matrix has no tarball
        # for it (Raspberry Pi OS bullseye, say). A newer distro's build is
        # not a substitute: it wants a newer glibc than the device has.
        return (
            f"no FrameOS release is published for {prebuilt_target} "
            f"(releases cover {release_distro_summary()})"
        )
    if not precompiled_frameos_release_url(prebuilt_target):
        return "no FrameOS release URL could be made for this backend's version"
    return None


def full_deploy_unavailable_message(reason: str) -> str:
    """What the deploy plan and log say when there is no release to install."""
    return (
        f"Full deploy unavailable: {reason}. FrameOS no longer builds a binary per frame (since 2026.12.0); "
        "upgrade the frame's OS to one a release covers (Debian / Raspberry Pi OS: bookworm or newer) to install FrameOS. "
        "Fast deploys (scenes and settings) keep working on the FrameOS the frame runs."
    )


class FrameBinaryBuilder:
    def __init__(
        self,
        *,
        db: Session | None,
        redis: Redis | None,
        frame: Frame,
        deployer: FrameDeployer,
        temp_dir: str,
        logger: LogFn | None = None,
    ) -> None:
        self.db = db
        self.redis = redis
        self.frame = frame
        self.deployer = deployer
        self.temp_dir = temp_dir
        self.log_path = Path(temp_dir) / DEFAULT_BUILD_LOG
        self.logger = logger

    async def plan_build(self, *, target_override: TargetMetadata | None = None) -> FrameBinaryPlan:
        target = target_override or await self._detect_target()
        prebuilt_target = resolve_prebuilt_target(target.distro or "", target.version or "", target.arch or "")
        reason = no_release_reason(target, prebuilt_target)
        return FrameBinaryPlan(
            build_id=self.deployer.build_id,
            target=target,
            prebuilt_target=prebuilt_target,
            will_attempt_precompiled=reason is None,
            precompiled_release_url=precompiled_frameos_release_url(prebuilt_target) if reason is None and prebuilt_target else None,
            precompiled_skip_reason=reason,
        )

    async def build(
        self,
        plan: FrameBinaryPlan,
        *,
        precompiled_install_all_drivers: bool = False,
    ) -> FrameBinaryBuildResult:
        if not plan.will_attempt_precompiled or not plan.prebuilt_target:
            raise RuntimeError(full_deploy_unavailable_message(plan.precompiled_skip_reason or "no FrameOS release fits this frame"))
        build_dir = create_build_folder(self.temp_dir, self.deployer.build_id)
        await self._log("stdout", f"{icon} Using the FrameOS release")
        result = await download_precompiled_frameos_release(
            frame=self.frame,
            target=plan.prebuilt_target,
            build_dir=build_dir,
            temp_dir=self.temp_dir,
            build_id=self.deployer.build_id,
            logger=self._log,
            install_all_drivers=precompiled_install_all_drivers,
        )
        release_action = "Using cached" if result.cache_hit else "Downloaded"
        await self._log("stdout", f"{icon} {release_action} FrameOS release: {result.release_url}")
        return FrameBinaryBuildResult(
            build_id=self.deployer.build_id,
            target=plan.target,
            build_dir=build_dir,
            archive_path=result.archive_path,
            binary_path=result.binary_path,
            driver_library_paths=result.driver_library_paths,
            driver_library_names=result.driver_library_names,
            prebuilt_target=plan.prebuilt_target,
            log_path=str(self.log_path) if self.log_path.exists() else None,
        )

    async def _detect_target(self) -> TargetMetadata:
        arch = await self.deployer.get_cpu_architecture()
        distro = await self.deployer.get_distro()
        distro_version = await self.deployer.get_distro_version()
        await self._log(
            "stdout",
            f"{icon} Detected distro: {distro} ({distro_version}), architecture: {arch}",
        )
        return TargetMetadata(arch=arch, distro=distro, version=distro_version)

    async def _log(self, level: str, message: str) -> None:
        with self.log_path.open("a", encoding="utf-8") as fh:
            fh.write(f"[{level}] {message}\n")
        if self.logger:
            await self.logger(level, message)
            return
        if self.db and self.redis:
            await log(self.db, self.redis, int(self.frame.id), level, message)
