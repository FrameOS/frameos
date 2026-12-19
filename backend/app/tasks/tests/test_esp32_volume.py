from __future__ import annotations

import re
import shutil
import subprocess
from pathlib import Path

import pytest

# Runs embedded/esp32/main/tests/test_fos_volume.c: the frame's volume
# (frameos/src/frameos/audio/fos_volume.c, docs/audio.md "One volume, one
# mute"), the curve, a buzzer's duty, a scene's share, the mute and the four
# volume commands' rule. One file for the ESP32 and the Linux runtime, so it
# lives where the Linux build has it, like fos_motion.c. Pure C: a laptop
# compiler is all it needs.

REPO_ROOT = Path(__file__).resolve().parents[4]
MAIN_DIR = REPO_ROOT / "embedded" / "esp32" / "main"
AUDIO_DIR = REPO_ROOT / "frameos" / "src" / "frameos" / "audio"
TEST_SOURCE = MAIN_DIR / "tests" / "test_fos_volume.c"


def test_volume_is_pure():
    """No IDF, no ALSA, no libm: numbers in, numbers out."""
    text = (AUDIO_DIR / "fos_volume.c").read_text()
    for word in ("ESP_PLATFORM", "esp_", "alsa", "math.h", "malloc"):
        assert word not in text, word


def test_the_commands_are_the_contracts():
    """fos_volume_command_of names exactly the contract's four volume commands."""
    import json

    contract = json.loads((REPO_ROOT / "docs" / "events-contract.json").read_text())
    volume_commands = {
        event["name"]
        for event in contract["events"]
        if event["class"] == "device-command" and re.search(r"[Vv]olume|Mute", event["name"])
    }
    text = (AUDIO_DIR / "fos_volume.c").read_text()
    named = set(re.findall(r'strcmp\(name, "([A-Za-z]+)"\)', text))
    assert named == volume_commands


def test_the_default_is_the_contracts():
    """An update changes nothing heard: 100 in the header, the ESP32 row and the contract."""
    import json

    header = (AUDIO_DIR / "fos_volume.h").read_text()
    assert re.search(r"#define FOS_VOLUME_DEFAULT 100u", header)
    store = json.loads((REPO_ROOT / "embedded" / "esp32" / "settings-store.json").read_text())
    rows = {row["field"]: row for row in store["fields"]}
    assert rows["volume"]["default"] == "100"
    assert rows["muted"]["default"] == "0"
    contract = json.loads((REPO_ROOT / "docs" / "cloud-frames-contract.json").read_text())
    assert contract["settings"]["volume"]["rule"] == {"type": "int", "min": 0, "max": 100}


@pytest.mark.skipif(shutil.which("cc") is None, reason="no C compiler on PATH")
def test_fos_volume_host_tests_pass(tmp_path: Path):
    binary = tmp_path / "test_fos_volume"
    compile_result = subprocess.run(
        [
            "cc",
            "-std=c11",
            "-Wall",
            "-Wextra",
            "-Werror",
            "-O2",
            "-I",
            str(AUDIO_DIR),
            str(AUDIO_DIR / "fos_volume.c"),
            str(TEST_SOURCE),
            "-o",
            str(binary),
        ],
        capture_output=True,
        text=True,
        timeout=180,
    )
    assert compile_result.returncode == 0, "volume host tests do not compile:\n" + compile_result.stderr

    run_result = subprocess.run([str(binary)], capture_output=True, text=True, timeout=180)
    assert run_result.returncode == 0, "volume host tests failed:\n" + run_result.stdout[-4000:]
