from __future__ import annotations

import re
import shutil
import subprocess
from pathlib import Path

import pytest

# Runs embedded/esp32/main/tests/test_fos_panic_note.c.
#
# Same arrangement as test_esp32_wake.py next door: host tests that nothing
# invokes are host tests that do not exist.
#
# fos_panic_note.c notes where a panic stopped in memory a software reset
# keeps, and the next boot's wake line says it (the ESP-Mosaico's TinyUSB
# console never shows ESP-IDF's panic output). The handler is the device's;
# what the wake line says of a note, whatever RTC memory held, is pure and
# tested here.

REPO_ROOT = Path(__file__).resolve().parents[4]
ESP32_DIR = REPO_ROOT / "embedded" / "esp32"
MAIN_DIR = ESP32_DIR / "main"
NOTE_SOURCE = MAIN_DIR / "fos_panic_note.c"
JSON_GUARD_SOURCE = MAIN_DIR / "fos_json_guard.c"
NOTE_TEST_SOURCE = MAIN_DIR / "tests" / "test_fos_panic_note.c"
CMAKE_LISTS = MAIN_DIR / "CMakeLists.txt"


def test_sources_exist():
    for path in (NOTE_SOURCE, JSON_GUARD_SOURCE, NOTE_TEST_SOURCE):
        assert path.is_file(), f"missing {path}"


def test_handler_is_wrapped():
    """The note is written by a wrap of IDF's panic handler: without the
    linker flag (and its -u, the only reference being IDF's) it never runs."""
    cmake = CMAKE_LISTS.read_text()
    assert '"fos_panic_note.c"' in cmake
    assert "--wrap=esp_panic_handler" in cmake
    assert "-u __wrap_esp_panic_handler" in cmake


@pytest.mark.skipif(shutil.which("cc") is None, reason="no C compiler on PATH")
def test_fos_panic_note_host_tests_pass(tmp_path: Path):
    binary = tmp_path / "test_fos_panic_note"
    compile_result = subprocess.run(
        [
            "cc",
            "-std=c11",
            "-Wall",
            "-Wextra",
            "-Werror",
            "-O2",
            "-I",
            str(MAIN_DIR),
            str(NOTE_SOURCE),
            str(JSON_GUARD_SOURCE),
            str(NOTE_TEST_SOURCE),
            "-o",
            str(binary),
        ],
        capture_output=True,
        text=True,
        timeout=180,
    )
    assert compile_result.returncode == 0, (
        "panic note host tests do not compile:\n" + compile_result.stderr
    )

    run_result = subprocess.run(
        [str(binary)], capture_output=True, text=True, timeout=180
    )
    assert run_result.returncode == 0, (
        "panic note host tests failed:\n" + run_result.stdout[-4000:]
    )

    # Assert the count too: a binary that asserted nothing would also exit 0.
    summary = re.search(r"(\d+) checks, (\d+) failures", run_result.stdout)
    assert summary is not None, (
        "could not find the check summary in the output:\n" + run_result.stdout[-4000:]
    )
    assert int(summary.group(1)) >= 10
    assert int(summary.group(2)) == 0
