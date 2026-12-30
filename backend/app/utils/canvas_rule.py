"""The canvas rule, asked of the wasm runtime.

What an ESP32's scene canvas is (4, 8 or 16 bits a pixel, by its panel), the
PSRAM its renderer needs for a panel and the heap that panel leaves its
scenes are one rule, one C file the firmware decides by
(frameos/src/frameos/canvas/fos_canvas_rule.c, docs/esp32-memory.md "The
canvas rule"). The wasm build of the runtime exports it, and this backend
reads it there, through Node (backend/tools/wasm_canvas_rule.mjs): it has no
copy of the rule, so it cannot differ from the frame.

A render needs none of this: it tells the runtime the board
(``RenderDevice.board()``, ``frameos_wasm_set_board``) and the runtime works
its own ceiling out. What is asked here is the two places that want a number
with no render: the deploy drawer's memory plan and the provisioning plan's
"does this panel fit" (app/tasks/embedded_firmware.py).

Starting Node and the runtime is 45 to 100 ms; an answer is kept for as long
as the bundle on disk is the same one (looked at once a second at most), so
a board is asked about once a process and costs a dictionary lookup after. A
backend with no Node or no bundle raises ``CanvasRuleUnavailable`` and its
callers say so: there is no second way to the answer.
"""

from __future__ import annotations

import json
import shutil
import subprocess
import threading
import time
from dataclasses import dataclass
from pathlib import Path

REPO_ROOT = Path(__file__).resolve().parents[3]
RULE_TOOL = REPO_ROOT / "backend" / "tools" / "wasm_canvas_rule.mjs"
RULE_TIMEOUT_SECONDS = 20
# How long Node's path and the bundle found on disk are taken to be the same.
RUNTIME_LOOK_SECONDS = 1.0

Call = tuple[str | int, ...]


class CanvasRuleUnavailable(Exception):
    """This backend cannot ask the wasm runtime: no Node, no bundle, a bundle
    from before the rule's exports, or a runtime that did not start."""


Runtime = tuple[str, Path, tuple[str, int, int]]

_lock = threading.Lock()
# The answers of one bundle (its path, size and mtime).
_bundle: tuple[str, int, int] | None = None
_answers: dict[Call, int] = {}
_looked: tuple[float, Runtime | CanvasRuleUnavailable] | None = None


def _runtime() -> Runtime:
    """Node, the bundle and what tells that bundle from another, or why
    there is none (``CanvasRuleUnavailable``): looked for again a second on,
    so a list of frames costs one look and a runtime built since is found."""
    global _looked
    now = time.monotonic()
    if _looked is None or now - _looked[0] >= RUNTIME_LOOK_SECONDS:
        found: Runtime | CanvasRuleUnavailable
        try:
            found = _find_runtime()
        except CanvasRuleUnavailable as error:
            found = error
        _looked = (now, found)
    if isinstance(_looked[1], CanvasRuleUnavailable):
        raise CanvasRuleUnavailable(str(_looked[1]))
    return _looked[1]


def _find_runtime() -> Runtime:
    from app.utils.embedded_render import wasm_assets_dir

    node = shutil.which("node")
    if node is None:
        raise CanvasRuleUnavailable("Node.js is not installed on this backend")
    assets = wasm_assets_dir()
    if assets is None:
        raise CanvasRuleUnavailable("this backend has no wasm runtime (frameos/tools/build_wasm.sh builds it)")
    if not RULE_TOOL.is_file():
        raise CanvasRuleUnavailable(f"{RULE_TOOL} is missing")
    try:
        stat = (assets / "frameos.wasm").stat()
    except OSError as error:
        raise CanvasRuleUnavailable(f"the wasm runtime cannot be read ({error})") from error
    return node, assets, (str(assets), stat.st_size, stat.st_mtime_ns)


def _run(node: str, assets: Path, calls: list[Call]) -> list[int]:
    """One Node process for all of ``calls``."""
    from app.utils.embedded_render import render_environment

    try:
        done = subprocess.run(
            [node, str(RULE_TOOL), str(assets)],
            input=json.dumps(calls),
            capture_output=True,
            text=True,
            timeout=RULE_TIMEOUT_SECONDS,
            env=render_environment(),
            check=False,
        )
    except (OSError, subprocess.TimeoutExpired) as error:
        raise CanvasRuleUnavailable(f"the wasm runtime did not answer ({error})") from error
    if done.returncode != 0:
        reason = (done.stderr or "").strip().splitlines()[-1:] or [f"exit code {done.returncode}"]
        raise CanvasRuleUnavailable(reason[0])
    try:
        answers = json.loads(done.stdout)
    except ValueError as error:
        raise CanvasRuleUnavailable(f"the wasm runtime's answer is not JSON ({error})") from error
    if (
        not isinstance(answers, list)
        or len(answers) != len(calls)
        or not all(isinstance(answer, int) and not isinstance(answer, bool) for answer in answers)
    ):
        raise CanvasRuleUnavailable("the wasm runtime's answer is not one whole number a call")
    return answers


def ask(*calls: Call) -> list[int]:
    """The runtime's answer to each call, ``(export, number, ...)``, in order.
    Raises ``CanvasRuleUnavailable``."""
    global _bundle, _answers
    with _lock:
        node, assets, bundle = _runtime()
        if bundle != _bundle:
            _bundle, _answers = bundle, {}
        missing = [call for call in dict.fromkeys(calls) if call not in _answers]
        if missing:
            for call, answer in zip(missing, _run(node, assets, missing)):
                _answers[call] = answer
        return [_answers[call] for call in calls]


def forget() -> None:
    """Drop what was kept (the tests)."""
    global _bundle, _answers, _looked
    with _lock:
        _bundle, _answers, _looked = None, {}, None


@dataclass(frozen=True)
class PanelCanvas:
    """What the firmware does with a panel of this size and format on a
    module with this much PSRAM."""

    # 4 (sixteen greys), 8 (luma) or 16 (RGB 5/6/5); 0 with no size.
    bits_per_pixel: int
    canvas_bytes: int
    # The canvas, the packed picture, an LCD's frame buffers and the reserve:
    # more than the module has, and the firmware renders nothing itself.
    render_psram_bytes: int
    # What the renderer needs beside any panel.
    render_reserve_bytes: int


def panel_canvas(width: int, height: int, psram_bytes: int, pixel_format: int | None) -> PanelCanvas:
    """Raises ``CanvasRuleUnavailable``."""
    panel = (max(0, int(width)), max(0, int(height)), max(0, int(psram_bytes)), int(pixel_format or 0))
    bits, canvas_bytes, render_psram_bytes, reserve = ask(
        ("frameos_wasm_canvas_bits", *panel),
        ("frameos_wasm_canvas_bytes", *panel),
        ("frameos_wasm_render_psram_bytes", *panel),
        # With no panel, the reserve alone.
        ("frameos_wasm_render_psram_bytes", 0, 0, 0, 0),
    )
    return PanelCanvas(bits, canvas_bytes, render_psram_bytes, reserve)
