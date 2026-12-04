from __future__ import annotations

import importlib.util
import json
import shlex
import shutil
import sys
from importlib.machinery import SourceFileLoader
from pathlib import Path
from types import SimpleNamespace

import pytest


CROSS_PATH = Path(__file__).resolve().parents[3] / "bin" / "cross"


def load_cross_module():
    loader = SourceFileLoader("frameos_backend_bin_cross_test", str(CROSS_PATH))
    spec = importlib.util.spec_from_loader(loader.name, loader)
    assert spec is not None
    module = importlib.util.module_from_spec(spec)
    sys.modules[loader.name] = module
    loader.exec_module(module)
    return module


def test_repo_root_for_frameos_root_uses_parent_versions_file(tmp_path: Path):
    cross_module = load_cross_module()
    repo_root = tmp_path / "repo"
    frameos_root = repo_root / "frameos"
    frameos_root.mkdir(parents=True)
    (repo_root / "versions.json").write_text('{"frameos":"2026.6.2"}\n', encoding="utf-8")

    assert cross_module.repo_root_for_frameos_root(frameos_root) == repo_root


@pytest.mark.asyncio
async def test_generate_remote_build_dir_constructs_versioned_command(
    monkeypatch: pytest.MonkeyPatch,
    tmp_path: Path,
):
    cross_module = load_cross_module()
    repo_root = tmp_path / "repo"
    remote_source_dir = repo_root / "frameos" / "remote source"
    build_dir = tmp_path / "remote-build"
    nimbase = tmp_path / "nimbase.h"
    repo_root.mkdir()
    remote_source_dir.mkdir(parents=True)
    nimbase.write_text("// nimbase\n", encoding="utf-8")
    (repo_root / "versions.json").write_text('{"remote":"2026.5.14"}\n', encoding="utf-8")

    captured: dict[str, str] = {}

    class FakeDeployer:
        frame = SimpleNamespace(id=1)

        async def arch_to_nim_cpu(self, arch):
            assert arch == "aarch64"
            return "arm64"

    async def fake_exec_local_command(_db, _redis, _frame, command):
        captured["command"] = command
        (build_dir / "compile_frameos_remote.sh").write_text("#!/bin/sh\n", encoding="utf-8")
        return 0, "", ""

    monkeypatch.setattr(
        "backend.app.utils.local_exec.exec_local_command",
        fake_exec_local_command,
    )
    monkeypatch.setattr("backend.app.tasks.utils.find_nimbase_file", lambda _nim_path: str(nimbase))
    monkeypatch.setattr(
        "backend.app.tasks._frame_deployer.FrameDeployer._find_compile_script",
        staticmethod(
            lambda build_dir_arg, _name: str(Path(build_dir_arg) / "compile_frameos_remote.sh")
        ),
    )
    monkeypatch.setattr(
        "backend.app.tasks._frame_deployer.FrameDeployer._extract_compile_flags",
        staticmethod(lambda _script_path, _output_name: ("", "")),
    )
    monkeypatch.setattr(
        "backend.app.tasks._frame_deployer.FrameDeployer._write_c_makefile",
        staticmethod(
            lambda makefile_path, **_kwargs: Path(makefile_path).write_text(
                "all:\n",
                encoding="utf-8",
            )
        ),
    )

    await cross_module.generate_remote_build_dir(
        deployer=FakeDeployer(),
        remote_source_dir=remote_source_dir,
        build_dir=build_dir,
        arch="aarch64",
        nim_path="/opt/nim/bin/nim",
        repo_root=repo_root,
    )

    assert "--define:frameosRemoteVersion:2026.5.14" in captured["command"]
    assert shlex.quote(str(remote_source_dir)) in captured["command"]
    assert (build_dir / "nimbase.h").read_text(encoding="utf-8") == "// nimbase\n"
    assert (build_dir / "Makefile").exists()


@pytest.mark.asyncio
async def test_build_release_target_uses_runtime_filtered_driver_catalog(
    monkeypatch: pytest.MonkeyPatch,
    tmp_path: Path,
):
    cross_module = load_cross_module()
    monkeypatch.setenv("FRAMEOS_CROSS_CACHE", str(tmp_path / "cross-cache"))

    class FakeFrameDeployer:
        archive_calls = 0

        def __init__(self, db, redis, frame, nim_path, temp_dir):
            self.db = db
            self.redis = redis
            self.frame = frame
            self.nim_path = nim_path
            self.temp_dir = temp_dir
            self.build_id = "release12345"
            self.modifications_kwargs = None

        async def log(self, *_args, **_kwargs):
            return None

        def create_local_source_folder(self, temp_dir, source_root=None):
            source_dir = Path(temp_dir) / "frameos"
            (source_dir / "remote").mkdir(parents=True)
            (source_dir / "src" / "drivers" / "waveshare").mkdir(parents=True)
            (source_dir / "src" / "drivers" / "shared").mkdir(parents=True)
            (source_dir / "src" / "drivers" / "waveshare" / "waveshare.nim").write_text(
                "import drivers/waveshare/driver as waveshareDriver\n",
                encoding="utf-8",
            )
            shutil.copy2(
                Path(source_root).parent / "versions.json",
                Path(temp_dir) / "versions.json",
            )
            return str(source_dir)

        async def make_local_modifications(self, source_dir, **kwargs):
            self.modifications_kwargs = kwargs

        async def create_local_build_archive(self, build_dir, source_dir, arch, **kwargs):
            FakeFrameDeployer.archive_calls += 1
            Path(build_dir).mkdir(parents=True, exist_ok=True)
            (Path(build_dir) / "compile_frameos.sh").write_text("#!/bin/sh\n", encoding="utf-8")
            (Path(build_dir) / "Makefile").write_text("all:\n", encoding="utf-8")
            driver_dir = Path(build_dir) / "drivers" / "httpUpload"
            driver_dir.mkdir(parents=True)
            (driver_dir / "compile_httpUpload.sh").write_text("#!/bin/sh\n", encoding="utf-8")
            (driver_dir / "Makefile").write_text("all:\n", encoding="utf-8")
            return str(Path(self.temp_dir) / "build_release12345.tar.gz")

        @staticmethod
        def driver_library_paths(build_dir, _drivers):
            return [str(Path(build_dir) / "drivers" / "httpUpload" / "httpUpload.so")]

        @staticmethod
        def driver_library_names(_drivers):
            return ["httpUpload.so"]

    class FakeCrossCompiler:
        build_calls = 0

        def __init__(self, **kwargs):
            self.kwargs = kwargs

        async def build(self, _source_dir):
            FakeCrossCompiler.build_calls += 1
            build_dir = Path(self.kwargs["build_dir"])
            output_name = self.kwargs.get("output_name", "frameos")
            binary_path = build_dir / output_name
            binary_path.write_bytes(b"release-remote" if output_name == "frameos_remote" else b"release-frameos")
            if output_name == "frameos":
                driver_path = build_dir / "drivers" / "httpUpload" / "httpUpload.so"
                driver_path.parent.mkdir(parents=True, exist_ok=True)
                driver_path.write_bytes(b"driver")
            return str(binary_path)

    async def fake_resolve_prebuilt_entry(**_kwargs):
        return None, None

    async def fake_generate_remote_build_dir(**kwargs):
        assert kwargs["repo_root"] == repo_root
        build_dir = Path(kwargs["build_dir"])
        build_dir.mkdir(parents=True, exist_ok=True)
        (build_dir / "compile_frameos_remote.sh").write_text("#!/bin/sh\n", encoding="utf-8")
        (build_dir / "Makefile").write_text("all:\n", encoding="utf-8")

    monkeypatch.setattr("backend.app.tasks._frame_deployer.FrameDeployer", FakeFrameDeployer)
    monkeypatch.setattr("backend.app.tasks.utils.find_nim_v2", lambda: "/tmp/nim")
    monkeypatch.setattr("backend.app.tasks.prebuilt_deps.resolve_prebuilt_entry", fake_resolve_prebuilt_entry)
    monkeypatch.setattr("backend.app.utils.cross_compile.CrossCompiler", FakeCrossCompiler)
    monkeypatch.setattr(cross_module, "generate_remote_build_dir", fake_generate_remote_build_dir)
    monkeypatch.setattr(
        "app.codegen.release_drivers_nim.release_driver_specs",
        lambda: {
            "httpUpload": SimpleNamespace(
                name="httpUpload",
                variant=None,
                import_path="httpUpload/httpUpload",
                vendor_folder=None,
                can_render=True,
                can_png=False,
                can_turn_on_off=False,
                link_flags=(),
            )
        },
    )
    monkeypatch.setattr("app.codegen.release_drivers_nim.write_release_shared_drivers_nim", lambda _drivers: "release drivers")
    monkeypatch.setattr("app.codegen.release_drivers_nim.write_release_waveshare_driver_modules", lambda *_args: None)
    monkeypatch.setattr("app.codegen.release_drivers_nim.write_release_driver_libraries", lambda *_args: None)

    repo_root = tmp_path / "repo"
    frameos_root = repo_root / "frameos"
    artifacts_dir = tmp_path / "artifacts"
    frameos_root.mkdir(parents=True)
    expected_versions = {
        "frameos": "2026.5.15+frameos",
        "remote": "2026.5.16+remote",
        "docker": "2026.5.16+docker",
    }
    (repo_root / "versions.json").write_text(json.dumps(expected_versions) + "\n", encoding="utf-8")

    destination = await cross_module.build_release_target("debian-trixie-amd64", frameos_root, artifacts_dir)

    assert destination.read_bytes() == b"release-frameos"
    assert (
        artifacts_dir
        / "debian-trixie-amd64"
        / "drivers"
        / "httpUpload.so"
    ).read_bytes() == b"driver"
    assert (artifacts_dir / "debian-trixie-amd64" / "frameos_remote").read_bytes() == b"release-remote"
    metadata = json.loads((artifacts_dir / "debian-trixie-amd64" / "metadata.json").read_text(encoding="utf-8"))
    assert metadata["release_artifact"] is True
    assert metadata["driver_registry"] == "runtime-filtered"
    assert metadata["driver_libraries"] == ["httpUpload.so"]
    assert metadata["remote_binary"] == "frameos_remote"
    assert metadata["input_hash"]
    versions = json.loads((artifacts_dir / "debian-trixie-amd64" / "versions.json").read_text(encoding="utf-8"))
    assert versions == expected_versions
    assert FakeFrameDeployer.archive_calls == 1
    assert FakeCrossCompiler.build_calls == 2

    shutil.rmtree(artifacts_dir / "debian-trixie-amd64")
    restored_destination = await cross_module.build_release_target(
        "debian-trixie-amd64",
        frameos_root,
        artifacts_dir,
    )

    assert restored_destination.read_bytes() == b"release-frameos"
    assert (artifacts_dir / "debian-trixie-amd64" / "versions.json").is_file()
    assert FakeFrameDeployer.archive_calls == 1
    assert FakeCrossCompiler.build_calls == 2

    # Narrowed to one frame's needs (the SSH deploy E2E): no FrameOS Remote,
    # and never the whole release from the artifact cache, nor into it.
    narrow_dir = tmp_path / "narrow"
    narrowed = await cross_module.build_release_target(
        "debian-trixie-amd64",
        frameos_root,
        narrow_dir,
        drivers=["httpUpload"],
        with_remote=False,
    )
    assert narrowed.read_bytes() == b"release-frameos"
    assert not (narrow_dir / "debian-trixie-amd64" / "frameos_remote").exists()
    narrow_metadata = json.loads((narrow_dir / "debian-trixie-amd64" / "metadata.json").read_text(encoding="utf-8"))
    assert narrow_metadata["remote_binary"] is None
    assert FakeCrossCompiler.build_calls == 2  # the runtime's compiled outputs are reused
    with pytest.raises(RuntimeError, match="Not release drivers: nope"):
        await cross_module.build_release_target(
            "debian-trixie-amd64", frameos_root, narrow_dir, drivers=["nope"], with_remote=False
        )
    # The whole release still comes back whole.
    shutil.rmtree(artifacts_dir / "debian-trixie-amd64")
    await cross_module.build_release_target("debian-trixie-amd64", frameos_root, artifacts_dir)
    assert (artifacts_dir / "debian-trixie-amd64" / "frameos_remote").read_bytes() == b"release-remote"


def test_compute_release_input_hash_tracks_source_and_target(tmp_path: Path):
    cross_module = load_cross_module()
    input_root = tmp_path / "input"
    (input_root / "frameos" / "src").mkdir(parents=True)
    source = input_root / "frameos" / "src" / "frameos.nim"
    source.write_text("echo 1\n", encoding="utf-8")

    target = cross_module.TARGET_MAP["debian-trixie-amd64"]
    first_hash = cross_module.compute_release_input_hash(
        slug=target.slug,
        target=target,
        input_root=input_root,
        nim_path="/nix/store/nim-2.2.4/bin/nim",
        driver_library_names=["httpUpload.so"],
    )
    source.write_text("echo 2\n", encoding="utf-8")
    second_hash = cross_module.compute_release_input_hash(
        slug=target.slug,
        target=target,
        input_root=input_root,
        nim_path="/nix/store/nim-2.2.4/bin/nim",
        driver_library_names=["httpUpload.so"],
    )
    arm_target = cross_module.TARGET_MAP["debian-trixie-arm64"]
    arm_hash = cross_module.compute_release_input_hash(
        slug=arm_target.slug,
        target=arm_target,
        input_root=input_root,
        nim_path="/nix/store/nim-2.2.4/bin/nim",
        driver_library_names=["httpUpload.so"],
    )

    assert first_hash != second_hash
    assert second_hash != arm_hash


def test_cross_builds_releases_only():
    # Compiled scenes and per-frame builds were removed in 2026.12.0: the
    # release is the one build left.
    cross_module = load_cross_module()
    args = cross_module.parse_args(["release", "--target", "debian-trixie-amd64"])
    assert args.command == "release"
    assert args.targets == ["debian-trixie-amd64"]
    with pytest.raises(SystemExit):
        cross_module.parse_args(["build", "--target", "debian-trixie-amd64"])
    assert not hasattr(cross_module, "build_target")
