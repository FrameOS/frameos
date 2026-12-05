from __future__ import annotations

import shutil
import subprocess
from pathlib import Path

import pytest

# Runs embedded/esp32/main/tests/test_fos_ssd2677.c, and reads the panel table
# and the display layer for the reTerminal Sticky's SSD2677 glass.
#
# Seeed moved the Sticky's glass from an SSD1677 to an SSD2677 in November
# 2026 (PCN20261111-001). The preset keeps EPD_3in97; the display layer asks
# the glass at boot and runs EPD_3in97_SSD2677 where it answers as one
# (components/frameos_display/epd_3in97_ssd2677.h).

REPO_ROOT = Path(__file__).resolve().parents[4]
ESP32_DIR = REPO_ROOT / "embedded" / "esp32"
COMPONENT = ESP32_DIR / "components" / "frameos_display"
PACK = COMPONENT / "epd_3in97_ssd2677_pack.c"
TEST_SOURCE = ESP32_DIR / "main" / "tests" / "test_fos_ssd2677.c"


def test_the_packing_is_pure():
    source = PACK.read_text()
    assert "esp_" not in source and "freertos" not in source and "gpio" not in source


@pytest.mark.skipif(shutil.which("cc") is None, reason="no C compiler on PATH")
def test_fos_ssd2677_host_tests_pass(tmp_path: Path):
    binary = tmp_path / "test_fos_ssd2677"
    compile_result = subprocess.run(
        ["cc", "-std=c11", "-Wall", "-Wextra", "-Werror", "-O2", "-I", str(COMPONENT / "include"),
         str(PACK), str(TEST_SOURCE), "-o", str(binary)],
        capture_output=True,
        text=True,
        timeout=180,
    )
    assert compile_result.returncode == 0, "SSD2677 host tests do not compile:\n" + compile_result.stderr
    run_result = subprocess.run([str(binary)], capture_output=True, text=True, timeout=180)
    assert run_result.returncode == 0, "SSD2677 host tests failed:\n" + run_result.stdout[-4000:]


def test_the_panel_is_in_the_table_and_the_backend():
    from app.tasks.embedded_firmware import (
        EMBEDDED_DEVICE_PANELS,
        EMBEDDED_EXTRA_PANELS,
        EMBEDDED_HARDWARE_PRESETS,
        FOS_PIXEL_1BPP,
    )

    table = (COMPONENT / "generate_panel_table.py").read_text()
    assert '"name": "EPD_3in97_SSD2677"' in table
    assert '"EPD_3in97_SSD2677": (' in table  # partial updates
    assert EMBEDDED_EXTRA_PANELS["EPD_3in97_SSD2677"] == FOS_PIXEL_1BPP
    assert EMBEDDED_DEVICE_PANELS["waveshare.EPD_3in97_SSD2677"] == "EPD_3in97_SSD2677"
    # Every Sticky is set up as EPD_3in97: the glass says which it is.
    assert EMBEDDED_HARDWARE_PRESETS["seeed_reterminal_sticky"]["device"] == "waveshare.EPD_3in97"
    # The probe powers the panel first: unpowered, the controller is silent.
    assert EMBEDDED_HARDWARE_PRESETS["seeed_reterminal_sticky"]["pins"]["pwr"] == 47


def test_the_display_layer_asks_before_the_bus_starts():
    display = (COMPONENT / "frameos_display.c").read_text()
    init = display[display.index("esp_err_t fos_display_init(") :]
    init = init[: init.index("\n}\n")]
    assert init.index("fos_ssd2677_detect") < init.index("DEV_SetPinConfig")
    assert "config->pwr" in init[init.index("fos_ssd2677_detect") : init.index("DEV_SetPinConfig")]
    header = (COMPONENT / "include" / "epd_3in97_ssd2677.h").read_text()
    assert '#define FOS_SSD2677_PANEL "EPD_3in97_SSD2677"' in header
    cmake = (COMPONENT / "CMakeLists.txt").read_text()
    for source in ("epd_probe.c", "epd_3in97_ssd2677.c", "epd_3in97_ssd2677_pack.c"):
        assert f'"{source}"' in cmake
