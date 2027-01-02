## Repainting only what changed, for a scene whose whole frame is one SVG.
##
## An LCD's canvas is the panel's own back frame buffer (embedded_runtime
## `panelCanvas`), and with its buffers drawn in turn (three on the SenseCAP
## Indicator) each one holds a frame from a few renders back. When a render
## draws nothing but one SVG straight into that
## buffer — the scene's render is a single fused node (ExecutionContext's
## `wholeFrame`) and the SVG begins with an opaque full-canvas rect — and
## nothing else has written into the buffer since (the firmware's write
## generation for it), the buffer holds exactly that SVG's render. The next
## render into it then repaints the boxes pixie's `damageRects` finds between
## the two SVGs, each drawing only the elements over it, and leaves the rest
## as it is: for DVD Logo Bounce on the SenseCAP Indicator, a box around the
## logo instead of 230,400 pixels; for a JSX home panel whose switch was
## flipped, that card and the count it changed, not the canvas between them.
##
## The record is taken off the shelf when a render into the buffer begins
## and put back only by a render that drew the buffer whole this way, so a
## render of anything else, a failed one or a write the firmware made leaves
## no record behind.
##
## A buffer with no record of its own (the first renders after a scene came
## up, two of the SenseCAP's three buffers) starts from the newest other
## buffer that still holds its record's frame, by that buffer's own write
## generation (`panelBufferGeneration`): its pixels are copied in, ~25 ms
## for a 480x480 RGB565 buffer, and only the damage against that frame is
## drawn. A tap right after a scene comes up costs what any other tap does.
##
## A scene drawn into a rectangle of the panel's buffer (a layout's hole, a
## split's panel) keeps a record of its own, for that rectangle. Taken off the
## shelf when the scene is about to draw there (`takePanelRegion`); a rectangle
## whose pixels came from elsewhere takes its record off the same way, unless
## they came from another of the panel's buffers by that buffer's record
## (`restorePanelRegion`: the record comes with the pixels), and every record
## goes when the buffers stop showing what they were showing
## (`forgetPanelFrames`, called on a scene switch and when something draws over
## the canvas).
##
## A `frameos.pixels` frame (js_runtime/app_runtime.nim) keeps a record of the
## same kind per buffer, the cells and palette it wrote (`PixelFrame`): off the
## shelf when a render begins, back only after a pixel frame, so the next one
## into that buffer writes only the cells whose index or color differs.

import std/options
import pixie
import pixie/fileformats/svg
import frameos/ui/display_list
import frameos/utils/canvas_log
import frameos/utils/image
import frameos/utils/memory
import frameos/render_probe

# A display list's items are read by their kind (a `case`, or a test of it
# first): on the device, without Nim's check of each variant field read
# (ui/display_list.nim). Host tests and wasm keep it.
when defined(frameosEmbedded):
  {.push fieldChecks: off.}

{.push boundChecks: off, overflowChecks: off, rangeChecks: off.}

const
  MaxRepaints = 12
    ## Boxes a frame repaints at most (pixie's damageRects joins the rest):
    ## each costs a look at every element's bounds, and those over it. Two
    ## joined are also all that lies between them drawn, and what is under
    ## them: a box that covers its own repaint hides its backdrop there, two
    ## in one repaint do not. (6 until 2027-01: nine squares in other colours
    ## were six repaints, their backdrop painted under them, 25 ms where the
    ## squares are 7.)
  CatchUpArea = 4096
    ## Damage against a buffer's own frame this large (in pixels) is worth
    ## a second damageRects, against the newest frame, to copy instead of
    ## raster what that frame already shows.
  MaxHeldFrames = 6
    ## Records kept (a parse is 16-45 KB of PSRAM on an ESP32): three frame
    ## buffers, each with a whole frame or a hole's picture and a bar's.
  LeapShare = 0.5'f32
    ## A step of this share of a box that scrolled, or more, in a box that is
    ## half the panel or more: the frame drawn whole, nothing compared. The
    ## look at a scroll (scrollMove: its every item matched,
    ## ~20 ms of an ESP-Mosaico's 480x480 scene switcher) costs about what
    ## moving the half that stays saves.
  MoveCost = 4
    ## Pixels moved for the cost of one rastered, about (a row move is a
    ## memmove; a raster blends every element over the pixel).

type
  PixelBox* = tuple[x, y, w, h: int]

  HeldFrame {.acyclic.} = ref object
    ## One record, held in one place at a time (or in none: nil); never changed
    ## while `heldFrames` has it.
    buffer: pointer
    generation: uint32
    isRegion: bool ## a rectangle of the buffer (a view), not the whole of it
    origin, width, height: int
    list: DisplayList ## the frame: a UI's list or a drawing's (ui/display_list.nim), and what its pictures and layers were at
    versions: seq[(DlItem, int32)]
    canvases: seq[tuple[image: Image, version: int]]
      ## the version of each canvas the frame showed (utils/canvas_log.nim)
    holes: seq[PixelBox]
      ## A UI's chrome around its holes (renderListAround): where the chrome
      ## did not draw, the scenes' pixels are. None: a whole frame.
    dirty: seq[PixelBox]
      ## Boxes that hold neither this frame nor the next: a draw given up
      ## there for a press (DrawDropped), drawn again by the next render.
    serial: uint32
      ## Counted up with every whole frame recorded (renderKept), 0 for any
      ## other record: of two, the newer frame has the higher one.

var
  heldFrames: seq[HeldFrame] ## oldest first
  heldSerial: uint32 ## the last whole frame's `serial`
  panelBuffer: pointer
  panelGeneration: uint32
  panelHeld: HeldFrame
  regionHeld: HeldFrame
  panelBufferGeneration*: proc(buffer: pointer): int64 {.nimcall, raises: [].}
    ## The firmware's write generation of any of the panel's buffers, -1 for
    ## one it does not know (embedded_runtime: fos_display_buffer_generation).
    ## Unset, a buffer without its own record is drawn whole.

type
  PixelPalette* = array[256, ColorRGBX]
    ## An 8-bit palette frame's colors, every index a cell can hold.
  PixelFrame* = object
    ## What a `frameos.pixels` frame left in a panel buffer: its cells and
    ## their colors, so the next frame into that buffer writes only the cells
    ## whose index or color differs.
    buffer: pointer
    generation: uint32
    width*, height*, size*: int
    palette*: PixelPalette
    cells*: seq[uint8]
    margin*: Option[Color]
      ## The background the panel holds around a grid that stops short of
      ## its edges, painted when this frame was written; none for a grid
      ## that covers the panel.

const MaxHeldPixelFrames = 4
  ## An LCD has three buffers; a panel change forgets them all anyway.

var
  heldPixelFrames: seq[PixelFrame]
  panelPixelFrame: PixelFrame
  panelHasPixelFrame: bool
  panelPaint: tuple[paints: int, known: bool, x, y, w, h: int]
    ## What this render wrote into the panel buffer through here: a controller
    ## that keeps the picture hashes only that before the upload (the IT8951,
    ## embedded_main's frameos_nim_render_damage). Known only for a render that
    ## was one SVG repainted in its own frame's damage, nothing copied in.

when defined(testing):
  var svgFramePixelsForTest* = 0
    ## Pixels the last renderSvgFrame repainted (test_svg_frames.nim).
  var svgFrameMovedForTest* = false
  var svgFrameBandsForTest* = 0
    ## The scrolls whose window came from another buffer as whole rows though
    ## it is not the panel's width (renderKept `banded`).
    ## Whether it moved a box's pixels (a scroll) before.
  var svgFrameRectsForTest*: seq[tuple[x, y, w, h: int]]
    ## The boxes it repainted, and after them the box whose pixels it moved.
  var svgFrameCopiedForTest* = 0
    ## Pixels copied in from another of the panel's buffers, since a test set it.

  proc heldPixelFrameBytesForTest*(): int =
    ## The memory the kept pixel frames hold (test_hellfire_scene.nim).
    for frame in heldPixelFrames:
      result += frame.cells.capacity

proc keep(frame: HeldFrame) =
  ## `frame` on the shelf, the oldest one off it when it is full.
  if heldFrames.len >= MaxHeldFrames:
    heldFrames.delete(0)
  heldFrames.add frame

proc beginPanelFrame*(buffer: pointer, generation: uint32) =
  ## A render into the panel buffer `buffer` begins; `generation` counts the
  ## writes the firmware made into it (anything but a render in place).
  panelBuffer = buffer
  panelGeneration = generation
  panelHeld = nil
  panelPaint = (0, false, 0, 0, 0, 0)
  for i in 0 ..< heldFrames.len:
    if heldFrames[i].buffer == buffer and not heldFrames[i].isRegion:
      panelHeld = heldFrames[i]
      heldFrames.delete(i)
      break
  # Off the list like the SVG above: whatever draws this render, only a pixel
  # frame puts it back, so a settings panel or another scene in between means
  # the next pixel frame writes every cell.
  panelHasPixelFrame = false
  for i in 0 ..< heldPixelFrames.len:
    if heldPixelFrames[i].buffer == buffer:
      panelPixelFrame = move heldPixelFrames[i]
      panelHasPixelFrame = true
      heldPixelFrames.delete(i)
      break

proc endPanelFrame*() =
  panelBuffer = nil
  panelHeld = nil
  regionHeld = nil
  panelHasPixelFrame = false
  panelPixelFrame = PixelFrame()

proc panelFrameActive*(): bool =
  ## Whether a render into the panel's own buffer is under way (beginPanelFrame).
  not panelBuffer.isNil

proc dropPanelFrame*() =
  ## The render under way draws nothing after all (a press came: app_runtime's
  ## renderDropped): the buffer holds what it held, so its records go back.
  if not panelHeld.isNil:
    keep(panelHeld)
    panelHeld = nil
  if not regionHeld.isNil:
    keep(regionHeld)
    regionHeld = nil
  if panelHasPixelFrame:
    heldPixelFrames.add move(panelPixelFrame)
    panelHasPixelFrame = false

proc regionRecord(view: Image): int =
  ## This rectangle's record for the panel's current buffer, -1 for none.
  for i in 0 ..< heldFrames.len:
    let frame = heldFrames[i]
    if frame.buffer == panelBuffer and frame.isRegion and frame.origin == view.origin and
        frame.width == view.width and frame.height == view.height:
      return i
  -1

proc takePanelRegion*(view: Image) =
  ## A scene is about to draw into this rectangle, or its pixels are about to
  ## come from another buffer: its record leaves the shelf, and only a render
  ## that draws the rectangle whole puts one back.
  regionHeld = nil
  if panelBuffer.isNil or view.isNil or view.bufferPointer != panelBuffer or not view.isView:
    return
  let i = view.regionRecord
  if i >= 0:
    regionHeld = heldFrames[i]
    heldFrames.delete(i)

proc takePanelPixelFrame*(target: Image, wholeFrame: bool): tuple[panel: bool, frame: PixelFrame] =
  ## For a frame of cells going into `target`: `panel` when it is the buffer
  ## this render began on and nothing else draws in it, and then the cells it
  ## holds, if the firmware has not written into it since (else `frame` is
  ## empty and every cell gets written).
  inc panelPaint.paints
  if panelBuffer.isNil or target.isNil or target.isView or not wholeFrame or
      target.bufferPointer != panelBuffer:
    return
  result.panel = true
  if panelHasPixelFrame and panelPixelFrame.generation == panelGeneration:
    result.frame = move panelPixelFrame
  panelHasPixelFrame = false

proc keepPanelPixelFrame*(frame: sink PixelFrame) =
  ## What the panel buffer of this render holds now.
  if panelBuffer.isNil:
    return
  heldPixelFrames.add frame
  heldPixelFrames[^1].buffer = panelBuffer
  heldPixelFrames[^1].generation = panelGeneration
  if heldPixelFrames.len > MaxHeldPixelFrames:
    heldPixelFrames.delete(0)

proc area(rects: seq[PixelBox]): int =
  for r in rects:
    result += r.w * r.h

proc takePanelPaint*(): tuple[known: bool, x, y, w, h: int] =
  ## The box this render (since beginPanelFrame) wrote the panel buffer in,
  ## when it is known (`panelPaint`); w and h 0 for a render that drew nothing.
  result = (panelPaint.paints == 1 and panelPaint.known, panelPaint.x, panelPaint.y, panelPaint.w,
    panelPaint.h)
  panelPaint = (0, false, 0, 0, 0, 0)

proc newestHeldFrame(target: Image, chrome = false): HeldFrame =
  ## The newest record of another buffer that still holds its frame (its
  ## write generation unchanged since), of the target's size, nil for none:
  ## whole frames, or `chrome`, a UI's around its holes (renderListAround).
  if panelBufferGeneration.isNil:
    return nil
  for i in countdown(heldFrames.high, 0):
    let frame = heldFrames[i]
    if frame.buffer != panelBuffer and (frame.holes.len > 0) == chrome and frame.dirty.len == 0 and
        frame.width == target.width and frame.height == target.height and frame.isRegion == target.isView and
        (not target.isView or frame.origin == target.origin) and
        panelBufferGeneration(frame.buffer) == frame.generation.int64:
      return frame
  nil

proc copyRectInRaw(target: Image, source: pointer, r: PixelBox) =
  if target.format == pfGray4:
    let raw = cast[ptr UncheckedArray[uint8]](source)
    for y in r.y ..< r.y + r.h:
      let index = target.dataIndex(r.x, y)
      copyGray4Levels(target.data8, index, raw, index, r.w)
    return
  let
    bpp = target.bytesPerPixel
    d = cast[ptr UncheckedArray[byte]](target.bufferPointer)
    s = cast[ptr UncheckedArray[byte]](source)
  if r.x == 0 and r.w == target.stride and r.h > 1:
    # Whole rows of the buffer, back to back: one block, which an ESP32
    # copies by DMA (pixie's blockCopier, fos_dma_copy.c). A frame copied in
    # from another buffer was 61 ms of the CPU's on the Advance 7.0" (768 KB),
    # a window dragged across its desktop at every move (2026-12-20).
    let
      offset = target.dataIndex(0, r.y) * bpp
      bytes = r.h * target.stride * bpp
      copier = blockCopier
    if copier.isNil or not copier(d[offset].addr, s[offset].addr, csize_t(bytes)):
      copyMem(d[offset].addr, s[offset].addr, bytes)
    return
  for y in r.y ..< r.y + r.h:
    let offset = target.dataIndex(r.x, y) * bpp
    copyMem(d[offset].addr, s[offset].addr, r.w * bpp)

proc copyRectIn(target: Image, source: pointer, r: PixelBox) =
  ## What `source` (another of the panel's buffers) holds in the rectangle
  ## `r` of `target`.
  when defined(testing):
    svgFrameCopiedForTest += r.w * r.h
  probe(phCopy):
    copyRectInRaw(target, source, r)

proc copyFrameIn(target: Image, source: pointer) =
  ## What `source` (another of the panel's buffers) holds where `target` is.
  target.copyRectIn(source, (0, 0, target.width, target.height))

proc movesExactly(target: Image, dx, dy: int): bool =
  ## Whether a picture moved by (dx, dy) in `target` holds what drawing it
  ## there would store. A dithered 565 canvas stores by the pixel's place
  ## only what a picture or a gradient paints and the edge of a shape filled
  ## afresh, which scrollMove never moves; a sixteen-grey one dithers
  ## every store through a 4x4 matrix by the pixel's place, so only a move
  ## by whole cells of it keeps the pattern (and only up or down: two
  ## pixels share a byte).
  target.format != pfGray4 or (dx == 0 and dy mod 4 == 0)

proc moveRows(target: Image, source: pointer, r: PixelBox, dx, dy: int) =
  ## The rectangle `r` of `target` from what lay (dx, dy) before it in
  ## `source`: the target's own buffer (rows taken before they are written
  ## over: from the far end when moving down), or another of the panel's.
  if r.w <= 0:
    return
  if source != target.bufferPointer and dx == 0 and r.x == 0 and r.w == target.stride and r.h > 1 and
      target.format != pfGray4:
    # Whole rows out of another buffer, back to back there and here: one
    # block, which an ESP32 copies by DMA (as copyRectInRaw's).
    let
      bpp = target.bytesPerPixel
      bytes = r.h * target.stride * bpp
      dst = target.pixelAddr(target.dataIndex(0, r.y))
      src = cast[ptr UncheckedArray[byte]](source)[target.dataIndex(0, r.y - dy) * bpp].addr
      copier = blockCopier
    if copier.isNil or not copier(dst, src, csize_t(bytes)):
      copyMem(dst, src, bytes)
    return
  for k in 0 ..< r.h:
    let
      y = if dy > 0: r.y + r.h - 1 - k else: r.y + k
      dst = target.dataIndex(r.x, y)
      src = target.dataIndex(r.x - dx, y - dy)
    if target.format == pfGray4:
      copyGray4Levels(target.data8, dst, cast[ptr UncheckedArray[uint8]](source), src, r.w) # another row: no overlap
    else:
      let bpp = target.bytesPerPixel
      moveMem(target.pixelAddr(dst), cast[ptr UncheckedArray[byte]](source)[src * bpp].addr, r.w * bpp)

proc moveRect(target: Image, s: DlScroll) =
  ## The pixels of the box (s.x, s.y, s.w, s.h) moved by (s.dx, s.dy) inside
  ## it: what was at (x - dx, y - dy) is at (x, y) wherever both are in the
  ## box. What scrolls in keeps what it held, for the repaint.
  target.moveRows(target.bufferPointer, (s.x + max(s.dx, 0), s.y + max(s.dy, 0), s.w - abs(s.dx), s.h - abs(s.dy)),
    s.dx, s.dy)

proc canvasesShown(svg: Svg): seq[tuple[image: Image, version: int]] =
  for p in svg.pictures:
    let log = canvasLogOf(p.image)
    if not log.isNil:
      result.add((p.image, log.version))

proc pictureArea(p: SvgPicture, box: Rect, width, height: int): tuple[x, y, w, h: int] =
  ## `box`, in the picture's own pixels, where the frame draws it: through
  ## the box the picture is stretched into, its clip and its transform, and a
  ## pixel around for the samples a scaled picture blends. Stretched larger,
  ## a pixel of the picture is blended into the frame's pixels up to half a
  ## pixel of its own beyond it (bilinear, pixie's scaleTaps): four times its
  ## size, that is two of the frame's pixels on each side, and with one pixel
  ## around a line drawn on a small canvas left its old edge on the panel.
  let
    sx = p.box.w / p.image.width.float32
    sy = p.box.h / p.image.height.float32
    gx = if sx > 1: 0.5'f32 else: 0
    gy = if sy > 1: 0.5'f32 else: 0
  var
    x0 = p.box.x + (box.x - gx) * sx
    y0 = p.box.y + (box.y - gy) * sy
    x1 = p.box.x + (box.x + box.w + gx) * sx
    y1 = p.box.y + (box.y + box.h + gy) * sy
  if p.clip.w >= 0:
    x0 = max(x0, p.clip.x)
    y0 = max(y0, p.clip.y)
    x1 = min(x1, p.clip.x + p.clip.w)
    y1 = min(y1, p.clip.y + p.clip.h)
  if x1 <= x0 or y1 <= y0:
    return (0, 0, 0, 0)
  var lo = vec2(float32.high, float32.high)
  var hi = vec2(float32.low, float32.low)
  for corner in [vec2(x0, y0), vec2(x1, y0), vec2(x0, y1), vec2(x1, y1)]:
    let c = p.transform * corner
    lo = vec2(min(lo.x, c.x), min(lo.y, c.y))
    hi = vec2(max(hi.x, c.x), max(hi.y, c.y))
  let
    px0 = clamp(floor(lo.x).int - 1, 0, width)
    py0 = clamp(floor(lo.y).int - 1, 0, height)
    px1 = clamp(ceil(hi.x).int + 1, 0, width)
    py1 = clamp(ceil(hi.y).int + 1, 0, height)
  (px0, py0, px1 - px0, py1 - py0)

proc canvasRectsOf(canvases: seq[tuple[image: Image, version: int]], p: SvgPicture, clip: Rect,
    width, height: int, into: var seq[PixelBox]) =
  ## What changed in the canvas picture `p` shows since a frame showed it
  ## (`canvases`), where it is drawn into a `width` x `height` picture, inside
  ## `clip` (w < 0: anywhere). A canvas it did not show is a new element or
  ## item to the compare already; one drawn into more often than its log
  ## keeps repaints whole.
  let log = canvasLogOf(p.image)
  if log.isNil:
    return
  var shown = -1
  for (image, version) in canvases:
    if image == p.image:
      shown = version
  if shown < 0 or shown == log.version:
    return
  let (known, boxes) = log.changedSince(shown)
  let areas = if known: boxes else: @[rect(0, 0, p.image.width.float32, p.image.height.float32)]
  for area in areas:
    var r = pictureArea(p, area, width, height)
    if clip.w >= 0 and r.w > 0:
      let
        x0 = max(r.x, floor(clip.x).int)
        y0 = max(r.y, floor(clip.y).int)
        x1 = min(r.x + r.w, ceil(clip.x + clip.w).int)
        y1 = min(r.y + r.h, ceil(clip.y + clip.h).int)
      r = if x1 > x0 and y1 > y0: (x0, y0, x1 - x0, y1 - y0) else: (0, 0, 0, 0)
    if r.w > 0 and r.h > 0:
      into.add r

var
  placedNow {.threadvar.}: Placed  ## this render's list on its target
  placedHeld {.threadvar.}: Placed ## a kept frame's list, for a compare

proc canvasesShown(list: DisplayList, placed: Placed): seq[tuple[image: Image, version: int]] =
  let drawing = list.drawingOf
  if not drawing.isNil:
    return drawing.canvasesShown
  for p in list.pictures(placed):
    if p.item.image.isNil:
      continue
    let log = canvasLogOf(p.item.image)
    if not log.isNil:
      result.add((p.item.image, log.version))

proc pictureOf(item: DlItem, m: Mat3): SvgPicture =
  ## A picture item as pixie's picture of an `<image>` (pictureArea's).
  const aspects = ["none", "xMidYMid meet", "xMidYMid slice"]
  let (box, clips) = pictureBox(item.image, item.x, item.y, item.w, item.h, aspects[min(item.fit.int, 2)])
  (item.image, box, (if clips: rect(item.x, item.y, item.w, item.h) else: rect(0, 0, -1, -1)), m)

proc canvasRects(canvases: seq[tuple[image: Image, version: int]], list: DisplayList, placed: Placed,
    width, height: int): seq[PixelBox] =
  ## canvasRects for a list: what changed in the canvases it shows since a
  ## frame showed them, where it draws it.
  let drawing = list.drawingOf
  if not drawing.isNil:
    for p in drawing.pictures:
      canvasRectsOf(canvases, p, rect(0, 0, -1, -1), width, height, result)
    return
  for p in list.pictures(placed):
    if p.item.image.isNil or p.item.image.width <= 0 or p.item.w <= 0 or p.item.h <= 0:
      continue
    canvasRectsOf(canvases, p.item.pictureOf(p.m), p.clip, width, height, result)

proc asPixels(found: DlDamage, width, height: int): tuple[full: bool, rects: seq[PixelBox]] =
  ## A compare's boxes as at most MaxRepaints rectangles of the target, the
  ## whole of it when there was too much to say.
  if found.full:
    return (true, @[(0, 0, width, height)])
  var boxes = found.boxes
  (false, boxes.pixelBoxes(MaxRepaints, width, height))

proc listDamage(held: HeldFrame, list: DisplayList, placed: Placed,
    width, height: int): tuple[full: bool, rects: seq[PixelBox]] =
  ## Where `list` (placed on a `width` x `height` target) differs from what
  ## a kept frame left there: its own items that changed (ui/display_list.nim
  ## diffLists), as at most MaxRepaints boxes. Full for a kept drawing.
  if held.list.isNil:
    return (true, @[(0, 0, width, height)])
  held.list.place(width, height, placedHeld)
  diffLists(held.list, placedHeld, held.versions, list, placed).asPixels(width, height)

const LongContent = 64
  ## The items of a box that scrolls from which a compare leaves them out
  ## (scrollOf): as many as the boxes it keeps.

proc scrollOf(held: HeldFrame, list: DisplayList, target: Image): tuple[s: DlScroll,
    rects, still: seq[PixelBox]] =
  ## A box of `list` that scrolled since `held` (ui/display_list.nim
  ## scrollMove): the move, the boxes to repaint after it, and those without it.
  if held.list.isNil:
    return
  let (width, height) = (target.width, target.height)
  held.list.place(width, height, placedHeld)
  result.s = scrollMove(held.list, placedHeld, held.versions, list, placedNow, width, height, LeapShare)
  if not result.s.found:
    return
  # What else changed: the compare of the two lists. A long content that
  # scrolled is left out of it: every item of it is a box where it was and
  # another where it is, inside the window, where the move says what to
  # draw, and without the move all of the window is drawn. Compared, a list
  # of 40 rows was 7 ms of every step on an ESP32-S3 (2027-01-02), and one
  # whose rows do not touch was more boxes than the compare keeps (the scene
  # list's tiles), so that everything outside the window was drawn again at
  # every step. A short content is compared as before: drawn where it
  # changed, it can be less than its window moved.
  let
    window = rect(result.s.x.float32, result.s.y.float32, result.s.w.float32, result.s.h.float32)
    long = list.items[result.s.now].span >= LongContent
  var found =
    if long: diffLists(held.list, placedHeld, held.versions, list, placedNow, leaveA = result.s.was,
      leaveB = result.s.now)
    else: diffLists(held.list, placedHeld, held.versions, list, placedNow)
  if found.full:
    # Too much to say: all of it changed, then. Inside the window the move
    # says what to draw, outside it everything is drawn.
    found.boxes = @[rect(0, 0, width.float32, height.float32)]
  var still = found.boxes
  if long:
    still.add window
  result.still = still.pixelBoxes(MaxRepaints, width, height)
  var after: seq[Rect]
  for b in found.boxes:
    after.add b.minusRect(window)
  for r in result.s.rects:
    after.add r
  result.rects = after.pixelBoxes(MaxRepaints, width, height)

proc moveOf(held: HeldFrame, list: DisplayList, target: Image): tuple[m: DlMove,
    rects: seq[PixelBox]] =
  ## A box of `list` that moved since `held` (ui/display_list.nim groupMove):
  ## the move, and the boxes to repaint once its pixels moved.
  if held.list.isNil:
    return
  let (width, height) = (target.width, target.height)
  held.list.place(width, height, placedHeld)
  let m = groupMove(held.list, placedHeld, held.versions, list, placedNow, width, height, target)
  if not m.found:
    return
  let found = diffLists(held.list, movedPlaced(placedHeld, placedNow, m), held.versions, list, placedNow)
  if found.full:
    return
  var boxes = found.boxes
  for r in m.rects:
    boxes.add r
  for r in m.uncovered:
    boxes.add r
  result = (m, boxes.pixelBoxes(MaxRepaints, width, height))

proc heldDamage(a, b: HeldFrame, width, height: int): tuple[full: bool, rects: seq[PixelBox]] =
  ## Where two kept frames of a rectangle differ.
  if not a.list.isNil and not b.list.isNil:
    a.list.place(width, height, placedHeld)
    b.list.place(width, height, placedNow)
    return diffLists(a.list, placedHeld, a.versions, b.list, placedNow, b.versions, kept = true).asPixels(width, height)
  (true, @[(0, 0, width, height)])

proc heldCanvasRects(held: HeldFrame, other: HeldFrame, width, height: int): seq[PixelBox] =
  ## What changed in the canvases `other` shows since `held` showed them.
  if not other.list.isNil:
    other.list.place(width, height, placedNow)
    return canvasRects(held.canvases, other.list, placedNow, width, height)

proc restorePanelRegion*(view: Image, source: pointer): bool =
  ## `view`, a rectangle of the buffer this render began on, is to show what
  ## the panel's buffer `source` holds there: a scene that is not due this
  ## pass, in a buffer that is a frame or two behind on it (scene_rhythm's
  ## restore). By the two buffers' records of that rectangle only what differs
  ## between their frames is copied, and this buffer's record becomes the
  ## source's, so the scene's next render here repaints its damage.
  ##
  ## Before, the whole rectangle was copied and left without a record: a window
  ## of the SenseCAP Indicator's desktop was 21 to 28 ms of copy in the render
  ## of every tap (its buffer had no record, so the frame came in whole from
  ## another one first) and 24 ms in each of the two passes after it, which
  ## brought the other buffers up to date (2026-12-08).
  ##
  ## False, and nothing done: no record of `source` to go by. The caller copies
  ## the rectangle, and it has no record.
  if panelBuffer.isNil or view.isNil or not view.isView or view.bufferPointer != panelBuffer or
      source.isNil or source == panelBuffer or panelBufferGeneration.isNil:
    return false
  var at = -1
  for i in countdown(heldFrames.high, 0):
    let frame = heldFrames[i]
    if frame.buffer == source and frame.isRegion and frame.origin == view.origin and
        frame.width == view.width and frame.height == view.height:
      at = i
      break
  if at < 0 or panelBufferGeneration(source) != heldFrames[at].generation.int64:
    return false
  let
    theirs = heldFrames[at]
    shown = heldFrames[at].canvases
    generation = heldFrames[at].generation
    own = view.regionRecord
  var rects = @[(x: 0, y: 0, w: view.width, h: view.height)]
  if own >= 0:
    if heldFrames[own].generation == panelGeneration:
      let found = heldDamage(heldFrames[own], theirs, view.width, view.height)
      if not found.full:
        rects = found.rects
        rects.add heldCanvasRects(heldFrames[own], theirs, view.width, view.height)
    heldFrames.delete(own)
  for r in rects:
    if r.w > 0 and r.h > 0:
      view.copyRectIn(source, r)
  if panelBufferGeneration(source) != generation.int64:
    # Written while it was copied (a press lit at once, the loading mark): the
    # copies may hold it, so the rectangle has no record and the scene's next
    # render here starts from another buffer's frame.
    return true
  keep(HeldFrame(buffer: panelBuffer, generation: panelGeneration, isRegion: true,
    origin: view.origin, width: view.width, height: view.height, list: theirs.list,
    versions: theirs.versions, canvases: shown))
  true

# A box that scrolls, drawn as a layer (ui/layout.nim UiLayer): its content
# rastered into a picture of its own once a row and shown by copying the rows
# in sight into the frame (pixie's copy of a picture in the target's own
# format). The picture is a ring of rows: a content row lies at its row modulo
# the ring's height, so a scroll moves no pixels, and a ring as tall as the
# box is enough. Only the rows that come into sight are drawn, and the content
# is looked at again only when its nodes are not the ones it was drawn from
# (a scroll on the tree it has changes none). Kept within the scenes' copy
# budget (scene_rhythm), which the caller counts it against.

type ScrollLayer = ref object
  owner: string   ## the UI it is of (scene and node)
  key: int        ## its box's
  image: Image    ## the ring, in the canvas's format (a view of a wider one: `col`)
  col: int        ## the canvas column the ring's rows are as wide as the canvas's for, -1: its own width
  lo, hi: int     ## the content rows it holds, drawn
  held: DisplayList ## its content, as drawn into the ring: its record
  versions: seq[(DlItem, int32)]
  placed: Placed
  canvases: seq[tuple[image: Image, version: int]]
  back: DlItem    ## its backdrop, one flat colour
  backdrop: ColorRGBA
  total: int      ## the content's height
  pictures: seq[DlItem] ## the frame's pictures of it: views of the ring, canvases (canvas_log)
                        ## whose redrawn rows the frame repaints
  shownSy: int
  shownVh: int ## how many rows its pictures show: the box's height on the canvas when they were made
  used: bool
  # Work between frames (scrollLayersIdle): a content made at a finger's
  # press before the box moves, and the rows wanted held (those in sight and
  # those ahead of the way it last moved).
  pending: DisplayList
  wantLo, wantHi: int
  dir: int

var scrollLayers {.threadvar.}: seq[ScrollLayer]

proc scrollLayerBytes*(): int =
  ## What the layers hold, for the caller's copy budget.
  for layer in scrollLayers:
    result += layer.image.bufferBytes

givingWayBytesHook = proc(): int {.nimcall, raises: [].} = scrollLayerBytes()

proc letGo(layer: ScrollLayer) =
  for picture in layer.pictures:
    unregisterCanvas(picture.image)
  layer.pictures.setLen(0)

proc forgetScrollLayers*() =
  ## Every layer goes (memory short, the canvas changed).
  for layer in scrollLayers:
    layer.letGo()
  scrollLayers.setLen(0)

proc hasScrollLayers*(owner: string): bool =
  ## Whether `owner` holds a layer: one made while a box moved is drawn from
  ## until it goes (a whole get() at rest, the app, memory short).
  for layer in scrollLayers:
    if layer.owner == owner:
      return true

proc forgetScrollLayersOf*(owner: string) =
  ## The layers of `owner` go: its app goes (its scene closed).
  var i = 0
  while i < scrollLayers.len:
    if scrollLayers[i].owner == owner:
      scrollLayers[i].letGo()
      scrollLayers.del(i)
    else:
      inc i

proc beginScrollLayers*(owner: string) =
  for layer in scrollLayers:
    if layer.owner == owner:
      layer.used = false

proc endScrollLayers*(owner: string) =
  ## The layers of `owner` no box drew this time go.
  var i = 0
  while i < scrollLayers.len:
    if scrollLayers[i].owner == owner and not scrollLayers[i].used:
      scrollLayers[i].letGo()
      scrollLayers.del(i)
    else:
      inc i

when defined(testing):
  var layerRowsDrawnForTest* = 0 ## content rows the layers drew (the tests)

proc drawRows(layer: ScrollLayer, y0, y1: int) {.raises: [PixieError].} =
  ## Content rows [y0, y1) drawn into the ring, where they lie in it.
  when defined(testing):
    layerRowsDrawnForTest += y1 - y0
  let r = layer.image.height
  var y = y0
  while y < y1:
    let
      at = y mod r
      n = min(y1 - y, r - at)
    layer.held.renderInto(layer.image.view(0, at, layer.image.width, n), 0, y, layer.placed,
      layer.image.width, layer.total)
    y += n

proc contentOf(list: DisplayList, group: DlItem): tuple[first, last: int] =
  ## Where a group's content is in `list`: items [first, last).
  let at = list.items.find(group)
  if at < 0:
    return (0, 0)
  (at + 1, min(at + 1 + group.span.int, list.items.len))

proc docOf(layer: ScrollLayer, list: DisplayList, group: DlItem, vw, total: int, backdrop: ColorRGBA,
    root: Mat3, box: Rect): DisplayList =
  ## The layer's content as a list of its own: its backdrop, and what the box
  ## holds where the layout put it, the list's corner the box's: in no group
  ## of its own, whose items, many of them new (a piece of a list built),
  ## would be damage whole. `root`: the UI's units onto the ring's pixels,
  ## `box` what its backdrop covers in the UI's.
  if layer.back.isNil or layer.backdrop != backdrop or
      rect(layer.back.x, layer.back.y, layer.back.w, layer.back.h) != box:
    layer.back = DlItem(kind: dlRect, x: box.x, y: box.y, w: box.w, h: box.h, color: backdrop, opacity: 1)
    layer.backdrop = backdrop
  result = newDisplayList(vw.float32, total.float32)
  result.root = root
  result.rooted = true
  let (first, last) = list.contentOf(group)
  result.items = newSeqOfCap[DlItem](last - first + 1)
  result.items.add layer.back
  for k in first ..< last:
    result.items.add list.items[k]

proc scrollLayersIdlePending*(): bool =
  ## Whether a layer has work to do between frames (scrollLayersIdle).
  for layer in scrollLayers:
    if not layer.pending.isNil or not layer.held.isNil and layer.wantHi > layer.wantLo and
        (layer.lo > layer.wantLo or layer.hi < layer.wantHi):
      return true

proc scrollLayersIdle*(budget: int): bool =
  ## A layer's work between frames, `budget` rows of it: the content a press
  ## kept taken on, then the rows wanted drawn, next to those held (a finger
  ## landed on the box: the rows in sight; it moved: the rows ahead of it), so
  ## the next frame copies what it would have drawn. True when more is left.
  let wasKept = keptParses
  keptParses = true # a ring keeps what it holds for its next compare
  defer: keptParses = wasKept
  for layer in scrollLayers:
    if not layer.pending.isNil:
      layer.held = layer.pending
      layer.versions = layer.held.versionsOf
      layer.held.place(layer.image.width, layer.total, layer.placed)
      layer.canvases = layer.held.canvasesShown(layer.placed)
      layer.lo = 0
      layer.hi = 0
      layer.pending = nil
      return true
    if layer.held.isNil or layer.wantHi <= layer.wantLo:
      continue
    let height = layer.image.height
    try:
      if layer.hi <= layer.lo or layer.hi <= layer.wantLo or layer.lo >= layer.wantHi:
        let y1 = min(layer.wantLo + budget, layer.wantHi)
        layer.drawRows(layer.wantLo, y1)
        (layer.lo, layer.hi) = (layer.wantLo, y1)
      elif layer.hi < layer.wantHi:
        let y1 = min(layer.hi + budget, layer.wantHi)
        layer.drawRows(layer.hi, y1)
        layer.hi = y1
        layer.lo = max(layer.lo, layer.hi - height)
      elif layer.lo > layer.wantLo:
        let y0 = max(layer.lo - budget, layer.wantLo)
        layer.drawRows(y0, layer.lo)
        layer.lo = y0
        layer.hi = min(layer.hi, layer.lo + height)
      else:
        continue
    except CatchableError:
      layer.held = nil
      continue
    return scrollLayersIdlePending()
  false

proc drawScrollLayer*(owner: string, key: int, list: DisplayList, group: DlItem, vx, vy, vw, vh, sy, maxY: int,
    backdrop: ColorRGBA, like: Image, room: int, prebuild = false, canvasX = int.low, scaleX = 1'f32,
    scaleY = 1'f32): int =
  ## The box at `key` of `owner`'s UI as a layer: its content (what `group`,
  ## its group in the frame's `list`, holds, at scroll 0) drawn into its ring
  ## where it changed and where it comes into sight, and the pictures of the
  ## rows in sight given to `group` to draw in its place. `like`: the canvas whose format and
  ## stores the layer takes; `room`: the bytes a new ring may take, and one
  ## free block must hold it. 0 when drawn; else the viewport is left where it
  ## is, drawn as before: the bytes a ring wanted and had no room for, or -1.
  ## `prebuild`: a finger on the box that has not moved it: the ring made and
  ## its content kept, to draw between frames (scrollLayersIdle). `canvasX`:
  ## where `vx` is on the canvas, when the box is in one that moved (UiLayer.cx).
  ## `scaleX`, `scaleY`: the canvas's pixels to one of the UI's (the render
  ## scale), which `vx`, `vy`, `vw`, `vh` and `canvasX` are in; `sy` and `maxY`
  ## are the canvas's. The ring is always the canvas's pixels: one of the UI's
  ## size was stretched at every picture, slow and blurred.
  let
    ux = vx.float32
    uy = vy.float32
    canvasX = int(round((if canvasX == int.low: ux else: canvasX.float32) * scaleX))
    left = round(ux * scaleX)
    top = round(uy * scaleY)
    root = translate(vec2(-left, -top)) * scale(vec2(scaleX, scaleY))
    # The box on the canvas, its corners on whole pixels as a clip's are.
    vw = int(round((ux + vw.float32) * scaleX) - left)
    vh = int(round((uy + vh.float32) * scaleY) - top)
  if vw <= 0 or vh <= 0 or like.isNil or like.format notin {pfRgbx, pfRgb565}:
    return -1
  let wasKept = keptParses
  keptParses = true # a ring keeps what it holds for its next compare
  defer: keptParses = wasKept
  let
    total = vh + maxY
    # What the backdrop covers: every pixel of the ring wholly, so a pixel
    # past its edges, which a scale can leave between two.
    behind = rect(ux - 1 / scaleX, uy - 1 / scaleY, float32(vw + 2) / scaleX, float32(total + 2) / scaleY)
    pixel = like.bytesPerPixel
    largest = availableRenderBytes()
    fits = if largest > 0 or runsAsEmbedded(): min(room, largest) else: room
    # The box and a quarter more: the rows that come in drawn once, a little
    # back and forth drawn not at all, and memory kept for what the scene does.
    want = min(total, vh + vh div 4)
    least = min(vh, total)
    # As wide as the canvas's rows with the box at its column where that is a
    # little wider than the box (a layout's window): the frame's rows of it
    # are then one block for a DMA (copyPixelRows), its columns around the
    # box scratch.
    at = like.origin mod max(like.stride, 1) + canvasX
    wideCol = if at >= 0 and at + vw <= like.stride and like.stride > vw and (like.stride - vw) * 8 <= like.stride: at
              else: -1
  var layer: ScrollLayer
  for l in scrollLayers:
    if l.owner == owner and l.key == key:
      layer = l
  if layer.isNil or layer.image.width != vw or (layer.col != -1 and layer.col != wideCol) or
      layer.image.format != like.format or layer.image.ditherStores != like.ditherStores or
      layer.image.height < least or layer.image.height > want:
    # A new ring (a ring that still serves is kept as it is, not made again
    # bigger when there is more). It may take the old one's bytes, let go
    # first: a block as big as the old one, or the largest free one.
    let
      own = if layer.isNil: 0 else: layer.image.bufferBytes
      capacity = if own == 0: fits
                 elif largest > 0 or runsAsEmbedded(): min(room + own, max(largest, own))
                 else: room + own
    var
      col = wideCol
      height = if col >= 0: min(want, capacity div (like.stride * pixel)) else: 0
    if height < least:
      # No room for the canvas's width: the box's own (a SenseCAP Indicator
      # right after boot had room for 472 of 480).
      col = -1
      height = min(want, capacity div max(vw * pixel, 1))
    if height < least:
      return vw * least * pixel
    if not layer.isNil:
      layer.letGo()
      layer.image = nil
      layer.held = nil
    var image: Image
    try:
      # Aligned for a DMA copy (pixie's blockCopier: an ESP32's frames copy
      # the ring's rows that way, fos_dma_copy.c).
      if col >= 0:
        let wide = newImageAligned(like.format, like.stride, height, 64)
        wide.scratchColumns = true
        image = wide.view(col, 0, vw, height)
      else:
        image = newImageAligned(like.format, vw, height, 64)
    except PixieError, OutOfMemDefect:
      if not layer.isNil:
        scrollLayers.delete(scrollLayers.find(layer))
      return (if col >= 0: like.stride else: vw) * height * pixel
    image.ditherStores = like.ditherStores
    if layer.isNil:
      layer = ScrollLayer(owner: owner, key: key)
      scrollLayers.add layer
    layer.image = image
    layer.col = col
    layer.held = nil
  let height = layer.image.height
  layer.used = true
  if prebuild:
    layer.pending = layer.docOf(list, group, vw, total, backdrop, root, behind)
    layer.total = total
    layer.held = nil
    (layer.lo, layer.hi) = (0, 0)
    (layer.wantLo, layer.wantHi) = (sy, min(sy + vh, total))
    layer.shownSy = sy
    return -1
  # A press's content not taken on yet: this frame takes the content it has.
  layer.pending = nil
  var drew: seq[tuple[y0, y1: int]] # content rows drawn
  try:
    # What it shows, compared with what it holds: the rows its items changed.
    let doc = layer.docOf(list, group, vw, total, backdrop, root, behind)
    var rects: seq[PixelBox]
    var placed: Placed
    doc.place(vw, total, placed)
    if layer.held.isNil or layer.total != total:
      layer.lo = 0
      layer.hi = 0
    else:
      layer.held.place(vw, total, layer.placed)
      let found = diffLists(layer.held, layer.placed, layer.versions, doc, placed)
      if found.full:
        rects = @[(0, 0, vw, total)]
      else:
        var boxes = found.boxes
        for r in boxes.pixelBoxes(64, vw, total):
          rects.add (0, r.y, vw, r.h)
    rects.add canvasRects(layer.canvases, doc, placed, vw, total)
    layer.held = doc
    layer.placed = placed
    layer.versions = doc.versionsOf
    layer.total = total
    layer.canvases = doc.canvasesShown(placed)
    # What changed, where it is held: drawn where it shows; elsewhere no longer
    # held, drawn when it comes into sight (a list building its next piece a
    # row ahead draws nothing for it now).
    let (a, b) = (sy, sy + vh)
    for r in rects:
      let
        y0 = max(r.y, layer.lo)
        y1 = min(r.y + r.h, layer.hi)
      if y1 <= y0:
        continue
      let (s0, s1) = (max(y0, a), min(y1, b))
      if s1 > s0:
        layer.drawRows(s0, s1)
        drew.add (s0, s1)
      if y0 < a:
        layer.lo = max(layer.lo, min(y1, a))
      if y1 > b:
        layer.hi = min(layer.hi, max(y0, b))
    # The rows in sight, and those it holds about them.
    if a < layer.lo or b > layer.hi:
      var lo, hi: int
      # (Rows that come into sight above and below at once, a box that grew
      # while its scroll went back, are all drawn: taken for a scroll down,
      # the rows above stayed as the ring was made, and taken for a scroll
      # up, the rows below.)
      if layer.hi > layer.lo and b > layer.hi and a >= layer.lo and a < layer.hi:
        (lo, hi) = (max(layer.lo, b - height), b)       # down: kept above
        layer.drawRows(layer.hi, b)
        drew.add (layer.hi, b)
      elif layer.hi > layer.lo and a < layer.lo and b > layer.lo and b <= layer.hi:
        (lo, hi) = (a, min(layer.hi, a + height))       # up: kept below
        layer.drawRows(a, layer.lo)
        drew.add (a, layer.lo)
      else:
        (lo, hi) = (a, b)
        layer.drawRows(a, b)
        drew.add (a, b)
      (layer.lo, layer.hi) = (lo, hi)
  except CatchableError:
    layer.held = nil
    return -1
  # The pictures: the rows in sight, one view of the ring or two where they
  # wrap; the same nodes while the rows in sight are, what was redrawn of
  # them told to the frame through their canvas logs.
  let r = height
  # Made again when the box is another height too: grown at the same scroll
  # (the room under it given back), it showed its backdrop in the new rows.
  if layer.pictures.len == 0 or layer.shownSy != sy or layer.shownVh != vh:
    layer.letGo()
    var y = sy
    while y < sy + vh:
      let
        at = y mod r
        n = min(sy + vh - y, r - at)
      try:
        # Opaque: the ring is its backdrop filled first. From the box's corner
        # on the canvas, in its pixels (display_list layerPlace).
        let view = layer.image.view(0, at, vw, n)
        let picture = DlItem(kind: dlPicture, image: view, x: 0, y: float32(y - sy),
          w: vw.float32, h: n.float32, fit: 1, opaque: true, opacity: 1)
        discard registerCanvas(view)
        layer.pictures.add picture
      except PixieError:
        layer.letGo()
        return -1
      y += n
    group.layer = layer.pictures
    inc group.layerVersion
  else:
    var y = sy
    for picture in layer.pictures:
      let log = canvasLogOf(picture.image)
      for (y0, y1) in drew:
        let
          top = max(y0, y)
          bottom = min(y1, y + picture.image.height)
        if not log.isNil and bottom > top:
          log.drew(rect(0, float32(top - y), vw.float32, float32(bottom - top)))
      y += picture.image.height
    if group.layer != layer.pictures:
      group.layer = layer.pictures
      inc group.layerVersion
  # The rows to hold next, drawn between frames: those in sight and, the way
  # it last moved, those ahead, as many as the ring holds beyond its box.
  if sy != layer.shownSy:
    layer.dir = if sy > layer.shownSy: 1 else: -1
  let ahead = max(r - vh, 0)
  (layer.wantLo, layer.wantHi) =
    if layer.dir > 0: (sy, min(sy + vh + ahead, total))
    elif layer.dir < 0: (max(sy - ahead, 0), min(sy + vh, total))
    else: (sy, min(sy + vh, total))
  layer.shownSy = sy
  layer.shownVh = vh
  0

proc keepPanelChrome*(target: Image) =
  ## This pass leaves the chrome around a UI's holes as the buffer holds it
  ## (scene_rhythm's keep: nothing of the UI was due, its scenes drew in their
  ## holes): the buffer's record of it stays. Taken off when the render began,
  ## it was lost, and the passes between a desktop's chrome renders (a window's
  ## scene ticking) left every buffer without one: each drag of a window began
  ## with three frames of chrome drawn whole (the Advance 7.0", 2026-12-21).
  if panelBuffer.isNil or target.isNil or target.isView or target.bufferPointer != panelBuffer:
    return
  if not panelHeld.isNil and panelHeld.holes.len > 0 and panelHeld.generation == panelGeneration and
      panelHeld.width == target.width and panelHeld.height == target.height:
    keep(panelHeld)
    panelHeld = nil

proc restorePanelChrome*(target: Image, source: pointer) =
  ## The chrome around a UI's holes came from `source`, another of the panel's
  ## buffers (scene_rhythm's restore): that buffer's record of it comes with
  ## it, so the chrome's next render here repaints its damage.
  if panelBuffer.isNil or target.isNil or target.isView or target.bufferPointer != panelBuffer or
      source.isNil or source == panelBuffer or panelBufferGeneration.isNil:
    return
  for i in countdown(heldFrames.high, 0):
    let frame = heldFrames[i]
    if frame.buffer == source and frame.holes.len > 0 and not frame.isRegion and frame.dirty.len == 0 and
        frame.width == target.width and frame.height == target.height:
      if panelBufferGeneration(source) != frame.generation.int64:
        return
      panelHeld = nil
      keep(HeldFrame(buffer: panelBuffer, generation: panelGeneration, origin: frame.origin,
        width: frame.width, height: frame.height, list: frame.list, versions: frame.versions,
        canvases: frame.canvases, holes: frame.holes))
      return

proc forgetPanelFrames*() =
  ## Nothing a buffer held is known any more (a panel or size change), nor
  ## where this render wrote (something drew over its picture: the screen
  ## lock's fade, a notice).
  inc panelPaint.paints
  panelPaint.known = false
  heldFrames.setLen(0)
  heldPixelFrames.setLen(0)
  forgetScrollLayers()
  endPanelFrame()

proc forgetPanelRegions*(wholeFrames = true, keepChrome = false) =
  ## What the rectangles of the panel's buffers held is not known any more (a
  ## scene switch, a hole that moved, something drawn over the canvas). Whole
  ## frames' records go too: the next frame is drawn whole anyway. The frame
  ## being drawn is left alone.
  ##
  ## `wholeFrames` false keeps them: what draws over the rectangles is a
  ## whole-frame SVG of its own (a built-in scene's UI, drawUi), and each
  ## buffer's record is what its next render there repaints the damage of.
  ## A record is only ever of the latest render into its buffer
  ## (beginPanelFrame takes it off), so it is still true.
  ##
  ## `keepChrome` keeps the records of a UI's chrome around its holes (holes
  ## that moved: the chrome's next render repaints where they were as well).
  var i = 0
  while i < heldFrames.len:
    if heldFrames[i].isRegion or wholeFrames and not (keepChrome and heldFrames[i].holes.len > 0):
      heldFrames.delete(i)
    else:
      inc i
  regionHeld = nil

proc aroundHoles*(width, height: int, holes: openArray[PixelBox]): seq[PixelBox] =
  ## A rectangle less `holes`, which do not overlap, as boxes: a band for each
  ## run of rows where the same holes are, cut at their sides.
  var top = 0
  while top < height:
    var bottom = height
    for h in holes:
      if h.y > top and h.y < bottom: bottom = h.y
      if h.y + h.h > top and h.y + h.h < bottom: bottom = h.y + h.h
    var x = 0
    while true:
      var next = -1
      for i in 0 ..< holes.len:
        if holes[i].w > 0 and holes[i].y <= top and holes[i].y + holes[i].h >= bottom and holes[i].x >= x and
            (next < 0 or holes[i].x < holes[next].x):
          next = i
      if next < 0:
        break
      if holes[next].x > x:
        result.add((x, top, holes[next].x - x, bottom - top))
      x = holes[next].x + holes[next].w
    if x < width:
      result.add((x, top, width - x, bottom - top))
    top = bottom

proc minus(r: PixelBox, holes: openArray[PixelBox]): seq[PixelBox] =
  ## The rectangle `r` less the holes, as boxes in the canvas's pixels.
  var cut: seq[PixelBox]
  for h in holes:
    let
      x0 = max(h.x, r.x)
      y0 = max(h.y, r.y)
      x1 = min(h.x + h.w, r.x + r.w)
      y1 = min(h.y + h.h, r.y + r.h)
    if x1 > x0 and y1 > y0:
      cut.add((x0 - r.x, y0 - r.y, x1 - x0, y1 - y0))
  for b in aroundHoles(r.w, r.h, cut):
    if b.w > 0 and b.h > 0:
      result.add((b.x + r.x, b.y + r.y, b.w, b.h))

proc renderListAround*(list: DisplayList, target: Image, holes: openArray[PixelBox], owed: var Option[Color]): bool =
  ## A UI's chrome: `list` drawn everywhere on `target` but its holes, whose
  ## pixels are the embedded scenes' (docs/scene-layouts.md). The scene
  ## background still owed is settled the same way, around them.
  ##
  ## On the panel buffer this render began on, the chrome keeps a record per
  ## buffer, as a whole frame does (renderListFrame): its next render into that
  ## buffer repaints the damage against it and where the holes were, less
  ## where they are. A window dragged across a desktop drew the whole desktop
  ## around it again on every frame of the drag.
  if list.isNil or target.isNil:
    return false
  refreshDecodeBudgetInto(forDecode = false)
  inc panelPaint.paints
  panelPaint.known = false
  let own = not panelBuffer.isNil and not target.isView and target.bufferPointer == panelBuffer
  let held =
    if own and not panelHeld.isNil and panelHeld.holes.len > 0 and
        panelHeld.generation == panelGeneration and panelHeld.width == target.width and
        panelHeld.height == target.height:
      panelHeld
    else:
      nil
  if own:
    panelHeld = nil
  let wasKept = keptParses
  keptParses = keptParses or own
  defer: keptParses = wasKept
  var chromeCopied = false
  try:
    list.place(target.width, target.height, placedNow)
    var boxes = @[(x: 0, y: 0, w: target.width, h: target.height)]
    let whole = target.width * target.height
    if not held.isNil:
      probe(phDamage):
        # A box that moved (a window dragged with its scene): its chrome's
        # pixels from the newest other buffer, where it was there, the holes
        # left alone (their scenes drew this pass already); drawn is what it
        # uncovered since this buffer's frame, what in it does not move
        # exactly and what else changed. The window's frame and title bar were
        # drawn where it was and where it is at every move, 77 ms of the
        # Advance 7.0"'s 117 ms of raster a frame (2026-12-20).
        var copied = false
        let other = newestHeldFrame(target, chrome = true)
        if not other.isNil:
          let theirs = other.moveOf(list, target)
          if theirs.m.found and target.movesExactly(theirs.m.dx, theirs.m.dy):
            # This buffer's frame is a few renders behind the other's (an LCD's
            # three): where they differ it takes the other's pixels, but where
            # the box goes, which come moved; then only what changed since the
            # other's frame is drawn (where the box was there, what in it does
            # not move exactly, what else changed). What it uncovered is then
            # one frame's step, not three.
            let behind = heldDamage(held, other, target.width, target.height)
            list.place(target.width, target.height, placedNow) # heldDamage placed the other's there
            if not behind.full:
              let
                source = other.buffer
                generation = other.generation
                box = (x: theirs.m.x, y: theirs.m.y, w: theirs.m.w, h: theirs.m.h)
              probe(phCopy):
                for r in behind.rects:
                  for piece in r.minus([box]):
                    for p in piece.minus(holes):
                      target.copyRectIn(source, p)
                for r in box.minus(holes):
                  target.moveRows(source, r, theirs.m.dx, theirs.m.dy)
              boxes = theirs.rects
              boxes.add canvasRects(other.canvases, list, placedNow, target.width, target.height)
              # Where this buffer's holes were and the catch-up brought nothing:
              # its scenes' pixels, which the chrome draws over now.
              for h in held.holes:
                if h in holes or h.w <= 0 or h.h <= 0:
                  continue
                for piece in h.minus([box]):
                  var caught = false
                  for r in behind.rects:
                    if piece.x >= r.x and piece.y >= r.y and piece.x + piece.w <= r.x + r.w and
                        piece.y + piece.h <= r.y + r.h:
                      caught = true
                      break
                  if not caught:
                    boxes.add piece
              if panelBufferGeneration(source) != generation.int64:
                # Written while it was copied (a press lit, the loading mark).
                boxes = @[(x: 0, y: 0, w: target.width, h: target.height)]
              copied = true
              chromeCopied = true
        if not copied:
          let found = listDamage(held, list, placedNow, target.width, target.height)
          if not found.full and found.rects.area < whole:
            boxes = found.rects
        if copied:
          discard
        elif boxes.len == 0 or boxes[0] != (x: 0, y: 0, w: target.width, h: target.height):
          # Where the holes were the chrome never drew: what is there now is
          # its, or a hole's again.
          for h in held.holes:
            boxes.add h
          boxes.add canvasRects(held.canvases, list, placedNow, target.width, target.height)
    let pay = owed.isSome and not list.coversOpaque(target.width, target.height)
    when defined(testing):
      svgFramePixelsForTest = 0
      svgFrameMovedForTest = chromeCopied
    probe(phRaster):
      for box in boxes:
        for r in box.minus(holes):
          let window = target.view(r.x, r.y, r.w, r.h)
          if pay:
            payBackground(window, owed.get())
          list.renderInto(window, r.x, r.y, placedNow, target.width, target.height)
          when defined(testing):
            svgFramePixelsForTest += r.w * r.h
    owed = none(Color)
    if own:
      keep(HeldFrame(buffer: panelBuffer, generation: panelGeneration, width: target.width,
        height: target.height, list: list, versions: list.versionsOf,
        canvases: list.canvasesShown(placedNow), holes: @holes))
      if holes.len == 0:
        # Never a whole frame's record: one with no holes says it has some.
        heldFrames[^1].holes = @[(x: 0, y: 0, w: 0, h: 0)]
    result = true
  except CatchableError:
    result = false

# What renderKept asks of a kept frame's list.

proc damageOf(held: HeldFrame, list: DisplayList, width, height: int): tuple[full: bool, rects: seq[PixelBox]] =
  listDamage(held, list, placedNow, width, height)

proc rasterWhole(list: DisplayList, target: Image) {.raises: [PixieError].} =
  list.renderInto(target, placedNow)

proc rasterWindow(list: DisplayList, target: Image, r: PixelBox) {.raises: [PixieError].} =
  list.renderInto(target.view(r.x, r.y, r.w, r.h), r.x, r.y, placedNow, target.width, target.height)

proc canvasRectsOf(canvases: seq[tuple[image: Image, version: int]], list: DisplayList,
    width, height: int): seq[PixelBox] =
  canvasRects(canvases, list, placedNow, width, height)

proc recordOf(list: DisplayList, frame: HeldFrame) =
  frame.list = list
  frame.versions = list.versionsOf
  frame.canvases = list.canvasesShown(placedNow)

proc renderKept(source: DisplayList, target: Image, owed: var Option[Color]): bool =
  ## `source` drawn into the panel buffer this render began on (`target`, or
  ## a rectangle of it), repainting only the damage against what a render
  ## left there, when it covers it opaquely. `owed`: the scene background the
  ## target still owes.
  let held =
    if not target.isView and (panelHeld.isNil or panelHeld.holes.len == 0): panelHeld
    elif target.isView and not regionHeld.isNil and regionHeld.origin == target.origin: regionHeld
    else: nil
  panelHeld = nil
  regionHeld = nil
  if not source.coversOpaque(target.width, target.height):
    # Pixels from before can show through: draw it whole, keep nothing.
    try:
      if owed.isSome:
        payBackground(target, owed.get())
        owed = none(Color)
      probe(phRaster):
        source.rasterWhole(target)
    except CatchableError:
      return false
    return true
  owed = none(Color) # waived: the first paint covers every pixel
  let whole = target.width * target.height
  var
    rects = @[(x: 0, y: 0, w: target.width, h: target.height)]
    base: HeldFrame # the frame the buffer holds after any copy
    copied = false # pixels came in from another buffer
    caught: HeldFrame # that buffer's frame, when a scroll's pixels came from it
    moved = (x: 0, y: 0, w: 0, h: 0) # the box whose pixels moved (a scroll)
    scrolled = false # a box scrolled: the other buffers hold other steps of it
    leapt = false # by most of it: drawn whole, nothing compared
  probe(phDamage):
    if not held.isNil and held.generation == panelGeneration and
        held.width == target.width and held.height == target.height:
      var looked = held.dirty.len > 0 # part of it drawn over: no move
      # A box that moved (an absolute box: a window dragged, a popup): its
      # pixels moved with it, and only what it uncovered, what in it does not
      # move exactly and what else changed drawn (groupMove).
      if not looked:
        let mv = held.moveOf(source, target)
        if mv.m.found and target.movesExactly(mv.m.dx, mv.m.dy):
          probe(phCopy):
            target.moveRows(target.bufferPointer, (mv.m.x, mv.m.y, mv.m.w, mv.m.h), mv.m.dx, mv.m.dy)
          rects = mv.rects
          moved = (mv.m.x, mv.m.y, mv.m.w, mv.m.h)
          looked = true
          scrolled = true # the other buffers hold it elsewhere: no catch-up from them
      # A box that scrolled: its pixels moved where the content went, and
      # only what scrolled in and what else changed drawn. Pixel for pixel
      # what the repaint would draw, or not done (scrollMove).
      #
      # On an LCD's three buffers this one is two or three steps of the
      # scroll behind, and the newest frame another buffer holds is one: the
      # window's pixels come from there, moved by that one step (a copy
      # between two buffers, whole rows of it one block), what this buffer
      # is behind on around the window comes with them, and what is drawn is
      # one step's strip, not three. Moved in its own buffer, a screen of
      # text scrolled was 30 ms of rows moved and three steps of glyphs
      # drawn, every frame (an ESP32-S3, 2027-01-02).
      if not looked:
        let other = newestHeldFrame(target)
        if not other.isNil and other.serial > held.serial:
          let theirs = other.scrollOf(source, target)
          let t = theirs.s
          if t.found and target.movesExactly(t.dx, t.dy) and
              theirs.rects.area + (t.w - abs(t.dx)) * (t.h - abs(t.dy)) div MoveCost < theirs.still.area:
            let window = (x: t.x, y: t.y, w: t.w, h: t.h)
            # Around the window: where this buffer's frame is not the one
            # drawn now, the other's pixels (its own differences from now are
            # drawn below). Little around it: all of it, and nothing compared.
            var
              behind = @[(x: 0, y: 0, w: target.width, h: target.height)]
              around = true # all that is around the window comes in
            if whole - t.w * t.h > 4 * CatchUpArea:
              let found = held.damageOf(source, target.width, target.height)
              if not found.full:
                behind = found.rects
                around = false
            let
              inner = (x: t.x + max(t.dx, 0), y: t.y + max(t.dy, 0), w: t.w - abs(t.dx), h: t.h - abs(t.dy))
              beside = target.width - inner.w
              # A window moved up or down that is nearly the panel's width (a
              # page's padding beside it): its rows come whole, one block as a
              # window of the panel's width is, and the little beside it is
              # put back as it is there. Its own rows alone were a copy a row,
              # slower between two buffers than the move in one (45 ms against
              # 35 for a padded screen of text on an ESP32-S3, 2027-01-02).
              banded = t.dx == 0 and beside > 0 and beside * 4 <= inner.w and inner.h > 1 and
                not target.isView and target.width == target.stride and target.format != pfGray4
            probe(phCopy):
              if banded:
                target.moveRows(other.buffer, (0, inner.y, target.width, inner.h), 0, t.dy)
                for side in [(x: 0, y: inner.y, w: inner.x, h: inner.h),
                    (x: inner.x + inner.w, y: inner.y, w: beside - inner.x, h: inner.h)]:
                  # (A narrow column is two cache lines a row, here and there:
                  # not copied twice.)
                  if side.w > 0 and not around:
                    behind.add side
                when defined(testing):
                  inc svgFrameBandsForTest
              else:
                target.moveRows(other.buffer, inner, t.dx, t.dy)
              for r in behind:
                for piece in r.minus([window]):
                  target.copyRectIn(other.buffer, piece)
            looked = true
            scrolled = true
            copied = true
            # Written while it was copied (the buffer on the glass: the
            # loading mark, a press lit at once): the copies may hold that,
            # and the frame is drawn whole, as after any copy.
            if panelBufferGeneration(other.buffer) == other.generation.int64:
              rects = theirs.rects
              # Outside the copies the pixels are still this buffer's own.
              rects.add canvasRectsOf(held.canvases, source, target.width, target.height)
              moved = window
              caught = other
      let (s, after, still) =
        if looked: (DlScroll(), newSeq[tuple[x, y, w, h: int]](), newSeq[tuple[x, y, w, h: int]]())
        else: held.scrollOf(source, target)
      scrolled = scrolled or s.found or s.leap
      if s.leap and 2 * s.w * s.h >= whole:
        leapt = true
        looked = true
      elif s.found:
        looked = true
        if target.movesExactly(s.dx, s.dy) and
            after.area + (s.w - abs(s.dx)) * (s.h - abs(s.dy)) div MoveCost < still.area:
          probe(phCopy):
            target.moveRect(s)
          rects = after
          moved = (s.x, s.y, s.w, s.h)
        else:
          rects = still
      if not looked or held.dirty.len > 0 and moved.w == 0:
        let found = held.damageOf(source, target.width, target.height)
        if not found.full:
          rects = found.rects
          rects.add held.dirty
      # Its own frame is the base only when it saves a repaint. Assigned
      # here unconditionally, the copy below assigned `base` a second time,
      # and Nim 2.2.4 builds that `base = some(...)` into `base` without
      # destroying what it held: every frame given up for another buffer's
      # (a scene switch, a scene coming back) leaked its whole parse, 16-45 KB
      # of PSRAM a switch on a SenseCAP Indicator, until the JSX UIs' idle
      # interpreters went for want of room and took their onClick with them
      # (2026-11-07). `base` is assigned once on any path now.
      if rects.area < whole:
        base = if caught.isNil: held else: caught
      else:
        # Boxes that overlap add up to the frame without covering it, and
        # from here on that sum means the frame is drawn whole: so it is.
        # (Drawn as they were, a canvas drawn into outside them kept its
        # old pixels: its boxes are only added to a frame not drawn whole.)
        rects = @[(x: 0, y: 0, w: target.width, h: target.height)]
    if rects.area >= whole and not leapt:
      # Its own frame is no help (none, written over, another scene's): the
      # newest frame another buffer holds, copied in, unless the damage
      # against that is the whole frame too.
      let other = newestHeldFrame(target)
      if not other.isNil:
        let found = other.damageOf(source, target.width, target.height)
        if not found.full and found.rects.area < whole:
          # But for what is drawn again anyway (below).
          for piece in (0, 0, target.width, target.height).minus(found.rects):
            target.copyRectIn(other.buffer, piece)
          copied = true
          # Written while it was copied (the source is usually the buffer on
          # the glass, where the loading mark and a press lit at once are
          # drawn, lcd_press.h): the copy may hold them, so this frame is
          # drawn whole after all.
          if panelBufferGeneration(other.buffer) == other.generation.int64:
            rects = found.rects
            base = other
    elif rects.area >= CatchUpArea and not base.isNil and not scrolled:
      # Most of what this buffer is behind on (it was last drawn two or
      # three renders ago on an LCD's three) the newest frame of another
      # buffer already shows: copied in, and only what is new since that
      # frame drawn. A tap's change was rastered once per buffer before, the
      # Home sample's card 17 ms each time on a SenseCAP Indicator.
      let other = newestHeldFrame(target)
      if not other.isNil:
        let found = other.damageOf(source, target.width, target.height)
        if not found.full and found.rects.area < rects.area:
          # Only what the newest frame's own damage leaves of them: that
          # is rastered below whatever it holds (the list covers the target
          # opaquely), and a copy of it was a copy for nothing. Where the same
          # things change at every frame (an animation) that was most of it:
          # nine squares that change colour, one of them the same as a frame
          # ago, copied all nine and drew eight again (4 ms a frame on a
          # SenseCAP Indicator, 7 ms for two cards that fall, 2027-01-02).
          for r in rects:
            for piece in r.minus(found.rects):
              target.copyRectIn(other.buffer, piece)
          copied = true
          # The source is usually the buffer on the glass, the only one the
          # firmware's loading mark is drawn into, and drawing it counts a
          # write there: written while it was copied, the copies may hold the
          # mark, and this buffer's own damage is drawn after all.
          if panelBufferGeneration(other.buffer) == other.generation.int64:
            # Outside the copies the pixels are still this buffer's own.
            let own = canvasRectsOf(base.canvases, source, target.width, target.height)
            rects = found.rects
            rects.add own
            base = other
    if not base.isNil:
      if rects.area < whole:
        # Canvases drawn into since: the same picture, drawn into again.
        rects.add canvasRectsOf(base.canvases, source, target.width, target.height)
      else:
        rects = @[(x: 0, y: 0, w: target.width, h: target.height)] # as above, after a catch-up
  when defined(testing):
    svgFramePixelsForTest = 0
    svgFrameMovedForTest = moved.w > 0
    svgFrameRectsForTest = rects
    if moved.w > 0:
      svgFrameRectsForTest.add moved
  try:
    probe(phRaster):
      for r in rects:
        if r.w == target.width and r.h == target.height:
          source.rasterWhole(target)
        else:
          source.rasterWindow(target, r)
        when defined(testing):
          svgFramePixelsForTest += r.w * r.h
  except CatchableError:
    if drawDropped and not target.isView and not copied and not base.isNil and rects.area < whole:
      # Given up for a press (DrawDropped): the buffer holds its last frame
      # but in these boxes and the box that moved, which the next render into
      # it draws again with what changed. Drawn whole after any other give-up.
      base.dirty.add rects
      if moved.w > 0:
        base.dirty.add moved
      if base.dirty.len <= 64:
        keep(base)
    return false
  if not target.isView and not copied and not base.isNil and rects.area < whole:
    # The buffer's own last frame plus these boxes, and the box whose pixels
    # moved: all this render changed.
    var (left, top, right, bottom) = (target.width, target.height, 0, 0)
    if moved.w > 0:
      (left, top, right, bottom) = (moved.x, moved.y, moved.x + moved.w, moved.y + moved.h)
    for r in rects:
      if r.w <= 0 or r.h <= 0:
        continue
      left = min(left, r.x)
      top = min(top, r.y)
      right = max(right, r.x + r.w)
      bottom = max(bottom, r.y + r.h)
    panelPaint.known = true
    if right > left and bottom > top:
      (panelPaint.x, panelPaint.y, panelPaint.w, panelPaint.h) = (left, top, right - left, bottom - top)
  if target.isView:
    # One record per rectangle, whoever left the last one.
    let stale = target.regionRecord
    if stale >= 0:
      heldFrames.delete(stale)
  let frame = HeldFrame(buffer: panelBuffer, generation: panelGeneration, isRegion: target.isView,
    origin: target.origin, width: target.width, height: target.height)
  if not target.isView:
    inc heldSerial
    frame.serial = heldSerial
  source.recordOf(frame)
  keep(frame)
  true

var
  jsxDrawn*: bool
    ## The drawing renderSvgFrame is handed next is a JSX app's (jsx.nim
    ## jsxDrawing), read against `jsxDrawingFrom`: set by the app's runtime
    ## before the render that draws it, which takes both.
  jsxDrawingFrom*: SvgNode
    ## The drawing that one's unchanged nodes were taken from (nil: none).

proc heldDrawing(root: SvgNode): DlItem =
  ## The newest kept frame's drawing of `root` (its one item), nil for none.
  if not root.isNil:
    for i in countdown(heldFrames.high, 0):
      let list = heldFrames[i].list
      if not list.isNil and list.items.len == 1 and list.items[0].kind == dlSvg and list.items[0].src == root:
        return list.items[0]

proc drawingHeld*(root: SvgNode): bool =
  ## Whether a kept frame holds the drawing `root` (and with it its tree): an
  ## app's runtime keeps a drawing to read the next against only while one
  ## does, so a tree is never kept for that alone.
  not heldDrawing(root).isNil

proc renderSvgFrame*(root: SvgNode, target: Image, owed: var Option[Color], wholeFrame: bool): bool =
  ## renderSvgIntoTarget, repainting only the damage when `target` is the
  ## panel buffer this render began on (beginPanelFrame), the render draws
  ## nothing else (`wholeFrame`), the SVG covers it opaquely, and the buffer
  ## still holds the SVG a render left there. `owed`: the scene background
  ## the target still owes, settled as renderSvgIntoTarget settles it.
  if root.isNil:
    return false
  # Any paint but the one damage repaint below leaves the render's box unknown.
  inc panelPaint.paints
  panelPaint.known = false
  if panelBuffer.isNil or target.isNil or not wholeFrame or target.bufferPointer != panelBuffer:
    # Not the panel's own buffer (or not the whole frame): parsed and drawn
    # in one go, so the probe's raster carries its parse too.
    probe(phRaster):
      result = renderSvgIntoTarget(root, target, owed)
    return result
  refreshDecodeBudgetInto(forDecode = false) # a frame decodes nothing: kept interpreters stay
  # A kept frame of a drawing is a list too: one item, compared element by
  # element with the frame before (ui/display_list.nim drawingList). A JSX
  # app's is parsed from the kept parse of the drawing its reader took the
  # unchanged nodes from: only what changed is parsed, and the compare knows
  # the rest by identity.
  let
    was = heldDrawing(jsxDrawingFrom)
    list = drawingList(root, target.width, target.height, spans = jsxDrawn,
      before = if was.isNil: nil else: was.drawingParse)
  jsxDrawn = false
  jsxDrawingFrom = nil
  list.place(target.width, target.height, placedNow)
  keepingParses:
    probe(phParse):
      discard list.drawingOf
    result = list.renderKept(target, owed)

proc renderListFrame*(list: DisplayList, target: Image, owed: var Option[Color], wholeFrame: bool): bool =
  ## A UI's display list into `target`, repainting only where its items
  ## changed (ui/display_list.nim diffLists) when `target` is the panel buffer
  ## this render began on, as renderSvgFrame does a drawing.
  if list.isNil:
    return false
  inc panelPaint.paints
  panelPaint.known = false
  if panelBuffer.isNil or target.isNil or not wholeFrame or target.bufferPointer != panelBuffer:
    probe(phRaster):
      result = renderListIntoTarget(list, target, owed)
    return result
  refreshDecodeBudgetInto(forDecode = false) # a frame decodes nothing: kept interpreters stay
  list.place(target.width, target.height, placedNow)
  keepingParses:
    result = list.renderKept(target, owed)

proc renderSvgFrame*(svg: string, target: Image, owed: var Option[Color], wholeFrame: bool): bool =
  renderSvgFrame(svgRoot(svg), target, owed, wholeFrame)

{.pop.}

when defined(frameosEmbedded):
  {.pop.}
