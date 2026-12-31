from __future__ import annotations

import os
import shutil
import subprocess
from pathlib import Path

import pytest

# Builds and runs frameos/src/frameos/utils/tests/fuzz_fos_exif.c: the EXIF
# reader (utils/fos_exif.c, the C of utils/exif.nim) on blocks made right and
# wrong, cut and changed, each read from an allocation of exactly its size.
# A photo's bytes come off a card or the network, so the run that counts is
# the one under AddressSanitizer and UBSan, which CI must have; a laptop
# without them runs the plain build, which still holds every text to its
# block. A few seconds here; after a change to the reader, run the fuzzer for
# longer by hand (its header says how).

REPO_ROOT = Path(__file__).resolve().parents[4]
UTILS_DIR = REPO_ROOT / "frameos" / "src" / "frameos" / "utils"
READER = UTILS_DIR / "fos_exif.c"
FUZZER = UTILS_DIR / "tests" / "fuzz_fos_exif.c"
SANITIZERS = ["-O1", "-g", "-fsanitize=address,undefined", "-fno-sanitize-recover=all"]


def test_the_reader_has_one_door_to_the_bytes():
    """`number` alone subscripts the block, and nothing is allocated or copied."""
    text = READER.read_text()
    assert text.count("->at[") == 1, "a read of the block's bytes outside `number`"
    for word in ("malloc(", "calloc(", "memcpy(", "strlen(", "ESP_PLATFORM", "esp_"):
        assert word not in text, word


def _build(tmp_path: Path, name: str, flags: list[str]) -> Path:
    binary = tmp_path / name
    result = subprocess.run(
        ["cc", "-std=c11", "-Wall", "-Wextra", "-Werror", *flags, "-I", str(UTILS_DIR), str(READER), str(FUZZER)]
        + ["-lm", "-o", str(binary)],
        capture_output=True,
        text=True,
        timeout=180,
    )
    assert result.returncode == 0, f"{name} does not compile:\n" + result.stderr
    return binary


def _run(binary: Path, rounds: int) -> str:
    env = dict(os.environ)
    # Leaks are not what is looked for, and LeakSanitizer cannot run wherever ptrace is held back.
    env["ASAN_OPTIONS"] = "detect_leaks=0:" + env.get("ASAN_OPTIONS", "")
    result = subprocess.run([str(binary), str(rounds), "1"], capture_output=True, text=True, timeout=600, env=env)
    output = result.stdout + result.stderr
    assert result.returncode == 0, "the EXIF fuzzer failed:\n" + output[-6000:]
    assert "OK: every block read inside itself" in output
    return output


def _has_sanitizers(tmp_path: Path) -> bool:
    probe = tmp_path / "probe.c"
    probe.write_text("int main(void) { return 0; }\n")
    result = subprocess.run(
        ["cc", "-fsanitize=address,undefined", str(probe), "-o", str(tmp_path / "probe")],
        capture_output=True,
        text=True,
        timeout=60,
    )
    return result.returncode == 0


def _skip_off_ci(reason: str) -> None:
    # In CI a skip nobody sees would leave the reader held by nothing.
    assert os.environ.get("GITHUB_ACTIONS") != "true", "CI cannot run the EXIF fuzzer: " + reason
    pytest.skip(reason)


def test_the_fuzzer_holds(tmp_path: Path):
    if shutil.which("cc") is None:
        _skip_off_ci("no C compiler on PATH")
    _run(_build(tmp_path, "fuzz_fos_exif", ["-O2"]), 200_000)


def test_the_fuzzer_holds_under_the_sanitizers(tmp_path: Path):
    if shutil.which("cc") is None:
        _skip_off_ci("no C compiler on PATH")
    if not _has_sanitizers(tmp_path):
        _skip_off_ci("no AddressSanitizer in this compiler")
    _run(_build(tmp_path, "fuzz_fos_exif_sanitized", SANITIZERS), 50_000)
