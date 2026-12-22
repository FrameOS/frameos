## The part of a panel a person sees and touches. The HyperPixel 2.1" Round
## is a 480x480 square to its driver, but its glass is the circle inside that
## square: nothing drawn in the corners shows and no finger reaches them. What
## the frame draws over a scene by itself (the scene switcher, the loading
## mark) stays `insideRound`, and an edge swipe there starts at the rim
## (input/fos_input_state.c `edge_at`). The Waveshare ESP32-S3-Touch-AMOLED-1.75's
## 466x466 AMOLED is round the same way (`boardPanelRound`), and so are
## Waveshare's round HDMI LCDs (`hdmi_panels.nim`). Other glass is a
## rectangle with its corners rounded off (the ESP-Mosaico's AMOLED, the
## CrowPanel 2.01" watch's IPS, the AMOLED 2.06" watch's): the corners'
## radius is `panelCorners`, and
## what the frame draws by itself keeps out of them. And two things a
## panel is that scenes and the built-in scenes ask: whether it is fast (a
## change shows as it is drawn) and whether it is paper (it draws in inks).

import std/[math, strutils]
when not defined(frameosEmbedded):
  from frameos/hdmi_panels import hdmiPanelIsRound

const RoundInset* = 12
  ## How far in from a round panel's rim what the frame draws by itself stays
  ## (the scene switcher, the scene settings, the keyboard on the screen): its
  ## bezel covers some of the circle, and a finger at the very edge misses the
  ## glass.

var boardPanelRound* = false
  ## An ESP32 whose own panel is round (embedded_main at init,
  ## `fos_display_round`): its frame.json says only "embedded".

proc panelIsRound*(device: string): bool =
  ## Whether only the circle inscribed in the panel shows and takes touches.
  if boardPanelRound or device == "pimoroni.hyperpixel2r" or device == "amoled.co5300_466x466":
    return true
  when not defined(frameosEmbedded): # an HDMI panel is a Pi's
    return hdmiPanelIsRound(device)

var boardPanelCorners* = 0
  ## An ESP32 whose own glass has rounded corners: their radius in panel
  ## pixels (embedded_main at init, `fos_display_corners`), or the board a
  ## plane draws for (`frameos_wasm_set_frame`'s `corners`).

proc panelNameCorners*(name: string): int =
  ## The radius, in panel pixels, of the corners the glass of a panel named
  ## so cuts off: by the frame's device ("amoled.co5300_480x480", what a
  ## backend names) or the firmware's panel ("AMOLED_CO5300_480x480", what a
  ## board reports to the cloud). The ESP-Mosaico's 2.16" AMOLED (a 6.1 mm
  ## arc on its 38.39 mm active area, Huaxia's H0216F002AMT004-1 drawing),
  ## the CrowPanel 2.01" watch's IPS (an 8.85 mm arc on 32.04 x 39.52 mm, from
  ## Elecrow's 3D model) and the Waveshare ESP32-S3-Touch-AMOLED-2.06's AMOLED
  ## (a 9.2 mm arc on 33.09 x 40.51 mm, Waveshare's outline drawing); the
  ## firmware's own table is lcd_qspi_amoled.c's.
  case name
  of "amoled.co5300_480x480", "AMOLED_CO5300_480x480": 76
  of "amoled.co5300_410x502", "AMOLED_CO5300_410x502": 114
  of "lcd.gc9309_240x296", "LCD_GC9309_240x296": 66
  else: 0

proc panelCorners*(device: string): int =
  ## The radius, in panel pixels, of the corners the glass cuts off the
  ## panel's rectangle; 0 where they are square. A board says its own (and a
  ## plane's render the board's: `boardPanelCorners`), anything else by its
  ## device. A round panel's glass is its circle (`panelIsRound`), counted
  ## apart.
  if boardPanelCorners > 0: boardPanelCorners else: panelNameCorners(device)

proc glassCorners*(device: string, width, height: int): int =
  ## The radius of the glass's corners on a `width` x `height` picture of the
  ## whole panel, as a scene hears it (`app.frame.cornerRadius`): 0 where they
  ## are square, and on a round panel, whose circle a scene hears of as
  ## `round` and keeps to its own way; else `panelCorners`, at most half the
  ## shorter side.
  if panelIsRound(device): 0 else: min(panelCorners(device), min(width, height) div 2)

proc roomCorners*(device: string, panelWidth, panelHeight, x, y, width, height: int): int =
  ## The glass's corners as a scene drawing in a `width` x `height` room at
  ## (x, y) of the panel's canvas hears them (`context.cornerRadius`,
  ## docs/scene-guide.md "Rounded corners"): the whole canvas, or a window, a
  ## split's cell or a layout's hole with a corner on one of the glass's, which
  ## the glass cuts as it cuts the panel's (a scene under the Pocket reader
  ## layout's bar reaches the lower two). A scene cannot tell which of its
  ## corners that is, so it keeps clear of all four. 0 in a room that reaches
  ## none, on square glass and on a round panel; at most half the room's
  ## shorter side.
  if width <= 0 or height <= 0:
    return 0
  let
    across = x <= 0 or x + width >= panelWidth
    down = y <= 0 or y + height >= panelHeight
  if not (across and down):
    return 0
  min(glassCorners(device, panelWidth, panelHeight), min(width, height) div 2)

proc cornerCut*(radius, dy: int): int =
  ## How far in from either side the glass starts on a row `dy` pixels in
  ## from its top or bottom edge, under corners of `radius`: the whole radius
  ## at the edge, 0 past the corners.
  if dy >= radius: 0
  elif dy <= 0: radius
  else: radius - int(floor(sqrt(float(radius * radius - (radius - dy) * (radius - dy)))))

proc cornerInset*(radius: int): int =
  ## How far in from both edges a box at a corner keeps clear of corners of
  ## `radius`: 0.35 of it, where 0.293 would put the box's own corner on the
  ## arc, so its antialiased edge and a letter's overhang have a few pixels.
  (radius * 35 + 99) div 100

proc insideRound*(width, height, x, y: int, inset = 0): bool =
  ## Whether pixel (x, y) of a width x height picture lies inside the circle
  ## inscribed in it, at least `inset` pixels in from the rim. The circle is
  ## the same whichever way the picture is turned.
  let diameter = min(width, height) - 2 * inset
  if diameter <= 0:
    return false
  # The pixel's centre against the circle's, in half pixels: integers only.
  let dx = 2 * x + 1 - width
  let dy = 2 * y + 1 - height
  dx * dx + dy * dy <= diameter * diameter

proc recordingMarkAt*(width, height: int, round: bool): tuple[x, y, r: float32] =
  ## Where the recording mark's dot goes and its radius (docs/audio.md
  ## "Privacy"; runner.nim `drawRecordingMark`): the picture's top right, or
  ## on a round panel, whose corner is off the glass, on the diagonal toward
  ## it with the ring (1.4 times the dot) a dot's radius in from the rim. The
  ## ESP32's copy is fos_panel_draw.c `record_mark_place`.
  let r = max(6'f32, min(width, height).float32 / 48'f32)
  if round:
    let d = (min(width, height).float32 / 2 - r * 1.4'f32 - r) * 0.7071'f32
    return (width.float32 / 2 + d, height.float32 / 2 - d, r)
  (width.float32 - r * 2.4'f32, r * 2.4'f32, r)

proc chordHalf*(radius, dy: int): int =
  ## Half the width of a circle of `radius` at `dy` from its centre: how far
  ## either way a row there may reach.
  if abs(dy) >= radius: 0 else: int(floor(sqrt(float(radius * radius - dy * dy))))

const
  PanelFormatRgb565* = 9
    ## frameos_display.h's FOS_PIXEL_RGB565: an LCD.
  PanelFormatsGrey* = {1, 4, 8}
    ## frameos_display.h's FOS_PIXEL_1BPP, _2BPP_GRAY and _4BPP_GRAY: the
    ## panels that show no color.

var boardPanelFormat* = 0
  ## A board's panel as frameos_display.h numbers it, where the runtime knows
  ## it: an ESP32's own (embedded_main at init, `fos_display_format`), the
  ## board a control plane draws for (`frameos_wasm_set_frame`'s
  ## `pixelFormat`, docs/server-rendering.md) and a grey board the browser
  ## preview runs as (wasm_main). It answers `app.frame.fast`, `paper` and
  ## `color` in every phase: an event, init() and an async continuation have no
  ## canvas to ask, and an ESP32's RGB565 canvas is an LCD's or a 13.3"
  ## color e-paper's on 8 MB. 0: a Pi says by its device.

var boardPanelFast* = false
  ## A board whose panel is fast in a paper's format: the Waveshare
  ## ESP32-S3-RLCD-4.2's 1-bit reflective LCD shows a picture as soon as it is
  ## written, and draws it in black and white as e-paper does. An ESP32 says
  ## so at init (`fos_display_fast`), a plane's render by the panel it names
  ## (`frameos_wasm_set_frame`'s `panel`, `panelNameIsFast`).

proc panelNameIsFast*(name: string): bool =
  ## A panel named for a reflective LCD: the frame's device
  ## ("rlcd.st7305_400x300", what a backend names) or the firmware's panel
  ## ("RLCD_ST7305_400x300", what a board reports to the cloud).
  name.startsWith("rlcd.") or name.startsWith("RLCD_")

var boardPanelPaper* = false
  ## A board whose panel is paper in an LCD's format: an ESP32-S3 that is a
  ## USB stick for a display (the firmware's USB_DISK panel, a Samsung EMDX
  ## behind it) draws in RGB565 and the display puts it on e-paper. An ESP32
  ## says so at init (`fos_display_paper`), a plane's render by the panel it
  ## names (`panelNameIsPaper`).

proc panelNameIsPaper*(name: string): bool =
  ## A panel named for a display that shows a picture in inks whatever its
  ## picture's format: the USB disk (the frame's device "usb.disk", a Samsung
  ## EMDX's "samsung.em32dx_usb", what a board reports, "USB_DISK") and the
  ## Samsung EMDX over the network.
  name == "usb.disk" or name == "USB_DISK" or name.startsWith("samsung.")

proc panelHandedPictures*(device: string): bool =
  ## A display the frame only hands pictures to, which hands nothing back: no
  ## glass to touch and no keys of the frame's. The USB disk (a board says so,
  ## `boardPanelPaper`; a plane by its device) and the Samsung EMDX over the
  ## network.
  boardPanelPaper or panelNameIsPaper(device)

proc panelIsPaper*(device: string, rgb565Canvas = false): bool =
  ## Whether the panel draws in inks, as e-paper (and a monochrome OLED)
  ## does: few colors, greys dithered, nothing faint. How it looks: what a
  ## change costs is `panelIsFast`. Any panel that is not an LCD. A board
  ## says by its panel; a Pi by its device. Without either, an ESP32's LCD
  ## canvas is its RGB565 buffer. A USB disk's display (`boardPanelPaper`) is
  ## paper whatever its picture's format.
  if boardPanelPaper:
    return true
  if boardPanelFormat > 0:
    return boardPanelFormat != PanelFormatRgb565
  if rgb565Canvas:
    return false
  when defined(frameosEmbedded):
    true
  else:
    device == "embedded" or device.startsWith("waveshare.") or device.startsWith("inky") or
      device.startsWith("pimoroni.inky") or panelNameIsPaper(device)

template panelIsFast*(device: string, rgb565Canvas = false): bool =
  ## Whether a change shows as soon as it is drawn: a press, a finger moving,
  ## an animation. False where each change costs a refresh, so a scene draws
  ## less often and a press shows with what it did. Every panel that is not
  ## paper, and the one paper that is fast: the RLCD's 1-bit reflective LCD
  ## (`boardPanelFast`), which stays paper. The one place the runtime decides
  ## it; a template, so it costs no function of its own in the firmware.
  boardPanelFast or not panelIsPaper(device, rgb565Canvas)
