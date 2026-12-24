from __future__ import annotations

import os
import shutil
import subprocess
from pathlib import Path

import pytest

# The 8 MB ESP32-S3 image has no SPIFFS (docs/esp32-image-size.md "The 8 MB
# image without SPIFFS"): a /state that holds one is moved to LittleFS at the
# mount, over the spare app slot (main/fos_state_migrate.c), read with no
# SPIFFS code (main/fos_spiffs_read.c). Both are pure and run here against
# ESP-IDF's SPIFFS and the image's LittleFS; without an IDF checkout and the
# component manager's LittleFS the host builds are skipped, never faked (the
# e2e-docker workflow runs them in the IDF image).

REPO_ROOT = Path(__file__).resolve().parents[4]
ESP32_DIR = REPO_ROOT / "embedded" / "esp32"
MAIN_DIR = ESP32_DIR / "main"
SHIM_DIR = MAIN_DIR / "tests" / "spiffs_shim"
LITTLEFS = ESP32_DIR / "managed_components" / "joltwallet__littlefs" / "src" / "littlefs"
SPIFFS_SOURCES = ["spiffs_nucleus.c", "spiffs_cache.c", "spiffs_check.c", "spiffs_gc.c", "spiffs_hydrogen.c"]


def spiffs_dir() -> Path | None:
    idf_path = os.environ.get("IDF_PATH")
    for candidate in (Path(idf_path) if idf_path else None, Path.home() / "esp" / "esp-idf"):
        if candidate and (candidate / "components" / "spiffs" / "spiffs" / "src" / "spiffs_gc.c").is_file():
            return candidate / "components" / "spiffs"
    return None


def test_only_the_8mb_s3_image_goes_without_spiffs():
    """Every other layout's /state is bigger than a spare app slot (16 and
    32 MB) or has no spare slot (4 MB): there is nowhere to keep the copy, so
    those keep both file systems."""
    cmake = (MAIN_DIR / "CMakeLists.txt").read_text()
    rule = 'if(CONFIG_IDF_TARGET_ESP32S3 AND CONFIG_PARTITION_TABLE_CUSTOM_FILENAME STREQUAL "partitions.csv")'
    assert rule in cmake
    block = cmake[cmake.index(rule) :]
    assert "FOS_STATE_LITTLEFS_ONLY=1" in block[: block.index("endif()")]
    # The one table of that name is the 8 MB layout, its /state under a slot.
    table = (ESP32_DIR / "partitions.csv").read_text()
    assert "ota_1,     app,  ota_1,    ,         3520K," in table
    assert "state,     data, spiffs,   ,         1M," in table
    # SPIFFS's wraps would link it back in.
    for wrap in ("-Wl,--wrap=SPIFFS_gc", "-Wl,--wrap=SPIFFS_mount"):
        at = cmake.index(wrap)
        assert "if(NOT FOS_STATE_LITTLEFS_ONLY)" in cmake[at - 120 : at]


def test_the_move_comes_before_anything_reads_the_partition():
    """A move the power cut off left a LittleFS half written: the copy
    waiting in the spare slot is asked for before the superblock is believed,
    and the frame's trial of a new image ends before the slot it would roll
    back to is written."""
    source = (MAIN_DIR / "fos_state_fs.c").read_text()
    mount = source[source.index("esp_err_t fos_state_fs_mount(void)") :]
    mount = mount[: mount.index("\n}\n")]
    assert mount.index("migrate(partition, holds)") < mount.index("mount_littlefs(!holds)")
    glue = source[source.index("static esp_err_t migrate(") :]
    glue = glue[: glue.index("\n}\n")]
    assert "if (holds && !fos_state_migrate_pending(&io)) return ESP_ERR_NOT_FOUND;" in glue
    before = source[source.index("static void migrate_before_copy(") :]
    assert "esp_ota_mark_app_valid_cancel_rollback();" in before[: before.index("\n}\n")]
    pure = (MAIN_DIR / "fos_state_migrate.c").read_text()
    copy = pure[pure.index("static int copy(") :]
    copy = copy[: copy.index("\n}\n")]
    assert copy.index("io->before_copy(io->ctx)") < copy.index("io->spare_erase(")
    # The header is the last thing written.
    assert copy.rstrip().endswith("return io->spare_write(io->ctx, 0, head, sizeof(head));")


def test_the_workflow_runs_both_host_tests():
    workflow = (REPO_ROOT / ".github" / "workflows" / "e2e-docker.yml").read_text()
    assert "tests/test_fos_spiffs_read.c" in workflow
    assert "tests/test_fos_state_migrate.c" in workflow


def host_build(tmp_path: Path, name: str, sources: list[Path], littlefs: bool) -> None:
    spiffs = spiffs_dir()
    compiler = shutil.which("cc") or shutil.which("gcc") or shutil.which("clang")
    if spiffs is None or compiler is None:
        pytest.skip("needs a C compiler and an ESP-IDF checkout (IDF_PATH or ~/esp/esp-idf)")
    if littlefs and not (LITTLEFS / "lfs.c").is_file():
        pytest.skip("LittleFS's sources are fetched by a firmware build")
    binary = tmp_path / name
    command = [
        compiler, "-std=gnu11", "-O2", "-w", "-DLFS_NO_ERROR",
        f"-I{MAIN_DIR}", f"-I{SHIM_DIR}", f"-I{spiffs / 'include'}", f"-I{spiffs / 'spiffs' / 'src'}",
        *[str(source) for source in sources],
        *[str(spiffs / "spiffs" / "src" / source) for source in SPIFFS_SOURCES],
    ]  # fmt: skip
    if littlefs:
        command += [f"-I{LITTLEFS}", str(LITTLEFS / "lfs.c"), str(LITTLEFS / "lfs_util.c")]
    subprocess.run([*command, "-o", str(binary)], check=True, capture_output=True, text=True)
    result = subprocess.run([str(binary)], capture_output=True, text=True, timeout=600)
    assert result.returncode == 0, result.stdout[-4000:] + result.stderr[-2000:]
    assert " 0 failures" in result.stdout


def test_the_reader_reads_what_spiffs_reads(tmp_path: Path):
    host_build(
        tmp_path, "test_fos_spiffs_read",
        [MAIN_DIR / "fos_spiffs_read.c", MAIN_DIR / "tests" / "test_fos_spiffs_read.c"], littlefs=False,
    )  # fmt: skip


def test_the_move_survives_a_power_cut_at_every_write(tmp_path: Path):
    host_build(
        tmp_path, "test_fos_state_migrate",
        [
            MAIN_DIR / "fos_state_migrate.c", MAIN_DIR / "fos_spiffs_read.c", MAIN_DIR / "fos_state_usage.c",
            MAIN_DIR / "tests" / "test_fos_state_migrate.c",
        ],
        littlefs=True,
    )  # fmt: skip
