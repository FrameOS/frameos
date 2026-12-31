"""Server-side scene rendering for ESP32 thin clients.

PSRAM-less boards (ESP32-C3: TRMNL OG/BWRY, XTEINK X4; the classic ESP32)
cannot run the on-device renderer, so the backend renders their scenes and
the device blits the result. The rendering happens inside the same emscripten wasm bundle the
browser live-preview uses (frameos/tools/build_wasm.sh), hosted by a short-
lived Node subprocess (backend/tools/embedded_wasm_render.mjs).

Sandbox posture: user scene code (QuickJS) executes inside the wasm module,
never natively on the backend. The wasm runtime has no filesystem or socket
access; its HTTP hook goes through the harness' synchronous fetch shim,
giving scene apps the same outbound HTTP a physical frame has (the cloud
metadata address is blocked). The subprocess itself is bounded by a
wall-clock timeout and a concurrency cap so render storms cannot pile up
Node processes.
"""

from __future__ import annotations

import asyncio
import json
import os
import re
import shutil
from dataclasses import dataclass, field
from pathlib import Path

from app.models.frame import Frame, with_setting_grants
from app.utils.render_scale import normalize_render_scale
from app.utils.timezone import frame_timezone

REPO_ROOT = Path(__file__).resolve().parents[3]
RENDER_HARNESS = REPO_ROOT / "backend" / "tools" / "embedded_wasm_render.mjs"
RENDER_TIMEOUT_SECONDS = 30
# Renders are CPU-bound (a full QuickJS + pixie pass); two at a time keeps a
# fleet of polling thin clients from forking a Node per request. The queue
# behind those two slots is bounded too: past MAX_RENDER_WAITERS a request
# is refused with RenderQueueFull (the routes answer 503 + Retry-After) so a
# fleet polling faster than the backend renders parks a fixed number of
# coroutines, not one per poll for as long as the storm lasts.
RENDER_CONCURRENCY = 2
MAX_RENDER_WAITERS = 8
RENDER_RETRY_AFTER_SECONDS = 5
_render_semaphore = asyncio.Semaphore(RENDER_CONCURRENCY)
_render_waiters = 0


# A render with no device to stand in for (a virtual frame, a preview with no
# frame) still gets a ceiling on what its scene may allocate; without one the
# only bound is the wasm module's own 2 GiB, per render. Every sample scene
# renders a 4K canvas inside 120 MiB (2026-11-24), so 256 MiB is twice what a
# real scene needs there (and eight times that canvas); a bigger canvas gets
# eight times its own size.
RENDER_MEMORY_CEILING_BYTES = 256 * 1024 * 1024
RENDER_MEMORY_CEILING_MAX_BYTES = 1024 * 1024 * 1024


def render_memory_ceiling_bytes(width: int, height: int) -> int:
    canvas = max(0, width) * max(0, height) * 4
    return min(max(RENDER_MEMORY_CEILING_BYTES, canvas * 8), RENDER_MEMORY_CEILING_MAX_BYTES)


# What the render process is started with. It runs scene code (inside the
# wasm module) and its fetch children talk to the network; none of that needs
# what the backend's own environment holds (SECRET_KEY, DATABASE_URL,
# REDIS_URL, the cloud and storage credentials), and code that got out of the
# module should not find them there. Node itself needs its PATH and where to
# find its certificates; a proxy, when the host uses one.
RENDER_ENVIRONMENT_KEYS = (
    "PATH", "HOME", "TMPDIR", "TMP", "TEMP", "LANG", "LC_ALL", "TZ",
    "LD_LIBRARY_PATH", "NODE_OPTIONS", "NODE_EXTRA_CA_CERTS", "SSL_CERT_FILE", "SSL_CERT_DIR", "NIX_SSL_CERT_FILE",
    "HTTP_PROXY", "HTTPS_PROXY", "NO_PROXY", "http_proxy", "https_proxy", "no_proxy", "NODE_USE_ENV_PROXY",
)


def render_environment() -> dict[str, str]:
    return {key: os.environ[key] for key in RENDER_ENVIRONMENT_KEYS if key in os.environ}


class RenderQueueFull(Exception):
    """Every render slot is busy and the wait queue is at its cap."""

    retry_after = RENDER_RETRY_AFTER_SECONDS


def render_queue_depth() -> int:
    return _render_waiters

_WASM_ASSET_DIRS = (
    # Built by frameos/tools/build_wasm.sh (dev checkouts and the Docker
    # app-builder stage, which lands them in frontend/dist via Vite's public/).
    REPO_ROOT / "frontend" / "public" / "frameos-wasm",
    REPO_ROOT / "frontend" / "dist" / "frameos-wasm",
    # npm-package layout (frameos/wasm `npm run build`).
    REPO_ROOT / "frameos" / "wasm" / "dist" / "assets",
)


def wasm_assets_dir() -> Path | None:
    override = os.environ.get("FRAMEOS_WASM_DIR")
    candidates = ([Path(override)] if override else []) + list(_WASM_ASSET_DIRS)
    for candidate in candidates:
        if (candidate / "frameos.js").is_file() and (candidate / "frameos.wasm").is_file():
            return candidate
    return None


# What scene HTTP may reach from the renderer (embedded_wasm_render.mjs
# addressClass): public addresses; those and the LAN / VPN ranges (10/8,
# 172.16/12, 192.168/16, 100.64/10, fc00::/7); or everything but the cloud
# metadata address.
NETWORK_POLICY_PUBLIC = "public"
NETWORK_POLICY_PRIVATE = "private"
NETWORK_POLICY_ALL = "all"


def scene_network_policy(frame: Frame) -> str:
    """What a scene rendered here for ``frame`` may reach over HTTP.

    ``network.allowLocalNetworkAccess`` decides when it is set: true is
    everything (the backend host's own loopback and link-local included),
    false public addresses only. Unset, a physical frame rendered here (a
    thin client: an ESP32-C3, or an S3 rendered on the server) reaches the
    LAN and VPN ranges, as the device itself would: a frame managed by a
    self-hosted backend has no local-network block (docs/lan-access.md), and
    moving its scene onto the backend must not take its NAS or its VPN hosts
    away. The backend host's own addresses stay refused: they are not the
    frame's network. Anything else (a virtual frame, a preview) keeps the
    opt-in rule (the editor's preview: ``preview_network_policy``)."""
    from app.tasks.embedded_firmware import is_thin_client_frame

    network = getattr(frame, "network", None)
    allowed = network.get("allowLocalNetworkAccess") if isinstance(network, dict) else None
    if allowed is True:
        return NETWORK_POLICY_ALL
    if allowed is False or getattr(frame, "mode", None) != "embedded":
        return NETWORK_POLICY_PUBLIC
    return NETWORK_POLICY_PRIVATE if is_thin_client_frame(frame) else NETWORK_POLICY_PUBLIC


def preview_network_policy(frame: Frame) -> str:
    """What a scene in the editor's live preview of ``frame`` may reach
    through the backend's preview proxy (``scene_preview_proxy``): what the
    frame itself would, so a scene that works on the frame can be previewed.

    A physical frame managed by this backend has no local-network block
    (docs/lan-access.md), so its preview reaches the LAN and VPN ranges; a
    virtual frame keeps the opt-in rule (``network.allowLocalNetworkAccess``,
    the switch in its settings), and ``false`` on any frame is public
    addresses only. The proxy never goes past private ranges: loopback and
    link-local are the backend host's own, not the frame's network, and the
    relay forwards any method and headers."""
    from app.tasks.embedded_firmware import is_virtual_frame

    network = getattr(frame, "network", None)
    allowed = network.get("allowLocalNetworkAccess") if isinstance(network, dict) else None
    if allowed is False:
        return NETWORK_POLICY_PUBLIC
    if allowed is True or not is_virtual_frame(frame):
        return NETWORK_POLICY_PRIVATE
    return NETWORK_POLICY_PUBLIC


def thin_client_renderer_available() -> bool:
    return shutil.which("node") is not None and wasm_assets_dir() is not None and RENDER_HARNESS.is_file()


# The harness reports the post-render scene state and any assets the scene
# saved (written back to the host asset store) on stderr, one line each:
# `__FRAMEOS_SCENE_STATE__{"sceneId":...,"state":...}` and
# `__FRAMEOS_SAVED_ASSETS__{"files":[...],"skippedOverBudget":n}`.
_STATE_MARKER = "__FRAMEOS_SCENE_STATE__"
_SAVED_ASSETS_MARKER = "__FRAMEOS_SAVED_ASSETS__"
# A render that had an allocation refused, as a board (app/utils/device_limits.py)
# or under the ceiling every render has:
# `__FRAMEOS_OUT_OF_MEMORY__{"refusedBytes":...,"usedBytes":...,"limitBytes":...,"overheadBytes":...}`,
# the last the part of the ceiling a board does not have (the runtime's RGBX
# canvas beside the board's: frameos_wasm_board_overhead).
_OUT_OF_MEMORY_MARKER = "__FRAMEOS_OUT_OF_MEMORY__"
# The scene's own log lines (onFrameosLog), one JSON payload each.
_SCENE_LOG_PREFIX = "[scene] "
MAX_SCENE_LOG_LINES = 200


@dataclass
class SceneRender:
    """One render. ``rgba`` is None when it failed, and ``error`` says why;
    ``out_of_memory`` is set when the device ceiling refused an allocation."""

    rgba: bytes | None
    state: dict | None = None
    saved_assets: dict | None = None
    error: str | None = None
    out_of_memory: dict | None = None
    scene_logs: list[str] = field(default_factory=list)
    # A photo's own dither palette in effect after the render (["#rrggbb",
    # …]); None from a bundle without frameos_wasm_render_palette.
    palette: list[str] | None = None
    # The panel's own bytes, packed and turned by the runtime, when
    # ``pack_panel`` asked and the frame's dither is FrameOS Warm.
    packed: bytes | None = None


# A render puts at most this many of its scene's error lines on the frame's log.
MAX_RENDER_ERROR_LINES = 19


def render_error_lines(scene_logs: list[str]) -> list[str]:
    """What went wrong in a render, as JSON lines for the frame's log: a line
    whose event starts with "error" or that carries an `error` key, or a plain
    line with the word (the cloud's rule, isRenderErrorLine in
    scene-render.ts)."""
    lines: list[str] = []
    for line in scene_logs:
        try:
            entry = json.loads(line)
        except ValueError:
            entry = None
        if isinstance(entry, dict):
            if "error" in entry or str(entry.get("event") or "").startswith("error"):
                lines.append(line)
        elif re.search(r"\berror\b", line, re.IGNORECASE):
            lines.append(json.dumps({"event": "log", "message": line[:2000]}))
        if len(lines) == MAX_RENDER_ERROR_LINES:
            break
    return lines


def _parse_marker(stderr_text: str, marker: str) -> dict | None:
    for line in reversed(stderr_text.splitlines()):
        if not line.startswith(marker):
            continue
        try:
            payload = json.loads(line[len(marker):])
        except ValueError:
            return None
        return payload if isinstance(payload, dict) else None
    return None


async def render_scene(
    frame: Frame,
    width: int,
    height: int,
    *,
    scene_id: str | None = None,
    settings: dict | None = None,
    scenes_override: list | None = None,
    scene_states: dict | None = None,
    assets_dir: str | None = None,
    save_assets=None,
    assets_write_budget: int | None = None,
    board: dict | None = None,
    control_events: list[dict] | None = None,
    device_input: dict | None = None,
    now_ms: int | None = None,
    frame_json: dict | None = None,
    kept_state: str | None = None,
    pack_panel: bool = False,
    timeout: float = RENDER_TIMEOUT_SECONDS,
) -> SceneRender:
    """One frame of the scene, with its post-render state and saved assets.

    A None image means "no render available" (no scenes, no toolchain, render
    error, timeout) — the caller falls back to the diagnostic bitmap. Failures
    are expected operational states here, not exceptions: the device keeps
    polling, and a broken scene must not take the endpoint down with it.

    ``scene_states`` ({sceneId: state}) seeds backend-persisted scene state
    into the renderer; ``assets_dir`` is a host directory preloaded into the
    wasm filesystem at the frame's asset path (virtual frames), and files the
    scene saves there (saveAssets-enabled apps) are written back to it, up to
    ``assets_write_budget`` bytes; ``save_assets`` is the frame's saveAssets
    config forwarded to the runtime. The returned state is
    {"sceneId": ..., "state": {...}} and the saved-assets report is
    {"files": [...], "skippedOverBudget": n}; either is None when unavailable.
    ``board`` (device_limits.RenderDevice.board: an ESP32's PSRAM, its panel's
    format, its rotation and its FrameOS) renders as that board, in the heap
    its panel leaves: the runtime works its own ceiling out (the canvas rule,
    frameos_wasm_set_board), and no number of it is made here. ``control_events``
    ([{"name", "payload", "origin"}]) are the events a control plane sent a
    thin client since its last pull, and ``device_input`` ({"nowMs",
    "edges", "events"?}, embedded_device.embedded_device_input) what it
    relayed: button edges, and an ESP32's events from its own producers; the
    scene hears both before the render, each relayed one from its own origin
    (frameos/relayed_input.nim). ``frame_json`` ({"eventMap"?, "palette"?,
    "colors"?, "pixelFormat"?, "gpioButtons"?, "rotate"?, "panel"?}) is what else of
    frame.json a frame's own runtime keeps (frameos_wasm_set_frame).
    ``kept_state`` is what the frame's last render process kept for the next
    (a JSON string the runtime wrote, handed back as it came: the UIs on the
    glass, the field with the keyboard, its text, how far a list scrolled, and
    what each app kept with ``frameos.remember``); the returned state's
    ``keptState`` is what this one keeps. ``pack_panel`` asks the runtime to
    pack the picture for the panel ``frame_json`` names where its look is
    FrameOS Warm, which no packer here draws (docs/server-rendering.md
    "Packing").
    """
    source = scenes_override if scenes_override is not None else frame.scenes
    scenes = with_setting_grants(frame, [scene for scene in (source or []) if isinstance(scene, dict)])
    if not scenes:
        return SceneRender(None, error="There is no scene to render.")
    node = shutil.which("node")
    assets = wasm_assets_dir()
    if node is None or assets is None or not RENDER_HARNESS.is_file():
        return SceneRender(None, error="The scene renderer is not available (Node.js or the wasm runtime is missing).")

    network_policy = scene_network_policy(frame)
    request = {
        "assetsDir": str(assets),
        "width": int(width),
        "height": int(height),
        "name": frame.name or f"frame {frame.id}",
        "timeZone": frame_timezone(frame.timezone),
        "settingsJson": json.dumps(settings or {}),
        "scenesJson": json.dumps(scenes, separators=(",", ":")),
        # What the scene's HTTP may reach (scene_network_policy). The renderer
        # runs on the backend's network, so this is what keeps a published
        # scene away from the router, HA and the NAS where the frame itself
        # would not reach them. allowLocalNetwork is the older harness's word.
        "networkPolicy": network_policy,
        "allowLocalNetwork": network_policy == "all",
    }
    if scene_id:
        request["sceneId"] = scene_id
    if scene_states:
        request["statesJson"] = json.dumps(scene_states, separators=(",", ":"))
    if assets_dir:
        request["frameAssetsRoot"] = assets_dir
    if save_assets is not None:
        request["saveAssetsJson"] = json.dumps(save_assets)
    if assets_write_budget is not None:
        request["assetsWriteBudget"] = max(0, int(assets_write_budget))
    if board:
        request["board"] = board
    else:
        request["memoryCeilingBytes"] = render_memory_ceiling_bytes(int(width), int(height))
    # The frame's render scale (frame.json `renderScale`): what a UI from a
    # .tsx/.jsx app is laid out for. 0 (automatic, and every preview with no
    # frame) is left to the runtime, which works it out from width and height.
    render_scale = normalize_render_scale(getattr(frame, "render_scale", None))
    if render_scale > 0:
        request["renderScale"] = render_scale
    if control_events:
        request["controlEventsJson"] = json.dumps(control_events, separators=(",", ":"))
    if device_input and (device_input.get("edges") or device_input.get("events")):
        request["deviceInputJson"] = json.dumps(device_input, separators=(",", ":"))
    # The scene's clock (docs/server-rendering.md "Deep sleep"): a picture
    # drawn ahead of a sleeping frame's wake renders as of the wake, so a
    # clock face shows the minute the frame wakes into. The harness shifts
    # Date.now inside its own process only (the scene's HTTP runs in child
    # processes on the real clock).
    if now_ms is not None:
        request["nowMs"] = int(now_ms)
    if frame_json:
        request["frameJson"] = json.dumps(frame_json, separators=(",", ":"))
    if kept_state:
        request["keptStateJson"] = kept_state
    if pack_panel:
        request["packPanel"] = True

    expected = int(width) * int(height) * 4
    global _render_waiters
    if _render_semaphore.locked() and _render_waiters >= MAX_RENDER_WAITERS:
        raise RenderQueueFull()
    _render_waiters += 1
    try:
        await _render_semaphore.acquire()
    finally:
        _render_waiters -= 1
    try:
        process = await asyncio.create_subprocess_exec(
            node,
            str(RENDER_HARNESS),
            stdin=asyncio.subprocess.PIPE,
            stdout=asyncio.subprocess.PIPE,
            stderr=asyncio.subprocess.PIPE,
            env=render_environment(),
        )
        try:
            stdout, stderr = await asyncio.wait_for(
                process.communicate(json.dumps(request).encode("utf-8")),
                timeout=timeout,
            )
        except asyncio.TimeoutError:
            process.kill()
            await process.wait()
            return SceneRender(None, error=f"The scene did not render within {int(timeout)} seconds.")
    finally:
        _render_semaphore.release()

    stderr_text = stderr.decode("utf-8", errors="replace")
    scene_logs = [
        line[len(_SCENE_LOG_PREFIX):] for line in stderr_text.splitlines() if line.startswith(_SCENE_LOG_PREFIX)
    ][-MAX_SCENE_LOG_LINES:]
    state = _parse_marker(stderr_text, _STATE_MARKER)
    packed_bytes = state.pop("packedBytes", 0) if isinstance(state, dict) else 0
    if process.returncode != 0 or len(stdout) != expected + packed_bytes:
        detail = stderr_text.strip().splitlines()
        tail = detail[-1] if detail else f"exit {process.returncode}"
        # Log through print (uvicorn stdout); the device-facing endpoint has
        # no frame log context worth spamming on every poll.
        print(f"embedded_render: frame {frame.id} scene render failed: {tail}")
        return SceneRender(
            None,
            error=tail.removeprefix("embedded_wasm_render: "),
            out_of_memory=_parse_marker(stderr_text, _OUT_OF_MEMORY_MARKER),
            scene_logs=scene_logs,
        )
    # The state report also says when the scene wants its next picture
    # (`nextSleep`, -1 when the render set none; `refreshInterval`, 0 when
    # the scene has none): kept in it for the render pull
    # (embedded_device.next_render_seconds).
    palette = state.pop("palette", None) if isinstance(state, dict) else None
    return SceneRender(
        stdout[:expected],
        state=state,
        saved_assets=_parse_marker(stderr_text, _SAVED_ASSETS_MARKER),
        scene_logs=scene_logs,
        palette=[color for color in palette if isinstance(color, str)] if isinstance(palette, list) else None,
        packed=stdout[expected:] or None,
    )


async def render_scene_rgba_and_state(
    frame: Frame,
    width: int,
    height: int,
    *,
    scene_id: str | None = None,
    settings: dict | None = None,
    scenes_override: list | None = None,
    scene_states: dict | None = None,
    assets_dir: str | None = None,
    save_assets=None,
    assets_write_budget: int | None = None,
    control_events: list[dict] | None = None,
    device_input: dict | None = None,
    scene_logs: list[str] | None = None,
    now_ms: int | None = None,
    frame_json: dict | None = None,
    render_palette: list[str] | None = None,
    kept_state: str | None = None,
    panel_packed: list[bytes] | None = None,
    timeout: float = RENDER_TIMEOUT_SECONDS,
) -> tuple[bytes | None, dict | None, dict | None]:
    """render_scene as (RGBA bytes, post-render state, saved assets). The
    scene's own log lines are appended to ``scene_logs`` when one is given
    (behind a ``render:error`` with the reason when there is no picture),
    a photo's own dither palette to ``render_palette``, and the picture the
    runtime packed for the panel (FrameOS Warm) to ``panel_packed``."""
    result = await render_scene(
        frame,
        width,
        height,
        scene_id=scene_id,
        settings=settings,
        scenes_override=scenes_override,
        scene_states=scene_states,
        assets_dir=assets_dir,
        save_assets=save_assets,
        assets_write_budget=assets_write_budget,
        control_events=control_events,
        device_input=device_input,
        now_ms=now_ms,
        frame_json=frame_json,
        kept_state=kept_state,
        pack_panel=panel_packed is not None,
        timeout=timeout,
    )
    if scene_logs is not None:
        if result.rgba is None and result.error:
            scene_logs.append(json.dumps({"event": "render:error", "error": result.error}))
        scene_logs.extend(result.scene_logs)
    if render_palette is not None and result.palette:
        render_palette.extend(result.palette)
    if panel_packed is not None and result.packed:
        panel_packed.append(result.packed)
    return result.rgba, result.state, result.saved_assets


async def render_scene_rgba(
    frame: Frame,
    width: int,
    height: int,
    *,
    scene_id: str | None = None,
    settings: dict | None = None,
    scenes_override: list | None = None,
    timeout: float = RENDER_TIMEOUT_SECONDS,
) -> bytes | None:
    """Image-only wrapper around render_scene_rgba_and_state (thin clients)."""
    rgba, _state, _saved = await render_scene_rgba_and_state(
        frame,
        width,
        height,
        scene_id=scene_id,
        settings=settings,
        scenes_override=scenes_override,
        timeout=timeout,
    )
    return rgba
