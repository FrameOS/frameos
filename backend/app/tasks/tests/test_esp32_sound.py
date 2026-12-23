from __future__ import annotations

import os
import re
import shutil
import subprocess
from pathlib import Path

import pytest

# The ESP32's volume and mute (docs/audio.md): embedded/esp32/main/fos_sound.c
# keeps a level the four volume commands and the frame page change, and
# everything that sounds reads it at every note (the buzzer's duty, the codec's
# tone ring) through frameos/src/frameos/audio/fos_volume.c, the rule every
# host shares (test_esp32_volume.py). The host test runs fos_sound.c against
# stubs; cJSON is ESP-IDF's copy, so without an IDF checkout it is skipped,
# never faked, like test_esp32_settings_table.py next door.

REPO_ROOT = Path(__file__).resolve().parents[4]
ESP32_DIR = REPO_ROOT / "embedded" / "esp32"
MAIN_DIR = ESP32_DIR / "main"
AUDIO_DIR = REPO_ROOT / "frameos" / "src" / "frameos" / "audio"


def cjson_dir() -> Path | None:
    idf_path = os.environ.get("IDF_PATH")
    candidates = [Path(idf_path) if idf_path else None, Path.home() / "esp" / "esp-idf"]
    for candidate in candidates:
        if candidate and (candidate / "components" / "json" / "cJSON" / "cJSON.c").is_file():
            return candidate / "components" / "json" / "cJSON"
    return None


def test_the_firmware_builds_the_shared_rule():
    cmake = (MAIN_DIR / "CMakeLists.txt").read_text()
    assert '"../../../frameos/src/frameos/audio/fos_volume.c"' in cmake
    assert '"../../../frameos/src/frameos/audio"' in cmake
    assert '"fos_sound.c"' in cmake


def test_everything_that_sounds_reads_the_volume():
    """The buzzer's duty and the codec's tone ring, at every note: no note is
    played at a fixed level any more."""
    buzzer = (MAIN_DIR / "fos_buzzer.c").read_text()
    note = buzzer[buzzer.index("static void start_note_locked(") :]
    note = note[: note.index("\n}\n")]
    assert "fos_volume_duty(" in note
    assert "ledc_set_duty(BUZZER_MODE, BUZZER_CHANNEL, BUZZER_HALF_DUTY)" not in buzzer
    # Every sound of the buzzer module goes through the one note; the other
    # duty is the 0 a sound of its own starts from (fos_buzzer_lend), whose
    # volume the player applies (feed_buzzer).
    assert buzzer.count("ledc_set_duty(") == 2
    assert "ledc_set_duty(BUZZER_MODE, BUZZER_CHANNEL, 0);" in buzzer
    player = (MAIN_DIR / "fos_audio_player.c").read_text()
    feed = player[player.index("static void feed_buzzer(") :]
    assert "fos_volume_gain_q16(config->volume)" in feed[: feed.index("\n}\n")]
    codec = (MAIN_DIR / "fos_codec.c").read_text()
    tone = codec[codec.index("void fos_codec_tone(") :]
    tone = tone[: tone.index("\n}\n")]
    assert "fos_volume_effective_q16(" in tone
    assert re.search(r"\(int16_t\)-?TONE_AMPLITUDE", codec) is None


def test_the_commands_go_to_the_one_keeper():
    # fos_events.c hands every device command it does not carry out itself to
    # fos_sound_command, which takes the four volume commands by name
    # (fos_volume_command_of: test_esp32_volume.py holds those to the contract).
    events = (MAIN_DIR / "fos_events.c").read_text()
    commands = events[events.index("static bool run_runtime_command(") :]
    commands = commands[: commands.index("\n}\n")]
    assert "fos_sound_command(" in commands
    assert commands.index("fos_sound_command(") < commands.index('"not on this host"')
    sound = (MAIN_DIR / "fos_sound.c").read_text()
    assert "fos_volume_command_of(command)" in sound
    # The frame page changes the level through the same keeper, which writes
    # the line a backend adopts.
    page = (MAIN_DIR / "fos_frame_settings.c").read_text()
    assert 'fos_sound_level_changed("panel")' in page
    for key in ("volume", "muted", "soundOutputs"):
        assert f'\\"{key}\\"' in page, key
    assert '\\"event\\":\\"sound:volume\\"' in sound


def test_the_hello_says_where_it_sounds():
    cloud = (MAIN_DIR / "fos_cloud.c").read_text()
    assert '"soundOutputs"' in cloud


@pytest.mark.skipif(shutil.which("cc") is None, reason="no C compiler on PATH")
@pytest.mark.skipif(cjson_dir() is None, reason="no ESP-IDF checkout (IDF_PATH) for cJSON")
def test_fos_sound_host_tests_pass(tmp_path: Path):
    cjson = cjson_dir()
    assert cjson is not None
    binary = tmp_path / "test_fos_sound"
    compile_result = subprocess.run(
        [
            "cc", "-std=c11", "-Wall", "-Wextra", "-Werror", "-O2",
            "-I", str(MAIN_DIR), "-I", str(MAIN_DIR / "tests" / "host_shim"),
            "-I", str(ESP32_DIR / "components" / "frameos_nim" / "include"),
            "-I", str(AUDIO_DIR), "-I", str(cjson),
            str(cjson / "cJSON.c"), str(AUDIO_DIR / "fos_volume.c"), str(MAIN_DIR / "fos_sound.c"),
            str(MAIN_DIR / "tests" / "test_fos_sound.c"),
            "-lm", "-o", str(binary),
        ],
        capture_output=True,
        text=True,
        timeout=180,
    )
    assert compile_result.returncode == 0, "sound host tests do not compile:\n" + compile_result.stderr
    run_result = subprocess.run([str(binary)], capture_output=True, text=True, timeout=180)
    assert run_result.returncode == 0, "sound host tests failed:\n" + run_result.stdout[-4000:]
    assert " 0 failures" in run_result.stdout
