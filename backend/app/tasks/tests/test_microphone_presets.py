from __future__ import annotations

import re
from pathlib import Path

from app.tasks.embedded_firmware import EMBEDDED_HARDWARE_PRESETS, embedded_preset_has_microphone

# Which presets have a microphone is the backend's to say (a preset's
# `micClkPin` / `micDataPin` / `micPwrPin`, or its `codecPins`), and the
# voice controls are drawn only on a frame with one. Three copies decide that
# on their own: the SPA's utils/voiceChat.ts and the two phone apps' `Microphone`.
# They fell behind once (the Touch-AMOLED-1.75's codec in both, the two
# CrowPanels' PDM pins in the iOS app), and its owner found no voice controls
# on a board whose BOOT held talked. This reads each against the presets.

REPO_ROOT = Path(__file__).resolve().parents[4]
VOICE_CHAT_TS = REPO_ROOT / "frontend" / "src" / "utils" / "voiceChat.ts"
SETTINGS_SWIFT = REPO_ROOT / "ios" / "FrameOSKit" / "Sources" / "FrameOSKit" / "Services" / "SettingsService.swift"
VOICE_KT = REPO_ROOT / "android" / "kit" / "src" / "main" / "kotlin" / "net" / "frameos" / "kit" / "services" / "Voice.kt"


def _block(source: str, start: str, end: str) -> str:
    at = source.index(start)
    return source[at : source.index(end, at)]


def _backend_pdm() -> dict[str, tuple[int, int, int]]:
    return {
        key: (preset["micClkPin"], preset["micDataPin"], preset.get("micPwrPin", -1))
        for key, preset in EMBEDDED_HARDWARE_PRESETS.items()
        if embedded_preset_has_microphone(preset) and not preset.get("codecPins")
    }


def _backend_codec() -> set[str]:
    return {key for key, preset in EMBEDDED_HARDWARE_PRESETS.items() if preset.get("codecPins")}


def test_the_backend_has_both_kinds():
    # Guards the two readings below against an empty set passing.
    assert "seeed_reterminal_e1001" in _backend_pdm()
    assert "waveshare_esp32_s3_touch_amoled_1_75" in _backend_codec()
    assert "waveshare_esp32_s3_touch_amoled_2_06" in _backend_codec()


def test_the_spa_lists_every_microphone():
    source = VOICE_CHAT_TS.read_text()
    pins = _block(source, "EMBEDDED_PRESET_MICROPHONE_PINS:", "\n}\n")
    spa_pdm = {
        key: (int(clk), int(data), int(pwr))
        for key, clk, data, pwr in re.findall(
            r"^\s*(\w+): \{ clk: (-?\d+), data: (-?\d+), pwr: (-?\d+) \}", pins, re.MULTILINE
        )
    }
    assert spa_pdm == _backend_pdm()
    codec = _block(source, "EMBEDDED_PRESETS_WITH_CODEC_MICROPHONE:", "\n]\n")
    assert set(re.findall(r"^\s*'(\w+)',", codec, re.MULTILINE)) == _backend_codec()


def test_the_ios_app_lists_every_microphone():
    source = SETTINGS_SWIFT.read_text()
    pins = _block(source, "static let presetPins:", "\n    ]\n")
    ios_pdm = {key: (int(clk), int(data)) for key, clk, data in re.findall(r'"(\w+)": \((-?\d+), (-?\d+)\)', pins)}
    assert ios_pdm == {key: (clk, data) for key, (clk, data, _pwr) in _backend_pdm().items()}
    codec = _block(source, "static let codecPresets:", "\n    ]\n")
    assert set(re.findall(r'"(\w+)"', codec)) == _backend_codec()


def test_the_android_app_lists_every_microphone():
    source = VOICE_KT.read_text()
    pins = _block(source, "val presetPins = mapOf(", "\n    )\n")
    android_pdm = {
        key: (int(clk), int(data))
        for key, clk, data in re.findall(r'"(\w+)" to Pins\(clk = (-?\d+), data = (-?\d+)\)', pins)
    }
    assert android_pdm == {key: (clk, data) for key, (clk, data, _pwr) in _backend_pdm().items()}
    codec = _block(source, "val codecPresets = setOf(", "\n    )\n")
    assert set(re.findall(r'"(\w+)"', codec)) == _backend_codec()
