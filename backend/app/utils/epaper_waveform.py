"""The frame's experimental e-paper waveform (the contract's ``epaper_waveform``,
docs/epaper-waveforms.md; the table is docs/epaper-waveforms.json, here as
``epaper_waveforms_gen.py``).

``stock`` | ``fastwave`` | ``spectra6-fast`` | ``pulse``. A backend keeps it in the frame's
``device_config`` as ``epaperWaveform`` (a USB-console provisioning writes
``epaper_waveform``), and it reaches the frame two ways:

- an ESP32 reads it off its settings pull (``embedded_frame_settings``) and
  hands it to the panel driver at the display's init, restarting for it;
- a Linux frame (a Raspberry Pi) gets it in frame.json's ``deviceConfig``
  with its next deploy, and its Waveshare driver takes it at init.

A panel that does not offer the one picked runs its own. Present-only: unset
is the panel's default on both: ``stock``, but for a panel in a waveform's
``defaultPanels`` (the reTerminal Sticky's SSD2677 glass).

Beside it travel the waveform's options (the contract's
``epaper_waveform_options``, the doc's "Options"): text the frame alone reads,
``name=value`` pairs a space apart. Here it is ``epaperWaveformOptions`` in the
same ``device_config`` (a USB-console provisioning writes
``epaper_waveform_options``), goes the same two ways, and is text and nothing
more: trimmed, at most ``EPAPER_WAVEFORM_OPTIONS_MAX`` characters, never read
for its pairs. "" is the waveform's own values.
"""

from __future__ import annotations

from typing import Any, Optional

from app.utils.epaper_waveforms_gen import EPAPER_WAVEFORM_OPTIONS_MAX, EPAPER_WAVEFORMS

EPAPER_WAVEFORM_IDS = tuple(wave["id"] for wave in EPAPER_WAVEFORMS)


def device_config_epaper_waveform(device_config: Any) -> Optional[str]:
    """The waveform the device_config names, either spelling, or None when it
    names none the contract knows."""
    if not isinstance(device_config, dict):
        return None
    for key in ("epaperWaveform", "epaper_waveform"):
        value = device_config.get(key)
        if isinstance(value, str) and value in EPAPER_WAVEFORM_IDS:
            return value
    return None


def epaper_waveform_options_text(value: Any) -> Optional[str]:
    """``value`` as the options text a plane keeps: trimmed, or None when it
    is no text or longer than the contract's 128 characters. A text too long
    is refused whole, as the cloud refuses it: cut, its last pair would say
    another number."""
    if not isinstance(value, str):
        return None
    text = value.strip()
    return text if len(text) <= EPAPER_WAVEFORM_OPTIONS_MAX else None


def device_config_epaper_waveform_options(device_config: Any) -> Optional[str]:
    """The options text the device_config holds, either spelling: "" for one
    held empty (the waveform's own values, which a board is told so that it
    lets an older text go), None when it holds none it can keep."""
    if not isinstance(device_config, dict):
        return None
    for key in ("epaperWaveformOptions", "epaper_waveform_options"):
        text = epaper_waveform_options_text(device_config.get(key))
        if text is not None:
            return text
    return None


def epaper_waveforms_for_device(device: Any) -> list[str]:
    """The ids a frame's ``device`` ("waveshare.EPD_4in26") can run, its own
    first."""
    panel = str(device or "").rsplit(".", 1)[-1]
    return [wave["id"] for wave in EPAPER_WAVEFORMS if wave["code"] == 0 or panel in wave["panels"]]


def epaper_waveform_default_for_device(device: Any) -> str:
    """The id a frame's ``device`` runs where nobody chose one."""
    panel = str(device or "").rsplit(".", 1)[-1]
    return next((wave["id"] for wave in EPAPER_WAVEFORMS if panel in wave["defaultPanels"]), EPAPER_WAVEFORM_IDS[0])
