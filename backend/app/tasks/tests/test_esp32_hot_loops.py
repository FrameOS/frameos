from __future__ import annotations

import re
from pathlib import Path

# A proc marked `{.hotLoop.}` is compiled at -O2 by GCC's optimize attribute
# (frameos/src/frameos/hot_loop.nim), in modules built without the -Os passes
# FOS_COLD_OPTIONS names (embedded/esp32/CMakeLists.txt). An explicit `-fno-`
# holds inside an optimize("O2") function, so the attribute names every one of
# them again: the colour fit of an E1002's picture lost 7 ms a render while it
# did not (2026-12-18).

REPO_ROOT = Path(__file__).resolve().parents[4]
HOT_LOOP = REPO_ROOT / "frameos" / "src" / "frameos" / "hot_loop.nim"
# The colour fit's loops are C (docs/esp32-image-size.md, "A color profile's
# arithmetic in C"), with the same attribute written out.
COLORS_C = REPO_ROOT / "frameos" / "src" / "frameos" / "utils" / "fos_asset_colors.c"
CMAKE = REPO_ROOT / "embedded" / "esp32" / "CMakeLists.txt"
SRC = REPO_ROOT / "frameos" / "src"


def cold_passes() -> list[str]:
    # The S3's list and the ESP32-S31's, which is three of the same five.
    blocks = re.findall(r"set\(FOS_COLD_OPTIONS(.*?)\)", CMAKE.read_text(), re.DOTALL)
    assert blocks, "CMakeLists.txt: FOS_COLD_OPTIONS not found"
    passes: list[str] = []
    for block in blocks:
        for flag in block.split():
            assert flag.startswith("-fno-"), f"FOS_COLD_OPTIONS: {flag} is not a pass turned off"
            if flag[len("-fno-") :] not in passes:
                passes.append(flag[len("-fno-") :])
    return passes


def test_every_cold_pass_is_named_again_in_a_hot_loop():
    decl = HOT_LOOP.read_text()
    passes = cold_passes()
    assert passes, "FOS_COLD_OPTIONS names no pass"
    for name in passes:
        assert f'\\"{name}\\"' in decl, f"hot_loop.nim does not turn {name} back on"
    assert '\\"O2\\"' in decl


def test_every_hot_loop_uses_the_one_attribute():
    users = [p for p in SRC.rglob("*.nim") if "{.pragma: hotLoop," in p.read_text()]
    assert users, "no module defines hotLoop"
    for path in users:
        text = path.read_text()
        assert "{.pragma: hotLoop, codegenDecl: hotLoopDecl.}" in text, f"{path}: its own hotLoop attribute"
        assert "import hotLoopDecl" in text, path


def test_the_color_fits_loops_in_c_take_the_same_attribute():
    text = COLORS_C.read_text()
    decl = re.search(r"#ifdef ESP_PLATFORM\n#define FOS_HOT(.*?)#else", text, re.DOTALL)
    assert decl is not None, "fos_asset_colors.c: FOS_HOT not found"
    attribute = decl.group(1)
    assert '"O2"' in attribute
    for name in cold_passes():
        assert f'"{name}"' in attribute, f"fos_asset_colors.c: FOS_HOT does not turn {name} back on"
    # Every loop over a rectangle's or a row's pixels has it.
    loops = re.findall(r"^(FOS_HOT )?void (fos_colors_\w+_rows?(?:_\w+)?)\(", text, re.MULTILINE)
    assert len(loops) >= 8, loops
    for hot, name in loops:
        assert hot, f"{name} is a loop over pixels without FOS_HOT"
