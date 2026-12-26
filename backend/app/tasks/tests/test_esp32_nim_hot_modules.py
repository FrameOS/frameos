from __future__ import annotations

import codecs
import re
from pathlib import Path

# The ESP32 image compiles a few Nim modules at -O2 instead of -Os: pixie's
# raster (paths, images, blends, internal, rgb565, common, paints),
# frameos/utils/resample and the two modules of frameos.pixels and frameos.ops. components/frameos_nim/CMakeLists.txt picks them by
# the name of the C file Nim generates for each, and that name depends on the
# Nim build: the official one (the Docker image, CI, every release) writes
# `@m..@s..@spixie@ssrc@spixie@spaths.nim.c`, nixpkgs' (the flox dev shell)
# ROT13s it. The list held only the ROT13 names, so every CI and release image
# drew DVD Logo Bounce on the SenseCAP Indicator ~5 ms a frame slower than the
# bench builds it was measured on (2026-11-10). ci_build_image.sh checks the
# built image; this checks the list itself.

REPO_ROOT = Path(__file__).resolve().parents[4]
ESP32_DIR = REPO_ROOT / "embedded" / "esp32"
CMAKE = ESP32_DIR / "components" / "frameos_nim" / "CMakeLists.txt"
CI_BUILD = ESP32_DIR / "ci_build_image.sh"

# Module paths as Nim names them, relative to the source roots it mangles.
MODULE_ROOTS = {
    "pixie": REPO_ROOT / "frameos" / "pixie" / "src",
    "frameos": REPO_ROOT / "frameos" / "src",
}


def _hot_names(text: str) -> list[str]:
    block = re.search(r"set\(FRAMEOS_NIM_HOT_MODULES(.*?)\)\s*\n", text, re.DOTALL)
    assert block is not None, "CMakeLists.txt: FRAMEOS_NIM_HOT_MODULES not found"
    return re.findall(r'"([^"]+\.nim\.c)"', block.group(1))


def _plain_module(name: str) -> str:
    """`@spixie@spaths.nim.c` -> `pixie/paths`."""
    assert name.startswith("@s") and name.endswith(".nim.c"), name
    return name[len("@s") : -len(".nim.c")].replace("@s", "/")


def _rot13(name: str) -> str:
    """nixpkgs' Nim scrambles the module path, not the `.nim.c` it ends in."""
    return codecs.encode(name[: -len(".nim.c")], "rot13") + ".nim.c"


def test_every_hot_module_is_listed_as_both_nim_builds_name_it():
    names = _hot_names(CMAKE.read_text())
    plain = [n for n in names if n.startswith("@s")]
    scrambled = [n for n in names if n.startswith("@f")]
    assert len(plain) + len(scrambled) == len(names), f"a name that is neither form: {names}"
    assert plain, "no plain (official Nim) names: a Docker/CI build would compile every hot module at -Os"
    for name in plain:
        assert _rot13(name) in scrambled, f"{name} has no ROT13 twin for the flox Nim"
    for name in scrambled:
        assert _rot13(name) in plain, f"{name} has no plain twin for the official Nim"


def test_every_hot_module_exists():
    for name in _hot_names(CMAKE.read_text()):
        if not name.startswith("@s"):
            continue
        module = _plain_module(name)
        root, _, rest = module.partition("/")
        source = MODULE_ROOTS[root] / root / f"{rest}.nim"
        assert source.is_file(), f"{name} names {source.relative_to(REPO_ROOT)}, which does not exist"


def test_the_image_build_checks_the_same_modules():
    """ci_build_image.sh fails a build whose hot modules came out without -O2."""
    names = set(_hot_names(CMAKE.read_text()))
    check = CI_BUILD.read_text()
    assert "compile_commands.json" in check and "built without -O2" in check
    checked = set(re.findall(r'"(@[sf][^"]+\.nim\.c)"', check))
    assert checked == names, (
        "ci_build_image.sh checks a different set than CMakeLists.txt compiles at -O2: "
        f"only in CMake {sorted(names - checked)}, only in the check {sorted(checked - names)}"
    )


# pixie/paths is an -O2 module of which a third is loops. What no loop waits
# on is marked `{.rarely.}` there (GCC's `cold`: compiled for size), and what
# is left unmarked is what a profile of every sample scene found the time in
# (docs/esp32-image-size.md "The rasterizer's setup is built for size"), with
# what those procs call on the way to their loops. A mark on one of them is a
# slower frame nobody is told of, and one on a proc they call makes the
# compiler lay the caller out as if the call seldom happened.
PATHS = MODULE_ROOTS["pixie"] / "pixie" / "paths.nim"
PATHS_LOOPS = [
    # a path's points
    "proc transform*(path: Path, mat: Mat3)",
    "proc transform(shapes: var seq[Polygon]",
    "proc parameterCount(",
    "proc addSegment(",
    "proc addCubic(",
    "proc addQuadratic(",
    "proc shapesToSegments(",
    "proc computeBounds(segments:",
    # the scanlines
    "proc initPartitionEntry(",
    "proc requiresAntiAliasing(entries:",
    "proc partitionSegments(",
    "proc maxEntryCount(",
    "proc sortHits(",
    "proc computeCoverage(",
    "proc fillGrey(",
    "proc clearUnsafe(",
    "proc fillCoverage565(",
    "proc fillCoverageGrey(",
    "proc blendLineCoverageOverwrite(",
    "proc blendLineCoverageNormal(",
    "proc blendLineCoverageMask(",
    "proc fillCoverage(",
    "proc blendLineNormal(",
    "proc blendLineMask(",
    "proc fillHits565(",
    "proc blendSpanGrey(",
    "proc fillHitsGrey(",
    "proc fillHits(",
    "proc fillShapes(",
    # a gradient's rows
    "proc storeGreyLine(",
    "proc storeColor(",
    "proc storeColorLine(",
    "proc gradientFillSpan(",
    "proc gradientFillRows(",
    # masks and glyphs from the caches, a box on whole pixels
    "proc rasterizeMask(",
    "proc spanFill(",
    "proc blitMask(",
    "proc blitGlyph(",
    "proc onWholePixels*(path: Path, transform: Mat3, bounds: var Rect)",
    "proc fillWholePixels(",
    # a stroke's points
    "proc makeCircle(",
    "proc makeRect(",
    "proc addRoundJoin(",
    "proc addJoin(",
]
# The largest of what is built for size: a fill's and a stroke's setup, the
# parse of a path's text, a glyph or a mask made for its cache.
PATHS_SETUP = [
    "proc parsePath*(",
    "proc commandsToShapes(",
    "proc strokeShapes(",
    "proc rasterizeGlyph(",
    "proc fillGlyph*(",
    "proc fillFromCoverageCache(",
    "proc fillGradientBox(",
    "proc fillPath*(",
    "proc strokePath*(",
]


def _signatures(source: str) -> dict[str, str]:
    """Every proc's signature, from `proc` to the `=` that ends it."""
    lines = source.split("\n")
    found: dict[str, str] = {}
    for at, line in enumerate(lines):
        if not line.lstrip().startswith("proc "):
            continue
        depth, end = 0, at
        while True:
            code = re.sub(r'"[^"]*"', "", lines[end].split("#")[0])
            depth += code.count("(") + code.count("[") - code.count(")") - code.count("]")
            if depth == 0 and code.rstrip().endswith("="):
                break
            end += 1
            if end - at > 24:
                break
        found[" ".join(piece.strip() for piece in lines[at : end + 1])] = lines[end]
    return found


def _marked(signatures: dict[str, str], prefix: str) -> list[bool]:
    return ["rarely" in last for signature, last in signatures.items() if signature.startswith(prefix)]


def test_the_rasterizers_loops_are_not_marked_rarely():
    signatures = _signatures(PATHS.read_text())
    for prefix in PATHS_LOOPS:
        marks = _marked(signatures, prefix)
        assert len(marks) == 1, f"paths.nim: {len(marks)} procs start `{prefix}`"
        assert not marks[0], f"paths.nim: `{prefix}` holds a loop a frame waits on, and is marked rarely"


def test_the_rasterizers_setup_is_marked_rarely():
    source = PATHS.read_text()
    assert "{.pragma: rarely, codegenDecl: rarelyDecl.}" in source
    common = (MODULE_ROOTS["pixie"] / "pixie" / "common.nim").read_text()
    assert 'const rarelyDecl* = "__attribute__((cold)) $# $#$#"' in common
    signatures = _signatures(source)
    for prefix in PATHS_SETUP:
        marks = _marked(signatures, prefix)
        assert len(marks) == 1, f"paths.nim: {len(marks)} procs start `{prefix}`"
        assert marks[0], f"paths.nim: `{prefix}` is setup, compiled at -O2 again"
    # Unmarked is the exception, and every exception is on the list above: a
    # proc added to paths.nim is marked, or its loop is named here with the
    # profile that says so. (`{.inline.}` procs are compiled where they are
    # called, as their caller is.)
    unmarked = [s for s, last in signatures.items() if "rarely" not in last and "inline" not in last.lower()]
    others = sorted(s for s in unmarked if not any(s.startswith(prefix) for prefix in PATHS_LOOPS))
    assert not others, "paths.nim: procs neither a loop nor marked rarely:\n  " + "\n  ".join(others)
