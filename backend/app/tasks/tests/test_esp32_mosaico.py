from __future__ import annotations

import re
from pathlib import Path

from app.models.frame import Frame
from app.tasks.embedded_firmware import (
    EMBEDDED_ACCELEROMETER_PRESETS,
    EMBEDDED_DEVICE_PANELS,
    EMBEDDED_HARDWARE_PRESETS,
    EMBEDDED_PANEL_FORMATS,
    EMBEDDED_PLATFORMS,
    EMBEDDED_SOUND_PRESETS,
    FOS_PIXEL_RGB565,
    embedded_platform_for_frame,
    embedded_preset_has_microphone,
    embedded_provisioning_plan,
    embedded_release_firmware_for_frame,
    ensure_embedded_frame_defaults,
)

# The Espressif ESP-Mosaico V1.2 (ESP32-S31, 16 MB flash, 32 MB PSRAM): a
# platform of its own, one release image (the 16 MB layout), the square
# 480x480 CO5300 AMOLED on the AMOLED 1.75's QSPI driver, and the S31 image
# starting as this board (main/fos_defaults.h).

REPO_ROOT = Path(__file__).resolve().parents[4]
ESP32_DIR = REPO_ROOT / "embedded" / "esp32"
PRESET = "espressif_esp_mosaico"


def _frame() -> Frame:
    frame = Frame(
        id=31,
        embedded={"hardwarePreset": PRESET},
        server_host="host",
        server_api_key="key",
        network={"wifiSSID": "net"},
        device_config={"hardwarePreset": PRESET},
    )
    ensure_embedded_frame_defaults(frame)
    return frame


def test_the_mosaico_is_an_s31_with_its_one_image():
    assert EMBEDDED_PLATFORMS["esp32-s31"]["idfTarget"] == "esp32s31"
    assert EMBEDDED_PLATFORMS["esp32-s31"]["localRenderSupported"]
    frame = _frame()
    assert embedded_platform_for_frame(frame) == "esp32-s31"
    release = embedded_release_firmware_for_frame(frame)
    assert release == {"asset": "esp32-s31-generic", "flashSize": "16MB", "format": "bin", "otaSupported": True}
    # The firmware names the same asset for its OTA (fos_ota.c).
    assert 'return "esp32-s31-generic";' in (ESP32_DIR / "main" / "fos_ota.c").read_text()
    assert 'return "esp32-s31";' in (ESP32_DIR / "main" / "fos_cloud.c").read_text()


def test_the_provisioning_plan_names_the_board_and_its_keys():
    plan = embedded_provisioning_plan(_frame())
    assert plan["supported"], plan["blockers"]
    assert plan["platform"] == "esp32-s31"
    assert plan["releasePlatform"] == "esp32-s31-generic"
    settings = {setting["key"]: setting["value"] for setting in plan["settings"]}
    assert settings["hardware"] == PRESET
    assert settings["panel"] == "AMOLED_CO5300_480x480"
    # GPIO61 is past the S3's 48: the chip's own bound keeps it.
    assert settings["gpio_buttons"] == "7:AI,61:BOOT"


def test_the_panel_is_in_every_table():
    preset = EMBEDDED_HARDWARE_PRESETS[PRESET]
    assert preset["device"] == "amoled.co5300_480x480"
    assert EMBEDDED_DEVICE_PANELS["amoled.co5300_480x480"] == "AMOLED_CO5300_480x480"
    assert EMBEDDED_PANEL_FORMATS["AMOLED_CO5300_480x480"] == FOS_PIXEL_RGB565
    table = (ESP32_DIR / "components" / "frameos_display" / "generate_panel_table.py").read_text()
    assert '"name": "AMOLED_CO5300_480x480"' in table
    driver = (ESP32_DIR / "components" / "frameos_display" / "lcd_qspi_amoled.c").read_text()
    row = driver[driver.index('.preset = "espressif_esp_mosaico"') :]
    row = row[: row.index("\n    },")]
    assert '.panel = "AMOLED_CO5300_480x480"' in row
    assert ".cs = 50, .sclk = 42, .data = {36, 51, 35, 9}, .rst = 44" in row
    assert ".init = k_co5300_480_init" in row


def test_the_s31_image_starts_as_the_mosaico():
    defaults = (ESP32_DIR / "main" / "fos_defaults.h").read_text()
    block = defaults[defaults.index("#if CONFIG_IDF_TARGET_ESP32S31") :]
    block = block[: block.index("#endif\n\n")]
    assert f'"{PRESET}"' in block
    assert '"AMOLED_CO5300_480x480"' in block
    buttons = re.search(r'FRAMEOS_DEFAULT_GPIO_BUTTONS "([^"]*)"', block)
    expected = "\\n".join(f"{b['pin']}:{b['label']}" for b in EMBEDDED_HARDWARE_PRESETS[PRESET]["gpioButtons"])
    assert buttons and buttons.group(1) == expected
    overlay = (ESP32_DIR / "sdkconfig.defaults.esp32s31").read_text()
    assert 'CONFIG_IDF_TARGET="esp32s31"' in overlay
    assert "CONFIG_TINYUSB_CDC_ENABLED=y" in overlay


def test_its_codec_is_the_speaker_and_the_microphone_and_ai_held_talks():
    preset = EMBEDDED_HARDWARE_PRESETS[PRESET]
    # One ES8311: its DAC the speaker, its own ADC the one microphone
    # (fos_codec.c); the BMI270 the accelerometer (fos_imu.c).
    assert preset["codecPins"] == "mclk=54,bclk=37,ws=49,din=40,dout=52,pa=45"
    assert embedded_preset_has_microphone(preset)
    assert PRESET in EMBEDDED_SOUND_PRESETS
    assert PRESET in EMBEDDED_ACCELEROMETER_PRESETS
    rules = {
        (rule["match"].get("label"), rule["match"]["action"]): rule["emit"]
        for rule in preset["eventMap"]
        if rule["event"] == "button"
    }
    # Action held talks; the scene list moves to the Screen key held.
    assert rules[("AI", "longPress")] == "voiceChat"
    assert rules[("BOOT", "press")] == "toggleScreen"
    assert rules[("BOOT", "longPress")] == "sceneSwitcher"
