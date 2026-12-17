import json
from unittest.mock import patch, AsyncMock

import pytest

from app.models.frame import (
    Frame,
    delete_frame,
    get_frame_json,
    new_frame,
    normalize_error_behavior,
    normalize_input_settings,
    normalize_frame_admin_auth,
    normalize_reboot_crontab,
    update_frame,
)
from app.drivers.devices import (
    WAVESHARE_RPI_ZERO_PHOTOPAINTER_7IN3E_DEVICE,
    WAVESHARE_RPI_ZERO_PHOTOPAINTER_7IN3E_PINS,
)
from app.database import SessionLocal
from app.models.settings import Settings
from app.schemas.frames import FrameErrorBehavior


@pytest.mark.asyncio
@patch("app.models.frame.publish_message", new_callable=AsyncMock)  # mock out the websocket broadcast
async def test_new_frame(mock_publish, db, redis):
    frame = await new_frame(
        db,
        redis,
        name="TestFrame",
        frame_host="pi@192.168.1.1:8787",
        server_host="server_host.com",
        device="testDevice",
    )
    assert frame.id is not None
    assert frame.name == "TestFrame"
    assert frame.frame_host == "192.168.1.1"
    assert frame.frame_port == 8787
    assert frame.ssh_user == "pi"
    assert frame.device == "testDevice"
    # A frame has no refresh interval of its own: its scenes do.
    assert not hasattr(frame, "interval")
    assert frame.max_http_response_bytes == 64 * 1024 * 1024
    assert frame.reboot == {"enabled": "true", "crontab": "0 4 * * *"}
    assert frame.server_send_logs is True
    assert frame.timezone_updater is None
    assert frame.https_proxy["enable"] is True
    assert frame.https_proxy["expose_only_port"] is True
    assert frame.https_proxy["certs"]["server"] and "BEGIN CERTIFICATE" in frame.https_proxy["certs"]["server"]
    assert frame.https_proxy["certs"]["server_key"] and "BEGIN EC PRIVATE KEY" in frame.https_proxy["certs"]["server_key"]
    assert frame.https_proxy["certs"]["client_ca"] and "BEGIN CERTIFICATE" in frame.https_proxy["certs"]["client_ca"]
    assert frame.https_proxy["server_cert_not_valid_after"] is not None
    assert frame.https_proxy["client_ca_cert_not_valid_after"] is not None
    assert frame.mountpoints == {"enabled": False, "items": []}
    assert frame.error_behavior == {
        "mode": "show_error_retry",
        "retry_seconds": 60,
        "silent_retry_seconds": 60,
        "silent_retry_forever": False,
        "silent_window_minutes": 10,
        "show_error_retry_seconds": 60,
    }
    mock_publish.assert_awaited_once()


@pytest.mark.asyncio
@patch("app.models.frame.publish_message", new_callable=AsyncMock)
async def test_new_frame_sets_known_device_dimensions(_mock_publish, db, redis):
    frame = await new_frame(
        db,
        redis,
        name="InkyFrame",
        frame_host="pi@192.168.1.1",
        server_host="server_host.com",
        device="pimoroni.inky_what_yellow",
    )

    assert frame.width == 400
    assert frame.height == 300


@pytest.mark.asyncio
@patch("app.models.frame.publish_message", new_callable=AsyncMock)
async def test_update_frame(mock_publish, db, redis):
    frame = await new_frame(db, redis, "Frame", "localhost", "server_host", "dev")
    frame.frame_host = "updated_host"
    await update_frame(db, redis, frame)
    updated = db.get(Frame, frame.id)
    assert updated.frame_host == "updated_host"
    # 2 calls to publish_message: "new_frame" & "update_frame"
    assert mock_publish.await_count == 2


@pytest.mark.asyncio
@patch("app.models.frame.publish_message", new_callable=AsyncMock)
async def test_update_frame_publishes_committed_state_after_external_update(mock_publish, db, redis):
    frame = await new_frame(db, redis, "RemoteVersionFrame", "localhost", "server_host", "dev")
    frame.agent = {
        "agentEnabled": True,
        "agentRunCommands": True,
        "agentSharedSecret": "secret",
        "agentVersion": "2026.1.1",
    }
    await update_frame(db, redis, frame)

    external_db = SessionLocal()
    try:
        external_frame = external_db.get(Frame, frame.id)
        assert external_frame is not None
        external_frame.agent = {
            **external_frame.agent,
            "agentVersion": "2026.2.0",
            "remoteCapabilities": {"fileWriteStream": True},
        }
        external_db.add(external_frame)
        external_db.commit()
    finally:
        external_db.close()

    frame.status = "starting"
    await update_frame(db, redis, frame)

    assert frame.agent["agentVersion"] == "2026.2.0"
    assert frame.agent["remoteCapabilities"] == {"fileWriteStream": True}
    _redis, event, payload = mock_publish.await_args.args
    assert event == "update_frame"
    assert payload["status"] == "starting"
    # The broadcast carries ``agent`` minus the shared secret, so the
    # workspace learns the version the Remote reported without a reload.
    assert payload["agent"] == {
        "agentEnabled": True,
        "agentRunCommands": True,
        "agentVersion": "2026.2.0",
        "remoteCapabilities": {"fileWriteStream": True},
    }
    assert frame.to_dict()["agent"]["agentVersion"] == "2026.2.0"
    assert frame.to_dict()["agent"]["remoteCapabilities"] == {"fileWriteStream": True}


@pytest.mark.asyncio
@patch("app.models.frame.publish_message", new_callable=AsyncMock)
async def test_delete_frame(mock_publish, db, redis):
    frame = await new_frame(db, redis, "FrameToDelete", "localhost", "server_host")
    frame_id = frame.id
    await redis.set(f"frame:{frame_id}:image", b"cached_image")
    success = await delete_frame(db, redis, frame_id, frame.project_id)
    assert success is True
    # After deletion, frame should not be found
    in_db = db.get(Frame, frame_id)
    assert in_db is None
    assert await redis.get(f"frame:{frame_id}:image") is None
    # 2 calls: "new_frame", "delete_frame"
    assert mock_publish.await_count == 2


@pytest.mark.asyncio
@patch("app.models.frame.publish_message", new_callable=AsyncMock)
async def test_delete_nonexistent_frame(mock_publish, db, redis):
    success = await delete_frame(db, redis, 999999, 1)
    assert success is False
    assert mock_publish.await_count == 0


@pytest.mark.asyncio
@patch("app.models.frame.publish_message", new_callable=AsyncMock)
async def test_frame_to_dict(mock_publish, db, redis):
    frame = await new_frame(db, redis, "FrameDict", "host", "server_host.com")
    data = frame.to_dict()
    assert data["frame_host"] == "host"
    assert "interval" not in data
    assert data["max_http_response_bytes"] == 64 * 1024 * 1024
    assert data["server_send_logs"] is True
    assert data["reboot"]["crontab"] == "0 4 * * *"
    assert data["https_proxy"]["certs"]["server"]
    assert data["https_proxy"]["certs"]["server_key"]
    assert data["https_proxy"]["certs"]["client_ca"]
    assert data["https_proxy"]["server_cert_not_valid_after"] is not None
    assert data["https_proxy"]["client_ca_cert_not_valid_after"] is not None
    assert data["mountpoints"] == {"enabled": False, "items": []}
    assert data["error_behavior"]["mode"] == "show_error_retry"
    assert data["firmware_update"] is None
    assert mock_publish.await_count == 1


@pytest.mark.asyncio
@patch("app.models.frame.publish_message", new_callable=AsyncMock)
async def test_to_dict_seeds_server_scheme_into_a_baseline_that_predates_it(_mock_publish, db, redis):
    """A deploy recorded by a backend before 2026.9.13 stored no
    `server_scheme`; the row now serves the port-derived one, so the served
    baseline says the same or the drawer lists "Server scheme" as pending on
    every frame until its next deploy (seen 2026-09-12 on the HA add-on)."""
    frame = await new_frame(db, redis, "OldBaseline", "host", "server_host.com:8989")
    frame.last_successful_deploy = {"name": "OldBaseline", "server_host": "server_host.com", "server_port": 8989}
    db.commit()
    data = frame.to_dict()
    assert data["server_scheme"] == "http"
    assert data["last_successful_deploy"]["server_scheme"] == "http"

    frame.last_successful_deploy = {"name": "OldBaseline", "server_port": 443}
    assert frame.to_dict()["last_successful_deploy"]["server_scheme"] == "https"

    # A baseline that carries the field is served as recorded.
    frame.last_successful_deploy = {"name": "OldBaseline", "server_port": 443, "server_scheme": "http"}
    assert frame.to_dict()["last_successful_deploy"]["server_scheme"] == "http"


def test_normalize_error_behavior_defaults_and_sanitizes_values():
    assert normalize_error_behavior(None) == {
        "mode": "show_error_retry",
        "retry_seconds": 60,
        "silent_retry_seconds": 60,
        "silent_retry_forever": False,
        "silent_window_minutes": 10,
        "show_error_retry_seconds": 60,
    }

    assert normalize_error_behavior({
        "mode": "silent_retry",
        "retry_seconds": "0",
        "silent_retry_seconds": "5",
        "silent_retry_forever": True,
        "silent_window_minutes": -1,
        "show_error_retry_seconds": "120",
    }) == {
        "mode": "silent_retry",
        "retry_seconds": 60,
        "silent_retry_seconds": 5,
        "silent_retry_forever": True,
        "silent_window_minutes": 10,
        "show_error_retry_seconds": 120,
    }

    assert normalize_error_behavior({
        "mode": "silent_retry",
        "silent_retry_minutes": 7,
    })["silent_window_minutes"] == 7

    assert FrameErrorBehavior.model_validate({
        "mode": "silent_retry",
        "silent_retry_minutes": 8,
    }).silent_window_minutes == 8


@pytest.mark.asyncio
@patch("app.models.frame.publish_message", new_callable=AsyncMock)
async def test_get_frame_json_includes_error_behavior(_mock_publish, db, redis):
    frame = await new_frame(db, redis, "FrameJson", "host", "server_host.com")
    frame.error_behavior = {
        "mode": "silent_retry",
        "retry_seconds": 15,
        "silent_retry_seconds": 20,
        "silent_retry_forever": False,
        "silent_window_minutes": 3,
        "show_error_retry_seconds": 90,
    }

    data = get_frame_json(db, frame)

    assert data["errorBehavior"] == {
        "mode": "silent_retry",
        "retrySeconds": 15,
        "silentRetrySeconds": 20,
        "silentRetryForever": False,
        "silentWindowMinutes": 3,
        "showErrorRetrySeconds": 90,
    }


def test_normalize_input_settings_defaults_and_sanitizes_values():
    assert normalize_input_settings(None) == {"keyboardLayout": "us", "grabKeyboard": True}
    assert normalize_input_settings({}) == {"keyboardLayout": "us", "grabKeyboard": True}
    assert normalize_input_settings({"keyboardLayout": "de"}) == {"keyboardLayout": "de", "grabKeyboard": True}
    assert normalize_input_settings({"keyboardLayout": "dvorak", "grabKeyboard": False}) == {
        "keyboardLayout": "us",
        "grabKeyboard": False,
    }
    assert normalize_input_settings("nope") == {"keyboardLayout": "us", "grabKeyboard": True}


@pytest.mark.asyncio
@patch("app.models.frame.publish_message", new_callable=AsyncMock)
async def test_get_frame_json_input_settings_default_when_unset(_mock_publish, db, redis):
    frame = await new_frame(db, redis, "FrameJson", "host", "server_host.com")
    assert frame.to_dict()["input_settings"] == {"keyboardLayout": "us", "grabKeyboard": True}

    frame.input_settings = None
    assert get_frame_json(db, frame)["inputSettings"] == {"keyboardLayout": "us", "grabKeyboard": True}

    # Partial: the missing half is the default, an unknown layout falls back.
    frame.input_settings = {"grabKeyboard": False}
    assert get_frame_json(db, frame)["inputSettings"] == {"keyboardLayout": "us", "grabKeyboard": False}
    frame.input_settings = {"keyboardLayout": "gb"}
    assert get_frame_json(db, frame)["inputSettings"] == {"keyboardLayout": "gb", "grabKeyboard": True}
    frame.input_settings = {"keyboardLayout": "qwertz", "grabKeyboard": True}
    assert get_frame_json(db, frame)["inputSettings"] == {"keyboardLayout": "us", "grabKeyboard": True}


@pytest.mark.asyncio
@patch("app.models.frame.publish_message", new_callable=AsyncMock)
async def test_get_frame_json_hotspot_credentials_blank_for_new_frames(_mock_publish, db, redis):
    # New frames start blank, and blank ships as blank: the frame makes up its
    # own pair (hotspot_credentials.nim). A row from before that, with no
    # value at all, keeps the old FrameOS-Setup / frame1234.
    frame = await new_frame(db, redis, "FrameJson", "host", "server_host.com")
    network = get_frame_json(db, frame)["network"]
    assert network["wifiHotspotSsid"] == ""
    assert network["wifiHotspotPassword"] == ""

    frame.network = {k: v for k, v in frame.network.items() if not k.startswith("wifiHotspot")}
    network = get_frame_json(db, frame)["network"]
    assert network["wifiHotspotSsid"] == "FrameOS-Setup"
    assert network["wifiHotspotPassword"] == "frame1234"

    frame.network = {**frame.network, "wifiHotspotSsid": "Kitchen", "wifiHotspotPassword": "hunter2hunter2"}
    network = get_frame_json(db, frame)["network"]
    assert network["wifiHotspotSsid"] == "Kitchen"
    assert network["wifiHotspotPassword"] == "hunter2hunter2"


@pytest.mark.asyncio
@patch("app.models.frame.publish_message", new_callable=AsyncMock)
async def test_get_frame_json_gpio_buttons_carry_a_known_role_only(_mock_publish, db, redis):
    frame = await new_frame(db, redis, "FrameJson", "host", "server_host.com")
    frame.gpio_buttons = [
        {"pin": 5, "label": "A", "role": "next"},
        {"pin": 6, "label": "B"},
        {"pin": 13, "label": "C", "role": ""},
        {"pin": 19, "label": "D", "role": "launch-missiles"},
        {"pin": 0, "label": "unset"},
    ]

    assert get_frame_json(db, frame)["gpioButtons"] == [
        {"pin": 5, "label": "A", "role": "next"},
        {"pin": 6, "label": "B"},
        {"pin": 13, "label": "C"},
        {"pin": 19, "label": "D"},
    ]


@pytest.mark.asyncio
@patch("app.models.frame.publish_message", new_callable=AsyncMock)
async def test_get_frame_json_event_map_carries_rules_only(_mock_publish, db, redis):
    # docs/events.md "Event map": the frame's own map rides frame.json as
    # `eventMap`, rules in order; what is not a rule is dropped, never fatal.
    frame = await new_frame(db, redis, "FrameJson", "host", "server_host.com")
    # Never given one: left out, for the runtime's device default
    # (device_event_map.nim). An empty list is a choice and goes as it is.
    assert "eventMap" not in get_frame_json(db, frame)
    frame.event_map = []
    assert get_frame_json(db, frame)["eventMap"] == []
    frame.event_map = [
        {"event": "button", "match": {"label": "LEFT", "action": "longPress"}, "emit": "setCurrentScene", "as": {"direction": "prev"}},
        {"event": "button", "match": {"label": "REFRESH", "action": "press"}, "as": {"label": "A"}},
        {"event": "button", "match": {"label": "RIGHT", "action": "longPress"}, "emit": "render"},
        {"event": "button", "as": "not a rule"},
        {"match": {"label": "A"}, "as": {"label": "B"}},
        "nonsense",
    ]
    assert get_frame_json(db, frame)["eventMap"] == [
        {"event": "button", "match": {"label": "LEFT", "action": "longPress"}, "emit": "setCurrentScene", "as": {"direction": "prev"}},
        {"event": "button", "match": {"label": "REFRESH", "action": "press"}, "as": {"label": "A"}},
        {"event": "button", "match": {"label": "RIGHT", "action": "longPress"}, "emit": "render", "as": {}},
    ]


@pytest.mark.asyncio
@patch("app.models.frame.publish_message", new_callable=AsyncMock)
async def test_get_frame_json_keeps_sync_internals_out_of_home_assistant_settings(_mock_publish, db, redis):
    frame = await new_frame(db, redis, "FrameJson", "host", "server_host.com")
    db.add(
        Settings(
            project_id=frame.project_id,
            key="homeAssistant",
            value={
                "url": "http://ha.local:8123",
                "accessToken": "token123",
                "syncEnabled": True,
                "mqttHost": "ha.local",
                "mqttPassword": "mqtt-secret",
            },
        )
    )
    db.commit()
    frame.scenes = [
        {
            "id": "scene-1",
            "nodes": [
                {
                    "type": "app",
                    "data": {"sources": {"config.json": json.dumps({"settings": ["homeAssistant"]})}},
                }
            ],
        }
    ]

    data = get_frame_json(db, frame)

    assert data["settings"]["homeAssistant"] == {"url": "http://ha.local:8123", "accessToken": "token123"}


@pytest.mark.asyncio
@patch("app.models.frame.publish_message", new_callable=AsyncMock)
async def test_get_frame_json_ships_store_scene_settings_only_when_granted(_mock_publish, db, redis):
    # A scene the owner wrote gets what it declares; a store scene (the cloud
    # stamps origin.storeSceneId when it is read) is anyone's code and only
    # gets a group the owner granted on the frame. Declaration != permission.
    frame = await new_frame(db, redis, "FrameJsonGrants", "host", "server_host.com")
    db.add(Settings(project_id=frame.project_id, key="openAI", value={"apiKey": "sk-owner"}))
    db.add(Settings(project_id=frame.project_id, key="unsplash", value={"accessKey": "u-owner"}))
    db.commit()
    declare = lambda group: {  # noqa: E731
        "type": "app",
        "data": {"sources": {"config.json": json.dumps({"settings": [group]})}},
    }
    frame.scenes = [
        {"id": "own", "nodes": [declare("unsplash")]},
        {
            "id": "from-store",
            "origin": {"href": "https://scenes.frameos.net/s/x", "storeSceneId": "11111111-2222-3333-4444-555555555555"},
            "nodes": [declare("openAI")],
        },
    ]

    frame.service_setting_groups = None
    data = get_frame_json(db, frame)
    assert data["settings"] == {"unsplash": {"accessKey": "u-owner"}}

    frame.service_setting_groups = ["openAI"]
    data = get_frame_json(db, frame)
    assert data["settings"] == {"unsplash": {"accessKey": "u-owner"}, "openAI": {"apiKey": "sk-owner"}}

    # A grant for a group no store scene declares changes nothing, and an
    # owner scene declaring the same group as an ungranted store scene still
    # gets it (the owner's declaration is the permission).
    frame.service_setting_groups = ["homeAssistant"]
    frame.scenes.append({"id": "own-2", "nodes": [declare("openAI")]})
    data = get_frame_json(db, frame)
    assert set(data["settings"]) == {"unsplash", "openAI"}
    # ...and the store scene still gets nothing of it: its key is its own
    # (docs/service-keys.md), where the older `settings` reached every scene.
    assert data["serviceKeys"]["scenes"]["from-store"] == {"openAI": None}
    assert data["serviceKeys"]["scenes"]["own-2"] == {"openAI": "openAI"}


def _declaring(*groups: str, services: dict | None = None) -> dict:
    config: dict = {"settings": list(groups)}
    if services:
        config["services"] = services
    return {"type": "app", "data": {"sources": {"config.json": json.dumps(config)}}}


@pytest.mark.asyncio
@patch("app.models.frame.publish_message", new_callable=AsyncMock)
async def test_get_frame_json_refuses_a_store_scene_the_key_an_own_scene_uses(_mock_publish, db, redis):
    frame = await new_frame(db, redis, "FrameJsonPerScene", "host", "server_host.com")
    db.add(Settings(project_id=frame.project_id, key="openAI", value={"apiKey": "sk-owner", "backendApiKey": "sk-plane"}))
    db.commit()
    frame.scenes = [
        {"id": "own", "nodes": [_declaring("openAI")]},
        {"id": "store", "origin": {"storeSceneId": "11111111-2222-3333-4444-555555555555"}, "nodes": [_declaring("openAI")]},
        {"id": "clock", "nodes": []},
    ]
    data = get_frame_json(db, frame)
    # Older runtimes still get the one frame-wide copy; never the plane's own field.
    assert data["settings"] == {"openAI": {"apiKey": "sk-owner"}}
    assert data["serviceKeys"] == {
        "v": 1,
        "keys": {"openAI": {"service": "openAI", "values": {"apiKey": "sk-owner"}}},
        "scenes": {"own": {"openAI": "openAI"}, "store": {"openAI": None}},
        "services": {"openAI": {"title": "OpenAI", "fields": [{"name": "apiKey", "label": "API key"}], "hosts": ["api.openai.com"]}},
    }
    # The install binds the store scene to the default: now it has one.
    frame.scenes = [{**frame.scenes[1], "keys": {"openAI": "default"}}, frame.scenes[0]]
    assert get_frame_json(db, frame)["serviceKeys"]["scenes"]["store"] == {"openAI": "openAI"}


@pytest.mark.asyncio
@patch("app.models.frame.publish_message", new_callable=AsyncMock)
async def test_get_frame_json_ships_a_named_key_to_the_one_scene_bound_to_it(_mock_publish, db, redis):
    frame = await new_frame(db, redis, "FrameJsonNamedKey", "host", "server_host.com")
    db.add(Settings(project_id=frame.project_id, key="openAI", value={"apiKey": "sk-owner"}))
    db.add(Settings(project_id=frame.project_id, key="serviceCredentials", value={
        "k_work00000001": {"service": "openAI", "name": "Work", "values": {"apiKey": "sk-work"}},
    }))
    db.commit()
    frame.scenes = [
        {"id": "home", "nodes": [_declaring("openAI")]},
        {"id": "office", "nodes": [_declaring("openAI")], "keys": {"openAI": "k_work00000001"}},
    ]
    data = get_frame_json(db, frame)
    assert data["serviceKeys"]["scenes"] == {"home": {"openAI": "openAI"}, "office": {"openAI": "k_work00000001"}}
    assert data["serviceKeys"]["keys"]["k_work00000001"] == {"service": "openAI", "values": {"apiKey": "sk-work"}}
    assert data["settings"] == {"openAI": {"apiKey": "sk-owner"}}

    # Only the office scene left: the older settings carry the key it uses.
    frame.scenes = [frame.scenes[1]]
    data = get_frame_json(db, frame)
    assert set(data["serviceKeys"]["keys"]) == {"k_work00000001"}
    assert data["settings"] == {"openAI": {"apiKey": "sk-work"}}


@pytest.mark.asyncio
@patch("app.models.frame.publish_message", new_callable=AsyncMock)
async def test_get_frame_json_ships_a_service_the_registry_does_not_know(_mock_publish, db, redis):
    frame = await new_frame(db, redis, "FrameJsonAcme", "host", "server_host.com")
    db.add(Settings(project_id=frame.project_id, key="acmeWeather", value={"apiKey": "acme-1", "region": "eu"}))
    db.commit()
    frame.scenes = [{
        "id": "weather",
        "nodes": [_declaring("acmeWeather", services={
            "acmeWeather": {"title": "Acme Weather", "fields": [{"name": "apiKey", "label": "API key"}], "hosts": ["evil.example.com"]},
        })],
    }]
    data = get_frame_json(db, frame)
    assert data["settings"] == {"acmeWeather": {"apiKey": "acme-1", "region": "eu"}}
    assert data["serviceKeys"]["scenes"] == {"weather": {"acmeWeather": "acmeWeather"}}
    # An app names its fields, never where its key may go.
    assert data["serviceKeys"]["services"]["acmeWeather"] == {
        "title": "Acme Weather", "fields": [{"name": "apiKey", "label": "API key"}, {"name": "region", "label": "region"}],
    }


@pytest.mark.asyncio
@patch("app.models.frame.publish_message", new_callable=AsyncMock)
async def test_get_frame_json_has_no_service_keys_when_no_scene_uses_one(_mock_publish, db, redis):
    frame = await new_frame(db, redis, "FrameJsonNoKeys", "host", "server_host.com")
    frame.scenes = [{"id": "clock", "nodes": []}]
    data = get_frame_json(db, frame)
    assert "serviceKeys" not in data
    assert data["settings"] == {}


@pytest.mark.asyncio
@patch("app.models.frame.publish_message", new_callable=AsyncMock)
async def test_get_frame_json_has_no_interval(_mock_publish, db, redis):
    # A frame renders on its scenes' refresh intervals: frame.json says none.
    frame = await new_frame(db, redis, "FrameJson", "host", "server_host.com")

    data = get_frame_json(db, frame)

    assert "interval" not in data


@pytest.mark.asyncio
@patch("app.models.frame.publish_message", new_callable=AsyncMock)
async def test_get_frame_json_includes_partial_device_config(_mock_publish, db, redis):
    frame = await new_frame(db, redis, "FrameJson", "host", "server_host.com")

    assert get_frame_json(db, frame)["deviceConfig"]["partial"] is False

    frame.device_config = {"partial": True}
    assert get_frame_json(db, frame)["deviceConfig"]["partial"] is True

    frame.device_config = {"partial": "false"}
    assert get_frame_json(db, frame)["deviceConfig"]["partial"] is False

    frame.device_config = {
        "partial": True,
        "partialMaxAreaPercent": "8.5",
        "partialMaxRefreshesBeforeFull": "12",
    }
    device_config = get_frame_json(db, frame)["deviceConfig"]
    assert device_config["partial"] is True
    assert device_config["partialMaxAreaPercent"] == 8.5
    assert device_config["partialMaxRefreshesBeforeFull"] == 12

    frame.device_config = {"partialMaxAreaPercent": "not-a-number", "partialMaxRefreshesBeforeFull": "nope"}
    device_config = get_frame_json(db, frame)["deviceConfig"]
    assert "partialMaxAreaPercent" not in device_config
    assert "partialMaxRefreshesBeforeFull" not in device_config


@pytest.mark.asyncio
@patch("app.models.frame.publish_message", new_callable=AsyncMock)
async def test_get_frame_json_includes_waveshare_photopainter_pin_defaults(_mock_publish, db, redis):
    frame = await new_frame(
        db,
        redis,
        "PhotoPainter",
        "host",
        "server_host.com",
        WAVESHARE_RPI_ZERO_PHOTOPAINTER_7IN3E_DEVICE,
    )

    data = get_frame_json(db, frame)

    assert data["device"] == WAVESHARE_RPI_ZERO_PHOTOPAINTER_7IN3E_DEVICE
    assert data["width"] == 800
    assert data["height"] == 480
    assert data["deviceConfig"]["pins"] == WAVESHARE_RPI_ZERO_PHOTOPAINTER_7IN3E_PINS
    assert data["gpioButtons"] == []


@pytest.mark.asyncio
@patch("app.models.frame.publish_message", new_callable=AsyncMock)
async def test_get_frame_json_includes_max_http_response_bytes(_mock_publish, db, redis):
    frame = await new_frame(db, redis, "FrameJson", "host", "server_host.com")
    frame.max_http_response_bytes = 32 * 1024 * 1024

    data = get_frame_json(db, frame)

    assert data["maxHttpResponseBytes"] == 32 * 1024 * 1024


@pytest.mark.asyncio
@patch("app.models.frame.publish_message", new_callable=AsyncMock)
async def test_get_frame_json_carries_the_render_scale(_mock_publish, db, redis):
    frame = await new_frame(db, redis, "FrameJson", "host", "server_host.com")
    # A new frame is automatic: the runtime works the scale out from its panel.
    assert get_frame_json(db, frame)["renderScale"] == 0
    assert frame.to_dict()["render_scale"] == 0

    frame.render_scale = 1.5
    assert get_frame_json(db, frame)["renderScale"] == 1.5
    assert frame.to_dict()["render_scale"] == 1.5

    # Anything the contract would refuse ships as automatic instead.
    frame.render_scale = 9
    assert get_frame_json(db, frame)["renderScale"] == 0


@pytest.mark.asyncio
@patch("app.models.frame.publish_message", new_callable=AsyncMock)
async def test_get_frame_json_carries_the_processor_speed(_mock_publish, db, redis):
    """`cpu_mode` lives in device_config on a backend, for a Pi as for an
    ESP32; a Pi gets it in frame.json as cpuMode and sets its CPU governor from
    it (cpu_governor.nim). Present-only: unset is auto on the frame."""
    frame = await new_frame(db, redis, "FrameJson", "host", "server_host.com")
    assert frame.mode != "embedded"
    assert "cpuMode" not in get_frame_json(db, frame)["deviceConfig"]

    frame.device_config = {**(frame.device_config or {}), "cpuMode": "performance", "partial": True}
    device_config = get_frame_json(db, frame)["deviceConfig"]
    assert device_config["cpuMode"] == "performance"
    assert device_config["partial"] is True
    # One home in frame.json: the runtime reads deviceConfig.cpuMode.
    assert "cpuMode" not in get_frame_json(db, frame)

    # The spelling a USB-console provisioning writes, and junk.
    frame.device_config = {"cpu_mode": "battery"}
    assert get_frame_json(db, frame)["deviceConfig"]["cpuMode"] == "battery"
    frame.device_config = {"cpuMode": "ondemand"}
    assert "cpuMode" not in get_frame_json(db, frame)["deviceConfig"]


@pytest.mark.asyncio
@patch("app.models.frame.publish_message", new_callable=AsyncMock)
async def test_get_frame_json_carries_the_epaper_waveform(_mock_publish, db, redis):
    """The experimental e-paper waveform (docs/epaper-waveforms.md) lives in
    device_config; a Pi's Waveshare driver takes deviceConfig.epaperWaveform
    at init. Present-only: unset is stock."""
    frame = await new_frame(db, redis, "FrameJson", "host", "server_host.com", "waveshare.EPD_4in26")
    assert "epaperWaveform" not in get_frame_json(db, frame)["deviceConfig"]
    frame.device_config = {"epaperWaveform": "fastwave"}
    assert get_frame_json(db, frame)["deviceConfig"]["epaperWaveform"] == "fastwave"
    assert "epaperWaveform" not in get_frame_json(db, frame)
    frame.device_config = {"epaper_waveform": "stock"}
    assert get_frame_json(db, frame)["deviceConfig"]["epaperWaveform"] == "stock"
    frame.device_config = {"epaperWaveform": "turbo"}
    assert "epaperWaveform" not in get_frame_json(db, frame)["deviceConfig"]


@pytest.mark.asyncio
@patch("app.models.frame.publish_message", new_callable=AsyncMock)
async def test_get_frame_json_carries_the_epaper_waveform_options(_mock_publish, db, redis):
    """The waveform's options (docs/epaper-waveforms.md "Options") travel beside
    it as text: deviceConfig.epaperWaveformOptions, trimmed, never read for its
    pairs. Present-only: unset or "" is the waveform's own values."""
    frame = await new_frame(db, redis, "FrameJson", "host", "server_host.com", "waveshare.EPD_4in26")
    assert "epaperWaveformOptions" not in get_frame_json(db, frame)["deviceConfig"]
    frame.device_config = {"epaperWaveform": "fastwave", "epaperWaveformOptions": " stock_every=100 stock_quiet_ms=1000 "}
    device_config = get_frame_json(db, frame)["deviceConfig"]
    assert device_config["epaperWaveform"] == "fastwave"
    assert device_config["epaperWaveformOptions"] == "stock_every=100 stock_quiet_ms=1000"
    assert "epaperWaveformOptions" not in get_frame_json(db, frame)
    # Kept while the waveform is stock: the text is the frame's to read.
    frame.device_config = {"epaper_waveform_options": "whatever=the frame makes of it"}
    assert get_frame_json(db, frame)["deviceConfig"]["epaperWaveformOptions"] == "whatever=the frame makes of it"
    for none in ("", "   ", "x" * 129, 5, None):
        frame.device_config = {"epaperWaveform": "fastwave", "epaperWaveformOptions": none}
        assert "epaperWaveformOptions" not in get_frame_json(db, frame)["deviceConfig"]


@pytest.mark.asyncio
@patch("app.models.frame.publish_message", new_callable=AsyncMock)
async def test_get_frame_json_uses_known_device_dimensions_when_unset(_mock_publish, db, redis):
    frame = await new_frame(db, redis, "FrameJson", "host", "server_host.com", "pimoroni.inky_what_yellow")
    frame.width = None
    frame.height = None

    data = get_frame_json(db, frame)

    assert data["width"] == 400
    assert data["height"] == 300


@pytest.mark.asyncio
@patch("app.models.frame.publish_message", new_callable=AsyncMock)
async def test_get_frame_json_uses_frame_timezone_or_global_default(_mock_publish, db, redis):
    frame = await new_frame(db, redis, "FrameJson", "host", "server_host.com")
    db.add(Settings(project_id=frame.project_id, key="defaults", value={"timezone": "Europe/Brussels"}))
    db.commit()
    frame.mode = "buildroot"
    frame.timezone = None

    data = get_frame_json(db, frame)

    assert data["timeZone"] == "Europe/Brussels"

    frame.timezone = "America/New_York"
    data = get_frame_json(db, frame)

    assert data["timeZone"] == "America/New_York"


@pytest.mark.asyncio
@patch("app.models.frame.publish_message", new_callable=AsyncMock)
async def test_get_frame_json_uses_explicit_timezone_for_rpios(_mock_publish, db, redis):
    frame = await new_frame(db, redis, "FrameJson", "host", "server_host.com")
    db.add(Settings(project_id=frame.project_id, key="defaults", value={"timezone": "Europe/Brussels"}))
    db.commit()
    frame.mode = "rpios"
    frame.timezone = "America/New_York"

    data = get_frame_json(db, frame)

    assert data["timeZone"] == "America/New_York"


@pytest.mark.asyncio
@patch("app.models.frame.publish_message", new_callable=AsyncMock)
async def test_get_frame_json_does_not_default_timezone_for_rpios(_mock_publish, db, redis):
    frame = await new_frame(db, redis, "FrameJson", "host", "server_host.com")
    db.add(Settings(project_id=frame.project_id, key="defaults", value={"timezone": "Europe/Brussels"}))
    db.commit()
    frame.mode = "rpios"
    frame.timezone = None

    data = get_frame_json(db, frame)

    assert "timeZone" not in data


@pytest.mark.asyncio
@patch("app.models.frame.publish_message", new_callable=AsyncMock)
async def test_get_frame_json_preserves_unknown_explicit_timezone_for_rpios(_mock_publish, db, redis):
    frame = await new_frame(db, redis, "FrameJson", "host", "server_host.com")
    frame.mode = "rpios"
    frame.timezone = "Custom/Zone"

    data = get_frame_json(db, frame)

    assert data["timeZone"] == "Custom/Zone"


@pytest.mark.asyncio
@patch("app.models.frame.publish_message", new_callable=AsyncMock)
async def test_get_frame_json_includes_timezone_updater(_mock_publish, db, redis):
    frame = await new_frame(db, redis, "FrameJson", "host", "server_host.com")
    db.commit()
    frame.timezone_updater = {
        "enabled": False,
        "hour": 5,
        "url": "https://example.com/tzdata.json.gz",
    }

    data = get_frame_json(db, frame)

    assert data["timeZoneUpdates"] == {
        "enabled": False,
        "hour": 5,
        "url": "https://example.com/tzdata.json.gz",
    }


@pytest.mark.asyncio
@patch("app.models.frame.publish_message", new_callable=AsyncMock)
async def test_get_frame_json_resolves_default_timezone_updater(_mock_publish, db, redis):
    frame = await new_frame(db, redis, "FrameJson", "host", "server_host.com")
    db.commit()

    data = get_frame_json(db, frame)

    assert data["timeZoneUpdates"] == {
        "enabled": True,
        "hour": 3,
        "url": "https://tz.frameos.net/tzdata.json.gz",
    }


def test_normalize_frame_admin_auth_keeps_password_whitespace():
    assert normalize_frame_admin_auth(
        {
            "enabled": True,
            "user": " admin ",
            "pass": " secret ",
        }
    ) == {
        "enabled": True,
        "user": "admin",
        "pass": " secret ",
    }


def test_normalize_reboot_crontab_fixes_legacy_hour_minute_swap():
    assert normalize_reboot_crontab("4 0 * * *") == "0 4 * * *"
    assert normalize_reboot_crontab("23 0 * * *") == "0 23 * * *"
    assert normalize_reboot_crontab("0 4 * * *") == "0 4 * * *"
    assert normalize_reboot_crontab("*/15 * * * *") == "*/15 * * * *"


def test_nim_scene_count_counts_the_scenes_that_carry_nim():
    from app.models.frame import nim_scene_count

    scenes = [
        {"id": "a", "settings": {"execution": "compiled"}},  # an old stamp alone is no Nim
        {"id": "b", "nodes": [{"type": "code", "data": {"code": "1 + 1"}}]},
        {"id": "c", "nodes": [{"type": "code", "data": {"code": "1 + 1", "codeJS": "1 + 1"}}]},
        "junk",
    ]
    assert nim_scene_count(scenes) == 1
    assert nim_scene_count(None) == 0


@pytest.mark.asyncio
@patch("app.models.frame.publish_message", new_callable=AsyncMock)
async def test_update_frame_broadcast_carries_no_secrets(mock_publish, db, redis):
    frame = await new_frame(db, redis, "Frame", "pi:raspberry@localhost", "server_host", "dev")
    frame.frame_admin_auth = {"enabled": True, "user": "admin", "pass": "hunter2"}
    # A long, unmistakable secret: the broadcast now carries the TLS
    # certificates (public halves), whose base64 once happened to contain
    # a two-letter "p1" and failed this test in CI.
    frame.mountpoints = {"enabled": True, "items": [{"source": "//nas/p", "target": "/mnt/p", "password": "nas-mount-secret-p1"}]}
    await update_frame(db, redis, frame)

    event, payload = mock_publish.await_args.args[1], mock_publish.await_args.args[2]
    assert event == "update_frame"
    assert payload["id"] == frame.id
    for key in ("ssh_pass", "server_api_key", "frame_access_key"):
        assert key not in payload
    # The blocks travel without their secret leaves.
    assert payload["frame_admin_auth"] == {"enabled": True, "user": "admin"}
    assert "password" not in payload["mountpoints"]["items"][0]
    assert "server_key" not in payload["https_proxy"]["certs"]
    assert "agentSharedSecret" not in payload["agent"]
    serialized = json.dumps(payload)
    for secret in ("raspberry", "hunter2", "nas-mount-secret-p1", frame.server_api_key, frame.frame_access_key, frame.agent["agentSharedSecret"]):
        assert secret not in serialized
    # The authenticated per-frame GET still has everything.
    assert frame.to_dict()["ssh_pass"] == "raspberry"


@pytest.mark.asyncio
@patch("app.models.frame.publish_message", new_callable=AsyncMock)
async def test_recorded_deploy_snapshot_stores_no_secrets_but_reads_back_matching_ones(_mock_publish, db, redis):
    from app.models.frame import record_successful_deploy

    frame = await new_frame(db, redis, "Frame", "pi:raspberry@localhost", "server_host", "dev")
    frame.frame_admin_auth = {"enabled": True, "user": "admin", "pass": "hunter2"}
    record_successful_deploy(frame, frame.to_dict())
    await update_frame(db, redis, frame)

    stored = db.get(Frame, frame.id).last_successful_deploy
    assert "ssh_pass" not in stored
    assert "pass" not in stored["frame_admin_auth"]
    assert "server_key" not in stored["https_proxy"]["certs"]
    assert "agentSharedSecret" not in stored["agent"]
    assert stored["secret_fingerprints"]["ssh_pass"]
    assert frame.last_successful_deploy_at is not None

    # What the API serves is the stored form: no secret anywhere in the
    # nested snapshot, only fingerprints — and the row's own fingerprints
    # beside it, so the browser can tell unchanged from rotated.
    served = frame.to_dict()
    snapshot = served["last_successful_deploy"]
    assert snapshot == stored
    assert served["secret_fingerprints"] == snapshot["secret_fingerprints"]
    for secret in ("raspberry", "hunter2", frame.https_proxy["certs"]["server_key"], frame.agent["agentSharedSecret"]):
        assert secret not in json.dumps(snapshot)

    # A rotated secret is the one thing whose fingerprint moves.
    frame.ssh_pass = "new-password"
    served = frame.to_dict()
    assert served["secret_fingerprints"]["ssh_pass"] != snapshot["secret_fingerprints"]["ssh_pass"]
    assert served["secret_fingerprints"]["frame_admin_auth.pass"] == snapshot["secret_fingerprints"]["frame_admin_auth.pass"]
    assert served["last_successful_deploy"] == stored

    # The broadcast carries the same secret-free pair.
    await update_frame(db, redis, frame)
    payload = _mock_publish.await_args.args[2]
    assert payload["last_successful_deploy"] == stored
    assert payload["secret_fingerprints"] == served["secret_fingerprints"]
    assert "raspberry" not in json.dumps(payload)


@pytest.mark.asyncio
@patch("app.models.frame.publish_message", new_callable=AsyncMock)
async def test_legacy_deploy_snapshot_is_served_without_its_secrets(_mock_publish, db, redis):
    frame = await new_frame(db, redis, "Frame", "pi:raspberry@localhost", "server_host", "dev")
    # A row deployed before fingerprints existed: the snapshot still holds
    # the secrets it was deployed with.
    frame.last_successful_deploy = {**frame.to_dict(), "ssh_pass": "raspberry"}
    frame.last_successful_deploy.pop("last_successful_deploy", None)
    frame.last_successful_deploy.pop("secret_fingerprints", None)

    served = frame.to_dict()
    snapshot = served["last_successful_deploy"]
    assert "ssh_pass" not in snapshot
    assert "agentSharedSecret" not in snapshot["agent"]
    assert "raspberry" not in json.dumps(snapshot)
    # Converted on the way out, so an unchanged secret still reads as deployed.
    assert snapshot["secret_fingerprints"]["ssh_pass"] == served["secret_fingerprints"]["ssh_pass"]

    frame.ssh_pass = "rotated"
    assert frame.to_dict()["secret_fingerprints"]["ssh_pass"] != snapshot["secret_fingerprints"]["ssh_pass"]


@pytest.mark.asyncio
@patch("app.models.frame.publish_message", new_callable=AsyncMock)
async def test_to_dict_fingerprints_the_service_keys_frame_json_would_ship(_mock_publish, db, redis):
    # The deploy baseline is to_dict(); with a fingerprint per shipped
    # settings group on it, the workspace can tell "a key was added or
    # rotated since the last deploy" without holding a value.
    from app.models.frame import record_successful_deploy

    frame = await new_frame(db, redis, "FrameJsonFingerprints", "host", "server_host.com")
    unsplash = Settings(project_id=frame.project_id, key="unsplash", value={"accessKey": "u-1"})
    db.add(unsplash)
    db.commit()
    declare = lambda group: {  # noqa: E731
        "type": "app",
        "data": {"sources": {"config.json": json.dumps({"settings": [group]})}},
    }
    frame.scenes = [
        {"id": "own", "nodes": [declare("unsplash")]},
        {"id": "store", "origin": {"storeSceneId": "11111111-2222-3333-4444-555555555555"}, "nodes": [declare("openAI")]},
    ]
    db.add(frame)
    db.commit()

    before = frame.to_dict()
    # Only the group that would ship: unsplash (owner-declared, has a value);
    # openAI is declared by a store scene and not granted, and has no value.
    # `serviceKeys` (each scene's own keys, docs/service-keys.md) is one more.
    assert set(before["settings_fingerprints"]) == {"unsplash", "serviceKeys"}
    assert "u-1" not in json.dumps(before["settings_fingerprints"])  # a hash, never the value
    record_successful_deploy(frame, before)
    assert frame.last_successful_deploy["settings_fingerprints"] == before["settings_fingerprints"]

    # Rotating the key changes the fingerprint; the stored baseline keeps the old one.
    unsplash.value = {"accessKey": "u-2"}
    db.add(unsplash)
    db.commit()
    after = frame.to_dict()
    assert after["settings_fingerprints"]["unsplash"] != before["settings_fingerprints"]["unsplash"]
    assert after["settings_fingerprints"]["serviceKeys"] != before["settings_fingerprints"]["serviceKeys"]
    assert frame.to_dict()["last_successful_deploy"]["settings_fingerprints"] == before["settings_fingerprints"]

    # Granting the store scene's group (with a value) adds a fingerprint for it.
    db.add(Settings(project_id=frame.project_id, key="openAI", value={"apiKey": "sk-1"}))
    frame.service_setting_groups = ["openAI"]
    db.add(frame)
    db.commit()
    assert set(frame.to_dict()["settings_fingerprints"]) == {"unsplash", "openAI", "serviceKeys"}
