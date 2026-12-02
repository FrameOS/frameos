from __future__ import annotations

import importlib.util
import shutil
import subprocess
from pathlib import Path

import pytest

# embedded/esp32/tools/zero_data_to_bss.py, which the ESP32 build runs over
# FreeRTOS's and esp_system's archives before the link: a DRAM_ATTR array with
# no initializer (FreeRTOS's 3 KB interrupt stack, the IPC task's semaphore
# buffers) is a block of zeros the image carries in `.dram0.data`; as
# `.bss.<symbol>` it is the same internal RAM, zeroed at startup, and no bytes
# in the image (3,408 bytes, 2026-12-02). Checked here with the host's
# compiler and binutils: what moves, what must not, and that a program linked
# from the rewritten archive sees the same values.

REPO_ROOT = Path(__file__).resolve().parents[4]
TOOL = REPO_ROOT / "embedded" / "esp32" / "tools" / "zero_data_to_bss.py"
PROJECT = REPO_ROOT / "embedded" / "esp32" / "CMakeLists.txt"
TOOLS = ("cc", "ar", "objcopy", "readelf")

SOURCE = """
#include <stdio.h>
#include <string.h>
int target = 7;
/* What DRAM_ATTR without an initializer is: zeros in a .dram1.<n> section. */
__attribute__((section(".dram1.0"))) unsigned char stack[3072];
/* Not all zeros: stays. */
__attribute__((section(".dram1.1"))) int table[32] = {1, 2, 3};
/* All zeros on disk, but a pointer the linker fills in: stays. */
__attribute__((section(".dram1.2"))) int *pointers[16] = {&target};
/* Read-only DRAM data (a DRAM_STR): stays. */
__attribute__((section(".dram1.3"))) const unsigned char quiet[128];
/* Too small to be worth a section of its own: stays. */
__attribute__((section(".dram1.4"))) unsigned char tiny[8];
int main(void) {
    unsigned sum = 0;
    for (unsigned i = 0; i < sizeof stack; i++) sum += stack[i];
    stack[100] = 5;
    printf("%u %d %d %d %d %d\\n", sum, stack[100], table[2], *pointers[0], quiet[3], tiny[1]);
    return 0;
}
"""


def load_tool():
    spec = importlib.util.spec_from_file_location("zero_data_to_bss", TOOL)
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module


def build_archive(tmp_path: Path) -> Path:
    source = tmp_path / "port.c"
    source.write_text(SOURCE)
    obj = tmp_path / "port.c.obj"
    subprocess.run(["cc", "-c", "-O1", "-fno-common", str(source), "-o", str(obj)], check=True)
    archive = tmp_path / "libfreertos.a"
    subprocess.run(["ar", "rcs", str(archive), str(obj)], check=True)
    return archive


def link_and_run(tmp_path: Path, archive: Path, name: str) -> str:
    exe = tmp_path / name
    subprocess.run(["cc", "-o", str(exe), "-Wl,--whole-archive", str(archive), "-Wl,--no-whole-archive"], check=True)
    return subprocess.run([str(exe)], check=True, capture_output=True, text=True).stdout


def sections(path: Path) -> str:
    return subprocess.run(["readelf", "-SW", str(path)], check=True, capture_output=True, text=True).stdout


def test_the_build_runs_it_before_the_link():
    assert TOOL.is_file(), f"missing {TOOL}"
    text = PROJECT.read_text()
    assert "tools/zero_data_to_bss.py" in text
    assert "PRE_LINK" in text


@pytest.mark.skipif(any(shutil.which(tool) is None for tool in TOOLS), reason="no host C toolchain")
def test_only_zero_filled_writable_unrelocated_sections_move(tmp_path: Path):
    archive = build_archive(tmp_path)
    tool = load_tool()
    obj = tmp_path / "port.c.obj"
    assert tool.candidates(obj.read_bytes(), 64) == [(".dram1.0", ".bss.stack")]


@pytest.mark.skipif(any(shutil.which(tool) is None for tool in TOOLS), reason="no host C toolchain")
def test_the_rewritten_archive_links_and_reads_the_same(tmp_path: Path):
    archive = build_archive(tmp_path)
    before = link_and_run(tmp_path, archive, "before")
    tool = load_tool()
    assert tool.main(["--objcopy", "objcopy", "--ar", "ar", str(archive)]) == 0
    subprocess.run(["ar", "x", str(archive), "port.c.obj"], cwd=tmp_path, check=True)
    listing = sections(tmp_path / "port.c.obj")
    assert ".dram1.0" not in listing
    assert [line for line in listing.splitlines() if ".bss.stack" in line and "NOBITS" in line]
    assert ".dram1.1" in listing and ".dram1.2" in listing and ".dram1.3" in listing
    after = link_and_run(tmp_path, archive, "after")
    assert after == before == "0 5 3 7 0 0\n"
    # A second run finds nothing left to move.
    copy = (tmp_path / "port.c.obj").read_bytes()
    assert tool.candidates(copy, 64) == []
