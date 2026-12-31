from __future__ import annotations

import json

import os
import shutil
import subprocess
from pathlib import Path

import pytest

# Runs embedded/esp32/main/tests/test_fos_cloud_contract.c: the firmware's
# walker of the generated cloud-contract tables against the conformance
# corpus (docs/cloud-frames-fixtures.json) that the Linux runtime and the
# cloud run too. Same arrangement as test_esp32_power.py next door.
#
# cJSON is ESP-IDF's copy (components/json/cJSON); without an IDF checkout
# on the machine the host build is skipped, never faked.

REPO_ROOT = Path(__file__).resolve().parents[4]
ESP32_DIR = REPO_ROOT / "embedded" / "esp32"
MAIN_DIR = ESP32_DIR / "main"
CONTRACT_SOURCE = MAIN_DIR / "fos_cloud_contract.c"
CONTRACT_TEST_SOURCE = MAIN_DIR / "tests" / "test_fos_cloud_contract.c"
FIXTURES = REPO_ROOT / "docs" / "cloud-frames-fixtures.json"
GENERATOR = REPO_ROOT / "frameos" / "tools" / "generate_cloud_contract.py"


def cjson_dir() -> Path | None:
    idf_path = os.environ.get("IDF_PATH")
    candidates = [Path(idf_path) if idf_path else None, Path.home() / "esp" / "esp-idf"]
    for candidate in candidates:
        if candidate and (candidate / "components" / "json" / "cJSON" / "cJSON.c").is_file():
            return candidate / "components" / "json" / "cJSON"
    return None


def test_sources_exist():
    assert CONTRACT_SOURCE.is_file(), f"missing {CONTRACT_SOURCE}"
    assert CONTRACT_TEST_SOURCE.is_file(), f"missing {CONTRACT_TEST_SOURCE}"
    assert FIXTURES.is_file(), f"missing {FIXTURES}"


def test_contract_walker_is_pure():
    """The point of the split: fos_cloud_contract.c must stay buildable without the IDF."""
    source = CONTRACT_SOURCE.read_text()
    assert "esp_" not in source, "fos_cloud_contract.c must not pull in IDF headers or calls"
    assert "freertos" not in source


def test_generated_tables_are_current():
    """docs/cloud-frames-contract.json is the source; the committed tables must match it."""
    result = subprocess.run(["python3", str(GENERATOR), "--check"], capture_output=True, text=True)
    assert result.returncode == 0, result.stderr


@pytest.mark.skipif(shutil.which("cc") is None, reason="no C compiler on PATH")
@pytest.mark.skipif(cjson_dir() is None, reason="no ESP-IDF checkout (IDF_PATH) for cJSON")
def test_fos_cloud_contract_fixtures_pass(tmp_path: Path):
    cjson = cjson_dir()
    assert cjson is not None
    binary = tmp_path / "test_fos_cloud_contract"
    compile_result = subprocess.run(
        [
            "cc", "-std=c11", "-Wall", "-Wextra", "-Werror", "-O2",
            "-I", str(MAIN_DIR), "-I", str(cjson),
            str(cjson / "cJSON.c"), str(CONTRACT_SOURCE), str(CONTRACT_TEST_SOURCE),
            "-lm", "-o", str(binary),
        ],
        capture_output=True,
        text=True,
    )
    assert compile_result.returncode == 0, compile_result.stderr
    run_result = subprocess.run([str(binary), str(FIXTURES)], capture_output=True, text=True)
    assert run_result.returncode == 0, run_result.stdout + run_result.stderr
    assert "0 failures" in run_result.stdout


def test_single_plane_settings_carry_a_parity_reason():
    """docs/convergence-todo.md item 6: the linux-only / esp32-only split is the
    measured parity gap, and no key may be single-plane without saying why."""
    doc = json.loads((REPO_ROOT / "docs" / "cloud-frames-contract.json").read_text(encoding="utf-8"))
    # A thin profile (the Pico: a board its plane draws for) takes a declared
    # subset and is no plane to be at parity with.
    thin = set(doc.get("thinProfiles", []))
    every = set(doc["profiles"]) - thin
    single = {name: spec for name, spec in doc["settings"].items() if set(spec["profiles"]) - thin != every}
    both = {name for name, spec in doc["settings"].items() if set(spec["profiles"]) - thin == every}
    for name, spec in single.items():
        parity = spec.get("parity")
        assert isinstance(parity, dict), f"{name} is single-plane and carries no parity entry"
        assert set(spec["profiles"]) - thin == {parity["only"]}, name
        assert len(parity["why"].strip()) >= 20, name
    for name in both:
        assert "parity" not in doc["settings"][name], f"{name} is accepted on both planes; drop its parity entry"
    # The gap as measured today. Shrinking is progress and needs no ceremony;
    # growing it is a decision that belongs in the contract, not here.
    by_plane = {}
    for spec in single.values():
        by_plane[spec["parity"]["only"]] = by_plane.get(spec["parity"]["only"], 0) + 1
    # 10 since `input_settings` (2026.9.23: keyboards and pointers are the
    # Linux runtime's, docs/convergence-todo.md §6).
    assert by_plane.get("linux", 0) <= 10, by_plane
    # 9 since `buzzer_pin` + `buzzer_tone_hz` (2026.10.12: the button tone is
    # the ESP32 button task's; no Pi preset has a buzzer); 10 since
    # `voice_chat` (2026.10.20: the microphone switch of the voice chat, whose
    # key hold lives in the ESP32 firmware, docs/voice-chat.md; no Pi frame
    # has a microphone path); 13 with that microphone's three pins
    # (`mic_clk_pin`, `mic_data_pin`, `mic_pwr_pin`, the same release); 15
    # with the status LED (`led_pin`, `led_type`: the board LED that follows
    # the ESP32 buzzer's notes, fos_led.c; no Pi preset has one); 16 with
    # `touch_beep` (2026.11.6: the click of a press on the glass, through the
    # same buzzer); 18 with `cpu_mode` (2026.11.7: the chip's clock, set at
    # boot); 19 with `render_mode` (the same release: where an ESP32's scenes
    # run, docs/server-rendering.md; a Pi always renders on its own runtime);
    # 20 with `click_sounds` (2026.11.15: silent or the buzzer's own clicks,
    # the same buzzer path); 19 again when `cpu_mode` went both-planes
    # (2026.11.15: a Pi's CPU governor, cpu_governor.nim); 22 with
    # `brightness`, `dim_after_seconds`, `dim_brightness` (2026.11.16: the
    # glass's brightness lives in the ESP32 display drivers, and the Linux
    # runtime has no backlight control yet); 23 with `auto_rotate`
    # (2026.11.17: the accelerometer is read by the ESP32 firmware, and no Pi
    # preset has one); 29 with the USB disk's `usb_folder`, `usb_file`,
    # `usb_replug_ms`, `usb_inks`, `usb_width`, `usb_height` (2026.12.2: the
    # board as a USB stick for a display is an ESP32-S3 panel,
    # docs/usb-disk.md; a Pi has a USB port of its own and no need to pose as
    # a stick); 30 with `sleep_mark` (2026.12.3: the moon a deep-sleeping
    # e-paper frame draws over its picture; a Pi never sleeps); 34 with the
    # USB disk's Samsung EMDX on the network, `picture_via`, `emdx_host`,
    # `emdx_pin`, `emdx_standby` (2026.12.7: the board on the display's USB
    # port reads it over MDC; a Pi's EMDX is a display driver of its own,
    # drivers/samsungEmdx, whose settings live in its device_config); 35 with
    # `dim_render_seconds` (2026.12.8: how often the dimmed glass is drawn,
    # with the ESP32's idle dim above); 36 with `partial_refresh` (2026.12.10: the
    # types of the ESP32's own waveform for one panel).
    assert by_plane.get("esp32", 0) <= 36, by_plane
