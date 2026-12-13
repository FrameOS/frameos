from __future__ import annotations

import ast
import re
from pathlib import Path

from app.models.frame import Frame
from app.tasks.embedded_firmware import (
    embedded_panel_for_device,
    embedded_provisioning_plan,
    ensure_embedded_frame_defaults,
)

# The sleep mark: the small moon a deep-sleeping frame draws over its picture
# (draw_sleep_mark in fos_client.c), and the setting `sleep_mark` that turns
# it off. The firmware draws it on e-paper with a partial waveform alone, and
# both settings panels offer the switch on those panels alone, off a list of
# their own (frontend/src/utils/sleepMark.ts): this reads it against the
# firmware's table.

REPO_ROOT = Path(__file__).resolve().parents[4]
ESP32_DIR = REPO_ROOT / "embedded" / "esp32"
PANEL_TABLE = ESP32_DIR / "components" / "frameos_display" / "generate_panel_table.py"
SLEEP_MARK_TS = REPO_ROOT / "frontend" / "src" / "utils" / "sleepMark.ts"
PRESET = "seeed_reterminal_sticky"


def _partial_panels() -> set[str]:
    for node in ast.parse(PANEL_TABLE.read_text()).body:
        if isinstance(node, ast.Assign) and [getattr(t, "id", "") for t in node.targets] == ["PARTIAL_PANELS"]:
            return set(ast.literal_eval(node.value))
    raise AssertionError("PARTIAL_PANELS is gone from generate_panel_table.py")


def _frame(**device_config) -> Frame:
    frame = Frame(
        id=7,
        embedded={"hardwarePreset": PRESET},
        server_host="host",
        server_api_key="key",
        network={"wifiSSID": "net"},
        device_config={"hardwarePreset": PRESET, **device_config},
    )
    ensure_embedded_frame_defaults(frame)
    return frame


def test_the_panels_the_switch_is_offered_on_are_the_ones_that_draw_the_mark():
    source = SLEEP_MARK_TS.read_text()
    listed = source[source.index("SLEEP_MARK_PANELS") :]
    listed = set(re.findall(r"^\s*'(\w+)',", listed[: listed.index("])")], re.MULTILINE))
    # The X4 Pro's name asks its glass at boot and runs one of the two it names.
    assert listed == _partial_panels() | {"EPD_4in26_X4PRO"}
    # Each is the panel of a device a backend can name, behind `waveshare.`.
    for panel in listed:
        assert embedded_panel_for_device(f"waveshare.{panel}") == panel


def test_the_provisioning_plan_carries_it_only_when_set():
    def provisioned(**device_config) -> dict[str, str]:
        plan = embedded_provisioning_plan(_frame(**device_config))
        assert plan["supported"], plan["blockers"]
        return {setting["key"]: setting["value"] for setting in plan["settings"]}

    assert "sleep_mark" not in provisioned()
    assert provisioned(sleepMark=False)["sleep_mark"] == "0"
    assert provisioned(sleep_mark=True)["sleep_mark"] == "1"
    assert "sleep_mark" not in provisioned(sleepMark="off")
