from __future__ import annotations

import importlib.util
import os
import re
import shutil
import subprocess
from pathlib import Path

import pytest

# embedded/esp32/tools/veneer_calls.py, which the ESP32 build runs before the
# link: the Nim runtime's and QuickJS's calls to ROM and IRAM (memcpy, the
# soft-float helpers, free) are renamed to a veneer in one of three islands in
# flash (components/frameos_nim/fos_veneer_island.h), so that each is a
# three-byte CALL8 instead of a six-byte L32R + CALLX8: 9,408 bytes of the
# 8 MB image (2026-12-02). Checked here with the host's compiler and binutils:
# which names are renamed (only those an object only calls), where the islands
# go in the link order, and that a second run changes nothing.

REPO_ROOT = Path(__file__).resolve().parents[4]
ESP32 = REPO_ROOT / "embedded" / "esp32"
TOOL = ESP32 / "tools" / "veneer_calls.py"
HEADER = ESP32 / "components" / "frameos_nim" / "fos_veneer_island.h"
NIM_COMPONENT = ESP32 / "components" / "frameos_nim" / "CMakeLists.txt"
PROJECT = ESP32 / "CMakeLists.txt"
TOOLS = ("cc", "ar", "objcopy", "nm")

CALLER = """
#include <stddef.h>
void *memcpy(void *, const void *, size_t);
size_t strlen(const char *);
void *copy(void *d, const void *s, size_t n) { return memcpy(d, s, n); }
size_t measure(const char *s) { return strlen(s); }
/* strlen's address is taken here: that name stays the function's own. */
size_t (*measurer)(const char *) = strlen;
"""


def load_tool():
    spec = importlib.util.spec_from_file_location("veneer_calls", TOOL)
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module


def order_line(archive: str, member: str) -> str:
    return f"  *{archive}:{member.replace('@', '?')}(.literal .literal.* .text .text.*)\n"


def test_the_build_runs_it_and_has_every_island():
    tool = load_tool()
    project = PROJECT.read_text()
    assert "tools/veneer_calls.py" in project and "PRE_LINK" in project
    nim = NIM_COMPONENT.read_text()
    for island in tool.ISLANDS:
        source = ESP32 / "components" / "frameos_nim" / f"fos_veneer_island_{island}.c"
        assert f"#define FOS_VENEER_ISLAND {island}\n" in source.read_text()
        assert f'"fos_veneer_island_{island}.c"' in nim
        assert f'"-u fos_veneer_island_{island}"' in nim
    # The modules that keep their direct calls (the DMA copy's callback runs
    # in an IRAM interrupt).
    assert '"fos_rows.c" "fos_dma_copy.c" "quickjs_hot.c"' in nim
    assert "FRAMEOS_NIM_HOT_MODULES" in nim


def test_the_targets_are_read_from_the_header():
    tool = load_tool()
    targets = tool.read_targets(HEADER)
    assert len(targets) == len(set(targets))
    for name in ("memcpy", "memset", "free", "__adddf3", "__muldf3", "__divdi3"):
        assert name in targets
    # setjmp is not one: it stays a direct call.
    assert "setjmp" not in targets
    assert all(re.fullmatch(r"\w+", name) for name in targets)


def test_islands_go_where_the_code_needs_them():
    tool = load_tool()
    kb = 1024
    members = [f"m{i}.c.obj" for i in range(20)]
    sizes = {("libframeos_nim.a", m): int(100 * kb / tool.KEPT) + 1 for m in members}
    lines = [".flash.text : {\n", *(order_line("libframeos_nim.a", m) for m in members), "}\n"]
    # An island from an earlier run is dropped and put back where it belongs.
    stale = order_line("libframeos_nim.a", "fos_veneer_island_c.c.obj")
    order, middle, islands = tool.place([*lines[:3], stale, *lines[3:]], sizes)
    # 2 MB of code: a at 320 KB, b at 960 KB, c at 1600 KB.
    assert sorted(islands) == ["a", "b", "c"]
    assert [islands[n] // kb for n in ("a", "b", "c")] == [400, 1000, 1600]
    assert sum("fos_veneer_island_" in line for line in order) == 3
    assert order.index(order_line("libframeos_nim.a", "fos_veneer_island_a.c.obj")) == 5
    assert middle[("libframeos_nim.a", "m0.c.obj")] == 50 * kb
    # Again: the same order.
    assert tool.place(order, sizes)[0] == order
    # Little code: one island, after it.
    small = {key: size for key, size in sizes.items() if key[1] in members[:2]}
    order, _, islands = tool.place(lines[:3] + lines[-1:], small)
    assert list(islands) == ["a"]
    assert order[-2] == order_line("libframeos_nim.a", "fos_veneer_island_a.c.obj")


@pytest.mark.skipif(any(shutil.which(tool) is None for tool in TOOLS), reason="no host C toolchain")
def test_calls_are_renamed_and_addresses_are_not(tmp_path: Path):
    tool = load_tool()
    source = tmp_path / "caller.c"
    source.write_text(CALLER)
    subprocess.run(["cc", "-c", "-O1", "-fno-builtin", str(source), "-o", str(tmp_path / "caller.c.obj")], check=True)
    for island in tool.ISLANDS:
        # Off the Xtensa an island compiles to nothing; it only has to be there.
        (tmp_path / f"i{island}.c").write_text("int fos_veneer_island_placeholder;\n")
        subprocess.run(
            ["cc", "-c", str(tmp_path / f"i{island}.c"), "-o", str(tmp_path / f"fos_veneer_island_{island}.c.obj")],
            check=True,
        )
    archive = tmp_path / "libframeos_nim.a"
    members = ["caller.c.obj", *(f"fos_veneer_island_{i}.c.obj" for i in tool.ISLANDS)]
    subprocess.run(["ar", "rcs", str(archive), *members], cwd=tmp_path, check=True)
    built = archive.stat().st_mtime_ns - 10**9
    os.utime(archive, ns=(built, built))
    order = tmp_path / "link_order.ld"
    order.write_text(".flash.text : {\n" + order_line("libframeos_nim.a", "caller.c.obj") + "}\n")

    argv = [
        "--objcopy",
        "objcopy",
        "--ar",
        "ar",
        "--order-ld",
        str(order),
        "--targets",
        str(HEADER),
        "--island-archive",
        str(archive),
        "--rename",
        str(archive),
        str(archive),
    ]
    assert tool.main(argv) == 0
    # Renamed in place, the archive keeps its time: what ninja made from it
    # before the link (sections.ld) is not stale, and the next build links nothing.
    assert archive.stat().st_mtime_ns == built
    subprocess.run(["ar", "x", str(archive), "caller.c.obj"], cwd=tmp_path, check=True)
    undefined = subprocess.run(
        ["nm", "-u", str(tmp_path / "caller.c.obj")], check=True, capture_output=True, text=True
    ).stdout.split()
    assert "fos_va_memcpy" in undefined and "memcpy" not in undefined
    assert "strlen" in undefined and "fos_va_strlen" not in undefined
    first = order.read_text()
    assert "fos_veneer_island_a.c.obj" in first

    # A second run renames nothing and leaves the order as it is.
    before = archive.read_bytes()
    assert tool.main(argv) == 0
    assert archive.read_bytes() == before
    assert order.read_text() == first


# ESP-IDF's archives (--idf) call through island d. What sections.ld sends
# anywhere but flash keeps its direct calls: a whole archive, one object, one
# function of an object.
SECTIONS_LD = """\
SECTIONS
{
  .iram0.text :
  {
    *(.iram1 .iram1.*)
    *libfreertos.a:(.literal .literal.* .text .text.*)
    *libheap.a:tlsf.*(.literal.tlsf_malloc .text.tlsf_malloc)
    *libcoexist.a:(.coexiram .coexiram.*)
  }
  .dram0.data :
  {
    *liblwip.a:sockets.*(.rodata .rodata.*)
  }
  .flash.text :
  {
    *(EXCLUDE_FILE(*libfreertos.a *libheap.a:tlsf.*) .literal EXCLUDE_FILE(*libfreertos.a) .text)
    *libdriver.a:gpio.*(.literal.gpio_set_level .text.gpio_set_level)
  }
}
"""


def test_what_sections_ld_keeps_out_of_flash(tmp_path: Path):
    tool = load_tool()
    script = tmp_path / "sections.ld"
    script.write_text(SECTIONS_LD)
    patterns = tool.not_in_flash(script)
    assert tool.elsewhere("libfreertos.a", "tasks.c.obj", patterns)
    assert tool.elsewhere("libheap.a", "tlsf.c.obj", patterns)
    assert not tool.elsewhere("libheap.a", "heap_caps.c.obj", patterns)
    assert tool.elsewhere("libcoexist.a", "coexist.o", patterns)
    # Data in DRAM moves no code; a flash statement is flash.
    assert not tool.elsewhere("liblwip.a", "sockets.c.obj", patterns)
    assert not tool.elsewhere("libdriver.a", "gpio.c.obj", patterns)


def test_island_d_stands_in_the_middle_of_esp_idf():
    tool = load_tool()
    kb = 1024
    own = [".flash.text : {\n", order_line("libframeos_nim.a", "m.c.obj"), "}\n"]
    sizes = {("liblwip.a", f"o{i}.c.obj"): int(100 * kb / tool.IDF_KEPT) + 1 for i in range(8)}
    order, middle, island = tool.place_idf(own, sizes, 1000 * kb)
    assert island == 1400 * kb
    d = order.index(f"  *libframeos_nim.a:{tool.ISLAND_MEMBER.format('d')}{tool.SECTION_PATTERNS}\n")
    assert order[1] == own[1] and order[-1] == "}\n"
    assert sum(line.startswith("  /*idf*/ *liblwip.a:") for line in order) == 8
    assert order[d - 1].startswith("  /*idf*/ *liblwip.a:o3.c.obj")
    assert middle[("liblwip.a", "o0.c.obj")] == 1050 * kb
    # Again from its own output: the same.
    assert tool.place_idf(order, sizes, 1000 * kb)[0] == order


@pytest.mark.skipif(any(shutil.which(tool) is None for tool in TOOLS), reason="no host C toolchain")
def test_esp_idf_calls_go_to_island_d_and_iram_objects_keep_theirs(tmp_path: Path):
    tool = load_tool()
    for name in ("caller", "tlsf"):
        source = tmp_path / f"{name}.c"
        source.write_text(CALLER)
        subprocess.run(["cc", "-c", "-O1", "-fno-builtin", str(source), "-o", str(tmp_path / f"{name}.c.obj")], check=True)
    for island in (*tool.ISLANDS, "d"):
        (tmp_path / f"i{island}.c").write_text("int fos_veneer_island_placeholder;\n")
        subprocess.run(
            ["cc", "-c", str(tmp_path / f"i{island}.c"), "-o", str(tmp_path / f"fos_veneer_island_{island}.c.obj")],
            check=True,
        )
    nim = tmp_path / "libframeos_nim.a"
    subprocess.run(["ar", "rcs", str(nim), *(f"fos_veneer_island_{i}.c.obj" for i in (*tool.ISLANDS, "d"))], cwd=tmp_path, check=True)
    heap = tmp_path / "libheap.a"
    subprocess.run(["ar", "rcs", str(heap), "caller.c.obj", "tlsf.c.obj"], cwd=tmp_path, check=True)
    script = tmp_path / "sections.ld"
    script.write_text(SECTIONS_LD)
    order = tmp_path / "link_order.ld"
    order.write_text(".flash.text : {\n" + order_line("libframeos_nim.a", "fos_veneer_island_a.c.obj") + "}\n")
    argv = [
        "--objcopy", "objcopy", "--ar", "ar", "--order-ld", str(order), "--targets", str(HEADER),
        "--island-archive", str(nim), "--sections-ld", str(script), "--idf", str(heap), str(nim),
    ]
    assert tool.main(argv) == 0
    subprocess.run(["ar", "x", str(heap)], cwd=tmp_path, check=True)

    def undefined(member: str) -> list[str]:
        return subprocess.run(["nm", "-u", str(tmp_path / member)], check=True, capture_output=True, text=True).stdout.split()

    assert "fos_vd_memcpy" in undefined("caller.c.obj") and "memcpy" not in undefined("caller.c.obj")
    # sections.ld puts a function of tlsf in IRAM: all of it keeps direct calls.
    assert "memcpy" in undefined("tlsf.c.obj")
    text = order.read_text()
    assert "*libheap.a:caller.c.obj" in text and "tlsf.c.obj" not in text
    assert "fos_veneer_island_d.c.obj" in text
    # Again: nothing renamed twice, the order as it was.
    before = (heap.read_bytes(), text)
    assert tool.main(argv) == 0
    assert (heap.read_bytes(), order.read_text()) == before


@pytest.mark.skipif(any(shutil.which(tool) is None for tool in TOOLS), reason="no host C toolchain")
def test_an_esp_idf_object_the_order_names_calls_through_the_islands_around_it(tmp_path: Path):
    # link_order.txt may name objects of ESP-IDF's and the toolchain's (cJSON,
    # libm): such an object stands among FrameOS's own, far from island d.
    tool = load_tool()
    for name in ("near", "far"):
        source = tmp_path / f"{name}.c"
        source.write_text(CALLER)
        subprocess.run(["cc", "-c", "-O1", "-fno-builtin", str(source), "-o", str(tmp_path / f"{name}.c.obj")], check=True)
    for island in (*tool.ISLANDS, "d"):
        (tmp_path / f"i{island}.c").write_text("int fos_veneer_island_placeholder;\n")
        subprocess.run(
            ["cc", "-c", str(tmp_path / f"i{island}.c"), "-o", str(tmp_path / f"fos_veneer_island_{island}.c.obj")],
            check=True,
        )
    nim = tmp_path / "libframeos_nim.a"
    subprocess.run(["ar", "rcs", str(nim), *(f"fos_veneer_island_{i}.c.obj" for i in (*tool.ISLANDS, "d"))], cwd=tmp_path, check=True)
    json = tmp_path / "libjson.a"
    subprocess.run(["ar", "rcs", str(json), "near.c.obj", "far.c.obj"], cwd=tmp_path, check=True)
    script = tmp_path / "sections.ld"
    script.write_text(SECTIONS_LD)
    order = tmp_path / "link_order.ld"
    order.write_text(
        ".flash.text : {\n"
        + order_line("libframeos_nim.a", "fos_veneer_island_a.c.obj")
        + order_line("libjson.a", "near.c.obj")
        + "}\n"
    )
    argv = [
        "--objcopy", "objcopy", "--ar", "ar", "--order-ld", str(order), "--targets", str(HEADER),
        "--island-archive", str(nim), "--sections-ld", str(script), "--idf", str(json), str(nim),
    ]
    assert tool.main(argv) == 0
    subprocess.run(["ar", "x", str(json)], cwd=tmp_path, check=True)

    def undefined(member: str) -> list[str]:
        return subprocess.run(["nm", "-u", str(tmp_path / member)], check=True, capture_output=True, text=True).stdout.split()

    assert "fos_va_memcpy" in undefined("near.c.obj") and "fos_vd_memcpy" not in undefined("near.c.obj")
    assert "fos_vd_memcpy" in undefined("far.c.obj")
    text = order.read_text()
    # Named once, where the order put it; the other after FrameOS's own.
    assert text.count("near.c.obj") == 1 and "/*idf*/ *libjson.a:near.c.obj" not in text
    assert "/*idf*/ *libjson.a:far.c.obj" in text
    before = (json.read_bytes(), text)
    assert tool.main(argv) == 0
    assert (json.read_bytes(), order.read_text()) == before


def test_island_d_is_built_and_its_targets_are_calls():
    tool = load_tool()
    source = ESP32 / "components" / "frameos_nim" / "fos_veneer_island_d.c"
    assert "#define FOS_VENEER_ISLAND d\n" in source.read_text()
    assert '"fos_veneer_island_d.c"' in NIM_COMPONENT.read_text()
    assert "-u fos_veneer_island_d" in PROJECT.read_text()
    targets = tool.read_targets(HEADER, tool.IDF_TARGETS)
    assert len(targets) == len(set(targets)) and "esp_log" in targets and "memcpy" in targets
    for never in ("setjmp", "longjmp", "_frxt_setup_switch", "_xtos_set_intlevel"):
        assert never not in targets


def test_every_archive_of_frameos_own_has_its_calls_renamed():
    # The same five archives are placed (their objects' sizes say where the
    # islands go) and renamed: the shell's, the display component's and
    # monocypher's calls that the compiler wrote by itself (memset, __divdi3,
    # soft-float) have no name in the source for fos_veneers.h to rename.
    project = PROJECT.read_text()
    own = "foreach(fos_veneer_component frameos_nim frameos_quickjs main frameos_display monocypher)\n"
    assert project.count(own) == 2
    first = project.index(own)
    assert '"--rename=$<TARGET_FILE:${fos_veneer_lib}>"' in project[first : project.index("endforeach()", first)]
    # An object with IRAM code keeps its direct calls whatever archive it is in.
    assert "has_iram(obj)" in TOOL.read_text()
