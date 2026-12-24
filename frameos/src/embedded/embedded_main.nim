# FrameOS embedded runtime: Nim renderer plus interpreted scenes via QuickJS.
#
# Compiled with `--os:freertos --cpu:esp --compileOnly` into C and built as
# the ESP-IDF component embedded/esp32/components/frameos_nim (see
# embedded/esp32/build_nim.sh). The firmware drives it through the small
# C API below; pixie does the rendering, the Nim heap lives in PSRAM via
# -d:useMalloc + CONFIG_SPIRAM_USE_MALLOC.
#
# Rendering picks the first available source:
#   1. interpreted scenes loaded through fos_nim_load_scenes (QuickJS + the
#      AOT app library, hot-updatable from the backend without reflashing)
#   2. the status screen, a system app (embedded_scene.nim hosts it)

import frameos/defect_guard
import std/[json, math, monotimes, options, strformat, times]
import pixie
from pixie/fontformats/filefont import fileFontPages, fileFontMemos, releaseFontFiles

import embedded_scene
import embedded_runtime
import frameos/scene_rhythm
from frameos/apps import applyServiceSettings
from frameos/panel_shape import boardPanelCorners, boardPanelFast, boardPanelFormat, boardPanelPaper, boardPanelRound,
  PanelFormatRgb565
import frameos/utils/asset_colors
import frameos/utils/dither
from frameos/utils/http_client import releaseStrandedHttp
from frameos/js_runtime/app_runtime import pumpJsAsync, nextJsAsyncMs, renderDropAsked, takeRenderDropped
from frameos/ui/events import uiTimersPending, uiGlideDue
import frameos/utils/image as frameos_image
import frameos/utils/memory
import frameos/utils/panel_damage
import frameos/utils/palette_pack
from frameos/utils/svg_frames import takePanelPaint, scrollLayersIdle, scrollLayersIdlePending
import frameos/render_probe
from frameos/render_scale import panelInches

# `log` comes from embedded_runtime (same frameos_nim_log_hook C hook).

# ------------------------------------------------------------------- state

var
  frameWidth = 0   # panel dimensions — what the packed buffer is shaped for
  frameHeight = 0
  frameRotate = 0  # 0/90/180/270; scenes render at the rotated dimensions
  frameName = ""
  renderCount = 0
  lastRenderMs = 0
  infoBuffer: string
  sceneInfoBuffer: string
  sceneStateBuffer: string
  voiceScreenBuffer: string

proc sceneWidth(): int {.inline.} =
  if frameRotate in [90, 270]: frameHeight else: frameWidth

proc sceneHeight(): int {.inline.} =
  if frameRotate in [90, 270]: frameWidth else: frameHeight

# Map a SOURCE pixel (scene-rendered image, rotated dims) to its PANEL
# coordinates. Matches utils/image.rotateDegrees, which the Pi runner applies
# to the finished frame — here the packers apply the mapping per pixel so a
# second full-frame image is never allocated (rotating 1200x1600 RGBA
# out-of-place costs 7.7MB, which OOMs the 16MB-PSRAM boards mid-pack).
template panelCoords(x, y, srcW, srcH: int): tuple[px, py: int] =
  panelPoint(x, y, srcW, srcH, frameRotate)

# --------------------------------------------------------- out-of-memory
# The patched allocator (src/embedded/patched_malloc.nim via config.nims)
# survives a failed allocation by releasing a 1MB PSRAM reserve
# (frameos_nim_glue.c) and retrying. After each render we check whether the
# reserve was consumed, shed memory and re-arm it, so a single oversized
# frame degrades instead of rebooting the device.

proc armEmergencyReserve() {.importc: "fos_nim_arm_emergency_reserve", cdecl.}
proc emergencyReserveUsed(): bool {.importc: "fos_nim_emergency_reserve_used", cdecl.}
proc emergencyReserveDetail(need, freeBytes, largest: var csize_t) {.
  importc: "fos_nim_emergency_reserve_detail", cdecl.}
proc emergencyReserveUnarmed(): bool {.importc: "fos_nim_emergency_reserve_unarmed", cdecl.}

proc recoverEmergencyReserve(where: string) =
  if not emergencyReserveUsed():
    # A reserve that could not be armed when it was last asked for (no free
    # megabyte in one block then) is asked for again after every pass: the
    # scene that held the memory has usually gone by the next one.
    if emergencyReserveUnarmed():
      armEmergencyReserve()
    return
  block:
    # Name the request: which allocation could not be served, and whether
    # it was a shortage (free < need) or fragmentation (free > need > largest
    # block). The 2026-08-27 E1004 logged this line on every Weather render
    # with 2.3 MB free before the pass — the size is what tells a strip mask
    # from a JS string from a glyph.
    var need, freeBytes, largest: csize_t
    emergencyReserveDetail(need, freeBytes, largest)
    log("memory pressure: emergency heap reserve was needed during " & where &
        " (a " & $need & "-byte request with " & $freeBytes & " bytes free, largest block " &
        $largest & "); collecting and re-arming")
    GC_fullCollect()
    armEmergencyReserve()

# ------------------------------------------------------- dither + packing
# Floyd–Steinberg to packed 1bpp (white=1, MSB first) — the format the
# Waveshare EPD_7in5_V2 driver expects. Kept here for the embedded runtime;
# the Linux build has its own packing in drivers/waveshare.
#
# These four procs are where `forEachPaletteDithered` / `forEachGrayDithered`
# expand, i.e. the per-pixel loop of every render: ~1.92 M iterations on a
# 13.3" panel, measured at ~22 s per render on the E1004 (2026-08-27 log,
# "dither+pack 21646 ms") — as long as the scene render itself. The whole
# firmware is built `--opt:size -d:release`, which keeps every bounds, range
# and overflow check on and asks GCC for -Os; both are right for a firmware
# image and wrong for this one loop. So: checks off across the four procs
# (the loops index through unchecked pointers already, and every value the
# checks would guard is clipped by construction), and GCC's per-function
# optimize attribute so the loop is compiled at -O2 while the rest of the
# image stays small. The output is bit-identical (utils/tests/test_dither.nim
# pins it against the in-place reference); the gain has to be read off the
# next "dither+pack" log line, a laptop cannot measure it.
when defined(frameosEmbedded):
  from frameos/hot_loop import hotLoopDecl
  {.pragma: hotLoop, codegenDecl: hotLoopDecl.}
else:
  {.pragma: hotLoop.}

{.push boundChecks: off, overflowChecks: off, rangeChecks: off.}

proc packImage1bpp(image: Image; buf: ptr UncheckedArray[uint8]; bufLen: int): bool {.hotLoop.} =
  let
    width = image.width
    height = image.height
    rowBytes = (frameWidth + 7) div 8
  if rowBytes * frameHeight != bufLen:
    log(&"pack: buffer mismatch, want {rowBytes * frameHeight} bytes, got {bufLen}")
    return false

  var
    currentError = newSeq[float32](width + 2)
    nextError = newSeq[float32](width + 2)

  for i in 0 ..< bufLen:
    buf[i] = 0

  # Dither in source scan order (the error kernel follows the rendered
  # image); each output bit lands at its rotated panel position.
  for y in 0 ..< height:
    breathe()
    for x in 0 ..< width:
      let pixel = image.unsafe[x, y]
      let gray = (pixel.r.float32 * 0.299f + pixel.g.float32 * 0.587f +
                  pixel.b.float32 * 0.114f) / 255.0f + currentError[x + 1]
      let white = gray >= 0.5f
      if white:
        let (px, py) = panelCoords(x, y, width, height)
        buf[py * rowBytes + (px shr 3)] = buf[py * rowBytes + (px shr 3)] or
          (0x80'u8 shr (px and 7))
      let error = gray - (if white: 1.0f else: 0.0f)
      currentError[x + 2] += error * 7.0f / 16.0f
      nextError[x] += error * 3.0f / 16.0f
      nextError[x + 1] += error * 5.0f / 16.0f
      nextError[x + 2] += error * 1.0f / 16.0f
    swap(currentError, nextError)
    for i in 0 ..< nextError.len:
      nextError[i] = 0

  true

proc copyPacked(pixels: seq[uint8]; buf: ptr UncheckedArray[uint8]; bufLen: int): bool =
  if pixels.len != bufLen:
    log(&"pack: buffer mismatch, want {pixels.len} bytes, got {bufLen}")
    return false
  for i in 0 ..< bufLen:
    buf[i] = pixels[i]
  true

# The packers below all stream: two rows of dither state beside the canvas
# (`forEachPaletteDithered` / `forEachGrayDithered` in utils/dither), the
# canvas read through pixie's accessors and never written. That is what lets
# the canvas be a 16-bit image — the colour it holds stays 5/6-bit while the
# diffused error keeps full precision — and it is also what removed the
# per-render full-frame scratch the old versions needed (an 8-byte float per
# pixel for grey, a full RGBA copy for the two-plane panels).

proc packImageGray(image: Image; buf: ptr UncheckedArray[uint8]; bufLen: int; maxValue: uint8): bool {.hotLoop.} =
  let
    width = image.width
    height = image.height
    pixelsPerByte = if maxValue <= 3: 4 else: 2
    bits = if maxValue <= 3: 2 else: 4
    rowBytes = (frameWidth + pixelsPerByte - 1) div pixelsPerByte
  if rowBytes * frameHeight != bufLen:
    log(&"pack gray: buffer mismatch, want {rowBytes * frameHeight} bytes, got {bufLen}")
    return false

  for i in 0 ..< bufLen:
    buf[i] = 0
  image.forEachGrayDithered(maxValue.int, x, y, level):
    let
      (px, py) = panelCoords(x, y, width, height)
      outIndex = py * rowBytes + px div pixelsPerByte
    if bits == 2:
      buf[outIndex] = buf[outIndex] or ((level.uint8 and 0b11'u8) shl (6 - (px mod 4) * 2))
    else:
      buf[outIndex] = buf[outIndex] or ((level.uint8 and 0x0F'u8) shl (if (px mod 2) == 0: 4 else: 0))
  true

type Gray16Job = object
  pixels, buf: ptr UncheckedArray[uint8]
  width, rowBytes: int

proc runGrayRows(fn: proc (ctx: pointer; worker, first, last: int32) {.cdecl.}; ctx: pointer; rows, blockRows: int32)
  {.importc: "fos_rows_run", cdecl.}

proc packGray16Rows(ctx: pointer; worker, first, last: int32) {.cdecl, hotLoop.} =
  ## On both cores (fos_rows.c): plain pointers, nothing that allocates or raises.
  let job = cast[ptr Gray16Job](ctx)
  let
    pixels = job.pixels
    buf = job.buf
    width = job.width
  for y in first.int ..< last.int:
    breathe()
    let
      row = y * width
      cell = (y and 3) * 4
    var at = y * job.rowBytes
    for byteIndex in 0 ..< width div 2:
      let
        x = byteIndex * 2
        left = grayLevel16Ordered(pixels[row + x], OrderedThresholds4x4[cell + (x and 3)])
        right = grayLevel16Ordered(pixels[row + x + 1], OrderedThresholds4x4[cell + ((x + 1) and 3)])
      buf[at] = (left shl 4) or right
      inc at
    if (width and 1) != 0:
      buf[at] = grayLevel16Ordered(pixels[row + width - 1], OrderedThresholds4x4[cell + ((width - 1) and 3)]) shl 4

proc packImageGray16(image: Image; buf: ptr UncheckedArray[uint8]; bufLen: int): bool {.hotLoop.} =
  ## The 4-bit grey panels: ordered sixteen greys (grayLevel16Ordered), the
  ## left pixel in the high nibble.
  let
    width = image.width
    height = image.height
    rowBytes = (frameWidth + 1) div 2
  if rowBytes * frameHeight != bufLen:
    log(&"pack gray: buffer mismatch, want {rowBytes * frameHeight} bytes, got {bufLen}")
    return false
  if packGray4Canvas(image, buf, frameWidth, frameHeight, frameRotate):
    return true
  if image.format == pfGray8 and not image.isView and frameRotate == 0 and
      width == frameWidth and height == frameHeight:
    var job = Gray16Job(
      pixels: cast[ptr UncheckedArray[uint8]](image.bufferPointer), buf: buf, width: width, rowBytes: rowBytes)
    runGrayRows(packGray16Rows, job.addr, height.int32, 32)
    return true
  for i in 0 ..< bufLen:
    buf[i] = 0
  for y in 0 ..< height:
    breathe()
    for x in 0 ..< width:
      let
        pixel = image.unsafe[x, y]
        luma = (pixel.r.uint32 * 77 + pixel.g.uint32 * 150 + pixel.b.uint32 * 29) shr 8
        level = grayLevel16Ordered(luma.uint8, OrderedThresholds4x4[(y and 3) * 4 + (x and 3)])
        (px, py) = panelCoords(x, y, width, height)
        at = py * rowBytes + px div 2
      buf[at] = buf[at] or (level shl (if (px and 1) == 0: 4 else: 0))
  true

proc packImageDual1bpp(
    image: Image;
    buf: ptr UncheckedArray[uint8];
    bufLen: int;
    accentIsRed: bool
  ): bool {.hotLoop.} =
  let
    width = image.width
    height = image.height
    packedRowBytes = (frameWidth + 7) div 8
    planeBytes = packedRowBytes * frameHeight
  if planeBytes * 2 != bufLen:
    log(&"pack dual: buffer mismatch, want {planeBytes * 2} bytes, got {bufLen}")
    return false

  let palette = @[(0, 0, 0), (255, if accentIsRed: 0 else: 255, 0), (255, 255, 255)]
  for i in 0 ..< bufLen:
    buf[i] = 0
  image.forEachPaletteDithered(palette, x, y, index):
    let
      black: uint8 = if index == 0: 0'u8 else: 1'u8
      accent: uint8 = if index == 1: 0'u8 else: 1'u8
      (px, py) = panelCoords(x, y, width, height)
      outputIndex = py * packedRowBytes + px div 8
      shift = 7 - (px mod 8)
    buf[outputIndex] = buf[outputIndex] or (black shl shift)
    buf[planeBytes + outputIndex] = buf[planeBytes + outputIndex] or (accent shl shift)
  true

proc packImagePalette(
    image: Image;
    buf: ptr UncheckedArray[uint8];
    bufLen: int;
    palette: seq[(int, int, int)]
  ): bool =
  ## utils/palette_pack.nim: into a buffer of its own, or into the canvas's
  ## own bytes where the canvas is the panel buffer (main.c
  ## canvas_holds_panel_picture: a 565 canvas, its head, or its tail turned).
  let rowBytes = paletteRowBytes(frameWidth, palette.len)
  if rowBytes * frameHeight != bufLen:
    log(&"pack palette: buffer mismatch, want {rowBytes * frameHeight} bytes, got {bufLen}")
    return false
  if cast[pointer](buf) == image.bufferPointer and
      not packsInPlace(image, palette.len, frameWidth, frameHeight, frameRotate):
    log(&"pack palette: a {image.width}x{image.height} canvas cannot hold its own picture")
    return false
  packPalette(image, buf, bufLen, palette, frameWidth, frameHeight, frameRotate)

proc packImageRgb565(image: Image; buf: ptr UncheckedArray[uint8]; bufLen: int): bool {.hotLoop.} =
  ## 16-bit colour for an LCD (FOS_PIXEL_RGB565, the SenseCAP Indicator's
  ## 480x480 glass): one little-endian 5/6/5 word per panel pixel, rotated
  ## like the other packers. The 8-bit channels round to 5 and 6 bits under
  ## the same per-pixel threshold jitter the palette dither uses (a half
  ## step), so a smooth gradient keeps its smoothness instead of stepping
  ## every eight levels; `ditherJitterAmp` 0 turns it off.
  let
    width = image.width
    height = image.height
  if frameWidth * frameHeight * 2 != bufLen:
    log(&"pack rgb565: buffer mismatch, want {frameWidth * frameHeight * 2} bytes, got {bufLen}")
    return false
  let amp = if ditherJitterAmp > 0: 4 else: 0
  if frameRotate == 0 and width == frameWidth and height == frameHeight and image.format == pfRgbx:
    # The unrotated canvas, straight through: rows of RGBX in, words out,
    # the same rounding and jitter as the general loop below (panel index ==
    # canvas index here). The general loop's per-pixel accessor, coordinate
    # mapping and byte stores took 730 ms on the SenseCAP Indicator.
    let
      src = cast[ptr UncheckedArray[ColorRGBX]](image.bufferPointer)
      dst = cast[ptr UncheckedArray[uint16]](buf)
    for y in 0 ..< height:
      breathe()
      let srcRow = image.dataIndex(0, y)
      let dstRow = y * frameWidth
      for x in 0 ..< width:
        let
          p = src[srcRow + x]
          index = dstRow + x
          j = if amp > 0: ditherJitterFor(index, amp) else: 0
          rv = p.r.int + j
          gv = p.g.int + (j div 2)
          bv = p.b.int + j
          r = (if rv < 0: 0 elif rv > 255: 255 else: rv) shr 3
          g = (if gv < 0: 0 elif gv > 255: 255 else: gv) shr 2
          b = (if bv < 0: 0 elif bv > 255: 255 else: bv) shr 3
        dst[index] = (r.uint16 shl 11) or (g.uint16 shl 5) or b.uint16
    return true
  if image.format == pfRgb565 and frameRotate == 0 and width == frameWidth and
      cast[pointer](image.bufferPointer) == cast[pointer](buf):
    # The canvas is the panel buffer (a USB disk's, main.c
    # frameos_nim_share_canvas): its words are the picture as they are.
    return true
  if image.format == pfRgb565 and width * height == frameWidth * frameHeight:
    # A rotated LCD's canvas (the panel's buffer is the canvas only
    # unrotated, embedded_runtime.nim panelCanvas): its words are the panel's
    # already, dithered as they were stored; only their places turn. The
    # general loop below read each back as RGBX, mapped it and dithered it
    # again: 787 ms a frame at 480x480 on the SenseCAP Indicator. In 32 x 32
    # tiles: a quarter turn writes down the panel's columns, and row by row
    # every word was a cache line of PSRAM of its own (320 ms); a tile's rows
    # and columns are a few KB that stay cached.
    let
      src = cast[ptr UncheckedArray[uint16]](image.bufferPointer)
      dst = cast[ptr UncheckedArray[uint16]](buf)
    const Tile = 32
    for ty in countup(0, height - 1, Tile):
      for tx in countup(0, width - 1, Tile):
        for y in ty ..< min(ty + Tile, height):
          # panelCoords at (tx, y), then a step per x.
          var (index, step) =
            case frameRotate
            of 90: (tx * frameWidth + height - 1 - y, frameWidth)
            of 180: ((height - 1 - y) * frameWidth + width - 1 - tx, -1)
            of 270: ((width - 1 - tx) * frameWidth + y, -frameWidth)
            else: (y * frameWidth + tx, 1)
          var i = y * width + tx
          for x in tx ..< min(tx + Tile, width):
            dst[index] = src[i]
            index += step
            inc i
    return true
  template clip(value: int): int =
    (if value < 0: 0 elif value > 255: 255 else: value)
  for y in 0 ..< height:
    breathe()
    for x in 0 ..< width:
      let
        p = image.unsafe[x, y]
        (px, py) = panelCoords(x, y, width, height)
        index = py * frameWidth + px
        j = if amp > 0: ditherJitterFor(index, amp) else: 0
        r = clip(p.r.int + j) shr 3
        g = clip(p.g.int + (j div 2)) shr 2
        b = clip(p.b.int + j) shr 3
        word = (r.uint16 shl 11) or (g.uint16 shl 5) or b.uint16
      buf[index * 2] = uint8(word and 0xFF)
      buf[index * 2 + 1] = uint8(word shr 8)
  true

{.pop.}

type
  FosStatusInfo {.bycopy.} = object
    ## frameos_nim.h `fos_status_info_t`, field for field.
    name, panel, ip, cloudUrl, cloudState, backendUrl, version: cstring
    cloudConnected, setupOnScreen: bool

proc text(value: cstring): string =
  if value.isNil: "" else: $value

proc fos_nim_set_status_info_impl(info: ptr FosStatusInfo) {.exportc, cdecl.} =
  ## The facts the status screen says when there is no scene to show
  ## (embedded_scene.nim): name, panel, ip, cloud state… — pushed by
  ## fos_client.c before a pass that will draw it, as values. Cheap to call;
  ## nothing is rendered here.
  if not info.isNil:
    setStatusInfo(StatusInfo(name: text(info.name), panel: text(info.panel), ip: text(info.ip),
      cloudUrl: text(info.cloudUrl), cloudState: text(info.cloudState), backendUrl: text(info.backendUrl),
      version: text(info.version), cloudConnected: info.cloudConnected, setupOnScreen: info.setupOnScreen))

proc fos_nim_set_portal_screen_impl(ssid, pass, ip: cstring) {.exportc, cdecl.} =
  ## The next render is the setup hotspot's screen (the status screen's app
  ## with these facts, embedded_scene.nim); a nil `ssid` ends that, and the
  ## app's scene goes with the passphrase it laid out. fos_client.c sets it
  ## around one render while the portal is up.
  if ssid == nil:
    clearPortalScreen()
  else:
    setPortalScreen($ssid, $pass, $ip)

proc framePalette(default: seq[(int, int, int)]): seq[(int, int, int)] =
  ## The panel's table with frame.json's `palette` fitted onto it
  ## (fos_nim_set_palette_impl keeps the list in frameConfig): the colours
  ## the packer dithers to, and the target of the automatic fit. A photo's
  ## own sidecar palette still wins, through activePalette, for that photo.
  let config = getFrameConfig()
  if config.isNil:
    return default
  fitPaletteOverride(config.palette.colors, default)

proc displayUsbDisk(): bool {.importc: "fos_display_usb_disk", cdecl.}
proc usbDiskInks(): uint8 {.importc: "fos_usb_disk_inks", cdecl.}

const
  UsbInksSpectra6 = 1'u8 ## FOS_USB_INKS_SPECTRA6 (usb_disk_panel.h)

proc panelPaletteForFormat(pixelFormat: int): seq[(int, int, int)] =
  ## The palette a display format dithers to: what the automatic fit of
  ## drawn images aims for (utils/asset_colors). Empty for the grey and
  ## two-colour formats, where the fit stays off unless asked for. A USB
  ## disk's RGB565 picture goes to a display of Spectra 6's inks when its
  ## `usb_inks` says so (inkUsbDiskCanvas): it is fitted to them as every
  ## Spectra 6 panel's picture is.
  case pixelFormat:
  of 5: framePalette(saturated4ColorPalette)
  of 6: framePalette(saturated7ColorPalette)
  of 7: framePalette(spectra6ColorPalette)
  of 9:
    if displayUsbDisk() and usbDiskInks() == UsbInksSpectra6: framePalette(spectra6ColorPalette)
    else: @[]
  else: @[]

const
  usbDiskInkWords = [0x0000'u16, 0xFFFF, 0xFFE0, 0xF800, 0x0000, 0x001F, 0x07E0]
    ## Spectra 6's inks in their pure colors as RGB565 words, by the table's
    ## index (spectra6ColorPalette: black, white, yellow, red, the hole,
    ## blue, green): what a display of those inks takes as the ink itself
    ## and dithers no further (seen on an EM32DX, docs/usb-disk.md "Colors").

proc inkUsbDiskCanvas(image: Image) =
  ## A USB disk's canvas (the panel buffer, RGB565, which the stick serves
  ## as it is) dithered in place to the colors its display's inks look like
  ## (the frame's palette, a photo's own, fitted onto Spectra 6's, as every
  ## Spectra 6 panel's pack) and written in the inks' pure colors. The
  ## canvas holds the inks after it, not the scene: what the renders keep of
  ## it goes, and the next render draws whole.
  let words = image.data16
  image.forEachPaletteDithered(activePalette(framePalette(spectra6ColorPalette)), x, y, index):
    words[image.dataIndex(x, y)] = usbDiskInkWords[min(index.int, usbDiskInkWords.high)]
  rhythmForgetCanvases()

proc displayAnimates(): bool {.importc: "fos_display_animates", cdecl.}

proc renderFrameImage(): tuple[image: Image, source: string] =
  # Whether the panel is fast moves with the board's temperature on the grey
  # partial (fos_display_animates): `app.frame.fast` and a UI's drags follow.
  boardPanelFast = displayAnimates()
  if portalScreenOn():
    # The setup hotspot's screen, for the one render the portal asks for
    # (fos_nim_set_portal_screen_impl): never a scene's. The status screen's
    # app draws it (embedded_scene.nim), from the hotspot's facts.
    rhythmForgetCanvases()
    return (renderStatusInto(renderCanvas()), "portal screen")
  if currentSceneId().len > 0:
    # A scene's turn: the status screen's app goes before the scene starts,
    # and the system runtime's memory it held with it.
    statusScreenGone()
  let interpreted = renderCurrentScene()
  if interpreted.isSome:
    # The frame-wide colour correction, once on the finished canvas.
    applyGlobalColorCorrection(interpreted.get())
    return (interpreted.get(), "interpreted scene \"" & currentSceneName() & "\"")
  # No scene to show: the status screen. The same picture for the same facts
  # (no render counter), so the packed image's hash spares e-paper a refresh.
  rhythmForgetCanvases()
  (renderStatusInto(renderCanvas()), "status screen")

proc noteRenderDamage(known, x, y, w, h: cint) {.importc: "fos_nim_note_damage", cdecl.}

var keptPaint: tuple[known: bool, x, y, w, h: int]
  ## Where the last kept-canvas render wrote the canvas, when it knows
  ## (svg_frames.takePanelPaint): reported with the picture to the firmware,
  ## whose IT8951 hashes only that before the upload (fos_display_hint_damage).

proc renderFrameGuarded(): typeof(renderFrameImage()) =
  ## A Defect of the render costs this picture, its error drawn as any other's
  ## (frameos/defect_guard.nim). One past here ends at the glue's own guard.
  var rendered: typeof(renderFrameImage())
  guarded:
    rendered = renderFrameImage()
  rendered

proc renderKeptFrameImage(): tuple[image: Image, source: string] =
  ## renderFrameImage for a canvas that is packed afterwards: a panel with a
  ## partial waveform keeps the SVG damage records an LCD's buffer has.
  keptPaint = (false, 0, 0, 0, 0)
  let kept = beginKeptCanvasFrame()
  try:
    result = renderFrameGuarded()
    if kept:
      keptPaint = takePanelPaint()
  finally:
    if kept:
      endKeptCanvasFrame()

# A panel with a partial waveform: the canvas as it was last packed and what
# that packed to, so that only what changed is dithered (utils/panel_damage).
var
  packedErrors: ptr UncheckedArray[int32]
  packedRuns: ptr UncheckedArray[ChangedRun]
  packedPicture: ptr UncheckedArray[uint8]
  packedCanvas: ptr UncheckedArray[uint8]
  packedWidth, packedHeight, packedRotate: int
  packedKnown = false
  packedAllocTried = false

proc allocPsram(len: csize_t): pointer {.importc: "fos_display_alloc_psram", cdecl.}

{.push boundChecks: off, overflowChecks: off, rangeChecks: off.}

proc packWhole(image: Image; buf: ptr UncheckedArray[uint8]; bufLen, bits: int): bool =
  if bits == 2: packImageGray(image, buf, bufLen, 3) else: packImage1bpp(image, buf, bufLen)

template packRunsOf(bits: int; pixels: ptr UncheckedArray[uint8]; width, height: int;
    buf: ptr UncheckedArray[uint8]; rowBytes: int; runs: openArray[ChangedRun]; rotate: int;
    errors: ptr UncheckedArray[int32]) =
  if bits == 2: packRuns2bpp(pixels, width, height, buf, rowBytes, runs, rotate, errors)
  else: packRuns1bpp(pixels, width, height, buf, rowBytes, runs, rotate, errors)

proc packCanvasRuns(image: Image; buf: ptr UncheckedArray[uint8]; bufLen, bits: int): bool =
  ## A black and white (`bits` 1) or four-grey (2) panel's picture from the
  ## gray canvas: with a partial waveform, only the runs that changed.
  let
    width = image.width
    height = image.height
    rowBytes = (frameWidth * bits + 7) div 8
  if not panelHasPartialWaveform() or image.format != pfGray8 or image.isView or
      width * height != frameWidth * frameHeight or rowBytes * frameHeight != bufLen:
    return packWhole(image, buf, bufLen, bits)
  if not packedAllocTried:
    # One block, kept: the errors of two rows of the longer edge (a frame can
    # be rotated later), the runs, the packed picture and the canvas.
    packedAllocTried = true
    let
      errorBytes = 2 * (max(width, height) + 2) * sizeof(int32)
      runBytes = MaxRuns * sizeof(ChangedRun)
      base = cast[int](allocPsram(csize_t(errorBytes + runBytes + bufLen + width * height)))
    if base != 0:
      packedErrors = cast[ptr UncheckedArray[int32]](base)
      packedRuns = cast[ptr UncheckedArray[ChangedRun]](base + errorBytes)
      packedPicture = cast[ptr UncheckedArray[uint8]](base + errorBytes + runBytes)
      packedCanvas = cast[ptr UncheckedArray[uint8]](base + errorBytes + runBytes + bufLen)
  if packedErrors.isNil:
    return packWhole(image, buf, bufLen, bits)
  let pixels = cast[ptr UncheckedArray[uint8]](image.bufferPointer)
  if packedKnown and packedWidth == width and packedHeight == height and packedRotate == frameRotate:
    var count = 0
    if changedRuns(pixels, packedCanvas, width, height, packedRuns, count) * 2 < width * height:
      copyMem(buf, packedPicture, bufLen)
      packRunsOf(bits, pixels, width, height, buf, rowBytes, toOpenArray(packedRuns, 0, count - 1), frameRotate,
        packedErrors)
      for i in 0 ..< count:
        let
          run = packedRuns[i]
          at = run.y.int * width + run.left.int
        copyMem(packedCanvas[at].addr, pixels[at].addr, int(run.right - run.left))
      copyMem(packedPicture, buf, bufLen)
      return true
  # The whole frame: the runs' integer dither over every row, the arithmetic a
  # partial update uses on its runs, so a switch and the taps after it put
  # down the same pixels. The float packImage1bpp, through pixie's accessor
  # and a rotation call per pixel, took 1.6 to 2.3 s for the Sticky's 800x480
  # on every scene switch (2026-11-10).
  var rows = newSeq[ChangedRun](height)
  for y in 0 ..< height:
    breathe()
    rows[y] = (y.uint16, 0'u16, width.uint16)
  if frameRotate == 0 or bits == 2:
    # Four greys turned go a pixel at a time (panelPoint): no 2-bit turn yet.
    packRunsOf(bits, pixels, width, height, buf, rowBytes, rows, frameRotate, packedErrors)
  else:
    # Turned: dithered upright first, then turned onto the panel in its own
    # order (rotateBits1bpp), so neither pass jumps a row at every pixel.
    let naturalRow = (width + 7) div 8
    var natural = newSeq[uint8](naturalRow * height)
    let upright = cast[ptr UncheckedArray[uint8]](natural[0].addr)
    packRuns1bpp(pixels, width, height, upright, naturalRow, rows, 0, packedErrors)
    rotateBits1bpp(upright, width, height, buf, rowBytes, frameRotate)
  copyMem(packedCanvas, pixels, width * height)
  copyMem(packedPicture, buf, bufLen)
  packedWidth = width
  packedHeight = height
  packedRotate = frameRotate
  packedKnown = true
  true

{.pop.}

proc packImageForFormat(
    image: Image;
    buf: ptr UncheckedArray[uint8];
    bufLen: int;
    pixelFormat: int
  ): bool =
  case pixelFormat:
  of 1:
    packCanvasRuns(image, buf, bufLen, 1)
  of 2:
    packImageDual1bpp(image, buf, bufLen, true)
  of 3:
    packImageDual1bpp(image, buf, bufLen, false)
  of 4:
    packCanvasRuns(image, buf, bufLen, 2)
  of 5:
    packImagePalette(image, buf, bufLen, activePalette(framePalette(saturated4ColorPalette)))
  of 6:
    packImagePalette(image, buf, bufLen, activePalette(framePalette(saturated7ColorPalette)))
  of 7:
    packImagePalette(image, buf, bufLen, activePalette(framePalette(spectra6ColorPalette)))
  of 8:
    packImageGray16(image, buf, bufLen)
  of 9:
    if image.format == pfRgb565 and cast[pointer](image.bufferPointer) == cast[pointer](buf) and
        displayUsbDisk() and usbDiskInks() == UsbInksSpectra6:
      inkUsbDiskCanvas(image)
    packImageRgb565(image, buf, bufLen)
  else:
    log(&"pack: unsupported pixel format {pixelFormat}")
    false

proc packedLenForFormat(width, height, pixelFormat: int): int =
  if width <= 0 or height <= 0:
    return 0
  case pixelFormat:
  of 1:
    ((width + 7) div 8) * height
  of 2, 3:
    ((width + 7) div 8) * height * 2
  of 4, 5:
    # Two bits a pixel: four greys, and the four-colour palette's indices
    # (fos_display_buffer_size; this said four bits for format 5, and its
    # pack refused the buffer).
    ((width + 3) div 4) * height
  of 6, 7, 8:
    ((width + 1) div 2) * height
  of 9:
    width * height * 2
  else:
    0

var lastPackedFromCanvas = false
  ## The last render left its picture on the scene canvas, as it is.

proc renderBufferAlloc(len: csize_t): pointer {.importc: "frameos_nim_alloc_render_buffer".}
proc renderBufferFree(p: pointer) {.importc: "frameos_nim_free_render_buffer".}

# ------------------------------------------------------------------ C API

# Every `_impl` below is a C boundary, and nothing may escape one: with
# `--exceptions:goto` an exception that leaves an exported proc does not
# unwind the C side, the runtime stays in error mode, and every later Nim call
# returns at once with a poisoned result (the firmware then renders "0 bytes"
# once a second, with no line saying why). Seen on the E1004 when a split's
# panel was not resident: interpreter.init raised a root `Exception`, which
# `except CatchableError` lets through. So these handlers catch `Exception`.
proc displayPresent(): bool {.importc: "fos_display_present", cdecl.}
proc displayFormat(): cint {.importc: "fos_display_format", cdecl.}
proc displayRound(): bool {.importc: "fos_display_round", cdecl.}
proc displayCorners(): cint {.importc: "fos_display_corners", cdecl.}
proc displayPaper(): bool {.importc: "fos_display_paper", cdecl.}
proc displayName(): cstring {.importc: "fos_display_name", cdecl.}

proc fos_nim_init_impl(width, height: cint; name: cstring; maxHttpResponseBytes: cint,
    rotate: cint): bool {.exportc, cdecl.} =
  frameWidth = width.int
  frameHeight = height.int
  frameRotate = ((rotate.int mod 360) + 360) mod 360
  if frameRotate notin [0, 90, 180, 270]:
    frameRotate = 0
  frameName = $name
  # The panel, for `app.frame.paper` and `color` and the built-in scenes'
  # look (panel_shape.nim): the canvas cannot say, an event has none and a
  # 13.3" color e-paper on 8 MB draws in RGB565 like an LCD.
  boardPanelFormat = if displayPresent(): displayFormat().int else: 0
  # Only the circle inside the square shows (the Waveshare 1.75" AMOLED): the
  # built-in scenes, the keyboard and the edge swipes keep inside it.
  boardPanelRound = displayPresent() and displayRound()
  # Glass with its corners rounded off (the ESP-Mosaico, the CrowPanel
  # watch): scenes are told, and what the frame draws keeps out of them.
  boardPanelCorners = if displayPresent(): displayCorners().int else: 0
  # A picture shows as it is written on every LCD, the RLCD's 1-bit
  # reflective glass among them, which is paper by its format, and soon enough
  # on an e-paper's grey partial in its temperatures (fos_display_animates,
  # asked again at every render).
  boardPanelFast = displayPresent() and displayAnimates()
  # A USB stick for a display (USB_DISK): an RGB565 picture, shown on paper.
  boardPanelPaper = displayPresent() and displayPaper()
  try:
    when defined(memProbe): memProbe("INIT start")
    armEmergencyReserve()
    when defined(memProbe): memProbe("INIT after armEmergencyReserve")
    initRuntime(frameWidth, frameHeight, frameName, maxHttpResponseBytes.int, frameRotate)
    # The panel's size, by its name ("EPD_10in3"): the automatic render scale
    # is by its density (render_scale.nim), and the device here is "embedded".
    if displayPresent():
      setPanelInches(panelInches($displayName()))
    when defined(memProbe): memProbe("INIT after initRuntime")
    # pixie keeps the coverage of shared paths (a kept label, a shared icon,
    # a share()d box) up to this many bytes of PSRAM and draws them as masks:
    # the geometry of a UI's unchanged elements was most of a repaint
    # (docs/perf-todo.md). Let go with the rest when render memory is short.
    coverageCacheBudget = 256 * 1024
    # Text is drawn from pixie's glyph cache: each glyph's coverage at its
    # size and quarter-pixel offset, four bits a pixel, and nothing else of
    # it (paths.nim, docs/jsx-ui.md "The glyph cache"). The budget is a
    # ceiling, filled a glyph at a time and never let go of until render
    # memory runs short, so it is a share of what the panel leaves the
    # scenes (memory.sceneMemoryBytes), not of the panel's size: a glyph's
    # mask follows its font size, and the boards with the biggest panels
    # have the least to spare (the 13.3" E1004 2.54 MB: 78 KB; the
    # E1003, whose layout and scene drew 69-83 KB of letters, 128 KB). A
    # render that needs more keeps what fits and draws the rest from masks
    # it lets go (the pass begun before each render). Let go with the rest
    # when render memory is short (utils/memory.nim). A 16 MB board's
    # ceiling is higher (512 KB, 1 MB on 32 MB): it draws with many faces
    # from the SD card (docs/esp32-fonts.md), each glyph of each its own.
    glyphCacheBudget = glyphCacheBudgetBytes()
    # Colour emoji from the card's emoji font are images, not coverage: kept
    # at the size they are drawn, within half the glyph budget (pixie's
    # fonts.nim colour glyph cache, docs/esp32-fonts.md "Emoji").
    colorGlyphCacheBudget = glyphCacheBudget div 2
    # Fonts on the card are read where they lie, a 512-byte page at a time
    # through a cache made when one first draws (pixie's filefont.nim).
    fileFontPages = fontPageSlots()
    fileFontMemos = fontMemoEntries()
    log(&"nim runtime initialized: {frameWidth}x{frameHeight} rotate={frameRotate} " &
        &"\"{frameName}\", nim {NimVersion}")
    true
  except Defect as e:
    log("nim init failed (defect): " & e.msg)
    false
  except Exception as e:
    log("nim init failed: " & e.msg)
    false

proc fos_nim_set_rotation_impl(rotate: cint): bool {.exportc, cdecl.} =
  ## The firmware turned the picture (fos_rotation.c, auto-rotate): the packers
  ## turn by the new rotation and pack the next picture whole.
  try:
    let turn = ((rotate.int mod 360) + 360) mod 360
    if not setRuntimeRotation(turn):
      return false
    if turn != frameRotate:
      frameRotate = turn
      packedKnown = false
      lastPackedFromCanvas = false
    log(&"picture turned: rotate={frameRotate} ({sceneWidth()}x{sceneHeight()})")
    true
  except Exception as e:
    log("set rotation failed: " & e.msg)
    false

proc fos_nim_apply_service_settings_impl(payload: cstring) {.exportc, cdecl.} =
  ## The firmware's settings poll (fos_settings.c) delivered the cloud-owned
  ## service settings. `payload` is the pull's `settings` object — group →
  ## field → value — for the six groups of docs/cloud-frames.md; every one of
  ## them absent from it is deleted, and `{}` clears them all (what a
  ## `403 insufficient_scope` means). Never logs a value: the firmware logs the
  ## group NAMES, and device logs are uploaded to the provider.
  try:
    if applyServiceSettings(getFrameConfig(), $payload):
      log("service settings updated")
  except Defect as e:
    log("service settings apply failed (defect): " & e.msg)
  except Exception as e:
    log("service settings apply failed: " & e.msg)

proc fos_nim_load_scenes_impl(scenes: ptr UncheckedArray[cstring], lens: ptr UncheckedArray[csize_t],
    count: cint): cint {.exportc, cdecl.} =
  ## Install interpreted scenes, the objects of a backend scenes.json where
  ## they lie in the firmware's buffer. Returns the number of scenes loaded,
  ## 0 on bad payload.
  try:
    # The scenes it replaces go before the payload is read (makeRoomForScenes),
    # and it is read in place, a scene copied at a time: a copy of the whole
    # set was one more block of its size (a 378 KB set aborted a reTerminal
    # E1004 out of memory with 1.5 MB free in 300 KB blocks, 2026-11-16).
    makeRoomForScenes(whole = true)
    result = loadScenes(scenes, lens, count.int).cint
    recoverEmergencyReserve("scene load")
  except Defect as e:
    log("loadScenes failed (defect): " & e.msg)
    GC_fullCollect()
    recoverEmergencyReserve("scene load failure")
    result = 0
  except Exception as e:
    log("loadScenes failed: " & e.msg)
    recoverEmergencyReserve("scene load failure")
    result = 0

proc fos_nim_set_scene_catalog_impl(indexJson: cstring): cint {.exportc, cdecl.} =
  ## Lazy path: tell the runtime which scenes exist on flash without parsing
  ## any of them (/state/scenes/index.json). Returns the count, 0 on a bad
  ## index — the caller then falls back to the combined payload.
  try:
    if indexJson == nil:
      return 0
    result = setSceneCatalog($indexJson).cint
  except Defect as e:
    log("setSceneCatalog failed (defect): " & e.msg)
    GC_fullCollect()
    recoverEmergencyReserve("scene catalog failure")
    result = 0
  except Exception as e:
    log("setSceneCatalog failed: " & e.msg)
    result = 0

proc fos_nim_set_interactive_impl(on: cint) {.exportc, cdecl.} =
  ## Someone is tapping (fos_client.c's input hold), told before each render.
  rhythmInteractive = on != 0

proc fos_nim_chrome_owed_impl(): cint {.exportc, cdecl.} =
  ## A UI's chrome waited for the tapping to stop: render it now.
  (if rhythmChromeOwed(): 1 else: 0).cint

proc sharedCanvasBuffer(): pointer {.importc: "frameos_nim_shared_canvas_buffer", cdecl.}

proc fos_nim_canvas_forget_impl() {.exportc, cdecl.} =
  ## The canvas, shared with the panel buffer, was drawn over by something
  ## that is not a render (frameos_nim_canvas_forget).
  rhythmForgetCanvases()

proc fos_nim_request_fresh_pass_impl() {.exportc, cdecl.} =
  ## Somebody asked for this render (a cloud or HTTP render verb, the console,
  ## a button, the schedule): every embedded scene runs, due or not.
  rhythmRequestFreshPass()

proc fos_nim_request_scene_pass_impl() {.exportc, cdecl.} =
  ## The firmware asked for this render itself: the scene showing runs, due or
  ## not, and those beside it by their own clocks.
  requestScenePass()

proc fos_nim_load_scene_impl(payload: cstring): cint {.exportc, cdecl.} =
  ## Lazy path: make ONE scene resident, replacing whatever was live. The
  ## previous scene's QuickJS context and app instances are torn down first,
  ## so holding twenty JS-heavy scenes costs the memory of one.
  try:
    if payload == nil:
      return 0
    makeRoomForScenes(whole = false)
    result = (if loadScene($payload): 1 else: 0).cint
    recoverEmergencyReserve("scene load")
  except Defect as e:
    log("loadScene failed (defect): " & e.msg)
    GC_fullCollect()
    recoverEmergencyReserve("scene load failure")
    result = 0
  except Exception as e:
    log("loadScene failed: " & e.msg)
    recoverEmergencyReserve("scene load failure")
    result = 0

proc fos_nim_drop_scene_impl() {.exportc, cdecl.} =
  ## The scene a switch replaces goes before the new one is read off flash,
  ## when the read found no room for it (fos_scenes.c load_scene_slot): a
  ## scene that left PSRAM in pieces (Hacker News on the reTerminal Sticky:
  ## 1.3 MB free in blocks of 30 KB) kept every other scene from loading, and
  ## the switch did nothing (the hardware bench, 2026-11-27). What the load
  ## does first anyway (makeRoomForScenes), done before the read, and
  ## collected; the scene cache stays, so a read that still fails leaves the
  ## old scene to be built again by the next render.
  try:
    makeRoomForScenes(whole = false)
    GC_fullCollect()
    recoverEmergencyReserve("scene read")
  except Defect, CatchableError:
    discard

proc statusScreenFailed(why: string): cint =
  ## The status screen's app did not draw (embedded_scene.nim
  ## StatusScreenError): the render fails and nothing is drawn in its place,
  ## which is what the firmware's own lines of text wait for.
  log("render failed: " & why)
  rhythmForgetCanvases()
  recoverEmergencyReserve("render failure")
  1

proc renderErrorFallback(
    buf: ptr UncheckedArray[uint8];
    bufLen: int;
    pixelFormat: int;
    message: string
  ): cint =
  ## Best-effort error frame after a failed render. Collects first so even
  ## an OOM-aborted render usually has room for one canvas; gives up (keeps
  ## the previous panel contents) when it does not.
  try:
    GC_fullCollect()
    # Into the persistent canvas: a fresh full-frame image here is exactly
    # the allocation an OOM-aborted render could not afford.
    let image = renderCanvas()
    image.renderErrorInto(image.width, image.height, message)
    rhythmForgetCanvases()
    if not renderCanvasIsPanel(image) and not packImageForFormat(image, buf, bufLen, pixelFormat):
      return 1
    GC_fullCollect()
    0
  except Defect:
    GC_fullCollect()
    1
  except Exception:
    GC_fullCollect()
    1

proc fos_nim_render_impl(
    buf: ptr UncheckedArray[uint8];
    bufLen: csize_t;
    pixelFormat: cint
  ): cint {.exportc, cdecl.} =
  try:
    # A render request may be the reason C woke the render task. Clear that
    # stale request before running the scene so only new events raised during
    # this render can schedule another pass.
    discard takeRenderRequested()
    # The budget for this render; a decode in it asks again, and only a
    # decode lets kept interpreters go (utils/memory.refreshDecodeBudget).
    refreshDecodeBudget(forDecode = false)
    setAssetColorsPanelPalette(panelPaletteForFormat(pixelFormat.int))
    # `set debug 1`: the render line below carries where this frame went
    # (frameos/render_probe.nim), the measurement docs/perf-todo.md is paced by.
    probeOn = debugEnabled()
    fos_render_breathe_reset()
    newGlyphCachePass() # what this render draws stays over what it would put out
    let cacheAtStart = probeBegin()
    let start = getMonoTime()
    discard takeRenderDropped()
    let rendered = renderFrameGuarded()
    releaseFontFiles() # no file on the card held open between renders
    if takeRenderDropped():
      # A press came while it ran (fos_nim_render_panel_impl's renderDropAsked):
      # nothing drawn, nothing to pack or show; frameos_nim_render_panel's 2,
      # and the next pass answers it.
      probeKeepQuiet()
      discard takeRenderRequested()
      return 2
    var image = rendered.image
    let source = rendered.source
    let renderedAt = getMonoTime()
    # Drawn straight into the panel's buffer (fos_nim_render_panel_impl):
    # already packed.
    let inPlace = renderCanvasIsPanel(image)
    if not inPlace and not packImageForFormat(image, buf, bufLen.int, pixelFormat.int):
      return 1
    # The image is the persistent canvas (or, for a scene that produced its
    # own, a one-off); dropping our reference and collecting frees the latter
    # and costs the former nothing.
    image = nil
    GC_fullCollect()
    let packed = getMonoTime()
    inc renderCount
    lastRenderMs = ((packed - start).inMilliseconds).int
    if not quietRenders:
      let phases = probeLine(cacheAtStart) & probeQuietLine()
      log(&"render #{renderCount} ({source}, fmt={pixelFormat}): render {(renderedAt - start).inMilliseconds} ms, " &
          (if inPlace: &"in place, collect {(packed - renderedAt).inMilliseconds} ms"
           else: &"dither+pack {(packed - renderedAt).inMilliseconds} ms") &
          (if phases.len > 0: " [" & phases & "]" else: ""))
    else:
      probeKeepQuiet()
    recoverEmergencyReserve("render")
    # Many interpreted scene graphs dispatch "render" while responding to the
    # render event itself. On embedded that should not immediately replay the
    # same frame and fragment the tiny internal heap.
    discard takeRenderRequested()
    result = 0
  except StatusScreenError as e:
    # No error frame: the firmware's lines of text instead (fos_client.c
    # show_plain_status, show_portal_screen).
    result = statusScreenFailed(e.msg)
  except Defect as e:
    log("render failed (defect): " & e.msg)
    result = renderErrorFallback(buf, bufLen.int, pixelFormat.int, "Render failed: " & e.msg)
    recoverEmergencyReserve("render failure")
  except Exception as e:
    log("render failed: " & e.msg)
    result = renderErrorFallback(buf, bufLen.int, pixelFormat.int, "Render failed: " & e.msg)
    recoverEmergencyReserve("render failure")

proc renderErrorFallbackAlloc(
    outBuf: var pointer;
    outLen: var csize_t;
    pixelFormat: int;
    message: string
  ): cint =
  ## Error-frame fallback for the allocating render path.
  try:
    GC_fullCollect()
    let packedLen = packedLenForFormat(frameWidth, frameHeight, pixelFormat)
    if packedLen <= 0:
      return 1
    let raw = renderBufferAlloc(packedLen.csize_t)
    if raw == nil:
      return 1
    let image = renderCanvas()
    image.renderErrorInto(image.width, image.height, message)
    rhythmForgetCanvases()
    # An error frame is not one to settle, and a colour canvas that is the
    # panel buffer holds its picture after this pack, not the frame.
    lastPackedFromCanvas = false
    if not packImageForFormat(image, cast[ptr UncheckedArray[uint8]](raw), packedLen, pixelFormat):
      renderBufferFree(raw)
      return 1
    outBuf = raw
    outLen = packedLen.csize_t
    GC_fullCollect()
    0
  except Defect:
    GC_fullCollect()
    1
  except Exception:
    GC_fullCollect()
    1

proc fos_nim_repack_alloc_impl(
    outBuf: var pointer;
    outLen: var csize_t;
    pixelFormat: cint
  ): cint {.exportc, cdecl.} =
  ## The canvas packed again without running the scene: a panel that drew a
  ## tapped area roughly settles from it (frameos_nim_repack_alloc).
  outBuf = nil
  outLen = 0
  try:
    if not lastPackedFromCanvas:
      return 1
    let canvas = renderCanvas()
    let packedLen = packedLenForFormat(canvas.width, canvas.height, pixelFormat.int)
    if packedLen <= 0:
      return 1
    let raw = renderBufferAlloc(packedLen.csize_t)
    if raw == nil:
      return 1
    if not packImageForFormat(canvas, cast[ptr UncheckedArray[uint8]](raw), packedLen, pixelFormat.int):
      renderBufferFree(raw)
      return 1
    outBuf = raw
    outLen = packedLen.csize_t
    result = 0
  except Exception as e:
    log("repack failed: " & e.msg)
    result = 1

proc fos_nim_render_alloc_impl(
    outBuf: var pointer;
    outLen: var csize_t;
    pixelFormat: cint
  ): cint {.exportc, cdecl.} =
  outBuf = nil
  outLen = 0
  try:
    discard takeRenderRequested()
    # The budget for this render; a decode in it asks again, and only a
    # decode lets kept interpreters go (utils/memory.refreshDecodeBudget).
    refreshDecodeBudget(forDecode = false)
    setAssetColorsPanelPalette(panelPaletteForFormat(pixelFormat.int))
    fos_render_breathe_reset()
    # `set debug 1`: the per-phase split on this path's render line too (an
    # e-paper panel, a sixteen-grey one drawing in its buffer), as on the
    # LCD path above; without it an e-paper render said only its total.
    probeOn = debugEnabled()
    newGlyphCachePass() # what this render draws stays over what it would put out
    let cacheAtStart = probeBegin()
    # Where the canvas is the panel buffer (a sixteen-grey panel, or the head
    # of a colour panel's 565 canvas, main.c frameos_nim_share_canvas) the
    # buffer is borrowed before the scene draws
    # there: nothing else writes it meanwhile, and a snapshot of the last
    # picture in it lets go (fos_client.c snapshot_before_lend).
    let
      sharedCanvas = sharedCanvasBuffer()
      canvas = renderCanvas()
      drawsInPanel = sharedCanvas != nil and not canvas.isNil and canvas.bufferPointer == sharedCanvas
    if drawsInPanel:
      let borrowed = renderBufferAlloc(
        packedLenForFormat(canvas.width, canvas.height, pixelFormat.int).csize_t)
      # (Its head, or for a turned colour picture its tail: palette_pack.nim.)
      let within = cast[int](borrowed) - cast[int](sharedCanvas)
      if borrowed == nil or within < 0 or within >= canvas.byteSize:
        # Lent to something else (a console display_test): it would draw
        # where the scene draws. The next pass tries again.
        if borrowed != nil:
          renderBufferFree(borrowed)
        log("render skipped: the panel buffer, which is the canvas, is in use")
        return 1
      outBuf = borrowed # the error paths below hand it back
    let start = getMonoTime()
    let rendered = renderKeptFrameImage()
    releaseFontFiles() # no file on the card held open between renders
    var image = rendered.image
    let source = rendered.source
    let renderedAt = getMonoTime()
    lastPackedFromCanvas = cast[pointer](image) == cast[pointer](canvas)
    let packedLen = packedLenForFormat(image.width, image.height, pixelFormat.int)
    if packedLen <= 0:
      log(&"pack: unsupported pixel format {pixelFormat}")
      image = nil
      if outBuf != nil:
        renderBufferFree(outBuf)
        outBuf = nil
      GC_fullCollect()
      return 1
    let raw = if outBuf != nil: outBuf else: renderBufferAlloc(packedLen.csize_t)
    outBuf = raw # the error paths below hand it back
    if raw == nil:
      log(&"render failed: out of memory for {packedLen} byte packed framebuffer")
      image = nil
      GC_fullCollect()
      return 1
    let packedBuf = cast[ptr UncheckedArray[uint8]](raw)
    if not packImageForFormat(image, packedBuf, packedLen, pixelFormat.int):
      renderBufferFree(raw)
      outBuf = nil
      image = nil
      GC_fullCollect()
      return 1
    # A 565 canvas that is an RGB565 panel's buffer (a USB disk's) is its
    # picture as it is, as a sixteen-grey one is.
    let canvasIsPicture = lastPackedFromCanvas and
      (canvas.format == pfGray4 or (canvas.format == pfRgb565 and pixelFormat.int == PanelFormatRgb565))
    if drawsInPanel and not canvasIsPicture:
      # The picture is in the canvas's bytes now: another image packed over
      # them, or a colour canvas packed into itself (utils/palette_pack.nim,
      # main.c canvas_holds_panel_picture). What the scene drew there is
      # gone, so the next render draws it whole and nothing repacks it. A
      # sixteen-grey canvas is its picture as it is, and keeps both.
      rhythmForgetCanvases()
      lastPackedFromCanvas = false
    # Where this picture can differ from the last one the canvas held: only
    # for a sixteen-grey canvas that is the panel buffer as it is (nothing
    # packed over it) and a render that knows (renderKeptFrameImage).
    let paintKnown = drawsInPanel and canvasIsPicture and keptPaint.known
    noteRenderDamage(paintKnown.cint, keptPaint.x.cint, keptPaint.y.cint, keptPaint.w.cint, keptPaint.h.cint)
    image = nil
    GC_fullCollect()
    let packed = getMonoTime()
    outBuf = raw
    outLen = packedLen.csize_t
    inc renderCount
    lastRenderMs = ((packed - start).inMilliseconds).int
    # Quiet frames (an animation's, a burst's, a fast loop's: fos_animation.h)
    # write no line here either, as in the panel-buffer path above: a 1-bit
    # e-paper (the reTerminal Sticky) packs through this one, and its fast
    # loop sent this line to the backend every second.
    if not quietRenders:
      let phases = probeLine(cacheAtStart) & probeQuietLine()
      log(&"render #{renderCount} ({source}, fmt={pixelFormat}): render {(renderedAt - start).inMilliseconds} ms, " &
          &"dither+pack {(packed - renderedAt).inMilliseconds} ms" &
          (if phases.len > 0: " [" & phases & "]" else: ""))
    else:
      probeKeepQuiet()
    recoverEmergencyReserve("render")
    discard takeRenderRequested()
    result = 0
  except StatusScreenError as e:
    if outBuf != nil:
      renderBufferFree(outBuf)
      outBuf = nil
    outLen = 0
    result = statusScreenFailed(e.msg)
  except Defect as e:
    log("render failed (defect): " & e.msg)
    if outBuf != nil:
      renderBufferFree(outBuf)
      outBuf = nil
    outLen = 0
    result = renderErrorFallbackAlloc(outBuf, outLen, pixelFormat.int, "Render failed: " & e.msg)
    recoverEmergencyReserve("render failure")
  except Exception as e:
    log("render failed: " & e.msg)
    if outBuf != nil:
      renderBufferFree(outBuf)
      outBuf = nil
    outLen = 0
    result = renderErrorFallbackAlloc(outBuf, outLen, pixelFormat.int, "Render failed: " & e.msg)
    recoverEmergencyReserve("render failure")

proc fos_client_press_waiting(): bool {.importc, cdecl, raises: [].}

proc pressWaiting(): bool {.nimcall, gcsafe, raises: [].} =
  fos_client_press_waiting()

proc fos_nim_render_panel_impl(
    buf: ptr UncheckedArray[uint8];
    bufLen: csize_t;
    pixelFormat: cint;
    generation: uint32
  ): cint {.exportc, cdecl.} =
  ## Render into the panel's own buffer — an LCD's back frame buffer, which
  ## the firmware shows with a buffer switch and no copy. Where the canvas can
  ## be that buffer (renderCanvas: a 565 panel, unrotated) the scene draws
  ## straight into it and nothing is packed; otherwise the canvas is packed
  ## into it as fos_nim_render_impl always does.
  setPanelTarget(buf, bufLen.int, generation)
  renderDropAsked = pressWaiting
  try:
    result = fos_nim_render_impl(buf, bufLen, pixelFormat)
  finally:
    renderDropAsked = nil
    setPanelTarget(nil, 0)

proc fos_nim_render_1bpp_impl(buf: ptr UncheckedArray[uint8]; bufLen: csize_t): cint {.exportc, cdecl.} =
  fos_nim_render_impl(buf, bufLen, 1)

proc fos_nim_recover_oom_abort_impl(jsBytes: ptr csize_t; httpReleased: ptr cint): cint {.exportc, cdecl.} =
  ## frameos_nim_glue.c calls this right after an out-of-memory abort, before
  ## any other Nim runs. The HTTP the aborted call held goes back first, so
  ## the free memory the glue then weighs a restart on includes it; then the
  ## rest of what its skipped `finally`s owned (recoverAbortedRun). Returns
  ## how many JS interpreters were dropped, `jsBytes` what they still hold.
  # A render into the panel's buffer that aborted never reached its
  # `finally`: the next render must not find that buffer still lent.
  setPanelTarget(nil, 0)
  try:
    let http = releaseStrandedHttp()
    let js = recoverFromOomAbort()
    if jsBytes != nil: jsBytes[] = js.jsBytes.csize_t
    if httpReleased != nil: httpReleased[] = http.cint
    js.jsDropped.cint
  except Defect, CatchableError:
    -1

proc fos_nim_scene_awaited_impl(): bool {.exportc, cdecl.} =
  try:
    sceneAwaited()
  except Defect, CatchableError:
    true

proc fos_nim_scene_interval_impl(): cdouble {.exportc, cdecl.} =
  ## Refresh interval requested by the active interpreted scene, in seconds;
  ## 0 means "no opinion" (firmware falls back to its configured interval).
  try:
    sceneRefreshSeconds().cdouble
  except Defect as e:
    log("scene interval failed (defect): " & e.msg)
    0.cdouble
  except Exception as e:
    log("scene interval failed: " & e.msg)
    0.cdouble

proc fos_nim_next_sleep_impl(): cdouble {.exportc, cdecl.} =
  ## Sleep override set by the just-finished render (logic/nextSleepDuration);
  ## negative means "no override" and the interval logic applies.
  try:
    sceneNextSleepSeconds().cdouble
  except Defect as e:
    log("next sleep failed (defect): " & e.msg)
    -1.cdouble
  except Exception as e:
    log("next sleep failed: " & e.msg)
    -1.cdouble

proc fos_nim_render_requested_impl(): bool {.exportc, cdecl.} =
  ## True once when a scene event (e.g. dispatched "render") asked for a
  ## redraw; clears the flag.
  takeRenderRequested()

proc fos_nim_press_map_impl(boxes: ptr UncheckedArray[uint16]; taken: ptr UncheckedArray[uint8];
                            maxEntries: cint): cint {.exportc, cdecl.} =
  ## The press map after a render (embedded_runtime.panelPressMapNow) into the
  ## glue's arrays: `x0, y0, x1, y1` an entry in `boxes`, in `taken` 1 or 0,
  ## 2 on the frame's keyboard (taken, and never an edge swipe) and 3 for one
  ## element of a UI (taken, its own box: what a press lights at once).
  ## How many entries, -1 when it could not be made.
  try:
    var count = 0
    for entry in panelPressMapNow(maxEntries.int):
      boxes[4 * count] = uint16(clamp(entry.x0, 0, 0xFFFF))
      boxes[4 * count + 1] = uint16(clamp(entry.y0, 0, 0xFFFF))
      boxes[4 * count + 2] = uint16(clamp(entry.x1, 0, 0xFFFF))
      boxes[4 * count + 3] = uint16(clamp(entry.y1, 0, 0xFFFF))
      taken[count] = if entry.keys: 2'u8 elif entry.element: 3'u8 elif entry.taken: 1'u8 else: 0'u8
      count += 1
    count.cint
  except Exception:
    -1

proc fos_nim_idle_pending_impl(): bool {.exportc, cdecl.} =
  ## Whether a box that scrolls has rows to draw between frames
  ## (svg_frames.nim scrollLayersIdle).
  scrollLayersIdlePending()

proc fos_nim_idle_work_impl(): bool {.exportc, cdecl.} =
  ## One slice of that work, about 10 ms on an ESP32-S3 (48 rows of a
  ## 480-wide list); true when more is left.
  try:
    result = scrollLayersIdle(48)
  except Exception as e:
    log("idle work failed: " & e.msg)

proc fos_nim_tick_impl(): bool {.exportc, cdecl.} =
  ## Time passing for the dispatcher's input state (frameos/input_state.nim):
  ## a button held `longPressMs` is its `longPress` while it is still down, a
  ## short press whose double-press window closed a `press`. And for async JavaScript
  ## (docs/async-js.md): the answers components/frameos_nim/fos_js_io.c brought and the timers
  ## that are over settle their promises, and the code waiting on them runs
  ## to its next await; a scene that asks for a render gets one through
  ## frameos_nim_render_requested. True when something was delivered.
  try:
    result = tickInput()
  except Defect as e:
    log("input tick failed (defect): " & e.msg)
  except Exception as e:
    log("input tick failed: " & e.msg)
  try:
    if pumpJsAsync() > 0:
      result = true
      # What it dispatched (a `render`) is delivered now, not at the next tap.
      if drainSceneEvents():
        result = true
  except Defect as e:
    log("async pump failed (defect): " & e.msg)
  except Exception as e:
    log("async pump failed: " & e.msg)

proc fos_nim_next_async_ms_impl(): cint {.exportc, cdecl.} =
  ## How long the render task's idle wait may sleep before a JS timer is due
  ## (0: something is ready now), -1 when none is pending. An answer from the
  ## request task wakes the wait itself. A UI timing something (a key's light,
  ## a quick tap's press: ui/events.nim) is looked at every 50 ms, or its
  ## light would stay up to a whole slice (a second) past its moment. Held
  ## input the same, whoever holds it: the firmware knows of its own keys and
  ## glass (fos_buttons_busy, fos_touch_finger_down), and a key held over
  ## HTTP, the cloud or the console, or a Bluetooth mouse's button, got its
  ## `longPress` at the end of a slice, up to a second late. A box
  ## let go whose last picture is drawn has its next due now: the glide goes
  ## on render after render, as the drag under the finger did.
  const TimerSliceMs = 50
  try:
    var ms = nextJsAsyncMs()
    if uiGlideDue():
      ms = 0
    elif (ms < 0 or ms > TimerSliceMs) and (uiTimersPending() or inputWaitsOnTime()):
      ms = TimerSliceMs
    ms.cint
  except Exception:
    -1.cint

proc fos_nim_current_scene_id_impl(buf: ptr UncheckedArray[char]; bufLen: csize_t) {.exportc, cdecl.} =
  ## The id of the scene showing into `buf`, NUL-terminated and cut to fit:
  ## what a render pass asks every frame (fos_client.c), without the scene
  ## list fos_nim_scene_info_json_impl builds around it.
  if bufLen == 0:
    return
  var n = 0
  try:
    let id = currentSceneId()
    n = min(id.len, bufLen.int - 1)
    if n > 0:
      copyMem(buf, id[0].unsafeAddr, n)
  except CatchableError, Defect:
    n = 0
  buf[n] = '\0'

proc fos_nim_current_scene_name_impl(buf: ptr UncheckedArray[char]; bufLen: csize_t) {.exportc, cdecl.} =
  ## The name of the scene showing into `buf`, as fos_nim_current_scene_id_impl
  ## does the id: a render line's name without the shared scene info buffer,
  ## which another task may build again while the render task reads it.
  if bufLen == 0:
    return
  var n = 0
  try:
    let name = currentSceneName()
    n = min(name.len, bufLen.int - 1)
    if n > 0:
      copyMem(buf, name[0].unsafeAddr, n)
  except CatchableError, Defect:
    n = 0
  buf[n] = '\0'

proc fos_nim_scene_info_json_impl(): cstring {.exportc, cdecl.} =
  try:
    sceneInfoBuffer = sceneInfoJson()
  except Defect as e:
    log("scene info failed (defect): " & e.msg)
    sceneInfoBuffer = "{}"
  except Exception as e:
    log("scene info failed: " & e.msg)
    sceneInfoBuffer = "{}"
  sceneInfoBuffer.cstring

proc fos_nim_scene_state_json_impl(): cstring {.exportc, cdecl.} =
  try:
    sceneStateBuffer = sceneStateJson()
  except Defect as e:
    log("scene state failed (defect): " & e.msg)
    sceneStateBuffer = "{}"
  except Exception as e:
    log("scene state failed: " & e.msg)
    sceneStateBuffer = "{}"
  sceneStateBuffer.cstring

proc fos_nim_open_home_impl(): bool {.exportc, cdecl.} =
  try:
    result = openHome()
  except Exception as e:
    log("open home failed: " & e.msg)
    result = false

proc fos_nim_voice_screen_impl(): cstring {.exportc, cdecl.} =
  ## The voice key's screen digest (frameos/voice_screen.nim), for fos_voice.c
  ## to send its plane before the audio. Under the runtime lock (the glue's).
  try:
    voiceScreenBuffer = voiceScreenJson()
  except CatchableError, Defect:
    voiceScreenBuffer = "{}"
  voiceScreenBuffer.cstring

proc fos_nim_set_scene_impl(sceneId: cstring): bool {.exportc, cdecl.} =
  try:
    if sceneId == nil:
      return false
    result = selectScene($sceneId)
    recoverEmergencyReserve("scene switch")
  except Defect as e:
    log("set scene failed (defect): " & e.msg)
    GC_fullCollect()
    recoverEmergencyReserve("scene switch failure")
    result = false
  except Exception as e:
    log("set scene failed: " & e.msg)
    recoverEmergencyReserve("scene switch failure")
    result = false

proc fos_nim_scene_running_impl(sceneId: cstring): bool {.exportc, cdecl.} =
  try:
    result = not sceneId.isNil and sceneRunning($sceneId)
  except Exception:
    result = false

proc fos_nim_info_impl(): cstring {.exportc, cdecl.} =
  try:
    infoBuffer = &"nim {NimVersion} + pixie + quickjs, {frameWidth}x{frameHeight}, " &
                 &"scenes={sceneCount()}, renders={renderCount}, last={lastRenderMs} ms"
  except Defect, CatchableError:
    infoBuffer = "info unavailable"
  infoBuffer.cstring
