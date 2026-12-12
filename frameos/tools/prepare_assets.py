#!/usr/bin/env python3
from __future__ import annotations

import hashlib
import json
import os
import shutil
import subprocess
import sys
import tempfile
from dataclasses import dataclass
from pathlib import Path


MANIFEST_VERSION = 1
MANIFEST_PATH = Path("assets/compiled/.manifest.json")

FRONTEND_OUTPUTS = (
    Path("assets/compiled/frame_web/index.html"),
    Path("assets/compiled/frame_web/static/main.js"),
    Path("assets/compiled/frame_web/static/main.css"),
)

MODULE_OUTPUTS = (
    Path("src/assets/apps.nim"),
    Path("src/assets/web.nim"),
    Path("src/assets/frame_web.nim"),
    Path("src/assets/fonts.nim"),
    Path("src/assets/repo_scenes.nim"),
    Path("src/assets/tz_aliases.nim"),
    Path("src/assets/graph_to_app.nim"),
)

MODULE_SOURCE_FILES = (
    Path("assets/compiled/web/control.html"),
    Path("assets/compiled/fonts/Ubuntu-Regular.fosf"),
    Path("assets/compiled/tz/timezone_aliases.json"),
    Path("../repo/scenes"),
    # The converter a frame runs on its own stored graphs
    # (src/frameos/graph_to_app.nim): the planes' file, never a copy of it.
    Path("../frontend/src/utils/sceneGraphToApp.ts"),
    Path("tools/generate_apps_asset_nim.py"),
    Path("tools/generate_compressed_asset_nim.py"),
    Path("tools/prepare_assets.py"),
    Path("tools/repo_scenes.py"),
)

REPO_ROOT_FILES = (
    Path("package.json"),
    Path("pnpm-workspace.yaml"),
    Path("pnpm-lock.yaml"),
    Path("frontend/package.json"),
    Path("versions.json"),
)

FRONTEND_REQUIRED_SOURCE_FILES = (
    Path("frontend/build.mjs"),
    Path("frontend/package.json"),
    Path("frontend/postcss.config.js"),
    Path("frontend/src"),
    Path("frontend/tailwind.config.js"),
    Path("frontend/tsconfig.dev.json"),
    Path("frontend/tsconfig.json"),
    Path("../frontend/package.json"),
    Path("../frontend/public"),
    Path("../frontend/schema"),
    Path("../frontend/scripts/generateRepoApps.mjs"),
    Path("../frontend/src"),
    *[Path("..") / entry for entry in REPO_ROOT_FILES],
)

FRONTEND_OPTIONAL_SOURCE_FILES = (
    Path("../repo/apps"),
)

FRONTEND_SOURCE_FILES = (
    *FRONTEND_REQUIRED_SOURCE_FILES,
    *FRONTEND_OPTIONAL_SOURCE_FILES,
)


@dataclass(frozen=True)
class AssetsManifest:
    version: int
    frontend_hash: str
    modules_hash: str


@dataclass(frozen=True)
class AssetPreparationResult:
    rebuilt_frontend: bool
    regenerated_modules: bool
    manifest_path: Path


def frontend_command_env() -> dict[str, str]:
    env = os.environ.copy()
    env.pop("DEBUG", None)
    return env


def run_command(
    command: list[str],
    *,
    cwd: Path,
    quiet: bool = False,
    env: dict[str, str] | None = None,
) -> None:
    if not quiet:
        subprocess.run(command, cwd=cwd, env=env, check=True)
        return

    result = subprocess.run(
        command,
        cwd=cwd,
        env=env,
        capture_output=True,
        text=True,
        check=False,
    )
    if result.returncode == 0:
        return

    if result.stdout:
        print(result.stdout, end="")
    if result.stderr:
        print(result.stderr, end="", file=sys.stderr)
    raise subprocess.CalledProcessError(
        result.returncode,
        command,
        output=result.stdout,
        stderr=result.stderr,
    )


def iter_files(path: Path) -> list[Path]:
    if not path.exists():
        return []
    if path.is_file():
        return [path]
    return sorted(candidate for candidate in path.rglob("*") if candidate.is_file())


def hash_inputs(root: Path, entries: list[Path]) -> str:
    digest = hashlib.sha256()
    seen: set[Path] = set()

    for entry in entries:
        abs_entry = (root / entry).resolve()
        rel_entry = entry.as_posix()
        if not abs_entry.exists():
            digest.update(f"missing:{rel_entry}\n".encode("utf-8"))
            continue

        if abs_entry.is_file():
            files_with_labels = [(abs_entry, rel_entry)]
        else:
            files = iter_files(abs_entry)
            files_with_labels = [
                (
                    file_path,
                    f"{rel_entry}/{file_path.relative_to(abs_entry).as_posix()}",
                )
                for file_path in files
            ]

        if not files_with_labels:
            digest.update(f"empty:{rel_entry}\n".encode("utf-8"))
            continue

        for file_path, rel_path in files_with_labels:
            if file_path in seen:
                continue
            seen.add(file_path)
            digest.update(f"path:{rel_path}\n".encode("utf-8"))
            digest.update(file_path.read_bytes())
            digest.update(b"\n")

    return digest.hexdigest()


def hash_frontend_inputs(project_root: Path) -> str:
    return hash_inputs(project_root, list(FRONTEND_SOURCE_FILES))


def missing_frontend_inputs(project_root: Path) -> list[Path]:
    return [entry for entry in FRONTEND_REQUIRED_SOURCE_FILES if not (project_root / entry).exists()]


def iter_app_config_entries(project_root: Path) -> list[Path]:
    apps_root = project_root / "src" / "apps"
    if not apps_root.exists():
        return []
    return sorted(config.relative_to(project_root) for config in apps_root.rglob("config.json"))


def hash_module_inputs(project_root: Path) -> str:
    entries = [
        *MODULE_SOURCE_FILES,
        Path("assets/compiled/frame_web"),
        *iter_app_config_entries(project_root),
    ]
    return hash_inputs(project_root, entries)


def frontend_outputs_exist(project_root: Path) -> bool:
    return all((project_root / output).is_file() for output in FRONTEND_OUTPUTS)


def module_outputs_exist(project_root: Path) -> bool:
    return all((project_root / output).is_file() for output in MODULE_OUTPUTS)


def load_manifest(project_root: Path) -> AssetsManifest | None:
    manifest_path = project_root / MANIFEST_PATH
    if not manifest_path.is_file():
        return None

    try:
        data = json.loads(manifest_path.read_text(encoding="utf-8"))
    except json.JSONDecodeError:
        return None

    if data.get("version") != MANIFEST_VERSION:
        return None

    frontend_hash = data.get("frontend_hash")
    modules_hash = data.get("modules_hash")
    if not isinstance(frontend_hash, str) or not isinstance(modules_hash, str):
        return None

    return AssetsManifest(
        version=MANIFEST_VERSION,
        frontend_hash=frontend_hash,
        modules_hash=modules_hash,
    )


def write_manifest(project_root: Path, frontend_hash: str, modules_hash: str) -> Path:
    manifest_path = project_root / MANIFEST_PATH
    manifest_path.parent.mkdir(parents=True, exist_ok=True)
    manifest_path.write_text(
        json.dumps(
            {
                "version": MANIFEST_VERSION,
                "frontend_hash": frontend_hash,
                "modules_hash": modules_hash,
            },
            indent=2,
            sort_keys=True,
        )
        + "\n",
        encoding="utf-8",
    )
    return manifest_path


def resolve_pnpm_command() -> list[str]:
    if shutil.which("corepack"):
        return ["corepack", "pnpm"]
    if shutil.which("pnpm"):
        return ["pnpm"]
    raise RuntimeError("pnpm or corepack is required")


def frontend_dependencies_are_usable(frontend_root: Path) -> bool:
    if not (frontend_root / "node_modules").is_dir():
        return False

    check = subprocess.run(
        [
            "node",
            "--input-type=module",
            "-e",
            (
                "await import('autoprefixer');"
                "await import('cssnano');"
                "await import('postcss');"
                "await import('postcss-preset-env');"
                "await import('tailwindcss');"
            ),
        ],
        cwd=frontend_root,
        capture_output=True,
        text=True,
        check=False,
    )
    return check.returncode == 0


def ensure_frontend_dependencies(project_root: Path) -> None:
    frontend_root = project_root / "frontend"
    if frontend_dependencies_are_usable(frontend_root):
        print("Using existing frontend dependencies in frontend/node_modules", flush=True)
        return

    if (frontend_root / "node_modules").exists():
        print("Refreshing incomplete frontend dependencies in frontend/node_modules", flush=True)
        shutil.rmtree(frontend_root / "node_modules")
    else:
        print("Installing frontend dependencies", flush=True)

    run_command(
        [*resolve_pnpm_command(), "install", "--frozen-lockfile"],
        cwd=frontend_root,
        env=frontend_command_env(),
        quiet=True,
    )


def build_frontend(project_root: Path) -> None:
    ensure_frontend_dependencies(project_root)
    print("Building frame frontend", flush=True)
    run_command(
        [*resolve_pnpm_command(), "run", "build"],
        cwd=project_root / "frontend",
        env=frontend_command_env(),
        quiet=True,
    )
    if not frontend_outputs_exist(project_root):
        raise RuntimeError("Frame frontend build completed without producing expected assets")


def generate_asset_modules(project_root: Path) -> None:
    print("Generating embedded asset modules", flush=True)
    python = sys.executable
    commands = (
        [
            python,
            "tools/generate_apps_asset_nim.py",
            "--source-dir",
            ".",
            "--output",
            "src/assets/apps.nim",
        ],
        [
            python,
            "tools/generate_compressed_asset_nim.py",
            "--source-dir",
            ".",
            "--dir",
            "assets/compiled/web",
            "--output",
            "src/assets/web.nim",
        ],
        [
            python,
            "tools/generate_compressed_asset_nim.py",
            "--source-dir",
            ".",
            "--dir",
            "assets/compiled/frame_web",
            "--output",
            "src/assets/frame_web.nim",
        ],
        [
            python,
            "tools/generate_compressed_asset_nim.py",
            "--source-dir",
            ".",
            "--file",
            "assets/compiled/fonts/Ubuntu-Regular.fosf",
            "--raw-data",
            "defaultFontData",
            "--output",
            "src/assets/fonts.nim",
        ],
        [
            python,
            "tools/generate_compressed_asset_nim.py",
            "--source-dir",
            ".",
            "--file",
            "assets/compiled/tz/timezone_aliases.json",
            "--deflate-const",
            "timeZoneAliasesDeflated",
            "--output",
            "src/assets/tz_aliases.nim",
        ],
        [
            python,
            "tools/generate_compressed_asset_nim.py",
            "--source-dir",
            ".",
            "--file",
            "../frontend/src/utils/sceneGraphToApp.ts",
            "--deflate-const",
            "graphToAppDeflated",
            "--code",
            "--output",
            "src/assets/graph_to_app.nim",
        ],
    )

    for command in commands:
        run_command(command, cwd=project_root)

    # The frame serves a template's scenes.json as it lies in the binary
    # (server/routes/repository_api_routes.nim), so it goes in packed.
    with tempfile.TemporaryDirectory(prefix="frameos-repo-scenes-") as packed:
        run_command(
            [python, "tools/repo_scenes.py", "pack", "../repo/scenes", packed],
            cwd=project_root,
        )
        run_command(
            [
                python,
                "tools/generate_compressed_asset_nim.py",
                "--source-dir",
                ".",
                "--dir",
                packed,
                "--key-prefix",
                "repo/scenes",
                "--output",
                "src/assets/repo_scenes.nim",
            ],
            cwd=project_root,
        )

    if not module_outputs_exist(project_root):
        raise RuntimeError("Asset generation completed without producing expected Nim modules")


def prepare_assets(project_root: Path) -> AssetPreparationResult:
    project_root = project_root.resolve()
    (project_root / "src/assets").mkdir(parents=True, exist_ok=True)

    manifest = load_manifest(project_root)
    missing_inputs = missing_frontend_inputs(project_root)
    if missing_inputs:
        if not frontend_outputs_exist(project_root) or manifest is None:
            missing = ", ".join(entry.as_posix() for entry in missing_inputs)
            raise RuntimeError(
                "Frame frontend source inputs are missing and packaged assets are unavailable: "
                f"{missing}"
            )
        frontend_hash = manifest.frontend_hash
        rebuilt_frontend = False
        print("Using packaged frame frontend assets")
    else:
        frontend_hash = hash_frontend_inputs(project_root)
        rebuilt_frontend = (
            not frontend_outputs_exist(project_root)
            or manifest is None
            or manifest.frontend_hash != frontend_hash
        )

        if rebuilt_frontend:
            build_frontend(project_root)
            frontend_hash = hash_frontend_inputs(project_root)
        else:
            print("Frame frontend assets are up to date")

    modules_hash = hash_module_inputs(project_root)
    regenerated_modules = not module_outputs_exist(project_root) or manifest is None or manifest.modules_hash != modules_hash

    if regenerated_modules:
        generate_asset_modules(project_root)
    else:
        print("Embedded asset modules are up to date")

    manifest_path = write_manifest(project_root, frontend_hash, modules_hash)
    return AssetPreparationResult(
        rebuilt_frontend=rebuilt_frontend,
        regenerated_modules=regenerated_modules,
        manifest_path=manifest_path,
    )


def main() -> int:
    prepare_assets(Path.cwd())
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
