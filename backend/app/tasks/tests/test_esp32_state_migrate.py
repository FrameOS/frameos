from __future__ import annotations

import os
import shutil
import subprocess
from pathlib import Path

import pytest

# A /state that holds SPIFFS is moved to LittleFS at the mount, where it lies
# (main/fos_state_migrate.c), read with no SPIFFS code (main/fos_spiffs_read.c).
# Both are pure and run here against ESP-IDF's SPIFFS and the image's
# LittleFS; without an IDF checkout and the component manager's LittleFS the
# host builds are skipped, never faked (the e2e-docker workflow runs them in
# the IDF image).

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


def partitions(name: str) -> list[tuple[str, int, int]]:
    """(name, offset, size) of a layout's partitions, offsets worked out as gen_esp32part.py does."""

    def number(text: str) -> int:
        units = {"K": 1024, "M": 1024 * 1024}
        return int(text[:-1]) * units[text[-1]] if text[-1] in units else int(text, 0)

    found, at = [], 0x9000
    for line in (ESP32_DIR / name).read_text().splitlines():
        if not line.strip() or line.startswith("#"):
            continue
        label, kind, _, offset, size = [field.strip() for field in line.split(",")][:5]
        align = 0x10000 if kind == "app" else 0x1000
        at = number(offset) if offset else (at + align - 1) // align * align
        found.append((label, at, number(size)))
        at += number(size)
    return found


@pytest.mark.parametrize(
    ("name", "flash_mb", "gap"),
    [
        ("partitions.csv", 8, (0x7F0000, 64 * 1024)),
        ("partitions_ota_16mb.csv", 16, (0x12000, 56 * 1024)),
        ("partitions_ota_32mb.csv", 32, (0x12000, 56 * 1024)),
        ("partitions_4mb.csv", 4, None),
    ],
)
def test_every_ota_layout_leaves_flash_for_the_journal(name, flash_mb, gap):
    """The move keeps its journal and /state's first blocks in flash no
    partition covers (find_gap). A layout that fills it strands the frames
    with a move under way, and those still to begin one."""
    at, gaps = 0x9000, []
    for _, offset, size in [*partitions(name), ("end", flash_mb * 1024 * 1024, 0)]:
        if offset - at >= 3 * 4096:
            gaps.append((at, offset - at))
        at = offset + size
    assert (gaps[0] if gaps else None) == gap


def test_only_the_8mb_s3_image_goes_without_spiffs():
    """A /state too full to move in place goes over the spare app slot, where
    it fits there. The 16 and 32 MB layouts' does not and the 4 MB one has no
    spare slot: those images keep SPIFFS for it."""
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


def body(source: str, start: str) -> str:
    text = source[source.index(start) :]
    return text[: text.index("\n}\n")]


def test_the_move_comes_before_anything_reads_the_partition():
    """A move the power cut off left a LittleFS beside the SPIFFS: the journal
    is asked for before the superblock is believed."""
    source = (MAIN_DIR / "fos_state_fs.c").read_text()
    mount = body(source, "esp_err_t fos_state_fs_mount(void)")
    assert mount.index("migrate(partition, holds)") < mount.index("mount_spiffs()") < mount.index("mount_littlefs(!holds)")
    glue = body(source, "static esp_err_t migrate(")
    assert "if (holds && !pending && !spare_pending) return ESP_ERR_NOT_FOUND;" in glue
    assert glue.count("< 0) return ESP_FAIL;") == 2  # unread flash says nothing


def test_a_reset_in_a_move_never_boots_the_image_before():
    """That one knows nothing of the journal. An image with SPIFFS waits for
    its trial to end; the one without ends it before the first write."""
    source = (MAIN_DIR / "fos_state_fs.c").read_text()
    assert "s_no_fit || m.scratch_size == 0 || on_trial())) return ESP_ERR_NOT_FOUND;" in body(source, "static esp_err_t migrate(")
    assert "esp_ota_mark_app_valid_cancel_rollback();" in body(source, "static void migrate_before(")
    start = body((MAIN_DIR / "fos_state_migrate.c").read_text(), "static int start_journal(")
    assert start.index("io->before(io->ctx)") < start.index("io->scratch_erase(")
    # The header is the last thing written.
    assert start.rstrip().endswith("return io->scratch_write(io->ctx, 0, head, sizeof(head));")


def test_the_panel_says_a_move_is_under_way():
    """On a fresh move and on a boot that goes on with one (begin runs in
    both), before the first file goes; never through the scenes' runtime."""
    source = (MAIN_DIR / "fos_state_fs.c").read_text()
    begin = body(source, "static int migrate_begin(")
    assert begin.index("migrate_say(m);") < begin.index("mount_littlefs(fresh)")
    assert "fos_status_screen_show_moving(seconds)" in body(source, "static void migrate_say(")
    main = (MAIN_DIR / "main.c").read_text()
    assert main.index("fos_display_init(&display_config)") < main.index("fos_scenes_init() != ESP_OK")


def test_littlefs_is_refused_the_blocks_spiffs_still_has():
    source = (MAIN_DIR / "fos_state_fs.c").read_text()
    erase = body(source, "int __wrap_littlefs_esp_part_erase(const struct lfs_config *c, uint32_t block)\n{")
    assert erase.index("fos_state_migrate_holds(&s_move, block)) return LITTLEFS_CORRUPT;") < erase.index("return __real")
    assert "#define LITTLEFS_CORRUPT (-84)" in source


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
        compiler, "-std=gnu11", "-O2", "-w", "-DLFS_NO_ERROR", "-DLFS_NO_WARN", "-DLFS_NO_DEBUG",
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
