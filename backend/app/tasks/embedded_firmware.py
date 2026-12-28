"""Embedded (ESP32 / Pico / virtual) frame model: platforms, flash layouts,
hardware presets, pins, panel formats — and the provisioning plan that turns
a stock release image into a specific frame.

The self-hosted backend never builds firmware. Like the cloud, it flashes the
signed generic release image published for the board's chip and flash layout
(app/api/firmware_release.py streams it from the GitHub release), tells the
board what it is over the USB console (``embedded_provisioning_plan`` →
``usb_api set <key> <value>``), and the device pulls everything else from
``GET /api/frames/{id}/embedded/settings`` (app/api/embedded_device.py). OTA
is the release OTA: the backend relays the release manifest and proxies the
signed app image, and the device verifies it against the release key baked
into every image (embedded/esp32/main/fos_ota.c). Doctrine in docs/todo.md,
"the self-hosted backend flashes what the cloud flashes".
"""

from __future__ import annotations

import json
import math
import re
from pathlib import Path
from typing import Any, Optional

from arq import ArqRedis as Redis
from sqlalchemy.orm import Session

from app.drivers.devices import (
    USB_DISK_DEVICE_FOLDERS,
    USB_DISK_DEVICE_INKS,
    USB_DISK_DEVICES,
    USB_DISK_EMDX_DEVICES,
    USB_DISK_NETWORK_DEVICES,
    USB_DISK_THIN_DEVICES,
)
from app.drivers.waveshare import convert_waveshare_source, get_variant_folder, get_variant_keys
from app.utils.button_standard import default_event_map
from app.models.frame import (
    DEFAULT_MAX_HTTP_RESPONSE_BYTES,
    Frame,
    normalize_frame_admin_auth,
    normalize_https_proxy,
    server_base_url,
)
from app.models.log import new_log as log
from app.tasks.utils import get_fresh_frame
from app.utils.frame_http import _fetch_frame_http_bytes
from app.utils.render_scale import normalize_render_scale
from app.utils.cpu_mode import CPU_MODES
from app.utils.epaper_waveform import EPAPER_WAVEFORM_IDS, device_config_epaper_waveform_options
from app.utils.sound import device_config_input_gain, normalize_volume
from app.utils.token import secure_token

REPO_ROOT = Path(__file__).resolve().parents[3]
SUPPORTED_EMBEDDED_PLATFORM = "esp32-s3"
# Every chip the embedded firmware supports. ``family`` selects the firmware
# tree and flash story: "esp32" flashes the signed release image for the
# chip's flash layout (embedded/esp32, EMBEDDED_FLASH_PROFILES.releaseAssets)
# and is provisioned over the USB console; "pico" ships a generic UF2
# (embedded/pico) flashed over BOOTSEL and provisioned over USB serial.
# ``localRenderSupported`` gates the on-device Nim/pixie/QuickJS renderer: it
# needs PSRAM (an 800×480 RGBA compose buffer alone is 1.5MB), so PSRAM-less
# chips run thin-client only against the server-side wasm renderer.
EMBEDDED_PLATFORMS: dict[str, dict[str, Any]] = {
    "esp32-s3": {
        "label": "ESP32-S3",
        "family": "esp32",
        "idfTarget": "esp32s3",
        "aliases": {"", "esp32s3", "esp32-s3-devkitc-1"},
        "maxGpio": 48,
        "defaultPsramMB": 8,
        "localRenderSupported": True,
    },
    "esp32-c3": {
        "label": "ESP32-C3",
        "family": "esp32",
        "idfTarget": "esp32c3",
        "aliases": {"esp32c3", "esp32-c3-devkitm-1"},
        "maxGpio": 21,
        "defaultPsramMB": 0,
        "localRenderSupported": False,
    },
    # The classic ESP32 (ESP32-D0WD, the WROOM-32 modules): no PSRAM, a thin
    # client like the C3. Its picture lives in internal RAM beside Wi-Fi and
    # TLS: an 800x480 three-color panel (96 KB) fits, a 4-bit one does not.
    "esp32": {
        "label": "ESP32 classic",
        "family": "esp32",
        "idfTarget": "esp32",
        "aliases": {"esp32-classic", "esp32-wroom-32", "esp32-devkitc"},
        "maxGpio": 39,
        "defaultPsramMB": 0,
        "localRenderSupported": False,
    },
    # The ESP32-S31 (dual RISC-V at 320 MHz, PSRAM in the package): the
    # Espressif ESP-Mosaico's chip. Built on ESP-IDF 6.1 as a preview target
    # (embedded/esp32/ci_build_image.sh), one image, the 16 MB layout. Its
    # USB-C is the USB OTG port: the console is a CDC-ACM device there
    # (main/fos_usb_cdc.c), and the ROM's download mode comes back as another
    # USB device.
    "esp32-s31": {
        "label": "ESP32-S31",
        "family": "esp32",
        "idfTarget": "esp32s31",
        "aliases": {"esp32s31"},
        "maxGpio": 61,
        "defaultPsramMB": 8,
        "localRenderSupported": True,
    },
    "pico-w": {
        "label": "Raspberry Pi Pico W",
        "family": "pico",
        "aliases": {"pico_w", "picow", "rp2040"},
        "maxGpio": 29,
        "defaultPsramMB": 0,
        "localRenderSupported": False,
    },
    "pico-2w": {
        "label": "Raspberry Pi Pico 2 W",
        "family": "pico",
        "aliases": {"pico2_w", "pico2w", "pico-2-w", "rp2350"},
        "maxGpio": 29,
        "defaultPsramMB": 0,
        "localRenderSupported": False,
    },
    # No hardware at all: the backend renders (same wasm path as the thin
    # clients) and serves the frame as an image/page URL — for browser
    # kiosks, old tablets, or any device that can show a picture.
    # Self-hosted backends only.
    "virtual": {
        "label": "Virtual frame (backend renderer)",
        "family": "virtual",
        "aliases": {"backend-renderer", "virtual-frame"},
        "maxGpio": -1,
        "defaultPsramMB": 0,
        "localRenderSupported": False,
    },
}
EMBEDDED_PLATFORM_ALIASES = EMBEDDED_PLATFORMS[SUPPORTED_EMBEDDED_PLATFORM]["aliases"]
EMBEDDED_PROJECT_DIR = REPO_ROOT / "embedded" / "esp32"
EMBEDDED_DEFAULT_PANEL = "EPD_7in5_V2"
EMBEDDED_DEFAULT_MAX_HTTP_RESPONSE_BYTES = 4 * 1024 * 1024
EMBEDDED_PIN_KEYS = ("rst", "dc", "cs", "cs2", "busy", "sck", "mosi", "pwr")
# Wiring only the Pico firmware knows (embedded/pico/src/pk_config_keys.c): the
# Inky Frame reads BUSY and its buttons through a shift register and holds its
# own power latch. Absent on a bare Pico wired straight to a panel.
EMBEDDED_PICO_EXTRA_PIN_KEYS = ("sr_clock", "sr_latch", "sr_data", "busy_bit", "hold_vsys")
EMBEDDED_DEFAULT_PINS = {
    "rst": 5,
    "dc": 4,
    "cs": 3,
    "cs2": -1,
    "busy": 6,
    "sck": 7,
    "mosi": 9,
    "pwr": -1,
}
EMBEDDED_13IN3E_DEFAULT_PINS = {**EMBEDDED_DEFAULT_PINS, "cs2": 8}
# The biggest picture a classic ESP32 holds in its internal RAM beside Wi-Fi
# and TLS: the 7.5" B's two planes, 800x480 (96,000 bytes), measured with
# ~73 KB free after boot (#1217). A panel past it (a 4-bit color one, the
# 7.5" HD B) has nowhere to put its picture. The cloud flasher offers a
# classic board only the panels under it (list_devices.py, pictureBytes).
EMBEDDED_CLASSIC_ESP32_MAX_PICTURE_BYTES = 96_000
# The classic ESP32's (embedded/esp32/main/fos_defaults.h): the VSPI pins,
# clear of GPIO6-11 (its flash) and GPIO1/3 (its console), which the S3's
# defaults above are not.
EMBEDDED_CLASSIC_ESP32_DEFAULT_PINS = {
    "rst": 16,
    "dc": 19,
    "cs": 5,
    "cs2": -1,
    "busy": 17,
    "sck": 18,
    "mosi": 23,
    "pwr": -1,
}
# Waveshare ESP32-S3 PhotoPainter schematic pinout:
# EPD_DC=GPIO8, EPD_CS=GPIO9, EPD_SCK=GPIO10, EPD_DIN=GPIO11,
# EPD_RST=GPIO12, EPD_BUSY=GPIO13.
EMBEDDED_WAVESHARE_PHOTOPAINTER_PINS = {
    "rst": 12,
    "dc": 8,
    "cs": 9,
    "cs2": -1,
    "busy": 13,
    "sck": 10,
    "mosi": 11,
    "pwr": -1,
}
# Waveshare ESP32-S3 PhotoPainter back buttons:
# BOOT is ESP32 GPIO0, USER_KEY1 is GPIO4. The power key is handled by the PMIC
# power-on path and is not a plain GPIO input for the existing button driver.
EMBEDDED_WAVESHARE_PHOTOPAINTER_GPIO_BUTTONS = [
    {"pin": 0, "label": "BOOT"},
    {"pin": 4, "label": "KEY1"},
]
# Waveshare ESP32-S3 ePaper 13.3E6 GPIO table / vendor example pinout:
# EPD_PWR=GPIO1, RST_N=GPIO2, CSB_S=GPIO3, SCL=GPIO9,
# CSB_M=GPIO10, D/C=GPIO11, BUSY_N=GPIO12, SDA=GPIO46.
EMBEDDED_WAVESHARE_13IN3E6_PINS = {
    "rst": 2,
    "dc": 11,
    "cs": 10,
    "cs2": 3,
    "busy": 12,
    "sck": 9,
    "mosi": 46,
    "pwr": 1,
}
# Good Display ESP32-133C02 (ESP32-S3-WROOM-1-N16R8) and its GDEP133C02, from
# Good Display's manual and ESP-IDF example (pindefine.h): SCK IO9, DATA0 IO41,
# the left controller's chip select IO18 and the right one's IO17, RST IO6,
# BUSY IO7, the panel's load switch IO45 (high). D/C is wired to IO2 and the
# panel does not use it.
EMBEDDED_GOODDISPLAY_133C02_PINS = {
    "rst": 6,
    "dc": 2,
    "cs": 18,
    "cs2": 17,
    "busy": 7,
    "sck": 9,
    "mosi": 41,
    "pwr": 45,
}
# The board's second revision (Ref2) has three keys; they connect to 3.3 V and
# read HIGH while pressed, which the firmware knows by the preset
# (fos_board_extras' keys_high). The first has none of them, only a power and
# a reset key (SW7, SW8) on the board's edge.
EMBEDDED_GOODDISPLAY_133C02_GPIO_BUTTONS = [
    {"pin": 12, "label": "SW2"},
    {"pin": 13, "label": "SW3"},
    {"pin": 14, "label": "SW4"},
]
# The four bus pins every socket has, then the two a slot may add: a power
# switch the firmware drives high before the mount and a card-detect contact
# (low = a card is seated). -1 = not wired; the console spec names them only
# when they are (fos_config_parse_assets_sd_pins).
EMBEDDED_SD_CARD_ASSETS_PIN_KEYS = ("cs", "sck", "miso", "mosi", "pwr", "det")
EMBEDDED_SD_CARD_ASSETS_BUS_PIN_KEYS = ("cs", "sck", "miso", "mosi")
EMBEDDED_SD_CARD_ASSETS_DEFAULT_PINS = {
    "cs": -1,
    "sck": -1,
    "miso": -1,
    "mosi": -1,
    "pwr": -1,
    "det": -1,
}
# Waveshare ESP32-S3 PhotoPainter TF socket, from the vendor schematic:
# TF pin 2 (DAT3/CS)=GPIO38, pin 5 (CLK)=GPIO39, pin 7 (DAT0/MISO)=GPIO40,
# pin 3 (CMD/MOSI)=GPIO41.
# Waveshare ESP32-S3 ePaper 13.3E6 TF socket: SD_D1=GPIO4,
# SD_MISO=GPIO5, SD_CLK=GPIO6, SD_MOSI=GPIO7, SD_CS=GPIO15,
# SD_D2=GPIO16. FrameOS uses SPI mode.
# Seeed reTerminal E1001/E1002/E1004 TF socket (Seeed's schematics, the same
# on all three): it hangs off the panel's SPI bus — SCK GPIO7 and MOSI GPIO9
# are the panel's — with MISO on GPIO8 and CS on GPIO14, a card-detect
# contact on GPIO15 (low = seated) and a TPS22916 power switch on GPIO16.
# The firmware sees the panel's SCK/MOSI and shares the display bus
# (fos_assets_sd.c); fos_board.c's k_sd_pins is the device copy.
EMBEDDED_SEEED_RETERMINAL_SD_CARD_PINS = {
    "cs": 14,
    "sck": 7,
    "miso": 8,
    "mosi": 9,
    "pwr": 16,
    "det": 15,
}
# The E1003's socket is the same but for its power switch, GPIO39 (its GPIO16
# is the status LED): Seeed's SenseCraft HMI board config, Zephyr's board
# file. Its IT8951 answers on the card's MISO, GPIO8.
EMBEDDED_SEEED_RETERMINAL_E1003_SD_CARD_PINS = {**EMBEDDED_SEEED_RETERMINAL_SD_CARD_PINS, "pwr": 39}
# The Sunton ESP32-8048S070's microSD slot, on an SPI bus of its own (the
# chip's FSPI): CS GPIO10, SCK GPIO12, MISO GPIO13, MOSI GPIO11, no power
# switch and no card-detect contact. fos_board.c's k_sd_pins is the device
# copy.
EMBEDDED_SUNTON_ESP32_8048S070_SD_CARD_PINS = {
    "cs": 10,
    "sck": 12,
    "miso": 13,
    "mosi": 11,
    "pwr": -1,
    "det": -1,
}
# The Waveshare ESP32-S3-Touch-AMOLED-1.75's TF slot, read in SPI mode: CS
# GPIO41 (the card's D3), SCK GPIO2, MISO GPIO3 (D0), MOSI GPIO1 (CMD), no power
# switch and no card-detect contact (Waveshare's wiki table; its BSP drives the
# same pins as a 1-bit SDMMC bus). fos_board.c's k_sd_pins is the device copy.
EMBEDDED_WAVESHARE_AMOLED_1_75_SD_CARD_PINS = {
    "cs": 41,
    "sck": 2,
    "miso": 3,
    "mosi": 1,
    "pwr": -1,
    "det": -1,
}
# The Waveshare ESP32-S3-Touch-AMOLED-2.06's TF slot: a 1-bit SD bus, CLK
# GPIO2, CMD GPIO1, D0 GPIO3 (its D3 on GPIO17, pulled up on the board), always
# powered, no card-detect contact (Waveshare's BSP mounts it so, and its V1.0
# schematic). fos_board.c's k_sd_pins is the device copy.
EMBEDDED_WAVESHARE_AMOLED_2_06_SD_CARD_PINS = {
    "cs": -1,
    "sck": 2,
    "miso": 3,
    "mosi": 1,
    "pwr": -1,
    "det": -1,
}
# The Elecrow CrowPanel 5.79"'s TF slot on a bus of its own: CS GPIO10, SCK
# GPIO39, MISO GPIO13, MOSI GPIO40, no power switch and no card-detect contact
# (Elecrow's demo, main.ino). fos_board.c's k_sd_pins is the device copy.
EMBEDDED_ELECROW_CROWPANEL_5IN79_SD_CARD_PINS = {
    "cs": 10,
    "sck": 39,
    "miso": 13,
    "mosi": 40,
    "pwr": -1,
    "det": -1,
}
# The Elecrow CrowPanel Advance 2.8"'s TF slot on a bus of its own: CS GPIO7,
# SCK GPIO5, MISO GPIO4, MOSI GPIO6, no power switch and no card-detect contact
# (Elecrow's V1.2 schematic). fos_board.c's k_sd_pins is the device copy.
EMBEDDED_ELECROW_CROWPANEL_ADVANCE_2IN8_SD_CARD_PINS = {
    "cs": 7,
    "sck": 5,
    "miso": 4,
    "mosi": 6,
    "pwr": -1,
    "det": -1,
}
# The CrowPanel 4.2" e-paper's: the same bus, the slot's supply switched on by
# GPIO42 high (IO42_TF_3.3_CTL in Elecrow's schematic, its TF demo).
EMBEDDED_ELECROW_CROWPANEL_EPD_4IN2_SD_CARD_PINS = {
    **EMBEDDED_ELECROW_CROWPANEL_5IN79_SD_CARD_PINS,
    "pwr": 42,
}
# The XTEINK X4 Pro's TF slot has no chip select: the firmware reads it as a
# 1-bit SD bus (cs -1: sck the card's CLK GPIO41, mosi its CMD GPIO42, miso
# its D0 GPIO40), its supply on while GPIO5 is LOW (FreeInk's
# SdCardManager.cpp; the polarity is fos_board_extras' sd_power_low).
# fos_board.c's k_sd_pins is the device copy.
EMBEDDED_XTEINK_X4_PRO_SD_CARD_PINS = {
    "cs": -1,
    "sck": 41,
    "miso": 40,
    "mosi": 42,
    "pwr": 5,
    "det": -1,
}
# The Waveshare ESP32-S3-RLCD-4.2's TF slot has no chip select either: a 1-bit
# SD bus, CLK GPIO38, CMD GPIO21, D0 GPIO39, always powered (Waveshare's
# 06_SD_Card example, sdcard_bsp.h). fos_board.c's k_sd_pins is the device copy.
EMBEDDED_WAVESHARE_RLCD_4_2_SD_CARD_PINS = {
    "cs": -1,
    "sck": 38,
    "miso": 39,
    "mosi": 21,
    "pwr": -1,
    "det": -1,
}
EMBEDDED_SD_CARD_ASSETS_PRESET_PINS = {
    "waveshare_esp32_s3_photopainter": {
        "cs": 38,
        "sck": 39,
        "miso": 40,
        "mosi": 41,
        "pwr": -1,
        "det": -1,
    },
    "waveshare_esp32_s3_epaper_13_3e6": {
        "cs": 15,
        "sck": 6,
        "miso": 5,
        "mosi": 7,
        "pwr": -1,
        "det": -1,
    },
    # On a bus of its own, no power switch and no card-detect contact (Good
    # Display's manual). fos_board.c's k_sd_pins is the device copy.
    "gooddisplay_esp32_133c02": {
        "cs": 15,
        "sck": 8,
        "miso": 5,
        "mosi": 3,
        "pwr": -1,
        "det": -1,
    },
    "seeed_reterminal_e1001": EMBEDDED_SEEED_RETERMINAL_SD_CARD_PINS,
    "seeed_reterminal_e1002": EMBEDDED_SEEED_RETERMINAL_SD_CARD_PINS,
    "seeed_reterminal_e1003": EMBEDDED_SEEED_RETERMINAL_E1003_SD_CARD_PINS,
    "seeed_reterminal_e1004": EMBEDDED_SEEED_RETERMINAL_SD_CARD_PINS,
    "sunton_esp32_8048s070": EMBEDDED_SUNTON_ESP32_8048S070_SD_CARD_PINS,
    "waveshare_esp32_s3_touch_amoled_1_75": EMBEDDED_WAVESHARE_AMOLED_1_75_SD_CARD_PINS,
    "waveshare_esp32_s3_touch_amoled_2_06": EMBEDDED_WAVESHARE_AMOLED_2_06_SD_CARD_PINS,
    "elecrow_crowpanel_5in79": EMBEDDED_ELECROW_CROWPANEL_5IN79_SD_CARD_PINS,
    "elecrow_crowpanel_advance_2in8": EMBEDDED_ELECROW_CROWPANEL_ADVANCE_2IN8_SD_CARD_PINS,
    "elecrow_crowpanel_epd_4in2": EMBEDDED_ELECROW_CROWPANEL_EPD_4IN2_SD_CARD_PINS,
    "xteink_x4_pro": EMBEDDED_XTEINK_X4_PRO_SD_CARD_PINS,
    "waveshare_esp32_s3_rlcd_4_2": EMBEDDED_WAVESHARE_RLCD_4_2_SD_CARD_PINS,
    # The Sticky's pins are defined further down; filled in after the table.
}
EMBEDDED_SD_CARD_ASSETS_DEFAULT_MAX_FREQUENCY_KHZ = 20_000
# TRMNL OG/BWRY (ESP32-C3): EPD on SCK7/MOSI8, wake button GPIO2, battery ADC
# GPIO3. Pinout from the open usetrmnl/trmnl-firmware DEV_Config.h.
EMBEDDED_TRMNL_OG_PINS = {
    "rst": 10,
    "dc": 5,
    "cs": 6,
    "cs2": -1,
    "busy": 4,
    "sck": 7,
    "mosi": 8,
    "pwr": -1,
}
# Every ADC-sensed board in usetrmnl/trmnl-firmware reads VBAT through a 2:1
# divider (src/battery/adc_battery.cpp: pin millivolts x 2); include/config.h
# names the pin per board — PIN_BATTERY 3 on the OG/BWRY, 1 (behind a load
# switch on GPIO6, active high) on the XIAO ePaper Driver Board, 0 on the
# XTEINK X4. Hardware-unverified in FrameOS; the pins are free in each board's
# EPD/button map, so a wrong guess reads as "no battery", not a conflict.
EMBEDDED_TRMNL_OG_BATTERY = {
    "batteryPin": 3,
    "batteryDivider": 2.0,
}
EMBEDDED_XIAO_EPAPER_DRIVER_BOARD_BATTERY = {
    "batteryPin": 1,
    "batteryDivider": 2.0,
    "batteryEnablePin": 6,
}
# ESP32-C3 dev board with a 0.42" SSD1306 OLED (sold as "HW-675", the 01Space
# ESP32-C3-0.42LCD layout): I2C SDA GPIO5 / SCL GPIO6, carried on the mosi/sck
# pin slots (the firmware's I2C panels reuse them as SDA/SCL), BOOT button on
# GPIO9. 4 MB flash, no PSRAM, USB-Serial/JTAG, no battery sensing.
EMBEDDED_ESP32_C3_042_OLED_PINS = {
    "rst": -1,
    "dc": -1,
    "cs": -1,
    "cs2": -1,
    "busy": -1,
    "sck": 6,
    "mosi": 5,
    "pwr": -1,
}
# Seeed SenseCAP Indicator D1 / D1S / D1L / D1Pro (ESP32-S3, 8 MB flash, 8 MB
# octal PSRAM, plus an RP2040 co-processor): the 4" 480x480 ST7701S IPS glass
# on the chip's parallel RGB interface. Its wiring — sixteen data lines, the
# sync pins, the controller's 3-wire SPI on GPIO41/48 with chip-select and
# reset on a TCA9535 IO expander, the backlight on GPIO45 — is the LCD
# driver's own board table (embedded/esp32/components/frameos_display/
# lcd_st7701s_rgb.c), so the EPD pin slots carry nothing. The top button is
# GPIO38 (active low). The FT6336U touch controller shares the expander's I2C
# bus, SDA39/SCL40, and has no interrupt line to the chip. The TF socket, the
# buzzer and the CO2/VOC sensors hang off the RP2040 (Seeed's BSP, the
# ESPHome board page), out of this firmware's reach: no sdCardAssets.
EMBEDDED_SEEED_SENSECAP_INDICATOR_PINS = {
    "rst": -1,
    "dc": -1,
    "cs": -1,
    "cs2": -1,
    "busy": -1,
    "sck": -1,
    "mosi": -1,
    "pwr": -1,
}
EMBEDDED_SEEED_SENSECAP_INDICATOR_GPIO_BUTTONS = [{"pin": 38, "label": "BUTTON"}]
# Parity with fos_board.c's k_touch_pins, nothing provisions it: the FT6336U
# on the LCD's bus, polled (no INT, no reset, no load switch at the chip).
EMBEDDED_SEEED_SENSECAP_INDICATOR_TOUCH = {"touchPins": "sda=39,scl=40,int=-1,rst=-1,en=-1"}
# Sunton (GUITION) ESP32-8048S070 (ESP32-S3-WROOM-1, 16 MB flash, 8 MB octal
# PSRAM): the 7" 800x480 EK9716 IPS glass on the chip's parallel RGB
# interface, no SPI init and no IO expander. Its wiring — sixteen data lines,
# the sync pins, the backlight on GPIO2 — is the LCD driver's own board table
# (embedded/esp32/components/frameos_display/lcd_st7701s_rgb.c), so the EPD
# pin slots carry nothing. The GT911 touch controller is on the chip's I2C
# pins, SDA19/SCL20 (the S3's USB pads; the firmware detaches the
# USB-Serial/JTAG PHY first), reset on GPIO38, and its interrupt line (GPIO18)
# is behind an unpopulated resistor (R17), so the driver polls it. A CH340 on
# UART0 is the USB port. The microSD slot (CS10/MOSI11/SCK12/MISO13) is on
# its own SPI bus (fos_board_sd_pins); no power switch or detect contact.
EMBEDDED_SUNTON_ESP32_8048S070_PINS = {
    "rst": -1,
    "dc": -1,
    "cs": -1,
    "cs2": -1,
    "busy": -1,
    "sck": -1,
    "mosi": -1,
    "pwr": -1,
}
EMBEDDED_SUNTON_ESP32_8048S070_GPIO_BUTTONS = [{"pin": 0, "label": "BOOT"}]
# Parity with fos_board.c's k_touch_pins, nothing provisions it: the GT911 on
# the chip's I2C pins, polled (INT unwired), reset GPIO38, no load switch.
EMBEDDED_SUNTON_ESP32_8048S070_TOUCH = {"touchPins": "sda=19,scl=20,int=-1,rst=38,en=-1"}
# Guition ESP32-4848S040 (ESP32-S3, 16 MB flash, 8 MB PSRAM), the 4" 86-box
# wall panel: the 480x480 ST7701S glass that the SenseCAP Indicator also uses,
# but initialised over GPIO SPI instead of an IO expander. Its wiring is the
# LCD driver's board table, so the EPD pin slots carry nothing. GPIO0 (BOOT)
# is an RGB data line, so the board has no key: the edges swipe only.
EMBEDDED_GUITION_ESP32_4848S040_PINS = {
    "rst": -1,
    "dc": -1,
    "cs": -1,
    "cs2": -1,
    "busy": -1,
    "sck": -1,
    "mosi": -1,
    "pwr": -1,
}
# Parity with fos_board.c's k_touch_pins, nothing provisions it: the GT911 on
# SDA19/SCL45, polled, no reset line.
EMBEDDED_GUITION_ESP32_4848S040_TOUCH = {"touchPins": "sda=19,scl=45,int=-1,rst=-1,en=-1"}
# Waveshare ESP32-S3-Touch-AMOLED-1.75 (and its -B, the same board in a case;
# ESP32-S3R8, 16 MB flash, 8 MB PSRAM): the round 1.75" 466x466 AMOLED, a
# CO5300 on QSPI that keeps its own picture. Its wiring (CS12, SCLK38, D0-D3
# GPIO4-7, reset 39) is the QSPI driver's own board table
# (embedded/esp32/components/frameos_display/lcd_qspi_amoled.c), so the EPD pin
# slots carry nothing. Everything else is on one I2C bus, SDA15/SCL14: the
# CST9217 touch controller (INT GPIO11, reset GPIO40), the ES8311 speaker codec
# and ES7210 microphone codec (I2S MCLK42, BCLK9, WS45, mic data GPIO10,
# speaker data GPIO8, amplifier GPIO46), the AXP2101 PMIC (its gauge reads the
# cell), the PCF85063 clock, the QMI8658 accelerometer and a TCA9554 expander
# whose P4 is the PWR key (the firmware's own, fos_board_expander_keys: no
# setting names it). BOOT is GPIO0. Parity with fos_board.c, nothing
# provisions the touch, codec and bus strings.
EMBEDDED_WAVESHARE_AMOLED_1_75_PINS = {
    "rst": -1,
    "dc": -1,
    "cs": -1,
    "cs2": -1,
    "busy": -1,
    "sck": -1,
    "mosi": -1,
    "pwr": -1,
}
EMBEDDED_WAVESHARE_AMOLED_1_75_GPIO_BUTTONS = [{"pin": 0, "label": "BOOT"}]
EMBEDDED_WAVESHARE_AMOLED_1_75_TOUCH = {"touchPins": "sda=15,scl=14,int=11,rst=40,en=-1"}
EMBEDDED_WAVESHARE_AMOLED_1_75_CODEC = {
    "codecPins": "mclk=42,bclk=9,ws=45,din=10,dout=8,pa=46",
    "i2cBuses": "sda=15,scl=14",
}
# Waveshare ESP32-S3-Touch-AMOLED-2.06 (ESP32-S3R8: 8 MB PSRAM, 32 MB flash): a
# watch board, its 2.06" 410x502 AMOLED behind a CO5300 on QSPI (CS GPIO12,
# SCLK GPIO11, D0..D3 GPIO4..7, reset GPIO8; the glass starts at the
# controller's column 22) with rounded corners, driven as AMOLED_CO5300_410x502
# (lcd_qspi_amoled.c's board table). One I2C bus, SDA15/SCL14: the FT3168
# touch controller (INT GPIO38, reset GPIO9), the ES8311 speaker codec and the
# ES7210 microphone codec with two microphones (I2S MCLK16, BCLK41, WS45, mic
# data GPIO42, speaker data GPIO40, amplifier GPIO46), the AXP2101 PMIC (its
# gauge reads the cell), the PCF85063 clock and the QMI8658 accelerometer. BOOT
# is GPIO0; PWR, the AXP2101's power key, reads HIGH on GPIO10 through an
# inverter, and a coin vibration motor runs while GPIO18 is high: both the
# firmware's own (fos_board_extras), no setting names them. Waveshare's BSP and
# V1.0 schematic. Parity with fos_board.c, nothing provisions the touch, codec
# and bus strings.
EMBEDDED_WAVESHARE_AMOLED_2_06_PINS = EMBEDDED_WAVESHARE_AMOLED_1_75_PINS
EMBEDDED_WAVESHARE_AMOLED_2_06_GPIO_BUTTONS = [{"pin": 0, "label": "BOOT"}]
EMBEDDED_WAVESHARE_AMOLED_2_06_TOUCH = {"touchPins": "sda=15,scl=14,int=38,rst=9,en=-1"}
EMBEDDED_WAVESHARE_AMOLED_2_06_CODEC = {
    "codecPins": "mclk=16,bclk=41,ws=45,din=42,dout=40,pa=46",
    "i2cBuses": "sda=15,scl=14",
}
# Waveshare ESP32-S3-RLCD-4.2 (ESP32-S3-WROOM-1-N16R8: 16 MB flash, 8 MB octal
# PSRAM): a 4.2" 400x300 reflective LCD, black and white with no backlight,
# behind a Sitronix ST7305 on SPI: SCK11, MOSI12, CS40, D/C5, reset 41, its TE
# line GPIO6 in the busy slot (not read). Driven as RLCD_ST7305_400x300
# (components/frameos_display/rlcd_st7305.c). BOOT is GPIO0 and KEY GPIO18,
# both active low. One I2C bus, SDA13/SCL14: the ES8311 speaker codec and the
# ES7210 microphone codec with two microphones (I2S MCLK16, BCLK9, WS45, mic
# data GPIO10, speaker data GPIO8, amplifier GPIO46), the PCF85063 clock
# (0x51) and an SHTC3 sensor (0x70, not read). The TF slot is 1-bit SDMMC
# (EMBEDDED_WAVESHARE_RLCD_4_2_SD_CARD_PINS) and the 18650's voltage reaches
# GPIO4 (ADC1_CH3) through a 1/3 divider. From Waveshare's demo repository
# (waveshareteam/ESP32-S3-RLCD-4.2: user_config.h, button_bsp.c, adc_bsp.cpp,
# codec_board's S3_RLCD_4_2, the ESPHome configs) and the board's xiaozhi
# config; hardware-unverified in FrameOS. fos_board.c and fos_console.c's
# preset row are the device's copies: nothing provisions the codec and bus
# strings.
EMBEDDED_WAVESHARE_RLCD_4_2_PINS = {
    "rst": 41,
    "dc": 5,
    "cs": 40,
    "cs2": -1,
    "busy": 6,
    "sck": 11,
    "mosi": 12,
    "pwr": -1,
}
EMBEDDED_WAVESHARE_RLCD_4_2_GPIO_BUTTONS = [{"pin": 0, "label": "BOOT"}, {"pin": 18, "label": "KEY"}]
EMBEDDED_WAVESHARE_RLCD_4_2_CODEC = {
    "codecPins": "mclk=16,bclk=9,ws=45,din=10,dout=8,pa=46",
    "i2cBuses": "sda=13,scl=14",
}
# Espressif ESP-Mosaico V1.2 (ESP32-S31NRV32, 16 MB flash, 32 MB PSRAM): the
# square 2.16" 480x480 AMOLED, a CO5300 on QSPI (CS50, SCLK42, D0-D3
# 36/51/35/9, reset 44), the AMOLED 1.75's driver with a board row of its own
# (embedded/esp32/components/frameos_display/lcd_qspi_amoled.c), so the EPD
# pin slots carry nothing. One mainboard bus, SDA56/SCL3: the CST9220 touch
# controller (0x5a, INT GPIO6, no reset line), the ES8311 codec (0x19), the
# BMI270 IMU (0x69) and the BQ27220 fuel gauge. The AI key is GPIO7 and BOOT
# GPIO61, both active low; its POWER key is the power chip's (SAM8108), not
# the firmware's. Its 3.3 V switch (GPIO60 low, opened over 50 ms) and the
# power chip's line (GPIO57, let go) are the firmware's own
# (fos_board_rails). The codec is the speaker (MCLK54, BCLK37, WS49, DAC data
# GPIO52, amplifier GPIO45) and, through its own ADC (data GPIO40), the one
# microphone; the IMU is the accelerometer. Espressif's BSP
# (esp-mosaico-bsp); parity with fos_board.c and fos_console.c's preset row.
EMBEDDED_ESPRESSIF_ESP_MOSAICO_PINS = {
    "rst": -1,
    "dc": -1,
    "cs": -1,
    "cs2": -1,
    "busy": -1,
    "sck": -1,
    "mosi": -1,
    "pwr": -1,
}
EMBEDDED_ESPRESSIF_ESP_MOSAICO_GPIO_BUTTONS = [{"pin": 7, "label": "AI"}, {"pin": 61, "label": "BOOT"}]
EMBEDDED_ESPRESSIF_ESP_MOSAICO_TOUCH = {
    "touchPins": "sda=56,scl=3,int=6,rst=-1,en=-1",
    "i2cBuses": "sda=56,scl=3",
}
EMBEDDED_ESPRESSIF_ESP_MOSAICO_CODEC = {"codecPins": "mclk=54,bclk=37,ws=49,din=40,dout=52,pa=45"}
# Elecrow CrowPanel 2.01" watch (ESP32-S3R8, 16 MB flash, 8 MB PSRAM): the
# 240x296 IPS glass, a GC9309 on one SPI lane that keeps its own picture. Its
# wiring (CS9, SCLK7, MOSI8, D/C10, reset 6, backlight 13) is the same
# driver's board table as the AMOLED 1.75's
# (embedded/esp32/components/frameos_display/lcd_qspi_amoled.c), so the EPD
# pin slots carry nothing; its supplies (GPIO47 high, GPIO40 low) are the
# firmware's own (fos_board_rails). One I2C bus, SDA4/SCL3: the AXS5106L touch
# controller (0x63, INT GPIO2, reset GPIO5), the PCF8563 clock and an SC7A20H
# accelerometer. BOOT is GPIO0 and the crown's press GPIO18; its turns (A
# GPIO20, B GPIO19) are NEXT and PREV presses the firmware makes itself
# (fos_board_encoder_pins: no setting names them). Parity with fos_board.c,
# nothing provisions the touch and bus strings.
EMBEDDED_ELECROW_CROWPANEL_WATCH_2IN01_PINS = {
    "rst": -1,
    "dc": -1,
    "cs": -1,
    "cs2": -1,
    "busy": -1,
    "sck": -1,
    "mosi": -1,
    "pwr": -1,
}
EMBEDDED_ELECROW_CROWPANEL_WATCH_2IN01_GPIO_BUTTONS = [
    {"pin": 0, "label": "BOOT"},
    {"pin": 18, "label": "OK"},
]
EMBEDDED_ELECROW_CROWPANEL_WATCH_2IN01_TOUCH = {
    "touchPins": "sda=4,scl=3,int=2,rst=5,en=-1",
    "i2cBuses": "sda=4,scl=3",
}
# Its LMD3526 PDM microphone on clock GPIO12, data GPIO11, on the board's
# peripheral rail (no switch of its own); fos_board.c's k_mics is the device
# copy. The speaker's I2S port is the microphone's, so the linear vibration
# motor (GPIO45, enabled high) plays the buzzer's notes; the LED on GPIO16 is
# lit high; the cell on GPIO1 behind 100k / 137k.
EMBEDDED_ELECROW_CROWPANEL_WATCH_2IN01_PERIPHERALS = {
    "micClkPin": 12,
    "micDataPin": 11,
    "micPwrPin": -1,
    "buzzerPin": 45,
    "buzzerToneHz": 2000,
    "ledPin": 16,
    "ledType": "gpio",
    "batteryPin": 1,
    "batteryDivider": 1.73,
}
# Elecrow CrowPanel Advance 7.0" (ESP32-S3-WROOM-1-N16R8, hardware V1.2): an
# 800x480 SC7277 IPS glass on the chip's RGB interface that takes no init. Its
# wiring is the LCD driver's own board table (lcd_st7701s_rgb.c), so the EPD
# pin slots carry nothing. The GT911 (INT GPIO1), the BM8563 clock (a
# PCF8563) and the STC8H1K28 coprocessor that holds the touch reset and the
# backlight (fos_board_i2c_writes) share SDA15/SCL16. BOOT (GPIO0) works like
# the Sunton's; the edges swipe.
EMBEDDED_ELECROW_CROWPANEL_ADVANCE_7_PINS = {
    "rst": -1,
    "dc": -1,
    "cs": -1,
    "cs2": -1,
    "busy": -1,
    "sck": -1,
    "mosi": -1,
    "pwr": -1,
}
EMBEDDED_ELECROW_CROWPANEL_ADVANCE_7_TOUCH = {
    "touchPins": "sda=15,scl=16,int=-1,rst=-1,en=-1",
    "i2cBuses": "sda=15,scl=16",
}
EMBEDDED_ELECROW_CROWPANEL_ADVANCE_2IN8_PERIPHERALS = {
    "touchPins": "sda=15,scl=16,int=47,rst=48,en=-1",
    "micClkPin": 9,
    "micDataPin": 10,
    "micPwrPin": 45,
    "buzzerPin": 8,
    "buzzerToneHz": 4000,
}
# Elecrow CrowPanel 1.46" rotary (ESP32-S3R8, 16 MB flash, 8 MB PSRAM): the
# round 360x360 IPS glass, an ST77961 on one SPI lane that keeps its own
# picture, the watch's driver (CS9, SCLK10, MOSI11, D/C3, reset 14, backlight
# 46); its supply (GPIO1 high) is the firmware's own (fos_board_rails). The
# CST816T touch controller (0x15) on its own bus, SDA6/SCL7, INT GPIO5, reset
# GPIO13. BOOT is GPIO0 and the knob's press GPIO41; its turns (A GPIO45, B
# GPIO42) are NEXT and PREV presses the firmware makes itself. No microphone
# and no buzzer; the power LED on GPIO40 is lit low; the cell's divider is on
# GPIO18, an ADC2 pin (Wi-Fi's), so the battery is not read; the eight-LED
# ring (GPIO48, its supply GPIO17) is not driven.
EMBEDDED_ELECROW_CROWPANEL_ROTARY_1IN46_GPIO_BUTTONS = [
    {"pin": 0, "label": "BOOT"},
    {"pin": 41, "label": "OK"},
]
EMBEDDED_XTEINK_X4_BATTERY = {
    "batteryPin": 0,
    "batteryDivider": 2.0,
}
# XTEINK X4 (ESP32-C3): SSD1677-driven 4.26" 800x480 (GDEQ0426T82). Pins from
# the open X4 firmware community (usetrmnl/trmnl-firmware BOARD_XTEINK_X4).
# The TF socket shares the display SPI bus (SCK8/MOSI10, CS12/MISO7) and the
# C3 has one general-purpose SPI host, so SD assets stay off for now.
EMBEDDED_XTEINK_X4_PINS = {
    "rst": 5,
    "dc": 4,
    "cs": 21,
    "cs2": -1,
    "busy": 6,
    "sck": 8,
    "mosi": 10,
    "pwr": -1,
}
# PicPak (ESP32-C3, no PSRAM): the 4.2" 400x300 black/white/yellow/red mini
# album. Its pins, its divider and its LED are open-picpak's reading of the
# stock firmware and the board (https://github.com/gottz/open-picpak,
# documentation/device.md): the glass (panel ID 0x060401, EPD_4in2yr) on
# SCK6/MOSI3, CS9, DC8, RST10, BUSY20 (low while busy); its one key on GPIO2,
# which is also the battery's ADC1_CH2 behind a divider the stock firmware
# multiplies by 1.45 (fos_battery.c lends the key's pin for each read); the
# status LED on GPIO21, lit high. The LSM6DS3TR-C accelerometer shares the
# panel's SPI bus, which no FrameOS driver reads. The flash is 32 MB, of which
# the stock firmware and this preset use 16 MB: a C3 reads past 16 MB only on
# the flash chips ESP-IDF knows (layoutMatchedPlatform in
# frontend/src/scenes/workspace/embeddedFlashImage.ts). Not run on a PicPak
# by FrameOS yet.
EMBEDDED_PICPAK_PINS = {
    "rst": 10,
    "dc": 8,
    "cs": 9,
    "cs2": -1,
    "busy": 20,
    "sck": 6,
    "mosi": 3,
    "pwr": -1,
}
EMBEDDED_PICPAK_BATTERY = {
    "batteryPin": 2,
    "batteryDivider": 1.45,
}
EMBEDDED_PICPAK_LED = {
    "ledPin": 21,
    "ledType": "gpio",
}
# XTEINK X4 Pro (ESP32-S3, 16 MB flash, 8 MB PSRAM): the X4's 800x480 glass
# on other pins, so it runs the on-device renderer. The panel's controller
# varies by batch (SSD1677, UC8179 or UC8279): EPD_4in26_X4PRO asks the
# glass at boot and runs EPD_4in26, EPD_4in26_UC8179 or EPD_4in26_UC8279
# (components/frameos_display/xteink_x4pro.h). Pins, keys and the I2C bus from
# FreeInk's hardware-confirmed bring-up (Free-Ink/freeink-sdk
# docs/xteink-x4pro-support.md). The bus, SDA39/SCL38, holds the BM8563 clock
# (0x51, a PCF8563), the CW2017 fuel gauge (0x63, fos_gauge.c) and the GT911
# touch panel (0x5d, its supply the board's rails). The TF slot is 1-bit
# SDMMC (EMBEDDED_XTEINK_X4_PRO_SD_CARD_PINS) and the frontlight two PWMs
# (fos_frontlight.c), both the firmware's own.
EMBEDDED_XTEINK_X4_PRO_PINS = {
    "rst": 14,
    "dc": 18,
    "cs": 13,
    "cs2": -1,
    "busy": 6,
    "sck": 12,
    "mosi": 11,
    "pwr": -1,
}
EMBEDDED_XTEINK_X4_PRO_I2C = {"i2cBuses": "sda=39,scl=38"}
# Its GT911 on that bus, INT GPIO10, reset GPIO4; the supply is the board's
# rails (GPIO1 high, GPIO2 low: fos_board_rails). Parity with fos_board.c's
# k_touch_pins, nothing provisions it.
EMBEDDED_XTEINK_X4_PRO_TOUCH = {"touchPins": "sda=39,scl=38,int=10,rst=4,en=-1"}
# Seeed XIAO ePaper Driver Board (the TRMNL DIY kits): XIAO ESP32-S3 Plus
# carrier with EPD on SCK7/MOSI9, CS44, DC10, RST38, BUSY4.
EMBEDDED_XIAO_EPAPER_DRIVER_BOARD_PINS = {
    "rst": 38,
    "dc": 10,
    "cs": 44,
    "cs2": -1,
    "busy": 4,
    "sck": 7,
    "mosi": 9,
    "pwr": -1,
}
# Seeed reTerminal Sticky (ESP32-S3R8, 32MB flash, 8MB PSRAM): 3.97" 800x480
# four-grey e-paper on SCK13/MOSI14, CS15, DC16, RST17, BUSY18, powered
# through EP_PWR_EN GPIO47 (Seeed's hardware specification for porting). Keys:
# the AI/Power key GPIO4, UP GPIO5, DOWN GPIO6. A 4 kHz electromagnetic
# buzzer (FUET-5018) on GPIO48 through a MOSFET (Seeed's demo drives it at
# 4000 Hz). The rest of the board — the PDM microphone on 19/20/38, the GT911
# touch panel, the sensor bus with the BQ27220 fuel gauge, the TF socket on the
# panel bus — is in the tables below. No battery divider: the gauge reads the
# 750 mAh cell (fos_gauge.c), so no batteryPin. The glass's controller is an
# SSD1677 or, on the boards from November 2026, an SSD2677: EPD_3in97 asks it
# at boot and runs EPD_3in97_SSD2677 where it answers as one
# (components/frameos_display/epd_3in97_ssd2677.h).
EMBEDDED_SEEED_STICKY_PINS = {
    "rst": 17,
    "dc": 16,
    "cs": 15,
    "cs2": -1,
    "busy": 18,
    "sck": 13,
    "mosi": 14,
    "pwr": 47,
}
EMBEDDED_SEEED_STICKY_GPIO_BUTTONS = [
    {"pin": 4, "label": "AI"},
    {"pin": 5, "label": "UP"},
    {"pin": 6, "label": "DOWN"},
]
# The Sticky's MSM261 PDM microphone: PDM_CLK GPIO19, PDM_DATA GPIO20 (the
# S3's native USB pads; its USB is a CH343 on UART0, and fos_mic.c detaches
# the USB PHY), powered through PDM_EN GPIO38.
EMBEDDED_SEEED_STICKY_MIC = {
    "micClkPin": 19,
    "micDataPin": 20,
    "micPwrPin": 38,
}
# The Sticky's MISC/BFG I2C bus (SDA GPIO1 / SCL GPIO0): the PCF8563 clock,
# the SHT40 sensor, the LSM6DS3TR-C IMU and the BQ27220 fuel gauge. Parity
# with fos_board.c's k_i2c_buses, nothing provisions it.
EMBEDDED_SEEED_STICKY_I2C = {"i2cBuses": "sda=1,scl=0"}
# The Sticky's Goodix GT911 touch panel on its own bus (TP_I2C_SDA GPIO3 /
# TP_I2C_SCL GPIO2), TP_INT GPIO21, TP_RSTn GPIO41, TP_PWR_EN GPIO42: a
# finger is a pointer to the scene (docs/events.md "Input"; fos_touch.c).
# Parity with fos_board.c's k_touch_pins, nothing provisions it.
EMBEDDED_SEEED_STICKY_TOUCH = {"touchPins": "sda=3,scl=2,int=21,rst=41,en=42"}
# The Sticky's TF socket on the panel's SCK13/MOSI14: MISO GPIO12, CS GPIO8,
# a TPS22916 switch on GPIO10, the detect contact on GPIO11 (SPI mode only).
EMBEDDED_SEEED_STICKY_SD_CARD_PINS = {
    "cs": 8,
    "sck": 13,
    "miso": 12,
    "mosi": 14,
    "pwr": 10,
    "det": 11,
}
EMBEDDED_SD_CARD_ASSETS_PRESET_PINS["seeed_reterminal_sticky"] = EMBEDDED_SEEED_STICKY_SD_CARD_PINS
# The Waveshare boards' I2S audio codec (fos_codec.c): an ES8311 DAC (the
# speaker, behind a power amplifier) and an ES7210 ADC (the microphones) on
# one I2S bus, the chips on the board's I2C bus. The PhotoPainter: MCLK14,
# BCLK15, WS16, ADC data GPIO18, DAC data GPIO17, amplifier GPIO7, I2C 47/48
# (Waveshare's xiaozhi board config; the AXP2101 PMIC shares that bus). The
# 13.3E6: MCLK14, BCLK21, WS47, ADC data GPIO48, DAC data GPIO45, amplifier
# GPIO13, I2C 41/42 (Waveshare's 02_Audio_out example). Parity with
# fos_board.c's k_codec_pins / k_i2c_buses, nothing provisions them. With a
# codec microphone the one user key held talks (docs/voice-chat.md).
EMBEDDED_WAVESHARE_PHOTOPAINTER_CODEC = {
    "codecPins": "mclk=14,bclk=15,ws=16,din=18,dout=17,pa=7",
    "i2cBuses": "sda=47,scl=48",
}
EMBEDDED_WAVESHARE_13IN3E6_CODEC = {
    "codecPins": "mclk=14,bclk=21,ws=47,din=48,dout=45,pa=13",
    "i2cBuses": "sda=41,scl=42",
}

# Seeed reTerminal E1001/E1002 (ESP32-S3, 32MB flash, 8MB PSRAM): same EPD
# wiring on both — SCK7/MOSI9, CS10, DC11, RST12, BUSY13 (Zephyr board DTS
# and the open usetrmnl/trmnl-firmware agree). Buttons: GPIO3 refresh (green),
# GPIO4 left, GPIO5 right. The microSD slot's pins are not in either source,
# so SD assets stay off until confirmed from the schematic.
EMBEDDED_SEEED_RETERMINAL_E10XX_PINS = {
    "rst": 12,
    "dc": 11,
    "cs": 10,
    "cs2": -1,
    "busy": 13,
    "sck": 7,
    "mosi": 9,
    "pwr": -1,
}
EMBEDDED_SEEED_RETERMINAL_E10XX_GPIO_BUTTONS = [
    {"pin": 3, "label": "REFRESH"},
    {"pin": 4, "label": "LEFT"},
    {"pin": 5, "label": "RIGHT"},
]
# The E1004's front panel has GPIO3 and GPIO5 the other way round from the
# E1001/E1002: GPIO3 is the right arrow, GPIO5 refresh (Seeed's Arduino
# cookbook, #527). The 2026-10-12 revert to the E10XX order was wrong for
# this board: with it, the wake line of an E1004 on the bench (frame 70)
# reported `pin 3 / REFRESH` for a press of the right arrow.
EMBEDDED_SEEED_RETERMINAL_E1004_GPIO_BUTTONS = [
    {"pin": 3, "label": "RIGHT"},
    {"pin": 4, "label": "LEFT"},
    {"pin": 5, "label": "REFRESH"},
]
# Battery through a 2:1 divider on GPIO1 (ADC1_CH0), switched on by GPIO21
# (Seeed's ESPHome cookbook: adc GPIO1, multiply 2.0, output GPIO21 "battery
# enable"; trmnl-firmware PIN_BATTERY 1 / PIN_VBAT_SWITCH 21 for the
# E1001/E1002). Verified on the E1004; the E1001/E1002 wire it the same way per
# Seeed's schematic, hardware-unverified on those two.
EMBEDDED_SEEED_RETERMINAL_E10XX_BATTERY = {
    "batteryPin": 1,
    "batteryDivider": 2.0,
    "batteryEnablePin": 21,
}
# A passive buzzer on GPIO45 on every E-series model (Seeed's Arduino and
# ESPHome cookbooks drive it with PWM at 1-2 kHz). The firmware sounds it
# while a registered button press is held; fos_board.c's k_buzzers table is
# the device copy (pin and pitch).
EMBEDDED_SEEED_RETERMINAL_E10XX_BUZZER = {
    "buzzerPin": 45,
    "buzzerToneHz": 2000,
}
# The PDM microphone of the E1001/E1002/E1003 (docs/voice-chat.md): clock
# GPIO42, data GPIO41, powered through a TPS22916 load switch on GPIO38. The
# E1004 has none. fos_board.c's k_mics table is the device copy.
EMBEDDED_SEEED_RETERMINAL_MIC = {
    "micClkPin": 42,
    "micDataPin": 41,
    "micPwrPin": 38,
}
# The E-series' green status LED: ESP_IO6/LED on the E1001/E1002, lit low;
# ESP_IO48/LED on the E1004 behind a transistor, lit high (the bench board
# idled lit when typed as inverted). It follows the buzzer's notes
# (fos_led.c), so a frame with the buzzer silenced still shows its presses
# and the voice chat's cues. fos_board.c's k_leds is the device copy.
# The I2C peripheral buses the firmware probes at boot (fos_i2c.c): the
# PCF8563 clock and SHT40 sensor on 19/20 on every E-series model, the
# SY6974B charger on 39/40 on the E1001/E1002 and on 19/20 on the E1004
# (Seeed's E1002 V1.2 and E1004 V1.0 schematics). Applied by the console's
# `set hardware` from fos_board.c's k_i2c_buses; the backend's copy is for
# the parity test and the documentation, nothing provisions it.
EMBEDDED_SEEED_RETERMINAL_E10XX_I2C = {"i2cBuses": "sda=19,scl=20;sda=39,scl=40"}
EMBEDDED_SEEED_RETERMINAL_E1004_I2C = {"i2cBuses": "sda=19,scl=20"}
# The contract's `led_type` enum (docs/cloud-frames-contract.json).
EMBEDDED_LED_TYPES = ("gpio", "gpio_inverted", "ws2812")
# The contract's `cpu_mode` enum: the chip's clock, set at boot (main.c).
# Unset = auto, 160 MHz on e-paper and 240 on an LCD or a touch panel. A
# Linux frame reads the same setting as its CPU governor (app/utils/cpu_mode.py).
EMBEDDED_CPU_MODES = CPU_MODES
# The sounds a tap and a press make (`click_sounds`, docs/cloud-frames-contract.json):
# silent, or the buzzer's own. More modes may join.
EMBEDDED_CLICK_SOUNDS = ("silent", "normal")
# The 7.5" B's black-and-white partial refresh (`partial_refresh`,
# docs/cloud-frames-contract.json; docs/realtime-rendering.md). Unset = auto.
EMBEDDED_PARTIAL_REFRESH = ("auto", "type1", "type2", "type3", "off")
# The presets whose board makes those sounds: a buzzer, or the codec's speaker.
# Most frames have none, and the settings leave the choice out for them.
EMBEDDED_SOUND_PRESETS = frozenset({
    "seeed_reterminal_sticky",
    "seeed_reterminal_e1001",
    "seeed_reterminal_e1002",
    "seeed_reterminal_e1003",
    "seeed_reterminal_e1004",
    "waveshare_esp32_s3_photopainter",
    "waveshare_esp32_s3_epaper_13_3e6",
    "waveshare_esp32_s3_rlcd_4_2",
    # Its codec's speaker, and its vibration motor follows the notes.
    "waveshare_esp32_s3_touch_amoled_2_06",
    # Its vibration motor plays the notes: a click is a tick on the wrist.
    "elecrow_crowpanel_watch_2in01",
    "elecrow_crowpanel_advance_2in8",
    "espressif_esp_mosaico",
})
# The presets whose board has an accelerometer (fos_imu.c; docs/accelerometer.md):
# the settings offer auto-rotate for them, and the device reports `hardware.imu`.
# Mirrored by ACCELEROMETER_HARDWARE_PRESETS in frontend/src/utils/autoRotate.ts.
EMBEDDED_ACCELEROMETER_PRESETS = frozenset({
    "seeed_reterminal_sticky",
    "waveshare_esp32_s3_touch_amoled_1_75",
    "waveshare_esp32_s3_touch_amoled_2_06",
    "espressif_esp_mosaico",
})
# The presets whose e-paper has a light of its own (`light` in fos_board_extras,
# fos_frontlight.c): `toggleLight` turns it off and on (docs/buttons.md "The
# light"). Mirrored by FRONTLIGHT_HARDWARE_PRESETS in frontend/src/utils/frontlight.ts.
EMBEDDED_FRONTLIGHT_PRESETS = frozenset({"xteink_x4_pro"})
EMBEDDED_SEEED_RETERMINAL_E10XX_LED = {
    "ledPin": 6,
    "ledType": "gpio_inverted",
}
EMBEDDED_SEEED_RETERMINAL_E1004_LED = {
    "ledPin": 48,
    "ledType": "gpio",
}
# Seeed reTerminal E1003 (ESP32-S3, 32MB flash, 8MB PSRAM): 10.3" 1872x1404
# sixteen greys, an ED103TC2 behind an ITE IT8951 on the E-series SPI bus —
# SCK7/MOSI9, CS10, reset GPIO12, HRDY (busy) GPIO13 — with the controller
# answering on MISO GPIO8 (the card's line), panel power on GPIO11 and the
# controller's own power on GPIO21 (Zephyr's board file, Seeed's GxEPD2 and
# Gray16 examples, usetrmnl/trmnl-firmware's BOARD_SEEED_RETERMINAL_E1003).
# The IT8951 has no D/C line: for its panel (EPD_10in3) the `dc` slot carries
# MISO, `pwr` the panel's switch and `cs2` the controller's
# (components/frameos_display/it8951.c). The firmware selects the board's
# VCOM (-1.40 V), its right-to-left columns and the temperature its
# controller must be told from this preset name.
EMBEDDED_SEEED_RETERMINAL_E1003_PINS = {
    "rst": 12,
    "dc": 8,
    "cs": 10,
    "cs2": 21,
    "busy": 13,
    "sck": 7,
    "mosi": 9,
    "pwr": 11,
}
# The E1003's divider is the E-series' 2:1 on GPIO1, switched by GPIO40
# (Zephyr's vbatt node, Seeed's SenseCraft HMI POWER_EN, trmnl-firmware's
# batt_en): GPIO21 is the IT8951's power on this board.
EMBEDDED_SEEED_RETERMINAL_E1003_BATTERY = {
    "batteryPin": 1,
    "batteryDivider": 2.0,
    "batteryEnablePin": 40,
}
# The green LED on GPIO16, lit low (Seeed's SenseCraft HMI config, Zephyr).
EMBEDDED_SEEED_RETERMINAL_E1003_LED = {
    "ledPin": 16,
    "ledType": "gpio_inverted",
}
# The clock, the sensor and the charger on 19/20 as on the E1004, and the
# GT911 touch panel on that same bus: INT GPIO2, reset GPIO48, no load
# switch (Seeed's E1003_TouchDraw example, Zephyr's board file). The firmware
# lends fos_i2c.c's bus to the touch driver; fos_board.c's k_i2c_buses and
# k_touch_pins are the device copies, nothing provisions these two.
EMBEDDED_SEEED_RETERMINAL_E1003_I2C = {"i2cBuses": "sda=19,scl=20"}
EMBEDDED_SEEED_RETERMINAL_E1003_TOUCH = {"touchPins": "sda=19,scl=20,int=2,rst=48"}


def _seeed_reterminal_sd_card_assets(preset: str) -> dict[str, Any]:
    """The E-series TF socket as a preset's sdCardAssets block, named after
    the board so the SPA's socket select shows the board, not "custom"."""
    return {
        "sdCardAssets": {
            "enabled": True,
            "preset": preset,
            "mountPath": "/srv/assets",
            "pins": EMBEDDED_SD_CARD_ASSETS_PRESET_PINS[preset],
            "maxFrequencyKHz": EMBEDDED_SD_CARD_ASSETS_DEFAULT_MAX_FREQUENCY_KHZ,
        },
    }

# Seeed reTerminal E1004 (ESP32-S3, 32MB flash, 8MB PSRAM): 13.3" 1200x1600
# Spectra 6 (T133A01) on the E-series SPI bus — SCK7/MOSI9, CS10, DC11,
# BUSY13 as the E1001/E1002 — but with the panel's second chip-select on
# GPIO2, reset on GPIO38 and a panel power enable on GPIO12 (the pins
# ESPHome's integrated-board definition for this model bakes in). Buttons are
# the E-series trio (GPIO3/4/5); the microSD slot's pins are still unpublished. The panel is driven as EPD_13in3e with the T133A01 tuning
# the firmware selects from this preset (components/frameos_display).
EMBEDDED_SEEED_RETERMINAL_E1004_PINS = {
    "rst": 38,
    "dc": 11,
    "cs": 10,
    "cs2": 2,
    "busy": 13,
    "sck": 7,
    "mosi": 9,
    "pwr": 12,
}
# Elecrow CrowPanel 5.79" (ESP32-S3-WROOM-1-N8R8): dual-SSD1683 792x272 panel
# on SCK12/MOSI11, CS45, DC46, RST47, BUSY48 (vendor demo code spi.h), its
# supply switched on by GPIO7 high (main.ino's "screen power": without it the
# panel never leaves BUSY). Buttons: HOME=2, EXIT=1, rotary NEXT=4, OK=5,
# PREV=6. Its power LED on GPIO41 is lit high.
EMBEDDED_ELECROW_CROWPANEL_5IN79_PINS = {
    "rst": 47,
    "dc": 46,
    "cs": 45,
    "cs2": -1,
    "busy": 48,
    "sck": 12,
    "mosi": 11,
    "pwr": 7,
}
EMBEDDED_ELECROW_CROWPANEL_5IN79_GPIO_BUTTONS = [
    {"pin": 2, "label": "HOME"},
    {"pin": 1, "label": "EXIT"},
    {"pin": 4, "label": "NEXT"},
    {"pin": 5, "label": "OK"},
    {"pin": 6, "label": "PREV"},
]
# Pimoroni Inky Frame (all sizes share the carrier wiring): EPD on SPI0
# SCK18/MOSI19, CS17, DC28, RST27; BUSY and the five front buttons read
# through a shift register on CLOCK8/LATCH9/DATA10 (busy = bit 7). The sr_*
# keys extend the ESP32 pin vocabulary; only embedded/pico consumes them.
EMBEDDED_INKY_FRAME_PINS = {
    "rst": 27,
    "dc": 28,
    "cs": 17,
    "cs2": -1,
    "busy": -1,
    "sck": 18,
    "mosi": 19,
    "pwr": -1,
    "sr_clock": 8,
    "sr_latch": 9,
    "sr_data": 10,
    "busy_bit": 7,
    # HOLD_VSYS_EN: keeps the regulator alive on battery; the pico firmware
    # asserts it first thing at boot.
    "hold_vsys": 2,
}
# Buttons A-E live behind the shift register (bits 0-4), not GPIOs; the list
# stays empty so nothing tries to configure GPIO interrupts for them.
EMBEDDED_INKY_FRAME_GPIO_BUTTONS: list[dict[str, Any]] = []
# Seeed XIAO ePaper Display Boards: a XIAO ESP32-S3 Plus (16MB flash, 8MB
# octal PSRAM) soldered to a panel carrier. From Seeed's schematics and
# Seeed_GFX2: the panel on SCK7/MOSI9, CS44, RST38, BUSY4, its power switch
# on GPIO43, three keys, and VBAT through a 2:1 divider on GPIO1 behind a
# switch. Hardware-unverified in FrameOS. GPIO43/44 are the XIAO's UART0: the
# panel takes them over and the console is the USB-Serial/JTAG one.
EMBEDDED_SEEED_XIAO_EE_PINS = {
    "rst": 38,
    "dc": 10,
    "cs": 44,
    "cs2": -1,
    "busy": 4,
    "sck": 7,
    "mosi": 9,
    "pwr": 43,
}
# EE02: the dual-controller T133A01 needs the second chip select.
EMBEDDED_SEEED_XIAO_EE02_PINS = {**EMBEDDED_SEEED_XIAO_EE_PINS, "cs2": 41}
# EE03: an IT8951 has no D/C and answers on MISO GPIO8, which the dc slot
# carries (as on the E1003).
EMBEDDED_SEEED_XIAO_EE03_PINS = {**EMBEDDED_SEEED_XIAO_EE_PINS, "dc": 8}
EMBEDDED_SEEED_XIAO_EE_GPIO_BUTTONS = [
    {"pin": 2, "label": "KEY1"},
    {"pin": 3, "label": "KEY2"},
    {"pin": 5, "label": "KEY3"},
]
EMBEDDED_SEEED_XIAO_EE_BATTERY = {
    "batteryPin": 1,
    "batteryDivider": 2.0,
    "batteryEnablePin": 6,
}
# The EE05 keeps GPIO5/6 for its extension header: KEY3 is GPIO8 and the
# divider's switch GPIO39 (Seeed's EE05 schematic and wiki).
EMBEDDED_SEEED_XIAO_EE05_GPIO_BUTTONS = [
    {"pin": 2, "label": "KEY1"},
    {"pin": 3, "label": "KEY2"},
    {"pin": 8, "label": "KEY3"},
]
EMBEDDED_SEEED_XIAO_EE05_BATTERY = {**EMBEDDED_SEEED_XIAO_EE_BATTERY, "batteryEnablePin": 39}
# The EE03's SHT40 sits on SDA42/SCL41; its IT8951 needs the temperature.
EMBEDDED_SEEED_XIAO_EE03_I2C = {"i2cBuses": "sda=42,scl=41"}
# Seeed XIAO 7.5" ePaper Panel: a XIAO ESP32-C3 (4MB, no PSRAM: thin client)
# with a UC8179 800x480 panel. Seeed's ESPHome page; no battery sense wired.
EMBEDDED_SEEED_XIAO_EPAPER_7IN5_PINS = {
    "rst": 2,
    "dc": 5,
    "cs": 3,
    "cs2": -1,
    "busy": 4,
    "sck": 8,
    "mosi": 10,
    "pwr": -1,
}
# The 7.5" V2 glass (UC8179) in four grays, what its boards start with, or in
# black and white: only glass made after October 2023 has the gray waveform.
# A frame that names either keeps it.
EMBEDDED_7IN5_V2_PANEL_CHOICES = ("waveshare.EPD_7in5_V2_gray", "waveshare.EPD_7in5_V2")

EMBEDDED_HARDWARE_PRESETS: dict[str, dict[str, Any]] = {
    "waveshare_esp32_s3_photopainter": {
        "device": "waveshare.EPD_7in3e",
        "flashSize": "16MB",
        "psramMB": 8,
        "pins": EMBEDDED_WAVESHARE_PHOTOPAINTER_PINS,
        "gpioButtons": EMBEDDED_WAVESHARE_PHOTOPAINTER_GPIO_BUTTONS,
        **EMBEDDED_WAVESHARE_PHOTOPAINTER_CODEC,
        "sdCardAssets": {
            "enabled": True,
            "preset": "waveshare_esp32_s3_photopainter",
            "pins": EMBEDDED_SD_CARD_ASSETS_PRESET_PINS["waveshare_esp32_s3_photopainter"],
            "maxFrequencyKHz": EMBEDDED_SD_CARD_ASSETS_DEFAULT_MAX_FREQUENCY_KHZ,
            "mountPath": "/srv/assets",
        },
    },
    "waveshare_esp32_s3_epaper_13_3e6": {
        "device": "waveshare.EPD_13in3e",
        "flashSize": "32MB",
        "psramMB": 16,
        "pins": EMBEDDED_WAVESHARE_13IN3E6_PINS,
        # VBAT taps ADC1_CH7 = GPIO8 through a 1/3 divider; Waveshare's own
        # ADC examples (01_ADC_Test, Arduino + IDF) read CHANNEL_7 and
        # multiply the calibrated pin voltage by 3.
        "batteryPin": 8,
        "batteryDivider": 3.0,
        # BOOT and Reset only: BOOT (GPIO0) is a key once booted, and held it
        # talks into the codec microphone.
        "gpioButtons": [{"pin": 0, "label": "BOOT"}],
        **EMBEDDED_WAVESHARE_13IN3E6_CODEC,
        "sdCardAssets": {
            "enabled": True,
            "preset": "waveshare_esp32_s3_epaper_13_3e6",
            "pins": EMBEDDED_SD_CARD_ASSETS_PRESET_PINS["waveshare_esp32_s3_epaper_13_3e6"],
            "maxFrequencyKHz": EMBEDDED_SD_CARD_ASSETS_DEFAULT_MAX_FREQUENCY_KHZ,
            "mountPath": "/srv/assets",
        },
    },
    "gooddisplay_esp32_133c02": {
        # The E1004's resolution on an 8MB module: the same 16-bit canvas. No
        # battery sense: the cell's connector has no divider to an ADC.
        "device": "waveshare.EPD_13in3e",
        "flashSize": "16MB",
        "psramMB": 8,
        "pins": EMBEDDED_GOODDISPLAY_133C02_PINS,
        "gpioButtons": EMBEDDED_GOODDISPLAY_133C02_GPIO_BUTTONS,
        "sdCardAssets": {
            "enabled": True,
            "preset": "gooddisplay_esp32_133c02",
            "pins": EMBEDDED_SD_CARD_ASSETS_PRESET_PINS["gooddisplay_esp32_133c02"],
            "maxFrequencyKHz": EMBEDDED_SD_CARD_ASSETS_DEFAULT_MAX_FREQUENCY_KHZ,
            "mountPath": "/srv/assets",
        },
    },
    "trmnl_og": {
        "device": "waveshare.EPD_7in5_V2",
        "platform": "esp32-c3",
        "flashSize": "4MB",
        "psramMB": 0,
        "pins": EMBEDDED_TRMNL_OG_PINS,
        "gpioButtons": [{"pin": 2, "label": "BUTTON"}],
        **EMBEDDED_TRMNL_OG_BATTERY,
    },
    "trmnl_bwry": {
        "device": "waveshare.EPD_7in5yr",
        "platform": "esp32-c3",
        "flashSize": "4MB",
        "psramMB": 0,
        "pins": EMBEDDED_TRMNL_OG_PINS,
        "gpioButtons": [{"pin": 2, "label": "BUTTON"}],
        **EMBEDDED_TRMNL_OG_BATTERY,
    },
    "trmnl_og_diy_kit": {
        "device": "waveshare.EPD_7in5_V2_gray",
        "panelChoices": EMBEDDED_7IN5_V2_PANEL_CHOICES,
        "flashSize": "8MB",
        "psramMB": 8,
        "pins": EMBEDDED_XIAO_EPAPER_DRIVER_BOARD_PINS,
        "gpioButtons": [{"pin": 0, "label": "BOOT"}, {"pin": 5, "label": "KEY3"}],
        **EMBEDDED_XIAO_EPAPER_DRIVER_BOARD_BATTERY,
    },
    "trmnl_4in26_diy_kit": {
        "device": "waveshare.EPD_4in26",
        "flashSize": "8MB",
        "psramMB": 8,
        "pins": EMBEDDED_XIAO_EPAPER_DRIVER_BOARD_PINS,
        "gpioButtons": [{"pin": 0, "label": "BOOT"}, {"pin": 2, "label": "KEY1"}],
        **EMBEDDED_XIAO_EPAPER_DRIVER_BOARD_BATTERY,
    },
    "xteink_x4": {
        "device": "waveshare.EPD_4in26",
        "platform": "esp32-c3",
        "flashSize": "16MB",
        "psramMB": 0,
        "pins": EMBEDDED_XTEINK_X4_PINS,
        "gpioButtons": [{"pin": 3, "label": "POWER"}],
        **EMBEDDED_XTEINK_X4_BATTERY,
    },
    "xteink_x4_pro": {
        "device": "waveshare.EPD_4in26_X4PRO",
        # The panel that asks the controller which it is; a frame that names
        # one (EPD_4in26 for the SSD1677 batches, EPD_4in26_UC8179,
        # EPD_4in26_UC8279) keeps it.
        "panelSelectable": True,
        "flashSize": "16MB",
        "psramMB": 8,
        # The panel is landscape and the reader is held portrait, as the
        # reTerminal Sticky is: a new frame starts at this rotation.
        "rotate": 270,
        "pins": EMBEDDED_XTEINK_X4_PRO_PINS,
        "gpioButtons": [
            {"pin": 3, "label": "POWER"},
            {"pin": 0, "label": "LEFT"},
            {"pin": 7, "label": "RIGHT"},
        ],
        **EMBEDDED_XTEINK_X4_PRO_I2C,
        **EMBEDDED_XTEINK_X4_PRO_TOUCH,
        "sdCardAssets": {
            "enabled": True,
            "preset": "xteink_x4_pro",
            "mountPath": "/srv/assets",
            "pins": EMBEDDED_XTEINK_X4_PRO_SD_CARD_PINS,
            "maxFrequencyKHz": EMBEDDED_SD_CARD_ASSETS_DEFAULT_MAX_FREQUENCY_KHZ,
        },
    },
    "picpak": {
        "device": "waveshare.EPD_4in2yr",
        "platform": "esp32-c3",
        "flashSize": "16MB",
        "psramMB": 0,
        "pins": EMBEDDED_PICPAK_PINS,
        "gpioButtons": [{"pin": 2, "label": "BUTTON"}],
        **EMBEDDED_PICPAK_BATTERY,
        **EMBEDDED_PICPAK_LED,
        # A 550 mAh cell: deep sleep between renders while on battery, waking
        # every 15 min for commands, as the reTerminal Sticky does.
        "deepSleepOnBattery": True,
        "wakeCheckSeconds": 900,
    },
    "esp32_c3_042_oled": {
        "device": "oled.ssd1306_72x40",
        "platform": "esp32-c3",
        "flashSize": "4MB",
        "psramMB": 0,
        "pins": EMBEDDED_ESP32_C3_042_OLED_PINS,
        "gpioButtons": [{"pin": 9, "label": "BOOT"}],
    },
    "seeed_sensecap_indicator_d1": {
        "device": "lcd.st7701s_480x480",
        "flashSize": "8MB",
        "psramMB": 8,
        "pins": EMBEDDED_SEEED_SENSECAP_INDICATOR_PINS,
        "gpioButtons": EMBEDDED_SEEED_SENSECAP_INDICATOR_GPIO_BUTTONS,
        **EMBEDDED_SEEED_SENSECAP_INDICATOR_TOUCH,
    },
    # Sunton (GUITION) ESP32-8048S070: the 7" 800x480 RGB LCD, its wiring in
    # the LCD driver's board table; see EMBEDDED_SUNTON_ESP32_8048S070_PINS.
    "sunton_esp32_8048s070": {
        "device": "lcd.ek9716_800x480",
        "flashSize": "16MB",
        "psramMB": 8,
        "pins": EMBEDDED_SUNTON_ESP32_8048S070_PINS,
        "gpioButtons": EMBEDDED_SUNTON_ESP32_8048S070_GPIO_BUTTONS,
        **EMBEDDED_SUNTON_ESP32_8048S070_TOUCH,
        "sdCardAssets": {
            "enabled": True,
            "preset": "sunton_esp32_8048s070",
            "mountPath": "/srv/assets",
            "pins": EMBEDDED_SUNTON_ESP32_8048S070_SD_CARD_PINS,
            "maxFrequencyKHz": EMBEDDED_SD_CARD_ASSETS_DEFAULT_MAX_FREQUENCY_KHZ,
        },
    },
    "guition_esp32_4848s040": {
        "device": "lcd.st7701s_480x480",
        "flashSize": "16MB",
        "psramMB": 8,
        "pins": EMBEDDED_GUITION_ESP32_4848S040_PINS,
        "gpioButtons": [],
        **EMBEDDED_GUITION_ESP32_4848S040_TOUCH,
    },
    # Waveshare ESP32-S3-Touch-AMOLED-1.75 (-B: the same board in a case): the
    # round 466x466 QSPI AMOLED; see EMBEDDED_WAVESHARE_AMOLED_1_75_PINS.
    "waveshare_esp32_s3_touch_amoled_1_75": {
        "device": "amoled.co5300_466x466",
        "flashSize": "16MB",
        "psramMB": 8,
        "pins": EMBEDDED_WAVESHARE_AMOLED_1_75_PINS,
        "gpioButtons": EMBEDDED_WAVESHARE_AMOLED_1_75_GPIO_BUTTONS,
        **EMBEDDED_WAVESHARE_AMOLED_1_75_TOUCH,
        **EMBEDDED_WAVESHARE_AMOLED_1_75_CODEC,
        "sdCardAssets": {
            "enabled": True,
            "preset": "waveshare_esp32_s3_touch_amoled_1_75",
            "mountPath": "/srv/assets",
            "pins": EMBEDDED_WAVESHARE_AMOLED_1_75_SD_CARD_PINS,
            "maxFrequencyKHz": EMBEDDED_SD_CARD_ASSETS_DEFAULT_MAX_FREQUENCY_KHZ,
        },
    },
    # Waveshare ESP32-S3-Touch-AMOLED-2.06: the watch's 410x502 QSPI AMOLED;
    # see EMBEDDED_WAVESHARE_AMOLED_2_06_PINS.
    "waveshare_esp32_s3_touch_amoled_2_06": {
        "device": "amoled.co5300_410x502",
        "flashSize": "32MB",
        "psramMB": 8,
        "pins": EMBEDDED_WAVESHARE_AMOLED_2_06_PINS,
        "gpioButtons": EMBEDDED_WAVESHARE_AMOLED_2_06_GPIO_BUTTONS,
        **EMBEDDED_WAVESHARE_AMOLED_2_06_TOUCH,
        **EMBEDDED_WAVESHARE_AMOLED_2_06_CODEC,
        "sdCardAssets": {
            "enabled": True,
            "preset": "waveshare_esp32_s3_touch_amoled_2_06",
            "mountPath": "/srv/assets",
            "pins": EMBEDDED_WAVESHARE_AMOLED_2_06_SD_CARD_PINS,
            "maxFrequencyKHz": EMBEDDED_SD_CARD_ASSETS_DEFAULT_MAX_FREQUENCY_KHZ,
        },
    },
    # Waveshare ESP32-S3-RLCD-4.2: the 4.2" 400x300 reflective LCD in black
    # and white; see EMBEDDED_WAVESHARE_RLCD_4_2_PINS.
    "waveshare_esp32_s3_rlcd_4_2": {
        "device": "rlcd.st7305_400x300",
        "flashSize": "16MB",
        "psramMB": 8,
        "pins": EMBEDDED_WAVESHARE_RLCD_4_2_PINS,
        "gpioButtons": EMBEDDED_WAVESHARE_RLCD_4_2_GPIO_BUTTONS,
        # The 18650 through a 1/3 divider on GPIO4 (Waveshare's 03_ADC_Test
        # multiplies the calibrated pin voltage by 3).
        "batteryPin": 4,
        "batteryDivider": 3.0,
        **EMBEDDED_WAVESHARE_RLCD_4_2_CODEC,
        "sdCardAssets": {
            "enabled": True,
            "preset": "waveshare_esp32_s3_rlcd_4_2",
            "mountPath": "/srv/assets",
            "pins": EMBEDDED_WAVESHARE_RLCD_4_2_SD_CARD_PINS,
            "maxFrequencyKHz": EMBEDDED_SD_CARD_ASSETS_DEFAULT_MAX_FREQUENCY_KHZ,
        },
    },
    # Espressif ESP-Mosaico V1.2 (ESP32-S31): the square 480x480 QSPI AMOLED;
    # see EMBEDDED_ESPRESSIF_ESP_MOSAICO_PINS.
    "espressif_esp_mosaico": {
        "device": "amoled.co5300_480x480",
        "platform": "esp32-s31",
        "flashSize": "16MB",
        "psramMB": 32,
        "pins": EMBEDDED_ESPRESSIF_ESP_MOSAICO_PINS,
        "gpioButtons": EMBEDDED_ESPRESSIF_ESP_MOSAICO_GPIO_BUTTONS,
        **EMBEDDED_ESPRESSIF_ESP_MOSAICO_TOUCH,
        **EMBEDDED_ESPRESSIF_ESP_MOSAICO_CODEC,
    },
    # Elecrow CrowPanel 2.01" watch: the 240x296 GC9309 IPS on one SPI lane;
    # see EMBEDDED_ELECROW_CROWPANEL_WATCH_2IN01_PINS.
    "elecrow_crowpanel_advance_7": {
        "device": "lcd.sc7277_800x480",
        "flashSize": "16MB",
        "psramMB": 8,
        "pins": EMBEDDED_ELECROW_CROWPANEL_ADVANCE_7_PINS,
        "gpioButtons": EMBEDDED_SUNTON_ESP32_8048S070_GPIO_BUTTONS,
        **EMBEDDED_ELECROW_CROWPANEL_ADVANCE_7_TOUCH,
    },
    "elecrow_crowpanel_advance_2in8": {
        "device": "lcd.st7789_320x240",
        "flashSize": "16MB",
        "psramMB": 8,
        "pins": EMBEDDED_ELECROW_CROWPANEL_ADVANCE_7_PINS,
        "gpioButtons": EMBEDDED_SUNTON_ESP32_8048S070_GPIO_BUTTONS,
        **EMBEDDED_ELECROW_CROWPANEL_ADVANCE_2IN8_PERIPHERALS,
        "sdCardAssets": {
            "enabled": True,
            "preset": "elecrow_crowpanel_advance_2in8",
            "mountPath": "/srv/assets",
            "pins": EMBEDDED_ELECROW_CROWPANEL_ADVANCE_2IN8_SD_CARD_PINS,
            "maxFrequencyKHz": EMBEDDED_SD_CARD_ASSETS_DEFAULT_MAX_FREQUENCY_KHZ,
        },
    },
    "elecrow_crowpanel_watch_2in01": {
        "device": "lcd.gc9309_240x296",
        "flashSize": "16MB",
        "psramMB": 8,
        "pins": EMBEDDED_ELECROW_CROWPANEL_WATCH_2IN01_PINS,
        "gpioButtons": EMBEDDED_ELECROW_CROWPANEL_WATCH_2IN01_GPIO_BUTTONS,
        **EMBEDDED_ELECROW_CROWPANEL_WATCH_2IN01_TOUCH,
        **EMBEDDED_ELECROW_CROWPANEL_WATCH_2IN01_PERIPHERALS,
    },
    # Elecrow CrowPanel 1.46" rotary: the round 360x360 ST77961 IPS on one SPI
    # lane; see EMBEDDED_ELECROW_CROWPANEL_ROTARY_1IN46_GPIO_BUTTONS.
    "elecrow_crowpanel_rotary_1in46": {
        "device": "lcd.st77961_360x360",
        "flashSize": "16MB",
        "psramMB": 8,
        "pins": EMBEDDED_ELECROW_CROWPANEL_WATCH_2IN01_PINS,
        "gpioButtons": EMBEDDED_ELECROW_CROWPANEL_ROTARY_1IN46_GPIO_BUTTONS,
        "touchPins": "sda=6,scl=7,int=5,rst=13,en=-1",
        "ledPin": 40,
        "ledType": "gpio_inverted",
    },
    "seeed_reterminal_sticky": {
        "device": "waveshare.EPD_3in97",
        "flashSize": "32MB",
        "psramMB": 8,
        # The 3.97" panel is landscape and the board stands portrait: a new
        # frame starts at this rotation (seed_embedded_preset_rotation).
        "rotate": 270,
        "pins": EMBEDDED_SEEED_STICKY_PINS,
        "gpioButtons": EMBEDDED_SEEED_STICKY_GPIO_BUTTONS,
        "buzzerPin": 48,
        "buzzerToneHz": 4000,
        **EMBEDDED_SEEED_STICKY_MIC,
        **EMBEDDED_SEEED_STICKY_I2C,
        **EMBEDDED_SEEED_STICKY_TOUCH,
        "sdCardAssets": {
            "enabled": True,
            "preset": "seeed_reterminal_sticky",
            "mountPath": "/srv/assets",
            "pins": EMBEDDED_SEEED_STICKY_SD_CARD_PINS,
            "maxFrequencyKHz": EMBEDDED_SD_CARD_ASSETS_DEFAULT_MAX_FREQUENCY_KHZ,
        },
        # A 750 mAh cell: deep sleep between renders while on battery, waking
        # every 15 min for commands; the fuel gauge says when USB is in.
        "deepSleepOnBattery": True,
        "wakeCheckSeconds": 900,
    },
    "seeed_reterminal_e1001": {
        "device": "waveshare.EPD_7in5_V2_gray",
        "panelChoices": EMBEDDED_7IN5_V2_PANEL_CHOICES,
        "flashSize": "32MB",
        "psramMB": 8,
        "pins": EMBEDDED_SEEED_RETERMINAL_E10XX_PINS,
        "gpioButtons": EMBEDDED_SEEED_RETERMINAL_E10XX_GPIO_BUTTONS,
        # Same switched 2:1 divider as the E1004 (GPIO1 ADC, GPIO21 enable),
        # per Seeed schematic, hardware-unverified on E1001/E1002.
        **EMBEDDED_SEEED_RETERMINAL_E10XX_BATTERY,
        **EMBEDDED_SEEED_RETERMINAL_E10XX_BUZZER,
        **EMBEDDED_SEEED_RETERMINAL_MIC,
        **EMBEDDED_SEEED_RETERMINAL_E10XX_LED,
        **EMBEDDED_SEEED_RETERMINAL_E10XX_I2C,
        **_seeed_reterminal_sd_card_assets("seeed_reterminal_e1001"),
    },
    "seeed_reterminal_e1002": {
        "device": "waveshare.EPD_7in3e",
        "flashSize": "32MB",
        "psramMB": 8,
        "pins": EMBEDDED_SEEED_RETERMINAL_E10XX_PINS,
        "gpioButtons": EMBEDDED_SEEED_RETERMINAL_E10XX_GPIO_BUTTONS,
        # Same switched 2:1 divider as the E1004 (GPIO1 ADC, GPIO21 enable),
        # per Seeed schematic, hardware-unverified on E1001/E1002.
        **EMBEDDED_SEEED_RETERMINAL_E10XX_BATTERY,
        **EMBEDDED_SEEED_RETERMINAL_E10XX_BUZZER,
        **EMBEDDED_SEEED_RETERMINAL_MIC,
        **EMBEDDED_SEEED_RETERMINAL_E10XX_LED,
        **EMBEDDED_SEEED_RETERMINAL_E10XX_I2C,
        **_seeed_reterminal_sd_card_assets("seeed_reterminal_e1002"),
    },
    "seeed_reterminal_e1003": {
        # 1872x1404 on an 8MB module: a luma canvas (2.5 MiB; 565 would be
        # 5.0 and leave the render reserve almost alone in the module) and the
        # packed 4-bit buffer (1.25 MiB), about 2.5 MiB free beyond the reserve.
        "device": "waveshare.EPD_10in3",
        "flashSize": "32MB",
        "psramMB": 8,
        "pins": EMBEDDED_SEEED_RETERMINAL_E1003_PINS,
        "gpioButtons": EMBEDDED_SEEED_RETERMINAL_E10XX_GPIO_BUTTONS,
        **EMBEDDED_SEEED_RETERMINAL_E1003_BATTERY,
        **EMBEDDED_SEEED_RETERMINAL_E10XX_BUZZER,
        **EMBEDDED_SEEED_RETERMINAL_MIC,
        **EMBEDDED_SEEED_RETERMINAL_E1003_LED,
        **EMBEDDED_SEEED_RETERMINAL_E1003_I2C,
        **EMBEDDED_SEEED_RETERMINAL_E1003_TOUCH,
        **_seeed_reterminal_sd_card_assets("seeed_reterminal_e1003"),
        # A 3000 mAh frame: deep sleep between renders while on battery,
        # waking every 15 min for commands; the charger says when USB is in.
        "deepSleepOnBattery": True,
        "wakeCheckSeconds": 900,
    },
    "seeed_reterminal_e1004": {
        # 1200x1600 on an 8MB module: the 16-bit render canvas is what makes
        # this render on-device (3.7MB instead of 7.3MB RGBA).
        "device": "waveshare.EPD_13in3e",
        "flashSize": "32MB",
        "psramMB": 8,
        "pins": EMBEDDED_SEEED_RETERMINAL_E1004_PINS,
        "gpioButtons": EMBEDDED_SEEED_RETERMINAL_E1004_GPIO_BUTTONS,
        # 5000 mAh cell through the E-series divider (verified on hardware).
        **EMBEDDED_SEEED_RETERMINAL_E10XX_BATTERY,
        **EMBEDDED_SEEED_RETERMINAL_E10XX_BUZZER,
        **EMBEDDED_SEEED_RETERMINAL_E1004_LED,
        **EMBEDDED_SEEED_RETERMINAL_E1004_I2C,
        **_seeed_reterminal_sd_card_assets("seeed_reterminal_e1004"),
        # A 5000 mAh frame: deep sleep between renders while on battery, waking
        # every 15 min for control-plane commands; stays connected on USB.
        "deepSleepOnBattery": True,
        "wakeCheckSeconds": 900,
    },
    "seeed_xiao_ee02": {
        # The E1004's panel on half the flash; same 16-bit canvas on 8MB.
        "device": "waveshare.EPD_13in3e",
        "flashSize": "16MB",
        "psramMB": 8,
        "pins": EMBEDDED_SEEED_XIAO_EE02_PINS,
        "gpioButtons": EMBEDDED_SEEED_XIAO_EE_GPIO_BUTTONS,
        **EMBEDDED_SEEED_XIAO_EE_BATTERY,
    },
    "seeed_xiao_ee02_7in09": {
        # Seeed's 7.09" XIAO ePaper DIY Kit: an EE02 with the GDEB0709E01
        # Spectra 6, as many pixels as the 13.3" and driven by the same code.
        "device": "waveshare.EPD_13in3e",
        "flashSize": "16MB",
        "psramMB": 8,
        "pins": EMBEDDED_SEEED_XIAO_EE02_PINS,
        "gpioButtons": EMBEDDED_SEEED_XIAO_EE_GPIO_BUTTONS,
        **EMBEDDED_SEEED_XIAO_EE_BATTERY,
    },
    "seeed_xiao_ee03": {
        # The E1003's panel: an 8-bit luma canvas on the 8MB module.
        "device": "waveshare.EPD_10in3",
        "flashSize": "16MB",
        "psramMB": 8,
        "pins": EMBEDDED_SEEED_XIAO_EE03_PINS,
        "gpioButtons": EMBEDDED_SEEED_XIAO_EE_GPIO_BUTTONS,
        **EMBEDDED_SEEED_XIAO_EE_BATTERY,
        **EMBEDDED_SEEED_XIAO_EE03_I2C,
    },
    "seeed_xiao_ee04": {
        # A carrier for many panels (24-pin, or the 7.3" Spectra on the 50-pin
        # socket): `device` is only the default.
        "device": "waveshare.EPD_7in5_V2",
        "panelSelectable": True,
        "flashSize": "16MB",
        "psramMB": 8,
        "pins": EMBEDDED_SEEED_XIAO_EE_PINS,
        "gpioButtons": EMBEDDED_SEEED_XIAO_EE_GPIO_BUTTONS,
        **EMBEDDED_SEEED_XIAO_EE_BATTERY,
    },
    "seeed_xiao_ee05": {
        "device": "waveshare.EPD_7in5_V2",
        "panelSelectable": True,
        "flashSize": "16MB",
        "psramMB": 8,
        "pins": EMBEDDED_SEEED_XIAO_EE_PINS,
        "gpioButtons": EMBEDDED_SEEED_XIAO_EE05_GPIO_BUTTONS,
        **EMBEDDED_SEEED_XIAO_EE05_BATTERY,
    },
    "seeed_xiao_epaper_7in5": {
        "device": "waveshare.EPD_7in5_V2",
        "platform": "esp32-c3",
        "flashSize": "4MB",
        "psramMB": 0,
        "pins": EMBEDDED_SEEED_XIAO_EPAPER_7IN5_PINS,
        "gpioButtons": [{"pin": 9, "label": "BOOT"}],
    },
    "elecrow_crowpanel_5in79": {
        "device": "waveshare.EPD_5in79_BW",
        "flashSize": "8MB",
        "psramMB": 8,
        "pins": EMBEDDED_ELECROW_CROWPANEL_5IN79_PINS,
        "gpioButtons": EMBEDDED_ELECROW_CROWPANEL_5IN79_GPIO_BUTTONS,
        "ledPin": 41,
        "ledType": "gpio",
        "sdCardAssets": {
            "enabled": True,
            "preset": "elecrow_crowpanel_5in79",
            "mountPath": "/srv/assets",
            "pins": EMBEDDED_ELECROW_CROWPANEL_5IN79_SD_CARD_PINS,
            "maxFrequencyKHz": EMBEDDED_SD_CARD_ASSETS_DEFAULT_MAX_FREQUENCY_KHZ,
        },
    },
    # Elecrow CrowPanel 4.2" e-paper (ESP32-S3-WROOM-1-N8R8): its 400x300
    # glass (the Waveshare 4.2" V1's controller, the board Elecrow ships with
    # its "green sticker" driver) in black and white with partial updates
    # (EPD_4in2_BW), wired
    # as the 5.79" (Elecrow's schematic: the panel's supply GPIO7, MENU 2,
    # EXIT 1, the rocker UP 6 / DOWN 4 / CONF 5, the LED 41), and the same keys.
    "elecrow_crowpanel_epd_4in2": {
        "device": "waveshare.EPD_4in2_BW",
        "flashSize": "8MB",
        "psramMB": 8,
        "pins": EMBEDDED_ELECROW_CROWPANEL_5IN79_PINS,
        "gpioButtons": EMBEDDED_ELECROW_CROWPANEL_5IN79_GPIO_BUTTONS,
        "ledPin": 41,
        "ledType": "gpio",
        "sdCardAssets": {
            "enabled": True,
            "preset": "elecrow_crowpanel_epd_4in2",
            "mountPath": "/srv/assets",
            "pins": EMBEDDED_ELECROW_CROWPANEL_EPD_4IN2_SD_CARD_PINS,
            "maxFrequencyKHz": EMBEDDED_SD_CARD_ASSETS_DEFAULT_MAX_FREQUENCY_KHZ,
        },
    },
    # Pimoroni Inky Frame family: Pico W (originals) / Pico 2 W (2025
    # refresh) carrier with the EPD on SPI0 and BUSY + buttons behind a
    # shift register — the extended pin keys (sr_*, busy_bit) are consumed
    # by the pico firmware's console, not the ESP32 build. The `device`
    # points at the Waveshare panel whose glass/controller matches, which
    # is what sizes the server-side thin-client render.
    "pimoroni_inky_frame_4": {
        "device": "waveshare.EPD_4in01f",
        "platform": "pico-w",
        "flashSize": "2MB",
        "psramMB": 0,
        "pins": EMBEDDED_INKY_FRAME_PINS,
        "gpioButtons": EMBEDDED_INKY_FRAME_GPIO_BUTTONS,
    },
    "pimoroni_inky_frame_5_7": {
        "device": "waveshare.EPD_5in65f",
        "platform": "pico-w",
        "flashSize": "2MB",
        "psramMB": 0,
        "pins": EMBEDDED_INKY_FRAME_PINS,
        "gpioButtons": EMBEDDED_INKY_FRAME_GPIO_BUTTONS,
    },
    "pimoroni_inky_frame_7_3": {
        "device": "waveshare.EPD_7in3f",
        "platform": "pico-w",
        "flashSize": "2MB",
        "psramMB": 0,
        "pins": EMBEDDED_INKY_FRAME_PINS,
        "gpioButtons": EMBEDDED_INKY_FRAME_GPIO_BUTTONS,
    },
    # Dec 2024 refresh: same ACeP panel, Pico 2 W aboard.
    "pimoroni_inky_frame_7_3_pico2": {
        "device": "waveshare.EPD_7in3f",
        "platform": "pico-2w",
        "flashSize": "4MB",
        "psramMB": 0,
        "pins": EMBEDDED_INKY_FRAME_PINS,
        "gpioButtons": EMBEDDED_INKY_FRAME_GPIO_BUTTONS,
    },
    # Aug 2025 refresh: Spectra 6 panel (black top border), Pico 2 W aboard.
    "pimoroni_inky_frame_7_3_spectra": {
        "device": "waveshare.EPD_7in3e",
        "platform": "pico-2w",
        "flashSize": "4MB",
        "psramMB": 0,
        "pins": EMBEDDED_INKY_FRAME_PINS,
        "gpioButtons": EMBEDDED_INKY_FRAME_GPIO_BUTTONS,
    },
}
# What every preset's keys are for (docs/buttons.md): each key the board has,
# its GPIO buttons and the ones its firmware makes itself (a crown's turns,
# an IO expander's key, a power key another chip answers, an Inky Frame's
# shift register), in the order the board shows them, with the role it plays
# (docs/events-contract.json `buttons.roles`; a key that points somewhere is
# configured as its direction on the board, unrotated, and turns with the
# frame). `hold: False` is a key that is only ever pressed. The preset's
# `gpioButtons` take their roles from here, and its `eventMap` is
# `default_event_map` of these keys, its glass and its microphone: there is
# no hand-written map. frameos/tools/generate_board_keys.py writes the
# firmware's and the SPA's copies from it.
_CROWPANEL_EPAPER_KEYS = [
    {"label": "HOME", "role": "menu"},
    {"label": "EXIT", "role": "back"},
    {"label": "NEXT", "role": "next"},
    {"label": "OK", "role": "primary"},
    {"label": "PREV", "role": "prev"},
]
# The E1001-E1003's keys are on the top edge, their arrows printed for someone
# behind the frame: seen from the front, the one labelled RIGHT is the left one
# of the pair and LEFT the one beside the green REFRESH key (Seeed's drawings;
# the reTerminal layout sample draws them so). So unrotated, RIGHT points left
# and is the previous key, LEFT the next.
_RETERMINAL_TOP_KEYS = [
    {"label": "REFRESH", "role": "primary"},
    {"label": "LEFT", "role": "right"},
    {"label": "RIGHT", "role": "left"},
]
# The E1004's touch keys are printed on the front, under its upright
# (1200x1600) picture: REFRESH, LEFT and RIGHT from the left.
_RETERMINAL_E1004_KEYS = [
    {"label": "REFRESH", "role": "primary"},
    {"label": "LEFT", "role": "left"},
    {"label": "RIGHT", "role": "right"},
]
# The three keys' order on the XIAO ePaper boards is not confirmed on the
# hardware: a row, KEY2 in the middle, is assumed.
_XIAO_EE_KEYS = [
    {"label": "KEY1", "role": "prev"},
    {"label": "KEY2", "role": "primary"},
    {"label": "KEY3", "role": "next"},
]
_INKY_FRAME_KEYS = [
    {"label": "A", "role": "primary"},
    {"label": "B", "role": "prev"},
    {"label": "C", "role": "next"},
    {"label": "D", "role": "back"},
    {"label": "E", "role": "menu"},
]
_ONE_SCREEN_KEY_BOOT = [{"label": "BOOT", "role": "screen"}]
EMBEDDED_BOARD_KEYS: dict[str, list[dict[str, Any]]] = {
    # KEY1 is the Action key (the voice key), BOOT the next one.
    "waveshare_esp32_s3_photopainter": [{"label": "KEY1", "role": "primary"}, {"label": "BOOT", "role": "next"}],
    "waveshare_esp32_s3_epaper_13_3e6": [{"label": "BOOT", "role": "primary"}],
    # A row in the order of their numbers is assumed, as on the XIAO ePaper
    # boards: not checked on the hardware.
    "gooddisplay_esp32_133c02": [
        {"label": "SW2", "role": "prev"},
        {"label": "SW3", "role": "primary"},
        {"label": "SW4", "role": "next"},
    ],
    "trmnl_og": [{"label": "BUTTON", "role": "primary"}],
    "trmnl_bwry": [{"label": "BUTTON", "role": "primary"}],
    "trmnl_og_diy_kit": [{"label": "BOOT", "role": "primary"}, {"label": "KEY3", "role": "next"}],
    "trmnl_4in26_diy_kit": [{"label": "BOOT", "role": "primary"}, {"label": "KEY1", "role": "next"}],
    "xteink_x4": [{"label": "POWER", "role": "primary"}],
    "picpak": [{"label": "BUTTON", "role": "primary"}],
    # Which of LEFT and RIGHT turns which way is FreeInk's reading of the
    # stock firmware (Left the previous page): not checked on a frame.
    # Laid out as the reTerminal Sticky's: held portrait (rotate 270), the
    # page keys on its long sides point at the panel's bottom (LEFT) and top
    # (RIGHT) edges as it comes, so they are Prev and Next through the
    # rotation. They turn pages (`page`: held, they are the scene's, not the
    # next scene); pressed together they turn the light off and on, held
    # together they lock the screen; Back is a swipe from the left edge. They
    # sit above the middle of the glass, a third of the way down (a reader in
    # the hand, 2026-12-15). HOME
    # is the capacitive pad below the glass, the GT911's key
    # (fos_board_extras): the scene list, and held its settings. A thumb
    # easily touches it twice, so it never closes the list it opened
    # (`stay`; the owner's reader, 2026-12-17). With it there, POWER held is
    # the scene's too.
    "xteink_x4_pro": [
        {"label": "POWER", "role": "primary"},
        {"label": "LEFT", "role": "down", "lock": [0.32, 1], "page": True},
        {"label": "RIGHT", "role": "up", "lock": [0.32, 0], "page": True},
        {"label": "HOME", "role": "menu", "stay": True},
    ],
    "esp32_c3_042_oled": [{"label": "BOOT", "role": "primary"}],
    "seeed_sensecap_indicator_d1": [{"label": "BUTTON", "role": "screen"}],
    "sunton_esp32_8048s070": _ONE_SCREEN_KEY_BOOT,
    "guition_esp32_4848s040": [],
    "waveshare_esp32_s3_touch_amoled_1_75": [{"label": "PWR", "role": "screen"}, {"label": "BOOT", "role": "primary"}],
    "waveshare_esp32_s3_touch_amoled_2_06": [{"label": "PWR", "role": "screen"}, {"label": "BOOT", "role": "primary"}],
    # BOOT is the Action key (held, it talks: the ES7210's microphones), as
    # Waveshare's own xiaozhi firmware for the board has it; KEY is Next.
    "waveshare_esp32_s3_rlcd_4_2": [{"label": "BOOT", "role": "primary"}, {"label": "KEY", "role": "next"}],
    # The Mosaico's AI key is its Action (held, it talks: the codec's
    # microphone) and BOOT its Screen; POWER is the power chip's.
    "espressif_esp_mosaico": [{"label": "AI", "role": "primary"}, {"label": "BOOT", "role": "screen"}],
    "elecrow_crowpanel_advance_7": _ONE_SCREEN_KEY_BOOT,
    "elecrow_crowpanel_advance_2in8": _ONE_SCREEN_KEY_BOOT,
    "elecrow_crowpanel_watch_2in01": [
        {"label": "BOOT", "role": "screen"},
        {"label": "HOME", "role": "menu", "hold": False},
        {"label": "OK", "role": "primary"},
        {"label": "NEXT", "role": "next", "hold": False},
        {"label": "PREV", "role": "prev", "hold": False},
    ],
    "elecrow_crowpanel_rotary_1in46": [
        {"label": "BOOT", "role": "screen"},
        {"label": "OK", "role": "primary"},
        {"label": "NEXT", "role": "next", "hold": False},
        {"label": "PREV", "role": "prev", "hold": False},
    ],
    # UP and DOWN are up and down in the portrait the Sticky is held in (its
    # preset turns the 800x480 panel 270 degrees): on the panel unrotated, UP
    # sits to the left of DOWN. The three are down the right edge of that
    # portrait, AI at the top: along the panel's top edge, unrotated. UP and
    # DOWN held together lock the screen, with one thumb (`lock`: where each
    # sits on the panel unrotated, docs/buttons.md "The screen lock").
    # Measured on the Sticky (portrait, 106 mm tall, the glass from 7 mm to
    # 93 mm): Action 10.5-17.7 mm from the top, UP 24.3-33.7 mm, DOWN
    # 34.7-44.1 mm, UP's and DOWN's middles 0.26 and 0.38 of the way down
    # the glass.
    "seeed_reterminal_sticky": [
        {"label": "AI", "role": "primary"},
        {"label": "UP", "role": "left", "lock": [0.26, 0]},
        {"label": "DOWN", "role": "right", "lock": [0.38, 0]},
    ],
    "seeed_reterminal_e1001": _RETERMINAL_TOP_KEYS,
    "seeed_reterminal_e1002": _RETERMINAL_TOP_KEYS,
    "seeed_reterminal_e1003": _RETERMINAL_TOP_KEYS,
    "seeed_reterminal_e1004": _RETERMINAL_E1004_KEYS,
    "seeed_xiao_ee02": _XIAO_EE_KEYS,
    "seeed_xiao_ee02_7in09": _XIAO_EE_KEYS,
    "seeed_xiao_ee03": _XIAO_EE_KEYS,
    "seeed_xiao_ee04": _XIAO_EE_KEYS,
    "seeed_xiao_ee05": _XIAO_EE_KEYS,
    "seeed_xiao_epaper_7in5": [{"label": "BOOT", "role": "primary"}],
    "elecrow_crowpanel_5in79": _CROWPANEL_EPAPER_KEYS,
    "elecrow_crowpanel_epd_4in2": _CROWPANEL_EPAPER_KEYS,
    "pimoroni_inky_frame_4": _INKY_FRAME_KEYS,
    "pimoroni_inky_frame_5_7": _INKY_FRAME_KEYS,
    "pimoroni_inky_frame_7_3": _INKY_FRAME_KEYS,
    "pimoroni_inky_frame_7_3_pico2": _INKY_FRAME_KEYS,
    "pimoroni_inky_frame_7_3_spectra": _INKY_FRAME_KEYS,
}


def embedded_preset_has_microphone(preset: dict[str, Any]) -> bool:
    """A PDM microphone or a codec's: the board can talk (docs/voice-chat.md)."""
    mic_clk = preset.get("micClkPin")
    return (isinstance(mic_clk, int) and mic_clk >= 0) or bool(preset.get("codecPins"))


def _apply_board_keys() -> None:
    for preset_key, preset in EMBEDDED_HARDWARE_PRESETS.items():
        keys = EMBEDDED_BOARD_KEYS[preset_key]
        roles = {key["label"]: key["role"] for key in keys}
        preset["gpioButtons"] = [
            {**button, "role": roles[button["label"]]} if button["label"] in roles else dict(button)
            for button in preset.get("gpioButtons") or []
        ]
        event_map = default_event_map(
            keys,
            touch=bool(preset.get("touchPins")),
            mic=embedded_preset_has_microphone(preset),
            light=preset_key in EMBEDDED_FRONTLIGHT_PRESETS,
        )
        if event_map:
            preset["eventMap"] = event_map
        else:
            preset.pop("eventMap", None)


_apply_board_keys()
# FOSB pixel formats. Keep in sync with fos_pixel_format_t in
# embedded/esp32/components/frameos_display/include/frameos_display.h.
FOS_PIXEL_1BPP = 1
FOS_PIXEL_DUAL_1BPP_RED = 2
FOS_PIXEL_DUAL_1BPP_YELLOW = 3
FOS_PIXEL_2BPP_GRAY = 4
FOS_PIXEL_2BPP_BWYR = 5
FOS_PIXEL_4BPP_7COLOR = 6
FOS_PIXEL_4BPP_SPECTRA6 = 7
FOS_PIXEL_4BPP_GRAY = 8
FOS_PIXEL_RGB565 = 9  # 16-bit colour, one little-endian 5/6/5 word per pixel (an LCD)
# The formats a luma canvas serves: black and white, four and sixteen greys.
EMBEDDED_GREY_PIXEL_FORMATS = frozenset({FOS_PIXEL_1BPP, FOS_PIXEL_2BPP_GRAY, FOS_PIXEL_4BPP_GRAY})
EMBEDDED_PIXEL_FORMAT_BY_COLOR = {
    "Black": FOS_PIXEL_1BPP,
    "BlackWhiteRed": FOS_PIXEL_DUAL_1BPP_RED,
    "BlackWhiteYellow": FOS_PIXEL_DUAL_1BPP_YELLOW,
    "FourGray": FOS_PIXEL_2BPP_GRAY,
    "BlackWhiteYellowRed": FOS_PIXEL_2BPP_BWYR,
    "SevenColor": FOS_PIXEL_4BPP_7COLOR,
    "SpectraSixColor": FOS_PIXEL_4BPP_SPECTRA6,
    "SixteenGray": FOS_PIXEL_4BPP_GRAY,
}
# These Waveshare variants are in the Linux catalog but not the ESP32 e-paper
# SPI component: the 12.48" family uses a different controller stack, and the
# *_old legacy resync variants collide at link time with their
# successors now that one firmware links every driver. (The IT8951's
# EPD_10in3 has a driver of its own, below.)
EMBEDDED_UNSUPPORTED_PANELS = {
    "EPD_12in48",
    "EPD_12in48b",
    "EPD_12in48b_V2",
    "EPD_4in2b_V2_old",
    "EPD_7in5b_V2_old",
}
EMBEDDED_PANEL_FORMATS = {
    key: EMBEDDED_PIXEL_FORMAT_BY_COLOR[convert_waveshare_source(key).color_option]
    for key in get_variant_keys()
    if key not in EMBEDDED_UNSUPPORTED_PANELS
    and get_variant_folder(key) == "ePaper"
    and convert_waveshare_source(key).color_option in EMBEDDED_PIXEL_FORMAT_BY_COLOR
}
# Must mirror components/frameos_display/generate_panel_table.py.
# Panels compiled into the firmware that are not Waveshare e-paper — mirrors
# EXTRA_PANELS in embedded/esp32/components/frameos_display/generate_panel_table.py.
EMBEDDED_EXTRA_PANELS = {
    "OLED_SSD1306_72x40": FOS_PIXEL_1BPP,
    # The IT8951 (components/frameos_display/it8951.c): the Waveshare 10.3"
    # HAT and the reTerminal E1003. Its `dc` pin slot carries MISO.
    "EPD_10in3": FOS_PIXEL_4BPP_GRAY,
    "LCD_ST7701S_480x480": FOS_PIXEL_RGB565,
    # The Sunton 7" 800x480 EK9716, same ST7701S RGB driver stack.
    "LCD_EK9716_800x480": FOS_PIXEL_RGB565,
    # The Elecrow CrowPanel Advance 7.0"'s SC7277, the same RGB driver.
    "LCD_SC7277_800x480": FOS_PIXEL_RGB565,
    # The Waveshare 1.75" round CO5300 AMOLED on QSPI (lcd_qspi_amoled.c).
    "AMOLED_CO5300_466x466": FOS_PIXEL_RGB565,
    "AMOLED_CO5300_410x502": FOS_PIXEL_RGB565,
    "AMOLED_CO5300_480x480": FOS_PIXEL_RGB565,
    # The Elecrow CrowPanel 2.01" watch's GC9309 on one SPI lane, the same driver.
    "LCD_GC9309_240x296": FOS_PIXEL_RGB565,
    # The Elecrow CrowPanel 1.46" rotary's round ST77961, the same driver.
    "LCD_ST77961_360x360": FOS_PIXEL_RGB565,
    # The Elecrow CrowPanel Advance 2.8"'s ST7789, the same driver.
    "LCD_ST7789_320x240": FOS_PIXEL_RGB565,
    # The Elecrow CrowPanel 5.79"'s glass in black and white on its own
    # waveforms, with partial updates (the Waveshare driver's file).
    "EPD_5in79_BW": FOS_PIXEL_1BPP,
    # The Elecrow CrowPanel 4.2"'s glass in black and white on Elecrow's
    # waveforms, with partial updates (EPD_4in2.c, whose own entry is four greys).
    "EPD_4in2_BW": FOS_PIXEL_1BPP,
    # The reTerminal Sticky's glass with an SSD2677 (components/
    # frameos_display/epd_3in97_ssd2677.c), which EPD_3in97 runs where the
    # glass answers as one.
    "EPD_3in97_SSD2677": FOS_PIXEL_1BPP,
    # The same glass in four greys: picked with `set panel`, never detected;
    # partial updates only on the grey partial waveform.
    "EPD_3in97_SSD2677_4G": FOS_PIXEL_2BPP_GRAY,
    # The XTEINK X4 Pro's 4.26" glass by batch (components/frameos_display/
    # xteink_x4pro.c): the panel that asks the controller which it is, and
    # the two UltraChip ones to name (the SSD1677 batches are EPD_4in26).
    "EPD_4in26_X4PRO": FOS_PIXEL_1BPP,
    "EPD_4in26_UC8179": FOS_PIXEL_1BPP,
    "EPD_4in26_UC8279": FOS_PIXEL_1BPP,
    # The Waveshare ESP32-S3-RLCD-4.2's reflective LCD (components/
    # frameos_display/rlcd_st7305.c): black and white, written whole.
    "RLCD_ST7305_400x300": FOS_PIXEL_1BPP,
    # A USB stick for a display that reads one (components/frameos_display/
    # usb_disk_panel.c, docs/usb-disk.md): its picture in RGB565, at the
    # frame's size, the BMP or the plane's PNG computed from it.
    "USB_DISK": FOS_PIXEL_RGB565,
}
EMBEDDED_PANEL_FORMATS.update(EMBEDDED_EXTRA_PANELS)
# Device keys for those panels (the `waveshare.<key>` convention does not fit).
EMBEDDED_DEVICE_PANELS = {
    "oled.ssd1306_72x40": "OLED_SSD1306_72x40",
    "lcd.st7701s_480x480": "LCD_ST7701S_480x480",
    "lcd.ek9716_800x480": "LCD_EK9716_800x480",
    "lcd.sc7277_800x480": "LCD_SC7277_800x480",
    "amoled.co5300_466x466": "AMOLED_CO5300_466x466",
    "amoled.co5300_410x502": "AMOLED_CO5300_410x502",
    "amoled.co5300_480x480": "AMOLED_CO5300_480x480",
    "lcd.gc9309_240x296": "LCD_GC9309_240x296",
    "lcd.st77961_360x360": "LCD_ST77961_360x360",
    "lcd.st7789_320x240": "LCD_ST7789_320x240",
    "waveshare.EPD_5in79_BW": "EPD_5in79_BW",
    "waveshare.EPD_4in2_BW": "EPD_4in2_BW",
    "waveshare.EPD_3in97_SSD2677": "EPD_3in97_SSD2677",
    "waveshare.EPD_4in26_X4PRO": "EPD_4in26_X4PRO",
    "waveshare.EPD_4in26_UC8179": "EPD_4in26_UC8179",
    "waveshare.EPD_4in26_UC8279": "EPD_4in26_UC8279",
    "rlcd.st7305_400x300": "RLCD_ST7305_400x300",
    # usb.disk first: what a board reporting USB_DISK is (embedded_device_for_panel).
    "usb.disk": "USB_DISK",
    "samsung.em32dx_usb": "USB_DISK",
    "samsung.em32dx_usb_thin": "USB_DISK",
    "samsung.em32dx_net": "USB_DISK",
    "samsung.em32dx_net_thin": "USB_DISK",
}
EMBEDDED_SUPPORTED_PANELS = {"none", *EMBEDDED_PANEL_FORMATS.keys()}
EMBEDDED_FLASH_OFFSET = "0x0"
EMBEDDED_DEFAULT_FLASH_SIZE = "8MB"
# One entry per flash layout: the partition table the release image for that
# layout carries (read for the flash report), whether it has OTA slots, and
# ``releaseAssets`` — the published release image per chip built with exactly
# that layout, which is what a board is flashed with. The asset names are the
# esp32 jobs' in .github/workflows/docker-publish-multi.yml via
# embedded/esp32/ci_build_image.sh; the generic images ARE the 8MB (S3) and
# 4MB (C3) layouts, so those entries name them. The same names come back
# from the device as the ``platform`` of its OTA manifest request
# (fos_ota_platform in embedded/esp32/main/fos_ota.c).
#
# The table is ESP32-shaped and keyed by size alone, so read a FRAME's profile
# through embedded_flash_profile_for_frame: a Pico 2 W also has 4MB of flash,
# and must not come back with an ESP-IDF partition table or esp32 images.
EMBEDDED_FLASH_PROFILES: dict[str, dict[str, Any]] = {
    # Pico W (RP2040). Informational only: pico-family firmware is a generic
    # UF2 flashed over BOOTSEL; there is no partition table to report.
    "2MB": {
        "flashSize": "2MB",
        "flashBytes": 2 * 1024 * 1024,
        "partitionTable": None,
        "otaSupported": False,
        "releaseAssets": {},
    },
    "4MB": {
        "flashSize": "4MB",
        "flashBytes": 4 * 1024 * 1024,
        "partitionTable": "partitions_4mb.csv",
        "otaSupported": False,
        "releaseAssets": {"esp32-s3": "esp32-s3-4mb", "esp32-c3": "esp32-c3-generic", "esp32": "esp32-generic"},
    },
    "8MB": {
        "flashSize": "8MB",
        "flashBytes": 8 * 1024 * 1024,
        "partitionTable": "partitions.csv",
        "otaSupported": True,
        "releaseAssets": {"esp32-s3": "esp32-s3-generic", "esp32-c3": "esp32-c3-8mb", "esp32": "esp32-8mb"},
    },
    "16MB": {
        "flashSize": "16MB",
        "flashBytes": 16 * 1024 * 1024,
        "partitionTable": "partitions_ota_16mb.csv",
        "otaSupported": True,
        "releaseAssets": {
            "esp32-s3": "esp32-s3-16mb",
            "esp32-c3": "esp32-c3-16mb",
            "esp32": "esp32-16mb",
            "esp32-s31": "esp32-s31-generic",
        },
    },
    "32MB": {
        "flashSize": "32MB",
        "flashBytes": 32 * 1024 * 1024,
        "partitionTable": "partitions_ota_32mb.csv",
        "otaSupported": True,
        "releaseAssets": {"esp32-s3": "esp32-s3-32mb", "esp32-c3": "esp32-c3-32mb", "esp32": "esp32-32mb"},
    },
}
# The published GENERIC images (release assets), and the layout each is built
# with. They carry no per-frame configuration at all: a board flashed with
# one is told what it is over the USB console afterwards
# (embedded_provisioning_plan). These are the fallback when a release predates
# the per-layout assets above, and what the cloud flasher ships. Keep in sync
# with PROVISIONING_ASSETS in app/api/firmware_release.py.
#
# ``format`` is what kind of file the asset is, which is also how it reaches
# the board: "bin" is the ESP32 merged flash image (esptool writes it at 0x0,
# and an `-app.bin` OTA image is published beside it); "uf2" is the pico
# family's image (embedded/pico), dropped onto the BOOTSEL drive. A UF2 is
# provisioning-only: the release carries no OTA image for it.
EMBEDDED_IMAGE_FORMAT_BIN = "bin"
EMBEDDED_IMAGE_FORMAT_UF2 = "uf2"
EMBEDDED_RELEASE_FIRMWARE: dict[str, dict[str, str]] = {
    "esp32-s3": {"asset": "esp32-s3-generic", "flashSize": "8MB", "format": EMBEDDED_IMAGE_FORMAT_BIN},
    "esp32-c3": {"asset": "esp32-c3-generic", "flashSize": "4MB", "format": EMBEDDED_IMAGE_FORMAT_BIN},
    "esp32": {"asset": "esp32-generic", "flashSize": "4MB", "format": EMBEDDED_IMAGE_FORMAT_BIN},
    # One S31 image, the 16 MB layout (the ESP-Mosaico's flash): its generic.
    "esp32-s31": {"asset": "esp32-s31-generic", "flashSize": "16MB", "format": EMBEDDED_IMAGE_FORMAT_BIN},
    "pico-w": {"asset": "pico-w", "flashSize": "2MB", "format": EMBEDDED_IMAGE_FORMAT_UF2},
    "pico-2w": {"asset": "pico-2w", "flashSize": "4MB", "format": EMBEDDED_IMAGE_FORMAT_UF2},
}


def embedded_release_asset_names(image_format: str = EMBEDDED_IMAGE_FORMAT_BIN) -> list[str]:
    """Every release asset of one image format, generic ones first. The
    default is the ESP32 set — the only ones the flash profiles name, and the
    only ones with an OTA image beside them; "uf2" is the pico pair."""
    names = [
        release["asset"] for release in EMBEDDED_RELEASE_FIRMWARE.values() if release["format"] == image_format
    ]
    if image_format != EMBEDDED_IMAGE_FORMAT_BIN:
        return names
    for profile in EMBEDDED_FLASH_PROFILES.values():
        for asset in profile["releaseAssets"].values():
            if asset not in names:
                names.append(asset)
    return names


def embedded_release_firmware_for_frame(
    frame: Frame, published_assets: Optional[set[str]] = None
) -> Optional[dict[str, Any]]:
    """The release image to flash this frame with: the one built for its
    flash layout when the release publishes it, else the chip's generic image.

    ``published_assets`` is the set of provisioning platforms the current
    release actually carries (app/api/firmware_release.py). None means
    "unknown" (GitHub unreachable, or a caller with no listing) and resolves
    to the generic image, which every release since the flasher exists has
    shipped — the size-matched assets only started with docs/todo.md step 1,
    so an older release must keep flashing.
    """
    platform = embedded_platform_for_frame(frame)
    generic = EMBEDDED_RELEASE_FIRMWARE.get(platform)
    if generic is None:
        return None
    if generic["format"] != EMBEDDED_IMAGE_FORMAT_BIN:
        # One UF2 per chip, whatever the frame says about its flash size.
        return {**generic, "otaSupported": False}
    flash_size = embedded_flash_size_for_frame(frame)
    profile = EMBEDDED_FLASH_PROFILES[flash_size]
    asset = profile["releaseAssets"].get(platform)
    if asset and (asset == generic["asset"] or (published_assets is not None and asset in published_assets)):
        return {
            "asset": asset,
            "flashSize": flash_size,
            "format": generic["format"],
            "otaSupported": bool(profile["otaSupported"]),
        }
    generic_profile = EMBEDDED_FLASH_PROFILES[generic["flashSize"]]
    return {**generic, "otaSupported": bool(generic_profile["otaSupported"])}
# Memory guardrail (M4): the on-device renderer composites into a pixie canvas
# (frameos/src/embedded/embedded_runtime.nim `renderCanvas`), packs it to the
# selected panel format, and needs headroom for the Nim heap + QuickJS. The
# canvas is 4-bit grey (0.5 B/px) on a sixteen-grey panel (the 1872x1404
# reTerminal E1003), 8-bit luma (1 B/px) on another greyscale or
# black-and-white one, and 16-bit RGB 5/6/5 (2 B/px, stores dithered) on an
# LCD and on every colour e-paper, whatever the PSRAM (until 2026.11.13 a
# colour panel drew in RGBX where two of it fitted the module's PSRAM: the
# 800x480 boards). Keep the rule and the reserve in sync with
# fos_render_canvas_bits_per_pixel / FOS_RENDER_PSRAM_RESERVE in
# components/frameos_display (the firmware's boot-time fit check),
# sceneCanvasFormat in embedded_runtime.nim, and EmbeddedReserveBytes in
# frameos/src/frameos/utils/memory.nim.
EMBEDDED_RENDER_PSRAM_RESERVE_BYTES = 1536 * 1024
EMBEDDED_QUICKJS_HEAP_LIMIT_BYTES = 4 * 1024 * 1024
EMBEDDED_PREVIEW_SNAPSHOT_RESERVE_BYTES = 1024 * 1024
EMBEDDED_DISPLAY_STATE_BYTES = 80
EMBEDDED_RENDER_LOCAL = 0
EMBEDDED_RENDER_REMOTE = 1


def normalize_embedded_platform(platform: str | None) -> str:
    value = (platform or "").strip().lower()
    for key, spec in EMBEDDED_PLATFORMS.items():
        if value == key or value in spec["aliases"]:
            return key
    raise ValueError(f"Unsupported embedded platform: {value or '(empty)'}")


def embedded_platform_for_frame(frame: Frame) -> str:
    """Chip target for the frame. A hardware preset pins the platform (it is a
    physical property of the board); otherwise the frame's stored platform."""
    preset_key = embedded_hardware_preset_for_frame(frame)
    if preset_key:
        return normalize_embedded_platform(
            EMBEDDED_HARDWARE_PRESETS[preset_key].get("platform", SUPPORTED_EMBEDDED_PLATFORM)
        )
    for source in (frame.embedded, frame.device_config):
        if isinstance(source, dict) and source.get("platform"):
            return normalize_embedded_platform(str(source.get("platform")))
    return SUPPORTED_EMBEDDED_PLATFORM


def embedded_platform_spec_for_frame(frame: Frame) -> dict[str, Any]:
    return EMBEDDED_PLATFORMS[embedded_platform_for_frame(frame)]


def is_virtual_frame(frame: Frame) -> bool:
    """Backend-rendered frame with no hardware: assets and scene state live on
    the backend instead of a device."""
    if (frame.mode or "rpios") != "embedded":
        return False
    try:
        return embedded_platform_spec_for_frame(frame)["family"] == "virtual"
    except ValueError:
        return False


def _embedded_platform_or_default(frame: Frame) -> str:
    """The frame's chip target, tolerating malformed metadata (error paths)."""
    try:
        return embedded_platform_for_frame(frame)
    except ValueError:
        return SUPPORTED_EMBEDDED_PLATFORM


def embedded_max_gpio_for_frame(frame: Frame) -> int:
    return int(embedded_platform_spec_for_frame(frame)["maxGpio"])


def normalize_embedded_flash_size(value: object | None) -> str:
    if value is None or value == "":
        return EMBEDDED_DEFAULT_FLASH_SIZE
    if isinstance(value, bool):
        raise ValueError("Unsupported ESP32 flash size: boolean")
    if isinstance(value, (int, float)):
        normalized = f"{int(value)}MB"
    else:
        normalized = str(value).strip().upper().replace(" ", "")
        if normalized.isdigit():
            normalized = f"{normalized}MB"
        elif normalized.endswith("M") and not normalized.endswith("MB"):
            normalized = f"{normalized[:-1]}MB"
    if normalized in EMBEDDED_FLASH_PROFILES:
        return normalized
    supported = ", ".join(EMBEDDED_FLASH_PROFILES)
    raise ValueError(f"Unsupported ESP32 flash size: {value!r}. Supported sizes: {supported}.")


def embedded_flash_size_for_frame(frame: Frame) -> str:
    for source in (frame.embedded, frame.device_config):
        if isinstance(source, dict):
            for key in ("flashSize", "flash_size", "flashSizeMB", "flash_size_mb"):
                if key in source:
                    return normalize_embedded_flash_size(source.get(key))
    preset_key = embedded_hardware_preset_for_frame(frame)
    if preset_key:
        return normalize_embedded_flash_size(EMBEDDED_HARDWARE_PRESETS[preset_key]["flashSize"])
    platform = embedded_platform_for_frame(frame)
    if platform == "pico-w":
        return "2MB"
    if platform == "pico-2w":
        return "4MB"
    if platform == "esp32":
        # The WROOM-32 modules are 4MB; the generic classic image is built for it.
        return "4MB"
    return EMBEDDED_DEFAULT_FLASH_SIZE


def embedded_flash_profile_for_frame(frame: Frame) -> dict[str, Any]:
    profile = EMBEDDED_FLASH_PROFILES[embedded_flash_size_for_frame(frame)]
    if embedded_platform_spec_for_frame(frame)["family"] == "pico":
        # Only the size carries over: no ESP-IDF partition table, no OTA
        # slots, and none of the esp32 images built for that layout.
        return {**profile, "partitionTable": None, "otaSupported": False, "releaseAssets": {}}
    return profile


def embedded_ota_supported_for_frame(frame: Frame) -> bool:
    return bool(embedded_flash_profile_for_frame(frame)["otaSupported"])


def embedded_panel_for_device(device: str | None) -> str | None:
    """The firmware panel name for a device string, None when the firmware has no driver for it."""
    device = str(device or "")
    if device in EMBEDDED_DEVICE_PANELS:
        return EMBEDDED_DEVICE_PANELS[device]
    if device.startswith("waveshare."):
        panel = device.split(".", 1)[1]
        if panel in EMBEDDED_SUPPORTED_PANELS:
            return panel
    return None


def embedded_device_for_panel(panel: str | None) -> str | None:
    """The reverse of embedded_panel_for_device: the device string for a
    firmware panel name (what a board reports as its `panel`), None for
    "none" or a panel this backend has no driver for."""
    panel = str(panel or "").strip()
    if not panel or panel == "none":
        return None
    for device, device_panel in EMBEDDED_DEVICE_PANELS.items():
        if device_panel == panel:
            return device
    if panel in EMBEDDED_SUPPORTED_PANELS:
        return f"waveshare.{panel}"
    return None


def embedded_panel_for_frame(frame: Frame) -> str:
    """Map the frame's device string to a firmware panel name."""
    preset_key = embedded_hardware_preset_for_frame(frame)
    if preset_key and not frame.device:
        panel = embedded_panel_for_device(EMBEDDED_HARDWARE_PRESETS[preset_key]["device"])
        if panel:
            return panel
    return embedded_panel_for_device(frame.device) or "none"


def embedded_module_psram_bytes(frame: Frame) -> int:
    """PSRAM on the target module. Defaults to 8MB (current ESP32-S3 dev modules);
    override per-frame with ``device_config.psramMB`` / ``embedded.psramMB``."""
    for source in (frame.device_config, frame.embedded):
        if isinstance(source, dict):
            mb = source.get("psramMB", source.get("psram_mb"))
            if isinstance(mb, (int, float)) and not isinstance(mb, bool) and mb > 0:
                return int(mb * 1024 * 1024)
    preset_key = embedded_hardware_preset_for_frame(frame)
    if preset_key:
        return int(EMBEDDED_HARDWARE_PRESETS[preset_key]["psramMB"] * 1024 * 1024)
    return int(embedded_platform_spec_for_frame(frame)["defaultPsramMB"] * 1024 * 1024)


def embedded_render_mode_for_frame(frame: Frame) -> int:
    """Default render mode baked into the firmware image: local unless opted
    into remote/thin-client mode in device_config or embedded metadata.
    Platforms without local-render support (no PSRAM) are always remote."""
    if not embedded_platform_spec_for_frame(frame)["localRenderSupported"]:
        return EMBEDDED_RENDER_REMOTE
    # The EM32DX's thin client is the plane's by its name (docs/usb-disk.md).
    if frame.device in USB_DISK_THIN_DEVICES:
        return EMBEDDED_RENDER_REMOTE
    for source in (frame.device_config, frame.embedded):
        if isinstance(source, dict):
            value = source.get("renderMode", source.get("render_mode"))
            if isinstance(value, str):
                normalized = value.strip().lower().replace("-", "_")
                if normalized in {"remote", "thin_client", "thinclient", "backend"}:
                    return EMBEDDED_RENDER_REMOTE
                if normalized in {"local", "on_device", "ondevice"}:
                    return EMBEDDED_RENDER_LOCAL
            elif isinstance(value, int) and not isinstance(value, bool):
                return EMBEDDED_RENDER_REMOTE if value == EMBEDDED_RENDER_REMOTE else EMBEDDED_RENDER_LOCAL
    return EMBEDDED_RENDER_LOCAL


def is_thin_client_frame(frame: Frame) -> bool:
    """A physical board the backend renders for (/embedded/render). Like a
    virtual frame it keeps no scene state itself: the backend is the memory."""
    if (frame.mode or "rpios") != "embedded" or is_virtual_frame(frame):
        return False
    try:
        return embedded_render_mode_for_frame(frame) == EMBEDDED_RENDER_REMOTE
    except ValueError:
        return False


def embedded_device_config(frame: Frame) -> dict[str, Any]:
    return frame.device_config if isinstance(frame.device_config, dict) else {}


def normalize_embedded_hardware_preset(value: object | None) -> str:
    normalized = str(value or "").strip().replace("-", "_").replace(".", "_").lower()
    if normalized in {"", "custom", "none"}:
        return ""
    if normalized in EMBEDDED_HARDWARE_PRESETS:
        return normalized
    supported = ", ".join(["custom", *EMBEDDED_HARDWARE_PRESETS])
    raise ValueError(f"Unsupported ESP32 hardware preset: {value!r}. Supported presets: {supported}.")


def embedded_hardware_preset_for_frame(frame: Frame) -> str:
    for source in (frame.embedded, frame.device_config):
        if isinstance(source, dict):
            for key in ("hardwarePreset", "hardware_preset", "boardPreset", "board_preset"):
                if key in source:
                    return normalize_embedded_hardware_preset(source.get(key))
    return ""


# Preset keys that are user-editable afterwards (the frame's Power and GPIO
# sections): apply_embedded_hardware_preset fills them in only while they are
# unset under either spelling (device_config carries camelCase or snake_case,
# see _embedded_device_config_value).
EMBEDDED_PRESET_SEED_ONLY_KEYS = (
    ("batteryPin", "battery_pin"),
    ("batteryDivider", "battery_divider"),
    ("batteryEnablePin", "battery_enable_pin"),
    ("buzzerPin", "buzzer_pin"),
    ("buzzerToneHz", "buzzer_tone_hz"),
    ("voiceChat", "voice_chat"),
    ("touchBeep", "touch_beep"),
    ("clickSounds", "click_sounds"),
    ("micClkPin", "mic_clk_pin"),
    ("micDataPin", "mic_data_pin"),
    ("micPwrPin", "mic_pwr_pin"),
    ("ledPin", "led_pin"),
    ("ledType", "led_type"),
    ("deepSleepOnBattery", "deep_sleep_on_battery"),
    ("wakeCheckSeconds", "wake_check_seconds"),
    ("awakeAfterInputSeconds", "awake_after_input_seconds"),
)


def apply_embedded_hardware_preset(frame: Frame) -> str:
    preset_key = embedded_hardware_preset_for_frame(frame)
    if not preset_key:
        return ""
    preset = EMBEDDED_HARDWARE_PRESETS[preset_key]

    # A carrier board (`panelSelectable`) keeps the panel the frame names, one
    # with `panelChoices` a panel of that list; on every other board the
    # preset is the whole hardware.
    keeps_panel = frame.device in preset.get("panelChoices", ()) or (
        preset.get("panelSelectable") and embedded_panel_for_device(frame.device)
    )
    if not keeps_panel:
        frame.device = preset["device"]
    preset_gpio_buttons = preset.get("gpioButtons")
    if frame.gpio_buttons is None and isinstance(preset_gpio_buttons, list):
        frame.gpio_buttons = [dict(button) for button in preset_gpio_buttons]
    preset_event_map = preset.get("eventMap")
    if frame.event_map is None and isinstance(preset_event_map, list):
        frame.event_map = json.loads(json.dumps(preset_event_map))

    embedded = dict(frame.embedded or {})
    embedded["hardwarePreset"] = preset_key
    embedded["flashSize"] = preset["flashSize"]
    embedded["platform"] = normalize_embedded_platform(
        preset.get("platform", SUPPORTED_EMBEDDED_PLATFORM)
    )
    frame.embedded = embedded

    device_config = dict(embedded_device_config(frame))
    device_config["hardwarePreset"] = preset_key
    device_config["psramMB"] = preset["psramMB"]
    device_config["pins"] = dict(preset["pins"])
    sd_card_assets = preset.get("sdCardAssets")
    if isinstance(sd_card_assets, dict):
        device_config["sdCardAssets"] = {
            **sd_card_assets,
            "pins": dict(sd_card_assets["pins"]),
        }
    else:
        device_config.pop("sdCardAssets", None)
    # Battery wiring and the power policy the board ships with are seeds, not
    # overrides: the Power section (SPA and cloud) edits these keys, and this
    # runs again on every PATCH and before every build, so a value the user
    # already set has to survive — the same rule as gpio_buttons above.
    for key, snake_key in EMBEDDED_PRESET_SEED_ONLY_KEYS:
        if key in preset and device_config.get(key) is None and device_config.get(snake_key) is None:
            device_config[key] = preset[key]
    frame.device_config = device_config
    return preset_key


def seed_embedded_preset_rotation(frame: Frame) -> None:
    """A new frame on a board held at a rotation (the reTerminal Sticky,
    portrait) starts at it. Only at creation: `apply_embedded_hardware_preset`
    runs on every PATCH, and the rotation is the owner's after that."""
    preset_key = embedded_hardware_preset_for_frame(frame)
    rotate = EMBEDDED_HARDWARE_PRESETS.get(preset_key, {}).get("rotate") if preset_key else None
    if isinstance(rotate, int) and not frame.rotate:
        frame.rotate = rotate


EMBEDDED_SCALING_MODES = ("contain", "cover", "stretch", "center")


def embedded_scaling_mode_for_frame(frame: Frame) -> str:
    """The fallback fit sent to embedded devices. Default "cover" — what the
    embedded runtime always hardcoded — deliberately NOT the Pi's "contain"
    default, so the config path shipping does not change how existing
    embedded frames render. Unknown values fall back rather than reaching
    the device."""
    value = str(getattr(frame, "scaling_mode", None) or "").strip().lower()
    return value if value in EMBEDDED_SCALING_MODES else "cover"


def embedded_render_scale_for_frame(frame: Frame) -> float:
    """The frame's render scale for the device: a number in (0, 4], or 0 for
    automatic (the firmware works it out from its panel)."""
    return normalize_render_scale(getattr(frame, "render_scale", None))


def embedded_max_http_response_bytes_for_frame(frame: Frame) -> int:
    value = getattr(frame, "max_http_response_bytes", None)
    if not isinstance(value, int) or isinstance(value, bool) or value <= 0:
        return EMBEDDED_DEFAULT_MAX_HTTP_RESPONSE_BYTES
    if value == DEFAULT_MAX_HTTP_RESPONSE_BYTES:
        return EMBEDDED_DEFAULT_MAX_HTTP_RESPONSE_BYTES
    return value


def embedded_default_pins_for_panel(panel: str) -> dict[str, int]:
    if panel == "EPD_13in3e":
        return dict(EMBEDDED_13IN3E_DEFAULT_PINS)
    return dict(EMBEDDED_DEFAULT_PINS)


def embedded_default_pins_for_frame(frame: Frame) -> dict[str, int]:
    preset_key = embedded_hardware_preset_for_frame(frame)
    if preset_key:
        return dict(EMBEDDED_HARDWARE_PRESETS[preset_key]["pins"])
    if _embedded_platform_or_default(frame) == "esp32":
        return dict(EMBEDDED_CLASSIC_ESP32_DEFAULT_PINS)
    return embedded_default_pins_for_panel(embedded_panel_for_frame(frame))


def embedded_pins_for_frame(frame: Frame) -> dict[str, int]:
    pins = embedded_default_pins_for_frame(frame)
    raw_pins = embedded_device_config(frame).get("pins")
    if not isinstance(raw_pins, dict):
        return pins
    max_gpio = embedded_max_gpio_for_frame(frame)
    for key in EMBEDDED_PIN_KEYS:
        raw_value = raw_pins.get(key)
        if raw_value is None and key == "sck":
            raw_value = raw_pins.get("sclk")
        if isinstance(raw_value, int) and not isinstance(raw_value, bool) and -1 <= raw_value <= max_gpio:
            pins[key] = raw_value
    if embedded_platform_spec_for_frame(frame).get("family") == "pico":
        for key in EMBEDDED_PICO_EXTRA_PIN_KEYS:
            raw_value = raw_pins.get(key)
            # busy_bit is a bit of the shift register, not a GPIO.
            limit = 7 if key == "busy_bit" else max_gpio
            if isinstance(raw_value, int) and not isinstance(raw_value, bool) and -1 <= raw_value <= limit:
                pins[key] = raw_value
    return pins


def embedded_sd_card_assets_for_frame(frame: Frame) -> dict[str, Any]:
    device_config = embedded_device_config(frame)
    raw = device_config.get("sdCardAssets", device_config.get("sd_card_assets"))
    preset_key = embedded_hardware_preset_for_frame(frame)
    if not isinstance(raw, dict) and preset_key:
        raw = EMBEDDED_HARDWARE_PRESETS[preset_key].get("sdCardAssets")
    if not isinstance(raw, dict):
        raw = {}

    preset = str(raw.get("preset") or "custom").strip() or "custom"
    normalized_preset = preset.replace("-", "_").lower()
    pins = dict(
        EMBEDDED_SD_CARD_ASSETS_PRESET_PINS.get(
            normalized_preset,
            EMBEDDED_SD_CARD_ASSETS_DEFAULT_PINS,
        )
    )

    raw_pins = raw.get("pins")
    if not isinstance(raw_pins, dict):
        raw_pins = raw
    max_gpio = embedded_max_gpio_for_frame(frame)
    for key in EMBEDDED_SD_CARD_ASSETS_PIN_KEYS:
        raw_value = raw_pins.get(key)
        if isinstance(raw_value, int) and not isinstance(raw_value, bool) and -1 <= raw_value <= max_gpio:
            pins[key] = raw_value

    raw_frequency = raw.get("maxFrequencyKHz", raw.get("max_frequency_khz"))
    max_frequency_khz = EMBEDDED_SD_CARD_ASSETS_DEFAULT_MAX_FREQUENCY_KHZ
    if isinstance(raw_frequency, (int, float)) and not isinstance(raw_frequency, bool):
        max_frequency_khz = int(max(400, min(40_000, raw_frequency)))

    enabled = raw.get("enabled") is True
    # A socket needs its bus; without a chip select it is a 1-bit SD bus
    # (fos_assets_sd.c), which only an S3 has.
    sd_bus_keys: tuple[str, ...] = EMBEDDED_SD_CARD_ASSETS_BUS_PIN_KEYS
    if pins["cs"] < 0 and embedded_platform_for_frame(frame) == "esp32-s3":
        sd_bus_keys = tuple(key for key in sd_bus_keys if key != "cs")
    if enabled and any(pins[key] < 0 for key in sd_bus_keys):
        enabled = False

    return {
        "enabled": enabled,
        "preset": normalized_preset if normalized_preset in EMBEDDED_SD_CARD_ASSETS_PRESET_PINS else "custom",
        "mountPath": "/srv/assets",
        "pins": pins,
        "maxFrequencyKHz": max_frequency_khz,
    }


def embedded_pixel_format_for_panel(panel: str) -> int:
    return EMBEDDED_PANEL_FORMATS.get(panel, FOS_PIXEL_1BPP)


def embedded_buffer_size(width: int, height: int, pixel_format: int) -> int:
    if pixel_format in (FOS_PIXEL_1BPP,):
        return ((width + 7) // 8) * height
    if pixel_format in (FOS_PIXEL_DUAL_1BPP_RED, FOS_PIXEL_DUAL_1BPP_YELLOW):
        return ((width + 7) // 8) * height * 2
    if pixel_format in (FOS_PIXEL_2BPP_GRAY, FOS_PIXEL_2BPP_BWYR):
        return ((width + 3) // 4) * height
    if pixel_format in (FOS_PIXEL_4BPP_7COLOR, FOS_PIXEL_4BPP_SPECTRA6, FOS_PIXEL_4BPP_GRAY):
        return ((width + 1) // 2) * height
    if pixel_format == FOS_PIXEL_RGB565:
        return width * height * 2
    raise ValueError(f"Unsupported embedded pixel format: {pixel_format}")


def embedded_pixel_format_is_grey(pixel_format: int | None) -> bool:
    """The panel formats a luma canvas serves (fos_pixel_format_is_grey)."""
    return pixel_format in EMBEDDED_GREY_PIXEL_FORMATS


def embedded_render_canvas_bytes_per_pixel(
    width: int, height: int, psram_bytes: int, pixel_format: int | None = None
) -> float:
    """Bytes per pixel of the scene canvas (fos_render_canvas_bits_per_pixel):
    0.5 for a sixteen-grey panel, 1 (luma) for another grey or black-and-white
    panel format and 2 (RGB 5/6/5) for
    an RGB565 LCD, whose canvas is its own frame buffer, and 2 for a colour
    e-paper panel too (RGBX where it fitted until 2026.11.13), whatever the
    PSRAM: ``psram_bytes`` no longer decides."""
    if width <= 0 or height <= 0:
        return 0
    if pixel_format == FOS_PIXEL_4BPP_GRAY:
        return 0.5
    if embedded_pixel_format_is_grey(pixel_format):
        return 1
    return 2


def embedded_render_canvas_bytes(
    width: int, height: int, psram_bytes: int, pixel_format: int | None = None
) -> int:
    """fos_display_canvas_bytes: rows of whole bytes."""
    bytes_per_pixel = embedded_render_canvas_bytes_per_pixel(width, height, psram_bytes, pixel_format)
    return math.ceil(width * bytes_per_pixel) * height


def embedded_render_psram_bytes(
    width: int, height: int, pixel_format: int = FOS_PIXEL_1BPP, psram_bytes: int = 8 * 1024 * 1024
) -> int:
    """PSRAM the on-device renderer needs for a width×height panel on a module with
    ``psram_bytes`` of PSRAM (the canvas format depends on it)."""
    canvas = embedded_render_canvas_bytes(width, height, psram_bytes, pixel_format)
    packed = embedded_buffer_size(width, height, pixel_format)
    # An RGB LCD (the only FOS_PIXEL_RGB565 panel) scans three frame buffers
    # of its own; mirrors fos_display_render_psram_bytes in frameos_display.c.
    lcd_frame_buffers = 3 * packed if pixel_format == FOS_PIXEL_RGB565 else 0
    return canvas + packed + lcd_frame_buffers + EMBEDDED_RENDER_PSRAM_RESERVE_BYTES


def _parse_embedded_size(value: str) -> int:
    raw = value.strip()
    if not raw:
        return 0
    if raw.lower().startswith("0x"):
        return int(raw, 16)
    suffix = raw[-1:].upper()
    number = raw[:-1] if suffix in {"K", "M"} else raw
    multiplier = 1024 if suffix == "K" else 1024 * 1024 if suffix == "M" else 1
    return int(number, 10) * multiplier


def _embedded_partition_table_rows(table_name: str | None) -> list[dict[str, Any]]:
    rows: list[dict[str, Any]] = []
    if not table_name:  # pico family: no ESP-IDF partition table
        return rows
    table_path = EMBEDDED_PROJECT_DIR / table_name
    next_offset = 0
    if not table_path.is_file():
        return rows
    for line in table_path.read_text(encoding="utf-8").splitlines():
        stripped = line.strip()
        if not stripped or stripped.startswith("#"):
            continue
        parts = [part.strip() for part in stripped.split(",")]
        if len(parts) < 5:
            continue
        name, partition_type, subtype, offset_raw, size_raw = parts[:5]
        offset = _parse_embedded_size(offset_raw) if offset_raw else next_offset
        size = _parse_embedded_size(size_raw)
        rows.append({
            "name": name,
            "type": partition_type,
            "subtype": subtype,
            "offset": offset,
            "size": size,
            "end": offset + size,
        })
        next_offset = offset + size
    return rows


def _embedded_bmp_preview_bytes(width: int, height: int, pixel_format: int) -> int:
    if width <= 0 or height <= 0:
        return 0
    bit_count = 1 if pixel_format == FOS_PIXEL_1BPP else 4
    palette_entries = 2 if bit_count == 1 else 16
    row_stride = (((width * bit_count) + 31) // 32) * 4
    return 54 + palette_entries * 4 + row_stride * height


def _pixel_format_name(pixel_format: int) -> str:
    return {
        FOS_PIXEL_1BPP: "1bpp black/white",
        FOS_PIXEL_DUAL_1BPP_RED: "dual 1bpp black/red",
        FOS_PIXEL_DUAL_1BPP_YELLOW: "dual 1bpp black/yellow",
        FOS_PIXEL_2BPP_GRAY: "2bpp grayscale",
        FOS_PIXEL_2BPP_BWYR: "2bpp black/white/yellow/red",
        FOS_PIXEL_4BPP_7COLOR: "4bpp 7-color",
        FOS_PIXEL_4BPP_SPECTRA6: "4bpp Spectra 6",
        FOS_PIXEL_4BPP_GRAY: "4bpp grayscale",
    }.get(pixel_format, f"format {pixel_format}")


def embedded_firmware_layout_for_frame(frame: Frame) -> dict[str, Any]:
    """The board's flash layout (from the release image's partition table)
    and the on-device memory plan for its panel — what the deploy drawer
    draws. Byte counts of the image itself are not known here: the image is
    a release asset, not something this backend built."""
    flash_profile = embedded_flash_profile_for_frame(frame)

    partitions = [
        {
            "name": "bootloader",
            "type": "system",
            "subtype": "bootloader",
            "offset": 0,
            "size": 0x8000,
            "end": 0x8000,
            "usedBytes": None,
        },
        {
            "name": "partition_table",
            "type": "system",
            "subtype": "partition_table",
            "offset": 0x8000,
            "size": 0x1000,
            "end": 0x9000,
            "usedBytes": None,
        },
    ]
    if embedded_platform_spec_for_frame(frame)["family"] == "pico":
        # A UF2 is one flat image: nothing sits at the ESP32 bootloader and
        # partition-table offsets above, so there are no rows to draw.
        partitions = []
    app_slot_names = {"factory"} if not flash_profile["otaSupported"] else {"ota_0", "ota_1"}
    for partition in _embedded_partition_table_rows(flash_profile["partitionTable"]):
        if partition["name"] in app_slot_names:
            partition = {**partition, "appSlot": True, "usedBytes": None}
        partitions.append(partition)

    from app.drivers.devices import device_dimensions

    panel = embedded_panel_for_frame(frame)
    dims = device_dimensions(frame.device) or (0, 0)
    width, height = dims
    pixel_format = embedded_pixel_format_for_panel(panel)
    psram_bytes = embedded_module_psram_bytes(frame)
    canvas_bytes_per_pixel = embedded_render_canvas_bytes_per_pixel(width, height, psram_bytes, pixel_format)
    canvas_bytes = embedded_render_canvas_bytes(width, height, psram_bytes, pixel_format)
    packed_bytes = embedded_buffer_size(width, height, pixel_format) if width > 0 and height > 0 else 0
    render_mode = embedded_render_mode_for_frame(frame)
    render_working_bytes = (
        canvas_bytes + packed_bytes + EMBEDDED_RENDER_PSRAM_RESERVE_BYTES
        if render_mode == EMBEDDED_RENDER_LOCAL and panel != "none"
        else 0
    )
    preview_bmp_bytes = _embedded_bmp_preview_bytes(width, height, pixel_format)
    return {
        "flash": {
            "flashSize": flash_profile["flashSize"],
            "flashBytes": flash_profile["flashBytes"],
            "partitionTable": flash_profile["partitionTable"],
            "otaSupported": flash_profile["otaSupported"],
            "flashOffset": EMBEDDED_FLASH_OFFSET,
            "partitions": partitions,
        },
        "ram": {
            "psramBytes": psram_bytes,
            "panel": panel,
            "width": width,
            "height": height,
            "pixelFormat": pixel_format,
            "pixelFormatName": _pixel_format_name(pixel_format),
            "renderMode": "local" if render_mode == EMBEDDED_RENDER_LOCAL else "remote",
            # Historical key name: the canvas is RGBX, 16-bit RGB, luma or 4-bit grey, never RGBA.
            "rgbaBufferBytes": canvas_bytes,
            "canvasBufferBytes": canvas_bytes,
            "canvasBytesPerPixel": canvas_bytes_per_pixel,
            "packedBufferBytes": packed_bytes,
            "renderReserveBytes": EMBEDDED_RENDER_PSRAM_RESERVE_BYTES,
            "renderWorkingBytes": render_working_bytes,
            "quickJsHeapLimitBytes": EMBEDDED_QUICKJS_HEAP_LIMIT_BYTES,
            "previewSnapshotBytes": packed_bytes,
            "previewSnapshotReserveBytes": EMBEDDED_PREVIEW_SNAPSHOT_RESERVE_BYTES,
            "previewBmpBytes": preview_bmp_bytes,
            "displayStateBytes": EMBEDDED_DISPLAY_STATE_BYTES,
            "httpResponseLimitBytes": embedded_max_http_response_bytes_for_frame(frame),
        },
    }


def embedded_classic_esp32_picture_problem(frame: Frame) -> Optional[str]:
    """Why this classic ESP32 frame's panel has no room for its picture, or None."""
    if _embedded_platform_or_default(frame) != "esp32":
        return None
    panel = embedded_panel_for_frame(frame)
    if panel == "none":
        return None
    from app.drivers.devices import device_dimensions

    dims = device_dimensions(frame.device)
    if not dims:
        return None
    width, height = dims
    need = embedded_buffer_size(width, height, embedded_pixel_format_for_panel(panel))
    if need <= EMBEDDED_CLASSIC_ESP32_MAX_PICTURE_BYTES:
        return None
    return (
        f"Panel {panel} ({width}x{height}) needs a {need // 1000} KB picture, and a classic ESP32 holds "
        f"{EMBEDDED_CLASSIC_ESP32_MAX_PICTURE_BYTES // 1000} KB at most beside its Wi-Fi: it will not show "
        f"anything. Pick a smaller panel, or one with fewer colors, or an ESP32-S3 board."
    )


def check_embedded_panel_fits_memory(frame: Frame) -> None:
    """Refuse a panel that can't be rendered on-device within the module PSRAM.

    The firmware applies the same check at boot and falls back to thin-client
    mode; saying so in the provisioning plan gives the user a clear,
    actionable warning instead of a frame that silently never renders locally.
    """
    panel = embedded_panel_for_frame(frame)
    if panel == "none" or embedded_render_mode_for_frame(frame) == EMBEDDED_RENDER_REMOTE:
        return
    # A USB disk always fits: the firmware halves its picture until it does
    # (fos_usb_volume_fit, docs/usb-disk.md), which is the 8 MB board's way.
    if panel == "USB_DISK":
        return
    from app.drivers.devices import device_dimensions

    dims = device_dimensions(frame.device)
    if not dims:
        return
    width, height = dims
    have = embedded_module_psram_bytes(frame)
    need = embedded_render_psram_bytes(width, height, embedded_pixel_format_for_panel(panel), have)
    if need > have:
        raise ValueError(
            f"Panel {panel} ({width}x{height}) needs ~{need / (1024 * 1024):.1f} MB PSRAM to "
            f"render on-device but the target module has ~{have // (1024 * 1024)} MB. Pick a "
            f"smaller panel, a module with more PSRAM (set device_config.psramMB), or run the "
            f"frame in thin-client mode."
        )


def embedded_wifi_credentials(frame: Frame) -> tuple[str, str]:
    """Wi-Fi from the frame's network settings (same shape as the Pi flows)."""
    network = frame.network if isinstance(frame.network, dict) else {}
    ssid = str(network.get("wifiSSID") or "").strip()
    password = str(network.get("wifiPassword") or "")
    if "\n" in ssid or "\r" in ssid:
        raise ValueError("WiFi network cannot contain line breaks")
    if "\n" in password or "\r" in password:
        raise ValueError("WiFi password cannot contain line breaks")
    return ssid, password


def embedded_hostname_for_frame(frame: Frame) -> str:
    """Hostname baked into ESP32 firmware from frame_host.

    The UI stores user-facing hosts like "kitchen.local". ESP-IDF wants a DHCP
    hostname, not an mDNS name or IP literal, so strip common wrappers and keep
    it to a conservative 31-byte label.
    """
    raw = str(frame.frame_host or "").strip()
    if "://" in raw:
        raw = raw.split("://", 1)[1]
    raw = raw.split("/", 1)[0].split("?", 1)[0]
    if "@" in raw:
        raw = raw.rsplit("@", 1)[1]
    raw = raw.strip().lower()
    if raw.endswith(".local"):
        raw = raw[:-6]
    if raw.startswith("[") and "]" in raw:
        raw = ""
    elif raw.count(":") == 1:
        raw = raw.rsplit(":", 1)[0]
    if re.fullmatch(r"\d{1,3}(?:\.\d{1,3}){3}", raw):
        raw = ""

    hostname = re.sub(r"[^a-z0-9-]+", "-", raw)
    hostname = re.sub(r"-+", "-", hostname).strip("-")
    if not hostname:
        hostname = f"frame{int(frame.id)}" if getattr(frame, "id", None) else "frameos"
    return hostname[:31].rstrip("-") or "frameos"


def embedded_gpio_buttons_for_frame(frame: Frame) -> list[tuple[int, str]]:
    buttons: list[tuple[int, str]] = []
    raw_buttons = frame.gpio_buttons
    preset_key = embedded_hardware_preset_for_frame(frame)
    if raw_buttons is None and preset_key:
        raw_buttons = EMBEDDED_HARDWARE_PRESETS[preset_key].get("gpioButtons")
    # The chip's highest GPIO: 48 on the S3, 61 on the S31 (the ESP-Mosaico's
    # BOOT key), 21 on the C3.
    max_gpio = embedded_max_gpio_for_frame(frame)
    for raw_button in raw_buttons or []:
        if not isinstance(raw_button, dict):
            continue
        try:
            pin = int(raw_button.get("pin"))
        except (TypeError, ValueError):
            continue
        if pin < 0 or pin > max_gpio:
            continue
        label = str(raw_button.get("label") or f"Pin {pin}")
        # ":" separates pin from label and "," separates buttons in the USB
        # console's `set gpio_buttons` spec, so neither can be in a label.
        label = re.sub(r"[\s:,]+", " ", label).strip()
        buttons.append((pin, label[:31] or f"Pin {pin}"))
    return buttons[:8]


def embedded_gpio_buttons_config(frame: Frame) -> str:
    return "\n".join(f"{pin}:{label}" for pin, label in embedded_gpio_buttons_for_frame(frame))


def embedded_backend_url_for_frame(frame: Frame) -> str:
    """Where the device reaches this backend: what console provisioning sends
    as `set backend`. Empty when the frame has no server host yet."""
    return server_base_url(frame) or ""


def _embedded_device_config_value(frame: Frame, *keys: str) -> object:
    """First present of ``keys`` in the frame's device_config (camel or snake)."""
    device_config = embedded_device_config(frame)
    for key in keys:
        if key in device_config:
            return device_config[key]
    return None


# The USB disk's file name pattern and replug time when nothing says
# (embedded/esp32 usb_disk_panel.h), and the bounds the firmware keeps.
USB_DISK_FILE_DEFAULT = "frameos-{n}"
# What a USB disk's display shows a picture in (docs/usb-disk.md "Colors"):
# "rgb" any color, the picture as it is (a TV); "spectra6" the six inks of
# E Ink's Spectra 6, which FrameOS dithers it to.
USB_DISK_INKS = ("rgb", "spectra6")
# The EMDX network standby a board sets (emdx_standby, fos_mdc.h).
EMDX_STANDBY = ("keep", "off", "on")
USB_DISK_INKS_DEFAULT = "rgb"
USB_DISK_REPLUG_MS_DEFAULT = 1500
USB_DISK_NAME_FORBIDDEN = set('"*/:<>?\\|')


def usb_disk_name_ok(name: str) -> bool:
    """A folder or file name a FAT stick holds, as the firmware checks it
    (fos_usb_volume_name_ok): 1 to 63 bytes of printable ASCII, none of
    " * / : < > ? \\ |, not . or .., no space or dot at either end."""
    if not name or len(name) > 63 or name in {".", ".."}:
        return False
    if name[0] in " ." or name[-1] in " .":
        return False
    return all(32 <= ord(c) < 127 and c not in USB_DISK_NAME_FORBIDDEN for c in name)


def usb_disk_pattern_ok(pattern: str) -> bool:
    """A file name pattern the firmware takes (fos_usb_volume_pattern_ok):
    with each {n} ten digits, a valid name of at most 58 bytes."""
    if not pattern:
        return False
    name = pattern.replace("{n}", "4294967295")
    return len(name) + 5 < 64 and usb_disk_name_ok(name)


def embedded_usb_disk_settings(frame: Frame) -> dict[str, Any] | None:
    """A USB disk frame's stick (docs/usb-disk.md): its folder ("" the root;
    the device's own, SAMSUNG_E-Paper for an EMDX, unless device_config's
    usbFolder says), file name pattern, replug time, the picture's size (the
    display's own: the frame's, unturned) and the display's inks (the
    device's unless device_config's usbInks says). None for any other
    frame."""
    if frame.device not in USB_DISK_DEVICES:
        return None
    # Unset or empty is the device's own folder; "/" is the stick's root.
    folder = _embedded_device_config_value(frame, "usbFolder", "usb_folder")
    if not isinstance(folder, str) or not folder.strip():
        folder = USB_DISK_DEVICE_FOLDERS.get(frame.device or "", "")
    folder = "" if folder.strip() == "/" else folder.strip()
    if folder and not usb_disk_name_ok(folder):
        folder = USB_DISK_DEVICE_FOLDERS.get(frame.device or "", "")
    file = _embedded_device_config_value(frame, "usbFile", "usb_file")
    if not isinstance(file, str) or not usb_disk_pattern_ok(file.strip()):
        file = USB_DISK_FILE_DEFAULT
    replug = _embedded_device_config_value(frame, "usbReplugMs", "usb_replug_ms")
    if not isinstance(replug, int) or isinstance(replug, bool) or not 0 <= replug <= 60000:
        replug = USB_DISK_REPLUG_MS_DEFAULT
    from app.drivers.devices import device_dimensions

    dims = device_dimensions(frame.device) or (1920, 1080)
    width = frame.width if isinstance(frame.width, int) and 64 <= frame.width <= 8192 else dims[0]
    height = frame.height if isinstance(frame.height, int) and 64 <= frame.height <= 8192 else dims[1]
    inks = _embedded_device_config_value(frame, "usbInks", "usb_inks")
    if not isinstance(inks, str) or inks.strip() not in USB_DISK_INKS:
        inks = USB_DISK_DEVICE_INKS.get(frame.device or "", USB_DISK_INKS_DEFAULT)
    return {
        "folder": folder,
        "file": file.strip(),
        "replugMs": replug,
        "width": width,
        "height": height,
        "inks": inks.strip(),
        **embedded_emdx_settings(frame),
    }


def emdx_host_ok(host: str) -> bool:
    """An EMDX's address as the firmware takes it (fos_mdc_host_ok): an IPv4
    address or a host name, 1 to 63 of letters, digits, dots and dashes, no
    port."""
    return bool(re.fullmatch(r"[A-Za-z0-9][A-Za-z0-9.-]{0,62}", host))


def emdx_pin_ok(pin: str) -> bool:
    """An EMDX's PIN as the firmware takes it (fos_mdc_pin_ok): 1 to 16 digits."""
    return bool(re.fullmatch(r"[0-9]{1,16}", pin))


def embedded_emdx_settings(frame: Frame) -> dict[str, Any]:
    """A USB disk board's Samsung EMDX on the network (docs/usb-disk.md "The
    display on the network"): how the pictures go (`network` for the
    em32dx_net devices), and the display it reads for its battery and sets
    to a network standby, from device_config's emdxHost and emdxPin (the
    Linux driver's keys) and emdxStandby. An EMDX device's standby is `off`
    unless it says otherwise: the board reaches the display while it is
    awake (it powers the board's USB port), and a display whose Wi-Fi stays
    up as it sleeps spends its battery on it. Empty for any other frame."""
    if frame.device not in USB_DISK_DEVICES:
        return {}
    via = "network" if frame.device in USB_DISK_NETWORK_DEVICES else "usb"
    host = _embedded_device_config_value(frame, "emdxHost", "emdx_host")
    host = host.strip() if isinstance(host, str) and emdx_host_ok(host.strip()) else ""
    pin = _embedded_device_config_value(frame, "emdxPin", "emdx_pin")
    pin = str(pin).strip() if isinstance(pin, (str, int)) and not isinstance(pin, bool) else ""
    pin = pin if emdx_pin_ok(pin) else ""
    standby = _embedded_device_config_value(frame, "emdxStandby", "emdx_standby")
    if not isinstance(standby, str) or standby.strip() not in EMDX_STANDBY:
        standby = "off" if frame.device in USB_DISK_EMDX_DEVICES else "keep"
    return {"pictureVia": via, "emdxHost": host, "emdxPin": pin, "emdxStandby": standby.strip()}


def _provisioning_setting(key: str, value: object, secret: bool = False) -> dict[str, Any]:
    return {"key": key, "value": str(value), "secret": secret}


def embedded_provisioning_plan(frame: Frame, published_assets: Optional[set[str]] = None) -> dict[str, Any]:
    """What the published firmware has to be told to become this frame.

    All panel drivers are compiled into every release image
    (embedded/esp32/main/fos_defaults.h) and every per-frame value has a
    `set` key on the device's USB console (cmd_set in fos_console.c), so the
    stock release image plus this command list is the frame — the shape the
    cloud's enrollment flasher has always used
    (cloud-frontend/src/components/Esp32CloudFlasher.tsx). The two things a
    console line cannot carry, the frame's own HTTPS certificate and key,
    reach the device through its first settings pull instead
    (app/api/embedded_device.py, ``embedded_frame_settings``).

    ``settings`` are `usb_api set <key> <value>` pairs IN ORDER: `hardware`
    first because a preset applies a whole board bundle (panel, EPD wiring,
    buttons, TF socket, battery sensing) that this frame's own values must be
    able to override.

    ``blockers`` are reasons the frame cannot be provisioned at all (no
    backend to talk to, no published image for the chip). ``warnings`` are
    differences the user should know about but that still leave a working
    frame.

    ``published_assets`` — which provisioning images the current release
    carries — picks the image built for this frame's flash layout over the
    generic one (embedded_release_firmware_for_frame).
    """
    platform = embedded_platform_for_frame(frame)
    release = embedded_release_firmware_for_frame(frame, published_assets)
    blockers: list[str] = []
    warnings: list[str] = []
    settings: list[dict[str, Any]] = []

    if release is None:
        label = embedded_platform_spec_for_frame(frame)["label"]
        blockers.append(f"FrameOS publishes no generic {label} firmware image, so there is nothing to provision.")

    preset = embedded_hardware_preset_for_frame(frame)
    if preset:
        settings.append(_provisioning_setting("hardware", preset))

    panel = embedded_panel_for_frame(frame)
    if panel == "none":
        warnings.append(
            "This frame has no e-paper panel selected, so the board will come up without a display driver."
        )
    else:
        settings.append(_provisioning_setting("panel", panel))
        try:
            check_embedded_panel_fits_memory(frame)
        except ValueError as exc:
            warnings.append(f"{exc} Until then the board renders as a thin client.")
        classic_problem = embedded_classic_esp32_picture_problem(frame)
        if classic_problem:
            warnings.append(classic_problem)

    pins = embedded_pins_for_frame(frame)
    pin_keys = EMBEDDED_PIN_KEYS + tuple(key for key in EMBEDDED_PICO_EXTRA_PIN_KEYS if key in pins)
    settings.append(_provisioning_setting("pins", ",".join(f"{key}={pins[key]}" for key in pin_keys)))

    # The console takes the newline-separated button spec with commas instead.
    buttons = embedded_gpio_buttons_config(frame).replace("\n", ",")
    if buttons:
        settings.append(_provisioning_setting("gpio_buttons", buttons))
    elif preset and EMBEDDED_HARDWARE_PRESETS[preset].get("gpioButtons"):
        # `set gpio_buttons ""` is not a thing — the console's argument parser
        # rejects an empty value — so the preset's buttons stay wired.
        warnings.append(
            f"This frame defines no buttons, but the {preset} preset does; the device keeps the preset's buttons."
        )

    backend_url = embedded_backend_url_for_frame(frame)
    if backend_url:
        settings.append(_provisioning_setting("backend", backend_url))
    else:
        blockers.append("This frame has no server host set, so the device would have no backend to talk to.")

    api_key = str(frame.server_api_key or "")
    if api_key:
        settings.append(_provisioning_setting("api_key", api_key, secret=True))
    else:
        blockers.append("This frame has no API key, so the device could not authenticate against this backend.")

    settings.append(_provisioning_setting("frame_id", int(frame.id)))
    if frame.frame_host:
        settings.append(_provisioning_setting("hostname", embedded_hostname_for_frame(frame)))
    settings.append(_provisioning_setting(
        "render_mode",
        "remote" if embedded_render_mode_for_frame(frame) == EMBEDDED_RENDER_REMOTE else "local",
    ))
    settings.append(_provisioning_setting("rotate", int(frame.rotate or 0) % 360))
    settings.append(_provisioning_setting("scaling_mode", embedded_scaling_mode_for_frame(frame)))
    # Only a scale the owner chose: automatic is the firmware's default, and
    # a release image from before the key would refuse it (the settings poll
    # carries it either way).
    render_scale = embedded_render_scale_for_frame(frame)
    if render_scale > 0:
        settings.append(_provisioning_setting("render_scale", f"{render_scale:g}"))
    # Only when turned off: on is the firmware's default, and a release image
    # from before the key would refuse it (the settings poll carries it).
    if frame.frame_settings_on_screen is False:
        settings.append(_provisioning_setting("frame_settings_on_screen", 0))
    settings.append(_provisioning_setting("server_send_logs", 1 if frame.server_send_logs is not False else 0))
    max_http = embedded_max_http_response_bytes_for_frame(frame)
    if max_http != EMBEDDED_DEFAULT_MAX_HTTP_RESPONSE_BYTES:
        settings.append(_provisioning_setting("max_http_response_bytes", max_http))

    # The device's own web UI login. Every embedded frame gets a generated
    # one (ensure_embedded_frame_defaults); the credentials go first and the
    # switch last, because the console refuses to enable it without both.
    admin_auth = normalize_frame_admin_auth(frame.frame_admin_auth)
    if admin_auth["user"] and admin_auth["pass"]:
        settings.append(_provisioning_setting("admin_user", admin_auth["user"]))
        settings.append(_provisioning_setting("admin_pass", admin_auth["pass"], secret=True))
    settings.append(_provisioning_setting(
        "admin_auth", 1 if admin_auth["enabled"] and admin_auth["user"] and admin_auth["pass"] else 0
    ))

    sd_card_assets = embedded_sd_card_assets_for_frame(frame)
    if sd_card_assets["enabled"]:
        sd_pins = sd_card_assets["pins"]
        # The slot's power and detect pins ride the spec only when wired, so a
        # board without them provisions with the four-pin spec older firmware
        # parses.
        settings.append(_provisioning_setting(
            "assets_sd_pins",
            ",".join(
                f"{key}={sd_pins[key]}"
                for key in EMBEDDED_SD_CARD_ASSETS_PIN_KEYS
                if key in EMBEDDED_SD_CARD_ASSETS_BUS_PIN_KEYS or sd_pins[key] >= 0
            ),
        ))
        settings.append(_provisioning_setting("assets_sd_freq", sd_card_assets["maxFrequencyKHz"]))
    # Sent either way: a hardware preset enables the socket it knows about, and
    # a frame that turned SD assets off must be able to turn it back off.
    settings.append(_provisioning_setting("assets_sd", 1 if sd_card_assets["enabled"] else 0))

    deep_sleep = _embedded_device_config_value(frame, "deepSleep", "deep_sleep")
    if isinstance(deep_sleep, bool):
        settings.append(_provisioning_setting("deep_sleep", 1 if deep_sleep else 0))
    deep_sleep_on_battery = _embedded_device_config_value(frame, "deepSleepOnBattery", "deep_sleep_on_battery")
    if isinstance(deep_sleep_on_battery, bool):
        settings.append(_provisioning_setting("deep_sleep_on_battery", 1 if deep_sleep_on_battery else 0))
    wake_schedule = _embedded_device_config_value(frame, "wakeSchedule", "wake_schedule")
    if isinstance(wake_schedule, bool):
        settings.append(_provisioning_setting("wake_schedule", 1 if wake_schedule else 0))
    voice_chat = _embedded_device_config_value(frame, "voiceChat", "voice_chat")
    if isinstance(voice_chat, bool):
        settings.append(_provisioning_setting("voice_chat", 1 if voice_chat else 0))
    touch_beep = _embedded_device_config_value(frame, "touchBeep", "touch_beep")
    if isinstance(touch_beep, bool):
        settings.append(_provisioning_setting("touch_beep", 1 if touch_beep else 0))
    click_sounds = _embedded_device_config_value(frame, "clickSounds", "click_sounds")
    if isinstance(click_sounds, str) and click_sounds in EMBEDDED_CLICK_SOUNDS:
        settings.append(_provisioning_setting("click_sounds", click_sounds))
    # The frame's volume and mute (docs/audio.md), present-only.
    volume = normalize_volume(_embedded_device_config_value(frame, "volume"))
    if volume is not None:
        settings.append(_provisioning_setting("volume", volume))
    muted = _embedded_device_config_value(frame, "muted")
    if isinstance(muted, bool):
        settings.append(_provisioning_setting("muted", 1 if muted else 0))
    # The microphone's switch and gain (docs/audio.md "Inputs"), present-only.
    microphone_off = _embedded_device_config_value(frame, "microphoneOff", "microphone_off")
    if isinstance(microphone_off, bool):
        settings.append(_provisioning_setting("microphone_off", 1 if microphone_off else 0))
    input_gain = device_config_input_gain(embedded_device_config(frame))
    if input_gain is not None:
        settings.append(_provisioning_setting("input_gain", input_gain))
    auto_rotate = _embedded_device_config_value(frame, "autoRotate", "auto_rotate")
    if isinstance(auto_rotate, bool):
        settings.append(_provisioning_setting("auto_rotate", 1 if auto_rotate else 0))
    usb_disk = embedded_usb_disk_settings(frame)
    if usb_disk is not None:
        # The console's root is "/" (a `set` takes no empty value).
        settings.append(_provisioning_setting("usb_folder", usb_disk["folder"] or "/"))
        settings.append(_provisioning_setting("usb_file", usb_disk["file"]))
        settings.append(_provisioning_setting("usb_replug", usb_disk["replugMs"]))
        settings.append(_provisioning_setting("usb_width", usb_disk["width"]))
        settings.append(_provisioning_setting("usb_height", usb_disk["height"]))
        settings.append(_provisioning_setting("usb_inks", usb_disk["inks"]))
        settings.append(_provisioning_setting("picture_via", usb_disk["pictureVia"]))
        settings.append(_provisioning_setting("emdx_standby", usb_disk["emdxStandby"]))
        # A `set` takes no empty value: unset is the board's own nothing.
        if usb_disk["emdxHost"]:
            settings.append(_provisioning_setting("emdx_host", usb_disk["emdxHost"]))
        if usb_disk["emdxPin"]:
            settings.append(_provisioning_setting("emdx_pin", usb_disk["emdxPin"], secret=True))
    cpu_mode = _embedded_device_config_value(frame, "cpuMode", "cpu_mode")
    if isinstance(cpu_mode, str) and cpu_mode in EMBEDDED_CPU_MODES:
        settings.append(_provisioning_setting("cpu_mode", cpu_mode))
    # The experimental e-paper waveform (docs/epaper-waveforms.md), present-only.
    epaper_waveform = _embedded_device_config_value(frame, "epaperWaveform", "epaper_waveform")
    if isinstance(epaper_waveform, str) and epaper_waveform in EPAPER_WAVEFORM_IDS:
        settings.append(_provisioning_setting("epaper_waveform", epaper_waveform))
    # That waveform's options, only a text there is: the console's `set` takes
    # no empty value, and the settings pull tells a board of an emptied one.
    epaper_waveform_options = device_config_epaper_waveform_options(embedded_device_config(frame))
    if epaper_waveform_options:
        settings.append(_provisioning_setting("epaper_waveform_options", epaper_waveform_options))
    wake_check_seconds = _embedded_device_config_value(frame, "wakeCheckSeconds", "wake_check_seconds")
    if isinstance(wake_check_seconds, int) and not isinstance(wake_check_seconds, bool):
        settings.append(_provisioning_setting("wake_check", max(0, wake_check_seconds)))
    awake_after_input = _embedded_device_config_value(frame, "awakeAfterInputSeconds", "awake_after_input_seconds")
    if isinstance(awake_after_input, int) and not isinstance(awake_after_input, bool):
        settings.append(_provisioning_setting("awake_input", max(0, awake_after_input)))
    sleep_mark = _embedded_device_config_value(frame, "sleepMark", "sleep_mark")
    if isinstance(sleep_mark, bool):
        settings.append(_provisioning_setting("sleep_mark", 1 if sleep_mark else 0))
    # The 7.5" B's black-and-white partial refresh.
    partial_refresh = _embedded_device_config_value(frame, "partialRefresh", "partial_refresh")
    if isinstance(partial_refresh, str) and partial_refresh in EMBEDDED_PARTIAL_REFRESH:
        settings.append(_provisioning_setting("partial_refresh", partial_refresh))
    # The glass's brightness and its idle dim, where the display can set it.
    for console_key, camel, snake, low, high in (
        ("brightness", "brightness", "brightness", 5, 100),
        ("dim_after", "dimAfterSeconds", "dim_after_seconds", 0, 86400),
        ("dim_brightness", "dimBrightness", "dim_brightness", 0, 100),
        ("dim_render", "dimRenderSeconds", "dim_render_seconds", 0, 3600),
    ):
        level = _embedded_device_config_value(frame, camel, snake)
        if isinstance(level, int) and not isinstance(level, bool):
            settings.append(_provisioning_setting(console_key, min(high, max(low, level))))
    battery_pin = _embedded_device_config_value(frame, "batteryPin", "battery_pin")
    if isinstance(battery_pin, int) and not isinstance(battery_pin, bool):
        settings.append(_provisioning_setting("battery_pin", battery_pin))
    battery_divider = _embedded_device_config_value(frame, "batteryDivider", "battery_divider")
    if isinstance(battery_divider, (int, float)) and not isinstance(battery_divider, bool):
        settings.append(_provisioning_setting("battery_divider", float(battery_divider)))
    battery_enable_pin = _embedded_device_config_value(frame, "batteryEnablePin", "battery_enable_pin")
    if isinstance(battery_enable_pin, int) and not isinstance(battery_enable_pin, bool):
        settings.append(_provisioning_setting("battery_enable_pin", battery_enable_pin))
    buzzer_pin = _embedded_device_config_value(frame, "buzzerPin", "buzzer_pin")
    if isinstance(buzzer_pin, int) and not isinstance(buzzer_pin, bool):
        settings.append(_provisioning_setting("buzzer_pin", buzzer_pin))
    buzzer_tone_hz = _embedded_device_config_value(frame, "buzzerToneHz", "buzzer_tone_hz")
    if isinstance(buzzer_tone_hz, int) and not isinstance(buzzer_tone_hz, bool):
        settings.append(_provisioning_setting("buzzer_tone_hz", buzzer_tone_hz))
    # The status LED that follows the buzzer (fos_led.c): its GPIO and kind.
    led_pin = _embedded_device_config_value(frame, "ledPin", "led_pin")
    if isinstance(led_pin, int) and not isinstance(led_pin, bool):
        settings.append(_provisioning_setting("led_pin", led_pin))
    led_type = _embedded_device_config_value(frame, "ledType", "led_type")
    if isinstance(led_type, str) and led_type in EMBEDDED_LED_TYPES:
        settings.append(_provisioning_setting("led_type", led_type))
    # The PDM microphone's pins travel as the console's one `mic_pins` spec
    # (docs/voice-chat.md); the parser keeps a pin the spec leaves out, so
    # only the pins the backend holds are named.
    mic_spec = ",".join(
        f"{name}={value}"
        for name, value in (
            ("clk", _embedded_device_config_value(frame, "micClkPin", "mic_clk_pin")),
            ("data", _embedded_device_config_value(frame, "micDataPin", "mic_data_pin")),
            ("pwr", _embedded_device_config_value(frame, "micPwrPin", "mic_pwr_pin")),
        )
        if isinstance(value, int) and not isinstance(value, bool)
    )
    if mic_spec:
        settings.append(_provisioning_setting("mic_pins", mic_spec))

    # The frame's own certificate is not a console value: it rides the first
    # settings pull once the board is on Wi-Fi and talking to this backend.
    https_proxy = normalize_https_proxy(frame.https_proxy)
    if https_proxy.get("enable"):
        warnings.append(
            "HTTPS on the frame turns on after its first settings sync with this backend, "
            "which delivers the certificate and key; the board answers over plain HTTP until then."
        )

    # Both are about ESP32 partition layouts; a UF2 has neither a layout to
    # mismatch nor an OTA slot to be missing.
    if release is not None and release["format"] == EMBEDDED_IMAGE_FORMAT_BIN:
        frame_flash_size = embedded_flash_size_for_frame(frame)
        if frame_flash_size != release["flashSize"]:
            warnings.append(
                f"The published image uses the {release['flashSize']} partition layout; this frame is configured "
                f"for {frame_flash_size} flash, so the rest of the chip stays unused."
            )
        if embedded_ota_supported_for_frame(frame) and not release["otaSupported"]:
            warnings.append(
                "The published image has no OTA slot, so future firmware updates need the USB cable again."
            )

    wifi_ssid, wifi_password = embedded_wifi_credentials(frame)
    if not wifi_ssid:
        warnings.append(
            "This frame has no Wi-Fi network configured, so the board starts its setup portal instead of connecting."
        )

    return {
        "supported": not blockers,
        "platform": platform,
        "releasePlatform": release["asset"] if release else None,
        "releaseFlashSize": release["flashSize"] if release else None,
        # "bin" = esptool-flash the merged image; "uf2" = drop it on the
        # BOOTSEL drive. Either way the console settings below follow.
        "releaseFormat": release["format"] if release else None,
        "blockers": blockers,
        "warnings": warnings,
        "settings": settings,
        "wifi": {"ssid": wifi_ssid, "password": wifi_password} if wifi_ssid else None,
    }


def ensure_embedded_frame_defaults(frame: Frame, platform: str | None = None) -> None:
    normalized_platform = normalize_embedded_platform(
        platform or (frame.embedded or {}).get("platform") or SUPPORTED_EMBEDDED_PLATFORM
    )

    frame.mode = "embedded"
    if apply_embedded_hardware_preset(frame):
        # The preset knows the board's chip; it overrides a caller-supplied platform.
        normalized_platform = embedded_platform_for_frame(frame)
    if EMBEDDED_PLATFORMS[normalized_platform]["family"] == "virtual":
        # Nothing must ever try to reach a virtual frame over the network.
        frame.frame_host = ""
    elif not frame.frame_host:
        frame.frame_host = f"frame{frame.id}.local" if frame.id else "frame.local"
    if not frame.frame_port or frame.frame_port == 8787:
        frame.frame_port = 80

    # No SSH or agent on a microcontroller. HTTPS uses the same frame
    # certificate model as Pi frames, served natively by ESP-IDF (the Linux
    # runtime serves it natively too, with OpenSSL). The Pico's server has no
    # TLS listener (embedded/pico/README.md "TLS"): with HTTPS on, every call
    # the backend makes to it would go to a port nothing answers.
    frame.https_proxy = normalize_https_proxy(frame.https_proxy)
    if EMBEDDED_PLATFORMS[normalized_platform]["family"] == "pico" and frame.https_proxy.get("enable"):
        frame.https_proxy = {**frame.https_proxy, "enable": False}
    agent = dict(frame.agent or {})
    agent["agentEnabled"] = False
    agent["agentRunCommands"] = False
    agent["deployWithAgent"] = False
    frame.agent = agent
    frame.log_to_file = None

    raw_admin_auth = frame.frame_admin_auth if isinstance(frame.frame_admin_auth, dict) else {}
    admin_auth = normalize_frame_admin_auth(raw_admin_auth)
    should_generate_admin_auth = not raw_admin_auth or (
        admin_auth["enabled"] and (not admin_auth["user"] or not admin_auth["pass"])
    )
    if should_generate_admin_auth:
        frame.frame_admin_auth = {
            "enabled": True,
            "user": admin_auth["user"] or "admin",
            "pass": admin_auth["pass"] or secure_token(24),
        }

    embedded = dict(frame.embedded or {})
    embedded["platform"] = normalized_platform
    embedded["flashSize"] = embedded_flash_size_for_frame(frame)
    frame.embedded = embedded

    # The device authenticates its render/OTA pulls with the server API key
    if not frame.server_api_key:
        frame.server_api_key = secure_token(32)
    if not frame.device or frame.device == "web_only":
        if EMBEDDED_PLATFORMS[normalized_platform]["family"] == "virtual":
            frame.device = "virtual"
        else:
            frame.device = f"waveshare.{EMBEDDED_DEFAULT_PANEL}"

    frame.max_http_response_bytes = embedded_max_http_response_bytes_for_frame(frame)

    device_config = dict(embedded_device_config(frame))
    if EMBEDDED_PLATFORMS[normalized_platform]["family"] == "virtual" and not device_config.get("viewToken"):
        # View-only credential for the image/page URLs — deliberately not the
        # server_api_key, so a shared kiosk URL grants nothing but the picture
        # and can be rotated without touching the device identity.
        device_config["viewToken"] = secure_token(32)
    device_config["pins"] = embedded_pins_for_frame(frame)
    if "sdCardAssets" in device_config or "sd_card_assets" in device_config:
        device_config.pop("sd_card_assets", None)
        device_config["sdCardAssets"] = embedded_sd_card_assets_for_frame(frame)
    frame.device_config = device_config


async def _request_embedded_firmware_update_direct(db: Session, redis: Redis, frame: Frame) -> dict[str, Any]:
    """The push for firmware from before the command queue (fos_commands.c,
    2026.10.5): `POST /api/action/ota` on the board, which has to be awake.
    Answers in the queue outcome's shape, applied or failed, never queued."""
    await log(db, redis, int(frame.id), "stdout", "Asking the frame to check for a firmware update")
    try:
        status, body, headers = await _fetch_frame_http_bytes(
            frame,
            redis,
            path="/api/action/ota",
            method="POST",
        )
    except Exception as exc:
        error = str(exc)
        await log(db, redis, int(frame.id), "stderr", f"Failed to request the firmware update: {error}")
        raise ValueError(error)
    if status != 200:
        detail = body.decode("utf-8", errors="replace").strip()
        if len(detail) > 240:
            detail = f"{detail[:240]}..."
        error = f"HTTP {status}: {detail or 'no response body'}"
        await log(db, redis, int(frame.id), "stderr", f"Failed to request the firmware update: {error}")
        raise ValueError(error)
    await log(db, redis, int(frame.id), "stdout", "Firmware update check requested; the frame reboots into its updater")
    device: Any = body.decode("utf-8", errors="replace")
    if headers.get("content-type", "").startswith("application/json"):
        try:
            device = json.loads(body.decode("utf-8", errors="replace"))
        except ValueError:
            pass
    return {"status": "applied", "applied": True, "error": None, "command": None, "device": device}


async def request_embedded_firmware_update(
    db: Session, redis: Redis, frame: Frame, *, wait_seconds: float = 5.0
) -> dict[str, Any]:
    """Ask a backend-managed board to check this backend's OTA manifest.

    Queued as `notify_update_available` on the frame's command queue
    (app/utils/frame_commands.py): an awake frame takes it within a second,
    a deep-sleeping one on its next check-in, and the queue says which until
    then. The device reboots into its early updater, fetches
    ``/embedded/ota/manifest`` (app/api/embedded_device.py — the release
    manifest, relayed), and installs the release app image for its flash
    layout if the version differs, verifying the release signature first.
    Progress arrives as ``ota:backend`` log lines. The backend holds no image
    and no key: the release is the only thing it can offer.

    Returns the queue outcome (app/utils/embedded_commands.command_outcome):
    `applied` once the frame acked the check, `queued` while it waits.
    """
    from app.utils.embedded_commands import embedded_frame_pulls_commands, queue_embedded_command

    frame = get_fresh_frame(db, int(frame.id)) or frame
    if not embedded_ota_supported_for_frame(frame):
        raise ValueError("OTA updates are not available for the selected ESP32 flash size")
    if not embedded_frame_pulls_commands(frame):
        return await _request_embedded_firmware_update_direct(db, redis, frame)
    release = embedded_release_firmware_for_frame(frame)
    detail = str(release.get("version")) if isinstance(release, dict) and release.get("version") else None
    outcome = await queue_embedded_command(
        db,
        redis,
        frame,
        "notify_update_available",
        detail=detail,
        wait_seconds=wait_seconds,
        log_line="Asking the frame to check for a firmware update",
    )
    if outcome["status"] == "failed":
        error = f"the frame refused the update check: {outcome.get('error')}"
        await log(db, redis, int(frame.id), "stderr", f"Failed to request the firmware update: {error}")
        raise ValueError(error)
    if outcome["applied"]:
        await log(db, redis, int(frame.id), "stdout",
                  "Firmware update check requested; the frame reboots into its updater")
    else:
        await log(db, redis, int(frame.id), "stdout",
                  "Firmware update queued; the frame checks for it on its next check-in")
    return outcome
