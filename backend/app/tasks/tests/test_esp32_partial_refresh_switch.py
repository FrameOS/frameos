"""The 7.5" B's quick black-and-white refresh on an ESP32: the provisioning plan
carries the switch only when it is set (device_config `partial`, a Pi's key)."""
from app.models.frame import Frame
from app.tasks.embedded_firmware import embedded_provisioning_plan, ensure_embedded_frame_defaults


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
    assert _provisioned(partial=False)["partial_refresh"] == "0"
    assert _provisioned(partial=True)["partial_refresh"] == "1"
    assert "partial_refresh" not in _provisioned(partial="off")
