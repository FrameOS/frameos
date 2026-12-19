"""The frame's sound (docs/audio.md): its volume, its mute, where each kind of
sound goes, and the outputs a frame says it has.

A backend keeps the three settings in the frame's ``device_config`` as every
device setting a deploy carries (``volume``, ``muted``, ``soundRoute``; no
column): a Linux frame gets them in frame.json ``deviceConfig``, an ESP32
``volume`` and ``muted`` off its settings pull (the board has one output, so
``sound_route`` is a Linux frame's alone, docs/cloud-frames-contract.json).

What a frame reports is not a setting: the outputs it has and where each kind
of sound goes now come in a ``sound:outputs`` log line and are kept on the
row's ``sound`` column (``{outputs, route, at}``), which no deploy sends back.
A volume changed at the frame (a key, a schedule, the frame page) comes in a
``sound:volume`` line and is adopted into ``device_config``
(``app/utils/frame_settings_adopt.py``).
"""

from __future__ import annotations

import re
from typing import Any, Optional

VOLUME_MIN = 0
VOLUME_MAX = 100  # docs/cloud-frames-contract.json `volume`
VOLUME_DEFAULT = 100  # fos_volume.h FOS_VOLUME_DEFAULT: an update changes nothing heard
SOUND_ROUTE_KINDS = ("media", "feedback")
OUTPUT_ID_MAX = 64  # docs/cloud-frames-contract.json `sound_route` maxLen
OUTPUT_NAME_MAX = 64
OUTPUTS_MAX = 16
_KIND_RE = re.compile(r"^[a-z][a-z0-9]{0,15}$")


def normalize_volume(value: Any) -> Optional[int]:
    """A volume in percent, or None when ``value`` is none."""
    if isinstance(value, bool):
        return None
    if isinstance(value, float) and value.is_integer():
        value = int(value)
    if not isinstance(value, int) or not VOLUME_MIN <= value <= VOLUME_MAX:
        return None
    return value


def normalize_muted(value: Any) -> Optional[bool]:
    return value if isinstance(value, bool) else None


def _output_id(value: Any) -> Optional[str]:
    if not isinstance(value, str):
        return None
    text = value.strip()
    if len(text) > OUTPUT_ID_MAX or any(ord(ch) < 32 for ch in text):
        return None
    return text


def normalize_sound_route(value: Any) -> Optional[dict[str, str]]:
    """``{media?, feedback?}``, each an output id ("" automatic), or None when
    ``value`` names neither."""
    if not isinstance(value, dict):
        return None
    route: dict[str, str] = {}
    for kind in SOUND_ROUTE_KINDS:
        if kind in value:
            output = _output_id(value.get(kind))
            if output is not None:
                route[kind] = output
    return route or None


def device_config_volume(device_config: Any) -> Optional[int]:
    if not isinstance(device_config, dict):
        return None
    return normalize_volume(device_config.get("volume"))


def device_config_muted(device_config: Any) -> Optional[bool]:
    if not isinstance(device_config, dict):
        return None
    return normalize_muted(device_config.get("muted"))


def device_config_sound_route(device_config: Any) -> Optional[dict[str, str]]:
    if not isinstance(device_config, dict):
        return None
    for key in ("soundRoute", "sound_route"):
        if key in device_config:
            return normalize_sound_route(device_config.get(key))
    return None


def frame_json_sound_config(device_config: Any) -> dict[str, Any]:
    """The sound keys of frame.json ``deviceConfig``, present-only: unset is
    the runtime's own (volume 100, not muted, every kind automatic)."""
    result: dict[str, Any] = {}
    volume = device_config_volume(device_config)
    if volume is not None:
        result["volume"] = volume
    muted = device_config_muted(device_config)
    if muted is not None:
        result["muted"] = muted
    route = device_config_sound_route(device_config)
    if route is not None:
        result["soundRoute"] = route
    return result


def normalize_sound_outputs(value: Any) -> Optional[list[dict[str, Any]]]:
    """A frame's reported outputs (``hardware.soundOutputs``, a ``sound:outputs``
    line's ``outputs``): each ``{id, kind, name, present}`` and ``media`` /
    ``feedback`` where that kind of sound goes now. An entry without an id
    or a kind is left out; None when ``value`` is no list."""
    if not isinstance(value, list):
        return None
    outputs: list[dict[str, Any]] = []
    seen: set[str] = set()
    for item in value:
        if len(outputs) >= OUTPUTS_MAX:
            break
        if not isinstance(item, dict):
            continue
        output_id = _output_id(item.get("id"))
        kind = item.get("kind")
        if not output_id or output_id in seen or not isinstance(kind, str) or not _KIND_RE.fullmatch(kind):
            continue
        seen.add(output_id)
        name = item.get("name")
        entry: dict[str, Any] = {
            "id": output_id,
            "kind": kind,
            "name": name.strip()[:OUTPUT_NAME_MAX] if isinstance(name, str) and name.strip() else output_id,
            "present": item.get("present") is True,
        }
        for flag in SOUND_ROUTE_KINDS:
            if item.get(flag) is True:
                entry[flag] = True
        outputs.append(entry)
    return outputs
