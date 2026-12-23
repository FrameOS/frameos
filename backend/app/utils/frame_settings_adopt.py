"""What a person changed on the frame's own screen, adopted by this backend.

The settings panel's frame page (docs/scene-settings.md "The frame page") sets
the rotation and the render scale on the device, and says so in one log line:
`{"event": "settings:frame", "origin": "panel", "rotate": 90, "renderScale":
1.5, ...}` (the ESP32's fos_frame_settings.c, the Pi's
frame_settings_linux.nim), and on a board that has them the sounds of a tap
and a press (`clickSounds`, the row's device_config) and, on one that deep-sleeps, how long a
tap keeps it up (`awakeAfterInputSeconds`, device_config too) and whether a moon shows while it
sleeps (`sleepMark`, device_config too) and, where the glass can dim, its
`brightness` (device_config too) and, on a board with an accelerometer, auto-rotate
(`autoRotate`, device_config too) and, on a panel with an experimental waveform
(docs/epaper-waveforms.md), the one picked (`epaperWaveform`, device_config too) and its
options as text (`epaperWaveformOptions`, device_config too). The row takes them, so the next deploy keeps what
the person chose, and so does the deploy baseline, so the drawer does not offer
to deploy what the frame already has. The cloud follows the hello's hardware
report instead (frames.ts `settingsWithReported`).

The frame's volume and mute (docs/audio.md "One volume, one mute") change at
the frame from more than its page: a key bound to `volumeUp`, a schedule's
`setVolume`, the frame's own HTTP API. Each says so in one `sound:volume` line
(`{"event": "sound:volume", "volume": 40, "muted": false, "origin": ...}`),
whatever its origin, and the row adopts it the same way (`sound_log_changes`).
So do the microphone's switch and its gain (docs/audio.md "Inputs"), in a
`sound:input` line (`{"event": "sound:input", "microphoneOff": false,
"inputGain": 6, "origin": ...}`), and where each kind of sound goes and which
input hears, chosen on the frame's page, in a `sound:route` line. A
`sound:outputs` line is what the frame says of its outputs and its inputs and
is kept on the row's `sound` column, a report and no setting.

The Wi-Fi network is never in the line: no plane is told it.
"""
from __future__ import annotations

import math
from datetime import datetime, timezone
from typing import Any

from app.models.frame import Frame
from app.utils.epaper_waveform import (
    EPAPER_WAVEFORM_IDS,
    device_config_epaper_waveform,
    device_config_epaper_waveform_options,
    epaper_waveform_default_for_device,
    epaper_waveform_options_text,
)
from app.utils.render_scale import MAX_RENDER_SCALE, normalize_render_scale
from app.utils.sound import (
    INPUT_GAIN_DEFAULT,
    INPUT_ROUTE_KINDS,
    OUTPUT_ROUTE_KINDS,
    VOLUME_DEFAULT,
    device_config_input_gain,
    device_config_microphone_off,
    device_config_muted,
    device_config_volume,
    normalize_input_gain,
    normalize_muted,
    normalize_sound_inputs,
    normalize_sound_outputs,
    normalize_sound_route,
    normalize_volume,
)

ROTATIONS = (0, 90, 180, 270)
CLICK_SOUNDS = ("silent", "normal")  # embedded_firmware.EMBEDDED_CLICK_SOUNDS
AWAKE_AFTER_INPUT_DEFAULT = 300  # the firmware's FRAMEOS_DEFAULT_AWAKE_AFTER_INPUT_SEC
AWAKE_AFTER_INPUT_MAX = 3600  # docs/cloud-frames-contract.json awake_after_input_seconds
BRIGHTNESS_DEFAULT = 100  # docs/cloud-frames-contract.json brightness (5..100)


def _rotation(value: Any) -> int | None:
    if isinstance(value, bool) or not isinstance(value, (int, float)):
        return None
    return int(value) if value in ROTATIONS else None


def _scale(value: Any) -> float | None:
    if isinstance(value, bool) or not isinstance(value, (int, float)):
        return None
    scale = float(value)
    return scale if math.isfinite(scale) and 0.0 <= scale <= MAX_RENDER_SCALE else None


def _seconds_awake(value: Any) -> int | None:
    if isinstance(value, bool) or not isinstance(value, int):
        return None
    return value if 0 <= value <= AWAKE_AFTER_INPUT_MAX else None


def panel_settings_changes(frame: Frame, log: dict[str, Any]) -> dict[str, Any]:
    """The row changes a `settings:frame` line from the frame page asks for."""
    if log.get("event") != "settings:frame" or log.get("origin") != "panel":
        return {}
    changes: dict[str, Any] = {}
    rotate = _rotation(log.get("rotate"))
    if rotate is not None and rotate != (frame.rotate or 0):
        changes["rotate"] = rotate
    scale = _scale(log.get("renderScale"))
    if scale is not None and scale != normalize_render_scale(frame.render_scale):
        changes["render_scale"] = scale
    device_config = frame.device_config if isinstance(frame.device_config, dict) else {}
    config = dict(device_config)
    sounds = log.get("clickSounds")
    held = device_config.get("clickSounds", device_config.get("click_sounds"))
    if isinstance(sounds, str) and sounds in CLICK_SOUNDS and sounds != (held or "normal"):
        config.pop("click_sounds", None)
        config["clickSounds"] = sounds
    awake = _seconds_awake(log.get("awakeAfterInputSeconds"))
    held_awake = _seconds_awake(device_config.get("awakeAfterInputSeconds",
                                                  device_config.get("awake_after_input_seconds")))
    if awake is not None and awake != (AWAKE_AFTER_INPUT_DEFAULT if held_awake is None else held_awake):
        config.pop("awake_after_input_seconds", None)
        config["awakeAfterInputSeconds"] = awake
    mark = log.get("sleepMark")
    held_mark = device_config.get("sleepMark", device_config.get("sleep_mark"))
    if isinstance(mark, bool) and mark != (held_mark is not False):
        config.pop("sleep_mark", None)
        config["sleepMark"] = mark
    bright = log.get("brightness")
    held_bright = device_config.get("brightness")
    if (isinstance(bright, int) and not isinstance(bright, bool) and 5 <= bright <= 100
            and bright != (held_bright if isinstance(held_bright, int) else BRIGHTNESS_DEFAULT)):
        config["brightness"] = bright
    auto_rotate = log.get("autoRotate")
    held_auto = device_config.get("autoRotate", device_config.get("auto_rotate"))
    if isinstance(auto_rotate, bool) and auto_rotate != (held_auto is True):
        config.pop("auto_rotate", None)
        config["autoRotate"] = auto_rotate
    wave = log.get("epaperWaveform")
    if (isinstance(wave, str) and wave in EPAPER_WAVEFORM_IDS
            and wave != (device_config_epaper_waveform(device_config)
                         or epaper_waveform_default_for_device(frame.device))):
        config.pop("epaper_waveform", None)
        config["epaperWaveform"] = wave
    # The waveform's options: text, at most the contract's 128 characters, kept
    # as the page wrote it. "" is the waveform's own values, the default.
    wave_options = epaper_waveform_options_text(log.get("epaperWaveformOptions"))
    if wave_options is not None and wave_options != (device_config_epaper_waveform_options(device_config) or ""):
        config.pop("epaper_waveform_options", None)
        config["epaperWaveformOptions"] = wave_options
    if config != device_config:
        changes["device_config"] = config
    snapshot = frame.last_successful_deploy if isinstance(frame.last_successful_deploy, dict) else None
    if changes and snapshot:
        baseline = dict(snapshot)
        for key, value in changes.items():
            if key in baseline:
                baseline[key] = value
        if baseline != snapshot:
            changes["last_successful_deploy"] = baseline
    return changes


def sound_log_changes(frame: Frame, log: dict[str, Any], timestamp: datetime | None = None) -> dict[str, Any]:
    """The row changes a `sound:volume`, `sound:input`, `sound:route` or
    `sound:outputs` line asks for (docs/audio.md): the volume and mute the
    frame now has, the microphone's switch and gain, and where each kind of
    sound goes and which input hears as chosen on its page, adopted into
    device_config and the deploy baseline as the frame page's settings are,
    and the outputs and inputs it says it has, kept as its report."""
    event = log.get("event")
    if event == "sound:outputs":
        outputs = normalize_sound_outputs(log.get("outputs"))
        if outputs is None:
            return {}
        report: dict[str, Any] = {"outputs": outputs}
        inputs = normalize_sound_inputs(log.get("inputs"))
        if inputs is not None:
            report["inputs"] = inputs
        route = normalize_sound_route(log.get("route"))
        if route is not None:
            report["route"] = route
        held = frame.sound if isinstance(frame.sound, dict) else {}
        if {key: held.get(key) for key in report} == report and set(held) - {"at"} == set(report):
            return {}
        at = timestamp or datetime.now(timezone.utc)
        report["at"] = (at.replace(tzinfo=timezone.utc) if at.tzinfo is None else at.astimezone(timezone.utc)).isoformat()
        return {"sound": report}
    if event not in ("sound:volume", "sound:route", "sound:input"):
        return {}
    device_config = frame.device_config if isinstance(frame.device_config, dict) else {}
    sound: dict[str, Any] = {}
    if event == "sound:route":
        # Where each kind of sound goes, chosen on the frame's page: the whole
        # choice of outputs, "" for a kind left automatic, and the inputs a
        # recording and the voice chat hear where the line names them (a
        # runtime before them names none, which keeps the row's).
        said = log.get("soundRoute")
        route = normalize_sound_route(said)
        if route is None and not (isinstance(said, dict) and not said):
            return {}
        held = normalize_sound_route(device_config.get("soundRoute", device_config.get("sound_route"))) or {}
        chosen = {kind: (route or {}).get(kind, "") for kind in OUTPUT_ROUTE_KINDS}
        for kind in INPUT_ROUTE_KINDS:
            if kind in (route or {}) or kind in held:
                chosen[kind] = (route or {}).get(kind, held.get(kind, ""))
        if chosen == {kind: held.get(kind, "") for kind in chosen}:
            return {}
        sound["soundRoute"] = chosen
    elif event == "sound:input":
        # The microphone's switch and its gain (docs/audio.md "Inputs"), from
        # the frame's page: off and 0 dB are the defaults.
        microphone_off = normalize_muted(log.get("microphoneOff"))
        if microphone_off is not None and microphone_off != (device_config_microphone_off(device_config) is True):
            sound["microphoneOff"] = microphone_off
        gain = normalize_input_gain(log.get("inputGain"))
        held_gain = device_config_input_gain(device_config)
        if gain is not None and gain != (INPUT_GAIN_DEFAULT if held_gain is None else held_gain):
            sound["inputGain"] = gain
    else:
        volume = normalize_volume(log.get("volume"))
        held_volume = device_config_volume(device_config)
        if volume is not None and volume != (VOLUME_DEFAULT if held_volume is None else held_volume):
            sound["volume"] = volume
        muted = normalize_muted(log.get("muted"))
        if muted is not None and muted != (device_config_muted(device_config) is True):
            sound["muted"] = muted
    if not sound:
        return {}
    # The camelCase key wins, as for the power keys: a snake_case copy goes.
    stale = {"microphoneOff": "microphone_off", "inputGain": "input_gain", "soundRoute": "sound_route"}
    kept = {key: value for key, value in device_config.items() if key not in {stale[k] for k in sound if k in stale}}
    changes: dict[str, Any] = {"device_config": {**kept, **sound}}
    # The baseline takes the sound keys alone: any other change to
    # device_config the frame has not had yet stays one to deploy.
    snapshot = frame.last_successful_deploy if isinstance(frame.last_successful_deploy, dict) else None
    if snapshot and isinstance(snapshot.get("device_config"), dict):
        baseline_config = {**snapshot["device_config"], **sound}
        if baseline_config != snapshot["device_config"]:
            changes["last_successful_deploy"] = {**snapshot, "device_config": baseline_config}
    return changes
