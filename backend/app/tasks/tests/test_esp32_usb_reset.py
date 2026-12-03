from __future__ import annotations

import shutil
import subprocess
from pathlib import Path

import pytest

# Runs embedded/esp32/main/tests/test_fos_usb_reset.c: the reset a host asks
# for on the ESP32-S31's USB CDC console (the ESP-Mosaico's USB-C, which has
# no auto-reset circuit and no USB-Serial/JTAG behind it), read off DTR and
# RTS the way a USB-UART bridge's circuit answers them, so esptool and the
# browser flashers reach the ROM's download mode by themselves.

REPO_ROOT = Path(__file__).resolve().parents[4]
MAIN_DIR = REPO_ROOT / "embedded" / "esp32" / "main"
SOURCE = MAIN_DIR / "fos_usb_reset.c"
TEST_SOURCE = MAIN_DIR / "tests" / "test_fos_usb_reset.c"


def test_the_cdc_console_resets_through_the_rule():
    cdc = (MAIN_DIR / "fos_usb_cdc.c").read_text()
    assert "fos_usb_reset_lines(" in cdc
    assert "fos_usb_reset_poll(" in cdc
    # A restart runs FrameOS's shutdown hooks on the caller's stack: a task of
    # its own with the stack they need, never the TinyUSB task or a timer's.
    assert "FOS_RESTART_TASK_STACK" in cdc
    assert "LP_SYSTEM_REG_FORCE_DOWNLOAD_BOOT" in cdc
    console = (MAIN_DIR / "fos_console.c").read_text()
    assert "FOS_CONSOLE_CHANNEL_USB_CDC" in console
    assert "fos_usb_cdc_read(" in console
    assert "fos_usb_cdc_start()" in console
    cmake = (MAIN_DIR / "CMakeLists.txt").read_text()
    assert '"fos_usb_reset.c"' in cmake and '"fos_usb_cdc.c"' in cmake


@pytest.mark.skipif(shutil.which("cc") is None, reason="no C compiler on PATH")
def test_fos_usb_reset_host_tests_pass(tmp_path: Path):
    binary = tmp_path / "test_fos_usb_reset"
    compile_result = subprocess.run(
        ["cc", "-std=c11", "-Wall", "-Wextra", "-Werror", "-O2", "-I", str(MAIN_DIR),
         str(SOURCE), str(TEST_SOURCE), "-o", str(binary)],
        capture_output=True, text=True, timeout=120,
    )
    assert compile_result.returncode == 0, "does not compile:\n" + compile_result.stderr
    run_result = subprocess.run([str(binary)], capture_output=True, text=True, timeout=60)
    assert run_result.returncode == 0, run_result.stdout + run_result.stderr
