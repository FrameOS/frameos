import json
import re
from pathlib import Path

import pytest
from unittest.mock import AsyncMock, patch

from app.models.frame import Frame
from app.tasks import embedded_firmware as embedded_firmware_module
from app.tasks.embedded_firmware import (
    EMBEDDED_BOARD_KEYS,
    FOS_PIXEL_1BPP,
    EMBEDDED_DEFAULT_FLASH_SIZE,
    EMBEDDED_DEFAULT_MAX_HTTP_RESPONSE_BYTES,
    EMBEDDED_RENDER_REMOTE,
    EMBEDDED_SUPPORTED_PANELS,
    FOS_PIXEL_2BPP_BWYR,
    FOS_PIXEL_2BPP_GRAY,
    FOS_PIXEL_4BPP_7COLOR,
    FOS_PIXEL_4BPP_GRAY,
    FOS_PIXEL_4BPP_SPECTRA6,
    FOS_PIXEL_DUAL_1BPP_RED,
    FOS_PIXEL_RGB565,
    embedded_buffer_size,
    check_embedded_panel_fits_memory,
    embedded_default_pins_for_frame,
    embedded_flash_size_for_frame,
    embedded_gpio_buttons_for_frame,
    embedded_hardware_preset_for_frame,
    embedded_hostname_for_frame,
    embedded_max_http_response_bytes_for_frame,
    embedded_firmware_layout_for_frame,
    embedded_module_psram_bytes,
    embedded_ota_supported_for_frame,
    embedded_panel_for_frame,
    embedded_pins_for_frame,
    embedded_release_firmware_for_frame,
    embedded_pixel_format_for_panel,
    embedded_provisioning_plan,
    embedded_release_asset_names,
    embedded_render_psram_bytes,
    embedded_render_canvas_bytes_per_pixel,
    embedded_render_mode_for_frame,
    embedded_sd_card_assets_for_frame,
    ensure_embedded_frame_defaults,
    embedded_platform_for_frame,
    normalize_embedded_flash_size,
    normalize_embedded_platform,
    request_embedded_firmware_update,
)


async def create_embedded_frame(async_client) -> dict:
    response = await async_client.post('/api/frames/new', json={
        'name': 'ESP32 Frame',
        'frame_host': '',
        'server_host': 'localhost',
        'mode': 'embedded',
        'platform': 'esp32-s3',
    })
    assert response.status_code == 200, response.text
    return response.json()['frame']


@pytest.mark.asyncio
async def test_new_embedded_frame(async_client):
    frame = await create_embedded_frame(async_client)
    assert frame['mode'] == 'embedded'
    assert frame['embedded']['platform'] == 'esp32-s3'
    assert frame['agent']['agentEnabled'] is False
    assert frame['https_proxy']['enable'] is True
    assert frame['https_proxy']['port'] == 8443
    assert 'BEGIN CERTIFICATE' in frame['https_proxy']['certs']['server']
    assert 'BEGIN EC PRIVATE KEY' in frame['https_proxy']['certs']['server_key']
    assert 'BEGIN CERTIFICATE' in frame['https_proxy']['certs']['client_ca']
    assert frame['max_http_response_bytes'] == EMBEDDED_DEFAULT_MAX_HTTP_RESPONSE_BYTES
    assert frame['device_config']['pins']['cs'] == 3
    assert frame['device_config']['pins']['cs2'] == -1
    assert frame['embedded']['flashSize'] == EMBEDDED_DEFAULT_FLASH_SIZE
    assert frame['frame_admin_auth']['enabled'] is True
    assert frame['frame_admin_auth']['user'] == 'admin'
    assert frame['frame_admin_auth']['pass']


@pytest.mark.asyncio
async def test_new_embedded_frame_rejects_unknown_platform(async_client):
    response = await async_client.post('/api/frames/new', json={
        'name': 'ESP32 Frame',
        'frame_host': '',
        'server_host': 'localhost',
        'mode': 'embedded',
        'platform': 'arduino-uno',
    })
    assert response.status_code == 400
    assert 'Unsupported embedded platform' in response.json()['detail']


@pytest.mark.asyncio
async def test_new_embedded_photopainter_frame_adds_gpio_buttons(async_client):
    response = await async_client.post('/api/frames/new', json={
        'name': 'PhotoPainter',
        'frame_host': '',
        'server_host': 'localhost',
        'mode': 'embedded',
        'platform': 'esp32-s3',
        'device_config': {'hardwarePreset': 'waveshare_esp32_s3_photopainter'},
    })

    assert response.status_code == 200, response.text
    frame = response.json()['frame']
    assert frame['device'] == 'waveshare.EPD_7in3e'
    # Each key with the role the board gives it (docs/buttons.md): KEY1 is
    # the Action key, BOOT the next one.
    assert frame['gpio_buttons'] == [
        {'pin': 0, 'label': 'BOOT', 'role': 'next'},
        {'pin': 4, 'label': 'KEY1', 'role': 'primary'},
    ]
    assert frame['event_map'] == embedded_firmware_module.EMBEDDED_HARDWARE_PRESETS[
        'waveshare_esp32_s3_photopainter'
    ]['eventMap']


@pytest.mark.asyncio
async def test_update_frame_to_embedded_applies_defaults(async_client, db):
    response = await async_client.post('/api/frames/new', json={
        'name': 'Pi Frame',
        'frame_host': 'pi.local',
        'server_host': 'localhost',
    })
    assert response.status_code == 200, response.text
    frame_id = response.json()['frame']['id']

    response = await async_client.post(f'/api/frames/{frame_id}', json={
        'mode': 'embedded',
        'network': {'wifiSSID': 'Test WiFi', 'wifiPassword': 'secret1234'},
    })
    assert response.status_code == 200, response.text

    db.expire_all()
    stored = db.get(Frame, frame_id)
    assert stored.mode == 'embedded'
    assert stored.embedded['platform'] == 'esp32-s3'
    assert stored.agent['agentEnabled'] is False
    assert stored.https_proxy['enable'] is True
    assert stored.https_proxy['port'] == 8443
    assert 'BEGIN CERTIFICATE' in stored.https_proxy['certs']['server']
    assert 'BEGIN EC PRIVATE KEY' in stored.https_proxy['certs']['server_key']
    assert stored.log_to_file is None
    assert stored.network['wifiSSID'] == 'Test WiFi'
    assert stored.network['wifiPassword'] == 'secret1234'
    assert stored.device.startswith('waveshare.')
    assert stored.max_http_response_bytes == EMBEDDED_DEFAULT_MAX_HTTP_RESPONSE_BYTES
    assert stored.device_config['pins']['rst'] == 5
    assert stored.embedded['flashSize'] == '8MB'


def test_embedded_flash_size_profiles():
    assert normalize_embedded_flash_size(None) == '8MB'
    assert normalize_embedded_flash_size('4mb') == '4MB'
    assert normalize_embedded_flash_size('32 MB') == '32MB'
    assert normalize_embedded_flash_size(16) == '16MB'
    assert normalize_embedded_flash_size('2MB') == '2MB'  # Pico W
    with pytest.raises(ValueError):
        normalize_embedded_flash_size('3MB')

    default_frame = Frame()
    assert embedded_flash_size_for_frame(default_frame) == '8MB'
    assert embedded_ota_supported_for_frame(default_frame) is True

    device_config_frame = Frame(device_config={'flashSize': '4MB'})
    ensure_embedded_frame_defaults(device_config_frame)
    assert device_config_frame.embedded['flashSize'] == '4MB'

    four_mb = Frame(embedded={'flashSize': '4MB'})
    assert embedded_flash_size_for_frame(four_mb) == '4MB'
    assert embedded_ota_supported_for_frame(four_mb) is False

    thirty_two_mb = Frame(embedded={'flashSize': '32MB'})
    assert embedded_flash_size_for_frame(thirty_two_mb) == '32MB'
    assert embedded_ota_supported_for_frame(thirty_two_mb) is True
    # Each layout names the release image built with exactly that partition
    # table -- what a board is flashed with, since nothing is built here.
    assert embedded_firmware_module.EMBEDDED_FLASH_PROFILES['32MB']['releaseAssets'] == {
        'esp32-s3': 'esp32-s3-32mb', 'esp32-c3': 'esp32-c3-32mb', 'esp32': 'esp32-32mb',
    }


def test_embedded_firmware_layout_tracks_flash_and_ram():
    frame = Frame(
        mode='embedded',
        device='waveshare.EPD_13in3e',
        embedded={'platform': 'esp32-s3', 'flashSize': '32MB'},
        device_config={'psramMB': 16},
    )

    layout = embedded_firmware_layout_for_frame(frame)

    assert layout['flash']['flashBytes'] == 32 * 1024 * 1024
    assert layout['flash']['partitionTable'] == 'partitions_ota_32mb.csv'
    ota_0 = next(partition for partition in layout['flash']['partitions'] if partition['name'] == 'ota_0')
    ota_1 = next(partition for partition in layout['flash']['partitions'] if partition['name'] == 'ota_1')
    state = next(partition for partition in layout['flash']['partitions'] if partition['name'] == 'state')
    assert ota_0['offset'] == 0x20000
    assert ota_0['size'] == 0x3F0000
    # The image is a release asset, not something this backend built: how many
    # bytes of a slot it fills is not knowable here.
    assert ota_0['usedBytes'] is None
    assert ota_1['offset'] == 0x410000
    assert ota_1['size'] == 0x3F0000
    assert ota_1['usedBytes'] is None
    assert state['offset'] == 0x800000
    assert state['size'] == 24 * 1024 * 1024
    assert state['end'] == 32 * 1024 * 1024
    assert layout['ram']['psramBytes'] == 16 * 1024 * 1024
    assert layout['ram']['width'] == 1200
    assert layout['ram']['height'] == 1600
    assert layout['ram']['pixelFormat'] == FOS_PIXEL_4BPP_SPECTRA6
    # 1200x1600 on a 16 MB module: a colour panel draws in 565 whatever the
    # PSRAM, so the canvas is 2 B/px; the old key name stays for the UI.
    assert layout['ram']['canvasBytesPerPixel'] == 2
    assert layout['ram']['canvasBufferBytes'] == 1200 * 1600 * 2
    assert layout['ram']['rgbaBufferBytes'] == layout['ram']['canvasBufferBytes']
    assert layout['ram']['packedBufferBytes'] == 960_000
    assert layout['ram']['renderWorkingBytes'] > layout['ram']['canvasBufferBytes']


def test_embedded_firmware_layout_keeps_large_16mb_state_partition():
    frame = Frame(
        mode='embedded',
        embedded={'platform': 'esp32-s3', 'flashSize': '16MB'},
    )

    layout = embedded_firmware_layout_for_frame(frame)

    assert layout['flash']['flashBytes'] == 16 * 1024 * 1024
    assert layout['flash']['partitionTable'] == 'partitions_ota_16mb.csv'
    ota_0 = next(partition for partition in layout['flash']['partitions'] if partition['name'] == 'ota_0')
    ota_1 = next(partition for partition in layout['flash']['partitions'] if partition['name'] == 'ota_1')
    state = next(partition for partition in layout['flash']['partitions'] if partition['name'] == 'state')
    assert ota_0['offset'] == 0x20000
    assert ota_0['size'] == 0x3F0000
    # The image is a release asset, not something this backend built: how many
    # bytes of a slot it fills is not knowable here.
    assert ota_0['usedBytes'] is None
    assert ota_1['offset'] == 0x410000
    assert ota_1['size'] == 0x3F0000
    assert ota_1['usedBytes'] is None
    assert state['offset'] == 0x800000
    assert state['size'] == 8 * 1024 * 1024
    assert state['end'] == 16 * 1024 * 1024


@pytest.mark.asyncio
async def test_frame_get_embedded_includes_the_flash_layout(async_client, db):
    """The deploy drawer draws the board's flash layout and memory plan. It is
    derived on every read from the frame's platform + flash size — the frame
    row carries no build state, and a stored `embedded.firmware` blob left
    over from the build era is never echoed back."""
    frame = await create_embedded_frame(async_client)

    stored = db.get(Frame, frame['id'])
    stored.embedded = {**(stored.embedded or {}), 'firmware': {'status': 'ready', 'path': '/tmp/old.bin'}}
    db.add(stored)
    db.commit()

    response = await async_client.get(f"/api/frames/{frame['id']}")

    assert response.status_code == 200
    embedded = response.json()['frame']['embedded']
    assert 'firmware' not in embedded
    layout = embedded['layout']
    assert layout['flash']['flashBytes'] == 8 * 1024 * 1024
    assert layout['flash']['partitionTable'] == 'partitions.csv'
    assert layout['flash']['otaSupported'] is True
    assert [partition['name'] for partition in layout['flash']['partitions']] == [
        'bootloader',
        'partition_table',
        'nvs',
        'otadata',
        'phy_init',
        'ota_0',
        'ota_1',
        'state',
    ]
    assert layout['ram']['panel'] == 'EPD_7in5_V2'
    assert layout['ram']['rgbaBufferBytes'] > 0
    assert layout['ram']['packedBufferBytes'] > 0
    assert layout['ram']['renderWorkingBytes'] > 0


@pytest.mark.asyncio
async def test_firmware_endpoints_reject_non_embedded_frames(async_client):
    """Only the OTA poke is left of the firmware routes; the build/download
    pair went with the per-frame builds."""
    response = await async_client.post('/api/frames/new', json={
        'name': 'Pi Frame',
        'frame_host': 'pi@localhost',
        'server_host': 'localhost',
    })
    assert response.status_code == 200
    frame_id = response.json()['frame']['id']

    response = await async_client.post(f'/api/frames/{frame_id}/embedded/firmware/ota')
    assert response.status_code == 400, response.text

    for method, url in [
        ('GET', f'/api/frames/{frame_id}/embedded/firmware'),
        ('POST', f'/api/frames/{frame_id}/embedded/firmware'),
        ('GET', f'/api/frames/{frame_id}/embedded/firmware/download'),
    ]:
        response = await async_client.request(method, url)
        assert response.status_code in (404, 405), (url, response.status_code)


def test_embedded_panel_matrix_includes_new_panels():
    # The backend panel set and ESP32 selected-panel generator must stay in sync.
    # This covers representative formats: 1bpp, dual-plane, 4-gray, 7-color,
    # and Spectra 6.
    for panel in ("EPD_7in5_V2", "EPD_7in5", "EPD_5in83", "EPD_4in2_V2",
                  "EPD_2in9_V2", "EPD_2in66", "EPD_2in13_V4", "EPD_1in54_V2",
                  "EPD_7in3e", "EPD_4in0e", "EPD_13in3e", "EPD_9in7e", "EPD_7in3f",
                  "EPD_5in65f", "EPD_7in3g", "EPD_10in2b"):
        assert panel in EMBEDDED_SUPPORTED_PANELS
        assert embedded_panel_for_frame(Frame(device=f"waveshare.{panel}")) == panel
    # The IT8951's 10.3" has a driver of its own (components/frameos_display/
    # it8951.c), sixteen greys.
    assert embedded_panel_for_frame(Frame(device="waveshare.EPD_10in3")) == "EPD_10in3"
    assert embedded_pixel_format_for_panel("EPD_10in3") == FOS_PIXEL_4BPP_GRAY
    # Unsupported non-generic buses fall back to headless rather than a bad build.
    assert embedded_panel_for_frame(Frame(device="waveshare.EPD_12in48")) == "none"


def test_embedded_panel_formats_and_buffer_sizes():
    assert embedded_pixel_format_for_panel("EPD_2in9_V2") == FOS_PIXEL_2BPP_GRAY
    assert embedded_pixel_format_for_panel("EPD_4in2_V2") == FOS_PIXEL_2BPP_GRAY
    assert embedded_pixel_format_for_panel("EPD_10in2b") == FOS_PIXEL_DUAL_1BPP_RED
    assert embedded_pixel_format_for_panel("EPD_7in3f") == FOS_PIXEL_4BPP_7COLOR
    assert embedded_pixel_format_for_panel("EPD_7in3e") == FOS_PIXEL_4BPP_SPECTRA6
    assert embedded_buffer_size(128, 296, FOS_PIXEL_2BPP_GRAY) == ((128 + 3) // 4) * 296
    assert embedded_buffer_size(1200, 1600, FOS_PIXEL_4BPP_SPECTRA6) == 600 * 1600


def test_embedded_render_canvas_bytes_per_pixel():
    mb = 1024 * 1024
    # A colour panel draws in 565 whatever the PSRAM (RGBX where two of it fit,
    # until 2026.11.13).
    assert embedded_render_canvas_bytes_per_pixel(800, 480, 8 * mb) == 2
    assert embedded_render_canvas_bytes_per_pixel(1200, 1600, 16 * mb) == 2
    assert embedded_render_canvas_bytes_per_pixel(1200, 1600, 8 * mb) == 2
    assert embedded_render_canvas_bytes_per_pixel(0, 0, 8 * mb) == 0
    # A grey or black-and-white panel draws in luma whatever fits: a quarter
    # of the bytes in every pass (and the reTerminal E1003 fits at all: 2.5 MB
    # where 565 was 5.0). A colour one is 565.
    assert embedded_render_canvas_bytes_per_pixel(1872, 1404, 8 * mb, FOS_PIXEL_4BPP_GRAY) == 0.5
    assert embedded_render_canvas_bytes_per_pixel(1872, 1404, 8 * mb, FOS_PIXEL_4BPP_SPECTRA6) == 2
    assert embedded_render_canvas_bytes_per_pixel(800, 480, 8 * mb, FOS_PIXEL_4BPP_GRAY) == 0.5
    assert embedded_render_canvas_bytes_per_pixel(800, 480, 8 * mb, FOS_PIXEL_1BPP) == 1
    assert embedded_render_canvas_bytes_per_pixel(800, 480, 8 * mb, FOS_PIXEL_2BPP_GRAY) == 1
    assert embedded_render_canvas_bytes_per_pixel(1200, 1600, 8 * mb, FOS_PIXEL_1BPP) == 1
    assert embedded_render_canvas_bytes_per_pixel(800, 480, 8 * mb, FOS_PIXEL_DUAL_1BPP_RED) == 2
    # An RGB565 LCD's canvas is its own frame buffer.
    assert embedded_render_canvas_bytes_per_pixel(480, 480, 8 * mb, FOS_PIXEL_RGB565) == 2


def test_embedded_render_psram_estimate():
    mb = 1024 * 1024
    # 800x480 black and white on 8 MB: a luma canvas (384 KB) + the packed 1bpp
    # buffer + the 1.5 MB reserve is ~2.0 MB.
    need = embedded_render_psram_bytes(800, 480)
    assert 1_950_000 < need < 2_050_000
    # The same size in colour on 8 MB: 565 (768 KB) + 192 KB packed + the reserve.
    need = embedded_render_psram_bytes(800, 480, FOS_PIXEL_4BPP_SPECTRA6, 8 * mb)
    assert need == 800 * 480 * 2 + 400 * 480 + 1536 * 1024
    # The SenseCAP Indicator's 480x480 LCD: a 565 canvas, the packed buffer and
    # the three frame buffers it scans, each 460.8 KB, plus the reserve.
    need = embedded_render_psram_bytes(480, 480, FOS_PIXEL_RGB565, 8 * mb)
    assert need == 5 * 480 * 480 * 2 + 1536 * 1024
    # 1200x1600 Spectra 6 on 8 MB: 3.84MB 565 canvas + 960KB packed + 1.5MB reserve, under 8MB.
    need = embedded_render_psram_bytes(1200, 1600, FOS_PIXEL_4BPP_SPECTRA6, 8 * mb)
    assert 6_300_000 < need < 6_400_000
    assert need < 8 * mb
    # The same panel on 16 MB draws in 565 as well: the same need.
    assert embedded_render_psram_bytes(1200, 1600, FOS_PIXEL_4BPP_SPECTRA6, 16 * mb) == need


def test_panel_fits_default_8mb_module():
    # Representative large 1bpp panel fits a stock 8MB S3 module.
    frame = Frame(device="waveshare.EPD_7in5_V2")
    assert embedded_module_psram_bytes(frame) == 8 * 1024 * 1024
    check_embedded_panel_fits_memory(frame)  # must not raise


def test_panel_too_large_for_small_psram_is_rejected():
    # 800x480 black and white draws in a luma canvas: 0.4 MB of
    # canvas, the packed buffer and the 1.5 MB reserve fit 2 MB, not 1.
    frame = Frame(device="waveshare.EPD_7in5_V2", device_config={"psramMB": 2})
    check_embedded_panel_fits_memory(frame)  # must not raise
    frame.device_config = {"psramMB": 1}
    assert embedded_module_psram_bytes(frame) == 1 * 1024 * 1024
    with pytest.raises(ValueError) as exc:
        check_embedded_panel_fits_memory(frame)
    assert "PSRAM" in str(exc.value)


def test_large_spectra_panel_renders_locally_on_8mb_module():
    # 1200x1600 used to need the 16MB module (7.3MB RGBA canvas); with the
    # 16-bit canvas it fits the stock 8MB one — the reTerminal E1004 case.
    frame = Frame(device="waveshare.EPD_13in3e")
    assert embedded_module_psram_bytes(frame) == 8 * 1024 * 1024
    check_embedded_panel_fits_memory(frame)  # must not raise

    frame.device_config = {"psramMB": 16, "pins": {"cs2": 8}}
    check_embedded_panel_fits_memory(frame)

    # A module that really is too small is still refused with a clear reason.
    frame.device_config = {"psramMB": 4}
    with pytest.raises(ValueError) as exc:
        check_embedded_panel_fits_memory(frame)
    assert "13in3e" in str(exc.value)
    assert "PSRAM" in str(exc.value)


def test_embedded_defaults_choose_response_limit_and_pin_layout():
    frame = Frame(
        id=7,
        device="waveshare.EPD_13in3e",
        max_http_response_bytes=64 * 1024 * 1024,
        device_config={"psramMB": 16},
    )
    ensure_embedded_frame_defaults(frame)
    assert frame.frame_port == 80
    assert frame.max_http_response_bytes == EMBEDDED_DEFAULT_MAX_HTTP_RESPONSE_BYTES
    assert frame.device_config["pins"]["cs2"] == 8
    assert embedded_default_pins_for_frame(frame)["cs2"] == 8
    assert frame.frame_admin_auth["enabled"] is True
    assert frame.frame_admin_auth["user"] == "admin"
    assert frame.frame_admin_auth["pass"]

    custom_port = Frame(device="waveshare.EPD_7in5_V2", frame_port=8081)
    ensure_embedded_frame_defaults(custom_port)
    assert custom_port.frame_port == 8081

    disabled_admin = Frame(
        device="waveshare.EPD_7in5_V2",
        frame_admin_auth={"enabled": False, "user": "", "pass": ""},
    )
    ensure_embedded_frame_defaults(disabled_admin)
    assert disabled_admin.frame_admin_auth == {"enabled": False, "user": "", "pass": ""}

    custom = Frame(
        device="waveshare.EPD_7in5_V2",
        max_http_response_bytes=3 * 1024 * 1024,
        device_config={"pins": {"rst": 12, "sclk": 11}},
    )
    assert embedded_max_http_response_bytes_for_frame(custom) == 3 * 1024 * 1024
    assert embedded_pins_for_frame(custom)["rst"] == 12
    assert embedded_pins_for_frame(custom)["sck"] == 11


def test_embedded_hardware_preset_for_waveshare_13in3e6():
    frame = Frame(
        id=7,
        device_config={"hardwarePreset": "waveshare_esp32_s3_epaper_13_3e6"},
    )

    ensure_embedded_frame_defaults(frame)

    assert embedded_hardware_preset_for_frame(frame) == "waveshare_esp32_s3_epaper_13_3e6"
    assert frame.device == "waveshare.EPD_13in3e"
    assert frame.embedded["flashSize"] == "32MB"
    assert embedded_flash_size_for_frame(frame) == "32MB"
    assert embedded_module_psram_bytes(frame) == 16 * 1024 * 1024
    assert frame.device_config["psramMB"] == 16
    assert embedded_pins_for_frame(frame) == {
        "rst": 2,
        "dc": 11,
        "cs": 10,
        "cs2": 3,
        "busy": 12,
        "sck": 9,
        "mosi": 46,
        "pwr": 1,
    }
    assert embedded_sd_card_assets_for_frame(frame) == {
        "enabled": True,
        "preset": "waveshare_esp32_s3_epaper_13_3e6",
        "mountPath": "/srv/assets",
        "pins": {"cs": 15, "sck": 6, "miso": 5, "mosi": 7, "pwr": -1, "det": -1},
        "maxFrequencyKHz": 20_000,
    }
    check_embedded_panel_fits_memory(frame)

    # The USB console provisions what a per-frame build used to bake in.
    settings = _provisioned(embedded_provisioning_plan(frame))
    assert settings["panel"] == "EPD_13in3e"
    assert settings["pins"] == "rst=2,dc=11,cs=10,cs2=3,busy=12,sck=9,mosi=46,pwr=1"
    assert settings["assets_sd_pins"] == "cs=15,sck=6,miso=5,mosi=7"
    assert settings["assets_sd"] == "1"
    # Battery: VBAT on ADC1_CH7 = GPIO8 through a 1/3 divider (vendor ADC
    # examples read CHANNEL_7 and multiply the calibrated voltage by 3).
    assert frame.device_config["batteryPin"] == 8
    assert frame.device_config["batteryDivider"] == 3.0
    assert settings["battery_pin"] == "8"
    assert settings["battery_divider"] == "3.0"
    # Scaling mode: unset falls back to the embedded default "cover"; a
    # configured value is provisioned, an unknown one is refused server-side.
    assert settings["scaling_mode"] == "cover"
    frame.scaling_mode = "contain"
    assert _provisioned(embedded_provisioning_plan(frame))["scaling_mode"] == "contain"
    frame.scaling_mode = "diagonal"
    assert _provisioned(embedded_provisioning_plan(frame))["scaling_mode"] == "cover"
    frame.scaling_mode = None
    # Render scale: automatic is the firmware's default and is not sent (an
    # image from before the key would refuse it); a chosen one is.
    assert "render_scale" not in settings
    frame.render_scale = 1.5
    assert _provisioned(embedded_provisioning_plan(frame))["render_scale"] == "1.5"
    frame.render_scale = 2
    assert _provisioned(embedded_provisioning_plan(frame))["render_scale"] == "2"
    frame.render_scale = None
    # The chip's clock: unset is the board's own rule and is not sent.
    assert "cpu_mode" not in settings
    frame.device_config = {**frame.device_config, "cpuMode": "performance"}
    assert _provisioned(embedded_provisioning_plan(frame))["cpu_mode"] == "performance"
    frame.device_config = {**frame.device_config, "cpuMode": "turbo"}
    assert "cpu_mode" not in _provisioned(embedded_provisioning_plan(frame))
    # The experimental e-paper waveform: unset is the panel's own, not sent.
    assert "epaper_waveform" not in settings
    frame.device_config = {**frame.device_config, "epaperWaveform": "fastwave"}
    assert _provisioned(embedded_provisioning_plan(frame))["epaper_waveform"] == "fastwave"
    frame.device_config = {**frame.device_config, "epaperWaveform": "turbo"}
    assert "epaper_waveform" not in _provisioned(embedded_provisioning_plan(frame))
    # Its options: the text as held, and only a text there is (the console
    # takes no empty value).
    assert "epaper_waveform_options" not in settings
    frame.device_config = {**frame.device_config, "epaperWaveformOptions": " stock_every=100 stock_quiet_ms=1000 "}
    assert (
        _provisioned(embedded_provisioning_plan(frame))["epaper_waveform_options"]
        == "stock_every=100 stock_quiet_ms=1000"
    )
    for none in ("", "  ", "x" * 129):
        frame.device_config = {**frame.device_config, "epaperWaveformOptions": none}
        assert "epaper_waveform_options" not in _provisioned(embedded_provisioning_plan(frame))


def test_embedded_hardware_preset_for_waveshare_photopainter():
    frame = Frame(
        id=8,
        embedded={"hardwarePreset": "waveshare_esp32_s3_photopainter"},
    )

    ensure_embedded_frame_defaults(frame)

    assert embedded_hardware_preset_for_frame(frame) == "waveshare_esp32_s3_photopainter"
    assert frame.device == "waveshare.EPD_7in3e"
    assert frame.embedded["flashSize"] == "16MB"
    assert embedded_flash_size_for_frame(frame) == "16MB"
    assert embedded_module_psram_bytes(frame) == 8 * 1024 * 1024
    assert frame.device_config["psramMB"] == 8
    assert embedded_pins_for_frame(frame) == {
        "rst": 12,
        "dc": 8,
        "cs": 9,
        "cs2": -1,
        "busy": 13,
        "sck": 10,
        "mosi": 11,
        "pwr": -1,
    }
    assert embedded_sd_card_assets_for_frame(frame) == {
        "enabled": True,
        "preset": "waveshare_esp32_s3_photopainter",
        "mountPath": "/srv/assets",
        "pins": {"cs": 38, "sck": 39, "miso": 40, "mosi": 41, "pwr": -1, "det": -1},
        "maxFrequencyKHz": 20_000,
    }
    assert frame.gpio_buttons == [
        {"pin": 0, "label": "BOOT", "role": "next"},
        {"pin": 4, "label": "KEY1", "role": "primary"},
    ]
    # The console's spec is pins and labels: the roles are the firmware's own
    # table (fos_board_keys_gen.h).
    assert embedded_gpio_buttons_for_frame(frame) == [(0, "BOOT"), (4, "KEY1")]
    check_embedded_panel_fits_memory(frame)

    settings = _provisioned(embedded_provisioning_plan(frame))
    assert settings["hardware"] == "waveshare_esp32_s3_photopainter"
    # The console takes the button spec comma-separated, not newline-separated.
    assert settings["gpio_buttons"] == "0:BOOT,4:KEY1"
    assert settings["panel"] == "EPD_7in3e"
    assert settings["pins"] == "rst=12,dc=8,cs=9,cs2=-1,busy=13,sck=10,mosi=11,pwr=-1"
    assert settings["assets_sd_pins"] == "cs=38,sck=39,miso=40,mosi=41"
    assert settings["assets_sd"] == "1"


def test_normalize_embedded_platform():
    assert normalize_embedded_platform(None) == "esp32-s3"
    assert normalize_embedded_platform("") == "esp32-s3"
    assert normalize_embedded_platform("esp32s3") == "esp32-s3"
    assert normalize_embedded_platform("esp32-s3-devkitc-1") == "esp32-s3"
    assert normalize_embedded_platform("esp32-c3") == "esp32-c3"
    assert normalize_embedded_platform("esp32c3") == "esp32-c3"
    assert normalize_embedded_platform("ESP32-C3") == "esp32-c3"
    with pytest.raises(ValueError):
        normalize_embedded_platform("esp32-p4")


def test_embedded_hardware_preset_for_trmnl_og():
    frame = Frame(id=9, embedded={"hardwarePreset": "trmnl_og"})

    ensure_embedded_frame_defaults(frame)

    assert frame.device == "waveshare.EPD_7in5_V2"
    assert frame.embedded["platform"] == "esp32-c3"
    assert embedded_platform_for_frame(frame) == "esp32-c3"
    assert embedded_flash_size_for_frame(frame) == "4MB"
    assert embedded_ota_supported_for_frame(frame) is False
    assert embedded_module_psram_bytes(frame) == 0
    # No PSRAM: local rendering is impossible, the platform forces thin-client.
    assert embedded_render_mode_for_frame(frame) == EMBEDDED_RENDER_REMOTE
    # Remote mode always passes the guardrail regardless of PSRAM.
    check_embedded_panel_fits_memory(frame)
    assert embedded_pins_for_frame(frame) == {
        "rst": 10, "dc": 5, "cs": 6, "cs2": -1,
        "busy": 4, "sck": 7, "mosi": 8, "pwr": -1,
    }
    assert frame.gpio_buttons == [{"pin": 2, "label": "BUTTON", "role": "primary"}]
    # Its one key is the Action key: held, the scene list (no microphone).
    assert frame.event_map == [
        {"event": "button", "match": {"label": "BUTTON", "action": "longPress"}, "emit": "sceneSwitcher", "as": {}},
    ]
    # VBAT through a 2:1 divider on GPIO3 (trmnl-firmware PIN_BATTERY 3, no
    # load switch) — the metrics battery gauge on a stock TRMNL.
    assert frame.device_config["batteryPin"] == 3
    assert frame.device_config["batteryDivider"] == 2.0
    assert "batteryEnablePin" not in frame.device_config
    assert embedded_sd_card_assets_for_frame(frame)["enabled"] is False
    assert embedded_flash_size_for_frame(frame) == "4MB"
    assert embedded_ota_supported_for_frame(frame) is False


def test_embedded_hardware_preset_for_esp32_c3_042_oled():
    frame = Frame(id=11, embedded={"hardwarePreset": "esp32_c3_042_oled"})
    ensure_embedded_frame_defaults(frame)
    assert frame.device == "oled.ssd1306_72x40"
    assert embedded_panel_for_frame(frame) == "OLED_SSD1306_72x40"
    assert embedded_platform_for_frame(frame) == "esp32-c3"
    assert embedded_render_mode_for_frame(frame) == EMBEDDED_RENDER_REMOTE
    assert embedded_pixel_format_for_panel(embedded_panel_for_frame(frame)) == FOS_PIXEL_1BPP
    assert embedded_buffer_size(72, 40, FOS_PIXEL_1BPP) == 360
    assert frame.device_config["pins"]["sck"] == 6
    assert frame.device_config["pins"]["mosi"] == 5
    assert "batteryPin" not in frame.device_config


def test_embedded_panel_for_oled_device_without_preset():
    frame = Frame(id=12, device="oled.ssd1306_72x40", embedded={"platform": "esp32-c3"})
    assert embedded_panel_for_frame(frame) == "OLED_SSD1306_72x40"


def test_embedded_hardware_preset_for_seeed_sensecap_indicator():
    frame = Frame(id=13, embedded={"hardwarePreset": "seeed_sensecap_indicator_d1"})
    ensure_embedded_frame_defaults(frame)
    # The 4" RGB LCD: 16-bit colour, rendered on-device on the 8 MB module.
    assert frame.device == "lcd.st7701s_480x480"
    assert embedded_panel_for_frame(frame) == "LCD_ST7701S_480x480"
    assert embedded_platform_for_frame(frame) == "esp32-s3"
    assert embedded_flash_size_for_frame(frame) == "8MB"
    assert embedded_module_psram_bytes(frame) == 8 * 1024 * 1024
    assert embedded_render_mode_for_frame(frame) != EMBEDDED_RENDER_REMOTE
    check_embedded_panel_fits_memory(frame)
    assert embedded_pixel_format_for_panel("LCD_ST7701S_480x480") == embedded_firmware_module.FOS_PIXEL_RGB565
    assert embedded_buffer_size(480, 480, embedded_firmware_module.FOS_PIXEL_RGB565) == 480 * 480 * 2
    # The LCD's wiring is the firmware's own board table: no EPD pins.
    assert all(pin == -1 for pin in embedded_pins_for_frame(frame).values())
    # The top button is the Screen key: pressed it switches the screen, held
    # it opens the scene list (no microphone to talk to); swiped in from the
    # left or the right edge, back or forward, up from the bottom the scene
    # list and down from the top the scene's settings.
    assert embedded_gpio_buttons_for_frame(frame) == [(38, "BUTTON")]
    assert frame.gpio_buttons == [{"pin": 38, "label": "BUTTON", "role": "screen"}]
    assert frame.event_map == [
        {"event": "button", "match": {"label": "BUTTON", "action": "press"}, "emit": "toggleScreen", "as": {}},
        {"event": "button", "match": {"label": "BUTTON", "action": "longPress"}, "emit": "sceneSwitcher", "as": {}},
        {"event": "edgeSwipe", "match": {"edge": "right"}, "emit": "forward", "as": {}},
        {"event": "edgeSwipe", "match": {"edge": "left"}, "emit": "back", "as": {}},
        {"event": "edgeSwipe", "match": {"edge": "bottom"}, "emit": "sceneSwitcher", "as": {}},
        {"event": "edgeSwipe", "match": {"edge": "top"}, "emit": "sceneSettings", "as": {"page": "frame"}},
    ]
    # No battery, no buzzer, no microphone, no TF socket the chip can reach
    # (the card slot is the RP2040's).
    assert "batteryPin" not in frame.device_config
    assert "buzzerPin" not in frame.device_config
    assert "micClkPin" not in frame.device_config
    assert "sdCardAssets" not in frame.device_config or not frame.device_config["sdCardAssets"].get("enabled")
    settings = _provisioned(embedded_provisioning_plan(frame))
    assert settings["panel"] == "LCD_ST7701S_480x480"
    assert settings["gpio_buttons"] == "38:BUTTON"
    # The FT6336U on the LCD's bus is the board's own (fos_board.c): a parity
    # key, nothing provisions it.
    preset = embedded_firmware_module.EMBEDDED_HARDWARE_PRESETS["seeed_sensecap_indicator_d1"]
    assert preset["touchPins"] == "sda=39,scl=40,int=-1,rst=-1,en=-1"
    assert "touch_pins" not in settings


def test_embedded_hardware_preset_for_sunton_esp32_8048s070():
    frame = Frame(id=15, embedded={"hardwarePreset": "sunton_esp32_8048s070"})
    ensure_embedded_frame_defaults(frame)
    # The 7" 800x480 RGB LCD: 16-bit colour, rendered on-device on the 8 MB
    # module (16 MB of flash).
    assert frame.device == "lcd.ek9716_800x480"
    assert embedded_panel_for_frame(frame) == "LCD_EK9716_800x480"
    assert embedded_platform_for_frame(frame) == "esp32-s3"
    assert embedded_flash_size_for_frame(frame) == "16MB"
    assert embedded_module_psram_bytes(frame) == 8 * 1024 * 1024
    assert embedded_render_mode_for_frame(frame) != EMBEDDED_RENDER_REMOTE
    check_embedded_panel_fits_memory(frame)
    assert embedded_pixel_format_for_panel("LCD_EK9716_800x480") == FOS_PIXEL_RGB565
    assert embedded_buffer_size(800, 480, FOS_PIXEL_RGB565) == 800 * 480 * 2
    # The LCD's wiring is the firmware's own board table: no EPD pins.
    assert all(pin == -1 for pin in embedded_pins_for_frame(frame).values())
    # The BOOT key is the Screen key: pressed it switches the screen, held it
    # opens the scene list; the LCD's edges swipe like the Indicator's.
    assert embedded_gpio_buttons_for_frame(frame) == [(0, "BOOT")]
    assert frame.gpio_buttons == [{"pin": 0, "label": "BOOT", "role": "screen"}]
    assert frame.event_map == [
        {"event": "button", "match": {"label": "BOOT", "action": "press"}, "emit": "toggleScreen", "as": {}},
        {"event": "button", "match": {"label": "BOOT", "action": "longPress"}, "emit": "sceneSwitcher", "as": {}},
        {"event": "edgeSwipe", "match": {"edge": "right"}, "emit": "forward", "as": {}},
        {"event": "edgeSwipe", "match": {"edge": "left"}, "emit": "back", "as": {}},
        {"event": "edgeSwipe", "match": {"edge": "bottom"}, "emit": "sceneSwitcher", "as": {}},
        {"event": "edgeSwipe", "match": {"edge": "top"}, "emit": "sceneSettings", "as": {"page": "frame"}},
    ]
    assert "batteryPin" not in frame.device_config
    assert "buzzerPin" not in frame.device_config
    assert "micClkPin" not in frame.device_config
    settings = _provisioned(embedded_provisioning_plan(frame))
    assert settings["panel"] == "LCD_EK9716_800x480"
    assert settings["gpio_buttons"] == "0:BOOT"
    # The GT911 on the chip's I2C pins is the board's own (fos_board.c).
    preset = embedded_firmware_module.EMBEDDED_HARDWARE_PRESETS["sunton_esp32_8048s070"]
    assert preset["touchPins"] == "sda=19,scl=20,int=-1,rst=38,en=-1"
    assert "touch_pins" not in settings


def test_embedded_hardware_preset_for_elecrow_crowpanel_advance_7():
    frame = Frame(id=21, embedded={"hardwarePreset": "elecrow_crowpanel_advance_7"})
    ensure_embedded_frame_defaults(frame)
    # The 7" 800x480 RGB LCD (SC7277): the Sunton's driver, its own board row.
    assert frame.device == "lcd.sc7277_800x480"
    assert embedded_panel_for_frame(frame) == "LCD_SC7277_800x480"
    assert embedded_platform_for_frame(frame) == "esp32-s3"
    assert embedded_flash_size_for_frame(frame) == "16MB"
    assert embedded_module_psram_bytes(frame) == 8 * 1024 * 1024
    assert embedded_render_mode_for_frame(frame) != EMBEDDED_RENDER_REMOTE
    check_embedded_panel_fits_memory(frame)
    assert embedded_pixel_format_for_panel("LCD_SC7277_800x480") == FOS_PIXEL_RGB565
    assert all(pin == -1 for pin in embedded_pins_for_frame(frame).values())
    assert embedded_gpio_buttons_for_frame(frame) == [(0, "BOOT")]
    assert frame.event_map[0] == {
        "event": "button", "match": {"label": "BOOT", "action": "press"}, "emit": "toggleScreen", "as": {},
    }
    assert any(rule["event"] == "edgeSwipe" for rule in frame.event_map)
    settings = _provisioned(embedded_provisioning_plan(frame))
    assert settings["panel"] == "LCD_SC7277_800x480"
    # The GT911, the clock and the coprocessor share SDA15/SCL16 (fos_board.c).
    preset = embedded_firmware_module.EMBEDDED_HARDWARE_PRESETS["elecrow_crowpanel_advance_7"]
    assert preset["touchPins"] == "sda=15,scl=16,int=-1,rst=-1,en=-1"
    assert preset["i2cBuses"] == "sda=15,scl=16"
    assert embedded_panel_for_frame(Frame(id=22, device="lcd.sc7277_800x480", embedded={"platform": "esp32-s3"})) == (
        "LCD_SC7277_800x480"
    )


def test_embedded_hardware_preset_for_elecrow_crowpanel_advance_2in8():
    frame = Frame(id=23, embedded={"hardwarePreset": "elecrow_crowpanel_advance_2in8"})
    ensure_embedded_frame_defaults(frame)
    # The 2.8" 320x240 ST7789 on one SPI lane: the watch's driver, its own board row.
    assert frame.device == "lcd.st7789_320x240"
    assert embedded_panel_for_frame(frame) == "LCD_ST7789_320x240"
    assert embedded_platform_for_frame(frame) == "esp32-s3"
    assert embedded_flash_size_for_frame(frame) == "16MB"
    assert embedded_module_psram_bytes(frame) == 8 * 1024 * 1024
    assert embedded_render_mode_for_frame(frame) != EMBEDDED_RENDER_REMOTE
    check_embedded_panel_fits_memory(frame)
    assert embedded_pixel_format_for_panel("LCD_ST7789_320x240") == FOS_PIXEL_RGB565
    assert all(pin == -1 for pin in embedded_pins_for_frame(frame).values())
    assert embedded_gpio_buttons_for_frame(frame) == [(0, "BOOT")]
    # BOOT like the 7.0"'s, and held it talks: the board has a microphone and
    # no Action key, so its Screen key is the voice key.
    assert frame.event_map[:2] == [
        {"event": "button", "match": {"label": "BOOT", "action": "press"}, "emit": "toggleScreen", "as": {}},
        {"event": "button", "match": {"label": "BOOT", "action": "longPress"}, "emit": "voiceChat", "as": {}},
    ]
    assert [rule["event"] for rule in frame.event_map[2:]] == ["edgeSwipe"] * 4
    settings = _provisioned(embedded_provisioning_plan(frame))
    assert settings["panel"] == "LCD_ST7789_320x240"
    assert settings["buzzer_pin"] == "8"
    assert frame.device_config["micClkPin"] == 9
    assert frame.device_config["micDataPin"] == 10
    assert frame.device_config["micPwrPin"] == 45
    # The FT6336U on SDA15/SCL16, no clock on the bus (fos_board.c).
    preset = embedded_firmware_module.EMBEDDED_HARDWARE_PRESETS["elecrow_crowpanel_advance_2in8"]
    assert preset["touchPins"] == "sda=15,scl=16,int=47,rst=48,en=-1"
    assert "i2cBuses" not in preset
    assert "elecrow_crowpanel_advance_2in8" in embedded_firmware_module.EMBEDDED_SOUND_PRESETS
    assert embedded_panel_for_frame(Frame(id=24, device="lcd.st7789_320x240", embedded={"platform": "esp32-s3"})) == (
        "LCD_ST7789_320x240"
    )


def test_embedded_hardware_preset_for_guition_esp32_4848s040():
    frame = Frame(id=16, embedded={"hardwarePreset": "guition_esp32_4848s040"})
    ensure_embedded_frame_defaults(frame)
    assert frame.device == "lcd.st7701s_480x480"
    assert embedded_panel_for_frame(frame) == "LCD_ST7701S_480x480"
    assert embedded_platform_for_frame(frame) == "esp32-s3"
    assert embedded_flash_size_for_frame(frame) == "16MB"
    assert embedded_module_psram_bytes(frame) == 8 * 1024 * 1024
    assert embedded_render_mode_for_frame(frame) != EMBEDDED_RENDER_REMOTE
    check_embedded_panel_fits_memory(frame)
    assert all(pin == -1 for pin in embedded_pins_for_frame(frame).values())
    assert embedded_gpio_buttons_for_frame(frame) == []
    assert frame.event_map == [
        {"event": "edgeSwipe", "match": {"edge": "right"}, "emit": "forward", "as": {}},
        {"event": "edgeSwipe", "match": {"edge": "left"}, "emit": "back", "as": {}},
        {"event": "edgeSwipe", "match": {"edge": "bottom"}, "emit": "sceneSwitcher", "as": {}},
        {"event": "edgeSwipe", "match": {"edge": "top"}, "emit": "sceneSettings", "as": {"page": "frame"}},
    ]
    settings = _provisioned(embedded_provisioning_plan(frame))
    # The hardware key picks this board's wiring over the Indicator's, which
    # has the same panel.
    assert settings["hardware"] == "guition_esp32_4848s040"
    assert settings["panel"] == "LCD_ST7701S_480x480"
    preset = embedded_firmware_module.EMBEDDED_HARDWARE_PRESETS["guition_esp32_4848s040"]
    assert preset["touchPins"] == "sda=19,scl=45,int=-1,rst=-1,en=-1"
    assert "touch_pins" not in settings


def test_embedded_hardware_preset_for_waveshare_esp32_s3_touch_amoled_1_75():
    frame = Frame(id=17, embedded={"hardwarePreset": "waveshare_esp32_s3_touch_amoled_1_75"})
    ensure_embedded_frame_defaults(frame)
    # The round 1.75" 466x466 AMOLED on QSPI: 16-bit colour, rendered
    # on-device on the S3R8's 8 MB (16 MB of flash).
    assert frame.device == "amoled.co5300_466x466"
    assert embedded_panel_for_frame(frame) == "AMOLED_CO5300_466x466"
    assert embedded_platform_for_frame(frame) == "esp32-s3"
    assert embedded_flash_size_for_frame(frame) == "16MB"
    assert embedded_module_psram_bytes(frame) == 8 * 1024 * 1024
    assert embedded_render_mode_for_frame(frame) != EMBEDDED_RENDER_REMOTE
    check_embedded_panel_fits_memory(frame)
    assert embedded_pixel_format_for_panel("AMOLED_CO5300_466x466") == FOS_PIXEL_RGB565
    # The glass's wiring is the QSPI driver's own board table: no EPD pins.
    assert all(pin == -1 for pin in embedded_pins_for_frame(frame).values())
    # BOOT is the one GPIO key; PWR sits on the IO expander and is the
    # firmware's own (fos_board_expander_keys), so only the map names it.
    assert embedded_gpio_buttons_for_frame(frame) == [(0, "BOOT")]
    assert frame.gpio_buttons == [{"pin": 0, "label": "BOOT", "role": "primary"}]
    # PWR is the Screen key (held, the scene list), BOOT the Action key and
    # so the voice key; with no Back key, the two held together are Back.
    assert frame.event_map[:5] == [
        {"event": "button", "match": {"label": "PWR", "action": "press"}, "emit": "toggleScreen", "as": {}},
        {"event": "button", "match": {"label": "PWR", "action": "longPress"}, "emit": "sceneSwitcher", "as": {}},
        {"event": "button", "match": {"label": "BOOT", "action": "longPress"}, "emit": "voiceChat", "as": {}},
        {"event": "button", "match": {"role": "back", "action": "press"}, "emit": "back", "as": {}},
        {"event": "button", "match": {"role": "back", "action": "longPress"}, "emit": "sceneSwitcher", "as": {}},
    ]
    assert [rule["event"] for rule in frame.event_map[5:]] == ["edgeSwipe"] * 4
    assert "batteryPin" not in frame.device_config
    settings = _provisioned(embedded_provisioning_plan(frame))
    assert settings["panel"] == "AMOLED_CO5300_466x466"
    assert settings["gpio_buttons"] == "0:BOOT"
    # The touch panel, the codec and the bus are the board's own (fos_board.c).
    preset = embedded_firmware_module.EMBEDDED_HARDWARE_PRESETS["waveshare_esp32_s3_touch_amoled_1_75"]
    assert preset["touchPins"] == "sda=15,scl=14,int=11,rst=40,en=-1"
    assert preset["codecPins"] == "mclk=42,bclk=9,ws=45,din=10,dout=8,pa=46"
    assert preset["i2cBuses"] == "sda=15,scl=14"
    assert "touch_pins" not in settings


def test_embedded_hardware_preset_for_waveshare_esp32_s3_touch_amoled_2_06():
    frame = Frame(id=19, embedded={"hardwarePreset": "waveshare_esp32_s3_touch_amoled_2_06"})
    ensure_embedded_frame_defaults(frame)
    # The 2.06" 410x502 AMOLED watch on QSPI, its corners cut round: 16-bit
    # color, rendered on-device on the S3R8's 8 MB (32 MB of flash).
    assert frame.device == "amoled.co5300_410x502"
    from app.drivers.devices import device_dimensions

    assert device_dimensions(frame.device) == (410, 502)
    assert embedded_panel_for_frame(frame) == "AMOLED_CO5300_410x502"
    assert embedded_platform_for_frame(frame) == "esp32-s3"
    assert embedded_flash_size_for_frame(frame) == "32MB"
    assert embedded_module_psram_bytes(frame) == 8 * 1024 * 1024
    assert embedded_render_mode_for_frame(frame) != EMBEDDED_RENDER_REMOTE
    check_embedded_panel_fits_memory(frame)
    assert embedded_pixel_format_for_panel("AMOLED_CO5300_410x502") == FOS_PIXEL_RGB565
    assert all(pin == -1 for pin in embedded_pins_for_frame(frame).values())
    # BOOT is the one key a setting names; PWR reads high on GPIO10 and is
    # the firmware's own (fos_board_extras), so only the map names it.
    assert embedded_gpio_buttons_for_frame(frame) == [(0, "BOOT")]
    assert frame.gpio_buttons == [{"pin": 0, "label": "BOOT", "role": "primary"}]
    assert frame.event_map[:5] == [
        {"event": "button", "match": {"label": "PWR", "action": "press"}, "emit": "toggleScreen", "as": {}},
        {"event": "button", "match": {"label": "PWR", "action": "longPress"}, "emit": "sceneSwitcher", "as": {}},
        {"event": "button", "match": {"label": "BOOT", "action": "longPress"}, "emit": "voiceChat", "as": {}},
        {"event": "button", "match": {"role": "back", "action": "press"}, "emit": "back", "as": {}},
        {"event": "button", "match": {"role": "back", "action": "longPress"}, "emit": "sceneSwitcher", "as": {}},
    ]
    assert [rule["event"] for rule in frame.event_map[5:]] == ["edgeSwipe"] * 4
    settings = _provisioned(embedded_provisioning_plan(frame))
    assert settings["panel"] == "AMOLED_CO5300_410x502"
    assert settings["gpio_buttons"] == "0:BOOT"
    preset = embedded_firmware_module.EMBEDDED_HARDWARE_PRESETS["waveshare_esp32_s3_touch_amoled_2_06"]
    assert preset["touchPins"] == "sda=15,scl=14,int=38,rst=9,en=-1"
    assert preset["codecPins"] == "mclk=16,bclk=41,ws=45,din=42,dout=40,pa=46"
    assert preset["i2cBuses"] == "sda=15,scl=14"
    assert "touch_pins" not in settings


def test_embedded_hardware_preset_for_waveshare_esp32_s3_rlcd_4_2():
    frame = Frame(id=18, embedded={"hardwarePreset": "waveshare_esp32_s3_rlcd_4_2"})
    ensure_embedded_frame_defaults(frame)
    # The 4.2" 400x300 reflective LCD in black and white, rendered on-device
    # on the N16R8's 8 MB.
    assert frame.device == "rlcd.st7305_400x300"
    from app.drivers.devices import device_dimensions

    assert device_dimensions(frame.device) == (400, 300)
    assert embedded_panel_for_frame(frame) == "RLCD_ST7305_400x300"
    assert embedded_pixel_format_for_panel("RLCD_ST7305_400x300") == FOS_PIXEL_1BPP
    assert embedded_platform_for_frame(frame) == "esp32-s3"
    assert embedded_flash_size_for_frame(frame) == "16MB"
    assert embedded_module_psram_bytes(frame) == 8 * 1024 * 1024
    assert embedded_render_mode_for_frame(frame) != EMBEDDED_RENDER_REMOTE
    check_embedded_panel_fits_memory(frame)
    assert embedded_gpio_buttons_for_frame(frame) == [(0, "BOOT"), (18, "KEY")]
    assert frame.gpio_buttons == [
        {"pin": 0, "label": "BOOT", "role": "primary"},
        {"pin": 18, "label": "KEY", "role": "next"},
    ]
    # BOOT held talks (the ES7210's microphones); the two keys together are
    # Back, held the scene list; no glass to swipe.
    assert {"event": "button", "match": {"label": "BOOT", "action": "longPress"}, "emit": "voiceChat", "as": {}} in (
        frame.event_map
    )
    assert {"event": "button", "match": {"role": "back", "action": "press"}, "emit": "back", "as": {}} in frame.event_map
    assert all(rule["event"] == "button" for rule in frame.event_map)
    assert frame.device_config["batteryPin"] == 4
    assert frame.device_config["batteryDivider"] == 3.0
    settings = _provisioned(embedded_provisioning_plan(frame))
    assert settings["panel"] == "RLCD_ST7305_400x300"
    assert settings["pins"] == "rst=41,dc=5,cs=40,cs2=-1,busy=6,sck=11,mosi=12,pwr=-1"
    assert settings["gpio_buttons"] == "0:BOOT,18:KEY"
    # The TF slot is a 1-bit SD bus (no chip select).
    assert settings["assets_sd_pins"] == "cs=-1,sck=38,miso=39,mosi=21"
    preset = embedded_firmware_module.EMBEDDED_HARDWARE_PRESETS["waveshare_esp32_s3_rlcd_4_2"]
    assert preset["codecPins"] == "mclk=16,bclk=9,ws=45,din=10,dout=8,pa=46"
    assert preset["i2cBuses"] == "sda=13,scl=14"
    assert "touchPins" not in preset


def test_embedded_hardware_preset_for_elecrow_crowpanel_watch_2in01():
    frame = Frame(id=19, embedded={"hardwarePreset": "elecrow_crowpanel_watch_2in01"})
    ensure_embedded_frame_defaults(frame)
    # The 2.01" 240x296 GC9309 IPS on one SPI lane: 16-bit colour, rendered
    # on-device on the S3R8's 8 MB (16 MB of flash).
    assert frame.device == "lcd.gc9309_240x296"
    assert embedded_panel_for_frame(frame) == "LCD_GC9309_240x296"
    assert embedded_platform_for_frame(frame) == "esp32-s3"
    assert embedded_flash_size_for_frame(frame) == "16MB"
    assert embedded_module_psram_bytes(frame) == 8 * 1024 * 1024
    assert embedded_render_mode_for_frame(frame) != EMBEDDED_RENDER_REMOTE
    check_embedded_panel_fits_memory(frame)
    assert embedded_pixel_format_for_panel("LCD_GC9309_240x296") == FOS_PIXEL_RGB565
    # The glass's wiring is the driver's own board table: no EPD pins.
    assert all(pin == -1 for pin in embedded_pins_for_frame(frame).values())
    # BOOT and the crown's press; its turns are the firmware's own presses.
    assert embedded_gpio_buttons_for_frame(frame) == [(0, "BOOT"), (18, "OK")]
    assert frame.gpio_buttons == [
        {"pin": 0, "label": "BOOT", "role": "screen"},
        {"pin": 18, "label": "OK", "role": "primary"},
    ]
    # The power key is HOME: the firmware's own presses (fos_board_toggle_key),
    # never held, and so are the crown's turns: they walk no scenes. The
    # crown's press is the Action key and talks; BOOT and it held together
    # are Back.
    assert frame.event_map[:6] == [
        {"event": "button", "match": {"label": "BOOT", "action": "press"}, "emit": "toggleScreen", "as": {}},
        {"event": "button", "match": {"label": "BOOT", "action": "longPress"}, "emit": "sceneSwitcher", "as": {}},
        {"event": "button", "match": {"label": "HOME", "action": "press"}, "emit": "sceneSwitcher", "as": {}},
        {"event": "button", "match": {"label": "OK", "action": "longPress"}, "emit": "voiceChat", "as": {}},
        {"event": "button", "match": {"role": "back", "action": "press"}, "emit": "back", "as": {}},
        {"event": "button", "match": {"role": "back", "action": "longPress"}, "emit": "sceneSwitcher", "as": {}},
    ]
    assert [rule["event"] for rule in frame.event_map[6:]] == ["edgeSwipe"] * 4
    settings = _provisioned(embedded_provisioning_plan(frame))
    assert settings["panel"] == "LCD_GC9309_240x296"
    assert settings["gpio_buttons"] == "0:BOOT,18:OK"
    # The PDM microphone, the vibration motor as the buzzer, the LED, the cell.
    assert settings["battery_pin"] == "1"
    assert float(settings["battery_divider"]) == pytest.approx(1.73)
    assert settings["buzzer_pin"] == "45"
    assert settings["led_pin"] == "16"
    assert settings["led_type"] == "gpio"
    assert frame.device_config["micClkPin"] == 12
    assert frame.device_config["micDataPin"] == 11
    # The touch panel and the bus are the board's own (fos_board.c).
    preset = embedded_firmware_module.EMBEDDED_HARDWARE_PRESETS["elecrow_crowpanel_watch_2in01"]
    assert preset["touchPins"] == "sda=4,scl=3,int=2,rst=5,en=-1"
    assert preset["i2cBuses"] == "sda=4,scl=3"
    assert "touch_pins" not in settings
    assert "elecrow_crowpanel_watch_2in01" in embedded_firmware_module.EMBEDDED_SOUND_PRESETS


def test_embedded_hardware_preset_for_elecrow_crowpanel_rotary_1in46():
    frame = Frame(id=21, embedded={"hardwarePreset": "elecrow_crowpanel_rotary_1in46"})
    ensure_embedded_frame_defaults(frame)
    # The round 360x360 ST77961 on one SPI lane: 16-bit colour, rendered
    # on-device on the S3R8's 8 MB (16 MB of flash).
    assert frame.device == "lcd.st77961_360x360"
    assert embedded_panel_for_frame(frame) == "LCD_ST77961_360x360"
    assert embedded_flash_size_for_frame(frame) == "16MB"
    assert embedded_module_psram_bytes(frame) == 8 * 1024 * 1024
    assert embedded_render_mode_for_frame(frame) != EMBEDDED_RENDER_REMOTE
    check_embedded_panel_fits_memory(frame)
    assert embedded_pixel_format_for_panel("LCD_ST77961_360x360") == FOS_PIXEL_RGB565
    assert all(pin == -1 for pin in embedded_pins_for_frame(frame).values())
    # BOOT and the knob's press; its turns are the firmware's own presses.
    assert embedded_gpio_buttons_for_frame(frame) == [(0, "BOOT"), (41, "OK")]
    # The watch's keys without HOME and without a voice key (no microphone):
    # the knob's press held is the scene list, the edges swipe.
    assert frame.event_map[:5] == [
        {"event": "button", "match": {"label": "BOOT", "action": "press"}, "emit": "toggleScreen", "as": {}},
        {"event": "button", "match": {"label": "BOOT", "action": "longPress"}, "emit": "sceneSwitcher", "as": {}},
        {"event": "button", "match": {"label": "OK", "action": "longPress"}, "emit": "sceneSwitcher", "as": {}},
        {"event": "button", "match": {"role": "back", "action": "press"}, "emit": "back", "as": {}},
        {"event": "button", "match": {"role": "back", "action": "longPress"}, "emit": "sceneSwitcher", "as": {}},
    ]
    assert not any(rule["emit"] == "voiceChat" for rule in frame.event_map)
    assert [rule["event"] for rule in frame.event_map[5:]] == ["edgeSwipe"] * 4
    settings = _provisioned(embedded_provisioning_plan(frame))
    assert settings["panel"] == "LCD_ST77961_360x360"
    assert settings["gpio_buttons"] == "0:BOOT,41:OK"
    assert settings["led_pin"] == "40"
    assert settings["led_type"] == "gpio_inverted"
    preset = embedded_firmware_module.EMBEDDED_HARDWARE_PRESETS["elecrow_crowpanel_rotary_1in46"]
    assert preset["touchPins"] == "sda=6,scl=7,int=5,rst=13,en=-1"


def test_embedded_panel_for_lcd_device_without_preset():
    frame = Frame(id=14, device="lcd.st7701s_480x480", embedded={"platform": "esp32-s3"})
    assert embedded_panel_for_frame(frame) == "LCD_ST7701S_480x480"
    frame = Frame(id=16, device="lcd.ek9716_800x480", embedded={"platform": "esp32-s3"})
    assert embedded_panel_for_frame(frame) == "LCD_EK9716_800x480"
    frame = Frame(id=18, device="amoled.co5300_466x466", embedded={"platform": "esp32-s3"})
    assert embedded_panel_for_frame(frame) == "AMOLED_CO5300_466x466"
    frame = Frame(id=20, device="lcd.gc9309_240x296", embedded={"platform": "esp32-s3"})
    assert embedded_panel_for_frame(frame) == "LCD_GC9309_240x296"
    frame = Frame(id=22, device="lcd.st77961_360x360", embedded={"platform": "esp32-s3"})
    assert embedded_panel_for_frame(frame) == "LCD_ST77961_360x360"


def test_embedded_hardware_preset_for_trmnl_bwry():
    frame = Frame(id=9, embedded={"hardwarePreset": "trmnl_bwry"})
    ensure_embedded_frame_defaults(frame)
    assert frame.device == "waveshare.EPD_7in5yr"
    assert embedded_panel_for_frame(frame) == "EPD_7in5yr"
    assert embedded_platform_for_frame(frame) == "esp32-c3"
    assert embedded_render_mode_for_frame(frame) == EMBEDDED_RENDER_REMOTE
    assert frame.device_config["batteryPin"] == 3
    assert frame.device_config["batteryDivider"] == 2.0


def test_embedded_hardware_preset_for_xteink_x4():
    frame = Frame(id=9, embedded={"hardwarePreset": "xteink_x4"})

    ensure_embedded_frame_defaults(frame)

    assert frame.device == "waveshare.EPD_4in26"
    assert embedded_platform_for_frame(frame) == "esp32-c3"
    assert embedded_flash_size_for_frame(frame) == "16MB"
    assert embedded_ota_supported_for_frame(frame) is True
    assert embedded_module_psram_bytes(frame) == 0
    assert embedded_render_mode_for_frame(frame) == EMBEDDED_RENDER_REMOTE
    check_embedded_panel_fits_memory(frame)
    pins = embedded_pins_for_frame(frame)
    assert pins == {
        "rst": 5, "dc": 4, "cs": 21, "cs2": -1,
        "busy": 6, "sck": 8, "mosi": 10, "pwr": -1,
    }
    # Every pin fits the C3's GPIO range (0-21).
    assert all(-1 <= pin <= 21 for pin in pins.values())
    assert frame.gpio_buttons == [{"pin": 3, "label": "POWER", "role": "primary"}]
    # 2:1 divider on GPIO0 = ADC1_CH0 (trmnl-firmware PIN_BATTERY 0).
    assert frame.device_config["batteryPin"] == 0
    assert frame.device_config["batteryDivider"] == 2.0
    assert "batteryEnablePin" not in frame.device_config


def test_embedded_hardware_preset_for_picpak():
    frame = Frame(id=9, embedded={"hardwarePreset": "picpak"})

    ensure_embedded_frame_defaults(frame)

    assert frame.device == "waveshare.EPD_4in2yr"
    assert embedded_panel_for_frame(frame) == "EPD_4in2yr"
    assert embedded_pixel_format_for_panel("EPD_4in2yr") == FOS_PIXEL_2BPP_BWYR
    assert embedded_buffer_size(400, 300, FOS_PIXEL_2BPP_BWYR) == 30000
    assert embedded_platform_for_frame(frame) == "esp32-c3"
    # 16 MB of its 32 MB: the layout every flasher gives a C3 with more
    # (layoutFlashSize in embeddedFlashImage.ts).
    assert embedded_flash_size_for_frame(frame) == "16MB"
    assert embedded_release_firmware_for_frame(frame, {"esp32-c3-16mb"})["asset"] == "esp32-c3-16mb"
    assert embedded_module_psram_bytes(frame) == 0
    assert embedded_render_mode_for_frame(frame) == EMBEDDED_RENDER_REMOTE
    check_embedded_panel_fits_memory(frame)
    pins = embedded_pins_for_frame(frame)
    assert pins == {
        "rst": 10, "dc": 8, "cs": 9, "cs2": -1,
        "busy": 20, "sck": 6, "mosi": 3, "pwr": -1,
    }
    assert all(-1 <= pin <= 21 for pin in pins.values())
    # Its one key and the battery's ADC1_CH2 are the same pin.
    assert frame.gpio_buttons == [{"pin": 2, "label": "BUTTON", "role": "primary"}]
    assert frame.device_config["batteryPin"] == 2
    assert frame.device_config["batteryDivider"] == 1.45
    settings = _provisioned(embedded_provisioning_plan(frame))
    assert settings["panel"] == "EPD_4in2yr"
    assert settings["gpio_buttons"] == "2:BUTTON"
    assert settings["battery_pin"] == "2"
    assert settings["led_pin"] == "21"
    assert settings["deep_sleep_on_battery"] == "1"
    assert settings["wake_check"] == "900"


def test_embedded_pins_clamp_uses_platform_gpio_range():
    frame = Frame(
        id=9,
        embedded={"hardwarePreset": "trmnl_og"},
        device_config={"hardwarePreset": "trmnl_og", "pins": {"rst": 38}},
    )
    # GPIO 38 does not exist on the C3; the override is ignored.
    assert embedded_pins_for_frame(frame)["rst"] == 10


def test_embedded_hardware_preset_for_seeed_reterminal_sticky():
    frame = Frame(id=9, embedded={"hardwarePreset": "seeed_reterminal_sticky"})

    ensure_embedded_frame_defaults(frame)

    assert frame.device == "waveshare.EPD_3in97"
    assert embedded_panel_for_frame(frame) == "EPD_3in97"
    assert embedded_platform_for_frame(frame) == "esp32-s3"
    assert embedded_flash_size_for_frame(frame) == "32MB"
    assert embedded_module_psram_bytes(frame) == 8 * 1024 * 1024
    # PSRAM on board: local rendering stays available (the Sticky is an
    # ESP32-S3R8, not a C3 thin client).
    assert embedded_render_mode_for_frame(frame) != EMBEDDED_RENDER_REMOTE
    check_embedded_panel_fits_memory(frame)
    # The panel behind EP_PWR_EN GPIO47.
    assert embedded_pins_for_frame(frame) == {
        "rst": 17, "dc": 16, "cs": 15, "cs2": -1,
        "busy": 18, "sck": 13, "mosi": 14, "pwr": 47,
    }
    # The AI/Power key (Action) and the two arrows. AI pressed is the
    # scene's, held it talks (docs/voice-chat.md); the arrows held walk the
    # scenes, by role so they turn with the frame; two keys held together
    # are Back (no Back key), and the glass swipes in from the edges.
    assert embedded_gpio_buttons_for_frame(frame) == [(4, "AI"), (5, "UP"), (6, "DOWN")]
    assert frame.gpio_buttons == [
        {"pin": 4, "label": "AI", "role": "primary"},
        {"pin": 5, "label": "UP", "role": "left"},
        {"pin": 6, "label": "DOWN", "role": "right"},
    ]
    assert [rule["emit"] for rule in frame.event_map] == [
        "voiceChat",
        "setCurrentScene",
        "setCurrentScene",
        "screenLock",
        "forward",
        "back",
        "sceneSwitcher",
        "sceneSettings",
    ]
    assert frame.event_map[0]["match"] == {"label": "AI", "action": "longPress"}
    assert frame.event_map[1]["match"] == {"role": "prev", "action": "longPress"}
    assert frame.event_map[2]["match"] == {"role": "next", "action": "longPress"}
    # UP and DOWN held together lock the screen, one-handed, and no pair is
    # Back or Home: the glass has the swipes (docs/buttons.md "The screen lock").
    assert frame.event_map[3]["match"] == {"label": "DOWN+UP", "action": "longPress"}
    assert frame.event_map[3]["as"] == {"keys": [[0.26, 0], [0.38, 0]]}
    assert not any(rule["match"].get("role") == "back" for rule in frame.event_map)
    assert not any(rule["match"] == {"label": "AI", "action": "press"} for rule in frame.event_map)
    assert not any(rule["match"].get("action") in ("doublePress", "triplePress") for rule in frame.event_map)
    # The 4 kHz electromagnetic buzzer on GPIO48, at its own pitch.
    assert frame.device_config["buzzerPin"] == 48
    assert frame.device_config["buzzerToneHz"] == 4000
    # The PDM microphone on the S3's USB pads, powered through GPIO38.
    assert (frame.device_config["micClkPin"], frame.device_config["micDataPin"], frame.device_config["micPwrPin"]) == (19, 20, 38)
    # No battery divider: the BQ27220 fuel gauge reads the cell. Deep sleep
    # on battery like the E1004.
    assert "batteryPin" not in frame.device_config
    assert frame.device_config["deepSleepOnBattery"] is True
    assert frame.device_config["wakeCheckSeconds"] == 900
    # The TF socket on the panel's bus, with its switch and detect contact.
    assert frame.device_config["sdCardAssets"]["pins"] == {"cs": 8, "sck": 13, "miso": 12, "mosi": 14, "pwr": 10, "det": 11}
    settings = _provisioned(embedded_provisioning_plan(frame))
    assert settings["buzzer_pin"] == "48"
    assert settings["buzzer_tone_hz"] == "4000"
    assert settings["mic_pins"] == "clk=19,data=20,pwr=38"
    assert settings["gpio_buttons"] == "4:AI,5:UP,6:DOWN"
    assert settings["assets_sd_pins"] == "cs=8,sck=13,miso=12,mosi=14,pwr=10,det=11"
    assert settings["deep_sleep_on_battery"] == "1"
    assert embedded_firmware_module.embedded_platform_spec_for_frame(frame)["idfTarget"] == "esp32s3"
    # The touch panel and the sensor bus are the board's own (fos_board.c):
    # parity keys, nothing provisions them.
    preset = embedded_firmware_module.EMBEDDED_HARDWARE_PRESETS["seeed_reterminal_sticky"]
    assert preset["touchPins"] == "sda=3,scl=2,int=21,rst=41,en=42"
    assert preset["i2cBuses"] == "sda=1,scl=0"
    assert "touch_pins" not in settings and "i2c_buses" not in settings


def test_waveshare_codec_boards_talk_through_their_codec():
    """The PhotoPainter and the 13.3E6 have no PDM microphone and no buzzer:
    their ES7210 is the microphone and their ES8311 the speaker (fos_codec.c),
    and the one user key each has, held, is the voice key."""
    for preset_key, label in (("waveshare_esp32_s3_photopainter", "KEY1"), ("waveshare_esp32_s3_epaper_13_3e6", "BOOT")):
        preset = embedded_firmware_module.EMBEDDED_HARDWARE_PRESETS[preset_key]
        assert preset["codecPins"].startswith("mclk=14,"), preset_key
        assert "micClkPin" not in preset and "buzzerPin" not in preset, preset_key
        # The codec counts as the board's microphone: its Action key held talks.
        assert embedded_firmware_module.embedded_preset_has_microphone(preset), preset_key
        assert [rule for rule in preset["eventMap"] if rule["emit"] == "voiceChat"] == [
            {"event": "button", "match": {"label": label, "action": "longPress"}, "emit": "voiceChat", "as": {}}
        ], preset_key
        frame = Frame(id=9, embedded={"hardwarePreset": preset_key})
        ensure_embedded_frame_defaults(frame)
        assert label in [button_label for _pin, button_label in embedded_gpio_buttons_for_frame(frame)], preset_key
        settings = _provisioned(embedded_provisioning_plan(frame))
        assert "codec_pins" not in settings and "mic_pins" not in settings, preset_key
    # The 13.3E6 has that one key and nothing else to map.
    assert embedded_firmware_module.EMBEDDED_HARDWARE_PRESETS["waveshare_esp32_s3_epaper_13_3e6"]["eventMap"] == [
        {"event": "button", "match": {"label": "BOOT", "action": "longPress"}, "emit": "voiceChat", "as": {}}
    ]


def test_embedded_hardware_preset_for_seeed_reterminal_e10xx():
    for preset, panel in (
        ("seeed_reterminal_e1001", "EPD_7in5_V2_gray"),
        ("seeed_reterminal_e1002", "EPD_7in3e"),
    ):
        frame = Frame(id=9, embedded={"hardwarePreset": preset})
        ensure_embedded_frame_defaults(frame)
        assert embedded_panel_for_frame(frame) == panel
        assert embedded_platform_for_frame(frame) == "esp32-s3"
        assert embedded_flash_size_for_frame(frame) == "32MB"
        assert embedded_module_psram_bytes(frame) == 8 * 1024 * 1024
        check_embedded_panel_fits_memory(frame)
        # Both boards share the same EPD wiring (Zephyr DTS + TRMNL firmware).
        assert embedded_pins_for_frame(frame) == {
            "rst": 12, "dc": 11, "cs": 10, "cs2": -1,
            "busy": 13, "sck": 7, "mosi": 9, "pwr": -1,
        }
        # The E-series TF socket hangs off the panel's bus (SCK7/MOSI9 are the
        # panel's): MISO8, CS14, card-detect 15, power switch 16, enabled by
        # the preset; the console spec names the two slot pins since they are
        # wired. The green LED on GPIO6, lit low.
        sd_card_assets = embedded_sd_card_assets_for_frame(frame)
        assert sd_card_assets["enabled"] is True
        assert sd_card_assets["preset"] == preset
        assert sd_card_assets["pins"] == {"cs": 14, "sck": 7, "miso": 8, "mosi": 9, "pwr": 16, "det": 15}
        assert frame.device_config["ledPin"] == 6
        assert frame.device_config["ledType"] == "gpio_inverted"
        settings = _provisioned(embedded_provisioning_plan(frame))
        assert settings["assets_sd_pins"] == "cs=14,sck=7,miso=8,mosi=9,pwr=16,det=15"
        assert settings["assets_sd"] == "1"
        assert settings["led_pin"] == "6"
        assert settings["led_type"] == "gpio_inverted"
        assert frame.gpio_buttons == [
            {"pin": 3, "label": "REFRESH", "role": "primary"},
            {"pin": 4, "label": "LEFT", "role": "right"},
            {"pin": 5, "label": "RIGHT", "role": "left"},
        ]
        # Same switched 2:1 divider as the E1004 per Seeed's schematic
        # (hardware-unverified on these two); no shipped power policy.
        assert frame.device_config["batteryPin"] == 1
        assert frame.device_config["batteryDivider"] == 2.0
        assert frame.device_config["batteryEnablePin"] == 21
        # The E-series buzzer the button press chirps.
        assert frame.device_config["buzzerPin"] == 45
        assert "deepSleepOnBattery" not in frame.device_config
        assert "wakeCheckSeconds" not in frame.device_config


def test_embedded_hardware_preset_for_seeed_reterminal_e1004():
    frame = Frame(id=9, embedded={"hardwarePreset": "seeed_reterminal_e1004"})

    ensure_embedded_frame_defaults(frame)

    assert embedded_panel_for_frame(frame) == "EPD_13in3e"
    assert embedded_platform_for_frame(frame) == "esp32-s3"
    assert embedded_flash_size_for_frame(frame) == "32MB"
    # 8MB PSRAM and a 1200x1600 panel: renders on-device thanks to the
    # 16-bit canvas; this is the whole reason that canvas exists.
    assert embedded_module_psram_bytes(frame) == 8 * 1024 * 1024
    assert embedded_render_mode_for_frame(frame) != EMBEDDED_RENDER_REMOTE
    check_embedded_panel_fits_memory(frame)
    assert embedded_pins_for_frame(frame) == {
        "rst": 38, "dc": 11, "cs": 10, "cs2": 2,
        "busy": 13, "sck": 7, "mosi": 9, "pwr": 12,
    }
    # GPIO3 and GPIO5 the other way round from the E1001/E1002: GPIO3 is the
    # right arrow, GPIO5 refresh (Seeed's Arduino cookbook, #527). The
    # 2026-10-12 revert to the E10XX order made an E1004's right-arrow press
    # log as `pin 3 / REFRESH`.
    assert frame.gpio_buttons == [
        {"pin": 3, "label": "RIGHT", "role": "right"},
        {"pin": 4, "label": "LEFT", "role": "left"},
        {"pin": 5, "label": "REFRESH", "role": "primary"},
    ]
    # Battery behind a switched 2:1 divider, and a battery power policy: the
    # board ships sleeping between renders on battery, checking in every 15 min.
    assert frame.device_config["batteryPin"] == 1
    assert frame.device_config["batteryDivider"] == 2.0
    assert frame.device_config["batteryEnablePin"] == 21
    assert frame.device_config["deepSleepOnBattery"] is True
    assert frame.device_config["wakeCheckSeconds"] == 900
    # A passive buzzer on GPIO45 chirps when a button press registers.
    assert frame.device_config["buzzerPin"] == 45
    # The E-series TF socket on the panel's bus, and the LED on GPIO48.
    assert embedded_sd_card_assets_for_frame(frame) == {
        "enabled": True,
        "preset": "seeed_reterminal_e1004",
        "mountPath": "/srv/assets",
        "pins": {"cs": 14, "sck": 7, "miso": 8, "mosi": 9, "pwr": 16, "det": 15},
        "maxFrequencyKHz": 20000,
    }
    assert frame.device_config["ledPin"] == 48
    assert frame.device_config["ledType"] == "gpio"
    # The arrows held walk the scene list (docs/events.md "Event map"), by
    # role — this board's pins are swapped and the frame may be turned, the
    # rules name neither. REFRESH (Action) held is the scene list: the E1004
    # has no microphone. No Back key: two keys held together are Back, and
    # held the scene list. Seeded once: a frame whose owner cleared the map
    # keeps it cleared.
    assert frame.event_map == [
        {"event": "button", "match": {"label": "REFRESH", "action": "longPress"}, "emit": "sceneSwitcher", "as": {}},
        {"event": "button", "match": {"role": "prev", "action": "longPress"}, "emit": "setCurrentScene", "as": {"direction": "prev"}},
        {"event": "button", "match": {"role": "next", "action": "longPress"}, "emit": "setCurrentScene", "as": {"direction": "next"}},
        {"event": "button", "match": {"role": "back", "action": "press"}, "emit": "back", "as": {}},
        {"event": "button", "match": {"role": "back", "action": "longPress"}, "emit": "sceneSwitcher", "as": {}},
    ]
    # The E1001/E1002 have a microphone: REFRESH held talks to the frame
    # (docs/voice-chat.md), the rest as above.
    talking = Frame(id=11, embedded={"hardwarePreset": "seeed_reterminal_e1002"})
    ensure_embedded_frame_defaults(talking)
    assert talking.event_map[1:] == frame.event_map[1:]
    assert talking.event_map[0] == {
        "event": "button", "match": {"label": "REFRESH", "action": "longPress"}, "emit": "voiceChat", "as": {},
    }
    cleared = Frame(id=10, embedded={"hardwarePreset": "seeed_reterminal_e1002"}, event_map=[])
    ensure_embedded_frame_defaults(cleared)
    assert cleared.event_map == []
    assert cleared.gpio_buttons == [
        {"pin": 3, "label": "REFRESH", "role": "primary"},
        {"pin": 4, "label": "LEFT", "role": "right"},
        {"pin": 5, "label": "RIGHT", "role": "left"},
    ]
    plan = embedded_provisioning_plan(frame)
    settings = _provisioned(plan)
    assert plan["settings"][0]["key"] == "hardware"
    assert settings["hardware"] == "seeed_reterminal_e1004"
    assert settings["panel"] == "EPD_13in3e"
    assert settings["pins"] == "rst=38,dc=11,cs=10,cs2=2,busy=13,sck=7,mosi=9,pwr=12"
    assert settings["render_mode"] == "local"
    # The same TF socket as the E1001/E1002, the LED on GPIO48 (lit high, not
    # low like the E1001/E1002's).
    assert settings["assets_sd_pins"] == "cs=14,sck=7,miso=8,mosi=9,pwr=16,det=15"
    assert settings["assets_sd"] == "1"
    assert settings["led_pin"] == "48"
    assert settings["led_type"] == "gpio"
    # The console has a `set` key for every battery/power value the image
    # would bake in, so the generic-image path provisions the same frame.
    assert settings["battery_pin"] == "1"
    assert settings["battery_divider"] == "2.0"
    assert settings["battery_enable_pin"] == "21"
    assert settings["deep_sleep_on_battery"] == "1"
    assert settings["wake_check"] == "900"
    assert settings["buzzer_pin"] == "45"
    assert settings["buzzer_tone_hz"] == "2000"
    # A pitch the user picked survives the preset (seed-only).
    frame.device_config = {**frame.device_config, "buzzerToneHz": 2700}
    ensure_embedded_frame_defaults(frame)
    assert _provisioned(embedded_provisioning_plan(frame))["buzzer_tone_hz"] == "2700"
    assert embedded_flash_size_for_frame(frame) == "32MB"


def test_embedded_hardware_preset_for_seeed_reterminal_e1003():
    frame = Frame(id=9, embedded={"hardwarePreset": "seeed_reterminal_e1003"})

    ensure_embedded_frame_defaults(frame)

    # The 10.3" sixteen-grey ED103TC2 behind an IT8951: the Waveshare HAT's
    # panel key, driven by components/frameos_display/it8951.c.
    assert frame.device == "waveshare.EPD_10in3"
    assert embedded_panel_for_frame(frame) == "EPD_10in3"
    assert embedded_pixel_format_for_panel("EPD_10in3") == FOS_PIXEL_4BPP_GRAY
    assert embedded_platform_for_frame(frame) == "esp32-s3"
    assert embedded_flash_size_for_frame(frame) == "32MB"
    # 8MB PSRAM: the 16-bit canvas and the packed buffer fit beside the
    # render reserve, so it renders on-device.
    assert embedded_module_psram_bytes(frame) == 8 * 1024 * 1024
    assert embedded_render_mode_for_frame(frame) != EMBEDDED_RENDER_REMOTE
    check_embedded_panel_fits_memory(frame)
    # The IT8951 has no D/C: `dc` carries its MISO (the TF socket's GPIO8),
    # `pwr` the panel's power switch and `cs2` the controller's.
    assert embedded_pins_for_frame(frame) == {
        "rst": 12, "dc": 8, "cs": 10, "cs2": 21,
        "busy": 13, "sck": 7, "mosi": 9, "pwr": 11,
    }
    # The E1001/E1002 key order (Zephyr's board file), and REFRESH held talks:
    # the E1003 has their microphone. Its glass swipes in from the edges as
    # the Indicator's does (docs/scene-switcher.md).
    assert frame.gpio_buttons == [
        {"pin": 3, "label": "REFRESH", "role": "primary"},
        {"pin": 4, "label": "LEFT", "role": "right"},
        {"pin": 5, "label": "RIGHT", "role": "left"},
    ]
    # The E1001's keys and rules, then the glass's four.
    assert frame.event_map[0] == {
        "event": "button", "match": {"label": "REFRESH", "action": "longPress"}, "emit": "voiceChat", "as": {},
    }
    assert frame.event_map[:5] == embedded_firmware_module.EMBEDDED_HARDWARE_PRESETS["seeed_reterminal_e1001"]["eventMap"]
    assert frame.event_map[5:] == [
        {"event": "edgeSwipe", "match": {"edge": "right"}, "emit": "forward", "as": {}},
        {"event": "edgeSwipe", "match": {"edge": "left"}, "emit": "back", "as": {}},
        {"event": "edgeSwipe", "match": {"edge": "bottom"}, "emit": "sceneSwitcher", "as": {}},
        {"event": "edgeSwipe", "match": {"edge": "top"}, "emit": "sceneSettings", "as": {"page": "frame"}},
    ]
    assert frame.device_config["micClkPin"] == 42
    # The 2:1 divider on GPIO1, switched by GPIO40 (GPIO21 is the IT8951's
    # power here), and the battery power policy of a 3000 mAh frame.
    assert frame.device_config["batteryPin"] == 1
    assert frame.device_config["batteryDivider"] == 2.0
    assert frame.device_config["batteryEnablePin"] == 40
    assert frame.device_config["deepSleepOnBattery"] is True
    assert frame.device_config["wakeCheckSeconds"] == 900
    assert frame.device_config["buzzerPin"] == 45
    # The TF socket on the panel bus with its switch on GPIO39, the LED on
    # GPIO16 lit low, the touch panel on the clock's bus.
    assert embedded_sd_card_assets_for_frame(frame) == {
        "enabled": True,
        "preset": "seeed_reterminal_e1003",
        "mountPath": "/srv/assets",
        "pins": {"cs": 14, "sck": 7, "miso": 8, "mosi": 9, "pwr": 39, "det": 15},
        "maxFrequencyKHz": 20000,
    }
    assert frame.device_config["ledPin"] == 16
    assert frame.device_config["ledType"] == "gpio_inverted"
    preset = embedded_firmware_module.EMBEDDED_HARDWARE_PRESETS["seeed_reterminal_e1003"]
    assert preset["touchPins"] == "sda=19,scl=20,int=2,rst=48"
    assert preset["i2cBuses"] == "sda=19,scl=20"
    settings = _provisioned(embedded_provisioning_plan(frame))
    assert settings["hardware"] == "seeed_reterminal_e1003"
    assert settings["panel"] == "EPD_10in3"
    assert settings["pins"] == "rst=12,dc=8,cs=10,cs2=21,busy=13,sck=7,mosi=9,pwr=11"
    assert settings["render_mode"] == "local"
    assert settings["assets_sd_pins"] == "cs=14,sck=7,miso=8,mosi=9,pwr=39,det=15"
    assert settings["battery_enable_pin"] == "40"
    assert settings["led_pin"] == "16"
    assert settings["led_type"] == "gpio_inverted"


def test_embedded_hardware_preset_only_seeds_user_editable_power_settings():
    """The preset runs again on every PATCH and before every build
    (ensure_embedded_frame_defaults), so the battery wiring and power policy
    it ships are seeds: a value the user set in the Power section survives."""
    frame = Frame(id=9, embedded={"hardwarePreset": "seeed_reterminal_e1004"})
    ensure_embedded_frame_defaults(frame)
    assert frame.device_config["deepSleepOnBattery"] is True
    assert frame.device_config["wakeCheckSeconds"] == 900

    # The user unchecks "Deep sleep on battery", shortens the wake check and
    # rewires the battery sense; the next save re-applies the preset.
    frame.device_config = {
        **frame.device_config,
        "deepSleepOnBattery": False,
        "wakeCheckSeconds": 300,
        "batteryPin": -1,
        "batteryDivider": 3.0,
        "batteryEnablePin": -1,
        "buzzerPin": -1,
    }
    ensure_embedded_frame_defaults(frame)

    assert frame.device_config["buzzerPin"] == -1
    assert frame.device_config["deepSleepOnBattery"] is False
    assert frame.device_config["wakeCheckSeconds"] == 300
    assert frame.device_config["batteryPin"] == -1
    assert frame.device_config["batteryDivider"] == 3.0
    assert frame.device_config["batteryEnablePin"] == -1
    # Board-fixed values still come from the preset.
    assert frame.device_config["pins"]["cs2"] == 2
    assert frame.device_config["psramMB"] == 8

    # Clearing a key hands it back to the preset on the next apply, while a
    # snake_case spelling of it (older SPA saves) still counts as set.
    frame.device_config = {
        **{
            key: value for key, value in frame.device_config.items()
            if key not in ("deepSleepOnBattery", "wakeCheckSeconds")
        },
        "wake_check_seconds": 120,
    }
    ensure_embedded_frame_defaults(frame)
    assert frame.device_config["deepSleepOnBattery"] is True
    assert "wakeCheckSeconds" not in frame.device_config
    assert frame.device_config["wake_check_seconds"] == 120
    assert frame.device_config["batteryPin"] == -1


def test_embedded_hardware_preset_for_elecrow_crowpanel_5in79():
    frame = Frame(id=9, embedded={"hardwarePreset": "elecrow_crowpanel_5in79"})

    ensure_embedded_frame_defaults(frame)

    assert embedded_panel_for_frame(frame) == "EPD_5in79_BW"
    assert embedded_platform_for_frame(frame) == "esp32-s3"
    assert embedded_flash_size_for_frame(frame) == "8MB"
    assert embedded_module_psram_bytes(frame) == 8 * 1024 * 1024
    check_embedded_panel_fits_memory(frame)
    # GPIO7 is the panel's supply: without it the panel never leaves BUSY.
    assert embedded_pins_for_frame(frame) == {
        "rst": 47, "dc": 46, "cs": 45, "cs2": -1,
        "busy": 48, "sck": 12, "mosi": 11, "pwr": 7,
    }
    assert {"pin": 2, "label": "HOME", "role": "menu"} in frame.gpio_buttons
    assert {"pin": 1, "label": "EXIT", "role": "back"} in frame.gpio_buttons
    assert {"pin": 5, "label": "OK", "role": "primary"} in frame.gpio_buttons
    # HOME (top) opens the switcher and held the settings, EXIT (bottom) is
    # back and held the switcher, OK held the scene's (a Home key is there),
    # the rocker held walks the scenes by role. A Back key of its own: no Back
    # made of two keys.
    assert frame.event_map == [
        {"event": "button", "match": {"label": "HOME", "action": "press"}, "emit": "sceneSwitcher", "as": {}},
        {"event": "button", "match": {"label": "HOME", "action": "longPress"}, "emit": "sceneSettings", "as": {}},
        {"event": "button", "match": {"label": "EXIT", "action": "press"}, "emit": "back", "as": {}},
        {"event": "button", "match": {"label": "EXIT", "action": "longPress"}, "emit": "sceneSwitcher", "as": {}},
        {
            "event": "button",
            "match": {"role": "prev", "action": "longPress"},
            "emit": "setCurrentScene",
            "as": {"direction": "prev"},
        },
        {
            "event": "button",
            "match": {"role": "next", "action": "longPress"},
            "emit": "setCurrentScene",
            "as": {"direction": "next"},
        },
    ]
    settings = _provisioned(embedded_provisioning_plan(frame))
    assert settings["pins"] == "rst=47,dc=46,cs=45,cs2=-1,busy=48,sck=12,mosi=11,pwr=7"
    # Its TF slot on a bus of its own, and the power LED lit high.
    assert settings["assets_sd_pins"] == "cs=10,sck=39,miso=13,mosi=40"
    assert settings["led_pin"] == "41"
    assert settings["led_type"] == "gpio"


def test_embedded_hardware_preset_for_elecrow_crowpanel_epd_4in2():
    frame = Frame(id=9, embedded={"hardwarePreset": "elecrow_crowpanel_epd_4in2"})
    crowpanel_5in79 = Frame(id=10, embedded={"hardwarePreset": "elecrow_crowpanel_5in79"})

    ensure_embedded_frame_defaults(frame)
    ensure_embedded_frame_defaults(crowpanel_5in79)

    # Its glass in black and white with partial updates, not the Waveshare
    # 4.2"'s four greys.
    assert embedded_panel_for_frame(frame) == "EPD_4in2_BW"
    assert embedded_pixel_format_for_panel("EPD_4in2_BW") == FOS_PIXEL_1BPP
    assert embedded_platform_for_frame(frame) == "esp32-s3"
    assert embedded_flash_size_for_frame(frame) == "8MB"
    assert embedded_module_psram_bytes(frame) == 8 * 1024 * 1024
    check_embedded_panel_fits_memory(frame)
    # Wired as the 5.79", with its keys and their map.
    assert embedded_pins_for_frame(frame) == embedded_pins_for_frame(crowpanel_5in79)
    assert frame.gpio_buttons == crowpanel_5in79.gpio_buttons
    assert frame.event_map == crowpanel_5in79.event_map
    settings = _provisioned(embedded_provisioning_plan(frame))
    assert settings["panel"] == "EPD_4in2_BW"
    assert settings["pins"] == "rst=47,dc=46,cs=45,cs2=-1,busy=48,sck=12,mosi=11,pwr=7"
    # The TF slot's supply is GPIO42.
    assert settings["assets_sd_pins"] == "cs=10,sck=39,miso=13,mosi=40,pwr=42"
    assert settings["led_pin"] == "41"


def test_embedded_hardware_preset_for_inky_frames():
    for preset, panel, platform, flash in (
        ("pimoroni_inky_frame_4", "EPD_4in01f", "pico-w", "2MB"),
        ("pimoroni_inky_frame_5_7", "EPD_5in65f", "pico-w", "2MB"),
        ("pimoroni_inky_frame_7_3", "EPD_7in3f", "pico-w", "2MB"),
        ("pimoroni_inky_frame_7_3_pico2", "EPD_7in3f", "pico-2w", "4MB"),
        ("pimoroni_inky_frame_7_3_spectra", "EPD_7in3e", "pico-2w", "4MB"),
    ):
        frame = Frame(id=9, embedded={"hardwarePreset": preset})
        ensure_embedded_frame_defaults(frame)
        assert embedded_panel_for_frame(frame) == panel
        assert embedded_platform_for_frame(frame) == platform
        assert embedded_flash_size_for_frame(frame) == flash
        assert embedded_ota_supported_for_frame(frame) is False
        assert embedded_module_psram_bytes(frame) == 0
        # Pico family: thin client always, no ESP-IDF build inputs.
        assert embedded_render_mode_for_frame(frame) == EMBEDDED_RENDER_REMOTE
        check_embedded_panel_fits_memory(frame)
        # The shift-register wiring rides along in device_config for the
        # pico firmware's provisioning flow.
        assert frame.device_config["pins"]["sr_clock"] == 8
        assert frame.device_config["pins"]["busy_bit"] == 7
        # Layout must not crash without a partition table.
        layout = embedded_firmware_layout_for_frame(frame)
        assert layout["flash"]["flashBytes"] == (2 if flash == "2MB" else 4) * 1024 * 1024


def test_embedded_hardware_preset_for_xteink_x4_pro():
    """The X4 Pro is an S3 with 8 MB of PSRAM: the X4's glass on other pins,
    rendered on the frame, not by a plane (FreeInk's bring-up notes), held
    portrait as the reTerminal Sticky is."""
    frame = Frame(id=9, embedded={"hardwarePreset": "xteink_x4_pro"})
    ensure_embedded_frame_defaults(frame)
    # The panel that asks the glass which controller its batch has.
    assert embedded_panel_for_frame(frame) == "EPD_4in26_X4PRO"
    assert embedded_platform_for_frame(frame) == "esp32-s3"
    assert embedded_flash_size_for_frame(frame) == "16MB"
    assert embedded_module_psram_bytes(frame) == 8 * 1024 * 1024
    assert embedded_render_mode_for_frame(frame) != EMBEDDED_RENDER_REMOTE
    check_embedded_panel_fits_memory(frame)
    assert embedded_pins_for_frame(frame) == {
        "rst": 14, "dc": 18, "cs": 13, "cs2": -1,
        "busy": 6, "sck": 12, "mosi": 11, "pwr": -1,
    }
    # The arrows by where they point on the panel, which the rotation turns
    # into Next and Prev; LEFT and RIGHT held together lock the screen.
    assert frame.gpio_buttons == [
        {"pin": 3, "label": "POWER", "role": "primary"},
        {"pin": 0, "label": "LEFT", "role": "down"},
        {"pin": 7, "label": "RIGHT", "role": "up"},
    ]
    preset = embedded_firmware_module.EMBEDDED_HARDWARE_PRESETS["xteink_x4_pro"]
    assert preset["rotate"] == 270
    assert preset["i2cBuses"] == "sda=39,scl=38"
    assert preset["touchPins"] == "sda=39,scl=38,int=10,rst=4,en=-1"
    rules = {
        (rule["match"].get("label"), rule["match"].get("action")): rule["emit"]
        for rule in preset["eventMap"]
        if rule["event"] == "button"
    }
    # Pressed together they are the light. Held alone they are the scene's,
    # and so is POWER: the board has a Home key.
    assert rules == {
        ("HOME", "press"): "sceneSwitcher",
        ("HOME", "longPress"): "sceneSettings",
        ("LEFT+RIGHT", "press"): "toggleLight",
        ("LEFT+RIGHT", "longPress"): "screenLock",
    }
    assert {rule["match"]["edge"] for rule in preset["eventMap"] if rule["event"] == "edgeSwipe"} == {
        "left", "right", "top", "bottom",
    }
    # The batches' panels are a frame's to name, and keep the preset.
    frame.device = "waveshare.EPD_4in26_UC8279"
    ensure_embedded_frame_defaults(frame)
    assert embedded_panel_for_frame(frame) == "EPD_4in26_UC8279"
    assert frame.embedded["hardwarePreset"] == "xteink_x4_pro"
    # The TF slot is a 1-bit SD bus: no chip select, and still enabled.
    sd = embedded_sd_card_assets_for_frame(frame)
    assert sd["enabled"] is True
    assert sd["pins"] == {"cs": -1, "sck": 41, "miso": 40, "mosi": 42, "pwr": 5, "det": -1}
    settings = _provisioned(embedded_provisioning_plan(frame))
    assert settings["assets_sd_pins"] == "cs=-1,sck=41,miso=40,mosi=42,pwr=5"
    assert settings["assets_sd"] == "1"
    # The CW2017 gauge is read off I2C: no divider pin.
    assert "batteryPin" not in frame.device_config


def test_sd_card_without_chip_select_needs_an_s3():
    """A socket with no chip select is read on an SDMMC host, which a C3 does
    not have: there it stays off."""
    frame = Frame(id=9, embedded={"platform": "esp32-c3"}, device_config={
        "sdCardAssets": {"enabled": True, "pins": {"cs": -1, "sck": 4, "miso": 5, "mosi": 6}},
    })
    assert embedded_sd_card_assets_for_frame(frame)["enabled"] is False
    frame = Frame(id=9, embedded={"platform": "esp32-s3"}, device_config={
        "sdCardAssets": {"enabled": True, "pins": {"cs": -1, "sck": 4, "miso": 5, "mosi": 6}},
    })
    assert embedded_sd_card_assets_for_frame(frame)["enabled"] is True


def test_embedded_hardware_preset_for_trmnl_diy_kits():
    for preset, panel, button in (
        ("trmnl_og_diy_kit", "EPD_7in5_V2_gray", {"pin": 5, "label": "KEY3", "role": "next"}),
        ("trmnl_4in26_diy_kit", "EPD_4in26", {"pin": 2, "label": "KEY1", "role": "next"}),
    ):
        frame = Frame(id=9, embedded={"hardwarePreset": preset})
        ensure_embedded_frame_defaults(frame)
        assert embedded_panel_for_frame(frame) == panel
        assert embedded_platform_for_frame(frame) == "esp32-s3"
        assert embedded_flash_size_for_frame(frame) == "8MB"
        assert embedded_pins_for_frame(frame) == {
            "rst": 38, "dc": 10, "cs": 44, "cs2": -1,
            "busy": 4, "sck": 7, "mosi": 9, "pwr": -1,
        }
        assert button in frame.gpio_buttons
        assert {"pin": 0, "label": "BOOT", "role": "primary"} in frame.gpio_buttons
        # The driver board's battery divider sits behind a load switch on
        # GPIO6 (trmnl-firmware PIN_BATTERY 1 / PIN_VBAT_SWITCH 6, active high).
        assert frame.device_config["batteryPin"] == 1
        assert frame.device_config["batteryDivider"] == 2.0
        assert frame.device_config["batteryEnablePin"] == 6


def test_embedded_hardware_presets_for_seeed_xiao_epaper_boards():
    base = {"rst": 38, "dc": 10, "cs": 44, "cs2": -1, "busy": 4, "sck": 7, "mosi": 9, "pwr": 43}
    for preset, panel, pins, key3, battery_enable in (
        ("seeed_xiao_ee02", "EPD_13in3e", {**base, "cs2": 41}, 5, 6),
        ("seeed_xiao_ee02_7in09", "EPD_13in3e", {**base, "cs2": 41}, 5, 6),
        ("seeed_xiao_ee03", "EPD_10in3", {**base, "dc": 8}, 5, 6),
        ("seeed_xiao_ee04", "EPD_7in5_V2", base, 5, 6),
        ("seeed_xiao_ee05", "EPD_7in5_V2", base, 8, 39),
    ):
        frame = Frame(id=9, embedded={"hardwarePreset": preset})
        ensure_embedded_frame_defaults(frame)
        assert embedded_panel_for_frame(frame) == panel
        assert embedded_platform_for_frame(frame) == "esp32-s3"
        assert embedded_flash_size_for_frame(frame) == "16MB"
        assert embedded_pins_for_frame(frame) == pins
        assert {"pin": key3, "label": "KEY3", "role": "next"} in frame.gpio_buttons
        assert {"pin": 2, "label": "KEY1", "role": "prev"} in frame.gpio_buttons
        assert {"pin": 3, "label": "KEY2", "role": "primary"} in frame.gpio_buttons
        assert frame.device_config["batteryPin"] == 1
        assert frame.device_config["batteryEnablePin"] == battery_enable
        check_embedded_panel_fits_memory(frame)


def test_embedded_hardware_preset_for_good_display_esp32_133c02():
    # Good Display's manual and ESP-IDF example (GitHub #1332).
    frame = Frame(id=9, embedded={"hardwarePreset": "gooddisplay_esp32_133c02"})
    ensure_embedded_frame_defaults(frame)
    assert embedded_panel_for_frame(frame) == "EPD_13in3e"
    assert embedded_platform_for_frame(frame) == "esp32-s3"
    assert embedded_flash_size_for_frame(frame) == "16MB"
    assert embedded_pins_for_frame(frame) == {
        "rst": 6, "dc": 2, "cs": 18, "cs2": 17,
        "busy": 7, "sck": 9, "mosi": 41, "pwr": 45,
    }
    assert frame.gpio_buttons == [
        {"pin": 12, "label": "SW2", "role": "prev"},
        {"pin": 13, "label": "SW3", "role": "primary"},
        {"pin": 14, "label": "SW4", "role": "next"},
    ]
    sd_card = embedded_sd_card_assets_for_frame(frame)
    assert sd_card["enabled"] is True
    assert sd_card["pins"] == {"cs": 15, "sck": 8, "miso": 5, "mosi": 3, "pwr": -1, "det": -1}
    check_embedded_panel_fits_memory(frame)


def test_carrier_board_preset_keeps_the_panel_the_frame_names():
    frame = Frame(id=9, device="waveshare.EPD_7in3e", embedded={"hardwarePreset": "seeed_xiao_ee04"})
    ensure_embedded_frame_defaults(frame)
    assert frame.device == "waveshare.EPD_7in3e"
    assert embedded_panel_for_frame(frame) == "EPD_7in3e"
    assert frame.device_config["pins"]["pwr"] == 43

    # Not a panel the firmware drives: the board's default.
    frame = Frame(id=9, device="web_only", embedded={"hardwarePreset": "seeed_xiao_ee05"})
    ensure_embedded_frame_defaults(frame)
    assert frame.device == "waveshare.EPD_7in5_V2"

    # A 7.5" V2 starts in four grays and keeps black and white; another panel is not its own.
    for preset in ("trmnl_og_diy_kit", "seeed_reterminal_e1001"):
        frame = Frame(id=9, device="waveshare.EPD_7in5_V2_gray", embedded={"hardwarePreset": preset})
        ensure_embedded_frame_defaults(frame)
        assert embedded_panel_for_frame(frame) == "EPD_7in5_V2_gray"
        assert frame.embedded["hardwarePreset"] == preset
        assert embedded_pixel_format_for_panel("EPD_7in5_V2_gray") == FOS_PIXEL_2BPP_GRAY
        assert _provisioned(embedded_provisioning_plan(frame))["panel"] == "EPD_7in5_V2_gray"
        frame = Frame(id=9, device="waveshare.EPD_7in5_V2", embedded={"hardwarePreset": preset})
        ensure_embedded_frame_defaults(frame)
        assert _provisioned(embedded_provisioning_plan(frame))["panel"] == "EPD_7in5_V2"
        frame = Frame(id=9, device="waveshare.EPD_7in3e", embedded={"hardwarePreset": preset})
        ensure_embedded_frame_defaults(frame)
        assert frame.device == "waveshare.EPD_7in5_V2_gray"

    # Every other board's preset still is the whole hardware.
    frame = Frame(id=9, device="waveshare.EPD_7in3e", embedded={"hardwarePreset": "seeed_reterminal_e1004"})
    ensure_embedded_frame_defaults(frame)
    assert frame.device == "waveshare.EPD_13in3e"


_FOS_CONSOLE_C = Path(__file__).resolve().parents[4] / "embedded" / "esp32" / "main" / "fos_console.c"
_FOS_BOARD_C = _FOS_CONSOLE_C.with_name("fos_board.c")
_FOS_BOARD_KEYS_GEN_H = _FOS_CONSOLE_C.with_name("fos_board_keys_gen.h")


def _board_buzzer_pins() -> dict[str, dict[str, str]]:
    """fos_board.c's k_buzzers table: `set hardware` takes a board's buzzer
    pin and pitch from it, and so does a frame whose NVS predates the keys."""
    source = _FOS_BOARD_C.read_text(encoding="utf-8")
    table = re.search(r"\} k_buzzers\[\] = \{(.*?)\n\};", source, re.DOTALL)
    assert table, "k_buzzers[] table not found in fos_board.c"
    return {
        preset: {"pin": pin, "tone_hz": tone_hz}
        for preset, pin, tone_hz in re.findall(
            r'\{"([a-z0-9_]+)",\s*(-?\d+),\s*(\d+),\s*(?:true|false)\}', table.group(1)
        )
    }


def _board_string_table(name: str) -> dict[str, str]:
    """A fos_board.c `{preset, "spec"}` table (k_sd_pins, k_i2c_buses): the
    console's `set hardware` and a board whose NVS predates the key both
    read it, so the backend's preset must say the same."""
    source = _FOS_BOARD_C.read_text(encoding="utf-8")
    table = re.search(r"\} " + re.escape(name) + r"\[\] = \{(.*?)\n\};", source, re.DOTALL)
    assert table, f"{name}[] table not found in fos_board.c"
    return dict(re.findall(r'\{"([a-z0-9_]+)",\s*"([^"]*)"\}', table.group(1)))


def _board_mics() -> dict[str, tuple[str, str, str]]:
    """fos_board.c's k_mics table: a board's PDM microphone pins."""
    source = _FOS_BOARD_C.read_text()
    table = re.search(r"\} k_mics\[\] = \{(.*?)\n\};", source, re.DOTALL)
    assert table, "k_mics[] table not found in fos_board.c"
    return {
        match.group(1): (match.group(2), match.group(3), match.group(4))
        for match in re.finditer(r'\{"([a-z0-9_]+)",\s*(-?\d+),\s*(-?\d+),\s*(-?\d+)\}', table.group(1))
    }


_C_STRING = r'"((?:[^"\\]|\\.)*)"'


def _c_unescape(literal: str) -> str:
    """The bytes of a C string literal's body: `\\"`, `\\\\` and `\\xNN`, all
    the generator writes."""
    return re.sub(
        r"\\(x[0-9a-fA-F]{2}|.)",
        lambda m: chr(int(m.group(1)[1:], 16)) if len(m.group(1)) == 3 else m.group(1),
        literal,
    )


def _board_keys_header() -> dict[str, tuple[str, str]]:
    """fos_board_keys_gen.h, parsed from source: each board's event map, as
    the firmware joins it from `k_board_rules` by the numbers in its row
    (fos_board_event_map), and its keys' roles (`LABEL=role ...`)."""
    source = _FOS_BOARD_KEYS_GEN_H.read_text(encoding="utf-8")
    words_table = re.search(r"k_rule_words\[\] = \{(.*?)\n\};", source, re.DOTALL)
    assert words_table, "k_rule_words[] not found in fos_board_keys_gen.h"
    words = [_c_unescape(literal) for literal in re.findall(_C_STRING, words_table.group(1))]
    rules_table = re.search(r"k_board_rules\[\] = \{(.*?)\n\};", source, re.DOTALL)
    assert rules_table, "k_board_rules[] not found in fos_board_keys_gen.h"
    # A rule a line, in adjacent literals; a byte below 0x10 in it is that
    # entry of k_rule_words, from 1 (fos_board.c put_rule).
    rules = []
    for line in rules_table.group(1).strip().splitlines():
        packed = "".join(_c_unescape(literal) for literal in re.findall(_C_STRING, line))
        rules.append("".join(words[ord(ch) - 1] if ord(ch) < 0x10 else ch for ch in packed))
    assert rules, "no rules parsed from fos_board_keys_gen.h"
    boards_table = re.search(r"k_board_keys\[\] = \{(.*?)\n\};", source, re.DOTALL)
    assert boards_table, "k_board_keys[] not found in fos_board_keys_gen.h"
    boards = {}
    for preset, numbers, roles in re.findall(
        # A row's last field, `was`, the hash of the map it came with before
        # the button standard (fos_board_event_map_is_default), is not read here.
        r'\{"([a-z0-9_]+)",\s*' + _C_STRING + r',\s*"([^"]*)",\s*0x[0-9a-f]+u\}', boards_table.group(1)
    ):
        picked = [rules[ord(number) - 1] for number in _c_unescape(numbers)]
        boards[preset] = ("[" + ",".join(picked) + "]", roles)
    return boards


def _board_leds() -> dict[str, dict[str, str]]:
    """fos_board.c's k_leds table: the status LED's pin and kind (0 gpio,
    1 gpio_inverted, 2 ws2812) per board."""
    source = _FOS_BOARD_C.read_text(encoding="utf-8")
    table = re.search(r"\} k_leds\[\] = \{(.*?)\n\};", source, re.DOTALL)
    assert table, "k_leds[] table not found in fos_board.c"
    kinds = {"0": "gpio", "1": "gpio_inverted", "2": "ws2812"}
    return {
        preset: {"pin": pin, "type": kinds[kind]}
        for preset, pin, kind in re.findall(r'\{"([a-z0-9_]+)",\s*(-?\d+),\s*(\d)\}', table.group(1))
    }


def _console_hardware_presets() -> dict[str, dict]:
    """The `set hardware` table in fos_console.c, parsed from source: the
    device applies it over USB when the cloud flasher provisions a board, so
    it is the copy that decides what a cloud-flashed frame actually runs."""
    source = _FOS_CONSOLE_C.read_text(encoding="utf-8")
    table = re.search(r"\} presets\[\] = \{(.*?)\n        \};", source, re.DOTALL)
    assert table, "presets[] table not found in fos_console.c"
    body = re.sub(r"/\*.*?\*/", "", table.group(1), flags=re.DOTALL)
    # The pins are a fos_pins_t in its fields' order, `PINS(12, 8, ...)` (their
    # text was 1 KB of the image), and the divider is in hundredths.
    order = re.search(r"#define PINS\(([a-z0-9, ]+)\) \{ \1 \}", source)
    assert order, "the presets' PINS() no longer lists fos_pins_t's fields in order"
    pin_names = order.group(1).split(", ")
    assert pin_names == ["rst", "dc", "cs", "cs2", "busy", "sck", "mosi", "pwr"]
    entry = re.compile(
        r'\{\s*"(?P<name>[a-z0-9_]+)",\s*"(?P<panel>[A-Za-z0-9_]+)",\s*PINS\((?P<pins>[-\d, ]*)\),'
        r'\s*"(?P<buttons>[^"]*)",'
        r"\s*(?P<battery_pin>-?\d+),\s*(?P<battery_divider>\d+),\s*(?P<battery_enable_pin>-?\d+),"
        r"\s*(?P<deep_sleep_on_battery>\d+),\s*(?P<wake_check>\d+)\s*\}"
    )
    presets = {}
    for match in entry.finditer(body):
        values = match.group("pins").split(", ")
        assert len(values) == len(pin_names), match.group("name")
        presets[match.group("name")] = {
            "panel": match.group("panel"),
            # What fos_config_format_pins prints, and a plane's `set pins` says.
            "pins": ",".join(f"{name}={value}" for name, value in zip(pin_names, values)),
            "gpio_buttons": match.group("buttons").replace("\\n", ","),
            "battery_pin": match.group("battery_pin"),
            "battery_divider": int(match.group("battery_divider")) / 100,
            "battery_enable_pin": match.group("battery_enable_pin"),
            "deep_sleep_on_battery": match.group("deep_sleep_on_battery") == "1",
            "wake_check": match.group("wake_check"),
        }
    assert presets, "no preset rows parsed from fos_console.c"
    return presets


@pytest.mark.skipif(not _FOS_CONSOLE_C.is_file(), reason="needs the embedded firmware sources")
def test_console_hardware_preset_table_matches_backend_presets():
    """EMBEDDED_HARDWARE_PRESETS and the `set hardware` table in
    fos_console.c are hand-mirrored copies. A row that drifts is a board the
    cloud flasher provisions differently from the backend — the E1001/E1002
    shipped for weeks with battery sensing in one table and not the other."""
    console = _console_hardware_presets()
    buzzers = _board_buzzer_pins()
    assert buzzers, "no buzzer rows parsed from fos_board.c"
    sd_pins = _board_string_table("k_sd_pins")
    assert sd_pins, "no TF socket rows parsed from fos_board.c"
    i2c_buses = _board_string_table("k_i2c_buses")
    assert i2c_buses, "no I2C bus rows parsed from fos_board.c"
    leds = _board_leds()
    assert leds, "no LED rows parsed from fos_board.c"
    mics = _board_mics()
    assert mics, "no microphone rows parsed from fos_board.c"
    board_keys = _board_keys_header()
    assert board_keys, "no board rows parsed from fos_board_keys_gen.h"
    touch_pins = _board_string_table("k_touch_pins")
    assert touch_pins, "no touch panel rows parsed from fos_board.c"
    codec_pins = _board_string_table("k_codec_pins")
    assert codec_pins, "no codec rows parsed from fos_board.c"
    esp32_presets = {
        preset_key
        for preset_key, preset in embedded_firmware_module.EMBEDDED_HARDWARE_PRESETS.items()
        if str(preset.get("platform", embedded_firmware_module.SUPPORTED_EMBEDDED_PLATFORM)).startswith("esp32")
    }
    # Every ESP32 board has a row in the header, and nothing else does.
    assert set(board_keys) == esp32_presets
    for preset_key, preset in embedded_firmware_module.EMBEDDED_HARDWARE_PRESETS.items():
        platform = preset.get("platform", embedded_firmware_module.SUPPORTED_EMBEDDED_PLATFORM)
        if not str(platform).startswith("esp32"):
            continue  # Pico boards never see the ESP32 console
        assert preset_key in console, f"{preset_key} is missing from the fos_console.c `set hardware` table"
        row = console[preset_key]
        frame = Frame(id=9, embedded={"hardwarePreset": preset_key})
        ensure_embedded_frame_defaults(frame)
        settings = _provisioned(embedded_provisioning_plan(frame))
        assert row["panel"] == settings["panel"], preset_key
        assert row["pins"] == settings["pins"], preset_key
        assert row["gpio_buttons"] == settings.get("gpio_buttons", ""), preset_key
        # The console's spec is pins and labels; a key's role is not in it.
        assert row["gpio_buttons"] == ",".join(
            f"{button['pin']}:{button['label']}" for button in preset.get("gpioButtons") or []
        ), preset_key
        # The TF socket, the LED and the I2C buses live in fos_board.c: one
        # table for `set hardware` and the stored-config default.
        assert sd_pins.get(preset_key, "") == settings.get("assets_sd_pins", ""), preset_key
        led = leds.get(preset_key)
        assert (led["pin"] if led else "-1") == settings.get("led_pin", "-1"), preset_key
        if led:
            assert led["type"] == settings.get("led_type"), preset_key
        preset_i2c = preset.get("i2cBuses", "")
        assert i2c_buses.get(preset_key, "") == preset_i2c, preset_key
        # The microphone, the touch panel and the codec: the same tables, one
        # per board.
        mic = mics.get(preset_key)
        assert (mic[0] if mic else "-1") == str(preset.get("micClkPin", -1)), preset_key
        if mic:
            assert mic == (str(preset["micClkPin"]), str(preset["micDataPin"]), str(preset["micPwrPin"])), preset_key
        assert touch_pins.get(preset_key, "") == preset.get("touchPins", ""), preset_key
        assert codec_pins.get(preset_key, "") == preset.get("codecPins", ""), preset_key
        # The frame event map and the keys' roles: the generated header
        # (frameos/tools/generate_board_keys.py) is the firmware's copy, the
        # map byte for byte as the backend's compact JSON.
        assert preset_key in board_keys, f"{preset_key} is missing from fos_board_keys_gen.h"
        header_map, header_roles = board_keys[preset_key]
        assert header_map == json.dumps(preset.get("eventMap", []), separators=(",", ":")), preset_key
        assert header_roles == " ".join(
            f"{key['label']}={key['role']}" for key in EMBEDDED_BOARD_KEYS[preset_key]
        ), preset_key
        assert row["battery_pin"] == settings.get("battery_pin", "-1"), preset_key
        assert row["battery_divider"] == float(settings.get("battery_divider", "2.0")), preset_key
        assert row["battery_enable_pin"] == settings.get("battery_enable_pin", "-1"), preset_key
        buzzer = buzzers.get(preset_key)
        assert (buzzer["pin"] if buzzer else "-1") == settings.get("buzzer_pin", "-1"), preset_key
        if buzzer:
            assert buzzer["tone_hz"] == settings.get("buzzer_tone_hz"), preset_key
        assert row["deep_sleep_on_battery"] == (settings.get("deep_sleep_on_battery") == "1"), preset_key
        if row["deep_sleep_on_battery"]:
            assert row["wake_check"] == settings["wake_check"], preset_key


def test_embedded_hardware_preset_keeps_explicit_gpio_buttons():
    frame = Frame(
        id=8,
        embedded={"hardwarePreset": "waveshare_esp32_s3_photopainter"},
        gpio_buttons=[{"pin": 14, "label": "Custom"}],
    )

    ensure_embedded_frame_defaults(frame)

    assert frame.gpio_buttons == [{"pin": 14, "label": "Custom"}]
    assert embedded_gpio_buttons_for_frame(frame) == [(14, "Custom")]

    no_buttons = Frame(
        id=9,
        embedded={"hardwarePreset": "waveshare_esp32_s3_photopainter"},
        gpio_buttons=[],
    )

    ensure_embedded_frame_defaults(no_buttons)

    assert no_buttons.gpio_buttons == []
    assert embedded_gpio_buttons_for_frame(no_buttons) == []


def test_large_spectra_panel_can_use_thin_client_on_8mb():
    frame = Frame(device="waveshare.EPD_13in3e", device_config={"renderMode": "remote"})
    assert embedded_render_mode_for_frame(frame) == EMBEDDED_RENDER_REMOTE
    check_embedded_panel_fits_memory(frame)


def test_headless_frame_skips_memory_check():
    check_embedded_panel_fits_memory(Frame(device="web_only"))  # must not raise


def test_sd_card_assets_require_all_custom_pins():
    frame = Frame(
        device="waveshare.EPD_7in5_V2",
        device_config={
            "sdCardAssets": {
                "enabled": True,
                "pins": {"cs": 10, "sck": 11, "miso": 12},
            },
        },
    )

    config = embedded_sd_card_assets_for_frame(frame)
    assert config["enabled"] is False
    assert config["pins"] == {"cs": 10, "sck": 11, "miso": 12, "mosi": -1, "pwr": -1, "det": -1}


def test_embedded_hostname_falls_back_for_ip_hosts():
    assert embedded_hostname_for_frame(Frame(id=12, frame_host="192.168.1.50")) == "frame12"


def _provisioned(plan) -> dict:
    """The plan's `set` commands as a key -> value dict, for assertions that do
    not care about ordering."""
    return {setting["key"]: setting["value"] for setting in plan["settings"]}


def _console_set_keys() -> set[str]:
    """Every key `usb_api set` accepts: the settings table's console names
    (embedded/esp32/settings-store.json, one generic branch of cmd_set) and
    the keys cmd_set in fos_console.c takes by hand. The provisioning plan
    speaks to that parser and nothing else: a key the console does not know
    is a line the board rejects."""
    store = json.loads((_FOS_CONSOLE_C.parents[1] / "settings-store.json").read_text(encoding="utf-8"))
    keys = {row["console"] for row in store["fields"] if row.get("console")}
    source = _FOS_CONSOLE_C.read_text(encoding="utf-8")
    cmd_set = source[source.index("static int cmd_set(") : source.index("static int cmd_wifi(")]
    keys |= set(re.findall(r'strcmp\(key, "([a-z_]+)"\) == 0', cmd_set))
    assert "panel" in keys and "api_key" in keys, keys
    return keys


@pytest.mark.skipif(not _FOS_CONSOLE_C.is_file(), reason="needs the embedded firmware sources")
def test_provisioning_plan_carries_every_setting_the_image_would_bake_in():
    """A stock release image plus these commands IS this frame — that
    equivalence is the whole reason the backend stopped building firmware.

    Order matters twice over: `hardware` applies a whole board bundle that the
    frame's own values must override afterwards, and the admin credentials
    must land before the switch that enables them (the console refuses
    `admin_auth 1` without both)."""
    frame = Frame(
        id=9,
        embedded={"hardwarePreset": "xteink_x4"},
        network={"wifiSSID": "Home WiFi", "wifiPassword": "hunter2"},
        server_host="10.0.0.5",
        server_port=8989,
        server_api_key="key-9",
        rotate=90,
        scaling_mode="contain",
    )
    ensure_embedded_frame_defaults(frame)

    plan = embedded_provisioning_plan(frame)

    assert plan["supported"] is True
    assert plan["blockers"] == []
    assert plan["platform"] == "esp32-c3"
    assert plan["releasePlatform"] == "esp32-c3-generic"

    assert [setting["key"] for setting in plan["settings"]] == [
        "hardware",          # the board bundle first; everything below overrides it
        "panel",
        "pins",
        "gpio_buttons",
        "backend",
        "api_key",
        "frame_id",
        "hostname",
        "render_mode",
        "rotate",
        "scaling_mode",
        "server_send_logs",
        # max_http_response_bytes only when it differs from the default
        "admin_user",
        "admin_pass",
        "admin_auth",        # after the credentials it switches on
        # assets_sd_pins / assets_sd_freq only for an enabled SD socket
        "assets_sd",
        "battery_pin",
        "battery_divider",
    ]

    settings = _provisioned(plan)
    assert settings["hardware"] == "xteink_x4"
    assert settings["panel"] == "EPD_4in26"
    assert settings["pins"] == "rst=5,dc=4,cs=21,cs2=-1,busy=6,sck=8,mosi=10,pwr=-1"
    assert settings["gpio_buttons"] == "3:POWER"
    assert settings["backend"] == "http://10.0.0.5:8989"
    assert settings["api_key"] == "key-9"
    assert settings["frame_id"] == "9"
    assert settings["hostname"] == "frame9"
    # No PSRAM on the C3, so it can only ever be a thin client.
    assert settings["render_mode"] == "remote"
    assert settings["rotate"] == "90"
    assert settings["scaling_mode"] == "contain"
    assert settings["server_send_logs"] == "1"
    assert settings["admin_user"] == frame.frame_admin_auth["user"]
    assert settings["admin_pass"] == frame.frame_admin_auth["pass"]
    assert settings["admin_auth"] == "1"
    assert settings["assets_sd"] == "0"
    assert plan["wifi"] == {"ssid": "Home WiFi", "password": "hunter2"}

    # Credentials must be flagged so the flasher's log redacts them.
    secrets = {setting["key"] for setting in plan["settings"] if setting["secret"]}
    assert secrets == {"api_key", "admin_pass"}

    # And every key has to be one the device's console actually accepts.
    accepted = _console_set_keys()
    assert set(settings) <= accepted, set(settings) - accepted


@pytest.mark.skipif(not _FOS_CONSOLE_C.is_file(), reason="needs the embedded firmware sources")
def test_provisioning_plan_carries_the_conditional_settings_too():
    """The slots the frame above leaves empty: a non-default HTTP response cap
    and an SD asset socket. Both are keys the console knows, and both land in
    their documented position in the command order."""
    frame = Frame(
        id=9,
        embedded={"hardwarePreset": "waveshare_esp32_s3_photopainter"},
        server_host="host",
        server_api_key="key",
        network={"wifiSSID": "net"},
        max_http_response_bytes=512 * 1024,
        device_config={
            "hardwarePreset": "waveshare_esp32_s3_photopainter",
            "deepSleep": True,
            "deepSleepOnBattery": True,
            "wakeSchedule": True,
            "wakeCheckSeconds": 900,
            "batteryPin": 1,
            "batteryDivider": 2.0,
            "batteryEnablePin": 21,
        },
    )
    ensure_embedded_frame_defaults(frame)

    plan = embedded_provisioning_plan(frame)
    keys = [setting["key"] for setting in plan["settings"]]
    settings = _provisioned(plan)

    assert settings["max_http_response_bytes"] == str(512 * 1024)
    assert keys.index("server_send_logs") < keys.index("max_http_response_bytes")
    assert keys.index("max_http_response_bytes") < keys.index("admin_user")
    assert settings["assets_sd_pins"] == "cs=38,sck=39,miso=40,mosi=41"
    assert settings["assets_sd_freq"] == "20000"
    assert settings["assets_sd"] == "1"
    assert keys.index("assets_sd_freq") < keys.index("assets_sd")
    # Every power key the image used to bake in has a console key too.
    assert settings["deep_sleep"] == "1"
    assert settings["deep_sleep_on_battery"] == "1"
    assert settings["wake_schedule"] == "1"
    assert settings["wake_check"] == "900"
    assert settings["battery_pin"] == "1"
    assert settings["battery_divider"] == "2.0"
    assert settings["battery_enable_pin"] == "21"

    accepted = _console_set_keys()
    assert set(settings) <= accepted, set(settings) - accepted

    # The default cap is never sent: a value the device already has is a
    # console line that can only go wrong.
    frame.max_http_response_bytes = EMBEDDED_DEFAULT_MAX_HTTP_RESPONSE_BYTES
    assert "max_http_response_bytes" not in _provisioned(embedded_provisioning_plan(frame))


@pytest.mark.skipif(not _FOS_CONSOLE_C.is_file(), reason="needs the embedded firmware sources")
def test_console_layout_choice_is_written_as_the_runtime_reads_it():
    """`set layout` (the browser flasher's layout for a standalone frame) writes
    the frame's own layout choice from C, where the Nim runtime reads it: the
    state of `frame-layout`, `{"active": ...}`, with the host's format marker,
    without which the runtime drops the file. The two sides share no header,
    so the names are pinned here."""
    runtime = _FOS_CONSOLE_C.parents[3] / "frameos" / "src"
    choice = (runtime / "frameos" / "layout_choice.nim").read_text(encoding="utf-8")
    host = (runtime / "embedded" / "embedded_runtime.nim").read_text(encoding="utf-8")
    console = _FOS_CONSOLE_C.read_text(encoding="utf-8")

    def nim_const(source: str, name: str) -> str:
        found = re.search(rf"^\s*{name}\*?\s*=\s*(\S+)", source, re.MULTILINE)
        assert found, f"{name} not found"
        return found.group(1).strip('"')

    def c_define(name: str) -> str:
        found = re.search(rf"^#define {name} (\S+)", console, re.MULTILINE)
        assert found, f"#define {name} not found in fos_console.c"
        return found.group(1).strip('"')

    assert c_define("LAYOUT_CHOICE_STATE_ID") == nim_const(choice, "ChoiceStateId")
    assert c_define("SCENE_STATE_FORMAT_KEY") == nim_const(host, "const SceneStateFormatKey")
    assert c_define("SCENE_STATE_FORMAT") == nim_const(host, "const SceneStateFormat")
    assert 'savedLayoutState(ChoiceStateId){"active"}' in choice
    assert 'cJSON_AddStringToObject(state, "active", value)' in console
    assert "layout" in _console_set_keys()


def test_embedded_backend_url_states_its_scheme() -> None:
    """The provisioning URL reads frame.server_scheme; it never guesses TLS
    from the port (an HTTPS backend on 8443 used to be provisioned as http://)."""
    from app.tasks.embedded_firmware import embedded_backend_url_for_frame

    frame = Frame(server_host="backend.example", server_port=8443, server_scheme="https")
    assert embedded_backend_url_for_frame(frame) == "https://backend.example:8443"
    frame = Frame(server_host="backend.example", server_port=443, server_scheme="https")
    assert embedded_backend_url_for_frame(frame) == "https://backend.example"
    frame = Frame(server_host="backend.example", server_port=443, server_scheme="http")
    assert embedded_backend_url_for_frame(frame) == "http://backend.example:443"
    frame = Frame(server_host="backend.example", server_port=80, server_scheme="http")
    assert embedded_backend_url_for_frame(frame) == "http://backend.example"
    # A row the migration has not seeded yet: the pre-scheme seed, once — the
    # frame's own rule (a port ending in 443), docs/server-address-fixtures.json.
    frame = Frame(server_host="backend.example", server_port=443, server_scheme=None)
    assert embedded_backend_url_for_frame(frame) == "https://backend.example"
    frame = Frame(server_host="backend.example", server_port=8443, server_scheme=None)
    assert embedded_backend_url_for_frame(frame) == "https://backend.example:8443"
    frame = Frame(server_host="backend.example", server_port=8989, server_scheme=None)
    assert embedded_backend_url_for_frame(frame) == "http://backend.example:8989"
    frame = Frame(server_host="fd00::10", server_port=8989, server_scheme="http")
    assert embedded_backend_url_for_frame(frame) == "http://[fd00::10]:8989"


def test_provisioning_plan_warns_about_the_published_images_flash_layout():
    """The XTEINK X4 has 16MB, but the published C3 asset is the 4MB no-OTA
    build — it works, it just leaves the rest of the chip and OTA on the table."""
    frame = Frame(id=9, embedded={"hardwarePreset": "xteink_x4"}, server_host="host",
                  server_api_key="key", network={"wifiSSID": "net"})
    ensure_embedded_frame_defaults(frame)

    plan = embedded_provisioning_plan(frame)

    assert plan["supported"] is True
    assert plan["releaseFlashSize"] == "4MB"
    assert any("4MB partition layout" in warning for warning in plan["warnings"])
    assert any("no OTA slot" in warning for warning in plan["warnings"])


def test_provisioning_plan_prefers_the_image_built_for_the_frames_flash_layout():
    """Once the release publishes per-layout images, a 16MB XTEINK X4 is
    flashed with the 16MB OTA layout — the whole chip, and OTA — not the
    generic 4MB image, and neither layout warning applies."""
    frame = Frame(id=9, embedded={"hardwarePreset": "xteink_x4"}, server_host="host",
                  server_api_key="key", network={"wifiSSID": "net"})
    ensure_embedded_frame_defaults(frame)

    plan = embedded_provisioning_plan(frame, published_assets={"esp32-c3-generic", "esp32-c3-16mb"})

    assert plan["releasePlatform"] == "esp32-c3-16mb"
    assert plan["releaseFlashSize"] == "16MB"
    assert not any("partition layout" in warning for warning in plan["warnings"])
    assert not any("no OTA slot" in warning for warning in plan["warnings"])


def test_provisioning_plan_falls_back_to_the_generic_image_without_a_layout_match():
    """An older release (no per-layout images), or no listing at all, keeps
    flashing the generic image with the same warnings as before."""
    frame = Frame(id=9, embedded={"hardwarePreset": "xteink_x4"}, server_host="host",
                  server_api_key="key", network={"wifiSSID": "net"})
    ensure_embedded_frame_defaults(frame)

    for published in ({"esp32-c3-generic", "esp32-s3-generic"}, None):
        plan = embedded_provisioning_plan(frame, published_assets=published)
        assert plan["releasePlatform"] == "esp32-c3-generic"
        assert plan["releaseFlashSize"] == "4MB"
        assert any("4MB partition layout" in warning for warning in plan["warnings"])


def test_provisioning_plan_never_needs_a_listing_for_the_generic_layouts():
    """The generic images ARE the 8MB S3 and 4MB C3 layouts, so a frame on one
    of those resolves to them whatever the release lists."""
    frame = Frame(id=9, device="waveshare.EPD_7in5_V2", server_host="host",
                  server_api_key="key", network={"wifiSSID": "net"})
    ensure_embedded_frame_defaults(frame)

    plan = embedded_provisioning_plan(frame, published_assets=set())

    assert plan["releasePlatform"] == "esp32-s3-generic"
    assert plan["releaseFlashSize"] == "8MB"


def test_provisioning_plan_for_a_pico_inky_frame_is_the_release_uf2():
    """The release publishes a generic UF2 per pico chip. A Pico 2 W's 4MB of
    flash must not read as the ESP32 4MB layout (a partition table, a no-OTA
    esp32 image), and a board that never has OTA is not warned about it."""
    frame = Frame(id=9, embedded={"hardwarePreset": "pimoroni_inky_frame_7_3_spectra"}, server_host="host",
                  server_api_key="key", network={"wifiSSID": "net"})
    ensure_embedded_frame_defaults(frame)

    for published in (None, set(), {"pico-2w", "esp32-s3-4mb", "esp32-c3-generic"}):
        plan = embedded_provisioning_plan(frame, published_assets=published)
        assert plan["supported"] is True
        assert plan["platform"] == "pico-2w"
        assert plan["releasePlatform"] == "pico-2w"
        assert plan["releaseFlashSize"] == "4MB"
        assert plan["releaseFormat"] == "uf2"
        assert plan["blockers"] == []
        assert plan["warnings"] == []
        # The preset first: the panel and wiring after it override its bundle.
        assert plan["settings"][0] == {"key": "hardware", "value": "pimoroni_inky_frame_7_3_spectra", "secret": False}
    settings = _provisioned(plan)
    assert settings["panel"] == "EPD_7in3e"
    assert settings["render_mode"] == "remote"
    # The pins line carries the Inky Frame's shift register and power latch
    # after the keys every board shares: `set pins` must not leave a board
    # that reads BUSY through the register waiting on a GPIO that is not there.
    assert settings["pins"] == (
        "rst=27,dc=28,cs=17,cs2=-1,busy=-1,sck=18,mosi=19,pwr=-1,"
        "sr_clock=8,sr_latch=9,sr_data=10,busy_bit=7,hold_vsys=2"
    )
    # An ESP32's pins line is unchanged: those keys are the Pico firmware's.
    s3 = Frame(id=9, device="waveshare.EPD_7in5_V2", server_host="host", server_api_key="key")
    ensure_embedded_frame_defaults(s3)
    assert "sr_clock" not in _provisioned(embedded_provisioning_plan(s3))["pins"]
    # A bare Pico wired straight to a panel has none of them to send, and a
    # custom board's own wiring is sent as the frame holds it.
    bare = Frame(id=9, embedded={"platform": "pico-2w"}, device="waveshare.EPD_7in3e", server_host="host",
                 server_api_key="key")
    ensure_embedded_frame_defaults(bare)
    assert "sr_clock" not in _provisioned(embedded_provisioning_plan(bare))["pins"]
    bare.device_config = {**(bare.device_config or {}), "pins": {
        **(bare.device_config or {}).get("pins", {}), "sr_clock": 12, "busy_bit": 9, "hold_vsys": 99}}
    custom_pins = _provisioned(embedded_provisioning_plan(bare))["pins"]
    assert "sr_clock=12" in custom_pins
    assert "busy_bit" not in custom_pins   # a shift register has bits 0-7
    assert "hold_vsys" not in custom_pins  # past the chip's last GPIO

    # Whatever the frame claims about its flash, there is one UF2 per chip and
    # no partition layout for it to mismatch.
    frame.embedded = {**frame.embedded, "flashSize": "16MB"}
    plan = embedded_provisioning_plan(frame, published_assets={"esp32-s3-16mb", "esp32-c3-16mb"})
    assert plan["releasePlatform"] == "pico-2w"
    assert plan["warnings"] == []
    assert embedded_ota_supported_for_frame(frame) is False

    original = Frame(id=9, embedded={"hardwarePreset": "pimoroni_inky_frame_4"}, server_host="host",
                     server_api_key="key", network={"wifiSSID": "net"})
    ensure_embedded_frame_defaults(original)
    plan = embedded_provisioning_plan(original)
    assert (plan["releasePlatform"], plan["releaseFlashSize"], plan["releaseFormat"]) == ("pico-w", "2MB", "uf2")
    # The ESP32 plans name their format too.
    esp32 = Frame(id=9, device="waveshare.EPD_7in5_V2", server_host="host", server_api_key="key")
    ensure_embedded_frame_defaults(esp32)
    assert embedded_provisioning_plan(esp32)["releaseFormat"] == "bin"


def test_firmware_layout_for_a_pico_frame_has_no_partition_rows():
    """EMBEDDED_FLASH_PROFILES["4MB"] is the ESP32 4MB layout; a Pico 2 W is
    4MB too, and used to come back with partitions_4mb.csv's rows."""
    frame = Frame(id=9, embedded={"hardwarePreset": "pimoroni_inky_frame_7_3_spectra"})
    ensure_embedded_frame_defaults(frame)

    layout = embedded_firmware_layout_for_frame(frame)

    assert layout["flash"]["flashSize"] == "4MB"
    assert layout["flash"]["flashBytes"] == 4 * 1024 * 1024
    assert layout["flash"]["partitionTable"] is None
    assert layout["flash"]["otaSupported"] is False
    assert layout["flash"]["partitions"] == []
    assert layout["ram"]["renderMode"] == "remote"
    assert (layout["ram"]["width"], layout["ram"]["height"]) == (800, 480)
    assert layout["ram"]["packedBufferBytes"] == 192_000
    assert embedded_firmware_module.embedded_flash_profile_for_frame(frame)["releaseAssets"] == {}

    # The same size on an ESP32 keeps its table.
    esp32 = Frame(mode="embedded", device="waveshare.EPD_7in5_V2", embedded={"platform": "esp32-c3", "flashSize": "4MB"})
    esp32_layout = embedded_firmware_layout_for_frame(esp32)
    assert esp32_layout["flash"]["partitionTable"] == "partitions_4mb.csv"
    assert any(partition["name"] == "factory" for partition in esp32_layout["flash"]["partitions"])


def test_a_classic_esp32_is_a_4mb_thin_client_on_its_own_pins_and_image():
    frame = Frame(id=31, embedded={"platform": "esp32"}, server_host="host", server_port=8989, server_api_key="key")
    assert embedded_platform_for_frame(frame) == "esp32"
    assert embedded_firmware_module.EMBEDDED_PLATFORMS["esp32"]["localRenderSupported"] is False
    assert embedded_flash_size_for_frame(frame) == "4MB"
    pins = embedded_pins_for_frame(frame)
    # Clear of GPIO6-11 (the module's flash) and GPIO1/3 (its console).
    assert not {pins[key] for key in ("rst", "dc", "cs", "busy", "sck", "mosi")} & {1, 3, 6, 7, 8, 9, 10, 11}
    assert pins == embedded_firmware_module.EMBEDDED_CLASSIC_ESP32_DEFAULT_PINS
    release = embedded_release_firmware_for_frame(frame)
    assert release is not None and release["asset"] == "esp32-generic" and release["otaSupported"] is False
    eight = Frame(id=32, embedded={"platform": "esp32", "flashSize": "8MB"}, server_host="host")
    assert embedded_release_firmware_for_frame(eight, published_assets={"esp32-8mb"})["asset"] == "esp32-8mb"
    # A release from before the classic images: the generic one is still what is asked for.
    assert embedded_release_firmware_for_frame(eight, published_assets=set())["asset"] == "esp32-generic"


def test_the_classic_esp32_default_pins_are_the_firmwares():
    # A board provisioned without pins runs fos_defaults.h's; the backend
    # sends its own, so the two must be the same numbers.
    defaults = (Path(__file__).resolve().parents[4] / "embedded/esp32/main/fos_defaults.h").read_text()
    classic = defaults[defaults.index("#if CONFIG_IDF_TARGET_ESP32\n") :]
    classic = classic[: classic.index("#else")]
    for key, define in (("rst", "RST"), ("dc", "DC"), ("cs", "CS"), ("busy", "BUSY"), ("sck", "SCK"), ("mosi", "MOSI")):
        pin = embedded_firmware_module.EMBEDDED_CLASSIC_ESP32_DEFAULT_PINS[key]
        assert f"#define FRAMEOS_DEFAULT_PIN_{define} {pin}\n" in classic, key


def test_a_classic_esp32_is_warned_off_a_panel_whose_picture_does_not_fit():
    def plan_for(device):
        frame = Frame(id=33, device=device, embedded={"platform": "esp32"}, server_host="host",
                      server_api_key="key", network={"wifiSSID": "net"})
        ensure_embedded_frame_defaults(frame)
        return embedded_provisioning_plan(frame)

    # The 7.5" B's two planes are 96,000 bytes, the most a classic ESP32 holds.
    assert not any("classic ESP32" in warning for warning in plan_for("waveshare.EPD_7in5b_V2")["warnings"])
    too_big = [warning for warning in plan_for("waveshare.EPD_7in3e")["warnings"] if "classic ESP32" in warning]
    assert len(too_big) == 1 and "192 KB picture" in too_big[0]


def test_the_cloud_flashers_panel_list_is_the_backends():
    # cloud-frontend's generated-devices.ts is written by list_devices.py; the
    # cloud flasher offers a classic ESP32 only the panels under the limit.
    from list_devices import esp32_panels_with_picture_bytes

    generated = (Path(__file__).resolve().parents[4] / "cloud-frontend/src/lib/generated-devices.ts").read_text()
    marker = "export const esp32Panels: { key: string; label: string; pictureBytes: number }[] = "
    listed = json.loads(generated[generated.index(marker) + len(marker) :].split("\n\n", 1)[0])
    assert listed == esp32_panels_with_picture_bytes(), "run: cd backend && python3 list_devices.py --cloud-ts ../cloud-frontend/src/lib/generated-devices.ts"
    limit = embedded_firmware_module.EMBEDDED_CLASSIC_ESP32_MAX_PICTURE_BYTES
    assert f"export const classicEsp32MaxPictureBytes = {limit}\n" in generated
    by_key = {panel["key"]: panel["pictureBytes"] for panel in listed}
    assert by_key["EPD_7in5b_V2"] == limit
    assert by_key["EPD_7in3e"] > limit


def test_release_asset_names_cover_every_flash_layout_once():
    # The pico UF2s are a separate set: no .bin, no OTA image beside them.
    assert embedded_release_asset_names("uf2") == ["pico-w", "pico-2w"]
    names = embedded_release_asset_names()
    # Generic first: they are the fallback and what the cloud flasher ships.
    assert names[:4] == ["esp32-s3-generic", "esp32-c3-generic", "esp32-generic", "esp32-s31-generic"]
    assert len(names) == len(set(names))
    assert set(names) == {
        "esp32-s3-generic",
        "esp32-c3-generic",
        "esp32-generic",
        # The S31's one image, its 16 MB layout (the ESP-Mosaico's).
        "esp32-s31-generic",
        "esp32-s3-4mb",
        "esp32-s3-16mb",
        "esp32-s3-32mb",
        "esp32-c3-8mb",
        "esp32-c3-16mb",
        "esp32-c3-32mb",
        "esp32-8mb",
        "esp32-16mb",
        "esp32-32mb",
    }


def test_provisioning_plan_sends_sd_card_pins_before_enabling_the_socket():
    frame = Frame(
        id=9,
        embedded={"hardwarePreset": "waveshare_esp32_s3_photopainter"},
        server_host="host",
        server_api_key="key",
        network={"wifiSSID": "net"},
        device_config={
            "hardwarePreset": "waveshare_esp32_s3_photopainter",
            "sdCardAssets": {"enabled": True, "pins": {"cs": 38, "sck": 39, "miso": 40, "mosi": 41}},
        },
    )
    ensure_embedded_frame_defaults(frame)

    plan = embedded_provisioning_plan(frame)
    keys = [setting["key"] for setting in plan["settings"]]
    settings = _provisioned(plan)

    assert settings["assets_sd_pins"] == "cs=38,sck=39,miso=40,mosi=41"
    assert settings["assets_sd"] == "1"
    # Enabling the socket before its pins are known would mount the wrong bus.
    assert keys.index("assets_sd_pins") < keys.index("assets_sd")


def test_provisioning_plan_warns_that_tls_arrives_on_the_first_settings_sync():
    """A PEM is kilobytes: it cannot ride a console line. It reaches the board
    through GET /embedded/settings instead, so a TLS frame is provisionable —
    it just answers over plain HTTP until that first poll lands."""
    frame = Frame(
        id=9,
        device="waveshare.EPD_7in5_V2",
        server_host="host",
        server_api_key="key",
        network={"wifiSSID": "net"},
        https_proxy={"enable": True, "certs": {"server": "cert", "server_key": "key"}},
    )
    ensure_embedded_frame_defaults(frame)

    plan = embedded_provisioning_plan(frame)

    assert plan["supported"] is True
    assert plan["blockers"] == []
    assert any("first settings sync" in warning for warning in plan["warnings"])
    # And no TLS console keys are attempted.
    assert "tls_enable" not in _provisioned(plan)


def test_provisioning_plan_provisions_the_device_admin_login():
    """Every embedded frame gets a generated device login. The credentials go
    over the console; the enable switch follows them, because the device
    refuses to turn admin auth on without both."""
    frame = Frame(id=9, device="waveshare.EPD_7in5_V2", server_host="host",
                  server_api_key="key", network={"wifiSSID": "net"})
    ensure_embedded_frame_defaults(frame)

    plan = embedded_provisioning_plan(frame)
    keys = [setting["key"] for setting in plan["settings"]]
    settings = _provisioned(plan)

    assert plan["supported"] is True
    assert settings["admin_user"] == frame.frame_admin_auth["user"]
    assert settings["admin_pass"] == frame.frame_admin_auth["pass"]
    assert settings["admin_auth"] == "1"
    assert keys.index("admin_pass") < keys.index("admin_auth")
    # The password is a credential: the flasher log has to redact it.
    assert next(s for s in plan["settings"] if s["key"] == "admin_pass")["secret"] is True
    assert next(s for s in plan["settings"] if s["key"] == "admin_user")["secret"] is False
    assert not any("admin login" in warning for warning in plan["warnings"])

    # Half a login is no login: the switch goes off and neither half is sent.
    frame.frame_admin_auth = {"enabled": True, "user": "admin", "pass": ""}
    settings = _provisioned(embedded_provisioning_plan(frame))
    assert "admin_user" not in settings
    assert "admin_pass" not in settings
    assert settings["admin_auth"] == "0"


def test_provisioning_plan_blocks_a_frame_with_nowhere_to_call_home():
    """No defaults applied here on purpose: a saved frame always has a server
    API key, but the plan must not hand the device a half-built identity if
    one of these is ever missing."""
    frame = Frame(id=9, device="waveshare.EPD_7in5_V2", server_host="", server_api_key="")

    plan = embedded_provisioning_plan(frame)

    assert plan["supported"] is False
    assert any("no server host" in blocker for blocker in plan["blockers"])
    assert any("no API key" in blocker for blocker in plan["blockers"])
    assert plan["wifi"] is None


def test_provisioning_plan_sets_the_hostname():
    """mDNS name and the device's own web UI host: `set hostname` carries it,
    normalized the same way a per-frame build used to bake it in."""
    frame = Frame(id=9, frame_host="Kitchen Frame.local", device="waveshare.EPD_7in5_V2",
                  server_host="host", server_api_key="key", network={"wifiSSID": "net"})
    ensure_embedded_frame_defaults(frame)

    plan = embedded_provisioning_plan(frame)

    assert plan["supported"] is True
    assert _provisioned(plan)["hostname"] == "kitchen-frame"
    assert embedded_hostname_for_frame(frame) == "kitchen-frame"

    # A frame with no host of its own gets no hostname line at all.
    frame.frame_host = ""
    assert "hostname" not in _provisioned(embedded_provisioning_plan(frame))


@pytest.mark.asyncio
async def test_provisioning_endpoint_returns_the_plan(async_client):
    frame = await create_embedded_frame(async_client)

    # The route consults the cached release listing to pick a layout-matched
    # image; GitHub is not on the test's network.
    from unittest.mock import AsyncMock, patch

    from app.api import firmware_release

    firmware_release.clear_release_cache()
    with patch("app.api.firmware_release._fetch_latest_release", new_callable=AsyncMock, return_value=None):
        response = await async_client.get(f"/api/frames/{frame['id']}/embedded/provisioning")
    firmware_release.clear_release_cache()

    assert response.status_code == 200, response.text
    plan = response.json()["provisioning"]
    assert plan["releasePlatform"] == "esp32-s3-generic"
    assert {setting["key"] for setting in plan["settings"]} >= {"backend", "api_key", "frame_id", "panel"}


@pytest.mark.asyncio
async def test_ssh_agent_endpoints_reject_embedded_frames(async_client, redis):
    frame = await create_embedded_frame(async_client)

    for action in ('reset', 'stop', 'deploy_remote', 'restart_remote', 'clear_build_cache'):
        response = await async_client.post(f"/api/frames/{frame['id']}/{action}")
        assert response.status_code == 400, (action, response.text)

    # Restart and reboot stay available: they run over the device's HTTP API.
    for action in ('restart', 'reboot'):
        response = await async_client.post(f"/api/frames/{frame['id']}/{action}")
        assert response.status_code == 200, (action, response.text)


@pytest.mark.asyncio
async def test_deploy_plan_combined_for_embedded_includes_full_ota_plan(async_client):
    frame = await create_embedded_frame(async_client)

    summary = {"tag": "v2026.9.2", "version": "2026.9.2", "platforms": {"esp32-s3-generic"}}
    with patch("app.api.firmware_release.latest_release_summary",
               new_callable=AsyncMock, return_value=summary):
        response = await async_client.get(f"/api/frames/{frame['id']}/deploy_plan?mode=combined")

    assert response.status_code == 200, response.text
    plan = response.json()['plan']
    assert plan['mode'] == 'combined'
    assert plan['fast_deploy']['action'] == 'http_upload_scenes_reload'
    embedded = plan['full_deploy']['embedded']
    assert embedded['platform'] == 'esp32-s3'
    assert embedded['otaSupported'] is True
    # No build state any more: the plan names the release the device will be
    # offered and the image family it will ask for.
    assert embedded['releasePlatform'] == 'esp32-s3-generic'
    assert embedded['releaseVersion'] == '2026.9.2'
    assert embedded['action'] == 'release_ota_upload_scenes'
    assert 'firmwareStatus' not in embedded
    assert 'needsFirmwareBuild' not in embedded
    assert any('2026.9.2' in note for note in plan['notes'])
    # FullDeployPlanResponse shape stays intact for the drawer
    assert plan['full_deploy']['packages'] == []
    assert plan['full_deploy']['target']['distro'] == 'esp-idf'


@pytest.mark.asyncio
async def test_deploy_plan_for_embedded_survives_an_unreachable_github(async_client):
    """A release lookup this backend cannot make does not block the deploy:
    the device asks for the manifest itself, and may answer up to date."""
    frame = await create_embedded_frame(async_client)

    with patch("app.api.firmware_release.latest_release_summary",
               new_callable=AsyncMock, return_value=None):
        response = await async_client.get(f"/api/frames/{frame['id']}/deploy_plan?mode=combined")

    assert response.status_code == 200, response.text
    plan = response.json()['plan']
    embedded = plan['full_deploy']['embedded']
    assert embedded['releaseVersion'] is None
    # Without a listing the generic image for the chip is still the answer.
    assert embedded['releasePlatform'] == 'esp32-s3-generic'
    assert any('could not be fetched' in note for note in plan['notes'])


@pytest.mark.asyncio
async def test_deploy_plan_full_for_embedded_pico_is_unavailable(async_client, db):
    frame_json = await create_embedded_frame(async_client)
    frame = db.get(Frame, frame_json['id'])
    frame.embedded = {'platform': 'pico-w', 'flashSize': '2MB'}
    db.add(frame)
    db.commit()

    response = await async_client.get(f"/api/frames/{frame.id}/deploy_plan?mode=combined")
    assert response.status_code == 200, response.text
    plan = response.json()['plan']
    assert plan['full_deploy'] is None
    assert any(note.startswith('Full deploy unavailable:') for note in plan['notes'])



# --- The release OTA: asking a board to update itself -----------------------


@pytest.mark.asyncio
async def test_request_embedded_firmware_update_queues_the_notice(async_client, db, redis):
    """The backend holds no image and no signing key. All it does is queue a
    `notify_update_available` for the board, which checks this backend's
    relay of the release manifest when it takes it — now if awake, on its
    next check-in if asleep."""
    from app.models.frame_command import FrameCommand

    frame_json = await create_embedded_frame(async_client)
    frame = db.get(Frame, frame_json['id'])

    with patch('app.utils.embedded_commands.nudge_embedded_frame', new_callable=AsyncMock) as nudge:
        nudge.return_value = False
        outcome = await request_embedded_firmware_update(db, redis, frame)

    assert outcome['status'] == 'queued' and outcome['applied'] is False
    assert outcome['command']['type'] == 'notify_update_available'
    nudge.assert_awaited_once()
    rows = db.query(FrameCommand).filter_by(frame_id=frame.id).all()
    assert [row.type for row in rows] == ['notify_update_available']
    assert rows[0].status == 'pending'
    # The route says the same.
    response = await async_client.post(f'/api/frames/{frame.id}/embedded/firmware/ota')
    assert response.status_code == 200, response.text
    assert 'queued' in response.json()['message']
    # Queued twice is one notice: the newer supersedes the older.
    db.expire_all()
    rows = db.query(FrameCommand).filter_by(frame_id=frame.id).order_by(FrameCommand.created_at).all()
    assert [row.status for row in rows] == ['expired', 'pending']


@pytest.mark.asyncio
async def test_request_embedded_firmware_update_reports_a_refusal(async_client, db, redis):
    """An awake board that refuses the notice fails the request with its
    reason, as the HTTP poke used to."""
    from app.models.frame_command import FrameCommand

    frame_json = await create_embedded_frame(async_client)
    frame = db.get(Frame, frame_json['id'])

    async def refuse(_db, _frame, command_id, _timeout):
        command = db.get(FrameCommand, command_id)
        command.status = 'failed'
        command.error = 'unsupported_verb'
        db.commit()
        return command

    with patch('app.utils.embedded_commands.nudge_embedded_frame', new_callable=AsyncMock) as nudge, \
            patch('app.utils.embedded_commands.wait_for_frame_command', side_effect=refuse):
        nudge.return_value = True
        with pytest.raises(ValueError, match='unsupported_verb'):
            await request_embedded_firmware_update(db, redis, frame)


@pytest.mark.asyncio
async def test_request_embedded_firmware_update_refuses_a_4mb_board(async_client, db, redis):
    """A 4MB layout has one app slot and no OTA data partition: there is
    nowhere to write an update. That board needs the USB cable."""
    frame_json = await create_embedded_frame(async_client)
    frame = db.get(Frame, frame_json['id'])
    frame.embedded = {**frame.embedded, 'flashSize': '4MB'}
    db.add(frame)
    db.commit()

    with patch('app.utils.embedded_commands.nudge_embedded_frame', new_callable=AsyncMock) as nudge:
        with pytest.raises(ValueError, match='OTA updates are not available'):
            await request_embedded_firmware_update(db, redis, frame)
    nudge.assert_not_awaited()


@pytest.mark.asyncio
async def test_firmware_ota_route_requests_the_device_update(async_client, db):
    frame = await create_embedded_frame(async_client)

    with patch('app.utils.embedded_commands.nudge_embedded_frame', new_callable=AsyncMock) as nudge:
        nudge.return_value = False
        response = await async_client.post(f"/api/frames/{frame['id']}/embedded/firmware/ota")

    assert response.status_code == 200, response.text
    body = response.json()
    assert 'queued' in body['message']
    assert body['device']['status'] == 'queued'
    assert body['device']['command']['type'] == 'notify_update_available'
    nudge.assert_awaited_once()


@pytest.mark.asyncio
async def test_firmware_ota_route_rejects_a_flash_layout_without_ota(async_client, db):
    frame = await create_embedded_frame(async_client)
    stored = db.get(Frame, frame['id'])
    stored.embedded = {**stored.embedded, 'flashSize': '4MB'}
    db.add(stored)
    db.commit()

    response = await async_client.post(f"/api/frames/{frame['id']}/embedded/firmware/ota")
    assert response.status_code == 400
    assert 'OTA updates are not available' in response.json()['detail']


@pytest.mark.asyncio
async def test_pending_commands_show_the_queued_update(async_client):
    """Cloud parity endpoint (docs/api-triality.md): the queue the owner can
    see and take back, same wire shape as the cloud's."""
    frame = await create_embedded_frame(async_client)

    response = await async_client.get(f"/api/frames/{frame['id']}/commands")
    assert response.status_code == 200
    assert response.json() == {'commands': []}

    with patch('app.utils.embedded_commands.nudge_embedded_frame', new_callable=AsyncMock) as nudge:
        nudge.return_value = False
        assert (await async_client.post(
            f"/api/frames/{frame['id']}/embedded/firmware/ota")).status_code == 200

    response = await async_client.get(f"/api/frames/{frame['id']}/commands")
    (command,) = response.json()['commands']
    assert command['type'] == 'notify_update_available'
    assert command['status'] == 'pending'
    assert command['expires_at'] is not None

    response = await async_client.delete(f"/api/frames/{frame['id']}/commands/{command['id']}")
    assert response.status_code == 200
    assert (await async_client.get(f"/api/frames/{frame['id']}/commands")).json() == {'commands': []}

    # Nothing to cancel is a 404, never a pretend success.
    response = await async_client.delete(f"/api/frames/{frame['id']}/commands/anything")
    assert response.status_code == 404
    assert response.json()['detail'] == 'No pending action with that id'
