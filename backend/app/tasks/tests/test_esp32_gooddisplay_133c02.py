from __future__ import annotations

import re
import shutil
import subprocess
from pathlib import Path

import pytest

# The Good Display ESP32-133C02 (GitHub #1332): its GDEP133C02 is driven by
# EPD_13in3e.c in a variant of its own, and its keys read high while pressed.
# No board has run it here, so what the driver says on the bus is held to the
# registers Good Display's own ESP-IDF example writes (GDEP133C02.c: initEPD,
# pic_display_test, epdDisplay).

REPO_ROOT = Path(__file__).resolve().parents[4]
ESP32_DIR = REPO_ROOT / "embedded" / "esp32"
COMPONENT = ESP32_DIR / "components" / "frameos_display"
DRIVERS = REPO_ROOT / "frameos" / "src" / "drivers" / "waveshare" / "ePaper"
PRESET = "gooddisplay_esp32_133c02"

# (chip selects low, command, data): M is the left controller, S the right.
GOOD_DISPLAY_INIT = [
    ("M", 0x74, "c01c1ccccccc151555"),
    ("MS", 0xF0, "4955135d0510"),
    ("MS", 0x00, "df69"),
    ("MS", 0x50, "f7"),
    ("MS", 0x60, "0303"),
    ("MS", 0x86, "10"),
    ("MS", 0xE3, "22"),
    ("MS", 0xE0, "01"),
    ("MS", 0x61, "04b00320"),
    ("M", 0x01, "0f00282c2838"),
    ("M", 0xB6, "07"),
    ("M", 0x06, "e828"),
    ("M", 0xB7, "01"),
    ("M", 0x05, "e828"),
    ("M", 0xB0, "01"),
    ("M", 0xB1, "02"),
]
GOOD_DISPLAY_REFRESH = [("MS", 0x04, ""), ("MS", 0x12, "01"), ("MS", 0x02, "00")]

DEBUG = """\
#pragma once
#define DEV_DEBUG_BUSY_TIMEOUT_MSG "e-Paper busy timeout\\r\\n"
void DEV_Debug_Vendor(const char *fmt, ...);
#define Debug(...) ((void)0)
"""

# A frame on the bus is what is sent while a chip select is low; BUSY reads
# idle at once and each wait for it is a line of its own.
HOST = r"""
#include <stdio.h>
#include <stdlib.h>
#include "EPD_13in3e.h"
int EPD_RST_PIN = 1, EPD_DC_PIN = 2, EPD_CS_PIN = 4, EPD_CS_M_PIN = 4, EPD_CS_S_PIN = 5, EPD_BUSY_PIN = 6,
    EPD_PWR_PIN = 7, EPD_MOSI_PIN = 8, EPD_SCLK_PIN = 9, EPD_MISO_PIN = 10;
static int s_low[2], s_open, s_sent;
static unsigned long s_waited;
void DEV_Digital_Write(UWORD Pin, UBYTE Value)
{
    if (Pin != 4 && Pin != 5) return;
    s_low[Pin - 4] = Value == 0;
    if (s_open && !s_low[0] && !s_low[1]) {
        printf(" %d\n", s_sent);
        s_open = 0;
    }
}
UBYTE DEV_Digital_Read(UWORD Pin) { if (Pin == 6) printf("busy\n"); return 1; }
static void sent(UBYTE value)
{
    if (!s_open) {
        printf("send %s%s ", s_low[0] ? "M" : "", s_low[1] ? "S" : "");
        s_open = 1;
        s_sent = 0;
    }
    if (s_sent++ < 16) printf("%02x", value);
}
void DEV_SPI_WriteByte(UBYTE Value) { sent(Value); }
void DEV_SPI_Write_nByte(uint8_t *pData, uint32_t Len) { for (uint32_t i = 0; i < Len; i++) sent(pData[i]); }
/* A wait is a whole 10 ms tick at least, as on the board. */
void DEV_Delay_ms(UDOUBLE xms) { s_waited += xms < 10 ? 10 : xms; }
UDOUBLE DEV_Millis(void) { return s_waited; }
int DEV_Debug_Enabled(void) { return 0; }
void DEV_Debug_Log(const char *action, const char *extraJson) { (void)action; (void)extraJson; }
void DEV_Error(const char *fmt, ...) { (void)fmt; }
int main(int argc, char **argv)
{
    (void)argc;
    EPD_13IN3E_SetVariant(atoi(argv[1]));
    EPD_13IN3E_Init();
    printf("picture\n");
    s_waited = 0;
    EPD_13IN3E_Display(calloc(600, 1600));
    printf("waited %lu\n", s_waited);
    EPD_13IN3E_Sleep();
    return 0;
}
"""


def variants() -> dict[str, int]:
    header = (DRIVERS / "EPD_13in3e.h").read_text()
    return {name: int(value) for name, value in re.findall(r"#define EPD_13IN3E_VARIANT_(\w+)\s+(\d+)", header)}


@pytest.fixture(scope="module")
def driver(tmp_path_factory) -> Path:
    if shutil.which("cc") is None:
        pytest.skip("no C compiler on PATH")
    build = tmp_path_factory.mktemp("epd_13in3e")
    for name in ("EPD_13in3e.c", "EPD_13in3e.h", "DEV_Debug.c"):
        shutil.copy(DRIVERS / name, build / name)
    # Beside each other, so DEV_Config.h reads this Debug.h and not ESP-IDF's.
    shutil.copy(COMPONENT / "include" / "DEV_Config.h", build / "DEV_Config.h")
    (build / "Debug.h").write_text(DEBUG)
    (build / "host.c").write_text(HOST)
    binary = build / "driver"
    compiled = subprocess.run(
        ["cc", "-std=gnu17", "-O1", "-w", "-I", str(build), str(build / "EPD_13in3e.c"),
         str(build / "DEV_Debug.c"), str(build / "host.c"), "-o", str(binary)],
        capture_output=True,
        text=True,
    )
    assert compiled.returncode == 0, compiled.stderr[-4000:]
    return binary


def on_the_bus(driver: Path, variant: int) -> tuple[list, list, int]:
    """What init sends, what a picture sends ("busy" between) and the waits in it, ms."""
    out = subprocess.run([str(driver), str(variant)], capture_output=True, text=True, check=True, timeout=60).stdout
    parts: tuple[list, list] = ([], [])
    part, waited = 0, 0
    for line in out.splitlines():
        if line == "picture":
            part = 1
        elif line.startswith("waited "):
            waited = int(line.split()[1])
        elif line == "busy":
            if not parts[part] or parts[part][-1] != "busy":
                parts[part].append("busy")
        else:
            _, chips, data, length = line.split()
            parts[part].append((chips, int(data[:2], 16), data[2:] if int(length) <= 16 else int(length) - 1))
    return parts[0], parts[1], waited


def test_it_sends_what_good_displays_example_sends(driver: Path):
    init, picture, waited = on_the_bus(driver, variants()["GDEP133C02"])
    assert init == ["busy", *GOOD_DISPLAY_INIT]
    # A half row of 300 bytes, 1600 of them, to each controller; then power on,
    # refresh and power off, each waited for; then the deep sleep.
    half = 300 * 1600
    power_on, refresh, power_off = GOOD_DISPLAY_REFRESH
    assert picture == [
        ("M", 0x10, half), ("S", 0x10, half),
        power_on, "busy", refresh, "busy", power_off, "busy",
        ("MS", 0x07, "a5"),
    ]
    # Not a 10 ms tick a half row: that is 32 s before the refresh begins.
    assert waited < 1000


def test_the_waveshare_panel_keeps_its_own_refresh(driver: Path):
    init, picture, _ = on_the_bus(driver, variants()["WAVESHARE"])
    assert init == ["busy", *GOOD_DISPLAY_INIT]
    assert ("MS", 0x12, "00") in picture and ("MS", 0x12, "01") not in picture
    # A variant nobody knows is the default.
    assert on_the_bus(driver, 99) == on_the_bus(driver, variants()["WAVESHARE"])


def test_the_preset_picks_the_panel_and_the_level_of_its_keys():
    display = (COMPONENT / "frameos_display.c").read_text()
    for name, value in variants().items():
        assert f"#define FOS_EPD_13IN3E_VARIANT_{name} {value}\n" in display
    assert f'strcmp(config->hardware_preset, "{PRESET}") == 0' in display
    # One level for the poll, the pulls, a key held as the frame falls asleep
    # and the wake: a place that kept the other would read every key as held
    # or wake the chip as soon as it sleeps.
    buttons = (ESP32_DIR / "main" / "fos_buttons.c").read_text()
    assert "gpio_get_level(button->pin) ^ (s_keys_high ? 1 : 0)" in buttons
    assert "s_keys_high ? GPIO_PULLDOWN_ENABLE : GPIO_PULLDOWN_DISABLE" in buttons
    assert "gpio_get_level(pins[i]) == (keys_high ? 1 : 0)" in buttons
    assert "keys_high ? ESP_EXT1_WAKEUP_ANY_HIGH : ESP_EXT1_WAKEUP_ANY_LOW" in buttons
