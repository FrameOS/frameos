## The damage repaint held to a whole render, on random UIs.
##
## What a frame kept of a display list saves (utils/svg_frames.nim: the
## compare of two lists, a box that scrolled or moved carried as pixels, a
## frame caught up from another buffer, a box drawn as a layer) is right only
## if the canvas it leaves is the canvas a whole render of the same list
## gives. A rule that is wrong there is a stale pixel on an LCD, and no test
## of one sequence of frames sees every rule. This one makes the sequences:
## random trees of elements (boxes, text, pictures, icons, boxes that clip,
## scroll and move), changed a little each step (a scroll, a drag, a digit of
## a clock, a row lit, put in, taken out, another order, a picture given in
## place), laid out by `layoutUi` with its memo and drawn by
## `renderListFrame` into an LCD's buffers in turn, in every format a panel's
## canvas has. After every frame the buffer is compared with a whole render
## of the list it was given.
##
## Two kinds of sequence:
##
## - **exact**: only what pixie draws the same wherever a whole pixel takes
##   it and whatever a repaint's box cuts of it: square boxes and border
##   rings at half pixels, text (glyphs come from the glyph cache at a quarter
##   pixel), pictures at their own size. Every pixel must be the whole
##   render's, to the bit.
## - **any**: rounded shapes, gradients, icons, turned and scaled boxes,
##   widths that are thirds, stretched pictures too. pixie rounds an
##   antialiased edge's coverage by where the fill starts (a repaint's box is
##   a view, a mask is made at the origin) and blends a shape's first fill
##   before its coverage is kept (docs/jsx-ui.md "A box that scrolled
##   moves"), so a pixel may be a level of its format off; more is a
##   failure.
##
## Where the sequence asks for it, or a box was drawn as a layer, the buffer
## is also compared with the render of a layout that kept nothing: what the
## layout takes back of its last pass (answers, items, a box emitted where it
## was and moved) and a layer's rows are held too.
##
## pixie fills a shape at its first sight and blends it from the mask it
## keeps of it from its second. The two place the same shape by other sums
## (its whole offset; the offset's fraction, then whole pixels), so a sample
## line an edge lies on to the last bit of a float falls inside in one and
## outside in the other: a fifth of a pixel's coverage, along that edge's
## row. A frame's fills are of both kinds. So where a frame of the second
## kind is not the whole render, it is held pixel by pixel to the nearer of
## two: that one, and the whole render with no mask kept (`Stats.eitherWay`).
##
## A sequence starts from nothing: no kept frame, mask, glyph or path of the
## one before (pixie keeps a path by its data, with the offsets it was filled
## at). So a seed alone says what failed. A path pixie comes to count as
## moving is drawn at quarter pixels from then on, an eighth of a pixel from
## what it drew before: that is pixie's decision, and a sequence ends where
## one turns (`Stats.turned`).
##
## A failure prints the seed, the sequence and the step, and the sequence
## reduced: steps and changes dropped, and elements taken out of the tree,
## while it still fails. `test_damage_repaint.nim` runs a short seeded run;
## `tools/damage_fuzz.sh` the long one.

import std/[math, options, os, random, strformat, strutils]
import pixie
import pixie/fileformats/svg
import ../svg_frames
import ../canvas_log
import ../image
import ../font # the typeface resolver the layout's text uses
import ../../ui/layout
import ../../ui/display_list

type
  GKind = enum gBox, gText, gImage, gIcon

  G = ref object
    ## An element of the tree a sequence changes, as values: its classes are
    ## written from them at every step.
    id: int
    kind: GKind
    row, center: bool
    w, h: float32      ## px; 0: as its content; -1: flex-1; -2: all of its parent
    pad, gap: int      ## Tailwind's steps (4 px each)
    bg, bgAlpha: int   ## a colour of the palette (-1: none), and its alpha in percent (0: opaque)
    border, borderColor: int
    rounded: int
    gradient: bool
    opacity: int       ## percent
    absolute: bool
    left, top: float32
    tx, ty: float32    ## translate-x / translate-y
    rotate, zoom: int
    clip: int          ## 0 none, 1 overflow-hidden, 2 overflow-y-auto
    scrollTop: float32
    hover: int         ## hover:bg-…, a colour (-1: none)
    kids: seq[G]
    text: string
    size, color: int
    bold: bool
    fixed: float32     ## a text's box width (0: its own)
    image: Image
    canvas: bool       ## its picture is drawn into in place (utils/canvas_log.nim)
    url: string        ## `<img src>`: its picture given after the layout
    stretch: int       ## 0 its own size, else a share of it in percent
    icon: int
    key: int           ## its layout key, as the last build numbered it
    built: SvgNode
    stale: bool

  OpKind = enum
    opScroll, opMove, opShift, opText, opRecolor, opHover, opInsert, opRemove, opSwap, opResize, opOpacity,
    opPicture, opDraw, opBorder, opFront, opClip,
    # the host's
    opWrite, opForget, opPart, opDrop, opIdle, opLayers

  Op = object
    kind: OpKind
    id: int
    a, b: float32
    seed: int64
    serial: int ## its number in the sequence: what it puts in is numbered by it

  Flavor* = object
    format*: PixelFormat
    buffers*: int      ## an LCD's frame buffers, drawn in turn
    board*: bool       ## the firmware's write counts known, an ESP32's cache budgets
    exact*: bool
    scale*: int        ## the canvas's pixels to one of the UI's
    width*, height*: int ## the UI's
    layers*: bool      ## boxes that scroll drawn as layers
    fresh*: bool       ## every frame held to a layout that kept nothing too
    masks*: bool       ## pixie keeps shapes' coverage (its coverage cache has a budget)
    cover*: bool       ## the root paints the whole canvas (a kept frame needs it)

  Episode* = object
    seed*: int64
    flavor*: Flavor
    steps: seq[seq[Op]]
    gone: seq[int]     ## elements taken out of the first tree (a reduction)
    ids: seq[int]      ## every element the last run of it had

  Verdict* = object
    failed*: bool
    what*: string
    step*, x*, y*: int
    got*, want*: ColorRGBX
    worst*: int        ## the largest difference of a channel seen, a failure or not

  Stats* = object
    frames*, whole*, moved*, repainted*, dropped*: int
    turned*: int ## sequences left where a path came to count as moving (pixie's snapMoving)
    off*: array[PixelFormat, array[40, int]]
      ## frames by the most a pixel of theirs was off its whole render, in sequences of the second kind
    layered*: int
    eitherWay*: int ## frames held to the whole render without kept masks too (a shape's first fill and its mask)

const
  Palette = ["#0b1020", "#f8fafc", "#f59e0b", "#0ea5e9", "#16a34a", "#dc2626", "#7c3aed", "#404040", "#c0c0c0",
    "#000080", "#fde68a", "#134e4a"]
  Words = ["Scenes", "Clock", "Weather", "Photos", "Wi-Fi", "12:34", "Agenda", "Hello", "On", "Off", "Lamp",
    "Kitchen", "7", "42", "News", "Battery 81 %"]
  Sizes = ["text-xs", "text-sm", "text-base", "text-lg"]
  Icons = ["M2 2h20v20h-20z", "M12 2l10 20h-20z", "M12 2a10 10 0 1 0 0.01 0z", "M3 12h18M12 3v18"]

var
  shotsDir* = "" ## where a failing frame is written as pictures (got, want, where they differ)
  verbose* = false ## each frame's repaint said, and a failing pixel's neighbours
  itemsToo* = false ## and each frame's items, where they are drawn
  generations: array[3, uint32]
  knownBuffers: array[3, pointer]
  stats*: Stats
  dropAfter = -1 ## a draw is given up once this many items were asked about
  dropAsked = 0

proc generationOf(buffer: pointer): int64 {.nimcall, raises: [].} =
  for i in 0 .. 2:
    if knownBuffers[i] == buffer:
      return generations[i].int64
  -1

proc askDrop(): bool {.nimcall, gcsafe, raises: [].} =
  {.cast(gcsafe).}:
    inc dropAsked
    dropAfter >= 0 and dropAsked > dropAfter

# -------- The tree

proc px(v: float32): string =
  if v == round(v): $v.int else: formatFloat(v, ffDecimal, 2).strip(leading = false, chars = {'0'})

proc pictureOf(seed: int64, w, h: int, like: Image): Image =
  ## A picture of its own: every pixel another colour, so one out of place shows.
  var r = initRand(seed)
  result = if like.isNil: newImage(w, h) else: newImageLike(like, w, h)
  let (a, b, c) = (r.rand(255), r.rand(255), r.rand(255))
  for y in 0 ..< h:
    for x in 0 ..< w:
      result[x, y] = rgbx(uint8((a + x * 7 + y * 3) and 255), uint8((b + x * 5 + y * 11) and 255),
        uint8((c + x * 13 + y * 2) and 255), 255)

type Maker = object
  r: Rand
  next: int ## the id of the next element made
  exact: bool
  like: Image
  ownBackdrop: bool ## a box that scrolls has a background of its own

proc make(m: var Maker, kind: GKind): G =
  result = G(id: m.next, kind: kind, bg: -1, hover: -1, opacity: 100, stale: true)
  inc m.next

proc label(m: var Maker, width = 0'f32): G =
  result = m.make(gText)
  result.text = Words[m.r.rand(Words.high)]
  result.size = m.r.rand(Sizes.high)
  result.color = m.r.rand(Palette.high)
  result.bold = m.r.rand(5) == 0
  # In a row, a text of its own width puts what follows at a place no float
  # holds exactly: an exact sequence gives it a box.
  result.fixed = if width > 0: width elif m.exact: float32(30 + m.r.rand(60)) else: 0

proc dress(m: var Maker, g: G) =
  ## What only the second kind of sequence draws.
  if m.exact:
    return
  if m.r.rand(3) == 0: g.rounded = [2, 4, 8, 999][m.r.rand(3)]
  if m.r.rand(9) == 0: g.gradient = true
  if m.r.rand(14) == 0: g.rotate = [3, -6, 45][m.r.rand(2)]
  if m.r.rand(14) == 0: g.zoom = [90, 110, 150][m.r.rand(2)]

proc picture(m: var Maker): G =
  result = m.make(gImage)
  result.w = float32(8 + m.r.rand(40))
  result.h = float32(8 + m.r.rand(30))
  case m.r.rand(5)
  of 0:
    result.url = "https://example.test/" & $result.id & ".png" # given after the layout
  of 1:
    result.canvas = true
  else:
    discard
  # In the canvas's own format it is copied straight (and moves with a box).
  result.image = pictureOf(m.r.rand(int32.high).int64, result.w.int, result.h.int,
    if m.r.rand(1) == 0: m.like else: nil)
  if not m.exact and m.r.rand(3) == 0:
    result.stretch = [50, 150, 200][m.r.rand(2)]

proc icon(m: var Maker): G =
  result = m.make(gIcon)
  result.icon = m.r.rand(Icons.high)
  result.w = float32([12, 16, 24][m.r.rand(2)])
  result.color = m.r.rand(Palette.high)

proc row(m: var Maker): G =
  ## A list's row: a dot and its name.
  result = m.make(gBox)
  result.row = true
  result.center = true
  result.h = float32(12 + m.r.rand(16))
  result.gap = m.r.rand(2)
  result.pad = m.r.rand(1)
  if m.r.rand(3) > 0: result.bg = m.r.rand(Palette.high)
  if m.r.rand(4) == 0: result.hover = m.r.rand(Palette.high)
  m.dress(result)
  let dot = m.make(gBox)
  dot.w = float32(4 + m.r.rand(8))
  dot.h = dot.w
  dot.bg = m.r.rand(Palette.high)
  m.dress(dot)
  result.kids.add dot
  if m.r.rand(7) == 0: result.kids.add m.picture()
  elif not m.exact and m.r.rand(7) == 0: result.kids.add m.icon()
  result.kids.add m.label()

proc box(m: var Maker, depth: int): G

proc list(m: var Maker): G =
  ## A box that scrolls: rows over one flat colour, as a scene list is.
  result = m.make(gBox)
  result.clip = 2
  result.h = if m.r.rand(2) == 0: -1'f32 else: float32(40 + m.r.rand(80))
  result.gap = m.r.rand(2)
  result.pad = m.r.rand(2)
  if m.r.rand(2) == 0 or m.ownBackdrop: result.bg = m.r.rand(Palette.high)
  for i in 0 ..< 3 + m.r.rand(24):
    result.kids.add m.row()

proc window(m: var Maker, depth: int): G =
  ## An absolute box: a title bar over what it holds, as a desktop's window.
  result = m.make(gBox)
  result.absolute = true
  result.left = float32(m.r.rand(-10 .. 120))
  result.top = float32(m.r.rand(-10 .. 90))
  result.w = float32(40 + m.r.rand(80))
  result.h = float32(30 + m.r.rand(70))
  if m.r.rand(7) > 0: result.bg = m.r.rand(Palette.high)
  if m.r.rand(2) == 0:
    result.border = 1 + m.r.rand(1)
    result.borderColor = m.r.rand(Palette.high)
  let bar = m.make(gBox)
  bar.row = true
  bar.h = float32(10 + m.r.rand(8))
  bar.bg = m.r.rand(Palette.high)
  if not m.exact and m.r.rand(3) == 0: bar.gradient = true
  bar.kids.add m.label(float32(30 + m.r.rand(30)))
  result.kids.add bar
  case m.r.rand(4)
  of 0: result.kids.add m.list()
  of 1: result.kids.add m.picture()
  of 2: result.kids.add m.box(depth + 1)
  else: result.kids.add m.label()

proc box(m: var Maker, depth: int): G =
  result = m.make(gBox)
  result.row = m.r.rand(1) == 0
  result.center = m.r.rand(3) == 0
  result.gap = m.r.rand(2)
  result.pad = m.r.rand(2)
  if m.r.rand(2) == 0: result.bg = m.r.rand(Palette.high)
  if m.r.rand(5) == 0: result.bgAlpha = [25, 50, 75][m.r.rand(2)]
  if m.r.rand(3) == 0:
    result.border = 1 + m.r.rand(1)
    result.borderColor = m.r.rand(Palette.high)
  if m.r.rand(3) == 0:
    result.w = float32(10 + m.r.rand(90))
    if m.r.rand(7) == 0: result.w += 0.5
  if m.r.rand(3) == 0:
    result.h = float32(10 + m.r.rand(60))
    if m.r.rand(7) == 0: result.h += 0.5
  if m.r.rand(5) == 0: result.clip = 1
  if m.r.rand(9) == 0: result.opacity = [25, 50, 75][m.r.rand(2)]
  if m.r.rand(6) == 0: result.hover = m.r.rand(Palette.high)
  if m.r.rand(11) == 0:
    result.tx = float32(m.r.rand(-6 .. 6))
    result.ty = float32(m.r.rand(-6 .. 6))
  m.dress(result)
  for i in 0 ..< m.r.rand(if depth > 2: 1 else: 4):
    case m.r.rand(11)
    of 0, 1, 2: result.kids.add m.label()
    of 3: result.kids.add m.picture()
    of 4:
      if depth < 3: result.kids.add m.list() else: result.kids.add m.label()
    of 5:
      if depth < 3: result.kids.add m.window(depth) else: result.kids.add m.label()
    of 6:
      if m.exact: result.kids.add m.label() else: result.kids.add m.icon()
    else:
      if depth < 4: result.kids.add m.box(depth + 1) else: result.kids.add m.label()

proc firstTree(m: var Maker, cover: bool): G =
  result = m.make(gBox)
  result.w = -2
  result.h = -2
  result.bg = if cover: m.r.rand(Palette.high) else: -1
  result.pad = m.r.rand(1)
  result.gap = m.r.rand(2)
  result.kids.add m.box(1) # a header
  result.kids[0].h = float32(12 + m.r.rand(14))
  result.kids[0].w = 0
  for i in 0 ..< 1 + m.r.rand(3):
    case m.r.rand(5)
    of 0, 1: result.kids.add m.list()
    of 2: result.kids.add m.window(1)
    else: result.kids.add m.box(1)
  for i in 0 ..< m.r.rand(2):
    result.kids.add m.window(1)

proc find(g: G, id: int): G =
  if g.id == id:
    return g
  for k in g.kids:
    let found = k.find(id)
    if not found.isNil:
      return found

proc parentOf(g: G, id: int): G =
  for k in g.kids:
    if k.id == id:
      return g
    let found = k.parentOf(id)
    if not found.isNil:
      return found

proc all(g: G, into: var seq[G]) =
  into.add g
  for k in g.kids:
    k.all(into)

proc touch(root: G, id: int) =
  ## The element changed: it and every element around it are written again.
  proc mark(g: G): bool =
    if g.id == id:
      g.stale = true
      return true
    for k in g.kids:
      if mark(k):
        g.stale = true
        return true
  discard mark(root)

proc classes(g: G): string =
  var words: seq[string]
  template add(s: string) = words.add s
  defer: result = words.join(" ")
  case g.kind
  of gText:
    add Sizes[g.size]
    add "text-[" & Palette[g.color] & "]"
    if g.bold: add "font-bold"
    if g.fixed > 0: add "shrink-0 w-[" & px(g.fixed) & "px]"
  of gImage:
    let share = if g.stretch == 0: 100 else: g.stretch
    add "shrink-0 w-[" & px(g.w * share.float32 / 100) & "px] h-[" & px(g.h * share.float32 / 100) & "px]"
  of gIcon:
    add "shrink-0 w-[" & px(g.w) & "px] h-[" & px(g.w) & "px]"
    add "text-[" & Palette[g.color] & "]"
  of gBox:
    add "relative flex"
    add (if g.row: "flex-row" else: "flex-col")
    if g.center: add "items-center"
    if g.absolute: add "absolute left-[" & px(g.left) & "px] top-[" & px(g.top) & "px]"
    if g.w == -2: add "w-full"
    elif g.w > 0: add "shrink-0 w-[" & px(g.w) & "px]"
    if g.h == -2: add "h-full"
    elif g.h == -1: add "flex-1"
    elif g.h > 0: add "shrink-0 h-[" & px(g.h) & "px]"
    if g.pad > 0: add "p-" & $g.pad
    if g.gap > 0: add "gap-" & $g.gap
    if g.gradient:
      add "bg-gradient-to-r from-[" & Palette[max(g.bg, 0)] & "] to-[" & Palette[(max(g.bg, 0) + 3) mod Palette.len] & "]"
    elif g.bg >= 0:
      add "bg-[" & Palette[g.bg] & "]" & (if g.bgAlpha > 0: "/" & $g.bgAlpha else: "")
    if g.border > 0:
      add (if g.border == 1: "border" else: "border-2")
      add "border-[" & Palette[g.borderColor] & "]"
    if g.rounded > 0: add (if g.rounded >= 999: "rounded-full" else: "rounded-[" & $g.rounded & "px]")
    if g.opacity < 100: add "opacity-" & $g.opacity
    if g.tx != 0: add "translate-x-[" & px(g.tx) & "px]"
    if g.ty != 0: add "translate-y-[" & px(g.ty) & "px]"
    if g.rotate != 0: add "rotate-[" & $g.rotate & "deg]"
    if g.zoom != 0: add "scale-" & $g.zoom
    if g.clip == 1: add "overflow-hidden"
    elif g.clip == 2: add "overflow-y-auto"
    if g.hover >= 0: add "hover:bg-[" & Palette[g.hover] & "]"

proc build(g: G, key: int, again: bool, keep = true): SvgNode =
  ## The element as the node a JSX app's tree hands the layout: the node it
  ## was where nothing in it changed (`again`: an equal copy, as an app
  ## without a kept tree makes one), numbered as the layout numbers it.
  ## `keep` false: for a layout that knows of no tree before, where a box
  ## that scrolls is told nothing (it is where the input has it).
  if keep:
    g.key = key
    if not g.stale and not g.built.isNil and not again:
      return g.built
  result = SvgNode(tag: "div", attrs: @[("class", g.classes)])
  case g.kind
  of gText:
    result.children.add SvgNode(text: g.text)
  of gImage:
    result.tag = "img"
    if g.url.len > 0: result.attrs.add(("src", g.url))
    else: result.image = g.image
  of gIcon:
    result.tag = "svg"
    result.attrs.add(("viewBox", "0 0 24 24"))
    let path = SvgNode(tag: "path", attrs: @[("d", Icons[g.icon])])
    if g.icon == 3:
      path.attrs.add(("stroke", "currentColor"))
      path.attrs.add(("stroke-width", "2"))
      path.attrs.add(("fill", "none"))
    else:
      path.attrs.add(("fill", "currentColor"))
    result.children.add path
  of gBox:
    if g.clip == 2 and keep:
      result.attrs.add(("scroll-top", px(g.scrollTop)))
    for i, k in g.kids:
      result.children.add k.build((key * 31 + i + 1) and 0x3fff_ffff, again, keep)
  if keep:
    g.built = result
    g.stale = false

# -------- A step's changes

proc pick(r: var Rand, nodes: seq[G], want: proc(g: G): bool): G =
  var some: seq[G]
  for g in nodes:
    if want(g): some.add g
  if some.len > 0:
    return some[r.rand(some.high)]

proc think(r: var Rand, root: G, f: Flavor, serial: int): seq[Op] =
  ## What changes in a step: one to three of the things a UI does.
  var nodes: seq[G]
  root.all(nodes)
  for n in 0 ..< [1, 1, 1, 2, 3][r.rand(4)]:
    var op = Op(seed: r.rand(int32.high).int64, serial: serial * 8 + n)
    let dice = r.rand(99)
    template of_kind(k: OpKind, g: G) =
      if not g.isNil:
        op.kind = k
        op.id = g.id
    if dice < 24:
      of_kind(opScroll, r.pick(nodes, proc(g: G): bool = g.clip == 2))
      op.a = case r.rand(9)
        of 0: 0.5
        of 1: -0.5
        of 2: float32(r.rand(-200 .. 200))
        of 3: 10000
        of 4: -10000
        else: float32(r.rand(-12 .. 12))
      if f.layers: op.a = round(op.a) # a layer shows at a whole pixel
    elif dice < 44:
      of_kind(opMove, r.pick(nodes, proc(g: G): bool = g.absolute))
      op.a = float32(r.rand(-16 .. 16))
      op.b = float32(r.rand(-16 .. 16))
      if r.rand(11) == 0: op.a += 0.5
      if r.rand(7) == 0: (op.a, op.b) = (float32(r.rand(-90 .. 90)), float32(r.rand(-90 .. 90)))
    elif dice < 48:
      of_kind(opShift, r.pick(nodes, proc(g: G): bool = g.kind == gBox and g != root))
      op.a = float32(r.rand(-8 .. 8))
      op.b = float32(r.rand(-8 .. 8))
    elif dice < 60:
      of_kind(opText, r.pick(nodes, proc(g: G): bool = g.kind == gText))
      op.a = r.rand(3).float32
    elif dice < 68:
      of_kind(opRecolor, r.pick(nodes, proc(g: G): bool = g.kind == gBox))
      op.a = r.rand(Palette.high).float32
    elif dice < 73:
      of_kind(opHover, r.pick(nodes, proc(g: G): bool = g.hover >= 0))
    elif dice < 79:
      of_kind(opInsert, r.pick(nodes, proc(g: G): bool = g.kind == gBox))
      op.a = r.rand(100).float32
      op.b = r.rand(5).float32
    elif dice < 84:
      of_kind(opRemove, r.pick(nodes, proc(g: G): bool = g != root))
    elif dice < 87:
      of_kind(opSwap, r.pick(nodes, proc(g: G): bool = g.kids.len > 1))
      op.a = r.rand(100).float32
      op.b = r.rand(100).float32
    elif dice < 90:
      of_kind(opResize, r.pick(nodes, proc(g: G): bool = g.kind == gBox and (g.w > 0 or g.h > 0)))
      op.a = float32(r.rand(-12 .. 12))
      op.b = float32(r.rand(-12 .. 12))
    elif dice < 92:
      of_kind(opOpacity, r.pick(nodes, proc(g: G): bool = g.kind == gBox and g != root))
      op.a = [25, 50, 75, 100, 100][r.rand(4)].float32
    elif dice < 95:
      of_kind(opPicture, r.pick(nodes, proc(g: G): bool = g.kind == gImage and not g.canvas))
    elif dice < 97:
      of_kind(opDraw, r.pick(nodes, proc(g: G): bool = g.kind == gImage and g.canvas))
    elif dice < 98:
      of_kind(opBorder, r.pick(nodes, proc(g: G): bool = g.kind == gBox))
      op.a = r.rand(2).float32
      op.b = r.rand(Palette.high).float32
    elif dice < 99:
      of_kind(opFront, r.pick(nodes, proc(g: G): bool = g.absolute))
    else:
      of_kind(opClip, r.pick(nodes, proc(g: G): bool = g.kind == gBox and g != root and g.clip < 2))
    if op.id != 0:
      if op.kind == opScroll: op.b = r.rand(1).float32 # by the app's scrollTop, or by the pointer
      result.add op
  # What the host does to a frame, now and then.
  let host = r.rand(199)
  if host < 4 and f.board: result.add Op(kind: opWrite, a: r.rand(f.buffers - 1).float32, seed: r.rand(int32.high).int64)
  elif host < 6: result.add Op(kind: opForget, a: r.rand(1).float32)
  elif host < 9: result.add Op(kind: opPart)
  elif host < 14: result.add Op(kind: opDrop, a: r.rand(40).float32)
  elif host < 22 and f.layers: result.add Op(kind: opIdle, a: float32(8 + r.rand(40)))
  elif host < 34 and f.layers: result.add Op(kind: opLayers)

type World = object
  ## What a sequence's steps change beside the tree.
  hovered: seq[int] ## ids
  layersOn: bool
  scrolled: seq[(int, float32)] ## boxes the pointer scrolled this step: an id, how far
  gone: seq[int]    ## elements a reduction took out
  ids: seq[int]     ## every element there was

proc without(g: G, gone: seq[int]) =
  var i = 0
  while i < g.kids.len:
    if g.kids[i].id in gone:
      g.kids.delete(i)
    else:
      g.kids[i].without(gone)
      inc i

proc note(w: var World, g: G) =
  w.ids.add g.id
  for k in g.kids:
    w.note(k)

proc apply(root: var G, w: var World, op: Op, m: var Maker) =
  let g = if op.id == 0: nil else: root.find(op.id)
  if g.isNil and op.kind < opWrite:
    return # taken out by an earlier change, or by the reduction
  case op.kind
  of opScroll:
    if op.b != 0:
      w.scrolled.add((g.id, op.a))
      return
    g.scrollTop = max(g.scrollTop + op.a, 0)
  of opMove:
    g.left += op.a
    g.top += op.b
  of opShift:
    g.tx += op.a
    g.ty += op.b
  of opText:
    var r = initRand(op.seed)
    case op.a.int
    of 0: # a digit goes on, as a clock's
      var changed = false
      for i in countdown(g.text.high, 0):
        if g.text[i] in {'0' .. '9'}:
          g.text[i] = if g.text[i] == '9': '0' else: chr(ord(g.text[i]) + 1)
          changed = true
          break
      if not changed: g.text.add "1"
    of 1: g.text = Words[r.rand(Words.high)]
    of 2: g.color = r.rand(Palette.high)
    else: g.size = r.rand(Sizes.high)
  of opRecolor:
    g.bg = op.a.int
  of opHover:
    let at = w.hovered.find(g.id)
    if at >= 0: w.hovered.delete(at) else: w.hovered.add g.id
  of opInsert:
    var maker = Maker(r: initRand(op.seed), next: 100_000 + op.serial * 1000, exact: m.exact, like: m.like,
      ownBackdrop: m.ownBackdrop)
    let made =
      if g.clip == 2: maker.row()
      else:
        case op.b.int
        of 0: maker.label()
        of 1: maker.picture()
        of 2: maker.window(2)
        of 3: maker.list()
        else: maker.box(3)
    if made.id in w.gone:
      return
    made.without(w.gone)
    w.note(made)
    g.kids.insert(made, int(op.a) mod (g.kids.len + 1))
  of opRemove:
    let parent = root.parentOf(g.id)
    if not parent.isNil:
      root.touch(parent.id)
      parent.kids.delete(parent.kids.find(g))
    return
  of opSwap:
    let (i, j) = (int(op.a) mod g.kids.len, int(op.b) mod g.kids.len)
    swap(g.kids[i], g.kids[j])
  of opResize:
    if g.w > 0: g.w = max(g.w + op.a, 4)
    if g.h > 0: g.h = max(g.h + op.b, 4)
  of opOpacity:
    g.opacity = op.a.int
  of opPicture:
    # Another picture: a new one in its element, or given in place (a URL's).
    g.image = pictureOf(op.seed, g.w.int, g.h.int, if (op.seed and 1) == 0: m.like else: nil)
    if g.url.len > 0:
      return # the same node: only its slot's picture changes
  of opDraw:
    # Drawn into in place: the same picture, its log says where.
    var r = initRand(op.seed)
    let
      x = r.rand(g.w.int - 1)
      y = r.rand(g.h.int - 1)
      bw = 1 + r.rand(g.w.int - 1 - x)
      bh = 1 + r.rand(g.h.int - 1 - y)
      c = rgbx(r.rand(255).uint8, r.rand(255).uint8, r.rand(255).uint8, 255)
    for py in y ..< y + bh:
      for px in x ..< x + bw:
        g.image[px, py] = c
    registerCanvas(g.image).drew(rect(x.float32, y.float32, bw.float32, bh.float32))
    return
  of opBorder:
    g.border = op.a.int
    g.borderColor = op.b.int
  of opFront:
    let parent = root.parentOf(g.id)
    if not parent.isNil:
      root.touch(parent.id)
      parent.kids.delete(parent.kids.find(g))
      parent.kids.add g
    return
  of opClip:
    g.clip = 1 - g.clip
  of opLayers:
    w.layersOn = not w.layersOn
    return
  else:
    return
  root.touch(g.id)

# -------- A sequence

proc canvasOf(f: Flavor, store: pointer): Image =
  let (w, h) = (f.width * f.scale, f.height * f.scale)
  result =
    case f.format
    of pfRgbx: newImageOver(w, h, store)
    of pfRgb565: newImage565Over(w, h, store)
    of pfGray8: newImageGray8Over(w, h, store)
    of pfGray4: newImageGray4Over(w, h, store)
  result.ditherStores = f.format == pfRgb565

proc level*(f: Flavor): int =
  ## What a pixel may be off in a sequence of the second kind (boxes turned,
  ## scaled and on parts of a pixel). pixie fills a slanted edge into a view of
  ## a canvas a few levels of 255 from what it fills into the whole canvas
  ## (the edge's crossings are worked out from where the view starts), a
  ## picture drawn turned likewise, and a turned gradient's edge most: 15 of
  ## 255 at worst in 250,000 frames, 10 without a gradient. On 565 that is two
  ## steps of a five-bit channel and its dither's offsets; of sixteen greys it
  ## is one. A stale pixel is a letter, a row or a box that is not there.
  case f.format
  of pfRgbx, pfGray8: 16
  of pfRgb565: 34
  of pfGray4: 17

const RingStep* = 17
  ## A scrolled box's layer is a ring of rows in the canvas's format, drawn
  ## once and copied to wherever the scroll puts them: on RGB565, whose stores
  ## are dithered by their place, a row copied is a dither step from the same
  ## row drawn there.

proc off(p, q: ColorRGBX): int {.inline.} =
  max(abs(p.r.int - q.r.int), max(abs(p.g.int - q.g.int), abs(p.b.int - q.b.int)))

proc differ(a, b: Image, v: var Verdict, allowed: int, what: string, step: int,
    soft: openArray[Rect] = [], softAllowed = 0, near = false, slivers = 0, either: Image = nil): bool =
  ## Whether a pixel of `a` is more than `allowed` off `b`'s (`softAllowed`
  ## inside the boxes `soft`). With `near`, two lists of one tree are compared
  ## where boxes are turned and scaled: an edge on a pixel's centre falls to
  ## either side by the last bit of a float, a line of pixels at a time (a
  ## clip's last row, with the text in it). A pixel then passes when one of
  ## its eight neighbours in the other canvas is that close, both ways, and
  ## as many more as three lines across the canvas may be off: what a list
  ## leaves out or puts elsewhere is an area. `slivers`: so many pixels may
  ## be up to three times as far off (the thin end of a turned box seen
  ## through a clip, a pixel or two of it a row: filled into a view two rows
  ## high it comes out another grey than filled into the canvas). `either`:
  ## a second picture `a` may be like, pixel by pixel the nearer of the two.
  var
    first: Verdict
    lines = 0
    thin = 0
  for y in 0 ..< a.height:
    for x in 0 ..< a.width:
      let p = a[x, y]
      var q = b[x, y]
      if p != q and not either.isNil:
        let other = either[x, y]
        if off(p, other) < off(p, q):
          q = other
      if p != q:
        let d = off(p, q)
        var most = allowed
        if d > most:
          for box in soft:
            if x.float32 >= box.x - 1 and x.float32 < box.x + box.w + 1 and y.float32 >= box.y - 1 and
                y.float32 < box.y + box.h + 1:
              most = max(most, softAllowed)
        if d > most and near:
          var there, here = false
          for ny in max(y - 1, 0) .. min(y + 1, a.height - 1):
            for nx in max(x - 1, 0) .. min(x + 1, a.width - 1):
              if off(p, b[nx, ny]) <= most: there = true
              if off(q, a[nx, ny]) <= most: here = true
          if there and here:
            continue
        v.worst = max(v.worst, d)
        if d > most and d <= 3 * most and thin < slivers:
          inc thin
          continue
        if d > most:
          if lines == 0:
            first = Verdict(failed: true, what: what, step: step, x: x, y: y, got: p, want: q)
          inc lines
  if lines > (if near: 3 * max(a.width, a.height) else: 0):
    result = true
    v.failed = true
    (v.what, v.step, v.x, v.y, v.got, v.want) = (first.what, first.step, first.x, first.y, first.got, first.want)

proc shots(got, want: Image, name: string) =
  ## The two canvases, four times their size, and where they differ in red.
  if shotsDir.len == 0:
    return
  const Z = 4
  let
    a = newImage(got.width * Z, got.height * Z)
    b = newImage(got.width * Z, got.height * Z)
    d = newImage(got.width * Z, got.height * Z)
  for y in 0 ..< got.height:
    for x in 0 ..< got.width:
      let (p, q) = (got[x, y], want[x, y])
      for zy in 0 ..< Z:
        for zx in 0 ..< Z:
          a[x * Z + zx, y * Z + zy] = p
          b[x * Z + zx, y * Z + zy] = q
          d[x * Z + zx, y * Z + zy] = if p == q: rgbx(p.r div 4, p.g div 4, p.b div 4, 255) else: rgbx(255, 0, 0, 255)
  try:
    a.writeFile(shotsDir & "/" & name & "-got.png")
    b.writeFile(shotsDir & "/" & name & "-want.png")
    d.writeFile(shotsDir & "/" & name & "-diff.png")
  except CatchableError:
    discard

proc around(got, want: Image, v: Verdict) =
  if not verbose:
    return
  for (name, image) in [("got", got), ("want", want)]:
    echo "  ", name, ":"
    for y in max(v.y - 4, 0) .. min(v.y + 4, image.height - 1):
      var line = "   "
      for x in max(v.x - 6, 0) .. min(v.x + 6, image.width - 1):
        let p = image[x, y]
        line.add (if x == v.x and y == v.y: " [" else: "  ") & align($p.r, 3) & "," & align($p.g, 3) & "," &
          align($p.b, 3) & (if x == v.x and y == v.y: "]" else: " ")
      echo line

proc scrollBars(list: DisplayList, width, height: int): seq[Rect] =
  ## Where the list draws a scrolling box's bar: the one shape of an exact
  ## sequence that is no square on whole pixels (round ends, at any height),
  ## so its pixels are held to a level like the other kind's. pixie draws
  ## such a shape from its outline at first sight and from kept coverage
  ## after, a level apart at its edge. A border is a ring (even-odd); every
  ## other fill of an exact sequence's list is a bar.
  var placed: Placed
  list.place(width, height, placed)
  for i, item in list.items:
    if item.kind == dlFill and not item.evenOdd:
      result.add list.boundsIn(placed, i)

const
  NotItsRender* = "a frame is not the whole render of its list"
  NotFresh* = "a frame is not what a layout that kept nothing draws"
  Written* = "a buffer that was not the frame's was written"
  Failed* = "the render failed"

proc firstOf(ep: Episode, maker: var Maker, world: var World): G =
  result = maker.firstTree(ep.flavor.cover)
  world.gone = ep.gone
  result.without(ep.gone)
  world.note(result)

proc play*(ep: var Episode, generate: bool): Verdict =
  ## The sequence run: its steps made as it goes (`generate`) or the ones it
  ## has. The first frame that is not its whole render, or none.
  let f = ep.flavor
  let (width, height) = (f.width * f.scale, f.height * f.scale)
  # Nothing of the sequence before: no kept frame, no mask, no glyph.
  forgetPanelFrames()
  clearCoverageCache()
  clearGlyphCache()
  forgetPathsForTest()
  forgetBoxShapesForTest()
  coverageCacheBudget = if not f.masks: 0 elif f.board: 256 * 1024 else: 8 * 1024 * 1024
  glyphCacheBudget = if f.board: 96 * 1024 else: 1024 * 1024
  var
    store: array[3, seq[uint32]]
    bufs, kept: array[3, Image]
    shown: array[3, bool] # a whole frame was drawn into it
  for b in 0 ..< f.buffers:
    store[b] = newSeq[uint32](width * height + 16)
    bufs[b] = f.canvasOf(addr store[b][0])
    bufs[b].fill(rgba(255, 0, 255, 255)) # the panel's power-on garbage
    knownBuffers[b] = bufs[b].bufferPointer
    generations[b] = 0
  for b in f.buffers .. 2:
    knownBuffers[b] = nil
  panelBufferGeneration = if f.board: generationOf else: nil
  var
    r = initRand(ep.seed)
    maker = Maker(r: initRand(ep.seed xor 0x5DEECE66D), next: 1, exact: f.exact, like: bufs[0], ownBackdrop: f.layers)
    world = World(layersOn: f.layers)
    root = ep.firstOf(maker, world)
    memo = UiMemo()
    input: UiInput
    canvases: seq[Image]
  let
    again = (ep.seed and 4) != 0 # an app that keeps no tree: every node made again
    owner = "fuzz:1"
    steps = if generate: 12 + r.rand(36) else: ep.steps.len
    whole = newImageLike(bufs[0], width, height)
  whole.ditherStores = bufs[0].ditherStores
  defer:
    ep.ids = world.ids
    forgetPanelFrames()
    panelBufferGeneration = nil
    drawDropAsked = nil
    drawDropped = false
    for image in canvases:
      unregisterCanvas(image)
  for step in 0 ..< steps:
    if generate:
      ep.steps.add(if step == 0: @[] else: think(r, root, f, step))
    var wholeFrame = true
    dropAfter = -1
    world.scrolled.setLen(0)
    for op in ep.steps[step]:
      case op.kind
      of opWrite:
        # The firmware drew into a buffer (the loading mark, a press lit).
        let b = op.a.int mod f.buffers
        inc generations[b]
        var s = initRand(op.seed)
        let (x, y) = (s.rand(width - 1), s.rand(height - 1))
        for py in y ..< min(y + 9, height):
          for px in x ..< min(x + 9, width):
            bufs[b][px, py] = rgbx(255, 0, 255, 255)
        if shown[b]: kept[b] = bufs[b].copy()
      of opForget: forgetPanelRegions(wholeFrames = op.a == 0)
      of opPart: wholeFrame = false
      of opDrop: dropAfter = op.a.int
      of opIdle: discard scrollLayersIdle(op.a.int)
      else:
        root.apply(world, op, maker)
    let node = root.build(0, again)
    var nodes: seq[G]
    root.all(nodes)
    for g in nodes:
      # A picture an app draws into is a canvas from when it is made
      # (`frameos.canvas`), before any frame shows it.
      if g.canvas and g.image notin canvases:
        canvases.add g.image
        discard registerCanvas(g.image)
    input.hovered.setLen(0)
    for id in world.hovered:
      for g in nodes:
        if g.id == id: input.hovered.add g.key
    for (id, far) in world.scrolled:
      # A finger's scroll: where the box is, by its key.
      for g in nodes:
        if g.id == id:
          let at = input.scrolled(g.key)
          input.scrollTo(g.key, at[0], max(at[1] + far, 0))
    # The layout, with what the last one kept.
    var regions: seq[UiRegion]
    let layered = world.layersOn and f.layers and f.format in {pfRgbx, pfRgb565}
    offerLayers(layered, f.scale.float32)
    let list = layoutUi(node, f.width, f.height, input, regions, memo)
    let layers = takeLayers()
    offerLayers(false)
    # Its pictures given after the layout: the same one, or another.
    for slot in list.slots:
      for g in nodes:
        if g.url.len > 0 and g.url == slot.item.url:
          slot.item.setPicture(g.image)
    let b = step mod f.buffers
    let target = bufs[b]
    let turnedBefore = pathsTurnedMoving
    beginPanelFrame(target.bufferPointer, generations[b])
    var anyLayer = false
    if f.layers:
      beginScrollLayers(owner)
      for layer in layers:
        if drawScrollLayer(owner, layer.key, list, layer.group, layer.vx, layer.vy, layer.vw, layer.vh, layer.sy,
            layer.maxY, layer.backdrop, target, 4 * 1024 * 1024, false, layer.cx, f.scale.float32,
            f.scale.float32) == 0:
          inc stats.layered
          anyLayer = true
      endScrollLayers(owner)
    var owed = some(color(0.2, 0.4, 0.6, 1))
    dropAsked = 0
    drawDropped = false
    drawDropAsked = if dropAfter >= 0: askDrop else: nil
    svgFramePixelsForTest = -1
    svgFrameMovedForTest = false
    let drawn = renderListFrame(list, target, owed, wholeFrame)
    drawDropAsked = nil
    let dropped = drawDropped
    drawDropped = false
    endPanelFrame()
    inc stats.frames
    if verbose:
      echo "  frame ", step, " into buffer ", b, ": ", svgFramePixelsForTest, " pixels drawn of ", width * height,
        (if svgFrameMovedForTest: ", pixels moved" else: ""), (if dropped: ", given up" else: ""),
        ", ", list.items.len, " items", (if svgFramePixelsForTest >= 0: " " & $svgFrameRectsForTest else: "")
    if verbose and itemsToo:
      # Each item where it is drawn: its kind, its element, the box it paints.
      var placed: Placed
      list.place(width, height, placed)
      for i, item in list.items:
        echo "    ", i, " ", item.kind, " #", item.key,
          (if item.isLeaf: " " & $list.boundsIn(placed, i)
           elif item.kind == dlOpen: " clip " & $item.clip & " mover " & $item.mover & " scroller " & $item.scroller
           else: "")
    if svgFrameMovedForTest and drawn: inc stats.moved
    if svgFramePixelsForTest == width * height or svgFramePixelsForTest < 0: inc stats.whole
    else: stats.repainted += svgFramePixelsForTest
    for other in 0 ..< f.buffers:
      if other != b and shown[other]:
        if differ(bufs[other], kept[other], result, 0, Written, step):
          return
    if dropped:
      # Given up for a press: the buffer holds part of a frame, which nobody
      # sees; the next render into it draws the rest.
      inc stats.dropped
      shown[b] = false
      continue
    if not drawn:
      result.failed = true
      (result.what, result.step) = (Failed, step)
      return
    # A whole render of the same list, into a canvas of its own.
    whole.fill(rgba(255, 0, 255, 255))
    var owes = some(color(0.2, 0.4, 0.6, 1))
    discard renderListIntoTarget(list, whole, owes)
    template turned(): bool =
      # A path pixie fills at a new offset again and again is drawn at
      # quarter pixels from then on (snapMoving), for good: what it drew
      # before stands up to an eighth of a pixel from what it draws now, in
      # this frame and in every box of a later one that cuts it. That is
      # pixie's trade, so the sequence ends here, counted.
      pathsTurnedMoving != turnedBefore
    if turned():
      inc stats.turned
      return
    let before = result.worst
    result.worst = 0
    let bars = if f.exact: list.scrollBars(width, height) else: @[]
    var filled: Image
    if not f.exact and f.masks:
      var trial: Verdict
      if differ(target, whole, trial, f.level, NotItsRender, step, bars, f.level, slivers = 6):
        # Not the whole render as pixie draws it now: the whole render with
        # every shape filled, as a shape's first sight is, beside it.
        let budget = coverageCacheBudget
        coverageCacheBudget = 0
        filled = newImageLike(bufs[0], width, height)
        filled.ditherStores = bufs[0].ditherStores
        filled.fill(rgba(255, 0, 255, 255))
        owes = some(color(0.2, 0.4, 0.6, 1))
        discard renderListIntoTarget(list, filled, owes)
        coverageCacheBudget = budget
        inc stats.eitherWay
    let bad = differ(target, whole, result, if f.exact: 0 else: f.level, NotItsRender, step, bars, f.level,
      slivers = if f.exact: 0 else: 6, either = filled)
    if not f.exact:
      inc stats.off[f.format][min(result.worst, 39)]
    result.worst = max(result.worst, before)
    if bad:
      shots(target, whole, "seed" & $ep.seed)
      around(target, whole, result)
      return
    # A layer shows its box at a whole pixel of its scroll (ui/layout.nim): a
    # box scrolled to its end on half a pixel (a box of 38.5 px) is drawn
    # there without a layer and half a pixel from there with one.
    var between = false
    for layer in layers:
      if input.scrolled(layer.key)[1] * f.scale.float32 != layer.sy.float32:
        between = true
    if (anyLayer or f.fresh) and not between:
      # And of a layout that kept nothing (no memo, no layer): what the
      # layout takes back of its last one, and a layer's rows, are right too.
      var
        input2 = input
        regions2: seq[UiRegion]
      let fresh = layoutUi(root.build(0, true, keep = false), f.width, f.height, input2, regions2, UiMemo())
      for slot in fresh.slots:
        for g in nodes:
          if g.url.len > 0 and g.url == slot.item.url:
            slot.item.setPicture(g.image)
      whole.fill(rgba(255, 0, 255, 255))
      owes = some(color(0.2, 0.4, 0.6, 1))
      discard renderListIntoTarget(fresh, whole, owes)
      if turned():
        inc stats.turned
        return
      # A ring's rows on a dithered canvas are a dither step off (RingStep);
      # and where boxes are turned or scaled, an edge on a pixel's centre
      # falls to one side in a list that moves a box (a mover's group) and to
      # the other in one that places it anew, by the last bit of a float.
      # Under something translucent the two dithers add up: the ring's row
      # is dithered as it is kept, and again with what is blended over it.
      var over = 1
      for item in list.items:
        if item.opacity < 1:
          over = 2
      let ring = if anyLayer and f.format == pfRgb565: over * RingStep else: 0
      if differ(target, whole, result, (if f.exact: ring else: max(f.level, ring)), NotFresh, step, bars,
          max(f.level, ring), near = not f.exact):
        shots(target, whole, "seed" & $ep.seed)
        around(target, whole, result)
        return
    kept[b] = target.copy()
    shown[b] = true

proc flavorOf*(seed: int64): Flavor =
  var r = initRand(seed xor 0x2545F4914F6CDD1D)
  result.format = [pfRgbx, pfRgb565, pfRgb565, pfGray8, pfGray4][r.rand(4)]
  result.buffers = [1, 2, 3, 3][r.rand(3)]
  result.board = r.rand(2) > 0
  result.exact = r.rand(1) == 0
  result.scale = if r.rand(4) == 0: 2 else: 1
  result.width = (48 + r.rand(150)) div result.scale
  result.height = (48 + r.rand(120)) div result.scale
  result.layers = r.rand(3) == 0
  result.fresh = r.rand(1) == 0
  result.masks = true
  result.cover = r.rand(15) > 0

proc `$`*(op: Op): string =
  &"{op.kind} {op.id} {op.a} {op.b}" & (if op.seed != 0: " " & $op.seed else: "")

proc reduced*(ep: Episode, fails: proc(ep: var Episode): bool): Episode =
  ## The sequence with what it fails without taken out: the steps after the
  ## failure, then steps, changes and elements one at a time while it fails.
  result = ep
  var progress = true
  while progress:
    progress = false
    block:
      # Nothing after the frame that fails.
      var trial = result
      let v = trial.play(generate = false)
      if v.failed and v.step + 1 < result.steps.len:
        result.steps.setLen(v.step + 1)
    var i = 1
    while i < result.steps.len:
      var trial = result
      if trial.steps[i].len == 0 and i < trial.steps.high:
        inc i
        continue
      # A step's changes gone (its frame stays: which buffer a frame goes to
      # is its number), else one of them.
      trial.steps[i] = @[]
      if result.steps[i].len > 0 and fails(trial):
        result = trial
        progress = true
        continue
      var k = 0
      while k < result.steps[i].len and result.steps[i].len > 1:
        trial = result
        trial.steps[i].delete(k)
        if fails(trial):
          result = trial
          progress = true
        else:
          inc k
      inc i
    # Frames from the front, in pairs of the buffers' turn.
    while result.steps.len > result.flavor.buffers + 1:
      var trial = result
      for n in 0 ..< result.flavor.buffers:
        trial.steps.delete(1)
      if not fails(trial):
        break
      result = trial
      progress = true
    # Elements, one with all it holds first (it was made before them).
    var trial = result
    discard fails(trial)
    let ids = trial.ids
    for id in ids:
      if id < 2 or id in result.gone:
        continue
      trial = result
      trial.gone.add id
      if fails(trial):
        result = trial
        progress = true

proc describe*(ep: Episode): string =
  let f = ep.flavor
  result = &"seed {ep.seed}: {f.format}, {f.buffers} buffer(s), " & (if f.board: "a board" else: "a host") &
    ", " & (if f.exact: "exact" else: "any") & &", {f.width}x{f.height} at scale {f.scale}" &
    (if f.layers: ", layers" else: "") & (if f.cover: "" else: ", no background") & "\n"
  if ep.gone.len > 0:
    result.add "  without elements " & $ep.gone & "\n"
  for i, step in ep.steps:
    result.add &"  frame {i}:"
    for op in step:
      result.add " [" & $op & "]"
    result.add "\n"

proc treeOf*(ep: Episode, upTo: int): string =
  ## The tree as the frame `upTo` laid it out, as markup.
  var copy = ep
  copy.steps.setLen(min(upTo + 1, copy.steps.len))
  let f = ep.flavor
  var
    maker = Maker(r: initRand(ep.seed xor 0x5DEECE66D), next: 1, exact: f.exact, like: nil, ownBackdrop: f.layers)
    world: World
    root = ep.firstOf(maker, world)
  for step in copy.steps:
    for op in step:
      if op.kind < opWrite:
        root.apply(world, op, maker)
  proc write(g: G, depth: int, into: var string) =
    into.add repeat("  ", depth) & &"<{g.kind} #{g.id} class=\"{g.classes}\""
    if g.clip == 2: into.add &" scroll-top={px(g.scrollTop)}"
    if g.kind == gText: into.add &">{g.text}"
    if g.kind == gImage: into.add &" {g.image.width}x{g.image.height} {g.image.format}" & (if g.url.len > 0: " src" else: "") & (if g.canvas: " canvas" else: "")
    into.add (if g.kids.len > 0: ">\n" else: "/>\n")
    for k in g.kids:
      k.write(depth + 1, into)
  root.write(1, result)

proc run*(seed: int64, sequences: int, quiet = false, masks = true): int =
  ## `sequences` of them from `seed`; how many failed (each printed, reduced).
  ## `masks` false: without pixie's coverage cache, as a board draws once it
  ## emptied it for want of memory (every shape filled afresh, none blended
  ## from a kept mask).
  for n in 0 ..< sequences:
    var ep = Episode(seed: seed + n)
    ep.flavor = flavorOf(ep.seed)
    ep.flavor.masks = masks
    let v = ep.play(generate = true)
    if not v.failed:
      continue
    inc result
    echo &"FAILED: seed {ep.seed}: {v.what}, frame {v.step}, pixel ({v.x}, {v.y}) is {v.got}, a whole render {v.want}"
    if getEnv("FRAMEOS_DAMAGE_REDUCE") == "0":
      echo "  ", ep.describe.splitLines[0]
      continue
    let what = v.what
    let small = ep.reduced(proc(trial: var Episode): bool =
      let got = trial.play(generate = false)
      got.failed and got.what == what)
    var again = small
    verbose = getEnv("FRAMEOS_DAMAGE_VERBOSE").len > 0
    let last = again.play(generate = false)
    verbose = false
    echo &"reduced: {last.what}, frame {last.step}, pixel ({last.x}, {last.y}) is {last.got}, a whole render {last.want}"
    echo small.describe
    if getEnv("FRAMEOS_DAMAGE_VERBOSE").len > 0:
      # The tree before each step that changed it.
      for k in 1 .. last.step:
        if small.steps[k].len > 0:
          echo "  before frame ", k, ":"
          echo small.treeOf(k - 1)
      echo "  the frame that fails:"
    echo small.treeOf(last.step)
