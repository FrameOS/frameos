"""The memory a frame renders its scenes in, for a render that should run out
of memory where the frame would (the AI chat's render_scene, docs/ai-chat.md).

An ESP32 that renders on the device renders in its PSRAM, a few megabytes: the
wasm renderer runs as that board, so a scene that would abort on the frame
fails in the chat first. Everything else renders unlimited: a Pi has hundreds
of megabytes to spare, and a thin client's scenes are rendered here, not on
the device.

What a board's canvas is and what its panel leaves its scenes is the canvas
rule, one C file the firmware decides by and the runtime has compiled in
(frameos/src/frameos/canvas/fos_canvas_rule.c, docs/esp32-memory.md "The
canvas rule"). Nothing here works either out: this module says which board a
frame is (its PSRAM, its panel's format, its rotation, the FrameOS it runs),
the render tells the runtime (``frameos_wasm_set_board``), and an
out-of-memory report comes back in the runtime's own numbers.
`docs/device-limits-fixtures.json` is the rule's test, replayed against the
runtime (frameos/tools/wasm_canvas_rule.mjs).
"""

from __future__ import annotations

from dataclasses import dataclass

from app.models.frame import Frame
from app.utils.versions import version_tuple


def describe_out_of_memory(out_of_memory: dict) -> str:
    """A render's out-of-memory report (embedded_wasm_render.mjs) in the
    device's own bytes: the runtime's ceiling and use, less what its RGBX
    canvas costs that the board's does not."""
    overhead = int(out_of_memory.get("overheadBytes") or 0)

    def megabytes(value: int) -> str:
        return f"{max(0, value) / (1024 * 1024):.1f} MB"

    return (
        f"Out of memory: an allocation of {megabytes(int(out_of_memory.get('refusedBytes') or 0))} was refused with "
        f"{megabytes(int(out_of_memory.get('usedBytes') or 0) - overhead)} of the device's "
        f"{megabytes(int(out_of_memory.get('limitBytes') or 0) - overhead)} in use."
    )


@dataclass(frozen=True)
class RenderDevice:
    label: str
    psram_bytes: int
    # The panel's fos_pixel_format_t, which decides its canvas (luma on a grey
    # panel, 565 on an RGB565 LCD); None when not known.
    pixel_format: int | None = None
    # The frame's rotation and the FrameOS it runs, as three numbers ((0, 0,
    # 0): it never said). Where its firmware keeps the scene canvas and the
    # panel's picture in one block is the rule's to say from these.
    rotate: int = 0
    firmware: tuple[int, int, int] = (0, 0, 0)

    def board(self) -> dict:
        """What a render tells the runtime (render_scene's ``board``)."""
        return {
            "psramBytes": self.psram_bytes,
            "pixelFormat": self.pixel_format or 0,
            "rotate": self.rotate,
            "firmware": list(self.firmware),
        }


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
    rotate = frame.rotate or 0
    return RenderDevice(
        label=f"ESP32 with {megabytes:g} MB PSRAM",
        psram_bytes=psram_bytes,
        pixel_format=pixel_format,
        rotate=int(rotate) if isinstance(rotate, (int, float)) and not isinstance(rotate, bool) else 0,
        firmware=firmware_numbers(frame_firmware_version(frame)),
    )


def firmware_numbers(version: object) -> tuple[int, int, int]:
    """A FrameOS version as the three numbers the rule takes ("v2026.11.6+sha"
    is 2026, 11, 6), (0, 0, 0) for what is no version."""
    parts = version_tuple(version) if isinstance(version, str) else None
    if not parts:
        return (0, 0, 0)
    padded = (*(min(part, 2**30) for part in parts[:3]), 0, 0, 0)
    return (padded[0], padded[1], padded[2])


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
