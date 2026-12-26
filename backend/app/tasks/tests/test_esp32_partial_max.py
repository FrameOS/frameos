"""The 7.5" B's partial refreshes before a full one, on an ESP32: the
provisioning plan carries a set value, and the SPA names the firmware's default."""
import re
from pathlib import Path

from app.models.frame import Frame
from app.tasks.embedded_firmware import embedded_provisioning_plan, ensure_embedded_frame_defaults

REPO_ROOT = Path(__file__).resolve().parents[4]
DISPLAY_C = REPO_ROOT / "embedded/esp32/components/frameos_display/frameos_display.c"
PARTIAL_MAX_TS = REPO_ROOT / "frontend/src/utils/partialMax.ts"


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
    assert "partial_max" not in _provisioned()
    assert _provisioned(partialMaxRefreshesBeforeFull=60)["partial_max"] == "60"
    assert _provisioned(partialMaxRefreshesBeforeFull=0)["partial_max"] == "0"
    assert _provisioned(partialMaxRefreshesBeforeFull=5000)["partial_max"] == "1000"


def test_the_settings_panel_names_the_firmwares_default():
    firmware = re.search(r"#define GDEW075Z08_PARTIALS_MAX (\d+)", DISPLAY_C.read_text())
    panel = re.search(r"EPD_7in5b_V2: (\d+)", PARTIAL_MAX_TS.read_text())
    assert firmware and panel and firmware[1] == panel[1]
