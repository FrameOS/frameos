## What the scene settings (system/sceneSettings/scene.nim) draw with: the
## panel's look, the UI's scale and unit, the canvas, the idle timeout and one
## render of a UI tree. The scene switcher had the same until it became a
## system app (system/apps/sceneSwitcher, docs/system-apps.md); the settings
## follow it, and this goes with them.

import std/[json, options, tables, times]
import pixie
import pixie/fileformats/svg
import frameos/types
import frameos/panel_shape
import frameos/render_scale
import frameos/scene_rhythm
import frameos/ui/layout
import frameos/ui/events
import frameos/utils/image
import frameos/utils/svg_frames

{.push overflowChecks: off, rangeChecks: off, boundChecks: off, fieldChecks: off, stackTrace: off,
  lineTrace: off.}

type
  BuiltInUiScene* = ref object of FrameScene
    paper*: bool ## drawn in e-paper's look last time (panelLook)
    slow*: bool ## a press cost a refresh last time (panelLook): taps alone

const
  # A gear, 48 units square: the teeth clockwise, the hole the other way.
  GearPath = "M20 9L21 3L27 3L28 9L32 11L36 7L41 12L37 16L39 20L45 21L45 27L39 28L37 32L41 36L36 41L32 37" &
    "L28 39L27 45L21 45L20 39L16 37L12 41L7 36L11 32L9 28L3 27L3 21L9 20L11 16L7 12L12 7L16 11Z" &
    "M17 24a7 7 0 1 0 14 0a7 7 0 1 0 -14 0Z"

proc put(node: JsonNode, key: string, value: JsonNode) {.inline.} =
  node.fields[key] = value

proc gearPath*(): string =
  ## The gear that opens the frame page.
  GearPath

proc panelLook*(frameConfig: FrameConfig, canvas: Image = nil): tuple[paper, slow: bool] =
  ## How the switcher and the settings draw for the panel: in e-paper's look
  ## (black on white, an inverted highlight) where it draws in inks
  ## (panel_shape.panelIsPaper), and hearing taps alone, waiting for every
  ## thumbnail and going back later where a press costs a refresh
  ## (panelIsFast). A board says by its panel (panel_shape.boardPanelFormat),
  ## a Pi by its device; the canvas only where neither has (an ESP32's LCD
  ## canvas is its RGB565 buffer). One proc for both: the firmware pays for
  ## one.
  let lcd = not canvas.isNil and canvas.format == pfRgb565
  when defined(frameosEmbedded):
    (panelIsPaper("", lcd), not panelIsFast("", lcd))
  else:
    if frameConfig.isNil: (false, false)
    else: (panelIsPaper(frameConfig.device, lcd), not panelIsFast(frameConfig.device, lcd))

template paperPanel*(frameConfig: FrameConfig, canvas: Image = nil): bool =
  panelLook(frameConfig, canvas).paper

template fastPanel*(frameConfig: FrameConfig, canvas: Image = nil): bool =
  not panelLook(frameConfig, canvas).slow


proc canvasSize(frameConfig: FrameConfig): (int, int) =
  if frameConfig.rotate == 90 or frameConfig.rotate == 270: (frameConfig.height, frameConfig.width)
  else: (frameConfig.width, frameConfig.height)

proc uiScale*(frameConfig: FrameConfig, width, height: int): float =
  ## The frame's render scale (render_scale.nim) for a built-in scene's UI,
  ## the switcher's and the settings', kept where they stay usable: no
  ## smaller than 3/4 and laid out on no less than 320 px, so the settings
  ## that set it can always set it back.
  clamp(frameRenderScale(frameConfig), 0.75, max(1.0, min(width, height).float / 320.0))

proc uiRoom*(frameConfig: FrameConfig, width, height: int): (int, int) =
  ## What a built-in UI is laid out on: the canvas over its scale. Its
  ## sizes come from the canvas (its `unit`), so at 1.5 everything is half
  ## as large again with less room, as a scaled JSX scene is.
  let scale = uiScale(frameConfig, width, height)
  (scaledLength(width, scale), scaledLength(height, scale))

const
  UiUnit = 480
    ## The most a built-in scene's sizes are a share of, full screen: its
    ## letters and buttons are as large on a bigger panel as on a 480 px one
    ## (laid out at the frame's render scale, which is what makes them larger:
    ## the automatic scale is 2 on a 10.3" 1872x1404 e-paper), and the bigger
    ## panel has more room for them. The switcher's `GridUnitMax`.
  DesktopUnit = 400
    ## A built-in scene's unit in a desktop's window: its letters a size from
    ## the desktops' apps (16 px in the settings).

proc panelEdge*(frameConfig: FrameConfig, image: Image): int =
  ## The panel's shorter edge, as it is turned (the canvas's without a
  ## config).
  if not frameConfig.isNil:
    let (w, h) = canvasSize(frameConfig)
    result = min(w, h)
  if result <= 0:
    result = min(image.width, image.height)

proc panelUnit*(frameConfig: FrameConfig, image: Image): int =
  ## What a built-in scene's sizes are a share of: the panel's shorter edge
  ## up to `UiUnit`, and in a window on a desktop a desktop's app's
  ## (`DesktopUnit`), so its letters keep their size there and a bigger
  ## window shows more of it, not more of the same larger. The frame's render
  ## scale (uiRoom) makes them larger, as it does every scene's.
  result = min(panelEdge(frameConfig, image), UiUnit)
  if not onDesktop.isNil and onDesktop():
    result = min(result, DesktopUnit)

template sizeUnit*(self: FrameScene, image: Image): int =
  ## A built-in scene's `unit` (its `tree`'s `sizeUnit`): the panel's
  ## (panelUnit), the same full screen, and the same in a window.
  panelUnit(self.frameConfig, image)

proc ensureCanvas*(self: FrameScene, context: ExecutionContext) =
  ## The canvas a built-in scene draws into: the host's, else one the size of
  ## the frame as it is turned.
  if not context.hasImage or context.image.isNil:
    let (w, h) = canvasSize(self.frameConfig)
    context.image = newImage(max(w, 1), max(h, 1))
    context.hasImage = true


proc isRound*(frameConfig: FrameConfig): bool =
  ## Whether the frame's panel shows only the circle inside it
  ## (frameos/panel_shape.nim): a HyperPixel 2.1 Round on a Pi, the
  ## Waveshare 1.75" AMOLED on an ESP32 (`boardPanelRound`).
  not frameConfig.isNil and panelIsRound(frameConfig.device)

proc touch*(self: FrameScene) =
  ## Somebody did something: the idle timeout starts over (a built-in
  ## scene's `drawUi`).
  self.state.put("touchedAt", newJFloat(epochTime()))


proc takesNoTaps*(frameConfig: FrameConfig, paper: bool): bool =
  ## Nothing on this frame takes a tap: e-paper whose event map binds its keys
  ## and nothing else. Every touch screen's preset binds the swipes in from
  ## its edges (fos_board.c's TOUCH_EDGE_SWIPES, device_event_map.nim, the
  ## SPA's table), so a map of keys alone is a board of keys alone: the
  ## reTerminal E1001, E1002 and E1004. A frame with no map, or any rule that
  ## is not a key's, may have a finger or a mouse, and keeps the buttons. A
  ## display that is only handed pictures (`panelHandedPictures`: a USB disk,
  ## an EMDX) takes no tap whatever its map, and never opens a list as home.
  if panelHandedPictures(if frameConfig.isNil: "" else: frameConfig.device):
    return true
  if not paper or frameConfig.isNil or frameConfig.eventMap.isNil or
      frameConfig.eventMap.kind != JArray or frameConfig.eventMap.len == 0:
    return false
  for rule in frameConfig.eventMap:
    if rule{"event"}.getStr() != "button":
      return false
  true

const
  PaperWhite = color(1, 1, 1, 1)
  Zinc950 = color(0.035, 0.035, 0.043, 1)

proc background*(paper: bool): Color =
  if paper: PaperWhite else: Zinc950

proc drawUi*(self: FrameScene, sceneId: string, tree: SvgNode, image: Image, paper, slow: bool,
    call: UiHandlerCall, idle: float, roomW, roomH: int): bool =
  ## A built-in scene's render (the switcher's, the settings'): `tree` laid
  ## out on `roomW` x `roomH` (uiRoom), drawn stretched to fill `image` as
  ## vectors, and its regions left with `call` for the pointer, which is
  ## divided by the same scale. True once nobody has touched it for `idle`
  ## seconds, when the scene goes back; until then the next render is due
  ## when that time is up.
  # Not a pass of the scene_rhythm: the panel the scene underneath left in
  # these buffers is gone, and a panel of it that is not due must not stay.
  # The buffers' records of this UI's own frames stay: forgotten at every
  # render, an LCD's next buffer never had one, and a press or a scroll step
  # was the whole UI drawn again.
  rhythmForgetCanvases(wholeFrames = false)
  let target = uiTarget(sceneId, 1)
  target.input.paper = paper
  target.input.slow = slow
  target.input.round = isRound(self.frameConfig)
  var regions: seq[UiRegion]
  let svg = layoutUiDocked(tree, roomW, roomH, target.input, regions, target.memo, sceneId,
    image.width.float32 / max(roomW, 1).float32, 0, 0)
  let bg = background(paper)
  var owed = some(bg)
  if not renderSvgFrame(svg, image, owed, wholeFrame = true, reuse = true):
    discard renderSvgIntoTarget(svg, image, owed)
  if owed.isSome:
    image.fill(bg)
  target.regions = move(regions)
  when defined(frameosWasm):
    if textsSeenOn:
      target.texts = takeTextsSeen()
  target.offsetX = 0
  target.offsetY = 0
  target.scale = image.width.float32 / max(roomW, 1).float32
  target.call = call
  if self.state{"away"}.getBool():
    # Left open in a window (docs/scene-layouts.md "Windows"): it waits for
    # whoever brings it forward again, and draws again when something does.
    self.refreshInterval = idle
    self.refreshIntervalDefault = idle
    return false
  let
    now = epochTime()
    since = now - self.state{"touchedAt"}.getFloat(now)
  result = since >= idle
  self.refreshInterval = if result: idle else: max(idle - since, 1.0)
  # What a layout around it goes by (refresh_interval.ownRefreshInterval).
  self.refreshIntervalDefault = self.refreshInterval

{.pop.}
