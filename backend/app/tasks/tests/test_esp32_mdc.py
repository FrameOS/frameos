from __future__ import annotations

import re
import shutil
import subprocess
from pathlib import Path

import pytest

from app.utils.samsung_mdc import (
    MdcReply,
    SOURCE_PHONE,
    battery_command,
    content_download_command,
    content_source_command,
    content_json,
    mdc_command,
    parse_battery,
)

# A Samsung EMDX on the network, from an ESP32 (docs/usb-disk.md "The display
# on the network"): embedded/esp32/main/fos_mdc.c writes the bytes the
# backend's port (app/utils/samsung_mdc.py) writes, and this runs its host
# test and holds the bytes that test expects to the port's own.

REPO_ROOT = Path(__file__).resolve().parents[4]
MAIN_DIR = REPO_ROOT / "embedded" / "esp32" / "main"
SOURCE = MAIN_DIR / "fos_mdc.c"
TEST_SOURCE = MAIN_DIR / "tests" / "test_fos_mdc.c"


@pytest.mark.skipif(shutil.which("cc") is None, reason="no C compiler on PATH")
def test_the_mdc_host_tests_pass(tmp_path: Path):
    binary = tmp_path / "test_fos_mdc"
    compile_result = subprocess.run(
        ["cc", "-std=c11", "-Wall", "-Wextra", "-Werror", "-O2", "-I", str(MAIN_DIR), str(SOURCE),
         str(TEST_SOURCE), "-o", str(binary)],
        capture_output=True,
        text=True,
        timeout=180,
    )
    assert compile_result.returncode == 0, "MDC host tests do not compile:\n" + compile_result.stderr
    run_result = subprocess.run([str(binary)], capture_output=True, text=True, timeout=60)
    assert run_result.returncode == 0, "MDC host tests failed:\n" + run_result.stdout[-4000:]
    summary = re.search(r"(\d+) checks, (\d+) failures", run_result.stdout)
    assert summary is not None
    assert int(summary.group(2)) == 0
    assert int(summary.group(1)) >= 50


def _c_string(source: str, name: str) -> str:
    """The C test's `static const char name[] = "..." "...";`, as its bytes."""
    match = re.search(r"static const char " + name + r"\[\] =\s*((?:\"(?:[^\"\\]|\\.)*\"\s*)+);", source)
    assert match is not None, name
    pieces = re.findall(r"\"((?:[^\"\\]|\\.)*)\"", match.group(1))
    return "".join(pieces).encode().decode("unicode_escape")


def test_the_c_test_expects_the_python_ports_bytes():
    source = TEST_SOURCE.read_text()
    assert _c_string(source, "expected") == content_json(
        "http://10.4.0.9:8123/ab12/frameos-7.png",
        "1B4E28BA-2FA1-41D2-883F-0016D3CCA427",
        "frameos-7.png",
        837389,
        "2026-12-19 00:25:00",
    )
    hexes = set(re.findall(r"\"([0-9a-f]{10,})\"", source))
    assert content_download_command("http://10.4.0.9:8123/ab12/content.json").hex() in hexes
    assert battery_command().hex() in hexes
    assert mdc_command(0xB5, b"").hex() in hexes
    assert mdc_command(0xB5, b"\x00").hex() in hexes
    assert content_source_command().hex() in hexes
    assert content_source_command(SOURCE_PHONE).hex() in hexes


def test_the_battery_reads_as_the_ports():
    # What an EM32DX on 1130.7 answered (2026-12-19): 89 % off its charger.
    off = parse_battery(MdcReply(ack=True, command=0x1B, payload=bytes([0x73, 0, 1, 1, 0x59, 2, 0])))
    assert off is not None and off.percent == 89 and not off.plugged_in
    on = parse_battery(MdcReply(ack=True, command=0x1B, payload=bytes([0x73, 0, 1, 1, 0x1D, 2, 2])))
    assert on is not None and on.percent == 29 and on.plugged_in
    source = TEST_SOURCE.read_text()
    assert "0x73, 0x00, 0x01, 0x01, 0x59, 0x02, 0x00" in source
    assert "0x73, 0x00, 0x01, 0x01, 0x1D, 0x02, 0x02" in source
