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
    device_config_epaper_waveform_options,
    epaper_waveform_default_for_device,
    epaper_waveform_options_text,
    epaper_waveforms_for_device,
)
from app.utils.epaper_waveforms_gen import (
    EPAPER_WAVEFORM_OPTIONS,
    EPAPER_WAVEFORM_OPTIONS_MAX,
    EPAPER_WAVEFORM_RISK,
    EPAPER_WAVEFORMS,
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


def test_the_cloud_contract_holds_the_options_to_the_same_length():
    contract = json.loads((ROOT / "docs" / "cloud-frames-contract.json").read_text())
    rule = contract["settings"]["epaper_waveform_options"]["rule"]
    assert rule == {"type": "string", "maxLen": EPAPER_WAVEFORM_OPTIONS_MAX}
    assert (
        contract["settings"]["epaper_waveform_options"]["profiles"]
        == contract["settings"]["epaper_waveform"]["profiles"]
    )


def test_every_option_a_waveform_has_is_one_the_table_names():
    """The settings write a line of help per option of the waveform picked,
    and its own values as the field's placeholder: both off this table."""
    names = [option["name"] for option in EPAPER_WAVEFORM_OPTIONS]
    assert len(names) == len(set(names))
    assert EPAPER_WAVEFORM_RISK
    for wave in EPAPER_WAVEFORMS:
        assert set(wave["options"]) <= set(names), wave["id"]
        assert len(wave["optionsText"]) <= EPAPER_WAVEFORM_OPTIONS_MAX, wave["id"]
        if wave["code"] == 0:
            assert wave["options"] == {} and wave["optionsText"] == ""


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
            assert not wave.get("panels") and not wave.get("options")
            continue
        credit = wave["credit"]
        assert credit["work"] and credit["author"] and credit["license"], wave["id"]
        assert credit["url"].startswith("https://"), wave["id"]
        assert wave["warning"].startswith("Experimental."), wave["id"]
        # What clears its ghosts: a stock refresh every so many, or the frame's count of the wear.
        # (The table's `stockEvery` is the option `stock_every` now.)
        assert "stockEvery" not in wave, wave["id"]
        assert (wave.get("options", {}).get("stock_every", 0) > 0) != (wave.get("ghostRule") is True), wave["id"]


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


def test_the_options_are_text_and_nothing_more():
    """The frame alone reads the pairs: a plane trims the text and holds it to
    the contract's length, and never looks inside."""
    assert epaper_waveform_options_text(" stock_every=100  stock_quiet_ms=1000 ") == "stock_every=100  stock_quiet_ms=1000"
    assert epaper_waveform_options_text("") == ""
    assert epaper_waveform_options_text("no pairs at all, kept as it is") == "no pairs at all, kept as it is"
    assert epaper_waveform_options_text("x" * EPAPER_WAVEFORM_OPTIONS_MAX) == "x" * EPAPER_WAVEFORM_OPTIONS_MAX
    assert epaper_waveform_options_text(" " + "x" * EPAPER_WAVEFORM_OPTIONS_MAX + " ") == "x" * EPAPER_WAVEFORM_OPTIONS_MAX
    # Too long is refused whole, never cut: a cut pair says another number.
    assert epaper_waveform_options_text("x" * (EPAPER_WAVEFORM_OPTIONS_MAX + 1)) is None
    assert epaper_waveform_options_text(None) is None
    assert epaper_waveform_options_text(100) is None
    assert epaper_waveform_options_text({"stock_every": 100}) is None

    assert device_config_epaper_waveform_options(None) is None
    assert device_config_epaper_waveform_options({}) is None
    assert device_config_epaper_waveform_options({"epaperWaveformOptions": " stock_every=100 "}) == "stock_every=100"
    assert device_config_epaper_waveform_options({"epaper_waveform_options": "pulse_white=8"}) == "pulse_white=8"
    assert device_config_epaper_waveform_options({"epaperWaveformOptions": ""}) == ""
    assert device_config_epaper_waveform_options({"epaperWaveformOptions": 7}) is None
    assert device_config_epaper_waveform_options(
        {"epaperWaveformOptions": "x" * (EPAPER_WAVEFORM_OPTIONS_MAX + 1)}
    ) is None
    # The camelCase key first, as for the waveform.
    assert device_config_epaper_waveform_options(
        {"epaperWaveformOptions": "stock_every=5", "epaper_waveform_options": "stock_every=9"}
    ) == "stock_every=5"


def test_the_stickys_new_glass_runs_the_grey_partial_until_somebody_chooses():
    assert epaper_waveform_default_for_device("waveshare.EPD_3in97_SSD2677") == "grey-partial"
    for device in ("waveshare.EPD_3in97", "waveshare.EPD_4in26", "", None):
        assert epaper_waveform_default_for_device(device) == "stock"
