"""Which board a frame is, for a render in its memory (device_limits.py). What
that board's canvas is and what its panel leaves is the canvas rule's, asked
of the runtime: the numbers here come from it (canvas_rule.ask), as a render
gets them from `frameos_wasm_set_board`."""

from app.models.frame import Frame
from app.utils.canvas_rule import ask
from app.utils.device_limits import (
    RenderDevice,
    describe_out_of_memory,
    firmware_numbers,
    frame_render_device,
)


def ceiling(device: RenderDevice, width: int, height: int) -> int:
    """The ceiling the runtime sets itself when a render tells it this board."""
    board = device.board()
    (rotation,) = ask(("frameos_wasm_canvas_rotation", board["pixelFormat"], board["rotate"], *board["firmware"]))
    panel = (width, height, board["psramBytes"], board["pixelFormat"])
    heap, overhead = ask(
        ("frameos_wasm_board_heap_bytes", *panel, rotation),
        ("frameos_wasm_board_overhead_bytes", *panel),
    )
    return heap + overhead


def test_a_version_is_three_numbers_for_the_rule():
    assert firmware_numbers("2026.11.6") == (2026, 11, 6)
    assert firmware_numbers("v2026.11.6+9dfcb6e1") == (2026, 11, 6)
    assert firmware_numbers("2026.11") == (2026, 11, 0)
    assert firmware_numbers("2026.12.6.1") == (2026, 12, 6)
    for unknown in ("dev", "", None, 2026, "2026.x.1"):
        assert firmware_numbers(unknown) == (0, 0, 0)
    # Nothing a frame reports is past what the runtime takes.
    assert firmware_numbers("99999999999.1.1") == (2**30, 1, 1)


def test_an_e1003_whose_firmware_shares_the_panel_buffer_has_one_buffer_more():
    """Unturned, on firmware that draws in the panel buffer, the E1003 renders
    in 1.31 MB more than one that keeps a canvas and a packed buffer apart:
    a turned one, one on older firmware, one that never said."""
    def e1003(rotate, version):
        embedded = {"hardwarePreset": "seeed_reterminal_e1003"}
        if version:
            embedded["lastBoot"] = {"frameosVersion": version}
        return Frame(id=5, mode="embedded", device="waveshare.EPD_10in3", rotate=rotate, embedded=embedded)

    shared = frame_render_device(e1003(0, "2026.11.6"))
    assert shared is not None and shared.rotate == 0 and shared.firmware == (2026, 11, 6)
    assert shared.board() == {"psramBytes": 8 * 1024 * 1024, "pixelFormat": 8, "rotate": 0, "firmware": [2026, 11, 6]}
    assert ceiling(shared, 1872, 1404) == 16_276_896
    for rotate, version in ((90, "2026.11.6"), (0, "2026.11.5"), (0, None)):
        device = frame_render_device(e1003(rotate, version))
        assert device is not None
        assert ceiling(device, 1872, 1404) == 14_962_752, (rotate, version)
    # A rotation the row never set is the device's default, 0.
    assert frame_render_device(e1003(None, "2026.12.0")).rotate == 0
    # The deploy baseline's version when no boot has been heard.
    baseline = Frame(id=6, mode="embedded", device="waveshare.EPD_10in3", rotate=0,
                     embedded={"hardwarePreset": "seeed_reterminal_e1003"},
                     last_successful_deploy={"frameos_version": "2026.11.7"})
    assert frame_render_device(baseline).firmware == (2026, 11, 7)
    assert ceiling(frame_render_device(baseline), 1872, 1404) == 16_276_896


def test_a_colour_panel_packs_in_its_canvas_only_where_memory_needs_it():
    """The E1004 (1200x1600 on 8 MB) packs its picture in its 565 canvas and
    charges no panel buffer; the E1002 (800x480 on 8 MB) keeps one of its own,
    so it renders while its panel refreshes, and is charged it."""
    def frame(preset, width, height, rotate=0, version="2026.12.0"):
        return Frame(id=7, mode="embedded", width=width, height=height, rotate=rotate,
                     embedded={"hardwarePreset": preset, "lastBoot": {"frameosVersion": version}})

    e1004 = frame_render_device(frame("seeed_reterminal_e1004", 1200, 1600))
    assert e1004 is not None and e1004.rotate == 0 and e1004.pixel_format == 7
    assert ceiling(e1004, 1200, 1600) == 10_917_888
    e1002 = frame_render_device(frame("seeed_reterminal_e1002", 800, 480))
    assert e1002 is not None and e1002.rotate == 0 and e1002.pixel_format == 7
    assert ceiling(e1002, 800, 480) == 7_653_888
    # Turned, the picture is turned inside the canvas, on firmware that does.
    assert ceiling(frame_render_device(frame("seeed_reterminal_e1004", 1200, 1600, 90, "2026.12.6")), 1200, 1600) == 10_917_888
    assert ceiling(frame_render_device(frame("seeed_reterminal_e1004", 1200, 1600, 90, "2026.12.5")), 1200, 1600) == 9_957_888
    assert ceiling(frame_render_device(frame("seeed_reterminal_e1004", 1200, 1600, 0, "2026.11.9")), 1200, 1600) == 9_957_888


def test_an_esp32_that_renders_on_the_device_renders_in_its_psram():
    e1004 = Frame(id=1, mode="embedded", width=1200, height=1600, embedded={"hardwarePreset": "seeed_reterminal_e1004"})
    device = frame_render_device(e1004)
    assert device is not None
    assert device.label == "ESP32 with 8 MB PSRAM"
    # It never said what it runs: a canvas and a panel buffer apart.
    assert device.firmware == (0, 0, 0)
    assert ceiling(device, 1200, 1600) == 9_957_888

    sixteen = Frame(id=2, mode="embedded", embedded={"platform": "esp32-s3", "psramMB": 16})
    assert frame_render_device(sixteen).label == "ESP32 with 16 MB PSRAM"

    # The E1003's sixteen greys: its canvas is 4-bit, so the frame has 1.3 MB
    # more to render in than a luma canvas would leave it.
    e1003 = Frame(id=3, mode="embedded", device="waveshare.EPD_10in3", embedded={"hardwarePreset": "seeed_reterminal_e1003"})
    device = frame_render_device(e1003)
    assert device is not None and device.pixel_format == 8
    assert ceiling(device, 1872, 1404) == 14_962_752
    assert frame_render_device(e1004).pixel_format == 7

    # The SenseCAP Indicator's LCD: a 565 canvas that is its own frame buffer,
    # one of the three it scans.
    indicator = Frame(id=4, mode="embedded", device="lcd.st7701s_480x480",
                      embedded={"hardwarePreset": "seeed_sensecap_indicator_d1"})
    device = frame_render_device(indicator)
    assert device is not None and device.pixel_format == 9
    assert ceiling(device, 480, 480) == 5_695_488

    # The Sunton 7" 800x480 LCD: the same three-buffer charge, and each frame
    # buffer is 768 KB, so the heap is smaller than the Indicator's.
    sunton = Frame(id=7, mode="embedded", device="lcd.ek9716_800x480",
                   embedded={"hardwarePreset": "sunton_esp32_8048s070"})
    device = frame_render_device(sunton)
    assert device is not None and device.pixel_format == 9
    assert device.label == "ESP32 with 8 MB PSRAM"
    assert ceiling(device, 800, 480) == 4_773_888


def test_frames_that_do_not_render_in_a_few_megabytes_render_unlimited():
    # A Pi, a PSRAM-less thin client (the backend renders it), an S3 told to
    # be a thin client, a virtual frame, and no frame at all.
    assert frame_render_device(Frame(id=1, mode="rpios")) is None
    assert frame_render_device(Frame(id=2, mode="embedded", embedded={"platform": "esp32-c3"})) is None
    assert frame_render_device(Frame(id=3, mode="embedded", embedded={"platform": "esp32-s3", "renderMode": "remote"})) is None
    assert frame_render_device(Frame(id=4, mode="embedded", embedded={"platform": "virtual"})) is None
    assert frame_render_device(None) is None


def test_out_of_memory_reads_in_the_devices_bytes():
    # What the wasm renderer refused for the E1004 clock scene: a second
    # 1200x1600 RGBX image, with the RGBX preview canvas already in use. The
    # ceiling and what of it the board does not have are the runtime's report.
    text = describe_out_of_memory(
        {"refusedBytes": 7_680_004, "usedBytes": 8_416_300, "limitBytes": 9_957_888, "overheadBytes": 3_840_000}
    )
    assert text == "Out of memory: an allocation of 7.3 MB was refused with 4.4 MB of the device's 5.8 MB in use."
