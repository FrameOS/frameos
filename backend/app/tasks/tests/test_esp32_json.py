from __future__ import annotations

import os
import re
import shutil
import subprocess
from pathlib import Path

import pytest

# embedded/esp32/main/fos_json.h: what the firmware's C shell asks of a cJSON
# object's field in one call (a string or NULL, a number, a bool, an object,
# an array) and a number field written from an integer. Each stands for cJSON
# calls that were written out wherever a field was read or written, and
# tests/test_fos_json.c holds each to those calls over every kind of value.
# cJSON is ESP-IDF's copy: without an IDF checkout the host build is skipped,
# never faked, like test_esp32_sound.py next door.

REPO_ROOT = Path(__file__).resolve().parents[4]
MAIN_DIR = REPO_ROOT / "embedded" / "esp32" / "main"
HEADER = MAIN_DIR / "fos_json.h"
TEST_SOURCE = MAIN_DIR / "tests" / "test_fos_json.c"


def cjson_dir() -> Path | None:
    idf_path = os.environ.get("IDF_PATH")
    candidates = [Path(idf_path) if idf_path else None, Path.home() / "esp" / "esp-idf"]
    for candidate in candidates:
        if candidate and (candidate / "components" / "json" / "cJSON" / "cJSON.c").is_file():
            return candidate / "components" / "json" / "cJSON"
    return None


def test_the_firmware_has_the_helpers_once():
    """One copy in the image, in fos_json.c: a second file that asked for the
    bodies would be a duplicate symbol at the link, or with `static` a copy
    of them all in that object."""
    cmake = (MAIN_DIR / "CMakeLists.txt").read_text()
    assert '"fos_json.c"' in cmake
    asking = [path.name for path in sorted(MAIN_DIR.glob("*.c")) if "#define FOS_JSON_BODIES" in path.read_text()]
    assert asking == ["fos_json.c"]


def test_a_host_test_needs_no_new_source_file():
    """The host tests of the pure modules that include the header
    (fos_scene_store.c, fos_voice_binding.c, fos_sound.c) are built from fixed
    lists of files: off the firmware the helpers are the header's own."""
    header = HEADER.read_text()
    assert "#ifdef ESP_PLATFORM" in header
    assert "#define FOS_JSON_FN static inline" in header
    assert "esp_" not in header.replace("ESP_PLATFORM", ""), "fos_json.h must stay pure C over cJSON"


def test_a_helper_is_cjsons_own_calls():
    """A helper asks cJSON what the written-out code asked it: none reads an
    item's type bits or walks an object by itself."""
    bodies = HEADER.read_text().split("#ifdef FOS_JSON_BODIES", 1)[1]
    assert "->type" not in bodies and "->child" not in bodies and "->next" not in bodies
    names = set(re.findall(r"^FOS_JSON_FN [^\n(]*?(fos_json_\w+)\(", bodies, flags=re.M))
    declared = set(re.findall(r"^FOS_JSON_FN [^\n(]*?(fos_json_\w+)\(", HEADER.read_text(), flags=re.M))
    assert names == declared and len(names) >= 11


@pytest.mark.skipif(shutil.which("cc") is None, reason="no C compiler on PATH")
@pytest.mark.skipif(cjson_dir() is None, reason="no ESP-IDF checkout (IDF_PATH) for cJSON")
def test_fos_json_host_tests_pass(tmp_path: Path):
    cjson = cjson_dir()
    assert cjson is not None
    binary = tmp_path / "test_fos_json"
    compile_result = subprocess.run(
        [
            "cc", "-std=c11", "-Wall", "-Wextra", "-Werror", "-O2",
            "-I", str(MAIN_DIR), "-I", str(cjson),
            str(cjson / "cJSON.c"), str(TEST_SOURCE),
            "-lm", "-o", str(binary),
        ],
        capture_output=True,
        text=True,
        timeout=180,
    )
    assert compile_result.returncode == 0, compile_result.stderr
    run_result = subprocess.run([str(binary)], capture_output=True, text=True, timeout=180)
    assert run_result.returncode == 0, run_result.stdout + run_result.stderr
    assert " 0 failures" in run_result.stdout
