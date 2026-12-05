import re
from dataclasses import replace
from pathlib import Path
from types import SimpleNamespace

import pytest

from app.drivers.drivers import DRIVERS
from app.codegen.drivers_nim import write_driver_library_nim
from app.tasks import _frame_deployer as frame_deployer_module
from app.tasks._frame_deployer import FrameDeployer


def test_create_local_source_folder_copies_shared_frontend_sources(tmp_path: Path):
    repo_root = tmp_path / "repo"
    frameos_root = repo_root / "frameos"
    shared_frontend_src = repo_root / "frontend" / "src"
    shared_frontend_schema = repo_root / "frontend" / "schema"
    shared_frontend_public = repo_root / "frontend" / "public"

    (frameos_root / "frontend" / "src").mkdir(parents=True)
    (frameos_root / "frontend" / "src" / "main.tsx").write_text("local frame frontend\n", encoding="utf-8")
    (frameos_root / "frontend" / "node_modules" / "autoprefixer").mkdir(parents=True)
    (frameos_root / "frontend" / "node_modules" / "autoprefixer" / "package.json").write_text("{}", encoding="utf-8")
    (frameos_root / ".flox" / "run").mkdir(parents=True)
    (frameos_root / ".flox" / "run" / "env").write_text("cached env\n", encoding="utf-8")
    (frameos_root / ".git" / "objects").mkdir(parents=True)
    (frameos_root / ".git" / "objects" / "pack").write_text("git data\n", encoding="utf-8")
    (frameos_root / ".pnpm-store" / "v10").mkdir(parents=True)
    (frameos_root / ".pnpm-store" / "v10" / "store.json").write_text("{}", encoding="utf-8")
    (frameos_root / ".venv" / "bin").mkdir(parents=True)
    (frameos_root / ".venv" / "bin" / "python").write_text("python\n", encoding="utf-8")
    (frameos_root / "nimcache" / "local-test").mkdir(parents=True)
    (frameos_root / "nimcache" / "local-test" / "frameos.o").write_bytes(b"object")
    (frameos_root / "build").mkdir()
    (frameos_root / "build" / "frameos").write_bytes(b"binary")
    (frameos_root / "src" / "frameos" / "tests").mkdir(parents=True)
    (frameos_root / "src" / "frameos" / "tests" / "test_runner_loop").write_bytes(b"binary")
    (frameos_root / "src" / "frameos" / "tests" / "test_runner_loop.nim").write_text("discard\n", encoding="utf-8")
    (frameos_root / "src" / "frameos" / "runtime.nim").write_text("discard\n", encoding="utf-8")
    shared_frontend_src.mkdir(parents=True)
    (shared_frontend_src / "initKea.ts").write_text("export function initKea() {}\n", encoding="utf-8")
    shared_frontend_schema.mkdir(parents=True)
    (shared_frontend_schema / "events.json").write_text("{}\n", encoding="utf-8")
    (shared_frontend_public / "img" / "logo-2").mkdir(parents=True)
    (shared_frontend_public / "img" / "logo-2" / "logo-white-colors.svg").write_text("<svg />\n", encoding="utf-8")
    (repo_root / "frontend" / "scripts").mkdir(parents=True)
    (repo_root / "frontend" / "scripts" / "generateRepoApps.mjs").write_text("export {}\n", encoding="utf-8")
    (repo_root / "repo" / "apps" / "text" / "sample").mkdir(parents=True)
    (repo_root / "repo" / "apps" / "text" / "sample" / "config.json").write_text("{\"name\":\"Sample\"}\n", encoding="utf-8")
    (repo_root / "repo" / "apps" / "text" / "sample" / "app.ts").write_text("export function run() {}\n", encoding="utf-8")
    (repo_root / "repo" / "scenes" / "samples" / "Sample").mkdir(parents=True)
    (repo_root / "repo" / "scenes" / "samples" / "repository.json").write_text("{\"name\":\"Samples\"}\n", encoding="utf-8")
    (repo_root / "repo" / "scenes" / "samples" / "Sample" / "template.json").write_text("{\"name\":\"Sample\"}\n", encoding="utf-8")
    (repo_root / "repo" / "scenes" / "samples" / "Sample" / "scenes.json").write_text("[]\n", encoding="utf-8")
    (repo_root / "package.json").write_text("{}\n", encoding="utf-8")
    (repo_root / "pnpm-workspace.yaml").write_text("packages:\n  - frontend\n  - frameos/frontend\n", encoding="utf-8")
    (repo_root / "pnpm-lock.yaml").write_text("lockfileVersion: '9.0'\n", encoding="utf-8")
    (repo_root / "frontend" / "package.json").write_text("{}\n", encoding="utf-8")
    (repo_root / "versions.json").write_text("{\"web\":\"1.0.0\"}\n", encoding="utf-8")
    (frameos_root / "assets" / "compiled" / "web").mkdir(parents=True)
    (frameos_root / "assets" / "compiled" / "frame_web" / "static").mkdir(parents=True)
    (frameos_root / "assets" / "compiled" / "fonts").mkdir(parents=True)
    (frameos_root / "assets" / "compiled" / "web" / "control.html").write_text("<html></html>\n", encoding="utf-8")
    (frameos_root / "assets" / "compiled" / "frame_web" / "index.html").write_text("<html></html>\n", encoding="utf-8")
    (frameos_root / "assets" / "compiled" / "fonts" / "Ubuntu-Regular.ttf").write_bytes(b"font")

    deployer = FrameDeployer(
        db=None,
        redis=None,
        frame=SimpleNamespace(id=1),
        nim_path="/usr/bin/nim",
        temp_dir=str(tmp_path / "work"),
    )

    copied_source_dir = Path(deployer.create_local_source_folder(str(tmp_path / "build"), str(frameos_root)))

    assert (copied_source_dir / "frontend" / "src" / "main.tsx").exists()
    assert (tmp_path / "build" / "package.json").exists()
    assert (tmp_path / "build" / "pnpm-workspace.yaml").exists()
    assert (tmp_path / "build" / "pnpm-lock.yaml").exists()
    assert (tmp_path / "build" / "frontend" / "src" / "initKea.ts").exists()
    assert (tmp_path / "build" / "frontend" / "public" / "img" / "logo-2" / "logo-white-colors.svg").exists()
    assert (tmp_path / "build" / "frontend" / "schema" / "events.json").exists()
    assert (tmp_path / "build" / "frontend" / "scripts" / "generateRepoApps.mjs").exists()
    assert (tmp_path / "build" / "frontend" / "package.json").exists()
    assert (tmp_path / "build" / "repo" / "apps" / "text" / "sample" / "config.json").exists()
    assert (tmp_path / "build" / "repo" / "apps" / "text" / "sample" / "app.ts").exists()
    assert (tmp_path / "build" / "repo" / "scenes" / "samples" / "repository.json").exists()
    assert (tmp_path / "build" / "repo" / "scenes" / "samples" / "Sample" / "template.json").exists()
    assert (tmp_path / "build" / "versions.json").exists()
    assert not (copied_source_dir / ".flox").exists()
    assert not (copied_source_dir / ".git").exists()
    assert not (copied_source_dir / ".pnpm-store").exists()
    assert not (copied_source_dir / ".venv").exists()
    assert not (copied_source_dir / "frontend" / "node_modules").exists()
    assert not (copied_source_dir / "nimcache").exists()
    assert not (copied_source_dir / "build").exists()
    assert not (copied_source_dir / "src" / "frameos" / "tests").exists()
    assert (copied_source_dir / "src" / "frameos" / "runtime.nim").exists()
    assert (copied_source_dir / "assets" / "compiled" / "web" / "control.html").exists()
    assert (copied_source_dir / "assets" / "compiled" / "frame_web" / "index.html").exists()
    assert (copied_source_dir / "assets" / "compiled" / "fonts" / "Ubuntu-Regular.ttf").exists()


def test_create_local_source_folder_default_source_root_ignores_cwd(
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
):
    repo_root = tmp_path / "repo"
    frameos_root = repo_root / "frameos"
    wrong_root = tmp_path / "frameos"
    frameos_root.mkdir(parents=True)
    wrong_root.mkdir()
    (frameos_root / "frameos.nimble").write_text("# real runtime\n", encoding="utf-8")
    (wrong_root / "wrong.txt").write_text("wrong cwd-relative runtime\n", encoding="utf-8")

    monkeypatch.setattr(frame_deployer_module, "DEFAULT_FRAMEOS_SOURCE_ROOT", frameos_root)
    monkeypatch.chdir(repo_root)

    deployer = FrameDeployer(
        db=None,
        redis=None,
        frame=SimpleNamespace(id=1),
        nim_path="/usr/bin/nim",
        temp_dir=str(tmp_path / "work"),
    )

    copied_source_dir = Path(deployer.create_local_source_folder(str(tmp_path / "build")))

    assert (copied_source_dir / "frameos.nimble").exists()
    assert not (copied_source_dir / "wrong.txt").exists()


def test_copy_waveshare_build_files_stages_lgpio_header(tmp_path: Path):
    source_dir = tmp_path / "frameos"
    destination_dir = tmp_path / "build"
    waveshare_dir = source_dir / "src" / "drivers" / "waveshare" / "ePaper"
    lib_dir = source_dir / "src" / "lib"
    waveshare_dir.mkdir(parents=True)
    lib_dir.mkdir(parents=True)
    destination_dir.mkdir()

    for file_name in (
        "Debug.h", "DEV_Config.c", "DEV_Config.h", "DEV_Debug.c",
        "EPD_Waveform.c", "EPD_Waveform.h", "EPD_Waveform_gen.h",
        "EPD_7in3e.nim", "EPD_7in3e.c", "EPD_7in3e.h",
    ):
        (waveshare_dir / file_name).write_text(f"{file_name}\n", encoding="utf-8")
    (lib_dir / "lgpio.h").write_text("native lgpio header\n", encoding="utf-8")

    deployer = FrameDeployer(
        db=None,
        redis=None,
        frame=SimpleNamespace(id=1),
        nim_path="/usr/bin/nim",
        temp_dir=str(tmp_path / "work"),
    )
    waveshare = replace(DRIVERS["waveshare"], variant="EPD_7in3e")

    deployer._copy_waveshare_driver_build_files(str(source_dir), str(destination_dir), waveshare)

    assert (destination_dir / "DEV_Config.h").read_text(encoding="utf-8") == "DEV_Config.h\n"
    assert (destination_dir / "EPD_7in3e.c").read_text(encoding="utf-8") == "EPD_7in3e.c\n"
    assert (destination_dir / "DEV_Debug.c").read_text(encoding="utf-8") == "DEV_Debug.c\n"
    assert (destination_dir / "EPD_Waveform.c").read_text(encoding="utf-8") == "EPD_Waveform.c\n"
    assert (destination_dir / "EPD_Waveform_gen.h").read_text(encoding="utf-8") == "EPD_Waveform_gen.h\n"
    assert (destination_dir / "lgpio.h").read_text(encoding="utf-8") == "native lgpio header\n"


def test_waveshare_files_carry_what_the_driver_sources_name():
    # A release cross build compiles each ePaper driver from the files this
    # list copies and nothing else: a {.compile.} in DEV_Config.nim or a local
    # #include that is not on it fails every Pi release (EPD_Waveform.h, PR
    # #1248). Read the real sources, every ePaper variant.
    epaper = Path(__file__).resolve().parents[4] / "frameos" / "src" / "drivers" / "waveshare" / "ePaper"
    compiled = set(re.findall(r'\{\.compile:\s*"([^"]+)"', (epaper / "DEV_Config.nim").read_text(encoding="utf-8")))
    assert "DEV_Config.c" in compiled
    variants = sorted(path.stem for path in epaper.glob("EPD_*.nim"))
    assert "EPD_7in3e" in variants
    for variant in variants:
        folder, files = FrameDeployer._waveshare_files(replace(DRIVERS["waveshare"], variant=variant))
        if folder != "ePaper":
            continue
        assert compiled <= set(files), (variant, sorted(compiled - set(files)))
        for name in files:
            if not name.endswith((".c", ".h")) or not (epaper / name).exists():
                continue
            text = (epaper / name).read_text(encoding="utf-8", errors="ignore")
            for included in re.findall(r'#\s*include\s+"([^"]+)"', text):
                if (epaper / included).exists():
                    assert included in files, (variant, name, included)


def test_copy_waveshare_build_files_12in48_has_no_dev_debug(tmp_path: Path):
    # epd12in48/ keeps the vendor HAL: no DEV_Debug.c there, so the deployer
    # must not try to stage it (this broke every release cross build).
    source_dir = tmp_path / "frameos"
    destination_dir = tmp_path / "build"
    waveshare_dir = source_dir / "src" / "drivers" / "waveshare" / "epd12in48"
    lib_dir = source_dir / "src" / "lib"
    waveshare_dir.mkdir(parents=True)
    lib_dir.mkdir(parents=True)
    destination_dir.mkdir()

    for file_name in ("Debug.h", "DEV_Config.c", "DEV_Config.h", "EPD_12in48b_V2.nim", "EPD_12in48b_V2.c", "EPD_12in48b_V2.h"):
        (waveshare_dir / file_name).write_text(f"{file_name}\n", encoding="utf-8")
    (lib_dir / "lgpio.h").write_text("native lgpio header\n", encoding="utf-8")

    deployer = FrameDeployer(
        db=None,
        redis=None,
        frame=SimpleNamespace(id=1),
        nim_path="/usr/bin/nim",
        temp_dir=str(tmp_path / "work"),
    )
    waveshare = replace(DRIVERS["waveshare"], variant="EPD_12in48b_V2")

    deployer._copy_waveshare_driver_build_files(str(source_dir), str(destination_dir), waveshare)

    assert (destination_dir / "EPD_12in48b_V2.c").read_text(encoding="utf-8") == "EPD_12in48b_V2.c\n"
    assert (destination_dir / "DEV_Config.c").read_text(encoding="utf-8") == "DEV_Config.c\n"
    assert not (destination_dir / "DEV_Debug.c").exists()


@pytest.fixture(autouse=True)
def _no_local_pixie_override(monkeypatch: pytest.MonkeyPatch) -> None:
    # The override log call needs a real db session; make sure a developer's
    # shell environment does not switch it on for these tests.
    monkeypatch.delenv("FRAMEOS_PIXIE_PATH", raising=False)


def test_local_pixie_override_is_opt_in(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    # A ../pixie checkout next to the repo is never picked up on its own.
    monkeypatch.delenv("FRAMEOS_PIXIE_PATH", raising=False)
    assert frame_deployer_module.local_pixie_override_path() is None

    checkout = tmp_path / "pixie"
    (checkout / "src" / "pixie").mkdir(parents=True)
    monkeypatch.setenv("FRAMEOS_PIXIE_PATH", str(checkout))
    assert frame_deployer_module.local_pixie_override_path() == checkout.resolve()

    monkeypatch.setenv("FRAMEOS_PIXIE_PATH", str(tmp_path / "no-pixie"))
    with pytest.raises(ValueError, match="FRAMEOS_PIXIE_PATH"):
        frame_deployer_module.local_pixie_override_path()


async def _run_create_local_build_archive(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> tuple[str, list[str]]:
    source_dir = tmp_path / "frameos"
    temp_dir = tmp_path / "temp"
    source_dir.mkdir()
    temp_dir.mkdir()
    (tmp_path / "versions.json").write_text("{\"frameos\":\"1.2.3+abc\"}\n", encoding="utf-8")
    (source_dir / "tools").mkdir()
    (source_dir / "tools" / "nimc.Makefile").write_text(
        "LIBS =\nCFLAGS =\nall:\n\t@true\n",
        encoding="utf-8",
    )

    nimbase = tmp_path / "nimbase.h"
    nimbase.write_text("/* nimbase */\n", encoding="utf-8")
    commands: list[str] = []

    async def fake_exec_local_command(_db, _redis, _frame, cmd, **_kwargs):
        commands.append(cmd)
        (build_dir / "compile_frameos.sh").write_text(
            "cc -c foo.c -o foo.o -Wall\n"
            "cc foo.o -o frameos -pthread -lm -ldl\n",
            encoding="utf-8",
        )
        return 0, "", ""

    async def fake_log(*_args, **_kwargs):
        return None

    monkeypatch.setattr("app.tasks._frame_deployer.exec_local_command", fake_exec_local_command)
    monkeypatch.setattr("app.tasks._frame_deployer.find_nimbase_file", lambda _nim_path: str(nimbase))
    monkeypatch.setattr("app.tasks._frame_deployer.drivers_for_frame", lambda _frame: {})

    deployer = FrameDeployer(
        db=None,
        redis=None,
        frame=SimpleNamespace(id=1, debug=False),
        nim_path="/usr/bin/nim",
        temp_dir=str(temp_dir),
    )
    deployer.log = fake_log  # type: ignore[method-assign]
    build_dir = temp_dir / f"build_{deployer.build_id}"
    build_dir.mkdir()

    archive_path = await deployer.create_local_build_archive(str(build_dir), str(source_dir), "arm64")

    return archive_path, commands


def test_demangle_nimcache_name() -> None:
    assert (
        FrameDeployer._demangle_nimcache_name("@zqeviref@fjnirfuner@frCncre@fQRI_Pbasvt.p")
        == "drivers/waveshare/ePaper/DEV_Config.c"
    )


def test_copy_external_compile_sources_recovers_compile_pragma_files(tmp_path: Path) -> None:
    # nim --genScript emits {.compile.} C files as bare basenames and never
    # copies them into the nimcache; the deployer must recover them (and their
    # local headers) from the mangled object path on the compile line.
    source_dir = tmp_path / "frameos"
    epaper = source_dir / "src" / "drivers" / "waveshare" / "ePaper"
    epaper.mkdir(parents=True)
    lib = source_dir / "src" / "lib"
    lib.mkdir(parents=True)
    (epaper / "DEV_Config.c").write_text('#include "DEV_Config.h"\n', encoding="utf-8")
    (epaper / "DEV_Config.h").write_text('#include "Debug.h"\n#include "lgpio.h"\n', encoding="utf-8")
    (epaper / "Debug.h").write_text("/* debug */\n", encoding="utf-8")
    (lib / "lgpio.h").write_text("/* lgpio */\n", encoding="utf-8")

    build_dir = tmp_path / "build"
    build_dir.mkdir()
    script = build_dir / "compile_frameos.sh"
    script.write_text(
        "gcc -c -w -I. -Isrc/lib -I/abs/nim/lib "
        "-o @zqeviref@fjnirfuner@frCncre@fQRI_Pbasvt.p.o DEV_Config.c\n"
        "gcc -c -w -I. -o @zsbb.nim.c.o @zsbb.nim.c\n",
        encoding="utf-8",
    )

    FrameDeployer._copy_external_compile_sources(str(build_dir), str(script), str(source_dir))

    for name in ("DEV_Config.c", "DEV_Config.h", "Debug.h", "lgpio.h"):
        assert (build_dir / name).exists(), f"{name} missing from build dir"


@pytest.mark.asyncio
async def test_create_local_build_archive_runs_assets_task_without_env_switch(
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
):
    _archive_path, commands = await _run_create_local_build_archive(tmp_path, monkeypatch)

    assert commands
    assert "cd " in commands[0]
    assert "nimble assets -y && nimble setup &&" in commands[0]
    assert "-d:useMalloc" in commands[0]
    assert "--define:frameosVersion:1.2.3+abc" in commands[0]


@pytest.mark.asyncio
async def test_create_local_build_archive_generates_shared_driver_makefiles(
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
):
    source_dir = tmp_path / "frameos"
    temp_dir = tmp_path / "temp"
    source_dir.mkdir()
    temp_dir.mkdir()
    (source_dir / "tools").mkdir()
    (source_dir / "tools" / "nimc.Makefile").write_text(
        "LIBS =\nCFLAGS =\nall: $(EXECUTABLE)\n",
        encoding="utf-8",
    )

    nimbase = tmp_path / "nimbase.h"
    nimbase.write_text("/* nimbase */\n", encoding="utf-8")
    commands: list[str] = []

    async def fake_exec_local_command(_db, _redis, _frame, cmd, **_kwargs):
        commands.append(cmd)
        nimcache = cmd.split("--nimcache:", 1)[1].split(" ", 1)[0]
        cache_dir = Path(nimcache)
        cache_dir.mkdir(parents=True, exist_ok=True)
        if "src/frameos.nim" in cmd:
            (cache_dir / "compile_frameos.sh").write_text(
                "cc -c frameos.c -o frameos.o -Wall\n"
                "cc frameos.o -o frameos -pthread -lm -ldl\n",
                encoding="utf-8",
            )
        else:
            (cache_dir / "compile_httpUpload.sh").write_text(
                "cc -c driver.c -o driver.o -fPIC -Wall\n"
                "cc driver.o -shared -o httpUpload.so -pthread -lm -ldl\n",
                encoding="utf-8",
            )
        return 0, "", ""

    async def fake_log(*_args, **_kwargs):
        return None

    monkeypatch.setattr("app.tasks._frame_deployer.exec_local_command", fake_exec_local_command)
    monkeypatch.setattr("app.tasks._frame_deployer.find_nimbase_file", lambda _nim_path: str(nimbase))
    monkeypatch.setattr("app.tasks._frame_deployer.drivers_for_frame", lambda _frame: {"httpUpload": DRIVERS["httpUpload"]})

    deployer = FrameDeployer(
        db=None,
        redis=None,
        frame=SimpleNamespace(id=1, debug=False),
        nim_path="/usr/bin/nim",
        temp_dir=str(temp_dir),
    )
    deployer.log = fake_log  # type: ignore[method-assign]
    build_dir = temp_dir / f"build_{deployer.build_id}"
    build_dir.mkdir()

    await deployer.create_local_build_archive(str(build_dir), str(source_dir), "arm64")

    assert len(commands) == 2
    assert "-d:useMalloc" in commands[0]
    assert "src/drivers/shared/httpUpload.nim" in commands[1]
    assert "-d:useMalloc" in commands[1]
    assert "--define:frameosDriverLibrary" in commands[1]
    assert "--opt:size" in commands[1]
    assert "--stackTrace:off" in commands[1]
    assert "--lineTrace:off" in commands[1]
    assert "--passL:-Wl,--gc-sections" in commands[1]
    makefile_text = (build_dir / "Makefile").read_text(encoding="utf-8")
    assert "LIBRARY_DIRS = drivers/httpUpload" in makefile_text
    assert "DRIVER_DIRS = drivers/httpUpload" in makefile_text
    assert "shared-libraries: $(LIBRARY_DIRS)" in makefile_text
    assert "driver-libraries: $(DRIVER_DIRS)" in makefile_text
    assert "+$(MAKE) -C $@" in makefile_text
    assert "for dir in $(DRIVER_DIRS)" not in makefile_text
    driver_makefile = build_dir / "drivers" / "httpUpload" / "Makefile"
    driver_makefile_text = driver_makefile.read_text(encoding="utf-8")
    assert "LIBRARY = httpUpload.so" in driver_makefile_text
    assert "STRIP ?= strip" in driver_makefile_text
    assert "🟣 Compiling driver $(LIBRARY)" in driver_makefile_text
    assert "🟣 Linking $(LIBRARY)" in driver_makefile_text
    assert "sed 's/@f/" in driver_makefile_text
    assert "tr 'A-Za-z' 'N-ZA-Mn-za-m'" in driver_makefile_text
    assert "--strip-unneeded $(LIBRARY)" in driver_makefile_text
    assert "-ffunction-sections" in driver_makefile_text
    assert "-fdata-sections" in driver_makefile_text
    assert "-fno-asynchronous-unwind-tables" in driver_makefile_text
    assert "-fno-unwind-tables" in driver_makefile_text
    assert "-Wl,--gc-sections" in driver_makefile_text


def test_evdev_shared_driver_wrapper_avoids_image_runtime_imports():
    source = write_driver_library_nim(DRIVERS["evdev"])

    assert "import pixie" not in source
    assert "import frameos/types" not in source
    assert "proc frameos_driver_init*(driverContextPtr: pointer" in source


@pytest.mark.asyncio
async def test_make_local_modifications_writes_no_loader_for_program_apps(tmp_path: Path):
    """The release build (`bin/cross release`) generates every built-in app's
    loader. The program apps (`"program": true`) have no Nim module since
    compiled scenes went (2026.12.0): a loader for one names a file that does
    not exist and fails the build."""
    import shutil
    from typing import Any, cast

    from app.drivers.drivers import DRIVERS as ALL_DRIVERS

    repo_apps = Path(__file__).resolve().parents[4] / "frameos" / "src" / "apps"
    source_dir = tmp_path / "frameos"
    shutil.copytree(repo_apps, source_dir / "src" / "apps")
    (source_dir / "src" / "drivers").mkdir(parents=True)
    stale = source_dir / "src" / "apps" / "data" / "log" / "app_loader.nim"
    stale.write_text("# left by an older build\n", encoding="utf-8")

    deployer = FrameDeployer(
        db=cast(Any, None),
        redis=cast(Any, None),
        frame=cast(Any, SimpleNamespace(id=1)),
        nim_path="/usr/bin/nim",
        temp_dir=str(tmp_path / "work"),
    )
    await deployer.make_local_modifications(
        str(source_dir), drivers_override={"frameBuffer": ALL_DRIVERS["frameBuffer"]}
    )

    assert (source_dir / "src" / "apps" / "data" / "log" / "config.json").exists()
    assert not stale.exists()
    assert not (source_dir / "src" / "apps" / "logic" / "ifElse" / "app_loader.nim").exists()
    assert (source_dir / "src" / "apps" / "render" / "text" / "app_loader.nim").exists()
    assert "data/log" not in (source_dir / "src" / "apps" / "apps.nim").read_text(encoding="utf-8")
