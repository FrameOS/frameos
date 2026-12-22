from __future__ import annotations

from dataclasses import replace
from typing import TYPE_CHECKING

from app.drivers.drivers import Driver, DRIVERS
from app.drivers.waveshare import (
    BOOT_CONFIG_LINES_BY_VARIANT,
    BOOT_CONFIG_SPI_VARIANTS,
    NO_SPI_VARIANTS,
    convert_waveshare_source,
    get_variant_keys,
)

if TYPE_CHECKING:
    from app.models.frame import Frame

INKY_NATIVE_DEVICES = {
    "pimoroni.inky_impression_7_3",
    "pimoroni.inky_impression_7_color",
    "pimoroni.inky_impression_5_7",
    "pimoroni.inky_impression_5_7_color",
    "pimoroni.inky_impression_4_7_color",
    "pimoroni.inky_impression_4",
    "pimoroni.inky_impression_4_2025",
    "pimoroni.inky_impression_4_spectra6",
    "pimoroni.inky_impression_7",
    "pimoroni.inky_impression_7_2025",
    "pimoroni.inky_impression_13",
    "pimoroni.inky_impression_13_2025",
    "pimoroni.inky_phat_4",
    "pimoroni.inky_phat_4_color",
    "pimoroni.inky_phat_jd79661",
    "pimoroni.inky_phat_black",
    "pimoroni.inky_phat_red",
    "pimoroni.inky_phat_red_ht",
    "pimoroni.inky_phat_yellow",
    "pimoroni.inky_phat_ssd1608",
    "pimoroni.inky_phat_ssd1608_black",
    "pimoroni.inky_phat_ssd1608_red",
    "pimoroni.inky_phat_ssd1608_yellow",
    "pimoroni.inky_what_4",
    "pimoroni.inky_what_4_color",
    "pimoroni.inky_what_jd79668",
    "pimoroni.inky_what_black",
    "pimoroni.inky_what_red",
    "pimoroni.inky_what_red_ht",
    "pimoroni.inky_what_yellow",
    "pimoroni.inky_what_legacy_yellow",
    "pimoroni.inky_what_ssd1683",
    "pimoroni.inky_what_ssd1683_black",
    "pimoroni.inky_what_ssd1683_red",
    "pimoroni.inky_what_ssd1683_yellow",
}
INKY_PYTHON_DEVICES = {
    "pimoroni.inky_impression",
    "pimoroni.inky_python",
}
INKY_BUTTON_DEVICES = {
    "pimoroni.inky_impression",
    "pimoroni.inky_impression_7_3",
    "pimoroni.inky_impression_7_color",
    "pimoroni.inky_impression_5_7",
    "pimoroni.inky_impression_5_7_color",
    "pimoroni.inky_impression_4_7_color",
    "pimoroni.inky_impression_4",
    "pimoroni.inky_impression_4_2025",
    "pimoroni.inky_impression_4_spectra6",
    "pimoroni.inky_impression_7",
    "pimoroni.inky_impression_7_2025",
    "pimoroni.inky_impression_13",
    "pimoroni.inky_impression_13_2025",
}
# Samsung's EMDX color e-paper, reached over the network (drivers/samsungEmdx).
SAMSUNG_EMDX_DEVICES = {
    "samsung.em32dx",
    "samsung.em13dx",
}
# A display that shows what it finds on a USB stick, behind an ESP32-S3 that is
# the stick (embedded/esp32 USB_DISK, docs/usb-disk.md): any such display, and
# Samsung's EMDX that way, its scenes rendered on the board (native) or by the
# control plane (the thin client, always remote). Or the EMDX with the board
# on its USB port for power alone, the pictures handed over the network (the
# board's own MDC, main/fos_emdx.c: picture_via network). No Pi driver.
USB_DISK_DEVICES = {
    "usb.disk",
    "samsung.em32dx_usb",
    "samsung.em32dx_usb_thin",
    "samsung.em32dx_net",
    "samsung.em32dx_net_thin",
}
USB_DISK_THIN_DEVICES = {"samsung.em32dx_usb_thin", "samsung.em32dx_net_thin"}
# The ones whose board hands the display its pictures over the network.
USB_DISK_NETWORK_DEVICES = {"samsung.em32dx_net", "samsung.em32dx_net_thin"}
# The ones that are a Samsung EMDX, which the board reads over the network for
# its battery and sets to the frame's network standby, wherever its pictures
# go (emdx_host, emdx_pin, emdx_standby).
USB_DISK_EMDX_DEVICES = {
    "samsung.em32dx_usb",
    "samsung.em32dx_usb_thin",
    "samsung.em32dx_net",
    "samsung.em32dx_net_thin",
}
# The folder each one's display reads (usb_folder), where it is not the root.
USB_DISK_DEVICE_FOLDERS = {
    "samsung.em32dx_usb": "SAMSUNG_E-Paper",
    "samsung.em32dx_usb_thin": "SAMSUNG_E-Paper",
    # Its pictures over the network have no folder, but the stick, if it is
    # ever one again (picture_via usb), is the display's own.
    "samsung.em32dx_net": "SAMSUNG_E-Paper",
    "samsung.em32dx_net_thin": "SAMSUNG_E-Paper",
}
# The inks each one's display has (usb_inks), where it shows the picture in
# inks FrameOS dithers for: the EMDX's six of Spectra 6.
USB_DISK_DEVICE_INKS = {
    "samsung.em32dx_usb": "spectra6",
    "samsung.em32dx_usb_thin": "spectra6",
    "samsung.em32dx_net": "spectra6",
    "samsung.em32dx_net_thin": "spectra6",
}
VIRTUAL_OUTPUT_DEVICES = {
    "http.upload",
    "web_only",
    *SAMSUNG_EMDX_DEVICES,
}

WAVESHARE_RPI_ZERO_PHOTOPAINTER_7IN3E_DEVICE = "waveshare.rpi_zero_photopainter_7in3e"
WAVESHARE_RPI_ZERO_PHOTOPAINTER_7IN3E_VARIANT = "EPD_7in3e"
WAVESHARE_RPI_ZERO_PHOTOPAINTER_7IN3E_PINS = {
    "rst": 17,
    "dc": 25,
    "cs": 8,
    "busy": 24,
    "sclk": 11,
    "mosi": 10,
    "pwr": 27,
}
# An Inky Impression's keys down its side, A at the top (docs/buttons.md):
# A is Action, B and C point up and down (they turn with the frame), D is
# Back. Keep in step with frontend/src/utils/deviceGpioButtons.ts.
INKY_GPIO_BUTTONS = [
    {"pin": 5, "label": "A", "role": "primary"},
    {"pin": 6, "label": "B", "role": "up"},
    {"pin": 16, "label": "C", "role": "down"},
    {"pin": 24, "label": "D", "role": "back"},
]
INKY_13_GPIO_BUTTONS = [
    {"pin": 5, "label": "A", "role": "primary"},
    {"pin": 6, "label": "B", "role": "up"},
    {"pin": 25, "label": "C", "role": "down"},
    {"pin": 24, "label": "D", "role": "back"},
]
WAVESHARE_DEVICE_VARIANTS = {
    WAVESHARE_RPI_ZERO_PHOTOPAINTER_7IN3E_DEVICE: WAVESHARE_RPI_ZERO_PHOTOPAINTER_7IN3E_VARIANT,
}

WAVESHARE_DEVICE_PIN_DEFAULTS = {
    WAVESHARE_RPI_ZERO_PHOTOPAINTER_7IN3E_DEVICE: WAVESHARE_RPI_ZERO_PHOTOPAINTER_7IN3E_PINS,
}
DEVICE_GPIO_BUTTON_DEFAULTS = {
    **{
        device: INKY_13_GPIO_BUTTONS
        if device in {"pimoroni.inky_impression_13", "pimoroni.inky_impression_13_2025"}
        else INKY_GPIO_BUTTONS
        for device in INKY_BUTTON_DEVICES
    },
}

NATIVE_DEVICE_DIMENSIONS = {
    # Samsung EMDX color e-paper (Spectra 6), on the network. The EM32DX's
    # glass is portrait: a picture of any other shape is shrunk into the
    # middle of it, so a frame hung in landscape is turned 90 or 270.
    "samsung.em32dx": (1440, 2560),
    "samsung.em13dx": (1600, 1200),
    # A USB disk (embedded/esp32 USB_DISK): a TV's 1920x1080 unless the frame
    # says otherwise, and the EM32DX's own size, portrait.
    "usb.disk": (1920, 1080),
    "samsung.em32dx_usb": (1440, 2560),
    "samsung.em32dx_usb_thin": (1440, 2560),
    "samsung.em32dx_net": (1440, 2560),
    "samsung.em32dx_net_thin": (1440, 2560),
    # ESP32 thin-client OLED (embedded/esp32 OLED_SSD1306_72x40); no Pi driver.
    "oled.ssd1306_72x40": (72, 40),
    # The Seeed SenseCAP Indicator's RGB LCD (embedded/esp32 LCD_ST7701S_480x480); no Pi driver.
    "lcd.st7701s_480x480": (480, 480),
    # The Sunton ESP32-8048S070's RGB LCD (embedded/esp32 LCD_EK9716_800x480); no Pi driver.
    "lcd.ek9716_800x480": (800, 480),
    # The Elecrow CrowPanel Advance 7.0"'s RGB LCD (embedded/esp32 LCD_SC7277_800x480); no Pi driver.
    "lcd.sc7277_800x480": (800, 480),
    # The Waveshare ESP32-S3-Touch-AMOLED-1.75's round QSPI AMOLED (embedded/esp32
    # AMOLED_CO5300_466x466); no Pi driver.
    "amoled.co5300_466x466": (466, 466),
    # The Espressif ESP-Mosaico's square QSPI AMOLED (embedded/esp32
    # AMOLED_CO5300_480x480); no Pi driver.
    "amoled.co5300_480x480": (480, 480),
    # The Waveshare ESP32-S3-Touch-AMOLED-2.06's watch AMOLED, its corners rounded
    # (embedded/esp32 AMOLED_CO5300_410x502); no Pi driver.
    "amoled.co5300_410x502": (410, 502),
    # The Elecrow CrowPanel 2.01" watch's GC9309 IPS on one SPI lane (embedded/esp32
    # LCD_GC9309_240x296); no Pi driver.
    "lcd.gc9309_240x296": (240, 296),
    # The Elecrow CrowPanel 1.46" rotary's round ST77961 on one SPI lane
    # (embedded/esp32 LCD_ST77961_360x360); no Pi driver.
    "lcd.st77961_360x360": (360, 360),
    # The Elecrow CrowPanel Advance 2.8"'s ST7789 IPS on one SPI lane
    # (embedded/esp32 LCD_ST7789_320x240); no Pi driver.
    "lcd.st7789_320x240": (320, 240),
    # The Elecrow CrowPanel 5.79"'s glass in black and white (embedded/esp32
    # EPD_5in79_BW); on a Pi the Waveshare 5.79" driver, four greys.
    "waveshare.EPD_5in79_BW": (792, 272),
    # The Elecrow CrowPanel 4.2"'s glass in black and white (embedded/esp32
    # EPD_4in2_BW); on a Pi the Waveshare 4.2" driver, four greys.
    "waveshare.EPD_4in2_BW": (400, 300),
    # The reTerminal Sticky's glass with an SSD2677 (embedded/esp32
    # EPD_3in97_SSD2677, which EPD_3in97 runs where the glass answers as
    # one); no Pi driver.
    "waveshare.EPD_3in97_SSD2677": (800, 480),
    # The XTEINK X4 Pro's glass by batch (embedded/esp32 EPD_4in26_X4PRO and
    # the UltraChip ones); no Pi driver.
    "waveshare.EPD_4in26_X4PRO": (800, 480),
    "waveshare.EPD_4in26_UC8179": (800, 480),
    "waveshare.EPD_4in26_UC8279": (800, 480),
    # The Waveshare ESP32-S3-RLCD-4.2's reflective LCD, black and white
    # (embedded/esp32 RLCD_ST7305_400x300); no Pi driver.
    "rlcd.st7305_400x300": (400, 300),
    "pimoroni.inky_impression_7_3": (800, 480),
    "pimoroni.inky_impression_7_color": (800, 480),
    "pimoroni.inky_impression_5_7": (600, 448),
    "pimoroni.inky_impression_5_7_color": (600, 448),
    "pimoroni.inky_impression_4_7_color": (640, 400),
    "pimoroni.inky_impression_4": (600, 400),
    "pimoroni.inky_impression_4_2025": (600, 400),
    "pimoroni.inky_impression_4_spectra6": (600, 400),
    "pimoroni.inky_impression_7": (800, 480),
    "pimoroni.inky_impression_7_2025": (800, 480),
    "pimoroni.inky_impression_13": (1600, 1200),
    "pimoroni.inky_impression_13_2025": (1600, 1200),
    "pimoroni.inky_phat_4": (250, 122),
    "pimoroni.inky_phat_4_color": (250, 122),
    "pimoroni.inky_phat_jd79661": (250, 122),
    "pimoroni.inky_phat_black": (212, 104),
    "pimoroni.inky_phat_red": (212, 104),
    "pimoroni.inky_phat_red_ht": (212, 104),
    "pimoroni.inky_phat_yellow": (212, 104),
    "pimoroni.inky_phat_ssd1608": (250, 122),
    "pimoroni.inky_phat_ssd1608_black": (250, 122),
    "pimoroni.inky_phat_ssd1608_red": (250, 122),
    "pimoroni.inky_phat_ssd1608_yellow": (250, 122),
    "pimoroni.inky_what_4": (400, 300),
    "pimoroni.inky_what_4_color": (400, 300),
    "pimoroni.inky_what_jd79668": (400, 300),
    "pimoroni.inky_what_black": (400, 300),
    "pimoroni.inky_what_red": (400, 300),
    "pimoroni.inky_what_red_ht": (400, 300),
    "pimoroni.inky_what_yellow": (400, 300),
    "pimoroni.inky_what_legacy_yellow": (400, 300),
    "pimoroni.inky_what_ssd1683": (400, 300),
    "pimoroni.inky_what_ssd1683_black": (400, 300),
    "pimoroni.inky_what_ssd1683_red": (400, 300),
    "pimoroni.inky_what_ssd1683_yellow": (400, 300),
    "pimoroni.hyperpixel2r": (480, 480),
    # The 4.0 scans portrait; landscape is the frame's rotate setting.
    "pimoroni.hyperpixel4": (480, 800),
    "pimoroni.hyperpixel4_touch": (480, 800),
    "pimoroni.hyperpixel4sq": (720, 720),
    "pimoroni.hyperpixel4sq_touch": (720, 720),
}

# HDMI panels a Pi has to be told the mode of (docs/hdmi-panels.md): the
# framebuffer driver, with the maker's timings written by the frame's own setup
# (frameos/src/frameos/hdmi_panels.nim, which test_hdmi_panels.py reads).
HDMI_DEVICE_PREFIX = "hdmi."
HDMI_PANELS: dict[str, dict] = {
    f"hdmi.waveshare_{key}_1080x1080": {
        "label": f'Waveshare {inches}" 1080x1080 Round LCD (HDMI)',
        "width": 1080,
        "height": 1080,
        "round": True,
    }
    for key, inches in (("5in0", "5"), ("7in0", "7"), ("8in2", "8.2"))
}
NATIVE_DEVICE_DIMENSIONS.update({key: (panel["width"], panel["height"]) for key, panel in HDMI_PANELS.items()})


def is_hdmi_device(device: str | None) -> bool:
    """An HDMI output through /dev/fb0: `framebuffer`, or a panel by name."""
    return device == "framebuffer" or bool(device and device.startswith(HDMI_DEVICE_PREFIX))


HYPERPIXEL4_DEVICES = frozenset(
    {
        "pimoroni.hyperpixel4",
        "pimoroni.hyperpixel4_touch",
        "pimoroni.hyperpixel4sq",
        "pimoroni.hyperpixel4sq_touch",
    }
)


def waveshare_variant_for_device(device: str | None) -> str | None:
    if not device:
        return None
    if device in WAVESHARE_DEVICE_VARIANTS:
        return WAVESHARE_DEVICE_VARIANTS[device]
    if not device.startswith("waveshare."):
        return None
    variant = device.split(".", 1)[1]
    if variant == "epd7in5_V2":
        return "EPD_7in5_V2"
    if variant == "epd2in13_V3":
        return "EPD_2in13_V3"
    return variant


def _merged_pin_defaults(pins: dict | None, defaults: dict[str, int]) -> dict[str, int]:
    merged = dict(defaults)
    if isinstance(pins, dict):
        for key in defaults:
            if pins.get(key) is not None:
                merged[key] = pins[key]
        if pins.get("sck") is not None and pins.get("sclk") is None and "sclk" in defaults:
            merged["sclk"] = pins["sck"]
    return merged


def _remove_matching_pin_defaults(pins: dict | None, defaults: dict[str, int]) -> dict | None:
    if not isinstance(pins, dict):
        return pins
    remaining = dict(pins)
    for key, value in defaults.items():
        if remaining.get(key) == value:
            remaining.pop(key, None)
    if remaining.get("sck") == defaults.get("sclk"):
        remaining.pop("sck", None)
    return remaining or None


def device_config_with_defaults(
    device: str | None,
    device_config: dict | None,
    previous_device: str | None = None,
) -> dict:
    config = dict(device_config or {})
    pin_defaults = WAVESHARE_DEVICE_PIN_DEFAULTS.get(device or "")
    if pin_defaults is not None:
        config["pins"] = _merged_pin_defaults(config.get("pins"), pin_defaults)
        return config

    previous_pin_defaults = WAVESHARE_DEVICE_PIN_DEFAULTS.get(previous_device or "")
    if previous_pin_defaults is not None:
        remaining_pins = _remove_matching_pin_defaults(config.get("pins"), previous_pin_defaults)
        if remaining_pins:
            config["pins"] = remaining_pins
        else:
            config.pop("pins", None)
    return config


def device_gpio_button_defaults(device: str | None) -> list[dict] | None:
    defaults = DEVICE_GPIO_BUTTON_DEFAULTS.get(device or "")
    return [dict(button) for button in defaults] if defaults is not None else None


def _normalized_gpio_buttons(buttons: list[dict] | None) -> list[dict]:
    normalized: list[dict] = []
    for button in buttons or []:
        if not isinstance(button, dict):
            continue
        try:
            pin = int(button.get("pin"))
        except (TypeError, ValueError):
            continue
        entry = {"pin": pin, "label": str(button.get("label") or f"Pin {pin}")}
        role = str(button.get("role") or "").strip()
        if role:
            entry["role"] = role
        normalized.append(entry)
    return normalized


def apply_device_gpio_button_defaults(frame: Frame, previous_device: str | None = None) -> None:
    defaults = device_gpio_button_defaults(frame.device)
    if defaults is not None:
        frame.gpio_buttons = defaults
        return

    previous_defaults = device_gpio_button_defaults(previous_device)
    if previous_defaults is not None and _normalized_gpio_buttons(frame.gpio_buttons) == previous_defaults:
        frame.gpio_buttons = None


def apply_device_config_defaults(frame: Frame, previous_device: str | None = None) -> None:
    config = device_config_with_defaults(frame.device, frame.device_config, previous_device)
    if config or isinstance(frame.device_config, dict):
        frame.device_config = config


def device_dimensions(device: str | None) -> tuple[int, int] | None:
    if not device:
        return None
    if device in NATIVE_DEVICE_DIMENSIONS:
        return NATIVE_DEVICE_DIMENSIONS[device]
    variant = waveshare_variant_for_device(device)
    if variant:
        try:
            source = convert_waveshare_source(variant)
        except Exception:
            return None
        if source.width and source.height:
            return (source.width, source.height)
    return None


def drivers_for_frame(frame: Frame) -> dict[str, Driver]:
    device = frame.device
    device_drivers: dict[str, Driver] = {}
    if device in INKY_NATIVE_DEVICES:
        device_drivers = {
            "inky": replace(DRIVERS["inky"]),
            "spi": DRIVERS["spi"],
            "bootconfig": replace(DRIVERS["bootConfig"], lines=["dtoverlay=spi0-0cs"]),
        }
        if device in INKY_BUTTON_DEVICES:
            device_drivers["gpioButton"] = DRIVERS["gpioButton"]
    elif device in INKY_PYTHON_DEVICES:
        device_drivers = {
            "inkyPython": DRIVERS["inkyPython"],
            "spi": DRIVERS["spi"],
            "i2c": DRIVERS["i2c"],
        }
        if device in INKY_BUTTON_DEVICES:
            device_drivers["gpioButton"] = DRIVERS["gpioButton"]
    elif device == "pimoroni.hyperpixel2r":
        device_drivers = {"inkyHyperPixel2r": DRIVERS["inkyHyperPixel2r"]}
    elif device in HYPERPIXEL4_DEVICES:
        device_drivers = {"hyperPixel4": DRIVERS["hyperPixel4"]}
    elif is_hdmi_device(device):
        device_drivers = {"frameBuffer": DRIVERS["frameBuffer"]}
    elif device == "android.frame":
        # The app is the panel AND the input device (an abstract socket): there
        # is no /dev/fb0 and no evdev on Android.
        device_drivers = {"androidFrame": DRIVERS["androidFrame"]}
    elif device == "http.upload":
        device_drivers = {"httpUpload": DRIVERS["httpUpload"]}
    elif device in SAMSUNG_EMDX_DEVICES:
        device_drivers = {"samsungEmdx": DRIVERS["samsungEmdx"]}
    elif device.startswith("waveshare."):
        apply_device_config_defaults(frame)
        waveshare = replace(DRIVERS["waveshare"])
        waveshare.variant = waveshare_variant_for_device(device)
        if waveshare.variant not in get_variant_keys():
            raise Exception(f"Unknown waveshare driver variant {waveshare.variant}")

        if waveshare.variant in BOOT_CONFIG_SPI_VARIANTS:
            device_drivers = {"waveshare": waveshare}
        elif waveshare.variant in NO_SPI_VARIANTS:
            device_drivers = {"waveshare": waveshare, "noSpi": DRIVERS["noSpi"]}
        else:
            device_drivers = {"waveshare": waveshare, "spi": DRIVERS["spi"]}

        boot_config_lines = BOOT_CONFIG_LINES_BY_VARIANT.get(waveshare.variant)
        if boot_config_lines:
            device_drivers["bootconfig"] = replace(DRIVERS["bootConfig"], lines=list(boot_config_lines))

    # Enable evdev for devices that can have local input attached.
    if (
        device not in INKY_BUTTON_DEVICES
        and not device.startswith("waveshare.")
        and device not in VIRTUAL_OUTPUT_DEVICES
        and device != "android.frame"
    ):
        device_drivers["evdev"] = DRIVERS["evdev"]

    default_gpio_buttons = device_gpio_button_defaults(frame.device)
    if default_gpio_buttons is not None:
        frame.gpio_buttons = default_gpio_buttons

    if frame.device in INKY_BUTTON_DEVICES:
        if "bootconfig" not in device_drivers:
            device_drivers["bootconfig"] = replace(DRIVERS["bootConfig"], lines=["dtoverlay=spi0-0cs"])

    if "gpioButton" not in device_drivers and len(frame.gpio_buttons or []) > 0:
        device_drivers["gpioButton"] = DRIVERS["gpioButton"]

    return device_drivers
