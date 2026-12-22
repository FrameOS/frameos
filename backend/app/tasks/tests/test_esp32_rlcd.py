from __future__ import annotations

import shutil
import subprocess
from pathlib import Path

import pytest

# Runs embedded/esp32/main/tests/test_fos_rlcd_st7305.c, and reads the panel
# table for the Waveshare ESP32-S3-RLCD-4.2's reflective LCD: an ST7305 in
# black and white on the shared EPD SPI module
# (components/frameos_display/rlcd_st7305.h).

REPO_ROOT = Path(__file__).resolve().parents[4]
ESP32_DIR = REPO_ROOT / "embedded" / "esp32"
COMPONENT = ESP32_DIR / "components" / "frameos_display"
SOURCE = COMPONENT / "rlcd_st7305.c"
TEST_SOURCE = ESP32_DIR / "main" / "tests" / "test_fos_rlcd_st7305.c"
SHIM = ESP32_DIR / "main" / "tests" / "lcd_board_shim"


@pytest.mark.skipif(shutil.which("cc") is None, reason="no C compiler on PATH")
def test_fos_rlcd_st7305_host_tests_pass(tmp_path: Path):
    binary = tmp_path / "test_fos_rlcd_st7305"
    compile_result = subprocess.run(
        ["cc", "-std=c11", "-Wall", "-Wextra", "-Werror", "-O2", "-I", str(SHIM), "-I", str(COMPONENT / "include"),
         str(SOURCE), str(TEST_SOURCE), "-o", str(binary)],
        capture_output=True,
        text=True,
        timeout=180,
    )
    assert compile_result.returncode == 0, "ST7305 host tests do not compile:\n" + compile_result.stderr
    run_result = subprocess.run([str(binary)], capture_output=True, text=True, timeout=180)
    assert run_result.returncode == 0, "ST7305 host tests failed:\n" + run_result.stdout[-4000:]


def test_the_panel_is_in_the_table_the_build_and_the_backend():
    from app.tasks.embedded_firmware import EMBEDDED_DEVICE_PANELS, EMBEDDED_EXTRA_PANELS, FOS_PIXEL_1BPP

    table = (COMPONENT / "generate_panel_table.py").read_text()
    assert '"name": "RLCD_ST7305_400x300"' in table
    assert '"init": "fos_rlcd_st7305_init"' in table
    # Written whole each time: no partial waveform to run.
    assert '"RLCD_ST7305_400x300": (' not in table
    assert '"rlcd_st7305.c"' in (COMPONENT / "CMakeLists.txt").read_text()
    assert EMBEDDED_EXTRA_PANELS["RLCD_ST7305_400x300"] == FOS_PIXEL_1BPP
    assert EMBEDDED_DEVICE_PANELS["rlcd.st7305_400x300"] == "RLCD_ST7305_400x300"


def test_the_driver_keeps_the_picture():
    # The display layer runs init before every picture and sleep after it:
    # a reset or a sleep-in on either would blank the glass each time.
    source = SOURCE.read_text()
    init = source[source.index("int fos_rlcd_st7305_init(void)") :]
    assert init.index("if (s_ready) return 0;") < init.index("DEV_Digital_Write(EPD_RST_PIN")
    sleep = source[source.index("void fos_rlcd_st7305_sleep(void)") :]
    sleep = sleep[: sleep.index("\n}\n")]
    assert "rlcd_send" not in sleep and "DEV_" not in sleep


def test_the_panel_is_fast_everywhere_by_its_names():
    # A reflective LCD shows a picture as it is written: the firmware knows it
    # by its panel's name (fos_display_fast), the runtime by the board's say
    # or the name a plane's render passes (panel_shape.panelNameIsFast: the
    # backend's device, the panel a board reports to the cloud).
    from app.tasks.embedded_firmware import EMBEDDED_DEVICE_PANELS

    display = (COMPONENT / "frameos_display.c").read_text()
    fast = display[display.index("bool fos_display_fast(void)") :]
    fast = fast[: fast.index("\n}\n")]
    assert 'strncmp(s_panel->name, "RLCD_", 5)' in fast and "fos_display_is_lcd()" in fast
    # What a scene is told (and the pacing) is fos_display_animates: the fast
    # panels, and an e-paper's grey partial in its temperatures.
    animates = display[display.index("bool fos_display_animates(void)") :]
    assert "{\n    return fos_display_fast() ||" in animates[: animates.index("\n}\n")]
    assert EMBEDDED_DEVICE_PANELS["rlcd.st7305_400x300"].startswith("RLCD_")
    shape = (REPO_ROOT / "frameos" / "src" / "frameos" / "panel_shape.nim").read_text()
    assert 'name.startsWith("rlcd.") or name.startsWith("RLCD_")' in shape
    assert "boardPanelFast or not panelIsPaper(device, rgb565Canvas)" in shape
    embedded_main = (REPO_ROOT / "frameos" / "src" / "embedded" / "embedded_main.nim").read_text()
    assert "boardPanelFast = displayPresent() and displayAnimates()" in embedded_main
    # Its controller forgets the picture at a reset, as an LCD's does: no
    # picture hash kept over a reboot, and it animates and answers keys as one.
    client = (ESP32_DIR / "main" / "fos_client.c").read_text()
    persists = client[client.index("static bool display_state_persists(void)") :]
    # (A USB disk keeps none either: its stick is empty at a boot.)
    assert persists[: persists.index("\n}\n")].strip().endswith(
        "return !fos_display_fast() && !fos_display_usb_disk();"
    )
    assert "fos_animation_wanted(pace, fos_display_animates(), deep_sleep_now)" in client
    assert "if (fos_display_fast() || fos_display_supports_partial()) return;" in client
