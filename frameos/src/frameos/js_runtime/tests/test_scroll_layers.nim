import std/[json, math, strutils, unittest]
import pixie

import frameos/js_runtime/app_runtime
import frameos/types
import frameos/values
import frameos/utils/font # the typeface resolver the layout's text uses
import frameos/utils/svg_frames
import frameos/utils/memory
import frameos/ui/events
import frameos/ui/layout
from pixie/fileformats/svg import svgCopiedForTest

# A box that scrolls up and down is drawn as a layer (ui/layout.nim UiLayer,
# utils/svg_frames.nim drawScrollLayer): its content keeps its pixels, a
# scroll copies the rows in sight. Each picture is held to the same UI drawn
# whole without layers, to a level of a channel: the layer draws its content
# at another whole-pixel translation than the viewport does, and float32
# rounds an anti-aliased edge's coverage a hair differently there (as the
# same row drawn at two scrolls already differs). On 565, a dither's step
# more.

proc testLogger(config: FrameConfig): Logger =
  var logger = Logger(frameConfig: config, enabled: true)
  logger.log = proc(payload: JsonNode) = discard
  logger.enable = proc() = logger.enabled = true
  logger.disable = proc() = logger.enabled = false
  logger

type Ui = object
  runtime: JsAppRuntime
  owner: AppRoot
  scene: FrameScene

const
  W = 160
  H = 120

proc newUi(source: string, id: string, scale = 1.0): Ui =
  let config = FrameConfig(width: W, height: H, rotate: 0, renderScale: scale, scalingMode: "cover", debug: true,
    saveAssets: %*false, assetsPath: "/tmp")
  result.scene = FrameScene(id: id.SceneId, frameConfig: config, state: %*{}, logger: testLogger(config))
  result.owner = AppRoot(nodeId: 1.NodeId, nodeName: "ui", scene: result.scene, frameConfig: config)
  result.runtime = newJsAppRuntime(category = "data", outputType = "image", source = source,
    sourceName = "app.tsx")

proc render(ui: Ui, target: Image): Image =
  let context = ExecutionContext(scene: ui.scene, event: "render", payload: %*{},
    hasImage: false, loopIndex: 0, loopKey: ".", nextSleep: -1,
    decodeTargetImage: target, decodeTargetNodeId: 1.NodeId, decodeTargetScalingMode: "stretch",
    wholeFrame: true)
  ui.runtime.get(ui.owner, %*{}, context).asImage()

# A header over a list of rows that scrolls; a row's colour can change
# (`lit`), a row can be put in (`more`), and the last five can be renamed
# (`far`).
const list = """
export function get(app) {
  const rows = []
  const n = 60 + (app.state.more ?? 0)
  for (let i = 0; i < n; i++) {
    const lit = i === app.state.lit
    rows.push(
      <div key={i} className={`h-[18px] px-1 flex items-center gap-1 text-xs ${lit ? 'bg-amber-300' : i % 2 ? 'bg-slate-200' : 'bg-white'}`}>
        <div className="w-[10px] h-[10px] rounded-full bg-sky-600" />
        {app.state.far && i >= 55 ? `Far away ${i}` : `Row ${i}`}
      </div>
    )
  }
  return (
    <div className="w-full h-full flex flex-col bg-slate-800">
      <div className="h-[16px] px-1 text-xs text-white">Header</div>
      <div className="flex-1 overflow-y-auto bg-white" scrollTop={app.state.y ?? 0}>{rows}</div>
    </div>
  )
}
"""

proc differing(a, b: Image, tolerance: int): int =
  for y in 0 ..< H:
    for x in 0 ..< W:
      let (p, q) = (a[x, y], b[x, y])
      if abs(p.r.int - q.r.int) > tolerance or abs(p.g.int - q.g.int) > tolerance or
          abs(p.b.int - q.b.int) > tolerance:
        inc result

proc newCanvas(rgb565: bool): Image =
  if rgb565: newImage565(W, H) else: newImage(W, H)

proc scrollThrough(rgb565: bool, id: string, memory = 0, tolerance = 1,
    scale = 1.0): tuple[worst: int, layered: bool, copied: int] =
  forgetPanelFrames()
  availableRenderBytesOverride = memory
  defer: availableRenderBytesOverride = 0
  let
    ui = newUi(list, id, scale)
    plain = newUi(list, id & "-plain", scale)
  var bufs: array[3, Image]
  for b in 0 .. 2:
    bufs[b] = newCanvas(rgb565)
  # Down a row at a time and by screenfuls, back up, a row lit and one put in.
  let steps = [0, 17, 34, 51, 68, 85, 102, 300, 317, 334, 351, 600, 617, 900, 917, 934,
    700, 683, 666, 400, 383, 120, 103, 0, 0, 18, 36, 54, 72, 90]
  for i, y in steps:
    ui.scene.state["y"] = %*y
    # A layer shows at a whole pixel of the canvas: the whole render there too.
    let down = H.float / round(H.float / scale)
    plain.scene.state["y"] = %*(round(y.float * down) / down)
    if i == 9:
      ui.scene.state["lit"] = %*20
      plain.scene.state["lit"] = %*20
    if i == 20:
      ui.scene.state["more"] = %*3
      plain.scene.state["more"] = %*3
    let target = bufs[i mod 3]
    beginPanelFrame(target.bufferPointer, 0)
    scrollLayersOn = true
    svgCopiedForTest = 0
    discard ui.render(target)
    endPanelFrame()
    result.layered = result.layered or scrollLayerBytes() > 0
    result.copied += svgCopiedForTest
    scrollLayersOn = false
    let budget = availableRenderBytesOverride
    availableRenderBytesOverride = 0
    let whole = newCanvas(rgb565)
    discard plain.render(whole)
    availableRenderBytesOverride = budget
    scrollLayersOn = true
    let off = differing(target, whole, if rgb565: 8 + tolerance else: tolerance)
    checkpoint "step " & $i & " (y " & $y & "): " & $off & " pixels differ"
    result.worst = max(result.worst, off)

suite "scroll layers":
  # The layer itself, scrolled through state: a box is one at rest too here
  # (a frame makes one only while a box moves, the last test).
  scrollLayersAtRest = true
  test "a list scrolled over three buffers is what a whole render draws":
    let (worst, layered, copied) = scrollThrough(false, "tests/scroll-layer-rgbx")
    check layered
    check worst == 0
    # The rows in sight copied into the frame, row for row (pixie's copy of a
    # picture in the target's own format), not drawn.
    check copied > 0

  test "on a 565 canvas, within a dither's step":
    let (worst, layered, _) = scrollThrough(true, "tests/scroll-layer-565")
    check layered
    check worst == 0

  test "at a render scale the ring is the canvas's pixels: rows copied, as sharp as a whole render":
    # The ring was the UI's own size, stretched onto the canvas at every
    # picture: the scene list of a 410x502 watch at 1.5 or 2 crawled under the
    # finger, and blurred (2026-12-22). 1.28 leaves no edge of a box on a
    # whole pixel, and a layout rounded to another scale across than down.
    # There a row's edge between two pixels is a step of its coverage (a
    # quarter) more or less by a hair of its place, layer or not: one step
    # allowed, which no blurred letter keeps to.
    for scale in [2.0, 1.5, 1.28, 0.5]:
      for rgb565 in [false, true]:
        let (worst, layered, copied) = scrollThrough(rgb565, "tests/scroll-layer-scale-" & $scale & $rgb565,
          tolerance = (if scale == 1.28: 64 else: 4), scale = scale)
        checkpoint "scale " & $scale & " 565 " & $rgb565 & ": " & $worst & " differ, " & $copied & " copied"
        check layered
        check worst == 0
        check copied > 0

  test "a ring a little taller than the box: the rows in sight wrap round it":
    # A ring of 130 rows (the box's 104 and a quarter more) of a list 1,100
    # tall: a scroll draws only the rows that come into sight, where they lie
    # in the ring, and the rows in sight are two pictures where they wrap. A
    # shape a strip's edge cuts is drawn in two parts, and a pixel of its
    # edge on the cut can be a few levels off (3 of 255 here). Every test
    # here scrolls through the ring so.
    let (worst, layered, _) = scrollThrough(true, "tests/scroll-layer-ring", memory = 2_400_000)
    check layered
    check worst == 0
    let (worst2, layered2, _) = scrollThrough(false, "tests/scroll-layer-ring-rgbx", memory = 2_400_000, tolerance = 4)
    check layered2
    check worst2 == 0

  test "a layer drawn again keeps its window: it is not made anew at every scroll":
    # The room a layout is offered counts the layers it holds already, or a
    # layer that took the budget left none for itself the next time.
    forgetPanelFrames()
    # A board's memory: room for the ring past the 2 MB a render keeps.
    availableRenderBytesOverride = 2_400_000
    defer: availableRenderBytesOverride = 0
    let ui = newUi(list, "tests/scroll-layer-kept")
    var bufs: array[3, Image]
    for b in 0 .. 2:
      bufs[b] = newCanvas(true)
    var sizes: seq[int]
    for i, y in [0, 17, 34, 51, 68]:
      ui.scene.state["y"] = %*y
      let target = bufs[i mod 3]
      beginPanelFrame(target.bufferPointer, 0)
      discard ui.render(target)
      endPanelFrame()
      sizes.add scrollLayerBytes()
    checkpoint $sizes
    for s in sizes:
      check s > 0

  test "what changes away from the rows the ring holds draws none of them":
    # Five rows' names changed far below what shows (more elements than the
    # eight in a row after which a viewport's are damage whole): boxes where
    # they lie, out of the rows the ring holds, so no row is drawn now; they
    # are drawn when they come into sight. A piece of the scene list built
    # as it scrolls redrew the whole ring (11 ms of 13 on a host).
    forgetPanelFrames()
    let ui = newUi(list, "tests/scroll-layer-far")
    var bufs: array[2, Image]
    for b in 0 .. 1:
      bufs[b] = newCanvas(true)
    for i in 0 .. 1:
      ui.scene.state["far"] = %*(i == 1)
      layerRowsDrawnForTest = 0
      beginPanelFrame(bufs[i].bufferPointer, 0)
      discard ui.render(bufs[i])
      endPanelFrame()
      check scrollLayerBytes() > 0
      if i == 1:
        check layerRowsDrawnForTest == 0

  test "a layer refused for want of room draws as before, scrolls and changes included":
    # Another UI's layer holds the budget (a scene left behind on the frame):
    # this list is refused a layer at every render, and every picture is
    # still the whole render's.
    forgetPanelFrames()
    availableRenderBytesOverride = 2_300_000
    defer: availableRenderBytesOverride = 0
    let other = newUi(list, "tests/scroll-layer-other")
    let first = newCanvas(true)
    beginPanelFrame(first.bufferPointer, 0)
    discard other.render(first)
    endPanelFrame()
    check scrollLayerBytes() > 0
    # What its ring took: what is left keeps no room for another.
    availableRenderBytesOverride = 2_300_000 - scrollLayerBytes() - 200_000
    let ui = newUi(list, "tests/scroll-layer-refused")
    let plain = newUi(list, "tests/scroll-layer-refused-plain")
    var bufs: array[3, Image]
    for b in 0 .. 2:
      bufs[b] = newCanvas(true)
    for i in 0 ..< 12:
      let y = i * 17
      for u in [ui, plain]:
        u.scene.state["y"] = %*y
        u.scene.state["lit"] = %*(i div 3)
      let target = bufs[i mod 3]
      beginPanelFrame(target.bufferPointer, 0)
      discard ui.render(target)
      endPanelFrame()
      scrollLayersOn = false
      let budget = availableRenderBytesOverride
      availableRenderBytesOverride = 0
      let whole = newCanvas(true)
      discard plain.render(whole)
      availableRenderBytesOverride = budget
      scrollLayersOn = true
      let off = differing(target, whole, 9)
      if off > 0:
        checkpoint "step " & $i & " (y " & $y & "): " & $off & " pixels differ"
      check off == 0

  test "an app's layers go with it: a closed scene keeps no memory a scene after it needs":
    # The scene list on a SenseCAP kept 800 KB after it closed, and the
    # Browser opened next ran out of memory in the renders it drew.
    forgetPanelFrames()
    let ui = newUi(list, "tests/scroll-layer-gone")
    let target = newCanvas(true)
    beginPanelFrame(target.bufferPointer, 0)
    discard ui.render(target)
    endPanelFrame()
    check scrollLayerBytes() > 0
    # The box's rows and a quarter more at most, however much room there is.
    check scrollLayerBytes() <= (104 + 26) * W * 2
    releaseJsAppRuntime(ui.owner)
    check scrollLayerBytes() == 0

  test "a frame makes a layer only while a box moves: a finger on it, a glide":
    # At rest the box is drawn as before and holds no memory: a scene's next
    # get() (a page a tap opens) has it. A finger dragging the list makes the
    # layer; the whole get() after the box came to rest lets it go first.
    scrollLayersAtRest = false
    defer: scrollLayersAtRest = true
    forgetPanelFrames()
    let id = "tests/scroll-layer-moving"
    let ui = newUi(list, id)
    var bufs: array[2, Image]
    for b in 0 .. 1:
      bufs[b] = newCanvas(true)
    var n = 0
    proc frame() =
      let target = bufs[n mod 2]
      inc n
      beginPanelFrame(target.bufferPointer, 0)
      discard ui.render(target)
      endPanelFrame()
    ui.scene.state["y"] = %*0
    frame()
    ui.scene.state["y"] = %*40 # a scroll asked by the scene: no finger
    frame()
    check scrollLayerBytes() == 0
    proc at(x, y: int): JsonNode = %*{"x": x, "y": y, "pointerId": 1, "pointerType": "touch"}
    discard dispatchUiEvent(id, "pointerDown", at(80, 100))
    for i in 1 .. 6:
      discard dispatchUiEvent(id, "pointerMove", at(80, 100 - i * 8))
      frame()
    check uiTarget(id, 1, create = false).inMotion
    check scrollLayerBytes() > 0
    # A press lost (a cancel) lets the box go where it is: no glide.
    discard dispatchUiEvent(id, "pointerCancel", at(80, 52))
    check not uiTarget(id, 1, create = false).inMotion
    ui.scene.state["lit"] = %*3 # a whole get() at rest
    frame()
    check scrollLayerBytes() == 0

  test "a layer stays through a get() its box's own scroll asked for, and goes before any other":
    # A list that builds the rows it scrolled to (its onScroll asks for a
    # whole get(), the scene list's pieces) keeps its ring through that get()
    # as it comes to rest: drawn again whole, its worst frame was 250 ms on a
    # SenseCAP Indicator. A tap's handler asks for one too: that get() has the
    # memory (a Browser's page opened by a link).
    scrollLayersAtRest = false
    defer: scrollLayersAtRest = true
    forgetPanelFrames()
    const asking = """
export function get(app) {
  const rows = []
  for (let i = 0; i < 60; i++) {
    rows.push(
      <div key={i} className={`h-[18px] px-1 text-xs ${i % 2 ? 'bg-slate-200' : 'bg-white'}`}
        onClick={() => frameos.setState('picked', i)}>{`Row ${i}`}</div>
    )
  }
  return (
    <div className="w-full h-full flex flex-col bg-slate-800">
      <div className="h-[16px] px-1 text-xs text-white">Header</div>
      <div className="flex-1 overflow-y-auto bg-white" onScroll={() => {}}>{rows}</div>
    </div>
  )
}
"""
    let id = "tests/scroll-layer-asked"
    let ui = newUi(asking, id)
    var bufs: array[2, Image]
    for b in 0 .. 1:
      bufs[b] = newCanvas(true)
    var n = 0
    proc frame() =
      let target = bufs[n mod 2]
      inc n
      beginPanelFrame(target.bufferPointer, 0)
      discard ui.render(target)
      endPanelFrame()
    frame()
    proc at(x, y: int): JsonNode = %*{"x": x, "y": y, "pointerId": 1, "pointerType": "touch"}
    discard dispatchUiEvent(id, "pointerDown", at(80, 100))
    for i in 1 .. 5:
      discard dispatchUiEvent(id, "pointerMove", at(80, 100 - i * 8))
      frame()
    check scrollLayerBytes() > 0
    # The last move's onScroll asks for a whole get(); the finger is gone
    # before the frame comes.
    discard dispatchUiEvent(id, "pointerMove", at(80, 52))
    discard dispatchUiEvent(id, "pointerCancel", at(80, 52))
    check not uiTarget(id, 1, create = false).inMotion
    frame()
    check scrollLayerBytes() > 0
    # A tap on a row: its handler asks for the get(), and the ring goes first.
    check dispatchUiEvent(id, "tap", at(80, 60))
    frame()
    check ui.scene.state{"picked"}.getInt(-1) >= 0
    check scrollLayerBytes() == 0

  test "a finger on a list makes its ring, drawn between frames; the first move copies":
    # The press's frame draws the list as before and keeps its content; the
    # time before the finger moves parses it and draws the rows in sight
    # (scrollLayersIdle); the first move then draws only the rows it scrolls
    # in, where the whole ring at once was 110 ms of a SenseCAP's first frame.
    scrollLayersAtRest = false
    defer: scrollLayersAtRest = true
    forgetPanelFrames()
    let id = "tests/scroll-layer-press"
    let ui = newUi(list, id)
    let plain = newUi(list, "tests/scroll-layer-press-plain")
    var bufs: array[2, Image]
    for b in 0 .. 1:
      bufs[b] = newCanvas(true)
    var n = 0
    proc frame(): Image =
      result = bufs[n mod 2]
      inc n
      beginPanelFrame(result.bufferPointer, 0)
      discard ui.render(result)
      endPanelFrame()
    discard frame()
    proc at(x, y: int): JsonNode = %*{"x": x, "y": y, "pointerId": 1, "pointerType": "touch"}
    discard dispatchUiEvent(id, "pointerDown", at(80, 100))
    check uiTarget(id, 1, create = false).pressingScroller
    discard frame()
    check scrollLayerBytes() > 0
    check scrollLayersIdlePending()
    var slices = 0
    while scrollLayersIdle(48) and slices < 100:
      inc slices
    check not scrollLayersIdlePending()
    check slices > 0
    layerRowsDrawnForTest = 0
    discard dispatchUiEvent(id, "pointerMove", at(80, 90))
    discard dispatchUiEvent(id, "pointerMove", at(80, 80))
    let target = frame()
    check uiTarget(id, 1, create = false).inMotion
    checkpoint "rows drawn by the first move: " & $layerRowsDrawnForTest
    check layerRowsDrawnForTest < 40
    # And it is what a whole render of the same scroll draws.
    let scrolled = uiTarget(id, 1, create = false).input.scrolls
    var y = 0'f32
    for (_, _, sy) in scrolled:
      y = max(y, sy)
    plain.scene.state["y"] = %*int(y)
    scrollLayersOn = false
    let whole = newCanvas(true)
    discard plain.render(whole)
    scrollLayersOn = true
    check differing(target, whole, 9) == 0

  test "a ring counts as room for what is kept: interpreters stay where its bytes would let them":
    # The scene list's ring under a finger took a SenseCAP Indicator's
    # headroom under the floor the interpreters and a covered scene are kept
    # to: the scene under the list went, with a 58 ms collection in the drag.
    # The ring is the first thing the release hook takes: it is room.
    scrollLayersAtRest = false
    defer:
      scrollLayersAtRest = true
      availableRenderBytesOverride = 0
    forgetScrollLayers()
    let id = "tests/scroll-layer-room"
    let ui = newUi(list, id)
    let target = newCanvas(true)
    discard ui.render(target)
    proc at(x, y: int): JsonNode = %*{"x": x, "y": y, "pointerId": 1, "pointerType": "touch"}
    discard dispatchUiEvent(id, "pointerDown", at(80, 100))
    discard dispatchUiEvent(id, "pointerMove", at(80, 80))
    discard ui.render(target)
    let ring = scrollLayerBytes()
    check ring > 0
    discard keepIdleInterpreters() # settles a decode an earlier test made (its floor is 2 MB)
    availableRenderBytesOverride = KeepInterpretersBytes - ring div 2
    check headroomBesideCaches() >= KeepInterpretersBytes
    check keepIdleInterpreters()
    forgetScrollLayers()
    check not keepIdleInterpreters()

  test "uiMoving: a finger on a box that scrolls, a drag, a glide; not a box at rest":
    scrollLayersAtRest = false
    defer: scrollLayersAtRest = true
    let id = "tests/scroll-layer-moving"
    let ui = newUi(list, id)
    let target = newCanvas(true)
    discard ui.render(target)
    check not uiMoving([id])
    proc at(x, y: int): JsonNode = %*{"x": x, "y": y, "pointerId": 1, "pointerType": "touch"}
    discard dispatchUiEvent(id, "pointerDown", at(80, 100))
    check uiMoving([id])
    check not uiMoving(["another scene"]) # another scene's UI is not asked
    discard dispatchUiEvent(id, "pointerMove", at(80, 70))
    check uiMoving([id])
    discard dispatchUiEvent(id, "pointerUp", at(80, 70)) # no time stamps: no glide
    check not uiMoving([id])

  test "a ring is aligned, and a frame hands its rows to the block copier whole":
    # An ESP32 copies a frame's rows of a ring by DMA (fos_dma_copy.c), which
    # wants a 64-byte aligned block: the ring is made so, and a box as wide as
    # the canvas is one block a picture.
    let ring = newImageAligned(pfRgb565, 200, 30, 64)
    check (cast[uint](ring.pixelAddr(ring.dataIndex(0, 0))) and 63) == 0
    let ringX = newImageAligned(pfRgbx, 200, 30, 64)
    check (cast[uint](ringX.pixelAddr(ringX.dataIndex(0, 0))) and 63) == 0
    var blocks {.global.}: seq[int]
    blocks.setLen(0)
    let saved = blockCopier
    blockCopier = proc(dst, src: pointer, bytes: csize_t): bool {.cdecl, gcsafe, raises: [].} =
      {.cast(gcsafe).}:
        blocks.add bytes.int
      false # copied by pixie after all
    defer: blockCopier = saved
    scrollLayersAtRest = false
    defer: scrollLayersAtRest = true
    forgetPanelFrames()
    let id = "tests/scroll-layer-blocks"
    let ui = newUi(list, id)
    let plain = newUi(list, "tests/scroll-layer-blocks-plain")
    var bufs: array[2, Image]
    for b in 0 .. 1:
      bufs[b] = newCanvas(true)
    var n = 0
    proc frame(): Image =
      result = bufs[n mod 2]
      inc n
      beginPanelFrame(result.bufferPointer, 0)
      discard ui.render(result)
      endPanelFrame()
    discard frame()
    proc at(x, y: int): JsonNode = %*{"x": x, "y": y, "pointerId": 1, "pointerType": "touch"}
    discard dispatchUiEvent(id, "pointerDown", at(80, 100))
    discard frame()
    var target: Image
    for y in [90, 75, 60]:
      discard dispatchUiEvent(id, "pointerMove", at(80, y))
      target = frame()
    check blocks.len > 0
    for bytes in blocks:
      check bytes mod (W * 2) == 0 # whole rows of the canvas
    let scrolled = uiTarget(id, 1, create = false).input.scrolls
    var y = 0'f32
    for (_, _, sy) in scrolled:
      y = max(y, sy)
    plain.scene.state["y"] = %*int(y)
    scrollLayersOn = false
    let whole = newCanvas(true)
    discard plain.render(whole)
    scrollLayersOn = true
    check differing(target, whole, 9) == 0
    forgetUiTarget(id, 1)

  test "a box a little narrower than the canvas: its ring is as wide as the canvas, its rows one block":
    # A list in a layout's window (the scene list in the Windows 98 one: 472 of
    # a 480 panel) has no rows that are whole rows of the panel; its ring is
    # as wide as the canvas with the box at its column, the columns around it
    # scratch, given the canvas's own pixels before the block goes.
    const narrow = list.replace("<div className=\"w-full h-full flex flex-col bg-slate-800\">",
      "<div className=\"w-full h-full flex flex-col bg-slate-800 px-[4px]\">")
    doAssert narrow != list
    var blocks {.global.}: seq[int]
    blocks.setLen(0)
    let saved = blockCopier
    blockCopier = proc(dst, src: pointer, bytes: csize_t): bool {.cdecl, gcsafe, raises: [].} =
      {.cast(gcsafe).}:
        blocks.add bytes.int
      copyMem(dst, src, bytes.int) # taken, as a DMA would
      true
    defer: blockCopier = saved
    scrollLayersAtRest = false
    defer: scrollLayersAtRest = true
    forgetPanelFrames()
    forgetScrollLayers()
    let id = "tests/scroll-layer-narrow"
    let ui = newUi(narrow, id)
    let plain = newUi(narrow, "tests/scroll-layer-narrow-plain")
    var bufs: array[2, Image]
    for b in 0 .. 1:
      bufs[b] = newCanvas(true)
    var n = 0
    proc frame(): Image =
      result = bufs[n mod 2]
      inc n
      beginPanelFrame(result.bufferPointer, 0)
      discard ui.render(result)
      endPanelFrame()
    discard frame()
    proc at(x, y: int): JsonNode = %*{"x": x, "y": y, "pointerId": 1, "pointerType": "touch"}
    discard dispatchUiEvent(id, "pointerDown", at(80, 100))
    discard frame()
    var target: Image
    for y in [90, 75, 60, 45]:
      discard dispatchUiEvent(id, "pointerMove", at(80, y))
      target = frame()
    check blocks.len > 0
    for bytes in blocks:
      check bytes mod (W * 2) == 0 # whole rows of the canvas, its edges with them
    let scrolled = uiTarget(id, 1, create = false).input.scrolls
    var y = 0'f32
    for (_, _, sy) in scrolled:
      y = max(y, sy)
    plain.scene.state["y"] = %*int(y)
    scrollLayersOn = false
    let whole = newCanvas(true)
    discard plain.render(whole)
    scrollLayersOn = true
    check differing(target, whole, 9) == 0
    forgetUiTarget(id, 1)

  test "no room for a ring as wide as the canvas: the box's own width, not none":
    const narrow = list.replace("<div className=\"w-full h-full flex flex-col bg-slate-800\">",
      "<div className=\"w-full h-full flex flex-col bg-slate-800 px-[4px]\">")
    scrollLayersAtRest = false
    defer:
      scrollLayersAtRest = true
      availableRenderBytesOverride = 0
    forgetPanelFrames()
    forgetScrollLayers()
    # The box: 8 px narrower than the canvas, under a 16 px header.
    const
      vw = W - 8
      vh = H - 16
    # Room (two fifths of the headroom) between the two rings at the box's height.
    availableRenderBytesOverride = 5 * ((vw * vh * 2 + W * vh * 2) div 2) div 2
    let id = "tests/scroll-layer-fallback"
    let ui = newUi(narrow, id)
    let plain = newUi(narrow, "tests/scroll-layer-fallback-plain")
    var bufs: array[2, Image]
    for b in 0 .. 1:
      bufs[b] = newCanvas(true)
    var n = 0
    proc frame(): Image =
      result = bufs[n mod 2]
      inc n
      beginPanelFrame(result.bufferPointer, 0)
      discard ui.render(result)
      endPanelFrame()
    discard frame()
    proc at(x, y: int): JsonNode = %*{"x": x, "y": y, "pointerId": 1, "pointerType": "touch"}
    discard dispatchUiEvent(id, "pointerDown", at(80, 100))
    discard frame()
    var target: Image
    for y in [90, 75, 60]:
      discard dispatchUiEvent(id, "pointerMove", at(80, y))
      target = frame()
    checkpoint "ring bytes " & $scrollLayerBytes()
    # The box's own width (rows of 152 pixels), not the canvas's (160).
    check scrollLayerBytes() > 0
    check scrollLayerBytes() mod (vw * 2) == 0 and scrollLayerBytes() mod (W * 2) != 0
    let scrolled = uiTarget(id, 1, create = false).input.scrolls
    var y = 0'f32
    for (_, _, sy) in scrolled:
      y = max(y, sy)
    plain.scene.state["y"] = %*int(y)
    scrollLayersOn = false
    let whole = newCanvas(true)
    discard plain.render(whole)
    scrollLayersOn = true
    check differing(target, whole, 9) == 0
    forgetUiTarget(id, 1)

  test "a wide ring kept while the room is short of another: no ring made again every frame":
    # A SenseCAP Indicator's ring, 480 wide in its 472 window, took the room a
    # ring of either width would need next: frame after frame it was let go,
    # made again or refused, and the list was drawn whole.
    const narrow = list.replace("<div className=\"w-full h-full flex flex-col bg-slate-800\">",
      "<div className=\"w-full h-full flex flex-col bg-slate-800 px-[4px]\">")
    scrollLayersAtRest = false
    defer:
      scrollLayersAtRest = true
      availableRenderBytesOverride = 0
    forgetPanelFrames()
    forgetScrollLayers()
    const
      vw = W - 8
      vh = H - 14
    # Room for the wide ring and not much more.
    availableRenderBytesOverride = 3 * (W * (vh + 4) * 2)
    let id = "tests/scroll-layer-kept-wide"
    let ui = newUi(narrow, id)
    var bufs: array[2, Image]
    for b in 0 .. 1:
      bufs[b] = newCanvas(true)
    var n = 0
    proc frame(): Image =
      result = bufs[n mod 2]
      inc n
      beginPanelFrame(result.bufferPointer, 0)
      discard ui.render(result)
      endPanelFrame()
    discard frame()
    proc at(x, y: int): JsonNode = %*{"x": x, "y": y, "pointerId": 1, "pointerType": "touch"}
    discard dispatchUiEvent(id, "pointerDown", at(80, 100))
    discard frame()
    # The time before the finger moves draws the ring (the board's idle wait).
    var slices = 0
    while scrollLayersIdle(48) and slices < 100:
      inc slices
    let first = scrollLayerBytes()
    checkpoint "ring bytes " & $first
    check first > 0 and first mod (W * 2) == 0 # the canvas's width
    layerRowsDrawnForTest = 0
    for y in [90, 86, 82, 78, 74, 70]:
      discard dispatchUiEvent(id, "pointerMove", at(80, y))
      discard frame()
      checkpoint "rows so far " & $layerRowsDrawnForTest
      check scrollLayerBytes() == first
    # Rows scrolled in, never the ring whole again.
    check layerRowsDrawnForTest < vh
    forgetUiTarget(id, 1)

suite "a render dropped for a tap":
  test "a press waiting when a render is about to draw: nothing drawn, its kept frame kept, the next one draws":
    # docs/jsx-ui.md "A render dropped for a tap": the host says a press is
    # waiting (an ESP32's touch queue); the render lays out and draws nothing,
    # and the buffer's kept frame goes back on the shelf, so the next render
    # into it still repaints only what changed. Never two in a row.
    forgetPanelFrames()
    let ui = newUi("""
      let n = 0
      export function get(app) {
        n++
        return <div className="w-full h-full bg-white flex"><div onClick={() => n++} className={`w-20 h-20 ${app.state.on ? 'mt-10 bg-red-500' : 'bg-blue-500'}`} /></div>
      }
    """, "tests/drop")
    let target = newImage(W, H)
    proc frame(): Image =
      beginPanelFrame(target.bufferPointer, 0)
      result = ui.render(target)
      endPanelFrame()
    discard frame()
    check target[5, 5] == rgbx(0x3b, 0x82, 0xf6, 255)
    proc buttonY(): float32 =
      for r in uiTarget("tests/drop", 1).regions:
        if r.handlers[ueClick] > 0: return r.y
      -1
    check buttonY() == 0
    var asked = 0
    renderDropAsked = proc(): bool {.nimcall, gcsafe, raises: [].} =
      {.cast(gcsafe).}:
        inc asked
      true
    defer: renderDropAsked = nil
    ui.scene.state["on"] = %*true
    discard frame()
    check takeRenderDropped()
    check asked == 1
    check target[5, 5] == rgbx(0x3b, 0x82, 0xf6, 255) # nothing drawn
    # Its regions are kept as a render that drew would keep them: the
    # button where this layout put it, with this tree's handler.
    check buttonY() == 40
    # The next one draws, whatever is waiting: never two in a row. Its kept
    # frame was put back: only the box repainted, not the page.
    target[150, 100] = rgbx(1, 2, 3, 255) # outside the box: a repaint of the damage leaves it
    discard frame()
    check not takeRenderDropped()
    check target[5, 45] == rgbx(0xef, 0x44, 0x44, 255)
    check target[150, 100] == rgbx(1, 2, 3, 255)

  test "a press that comes while the frame is drawn: the draw is given up, the next one is a whole render's":
    # Into a buffer nobody sees yet (an LCD's back buffer) the draw stops at
    # the next check (every 16 items) once the host says a press waits; the
    # buffer holds its last frame but where the draw was, and the next render
    # into it draws there again with what changed.
    forgetPanelFrames()
    let ui = newUi(list, "tests/drop-mid")
    let plain = newUi(list, "tests/drop-mid-plain")
    let target = newImage(W, H)
    proc frame(): Image =
      beginPanelFrame(target.bufferPointer, 0)
      result = ui.render(target)
      endPanelFrame()
    discard frame()
    var asks {.global.} = 0
    asks = 0
    renderDropAsked = proc(): bool {.nimcall, gcsafe, raises: [].} =
      {.cast(gcsafe).}:
        inc asks
        result = asks > 1 # not yet at the check before the draw; then it has come
    defer: renderDropAsked = nil
    ui.scene.state["lit"] = %*2
    ui.scene.state["y"] = %*30
    discard frame()
    check takeRenderDropped()
    check asks >= 2
    renderDropAsked = nil
    discard frame()
    check not takeRenderDropped()
    plain.scene.state["lit"] = %*2
    plain.scene.state["y"] = %*30
    let whole = newImage(W, H)
    discard plain.render(whole)
    check differing(target, whole, 1) == 0

  test "a draw given up keeps the buffer's frame with the boxes it was drawing: the next one repaints those":
    forgetPanelFrames()
    let ui = newUi(list, "tests/drop-dirty")
    let plain = newUi(list, "tests/drop-dirty-plain")
    let target = newImage(W, H)
    proc frame(): Image =
      beginPanelFrame(target.bufferPointer, 0)
      result = ui.render(target)
      endPanelFrame()
    discard frame()
    var asks {.global.} = 0
    asks = 0
    renderDropAsked = proc(): bool {.nimcall, gcsafe, raises: [].} =
      {.cast(gcsafe).}:
        inc asks
        result = asks > 1
    defer: renderDropAsked = nil
    ui.scene.state["lit"] = %*3 # one row lit: a small box drawn, given up
    discard frame()
    check takeRenderDropped()
    renderDropAsked = nil
    ui.scene.state["lit"] = %*4 # and another changed before the next render
    discard frame()
    check not takeRenderDropped()
    checkpoint "repainted " & $svgFramePixelsForTest
    check svgFramePixelsForTest > 0 and svgFramePixelsForTest < W * H # not the whole frame
    plain.scene.state["lit"] = %*4
    let whole = newImage(W, H)
    discard plain.render(whole)
    check differing(target, whole, 1) == 0
