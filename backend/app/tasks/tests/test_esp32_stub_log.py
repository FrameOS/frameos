from __future__ import annotations

import re
import shutil
import subprocess
from pathlib import Path

import pytest

# Runs embedded/esp32/main/tests/test_fos_stub_log.c: which log lines a thin
# client without the Nim runtime (the ESP32-C3, the classic ESP32) sends its
# backend, and when (fos_stub_log.c, used by frameos_nim_stub.c). Same
# arrangement as test_esp32_log_backoff.py: a host test nothing invokes is a
# host test that does not exist.

REPO_ROOT = Path(__file__).resolve().parents[4]
ESP32_DIR = REPO_ROOT / "embedded" / "esp32"
COMPONENT = ESP32_DIR / "components" / "frameos_nim"
SOURCE = COMPONENT / "fos_stub_log.c"
INCLUDE = COMPONENT / "include"
STUB = COMPONENT / "frameos_nim_stub.c"
TEST_SOURCE = ESP32_DIR / "main" / "tests" / "test_fos_stub_log.c"


def test_sources_exist():
    assert SOURCE.is_file(), f"missing {SOURCE}"
    assert TEST_SOURCE.is_file(), f"missing {TEST_SOURCE}"


def test_stub_log_rules_are_pure():
    source = SOURCE.read_text()
    assert "esp_" not in source, "fos_stub_log.c must not pull in IDF headers or calls"
    assert "freertos" not in source


def test_stub_slots_are_the_tested_sizes():
    # The host test holds the longest render:done line to the stub's slot.
    stub = STUB.read_text()
    test = TEST_SOURCE.read_text()
    sizes = []
    for name in ("STUB_BOOTUP_MAX", "STUB_REVISION_MAX", "STUB_DONE_MAX", "STUB_METRICS_MAX"):
        match = re.search(rf"#define {name} (\d+)", stub)
        assert match, f"{name} is not defined in frameos_nim_stub.c"
        sizes.append(int(match.group(1)))
    rig = re.search(r"char bootup\[(\d+)\];\s*char revision\[(\d+)\];\s*char done\[(\d+)\];\s*char metrics\[(\d+)\];", test)
    assert rig, "the test's rig does not declare its four slots"
    assert [int(rig.group(i)) for i in (1, 2, 3, 4)] == sizes


@pytest.mark.skipif(shutil.which("cc") is None, reason="no C compiler on PATH")
def test_fos_stub_log_host_tests_pass(tmp_path: Path):
    binary = tmp_path / "test_fos_stub_log"
    compile_result = subprocess.run(
        ["cc", "-std=c11", "-Wall", "-Wextra", "-Werror", "-O2", "-I", str(INCLUDE), str(SOURCE), str(TEST_SOURCE), "-o", str(binary)],
        capture_output=True,
        text=True,
        timeout=180,
    )
    assert compile_result.returncode == 0, "stub log host tests do not compile:\n" + compile_result.stderr
    run_result = subprocess.run([str(binary)], capture_output=True, text=True, timeout=60)
    assert run_result.returncode == 0, "stub log host tests failed:\n" + run_result.stdout[-4000:]
    summary = re.search(r"(\d+) checks, (\d+) failures", run_result.stdout)
    assert summary is not None
    assert int(summary.group(2)) == 0
    assert int(summary.group(1)) >= 100
