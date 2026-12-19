"""The memory a frame renders its scenes in, for a render that should run out
of memory where the frame would (the AI chat's render_scene, docs/ai-chat.md).

An ESP32 that renders on the device renders in its PSRAM, a few megabytes: the
wasm renderer is given that ceiling and runs as an ESP32, so a scene that
would abort on the frame fails in the chat first. Everything else renders
unlimited: a Pi has hundreds of megabytes to spare, and a thin client's scenes
are rendered here, not on the device.

The ceiling is `esp32DeviceLimits` in frameos/wasm/src/devices.ts (and its
frontend copy), ported: keep the three in step. `docs/device-limits-fixtures.json`
pins them to the same numbers.
"""

from __future__ import annotations

import math
from dataclasses import dataclass

from app.models.frame import Frame
from app.utils.versions import version_tuple

# FOS_NIM_EMERGENCY_RESERVE_BYTES: armed at boot, outside the render budget.
ESP32_EMERGENCY_RESERVE_BYTES = 1024 * 1024
# FOS_SYSTEM_HEAP_BYTES: the arena the frame's own screens run in, reserved at
# boot (docs/system-apps.md). No scene gets any of it.
ESP32_SYSTEM_HEAP_BYTES = 256 * 1024
# fos_pixel_format_t: the panel formats a luma canvas serves, the sixteen-grey
# one that has a 4-bit canvas, and the RGB565 LCD whose canvas is its own frame
# buffer.
ESP32_GREY_PIXEL_FORMATS = frozenset({1, 4})
ESP32_PIXEL_4BPP_GRAY = 8
ESP32_PIXEL_RGB565 = 9
# The first firmware whose sixteen-grey canvas is the panel buffer itself
# (esp32_canvas_is_panel_buffer). Older firmware keeps the two apart.
ESP32_SHARED_CANVAS_FIRMWARE = "2026.11.6"
# The first firmware that packs a colour panel's picture into its own 565
# canvas (esp32_canvas_is_panel_buffer). Older firmware keeps the two apart.
ESP32_PACK_IN_CANVAS_FIRMWARE = "2026.11.10"
# The first that does so on a frame turned sideways or upside down too: the
# picture packed at the canvas's head and turned into its tail.
ESP32_TURNED_PACK_IN_CANVAS_FIRMWARE = "2026.12.6"
# The colour e-paper formats: four colours, seven, Spectra 6.
ESP32_PALETTE_PIXEL_FORMATS = frozenset({5, 6, 7})


# A colour panel's picture is packed into its canvas only where the canvas and
# a panel buffer apart would take more than this share of the PSRAM (main.c
# PACK_IN_CANVAS_PSRAM_SHARE_DIVISOR): the canvas is the display's for the
# whole refresh, so the next render waits for the glass.
ESP32_PACK_IN_CANVAS_PSRAM_SHARE_DIVISOR = 2
# fos_pixel_format_t's four colours, two bits a pixel; the other colour
# formats take four.
ESP32_PIXEL_2BPP_BWYR = 5


def esp32_palette_panel_buffer_bytes(width: int, height: int, pixel_format: int | None) -> int:
    """frameos_display.c panel_buffer_size for a colour e-paper panel: rows of
    whole bytes, four pixels a byte for four colours, two for seven or Spectra 6."""
    pixels_per_byte = 4 if pixel_format == ESP32_PIXEL_2BPP_BWYR else 2
    return -(-max(1, width) // pixels_per_byte) * max(1, height)


def esp32_canvas_is_panel_buffer(
    pixel_format: int | None,
    rotate: int | None,
    canvas_bytes_per_pixel: float | None,
    width: int,
    height: int,
    psram_bytes: int,
) -> bool:
    """Whether the scene canvas is the panel buffer itself: while nothing turns
    it a sixteen-grey panel's 4-bit canvas is its packed picture byte for byte
    (the firmware's main.c canvas_is_panel_picture: one 1.31 MB buffer on a
    reTerminal E1003, not two), and a colour panel's picture is packed into the
    first bytes of its 565 canvas where the two apart would take more than half
    the PSRAM (main.c canvas_holds_panel_picture: 960 KB back on a reTerminal
    E1004; an 800x480 board or a 1200x1600 panel on 16 MB keeps a buffer of its
    own). `rotate` None: not known, or firmware that keeps two
    (esp32_canvas_rotation)."""
    if rotate is None:
        return False
    if pixel_format == ESP32_PIXEL_4BPP_GRAY:
        return rotate == 0
    if pixel_format not in ESP32_PALETTE_PIXEL_FORMATS or canvas_bytes_per_pixel != 2:
        return False
    canvas_bytes = max(1, width) * max(1, height) * 2
    apart = canvas_bytes + esp32_palette_panel_buffer_bytes(width, height, pixel_format)
    return apart > psram_bytes // ESP32_PACK_IN_CANVAS_PSRAM_SHARE_DIVISOR


def esp32_canvas_rotation(rotate: object, firmware_version: object, pixel_format: object = None) -> int | None:
    """The rotation to give the limits for a frame at `rotate` running
    `firmware_version`: its own on firmware that draws a sixteen-grey scene in
    the panel buffer (or, for a colour panel, packs its picture in the
    canvas), None on older or unknown firmware (two buffers: the safe
    direction)."""
    if isinstance(rotate, bool) or not isinstance(rotate, (int, float)):
        return None
    version = version_tuple(firmware_version) if isinstance(firmware_version, str) else None
    if pixel_format not in ESP32_PALETTE_PIXEL_FORMATS:
        minimum = version_tuple(ESP32_SHARED_CANVAS_FIRMWARE)
    elif rotate == 0:
        minimum = version_tuple(ESP32_PACK_IN_CANVAS_FIRMWARE)
    else:
        minimum = version_tuple(ESP32_TURNED_PACK_IN_CANVAS_FIRMWARE)
    if version is None or minimum is None or version < minimum:
        return None
    return int(rotate)


def esp32_canvas_bytes_per_pixel(
    width: int, height: int, psram_bytes: int, pixel_format: int | None = None
) -> float:
    """fos_render_canvas_bits_per_pixel, in bytes: half a byte on a sixteen-grey
    panel, luma on another grey panel and 565 on any other (an RGB565 LCD, a
    colour e-paper), whatever the PSRAM: a colour e-paper panel had RGBX while
    two of it fitted until 2026.11.13."""
    if pixel_format == ESP32_PIXEL_4BPP_GRAY:
        return 0.5
    if pixel_format in ESP32_GREY_PIXEL_FORMATS:
        return 1
    return 2


def esp32_device_limits(
    width: int, height: int, psram_bytes: int, pixel_format: int | None = None, rotate: int | None = None
) -> dict:
    """The wasm renderer's ceiling for an ESP32 with this PSRAM at this panel
    size: the device's heap (PSRAM less the panel buffers — an e-paper panel's
    packed 4 bpp buffer, none of its own where the canvas is that buffer
    (esp32_canvas_is_panel_buffer), an RGB565 LCD's packed buffer and its three
    frame buffers — the emergency reserve and the arena of the frame's own
    screens), plus what the renderer spends
    on its RGBX canvas that a 565- or luma-canvas device does not."""
    pixels = max(1, width) * max(1, height)
    canvas_bytes_per_pixel = esp32_canvas_bytes_per_pixel(width, height, psram_bytes, pixel_format)
    if esp32_canvas_is_panel_buffer(pixel_format, rotate, canvas_bytes_per_pixel, width, height, psram_bytes):
        packed_bytes = 0
    elif pixel_format == ESP32_PIXEL_RGB565:
        packed_bytes = pixels * 2 * 4
    else:
        packed_bytes = -(-pixels // 2)
    device_heap = max(
        512 * 1024, psram_bytes - packed_bytes - ESP32_EMERGENCY_RESERVE_BYTES - ESP32_SYSTEM_HEAP_BYTES
    )
    preview_overhead = pixels * 4 - math.ceil(pixels * canvas_bytes_per_pixel)
    return {
        "memoryBytes": device_heap + preview_overhead,
        "memoryReserveBytes": 0,
        "previewOverheadBytes": preview_overhead,
        # The canvas the device keeps, which the renderer draws in too
        # (frameos_wasm_set_canvas_bits_per_pixel); the bytes it saves against
        # RGBX stay charged, so the two numbers above read the same either way.
        "canvasBytesPerPixel": canvas_bytes_per_pixel,
        "embedded": True,
    }


def describe_out_of_memory(refused_bytes: int, used_bytes: int, limits: dict) -> str:
    """describeOutOfMemory in devices.ts: in the device's own bytes."""
    overhead = limits["previewOverheadBytes"]

    def megabytes(value: int) -> str:
        return f"{max(0, value) / (1024 * 1024):.1f} MB"

    return (
        f"Out of memory: an allocation of {megabytes(refused_bytes)} was refused with "
        f"{megabytes(used_bytes - overhead)} of the device's {megabytes(limits['memoryBytes'] - overhead)} in use."
    )


@dataclass(frozen=True)
class RenderDevice:
    label: str
    psram_bytes: int
    # The panel's fos_pixel_format_t, which decides its canvas (luma on a grey
    # panel, 565 on an RGB565 LCD); None when not known.
    pixel_format: int | None = None
    # The frame's rotation where its firmware may draw in the panel buffer
    # (esp32_canvas_rotation); None keeps the two buffers.
    rotate: int | None = None

    def limits(self, width: int, height: int) -> dict:
        return esp32_device_limits(width, height, self.psram_bytes, self.pixel_format, self.rotate)


def frame_render_device(frame: Frame | None) -> RenderDevice | None:
    if frame is None or (frame.mode or "rpios") != "embedded":
        return None
    from app.tasks.embedded_firmware import (
        EMBEDDED_RENDER_LOCAL,
        embedded_module_psram_bytes,
        embedded_panel_for_frame,
        embedded_pixel_format_for_panel,
        embedded_platform_spec_for_frame,
        embedded_render_mode_for_frame,
    )

    try:
        if embedded_platform_spec_for_frame(frame)["family"] != "esp32":
            return None
        if embedded_render_mode_for_frame(frame) != EMBEDDED_RENDER_LOCAL:
            return None
        psram_bytes = embedded_module_psram_bytes(frame)
        panel = embedded_panel_for_frame(frame)
        pixel_format = None if panel == "none" else embedded_pixel_format_for_panel(panel)
    except ValueError:
        return None
    # A USB disk renders at a size by its memory (halved until its canvas,
    # which is its panel buffer, fits: docs/usb-disk.md), not the frame's:
    # no ceiling here models it, so its renders run unlimited.
    if panel == "USB_DISK":
        return None
    if psram_bytes <= 0:
        return None
    megabytes = round(psram_bytes / (1024 * 1024), 1)
    return RenderDevice(
        label=f"ESP32 with {megabytes:g} MB PSRAM",
        psram_bytes=psram_bytes,
        pixel_format=pixel_format,
        rotate=esp32_canvas_rotation(frame.rotate or 0, frame_firmware_version(frame), pixel_format),
    )


def frame_firmware_version(frame: Frame) -> str | None:
    """The FrameOS an embedded frame said it runs on its last boot
    (embedded.lastBoot, app/models/log.py), else the deploy baseline's."""
    embedded = frame.embedded if isinstance(frame.embedded, dict) else {}
    last_boot = embedded.get("lastBoot")
    if isinstance(last_boot, dict):
        for key in ("frameosVersion", "version"):
            version = last_boot.get(key)
            if isinstance(version, str) and version_tuple(version) is not None:
                return version
    snapshot = frame.last_successful_deploy if isinstance(frame.last_successful_deploy, dict) else {}
    version = snapshot.get("frameos_version")
    return version if isinstance(version, str) else None
