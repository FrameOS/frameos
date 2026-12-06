## Render-timing hints between the host runtime and the panel drivers.
##
## Two directions, both thread-local, both read on the render thread:
##
## * **host → driver** (`setNextRenderSeconds` / `nextRenderSeconds`): how long
##   until the next scheduled pass. Set around every `drivers.render` call, so
##   a driver can pick between a cheap partial refresh and a full one.
## * **driver → host** (`requestEarlierRender` / `takeEarlierRenderRequest`):
##   "call me back sooner than that". A driver that cannot draw yet — the
##   framebuffer waiting for a KMS modeset is the live example — is otherwise
##   re-probed only when the next render comes round, which on an hour-long
##   interval means an hour of blank panel after a boot that was seconds from
##   working.
##
## A driver `.so` carries its own copy of these variables, because it carries
## its own ORC runtime (`frameos/driver_abi`), so a request written inside the
## library does not simply appear in the host. The generated library exports
## `frameos_driver_earlier_render_seconds`; the host polls it after each render
## and folds the answer into its own copy through `requestEarlierRender`.
## Statically linked drivers share the host's copy and skip the round trip.
## Only a float ever crosses the boundary.
##
## The request is *advisory*, and it asks for a DRIVER callback — not a render.
## The runner takes the earliest one asked for since the last pass, clamps it to
## a floor so a driver cannot spin the loop, and then, during its sleep, calls
## the driver again with the frame it already has. The scene's own schedule is
## untouched.
##
## That distinction is the whole design. Re-rendering the scene to satisfy a
## driver runs its apps — HTTP fetches, image generation — to produce a frame
## the driver was already handed, and a panel that never appears would pay that
## every backoff step forever. Ask for a callback; the pixels are already
## drawn.

import std/[atomics, options]

var
  hasNextRenderSeconds {.threadvar.}: bool
  nextRenderSecondsValue {.threadvar.}: float
  hasEarlierRenderRequest {.threadvar.}: bool
  earlierRenderRequestValue {.threadvar.}: float

proc setNextRenderSeconds*(seconds: float) =
  if seconds < 0:
    hasNextRenderSeconds = false
    nextRenderSecondsValue = 0
  else:
    hasNextRenderSeconds = true
    nextRenderSecondsValue = seconds

proc clearNextRenderSeconds*() =
  hasNextRenderSeconds = false
  nextRenderSecondsValue = 0

proc nextRenderSeconds*(): Option[float] =
  if hasNextRenderSeconds:
    some(nextRenderSecondsValue)
  else:
    none(float)

proc requestEarlierRender*(seconds: float) =
  ## Ask for another render pass in `seconds`. Negative values and NaN mean
  ## "no request" — that is what the ABI's `-1` return arrives as, and what a
  ## driver that has nothing to ask for sends. Several requests in one pass
  ## collapse to the earliest: two drivers waiting on different hardware both
  ## get served by the sooner of the two wake-ups.
  if seconds < 0 or seconds != seconds:
    return
  if not hasEarlierRenderRequest or seconds < earlierRenderRequestValue:
    hasEarlierRenderRequest = true
    earlierRenderRequestValue = seconds

proc takeEarlierRenderRequest*(): Option[float] =
  ## Read and clear. A request stands for exactly one pass; a driver that is
  ## still not ready asks again from its next render.
  if hasEarlierRenderRequest:
    result = some(earlierRenderRequestValue)
  else:
    result = none(float)
  hasEarlierRenderRequest = false
  earlierRenderRequestValue = 0

proc clearEarlierRenderRequest*() =
  hasEarlierRenderRequest = false
  earlierRenderRequestValue = 0

# ---------------------------------------------------------------------------
# driver → host: the display geometry a driver found out AFTER init.
#
# The framebuffer driver on a Pi 5 may see /dev/fb0 register only after boot;
# its render-time probe then knows the real mode, and the host's FrameConfig
# (and frame.json, via frameos/display_detect) should follow. Same transport
# as the earlier-render request: the driver writes into ITS copy of this
# module, the generated library exports `frameos_driver_detected_display_size`
# (width << 32 | height, 0 for "nothing new"), the host polls it after each
# render and folds it in with `reportDetectedDisplaySize`. Two ints cross the
# boundary; no ref is kept on either side (frameos/driver_abi).

var
  hasDetectedDisplaySize {.threadvar.}: bool
  detectedDisplayWidth {.threadvar.}: int
  detectedDisplayHeight {.threadvar.}: int

proc reportDetectedDisplaySize*(width, height: int) =
  if width <= 0 or height <= 0:
    return
  hasDetectedDisplaySize = true
  detectedDisplayWidth = width
  detectedDisplayHeight = height

proc takeDetectedDisplaySize*(): Option[(int, int)] =
  ## The last reported geometry, cleared on read.
  if not hasDetectedDisplaySize:
    return none((int, int))
  hasDetectedDisplaySize = false
  some((detectedDisplayWidth, detectedDisplayHeight))

proc packDetectedDisplaySize*(): uint64 =
  ## `takeDetectedDisplaySize` as the single integer that crosses the `.so`
  ## boundary: width in the high 32 bits, height in the low, 0 when nothing.
  let size = takeDetectedDisplaySize()
  if size.isNone:
    return 0
  (size.get()[0].uint64 shl 32) or (size.get()[1].uint64 and 0xFFFFFFFF'u64)

proc unpackDetectedDisplaySize*(packed: uint64): Option[(int, int)] =
  if packed == 0:
    return none((int, int))
  some(((packed shr 32).int, (packed and 0xFFFFFFFF'u64).int))

# driver → host: the canvas the panel takes as it is.
#
# A Linux framebuffer at 16 bits per pixel in RGB565 order holds exactly what
# a pixie `pfRgb565` image holds, row for row. When its driver says so, the
# runner renders into one RGB565 canvas it keeps for the whole uptime (as an
# ESP32 LCD does): nothing to convert per frame, and a scene that draws one
# SVG repaints only what changed (utils/svg_frames.nim). Unlike the detected
# size this is standing state, not news: the driver reports what its panel
# takes on every probe, and the host keeps the last answer. Same transport:
# the generated library exports `frameos_driver_panel_canvas`, packed as
# format << 32 | width << 16 | height, 0 for "convert as before".

const PanelCanvasRgb565* = 1
  ## The one format a driver can ask for today.

var
  panelCanvasFormatValue {.threadvar.}: int
  panelCanvasWidthValue {.threadvar.}: int
  panelCanvasHeightValue {.threadvar.}: int
  panelCanvasRotatesValue {.threadvar.}: bool

proc reportPanelCanvas*(width, height, format: int, rotates = false) =
  ## The panel's own size and what it takes: `format` 0 for an RGBA image to
  ## convert, `rotates` when the driver turns the frame itself on its way in
  ## (`renderRotation` below), so the host hands it over as the scene drew it.
  ## A size out of range withdraws the whole offer.
  if width <= 0 or height <= 0 or width > 0xFFFF or height > 0xFFFF or
      (format <= 0 and not rotates):
    panelCanvasFormatValue = 0
    panelCanvasWidthValue = 0
    panelCanvasHeightValue = 0
    panelCanvasRotatesValue = false
    return
  panelCanvasFormatValue = max(format, 0)
  panelCanvasWidthValue = width
  panelCanvasHeightValue = height
  panelCanvasRotatesValue = rotates

proc panelCanvas*(): tuple[width, height, format: int, rotates: bool] =
  ## What the panel takes as it is; format 0 for "an RGBA image, converted".
  (panelCanvasWidthValue, panelCanvasHeightValue, panelCanvasFormatValue, panelCanvasRotatesValue)

proc packPanelCanvas*(): uint64 =
  ## rotates << 40 | format << 32 | width << 16 | height, 0 for no offer.
  let c = panelCanvas()
  if c.width <= 0:
    return 0
  (if c.rotates: 1'u64 shl 40 else: 0'u64) or (c.format.uint64 shl 32) or
    (c.width.uint64 shl 16) or c.height.uint64

proc unpackPanelCanvas*(packed: uint64) =
  ## Folds a library's answer into this (the host's) copy.
  reportPanelCanvas(((packed shr 16) and 0xFFFF'u64).int, (packed and 0xFFFF'u64).int,
    ((packed shr 32) and 0xFF'u64).int, ((packed shr 40) and 1'u64) == 1)

# host → driver: the rotation still owed to the frame it is handed.
#
# frame.json `rotate`, for a driver that said it turns frames itself (the
# panel canvas hint's `rotates`): the host skips its own pass and the driver
# stages the turned rows straight into what it writes. Set before every
# render, through `frameos_driver_set_render_rotation` for a library; 0 for a
# frame that arrives turned already.

var renderRotationValue {.threadvar.}: int

proc setRenderRotation*(degrees: int) =
  renderRotationValue = ((degrees mod 360) + 360) mod 360

proc renderRotation*(): int =
  renderRotationValue

# driver → host: the charge of a display with a battery of its own.
#
# A Samsung EMDX runs on its own battery and is driven over the network: the
# frame (a Pi on mains) learns the display's charge each time it pushes a
# picture. The reading goes into the frame's next metrics sample
# (`batteryPercent`, `onBattery`) once, so a sample says what was read since
# the one before and never repeats an old reading as new. A plain global and
# not a threadvar like the hints above, because the metrics thread takes it;
# one int, 1 << 16 | onBattery << 8 | percent, 0 for no new reading. A shared
# library has its own copy: the host reads it through
# `frameos_driver_display_battery` after each render and folds it into its own.

type DisplayBattery* = tuple[percent: int, onBattery: bool]

var displayBatteryReading: Atomic[int]

proc reportDisplayBattery*(percent: int, onBattery: bool) =
  displayBatteryReading.store((1 shl 16) or (if onBattery: 1 shl 8 else: 0) or
    clamp(percent, 0, 100))

proc takePackedDisplayBattery*(): int =
  ## The newest reading as the one int that crosses a `.so` boundary, cleared
  ## on read; 0 when there is none.
  displayBatteryReading.exchange(0)

proc foldDisplayBattery*(packed: int) =
  ## A library's reading into this (the host's) copy.
  if (packed and (1 shl 16)) != 0:
    displayBatteryReading.store(packed)

proc takeDisplayBattery*(): Option[DisplayBattery] =
  ## The newest reading, cleared on read.
  let packed = takePackedDisplayBattery()
  if (packed and (1 shl 16)) == 0:
    return none(DisplayBattery)
  some((percent: packed and 0xFF, onBattery: (packed and (1 shl 8)) != 0))
