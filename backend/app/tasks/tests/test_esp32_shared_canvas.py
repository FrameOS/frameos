from __future__ import annotations

import re
from pathlib import Path

# Source invariants for the ESP32's shared 4-bit canvas.
#
# Gallery aborted the reTerminal E1003's render on its second photo
# (2026-11-10), partly because the canvas and the packed picture were two
# 1.31 MB blocks holding the same bytes: a sixteen-grey panel's pack is a copy.
# Unrotated, the panel buffer main.c reserves is now the canvas too. That is
# safe only while three rules hold, all across the C / Nim line, so they are
# read off the source here (the pack into its own buffer is tested in
# frameos/src/frameos/utils/tests/test_dither.nim):
#   - only a picture the pack would copy byte for byte shares (no turn, the
#     same size, four bits on both sides);
#   - the render borrows the buffer before the scene draws, and does not draw
#     when someone else has it;
#   - anything else that borrows it is counted, and the next render forgets
#     what it knew of the canvas (it was drawn over).

REPO_ROOT = Path(__file__).resolve().parents[4]
ESP32_DIR = REPO_ROOT / "embedded" / "esp32"
MAIN_C = ESP32_DIR / "main" / "main.c"
CLIENT_C = ESP32_DIR / "main" / "fos_client.c"
FRAMEBUFFER_C = ESP32_DIR / "main" / "fos_framebuffer.c"
EMBEDDED_MAIN = REPO_ROOT / "frameos" / "src" / "embedded" / "embedded_main.nim"
# Which panel shares, at which rotation and by which share of the PSRAM, is
# the canvas rule's: one C file for the firmware and, through the wasm
# runtime, the planes (docs/esp32-memory.md "The canvas rule"). What it
# answers is tested where it is compiled (test_canvas_rule.nim, and
# frameos/tools/wasm_canvas_rule.mjs against the runtime's exports); here,
# that main.c asks it and adds only what a plane cannot know.
CANVAS_RULE_C = REPO_ROOT / "frameos" / "src" / "frameos" / "canvas" / "fos_canvas_rule.c"


def _strip_comments(source: str) -> str:
    source = re.sub(r"/\*.*?\*/", "", source, flags=re.DOTALL)
    return re.sub(r"//[^\n]*", "", source)


def _body(text: str, name: str) -> str:
    match = re.search(rf"^[a-z][^;{{}}\n]*\b{name}\([^;{{}}]*\)\s*\{{", text, re.MULTILINE)
    assert match is not None, f"no definition of {name}"
    depth = 0
    for index in range(match.end() - 1, len(text)):
        if text[index] == "{":
            depth += 1
        elif text[index] == "}":
            depth -= 1
            if depth == 0:
                return text[match.end() - 1 : index + 1]
    raise AssertionError(f"unterminated body for {name}")


def test_only_an_unturned_sixteen_grey_picture_shares():
    main = _strip_comments(MAIN_C.read_text())
    # The rule is asked with the panel as the driver has it, and with no
    # rotation to go by on a frame that turns by itself.
    asked = _body(main, "canvas_shares_panel")
    for argument in (
        "fos_display_format()",
        "config->auto_rotate ? -1 : config->rotate",
        "fos_display_canvas_bytes()",
        "fos_display_buffer_size()",
        "heap_caps_get_total_size(MALLOC_CAP_SPIRAM)",
    ):
        assert argument in asked, f"main.c: canvas_shares_panel no longer hands the rule {argument}"
    rule = _body(main, "canvas_is_panel_picture")
    for condition in (
        "canvas_shares_panel(config) != FOS_CANVAS_IS_PICTURE",
        "fos_display_canvas_bytes() == fos_display_buffer_size()",
        "fos_framebuffer_reserved_bytes() == fos_display_buffer_size()",
    ):
        assert condition in rule, f"main.c: canvas_is_panel_picture no longer checks {condition}"
    shares = _body(_strip_comments(CANVAS_RULE_C.read_text()), "fos_canvas_shares")
    assert "if (rotate < 0) return FOS_CANVAS_APART;" in shares
    assert "if (format == FOS_FORMAT_GREY16) return rotate == 0 ? FOS_CANVAS_IS_PICTURE : FOS_CANVAS_APART;" in shares
    share = main.index("frameos_nim_share_canvas(")
    assert "canvas_is_panel_picture(config)" in main[main.rfind("if", 0, share) : share]


def test_the_render_borrows_the_panel_buffer_without_counting_itself():
    main = _strip_comments(MAIN_C.read_text())
    assert re.search(r"frameos_nim_set_render_buffer_hooks\(\(void \*\(\*\)\(size_t\)\)fos_framebuffer_acquire_render,", main), (
        "main.c: the Nim render's buffer hook must be fos_framebuffer_acquire_render, or every render counts as "
        "a foreign lend and the scene's damage records are thrown away each time"
    )
    framebuffer = _strip_comments(FRAMEBUFFER_C.read_text())
    assert "return acquire(len, false);" in _body(framebuffer, "fos_framebuffer_acquire")
    assert "return acquire(len, true);" in _body(framebuffer, "fos_framebuffer_acquire_render")
    assert re.search(r"if \(!render\) s_foreign_lends\+\+;", _body(framebuffer, "acquire"))


def test_a_render_after_a_foreign_lend_forgets_the_canvas():
    client = _strip_comments(CLIENT_C.read_text())
    check = re.search(
        r"if \(frameos_nim_canvas_shared\(\) && fos_framebuffer_foreign_lends\(\) != seen_foreign_lends\) \{"
        r"\s*seen_foreign_lends = fos_framebuffer_foreign_lends\(\);\s*frameos_nim_canvas_forget\(\);",
        client,
    )
    assert check is not None, "fos_client.c: a foreign lend of the shared canvas no longer makes the next render whole"


# The other way round: a colour panel's picture packed in the first bytes of
# its 565 canvas (the reTerminal E1004: 960 KB of 8 MB), or turned, in its last.
# The pack into its own bytes is tested in
# frameos/src/frameos/utils/tests/test_palette_pack.nim; the rules here are that
# only a colour panel with a 565 canvas and no partial waveform does it, that it reserves no panel buffer of its own, that
# the display's task refreshes from the canvas without a copy while nothing
# writes it, and that the scene's records of the canvas go after each pack.

DISPLAY_C = ESP32_DIR / "components" / "frameos_display" / "frameos_display.c"


def test_a_colour_panel_with_a_565_canvas_packs_in_it_where_memory_needs_it():
    main = _strip_comments(MAIN_C.read_text())
    rule = _body(main, "canvas_holds_panel_picture")
    for condition in (
        # The rule's answer: a colour panel, where memory needs it, on a
        # frame that does not turn by itself (canvas_shares_panel).
        "canvas_shares_panel(config) == FOS_CANVAS_HOLDS_PICTURE",
        # Turned, room for the picture twice: packed at the canvas's head and
        # turned into its tail (palette_pack.nim packsInTail).
        "(config->rotate == 0 ? 1 : 3) * fos_display_buffer_size() <= fos_display_canvas_bytes()",
        "!fos_display_supports_partial()",
    ):
        assert condition in rule, f"main.c: canvas_holds_panel_picture no longer checks {condition}"
    source = _strip_comments(CANVAS_RULE_C.read_text())
    palette = _body(source, "is_palette")
    for format_name in ("FOS_FORMAT_SPECTRA6", "FOS_FORMAT_7COLOR", "FOS_FORMAT_BWYR"):
        assert format_name in palette
    # Only where memory needs it: the canvas is the display's for the whole
    # refresh, so the next render waits for the glass (37.9 s from a render's
    # start to its picture on an E1002 that packed in place, 2026-11-21).
    assert re.search(
        r"return is_palette\(format\) && fos_canvas_and_buffer_over_half\(canvas_bytes, buffer_bytes, psram_bytes\)\s*"
        r"\? FOS_CANVAS_HOLDS_PICTURE\s*: FOS_CANVAS_APART;",
        _body(source, "fos_canvas_shares"),
    ), "fos_canvas_rule.c: a colour panel packs in its canvas where a panel buffer of its own fits"
    assert "#define PACK_IN_CANVAS_PSRAM_SHARE_DIVISOR 2u" in source
    assert "return canvas_bytes + buffer_bytes > psram_bytes / PACK_IN_CANVAS_PSRAM_SHARE_DIVISOR;" in _body(
        source, "fos_canvas_and_buffer_over_half"
    )
    assert re.search(
        r"return fos_canvas_and_buffer_over_half\(fos_display_canvas_bytes\(\), fos_display_buffer_size\(\),\s*"
        r"heap_caps_get_total_size\(MALLOC_CAP_SPIRAM\)\);",
        _body(main, "panel_takes_most_memory"),
    ), "main.c: panel_takes_most_memory no longer asks the rule"
    # Such a panel that keeps a buffer of its own all the same lends it too: the
    # refresh's copy, 960 KB, was what a sideways E1004 ran out by (2026-12-17).
    assert re.search(
        r"if \(panel_takes_most_memory\(\) && !fos_display_is_lcd\(\)\) \{\s*"
        r"fos_display_lend\(fos_framebuffer_reserved_buffer\(\)\);",
        main,
    ), "main.c: a refresh copies the panel buffer of a board with no room for the copy"
    # Nor a USB disk its plane draws (docs/usb-disk.md): it holds the plane's
    # PNG and no panel buffer at all.
    assert re.search(
        r"if \(!canvas_holds_panel_picture\(config\) && !usb_disk_thin_client\(config\)\) \{\s*"
        r"fos_framebuffer_reserve\(fos_display_buffer_size\(\)\);",
        main,
    ), "main.c: a panel whose picture is packed in its canvas still reserves a panel buffer of its own"
    adopt = re.search(
        r"else if \(canvas_holds_panel_picture\(config\) && frameos_nim_reserve_canvas\(fos_display_canvas_bytes\(\)\)\) \{"
        r"\s*uint8_t \*canvas = frameos_nim_canvas_buffer\(fos_display_canvas_bytes\(\)\);"
        r"\s*uint8_t \*picture = canvas \+ canvas_picture_offset\(config\);"
        r"\s*fos_framebuffer_adopt\(picture, fos_display_buffer_size\(\)\);"
        r"\s*frameos_nim_share_canvas\(canvas, fos_display_canvas_bytes\(\)\);"
        r"\s*fos_display_lend\(picture\);",
        main,
    )
    assert adopt is not None, "main.c: the canvas is no longer the panel buffer, shared and lent to the display"
    # Rendered on the server, or no canvas: a panel buffer of its own.
    assert re.search(
        r"canvas_holds_panel_picture\(config\) && fos_framebuffer_reserved_bytes\(\) == 0\) \{\s*"
        r"fos_framebuffer_reserve\(fos_display_buffer_size\(\)\);",
        main,
    )


def test_nothing_writes_the_canvas_while_the_display_refreshes_from_it():
    framebuffer = _strip_comments(FRAMEBUFFER_C.read_text())
    assert "!fos_display_holds(s_reserved)" in _body(framebuffer, "acquire"), (
        "fos_framebuffer.c: the panel buffer is lent while the display still refreshes from it"
    )
    client = _strip_comments(CLIENT_C.read_text())
    wait = client.index("fos_display_wait_for(fos_framebuffer_reserved_buffer());")
    assert wait < client.index("frameos_nim_render_alloc(&buf", wait), (
        "fos_client.c: the scene draws in the canvas before the display is done with the picture in it"
    )
    for overlay in ("lan_overlay_end", "notice_overlay_end"):
        body = _body(client, overlay)
        assert body.index("fos_display_wait_for(ov->surface.buf);") < body.index("fos_panel_box_copy"), (
            f"fos_client.c: {overlay} restores the picture under the overlay while the display reads it"
        )
    display = _strip_comments(DISPLAY_C.read_text())
    assert "s_refresh_queue.lent = buf;" in _body(display, "fos_display_lend")
    assert "refresh_wait();" in _body(display, "fos_display_wait_for")


def test_a_colour_canvas_packed_into_itself_is_forgotten():
    nim = EMBEDDED_MAIN.read_text()
    impl = nim[nim.index("proc fos_nim_render_alloc_impl(") :]
    impl = impl[: impl.index("\nproc ", 10)]
    # A sixteen-grey canvas is its picture as it is, and so is a 565 one that
    # is an RGB565 panel's buffer (a USB disk's, docs/usb-disk.md): those keep
    # what the scene drew. Every other pack into the canvas forgets it.
    assert re.search(
        r"let canvasIsPicture = lastPackedFromCanvas and\s*"
        r"\(canvas\.format == pfGray4 or \(canvas\.format == pfRgb565 and pixelFormat\.int == PanelFormatRgb565\)\)",
        impl,
    ), "embedded_main.nim: which canvases are their picture as they are"
    forget = re.search(
        r"if drawsInPanel and not canvasIsPicture:"
        r"(?:\s*#[^\n]*)*\s*rhythmForgetCanvases\(\)\s*lastPackedFromCanvas = false",
        impl,
    )
    assert forget is not None, (
        "embedded_main.nim: after a pack into the canvas the scene's records of what it drew there stay"
    )
    assert impl.index("packImageForFormat(image, packedBuf") < forget.start()


def test_the_scene_draws_in_the_panel_buffer_only_once_it_holds_it():
    nim = EMBEDDED_MAIN.read_text()
    impl = nim[nim.index("proc fos_nim_render_alloc_impl(") :]
    impl = impl[: impl.index("\nproc ", 10)]
    borrow = impl.index("if drawsInPanel:")
    draw = impl.index("renderKeptFrameImage()")
    assert borrow < draw, "embedded_main.nim: the scene draws before the panel buffer is borrowed"
    refused = impl[borrow:draw]
    assert "if borrowed == nil or within < 0 or within >= canvas.byteSize:" in refused and "return 1" in refused, (
        "embedded_main.nim: a render goes ahead while the panel buffer is lent to something else"
    )


def test_the_firmware_and_the_runtime_compile_the_one_rule():
    """The rule has one implementation: the firmware lists the file, the Nim
    runtime (and so the wasm build the planes ask) compiles the same one, and
    neither main.c nor the display component decides a canvas or a share by
    itself again."""
    cmake = (ESP32_DIR / "components" / "frameos_display" / "CMakeLists.txt").read_text()
    assert "frameos/src/frameos/canvas/fos_canvas_rule.c" in cmake
    nim = (REPO_ROOT / "frameos" / "src" / "frameos" / "canvas_rule.nim").read_text()
    assert '{.compile: "canvas/fos_canvas_rule.c".}' in nim
    main = _strip_comments(MAIN_C.read_text())
    display = _strip_comments(DISPLAY_C.read_text())
    assert "PACK_IN_CANVAS_PSRAM_SHARE_DIVISOR" not in main
    # The renderer's reserve is the rule file's header's, defined nowhere else.
    for source in (main, display):
        assert "define FOS_RENDER_PSRAM_RESERVE" not in source
    assert "#define FOS_RENDER_PSRAM_RESERVE (1536u * 1024u)" in CANVAS_RULE_C.with_suffix(".h").read_text()
    assert "fos_canvas_bits(" in _body(display, "fos_display_canvas_bits_per_pixel")
    assert "fos_canvas_bytes(" in _body(display, "fos_display_canvas_bytes")
    assert "fos_panel_buffer_bytes(" in _body(display, "fos_display_buffer_size")
    assert "fos_render_psram_sum(" in _body(display, "fos_display_render_psram_bytes")
    # No plane computes it either: the backend's copies are gone, and what it
    # needs it asks the runtime (app/utils/canvas_rule.py).
    backend = REPO_ROOT / "backend" / "app"
    for module in ("utils/device_limits.py", "tasks/embedded_firmware.py"):
        text = (backend / module).read_text()
        for gone in ("PACK_IN_CANVAS", "RENDER_PSRAM_RESERVE", "EMERGENCY_RESERVE", "canvas_bytes_per_pixel(", "def embedded_render_psram_bytes"):
            assert gone not in text, f"{module}: {gone} is a copy of the canvas rule"
