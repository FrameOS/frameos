from __future__ import annotations

import io
import json
import re
import shutil
import subprocess
from pathlib import Path

import pytest

from app.api.embedded_device import (
    SPECTRA6_INKS,
    _PanelFrame,
    _ThinClientPlan,
    embedded_render_dimensions,
    picture_wanted,
    scene_pictures_for_board,
    scene_png_for_board,
    usb_disk_inked_as_seen,
    usb_disk_picture_upright,
)
from app.drivers.devices import (
    USB_DISK_DEVICE_FOLDERS,
    USB_DISK_DEVICE_INKS,
    USB_DISK_DEVICES,
    USB_DISK_EMDX_DEVICES,
    USB_DISK_NETWORK_DEVICES,
    USB_DISK_THIN_DEVICES,
    device_dimensions,
)
from app.models.frame import Frame
from app.tasks.embedded_firmware import (
    EMBEDDED_DEVICE_PANELS,
    EMBEDDED_PANEL_FORMATS,
    EMBEDDED_RENDER_LOCAL,
    EMBEDDED_RENDER_REMOTE,
    FOS_PIXEL_RGB565,
    check_embedded_panel_fits_memory,
    embedded_device_for_panel,
    embedded_provisioning_plan,
    embedded_render_mode_for_frame,
    embedded_usb_disk_settings,
    emdx_host_ok,
    emdx_pin_ok,
    ensure_embedded_frame_defaults,
    usb_disk_name_ok,
    usb_disk_pattern_ok,
)

# The USB disk (docs/usb-disk.md): an ESP32-S3 that is a USB stick for a
# display that shows what it finds on one. Runs the volume's host test
# (embedded/esp32/main/tests/test_fos_usb_disk.c: the FAT16 stick sector by
# sector, its names, the size a board renders at) and pins the backend's
# half: the devices, the settings it sends, the PNG it answers a pull with.

REPO_ROOT = Path(__file__).resolve().parents[4]
ESP32_DIR = REPO_ROOT / "embedded" / "esp32"
DISPLAY_DIR = ESP32_DIR / "components" / "frameos_display"
SOURCE = DISPLAY_DIR / "usb_disk_volume.c"
TEST_SOURCE = ESP32_DIR / "main" / "tests" / "test_fos_usb_disk.c"


@pytest.mark.skipif(shutil.which("cc") is None, reason="no C compiler on PATH")
def test_the_volume_host_tests_pass(tmp_path: Path):
    binary = tmp_path / "test_fos_usb_disk"
    compile_result = subprocess.run(
        [
            "cc", "-std=c11", "-Wall", "-Wextra", "-Werror", "-O2", "-I", str(DISPLAY_DIR / "include"),
            str(SOURCE), str(TEST_SOURCE), "-o", str(binary),
        ],
        capture_output=True,
        text=True,
        timeout=180,
    )
    assert compile_result.returncode == 0, "USB disk host tests do not compile:\n" + compile_result.stderr
    run_result = subprocess.run([str(binary)], capture_output=True, text=True, timeout=60)
    assert run_result.returncode == 0, "USB disk host tests failed:\n" + run_result.stdout[-4000:]
    summary = re.search(r"(\d+) checks, (\d+) failures", run_result.stdout)
    assert summary is not None
    assert int(summary.group(2)) == 0
    assert int(summary.group(1)) >= 100


def test_the_panel_is_in_every_table():
    assert EMBEDDED_PANEL_FORMATS["USB_DISK"] == FOS_PIXEL_RGB565
    for device in USB_DISK_DEVICES:
        assert EMBEDDED_DEVICE_PANELS[device] == "USB_DISK"
        assert device_dimensions(device) is not None
    # What a board reporting USB_DISK is: the generic one.
    assert embedded_device_for_panel("USB_DISK") == "usb.disk"
    table = (DISPLAY_DIR / "generate_panel_table.py").read_text()
    assert '"USB_DISK"' in table and "FOS_PANEL_BUS_USB" in table
    # The firmware's own defaults, which the backend's mirror.
    header = (DISPLAY_DIR / "include" / "usb_disk_panel.h").read_text()
    assert "#define FOS_USB_DISK_REPLUG_MS 1500u" in header
    assert '#define FOS_USB_VOLUME_FILE_DEFAULT "frameos-{n}"' in (
        DISPLAY_DIR / "include" / "usb_disk_volume.h"
    ).read_text()


def test_the_spa_knows_the_same_devices():
    source = (REPO_ROOT / "frontend" / "src" / "utils" / "usbDiskDevices.ts").read_text()

    def strings(name: str) -> set[str]:
        block = re.search(rf"export const {name}[^=]*= (new Set\(\[[^\]]*\]\)|\{{[^}}]*\}})", source)
        assert block, name
        return set(re.findall(r"'([^']+)'", block.group(1)))

    assert strings("usbDiskDevices") == USB_DISK_DEVICES
    assert strings("usbDiskThinDevices") == USB_DISK_THIN_DEVICES
    assert strings("usbDiskNetworkDevices") == USB_DISK_NETWORK_DEVICES
    assert strings("usbDiskEmdxDevices") == USB_DISK_EMDX_DEVICES
    assert strings("usbDiskDeviceFolders") == set(USB_DISK_DEVICE_FOLDERS) | set(USB_DISK_DEVICE_FOLDERS.values())
    # The size the cloud's flasher tells a board, the backend's own.
    sizes = re.search(r"export const usbDiskDeviceSizes[^=]*= \{([^}]*)\}", source)
    assert sizes
    told = {device: (int(w), int(h)) for device, w, h in re.findall(r"'([^']+)': \[(\d+), (\d+)\]", sizes.group(1))}
    assert told == {device: device_dimensions(device) for device in USB_DISK_DEVICES}
    # And the inks.
    inks = re.search(r"export const usbDiskDeviceInks[^=]*= \{([^}]*)\}", source)
    assert inks
    assert dict(re.findall(r"'([^']+)': '([^']+)'", inks.group(1))) == USB_DISK_DEVICE_INKS


def test_the_names_a_stick_holds_are_the_firmwares():
    # The same cases test_fos_usb_disk.c checks of fos_usb_volume_name_ok and
    # fos_usb_volume_pattern_ok.
    assert usb_disk_name_ok("SAMSUNG_E-Paper")
    for bad in ["", ".", "..", " x", "x ", "x.", "a/b", 'a"b', "a*b", "a:b", "a<b", "a?b", "a\\b", "a|b", "é"]:
        assert not usb_disk_name_ok(bad), bad
    assert not usb_disk_name_ok("x" * 64)
    assert usb_disk_pattern_ok("frameos-{n}") and usb_disk_pattern_ok("picture")
    assert not usb_disk_pattern_ok("") and not usb_disk_pattern_ok("a/{n}") and not usb_disk_pattern_ok("x.")
    assert not usb_disk_pattern_ok("{n}{n}{n}{n}{n}{n}")
    assert usb_disk_pattern_ok("{n}{n}{n}{n}")


def _frame(device: str, **config) -> Frame:
    frame = Frame(
        id=41,
        mode="embedded",
        device=device,
        embedded={"platform": "esp32-s3"},
        server_host="host",
        server_api_key="key",
        network={"wifiSSID": "net"},
        device_config=dict(config),
    )
    ensure_embedded_frame_defaults(frame)
    return frame


def test_the_samsung_drivers_read_its_folder_and_the_generic_one_the_root():
    # The EM32DX's glass is portrait, in Spectra 6's inks.
    assert embedded_usb_disk_settings(_frame("samsung.em32dx_usb")) == {
        "folder": "SAMSUNG_E-Paper",
        "file": "frameos-{n}",
        "replugMs": 1500,
        "width": 1440,
        "height": 2560,
        "inks": "spectra6",
        "pictureVia": "usb",
        "emdxHost": "",
        "emdxPin": "",
        "emdxStandby": "off",
    }
    assert embedded_usb_disk_settings(_frame("usb.disk"))["folder"] == ""
    assert embedded_usb_disk_settings(_frame("usb.disk"))["inks"] == "rgb"
    assert embedded_usb_disk_settings(_frame("waveshare.EPD_7in3e")) is None


def test_the_frames_own_settings_win_and_a_bad_one_is_left_out():
    settings = embedded_usb_disk_settings(
        _frame("samsung.em32dx_usb", usbFolder="/", usbFile="pic-{n}", usbReplugMs=0)
    )
    assert settings["folder"] == "" and settings["file"] == "pic-{n}" and settings["replugMs"] == 0
    # Empty is the device's own folder; a name FAT refuses, a pattern that
    # names nothing and a replug out of range are the defaults.
    bad = embedded_usb_disk_settings(
        _frame("samsung.em32dx_usb", usbFolder="a/b", usbFile="x.", usbReplugMs=99999)
    )
    assert bad["folder"] == "SAMSUNG_E-Paper" and bad["file"] == "frameos-{n}" and bad["replugMs"] == 1500
    # Inks: a display the frame says has Spectra 6's, or none it does not know.
    assert embedded_usb_disk_settings(_frame("usb.disk", usbInks="spectra6"))["inks"] == "spectra6"
    assert embedded_usb_disk_settings(_frame("samsung.em32dx_usb", usbInks="rgb"))["inks"] == "rgb"
    assert embedded_usb_disk_settings(_frame("samsung.em32dx_usb", usbInks="cmyk"))["inks"] == "spectra6"
    assert embedded_usb_disk_settings(_frame("samsung.em32dx_usb", usbFolder=""))["folder"] == "SAMSUNG_E-Paper"
    # The picture is the frame's size, a TV's say.
    tv = _frame("usb.disk")
    tv.width, tv.height = 3840, 2160
    assert embedded_usb_disk_settings(tv)["width"] == 3840
    assert embedded_render_dimensions(tv) == (3840, 2160)


def test_a_native_one_fits_any_board_at_its_size_or_half_of_it():
    # 1440x2560 RGB565 is 7 MB: an 8 MB board halves it (fos_usb_volume_fit),
    # never refused.
    eight = _frame("samsung.em32dx_usb", psramMB=8)
    check_embedded_panel_fits_memory(eight)
    assert embedded_provisioning_plan(eight)["supported"]


def test_the_thin_client_is_always_drawn_by_the_backend():
    assert USB_DISK_THIN_DEVICES == {"samsung.em32dx_usb_thin", "samsung.em32dx_net_thin"}
    thin = _frame("samsung.em32dx_usb_thin", renderMode="local")
    assert embedded_render_mode_for_frame(thin) == EMBEDDED_RENDER_REMOTE
    assert embedded_render_mode_for_frame(_frame("samsung.em32dx_usb")) == EMBEDDED_RENDER_LOCAL


def test_the_provisioning_plan_tells_the_board_its_stick():
    plan = embedded_provisioning_plan(_frame("samsung.em32dx_usb_thin"))
    assert plan["supported"], plan["blockers"]
    settings = {setting["key"]: setting["value"] for setting in plan["settings"]}
    assert settings["panel"] == "USB_DISK"
    assert settings["render_mode"] == "remote"
    assert settings["usb_folder"] == "SAMSUNG_E-Paper"
    assert settings["usb_file"] == "frameos-{n}"
    assert settings["usb_replug"] == "1500"
    assert (settings["usb_width"], settings["usb_height"]) == ("1440", "2560")
    assert settings["usb_inks"] == "spectra6"
    # The root on the console is "/": a `set` takes no empty value.
    root = {s["key"]: s["value"] for s in embedded_provisioning_plan(_frame("usb.disk"))["settings"]}
    assert root["usb_folder"] == "/"
    assert root["usb_inks"] == "rgb"
    # Every key is one the console's `set` takes: the settings table's
    # console names, or a key cmd_set takes by hand.
    console = (ESP32_DIR / "main" / "fos_console.c").read_text()
    table = {row.get("console") for row in json.loads((ESP32_DIR / "settings-store.json").read_text())["fields"]}
    for key in ["usb_folder", "usb_file", "usb_replug", "usb_width", "usb_height", "usb_inks"]:
        assert key in table or f'strcmp(key, "{key}") == 0' in console


def test_an_emdx_on_the_network_is_named_to_the_board():
    # Over the network (docs/usb-disk.md "The display on the network"): the
    # same stick's settings, the pictures handed over by the board's MDC.
    plan = embedded_provisioning_plan(
        _frame("samsung.em32dx_net_thin", emdxHost=" 10.4.48.172 ", emdxPin="123456")
    )
    assert plan["supported"], plan["blockers"]
    settings = {setting["key"]: setting for setting in plan["settings"]}
    assert settings["panel"]["value"] == "USB_DISK"
    assert settings["render_mode"]["value"] == "remote"
    assert settings["picture_via"]["value"] == "network"
    assert settings["emdx_host"]["value"] == "10.4.48.172"
    # The PIN is a secret of the plan: no log or screen shows it.
    assert settings["emdx_pin"] == {"key": "emdx_pin", "value": "123456", "secret": True}
    # An EMDX's Wi-Fi sleeps with it unless the frame says otherwise.
    assert settings["emdx_standby"]["value"] == "off"
    assert embedded_render_mode_for_frame(_frame("samsung.em32dx_net")) == EMBEDDED_RENDER_LOCAL
    # A stick too reads its display's battery over the network.
    usb = embedded_usb_disk_settings(_frame("samsung.em32dx_usb", emdxHost="emdx.lan", emdxPin=123456, emdxStandby="on"))
    assert (usb["pictureVia"], usb["emdxHost"], usb["emdxPin"], usb["emdxStandby"]) == ("usb", "emdx.lan", "123456", "on")
    # What the firmware would refuse is not sent, and nothing is set empty
    # (a `set` takes no empty value).
    bad = _frame("samsung.em32dx_net", emdxHost="10.4.48.172:1515", emdxPin="12 34", emdxStandby="sometimes")
    assert embedded_usb_disk_settings(bad)["emdxHost"] == "" and embedded_usb_disk_settings(bad)["emdxPin"] == ""
    bad_keys = {setting["key"] for setting in embedded_provisioning_plan(bad)["settings"]}
    assert "emdx_host" not in bad_keys and "emdx_pin" not in bad_keys
    assert embedded_usb_disk_settings(bad)["emdxStandby"] == "off"
    # A display that is no EMDX keeps its standby as it is.
    assert embedded_usb_disk_settings(_frame("usb.disk"))["emdxStandby"] == "keep"
    # Every key is the settings table's console name.
    table = {row.get("console") for row in json.loads((ESP32_DIR / "settings-store.json").read_text())["fields"]}
    for key in ["picture_via", "emdx_host", "emdx_pin", "emdx_standby"]:
        assert key in table
    assert emdx_host_ok("10.4.48.172") and emdx_host_ok("emdx-019r.lan")
    assert not emdx_host_ok("") and not emdx_host_ok("-x") and not emdx_host_ok("http://x")
    assert emdx_pin_ok("0") and not emdx_pin_ok("") and not emdx_pin_ok("1" * 17)


def _plan(width: int, height: int, rotate: int = 0) -> _ThinClientPlan:
    """A thin client's plan: the display's ``width`` x ``height``, the scene
    turned by ``rotate``."""
    scene = (height, width) if rotate % 180 == 90 else (width, height)
    return _ThinClientPlan(width, height, *scene, FOS_PIXEL_RGB565, None, None, {}, {}, {}, "x")


def test_a_pull_asks_for_a_png_by_its_header():
    assert picture_wanted("png", "5000000").max_bytes == 5_000_000
    assert picture_wanted("PNG", None).max_bytes is None
    assert picture_wanted(None, "1") is None and picture_wanted("fosb", None) is None


def test_the_png_is_turned_to_the_display_and_made_smaller_only_to_fit():
    from fastapi import HTTPException
    from PIL import Image

    # A display 64 wide and 96 tall, hung on its side: the scene is 96x64.
    width, height = 64, 96
    plan = _plan(width, height, 90)
    rgba = bytearray(b"\xff" * (width * height * 4))
    rgba[0:4] = bytes([200, 10, 20, 255])
    frame = _PanelFrame(41, "frame", 90, None)
    png = scene_png_for_board(frame, plan, bytes(rgba), None)
    image = Image.open(io.BytesIO(png))
    # Turned clockwise into the display's shape, as every panel's picture
    # (rotate_for_panel): the scene's top left is the picture's top right.
    assert image.size == (width, height)
    assert image.convert("RGB").getpixel((width - 1, 0)) == (200, 10, 20)
    # The workspace's copy is the scene upright again.
    upright = Image.open(io.BytesIO(usb_disk_picture_upright(png, 90))).convert("RGB")
    assert upright.size == (height, width) and upright.getpixel((0, 0)) == (200, 10, 20)

    noise = bytes(range(256)) * (width * height * 4 // 256)
    whole = scene_png_for_board(frame, plan, noise, None)
    fitted = scene_png_for_board(frame, plan, noise, len(whole) - 1)
    assert len(fitted) < len(whole)
    with pytest.raises(HTTPException) as refused:
        scene_png_for_board(frame, plan, noise, 100)
    assert refused.value.status_code == 413
    # No render: the diagnostic card, as a PNG.
    card = scene_png_for_board(frame, plan, None, None)
    assert card.startswith(b"\x89PNG\r\n\x1a\n")


def test_a_spectra6_display_gets_the_frames_dither_in_its_pure_inks():
    from PIL import Image

    width, height = 48, 32
    plan = _plan(width, height)
    inks = {rgb for rgb in SPECTRA6_INKS if max(rgb) <= 255}

    def picture(rgba: bytes, palette=None) -> Image.Image:
        png = scene_png_for_board(_PanelFrame(41, "frame", 0, palette), plan, rgba, None, "spectra6")
        image = Image.open(io.BytesIO(png))
        # A paletted PNG of the inks alone: the display dithers no further.
        assert image.mode == "P"
        return image.convert("RGB")

    # A gradient is dithered: every pixel an ink, more than one of them.
    gradient = bytes(v for i in range(width * height) for v in (i % 256, (i * 3) % 256, (i * 7) % 256, 255))
    colors = {rgb for _, rgb in picture(gradient).getcolors()}
    assert colors <= inks and len(colors) > 2
    # The red ink as the stock table says it looks is the pure red ink.
    stock_red = bytes([107, 17, 25, 255]) * (width * height)
    assert picture(stock_red).getcolors() == [(width * height, (255, 0, 0))]
    # The frame's own colors are what it is dithered to: say its red looks
    # like (200, 0, 0), and (200, 0, 0) is the red ink alone.
    measured = {"colors": ["#191426", "#b2c1c0", "#c7bb00", "#c80000", "#18539a", "#2a5531"]}
    bright_red = bytes([200, 0, 0, 255]) * (width * height)
    assert picture(bright_red, measured).getcolors() == [(width * height, (255, 0, 0))]
    assert len(picture(bytes([170, 40, 40, 255]) * (width * height)).getcolors()) > 1


def test_a_spectra6_displays_workspace_copy_is_the_same_dither_in_the_colors_the_inks_look_like():
    from PIL import Image

    # A display 48 wide and 32 tall hung on its side: the scene is 32x48.
    plan = _plan(48, 32, 90)
    measured = {"colors": ["#191426", "#f0f0f0", "#c7bb00", "#6b1119", "#18539a", "#2a5531"]}
    rgba = bytearray(bytes([255, 255, 255, 255]) * (32 * 48))
    rgba[0:4] = bytes([107, 17, 25, 255])
    png, inked = scene_pictures_for_board(_PanelFrame(41, "frame", 90, measured), plan, bytes(rgba), None, "spectra6")
    # The display gets the pure inks; the workspace the dither as the inks
    # look, upright: the pure ones looked oversaturated on a screen.
    assert (255, 0, 0) in {rgb for _, rgb in Image.open(io.BytesIO(png)).convert("RGB").getcolors()}
    assert inked is not None
    seen = Image.open(io.BytesIO(usb_disk_inked_as_seen(inked[0], inked[1], 90))).convert("RGB")
    assert seen.size == (32, 48)
    assert seen.getpixel((0, 0)) == (107, 17, 25)
    assert seen.getpixel((1, 0)) == (240, 240, 240)
    # Dithered by the runtime (FrameOS Warm): its inks, by the panel's own index.
    packed = bytes([0x56]) + bytes([0x11]) * (24 * 32 - 1)
    png, inked = scene_pictures_for_board(
        _PanelFrame(41, "frame", 90, measured), plan, bytes(rgba), None, "spectra6", None, packed
    )
    shown = Image.open(io.BytesIO(png)).convert("RGB")
    assert [shown.getpixel((x, 0)) for x in range(3)] == [(0, 0, 255), (0, 255, 0), (255, 255, 255)]
    # Any color: no inks, nothing to keep beside the PNG.
    assert scene_pictures_for_board(_PanelFrame(41, "frame", 90, None), plan, bytes(rgba), None)[1] is None
