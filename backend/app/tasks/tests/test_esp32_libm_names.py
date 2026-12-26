from __future__ import annotations

import re
from pathlib import Path

# Reads embedded/esp32/CMakeLists.txt, ci_build_image.sh and
# main/tests/libm_names.c.
#
# The ESP32-S3 image links libm's public names (pow, sqrt, log, ...) straight
# to the functions under newlib's errno wrappers (FOS_LIBM_NAMES). That is the
# same numbers only while a wrapper changes nothing but errno, which newlib
# itself is asked in the firmware job's QEMU leg: main/tests/libm_names.c,
# every name against the function under it. A name on the link's list that
# the program does not ask about is a name nobody held.

REPO_ROOT = Path(__file__).resolve().parents[4]
ESP32 = REPO_ROOT / "embedded" / "esp32"
CMAKE = ESP32 / "CMakeLists.txt"
PROGRAM = ESP32 / "main" / "tests" / "libm_names.c"
CI = ESP32 / "ci_build_image.sh"


def _linked() -> list[str]:
    match = re.search(r"set\(FOS_LIBM_NAMES\s+([^)]*)\)", CMAKE.read_text())
    assert match, "CMakeLists.txt no longer has FOS_LIBM_NAMES"
    return match.group(1).split()


def _asked() -> dict[str, list[str]]:
    text = PROGRAM.read_text()
    lists = {}
    for kind in ("DOUBLE_1", "DOUBLE_2", "FLOAT_1", "FLOAT_2"):
        match = re.search(rf"#define FOS_LIBM_{kind}\(X\)(.*)", text)
        assert match, f"libm_names.c no longer has FOS_LIBM_{kind}"
        lists[kind] = re.findall(r"X\((\w+)\)", match.group(1))
    return lists


def test_every_name_the_link_changes_is_asked_about():
    linked = _linked()
    asked = [name for names in _asked().values() for name in names]
    assert len(set(linked)) == len(linked) and len(set(asked)) == len(asked)
    assert set(linked) == set(asked), (
        "FOS_LIBM_NAMES (CMakeLists.txt) and the lists of main/tests/libm_names.c differ: "
        f"{sorted(set(linked) ^ set(asked))}"
    )


def test_a_name_is_asked_with_its_own_arguments():
    # A float function called as a double one would be held to nothing: C
    # converts the arguments without a word.
    asked = _asked()
    for kind, names in asked.items():
        for name in names:
            assert name.endswith("f") == kind.startswith("FLOAT"), f"{name} is listed under {kind}"
    two = {"pow", "fmod", "hypot", "atan2", "atan2f", "powf", "fmodf", "hypotf"}
    for name in asked["DOUBLE_1"] + asked["FLOAT_1"]:
        assert name not in two, f"{name} takes two arguments"
    for name in asked["DOUBLE_2"] + asked["FLOAT_2"]:
        assert name in two, f"{name} takes one argument"


def test_the_link_names_the_function_under_each_wrapper_on_the_s3_alone():
    text = CMAKE.read_text()
    start = text.index("if(CONFIG_IDF_TARGET_ESP32S3)")
    at = text.index("set(FOS_LIBM_NAMES")
    assert start < at, "FOS_LIBM_NAMES is set outside the ESP32-S3's block"
    # Another chip's newlib was not asked: the block that holds the list ends
    # after it, with no other chip's block opened between.
    assert "CONFIG_IDF_TARGET_" not in text[start + 10 : at]
    assert '"-Wl,--defsym=${fos_libm_name}=__ieee754_${fos_libm_name}"' in text


def test_the_firmware_job_asks_newlib():
    text = CI.read_text()
    assert "main/tests/libm_names.c" in text
    assert "-specs=sim.elf.specs -specs=sys.qemu.specs" in text
    assert "qemu-system-xtensa -machine esp32s3" in text
    # It refuses anything but a full count with nothing different: a program
    # that printed nothing, or stopped early, is no answer.
    assert re.search(r"libm_names: same \[0-9\]\{6,\}, different 0", text)
    program = PROGRAM.read_text()
    assert 'printf("libm_names: same %ld, different %ld\\n", same, different);' in program


def test_nothing_that_calls_them_reads_errno():
    # The wrappers' one job was errno. The C of FrameOS's own that calls a
    # name on the list must not look at it after (QuickJS and Nim's modules
    # do not either: docs/esp32-image-size.md).
    names = _linked()
    call = re.compile(r"\b(" + "|".join(names) + r")\s*\(")
    readers = []
    roots = [ESP32 / "main", ESP32 / "components", REPO_ROOT / "frameos" / "src" / "frameos"]
    for root in roots:
        for path in root.rglob("*.c"):
            if "nimcache" in path.parts or "tests" in path.parts or "managed_components" in path.parts:
                continue
            if any(part.startswith("build") for part in path.relative_to(REPO_ROOT).parts):
                continue
            text = path.read_text(errors="replace")
            if call.search(text) and re.search(r"\berrno\b", text):
                readers.append(str(path.relative_to(REPO_ROOT)))
    assert readers == [], f"these call libm and read errno; say which call the errno is for: {readers}"
