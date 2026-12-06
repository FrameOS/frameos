from __future__ import annotations

import io
import re
import shutil
import subprocess
from pathlib import Path

import pytest

from app.api.embedded_device import (
    _PanelFrame,
    _ThinClientPlan,
    embedded_render_dimensions,
    picture_wanted,
    scene_png_for_board,
)
from app.drivers.devices import USB_DISK_DEVICE_FOLDERS, USB_DISK_DEVICES, USB_DISK_THIN_DEVICES, device_dimensions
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
    assert strings("usbDiskDeviceFolders") == set(USB_DISK_DEVICE_FOLDERS) | set(USB_DISK_DEVICE_FOLDERS.values())
    # The size the cloud's flasher tells a board, the backend's own.
    sizes = re.search(r"export const usbDiskDeviceSizes[^=]*= \{([^}]*)\}", source)
    assert sizes
    told = {device: (int(w), int(h)) for device, w, h in re.findall(r"'([^']+)': \[(\d+), (\d+)\]", sizes.group(1))}
    assert told == {device: device_dimensions(device) for device in USB_DISK_DEVICES}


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
    assert embedded_usb_disk_settings(_frame("samsung.em32dx_usb")) == {
        "folder": "SAMSUNG_E-Paper", "file": "frameos-{n}", "replugMs": 1500, "width": 2560, "height": 1440,
    }
    assert embedded_usb_disk_settings(_frame("usb.disk"))["folder"] == ""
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
    assert embedded_usb_disk_settings(_frame("samsung.em32dx_usb", usbFolder=""))["folder"] == "SAMSUNG_E-Paper"
    # The picture is the frame's size, a TV's say.
    tv = _frame("usb.disk")
    tv.width, tv.height = 3840, 2160
    assert embedded_usb_disk_settings(tv)["width"] == 3840
    assert embedded_render_dimensions(tv) == (3840, 2160)


def test_a_native_one_fits_any_board_at_its_size_or_half_of_it():
    # 2560x1440 RGB565 is 7 MB: an 8 MB board halves it (fos_usb_volume_fit),
    # never refused.
    eight = _frame("samsung.em32dx_usb", psramMB=8)
    check_embedded_panel_fits_memory(eight)
    assert embedded_provisioning_plan(eight)["supported"]


def test_the_thin_client_is_always_drawn_by_the_backend():
    assert USB_DISK_THIN_DEVICES == {"samsung.em32dx_usb_thin"}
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
    assert (settings["usb_width"], settings["usb_height"]) == ("2560", "1440")
    # The root on the console is "/": a `set` takes no empty value.
    root = {s["key"]: s["value"] for s in embedded_provisioning_plan(_frame("usb.disk"))["settings"]}
    assert root["usb_folder"] == "/"
    # Every key is one the console's `set` takes.
    console = (ESP32_DIR / "main" / "fos_console.c").read_text()
    for key in ["usb_folder", "usb_file", "usb_replug", "usb_width", "usb_height"]:
        assert f"|{key}|" in console or f"{key}|" in console


def _plan(width: int, height: int) -> _ThinClientPlan:
    return _ThinClientPlan(width, height, width, height, FOS_PIXEL_RGB565, None, None, {}, {}, {}, "x")


def test_a_pull_asks_for_a_png_by_its_header():
    assert picture_wanted("png", "5000000").max_bytes == 5_000_000
    assert picture_wanted("PNG", None).max_bytes is None
    assert picture_wanted(None, "1") is None and picture_wanted("fosb", None) is None


def test_the_png_is_the_scene_upright_and_made_smaller_only_to_fit():
    from fastapi import HTTPException
    from PIL import Image

    width, height = 96, 64
    rgba = bytearray(b"\xff" * (width * height * 4))
    rgba[0:4] = bytes([200, 10, 20, 255])
    frame = _PanelFrame(41, "frame", 90, None)
    png = scene_png_for_board(frame, _plan(width, height), bytes(rgba), None)
    image = Image.open(io.BytesIO(png))
    # Never turned, though the frame is: the display turns a portrait picture.
    assert image.size == (width, height)
    assert image.convert("RGB").getpixel((0, 0)) == (200, 10, 20)

    noise = bytes(range(256)) * (width * height * 4 // 256)
    whole = scene_png_for_board(frame, _plan(width, height), noise, None)
    fitted = scene_png_for_board(frame, _plan(width, height), noise, len(whole) - 1)
    assert len(fitted) < len(whole)
    with pytest.raises(HTTPException) as refused:
        scene_png_for_board(frame, _plan(width, height), noise, 100)
    assert refused.value.status_code == 413
    # No render: the diagnostic card, as a PNG.
    card = scene_png_for_board(frame, _plan(width, height), None, None)
    assert card.startswith(b"\x89PNG\r\n\x1a\n")
