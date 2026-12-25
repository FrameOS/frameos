import frameos/utils/failing
import pixie
import pixie/fileformats/svg
import pixie/fileformats/jpeg as pixie_jpeg
import frameos/ui/display_list
from frameos/panel_shape import RoundInset
import base64
import json
import math
import os
import options
import sequtils
import strutils
import strformat
import uri
import frameos/events_gen

import frameos/spool
import frameos/channels
import frameos/utils/http_client
import frameos/utils/memory
import frameos/utils/font
import frameos/utils/decode_progress
import frameos/utils/exif
import frameos/utils/qr
import frameos/js_runtime/run_budget
import std/monotimes
# pixie.nim imports the fileformat modules without re-exporting them, so every
# format the streaming decode paths reach for has to be imported by name. Miss
# one and its `when compiles(...)` branch below quietly evaluates false — the
# format silently loses its file-backed decoder.
#
# png is unconditional: pngIsProvablyOpaque needs pngSignature, and it is
# compiled (and unit-tested) everywhere even though only embedded targets act
# on its answer.
import pixie/fileformats/png
# bmp too: decodeRestInto is compiled, and tested, everywhere.
import pixie/fileformats/bmp
when defined(frameosEmbedded):
  import pixie/blends
  import pixie/fileformats/jpeg
  when not defined(pixieNoPpm):
    # The ESP32 build drops the codec (embedded/esp32/build_nim.sh); importing
    # it here linked its streaming decoder back in.
    import pixie/fileformats/ppm
  import pixie/fileformats/webp
  import pixie/inflatestream
when not defined(frameosEmbedded) and not defined(frameosWasm):
  # No child processes on FreeRTOS or WebAssembly: the exiftool fallback is
  # compiled out and pixie does all decoding.
  import frameos/utils/process

const MaxImageDownloadBytes = 15 * 1024 * 1024
## The ceiling for a body decoded straight off the socket (a window of it
## in memory at a time): the photo library takes 250 MiB uploads.
const StreamedImageMaxBytes = 256 * 1024 * 1024
const MaxExifOutputBytes = 1024 * 1024
const ExifToolTimeoutMs = 10_000
const DisplayDecodeMaxEdge* = 2048
const DisplayDecodeMaxPixels* = DisplayDecodeMaxEdge * DisplayDecodeMaxEdge
const EmbeddedMaxRemoteSourceWidth = 800
when defined(frameosEmbedded):
  const EmbeddedSmallDecodeCopyBytes = 512 * 1024
  const EmbeddedMaxDirectDecodeCopyBytes = 2 * 1024 * 1024
  const EmbeddedMaxDirectPngBytes = 6 * 1024 * 1024
  const EmbeddedMaxDirectRgbaBytes = 5 * 1024 * 1024

proc scaleAndDrawImage*(targetImage: Image, srcImage: Image, scalingMode: string, offsetX: int = 0,
    offsetY: int = 0, blendMode: BlendMode = OverwriteBlend) {.raises: [PixieError].}

proc decodeOutputMaxPixels*(plain = false): int =
  ## Largest decoded-output pixel count the current memory headroom allows;
  ## 0 = unknown/unlimited. The output takes 4 bytes per pixel and shares
  ## the headroom with decode intermediates and the canvas. `plain`: a
  ## picture nothing is decoded into (New image, Resize image's,
  ## frameos.picture), which has no intermediates and may be as large as
  ## the block there is. Held to a decode's third, a picture the size of an
  ## 800x480 canvas came out smaller on an 8 MB board, and placing it was a
  ## stretch of every pixel: 1.4 s of a render that takes 0.1 (the reTerminal
  ## E1002, 2026-12-09).
  ## On an ESP32-class runtime a 0 from availableRenderBytes is nothing left
  ## under the reserve, not "unknown": the floor then. Read as unlimited, it
  ## let a JS app's 800x480 SVG ask for 1.5 MB with 1.1 MB free on the
  ## reTerminal E1002 (2026-11-16), an out-of-memory abort.
  ##
  ## No more than a third of what a decoder may plan for either: the preview
  ## of a board keeps the decoders' reserve out of the rest (memory.nim
  ## decodeHeadroomBytes), and a picture planned without it was then refused
  ## by its own decoder.
  const FloorPixels = 65_536
  let available = if plain: availableRenderBytes() else: min(availableRenderBytes(), decodeHeadroomBytes())
  if available <= 0:
    return if runsAsEmbedded(): FloorPixels else: 0
  max(FloorPixels, (if plain: available else: available div 3) div 4)

proc displayDecodeDimensions*(sourceWidth, sourceHeight: int,
    maxEdge = DisplayDecodeMaxEdge,
    maxPixels = DisplayDecodeMaxPixels, plain = false): tuple[width: int, height: int] =
  if sourceWidth <= 0 or sourceHeight <= 0:
    failPixie("Invalid image dimensions")

  var effectiveMaxPixels = maxPixels
  let budgetPixels = decodeOutputMaxPixels(plain)
  if budgetPixels > 0 and (effectiveMaxPixels <= 0 or budgetPixels < effectiveMaxPixels):
    effectiveMaxPixels = budgetPixels

  var scaleRatio = 1.0
  if maxEdge > 0:
    scaleRatio = min(scaleRatio, maxEdge.float / max(sourceWidth, sourceHeight).float)
  if effectiveMaxPixels > 0:
    let sourcePixels = sourceWidth.int64 * sourceHeight.int64
    if sourcePixels > effectiveMaxPixels.int64:
      scaleRatio = min(scaleRatio, sqrt(effectiveMaxPixels.float / sourcePixels.float))

  if scaleRatio >= 1.0:
    return (sourceWidth, sourceHeight)

  (
    max(1, floor(sourceWidth.float * scaleRatio).int),
    max(1, floor(sourceHeight.float * scaleRatio).int)
  )

proc displayDecodeDimensions*(dimensions: ImageDimensions,
    maxEdge = DisplayDecodeMaxEdge,
    maxPixels = DisplayDecodeMaxPixels): tuple[width: int, height: int] =
  displayDecodeDimensions(dimensions.width, dimensions.height, maxEdge, maxPixels)

proc scaledFitPlacement*(fit: ScaledDecodeFit): string =
  ## The scaleAndDrawImage placement equivalent to a decode-time fit.
  case fit
  of fitCover: "cover"
  of fitContain: "contain"
  of fitStretch: "stretch"
  of fitCenter: "center"
  of fitTopLeft: "top-left"
  of fitTopCenter: "top-center"
  of fitTopRight: "top-right"
  of fitCenterLeft: "center-left"
  of fitCenterRight: "center-right"
  of fitBottomLeft: "bottom-left"
  of fitBottomCenter: "bottom-center"
  of fitBottomRight: "bottom-right"

proc boundedRequestedDimensions*(width, height: int, plain = false): tuple[width: int, height: int] =
  ## A scene-requested raster size (an SVG's `width`/`height`, a plain
  ## canvas) held to the same ceiling as a decoded image: DisplayDecodeMaxEdge
  ## and the live decode budget. A JS app asking for a 20000x20000 canvas
  ## used to be an allocation failure — on the ESP32 an abort, not an error.
  ## `plain`: a picture nothing is decoded or rasterized into
  ## (decodeOutputMaxPixels).
  displayDecodeDimensions(max(1, width), max(1, height), plain = plain)

proc qrPicture*(code: string, size: float, perModule: bool, padding: int, dark, light: Color,
    alRad, moRad, moSep: float): Image =
  ## The QR Code app's picture (apps/data/qr, and frameos.qrImage): `code`
  ## at most `size` pixels a side, or `size` pixels a module with its quiet
  ## zone (`perModule`). Raises ValueError for a text too long for a code.
  let qr = qrEncode(code)
  let width = if perModule: size * (qr.size + padding * 2).float else: size
  # A scene-supplied size is bounded like any other requested raster.
  qr.qrImage(boundedRequestedDimensions(width.int, width.int).width, padding, dark = dark, light = light,
    alRad = alRad, moRad = moRad, moSep = moSep)

proc filledImage*(width, height: int, color: Color, opacity: float): Image =
  ## The New image app's picture, for the app and for `frameos.picture`:
  ## `width` x `height`, a size asked for and so held to the edge a decoded
  ## picture may have and to the memory there is (a failed allocation is the
  ## whole frame), filled with `color`, at `opacity` when that is not 1;
  ## clear at none.
  let (boundedWidth, boundedHeight) = boundedRequestedDimensions(width, height, plain = true)
  result = newImage(boundedWidth, boundedHeight)
  var fill = color
  if opacity != 1.0:
    fill.a = float32(opacity)
  if fill.a != 0:
    result.fill(fill)

proc rotatedImage*(image: Image, degrees: float): Image =
  ## The Rotate image app's picture, for the app and for `frameos.picture`:
  ## `image` turned about its middle, in a picture as large as the turned
  ## one needs.
  let angle = degToRad(degrees).float32
  # Near-integer trig values are snapped first: float32 noise at exact right
  # angles (sin(pi) ~ -8.7e-8) otherwise ceil()s a 180-degree bounding box one
  # pixel too wide.
  var cosAngle = abs(cos(angle))
  var sinAngle = abs(sin(angle))
  if abs(cosAngle - round(cosAngle)) < 1e-6: cosAngle = round(cosAngle)
  if abs(sinAngle - round(sinAngle)) < 1e-6: sinAngle = round(sinAngle)
  let newWidth = int(ceil(image.width.float32 * cosAngle + image.height.float32 * sinAngle))
  let newHeight = int(ceil(image.width.float32 * sinAngle + image.height.float32 * cosAngle))
  result = newImage(newWidth, newHeight)
  # To the middle of the new picture, turned, and back by the middle of the old one.
  result.draw(
    image,
    translate(vec2(newWidth.float32 / 2, newHeight.float32 / 2)) * rotate(angle) *
      translate(vec2(-image.width.float32 / 2, -image.height.float32 / 2)),
    OverwriteBlend)

proc svgRoot*(markup: string): SvgNode =
  ## SVG markup as the node tree pixie draws from, or nil when it does not
  ## parse. Parsed once, a tree can be drawn at any size (the degrade
  ## ladder's rungs) without reading the markup again.
  try:
    parseSvgNodes(markup)
  except CatchableError:
    nil

proc decodeSvgWithFallback*(root: SvgNode, width: int, height: int): Option[Image] =
  ## Rasterises an SVG into a new image of the given size; none when pixie
  ## cannot parse it. pixie fills gradient paints through a coverage mask and
  ## a paint image, sized to the decode budget in row strips (paintStripRows),
  ## so the budget is refreshed here: the render tick's value predates the JS
  ## runtimes and data this SVG was made from. No decode, so kept interpreters
  ## stay: a fill that does not fit lets them go itself (releaseRenderMemory),
  ## and a 10.3" panel lost one to a touch cursor every other render, 1.4 s.
  refreshDecodeBudget(forDecode = false)
  if root.isNil:
    return none(Image)
  try:
    return some(newImage(parseSvg(root, width, height, lateData = true)))
  except CatchableError:
    return none(Image)

proc decodeSvgWithFallback*(svg: string, width: int, height: int): Option[Image] =
  decodeSvgWithFallback(svgRoot(svg), width, height)

proc svgDecodeError*(root: SvgNode, width: int, height: int): string =
  ## Why `decodeSvgWithFallback` produced nothing — the parser's own message,
  ## so a JS app's broken markup (an unescaped '&', an unsupported tag) is
  ## reported instead of surfacing as an unexplained "No image provided".
  try:
    discard parseSvg(root, width, height)
    ""
  except CatchableError as e:
    e.msg

proc svgDecodeError*(svg: string, width: int, height: int): string =
  try:
    svgDecodeError(parseSvgNodes(svg), width, height)
  except CatchableError as e:
    e.msg

when defined(testing):
  var backgroundPaintsForTest* = 0
    ## How many owed scene backgrounds were painted (test_background_deferral.nim).

proc payBackground*(target: Image, color: Color) =
  ## A scene background that was owed (ExecutionContext.backgroundPending),
  ## painted.
  target.fill(color)
  when defined(testing):
    inc backgroundPaintsForTest

proc settleOwedBackground(parsed: Svg, target: Image, owed: var Option[Color]) =
  ## The scene background still owed on `target` (ExecutionContext's
  ## backgroundPending, handed over by takeOwedBackground): waived when the
  ## SVG's first paint covers the target opaquely — a full-canvas background
  ## rect, which overwrites every pixel anyway — painted otherwise. Settled
  ## either way.
  if owed.isNone:
    return
  if not parsed.coversOpaque(target.width, target.height):
    payBackground(target, owed.get())
  owed = none(Color)

proc renderSvgIntoTarget*(root: SvgNode, target: Image, owed: var Option[Color]): bool =
  ## Rasterizes an SVG straight into a buffer the caller already owns, rather
  ## than allocating one and blending it away afterwards. Returns false when
  ## this path does not apply, and the caller falls back to
  ## `decodeSvgWithFallback`.
  ##
  ## Compositing, not overwriting: the target may already have content, and a
  ## semi-transparent first path must blend with it rather than replace it —
  ## `renderInto` in the pixie fork is the half of that contract living there.
  ##
  ## The output already exists, so the whole headroom may hold the paint
  ## strips (refreshDecodeBudgetInto). This is the path the 13.3" Weather
  ## scene OOM-aborted on: a 1200x960 cell's gradient background used to cost
  ## a 9.2 MB mask+fill pair here, with no band fallback because an OOM abort
  ## is not a CatchableError.
  if root.isNil or target.isNil or target.width <= 0 or target.height <= 0:
    return false
  refreshDecodeBudgetInto()
  try:
    when defined(memProbe): memProbe("      svg parse BEFORE")
    # Drawn once and let go: a long path's commands are made when it is drawn
    # (pixie's `lateData`), not all of them before the first fill.
    let parsedSvg = parseSvg(root, target.width, target.height, lateData = true)
    when defined(memProbe): memProbe("      svg parse AFTER")
    settleOwedBackground(parsedSvg, target, owed)
    parsedSvg.renderInto(target)
    when defined(memProbe): memProbe("      svg raster AFTER")
    true
  except CatchableError:
    false

proc renderSvgIntoTarget*(root: SvgNode, target: Image): bool =
  var owed = none(Color)
  renderSvgIntoTarget(root, target, owed)

proc renderSvgIntoTarget*(svg: string, target: Image, owed: var Option[Color]): bool =
  renderSvgIntoTarget(svgRoot(svg), target, owed)

proc renderSvgIntoTarget*(svg: string, target: Image): bool =
  var owed = none(Color)
  renderSvgIntoTarget(svg, target, owed)

proc stretchedInto(target: Image, raster: Option[Image], source, what: string): bool =
  ## A rung of the degrade ladder: `raster`, at the size the budget allowed,
  ## stretched onto the whole target, and said.
  if raster.isNone:
    return false
  try:
    target.scaleAndDrawImage(raster.get(), "stretch", blendMode = NormalBlend)
  except PixieError:
    return false
  log(%*{
    "event": "render:degraded",
    "source": source,
    "width": raster.get().width,
    "height": raster.get().height,
    "targetWidth": target.width,
    "targetHeight": target.height,
    "headroomBytes": availableRenderHeadroomBytes(),
    "reason": what & " raster capped by the render budget",
  })
  true

proc degradeRungs(target: Image): seq[tuple[width, height: int]] =
  ## The ladder's rasters: the bounded size, then half and a quarter of it,
  ## each smaller than the target.
  let (rasterWidth, rasterHeight) = boundedRequestedDimensions(target.width, target.height)
  for divisor in [1, 2, 4]:
    let rung: tuple[width, height: int] = (max(1, rasterWidth div divisor), max(1, rasterHeight div divisor))
    if rung notin result and (rung.width < target.width or rung.height < target.height):
      result.add(rung)

proc renderSvgDegradedInto*(root: SvgNode, target: Image, rasterWidth, rasterHeight: int): bool =
  ## The SVG rung of the degrade ladder (decodeIntoTargetWithDegrade is the
  ## decoders'): rasterize at a size the budget allows, then stretch that onto
  ## the full-size target the canvas already is. The target costs nothing
  ## extra — it is the cell of the live canvas or the chain's scratch — so the
  ## only allocation is the small raster.
  ##
  ## Without this, a raster the budget had capped went to the node as-is, and
  ## a `render/image` placed with "center" drew it at that size: the E1004's
  ## Weather scene (2026-09-05) showed its hourly chart at 286x229 in the
  ## middle of a 1200x960 cell of black, because 2 MB of free PSRAM had an
  ## 848 KB largest block and the raster fell to the 65,536-pixel floor. Soft
  ## beats tiny, and the log line says which frames are soft.
  ##
  ## Composited, not overwritten, for the same reason renderSvgIntoTarget
  ## composites: the target may be the live canvas with content under it.
  if target.isNil or target.width <= 0 or target.height <= 0 or rasterWidth <= 0 or rasterHeight <= 0:
    return false
  if rasterWidth >= target.width and rasterHeight >= target.height:
    return false
  target.stretchedInto(decodeSvgWithFallback(root, rasterWidth, rasterHeight), "svg", "SVG")

proc renderSvgDegradedInto*(svg: string, target: Image, rasterWidth, rasterHeight: int): bool =
  renderSvgDegradedInto(svgRoot(svg), target, rasterWidth, rasterHeight)

proc renderSvgIntoTargetWithDegrade*(root: SvgNode, target: Image, owed: var Option[Color]): bool =
  ## An SVG drawn at the size of a buffer the caller already owns: painted
  ## straight into it (renderSvgIntoTarget), and only when pixie refuses that
  ## (a budget refusal inside a fill) down the degrade ladder — the bounded
  ## raster, then half and a quarter of it, each stretched onto the target.
  ## Nothing the size of the target is allocated on any rung. False when every
  ## rung failed, which is markup pixie cannot parse. `owed`: the scene
  ## background the target still owes (settleOwedBackground); a rung paints
  ## it before its raster, and it is settled when this returns true.
  if root.isNil:
    return false
  if renderSvgIntoTarget(root, target, owed):
    return true
  if owed.isSome:
    payBackground(target, owed.get())
    owed = none(Color)
  for rung in target.degradeRungs:
    if renderSvgDegradedInto(root, target, rung.width, rung.height):
      return true
  false

proc renderSvgIntoTargetWithDegrade*(svg: string, target: Image, owed: var Option[Color]): bool =
  renderSvgIntoTargetWithDegrade(svgRoot(svg), target, owed)

proc renderListIntoTarget*(list: DisplayList, target: Image, owed: var Option[Color]): bool =
  ## A UI's display list (ui/display_list.nim) drawn straight into a buffer the
  ## caller already owns, composited onto what is there, as an SVG is
  ## (renderSvgIntoTarget): the scene background still owed paid first unless
  ## the list's first paint covers the target opaquely. False when a fill was
  ## refused (the render budget).
  if list.isNil or target.isNil or target.width <= 0 or target.height <= 0:
    return false
  # A list decodes nothing (its pictures are decoded), so it lets go of
  # nothing either: where free memory stayed under RenderMemoryShortBytes (an
  # 8 MB board around an 800x480 desktop with a window) every frame emptied
  # the glyph and coverage caches for a decode that never came, and a window
  # drag drew its 27 glyphs again in 98 ms (the Advance 7.0", 2026-12-20). A
  # fill that is refused still lets go and tries again (imageFromJsx).
  refreshDecodeBudgetInto(forDecode = false)
  try:
    if owed.isSome:
      if not list.coversOpaque(target.width, target.height):
        payBackground(target, owed.get())
      owed = none(Color)
    list.renderInto(target)
    true
  except CatchableError:
    false

proc renderListIntoTarget*(list: DisplayList, target: Image): bool =
  var owed = none(Color)
  renderListIntoTarget(list, target, owed)

proc decodeListWithFallback*(list: DisplayList, width, height: int): Option[Image] =
  ## A UI's display list drawn into a new image of the given size.
  refreshDecodeBudget(forDecode = false)
  if list.isNil or width <= 0 or height <= 0:
    return none(Image)
  try:
    let image = newImage(width, height)
    list.renderInto(image)
    some(image)
  except CatchableError:
    none(Image)

proc renderListIntoTargetWithDegrade*(list: DisplayList, target: Image, owed: var Option[Color]): bool =
  ## renderListIntoTarget, and when a fill is refused down the degrade ladder
  ## as an SVG goes (renderSvgIntoTargetWithDegrade): drawn at a size the
  ## budget allows and stretched onto the target.
  if list.isNil:
    return false
  if renderListIntoTarget(list, target, owed):
    return true
  if owed.isSome:
    payBackground(target, owed.get())
    owed = none(Color)
  for rung in target.degradeRungs:
    if target.stretchedInto(decodeListWithFallback(list, rung.width, rung.height), "ui", "UI"):
      return true
  false

proc renderSvgIntoTargetWithDegrade*(svg: string, target: Image): bool =
  var owed = none(Color)
  renderSvgIntoTargetWithDegrade(svg, target, owed)

proc decodeImageWithFallback*(data: string): Image =
  decodeImage(data)

proc looksLikeSvg(data: string): bool =
  data.len > 5 and (data.startsWith("<?xml") or data.startsWith("<svg"))

proc decodeImageWithDisplayBounds*(data: var string,
    maxEdge = DisplayDecodeMaxEdge,
    maxPixels = DisplayDecodeMaxPixels): Image =
  # What is here decodes off the render's clock (run_budget.nim), as do the
  # decoders below that read memory or the card.
  let local = startLocalDecode()
  defer: endLocalDecode(local)
  refreshDecodeBudget()
  # SVG has no compressed-dimensions probe, but its DECLARED size is right
  # there in the document, and rasterizing at that size is an unbounded
  # allocation: a 1KB placeholder declaring 1024x1024 is a 4MB image, which on
  # a fragmented ESP32 heap was an unrecoverable OOM that aborted the render.
  # Parse for the declared size and bound it exactly like a raster decode —
  # it is being rasterized for this display either way.
  if looksLikeSvg(data):
    try:
      let root = parseSvgNodes(data)
      let parsed = parseSvg(root)
      if parsed.width > 0 and parsed.height > 0:
        let bounded = displayDecodeDimensions(
          ImageDimensions(width: parsed.width, height: parsed.height),
          maxEdge, maxPixels)
        let image = decodeSvgWithFallback(root, bounded.width, bounded.height)
        if image.isSome:
          data = ""
          return image.get()
    except CatchableError:
      discard # not actually decodable as SVG; the generic decoder gets to say so
  # Formats without a dimension prober decode unscaled below.
  var dimensions = ImageDimensions(width: 0, height: 0)
  try:
    dimensions = decodeImageDimensions(data)
  except PixieError:
    discard
  if dimensions.width > 0 and dimensions.height > 0:
    let target = displayDecodeDimensions(dimensions, maxEdge, maxPixels)
    if target.width != dimensions.width or target.height != dimensions.height:
      return decodeImageScaled(data, target.width, target.height)

  result = decodeImageWithFallback(data)
  data = ""

proc decodeRestInto*(data: pointer, len: int, target: Image, fit: ScaledDecodeFit,
    whole: proc(): Image): Image =
  ## The end of the ESP32's decodes into a target, for what is neither a JPEG
  ## nor a PNG: a BMP goes straight in, a row at a time, and any other format
  ## is decoded by `whole` and drawn in. The answer is the target, always:
  ## callers drop it and read the target, and a picture handed back in its
  ## place left them an empty one, black on a canvas without alpha (every BMP
  ## of a Winamp skin in the Mixtape sample). Not behind frameosEmbedded, so
  ## that a host's tests run it.
  if target.isNil or target.width <= 0 or target.height <= 0:
    return whole()
  if len > 14 and equalMem(data, bmpSignature.cstring, 2):
    decodeBmpScaledInto(data, len, target, fit)
  else:
    target.scaleAndDrawImage(whole(), scaledFitPlacement(fit))
  target

when defined(frameosEmbedded):
  proc copyImageBuffer(data: pointer, len: int): string =
    result = newString(len)
    if len > 0:
      copyMem(addr result[0], data, len)

  proc embeddedImageFormat(data: pointer, len: int): string =
    if data == nil or len <= 0:
      return "empty"
    if len > 8 and equalMem(data, pngSignature[0].unsafeAddr, 8):
      return "PNG"
    let bytes = cast[ptr UncheckedArray[uint8]](data)
    if len > 2 and bytes[0] == 0xFF'u8 and bytes[1] == 0xD8'u8:
      return "JPEG"
    if len > 2 and bytes[0] == 'B'.uint8 and bytes[1] == 'M'.uint8:
      return "BMP"
    if len > 2 and bytes[0] == 'P'.uint8 and bytes[1] == '6'.uint8:
      return "PPM"
    if len > 6 and bytes[0] == 'G'.uint8 and bytes[1] == 'I'.uint8 and bytes[2] == 'F'.uint8:
      return "GIF"
    if len > 12 and bytes[0] == 'R'.uint8 and bytes[1] == 'I'.uint8 and
        bytes[2] == 'F'.uint8 and bytes[3] == 'F'.uint8:
      return "WEBP"
    "unknown"

  proc guardEmbeddedDirectDecode(data: pointer, len: int, format: string) =
    let dimensions = decodeImageDimensions(data, len)
    let rgbaBytes = dimensions.width.int64 * dimensions.height.int64 * 4'i64
    if rgbaBytes > EmbeddedMaxDirectRgbaBytes:
      failPixie(&"Direct on-device {format} decode would allocate {rgbaBytes div 1024}K RGBA for {dimensions.width}x{dimensions.height}; using low-memory fallback")

  proc decodeImageWithFallback*(data: pointer, len: int): Image =
    if data == nil or len <= 0:
      failPixie("Unsupported image file format: empty response")
    let format = embeddedImageFormat(data, len)
    if len > 8 and equalMem(data, pngSignature[0].unsafeAddr, 8):
      if len > EmbeddedMaxDirectPngBytes:
        failPixie(&"Direct on-device PNG decode over {EmbeddedMaxDirectPngBytes div 1024}K needs the low-memory media proxy; fetched {len div 1024}K")
      guardEmbeddedDirectDecode(data, len, format)
      GC_fullCollect()
      return decodePng(data, len).convertToImage()
    if len > 14:
      let bytes = cast[ptr UncheckedArray[uint8]](data)
      if bytes[0] == 'B'.uint8 and bytes[1] == 'M'.uint8:
        guardEmbeddedDirectDecode(data, len, format)
        GC_fullCollect()
        return decodeDib(bytes[14].unsafeAddr, len - 14)
    if format in ["JPEG", "GIF"]:
      guardEmbeddedDirectDecode(data, len, format)
      if len <= EmbeddedMaxDirectDecodeCopyBytes:
        return decodeImageWithFallback(copyImageBuffer(data, len))
      failPixie(&"Direct on-device {format} decode needs a {len div 1024}K source copy; using low-memory fallback")
    if format == "WEBP":
      failPixie(&"Direct on-device decode for {format} images uses the low-memory media proxy")
    if len <= EmbeddedSmallDecodeCopyBytes:
      return decodeImageWithFallback(copyImageBuffer(data, len))
    failPixie(&"Direct on-device decode for {format} images over {EmbeddedSmallDecodeCopyBytes div 1024}K needs a low-memory decoder; fetched {len div 1024}K")

  proc decodeImageWithFallback*(data: pointer, len: int, target: Image,
      fit = fitCover): Image =
    if data == nil or len <= 0:
      failPixie("Unsupported image file format: empty response")
    let format = embeddedImageFormat(data, len)
    if format == "JPEG" and not target.isNil and target.width > 0 and target.height > 0:
      GC_fullCollect()
      when compiles(decodeJpegScaledInto(data, len, target, fit)):
        decodeJpegScaledInto(data, len, target, fit)
        return target
      else:
        if len <= EmbeddedMaxDirectDecodeCopyBytes:
          target.scaleAndDrawImage(decodeImageWithFallback(copyImageBuffer(data, len)), scaledFitPlacement(fit))
          return target
        failPixie(&"Direct on-device JPEG scaling is not available in this Pixie build; fetched {len div 1024}K")
    if format == "PNG" and not target.isNil and target.width > 0 and target.height > 0:
      if len > EmbeddedMaxDirectPngBytes:
        failPixie(&"Direct on-device PNG decode over {EmbeddedMaxDirectPngBytes div 1024}K needs the low-memory media proxy; fetched {len div 1024}K")
      GC_fullCollect()
      when compiles(decodePngScaledInto(data, len, target, fit)):
        # Streamed scanline decode: pixie's own decode budget guards the
        # peak (a row plus fixed overhead), so the full-RGBA guard would
        # only reject images this path never allocates whole.
        decodePngScaledInto(data, len, target, fit)
        return target
      else:
        guardEmbeddedDirectDecode(data, len, format)
        target.scaleAndDrawImage(decodeImageWithFallback(data, len), scaledFitPlacement(fit))
        return target
    decodeRestInto(data, len, target, fit, proc(): Image =
      decodeImageWithFallback(data, len))

  proc decodeImageWithFallback*(data: var string, target: Image,
      fit = fitCover): Image =
    if data.len <= 0:
      failPixie("Unsupported image file format: empty response")
    let format = embeddedImageFormat(data.cstring, data.len)
    if format == "JPEG" and not target.isNil and target.width > 0 and target.height > 0:
      GC_fullCollect()
      when compiles(decodeJpegScaledInto(data, target, fit)):
        decodeJpegScaledInto(data, target, fit)
        return target
      else:
        if data.len <= EmbeddedMaxDirectDecodeCopyBytes:
          target.scaleAndDrawImage(decodeImageWithFallback(data), scaledFitPlacement(fit))
          return target
        failPixie(&"Direct on-device JPEG scaling is not available in this Pixie build; fetched {data.len div 1024}K")
    if format == "PNG" and not target.isNil and target.width > 0 and target.height > 0:
      if data.len > EmbeddedMaxDirectPngBytes:
        failPixie(&"Direct on-device PNG decode over {EmbeddedMaxDirectPngBytes div 1024}K needs the low-memory media proxy; fetched {data.len div 1024}K")
      GC_fullCollect()
      when compiles(decodePngScaledInto(data, target, fit)):
        # Streamed scanline decode; see the pointer variant above
        decodePngScaledInto(data, target, fit)
        return target
      else:
        guardEmbeddedDirectDecode(data.cstring, data.len, format)
        target.scaleAndDrawImage(decodeImageWithFallback(data), scaledFitPlacement(fit))
        return target
    let source = data.addr # a var parameter cannot be captured
    decodeRestInto(data.cstring, data.len, target, fit, proc(): Image =
      decodeImageWithFallback(source[]))

  proc httpErrorDetail(response: BoundedHttpBufferResponse): string =
    if response.chunks.len == 0 or response.bodyLen <= 0:
      return ""
    let first = response.chunks[0]
    let copyLen = min(first.len, 512)
    var snippet = newString(copyLen)
    if copyLen > 0:
      copyMem(addr snippet[0], first.data, copyLen)
    if response.bodyLen > copyLen:
      snippet.add("...")
    ": " & snippet

when not defined(frameosEmbedded):
  proc decodeImageWithFallback*(data: var string, target: Image,
      fit = fitCover): Image =
    if not target.isNil and target.width > 0 and target.height > 0:
      return decodeImageScaledInto(data, target, fit)
    decodeImageWithFallback(data)

proc readImageWithFallback*(path: string): Image =
  readImage(path)

const ImageHeaderProbeBytes = 256 * 1024

proc probeImageFileHeader(path: string): string =
  ## Reads just enough of a file to determine its format and dimensions.
  var file: File
  if not file.open(path):
    failPixie("Cannot open image file: " & path)
  defer: file.close()
  let probeLen = min(getFileSize(path), ImageHeaderProbeBytes.int64).int
  result = newString(probeLen)
  if probeLen > 0:
    let got = file.readBuffer(addr result[0], probeLen)
    result.setLen(max(0, got))

proc isJpegHeader(data: string): bool =
  data.len > 2 and data[0] == '\xFF' and data[1] == '\xD8'

proc isPngHeader(data: string): bool =
  data.len > 8 and equalMem(data[0].unsafeAddr, pngSignature[0].unsafeAddr, 8)

proc pngIsProvablyOpaque*(header: string): bool =
  ## True when a PNG cannot carry transparency, which is what makes it safe to
  ## stream straight over a canvas: writing its pixels is then equivalent to
  ## compositing them, exactly as for a JPEG.
  ##
  ## Colour types 0 (greyscale) and 2 (truecolour) have no alpha channel. A
  ## tRNS chunk can still declare specific values transparent, so anything with
  ## one is disqualified — as is a file whose header did not fit the probe, on
  ## the principle that "not proven opaque" must read as "may have alpha".
  if not isPngHeader(header) or header.len < 26:
    return false
  let colorType = header[25].uint8
  if colorType != 0'u8 and colorType != 2'u8:
    return false
  # Walk the chunk list looking for tRNS. Reaching IDAT first proves there is
  # none: tRNS is required to precede the image data.
  var offset = 8
  while offset + 8 <= header.len:
    var length = 0'u32
    for i in 0 .. 3:
      length = (length shl 8) or header[offset + i].uint8.uint32
    let chunkType = header[offset + 4 ..< min(offset + 8, header.len)]
    if chunkType == "tRNS":
      return false
    if chunkType == "IDAT":
      return true
    if length > uint32(int32.high):
      return false
    offset += 12 + length.int # length + type + data + crc
  # Ran out of probed header before the image data started.
  false

proc isBmpHeader(data: string): bool =
  data.len > 2 and data[0] == 'B' and data[1] == 'M'

proc isPpmHeader(data: string): bool =
  ## P6 is the binary variant; P3 is ASCII and has no streaming decoder.
  data.len > 2 and data[0] == 'P' and data[1] == '6'

proc bmpIsProvablyOpaque*(header: string): bool =
  ## Same question as `pngIsProvablyOpaque`, for BMP: can this file carry
  ## transparency? If it cannot, streaming its pixels straight over a canvas is
  ## equivalent to compositing them.
  ##
  ## Bit depths up to 24 have no alpha channel at all. 32-bit BMPs usually
  ## carry an ignored padding byte rather than real alpha, but BI_ALPHABITFIELDS
  ## and the V4/V5 headers can declare a genuine alpha mask — and "usually" is
  ## not a basis for overwriting a canvas, so 32-bit is simply not proven. An
  ## RLE bitmap (BI_RLE8/4) may skip pixels, which pixie leaves transparent as
  ## Windows leaves them undrawn, so it is not proven either.
  if not isBmpHeader(header) or header.len < 34:
    return false
  var bitCount = 0
  for i in 0 .. 1: # DIB header offset 14 + 14 = bit count, little endian
    bitCount = bitCount or (header[28 + i].uint8.int shl (8 * i))
  var compression = 0
  for i in 0 .. 3:
    compression = compression or (header[30 + i].uint8.int shl (8 * i))
  # BI_RGB (0) carries no alpha mask and draws every pixel. BI_BITFIELDS (3)
  # and BI_ALPHABITFIELDS (6) can carry alpha; BI_RLE8/4 (1/2) can skip pixels.
  if compression != 0:
    return false
  bitCount in [1, 4, 8, 16, 24]

proc fileJpegSource(file: File): JpegSourceProc =
  result = proc(dst: pointer, maxBytes: int): int =
    try:
      file.readBuffer(dst, maxBytes)
    except IOError, OSError:
      0

proc fileRewind(file: File): JpegRewindProc =
  ## The file back at its first byte, for a progressive JPEG decoded in
  ## strips: a pass over the file per strip.
  result = proc(): bool {.gcsafe, raises: [].} =
    try:
      file.setFilePos(0)
      true
    except IOError, OSError:
      false

proc ensureFileReadBudget(path: string, fileSize: int64) =
  ## Refuses to buffer a whole compressed file when doing so would consume
  ## most of the remaining render memory.
  let available = availableRenderBytes()
  # On an ESP32-class runtime 0 is nothing left under the reserve, not
  # "unknown": a buffer there is an out-of-memory abort.
  if (available > 0 or runsAsEmbedded()) and fileSize > available.int64 div 2:
    failPixie("Image file " & path & " is " & $(fileSize div 1024) &
      "K; only " & $(available div 1024) &
      "K of render memory is available")

proc boundedDecodeDims*(srcWidth, srcHeight, boundWidth, boundHeight: int):
    tuple[width, height: int] =
  ## The smallest aspect-preserving size that still covers the bounds box —
  ## enough pixels for any placement into it — and never an upscale. Sources
  ## already inside the box come back unchanged.
  result = (srcWidth, srcHeight)
  if srcWidth <= 0 or srcHeight <= 0 or boundWidth <= 0 or boundHeight <= 0:
    return
  if srcWidth <= boundWidth or srcHeight <= boundHeight:
    # The cover scale would be >= 1 on at least one axis: nothing to shrink
    # without dropping below the consumer's useful resolution.
    return
  if srcWidth.int64 * boundHeight.int64 >= boundWidth.int64 * srcHeight.int64:
    # Height is the binding axis of the cover scale.
    result.height = boundHeight
    result.width = max(1, (
      (srcWidth.int64 * boundHeight.int64 + srcHeight.int64 - 1) div
      srcHeight.int64).int)
  else:
    result.width = boundWidth
    result.height = max(1, (
      (srcHeight.int64 * boundWidth.int64 + srcWidth.int64 - 1) div
      srcWidth.int64).int)

proc budgetedBoundedDims(srcWidth, srcHeight, boundWidth, boundHeight: int):
    tuple[width, height: int] =
  ## boundedDecodeDims within what a decoded picture may have now: covering a
  ## 1200x1600 panel with a 3:2 photo is a picture of 15 MB, which an 8 MB
  ## board asked for and ran out of memory (2026-12-16).
  let bounded = boundedDecodeDims(srcWidth, srcHeight, boundWidth, boundHeight)
  displayDecodeDimensions(bounded.width, bounded.height, maxEdge = 0, maxPixels = 0)

proc readImageWithDisplayBounds*(path: string,
    maxEdge = DisplayDecodeMaxEdge,
    maxPixels = DisplayDecodeMaxPixels,
    boundWidth = 0, boundHeight = 0): Image =
  ## `boundWidth` x `boundHeight`: a consumer's requestedBounds, which a JPEG
  ## is streamed down to (boundedDecodeDims); other formats keep the budget.
  let local = startLocalDecode()
  defer: endLocalDecode(local)
  refreshDecodeBudget()
  let fileSize = getFileSize(path)

  # JPEGs stream from disk through a small window, so neither the compressed
  # file nor full-size intermediates ever need to fit in memory.
  var header = probeImageFileHeader(path)
  if isJpegHeader(header):
    var dimensions: ImageDimensions
    var probed = true
    try:
      dimensions = decodeImageDimensions(header)
    except CatchableError:
      # Oversized metadata segments (rare) defeat the probe; fall through to
      # a buffered read below.
      probed = false
    if probed:
      header = ""
      if boundWidth > 0 and boundHeight > 0:
        let bounded = boundedDecodeDims(dimensions.width, dimensions.height,
          boundWidth, boundHeight)
        dimensions = ImageDimensions(width: bounded.width, height: bounded.height)
      let target = displayDecodeDimensions(dimensions, maxEdge, maxPixels)
      var file: File
      if not file.open(path):
        failPixie("Cannot open image file: " & path)
      try:
        return decodeJpegStreamScaled(
          fileJpegSource(file), fileSize.int, target.width, target.height,
          rewind = fileRewind(file))
      except PixieError:
        # What the stream decoder refuses retries buffered below (bounded by
        # the file-read budget and pixie's decode budget).
        discard
      finally:
        file.close()

  header = ""
  ensureFileReadBudget(path, fileSize)
  var data = readFile(path)
  decodeImageWithDisplayBounds(data, maxEdge, maxPixels)

proc scalingModeToFit(scalingMode: string): Option[ScaledDecodeFit] =
  case scalingMode
  of "cover": some(fitCover)
  of "contain": some(fitContain)
  of "stretch": some(fitStretch)
  # 1:1 in the middle, or pinned to an edge or a corner: a photo larger than
  # the frame decodes only the window that shows (pixie's OneToOneFits), not
  # the whole of it.
  of "center": some(fitCenter)
  of "top-left": some(fitTopLeft)
  of "top-center": some(fitTopCenter)
  of "top-right": some(fitTopRight)
  of "center-left": some(fitCenterLeft)
  of "center-right": some(fitCenterRight)
  of "bottom-left": some(fitBottomLeft)
  of "bottom-center": some(fitBottomCenter)
  of "bottom-right": some(fitBottomRight)
  else: none(ScaledDecodeFit)

proc decodeIntoTargetWithDegrade*(target: Image, fit: ScaledDecodeFit,
    decode: proc(dst: Image)): Image =
  ## Runs an into-target decode; when the decoder's plan check refuses for
  ## lack of memory ("over the … memory budget"), retries the same decode at
  ## reduced resolution into a temporary image and upscales the result onto
  ## the target. A blurrier render always beats an error frame — the budget
  ## refusal is a planning answer, so degrading the plan is the fix, not
  ## surfacing the message. Non-budget errors pass through untouched.
  try:
    decode(target)
    return target
  except PixieError as refusal:
    if not refusal.msg.contains("memory budget"):
      raise
    if fit in OneToOneFits:
      # Center and the anchored fits are 1:1: the same decode into a
      # half-size image would show less of the photo, and stretching it back
      # would zoom in. Their plan is the target-sized window cover plans too,
      # so a refusal goes to the caller's fallback rather than to a picture
      # framed wrong.
      raise
    let refusalMsg = refusal.msg
    # Halving the target quarters the plan's channel buffers; two rungs cover
    # everything short of a heap that cannot hold even a quarter-res frame.
    for divisor in [2, 4]:
      let tempWidth = max(1, target.width div divisor)
      let tempHeight = max(1, target.height div divisor)
      # In the target's own format: a rung into a 565 canvas holds 2 bytes a
      # pixel, not the 4 of an RGBX copy it would only be packed back from.
      let tempBytes =
        if target.format == pfGray4: ((tempWidth + 1) div 2) * tempHeight
        else: tempWidth * tempHeight * target.bytesPerPixel
      # An allocation the heap cannot satisfy is not a catchable failure on
      # an ESP32: the runtime longjmp-aborts the whole render and leaks every
      # interpreter mid-call (the preview under a simulated ceiling refuses
      # the same way). Ask first, and on an ESP32-class runtime a 0 from the
      # largest-block answer is no room, never "unknown": read as unknown it
      # let the half-res rung of a 1184x1450 photo ask for 1.7 MB in RGBX with
      # 1.4 MB free in blocks of 750 KB on a reTerminal E1004, three aborts in
      # a row and a restart (2026-11-16). What a render can rebuild goes
      # before a rung is given up (roomForImage), and the interpreters that
      # hold a UI's handlers too: a picture nobody can press beats an abort.
      if not roomForImage(tempBytes) and
          not (runsAsEmbedded() and releaseRenderMemory() and roomForImage(tempBytes)):
        continue
      var temp: Image
      try:
        temp = newImageLike(target, tempWidth, tempHeight)
      except CatchableError:
        continue
      # The temp allocation itself changed the heap; re-plan against it.
      refreshDecodeBudgetInto()
      try:
        decode(temp)
        # temp shares the target's aspect and the fit was applied during the
        # decode, so the upscale is a pure stretch.
        target.scaleAndDrawImage(temp, "stretch")
        refreshDecodeBudgetInto()
        # A degraded render is silent on the panel — it only looks soft — so
        # say so in the log: a frame that "used to be sharp" is otherwise
        # undiagnosable from the cloud (seen on a 13.3" whose heap had been
        # leaked by an OOM abort: every render quietly fell to this rung).
        log(%*{
          "event": "render:degraded",
          "divisor": divisor,
          "width": temp.width,
          "height": temp.height,
          "targetWidth": target.width,
          "targetHeight": target.height,
          "headroomBytes": availableRenderHeadroomBytes(),
          "reason": refusalMsg,
        })
        return target
      except PixieError as retryRefusal:
        if not retryRefusal.msg.contains("memory budget"):
          raise
        continue
    failPixie(refusalMsg)

proc streamDecodeInto*(format: string, source: JpegSourceProc, totalLen: int,
    target: Image, fit: ScaledDecodeFit, rewind: proc(),
    collectBeforeDecode = false, seekable = false): bool =
  ## The format dispatch shared by every sequential-source decode into a
  ## target: an SD-card file (readImageIntoTarget), a download spilled to
  ## storage (decodeSpilledImageInto) and the HTTP socket itself
  ## (downloadImageStreamingInto). `format` is the sniffed name — "JPEG",
  ## "PNG", "BMP", "PPM" or "WEBP". JPEG, PNG and WebP run under the degrade
  ## ladder, with `rewind` putting the source back at byte 0 before every
  ## rung; BMP and PPM decode once. `collectBeforeDecode` runs a GC cycle
  ## right before each decode so the plan check sees the heap it will
  ## allocate from (the download paths want that; the SD path never did).
  ## `seekable` lets the decoder itself rewind the source, as often as it
  ## needs: a progressive JPEG too big for the budget to hold whole is read
  ## in strips, a pass over the source each. True for a file; a socket is
  ## not, and a progressive JPEG it cannot hold whole raises (non-budget)
  ## for the caller to buffer.
  ##
  ## Returns false when the format has no streaming decoder in this build,
  ## or when a JPEG's length is unknown (its reader needs the exact count):
  ## the caller picks its own fallback. Decoder errors propagate as
  ## PixieError untouched, and each caller applies its own policy — the SD
  ## and socket paths retry buffered, the spilled path lets them surface.
  if target.isNil or target.width <= 0 or target.height <= 0:
    return false
  proc restart() =
    rewind()
    if collectBeforeDecode:
      GC_fullCollect()
  case format
  of "JPEG":
    if totalLen <= 0:
      return false
    when compiles(decodeJpegStreamScaledInto(source, totalLen, target, fit, nil)):
      let seek: JpegRewindProc =
        if seekable:
          proc(): bool {.gcsafe, raises: [].} =
            try:
              {.cast(gcsafe).}:
                rewind()
              true
            except:
              false
        else:
          nil
      # Budget refusals degrade to a reduced-resolution decode inside the
      # ladder; a progressive JPEG an unseekable source cannot carry raises.
      discard decodeIntoTargetWithDegrade(target, fit, proc(dst: Image) =
        restart()
        decodeJpegStreamScaledInto(source, totalLen, dst, fit, seek))
      return true
  of "PNG":
    when compiles(decodePngStreamScaledInto(source, totalLen, target, fit)):
      # Row-streamed: the compressed body is read incrementally and never
      # held whole, so this needs a fixed inflate window plus a row, not a
      # block the size of the file. Interlaced and 16-bit PNGs raise here.
      discard decodeIntoTargetWithDegrade(target, fit, proc(dst: Image) =
        restart()
        decodePngStreamScaledInto(source, totalLen, dst, fit))
      return true
  of "BMP":
    when compiles(decodeBmpStreamScaledInto(source, totalLen, target, fit)):
      # Uncompressed fixed-stride rows: one source row in RAM at a time, and
      # rows outside the fitted rect are skipped without being converted.
      # An RLE bitmap is read on a row at a time too.
      restart()
      decodeBmpStreamScaledInto(source, totalLen, target, fit)
      return true
  of "PPM":
    when compiles(decodePpmStreamScaledInto(source, totalLen, target, fit)):
      # P6 only — ASCII P3 raises.
      restart()
      decodePpmStreamScaledInto(source, totalLen, target, fit)
      return true
  of "WEBP":
    when compiles(decodeWebpStreamScaledInto(source, totalLen, target, fit)):
      # A WebP bitstream cannot be windowed (VP8 partitions interleave
      # macroblock rows; VP8L's LZ77 window is the whole image), so pixie
      # holds the compressed body — budget-checked, refusing catchably —
      # while the full-size RGBA intermediate still never exists.
      discard decodeIntoTargetWithDegrade(target, fit, proc(dst: Image) =
        restart()
        decodeWebpStreamScaledInto(source, totalLen, dst, fit))
      return true
  else:
    discard
  false

proc isDecodeFit*(scalingMode: string): bool =
  ## A placement a decode goes straight into its target under: cover, contain,
  ## stretch, and 1:1 in the middle or at an edge or a corner.
  scalingModeToFit(scalingMode).isSome

proc readImageIntoTarget*(path: string, target: Image, scalingMode: string): bool =
  ## Decodes an image file directly into an existing target image (usually
  ## the render canvas) with aspect-correct fit, keeping peak memory at the
  ## decode intermediates only. Returns false when this fast path does not
  ## apply (unsupported scaling mode or format); raises catchable errors for
  ## unreadable or over-budget files.
  if target.isNil or target.width <= 0 or target.height <= 0:
    return false
  let fitOption = scalingModeToFit(scalingMode)
  if fitOption.isNone:
    return false
  let fit = fitOption.get()
  let local = startLocalDecode()
  defer: endLocalDecode(local)

  # Into-target decode: the output is the pre-allocated canvas, so the
  # decode plan may use the whole headroom (see refreshDecodeBudgetInto).
  refreshDecodeBudgetInto()
  let fileSize = getFileSize(path)
  var header = probeImageFileHeader(path)

  # Both streaming decoders write decoded pixels straight over the canvas, so
  # they are only equivalent to compositing when the source cannot be
  # transparent. A JPEG never is, and a PNG whose header proves it has no alpha
  # is not either.
  #
  # PNG streaming is embedded-only, and deliberately so. What it buys is not
  # speed but the absence of one big contiguous allocation: the buffered path
  # needs the whole compressed body in a single block, which is what fails on a
  # fragmented ESP32 heap ("Image file … is 1450K; only 1024K of render memory
  # is available") while several MB sit free in smaller pieces. A host never
  # hits that. What it COSTS is sampling: the streaming decoder picks nearest
  # source pixels while scaleAndDrawImage asks pixie for a smooth scale. On
  # embedded that is no change at all — scaleAndDrawImage already routes
  # through drawScaledNearest there — but on a host it would visibly degrade
  # every scaled PNG, and diverge interpreted scenes (which get a decode
  # target) from compiled ones (which do not).
  let jpeg = isJpegHeader(header)
  var streamablePng = false
  var streamableBmp = false
  var streamablePpm = false
  when defined(frameosEmbedded):
    streamablePng = not jpeg and pngIsProvablyOpaque(header)
    # BMP and PPM already stream in `decodeSpilledImageInto` — a download too
    # big for PSRAM has streamed from storage since Aug 2026. A file on the SD
    # card is the same problem with the same answer, and until now it did not
    # get it: an 800x480 24-bit BMP is 1.1MB of file for a 1.5MB image, and
    # `ensureFileReadBudget` refused to buffer it ("only 1952K of render memory
    # is available") on a frame that could render it perfectly well a row at a
    # time. Every BMP on the Waveshare demo card is one of these.
    streamableBmp = not jpeg and bmpIsProvablyOpaque(header)
    # PPM P6 has no alpha channel at all, so there is nothing to prove.
    when not defined(pixieNoPpm):
      streamablePpm = not jpeg and isPpmHeader(header)
  let format =
    if jpeg: "JPEG"
    elif streamablePng: "PNG"
    elif streamableBmp: "BMP"
    elif streamablePpm: "PPM"
    else: ""
  if format.len == 0:
    return false
  header = ""

  var file: File
  if not file.open(path):
    failPixie("Cannot open image file: " & path)
  try:
    # A budget refusal degrades to a reduced-resolution decode inside the
    # ladder; only non-budget errors reach the buffered retry below.
    if streamDecodeInto(format, fileJpegSource(file), fileSize.int, target, fit,
        proc() = file.setFilePos(0), seekable = true):
      return true
  except PixieError:
    # Interlaced/16-bit PNGs cannot stream; retry buffered below.
    discard
  finally:
    file.close()

  ensureFileReadBudget(path, fileSize)
  var data = readFile(path)
  discard decodeImageScaledInto(data, target, fit)
  true

proc dataUrlBytes*(dataUrl: string): string =
  ## The bytes a `data:` URL carries, base64 or percent-encoded.
  if not dataUrl.startsWith("data:"):
    failValue("Invalid data URL.")
  let commaIndex = dataUrl.find(',')
  if commaIndex == -1:
    failValue("Invalid data URL.")
  let header = dataUrl[5 ..< commaIndex]
  let dataBody = dataUrl[commaIndex + 1 .. ^1]
  let headerParts = if header.len > 0: header.split(';') else: @[""]
  if headerParts.anyIt(it == "base64"):
    dataBody.decode
  else:
    decodeUrl(dataBody)

proc decodeDataUrlBytes(decodedData: var string): Image =
  # SVG has no dimensions probe; everything else decodes bounded.
  if looksLikeSvg(decodedData):
    return decodeImageWithFallback(decodedData)
  return decodeImageWithDisplayBounds(decodedData)

proc decodeDataUrl*(dataUrl: string): Image =
  var decodedData = dataUrlBytes(dataUrl)
  decodeDataUrlBytes(decodedData)

when not defined(frameosEmbedded):
  proc decodeDataUrlWithData(dataUrl: string): tuple[image: Image, data: string] =
    ## A data URL decoded on a host, with the bytes it carried: the `data`
    ## half of a download is what saveAsset writes, so an app that got its
    ## image as base64 (OpenAI's b64_json) saves it like a downloaded one.
    ## Embedded keeps returning no bytes, as its streaming downloads do.
    let data = dataUrlBytes(dataUrl)
    var decodeCopy = data
    (decodeDataUrlBytes(decodeCopy), data)

proc decodeDataUrlInto*(dataUrl: string, target: Image, fit = fitCover): Image =
  var decodedData = dataUrlBytes(dataUrl)
  if not target.isNil and decodedData.len > 0:
    return decodeImageWithFallback(decodedData, target, fit)
  return decodeImageWithFallback(decodedData)

proc upsertQueryParam(query, key, value: string): string =
  var parts = if query.len > 0: query.split('&') else: @[]
  var updated = false
  for part in parts.mitems:
    let equals = part.find('=')
    let partKey = if equals >= 0: part[0 ..< equals] else: part
    if partKey == key:
      part = encodeUrl(key) & "=" & encodeUrl(value)
      updated = true
  if not updated:
    parts.add(encodeUrl(key) & "=" & encodeUrl(value))
  parts.join("&")

proc hasQueryParam(query, key: string): bool =
  for part in query.split('&'):
    let equals = part.find('=')
    let partKey = if equals >= 0: part[0 ..< equals] else: part
    if partKey == key:
      return true
  false

# RULE: NEVER route frame image downloads through a backend/image proxy, and
# don't reach for host-side resize params as the fix either. Frames render
# independently, from the original source. When a source serves images too
# large for on-device decode, THE fix is better streaming on-device
# (incremental inflate + row-by-row unfilter/scale into the target, so a
# multi-MB PNG needs its compressed body plus a few rows — not a full-size
# RGBA buffer). Proxies are for in-browser previews only. The unsplash
# rewrite below predates this rule and stays as-is.
type DecodeTargetProc* = proc(sourceWidth, sourceHeight: int): Image
  ## Makes the image a download decodes into once the source's size is
  ## known: its dimensions as shown (EXIF orientation applied), or 0 x 0 when
  ## the start of the body did not say. nil when there is no room for it.

const NoRoomForPicture* = "no room for the picture within the memory budget"
  ## What a DecodeTargetProc's nil becomes. "memory budget" in it: the
  ## streamed download hands that on instead of retrying buffered.

const SourceProbeBytes* = 16 * 1024
  ## How much of a body is read for its dimensions before a decode: the
  ## stream replays this much (http_client's HttpBodyStreamReplayBytes).

proc probeSourceTarget*(head: string, targetFor: DecodeTargetProc): Image =
  ## The target for a body whose first bytes are `head`: sized by the
  ## caller from the source's dimensions, when those bytes say them (a
  ## JPEG's frame header can sit behind a large EXIF block). Raises when
  ## the caller has no room for it. The device's sized downloads call it
  ## (downloadImageWithDataSizedBy); out here for its tests.
  var width, height = 0
  try:
    let dims = decodeImageDimensions(head)
    width = dims.width
    height = dims.height
  except PixieError:
    discard
  result = targetFor(width, height)
  if result.isNil:
    failPixie(NoRoomForPicture)

proc embeddedSizedRemoteImageUrl*(url: string, width, height: int): string

proc embeddedSizedRemoteImageUrl*(url: string, target: Image): string =
  if target.isNil:
    return url
  embeddedSizedRemoteImageUrl(url, target.width, target.height)

proc embeddedSizedRemoteImageUrl*(url: string, width, height: int): string =
  ## A remote image service that resizes on request (Unsplash's imgix) asked
  ## for the size the frame will show: `width` x `height`. The URL is cut
  ## at its `?` and `#` by hand: std/uri's parser and printer were 1.8 KB of
  ## the ESP32 image for this one host.
  if width <= 0 or height <= 0:
    return url
  let schemeEnd = url.find("://")
  if schemeEnd <= 0 or url[0 ..< schemeEnd] notin ["http", "https"]:
    return url
  let
    authorityStart = schemeEnd + 3
    fragmentAt = url.find('#', authorityStart)
    beforeFragment = if fragmentAt >= 0: fragmentAt else: url.len
    queryAt = url.find('?', authorityStart, beforeFragment - 1)
    beforeQuery = if queryAt >= 0: queryAt else: beforeFragment
  var authorityEnd = beforeQuery
  let pathAt = url.find('/', authorityStart, beforeQuery - 1)
  if pathAt >= 0:
    authorityEnd = pathAt
  var host = url[authorityStart ..< authorityEnd]
  let userAt = host.rfind('@')
  if userAt >= 0:
    host = host[userAt + 1 .. ^1]
  let portAt = host.find(':')
  if portAt >= 0:
    host = host[0 ..< portAt]

  case host.toLowerAscii()
  of "images.unsplash.com":
    let requestedWidth = min(width, EmbeddedMaxRemoteSourceWidth)
    let requestedHeight = min(height, EmbeddedMaxRemoteSourceWidth)
    var query = if queryAt >= 0: url[queryAt + 1 ..< beforeFragment] else: ""
    query = upsertQueryParam(query, "w", $requestedWidth)
    query = upsertQueryParam(query, "h", $requestedHeight)
    query = upsertQueryParam(query, "fit", "crop")
    # An author's explicit format choice stands.
    if not hasQueryParam(query, "fm") and not hasQueryParam(query, "auto"):
      # To a frame's User-Agent imgix answers auto=format with a progressive
      # JPEG, a quarter of the bytes of the PNG the 8 MB boards used to ask
      # for instead. Its coefficients used to need the whole image resident
      # (3 bytes a pixel), which those boards could not hold next to their
      # canvas; the decoder now reads them in strips of whatever the budget
      # holds (jpeg.nim in the pixie fork), so every board takes the JPEG.
      query = upsertQueryParam(query, "auto", "format")
    return url[0 ..< beforeQuery] & "?" & query & url[beforeFragment .. ^1]
  else:
    return url

proc decodeImageBounded*(content: string, boundWidth, boundHeight: int): Image =
  ## Decodes with at most the useful resolution for a (boundWidth,
  ## boundHeight) consumer: cover-scaled, aspect-preserved, never upscaled.
  ## The requestedBounds floor read — the caller has no target to offer, only
  ## an upper limit on what resolution can matter downstream.
  if looksLikeSvg(content):
    return decodeImageWithFallback(content)
  let local = startLocalDecode()
  defer: endLocalDecode(local)
  let dims = decodeImageDimensions(content)
  let target = budgetedBoundedDims(dims.width, dims.height, boundWidth, boundHeight)
  if target.width >= dims.width and target.height >= dims.height:
    var native = content
    return decodeImageWithDisplayBounds(native, maxEdge = 0, maxPixels = 0)
  let image = newImage(target.width, target.height)
  # Same-aspect dimensions make stretch a pure scale (within a pixel of
  # rounding); the box-filtered scaled decoders keep it clean.
  discard decodeImageScaledInto(content, image, fitStretch)
  image

when defined(frameosEmbedded):
  proc decodeSpilledImageInto(path: string, totalLen: int, target: Image,
      fit: ScaledDecodeFit): Image =
    ## Decodes an image whose HTTP body was spilled to storage (SD/SPIFFS)
    ## because PSRAM could not buffer it. JPEGs and PNGs stream from the file
    ## through pixie's windowed decoders — neither the compressed body nor a
    ## full-size RGBA intermediate ever lives in RAM. Formats without a
    ## file-backed streaming decoder fail with a clear error: buffering the
    ## file back would recreate the OOM the spill just avoided.
    var file: File
    if not file.open(path):
      failPixie("Cannot open spilled image file: " & path)
    defer: file.close()
    var header = newString(64)
    let got = file.readBuffer(addr header[0], header.len)
    header.setLen(max(0, got))
    let format = embeddedImageFormat(header.cstring, header.len)
    # Errors surface rather than retrying buffered: interlaced/16-bit PNGs
    # and ASCII PPMs raise out of the streaming decoders, and the
    # buffered retry other paths use is exactly the allocation that could
    # not be made. Budget refusals degrade to a reduced-resolution decode
    # instead. A progressive JPEG reads the file once per strip.
    if streamDecodeInto(format, fileJpegSource(file), totalLen, target, fit,
        proc() = file.setFilePos(0), collectBeforeDecode = true,
        seekable = true):
      return target
    failPixie(&"Spilled {format} download ({totalLen div 1024}K) has no file-backed streaming decoder")

  proc decodeImageChunks(chunks: seq[HttpBodyChunk], totalLen: int,
      target: Image, fit: ScaledDecodeFit): Image =
    ## Decodes an image whose bytes arrived in multiple download chunks.
    ## PNGs stream straight from the chunks as inflate segments — no
    ## contiguous copy of the file is ever assembled; other formats
    ## coalesce into one buffer first.
    let first = chunks[0]
    if first.len > 8 and equalMem(first.data, pngSignature[0].unsafeAddr, 8) and
        not target.isNil and target.width > 0 and target.height > 0:
      GC_fullCollect()
      when compiles(decodePngScaledInto([InflateSegment()], target, fit)):
        var segments = newSeq[InflateSegment](chunks.len)
        for i, chunk in chunks:
          segments[i] = InflateSegment(
            data: cast[ptr UncheckedArray[uint8]](chunk.data), len: chunk.len)
        decodePngScaledInto(segments, target, fit)
        return target
    var data = newString(totalLen)
    var pos = 0
    for chunk in chunks:
      if chunk.len > 0:
        copyMem(addr data[pos], chunk.data, chunk.len)
        pos += chunk.len
    if not target.isNil and target.width > 0 and target.height > 0:
      return decodeImageWithFallback(data, target, fit)
    decodeImageWithFallback(data)

  proc decodeBodyBounded(data: pointer, len: int,
      boundWidth, boundHeight: int): Image =
    ## A contiguous body with no target: its dimensions probed, and decoded
    ## straight into a picture of them when the source is larger than what is
    ## useful (`boundWidth` x `boundHeight`, 0: any size is) or than memory
    ## has room for, natively when it is not (or when the probe cannot say).
    var
      dims: ImageDimensions
      probed = true
    try:
      dims = decodeImageDimensions(data, len)
    except CatchableError:
      probed = false
    if probed:
      let bounded = budgetedBoundedDims(dims.width, dims.height, boundWidth, boundHeight)
      if bounded.width < dims.width or bounded.height < dims.height or
          dims.width * dims.height * 4 > EmbeddedMaxDirectRgbaBytes:
        let target = newImage(bounded.width, bounded.height)
        return decodeImageWithFallback(data, len, target, fitStretch)
    decodeImageWithFallback(data, len)

  proc monoMs(): int64 =
    getMonoTime().ticks div 1_000_000

  var lastStreamCut = false
    ## The last downloadImageStreamingInto handed over because the network
    ## cut its body short (HttpBodyStream.interrupted in http_client.nim).

  proc downloadImageStreamingInto(url: string, maxBytes: int, target: var Image,
      headers: seq[SimpleHttpHeader], fit: ScaledDecodeFit,
      targetFor: DecodeTargetProc = nil): bool =
    ## Decodes a remote JPEG/PNG (BMP/PPM/WebP too) straight off the socket
    ## into `target` — no copy of the compressed body ever lives in PSRAM or
    ## on flash. Returns false when this fetch should go through the
    ## buffered path instead (error status, unknown length, format without
    ## a stream decoder, a decoder refusal such as a progressive JPEG, or a
    ## transport/status failure while re-reading the body), which then
    ## re-requests the URL and produces the same errors it always did. No
    ## IOError leaves here: a transport problem is the buffered path's to
    ## report, exactly as it was before streaming existed.
    ##
    ## Why: the buffered fetch holds the whole body before decoding. On a
    ## board whose canvas already owns most of its PSRAM (8 MB reTerminal
    ## E1004, 1200x1600) that meant every 1-2 MB gallery image spilled to a
    ## /state partition with a few hundred KB free and failed. Budget
    ## refusals still degrade to a reduced-resolution decode; the ladder's
    ## retries rewind the stream, which replays the retained start of the
    ## body when the refusal came from the header (the usual case) and
    ## reopens the request otherwise.
    ##
    ## Without a target, `targetFor` makes one once the start of the body has
    ## said how big the picture is (fetchImage's kept pictures).
    if targetFor.isNil and (target.isNil or target.width <= 0 or target.height <= 0):
      return false
    lastStreamCut = false
    var stream: HttpBodyStream
    try:
      # Within what is left of the render deadline, like every buffered
      # request (boundedRequestBuffer).
      stream = openHttpBodyStream(url, headers = headers,
        timeoutMs = capToRenderDeadline(DefaultFetchTimeoutMs))
    except IOError:
      # Transport failure: let the buffered path report it the usual way.
      return false
    defer: stream.closeHttpBodyStream()
    if stream.httpBodyStreamFailed:
      return false
    # `maxBytes` bounds what the BUFFERED path may hold; a streamed decode
    # holds a window of the body, whatever its length, so a photographer's
    # 14 MB camera JPEG decodes here on a board whose buffered ceiling is
    # 6 MB. Handing it over on size (as this once did) sent it to the
    # buffered fetch, which refused it with "response too large". Only a
    # body past any plausible photo is left to that path and its error.
    if stream.contentLength > StreamedImageMaxBytes:
      return false
    var format = "unknown"
    var totalLen = 0
    try:
      let header = stream.peekHttpBodyStream(64)
      format = embeddedImageFormat(header.cstring, header.len)
      totalLen = if stream.contentLength > 0: stream.contentLength.int else: 0
      if target.isNil:
        # Still unread, so the decode below starts from byte 0.
        target = probeSourceTarget(stream.peekHttpBodyStream(SourceProbeBytes), targetFor)
      refreshDecodeBudgetInto()
      # A large body announces itself before the decode and reports as it
      # goes (utils/decode_progress.nim), and while it keeps consuming the
      # source it renews the run's wall-clock deadline: a 60 MP photo is
      # minutes of honest work on this board, not a tarpit. The notice and
      # each report are pushed to the backend at once (flushLogsNow), since
      # the firmware's own upload only runs between renders.
      var progress = initDecodeProgress(format, totalLen, target.width, target.height, monoMs())
      let startNote = progress.startNote()
      if not startNote.isNil:
        log(startNote)
        flushLogsNow()
      let rawSource = stream.httpBodyStreamSource()
      let source: JpegSourceProc = proc(dst: pointer, maxBytes: int): int {.gcsafe, raises: [].} =
        let got = rawSource(dst, maxBytes)
        if got > 0:
          try:
            {.cast(gcsafe).}:
              let step = progress.advance(got, monoMs())
              if step.renew:
                discard renewRenderDeadline(renderDeadlineBudgetMs())
              if not step.note.isNil:
                log(step.note)
                flushLogsNow()
          except Exception:
            # The source callback promises pixie nothing raises out of it;
            # a report that cannot be logged is not worth the decode.
            discard
        got
      if not streamDecodeInto(format, source, totalLen,
          target, fit, proc() =
            stream.rewindHttpBodyStream()
            progress.restart(monoMs()),
          collectBeforeDecode = true):
        return false
    except HttpStreamReopenError as e:
      # A degrade rung needed the body again and the re-issued GET did not
      # give it back (rate limited, server error, transport). The buffered
      # path's own request surfaces that status the way it always did.
      log(%*{"event": "image:stream:fallback", "format": format,
             "bytes": totalLen, "reason": e.msg})
      return false
    except PixieError as e:
      if e.msg.contains("memory budget") or format == "WEBP":
        # The degrade ladder already ran out of rungs; buffering the body
        # would only add to the pressure that refused the decode. WebP has
        # nothing to fall back to either: the buffered path would build the
        # full-size RGBA intermediate this decoder exists to avoid.
        raise
      # Progressive JPEG, interlaced/16-bit PNG, truncated body, ...: the
      # buffered decoders handle more shapes, so hand over to them. A body
      # the network cut short only reads as a broken picture ("Invalid
      # JPEG, unable to load").
      lastStreamCut = stream.interrupted
      log(%*{"event": "image:stream:fallback", "format": format, "bytes": totalLen,
             "reason": if lastStreamCut: "the download stopped partway" else: e.msg})
      return false
    except IOError, OSError:
      # Nothing on the streaming path is expected to raise these past the
      # reopen error above; if something does, the buffered fetch still
      # owns the error reporting rather than an app's error frame.
      log(%*{"event": "image:stream:fallback", "format": format,
             "bytes": totalLen, "reason": getCurrentExceptionMsg()})
      return false
    log(%*{"event": "image:streamed", "format": format, "bytes": totalLen,
           "width": target.width, "height": target.height})
    true

  proc decodeBufferedImage*(response: var BoundedHttpBufferResponse, target: Image = nil,
      fit = fitCover, boundWidth = 0, boundHeight = 0,
      targetFor: DecodeTargetProc = nil): Image =
    ## A buffered body decoded, and the buffer freed: the second half of a
    ## buffered download, and the whole of an answer the async I/O task
    ## brought (js_runtime/js_async.nim). `targetFor` sizes the target from
    ## the source's dimensions, as on the streamed path. The body is all here,
    ## in memory or on the card, so its decode is off the render's clock
    ## (run_budget.nim): minutes of it are honest work.
    let local = startLocalDecode()
    defer: endLocalDecode(local)
    var target = target
    var fit = fit
    if target.isNil and targetFor.isNil and response.code < 400 and response.spillPath.len > 0:
      # On the card, and decoded from there into a picture of its size, or
      # what of it is useful and fits.
      try:
        var file: File
        if file.open(response.spillPath):
          var head = newString(SourceProbeBytes)
          head.setLen(max(0, file.readBuffer(addr head[0], head.len)))
          file.close()
          let dims = decodeImageDimensions(head)
          let size = budgetedBoundedDims(dims.width, dims.height, boundWidth, boundHeight)
          target = newImage(size.width, size.height)
          fit = fitStretch
      except PixieError:
        discard # the decode below says what is wrong with it
    if target.isNil and not targetFor.isNil and response.code < 400:
      # Sized by the source, as on the streamed path; a spilled body's start
      # is on the card, and the requested size stands for it.
      try:
        var head = ""
        let first =
          if response.chunks.len > 0: (response.chunks[0].data, response.chunks[0].len)
          else: (response.body, response.bodyLen)
        if response.spillPath.len == 0 and not first[0].isNil and first[1] > 0:
          head = newString(min(first[1], SourceProbeBytes))
          copyMem(addr head[0], first[0], head.len)
        target = probeSourceTarget(head, targetFor)
      except CatchableError:
        response.freeHttpBufferResponse()
        raise
    # The budget must reflect the heap the decode is about to run on, not the
    # one some earlier render saw. This path never went through the
    # display-bounds helpers that refresh it, so a decoder's "over the memory
    # budget" plan check ran against a stale number — and a progressive JPEG
    # that passed it then OOM-aborted the render on a fragmented heap where
    # the largest free block was 1,668 bytes smaller than its allocation.
    # With a target the decode streams into the existing canvas, so the
    # output half of the budget split does not apply.
    if not target.isNil and target.width > 0 and target.height > 0:
      refreshDecodeBudgetInto()
    else:
      refreshDecodeBudget()
    try:
      if response.code >= 400:
        raise newException(HttpRequestError, "HTTP " & response.status & httpErrorDetail(response))
      let intoTarget = not target.isNil and target.width > 0 and target.height > 0
      # Views of the buffer for the closures below (a var parameter cannot be
      # captured); freed with `response` in the finally.
      let
        chunks = response.chunks
        body = response.body
        bodyLen = response.bodyLen
      let image =
        if response.spillPath.len > 0:
          decodeSpilledImageInto(response.spillPath, response.bodyLen, target, fit)
        elif chunks.len > 1:
          if intoTarget:
            # Budget refusals degrade to a reduced-resolution decode rather
            # than reaching the scene as an error frame.
            decodeIntoTargetWithDegrade(target, fit, proc(dst: Image) =
              discard decodeImageChunks(chunks, bodyLen, dst, fit))
          else:
            decodeImageChunks(chunks, bodyLen, target, fit)
        elif intoTarget:
          decodeIntoTargetWithDegrade(target, fit, proc(dst: Image) =
            discard decodeImageWithFallback(body, bodyLen, dst, fit))
        elif not target.isNil:
          decodeImageWithFallback(response.body, response.bodyLen, target, fit)
        else:
          decodeBodyBounded(response.body, response.bodyLen, boundWidth, boundHeight)
      result = image
    finally:
      response.freeHttpBufferResponse()

  proc downloadImageFromResolvedBuffer(url: string, maxBytes: int, target: Image = nil,
      headers: seq[SimpleHttpHeader] = @[], fit = fitCover,
      boundWidth = 0, boundHeight = 0, targetFor: DecodeTargetProc = nil):
      tuple[image: Image, data: string] =
    var target = target
    streamedFrom = ""
    proc same(): string =
      ## Asked for once more, the picture is the one the stream began: where a
      ## redirect led it, for an address that gives another each time.
      if streamedFrom.len > 0 and headers.len == 0: streamedFrom else: url
    if boundWidth > 0 and boundHeight > 0:
      # Off the socket into a picture of the size asked, as large as the
      # budget has it, once the body's start has said the photo's own. Held
      # whole first, a 2 MB photo went to the card beside a 13.3" canvas,
      # and nothing decoded it from there at a size of its own.
      let sized: DecodeTargetProc = proc(width, height: int): Image =
        if width <= 0 or height <= 0: # the buffered path's to say
          failPixie("the start of the body does not say the picture's size")
        let size = budgetedBoundedDims(width, height, boundWidth, boundHeight)
        newImage(size.width, size.height)
      for attempt in 0 .. 1:
        var made: Image
        if downloadImageStreamingInto(same(), maxBytes, made, headers, fitStretch, sized):
          return (made, "")
        if not lastStreamCut: break
    else:
      if downloadImageStreamingInto(url, maxBytes, target, headers, fit, targetFor):
        return (target, "")
      # The socket stays open for the whole decode (30 s for a gallery JPEG
      # on the E1004), so a Wi-Fi drop in that window cut the body and failed
      # the picture: the buffered request below went out before the station
      # was back (frame 70, 2026-10-17..21). Stream it once more instead; the
      # open waits for the station (frameos_nim_glue.c, http_wait_for_wifi)
      # within what is left of the render deadline.
      if lastStreamCut and downloadImageStreamingInto(same(), maxBytes, target, headers, fit, targetFor):
        return (target, "")
    var response = boundedRequestBuffer(same(), maxBytes = maxBytes, headers = headers)
    (decodeBufferedImage(response, target, fit, boundWidth, boundHeight, targetFor), "")

  proc downloadImageFromBufferBounded(url: string, boundWidth, boundHeight,
      maxBytes: int, headers: seq[SimpleHttpHeader]):
      tuple[image: Image, data: string] =
    downloadImageFromResolvedBuffer(url, maxBytes, nil, headers, fitCover,
      boundWidth, boundHeight)

  proc downloadImageFromBuffer(url: string, maxBytes: int, target: Image = nil,
      headers: seq[SimpleHttpHeader] = @[], fit = fitCover):
      tuple[image: Image, data: string] =
    let directUrl = embeddedSizedRemoteImageUrl(url, target)
    downloadImageFromResolvedBuffer(directUrl, maxBytes, target, headers, fit)

  proc downloadImageFromBufferSizedBy(url: string, maxBytes: int,
      targetFor: DecodeTargetProc, hintWidth, hintHeight: int,
      headers: seq[SimpleHttpHeader], fit: ScaledDecodeFit):
      tuple[image: Image, data: string] =
    let directUrl = embeddedSizedRemoteImageUrl(url, hintWidth, hintHeight)
    downloadImageFromResolvedBuffer(directUrl, maxBytes, nil, headers, fit,
      targetFor = targetFor)

when defined(frameosWasm):
  proc decodesIntoTarget(target: Image): bool =
    runsAsEmbedded() and not target.isNil and target.width > 0 and target.height > 0

  proc downloadDecodingIntoTarget(url: string, maxBytes: int, target: Image,
      headers: seq[SimpleHttpHeader], fit: ScaledDecodeFit): Image =
    ## The preview running as an ESP32 (runsAsEmbedded) decodes a download the
    ## way the device does: straight into the canvas region the scene
    ## offered, with the plan clamped to the memory budget and degraded rather
    ## than refused. The device streams the body off the socket and holds
    ## none of it; here it is the HTTP hook's buffer, which the simulated
    ## ceiling does not count, decoded where it lies. Copied into a string
    ## first, the whole body was charged to a board that keeps none of it,
    ## and photos the frame shows were refused. The same goes for the size:
    ## the device streams a body of any length into a target, so the
    ## buffered ceiling (`maxBytes`) does not apply here either.
    var response = boundedRequestBuffer(url, maxBytes = max(maxBytes, StreamedImageMaxBytes),
      headers = headers)
    try:
      if response.code >= 400:
        failIo(response.status)
      if response.body.isNil or response.bodyLen <= 0:
        failPixie("Unsupported image file format: empty response")
      let data = response.body
      let len = response.bodyLen
      var head = newString(min(len, 5))
      copyMem(addr head[0], data, head.len)
      if head.startsWith("<?xml") or head.startsWith("<svg"):
        var content = newString(len)
        copyMem(addr content[0], data, len)
        return decodeImageWithFallback(content)
      let local = startLocalDecode()
      defer: endLocalDecode(local)
      refreshDecodeBudgetInto()
      result = decodeIntoTargetWithDegrade(target, fit, proc(dst: Image) =
        discard decodeImageScaledInto(data, len, dst, fit))
    finally:
      response.freeHttpBufferResponse()

proc downloadImage*(url: string, maxBytes = MaxImageDownloadBytes, headers: seq[SimpleHttpHeader] = @[]): Image =
  if url.startsWith("data:"):
    return decodeDataUrl(url)
  when defined(frameosEmbedded):
    return downloadImageFromBuffer(url, maxBytes, headers = headers).image
  else:
    let response = boundedRequestWithHeaders(url, headers = headers, maxBytes = maxBytes)
    if response.code >= 400:
      failIo(response.status)
    var content = response.body
    if looksLikeSvg(content):
      return decodeImageWithFallback(content)
    # Full decode when memory allows; the budget scales oversized decodes
    result = decodeImageWithDisplayBounds(content, maxEdge = 0, maxPixels = 0)

proc downloadImageWithDataBounded*(url: string, boundWidth, boundHeight: int,
    maxBytes = MaxImageDownloadBytes,
    headers: seq[SimpleHttpHeader] = @[]): tuple[image: Image, data: string] =
  ## The requestedBounds download: fetch, then decode bounded.
  if url.startsWith("data:"):
    # Data URLs are small by construction; decode them as-is.
    when defined(frameosEmbedded):
      return (decodeDataUrl(url), "")
    else:
      return decodeDataUrlWithData(url)
  when defined(frameosEmbedded):
    return downloadImageFromBufferBounded(url, boundWidth, boundHeight,
      maxBytes, headers)
  else:
    let response = boundedRequestWithHeaders(url, headers = headers, maxBytes = maxBytes)
    if response.code >= 400:
      failIo(response.status)
    let content = response.body
    (decodeImageBounded(content, boundWidth, boundHeight), content)

when not defined(frameosEmbedded):
  proc decodeFetchedImage*(content: var string): Image =
    ## A body a request brought, decoded as a host's download decodes one: an
    ## SVG at its declared size, anything else at its own resolution (the
    ## consumer scales). The async I/O's half of fetchImage on a Pi
    ## (js_runtime/js_async.nim).
    if looksLikeSvg(content):
      return decodeImageWithFallback(content)
    decodeImageWithDisplayBounds(content, maxEdge = 0, maxPixels = 0)

proc downloadImageWithData*(url: string, maxBytes = MaxImageDownloadBytes,
    headers: seq[SimpleHttpHeader] = @[]): tuple[image: Image, data: string] =
  if url.startsWith("data:"):
    when defined(frameosEmbedded):
      return (decodeDataUrl(url), "")
    else:
      return decodeDataUrlWithData(url)
  when defined(frameosEmbedded):
    return downloadImageFromBuffer(url, maxBytes, headers = headers)
  else:
    let response = boundedRequestWithHeaders(url, headers = headers, maxBytes = maxBytes)
    if response.code >= 400:
      failIo(response.status)
    let content = response.body
    if looksLikeSvg(content):
      return (decodeImageWithFallback(content), content)
    var decodeContent = content
    result = (decodeImageWithDisplayBounds(decodeContent, maxEdge = 0, maxPixels = 0), content)

proc downloadImageInto*(url: string, target: Image, maxBytes = MaxImageDownloadBytes,
    headers: seq[SimpleHttpHeader] = @[], fit = fitCover): Image =
  when defined(frameosEmbedded):
    if url.startsWith("data:"):
      return decodeDataUrlInto(url, target, fit)
    return downloadImageFromBuffer(url, maxBytes, target, headers, fit).image
  else:
    # Decode-into-target stays an embedded strategy; on hosts consumers
    # need the native resolution and scale it themselves
    if url.startsWith("data:"):
      return decodeDataUrl(url)
    when defined(frameosWasm):
      if decodesIntoTarget(target):
        return downloadDecodingIntoTarget(url, maxBytes, target, headers, fit)
    var response = boundedRequestWithHeaders(url, headers = headers, maxBytes = maxBytes)
    if response.code >= 400:
      failIo(response.status)
    var content = response.body
    if looksLikeSvg(content):
      return decodeImageWithFallback(content)
    return decodeImageWithDisplayBounds(content, maxEdge = 0, maxPixels = 0)

proc downloadImageWithDataInto*(url: string, target: Image, maxBytes = MaxImageDownloadBytes,
    headers: seq[SimpleHttpHeader] = @[], fit = fitCover): tuple[image: Image, data: string] =
  when defined(frameosEmbedded):
    if url.startsWith("data:"):
      return (decodeDataUrlInto(url, target, fit), "")
    return downloadImageFromBuffer(url, maxBytes, target, headers, fit)
  else:
    if url.startsWith("data:"):
      return decodeDataUrlWithData(url)
    when defined(frameosWasm):
      if decodesIntoTarget(target):
        # No bytes back, as on the device: its streamed decode keeps none.
        return (downloadDecodingIntoTarget(url, maxBytes, target, headers, fit), "")
    let response = boundedRequestWithHeaders(url, headers = headers, maxBytes = maxBytes)
    if response.code >= 400:
      failIo(response.status)
    let content = response.body
    if looksLikeSvg(content):
      return (decodeImageWithFallback(content), content)
    var decodeContent = content
    return (decodeImageWithDisplayBounds(decodeContent, maxEdge = 0, maxPixels = 0), content)

when not defined(frameosEmbedded):
  proc decodeSizedBy*(content: var string, targetFor: DecodeTargetProc, fit = fitCover): Image =
    ## A host's downloaded body decoded into the target `targetFor` makes for
    ## the photo's size (a kept picture: the size it is drawn at, or the
    ## photo's own resolution short of room). An SVG, or a body whose size
    ## cannot be read, decodes as it is. Raises NoRoomForPicture when
    ## `targetFor` has no room.
    if looksLikeSvg(content):
      return decodeImageWithFallback(content)
    let local = startLocalDecode()
    defer: endLocalDecode(local)
    var dimensions: ImageDimensions
    try:
      dimensions = decodeImageDimensions(content)
    except PixieError:
      return decodeImageWithDisplayBounds(content, maxEdge = 0, maxPixels = 0)
    let target = targetFor(dimensions.width, dimensions.height)
    if target.isNil:
      failPixie(NoRoomForPicture)
    decodeImageWithFallback(content, target, fit)

proc downloadImageWithDataSizedBy*(url: string, targetFor: DecodeTargetProc,
    hintWidth, hintHeight: int, maxBytes = MaxImageDownloadBytes,
    headers: seq[SimpleHttpHeader] = @[], fit = fitCover): tuple[image: Image, data: string] =
  ## downloadImageWithDataInto, with the target made by `targetFor` once the
  ## start of the body says how big the source is: a picture an app keeps is
  ## never decoded larger than the photo it came from, and the app decides
  ## whether there is room for it. `hintWidth` x `hintHeight` is the size it
  ## asked for, which a resizing image service is asked for in turn. Raises
  ## NoRoomForPicture when `targetFor` has no room.
  proc requested(): Image =
    result = targetFor(0, 0)
    if result.isNil:
      failPixie(NoRoomForPicture)
  when defined(frameosEmbedded):
    if url.startsWith("data:"):
      return (decodeDataUrlInto(url, requested(), fit), "")
    return downloadImageFromBufferSizedBy(url, maxBytes, targetFor, hintWidth, hintHeight,
      headers, fit)
  else:
    when defined(frameosWasm):
      if runsAsEmbedded():
        # The preview running as a device decodes into the size asked for, as
        # the device does.
        return downloadImageWithDataInto(url, requested(), maxBytes, headers, fit)
    if url.startsWith("data:"):
      return downloadImageWithDataInto(url, requested(), maxBytes, headers, fit)
    # A host decodes a kept picture at the size it is drawn at too, never the
    # photo's own: kept at 512x384, a store's covers drawn at 120x90 filled
    # the kept pictures' budget nine at a time and pushed each other out as
    # its list scrolled (2026-11-22).
    let response = boundedRequestWithHeaders(url, headers = headers, maxBytes = maxBytes)
    if response.code >= 400:
      failIo(response.status)
    var content = response.body
    (decodeSizedBy(content, targetFor, fit), content)

proc parseExifJson(output: string): Option[JsonNode] =
  try:
    let parsed = parseJson(output)
    if parsed.kind == JArray and parsed.len > 0:
      return some(parsed[0])
  except CatchableError:
    discard
  return none(JsonNode)

when not (defined(frameosEmbedded) or defined(frameosWasm)):
  proc exifToolPathArgs*(path: string): seq[string] =
    ## exiftool's arguments for reading one file. The path comes from a scene
    ## or an asset name, so it must never read as an option: `--` ends them,
    ## and the path is made absolute as well, so it cannot start with `-` even
    ## for an exiftool that treats `--` differently.
    @["-j", "-n", "--", absolutePath(path)]

proc getExifMetadataFromPath*(path: string): Option[JsonNode] =
  when defined(frameosEmbedded) or defined(frameosWasm):
    none(JsonNode)
  else:
    let exiftool = findExe("exiftool")
    if exiftool == "":
      return none(JsonNode)
    try:
      let processResult = runProcessPiped(
        exiftool,
        exifToolPathArgs(path),
        timeoutMs = ExifToolTimeoutMs,
        maxOutputBytes = MaxExifOutputBytes
      )
      if processResult.exitCode == 0 and not processResult.timedOut and not processResult.outputExceeded:
        return parseExifJson(processResult.output)
    except CatchableError:
      discard
    return none(JsonNode)

proc addFileExif*(metadata: JsonNode, path: string) =
  ## A photo file's EXIF into `metadata`, as "exif" and "exifSummary":
  ## exiftool's where the host has it, then the built-in parser's. What Local
  ## Image keeps in its metadata, and what loadAssetImage's `exif` answers.
  let found = getExifMetadataFromPath(path)
  if found.isSome:
    metadata["exif"] = found.get()
  mergeParsedExif(metadata, readExifHead(path))

proc getExifMetadataFromData*(data: string): Option[JsonNode] =
  when defined(frameosEmbedded) or defined(frameosWasm):
    none(JsonNode)
  else:
    let exiftool = findExe("exiftool")
    if exiftool == "":
      return none(JsonNode)
    try:
      let processResult = runProcessPiped(
        exiftool,
        @["-j", "-n", "-"],
        input = data,
        timeoutMs = ExifToolTimeoutMs,
        maxOutputBytes = MaxExifOutputBytes
      )
      if processResult.exitCode == 0 and not processResult.timedOut and not processResult.outputExceeded:
        return parseExifJson(processResult.output)
    except CatchableError:
      discard
    return none(JsonNode)

proc rotateDegrees*(image: Image, degrees: int): Image {.raises: [PixieError].} =
  case (degrees + 1080) mod 360: # TODO: yuck
  of 90:
    result = image.newImageLike(image.height, image.width)
    for y in 0 ..< result.height:
      for x in 0 ..< result.width:
        result.setPixel(result.dataIndex(x, y),
          image.getPixel(image.dataIndex(y, image.height - x - 1)))
  of 180:
    result = image.newImageLike(image.width, image.height)
    for y in 0 ..< result.height:
      for x in 0 ..< result.width:
        result.setPixel(result.dataIndex(x, y),
          image.getPixel(image.dataIndex(image.width - x - 1, image.height - y - 1)))
  of 270:
    result = image.newImageLike(image.height, image.width)
    for y in 0 ..< result.height:
      for x in 0 ..< result.width:
        result.setPixel(result.dataIndex(x, y),
          image.getPixel(image.dataIndex(image.width - y - 1, x)))
  else:
    result = image

proc applyFlip*(image: Image, flip: string) =
  case flip:
  of "horizontal":
    image.flipHorizontal()
  of "vertical":
    image.flipVertical()
  of "both":
    image.flipHorizontal()
    image.flipVertical()
  else:
    discard

proc previewTransform*(image: var Image, rotate: int, flip: string): Image {.raises: [PixieError].} =
  # Driver preview paths pass disposable images, so avoid copying for the rotate=0 case.
  result = if rotate != 0: image.rotateDegrees(rotate) else: image
  result.applyFlip(flip)

proc previewDimensions*(width, height, rotate: int): tuple[width: int, height: int] =
  case (rotate + 1080) mod 360
  of 90, 270:
    (height, width)
  else:
    (width, height)

proc previewSourceIndex*(x, y, width, height, rotate: int, flip: string): int =
  let
    rotation = (rotate + 1080) mod 360
    dimensions = previewDimensions(width, height, rotation)
  var
    rotatedX = x
    rotatedY = y

  case flip:
  of "horizontal":
    rotatedX = dimensions.width - x - 1
  of "vertical":
    rotatedY = dimensions.height - y - 1
  of "both":
    rotatedX = dimensions.width - x - 1
    rotatedY = dimensions.height - y - 1
  else:
    discard

  var sourceX, sourceY: int
  case rotation
  of 90:
    sourceX = rotatedY
    sourceY = height - rotatedX - 1
  of 180:
    sourceX = width - rotatedX - 1
    sourceY = height - rotatedY - 1
  of 270:
    sourceX = width - rotatedY - 1
    sourceY = rotatedX
  else:
    sourceX = rotatedX
    sourceY = rotatedY

  sourceY * width + sourceX

proc panelToScenePoint*(x, y, width, height, rotate: int, flip: string): tuple[x: int, y: int] =
  ## Where a point on the panel (`width` x `height`, as the driver sees it)
  ## sits on the canvas a scene drew: the inverse of what a render goes
  ## through on its way out, flip and then rotateDegrees. A touch arrives in
  ## panel space; a scene on a rotated frame thinks in its own.
  var sceneX, sceneY: int
  case (rotate + 1080) mod 360
  of 90:
    sceneX = y
    sceneY = width - x - 1
  of 180:
    sceneX = width - x - 1
    sceneY = height - y - 1
  of 270:
    sceneX = height - y - 1
    sceneY = x
  else:
    sceneX = x
    sceneY = y
  let scene = previewDimensions(width, height, rotate)
  if flip in ["horizontal", "both"]:
    sceneX = scene.width - sceneX - 1
  if flip in ["vertical", "both"]:
    sceneY = scene.height - sceneY - 1
  (sceneX, sceneY)

const PointerAxisMax* = PointerWireMax
  ## A `mouseMove` payload runs 0..PointerAxisMax on both axes, whatever the
  ## input device reports (drivers/evdev/pointer.nim scales to it) — and
  ## whatever the browser preview's canvas measures.

proc pointerToScenePoint*(pointerX, pointerY, width, height, rotate: int, flip: string): tuple[x: int, y: int] =
  ## A `mouseMove` position (0..PointerAxisMax across the `width` x `height`
  ## panel) as a pixel on the scene's canvas. The runner and the wasm preview
  ## both hand scenes their pointer through this, so a scene that hit-tests
  ## `context.payload.x/y` sees the same numbers on a frame and in a browser.
  proc toPixel(value, size: int): int =
    max(0, min(size - 1, (size.float * value.float / PointerAxisMax.float).int))
  panelToScenePoint(toPixel(pointerX, width), toPixel(pointerY, height), width, height, rotate, flip)

when defined(frameosEmbedded):
  proc fillPixelRect(image: Image, x, y, w, h: int, color: ColorRGBX) =
    let x0 = max(0, x)
    let y0 = max(0, y)
    let x1 = min(image.width, x + w)
    let y1 = min(image.height, y + h)
    if x0 >= x1 or y0 >= y1:
      return
    for py in y0 ..< y1:
      for px in x0 ..< x1:
        image.setPixel(image.dataIndex(px, py), color)

  proc writeEmbeddedErrorMarker(image: Image, width, height: int) =
    let black = rgbx(0, 0, 0, 255)
    let border = max(4, min(width, height) div 80)
    let bar = max(6, min(width, height) div 35)
    fillPixelRect(image, 0, 0, width, border, black)
    fillPixelRect(image, 0, height - border, width, border, black)
    fillPixelRect(image, 0, 0, border, height, black)
    fillPixelRect(image, width - border, 0, border, height, black)
    fillPixelRect(image, width div 8, height div 2 - bar div 2, width * 3 div 4, bar, black)
    fillPixelRect(image, width div 2 - bar div 2, height div 8, bar, height * 3 div 4, black)


proc errorBox(width, height: int, round: bool): (int, int, int, int) =
  ## Where an error's message goes: the whole picture, or on a round panel
  ## the square inside its circle, `RoundInset` in from the rim.
  if not round:
    return (0, 0, width, height)
  let side = max(int(float(min(width, height) div 2 - RoundInset) * sqrt(2.0)), 8)
  ((width - side) div 2, (height - side) div 2, side, side)

when defined(frameosEmbedded):
  proc writeEmbeddedErrorText(image: Image, width, height: int, message: string, round: bool) =
    ## Renders the error message with the compiled-in typeface: a thin black
    ## border and the wrapped text centered on the (already white) canvas,
    ## in the square inside the circle on a `round` panel.
    let black = rgbx(0, 0, 0, 255)
    let border = max(2, min(width, height) div 160)
    fillPixelRect(image, 0, 0, width, border, black)
    fillPixelRect(image, 0, height - border, width, border, black)
    fillPixelRect(image, 0, 0, border, height, black)
    fillPixelRect(image, width - border, 0, border, height, black)

    let typeface = getDefaultTypeface()
    let fontSize = clamp(min(width, height).float / 24.0, 16.0, 44.0)
    let font = newFont(typeface, fontSize, color(0, 0, 0, 1))
    let padding = max(16.0, min(width, height).float / 20.0)
    let (ox, oy, bw, bh) = errorBox(width, height, round)
    let types = typeset(
      spans = [newSpan(message, font)],
      bounds = vec2(bw.toFloat() - 2 * padding, bh.toFloat() - 2 * padding),
      hAlign = CenterAlign,
      vAlign = MiddleAlign,
    )
    image.fillText(types, translate(vec2(ox.float + padding, oy.float + padding)))

proc writeError*(image: Image, width, height: int, message: string, round = false) =
  ## The message centred on the picture; on a `round` panel (only the circle
  ## inside it shows: panel_shape.nim) in the square inside that circle.
  when defined(frameosEmbedded):
    # Error frames often follow allocation failures; if typesetting the real
    # message runs out of memory too, fall back to the allocation-free marker.
    try:
      writeEmbeddedErrorText(image, width, height, message, round)
    except Exception:
      writeEmbeddedErrorMarker(image, width, height)
  else:
    # Sized by the picture as the device sizes it (writeEmbeddedErrorText):
    # a fixed 32 px was a third of a watch's width in the preview and on a
    # frame its plane draws, and a sliver of the reTerminal E1003's.
    let typeface = getDefaultTypeface()
    let fontSize = clamp(min(width, height).float / 24.0, 16.0, 44.0)
    let font = newFont(typeface, fontSize, parseHtmlColor("#000000"))
    let padding = max(16.0, min(width, height).float / 20.0)
    let (ox, oy, bw, bh) = errorBox(width, height, round)
    let types = typeset(
        spans = [newSpan(message, font)],
        bounds = vec2(bw.toFloat() - 2 * padding,
        bh.toFloat() - 2 * padding),
        hAlign = CenterAlign,
        vAlign = MiddleAlign,
      )
    let borderFont = newFont(typeface, fontSize, parseHtmlColor("#ffffff"))
    let borderTypes = typeset(
        spans = [newSpan(message, borderFont)],
        bounds = vec2(bw.toFloat() - 2 * padding,
        bh.toFloat() - 2 * padding),
        hAlign = CenterAlign,
        vAlign = MiddleAlign,
      )
    let at = translate(vec2(ox.float + padding, oy.float + padding))
    image.strokeText(borderTypes, at, strokeWidth = 2)
    image.fillText(types, at)

proc renderErrorInto*(image: Image, width, height: int, message: string, round = false) =
  image.fill(parseHtmlColor("#ffffff"))
  writeError(image, width, height, message, round)

proc renderError*(width, height: int, message: string, round = false): Image =
  when defined(frameosEmbedded):
    GC_fullCollect()
  result = newImage(width, height)
  result.renderErrorInto(width, height, message, round)

when defined(frameosEmbedded):
  proc drawScaledNearest(targetImage: Image, srcImage: Image, scalingMode: string,
      offsetX: int, offsetY: int, blendMode: BlendMode): bool =
    if targetImage.isNil or srcImage.isNil or srcImage.width <= 0 or srcImage.height <= 0 or
        targetImage.width <= 0 or targetImage.height <= 0:
      return false

    var scaleX = targetImage.width.float32 / srcImage.width.float32
    var scaleY = targetImage.height.float32 / srcImage.height.float32
    var drawX = offsetX.float32
    var drawY = offsetY.float32

    case scalingMode:
    of "cover":
      let ratio = max(scaleX, scaleY)
      scaleX = ratio
      scaleY = ratio
      drawX = -((srcImage.width.float32 * ratio - targetImage.width.float32) / 2) + offsetX.float32
      drawY = -((srcImage.height.float32 * ratio - targetImage.height.float32) / 2) + offsetY.float32
    of "contain":
      let ratio = min(scaleX, scaleY)
      scaleX = ratio
      scaleY = ratio
      drawX = ((targetImage.width.float32 - srcImage.width.float32 * ratio) / 2) + offsetX.float32
      drawY = ((targetImage.height.float32 - srcImage.height.float32 * ratio) / 2) + offsetY.float32
    of "stretch":
      discard
    else:
      return false

    if scaleX <= 0 or scaleY <= 0:
      return false

    let invScaleX = 1'f32 / scaleX
    let invScaleY = 1'f32 / scaleY
    let blend = blendMode.blender()
    for y in 0 ..< targetImage.height:
      let srcYFloat = (y.float32 - drawY) * invScaleY
      if srcYFloat < 0 or srcYFloat >= srcImage.height.float32:
        continue
      let srcY = min(srcImage.height - 1, srcYFloat.int)
      for x in 0 ..< targetImage.width:
        let srcXFloat = (x.float32 - drawX) * invScaleX
        if srcXFloat < 0 or srcXFloat >= srcImage.width.float32:
          continue
        let srcX = min(srcImage.width - 1, srcXFloat.int)
        let targetIndex = targetImage.dataIndex(x, y)
        targetImage.setPixel(targetIndex, blend(targetImage.getPixel(targetIndex),
          srcImage.getPixel(srcImage.dataIndex(srcX, srcY))))
    true

proc drawnImageRect*(targetWidth, targetHeight, srcWidth, srcHeight: int, scalingMode: string,
    offsetX: int = 0, offsetY: int = 0): tuple[x, y, width, height: int] =
  ## The rectangle of the target that `scaleAndDrawImage` with the same
  ## arguments paints, clipped to the target — what the colour fit on a
  ## drawn image (utils/asset_colors) works on. Same arithmetic as the draw
  ## below, mode for mode.
  if targetWidth <= 0 or targetHeight <= 0 or srcWidth <= 0 or srcHeight <= 0:
    return (0, 0, 0, 0)
  var x, y, w, h: float
  if srcWidth == targetWidth and srcHeight == targetHeight:
    (x, y, w, h) = (offsetX.float, offsetY.float, srcWidth.float, srcHeight.float)
  else:
    case scalingMode
    of "cover":
      let ratio = max(targetWidth / srcWidth, targetHeight / srcHeight)
      let scaledWidth = srcWidth.float * ratio
      let scaledHeight = srcHeight.float * ratio
      x = -(scaledWidth - targetWidth.float) / 2 + offsetX.float
      y = -(scaledHeight - targetHeight.float) / 2 + offsetY.float
      (w, h) = (scaledWidth, scaledHeight)
    of "contain":
      let ratio = min(targetWidth / srcWidth, targetHeight / srcHeight)
      w = srcWidth.float * ratio
      h = srcHeight.float * ratio
      x = (targetWidth.float - w) / 2
      y = (targetHeight.float - h) / 2
    of "stretch", "tiled":
      (x, y, w, h) = (0.0, 0.0, targetWidth.float, targetHeight.float)
    of "top-left":
      (x, y, w, h) = (offsetX.float, offsetY.float, srcWidth.float, srcHeight.float)
    of "top-center":
      (x, y, w, h) = (((targetWidth - srcWidth) div 2 + offsetX).float, offsetY.float, srcWidth.float, srcHeight.float)
    of "top-right":
      (x, y, w, h) = ((targetWidth - srcWidth + offsetX).float, offsetY.float, srcWidth.float, srcHeight.float)
    of "center-left":
      (x, y, w, h) = (offsetX.float, ((targetHeight - srcHeight) div 2 + offsetY).float, srcWidth.float, srcHeight.float)
    of "center-right":
      (x, y, w, h) = ((targetWidth - srcWidth + offsetX).float, ((targetHeight - srcHeight) div 2 + offsetY).float,
        srcWidth.float, srcHeight.float)
    of "bottom-left":
      (x, y, w, h) = (offsetX.float, (targetHeight - srcHeight + offsetY).float, srcWidth.float, srcHeight.float)
    of "bottom-center":
      (x, y, w, h) = (((targetWidth - srcWidth) div 2 + offsetX).float, (targetHeight - srcHeight + offsetY).float,
        srcWidth.float, srcHeight.float)
    of "bottom-right":
      (x, y, w, h) = ((targetWidth - srcWidth + offsetX).float, (targetHeight - srcHeight + offsetY).float,
        srcWidth.float, srcHeight.float)
    else: # "center"
      (x, y, w, h) = (((targetWidth - srcWidth) div 2 + offsetX).float, ((targetHeight - srcHeight) div 2 + offsetY).float,
        srcWidth.float, srcHeight.float)
  let
    left = max(0, x.floor.int)
    top = max(0, y.floor.int)
    right = min(targetWidth, (x + w).ceil.int)
    bottom = min(targetHeight, (y + h).ceil.int)
  if right <= left or bottom <= top:
    return (0, 0, 0, 0)
  (left, top, right - left, bottom - top)

proc scaleAndDrawImage*(targetImage: Image, srcImage: Image, scalingMode: string, offsetX: int = 0,
    offsetY: int = 0, blendMode: BlendMode = OverwriteBlend) {.raises: [PixieError].} =
  if srcImage.width == targetImage.width and srcImage.height ==
      targetImage.height:
    if offsetX != 0 or offsetY != 0:
      targetImage.draw(srcImage, translate(vec2(offsetX.float32, offsetY.float32)), blendMode)
    else:
      targetImage.draw(srcImage, blendMode = blendMode)
  else:
    when defined(frameosEmbedded):
      if drawScaledNearest(targetImage, srcImage, scalingMode, offsetX, offsetY, blendMode):
        return
    case scalingMode:
    of "cover":
      let scaleRatio = max(
        targetImage.width.float32 / srcImage.width.float32,
        targetImage.height.float32 / srcImage.height.float32
      )
      let scaledWidth = srcImage.width.float32 * scaleRatio
      let scaledHeight = srcImage.height.float32 * scaleRatio
      let xOffset = (scaledWidth - targetImage.width.float32) / 2
      let yOffset = (scaledHeight - targetImage.height.float32) / 2
      targetImage.draw(
        srcImage,
        translate(vec2(-xOffset + offsetX.float32, -yOffset + offsetY.float32)) * scale(vec2(scaleRatio,
            scaleRatio)),
        blendMode
      )

    of "contain":
      let scaleRatio = min(
        targetImage.width.float32 / srcImage.width.float32,
        targetImage.height.float32 / srcImage.height.float32
      )
      let scaledWidth = srcImage.width.float32 * scaleRatio
      let scaledHeight = srcImage.height.float32 * scaleRatio
      let xOffset = (targetImage.width.float32 - scaledWidth) / 2
      let yOffset = (targetImage.height.float32 - scaledHeight) / 2
      targetImage.draw(
        srcImage,
        translate(vec2(xOffset, yOffset)) * scale(vec2(scaleRatio, scaleRatio)),
        blendMode
      )

    of "stretch":
      targetImage.draw(
        srcImage,
        scale(vec2(
          targetImage.width.float32 / srcImage.width.float32,
          targetImage.height.float32 / srcImage.height.float32
        )) * translate(vec2(offsetX.float32, offsetY.float32)),
        blendMode
      )

    of "tiled":
      targetImage.drawTiled(srcImage, translate(vec2(offsetX.float32, offsetY.float32)))

    of "top-left":
      targetImage.draw(srcImage, translate(vec2(offsetX.float32, offsetY.float32)))

    of "top-center":
      let xOffset = (targetImage.width - srcImage.width) div 2
      targetImage.draw(srcImage, translate(vec2(xOffset.float32 + offsetX.float32, offsetY.float32)))

    of "top-right":
      let xOffset = targetImage.width - srcImage.width
      targetImage.draw(srcImage, translate(vec2(xOffset.float32 + offsetX.float32, offsetY.float32)))

    of "center-left":
      let yOffset = (targetImage.height - srcImage.height) div 2
      targetImage.draw(srcImage, translate(vec2(offsetX.float32, yOffset.float32 + offsetY.float32)))

    of "center-right":
      let yOffset = (targetImage.height - srcImage.height) div 2
      let xOffset = targetImage.width - srcImage.width
      targetImage.draw(srcImage, translate(vec2(xOffset.float32 + offsetX.float32, yOffset.float32 + offsetY.float32)))

    of "bottom-left":
      let yOffset = targetImage.height - srcImage.height
      targetImage.draw(srcImage, translate(vec2(offsetX.float32, yOffset.float32 + offsetY.float32)))

    of "bottom-center":
      let xOffset = (targetImage.width - srcImage.width) div 2
      let yOffset = targetImage.height - srcImage.height
      targetImage.draw(srcImage, translate(vec2(xOffset.float32 + offsetX.float32, yOffset.float32 + offsetY.float32)))

    of "bottom-right":
      let xOffset = targetImage.width - srcImage.width
      let yOffset = targetImage.height - srcImage.height
      targetImage.draw(srcImage, translate(vec2(xOffset.float32 + offsetX.float32, yOffset.float32 + offsetY.float32)))

    else: # "center"
      let xOffset = (targetImage.width - srcImage.width) div 2
      let yOffset = (targetImage.height - srcImage.height) div 2
      targetImage.draw(srcImage, translate(vec2(xOffset.float32 + offsetX.float32, yOffset.float32 + offsetY.float32)))
