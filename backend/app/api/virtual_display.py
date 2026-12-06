"""A virtual frame shown on a Samsung EMDX color e-paper display over the
network (docs/cloud-frames.md "Virtual frames", the driver's README "From a
backend's virtual frame").

A virtual frame whose `device` is an EMDX (`samsung.em32dx`,
`samsung.em13dx`) is still rendered here, but each picture also goes to the
display: dithered to its inks as a Linux frame's driver does it
(frameos/src/drivers/samsungEmdx), held in Redis, and handed over by the
worker's VirtualDisplayService (app/tasks/virtual_display.py), which tries
again every minute while the display sleeps, until it takes the picture or
the frame's wait runs out. The display downloads the picture from this
backend, at the routes below, under a token made for one push.

Self-hosted backends only: FrameOS Cloud cannot reach a display on the
owner's network.
"""

from __future__ import annotations

import io
import ipaddress
import json
import time
from http import HTTPStatus

from fastapi import Depends, HTTPException, Request
from fastapi.responses import Response
from starlette.background import BackgroundTask

from app.drivers.devices import SAMSUNG_EMDX_DEVICES, device_dimensions
from app.models.frame import Frame, server_base_url
from app.redis import get_redis
from app.tasks.embedded_firmware import FOS_PIXEL_4BPP_SPECTRA6, FOS_PIXEL_RGB565, is_virtual_frame
from app.utils.samsung_mdc import parse_byte_range

from . import api_public
from .embedded_device import SPECTRA6_PALETTE, palette_colors, panel_palette, rotate_for_panel, usb_disk_inked

# How long a push's picture is served: the display fetches at once, and the
# push gives up after samsung_mdc.SERVE_WINDOW_SECONDS.
SERVE_TTL_SECONDS = 300
# How often a picture the display did not take is tried again while it does
# not answer (asleep), and the backoff of one that answered and failed.
ASLEEP_RETRY_SECONDS = 60
ERROR_RETRY_FIRST_SECONDS = 60
ERROR_RETRY_MAX_SECONDS = 1800
# The scene's next picture: its nextSleep or refresh interval, never sooner
# than a minute (the display takes about that to show one), and in five
# minutes when the render did not say.
MIN_RENDER_SECONDS = 60
DEFAULT_RENDER_SECONDS = 300
# How long a picture waits for a display that does not take it, unless the
# frame says otherwise (device_config.emdxWaitMinutes).
DEFAULT_WAIT_MINUTES = 24 * 60


def virtual_display(frame: Frame) -> str | None:
    """The EMDX a virtual frame shows on, or None."""
    device = frame.device if isinstance(frame.device, str) else ""
    if device not in SAMSUNG_EMDX_DEVICES or not is_virtual_frame(frame):
        return None
    return device


def virtual_display_size(frame: Frame) -> tuple[int, int] | None:
    """The display's own picture (an EM32DX's glass is portrait 1440x2560)."""
    device = virtual_display(frame)
    return device_dimensions(device) if device else None


def virtual_display_scene_size(frame: Frame) -> tuple[int, int] | None:
    """What the scene is drawn at: the display's picture, turned by the
    frame's rotation (an EM32DX hung in landscape is 2560x1440 at 90)."""
    size = virtual_display_size(frame)
    if size is None:
        return None
    width, height = size
    if int(frame.rotate or 0) % 180 == 90:
        return height, width
    return width, height


def virtual_display_frame_json(frame: Frame) -> dict:
    """What the render is told of the panel, as a Linux frame's runtime knows
    it: paper, by the panel's name, and Spectra 6's inks, so the picture is
    fitted to them (colors.autoFit) before they are dithered here."""
    colors = getattr(frame, "colors", None)
    return {
        "palette": [f"#{r:02x}{g:02x}{b:02x}" for r, g, b in palette_colors(getattr(frame, "palette", None))],
        "colors": colors if isinstance(colors, dict) else {},
        "pixelFormat": FOS_PIXEL_RGB565,
        "inks": "spectra6",
        "rotate": int(frame.rotate or 0) % 360,
        "panel": virtual_display(frame) or "",
    }


def virtual_display_pictures(frame: Frame, image, photo_palette: list[str] | None = None) -> tuple[bytes, bytes]:
    """The scene (an RGB PIL image at virtual_display_scene_size) as the
    display's PNG, turned to its shape and written in the pure inks
    (usb_disk_inked, the dither every Spectra 6 frame makes), and as the
    workspace sees it: the same dither upright, in the colors the inks look
    like."""
    from PIL import Image

    palette = panel_palette(FOS_PIXEL_4BPP_SPECTRA6, getattr(frame, "palette", None), photo_palette) or SPECTRA6_PALETTE
    inked = usb_disk_inked(rotate_for_panel(image, frame.rotate), palette)
    display = io.BytesIO()
    inked.save(display, format="PNG", optimize=True, bits=4)

    glass = inked.copy()
    flat: list[int] = []
    for rgb in palette:
        if max(rgb) <= 255:
            flat.extend(rgb)
    glass.putpalette(flat)
    rotate = int(frame.rotate or 0) % 360
    upright = glass.convert("RGB")
    if rotate == 90:
        upright = upright.transpose(Image.Transpose.ROTATE_90)
    elif rotate == 180:
        upright = upright.transpose(Image.Transpose.ROTATE_180)
    elif rotate == 270:
        upright = upright.transpose(Image.Transpose.ROTATE_270)
    workspace = io.BytesIO()
    upright.save(workspace, format="PNG")
    return display.getvalue(), workspace.getvalue()


# ------------------------------------------------------------------ the state
#
# One JSON record per frame (`display_state`), the picture waiting for the
# display beside it, and each push's download under its token.


def _state_key(frame_id: int) -> str:
    return f"frame:{frame_id}:display:state"


def _picture_key(frame_id: int) -> str:
    return f"frame:{frame_id}:display:picture"


def _serve_key(frame_id: int, token: str) -> str:
    return f"frame:{frame_id}:display:serve:{token}"


def _served_key(frame_id: int, token: str) -> str:
    return f"frame:{frame_id}:display:served:{token}"


async def display_state(redis, frame_id: int) -> dict:
    raw = await redis.get(_state_key(frame_id))
    if not raw:
        return {}
    try:
        state = json.loads(raw)
    except (ValueError, UnicodeDecodeError):
        return {}
    return state if isinstance(state, dict) else {}


async def save_display_state(redis, frame_id: int, state: dict) -> None:
    await redis.set(_state_key(frame_id), json.dumps(state, separators=(",", ":")))


async def held_picture(redis, frame_id: int) -> bytes | None:
    return await redis.get(_picture_key(frame_id))


async def drop_held_picture(redis, frame_id: int) -> None:
    await redis.delete(_picture_key(frame_id))


def render_wait_seconds(next_render: int | None) -> int:
    if next_render is None:
        return DEFAULT_RENDER_SECONDS
    return max(MIN_RENDER_SECONDS, int(next_render))


async def hold_display_picture(redis, frame: Frame, picture: bytes, next_render: int | None) -> None:
    """A new picture for the display: it goes at once (the service's next
    tick), and the scene draws again when it says."""
    now = time.time()
    await redis.set(_picture_key(int(frame.id)), picture)
    state = await display_state(redis, int(frame.id))
    state["due_at"] = now
    state["next_render_at"] = now + render_wait_seconds(next_render)
    await save_display_state(redis, int(frame.id), state)


async def forget_display(redis, frame_id: int) -> None:
    """A frame that no longer shows on a display (or is gone)."""
    await redis.delete(_state_key(frame_id), _picture_key(frame_id))


async def open_download(redis, frame_id: int, token: str, picture: bytes, file_name: str, content: str) -> None:
    key = _serve_key(frame_id, token)
    await redis.hset(key, mapping={"png": picture, "name": file_name, "content": content})
    await redis.expire(key, SERVE_TTL_SECONDS)


async def close_download(redis, frame_id: int, token: str) -> None:
    await redis.delete(_serve_key(frame_id, token), _served_key(frame_id, token))


async def download_served(redis, frame_id: int, token: str) -> bool:
    return bool(await redis.exists(_served_key(frame_id, token)))


def display_download_base(frame: Frame, local_address: str) -> str:
    """Where the display downloads from: the frame's backend address (the one
    every frame of this backend reaches it at), else, when that is this
    machine's own loopback or unset, the address the backend reached the
    display from, on the backend's port."""
    base = server_base_url(frame)
    host = str(frame.server_host or "").strip().strip("[]").lower()
    loopback = host in ("", "localhost") or host.endswith(".localhost")
    try:
        loopback = loopback or ipaddress.ip_address(host).is_loopback
    except ValueError:
        pass
    if base and not loopback:
        return base
    port = int(frame.server_port or 8989)
    address = f"[{local_address}]" if ":" in local_address else local_address
    return f"http://{address}:{port}"


# ------------------------------------------------------------------ the routes
#
# Public: the display has no credentials, only the URL the push named. A token
# lives for one push (SERVE_TTL_SECONDS at most) and is in no log.


def _valid_token(token: str) -> bool:
    return 16 <= len(token) <= 64 and all(c.isalnum() or c in "-_" for c in token)


@api_public.api_route("/frames/{id:int}/display/{token}/content.json", methods=["GET", "HEAD"])
async def api_virtual_display_content(id: int, token: str, redis=Depends(get_redis)):
    content = await redis.hget(_serve_key(id, token), "content") if _valid_token(token) else None
    if content is None:
        raise HTTPException(status_code=HTTPStatus.NOT_FOUND, detail="Not found")
    return Response(content=content, media_type="application/json", headers={"Cache-Control": "no-store"})


@api_public.api_route("/frames/{id:int}/display/{token}/{name}", methods=["GET", "HEAD"])
async def api_virtual_display_picture(id: int, token: str, name: str, request: Request, redis=Depends(get_redis)):
    record = await redis.hgetall(_serve_key(id, token)) if _valid_token(token) else {}
    stored_name = record.get(b"name") if record else None
    if not record or stored_name is None or stored_name.decode("utf-8", "replace") != name:
        raise HTTPException(status_code=HTTPStatus.NOT_FOUND, detail="Not found")
    picture: bytes = record[b"png"]
    total = len(picture)
    headers = {"Accept-Ranges": "bytes", "Cache-Control": "no-store"}
    byte_range = parse_byte_range(request.headers.get("range"), total)
    first, last, status = 0, total - 1, HTTPStatus.OK
    if request.headers.get("range") and byte_range is None:
        raise HTTPException(
            status_code=HTTPStatus.REQUESTED_RANGE_NOT_SATISFIABLE, headers={"Content-Range": f"bytes */{total}"}
        )
    if byte_range is not None:
        first, last = byte_range
        status = HTTPStatus.PARTIAL_CONTENT
        headers["Content-Range"] = f"bytes {first}-{last}/{total}"
    body = picture[first:last + 1]
    # The picture has gone out whole once an answer that holds its last byte
    # has been sent: the push waits for that (samsung_mdc.push `served`).
    finished = None
    if request.method == "GET" and last == total - 1:
        finished = BackgroundTask(_mark_served, redis, id, token)
    if request.method == "HEAD":
        headers["Content-Length"] = str(len(body))
        return Response(content=b"", status_code=status, media_type="image/png", headers=headers)
    return Response(content=body, status_code=status, media_type="image/png", headers=headers, background=finished)


async def _mark_served(redis, frame_id: int, token: str) -> None:
    key = _served_key(frame_id, token)
    await redis.set(key, "1")
    await redis.expire(key, SERVE_TTL_SECONDS)
