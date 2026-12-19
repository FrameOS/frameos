"""The frame's sound on a backend (docs/audio.md): the volume, the mute and
where each kind of sound goes, kept in device_config and sent to the frame
(frame.json on a Pi, the settings pull and the USB console on an ESP32); a
volume changed at the frame adopted from its `sound:volume` line; the outputs
a frame says it has kept from its `sound:outputs` line; and the microphone's
switch, gain and input, sent the same ways and adopted from `sound:input` and
`sound:route`."""
from __future__ import annotations

from datetime import datetime
from unittest.mock import AsyncMock, patch

import pytest

from app.models.frame import Frame, get_frame_json, new_frame, serialize_device_config
from app.models.log import process_log
from app.tasks.embedded_firmware import embedded_provisioning_plan
from app.utils.frame_secrets import deploy_snapshot
from app.utils.sound import (
    frame_json_sound_config,
    normalize_input_gain,
    normalize_sound_inputs,
    normalize_sound_outputs,
    normalize_sound_route,
    normalize_volume,
)

from .test_embedded_device import auth, device_frame


def test_the_settings_are_read_as_the_contract_says():
    assert [normalize_volume(v) for v in (0, 40, 100, 40.0)] == [0, 40, 100, 40]
    assert [normalize_volume(v) for v in (-1, 101, 40.5, True, "40", None)] == [None] * 6
    assert normalize_sound_route({"media": "alsa:vc4hdmi0", "feedback": "", "other": "x"}) == {
        "media": "alsa:vc4hdmi0", "feedback": "",
    }
    assert normalize_sound_route({"media": "x" * 65}) is None
    assert normalize_sound_route({"media": 3}) is None
    assert normalize_sound_route("alsa:vc4hdmi0") is None


def test_frame_json_carries_them_present_only():
    assert frame_json_sound_config({}) == {}
    assert frame_json_sound_config({"volume": 101, "muted": "yes"}) == {}
    assert frame_json_sound_config({"volume": 40, "muted": True, "soundRoute": {"media": "alsa:Headphones"}}) == {
        "volume": 40, "muted": True, "soundRoute": {"media": "alsa:Headphones"},
    }
    # serialize_device_config is frame.json's deviceConfig.
    serialized = serialize_device_config({"volume": 25, "muted": False, "sound_route": {"feedback": "", "media": ""}})
    assert serialized["volume"] == 25
    assert serialized["muted"] is False
    assert serialized["soundRoute"] == {"media": "", "feedback": ""}
    assert "volume" not in serialize_device_config({})


def test_reported_outputs_are_kept_as_said_within_bounds():
    outputs = normalize_sound_outputs([
        {"id": "alsa:vc4hdmi0", "kind": "hdmi", "name": "HDMI 1", "present": True, "media": True},
        {"id": "alsa:Headphones", "kind": "headphones", "name": "Headphone jack", "present": True, "feedback": True},
        {"id": "alsa:Headphones", "kind": "headphones"},  # a repeated id
        {"id": "", "kind": "usb"},  # no id
        {"id": "alsa:X", "kind": "Bad Kind"},
        {"id": "alsa:USB", "kind": "usb", "present": "yes"},
        "not an output",
    ])
    assert outputs == [
        {"id": "alsa:vc4hdmi0", "kind": "hdmi", "name": "HDMI 1", "present": True, "media": True},
        {"id": "alsa:Headphones", "kind": "headphones", "name": "Headphone jack", "present": True, "feedback": True},
        {"id": "alsa:USB", "kind": "usb", "name": "alsa:USB", "present": False},
    ]
    assert normalize_sound_outputs({"id": "x"}) is None
    assert len(normalize_sound_outputs([{"id": f"o{i}", "kind": "usb"} for i in range(40)])) == 16


def test_the_report_is_no_change_to_deploy():
    snapshot = deploy_snapshot({"id": 1, "sound": {"outputs": []}, "rotate": 0})
    assert "sound" not in snapshot


@pytest.mark.asyncio
async def test_a_pi_gets_them_in_frame_json(db, redis):
    frame = await new_frame(db, redis, "Kitchen", "kitchen.local", "backend.local")
    frame.device_config = {"volume": 30, "muted": True, "soundRoute": {"media": "alsa:vc4hdmi0", "feedback": ""}}
    db.commit()
    device_config = get_frame_json(db, frame)["deviceConfig"]
    assert device_config["volume"] == 30
    assert device_config["muted"] is True
    assert device_config["soundRoute"] == {"media": "alsa:vc4hdmi0", "feedback": ""}


@pytest.mark.asyncio
async def test_an_esp32_gets_volume_and_mute_off_its_pull_present_only(async_client, no_auth_client, db):
    frame = await device_frame(async_client, db)
    base = {key: value for key, value in (frame.device_config or {}).items() if key not in ("volume", "muted")}
    for config, volume, muted in (
        (base, None, None),
        ({**base, "volume": 40, "muted": True}, 40, True),
        ({**base, "volume": 0, "muted": False}, 0, False),
        ({**base, "volume": 140, "muted": "on"}, None, None),
        ({**base, "soundRoute": {"media": "alsa:vc4hdmi0"}}, None, None),
    ):
        frame.device_config = config
        db.add(frame)
        db.commit()
        response = await no_auth_client.get(f"/api/frames/{frame.id}/embedded/settings", headers=auth(frame))
        assert response.status_code == 200, response.text
        settings = response.json()["frame"]
        assert settings.get("volume") == volume
        assert settings.get("muted") == muted
        # A board has one output: where each kind of sound goes is a Pi's.
        assert "soundRoute" not in settings


@pytest.mark.asyncio
async def test_the_usb_console_sets_them_present_only(async_client, db):
    frame = await device_frame(async_client, db)
    base = {key: value for key, value in (frame.device_config or {}).items() if key not in ("volume", "muted")}
    frame.device_config = base
    db.commit()
    keys = {setting["key"] for setting in embedded_provisioning_plan(frame)["settings"]}
    assert "volume" not in keys and "muted" not in keys
    frame.device_config = {**base, "volume": 35, "muted": True}
    db.commit()
    settings = {setting["key"]: setting["value"] for setting in embedded_provisioning_plan(frame)["settings"]}
    assert settings["volume"] == "35"
    assert settings["muted"] == "1"


@pytest.mark.asyncio
@patch("app.models.log.publish_message", new_callable=AsyncMock)
async def test_a_volume_set_at_the_frame_lands_in_device_config_and_the_baseline(_pub, db, redis):
    frame = await new_frame(db, redis, "Kitchen", "kitchen.local", "backend.local")
    frame.device_config = {"cpuMode": "battery", "volume": 60}
    frame.last_successful_deploy = {"interval": 300, "device_config": {"cpuMode": "auto", "volume": 60}}
    db.commit()
    # 100 and unmuted are the defaults: nothing to say about a frame at them.
    await process_log(db, redis, frame, {"event": "sound:volume", "volume": 60, "muted": False, "origin": "panel"})
    db.refresh(frame)
    assert frame.device_config == {"cpuMode": "battery", "volume": 60}
    # A key bound to volumeDown, then a schedule's mute: whatever the origin.
    await process_log(db, redis, frame, {"event": "sound:volume", "volume": 50, "muted": False, "origin": "eventMap"})
    await process_log(db, redis, frame, {"event": "sound:volume", "volume": 50, "muted": True, "origin": "schedule"})
    db.refresh(frame)
    assert frame.device_config == {"cpuMode": "battery", "volume": 50, "muted": True}
    # The baseline takes the sound alone: the processor speed nobody deployed
    # yet is still a change to deploy.
    assert frame.last_successful_deploy == {
        "interval": 300, "device_config": {"cpuMode": "auto", "volume": 50, "muted": True},
    }
    # Out of range, or not a bool: nothing.
    for line in ({"volume": 101}, {"volume": 20.5}, {"volume": True}, {"muted": "no"}):
        await process_log(db, redis, frame, {"event": "sound:volume", "origin": "panel", **line})
    db.refresh(frame)
    assert frame.device_config == {"cpuMode": "battery", "volume": 50, "muted": True}


@pytest.mark.asyncio
@patch("app.models.log.publish_message", new_callable=AsyncMock)
async def test_a_route_chosen_at_the_frame_lands_in_device_config_and_the_baseline(_pub, db, redis):
    frame = await new_frame(db, redis, "Kitchen", "kitchen.local", "backend.local")
    frame.device_config = {"volume": 60}
    frame.last_successful_deploy = {"interval": 300, "device_config": {"volume": 60}}
    db.commit()
    # The frame page's Media plays on: the whole choice, "" automatic.
    line = {"event": "sound:route", "soundRoute": {"media": "alsa:Headphones", "feedback": ""}, "origin": "panel"}
    await process_log(db, redis, frame, line)
    db.refresh(frame)
    assert frame.device_config == {"volume": 60, "soundRoute": {"media": "alsa:Headphones", "feedback": ""}}
    assert frame.last_successful_deploy["device_config"] == frame.device_config
    # Back to automatic for both.
    await process_log(db, redis, frame, {"event": "sound:route", "soundRoute": {"media": "", "feedback": ""}})
    db.refresh(frame)
    assert frame.device_config == {"volume": 60, "soundRoute": {"media": "", "feedback": ""}}
    # Not an id: nothing.
    await process_log(db, redis, frame, {"event": "sound:route", "soundRoute": {"media": 3}})
    await process_log(db, redis, frame, {"event": "sound:route", "soundRoute": "alsa:b1"})
    db.refresh(frame)
    assert frame.device_config == {"volume": 60, "soundRoute": {"media": "", "feedback": ""}}


@pytest.mark.asyncio
@patch("app.models.log.publish_message", new_callable=AsyncMock)
async def test_the_outputs_a_frame_says_it_has_are_kept_on_the_row(_pub, db, redis):
    frame = await new_frame(db, redis, "Kitchen", "kitchen.local", "backend.local")
    frame.last_successful_deploy = {"interval": 300}
    db.commit()
    outputs = [
        {"id": "alsa:vc4hdmi0", "kind": "hdmi", "name": "HDMI 1", "present": False},
        {"id": "alsa:Headphones", "kind": "headphones", "name": "Headphone jack", "present": True,
         "media": True, "feedback": True},
    ]
    await process_log(db, redis, frame, {
        "event": "sound:outputs", "outputs": outputs, "route": {"media": "alsa:vc4hdmi0", "feedback": ""},
    })
    db.refresh(frame)
    assert frame.sound["outputs"] == outputs
    assert frame.sound["route"] == {"media": "alsa:vc4hdmi0", "feedback": ""}
    assert isinstance(frame.sound["at"], str)
    assert frame.to_dict()["sound"] == frame.sound
    # A report, not a setting: the baseline does not move.
    assert frame.last_successful_deploy == {"interval": 300}
    # The same list again keeps the row as it was; a monitor plugged in moves it.
    at = frame.sound["at"]
    await process_log(db, redis, frame, {
        "event": "sound:outputs", "outputs": outputs, "route": {"media": "alsa:vc4hdmi0", "feedback": ""},
    })
    db.refresh(frame)
    assert frame.sound["at"] == at
    plugged = [{**outputs[0], "present": True, "media": True}, {**outputs[1], "media": False}]
    await process_log(db, redis, frame, {"event": "sound:outputs", "outputs": plugged})
    db.refresh(frame)
    assert frame.sound["outputs"][0]["present"] is True
    assert "route" not in frame.sound
    # Not a list: nothing.
    await process_log(db, redis, frame, {"event": "sound:outputs", "outputs": "hdmi"})
    db.refresh(frame)
    assert frame.sound["outputs"][0]["id"] == "alsa:vc4hdmi0"


@pytest.mark.asyncio
async def test_the_report_is_served_and_not_written_by_the_settings(async_client, db, redis):
    frame = await new_frame(db, redis, "Kitchen", "kitchen.local", "backend.local")
    frame.sound = {"outputs": [{"id": "alsa:Headphones", "kind": "headphones", "name": "Headphone jack",
                                "present": True}], "at": datetime(2026, 12, 19).isoformat()}
    db.commit()
    response = await async_client.get(f"/api/frames/{frame.id}")
    assert response.status_code == 200, response.text
    assert response.json()["frame"]["sound"]["outputs"][0]["id"] == "alsa:Headphones"
    response = await async_client.post(f"/api/frames/{frame.id}", json={"sound": {"outputs": []}})
    db.refresh(frame)
    assert db.get(Frame, frame.id).sound["outputs"][0]["id"] == "alsa:Headphones"


# The microphone (docs/audio.md "Inputs"): its switch, its gain and which
# input a recording and the voice chat hear.


def test_the_microphone_settings_are_read_as_the_contract_says():
    assert [normalize_input_gain(v) for v in (-12, 0, 24, 6.0)] == [-12, 0, 24, 6]
    assert [normalize_input_gain(v) for v in (-13, 25, 1.5, True, "6", None)] == [None] * 6
    assert normalize_sound_route({"media": "", "record": "alsa:Mic", "voice": ""}) == {
        "media": "", "record": "alsa:Mic", "voice": "",
    }
    assert frame_json_sound_config({"microphoneOff": True, "inputGain": 6}) == {"microphoneOff": True, "inputGain": 6}
    assert frame_json_sound_config({"microphone_off": False, "input_gain": 30}) == {"microphoneOff": False}
    serialized = serialize_device_config({"soundRoute": {"media": "", "feedback": "", "record": "alsa:Mic", "voice": ""}})
    assert serialized["soundRoute"]["record"] == "alsa:Mic"


def test_reported_inputs_are_kept_as_said_within_bounds():
    inputs = normalize_sound_inputs([
        {"id": "alsa:Mic", "kind": "usb", "name": "USB microphone", "present": True, "record": True, "voice": True,
         "media": True},
        {"id": "alsa:Mic", "kind": "usb", "voice": False},
        {"id": "alsa:hat", "kind": "i2s", "present": False},
        {"kind": "usb"},
    ])
    assert inputs == [
        {"id": "alsa:Mic", "kind": "usb", "name": "USB microphone", "present": True, "record": True, "voice": True},
        {"id": "alsa:hat", "kind": "i2s", "name": "alsa:hat", "present": False},
    ]
    assert normalize_sound_inputs("alsa:Mic") is None


@pytest.mark.asyncio
async def test_an_esp32_gets_the_microphone_off_its_pull_and_its_console(async_client, no_auth_client, db):
    frame = await device_frame(async_client, db)
    base = {key: value for key, value in (frame.device_config or {}).items()
            if key not in ("microphoneOff", "inputGain")}
    for config, microphone_off, gain in (
        (base, None, None),
        ({**base, "microphoneOff": True, "inputGain": -6}, True, -6),
        ({**base, "microphone_off": False, "input_gain": 24}, False, 24),
        ({**base, "microphoneOff": "yes", "inputGain": 40}, None, None),
    ):
        frame.device_config = config
        db.add(frame)
        db.commit()
        response = await no_auth_client.get(f"/api/frames/{frame.id}/embedded/settings", headers=auth(frame))
        assert response.status_code == 200, response.text
        settings = response.json()["frame"]
        assert settings.get("microphoneOff") == microphone_off
        assert settings.get("inputGain") == gain
        console = {setting["key"]: setting["value"] for setting in embedded_provisioning_plan(frame)["settings"]}
        assert console.get("microphone_off") == (None if microphone_off is None else ("1" if microphone_off else "0"))
        assert console.get("input_gain") == (None if gain is None else str(gain))


@pytest.mark.asyncio
@patch("app.models.log.publish_message", new_callable=AsyncMock)
async def test_the_microphone_set_at_the_frame_lands_in_device_config_and_the_baseline(_pub, db, redis):
    frame = await new_frame(db, redis, "Kitchen", "kitchen.local", "backend.local")
    frame.device_config = {"cpuMode": "battery", "volume": 60}
    frame.last_successful_deploy = {"interval": 300, "device_config": {"cpuMode": "auto", "volume": 60}}
    db.commit()
    # On and 0 dB are the defaults: nothing to say about a frame at them.
    await process_log(db, redis, frame, {"event": "sound:input", "microphoneOff": False, "inputGain": 0,
                                         "origin": "panel"})
    db.refresh(frame)
    assert frame.device_config == {"cpuMode": "battery", "volume": 60}
    await process_log(db, redis, frame, {"event": "sound:input", "microphoneOff": True, "inputGain": 6,
                                         "origin": "panel"})
    db.refresh(frame)
    assert frame.device_config == {"cpuMode": "battery", "volume": 60, "microphoneOff": True, "inputGain": 6}
    assert frame.last_successful_deploy == {
        "interval": 300, "device_config": {"cpuMode": "auto", "volume": 60, "microphoneOff": True, "inputGain": 6},
    }
    # Out of range, or not a bool: nothing.
    for line in ({"inputGain": 25}, {"inputGain": 1.5}, {"microphoneOff": "off"}):
        await process_log(db, redis, frame, {"event": "sound:input", "origin": "panel", **line})
    db.refresh(frame)
    assert frame.device_config == {"cpuMode": "battery", "volume": 60, "microphoneOff": True, "inputGain": 6}


@pytest.mark.asyncio
@patch("app.models.log.publish_message", new_callable=AsyncMock)
async def test_an_input_chosen_at_the_frame_lands_beside_the_outputs(_pub, db, redis):
    frame = await new_frame(db, redis, "Kitchen", "kitchen.local", "backend.local")
    frame.device_config = {"soundRoute": {"media": "alsa:Headphones", "feedback": ""}}
    db.commit()
    route = {"media": "alsa:Headphones", "feedback": "", "record": "alsa:Mic", "voice": ""}
    await process_log(db, redis, frame, {"event": "sound:route", "soundRoute": route, "origin": "panel"})
    db.refresh(frame)
    assert frame.device_config == {"soundRoute": route}
    # A line that names no input (a runtime before them) keeps the row's.
    await process_log(db, redis, frame, {"event": "sound:route", "soundRoute": {"media": "", "feedback": ""}})
    db.refresh(frame)
    assert frame.device_config == {"soundRoute": {"media": "", "feedback": "", "record": "alsa:Mic", "voice": ""}}


@pytest.mark.asyncio
@patch("app.models.log.publish_message", new_callable=AsyncMock)
async def test_the_inputs_a_frame_says_it_has_are_kept_on_the_row(_pub, db, redis):
    frame = await new_frame(db, redis, "Kitchen", "kitchen.local", "backend.local")
    db.commit()
    outputs = [{"id": "alsa:Headphones", "kind": "headphones", "name": "Headphone jack", "present": True}]
    inputs = [{"id": "alsa:Mic", "kind": "usb", "name": "USB microphone", "present": True, "record": True,
               "voice": True}]
    await process_log(db, redis, frame, {"event": "sound:outputs", "outputs": outputs, "inputs": inputs})
    db.refresh(frame)
    assert frame.sound["inputs"] == inputs
    # The microphone pulled: the list moves.
    await process_log(db, redis, frame, {"event": "sound:outputs", "outputs": outputs, "inputs": []})
    db.refresh(frame)
    assert frame.sound["inputs"] == []
