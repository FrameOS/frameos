"""The 7.5" B's quick black-and-white refresh on an ESP32: the provisioning plan
carries it only when it is set (device_config `partialRefresh`), and the names
are the contract's."""
import json
from pathlib import Path

from app.models.frame import Frame
from app.tasks.embedded_firmware import (
    EMBEDDED_PARTIAL_REFRESH,
    embedded_provisioning_plan,
    ensure_embedded_frame_defaults,
)

CONTRACT = Path(__file__).resolve().parents[4] / "docs" / "cloud-frames-contract.json"


def _provisioned(**device_config) -> dict[str, str]:
    frame = Frame(
        id=7,
        device="waveshare.EPD_7in5b_V2",
        embedded={"platform": "esp32"},
        server_host="host",
        server_api_key="key",
        network={"wifiSSID": "net"},
        device_config=device_config,
    )
    ensure_embedded_frame_defaults(frame)
    plan = embedded_provisioning_plan(frame)
    assert plan["supported"], plan["blockers"]
    return {setting["key"]: setting["value"] for setting in plan["settings"]}


def test_the_provisioning_plan_carries_it_only_when_set():
    assert "partial_refresh" not in _provisioned()
    assert _provisioned(partialRefresh="off")["partial_refresh"] == "off"
    assert _provisioned(partialRefresh="type2")["partial_refresh"] == "type2"
    assert "partial_refresh" not in _provisioned(partialRefresh="type9")
    # A Pi's switch of its own panel driver is another setting.
    assert "partial_refresh" not in _provisioned(partial=False)


def test_the_names_are_the_contracts():
    rule = json.loads(CONTRACT.read_text())["settings"]["partial_refresh"]["rule"]
    assert tuple(rule["enum"]) == EMBEDDED_PARTIAL_REFRESH
