"""The backend reads the canvas rule from the wasm runtime and has no copy of
it (app/utils/canvas_rule.py). The rule itself is held to its corpus where it
is compiled: frameos/src/frameos/tests/test_canvas_rule.nim, and against the
bundle's exports frameos/tools/wasm_canvas_rule.mjs. Here: that the reader
asks once, says so when it cannot ask, and that what needs a number without a
render (the deploy drawer's memory plan, the provisioning plan) says so too."""

import json
import shutil
from pathlib import Path

import pytest

from app.models.frame import Frame
from app.tasks.embedded_firmware import (
    check_embedded_panel_fits_memory,
    embedded_firmware_layout_for_frame,
    embedded_provisioning_plan,
)
from app.utils import canvas_rule
from app.utils.canvas_rule import CanvasRuleUnavailable, PanelCanvas, ask, panel_canvas

FIXTURES = json.loads((Path(__file__).resolve().parents[4] / "docs" / "device-limits-fixtures.json").read_text())
MB = 1024 * 1024


@pytest.fixture
def no_runtime(monkeypatch):
    """A backend with no Node: nothing kept, nothing to ask."""
    canvas_rule.forget()

    def unavailable():
        raise CanvasRuleUnavailable("Node.js is not installed on this backend")

    monkeypatch.setattr(canvas_rule, "_find_runtime", unavailable)
    yield
    canvas_rule.forget()


@pytest.mark.parametrize("case", FIXTURES["cases"], ids=lambda case: case["name"])
def test_the_corpus_through_the_backends_reader(case):
    panel = (case["width"], case["height"], case["psramBytes"], case.get("pixelFormat") or 0)
    rotate = case["rotate"] if isinstance(case.get("rotate"), int) else -1
    heap, overhead, bits = ask(
        ("frameos_wasm_board_heap_bytes", *panel, rotate),
        ("frameos_wasm_board_overhead_bytes", *panel),
        ("frameos_wasm_canvas_bits", *panel),
    )
    assert heap + overhead == case["memoryBytes"]
    assert overhead == case["previewOverheadBytes"]
    assert bits == case["canvasBytesPerPixel"] * 8


@pytest.mark.parametrize(
    "case", FIXTURES["canvasRotation"]["cases"], ids=lambda case: f"{case['rotate']}@{case['firmwareVersion']}"
)
def test_the_corpus_rotations_from_the_version_a_frame_reports(case):
    """What stays the backend's: reading the version a frame said it runs
    into three numbers. From which FrameOS a board shares is the rule's."""
    from app.utils.device_limits import firmware_numbers

    # A rotation nobody knows is -1 to the rule, as to its answer.
    rotate = case["rotate"] if isinstance(case["rotate"], int) else -1
    (rotation,) = ask(
        ("frameos_wasm_canvas_rotation", case.get("pixelFormat") or 0, rotate, *firmware_numbers(case["firmwareVersion"]))
    )
    assert rotation == (-1 if case["expected"] is None else case["expected"])


def test_a_panels_canvas_and_what_its_renderer_needs():
    # A colour panel draws in 565 whatever the PSRAM; a sixteen-grey one in
    # half a byte a pixel, another grey or black-and-white one in luma.
    assert panel_canvas(800, 480, 8 * MB, 7) == PanelCanvas(16, 800 * 480 * 2, 800 * 480 * 2 + 400 * 480 + 1536 * 1024, 1536 * 1024)
    assert panel_canvas(1200, 1600, 16 * MB, 7).bits_per_pixel == 16
    assert panel_canvas(1872, 1404, 8 * MB, 8).bits_per_pixel == 4
    assert panel_canvas(1872, 1404, 8 * MB, 8).canvas_bytes == 936 * 1404
    assert panel_canvas(800, 480, 8 * MB, 1).bits_per_pixel == 8
    assert panel_canvas(800, 480, 8 * MB, 4).bits_per_pixel == 8
    assert panel_canvas(800, 480, 8 * MB, 2).bits_per_pixel == 16
    assert panel_canvas(0, 0, 8 * MB, 7).bits_per_pixel == 0
    # 800x480 black and white: a luma canvas, the packed bits and the reserve.
    assert panel_canvas(800, 480, 8 * MB, 1).render_psram_bytes == 800 * 480 + 100 * 480 + 1536 * 1024
    # The SenseCAP Indicator's LCD: a 565 canvas, the packed buffer and the
    # three frame buffers it scans, each 460.8 KB, plus the reserve.
    assert panel_canvas(480, 480, 8 * MB, 9).render_psram_bytes == 5 * 480 * 480 * 2 + 1536 * 1024
    # 1200x1600 Spectra 6: 3.84 MB of canvas, 960 KB packed, the reserve.
    assert 6_300_000 < panel_canvas(1200, 1600, 8 * MB, 7).render_psram_bytes < 6_400_000


@pytest.fixture
def as_written():
    """The module as it is written, whatever the suite put in the place of
    its two doors (conftest.py `canvas_rule_for_the_suite`)."""
    import importlib.util
    import sys

    spec = importlib.util.spec_from_file_location("canvas_rule_as_written", canvas_rule.__file__)
    module = importlib.util.module_from_spec(spec)
    sys.modules[spec.name] = module
    try:
        spec.loader.exec_module(module)
        yield module
    finally:
        del sys.modules[spec.name]


def test_a_board_is_asked_about_once(monkeypatch):
    canvas_rule.forget()
    asked: list[list] = []
    run = canvas_rule._run

    def counted(node, assets, calls):
        asked.append(list(calls))
        return run(node, assets, calls)

    monkeypatch.setattr(canvas_rule, "_run", counted)
    first = panel_canvas(800, 480, 8 * MB, 7)
    assert len(asked) == 1 and len(asked[0]) == 4
    assert panel_canvas(800, 480, 8 * MB, 7) == first
    assert len(asked) == 1
    # Another board asks only what is new, in one process.
    panel_canvas(1200, 1600, 8 * MB, 1)
    assert len(asked) == 2 and len(asked[1]) == 3  # the reserve is known already
    # Another bundle on disk: nothing of the old one's is kept.
    node, assets, bundle = canvas_rule._find_runtime()
    monkeypatch.setattr(canvas_rule, "_find_runtime", lambda: (node, assets, (*bundle[:2], bundle[2] + 1)))
    canvas_rule._looked = None
    assert panel_canvas(800, 480, 8 * MB, 7) == first
    assert len(asked) == 3 and len(asked[2]) == 4
    canvas_rule.forget()


def test_a_tool_that_fails_is_no_answer(as_written, monkeypatch, tmp_path):
    """Whatever goes wrong on the way (a bundle from before the exports, a
    runtime that does not start, an answer that is no number) is
    `CanvasRuleUnavailable` with the tool's own last line, never a number."""
    import subprocess

    rule = as_written
    monkeypatch.setattr(rule, "_find_runtime", lambda: ("node", tmp_path, (str(tmp_path), 0, 0)))

    def run(outcome):
        def fake(command, **kwargs):
            assert command == ["node", str(rule.RULE_TOOL), str(tmp_path)]
            assert json.loads(kwargs["input"]) == [["frameos_wasm_canvas_bits", 800, 480, 8 * MB, 7]]
            if isinstance(outcome, Exception):
                raise outcome
            return subprocess.CompletedProcess(command, *outcome)

        monkeypatch.setattr(rule.subprocess, "run", fake)
        return rule.ask(("frameos_wasm_canvas_bits", 800, 480, 8 * MB, 7))

    with pytest.raises(rule.CanvasRuleUnavailable, match="older than the canvas rule's exports"):
        run((2, "", "wasm_canvas_rule: the wasm runtime in /x has no frameos_wasm_canvas_bits: it is older than the canvas rule's exports\n"))
    with pytest.raises(rule.CanvasRuleUnavailable, match="exit code 1"):
        run((1, "", ""))
    for outcome in ((0, "[16, 4]", ""), (0, "[16.5]", ""), (0, "[true]", ""), (0, "sixteen", ""), (0, "{}", "")):
        with pytest.raises(rule.CanvasRuleUnavailable):
            run(outcome)
    with pytest.raises(rule.CanvasRuleUnavailable, match="did not answer"):
        run(subprocess.TimeoutExpired("node", 20))
    with pytest.raises(rule.CanvasRuleUnavailable, match="did not answer"):
        run(OSError("exec format error"))
    # No failure was kept as an answer: the next ask goes to the tool again.
    assert run((0, "[16]", "")) == [16]


def test_the_runtime_is_found_or_said_missing(as_written, monkeypatch, tmp_path):
    from app.utils import embedded_render

    rule = as_written
    call = ("frameos_wasm_canvas_bits", 800, 480, 8 * MB, 7)
    monkeypatch.setattr(rule, "RUNTIME_LOOK_SECONDS", 0)
    monkeypatch.setattr(rule.shutil, "which", lambda _name: "/usr/bin/node")
    monkeypatch.setattr(embedded_render, "wasm_assets_dir", lambda: None)
    with pytest.raises(rule.CanvasRuleUnavailable, match="no wasm runtime"):
        rule.ask(call)
    monkeypatch.setattr(embedded_render, "wasm_assets_dir", lambda: tmp_path)
    with pytest.raises(rule.CanvasRuleUnavailable, match="cannot be read"):
        rule.ask(call)
    monkeypatch.setattr(rule.shutil, "which", lambda _name: None)
    with pytest.raises(rule.CanvasRuleUnavailable, match="Node.js is not installed"):
        rule.ask(call)


def test_node_and_the_bundle_answer_as_the_corpus_has_it(as_written):
    """Where this machine has a runtime, the real way: Node, the tool, the
    bundle. A bundle from before the rule's exports says so."""
    from app.utils.embedded_render import wasm_assets_dir

    assets = wasm_assets_dir()
    if shutil.which("node") is None or assets is None or not (assets / "frameos.wasm").is_file():
        pytest.skip("no Node or no wasm runtime on this machine")
    rule = as_written
    case = FIXTURES["cases"][0]
    panel = (case["width"], case["height"], case["psramBytes"], case.get("pixelFormat") or 0)
    try:
        (bits,) = rule.ask(("frameos_wasm_canvas_bits", *panel))
    except rule.CanvasRuleUnavailable as error:
        assert "older than the canvas rule's exports" in str(error)
        pytest.skip("the wasm runtime here is from before the canvas rule's exports")
    assert bits == case["canvasBytesPerPixel"] * 8


def test_without_a_runtime_the_drawer_draws_no_render_memory(no_runtime):
    frame = Frame(id=1, mode="embedded", device="waveshare.EPD_7in5_V2")
    ram = embedded_firmware_layout_for_frame(frame)["ram"]
    assert ram["renderMemoryUnknown"] == "Node.js is not installed on this backend"
    for key in ("canvasBufferBytes", "rgbaBufferBytes", "canvasBytesPerPixel", "renderReserveBytes", "renderWorkingBytes"):
        assert key not in ram
    # What needs no rule is there as before.
    assert ram["psramBytes"] == 8 * MB and ram["packedBufferBytes"] == 100 * 480


def test_without_a_runtime_the_plan_says_it_could_not_check(no_runtime):
    frame = Frame(
        id=1, mode="embedded", name="f", device="waveshare.EPD_7in5_V2", frame_host="f.local",
        server_host="backend.local", server_port=8989, server_api_key="key",
        network={"wifiSSID": "net", "wifiPassword": "password"},
    )
    with pytest.raises(CanvasRuleUnavailable):
        check_embedded_panel_fits_memory(frame)
    warnings = embedded_provisioning_plan(frame)["warnings"]
    assert any(
        "could not be checked here (Node.js is not installed on this backend)" in warning
        and "renders as a thin client if it does not fit" in warning
        for warning in warnings
    ), warnings
