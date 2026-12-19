from __future__ import annotations

import hashlib
import tarfile
from pathlib import Path
from types import SimpleNamespace
from typing import cast

import pytest

from app.models.frame import Frame
from app.tasks._frame_deployer import FrameDeployer
from app.tasks.prebuilt_deps import PrebuiltEntry, resolve_prebuilt_target
from app.utils.build_executor import BuildExecutor, create_build_executor
from app.utils.cross_compile import CrossCompiler, TargetMetadata, pinned_quickjs
from app.utils.modal_sandbox import ModalSandboxConfig


def make_cross_compiler(
    tmp_path,
    monkeypatch: pytest.MonkeyPatch,
    *,
    component: str,
    version: str,
) -> CrossCompiler:
    monkeypatch.setenv("FRAMEOS_CROSS_CACHE", str(tmp_path / "cross-cache"))
    return CrossCompiler(
        db=None,
        redis=None,
        frame=SimpleNamespace(id=1),
        deployer=SimpleNamespace(build_id="build12345678"),
        target=TargetMetadata(arch="aarch64", distro="raspios", version="bookworm"),
        temp_dir=str(tmp_path / "tmp"),
        prebuilt_entry=PrebuiltEntry(
            target="debian-bookworm-arm64",
            versions={component: version},
            component_urls={component: f"https://example.invalid/{component}-{version}.tar.gz"},
            component_md5s={component: "deadbeef"},
        ),
    )


def write_component_payload(component: str, dest_dir, *, valid: bool) -> None:
    if component == "quickjs":
        (dest_dir / "include" / "quickjs").mkdir(parents=True, exist_ok=True)
        (dest_dir / "lib").mkdir(parents=True, exist_ok=True)
        if valid:
            (dest_dir / "include" / "quickjs" / "quickjs.h").write_text("// quickjs\n")
            (dest_dir / "include" / "quickjs" / "quickjs-libc.h").write_text("// quickjs libc\n")
            (dest_dir / "lib" / "libquickjs.a").write_bytes(b"!<arch>\n")
        return

    raise AssertionError(f"Unexpected component: {component}")


def test_resolve_prebuilt_target_maps_raspios_bullseye_arm64():
    assert resolve_prebuilt_target("raspios", "bullseye", "aarch64") == "debian-bullseye-arm64"


def test_resolve_prebuilt_target_maps_ubuntu_26_04_arm64():
    assert resolve_prebuilt_target("ubuntu", "26.04", "aarch64") == "ubuntu-26.04-arm64"


def test_resolve_prebuilt_target_maps_buildroot_pi_zero_2w_to_release_artifact():
    assert resolve_prebuilt_target("buildroot", "2025.02.13", "aarch64") == "debian-bookworm-arm64"


def test_cross_compiler_uses_buildroot_toolchain_base_for_buildroot_release(tmp_path, monkeypatch: pytest.MonkeyPatch):
    monkeypatch.setenv("FRAMEOS_CROSS_CACHE", str(tmp_path / "cross-cache"))
    compiler = CrossCompiler(
        db=None,
        redis=None,
        frame=SimpleNamespace(id=1),
        deployer=SimpleNamespace(build_id="build12345678"),
        target=TargetMetadata(arch="aarch64", distro="buildroot", version="2025.02.13"),
        temp_dir=str(tmp_path / "tmp"),
        prebuilt_entry=None,
    )

    assert compiler._docker_image() == "ubuntu:22.04"
    assert compiler._toolchain_image() == "frameos/frameos-cross-toolchain:ubuntu_22.04-linux_arm64-latest"


def test_cross_compiler_falls_back_from_invalid_detected_release(tmp_path, monkeypatch: pytest.MonkeyPatch):
    monkeypatch.setenv("FRAMEOS_CROSS_CACHE", str(tmp_path / "cross-cache"))
    compiler = CrossCompiler(
        db=None,
        redis=None,
        frame=SimpleNamespace(id=1),
        deployer=SimpleNamespace(build_id="build12345678"),
        target=TargetMetadata(arch="aarch64", distro="ubuntu", version="2025.02.13"),
        temp_dir=str(tmp_path / "tmp"),
        prebuilt_entry=None,
    )

    assert compiler._docker_image() == "ubuntu:26.04"


def test_cross_compiler_canonicalizes_ubuntu_codename(tmp_path, monkeypatch: pytest.MonkeyPatch):
    monkeypatch.setenv("FRAMEOS_CROSS_CACHE", str(tmp_path / "cross-cache"))
    compiler = CrossCompiler(
        db=None,
        redis=None,
        frame=SimpleNamespace(id=1),
        deployer=SimpleNamespace(build_id="build12345678"),
        target=TargetMetadata(arch="aarch64", distro="ubuntu", version="noble"),
        temp_dir=str(tmp_path / "tmp"),
        prebuilt_entry=None,
    )

    assert compiler._docker_image() == "ubuntu:24.04"


@pytest.mark.parametrize("arch", ["armhf", "armv7l", "armv7"])
def test_cross_compiler_turns_rtl_dce_off_for_armv7(tmp_path, monkeypatch: pytest.MonkeyPatch, arch: str):
    # gcc 14's RTL DCE leaves a Thumb-2 PIC load naming a deleted label, and
    # the assembler refuses the file (DEFAULT_FEATURE_CFLAGS).
    monkeypatch.setenv("FRAMEOS_CROSS_CACHE", str(tmp_path / "cross-cache"))
    monkeypatch.delenv("FRAMEOS_CROSS_FEATURE_CFLAGS", raising=False)
    compiler = CrossCompiler(
        db=None,
        redis=None,
        frame=cast(Frame, SimpleNamespace(id=1)),
        deployer=cast(FrameDeployer, SimpleNamespace(build_id="build12345678")),
        target=TargetMetadata(arch=arch, distro="debian", version="trixie"),
        temp_dir=str(tmp_path / "tmp"),
        prebuilt_entry=None,
    )

    assert compiler._cpu_feature_cflags() == ["-fno-dce"]


def test_cross_compiler_bakes_target_cross_packages_into_amd64_toolchain_image(
    tmp_path,
    monkeypatch: pytest.MonkeyPatch,
):
    monkeypatch.setenv("FRAMEOS_CROSS_CACHE", str(tmp_path / "cross-cache"))
    compiler = CrossCompiler(
        db=None,
        redis=None,
        frame=SimpleNamespace(id=1),
        deployer=SimpleNamespace(build_id="build12345678"),
        target=TargetMetadata(arch="aarch64", distro="raspios", version="bookworm"),
        temp_dir=str(tmp_path / "tmp"),
        prebuilt_entry=None,
    )

    dpkg_archs, packages = compiler._target_cross_toolchain_build_args("linux/amd64")

    assert dpkg_archs == "arm64 armhf"
    assert "gcc-aarch64-linux-gnu" in packages
    assert "libssl-dev:arm64" in packages
    assert "gcc-arm-linux-gnueabihf" in packages
    assert "libssl-dev:armhf" in packages
    assert compiler._target_cross_toolchain_build_args("linux/arm64") == ("", "")


@pytest.mark.asyncio
@pytest.mark.parametrize(
    ("component", "version"),
    [
        ("quickjs", "2026-06-04-quickts.5"),
    ],
)
async def test_ensure_prebuilt_component_refreshes_incomplete_cached_artifacts(
    tmp_path,
    monkeypatch: pytest.MonkeyPatch,
    component: str,
    version: str,
):
    compiler = make_cross_compiler(tmp_path, monkeypatch, component=component, version=version)
    dest_dir = compiler.prebuilt_dir / f"{component}-{version}"
    dest_dir.mkdir(parents=True, exist_ok=True)
    (dest_dir / ".build-info").write_text(
        f"{component}|{version}|https://example.invalid/{component}-{version}.tar.gz|deadbeef"
    )
    write_component_payload(component, dest_dir, valid=False)

    download_count = 0

    async def fake_download(_url: str, extract_dir, _expected_md5: str | None) -> None:
        nonlocal download_count
        download_count += 1
        write_component_payload(component, extract_dir, valid=True)

    monkeypatch.setattr(compiler, "_download_and_extract", fake_download)

    result = await compiler._ensure_prebuilt_component(component)

    assert result == dest_dir
    assert download_count == 1
    assert compiler._prebuilt_component_is_valid(component, dest_dir) is True


@pytest.mark.asyncio
async def test_ensure_prebuilt_component_skips_an_archive_it_cannot_verify(tmp_path, monkeypatch: pytest.MonkeyPatch):
    # A multipart R2 ETag ("<hex>-<parts>") is not the file's MD5, so with no
    # SHA-256 published there is nothing to verify the download against.
    compiler = make_cross_compiler(tmp_path, monkeypatch, component="quickjs", version="2026-06-04-quickts.5")
    assert compiler.prebuilt_entry is not None
    compiler.prebuilt_entry.component_md5s["quickjs"] = "8006fcb15aa0c7a23be4d22c3a0db01e-3"
    downloads = 0

    async def fake_download(_url: str, extract_dir, _component: str) -> None:
        nonlocal downloads
        downloads += 1
        write_component_payload("quickjs", extract_dir, valid=True)

    monkeypatch.setattr(compiler, "_download_and_extract", fake_download)

    assert await compiler._ensure_prebuilt_component("quickjs") is None
    assert downloads == 0


@pytest.mark.asyncio
async def test_ensure_prebuilt_component_rejects_invalid_download(tmp_path, monkeypatch: pytest.MonkeyPatch):
    compiler = make_cross_compiler(tmp_path, monkeypatch, component="quickjs", version="2026-06-04-quickts.5")
    dest_dir = compiler.prebuilt_dir / "quickjs-2026-06-04-quickts.5"

    async def fake_download(_url: str, extract_dir, _expected_md5: str | None) -> None:
        write_component_payload("quickjs", extract_dir, valid=False)

    monkeypatch.setattr(compiler, "_download_and_extract", fake_download)

    result = await compiler._ensure_prebuilt_component("quickjs")

    assert result is None
    assert dest_dir.exists() is False


@pytest.mark.asyncio
async def test_run_docker_build_prepares_quickjs_archive_before_linking(
    tmp_path,
    monkeypatch: pytest.MonkeyPatch,
):
    temp_dir = tmp_path / "tmp"
    build_dir = tmp_path / "build"
    temp_dir.mkdir()
    build_dir.mkdir()
    captured_script: dict[str, str] = {}

    compiler = CrossCompiler(
        db=None,
        redis=None,
        frame=SimpleNamespace(id=1),
        deployer=SimpleNamespace(build_id="build12345678"),
        target=TargetMetadata(arch="aarch64", distro="raspios", version="bullseye"),
        temp_dir=str(temp_dir),
        prebuilt_entry=None,
    )

    async def fake_ensure_toolchain_image() -> str:
        return "frameos-cross-test"

    async def fake_docker_run(**_kwargs):
        captured_script["content"] = (temp_dir / "frameos-cross-build.sh").read_text()
        return 0, "", ""

    monkeypatch.setattr(compiler, "_ensure_toolchain_image", fake_ensure_toolchain_image)
    compiler.executor = SimpleNamespace(docker_run=fake_docker_run)

    result = await compiler._run_docker_build(str(build_dir))

    script = captured_script["content"]
    assert result == str(build_dir / "frameos")
    assert "make -C quickjs clean" in script
    assert 'make -C quickjs libquickjs.a ${CC:+CC="$CC"}' in script  # for the target, not the container
    assert "Rebuilding QuickJS archive for target" not in script
    assert "Indexing QuickJS archive" not in script
    assert script.index("make -C quickjs libquickjs.a") < script.index("make -j\"$make_jobs\"")


@pytest.mark.asyncio
async def test_run_docker_build_armv6_avoids_poisoned_toolchain_paths(
    tmp_path,
    monkeypatch: pytest.MonkeyPatch,
):
    monkeypatch.setenv("FRAMEOS_CROSS_CACHE", str(tmp_path / "cross-cache"))
    temp_dir = tmp_path / "tmp"
    build_dir = tmp_path / "build"
    temp_dir.mkdir()
    build_dir.mkdir()
    captured_script: dict[str, str] = {}

    compiler = CrossCompiler(
        db=None,
        redis=None,
        frame=SimpleNamespace(id=1),
        deployer=SimpleNamespace(build_id="build12345678"),
        target=TargetMetadata(arch="armv6l", distro="debian", version="bookworm"),
        temp_dir=str(temp_dir),
        prebuilt_entry=None,
    )

    async def fake_ensure_toolchain_image() -> str:
        return "frameos-cross-test"

    async def fake_docker_run(**_kwargs):
        captured_script["content"] = (temp_dir / "frameos-cross-build.sh").read_text()
        return 0, "", ""

    monkeypatch.setattr(compiler, "_ensure_toolchain_image", fake_ensure_toolchain_image)
    compiler.executor = SimpleNamespace(docker_run=fake_docker_run)

    await compiler._run_docker_build(str(build_dir))

    script = captured_script["content"]
    # The Bootlin/Buildroot wrapper hard-errors on -I/-L paths under /usr, so
    # the Debian target headers/libs must go through the /opt symlink mirror.
    assert "-I/opt/frameos/debian-target/include/arm-linux-gnueabihf" in script
    assert "-I/opt/frameos/debian-target/include" in script
    assert "-L/opt/frameos/debian-target/lib/arm-linux-gnueabihf" in script
    assert "-I/usr/" not in script
    assert "-L/usr/" not in script
    assert 'ln -sfn /usr/include "$debian_mirror/include"' in script
    assert 'export STRIP="$toolchain_root/bin/arm-buildroot-linux-gnueabihf-strip"' in script
    # Debian lib stubs are filtered per-file: anything the toolchain sysroot
    # already provides (libc, libm, crt*.o, ...) must not be linked from
    # Debian, whose glibc is older than the toolchain's.
    assert '"$CC" -print-sysroot' in script
    assert 'if [ -e "$toolchain_sysroot/usr/lib/$name" ] || [ -e "$toolchain_sysroot/lib/$name" ]; then' in script
    assert 'ln -sfn "$lib" "$debian_stub_dir/$name"' in script


@pytest.mark.asyncio
@pytest.mark.parametrize("container_platform", [None, "linux/amd64"])
async def test_run_docker_build_cross_compiles_armhf_in_the_container_it_is_given(
    tmp_path,
    monkeypatch: pytest.MonkeyPatch,
    container_platform: str | None,
):
    # A release names an amd64 container for armhf. A backend building FrameOS
    # Remote for a frame names none and keeps the target's own.
    monkeypatch.setenv("FRAMEOS_CROSS_CACHE", str(tmp_path / "cross-cache"))
    temp_dir = tmp_path / "tmp"
    build_dir = tmp_path / "build"
    temp_dir.mkdir()
    build_dir.mkdir()
    captured: dict[str, str] = {}

    compiler = CrossCompiler(
        db=None,
        redis=None,
        frame=cast(Frame, SimpleNamespace(id=1)),
        deployer=cast(FrameDeployer, SimpleNamespace(build_id="build12345678")),
        target=TargetMetadata(
            arch="armhf",
            distro="debian",
            version="trixie",
            platform="linux/arm/v7",
            image="debian:trixie",
            container_platform=container_platform,
        ),
        temp_dir=str(temp_dir),
        prebuilt_entry=None,
    )

    async def fake_run(*_args, **_kwargs):
        return 0, "", ""

    async def fake_docker_run(**kwargs):
        captured["image"] = kwargs["image"]
        captured["platform"] = kwargs["platform"]
        captured["script"] = (temp_dir / "frameos-cross-build.sh").read_text()
        return 0, "", ""

    compiler.executor = cast(
        BuildExecutor,
        SimpleNamespace(run=fake_run, docker_run=fake_docker_run, uses_container_images_directly=False),
    )

    await compiler._run_docker_build(str(build_dir))

    if container_platform is None:
        assert captured["platform"] == "linux/arm/v7"
        assert ":debian_trixie-linux_arm_v7-" in captured["image"]
        assert "export CC=" not in captured["script"]
        assert "export STRIP=" not in captured["script"]
    else:
        assert captured["platform"] == "linux/amd64"
        assert ":debian_trixie-linux_amd64-" in captured["image"]
        assert "export CC=arm-linux-gnueabihf-gcc" in captured["script"]
        assert "export STRIP=arm-linux-gnueabihf-strip" in captured["script"]
        assert "-L/usr/lib/arm-linux-gnueabihf" in captured["script"]
    assert "-fno-dce" in captured["script"]


def write_source_tree(tmp_path, *, version: str) -> tuple[Path, Path, bytes]:
    """A FrameOS tree that pins `version`, a generated build directory that
    came with another QuickJS, and the source tarball the pin names."""
    tree = tmp_path / "tarball" / f"quickjs-{version}"
    tree.mkdir(parents=True)
    (tree / "VERSION").write_text(version + "\n")
    (tree / "Makefile").write_text("libquickjs.a:\n")
    (tree / "quickjs.h").write_text("// pinned\n")
    archive = tmp_path / "quickjs.tar.xz"
    with tarfile.open(archive, "w:xz") as tar:
        tar.add(tree, arcname=tree.name)
    payload = archive.read_bytes()
    source_dir, build_dir = tmp_path / "source", tmp_path / "build"
    for directory in (source_dir, build_dir):
        (directory / "quickjs").mkdir(parents=True)
        (directory / "quickjs" / "libquickjs.a").write_bytes(b"another version, for the host")
    (source_dir / "frameos.nimble").write_text(
        "const\n"
        f'  QuickjsVersion = "{version}"\n'
        f'  QuickjsSha256 = "{hashlib.sha256(payload).hexdigest()}"\n'
    )
    return source_dir, build_dir, payload


@pytest.mark.asyncio
async def test_a_prebuilt_quickjs_of_another_version_is_never_linked(tmp_path, monkeypatch: pytest.MonkeyPatch):
    # The manifest said quickts.2 after the pin had moved to quickts.4, and a
    # release would have linked quickts.2 without a word (2026-12-17).
    compiler = make_cross_compiler(tmp_path, monkeypatch, component="quickjs", version="1-old")
    source_dir, build_dir, payload = write_source_tree(tmp_path, version="2-pinned")
    fetched: list[str] = []

    async def fake_download(url: str, dest: Path) -> None:
        fetched.append(url)
        dest.write_bytes(payload)

    monkeypatch.setattr(compiler, "_download_file", fake_download)
    compiler.quickjs_pin = pinned_quickjs(source_dir)

    await compiler._prepare_prebuilt_components()
    await compiler._ensure_quickjs_sources(str(source_dir))
    await compiler._ensure_quickjs_in_build_dir(str(source_dir), build_dir)

    assert compiler.prebuilt_components == {}
    assert fetched == ["https://archive.frameos.net/source/vendor/quickjs-2-pinned.tar.xz"]
    assert (build_dir / "quickjs" / "VERSION").read_text().strip() == "2-pinned"
    assert not (build_dir / "quickjs" / "libquickjs.a").exists()  # made in the container, for the target


@pytest.mark.asyncio
async def test_quickjs_sources_of_another_checksum_are_refused(tmp_path, monkeypatch: pytest.MonkeyPatch):
    compiler = make_cross_compiler(tmp_path, monkeypatch, component="quickjs", version="1-old")
    source_dir, _, payload = write_source_tree(tmp_path, version="2-pinned")

    async def fake_download(_url: str, dest: Path) -> None:
        dest.write_bytes(payload + b"x")

    monkeypatch.setattr(compiler, "_download_file", fake_download)
    compiler.quickjs_pin = pinned_quickjs(source_dir)
    with pytest.raises(RuntimeError, match="frameos.nimble pins"):
        await compiler._ensure_quickjs_sources(str(source_dir))


def test_the_cross_build_reads_the_pin_of_this_checkout():
    pin = pinned_quickjs(Path(__file__).resolve().parents[4] / "frameos")
    assert pin is not None and pin[0].startswith("20")


@pytest.mark.asyncio
async def test_quickjs_preparation_is_quiet_on_success(tmp_path, monkeypatch: pytest.MonkeyPatch):
    monkeypatch.setenv("FRAMEOS_CROSS_CACHE", str(tmp_path / "cross-cache"))
    logs: list[tuple[str, str]] = []

    async def logger(level: str, message: str) -> None:
        logs.append((level, message))

    compiler = CrossCompiler(
        db=None,
        redis=None,
        frame=SimpleNamespace(id=1),
        deployer=SimpleNamespace(build_id="build12345678"),
        target=TargetMetadata(arch="aarch64", distro="raspios", version="bookworm"),
        temp_dir=str(tmp_path / "tmp"),
        prebuilt_entry=None,
        logger=logger,
    )
    prebuilt_dir = tmp_path / "prebuilt" / "quickjs-2026-06-04-quickts.5"
    source_dir = tmp_path / "source"
    build_dir = tmp_path / "build"
    prebuilt_dir.mkdir(parents=True)
    source_dir.mkdir()
    build_dir.mkdir()
    write_component_payload("quickjs", prebuilt_dir, valid=True)
    compiler.prebuilt_components["quickjs"] = prebuilt_dir

    await compiler._ensure_quickjs_sources(str(source_dir))
    await compiler._ensure_quickjs_in_build_dir(str(source_dir), build_dir)

    assert logs == []
    assert (source_dir / "quickjs" / "libquickjs.a").exists()
    assert (build_dir / "quickjs" / "libquickjs.a").exists()


@pytest.mark.asyncio
async def test_modal_toolchain_build_uses_amd64_image_with_target_cross_compiler(
    tmp_path, monkeypatch: pytest.MonkeyPatch
):
    temp_dir = tmp_path / "tmp"
    build_dir = tmp_path / "build"
    temp_dir.mkdir()
    build_dir.mkdir()
    calls: list[tuple[str, str]] = []
    synced_scripts: list[str] = []

    class FakeModalSandboxSession:
        def __init__(self, config, *, logger=None):
            self.config = config
            self.logger = logger

        async def __aenter__(self):
            calls.append(("image", self.config.image))
            calls.append(("resources", f"{self.config.cpu}:{self.config.memory}"))
            return self

        async def __aexit__(self, exc_type, exc, tb):
            return None

        async def mktemp_dir(self, prefix: str = "frameos-cross-") -> str:
            return "/tmp/frameos-cross-test"

        async def sync_dir_tarball(self, local_path: str, remote_path: str) -> None:
            calls.append(("sync", f"{local_path}->{remote_path}"))

        async def sync_dir_archive(self, archive_path: str, remote_path: str) -> None:
            calls.append(("sync-archive", f"{archive_path}->{remote_path}"))

        async def write_file(self, remote_path: str, content: str, mode: int = 0o644) -> None:
            calls.append(("write", remote_path))

        async def sync_file(self, local_path: str, remote_path: str) -> None:
            calls.append(("sync-file", f"{local_path}->{remote_path}"))
            if remote_path.endswith("/build.sh"):
                synced_scripts.append(Path(local_path).read_text())

        async def run(self, command: str, **kwargs):
            calls.append(("run", command))
            if "find drivers scenes" in command:
                return 0, "", ""
            return 0, "", ""

        async def download_file(self, remote_path: str, local_path: str) -> None:
            calls.append(("download", f"{remote_path}->{local_path}"))
            Path(local_path).write_text("binary")

        async def download_dir_tarball(self, remote_path: str, local_path: str) -> None:
            calls.append(("download-dir", f"{remote_path}->{local_path}"))
            Path(local_path).mkdir(parents=True, exist_ok=True)
            (Path(local_path) / "frameos").write_text("binary")

    compiler = CrossCompiler(
        db=None,
        redis=None,
        frame=SimpleNamespace(id=1),
        deployer=SimpleNamespace(build_id="build12345678"),
        target=TargetMetadata(arch="aarch64", distro="raspios", version="bookworm"),
        temp_dir=str(temp_dir),
        prebuilt_entry=None,
        build_host=ModalSandboxConfig(
            enabled=True,
            token_id="ak-test",
            token_secret="as-test",
            image="frameos/frameos:latest",
        ),
    )

    monkeypatch.setattr("app.utils.build_executor.ModalSandboxSession", FakeModalSandboxSession)
    compiler.executor = create_build_executor(
        compiler.build_host,
        db=None,
        redis=None,
        frame=compiler.frame,
        logger=None,
    )

    result = await compiler._run_docker_build(str(build_dir))

    assert result == str(build_dir / "frameos")
    image_calls = [value for kind, value in calls if kind == "image"]
    assert image_calls == ["frameos/frameos-cross-toolchain:debian_bookworm-linux_amd64-latest"]
    assert ("resources", "8.0:16384") in calls
    run_commands = [value for kind, value in calls if kind == "run"]
    assert any(
        "bash /tmp/frameos-cross/build.sh" in command
        for command in run_commands
    )
    assert len(synced_scripts) == 1
    assert "apt-get install -y --no-install-recommends gcc-aarch64-linux-gnu" in synced_scripts[0]
    assert "export CC=aarch64-linux-gnu-gcc" in synced_scripts[0]
