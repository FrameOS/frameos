from __future__ import annotations

import os
import shutil
import subprocess
from pathlib import Path

import pytest

# Builds and runs frameos/src/lib/tests/fuzz_fos_tz_rule.c: the POSIX TZ rule
# an ESP32 hands newlib (lib/fos_tz_rule.c, the C of lib/tz.nim `posixTzRule`)
# on changes nobody checked, the rule and every name in an allocation of
# exactly its size. The names and numbers are what a plane sent, so the run
# that counts is the one under AddressSanitizer and UBSan, which CI must
# have; a laptop without them runs the plain build, which still holds the
# rule to its 64 bytes and to POSIX's form. A few seconds here; after a
# change to the rule, run the fuzzer for longer by hand (its header says how).

REPO_ROOT = Path(__file__).resolve().parents[4]
LIB_DIR = REPO_ROOT / "frameos" / "src" / "lib"
RULE = LIB_DIR / "fos_tz_rule.c"
FUZZER = LIB_DIR / "tests" / "fuzz_fos_tz_rule.c"
# A day number past 32 bits is a float's cast, which `undefined` alone leaves out.
SANITIZERS = ["-O1", "-g", "-fsanitize=address,undefined,float-cast-overflow", "-fno-sanitize-recover=all"]


def test_the_rule_is_written_through_one_door():
    """`put` alone writes a character of the rule, and nothing is allocated."""
    text = RULE.read_text()
    assert text.count("*o->at++") == 1, "a write into the rule outside `put`"
    for word in ("malloc(", "calloc(", "memcpy(", "strcpy(", "sprintf(", "ESP_PLATFORM", "esp_"):
        assert word not in text, word


def _build(tmp_path: Path, name: str, flags: list[str]) -> Path:
    binary = tmp_path / name
    result = subprocess.run(
        ["cc", "-std=c11", "-Wall", "-Wextra", "-Werror", *flags, "-I", str(LIB_DIR), str(RULE), str(FUZZER)]
        + ["-lm", "-o", str(binary)],
        capture_output=True,
        text=True,
        timeout=180,
    )
    assert result.returncode == 0, f"{name} does not compile:\n" + result.stderr
    return binary


def _run(binary: Path, rounds: int) -> None:
    env = dict(os.environ)
    # Leaks are not what is looked for, and LeakSanitizer cannot run wherever ptrace is held back.
    env["ASAN_OPTIONS"] = "detect_leaks=0:" + env.get("ASAN_OPTIONS", "")
    result = subprocess.run([str(binary), str(rounds), "1"], capture_output=True, text=True, timeout=600, env=env)
    output = result.stdout + result.stderr
    assert result.returncode == 0, "the TZ rule's fuzzer failed:\n" + output[-6000:]
    assert "OK: every rule inside its 64 bytes" in output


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
    # In CI a skip nobody sees would leave the rule held by nothing.
    assert os.environ.get("GITHUB_ACTIONS") != "true", "CI cannot run the TZ rule's fuzzer: " + reason
    pytest.skip(reason)


def test_the_fuzzer_holds(tmp_path: Path):
    if shutil.which("cc") is None:
        _skip_off_ci("no C compiler on PATH")
    _run(_build(tmp_path, "fuzz_fos_tz_rule", ["-O2"]), 1_000_000)


def test_the_fuzzer_holds_under_the_sanitizers(tmp_path: Path):
    if shutil.which("cc") is None:
        _skip_off_ci("no C compiler on PATH")
    if not _has_sanitizers(tmp_path):
        _skip_off_ci("no AddressSanitizer in this compiler")
    _run(_build(tmp_path, "fuzz_fos_tz_rule_sanitized", SANITIZERS), 1_000_000)
