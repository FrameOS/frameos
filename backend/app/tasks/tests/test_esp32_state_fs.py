from __future__ import annotations

import re
import shutil
import subprocess
from pathlib import Path

import pytest

# The ESP32's state partition is LittleFS or SPIFFS, whichever it holds
# (embedded/esp32/README.md "The state partition's file system"):
# main/fos_state_fs.c mounts it and answers for it, and the pure half
# (fos_state_usage.c) is run here against LittleFS itself. Its sources are the
# component manager's (managed_components, there after a firmware build);
# without them the host build is skipped, and the e2e-docker workflow runs it.

REPO_ROOT = Path(__file__).resolve().parents[4]
ESP32_DIR = REPO_ROOT / "embedded" / "esp32"
MAIN_DIR = ESP32_DIR / "main"
LITTLEFS = ESP32_DIR / "managed_components" / "joltwallet__littlefs" / "src" / "littlefs"


def test_only_one_file_asks_a_file_system_by_name():
    """The rest of the firmware asks fos_state_fs.h, or it works on frames
    with the one file system and fails on the other."""
    asking = {
        path.name
        for folder in (MAIN_DIR, ESP32_DIR / "components" / "frameos_nim")
        for path in folder.glob("*.c")
        if re.search(r"\besp_(?:vfs_)?(?:spiffs|littlefs)_\w+\s*\(", re.sub(r"/\*.*?\*/", "", path.read_text(), flags=re.S))
    }
    assert asking == {"fos_state_fs.c"}


def test_a_spiffs_partition_is_never_written_over():
    """A frame in the field has SPIFFS and its scenes on it. LittleFS is made
    only where SPIFFS said there is no file system of its own, never where it
    failed for memory."""
    source = (MAIN_DIR / "fos_state_fs.c").read_text()
    spiffs = source[source.index("static esp_err_t mount_spiffs(") : source.index("static esp_err_t mount_littlefs(")]
    assert ".format_if_mount_failed = false" in spiffs
    mount = source[source.index("esp_err_t fos_state_fs_mount(void)") :]
    mount = mount[: mount.index("\n}\n")]
    tried = mount.index("mount_spiffs()")
    kept = mount.index("s_fs = FS_SPIFFS")
    refused = mount.index("if (err != ESP_FAIL || !SPIFFS_SAID(s_mount_result)) return err;")
    made = mount.index("mount_littlefs(!holds)")
    assert mount.index("if (!holds)") < tried < kept < refused < made


def test_a_littlefs_partition_is_written_over_only_when_corrupt():
    """The component answers ESP_FAIL for no memory as for a corrupt file
    system, and would format for either."""
    source = (MAIN_DIR / "fos_state_fs.c").read_text()
    mount = source[source.index("esp_err_t fos_state_fs_mount(void)") :]
    mount = mount[: mount.index("\n}\n")]
    unread = mount.index("if (err != ESP_OK) return err;")
    corrupt = mount.index("holds && s_mount_result == LITTLEFS_CORRUPT")
    assert unread < mount.index("mount_littlefs(!holds)") < corrupt < mount.index("mount_littlefs(true)")
    cmake = (MAIN_DIR / "CMakeLists.txt").read_text()
    assert "-Wl,--wrap=lfs_mount" in cmake and "-u __wrap_lfs_mount" in cmake
    assert "-Wl,--wrap=SPIFFS_mount" in cmake and "-u __wrap_SPIFFS_mount" in cmake


def test_an_open_file_takes_no_block_of_internal_ram():
    """newlib's buffer is st_blksize long: LittleFS's 4 KB block, for every
    file open, was all the internal RAM an Advance 7" had left."""
    source = (MAIN_DIR / "fos_state_fs.c").read_text()
    assert "st->st_blksize > FILE_BUFFER) st->st_blksize = FILE_BUFFER;" in source
    assert int(re.search(r"#define FILE_BUFFER (\d+)", source)[1]) <= 512
    cmake = (MAIN_DIR / "CMakeLists.txt").read_text()
    assert '"-Wl,--wrap=_fstat_r" "-u __wrap__fstat_r"' in cmake


def test_every_erase_is_counted():
    cmake = (MAIN_DIR / "CMakeLists.txt").read_text()
    assert "-Wl,--wrap=littlefs_esp_part_erase" in cmake
    assert "-u __wrap_littlefs_esp_part_erase" in cmake


def test_the_workflow_builds_it():
    workflow = (REPO_ROOT / ".github" / "workflows" / "e2e-docker.yml").read_text()
    assert "tests/test_fos_state_usage.c" in workflow


@pytest.mark.skipif(shutil.which("cc") is None, reason="no C compiler on PATH")
@pytest.mark.skipif(not (LITTLEFS / "lfs.c").is_file(), reason="no LittleFS sources (a firmware build fetches them)")
def test_state_usage_host_tests_pass(tmp_path: Path):
    binary = tmp_path / "test_fos_state_usage"
    result = subprocess.run(
        [
            "cc", "-std=c11", "-Wall", "-Wextra", "-O2", "-I", str(MAIN_DIR), "-I", str(LITTLEFS),
            str(MAIN_DIR / "fos_state_usage.c"), str(MAIN_DIR / "tests" / "test_fos_state_usage.c"),
            str(LITTLEFS / "lfs.c"), str(LITTLEFS / "lfs_util.c"), "-o", str(binary),
        ],
        capture_output=True,
        text=True,
        timeout=180,
    )
    assert result.returncode == 0, result.stderr
    run = subprocess.run([str(binary)], capture_output=True, text=True, timeout=180)
    assert run.returncode == 0, run.stdout + run.stderr
