from __future__ import annotations

import re
import shutil
import subprocess
from pathlib import Path

import pytest

from app.tasks.embedded_firmware import EMBEDDED_FRONTLIGHT_PRESETS

# Runs embedded/esp32/main/tests/test_fos_x4pro_detect.c, and reads the panel
# table and the presets for the XTEINK X4 Pro's glass.
#
# The X4 Pro's controller depends on the batch (SSD1677, UC8179 or UC8279):
# its panel, EPD_4in26_X4PRO, asks the glass at boot which it is and runs the
# panel that answered (components/frameos_display/xteink_x4pro.h).

REPO_ROOT = Path(__file__).resolve().parents[4]
ESP32_DIR = REPO_ROOT / "embedded" / "esp32"
COMPONENT = ESP32_DIR / "components" / "frameos_display"
SOURCE = COMPONENT / "xteink_x4pro_detect.c"
TEST_SOURCE = ESP32_DIR / "main" / "tests" / "test_fos_x4pro_detect.c"


def test_the_verdict_is_pure():
    source = SOURCE.read_text()
    assert "esp_" not in source and "freertos" not in source and "gpio" not in source


@pytest.mark.skipif(shutil.which("cc") is None, reason="no C compiler on PATH")
def test_fos_x4pro_detect_host_tests_pass(tmp_path: Path):
    binary = tmp_path / "test_fos_x4pro_detect"
    compile_result = subprocess.run(
        ["cc", "-std=c11", "-Wall", "-Wextra", "-Werror", "-O2", "-I", str(COMPONENT / "include"),
         str(SOURCE), str(TEST_SOURCE), "-o", str(binary)],
        capture_output=True,
        text=True,
        timeout=180,
    )
    assert compile_result.returncode == 0, "X4 Pro probe host tests do not compile:\n" + compile_result.stderr
    run_result = subprocess.run([str(binary)], capture_output=True, text=True, timeout=180)
    assert run_result.returncode == 0, "X4 Pro probe host tests failed:\n" + run_result.stdout[-4000:]


def test_every_panel_the_probe_names_is_in_the_table_and_the_backend():
    from app.tasks.embedded_firmware import EMBEDDED_DEVICE_PANELS, EMBEDDED_EXTRA_PANELS, FOS_PIXEL_1BPP

    table = (COMPONENT / "generate_panel_table.py").read_text()
    names = re.findall(r'return "(EPD_4in26[A-Z0-9_]*)";', SOURCE.read_text())
    assert sorted(names) == ["EPD_4in26", "EPD_4in26_UC8179", "EPD_4in26_UC8279"]
    for name in ("EPD_4in26_X4PRO", "EPD_4in26_UC8179", "EPD_4in26_UC8279"):
        assert f'"name": "{name}"' in table
        assert EMBEDDED_EXTRA_PANELS[name] == FOS_PIXEL_1BPP
        assert EMBEDDED_DEVICE_PANELS[f"waveshare.{name}"] == name
    # The UltraChip parts update partially; the auto panel is never run as
    # itself once the display layer has asked the glass.
    assert '"EPD_4in26_UC8179": (' in table and '"EPD_4in26_UC8279": (' in table
    assert '"EPD_4in26_X4PRO": (' not in table


def test_the_display_layer_asks_before_the_bus_starts():
    display = (COMPONENT / "frameos_display.c").read_text()
    init = display[display.index("esp_err_t fos_display_init(") :]
    init = init[: init.index("\n}\n")]
    assert init.index("FOS_X4PRO_AUTO_PANEL") < init.index("DEV_SetPinConfig")
    assert "DEV_Module_Init" not in init


@pytest.mark.skipif(shutil.which("cc") is None, reason="no C compiler on PATH")
def test_fos_frontlight_host_tests_pass(tmp_path: Path):
    main = ESP32_DIR / "main"
    binary = tmp_path / "test_fos_frontlight"
    compile_result = subprocess.run(
        ["cc", "-std=c11", "-Wall", "-Wextra", "-Werror", "-O2", "-I", str(main),
         str(main / "fos_frontlight.c"), str(main / "tests" / "test_fos_frontlight.c"), "-o", str(binary)],
        capture_output=True,
        text=True,
        timeout=180,
    )
    assert compile_result.returncode == 0, "frontlight host tests do not compile:\n" + compile_result.stderr
    run_result = subprocess.run([str(binary)], capture_output=True, text=True, timeout=180)
    assert run_result.returncode == 0, "frontlight host tests failed:\n" + run_result.stdout[-4000:]


def test_the_frontlight_and_the_sd_power_are_the_x4_pros():
    board = (ESP32_DIR / "main" / "fos_board.c").read_text()
    assert ".light = {8, 9}," in board and ".sd_power_low = true," in board
    assert '{"xteink_x4_pro", "cs=-1,sck=41,miso=40,mosi=42,pwr=5"}' in board
    # The scene's words: the host hands the lamp over, the page names it.
    scene = (REPO_ROOT / "frameos" / "src" / "system" / "apps" / "sceneSettings" / "app.tsx").read_text()
    frame_settings = (ESP32_DIR / "main" / "fos_frame_settings.c").read_text()
    for key in ("frontlight", "frontlightWarmth"):
        assert f"'{key}'" in scene
        assert f'\\"{key}\\"' in frame_settings and f'"{key}"' in frame_settings


def test_the_presets_with_a_light_are_the_boards_with_one():
    """The firmware's boards with a light, the backend's presets, and the
    copies that offer "Light on/off": the SPA's and the two phone apps'."""
    board = (ESP32_DIR / "main" / "fos_board.c").read_text()
    lit = set()
    for extras in re.finditer(r"fos_board_extras_t (k_\w+) = \{(.*?)\n\};", board, re.S):
        if re.search(r"\.light = \{\d", extras.group(2)):
            test = re.search(rf"if \((.*)\) return &{extras.group(1)};", board)
            assert test and test.group(1) == "is_x4_pro(hardware_preset)", extras.group(1)
            lit.add("xteink_x4_pro")
    assert lit == set(EMBEDDED_FRONTLIGHT_PRESETS)
    kit = "src/main/kotlin/net/frameos/kit/contracts/Frontlight.kt"
    for path, start, end in (
        ("frontend/src/utils/frontlight.ts", "FRONTLIGHT_HARDWARE_PRESETS: readonly string[] = [", "]"),
        ("ios/FrameOSKit/Sources/FrameOSKit/Contracts/Frontlight.swift", "hardwarePresets: Set<String> = [", "]"),
        (f"android/kit/{kit}", "hardwarePresets = setOf(", ")"),
    ):
        source = (REPO_ROOT / path).read_text()
        listed = source.split(start, 1)[1].split(end, 1)[0]
        assert set(re.findall(r"""['"](\w+)['"]""", listed)) == lit, path


def _c_function(source: str, signature: str) -> str:
    body = source[source.index(signature + "\n{") :]
    return body[: body.index("\n}\n")]


def test_the_fuel_gauge_is_not_taken_for_a_touch_controller():
    """The CW2017 answers at 0x63, the AXS5106L's address, and that probe asks
    for an address alone: its registers read as a finger that never lifts, and
    the GT911 was never looked for (found on the board, 2026-12-15)."""
    touch = (ESP32_DIR / "main" / "fos_touch.c").read_text()
    chips = (ESP32_DIR / "main" / "fos_i2c.c").read_text()
    assert re.search(r"#define TOUCH_AXS_ADDR\s+0x63", touch)
    assert '[FOS_I2C_CW2017] = {"cw2017", 0x63}' in chips
    probe = touch[touch.index("static const uint8_t addrs[] = {TOUCH_AXS_ADDR, TOUCH_CST816_ADDR};") :]
    probe = probe[: probe.index("\n}\n")]
    assert "board->cw2017_profile" in probe
    assert "i = gauge ? 1 : 0;" in probe
    assert probe.index("cw2017_profile") < probe.index("i2c_master_probe")


def test_the_heartbeat_leaves_the_charger_line_alone():
    """GPIO21 is the S3's heartbeat pin and the X4 Pro's charger status line:
    driven, it read back as "not charging" (found on the board, 2026-12-15)."""
    main = (ESP32_DIR / "main" / "main.c").read_text()
    board = (ESP32_DIR / "main" / "fos_board.c").read_text()
    assert "#define FRAMEOS_HEARTBEAT_GPIO 21" in main
    assert ".charge_pin = 21," in board
    free = _c_function(main, "static bool heartbeat_pin_free(const fos_config_t *config)")
    assert "fos_board_extras(config->hardware_preset)" in free
    assert "board->charge_pin" in free
