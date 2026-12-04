from __future__ import annotations

import os
from types import SimpleNamespace

import pytest

from app.tasks.binary_builder import FrameBinaryBuilder, FrameBinaryPlan
from app.tasks.precompiled_frameos import PrecompiledFrameOSResult
from app.utils.cross_compile import TargetMetadata


class FakeDeployer:
    build_id = "build12345678"

    async def get_cpu_architecture(self) -> str:
        return "aarch64"

    async def get_distro(self) -> str:
        return "raspios"

    async def get_distro_version(self) -> str:
        return "trixie"


def _builder(tmp_path, logger=None) -> FrameBinaryBuilder:
    return FrameBinaryBuilder(
        db=None,
        redis=None,
        frame=SimpleNamespace(device="framebuffer", gpio_buttons=[], scenes=[]),
        deployer=FakeDeployer(),
        temp_dir=str(tmp_path),
        logger=logger,
    )


@pytest.mark.asyncio
async def test_plan_build_installs_the_release(tmp_path):
    plan = await _builder(tmp_path).plan_build()

    assert plan.target.distro == "raspios"
    assert plan.prebuilt_target == "debian-trixie-arm64"
    assert plan.will_attempt_precompiled is True
    assert plan.precompiled_release_url and plan.precompiled_release_url.endswith("-debian-trixie-arm64.tar.gz")
    assert plan.precompiled_skip_reason is None
    assert plan.build_kind == "precompiled"
    # What the deploy drawer reads: nothing of a source build is left.
    assert set(plan.to_dict()) == {
        "build_id",
        "target",
        "prebuilt_target",
        "will_attempt_precompiled",
        "precompiled_release_url",
        "precompiled_skip_reason",
        "build_kind",
    }


@pytest.mark.asyncio
async def test_plan_build_has_no_release_for_bullseye(tmp_path):
    # Raspberry Pi OS bullseye resolves to a target slug but the release
    # matrix stops at bookworm, and the bookworm binary wants glibc 2.34+
    # (bullseye ships 2.31). Nothing builds one from source any more.
    plan = await _builder(tmp_path).plan_build(
        target_override=TargetMetadata(arch="aarch64", distro="raspios", version="bullseye")
    )

    assert plan.will_attempt_precompiled is False
    assert plan.prebuilt_target == "debian-bullseye-arm64"
    assert plan.precompiled_release_url is None
    assert plan.precompiled_skip_reason == (
        "no FrameOS release is published for debian-bullseye-arm64 "
        "(releases cover debian bookworm/trixie, ubuntu 24.04/26.04)"
    )


@pytest.mark.asyncio
async def test_plan_build_has_no_release_for_an_unknown_distro(tmp_path):
    plan = await _builder(tmp_path).plan_build(
        target_override=TargetMetadata(arch="aarch64", distro="fedora", version="41")
    )
    assert plan.will_attempt_precompiled is False
    assert plan.prebuilt_target is None
    assert plan.precompiled_skip_reason


@pytest.mark.asyncio
async def test_build_refuses_without_a_release(tmp_path):
    plan = FrameBinaryPlan(
        build_id="build12345678",
        target=TargetMetadata(arch="aarch64", distro="raspios", version="bullseye"),
        prebuilt_target="debian-bullseye-arm64",
        will_attempt_precompiled=False,
        precompiled_skip_reason="no FrameOS release is published for debian-bullseye-arm64",
    )
    with pytest.raises(RuntimeError, match="Full deploy unavailable: no FrameOS release is published"):
        await _builder(tmp_path).build(plan)


@pytest.mark.asyncio
async def test_build_uses_the_release(monkeypatch: pytest.MonkeyPatch, tmp_path):
    seen: dict = {}

    async def fake_download_precompiled_frameos_release(**kwargs):
        seen.update(kwargs)
        build_dir = kwargs["build_dir"]
        binary_path = f"{build_dir}/frameos"
        driver_path = f"{build_dir}/drivers/frameBuffer.so"
        archive_path = f"{build_dir}.tar.gz"
        os.makedirs(f"{build_dir}/drivers", exist_ok=True)
        for path, body in ((binary_path, b"frameos"), (driver_path, b"driver"), (archive_path, b"archive")):
            with open(path, "wb") as fh:
                fh.write(body)
        return PrecompiledFrameOSResult(
            release_url="https://example.test/frameos.tar.gz",
            binary_path=binary_path,
            driver_library_paths=[driver_path],
            driver_library_names=["frameBuffer.so"],
            vendor_folders=[],
            archive_path=archive_path,
        )

    monkeypatch.setattr(
        "app.tasks.binary_builder.download_precompiled_frameos_release",
        fake_download_precompiled_frameos_release,
    )
    logs: list[tuple[str, str]] = []

    async def capture_log(level: str, message: str) -> None:
        logs.append((level, message))

    plan = FrameBinaryPlan(
        build_id="build12345678",
        target=TargetMetadata(arch="aarch64", distro="debian", version="trixie"),
        prebuilt_target="debian-trixie-arm64",
        will_attempt_precompiled=True,
        precompiled_release_url="https://example.test/frameos.tar.gz",
    )

    result = await _builder(tmp_path, capture_log).build(plan, precompiled_install_all_drivers=True)

    assert seen["target"] == "debian-trixie-arm64"
    assert seen["install_all_drivers"] is True
    assert result.binary_path and result.binary_path.endswith("/frameos")
    assert result.driver_library_names == ["frameBuffer.so"]
    assert result.prebuilt_target == "debian-trixie-arm64"
    assert any("Downloaded FrameOS release" in message for _level, message in logs)
