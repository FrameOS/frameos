## A UI's display list (docs/greenfield.md 4.4, docs/jsx-ui.md "The display
## list"): what the layout draws, as values the rasterizer draws by direct
## paths — a box's colour, its shape and border, a run of glyphs, a picture,
## an `<svg>` the app drew — between the groups that clip and move them. No
## SVG between the layout and the rasterizer: nothing written as attribute
## text and read back, and nothing parsed but an `<svg>` an app drew.
##
## Damage has one source: the items. The layout hands back the same item
## objects for what did not change (a box taken back, a text set as before, a
## paint of the same values: ui/layout.nim), so two lists compare by identity,
## item for item in order, where they sit (the groups above them), and what
## differs is damage where it was and where it is. A text that changed is
## compared glyph by glyph (a clock's seconds are the one glyph), a picture
## given in place by its version.
##
## Coordinates are the UI's own; a list is drawn at any size, its root scaled
## to the target, as the SVG it replaces was. Every number is what that SVG
## said (`q4`: the layout wrote them to a ten-thousandth), every fill is the
## fill pixie made of that SVG, so a list draws pixel for pixel what its SVG
## drew.

import std/[math, monotimes]
import pixie
import pixie/fileformats/svg
# A display list's items are read by their kind (a `case`, or a test of it
# first): on the device, without Nim's check of each variant field read (295
# of them in these modules, ~10 KB of the image). Host tests and wasm keep it.
when defined(frameosEmbedded):
  {.push fieldChecks: off.}


{.push boundChecks: off, overflowChecks: off, rangeChecks: off.}

type
  DlKind* = enum
    dlFill     ## `path` filled with `color` at (x, y): a box's shape, its border ring, a path of text
    dlRect     ## the square box (x, y, w, h) filled with `color`
    dlGradient ## `path` (where it lies) filled with a linear gradient from (x1, y1) to (x2, y2)
    dlStroke   ## `line` (where it lies) stroked `lineWidth` wide in `color`: a focus ring
    dlText     ## glyph runs: `glyphs`, each at its place and in its colour
    dlPicture  ## `image` fitted into the box (x, y, w, h); none yet: a picture filled in later
    dlSvg      ## an `<svg>`'s drawing (`src`), parsed when it is drawn
    dlOpen     ## a group: what follows up to its dlClose, moved by `m` and cut to `clip`
    dlClose

  DlGlyph* = object
    ## A glyph of a run (dlText), at a quarter pixel: its path from pixie's
    ## glyph cache, or a colour glyph's picture (`image`, its corner at x, y).
    path*: Path
    image*: Image
    x*, y*: float32
    color*: ColorRGBA ## straight: its alpha is an opacity
    strike*: float32  ## filled again this far to the right (no bold face); 0: not

  DlItem* {.acyclic.} = ref object
    x*, y*, w*, h*: float32
    color*: ColorRGBA ## straight: its alpha is an opacity
    opacity*: float32
    key*: int32 ## the element it is of (its layout key + 1), for a text's glyph compare; 0: none
    bounds: Rect ## in the target's pixels, under `boundsFor` (w < 0: not yet)
    boundsFor: array[6, float32]
    mark: uint32 ## the compare that last saw it in the list before (`diffLists`) ...
    markAt: int32 ## ... and where
    case kind*: DlKind
    of dlFill:
      path*: Path
      stamp*: float32 ## drawn this far around its place, not at it (a letter's outline)
      evenOdd*: bool
    of dlRect:
      discard
    of dlGradient:
      shape*: Path
      stops*: seq[ColorStop]
      x1*, y1*, x2*, y2*: float32
    of dlStroke:
      line*: Path
      lineWidth*: float32
    of dlText:
      glyphs*: seq[DlGlyph]
      outline*: ColorRGBA ## under every letter, drawn `outlineWidth` around it (stroke-*)
      outlineWidth*: float32
    of dlPicture:
      image*: Image
      fit*: uint8 ## 0 stretched, 1 fitted inside, 2 covering and clipped (preserveAspectRatio)
      pixelated*, opaque*: bool
      version*: int32 ## moved on when a picture is given in place (`setPicture`)
      url*: string    ## `<img src="https://…">`: fetched at the size laid out
      scene*: string  ## `<Scene id>`: drawn once its size is known ...
      sceneProps*: string
      video*: int32   ## a video's key + 1 (js_video.nim)
    of dlSvg:
      src*: SvgNode ## its drawing, a group in the UI's units
      parsed: Svg
      parsedFor: array[6, float32]
      before: Svg ## a drawing's parse of the tree its nodes were taken from (`drawingList`), until it is parsed
      spans: bool ## a drawing the JSX reader made: its parse keeps what each node became, for the next
      units*: (float32, float32) ## the UI's size, what its lengths in percent are of
      whole*: bool
        ## A drawing (an app's `<svg>`, `drawingList`): `src` is the document's
        ## root, parsed as pixie parses a document of `units`, and two frames
        ## of it are compared element by element (pixie's damageRects).
    of dlOpen:
      m*: Mat3     ## its content's units onto its parent's
      clip*: Rect  ## in its parent's units; w < 0: none
      span*: int32 ## the items up to its dlClose
      scroller*: int32 ## a box that scrolls: its key + 1
      mover*: int32 ## a box that moved, what it holds emitted where it was and moved by `m`: its key + 1
      layer*: seq[DlItem] ## a box drawn as a layer: its pictures, drawn in place of what it holds
      layerVersion*: int32
    of dlClose:
      discard

  DisplayList* = ref object
    width*, height*: float32 ## the UI's own size, the root's
    items*: seq[DlItem]
    root*: Mat3  ## with `rooted`: its units onto the target's pixels, stated (a
    rooted*: bool ## box's layer, whose units are the canvas's, not its own size's)

  Placement = object
    ## A group as one render places it: its content's units onto the
    ## target's pixels, and what of the target it shows in (w < 0: all).
    m: Mat3
    clip: Rect
    layered: bool

  Placed* = object
    ## Where a list's items land on a target (`place`): each item's group
    ## (`groupOf`, 0 the root) and each group's placement. The frame's scratch:
    ## made again for each list it is asked of, its room kept.
    groups: seq[Placement]
    groupOf: seq[int32]
    forScale: (float32, float32)
    forList: DisplayList

var
  dlEpoch {.threadvar.}: uint32
  scratchMatched {.threadvar.}: seq[bool]
  keySlots {.threadvar.}: seq[int32]
    ## The frame before's keyed leaves by key (diffLists): an index + 1 a
    ## slot, open addressing over a power of two at least twice their count.

when defined(testing):
  var dlItemsDrawnForTest* = 0 ## leaves the last renders drew (the tests)
  var dlGlyphsDrawnForTest* = 0 ## and the glyphs of their texts that were filled

proc q4*(v: float32): float32 =
  ## `v` as the layout's SVG wrote it (a ten-thousandth, ui/layout.nim's old
  ## `num`) and pixie read it back: what the items keep where the SVG had
  ## text. The decimal it wrote, w.ffff, is scaled / 10000 exactly, and a
  ## division is rounded as a parse of the decimal is.
  let scaled = int(min(abs(v), 2e5'f32) * 10000 + 0.5)
  if scaled == 0:
    return 0
  let r = float64(scaled) / 10000.0
  float32(if v < 0: -r else: r)

iterator lying[T](held: openArray[T]): lent T {.inline.} =
  ## What an item holds (a text's glyphs, a layer's pictures), read where it
  ## lies. `for g in item.glyphs` walks a copy: Nim copies a seq that is a
  ## ref's field before it walks it, so every draw of a text, and every
  ## question whether it moves, made a block of its run with a count on each
  ## glyph's path and let it go again. Only where nothing in the loop can
  ## change the item.
  for i in 0 ..< held.len:
    yield held[i]

proc isLeaf*(item: DlItem): bool {.inline.} =
  item.kind notin {dlOpen, dlClose}

proc newDisplayList*(width, height: float32): DisplayList =
  DisplayList(width: width, height: height)

proc drawingOf*(list: DisplayList): Svg

proc drawingList*(root: SvgNode, width, height: int, spans = false, before: Svg = nil): DisplayList =
  ## A drawing (an app's `<svg>`) as a list of one item, for a frame kept the
  ## way a UI's is (utils/svg_frames.nim). `spans`: the JSX reader made it,
  ## and makes the next one with the nodes that did not change (jsx.nim
  ## jsxDrawing's `old`), so its kept parse keeps what each node became.
  ## `before`: that kept parse of the drawing this one's nodes were taken
  ## from, whose elements they are again (pixie's parseSvg `previous`): only
  ## what changed is parsed, and the compare knows the rest by identity.
  result = newDisplayList(width.float32, height.float32)
  result.items.add DlItem(kind: dlSvg, src: root, whole: true, units: (width.float32, height.float32),
    w: width.float32, h: height.float32, opacity: 1, spans: spans, before: before)

proc rootOf(list: DisplayList, width, height: int): Mat3 {.inline.} =
  ## The root's scale, as pixie scaled an SVG of the list's size onto the
  ## target; a box's layer states its own (`root`).
  if list.rooted:
    return list.root
  scale(vec2(width.float32 / list.width, height.float32 / list.height))

proc join(a, b: Rect): Rect =
  if a.w <= 0 or a.h <= 0: return b
  if b.w <= 0 or b.h <= 0: return a
  let
    x = min(a.x, b.x)
    y = min(a.y, b.y)
  rect(x, y, max(a.x + a.w, b.x + b.w) - x, max(a.y + a.h, b.y + b.h) - y)

proc cut(a, b: Rect): Rect =
  ## `a` inside the clip `b` (w < 0: none); an empty box where they miss.
  if b.w < 0:
    return a
  let
    x = max(a.x, b.x)
    y = max(a.y, b.y)
  rect(x, y, max(min(a.x + a.w, b.x + b.w) - x, 0), max(min(a.y + a.h, b.y + b.h) - y, 0))

proc inside*(r, window: Rect): bool {.inline.} =
  ## Whether `r` lies wholly in `window`.
  r.x >= window.x and r.y >= window.y and r.x + r.w <= window.x + window.w and r.y + r.h <= window.y + window.h

proc meets(a, b: Rect): bool {.inline.} =
  a.x <= b.x + b.w and b.x <= a.x + a.w and a.y <= b.y + b.h and b.y <= a.y + a.h

proc overlaps(a, b: Rect): bool {.inline.} =
  a.x < b.x + b.w and b.x < a.x + a.w and a.y < b.y + b.h and b.y < a.y + a.h

proc groupBox(parent: Placement, item: DlItem): Rect =
  ## A group's clip on the target, its parent placed as `parent`: as pixie
  ## placed a nested viewport, its corners under the parent's transform,
  ## inside the parent's clip.
  if item.clip.w < 0:
    return rect(0, 0, 0, 0)
  let
    a = parent.m * vec2(item.clip.x, item.clip.y)
    b = parent.m * vec2(item.clip.x + item.clip.w, item.clip.y + item.clip.h)
  rect(min(a.x, b.x), min(a.y, b.y), abs(b.x - a.x), abs(b.y - a.y)).cut(parent.clip)

proc place*(list: DisplayList, width, height: int, into: var Placed) =
  ## Where each item of `list` lands on a `width` x `height` target.
  let root = list.rootOf(width, height)
  into.forScale = (width.float32, height.float32)
  into.forList = list
  into.groups.setLen(1)
  into.groups[0] = Placement(m: root, clip: rect(0, 0, -1, -1))
  into.groupOf.setLen(list.items.len)
  var stack = newSeqOfCap[int32](16)
  stack.add 0
  for i in 0 ..< list.items.len:
    let item {.cursor.} = list.items[i]
    case item.kind
    of dlOpen:
      let parent = into.groups[stack[^1]]
      into.groupOf[i] = stack[^1]
      var g = Placement(m: parent.m * item.m, clip: parent.clip, layered: item.layer.len > 0 or parent.layered)
      if item.clip.w >= 0:
        g.clip = parent.groupBox(item)
      into.groups.add g
      stack.add int32(into.groups.high)
    of dlClose:
      if stack.len > 1:
        discard stack.pop()
      into.groupOf[i] = stack[^1]
    else:
      into.groupOf[i] = stack[^1]

var keptParses* {.threadvar.}: bool
  ## A frame is kept for its damage (utils/svg_frames.nim): an `<svg>` item
  ## keeps its parse for the next frame's compare, as the UI's whole SVG was
  ## kept (pixie's old `reuse`). Otherwise it is parsed when drawn and let go,
  ## its long path data read as it is drawn (`lateData`): a board of a game
  ## as one `<svg>` held 1.9 MB of parse between renders on a 13.3" panel.

template keepingParses*(body: untyped) =
  ## `body` draws or compares a list that a frame keeps (keptParses).
  let wasKept = keptParses
  keptParses = true
  try:
    body
  finally:
    keptParses = wasKept

proc parsedSvg(item: DlItem, m: Mat3, width, height: float32): Svg =
  ## The drawing of an `<svg>` item, parsed under `m` (its units onto the
  ## target's pixels): its elements where the target has them, as pixie had
  ## them in the SVG of the whole UI. Parsed again where `m` moved (a box
  ## that scrolls, drawn without a layer).
  # A drawing is parsed as its document, wherever it is placed (drawLeaf).
  let k = if item.whole: [0'f32, 0, 0, 0, 0, 0] else: [m[0, 0], m[0, 1], m[1, 0], m[1, 1], m[2, 0], m[2, 1]]
  if not item.parsed.isNil and item.parsedFor == k:
    return item.parsed
  item.parsed = nil
  try:
    result =
      if item.whole: parseSvg(item.src, int(width), int(height), lateData = not keptParses,
        spans = keptParses and item.spans, previous = item.before)
      else: parseSvgUnder(item.src, m, width, height, lateData = not keptParses)
  except CatchableError:
    result = nil
  if item.whole:
    item.before = nil
  if keptParses:
    item.parsedFor = k
    item.parsed = result

proc drawingParse*(item: DlItem): Svg {.inline.} =
  ## A drawing's kept parse (`keptParses`), nil for none.
  if item.kind == dlSvg: item.parsed else: nil

proc drawingOf*(list: DisplayList): Svg =
  ## A drawing's parse (`drawingList`), its pictures for the canvases it shows;
  ## nil for a UI's list.
  if not list.isNil and list.items.len == 1 and list.items[0].kind == dlSvg and list.items[0].whole:
    result = list.items[0].parsedSvg(mat3(), list.items[0].units[0], list.items[0].units[1])

template keyOf(m: Mat3): array[6, float32] =
  [m[0, 0], m[0, 1], m[1, 0], m[1, 1], m[2, 0], m[2, 1]]

proc pathBounds(path: Path, m: Mat3, stamp = 0'f32): Rect =
  try:
    fillBounds(path, m, stamp)
  except PixieError:
    rect(-1e6, -1e6, 2e6, 2e6)

proc squareBounds(x, y, w, h: float32, m: Mat3): Rect =
  ## paintBounds of a square box: its corners under `m`, and the pixel of
  ## antialiasing pixie counts around any fill.
  let
    scale = sqrt(max(m[0, 0] * m[0, 0] + m[0, 1] * m[0, 1], m[1, 0] * m[1, 0] + m[1, 1] * m[1, 1]))
    margin = 1.0'f32 + 0.5'f32 * scale
  result = transformedBounds(rect(x, y, w, h), m)
  result.x -= margin
  result.y -= margin
  result.w += margin * 2
  result.h += margin * 2

proc fitted(item: DlItem): tuple[box: Rect, clip: Rect] =
  ## A picture's box in its element's (preserveAspectRatio), and its clip.
  const aspects = ["none", "xMidYMid meet", "xMidYMid slice"]
  let (box, clips) = pictureBox(item.image, item.x, item.y, item.w, item.h, aspects[min(item.fit.int, 2)])
  (box, if clips: rect(item.x, item.y, item.w, item.h) else: rect(0, 0, -1, -1))

proc glyphBounds(item: DlItem, g: DlGlyph, m: Mat3, clip: Rect): Rect =
  let b =
    if not g.image.isNil:
      squareBounds(g.x, g.y, g.image.width.float32, g.image.height.float32, m)
    elif g.path.isNil:
      rect(0, 0, 0, 0)
    else:
      var r = pathBounds(g.path, m * translate(vec2(g.x, g.y)), item.outlineWidth)
      if g.strike != 0:
        r = r.join(pathBounds(g.path, m * translate(vec2(g.x + g.strike, g.y)), item.outlineWidth))
      r
  b.cut(clip)

proc exactBounds(item: DlItem, m: Mat3): Rect {.raises: [].}

proc boundsUnder*(item: DlItem, m: Mat3, clip: Rect): Rect =
  ## The pixels the item can touch on the target, `m` its units onto the
  ## target's pixels and `clip` where it shows (w < 0: all); w = 0 for none.
  let k = keyOf(m)
  if item.bounds.w >= 0 and item.boundsFor == k:
    return item.bounds.cut(clip)
  if item.kind != dlRect and item.bounds.w >= 0 and item.boundsFor[0] == k[0] and item.boundsFor[1] == k[1] and
      item.boundsFor[2] == k[2] and item.boundsFor[3] == k[3]:
    # Only moved since it was measured (a box that moved, a scroll): those
    # bounds moved, a hair wider for the rounding of the sums. An item seen in
    # two places a frame (the frame before and this one) was measured at
    # each in turn, an `<svg>` parsed at each.
    const Hair = 1'f32 / 64
    let (dx, dy) = (k[4] - item.boundsFor[4], k[5] - item.boundsFor[5])
    if item.bounds.w <= 0 or item.bounds.h <= 0:
      return rect(item.bounds.x + dx, item.bounds.y + dy, 0, 0).cut(clip)
    return rect(item.bounds.x + dx - Hair, item.bounds.y + dy - Hair, item.bounds.w + 2 * Hair,
      item.bounds.h + 2 * Hair).cut(clip)
  var b: Rect
  case item.kind
  of dlFill:
    b = if item.path.isNil: rect(0, 0, 0, 0)
        else: pathBounds(item.path, m * translate(vec2(item.x, item.y)), item.stamp)
  of dlRect:
    if item.w == 0 or item.h == 0:
      b = rect(0, 0, 0, 0)
    else:
      # On whole pixels it touches its own and none around them (pixie fills
      # it as runs, fillWholePixels): its box, so that a box in another
      # colour is repainted in its own pixels, and there hides what is under
      # it (hidesBand). With the pixel any other fill may blend into around
      # it, its backdrop was painted under every box that changed, and then
      # the box: each of its pixels twice.
      b = item.exactBounds(m)
      if b.w < 0:
        b = squareBounds(item.x, item.y, item.w, item.h, m)
  of dlGradient:
    b = if item.shape.isNil: rect(0, 0, 0, 0) else: pathBounds(item.shape, m)
  of dlStroke:
    if item.line.isNil:
      b = rect(0, 0, 0, 0)
    else:
      # pixie's paintBounds of a stroke: as far as a miter join reaches.
      let
        scale = sqrt(max(m[0, 0] * m[0, 0] + m[0, 1] * m[0, 1], m[1, 0] * m[1, 0] + m[1, 1] * m[1, 1]))
        reach = if item.line.hasJoins: max(1'f32, defaultMiterLimit) else: 1'f32
        grow = item.lineWidth * scale * reach / 2
      b = pathBounds(item.line, m)
      b.x -= grow
      b.y -= grow
      b.w += grow * 2
      b.h += grow * 2
  of dlText:
    b = rect(0, 0, 0, 0)
    for g in item.glyphs.lying:
      b = b.join(item.glyphBounds(g, m, rect(0, 0, -1, -1)))
  of dlPicture:
    if item.image.isNil or item.image.width <= 0 or item.image.height <= 0 or item.w <= 0 or item.h <= 0:
      b = rect(0, 0, 0, 0)
    else:
      let (box, _) = item.fitted
      if m[0, 0] == 1 and m[1, 1] == 1 and m[0, 1] == 0 and m[1, 0] == 0 and
          box.w == item.image.width.float32 and box.h == item.image.height.float32 and
          m[2, 0] + box.x == round(m[2, 0] + box.x) and m[2, 1] + box.y == round(m[2, 1] + box.y):
        # A picture at its own size on whole pixels touches its box and no
        # pixel around it (pixie's paintBounds of an <image>).
        b = rect(m[2, 0] + box.x, m[2, 1] + box.y, box.w, box.h)
      else:
        b = squareBounds(item.x, item.y, item.w, item.h, m)
  of dlSvg:
    let svg = item.parsedSvg(m, item.units[0], item.units[1])
    b = if svg.isNil: rect(0, 0, 0, 0)
        elif item.whole: transformedBounds(svg.paintedBounds(), m)
        else: svg.paintedBounds()
  of dlOpen, dlClose:
    b = rect(0, 0, 0, 0)
  item.bounds = b
  item.boundsFor = k
  b.cut(clip)

proc groupAt(placed: Placed, i: int): ptr Placement {.inline.} =
  ## The group item `i` is in, read where it lies: a copy of one is 56 bytes.
  unsafeAddr placed.groups[placed.groupOf[i]]

proc boundsIn*(list: DisplayList, placed: Placed, i: int): Rect =
  let g = placed.groupAt(i)
  list.items[i].boundsUnder(g.m, g.clip)

# -------- Drawing

var
  solidScratch {.threadvar.}: Paint
  solidColor {.threadvar.}: ColorRGBA # the colour its `color` was made of (its alpha left out)

proc solidPaint(c: ColorRGBA, opacity: float32): Paint =
  ## The paint pixie made of a node filled with `c` at `opacity` (svg.nim's
  ## `filled`): the colour opaque, its alpha and the opacity the paint's. One
  ## paint for every solid fill, set for each (a fill reads it and keeps
  ## nothing of it): not an allocation an item drawn. Its colour is made
  ## again only for another one: a text asks for every glyph, and the three
  ## divisions and the way there and back through chroma were 5 us a glyph on
  ## an ESP32-S3 (2027-01-02).
  if solidScratch.isNil:
    solidScratch = newPaint(SolidPaint)
    solidColor = rgba(c.r, c.g, c.b, 255)
    solidScratch.color = color(c.r.float32 / 255, c.g.float32 / 255, c.b.float32 / 255, 1).rgbx.color
  result = solidScratch
  result.blendMode = NormalBlend
  if solidColor.r != c.r or solidColor.g != c.g or solidColor.b != c.b:
    solidColor = rgba(c.r, c.g, c.b, 255)
    result.color = color(c.r.float32 / 255, c.g.float32 / 255, c.b.float32 / 255, 1).rgbx.color
  result.opacity = (if c.a < 255: c.a.float32 / 255 else: 1'f32) * (if opacity < 1: max(opacity, 0) else: 1'f32)

proc fillStamped(target: Image, path: Path, paint: Paint, transform: Mat3, stamp: float32,
    rule: WindingRule) {.raises: [PixieError].} =
  ## A fill drawn `stamp` around its place and not at it (pixie's SvgNode.stamp).
  var reach = round(stamp * sqrt(transform[0, 0] * transform[0, 0] + transform[0, 1] * transform[0, 1]))
  var paint = paint
  while reach >= 1:
    let slant = max(1, round(reach * 0.7071'f32))
    for step in [[1'i8, 0], [-1, 0], [0, 1], [0, -1], [1, 1], [1, -1], [-1, 1], [-1, -1]]:
      let by = if step[0] != 0 and step[1] != 0: slant else: reach
      target.fillPath(path, paint, translate(vec2(step[0].float32 * by, step[1].float32 * by)) * transform, rule)
      paint.blendMode = NormalBlend
    reach -= 2

proc drawLeaf(target: Image, item: DlItem, m, shift: Mat3) {.raises: [PixieError].} =
  ## One item into `target`: `m` its units onto the whole picture's pixels,
  ## `shift` those onto `target`'s (a window of it). Each transform is the
  ## product pixie made of the SVG it replaces, in the same order.
  when defined(testing):
    inc dlItemsDrawnForTest
  case item.kind
  of dlFill:
    if item.path.isNil:
      return
    let
      t = shift * (m * translate(vec2(item.x, item.y)))
      paint = solidPaint(item.color, item.opacity)
      rule = if item.evenOdd: EvenOdd else: NonZero
    if item.stamp > 0:
      target.fillStamped(item.path, paint, t, item.stamp, rule)
    else:
      target.fillPath(item.path, paint, t, rule)
  of dlRect:
    if item.w == 0 or item.h == 0:
      return
    # Its outline made for the draw and let go: kept on the item, a chart of a
    # box a column held a path each on a 13.3" panel (1 MB in the UX bench).
    let box = newPath()
    box.rect(item.x, item.y, item.w, item.h)
    target.fillPath(box, solidPaint(item.color, item.opacity), shift * m, NonZero)
  of dlGradient:
    if item.shape.isNil:
      return
    let t = shift * m
    var paint = newPaint(LinearGradientPaint)
    paint.gradientHandlePositions = @[t * vec2(item.x1, item.y1), t * vec2(item.x2, item.y2)]
    paint.gradientStops = item.stops
    paint.opacity = (if item.opacity < 1: max(item.opacity, 0) else: 1'f32)
    paint.blendMode = NormalBlend
    target.fillPath(item.shape, paint, t, NonZero)
  of dlStroke:
    if item.line.isNil or item.lineWidth <= 0:
      return
    let stroke = item.color.color.rgbx
    let paint = stroke.copy()
    paint.color.a *= (if item.opacity < 1: max(item.opacity, 0) else: 1'f32)
    target.strokePath(item.line, paint, shift * m, item.lineWidth, ButtCap, MiterJoin,
      miterLimit = defaultMiterLimit)
  of dlText:
    # A glyph that touches no pixel of the target is not drawn: a window of
    # the picture (a repaint's box, a strip that scrolled in) is a line or
    # two of a text, and every glyph of it was its transform, its paint and
    # its place in the glyph cache found before the blit saw it lies outside
    # (24 us each on an ESP32-S3: 1,200 glyphs for a strip of a screen of
    # text, 2027-01-02). Its box is the one its damage is measured by
    # (glyphBounds: pixie's fillBounds), on a text that is not turned.
    let
      onto = shift * m
      upright = onto[0, 1] == 0 and onto[1, 0] == 0
      reach = 1'f32 + (0.5'f32 + item.outlineWidth) * max(abs(onto[0, 0]), abs(onto[1, 1]))
      (right, bottom) = (target.width.float32, target.height.float32)
    template outside(g: DlGlyph): bool =
      upright and (block:
        let
          b = g.path.localBounds
          xa = (g.x + b.x + min(g.strike, 0'f32)) * onto[0, 0] + onto[2, 0]
          xb = (g.x + b.x + b.w + max(g.strike, 0'f32)) * onto[0, 0] + onto[2, 0]
          ya = (g.y + b.y) * onto[1, 1] + onto[2, 1]
          yb = (g.y + b.y + b.h) * onto[1, 1] + onto[2, 1]
        max(ya, yb) + reach <= 0 or min(ya, yb) - reach >= bottom or
          max(xa, xb) + reach <= 0 or min(xa, xb) - reach >= right)
    if item.outlineWidth > 0:
      let paint = solidPaint(item.outline, item.opacity)
      for g in item.glyphs.lying:
        if not g.path.isNil and not outside(g):
          target.fillStamped(g.path, paint, shift * (m * translate(vec2(g.x, g.y))), item.outlineWidth, NonZero)
    for g in item.glyphs.lying:
      if not g.image.isNil:
        target.drawPicture(g.image, rect(g.x, g.y, g.image.width.float32, g.image.height.float32),
          rect(0, 0, -1, -1), m, (if item.opacity < 1: q4(max(item.opacity, 0)) else: 1'f32), false, false,
          -shift[2, 0].int, -shift[2, 1].int)
      elif not g.path.isNil:
        if outside(g):
          continue
        when defined(testing):
          inc dlGlyphsDrawnForTest
        let paint = solidPaint(g.color, item.opacity)
        target.fillPath(g.path, paint, shift * (m * translate(vec2(g.x, g.y))), NonZero)
        if g.strike != 0:
          target.fillPath(g.path, paint, shift * (m * translate(vec2(g.x + g.strike, g.y))), NonZero)
  of dlPicture:
    if item.image.isNil or item.image.width <= 0 or item.image.height <= 0 or item.w <= 0 or item.h <= 0:
      return
    let (box, clip) = item.fitted
    # The window's start handed over beside the transform: a picture's edges
    # fall where the whole canvas has them.
    target.drawPicture(item.image, box, clip, m, (if item.opacity < 1: max(item.opacity, 0) else: 1'f32),
      item.pixelated, item.opaque or item.image.format == pfRgb565, -shift[2, 0].int, -shift[2, 1].int)
  of dlSvg:
    let svg = item.parsedSvg(m, item.units[0], item.units[1])
    if not svg.isNil:
      svg.renderOffset(target, if item.whole: shift * m else: shift)
  of dlOpen, dlClose:
    discard

proc drawClipped(target: Image, item: DlItem, m, shift: Mat3, clip: Rect) {.raises: [PixieError].} =
  ## drawLeaf inside `clip` (the whole picture's pixels, w < 0: none), as
  ## pixie drew an element of a nested viewport: into the view of the target
  ## that is the viewport, its corners rounded to the pixel.
  if clip.w < 0:
    target.drawLeaf(item, m, shift)
    return
  # Its corners rounded where they are on the picture, then moved by the
  # window's whole pixels: rounded after the move, a corner on half a pixel
  # (a clip under a scaled box) fell a row apart in a repaint's box and in a
  # whole render, the sum that makes it rounded another way.
  let
    (ox, oy) = (shift[2, 0].int, shift[2, 1].int)
    x0 = clamp(round(clip.x).int + ox, 0, target.width)
    y0 = clamp(round(clip.y).int + oy, 0, target.height)
    x1 = clamp(round(clip.x + clip.w).int + ox, 0, target.width)
    y1 = clamp(round(clip.y + clip.h).int + oy, 0, target.height)
  if x1 <= x0 or y1 <= y0:
    return
  target.view(x0, y0, x1 - x0, y1 - y0).drawLeaf(item, m, translate(vec2(-x0.float32, -y0.float32)) * shift)

proc hidesBand(item: DlItem, m: Mat3, clip, window: Rect, top, bottom: var float32): bool =
  ## Whether the item paints a band of `window` opaquely, the window's whole
  ## width from `top` to `bottom` (pixie's hiddenBand): a solid square box or
  ## an opaque picture at full opacity, axis aligned.
  if item.opacity < 1 or m[0, 1] != 0 or m[1, 0] != 0:
    return false
  var
    lo, hi: Vec2
    edge = 0'f32
  case item.kind
  of dlRect:
    if item.color.a < 255 or item.w == 0 or item.h == 0:
      return false
    lo = vec2(item.x, item.y)
    hi = vec2(item.x + item.w, item.y + item.h)
  of dlPicture:
    if item.image.isNil or item.w <= 0 or item.h <= 0 or not (item.opaque or item.image.format == pfRgb565):
      return false
    let (box, c) = item.fitted
    lo = vec2(box.x, box.y)
    hi = vec2(box.x + box.w, box.y + box.h)
    if c.w >= 0:
      lo = vec2(max(lo.x, c.x), max(lo.y, c.y))
      hi = vec2(min(hi.x, c.x + c.w), min(hi.y, c.y + c.h))
    let
      a = m * vec2(box.x, box.y)
    if not (m[0, 0] == 1 and m[1, 1] == 1 and box.w == item.image.width.float32 and
        box.h == item.image.height.float32 and a.x == round(a.x) and a.y == round(a.y)):
      edge = 1
  else:
    return false
  let
    a = m * lo
    b = m * hi
  var
    x0 = min(a.x, b.x) + edge
    x1 = max(a.x, b.x) - edge
    y0 = min(a.y, b.y) + edge
    y1 = max(a.y, b.y) - edge
  if clip.w >= 0:
    x0 = max(x0, clip.x)
    x1 = min(x1, clip.x + clip.w)
    y0 = max(y0, clip.y)
    y1 = min(y1, clip.y + clip.h)
  if x0 > window.x or x1 < window.x + window.w:
    return false
  # Whole rows of pixels only: a row the item covers part of shows what is
  # under it, so two boxes that meet inside a row (a list's rows, scrolled by
  # half a pixel) do not hide that row between them.
  top = max(ceil(y0), window.y)
  bottom = min(floor(y1), window.y + window.h)
  bottom > top

proc layerPlace(parent: Placement, item: DlItem): Placement {.raises: [].}

proc hiddenUnder(list: DisplayList, placed: Placed, window: Rect): int =
  ## The topmost item under which nothing shows in `window` (0: none): the
  ## lowest of those whose opaque bands, together, cover it (pixie's
  ## hiddenUnder). Items in a layered group are its pictures' to hide.
  const MaxBands = 8
  var
    bands: array[MaxBands, tuple[top, bottom: float32]]
    count = 0
  template band(item: DlItem, g: Placement, i: int) =
    var top, bottom: float32
    if item.hidesBand(g.m, g.clip, window, top, bottom):
      if top <= window.y and bottom >= window.y + window.h:
        return i
      if count < MaxBands:
        bands[count] = (top, bottom)
        inc count
        var reach = window.y
        var moved = true
        while moved:
          moved = false
          for k in 0 ..< count:
            if bands[k].top <= reach and bands[k].bottom > reach:
              reach = bands[k].bottom
              moved = true
        if reach >= window.y + window.h:
          return i
  for i in countdown(list.items.high, 0):
    let item {.cursor.} = list.items[i]
    if item.kind == dlOpen:
      if item.layer.len > 0:
        # A layer's pictures, drawn for all it holds.
        let g = placed.groupAt(i)[].layerPlace(item)
        for k in countdown(item.layer.high, 0):
          band(item.layer[k], g, i)
      continue
    if not item.isLeaf:
      continue
    let g = placed.groupAt(i)
    if g.layered:
      continue
    band(item, g[], i)
  0

type DrawDropped* = object of PixieError
  ## A draw given up for a press (`drawDropAsked`): the target holds part of
  ## the frame, which nobody sees (an LCD's back buffer) and nothing keeps.

var
  drawDropAsked* {.threadvar.}: proc(): bool {.nimcall, gcsafe, raises: [].}
    ## While a frame is drawn into a buffer that is not on the glass: whether
    ## a press, a release or a key waits (the host's), asked at the first item
    ## drawn and every 16th after. Yes: the draw stops with DrawDropped, and
    ## every draw after it until the host lets it go (`drawDropped`).
  drawDropped* {.threadvar.}: bool

proc dropCheck(drawn: var int) {.inline, raises: [DrawDropped].} =
  inc drawn
  if not drawDropAsked.isNil and (drawDropped or (drawn and 15) == 1 and drawDropAsked()):
    drawDropped = true
    raise newException(DrawDropped, "a press came: the draw is given up")

proc renderPlaced(list: DisplayList, placed: Placed, target: Image, originX, originY: int,
    window: Rect) {.raises: [PixieError].} =
  ## The items that can touch `window` (the target's pixels; no area: all of
  ## them) drawn into `target`, which is the part of the whole picture that
  ## starts at (originX, originY).
  let
    windowed = window.w > 0
    shift = translate(vec2(-originX.float32, -originY.float32))
    first = if windowed: list.hiddenUnder(placed, window) else: 0
  var i = 0
  var group = 0'i32 # the group open at i, for a skipped one's span
  var drawn = 0
  while i < list.items.len:
    let item {.cursor.} = list.items[i]
    case item.kind
    of dlOpen:
      # The group placed after it, numbered in order (place).
      inc group
      let g = placed.groups[group]
      if windowed and g.clip.w >= 0 and not g.clip.meets(window) or g.clip.w >= 0 and (g.clip.w <= 0 or g.clip.h <= 0):
        # Nothing of it shows here: on past its close, its groups counted.
        let stop = i + item.span.int + 1
        for k in i + 1 .. min(stop, list.items.high):
          if list.items[k].kind == dlOpen:
            inc group
        i = stop + 1
        continue
      if item.layer.len > 0:
        # Its pictures, for all it holds.
        let at = placed.groupAt(i)[].layerPlace(item)
        if i >= first:
          for picture in item.layer.lying:
            if windowed and not picture.boundsUnder(at.m, at.clip).meets(window):
              continue
            dropCheck(drawn)
            target.drawClipped(picture, at.m, shift, at.clip)
        let stop = i + item.span.int + 1
        for k in i + 1 .. min(stop, list.items.high):
          if list.items[k].kind == dlOpen:
            inc group
        i = stop + 1
        continue
      inc i
    of dlClose:
      inc i
    else:
      if i >= first:
        let g = placed.groupAt(i)
        if not windowed or item.boundsUnder(g.m, g.clip).meets(window):
          dropCheck(drawn)
          target.drawClipped(item, g.m, shift, g.clip)
      inc i

proc renderInto*(list: DisplayList, target: Image, placed: var Placed) {.raises: [PixieError].} =
  ## The list over the whole of `target`, composited onto what is there.
  if list.isNil or target.isNil:
    return
  if placed.forList != list or placed.forScale != (target.width.float32, target.height.float32):
    list.place(target.width, target.height, placed)
  list.renderPlaced(placed, target, 0, 0, rect(0, 0, 0, 0))

proc renderInto*(list: DisplayList, target: Image) {.raises: [PixieError].} =
  var placed: Placed
  list.renderInto(target, placed)

proc renderInto*(list: DisplayList, view: Image, originX, originY: int, placed: var Placed,
    width, height: int) {.raises: [PixieError].} =
  ## The part of a `width` x `height` picture of the list that starts at
  ## (originX, originY), into `view` (a view of that picture there): what a
  ## whole render draws there, the items that cannot touch it skipped and
  ## those under one that hides it.
  if list.isNil or view.isNil:
    return
  if placed.forList != list or placed.forScale != (width.float32, height.float32):
    list.place(width, height, placed)
  list.renderPlaced(placed, view, originX, originY,
    rect(originX.float32, originY.float32, view.width.float32, view.height.float32))

proc coversOpaque*(list: DisplayList, width, height: int): bool =
  ## Whether the first thing the list paints is an opaque square box over all
  ## of a `width` x `height` target (pixie's coversOpaque): drawn, it
  ## overwrites every pixel, whatever was there.
  if list.isNil or list.items.len == 0 or width <= 0 or height <= 0:
    return false
  let first = list.items[0]
  if first.kind == dlSvg and first.whole:
    # A drawing: pixie's own answer for its document.
    let svg = first.parsedSvg(list.rootOf(width, height), first.units[0], first.units[1])
    return not svg.isNil and list.rootOf(width, height) == mat3() and svg.coversOpaque(width, height)
  if first.kind == dlSvg:
    # A UI whose first paint is an <svg> (a chess board's background): pixie's
    # answer for its elements where they land on the target, as it answered
    # for the UI's whole SVG before the display list. Without it such a UI
    # was drawn whole at every render (the E1003's Chess puzzle, 1.2 s).
    let svg = first.parsedSvg(list.rootOf(width, height), first.units[0], first.units[1])
    return not svg.isNil and svg.coversOpaque(width, height)
  if first.kind != dlRect or first.opacity < 1 or first.color.a < 255 or first.w == 0 or first.h == 0:
    return false
  let
    m = list.rootOf(width, height)
    a = m * vec2(first.x, first.y)
    b = m * vec2(first.x + first.w, first.y + first.h)
  min(a.x, b.x) <= 0 and min(a.y, b.y) <= 0 and max(a.x, b.x) >= width.float32 and max(a.y, b.y) >= height.float32

# -------- Pictures

iterator pictures*(list: DisplayList, placed: Placed): tuple[item: DlItem, m: Mat3, clip: Rect] =
  ## Every picture the list draws (a layer's included, not what it covers),
  ## with its units onto the target's pixels and where it shows.
  if not list.isNil:
    var i = 0
    while i < list.items.len:
      # (Read where it lies: a `let` of it counts every item of the list, a
      # write into each one's memory, at every frame that asks which pictures
      # it shows: 3 ms a frame of a 40-row list on an ESP32-S3, 2027-01-02.)
      let item {.cursor.} = list.items[i]
      if item.kind == dlPicture:
        let g = placed.groupAt(i)
        yield (item, g.m, g.clip)
      elif item.kind == dlOpen and item.layer.len > 0:
        let g = placed.groupAt(i)[].layerPlace(item)
        for picture in item.layer:
          yield (picture, g.m, g.clip)
        i += item.span.int + 1
      elif item.kind == dlText:
        discard
      inc i

iterator slots*(list: DisplayList): tuple[item: DlItem, x, y: float32, clip: array[4, float32]] =
  ## The pictures a layout leaves to be filled in (a URL's, a `<Scene>`, a
  ## video), in paint order, each with where its box's corner is in the UI's
  ## own units and what of the UI shows it there (left, top, right, bottom),
  ## through the groups around it (a scrolled box) as far as they only move.
  ## A layer's content included: a picture in it is drawn into the ring.
  if not list.isNil:
    var
      stack: seq[tuple[dx, dy: float32, clip: array[4, float32]]]
      cur = (dx: 0'f32, dy: 0'f32, clip: [0'f32, 0, list.width, list.height])
    for item in list.items:
      case item.kind
      of dlOpen:
        stack.add cur
        var next = cur
        if item.clip.w >= 0:
          let
            l = cur.dx + item.clip.x
            t = cur.dy + item.clip.y
          next.clip = [max(cur.clip[0], l), max(cur.clip[1], t), min(cur.clip[2], l + item.clip.w),
            min(cur.clip[3], t + item.clip.h)]
        next.dx += item.m[2, 0]
        next.dy += item.m[2, 1]
        cur = next
      of dlClose:
        if stack.len > 0:
          cur = stack.pop()
      of dlPicture:
        if item.url.len > 0 or item.scene.len > 0 or item.video > 0:
          yield (item, cur.dx + item.x, cur.dy + item.y, cur.clip)
      else:
        discard

proc paintedBounds*(list: DisplayList, width, height: int): Rect =
  ## The pixels a `width` x `height` picture of the list can have painted:
  ## the box around every item's bounds (w = 0: none).
  var placed: Placed
  list.place(width, height, placed)
  var i = 0
  while i < list.items.len:
    let item {.cursor.} = list.items[i]
    if item.kind == dlOpen and item.layer.len > 0:
      let g = placed.groupAt(i)[].layerPlace(item)
      for picture in item.layer.lying:
        result = result.join(picture.boundsUnder(g.m, g.clip))
      i += item.span.int + 2
      continue
    if item.isLeaf:
      result = result.join(list.boundsIn(placed, i))
    inc i

proc setPicture*(item: DlItem, image: Image) =
  ## A slot's picture, given after the layout (a fetch come in, a scene drawn,
  ## a video's frame): a different one moves its version on, which a frame
  ## kept of it compares.
  if item.kind == dlPicture and item.image != image:
    item.image = image
    item.bounds = rect(0, 0, -1, -1)
    inc item.version

# -------- Damage

type
  DlDamage* = object
    full*: bool ## nothing could be measured: the whole target
    boxes*: seq[Rect]

proc addBox(boxes: var seq[Rect], box: Rect) =
  ## `box` into `boxes`, joined with every box it meets (pixie's addBox).
  if box.w <= 0 or box.h <= 0:
    return
  var box = box
  var i = 0
  while i < boxes.len:
    if boxes[i].meets(box):
      box = box.join(boxes[i])
      boxes.delete(i)
      i = 0
    else:
      inc i
  boxes.add box

proc pixelBoxes*(boxes: var seq[Rect], maxRects, width, height: int): seq[tuple[x, y, w, h: int]] =
  ## `boxes` as at most `maxRects` boxes of whole pixels (pixie's pixelBoxes):
  ## past that many, the two whose join adds the least area are joined.
  while boxes.len > max(maxRects, 1):
    var
      best = float32.high
      bi, bj: int
    for i in 0 ..< boxes.len:
      for j in i + 1 ..< boxes.len:
        let
          joined = boxes[i].join(boxes[j])
          added = joined.w * joined.h - boxes[i].w * boxes[i].h - boxes[j].w * boxes[j].h
        if added < best:
          best = added
          bi = i
          bj = j
    let joined = boxes[bi].join(boxes[bj])
    boxes.delete(bj)
    boxes.delete(bi)
    boxes.addBox(joined)
  for box in boxes:
    let
      x0 = clamp(floor(box.x).int, 0, width)
      y0 = clamp(floor(box.y).int, 0, height)
      x1 = clamp(ceil(box.x + box.w).int, 0, width)
      y1 = clamp(ceil(box.y + box.h).int, 0, height)
    if x1 > x0 and y1 > y0:
      result.add((x0, y0, x1 - x0, y1 - y0))

proc sameGlyphs(a, b: DlItem): bool {.raises: [].}

proc sameItem*(a, b: DlItem): bool =
  ## Whether two items draw the same: one may stand for the other (the
  ## layout's `Owned`, a kept frame's compare by key).
  if a.kind != b.kind or a.x != b.x or a.y != b.y or a.w != b.w or a.h != b.h or a.color != b.color or
      a.opacity != b.opacity or a.key != b.key:
    return false
  case a.kind
  # A path made again for each emit (a gradient's box, a bar, a ring) is
  # the same when it says the same: its last one's bounds and coverage kept.
  of dlFill: (a.path == b.path or sameCommands(a.path, b.path)) and a.stamp == b.stamp and
    a.evenOdd == b.evenOdd
  of dlRect: true
  of dlGradient: (a.shape == b.shape or sameCommands(a.shape, b.shape)) and a.stops == b.stops and
    a.x1 == b.x1 and a.y1 == b.y1 and a.x2 == b.x2 and a.y2 == b.y2
  of dlStroke: (a.line == b.line or sameCommands(a.line, b.line)) and a.lineWidth == b.lineWidth
  of dlText: a.outline == b.outline and a.outlineWidth == b.outlineWidth and sameGlyphs(a, b)
  of dlPicture:
    # A picture filled in after the layout (a URL's, a scene's, a video's)
    # keeps the one it was given: its filler gives it the same again or moves
    # its version on.
    (a.image == b.image or b.image.isNil and (b.url.len > 0 or b.scene.len > 0 or b.video > 0)) and
      a.fit == b.fit and a.pixelated == b.pixelated and a.opaque == b.opaque and a.url == b.url and
      a.scene == b.scene and a.sceneProps == b.sceneProps and a.video == b.video
  of dlSvg: a.src == b.src and a.whole == b.whole
  of dlOpen: a.m == b.m and a.clip == b.clip and a.span == b.span and a.scroller == b.scroller and a.mover == b.mover
  of dlClose: true

proc samePlace(a, b: Placement): bool {.inline.} =
  a.m == b.m and a.clip == b.clip

proc sameGlyph(a, b: DlGlyph): bool {.inline.} =
  ## A glyph path is made for every glyph of every text set (layout.nim
  ## glyphPath), so two of one letter are two objects that name the same
  ## glyph: held to be the same object, no letter of a text set again was
  ## ever the same, and a clock's whole line was drawn for its last digit.
  a.x == b.x and a.y == b.y and a.color == b.color and a.strike == b.strike and a.image == b.image and
    (a.path == b.path or sameGlyphPath(a.path, b.path))

proc sameGlyphs(a, b: DlItem): bool {.raises: [].} =
  if a.glyphs.len != b.glyphs.len:
    return false
  for k in 0 ..< a.glyphs.len:
    if not sameGlyph(a.glyphs[k], b.glyphs[k]):
      return false
  true

proc textDamage(a, b: DlItem, ga, gb: Placement, boxes: var seq[Rect]) =
  ## Two sets of one element's text in the same place: the glyphs that differ,
  ## where they were and where they are. Where most of them do (another
  ## colour, other words), the two texts whole: a box a glyph was a measure
  ## and a join with every box so far for each, twice, and then as many boxes
  ## as there are words for pixelBoxes to join again, to say what the texts'
  ## own bounds say (14 labels in another colour: 20 ms of an ESP32-S3's
  ## frame, 2027-01-02).
  let n = max(a.glyphs.len, b.glyphs.len)
  var differ = 0
  for k in 0 ..< n:
    if not (k < a.glyphs.len and k < b.glyphs.len and sameGlyph(a.glyphs[k], b.glyphs[k])):
      inc differ
  if differ == 0:
    return
  if differ > 4 and differ * 2 > n:
    boxes.addBox(a.boundsUnder(ga.m, ga.clip))
    boxes.addBox(b.boundsUnder(gb.m, gb.clip))
    return
  for k in 0 ..< n:
    let
      inA = k < a.glyphs.len
      inB = k < b.glyphs.len
    if inA and inB and sameGlyph(a.glyphs[k], b.glyphs[k]):
      continue
    if inA:
      boxes.addBox(a.glyphBounds(a.glyphs[k], ga.m, ga.clip))
    if inB:
      boxes.addBox(b.glyphBounds(b.glyphs[k], gb.m, gb.clip))

proc sameText(a, b: DlItem): bool =
  ## Whether two texts of one element differ only in their glyphs (a glyph
  ## compare tells where).
  a.kind == dlText and b.kind == dlText and a.key == b.key and a.key != 0 and a.opacity == b.opacity and
    a.outline == b.outline and a.outlineWidth == b.outlineWidth

proc snapped(r: Rect): Rect =
  ## `r` with its corners on whole pixels, as drawClipped puts a clip's.
  let (x, y) = (round(r.x), round(r.y))
  rect(x, y, round(r.x + r.w) - x, round(r.y + r.h) - y)

proc snappedBox(parent: Placement, item: DlItem): Rect {.inline.} =
  ## The pixels a group's clip shows, what its layer's pictures cover.
  groupBox(parent, item).snapped

proc layerPlace(parent: Placement, item: DlItem): Placement {.raises: [].} =
  ## Where a layer's pictures land: they are the target's own pixels, whatever
  ## the UI's scale, from the corner of the box on it, and show inside it.
  let a = parent.m * vec2(item.clip.x, item.clip.y)
  Placement(m: translate(vec2(round(a.x), round(a.y))), clip: snappedBox(parent, item))

proc layerState(item: DlItem): int32 {.inline.} =
  ## What a group holds as a layer, as a number a kept frame compares: its
  ## pictures' version, odd while it has them.
  item.layerVersion * 2 + (if item.layer.len > 0: 1 else: 0)

proc stateIn(item: DlItem, versions: openArray[(DlItem, int32)]): int32 =
  ## The version `versions` (a kept frame's) says the item was at, -1 for none.
  for (v, n) in versions:
    if v == item:
      return n
  -1

proc keyed(items: openArray[DlItem], mask: int, key: int32): int =
  ## Where `keySlots` has the item of `key` (diffLists), -1 for none. A proc
  ## of its own and no closure of diffLists: that one took the list and the
  ## mask along in an object made on the heap at every compare.
  var h = int(cast[uint32](key) * 2654435761'u32) and mask
  while keySlots[h] != 0:
    if items[keySlots[h] - 1].key == key:
      return keySlots[h] - 1
    h = (h + 1) and mask
  -1

proc diffLists*(previous: DisplayList, placedA: Placed, versions: openArray[(DlItem, int32)],
    next: DisplayList, placedB: Placed, versionsB: openArray[(DlItem, int32)] = [], kept = false,
    maxBoxes = 64, leaveA = -1, leaveB = -1): DlDamage =
  ## Where drawing `next` changes a target that holds exactly what `previous`
  ## drew there (both placed on that target): the items of one that are not
  ## the same item, in the same place and in the same order, in the other,
  ## each where it was and where it is. `versions`: what `previous`'s
  ## pictures and layers were when it was drawn (versionsOf then): a picture
  ## given in place since, or a layer whose pictures did, is drawn again.
  ## `next`'s are what they are now, or with `kept`, `versionsB` (a kept
  ## frame against another). A group drawn as a layer is its box, what it
  ## holds not looked at. `full` when there is too much to say (`maxBoxes`
  ## boxes, each joined with those it meets). `leaveA`, `leaveB`: a group of
  ## each (where it opens) that is left out, what it holds with it: the
  ## caller knows what became of it (a box that scrolled, scrollMove).
  if previous.isNil or next.isNil:
    return DlDamage(full: true)
  if previous.items.len == 1 and next.items.len == 1 and previous.items[0].kind == dlSvg and
      previous.items[0].whole and next.items[0].kind == dlSvg and next.items[0].whole:
    # Two frames of a drawing: element by element, as pixie compares two
    # parses of a document (its kept parse, this frame's).
    let
      was {.cursor.} = previous.items[0]
      now {.cursor.} = next.items[0]
    if placedA.groups[0].m != mat3() or placedB.groups[0].m != mat3() or was.units != now.units:
      return DlDamage(full: true)
    if was == now:
      return DlDamage()
    let parsedNow = now.parsedSvg(mat3(), now.units[0], now.units[1])
    if was.parsed.isNil or parsedNow.isNil:
      return DlDamage(full: true)
    let found = damageRects(was.parsed, parsedNow, int(now.units[0]), int(now.units[1]), maxBoxes)
    if found.full:
      return DlDamage(full: true)
    for r in found.rects:
      result.boxes.add rect(r.x.float32, r.y.float32, r.w.float32, r.h.float32)
    return
  inc dlEpoch
  if dlEpoch == 0:
    inc dlEpoch
  let epoch = dlEpoch
  template a: untyped = previous.items
  template b: untyped = next.items
  template stateB(item: DlItem): int32 =
    (if kept: item.stateIn(versionsB)
     elif item.kind == dlPicture: item.version
     else: item.layerState)
  template layeredB(item: DlItem): bool =
    (if kept: (item.stateIn(versionsB) and 1) == 1 else: item.layer.len > 0)
  # The leaves of the frame before (and its groups drawn as layers), where they were.
  var i = 0
  while i < a.len:
    let item {.cursor.} = a[i]
    if item.kind == dlOpen:
      if i == leaveA:
        i += item.span.int + 2
        continue
      let state = item.stateIn(versions)
      if state >= 0 and (state and 1) == 1:
        item.mark = epoch
        item.markAt = int32(i)
        i += item.span.int + 2
        continue
    elif item.kind != dlClose:
      item.mark = epoch
      item.markAt = int32(i)
    inc i
  scratchMatched.setLen(0)
  scratchMatched.setLen(a.len)
  # The leaves of the frame before by their keys, for a pairing by content.
  var slots = 64
  while slots < 2 * a.len:
    slots *= 2
  keySlots.setLen(0)
  keySlots.setLen(slots)
  let mask = slots - 1
  for k in 0 ..< a.len:
    if a[k].key != 0 and a[k].mark == epoch and a[k].markAt.int == k:
      var h = int(cast[uint32](a[k].key) * 2654435761'u32) and mask
      while keySlots[h] != 0 and a[keySlots[h] - 1].key != a[k].key:
        h = (h + 1) and mask
      keySlots[h] = int32(k + 1) # a later one of the same key replaces it
  var
    boxes: seq[Rect]
    last = -1
    later: seq[int]
      ## This frame's texts and <svg>s that matched nothing, for a closer
      ## compare: each with the last item of the frame before that was
      ## matched ahead of it (two numbers an item).
  template full() =
    if boxes.len >= maxBoxes:
      return DlDamage(full: true)
  # This frame's leaves: each the same item where it was, or damage.
  i = 0
  while i < b.len:
    let item {.cursor.} = b[i]
    if i == leaveB and item.kind == dlOpen:
      i += item.span.int + 2
      continue
    if item.kind == dlOpen and item.layeredB:
      let parent = placedB.groupAt(i)
      var same = false
      if item.mark == epoch and item.markAt.int > last:
        let at = item.markAt.int
        let was = placedA.groupAt(at)
        if samePlace(was[], parent[]) and item.stateIn(versions) == item.stateB:
          same = true
          scratchMatched[at] = true
          last = at
      if not same:
        boxes.addBox(snappedBox(parent[], item))
        full()
      i += item.span.int + 2
      continue
    if item.isLeaf:
      let gb = placedB.groupAt(i)
      var same = false
      if item.mark == epoch and item.markAt.int > last:
        let at = item.markAt.int
        if samePlace(placedA.groupAt(at)[], gb[]) and
            (item.kind != dlPicture or item.stateIn(versions) == item.stateB):
          same = true
          scratchMatched[at] = true
          last = at
      if not same and item.key != 0 and item.kind != dlPicture:
        # Another item of the same element and place that draws the same (a
        # card put out again since a frame from further back), in order.
        let at = a.keyed(mask, item.key)
        if at > last and not scratchMatched[at] and a[at].kind == item.kind and
            samePlace(placedA.groupAt(at)[], gb[]) and sameItem(a[at], item):
          same = true
          scratchMatched[at] = true
          last = at
      if not same:
        if item.key != 0 and (item.kind == dlText or (item.kind == dlSvg and not item.whole)):
          later.add i
          later.add last
        else:
          boxes.addBox(next.boundsIn(placedB, i))
          full()
    inc i
  # A text that changed, against the same element's text before, glyph by
  # glyph. An <svg> in a UI that changed, against the same element's before,
  # element by element (pixie's damageRects, as a drawing's two frames are):
  # the tree reads an <svg> anew at every render, so it is never the same
  # item, and the whole of it was damage. A chess board in a UI drew all its
  # squares again at every render (the E1003's Chess puzzle, 75 ms to 1.2 s a
  # warm render, 2026-12-20).
  # Only against one that stood where this one stands among what matched:
  # after the last item matched before it and before the next one. A text
  # brought in front of another it lies over has the glyphs it had, and with
  # no damage it stayed under the other.
  var
    paired = -1 # the last item of the frame before that one of these was compared with
    stop = 0 # the first item matched from where one of these may stand: it stands before that
    n = 0
  while n < later.len:
    let
      j = later[n]
      first = max(later[n + 1], paired) + 1
      item {.cursor.} = b[j]
      gb = placedB.groupAt(j)
    n += 2
    if stop < first:
      stop = first
    while stop < a.len and not scratchMatched[stop]:
      inc stop
    # The same element's: found by its key, or looked for where the element
    # put out another item after it (the last of a key is the one kept).
    var k = a.keyed(mask, item.key)
    if k >= 0 and a[k].kind != item.kind:
      k = first
      while k < stop and (a[k].kind != item.kind or a[k].key != item.key):
        inc k
    var found = false
    if k >= first and k < stop and a[k].mark == epoch and a[k].markAt.int == k and
        (if item.kind == dlText: sameText(a[k], item) else: not a[k].whole and a[k].units == item.units):
      let ga = placedA.groupAt(k)
      if samePlace(ga[], gb[]):
        if item.kind == dlText:
          textDamage(a[k], item, ga[], gb[], boxes)
          found = true
        else:
          let
            before = a[k].parsedSvg(ga.m, a[k].units[0], a[k].units[1])
            now = item.parsedSvg(gb.m, item.units[0], item.units[1])
          if not before.isNil and not now.isNil:
            let
              wb = before.paintedBounds()
              nb = now.paintedBounds()
              w = int(ceil(max(wb.x + wb.w, nb.x + nb.w)))
              h = int(ceil(max(wb.y + wb.h, nb.y + nb.h)))
              d = damageRects(before, now, max(w, 1), max(h, 1), maxBoxes)
            if not d.full:
              found = true
              for r in d.rects:
                let box = rect(r.x.float32, r.y.float32, r.w.float32, r.h.float32)
                boxes.addBox(if gb.clip.w >= 0: box.cut(gb.clip) else: box)
        if found:
          scratchMatched[k] = true
          paired = k
    if not found:
      boxes.addBox(next.boundsIn(placedB, j))
    full()
  # What the frame before drew that this one does not, where it was.
  i = 0
  while i < a.len:
    let item {.cursor.} = a[i]
    if i == leaveA and item.kind == dlOpen:
      i += item.span.int + 2
      continue
    if item.kind == dlOpen and item.mark == epoch and item.markAt.int == i:
      if not scratchMatched[i]:
        boxes.addBox(snappedBox(placedA.groupAt(i)[], item))
        full()
      i += item.span.int + 2
      continue
    if item.isLeaf and not scratchMatched[i]:
      boxes.addBox(previous.boundsIn(placedA, i))
      full()
    inc i
  DlDamage(boxes: boxes)

# -------- A box that scrolled

type
  DlScroll* = object
    ## What `scrollMove` found: a group whose content moved by whole pixels.
    found*: bool
    x*, y*, w*, h*: int ## its window on the target, whose picture moves
    dx*, dy*: int       ## by this much
    rects*: seq[Rect]   ## then repainted: what scrolled in, and everything else that changed
    leap*: bool         ## it moved by `most` of its size or more: nothing looked at
    was*, now*: int     ## the group: where it opens in the list before, and in this one

proc exactBounds(item: DlItem, m: Mat3): Rect {.raises: [].} =
  ## The pixels a square box or a shape along the axes covers under `m`, all
  ## on whole pixels (w < 0: not such an item, or not so placed).
  result = rect(0, 0, -1, -1)
  if m[0, 1] != 0 or m[1, 0] != 0:
    return
  case item.kind
  of dlRect:
    let
      a = m * vec2(item.x, item.y)
      b = m * vec2(item.x + item.w, item.y + item.h)
    if a.x == round(a.x) and a.y == round(a.y) and b.x == round(b.x) and b.y == round(b.y):
      result = rect(min(a.x, b.x), min(a.y, b.y), abs(b.x - a.x), abs(b.y - a.y))
  of dlFill:
    var r: Rect
    if item.stamp == 0 and not item.path.isNil and
        item.path.onWholePixels(m * translate(vec2(item.x, item.y)), r):
      result = r
  else:
    discard

proc movedBy(a, b: Mat3, by: var Vec2): bool =
  ## Whether `b` is `a` moved by whole pixels (none included), and how far.
  if a[0, 0] != b[0, 0] or a[0, 1] != b[0, 1] or a[1, 0] != b[1, 0] or a[1, 1] != b[1, 1]:
    return false
  let
    mx = b[2, 0].float64 - a[2, 0].float64
    my = b[2, 1].float64 - a[2, 1].float64
  by = vec2(mx.float32, my.float32)
  mx == round(mx) and my == round(my) and abs(mx) < 1e6 and abs(my) < 1e6

proc shifted(r: Rect, d: Vec2): Rect =
  rect(r.x + d.x, r.y + d.y, r.w, r.h)

proc repaint(list: DisplayList, placed: Placed, first, last: int, d: Vec2, window: Rect,
    boxes: var seq[Rect], over = rect(0, 0, -1, -1)): int {.discardable.} =
  ## What the items [first, last) of `list` can touch, moved by `d`, into
  ## `boxes` as far as it lies in `window`: with `over`, only of those that
  ## lay over it. How many of them do.
  for k in first ..< last:
    if list.items[k].isLeaf:
      let was = list.boundsIn(placed, k)
      if over.w >= 0 and not was.overlaps(over):
        continue
      let r = was.shifted(d).cut(window)
      if r.w > 0 and r.h > 0:
        boxes.addBox(r)
        inc result

proc unseen(list: DisplayList, placed: Placed, k: int, d: Vec2, window: Rect): bool {.inline.} =
  ## Whether item `k`, moved by `d`, touches no pixel of `window`: `repaint`
  ## has no box for it.
  let r = list.boundsIn(placed, k).shifted(d).cut(window)
  r.w <= 0 or r.h <= 0

proc strays(list: DisplayList, placed: Placed, first, last: int, box: Rect): bool =
  ## Whether an item of [first, last) can touch a pixel outside `box`.
  for k in first ..< last:
    let item {.cursor.} = list.items[k]
    if item.isLeaf:
      let g = placed.groupAt(k)
      var touches = item.exactBounds(g.m)
      touches = if touches.w >= 0: touches.cut(g.clip) else: list.boundsIn(placed, k)
      if touches.w > 0 and touches.h > 0 and not touches.inside(box):
        return true

proc movable(item: DlItem, ma, mb: Mat3, width, height: int, like: Image = nil): bool =
  ## Whether `item`, drawn under `ma` before and `mb` now (the same moved by
  ## whole pixels), draws the same pixels moved (pixie's movedAs): a glyph
  ## from the glyph cache at the same quarter, a shape from kept coverage, a
  ## square box on whole pixels, and on a target like `like` a picture it
  ## copies straight (its format, its own size on whole pixels, opaque: a
  ## scene drawn as a picture in a window). A gradient, a stroke, a letter's
  ## outline, an `<svg>`, any other picture never move: a dithered canvas
  ## stores what they paint by its place, or their edges round by where they
  ## land.
  case item.kind
  of dlPicture:
    if item.image.isNil:
      return true # it draws nothing: a hole's (its scene draws there), a picture not in yet
    if like.isNil or item.opacity < 1 or item.image.format != like.format or
        not (item.opaque or item.image.format == pfRgb565):
      return false
    let (box, _) = item.fitted
    for m in [ma, mb]:
      if m[0, 0] != 1 or m[1, 1] != 1 or m[0, 1] != 0 or m[1, 0] != 0:
        return false
      let at = m * vec2(box.x, box.y)
      if at.x != round(at.x) or at.y != round(at.y) or box.w != item.image.width.float32 or
          box.h != item.image.height.float32:
        return false
    true
  of dlText:
    if item.outlineWidth > 0:
      return false
    # Moved up or down alone (a list scrolled) with nothing turned: a glyph
    # lands on the same x both times, whatever its own is, and on a y that
    # its line's alone decides (the sums below, with nothing of the glyph's x
    # left in them). So a line is asked once, and the rest of it only whether
    # its glyph comes from the cache, which is its path's and the scale's to
    # say (a translation leaves what fromGlyphCache reads of a transform as
    # it was). Asked glyph by glyph, a screen of text was 1,500 pairs of
    # transforms a scroll step: 21 ms of an ESP32-S3's frame (2027-01-02).
    let lines = ma[0, 0] == mb[0, 0] and ma[1, 0] == mb[1, 0] and ma[2, 0] == mb[2, 0] and
      ma[0, 1] == 0 and mb[0, 1] == 0
    var
      lineY = 0'f32
      asked = false
    for g in item.glyphs.lying:
      if g.path.isNil:
        return false
      if lines:
        if not g.path.fromGlyphCache(ma):
          return false
        if asked and g.y == lineY:
          continue
      for strike in [0'f32, g.strike]:
        let
          ta = ma * translate(vec2(g.x + strike, g.y))
          tb = mb * translate(vec2(g.x + strike, g.y))
        if not g.path.fromGlyphCache(ta) or
            glyphPlace(tb[2, 0]) - glyphPlace(ta[2, 0]) != 4 * int(round(tb[2, 0] - ta[2, 0])) or
            glyphPlace(tb[2, 1]) - glyphPlace(ta[2, 1]) != 4 * int(round(tb[2, 1] - ta[2, 1])):
          return false
        if g.strike == 0:
          break
      lineY = g.y
      asked = true
    true
  of dlFill:
    if item.stamp > 0 or item.path.isNil:
      return false
    let
      ta = ma * translate(vec2(item.x, item.y))
      tb = mb * translate(vec2(item.x, item.y))
    # A square box's shape or border on whole pixels covers its pixels
    # wholly or not at all, wherever it lands; any other, from kept coverage.
    if item.path.onWholePixels(ta) and item.path.onWholePixels(tb):
      return true
    not item.path.isMoving and item.path.fromCoverageCache(ta, width, height) and
      item.path.fromCoverageCache(tb, width, height)
  of dlRect:
    item.exactBounds(ma).w >= 0 and item.exactBounds(mb).w >= 0
  else:
    false

when defined(testing):
  proc textMovesForTest*(item: DlItem, ma, mb: Mat3): bool =
    ## `movable`'s answer for a text (the tests).
    item.movable(ma, mb, 0, 0)

  proc textMovesGlyphByGlyph*(item: DlItem, ma, mb: Mat3): bool =
    ## The same with every glyph asked, as `movable` was written before it
    ## asked a line once: the tests hold the two to one answer.
    if item.outlineWidth > 0:
      return false
    for g in item.glyphs.lying:
      if g.path.isNil:
        return false
      for strike in [0'f32, g.strike]:
        let
          ta = ma * translate(vec2(g.x + strike, g.y))
          tb = mb * translate(vec2(g.x + strike, g.y))
        if not g.path.fromGlyphCache(ta) or
            glyphPlace(tb[2, 0]) - glyphPlace(ta[2, 0]) != 4 * int(round(tb[2, 0] - ta[2, 0])) or
            glyphPlace(tb[2, 1]) - glyphPlace(ta[2, 1]) != 4 * int(round(tb[2, 1] - ta[2, 1])):
          return false
        if g.strike == 0:
          break
    true

proc scrollMove*(previous: DisplayList, placedA: Placed, versions: openArray[(DlItem, int32)],
    next: DisplayList, placedB: Placed, width, height: int, most = 1'f32): DlScroll =
  ## A box that scrolled, as a move (pixie's scrollDamage, on the items): when
  ## a group of `next` that scrolls is the group of `previous` with the same
  ## box (its scroller key, its window on whole pixels), its content moved by
  ## whole pixels, moving the window's pixels on a target that holds exactly
  ## what `previous` drew and repainting `rects` leaves it exactly as a whole
  ## render of `next` would. What must hold, else `found` is false:
  ##
  ## - Behind the content, inside the window, one flat colour: the topmost
  ##   item before the group that covers the window is an opaque square box,
  ##   the same colour in both. Anything between that and the content is
  ##   repainted where it is and where its pixels moved to, and so is anything
  ##   drawn over the window (its scroll bar).
  ## - The content: the same items in the same order, each drawn the same
  ##   moved (`movable`); one that is new, gone or does not move exactly is
  ##   repainted where it is and where its pixels moved to.
  ## - What scrolled in is repainted; outside the window, the caller's compare.
  ##
  ## A step of `most` of the window or more is a `leap`, nothing looked at.
  if previous.isNil or next.isNil:
    return
  template a: untyped = previous.items
  template b: untyped = next.items
  # The group: the first of `next` that scrolls and is one of `previous`'s,
  # moved by whole pixels.
  var ia, ib = -1
  var d: Vec2
  block finding:
    var i = 0
    while i < b.len:
      let open {.cursor.} = b[i]
      if open.kind == dlOpen and open.scroller > 0 and open.layer.len == 0 and open.clip.w > 0:
        let gb = placedB.groupAt(i + 1)
        let box = groupBox(placedB.groupAt(i)[], open)
        if box.w > 0 and box.h > 0 and box.x == round(box.x) and box.y == round(box.y) and
            box.w == round(box.w) and box.h == round(box.h):
          for k in 0 ..< a.len:
            let was {.cursor.} = a[k]
            if was.kind != dlOpen or was.scroller != open.scroller or was.layer.len > 0:
              continue
            let st = was.stateIn(versions)
            if st >= 0 and (st and 1) == 1:
              continue
            if k + 1 >= a.len:
              continue
            let ga = placedA.groupAt(k + 1)
            if groupBox(placedA.groupAt(k)[], was) != box:
              continue
            var by: Vec2
            if movedBy(ga.m, gb.m, by) and (by.x != 0 or by.y != 0):
              (ia, ib, d) = (k, i, by)
              break finding
      inc i
  if ia < 0:
    return
  (result.was, result.now) = (ia, ib)
  let
    box = groupBox(placedB.groupAt(ib)[], b[ib])
    x0 = clamp(round(box.x).int, 0, width)
    y0 = clamp(round(box.y).int, 0, height)
    x1 = clamp(round(box.x + box.w).int, 0, width)
    y1 = clamp(round(box.y + box.h).int, 0, height)
    (dx, dy) = (d.x.int, d.y.int)
  (result.x, result.y, result.w, result.h, result.dx, result.dy) = (x0, y0, x1 - x0, y1 - y0, dx, dy)
  if x1 - x0 <= 0 or y1 - y0 <= 0:
    return
  if abs(dx).float32 >= most * (x1 - x0).float32 or abs(dy).float32 >= most * (y1 - y0).float32 or
      x1 - x0 <= abs(dx) or y1 - y0 <= abs(dy):
    result.leap = true
    return
  let window = rect(x0.float32, y0.float32, (x1 - x0).float32, (y1 - y0).float32)
  var boxes: seq[Rect]
  const Still = vec2(0, 0)
  const MaxMisses = 64
  # Under the content: one flat colour, the same in both; what lies between
  # repainted.
  proc under(list: DisplayList, placed: Placed, first: int, d: Vec2, window: Rect, boxes: var seq[Rect]): int =
    for k in countdown(first - 1, 0):
      let item {.cursor.} = list.items[k]
      if not item.isLeaf:
        continue
      let g = placed.groupAt(k)
      if g.layered:
        continue
      let bounds = item.boundsUnder(g.m, g.clip)
      if not bounds.overlaps(window):
        continue
      var top, bottom: float32
      if item.kind == dlRect and item.hidesBand(g.m, g.clip, window, top, bottom) and
          top <= window.y and bottom >= window.y + window.h:
        return k
      boxes.addBox(bounds.shifted(d).cut(window))
    -1
  let
    hb = under(next, placedB, ib, Still, window, boxes)
    ha = under(previous, placedA, ia, d, window, boxes)
  if hb < 0 or ha < 0 or b[hb].color != a[ha].color:
    return
  # The content, matched in order: the same item moved, drawn the same moved.
  let
    (a0, a1) = (ia + 1, ia + 1 + a[ia].span.int)
    (b0, b1) = (ib + 1, ib + 1 + b[ib].span.int)
  var
    j = a0
    misses = 0
  for i in b0 ..< b1:
    let item {.cursor.} = b[i]
    if not item.isLeaf:
      continue
    let gb = placedB.groupAt(i)
    # Its match: the next leaf of the content before that is it.
    var k = j
    while k < a1 and a[k] != item:
      inc k
    var ok = false
    if k < a1:
      let ga = placedA.groupAt(k)
      var by: Vec2
      # One out of the window both times (most of a long list) moves as it
      # likes: a miss of it has no box, so it is not asked. Asked, every glyph
      # of every row was looked up in the glyph cache at every step (134 ms a
      # frame of a 40-row list on an ESP32-S3, 2027-01-02).
      ok = next.unseen(placedB, i, Still, window) and previous.unseen(placedA, k, d, window) or
        movedBy(ga.m, gb.m, by) and by == d and
        (ga.clip == window or ga.clip.w == gb.clip.w and ga.clip.h == gb.clip.h and
          gb.clip.x - ga.clip.x == d.x and gb.clip.y - ga.clip.y == d.y and min(ga.clip.x, gb.clip.x) >= 0 and
          min(ga.clip.y, gb.clip.y) >= 0) and
        (gb.clip == window or ga.clip != window) and
        (item.kind != dlPicture or item.stateIn(versions) == item.version) and
        item.movable(ga.m, gb.m, width, height)
      if ok:
        # What it skipped of the content before: gone, where it moved to.
        misses += previous.repaint(placedA, j, k, d, window, boxes)
        j = k + 1
    if not ok:
      # Out of sight both times, it costs nothing (and fills afresh there).
      misses += next.repaint(placedB, i, i + 1, Still, window, boxes)
      if k < a1:
        # With what it skipped of the content before, as above: a text that
        # changed before a row that does not move exactly (a gradient, a
        # picture) left its old letters where the scroll moved them.
        misses += previous.repaint(placedA, j, k + 1, d, window, boxes)
        j = k + 1
    if misses > MaxMisses:
      return
  previous.repaint(placedA, j, a1, d, window, boxes)
  # Over the window (its scroll bar, an overlay): repainted where it is, and
  # where its pixels moved to.
  next.repaint(placedB, b1 + 1, b.len, Still, window, boxes)
  previous.repaint(placedA, a1 + 1, a.len, d, window, boxes, over = window)
  # What scrolled in: boxes of their own, joined with nothing else (two that
  # overlap are drawn twice, the same pixels). Joined, the strip across the
  # foot of a short list met its bar, as tall as the window and at its edge,
  # and the two were the whole window: the scene list of the Advance 7.0"
  # (no room for a layer) was drawn whole at every step (2026-12-21).
  if dy > 0: boxes.add rect(window.x, window.y, window.w, dy.float32)
  elif dy < 0: boxes.add rect(window.x, window.y + window.h + dy.float32, window.w, -dy.float32)
  if dx > 0: boxes.add rect(window.x, window.y, dx.float32, window.h)
  elif dx < 0: boxes.add rect(window.x + window.w + dx.float32, window.y, -dx.float32, window.h)
  result.found = true
  result.rects = boxes

# -------- A box that moved

type
  DlMove* = object
    ## What `groupMove` found: a box that moved by whole pixels (a window
    ## dragged), what it holds the same items, drawn the same moved.
    found*: bool
    x*, y*, w*, h*: int ## where it is on the target, a box it covers opaquely
    dx*, dy*: int       ## how far it moved: its pixels were at (x - dx, y - dy)
    first*, last*: int  ## what it held in the list before: items [first, last)
    pairs*: seq[(int32, int32)] ## each item of it the same in both: its index before, and now
    rects*: seq[Rect]
      ## Then repainted in the box: what in it changed or does not move
      ## exactly, what lies over it where it was and where it is, and what of
      ## it had no pixels on the target to come from.
    uncovered*: seq[Rect] ## and where it was and is not: what lies there now

proc minusRect*(a, b: Rect): seq[Rect] =
  ## `a` less `b`, as at most four boxes: bands above and below `b`, and its
  ## sides between them.
  if a.w <= 0 or a.h <= 0:
    return
  if not a.overlaps(b):
    return @[a]
  let
    top = max(a.y, b.y)
    bottom = min(a.y + a.h, b.y + b.h)
  if b.y > a.y:
    result.add rect(a.x, a.y, a.w, b.y - a.y)
  if b.y + b.h < a.y + a.h:
    result.add rect(a.x, b.y + b.h, a.w, a.y + a.h - b.y - b.h)
  if b.x > a.x:
    result.add rect(a.x, top, b.x - a.x, bottom - top)
  if b.x + b.w < a.x + a.w:
    result.add rect(b.x + b.w, top, a.x + a.w - b.x - b.w, bottom - top)

proc groupMove*(previous: DisplayList, placedA: Placed, versions: openArray[(DlItem, int32)],
    next: DisplayList, placedB: Placed, width, height: int, like: Image = nil): DlMove =
  ## A box of `next` emitted as a mover (ui/layout.nim: an absolute box that
  ## moved, what it holds emitted where it was) that `previous` drew too,
  ## moved by whole pixels since: moving its pixels on a target that holds
  ## exactly what `previous` drew and repainting `rects` (and what else
  ## changed, compared with its items in `previous` placed moved: `movedPlaced`)
  ## leaves it as a whole render of `next` would. What must hold, else `found`
  ## is false:
  ##
  ## - Its first item is an opaque square box over all it holds, the same item
  ##   in both: nothing under it shows through, and what it holds lies inside.
  ## - It moved, all of it by the same whole pixels, its linear part the same,
  ##   and a clip around it (a desktop's, cutting a window at its edge) is the
  ##   same in both frames: what shows of it in both is moved, what comes out
  ##   from behind the clip is drawn.
  ## - What it holds is the same items in the same order, each drawn the same
  ##   moved (`movable`); one that is new, gone or does not move exactly is
  ##   repainted where it is (and where its pixels moved to). All it held in
  ##   the frame before lay inside the box too, as all it holds now does.
  if previous.isNil or next.isNil:
    return
  template a: untyped = previous.items
  template b: untyped = next.items
  var i = 0
  while i < b.len:
    let open {.cursor.} = b[i]
    if open.kind != dlOpen or open.mover <= 0 or open.layer.len > 0 or open.span <= 0:
      inc i
      continue

    let
      (b0, b1) = (i + 1, i + 1 + open.span.int)
      gb = placedB.groupAt(b0)
    i = b1 + 1
    if gb.layered:
      continue
    # Its content in the frame before: in a mover of the same key, or (the
    # frame before it moved) where its first item was, every item the same.
    var a0, a1 = -1
    for k in 0 ..< a.len:
      if a[k].kind == dlOpen and a[k].mover == open.mover and a[k].span > 0:
        (a0, a1) = (k + 1, k + 1 + a[k].span.int)
        break
    if a0 < 0:
      for k in 0 ..< a.len:
        if a[k] == b[b0]:
          a0 = k
          break
      if a0 < 0 or a0 + (b1 - b0) > a.len:
        continue
      a1 = a0 + (b1 - b0)
      var same = true
      for k in 0 ..< b1 - b0:
        if a[a0 + k] != b[b0 + k]:
          same = false
          break
      if not same:
        continue
    # The box under all it holds.
    var base = -1
    for k in b0 ..< b1:
      if b[k].isLeaf:
        base = k
        break
    if base < 0 or b[base].kind != dlRect or b[base].color.a != 255 or b[base].opacity < 1:
      continue
    var abase = -1
    for k in a0 ..< a1:
      if a[k] == b[base]:
        abase = k
        break
    if abase < 0:
      continue
    let
      ga = placedA.groupAt(abase)
      gbase = placedB.groupAt(base)
    var d: Vec2
    if not movedBy(ga.m, gbase.m, d) or d.x == 0 and d.y == 0:
      continue
    let
      boxB = b[base].exactBounds(gbase.m)
      boxA = a[abase].exactBounds(ga.m)
    if boxB.w <= 0 or boxB.h <= 0 or boxA != boxB.shifted(-d):
      continue
    # A clip around it: the same in both frames, or one that cuts nothing of it.
    let target = rect(0, 0, width.float32, height.float32)
    if ga.clip != gbase.clip and (gbase.clip.w >= 0 and not boxB.inside(gbase.clip) or
        ga.clip.w >= 0 and not boxA.inside(ga.clip)):
      continue
    # What shows of it, in pixels: a clip is drawn with its corners on whole
    # pixels (drawClipped), wherever it was laid out. Cut at a clip on half a
    # pixel, what showed was half a row more than the rows that moved, and
    # the last of them was neither moved nor drawn.
    let
      visA = boxA.cut(ga.clip.snapped).cut(target)
      visB = boxB.cut(gbase.clip.snapped).cut(target)
    # All the frame before drew of it lay inside its box too (what is gone
    # since, and what shows no longer: a text that hung out of its box, cut
    # away by a clip where the box is now): outside it, pixels stay where
    # they were, which no box here names.
    if previous.strays(placedA, a0, a1, boxA):
      continue
    var
      boxes: seq[Rect]
      pairs: seq[(int32, int32)]
      ok = true
      misses = 0
    const MaxMisses = 64
    const Still = vec2(0, 0)
    # What it holds, matched in order: the same item moved, drawn the same moved.
    var j = a0
    for k in b0 ..< b1:
      let item {.cursor.} = b[k]
      if not item.isLeaf:
        continue
      let g = placedB.groupAt(k)
      let bounds = item.boundsUnder(g.m, g.clip)
      # Inside the box under it, all it can touch (exactly, for one on whole
      # pixels; else with the pixel around a fill pixie counts).
      var exact = item.exactBounds(g.m)
      if exact.w >= 0:
        exact = exact.cut(g.clip)
      let touches = if exact.w >= 0: exact else: bounds
      if touches.w > 0 and touches.h > 0 and not touches.inside(boxB):
        ok = false # it lies outside the box under it
        break
      var at = j
      while at < a1 and a[at] != item:
        inc at
      var same = false
      if at < a1:
        let gw = placedA.groupAt(at)
        # Its clip moved with it, or cuts nothing of the box in either frame
        # (one around the box: none cuts it).
        var by: Vec2
        same = movedBy(gw.m, g.m, by) and by == d and
          (g.clip == gw.clip.shifted(d) or
            g.clip == gw.clip and g.clip == gbase.clip or
            (g.clip.w < 0 or boxB.inside(g.clip)) and (gw.clip.w < 0 or boxA.inside(gw.clip))) and
          (item.kind != dlPicture or item.stateIn(versions) == item.version)
        if same:
          # Placed where it is for the compare of the rest; drawn again here
          # when its pixels do not move exactly.
          pairs.add (int32(at), int32(k))
          if not item.movable(gw.m, g.m, width, height, like):
            boxes.addBox(bounds.cut(boxB))
            inc misses
          # What it skipped of the frame before: gone, where its pixels went.
          misses += previous.repaint(placedA, j, at, d, boxB, boxes)
          j = at + 1
      if not same:
        boxes.addBox(bounds.cut(boxB))
        inc misses
        if at < a1:
          # With what it skipped of the frame before, as above.
          misses += previous.repaint(placedA, j, at + 1, d, boxB, boxes)
          j = at + 1
      if misses > MaxMisses:
        ok = false
        break
    if not ok:
      continue
    previous.repaint(placedA, j, a1, d, boxB, boxes)
    # Over it: repainted where it is, and where its pixels came along to.
    next.repaint(placedB, b1 + 1, b.len, Still, boxB, boxes)
    # From `a1`: its group's close in a frame that had it as a mover, the
    # first item painted over it in the frame before it moved.
    previous.repaint(placedA, a1, a.len, d, boxB, boxes, over = boxA)
    # Where it showed and does not: what lies there now.
    let uncovered = visA.minusRect(visB)
    # What comes from the target's own pixels: what showed of it, moved, where
    # it shows. What showed nowhere (off the target, behind its clip): drawn.
    let have = visA.shifted(d).cut(visB)
    if have.w <= 0 or have.h <= 0:
      continue
    for r in visB.minusRect(have):
      boxes.add r
    result = DlMove(found: true, x: have.x.int, y: have.y.int, w: have.w.int, h: have.h.int,
      dx: d.x.int, dy: d.y.int, first: a0, last: a1, rects: boxes, uncovered: uncovered, pairs: pairs)
    return

proc movedPlaced*(placedA, placedB: Placed, m: DlMove): Placed =
  ## `placedA` with the items of the box `m` that are the same in both placed
  ## where they are now: a compare of the rest (diffLists) finds them the same,
  ## their pixels having moved there.
  result = placedA
  if not m.found:
    return
  var taken: seq[(int32, int32)] # a group already placed anew (`placedB`'s as -1 - g), and its number
  template placeAnew(i: int32, key: int32, made: Placement) =
    var to = -1'i32
    for (was, now) in taken:
      if was == key:
        to = now
        break
    if to < 0:
      result.groups.add made
      to = int32(result.groups.high)
      taken.add (key, to)
    result.groupOf[i] = to
  # What it held that is gone: where its pixels went (groupMove repaints it
  # there), not where it was, which they no longer show.
  for step in 0 ..< m.last - m.first + m.pairs.len:
    let held = step < m.last - m.first
    let (i, g) =
      if held: (int32(m.first + step), placedA.groupOf[m.first + step])
      else:
        let pair = m.pairs[step - (m.last - m.first)]
        (pair[0], placedB.groupOf[pair[1]])
    var p = if held: placedA.groups[g] else: placedB.groups[g]
    if held:
      let d = vec2(m.dx.float32, m.dy.float32)
      p.m[2, 0] = p.m[2, 0] + d.x
      p.m[2, 1] = p.m[2, 1] + d.y
      p.clip = p.clip.shifted(d)
    placeAnew(i, (if held: g else: -1 - g), p)

proc versionsOf*(list: DisplayList): seq[(DlItem, int32)] =
  ## What `list`'s pictures and layers are at, for a frame kept of it to
  ## compare a later one against (`diffLists`).
  if not list.isNil:
    for item in list.items:
      if item.kind == dlPicture:
        result.add (item, item.version)
      elif item.kind == dlOpen and (item.layer.len > 0 or item.layerVersion > 0):
        result.add (item, item.layerState)


when defined(testing):
  type ShownNode* = ref object
    ## An item as the SVG node the layout wrote for it before it made
    ## display lists (`svgOf`), for tests that look at what a layout drew.
    tag*: string
    attrs*: seq[(string, string)]
    children*: seq[ShownNode]
    image*: Image
    path*: Path
    offset*: Vec2
    fill*: ColorRGBA
    filled*: bool
    opacity*: float32
    stamp*: float32
    opaque*: bool

  proc attr*(node: ShownNode, name: string): string =
    for (k, v) in node.attrs:
      if k == name:
        return v

  proc num(v: float32): string =
    ## A number as the layout's SVG wrote it.
    let scaled = int(min(abs(v), 2e5'f32) * 10000 + 0.5)
    result = if v < 0 and scaled > 0: "-" else: ""
    result.add $(scaled div 10000)
    var
      frac = scaled mod 10000
      digit = 1000
    if frac > 0:
      result.add '.'
      while frac > 0:
        result.add chr(ord('0') + frac div digit)
        frac = frac mod digit
        digit = digit div 10

  proc hexOf(c: ColorRGBA): string =
    const digits = "0123456789abcdef"
    result = "#000000"
    for i, v in [c.r, c.g, c.b]:
      result[1 + i * 2] = digits[int(v) shr 4]
      result[2 + i * 2] = digits[int(v) and 15]

  proc filledNodeOf(tag: string, c: ColorRGBA, opacity: float32): ShownNode =
    ShownNode(tag: tag, filled: true, fill: c, opacity: min(opacity, 1))

  proc shownOf(n: SvgNode): ShownNode =
    ## An app's own `<svg>` node, as it is.
    result = ShownNode(tag: n.tag, attrs: n.attrs, image: n.image)
    for c in n.children:
      result.children.add c.shownOf

  proc svgNodes(items: openArray[DlItem], first, last: int, into: var seq[ShownNode]) =
    var i = first
    while i < last:
      let item {.cursor.} = items[i]
      case item.kind
      of dlRect:
        let n = filledNodeOf("rect", item.color, item.opacity)
        n.attrs = @[("x", num(item.x)), ("y", num(item.y)), ("width", num(item.w)), ("height", num(item.h))]
        into.add n
      of dlFill:
        let n = filledNodeOf("path", item.color, item.opacity)
        n.path = item.path
        n.offset = vec2(item.x, item.y)
        n.stamp = item.stamp
        if item.evenOdd:
          n.attrs.add(("fill-rule", "evenodd"))
        into.add n
      of dlGradient:
        let g = ShownNode(tag: "linearGradient", attrs: @[("x1", num(item.x1)), ("y1", num(item.y1)),
          ("x2", num(item.x2)), ("y2", num(item.y2))])
        for stop in item.stops:
          g.children.add ShownNode(tag: "stop", attrs: @[("offset", num(stop.position)),
            ("stop-color", hexOf(stop.color.rgba))])
        into.add g
        into.add ShownNode(tag: "path", path: item.shape, attrs: @[("fill", "url(#ui)")])
      of dlStroke:
        into.add ShownNode(tag: "rect", attrs: @[("x", num(item.x)), ("y", num(item.y)), ("width", num(item.w)),
          ("height", num(item.h)), ("rx", "4"), ("fill", "none"), ("stroke", hexOf(item.color)),
          ("stroke-width", num(item.lineWidth))])
      of dlText:
        var fills: seq[ShownNode]
        for g in item.glyphs:
          if not g.image.isNil:
            let n = ShownNode(tag: "image", image: g.image, attrs: @[("x", num(g.x)), ("y", num(g.y)),
              ("width", num(g.image.width.float32)), ("height", num(g.image.height.float32))])
            if item.opacity < 1:
              n.attrs.add(("opacity", num(item.opacity)))
            fills.add n
            continue
          if item.outlineWidth > 0:
            let o = filledNodeOf("path", item.outline, item.opacity)
            o.path = g.path
            o.offset = vec2(g.x, g.y)
            o.stamp = item.outlineWidth
            into.add o
          let n = filledNodeOf("path", g.color, item.opacity)
          n.path = g.path
          n.offset = vec2(g.x, g.y)
          fills.add n
          if g.strike != 0:
            let b = filledNodeOf("path", g.color, item.opacity)
            b.path = g.path
            b.offset = vec2(g.x + g.strike, g.y)
            fills.add b
        into.add fills
      of dlPicture:
        const aspects = ["none", "xMidYMid meet", "xMidYMid slice"]
        let n = ShownNode(tag: "image", image: item.image, opaque: item.opaque, attrs: @[("x", num(item.x)),
          ("y", num(item.y)), ("width", num(item.w)), ("height", num(item.h)),
          ("preserveAspectRatio", aspects[min(item.fit.int, 2)])])
        if item.url.len > 0: n.attrs.add(("image-url", item.url))
        if item.scene.len > 0:
          n.attrs.add(("scene-id", item.scene))
          n.attrs.add(("scene-props", item.sceneProps))
        if item.opacity < 1: n.attrs.add(("opacity", num(item.opacity)))
        into.add n
      of dlSvg:
        into.add item.src.shownOf
      of dlOpen:
        let stop = min(i + 1 + item.span.int, last)
        var n: ShownNode
        if item.clip.w >= 0:
          n = ShownNode(tag: "svg", attrs: @[("x", num(item.clip.x)), ("y", num(item.clip.y)),
            ("width", num(item.clip.w)), ("height", num(item.clip.h)),
            ("viewBox", num(item.clip.x - item.m[2, 0]) & " " & num(item.clip.y - item.m[2, 1]) & " " &
              num(item.clip.w) & " " & num(item.clip.h))])
        else:
          let m = item.m
          n = ShownNode(tag: "g", attrs: @[("transform", "matrix(" & num(m[0, 0]) & " " & num(m[0, 1]) & " " &
            num(m[1, 0]) & " " & num(m[1, 1]) & " " & num(m[2, 0]) & " " & num(m[2, 1]) & ")")])
        if item.layer.len > 0:
          let wrap = ShownNode(tag: "g")
          svgNodes(item.layer, 0, item.layer.len, wrap.children)
          into.add wrap
        else:
          svgNodes(items, i + 1, stop, n.children)
          into.add n
        i = stop + 1
        continue
      of dlClose:
        discard
      inc i

  proc svgOf*(list: DisplayList): ShownNode =
    ## The list as the SVG the layout wrote before it made lists, node for
    ## item (glyph for glyph): for tests that look at what a layout drew.
    result = ShownNode(tag: "svg", attrs: @[("width", num(list.width)), ("height", num(list.height))])
    if not list.isNil:
      svgNodes(list.items, 0, list.items.len, result.children)

  proc picture*(list: DisplayList, width, height: int): Image =
    ## The list drawn into a new image (what newImage(parseSvg(...)) made of
    ## the layout's SVG).
    result = newImage(width, height)
    list.renderInto(result)

{.pop.}

when defined(frameosEmbedded):
  {.pop.}
