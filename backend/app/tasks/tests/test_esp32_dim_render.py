from __future__ import annotations

from app.models.frame import Frame
from app.tasks.embedded_firmware import embedded_provisioning_plan, ensure_embedded_frame_defaults

# How often a dimmed glass is drawn (`dim_render_seconds`, 2026.12.8): a
# watch's AMOLED dims, and a face that ticks every second is drawn on the
# minute instead. The console's `dim_render`, sent only when the owner set it.
PRESET = "waveshare_esp32_s3_touch_amoled_2_06"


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


def test_the_provisioning_plan_carries_it_only_when_set():
    def provisioned(**device_config) -> dict[str, str]:
        plan = embedded_provisioning_plan(_frame(**device_config))
        assert plan["supported"], plan["blockers"]
        return {setting["key"]: setting["value"] for setting in plan["settings"]}

    assert "dim_render" not in provisioned()
    assert provisioned(dimRenderSeconds=60)["dim_render"] == "60"
    assert provisioned(dim_render_seconds=0)["dim_render"] == "0"
    # Held to the contract's range, as the brightness keys are.
    assert provisioned(dimRenderSeconds=7200)["dim_render"] == "3600"
    assert "dim_render" not in provisioned(dimRenderSeconds="60")
