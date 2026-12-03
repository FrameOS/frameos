"""A Samsung EMDX display's address, PIN, MAC and download port: device_config
on the backend, deviceConfig in frame.json (frameos/src/drivers/samsungEmdx)."""
from app.api import frame_sync
from app.models.frame import serialize_device_config


def test_the_display_settings_reach_frame_json():
    config = serialize_device_config({
        "emdxHost": " 192.168.1.50 ",
        "emdxPin": "123456",
        "emdxMac": "00:11:22:33:44:55",
        "emdxServePort": "8788",
    })
    assert config["emdxHost"] == "192.168.1.50"
    assert config["emdxPin"] == "123456"
    assert config["emdxMac"] == "00:11:22:33:44:55"
    assert config["emdxServePort"] == 8788


def test_unset_display_settings_are_left_out():
    config = serialize_device_config({"emdxHost": "", "emdxServePort": ""})
    assert not any(key.startswith("emdx") for key in config)


def test_the_deployed_settings_echo_back_as_no_change():
    backend = {"device_config": {"emdxHost": "192.168.1.50", "emdxPin": "123456", "emdxServePort": 8788}}
    device = {"device_config": serialize_device_config(backend["device_config"])}
    section = frame_sync._build_frame_sync_section(backend, device, backend)
    assert section["changes"] == []
