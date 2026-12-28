from __future__ import annotations

from app.tasks.tests.test_esp32_gooddisplay_133c02 import (  # noqa: F401 (driver is a fixture)
    COMPONENT,
    driver,
    on_the_bus,
    variants,
)

# Seeed's 7.09" XIAO ePaper DIY Kit: a GDEB0709E01 on the EE02 board, driven by
# EPD_13in3e.c in a variant of its own. No board has run it here, so what the
# driver says on the bus is held to Seeed's own driver for the panel
# (Seeed_GFX2, Driver_GDEB0709E01.cpp: init, pushColors, update, sleep).

SEEED_INIT = [
    ("M", 0x74, "000c0cd9dddd151555"),
    ("MS", 0xF0, "4955135d0510"),
    ("MS", 0x00, "df69"),
    ("M", 0xA5, "445400"),
    ("MS", 0x50, "37"),
    ("MS", 0x60, "0303"),
    ("MS", 0x86, "10"),
    ("MS", 0xE3, "22"),
    ("MS", 0x61, "04b00320"),
    ("M", 0x01, "0f00282c2838"),
    ("M", 0xB6, "07"),
    ("M", 0x06, "e020"),
    ("M", 0xB7, "01"),
    ("M", 0x05, "e020"),
    ("M", 0xB0, "01"),
    ("M", 0xB1, "02"),
]
HALF = 300 * 1600
SEEED_PICTURE = [
    ("MS", 0xE0, "01"), "busy",
    ("M", 0x10, HALF), ("S", 0x10, HALF),
    ("MS", 0x04, ""), "busy", ("MS", 0x12, "01"), "busy", ("MS", 0x02, "00"), "busy",
]


def test_it_sends_what_seeeds_driver_sends(driver):  # noqa: F811
    init, picture, _ = on_the_bus(driver, variants()["GDEB0709E01"])
    assert init == ["busy", *SEEED_INIT]
    # The sleep goes to the first controller alone, and is waited for.
    assert picture == [*SEEED_PICTURE, ("M", 0x07, "a5"), "busy"]


def test_the_13_inch_t133a01_differs_in_its_sleep_alone(driver):  # noqa: F811
    init, picture, _ = on_the_bus(driver, variants()["T133A01"])
    assert init == ["busy", *SEEED_INIT]
    assert picture == [*SEEED_PICTURE, ("MS", 0x07, "a5")]


def test_the_preset_picks_the_panel():
    display = (COMPONENT / "frameos_display.c").read_text()
    assert 'strcmp(config->hardware_preset, "seeed_xiao_ee02_7in09") == 0' in display
