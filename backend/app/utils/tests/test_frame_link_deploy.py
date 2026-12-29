"""Every setting a row can hold is one the contract takes from a provider."""
from app.models.frame import DEFAULT_ERROR_BEHAVIOR, DEFAULT_INPUT_SETTINGS, Frame
from app.utils.cloud_frames_contract import LINUX_PROFILE, check_contract_settings
from app.utils.cloud_frames_contract_gen import CLOUD_FRAMES_CONTRACT
from app.utils.frame_link_deploy import _row_settings, link_settings


def full_frame() -> Frame:
    return Frame(
        name="Full", rotate=90, flip="both", scaling_mode="cover", render_scale=2, frame_settings_on_screen=False,
        timezone="Europe/Brussels", timezone_updater={"enabled": True, "hour": 3, "url": "https://example.com"},
        debug=True, metrics_interval=60.0, max_http_response_bytes=67108864, save_assets=True,
        error_behavior=dict(DEFAULT_ERROR_BEHAVIOR), input_settings=dict(DEFAULT_INPUT_SETTINGS),
        control_code={"enabled": "true", "position": "top-right", "size": "2", "padding": "1", "offsetX": "0",
                      "offsetY": "", "qrCodeColor": "#000000", "backgroundColor": "#ffffff"},
        palette={"name": "Mine", "colors": ["#000000", "#ffffff"], "colorNames": ["Black", "White"]},
        colors={"autoFit": "on"}, gpio_buttons=[{"pin": "5", "label": "A"}, {"pin": 0, "label": "none"}],
        event_map=[], device="waveshare.EPD_7in3e",
        device_config={"partial": True, "partialMaxAreaPercent": "40", "partialMaxRefreshesBeforeFull": 10,
                       "vcom": "-1.5", "cpuMode": "auto", "volume": 40, "muted": False},
    )


def test_a_full_row_is_a_push_the_frame_takes():
    settings, refused = link_settings(full_frame(), "2026.12.8")
    assert refused == []
    assert check_contract_settings(LINUX_PROFILE, settings) == ""
    assert settings["gpio_buttons"] == [{"pin": 5, "label": "A"}]
    assert settings["device_config"] == {
        "partial": True, "partialMaxAreaPercent": 40.0, "partialMaxRefreshesBeforeFull": 10}
    assert settings["timezone_updater"] == {"enabled": True, "hour": 3}


def test_every_linux_setting_has_a_reader():
    known = {key for key, spec in CLOUD_FRAMES_CONTRACT["settings"].items() if LINUX_PROFILE in spec["profiles"]}
    assert set(_row_settings(Frame(name="x"))) == known


def test_an_older_frame_is_sent_what_it_knows_and_a_bad_value_is_held_back():
    settings, _ = link_settings(full_frame(), "2026.8.30")
    assert "palette" not in settings and "volume" not in settings and settings["flip"] == "both"
    frame = full_frame()
    frame.flip = "sideways"
    settings, refused = link_settings(frame, "2026.12.8")
    assert refused == ["flip"] and "flip" not in settings
