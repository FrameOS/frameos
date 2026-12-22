"""The HDMI panels' three copies, and the other lists that name them (docs/hdmi-panels.md)."""
import re
from pathlib import Path
from types import SimpleNamespace

from app.drivers.devices import HDMI_PANELS, device_dimensions, drivers_for_frame, is_hdmi_device

ROOT = Path(__file__).resolve().parents[4]


def test_the_runtime_and_the_spa_have_the_same_panels():
    nim = (ROOT / "frameos/src/frameos/hdmi_panels.nim").read_text()
    rows = re.findall(
        r'HdmiPanel\(device: "([^"]+)", label: "((?:[^"\\]|\\.)*)",\s*width: (\d+), height: (\d+), round: (\w+)', nim
    )
    ours = [(k, p["label"], p["width"], p["height"], p["round"]) for k, p in HDMI_PANELS.items()]
    assert [(d, label.replace('\\"', '"'), int(w), int(h), r == "true") for d, label, w, h, r in rows] == ours

    ts = (ROOT / "frontend/src/utils/hdmiPanels.ts").read_text()
    rows = re.findall(
        r"value: '([^']+)',\s*label: '([^']+)',\s*width: (\d+),\s*height: (\d+),\s*round: (\w+)", ts
    )
    assert [(d, label, int(w), int(h), r == "true") for d, label, w, h, r in rows] == ours


def test_every_list_of_devices_has_them():
    for path in ("cloud-frontend/src/lib/generated-devices.ts", "scripts/frameos-setup.sh",
                 "frontend/src/sceneWorkspace/lib/preview-devices.ts"):
        text = (ROOT / path).read_text()
        for device in HDMI_PANELS:
            assert device in text, f"{device} is not in {path}"


def test_a_panel_is_the_framebuffer_driver_with_touch():
    for device in HDMI_PANELS:
        frame = SimpleNamespace(device=device, device_config=None, gpio_buttons=None)
        assert set(drivers_for_frame(frame)) == {"frameBuffer", "evdev"}
        assert device_dimensions(device) == (1080, 1080)
        assert is_hdmi_device(device)
    assert is_hdmi_device("framebuffer")
    assert not is_hdmi_device("pimoroni.hyperpixel2r")
    assert not is_hdmi_device(None)
