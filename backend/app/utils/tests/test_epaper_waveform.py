"""The experimental e-paper waveforms (docs/epaper-waveforms.md): one table,
docs/epaper-waveforms.json, generated into the drivers', the runtime's, the
firmware's, this backend's and the SPA's copies, and held to the cloud
contract's `epaper_waveform` enum."""

import json
import subprocess
import sys
from pathlib import Path

from app.utils.epaper_waveform import (
    EPAPER_WAVEFORM_IDS,
    device_config_epaper_waveform,
    epaper_waveforms_for_device,
)

ROOT = Path(__file__).resolve().parents[4]
GENERATOR = ROOT / "frameos" / "tools" / "generate_epaper_waveforms.py"
TABLE = json.loads((ROOT / "docs" / "epaper-waveforms.json").read_text())
PI_DRIVERS = ROOT / "frameos" / "src" / "drivers" / "waveshare" / "ePaper"
ESP32_PANEL_TABLE = ROOT / "embedded" / "esp32" / "components" / "frameos_display" / "generate_panel_table.py"


def test_the_generated_copies_are_current():
    result = subprocess.run([sys.executable, str(GENERATOR), "--check"], capture_output=True, text=True)
    assert result.returncode == 0, result.stderr


def test_the_cloud_contract_names_the_same_ids():
    contract = json.loads((ROOT / "docs" / "cloud-frames-contract.json").read_text())
    assert contract["settings"]["epaper_waveform"]["rule"]["enum"] == list(EPAPER_WAVEFORM_IDS)


def test_every_panel_named_is_one_a_driver_has():
    """A panel's name is the Pi's driver (its header) or an ESP32 panel table
    entry: a typo would offer the waveform nowhere."""
    esp32_table = ESP32_PANEL_TABLE.read_text()
    for wave in TABLE["waveforms"]:
        for panel in wave.get("panels", []):
            assert (PI_DRIVERS / f"{panel}.h").exists() or f'"{panel}"' in esp32_table, panel


def test_every_waveform_but_stock_has_its_credit_warning_and_a_stock_refresh():
    """The settings show whose work a waveform is whenever it is picked."""
    for wave in TABLE["waveforms"]:
        if wave["code"] == 0:
            assert not wave.get("panels") and not wave.get("stockEvery")
            continue
        credit = wave["credit"]
        assert credit["work"] and credit["author"] and credit["license"], wave["id"]
        assert credit["url"].startswith("https://"), wave["id"]
        assert wave["warning"].startswith("Experimental."), wave["id"]
        # What clears its ghosts: a stock refresh every so many, or the frame's count of the wear.
        assert (wave.get("stockEvery", 0) > 0) != (wave.get("ghostRule") is True), wave["id"]


def test_the_fastwave_licence_and_notice_ship_with_the_port():
    """Apache-2.0: the port keeps the licence and the NOTICE file
    (EPD_Waveform.c says what it changed)."""
    licence = ROOT / "docs" / "licenses" / "fastwave"
    assert "Apache License" in (licence / "LICENSE").read_text()
    assert "Bootdsc" in (licence / "NOTICE").read_text()
    assert "docs/licenses/fastwave" in (PI_DRIVERS / "EPD_Waveform.c").read_text()


def test_device_config_and_device():
    assert device_config_epaper_waveform(None) is None
    assert device_config_epaper_waveform({}) is None
    assert device_config_epaper_waveform({"epaper_waveform": "fastwave"}) == "fastwave"
    assert device_config_epaper_waveform({"epaperWaveform": "turbo"}) is None
    assert epaper_waveforms_for_device("waveshare.EPD_4in26") == ["stock", "fastwave"]
    assert epaper_waveforms_for_device("waveshare.EPD_7in3e") == ["stock", "spectra6-fast"]
    assert epaper_waveforms_for_device("waveshare.EPD_7in5_V2") == ["stock"]
    assert epaper_waveforms_for_device(None) == ["stock"]
