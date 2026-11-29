from __future__ import annotations

import re
import shutil
import subprocess
from pathlib import Path

import pytest

# Runs embedded/esp32/main/tests/test_fos_voice_hold.c.
#
# Same arrangement as test_esp32_button_timing.py next door: host tests that
# nothing invokes are host tests that do not exist.
#
# fos_voice_hold.c is the key hold that starts a voice chat session
# (docs/voice-chat.md): a voice key down a long press starts one, letting go
# ends it, a shorter press is nothing. Pure arithmetic: the GPIO, the choice of
# key (the frame's event map, fos_voice_binding.c) and the microphone live in
# fos_buttons.c and fos_voice.c, so a laptop compiler is all this needs.

REPO_ROOT = Path(__file__).resolve().parents[4]
MAIN_DIR = REPO_ROOT / "embedded" / "esp32" / "main"
HOLD_SOURCE = MAIN_DIR / "fos_voice_hold.c"
HOLD_TEST_SOURCE = MAIN_DIR / "tests" / "test_fos_voice_hold.c"


def test_sources_exist():
    assert HOLD_SOURCE.is_file(), f"missing {HOLD_SOURCE}"
    assert HOLD_TEST_SOURCE.is_file(), f"missing {HOLD_TEST_SOURCE}"


def test_hold_helper_is_pure():
    source = HOLD_SOURCE.read_text()
    assert "esp_" not in source, "fos_voice_hold.c must not pull in IDF headers or calls"
    assert "freertos" not in source


@pytest.mark.skipif(shutil.which("cc") is None, reason="no C compiler on PATH")
def test_voice_hold_host_tests_pass(tmp_path: Path):
    binary = tmp_path / "test_fos_voice_hold"
    compile_result = subprocess.run(
        [
            "cc",
            "-std=c11",
            "-Wall",
            "-Wextra",
            "-Werror",
            "-O2",
            "-I",
            str(MAIN_DIR),
            str(HOLD_SOURCE),
            str(HOLD_TEST_SOURCE),
            "-o",
            str(binary),
        ],
        capture_output=True,
        text=True,
        timeout=180,
    )
    assert compile_result.returncode == 0, "voice hold host tests do not compile:\n" + compile_result.stderr

    run_result = subprocess.run([str(binary)], capture_output=True, text=True, timeout=180)
    assert run_result.returncode == 0, "voice hold host tests failed:\n" + run_result.stdout[-4000:]

    summary = re.search(r"(\d+) checks, (\d+) failures", run_result.stdout)
    assert summary is not None, "could not find the check summary in the output:\n" + run_result.stdout[-4000:]
    assert int(summary.group(1)) >= 20
    assert int(summary.group(2)) == 0


def _app_main_body() -> str:
    source = (MAIN_DIR / "main.c").read_text()
    start = source.index("void app_main(void)")
    return source[start:]


def test_cloud_link_is_read_before_the_buttons():
    # A key held to wake the chip reaches its long press (FOS_VOICE_HOLD_MS)
    # seconds before fos_cloud_start runs (after the panel, the scenes and the
    # runtime). The voice plane check (plane_configured in fos_voice.c) asks
    # fos_cloud_api_access, so the cloud's stored link must already be read
    # when the buttons start, as a backend's fields are with the config:
    # otherwise a cloud frame refuses the hold that woke it ("Voice chat
    # needs a backend or FrameOS Cloud").
    body = _app_main_body()
    load = body.index("fos_cloud_load_stored();")
    assert load < body.index("fos_voice_init();")
    assert load < body.index("fos_buttons_wake_boot();")
    assert load < body.index("fos_buttons_start()")
    assert load < body.index("fos_cloud_start()")
    assert body.index("fos_config_init()") < load
