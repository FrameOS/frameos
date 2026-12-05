"""The frame's experimental e-paper waveform (the contract's ``epaper_waveform``,
docs/epaper-waveforms.md; the table is docs/epaper-waveforms.json, here as
``epaper_waveforms_gen.py``).

``stock`` | ``fastwave`` | ``spectra6-fast``. A backend keeps it in the frame's
``device_config`` as ``epaperWaveform`` (a USB-console provisioning writes
``epaper_waveform``), and it reaches the frame two ways:

- an ESP32 reads it off its settings pull (``embedded_frame_settings``) and
  hands it to the panel driver at the display's init, restarting for it;
- a Linux frame (a Raspberry Pi) gets it in frame.json's ``deviceConfig``
  with its next deploy, and its Waveshare driver takes it at init.

A panel that does not offer the one picked runs its own. Present-only: unset
is ``stock`` on both.
"""

from __future__ import annotations

from typing import Any, Optional

from app.utils.epaper_waveforms_gen import EPAPER_WAVEFORMS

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


def epaper_waveforms_for_device(device: Any) -> list[str]:
    """The ids a frame's ``device`` ("waveshare.EPD_4in26") can run, its own
    first."""
    panel = str(device or "").rsplit(".", 1)[-1]
    return [wave["id"] for wave in EPAPER_WAVEFORMS if wave["code"] == 0 or panel in wave["panels"]]
