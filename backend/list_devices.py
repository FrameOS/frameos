import json
from app.drivers.devices import HDMI_PANELS, WAVESHARE_RPI_ZERO_PHOTOPAINTER_7IN3E_DEVICE
from app.drivers.waveshare import get_variant_keys, convert_waveshare_source


def print_group(label: str, options: list[dict[str, str]]) -> None:
    print(f"  {{ \"label\": {json.dumps(label)}, \"options\": [")
    for output in options:
        print(f"    {json.dumps(output)},")
    print("  ] },")


def build_groups():
    # Web, HDMI and HTTP upload
    generic_devices = [
        {"value": 'web_only', "label": 'Web only'},
        {"value": 'framebuffer', "label": 'HDMI / Framebuffer'},
        *({"value": key, "label": panel["label"]} for key, panel in HDMI_PANELS.items()),
        {"value": 'http.upload', "label": 'HTTP upload'},
        {"value": 'android.frame', "label": 'Android frame (app)'},
        {"value": 'usb.disk', "label": 'USB disk for a display that shows a USB stick (ESP32-S3)'},
    ]

    # Pimoroni
    pimoroni_devices = [
        {"value": 'pimoroni.inky_impression_4_2025', "label": 'Pimoroni Inky Impression - 4.0" 2025 edition'},
        {"value": 'pimoroni.inky_impression_4_7_color', "label": 'Pimoroni Inky Impression - 4.0" 7-colour'},
        {"value": 'pimoroni.inky_impression_5_7', "label": 'Pimoroni Inky Impression - 5.7" 7-colour'},
        {"value": 'pimoroni.inky_impression_7_3', "label": 'Pimoroni Inky Impression - 7.3" 7-colour'},
        {"value": 'pimoroni.inky_impression_7', "label": 'Pimoroni Inky Impression - 7.3" 2025 edition'},
        {"value": 'pimoroni.inky_impression_13', "label": 'Pimoroni Inky Impression - 13.3" 2025 edition'},
        {"value": 'pimoroni.inky_phat_4', "label": 'Pimoroni Inky pHAT - 2.13" 4-colour'},
        {"value": 'pimoroni.inky_phat_black', "label": 'Pimoroni Inky pHAT - 2.13" black/white'},
        {"value": 'pimoroni.inky_phat_red', "label": 'Pimoroni Inky pHAT - 2.13" black/white/red'},
        {"value": 'pimoroni.inky_phat_red_ht', "label": 'Pimoroni Inky pHAT - 2.13" black/white/red high-temp'},
        {"value": 'pimoroni.inky_phat_yellow', "label": 'Pimoroni Inky pHAT - 2.13" black/white/yellow'},
        {"value": 'pimoroni.inky_phat_ssd1608_black', "label": 'Pimoroni Inky pHAT - 2.13" black/white (SSD1608)'},
        {"value": 'pimoroni.inky_phat_ssd1608_red', "label": 'Pimoroni Inky pHAT - 2.13" black/white/red (SSD1608)'},
        {"value": 'pimoroni.inky_phat_ssd1608_yellow', "label": 'Pimoroni Inky pHAT - 2.13" black/white/yellow (SSD1608)'},
        {"value": 'pimoroni.inky_what_4', "label": 'Pimoroni Inky wHAT - 4.2" 4-colour'},
        {"value": 'pimoroni.inky_what_black', "label": 'Pimoroni Inky wHAT - 4.2" black/white'},
        {"value": 'pimoroni.inky_what_red', "label": 'Pimoroni Inky wHAT - 4.2" black/white/red'},
        {"value": 'pimoroni.inky_what_red_ht', "label": 'Pimoroni Inky wHAT - 4.2" black/white/red high-temp'},
        {"value": 'pimoroni.inky_what_yellow', "label": 'Pimoroni Inky wHAT - 4.2" black/white/yellow'},
        {"value": 'pimoroni.inky_what_ssd1683_black', "label": 'Pimoroni Inky wHAT - 4.2" black/white (SSD1683)'},
        {"value": 'pimoroni.inky_what_ssd1683_red', "label": 'Pimoroni Inky wHAT - 4.2" black/white/red (SSD1683)'},
        {"value": 'pimoroni.inky_what_ssd1683_yellow', "label": 'Pimoroni Inky wHAT - 4.2" black/white/yellow (SSD1683)'},
        {"value": 'pimoroni.inky_impression', "label": 'Pimoroni Inky Impression - all others (Python driver)'},
        {"value": 'pimoroni.inky_python', "label": 'Pimoroni Inky other (Python driver)'},
        {"value": 'pimoroni.hyperpixel2r', "label": 'Pimoroni HyperPixel 2.1" Round'},
        {"value": 'pimoroni.hyperpixel4', "label": 'Pimoroni HyperPixel 4.0"'},
        {"value": 'pimoroni.hyperpixel4_touch', "label": 'Pimoroni HyperPixel 4.0" Touch'},
        {"value": 'pimoroni.hyperpixel4sq', "label": 'Pimoroni HyperPixel 4.0" Square'},
        {"value": 'pimoroni.hyperpixel4sq_touch', "label": 'Pimoroni HyperPixel 4.0" Square Touch'},
    ]

    # Waveshare
    waveshare_devices = []
    variants = [convert_waveshare_source(key) for key in get_variant_keys()]
    variants = sorted(variants, key=lambda x: (x.size, x.width, x.height, x.code))
    for v in variants:
        color = {
            "Black": "Black/White",
            "BlackWhiteRed": "Black/White/Red",
            "BlackWhiteYellow": "Black/White/Yellow",
            "BlackWhiteYellowRed": "Black/White/Yellow/Red",
            "FourGray": "4 Grayscale",
            "SixteenGray": "16 Grayscale",
            "SevenColor": "7 Color",
            "SpectraSixColor": "Spectra 6 Color",
        }.get(v.color_option, v.color_option)
        code = "" if v.code == "" else f" ({v.code.upper()})"
        dim = f'{max(v.width or 0, v.height or 0)}x{min(v.width or 0, v.height or 0)}'
        output = {
            "value": f"waveshare.{v.key}",
            "label": f'Waveshare {v.size}"{code} {dim} {color}',
        }
        waveshare_devices.append(output)
        if v.key == "EPD_5in79":
            # Its glass in black and white with partial updates: the ESP32
            # panel EPD_5in79_BW (Elecrow's CrowPanel 5.79").
            waveshare_devices.append({
                "value": "waveshare.EPD_5in79_BW",
                "label": 'Good Display 5.79" 792x272 Black/White (ESP32, Elecrow CrowPanel 5.79")',
            })
        if v.key == "EPD_4in2":
            # Its controller in black and white with partial updates: the
            # ESP32 panel EPD_4in2_BW (Elecrow's CrowPanel 4.2").
            waveshare_devices.append({
                "value": "waveshare.EPD_4in2_BW",
                "label": 'Waveshare 4.2" 400x300 Black/White (ESP32, Elecrow CrowPanel 4.2")',
            })
        if v.key == "EPD_4in26":
            # The XTEINK X4 Pro's glass, whose controller depends on the
            # batch: the ESP32 panel that asks it which, and the UltraChip
            # ones to name.
            waveshare_devices.extend([
                {
                    "value": "waveshare.EPD_4in26_X4PRO",
                    "label": 'XTEINK X4 Pro 4.26" 800x480 Black/White (ESP32, controller detected)',
                },
                {
                    "value": "waveshare.EPD_4in26_UC8179",
                    "label": 'XTEINK X4 Pro 4.26" 800x480 Black/White (ESP32, UC8179)',
                },
                {
                    "value": "waveshare.EPD_4in26_UC8279",
                    "label": 'XTEINK X4 Pro 4.26" 800x480 Black/White (ESP32, UC8279)',
                },
            ])
        if v.key == "EPD_3in97":
            # The reTerminal Sticky's glass on an SSD2677, the controller of
            # the boards from November 2026. EPD_3in97 asks the glass which
            # it has; this one names it.
            waveshare_devices.append({
                "value": "waveshare.EPD_3in97_SSD2677",
                "label": 'Good Display 3.97" 800x480 Black/White (ESP32, SSD2677)',
            })
        if v.key == "EPD_7in3e":
            waveshare_devices.append({
                "value": WAVESHARE_RPI_ZERO_PHOTOPAINTER_7IN3E_DEVICE,
                "label": 'Waveshare 7.3" RPi Zero PhotoPainter -800x480 Spectra 6 Color',
            })

    # Small displays the ESP32 firmware drives that are not Waveshare e-paper
    # (EMBEDDED_DEVICE_PANELS in app/tasks/embedded_firmware.py).
    oled_devices = [
        {"value": "oled.ssd1306_72x40", "label": 'SSD1306 0.42" OLED 72x40 (ESP32 I2C)'},
    ]
    lcd_devices = [
        {"value": "lcd.st7701s_480x480", "label": 'ST7701S 4.0" IPS LCD 480x480 (ESP32 RGB, SenseCAP Indicator)'},
        {"value": "lcd.ek9716_800x480", "label": 'EK9716 7.0" IPS LCD 800x480 (ESP32 RGB, Sunton ESP32-8048S070)'},
        {"value": "lcd.sc7277_800x480", "label": 'SC7277 7.0" IPS LCD 800x480 (ESP32 RGB, Elecrow CrowPanel Advance 7.0")'},
        {
            "value": "amoled.co5300_466x466",
            "label": 'CO5300 1.75" round AMOLED 466x466 (ESP32 QSPI, Waveshare ESP32-S3-Touch-AMOLED-1.75)',
        },
        {
            "value": "amoled.co5300_480x480",
            "label": 'CO5300 2.16" AMOLED 480x480 (ESP32 QSPI, Espressif ESP-Mosaico)',
        },
        {
            "value": "amoled.co5300_410x502",
            "label": 'CO5300 2.06" AMOLED 410x502 (ESP32 QSPI, Waveshare ESP32-S3-Touch-AMOLED-2.06)',
        },
        {
            "value": "lcd.gc9309_240x296",
            "label": 'GC9309 2.01" IPS LCD 240x296 (ESP32 SPI, Elecrow CrowPanel 2.01" watch)',
        },
        {
            "value": "lcd.st77961_360x360",
            "label": 'ST77961 1.46" round IPS LCD 360x360 (ESP32 SPI, Elecrow CrowPanel 1.46" rotary)',
        },
        {
            "value": "lcd.st7789_320x240",
            "label": 'ST7789 2.8" IPS LCD 320x240 (ESP32 SPI, Elecrow CrowPanel Advance 2.8")',
        },
        {
            "value": "rlcd.st7305_400x300",
            "label": 'ST7305 4.2" reflective LCD 400x300 Black/White (ESP32 SPI, Waveshare ESP32-S3-RLCD-4.2)',
        },
    ]

    # Samsung's EMDX: over LAN (drivers/samsungEmdx: the frame renders and the
    # display downloads the picture from it), or with an ESP32-S3 on its USB
    # port (embedded/esp32 USB_DISK, docs/usb-disk.md) that hands it the
    # pictures as a USB stick or over the network, drawn by the control plane
    # (a thin client) or on the board (native).
    samsung_devices = [
        {"value": 'samsung.em32dx', "label": 'Samsung EMDX 32" 1440x2560 Spectra 6 Color (EM32DX, over LAN)'},
        {
            "value": 'samsung.em32dx_usb_thin',
            "label": 'Samsung EMDX 32" 1440x2560 Spectra 6 Color (EM32DX, ESP32-S3 on its USB as a stick, drawn by the server)',
        },
        {
            "value": 'samsung.em32dx_usb',
            "label": 'Samsung EMDX 32" 1440x2560 Spectra 6 Color (EM32DX, ESP32-S3 on its USB as a stick, drawn by the board)',
        },
        {
            "value": 'samsung.em32dx_net_thin',
            "label": 'Samsung EMDX 32" 1440x2560 Spectra 6 Color (EM32DX, ESP32-S3 on its USB, over the network, drawn by the server)',
        },
        {
            "value": 'samsung.em32dx_net',
            "label": 'Samsung EMDX 32" 1440x2560 Spectra 6 Color (EM32DX, ESP32-S3 on its USB, over the network, drawn by the board)',
        },
        {"value": 'samsung.em13dx', "label": 'Samsung EMDX 13" 1600x1200 Spectra 6 Color (EM13DX, over LAN)'},
    ]

    return [
        {"label": "Generic", "options": generic_devices},
        {"label": "Pimoroni", "options": pimoroni_devices},
        {"label": "Samsung", "options": samsung_devices},
        {"label": "Waveshare", "options": waveshare_devices},
        {"label": "OLED", "options": oled_devices},
        {"label": "LCD", "options": lcd_devices},
    ]


# Panels the generic ESP32 firmware compiles in. Keep the filter in sync with
# EMBEDDED_UNSUPPORTED_PANELS / EMBEDDED_PANEL_FORMATS in
# app/tasks/embedded_firmware.py and generate_panel_table.py.
ESP32_UNSUPPORTED = {
    "EPD_12in48", "EPD_12in48b", "EPD_12in48b_V2",
    "EPD_7in5_V2_gray", "EPD_4in2b_V2_old", "EPD_7in5b_V2_old",
}
# Panels outside the ePaper folder the firmware still drives: the 13.3E6's
# own folder, and the IT8951's 10.3" (its driver is the firmware's own,
# components/frameos_display/it8951.c).
ESP32_OTHER_FOLDER_PANELS = {"EPD_13in3e", "EPD_10in3"}


# Panels that live in the Waveshare driver tree but are other vendors' glass.
ESP32_PANEL_BRANDS = {
    "EPD_7in5yr": "TRMNL BWRY",       # Good Display GDEM075F52
    "EPD_4in2yr": "PicPak",           # Good Display GDEY042F51 class
    "EPD_3in97": "Good Display",      # GDEM0397T81P (Seeed reTerminal Sticky)
}


def build_esp32_panels():
    from app.drivers.waveshare import get_variant_folder
    panels = []
    variants = [convert_waveshare_source(key) for key in get_variant_keys()]
    variants = sorted(variants, key=lambda x: (x.size, x.width, x.height, x.code))
    for v in variants:
        if v.key in ESP32_UNSUPPORTED:
            continue
        if not (get_variant_folder(v.key) == "ePaper" or v.key in ESP32_OTHER_FOLDER_PANELS):
            continue
        color = {
            "Black": "Black/White",
            "BlackWhiteRed": "Black/White/Red",
            "BlackWhiteYellow": "Black/White/Yellow",
            "BlackWhiteYellowRed": "Black/White/Yellow/Red",
            "FourGray": "4 Grayscale",
            "SixteenGray": "16 Grayscale",
            "SevenColor": "7 Color",
            "SpectraSixColor": "Spectra 6 Color",
        }.get(v.color_option, v.color_option)
        code = "" if v.code == "" else f" ({v.code.upper()})"
        dim = f"{max(v.width or 0, v.height or 0)}x{min(v.width or 0, v.height or 0)}"
        brand = ESP32_PANEL_BRANDS.get(v.key, "Waveshare")
        panels.append({
            "key": v.key,
            "label": f'{brand} {v.size}"{code} {dim} {color}',
        })
        if v.key == "EPD_5in79":
            panels.append({"key": "EPD_5in79_BW", "label": 'Good Display 5.79" 792x272 Black/White (Elecrow CrowPanel)'})
        if v.key == "EPD_4in2":
            panels.append({"key": "EPD_4in2_BW", "label": 'Waveshare 4.2" 400x300 Black/White (Elecrow CrowPanel)'})
        if v.key == "EPD_3in97":
            panels.append({"key": "EPD_3in97_SSD2677", "label": 'Good Display 3.97" 800x480 Black/White (SSD2677)'})
        if v.key == "EPD_4in26":
            panels.append({"key": "EPD_4in26_X4PRO", "label": 'XTEINK X4 Pro 4.26" 800x480 Black/White (controller detected)'})
            panels.append({"key": "EPD_4in26_UC8179", "label": 'XTEINK X4 Pro 4.26" 800x480 Black/White (UC8179)'})
            panels.append({"key": "EPD_4in26_UC8279", "label": 'XTEINK X4 Pro 4.26" 800x480 Black/White (UC8279)'})
    # No glass of its own: a USB stick for a display that shows one
    # (docs/usb-disk.md), on an ESP32-S3's USB port.
    panels.append({"key": "USB_DISK", "label": 'USB disk 1920x1080 for a display that shows a USB stick (ESP32-S3)'})
    return panels


def esp32_panels_with_picture_bytes():
    from app.drivers.devices import device_dimensions
    from app.tasks.embedded_firmware import (
        EMBEDDED_DEVICE_PANELS,
        embedded_buffer_size,
        embedded_pixel_format_for_panel,
    )

    # The device each panel is, as the backend names it: the panels with no
    # Waveshare driver of their own (the CrowPanels' black-and-white glass,
    # the XTEINK X4 Pro's batches) by EMBEDDED_DEVICE_PANELS.
    # The first device of a panel several share (USB_DISK's generic one).
    devices: dict[str, str] = {}
    for device, panel in EMBEDDED_DEVICE_PANELS.items():
        devices.setdefault(panel, device)
    panels = []
    for panel in build_esp32_panels():
        dims = device_dimensions(devices.get(panel["key"], f"waveshare.{panel['key']}"))
        if dims is None:
            raise ValueError(f"no size for the ESP32 panel {panel['key']}")
        width, height = dims
        picture = embedded_buffer_size(width, height, embedded_pixel_format_for_panel(panel["key"]))
        panels.append({**panel, "pictureBytes": picture})
    return panels


def write_cloud_ts(path: str) -> None:
    from app.drivers.devices import SAMSUNG_EMDX_DEVICES, USB_DISK_DEVICES, device_dimensions
    from app.tasks.embedded_firmware import EMBEDDED_CLASSIC_ESP32_MAX_PICTURE_BYTES
    groups = []
    for group in build_groups():
        options = []
        for option in group["options"]:
            # A Samsung EMDX needs its address and PIN, which no cloud
            # setting carries (as http.upload's URL): a backend's frame.
            if option["value"] in SAMSUNG_EMDX_DEVICES:
                continue
            # A USB disk is an ESP32-S3's panel (docs/usb-disk.md): a cloud
            # board becomes one at its flash (esp32Panels below), no Pi does.
            if option["value"] in USB_DISK_DEVICES:
                continue
            entry = dict(option)
            dims = device_dimensions(option["value"])
            if dims:
                entry["width"], entry["height"] = dims
            options.append(entry)
        if options:
            groups.append({"label": group["label"], "options": options})
    lines = [
        "// Generated by `cd backend && python3 list_devices.py --cloud-ts <path>`.",
        "// Do not edit by hand — the backend device registry is the source of truth.",
        "export interface DeviceOption {",
        "  height?: number",
        "  label: string",
        "  value: string",
        "  width?: number",
        "}",
        "",
        "export interface DeviceGroup {",
        "  label: string",
        "  options: DeviceOption[]",
        "}",
        "",
        f"export const piDeviceGroups: DeviceGroup[] = {json.dumps(groups, indent=2)}",
        "",
        "// Panels compiled into the generic ESP32 firmware (runtime `set panel`),",
        "// with the bytes of the picture each one is sent (embedded_buffer_size).",
        "export const esp32Panels: { key: string; label: string; pictureBytes: number }[] = "
        + json.dumps(esp32_panels_with_picture_bytes(), indent=2),
        "",
        "// The biggest picture a classic ESP32 holds (EMBEDDED_CLASSIC_ESP32_MAX_PICTURE_BYTES).",
        f"export const classicEsp32MaxPictureBytes = {EMBEDDED_CLASSIC_ESP32_MAX_PICTURE_BYTES}",
        "",
    ]
    with open(path, "w") as handle:
        handle.write("\n".join(lines))


if __name__ == '__main__':
    import sys
    if len(sys.argv) > 2 and sys.argv[1] == "--cloud-ts":
        write_cloud_ts(sys.argv[2])
        sys.exit(0)
    print("[")
    groups = build_groups()
    for group in groups:
        print_group(group["label"], group["options"])
    print("]")
