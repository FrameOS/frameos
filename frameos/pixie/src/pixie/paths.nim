import blends, bumpy, chroma, common, decodebudget, images, internal, paints,
    simd, std/fenv, std/hashes, std/monotimes, std/strutils, std/times, vmath

# In this module `{.rarely.}` is the rule and no mark the exception. A proc is
# left at -O2 where a profile of every sample scene drawn found the time (a
# tenth of a percent of it or more: the flattening of curves, the partitions,
# coverage, the fills and blits, a stroke's joins, a mask rasterized), with
# what those call on the way to their loops and in them, and
# `fillWholePixels`, which is most of a dragged window's frame. The rest is
# setup, caches and a path's own commands: 35 KB of the module's 73 at -O2,
# 4 KB smaller compiled for size on an ESP32-S3 and 7 KB on RISC-V. A new
# proc here is -O2 until it is marked, and FrameOS's
# test_esp32_nim_hot_modules.py asks which it is (docs/esp32-image-size.md,
# "The rasterizer's setup is built for size").
when defined(frameosEmbedded):
  {.pragma: rarely, codegenDecl: rarelyDecl.} # common.nim says which
else:
  {.pragma: rarely.}

type
  WindingRule* = enum
    ## Winding rules.
    NonZero
    EvenOdd

  LineCap* = enum
    ## Line cap type for strokes.
    ButtCap, RoundCap, SquareCap

  LineJoin* = enum
    ## Line join type for strokes.
    MiterJoin, RoundJoin, BevelJoin

  PathCommandKind = enum
    ## Type of path commands
    Close,
    Move, Line, HLine, VLine, Cubic, SCubic, Quad, TQuad, Arc,
    RMove, RLine, RHLine, RVLine, RCubic, RSCubic, RQuad, RTQuad, RArc

  GlyphSource* {.acyclic.} = ref object of RootObj
    ## A face whose glyphs can be outlined: fonts.nim's Typeface. `serial`
    ## names it in the glyph cache, as an address would not (a face let go
    ## and another made at the same address would draw its masks).
    ##
    ## Acyclic: nothing a face holds leads back to it. A face's own outlines
    ## (an OpenType's colour layers, an SVG font's glyphs) are parsed paths
    ## without a `glyphFace`, and the glyph paths that name a face
    ## (`newGlyphPath`) are never kept in one; a Typeface's fallbacks cannot
    ## lead back either, or `fallbackTypeface` would never return. Without the
    ## mark every Path (its `glyphFace`), and through it every SvgElement,
    ## coverage mask and Arrangement, was a possible cycle: each one let go
    ## was a cycle-collector root, about 280 a tap on a UI and the
    ## GC_fullCollect after an ESP32 render tracing all of them (2026-11-20).
    serial*: uint32

  GlyphOutliner* = proc(face: GlyphSource, rune: int32, size: float32): Path {.
      nimcall, gcsafe, raises: [PixieError].}
    ## The outline of `rune` in `face` at `size` px, at the origin.

  Path* = ref object
    ## Used to hold paths and create paths.
    commands: seq[float32]
    start, at: Vec2 # Maintained by moveTo, lineTo, etc. Used by arcTo.
    shared: bool # never changes again (`share`)
    flatScale: float32 # the pixel scale `flat` was flattened at; 0 = none
    flat: seq[Polygon] # a shared path's closed shapes at `flatScale`
    bounded: bool # `bounds` measured (a shared path's, `localBounds`)
    bounds: Rect
    maskWaste: int32 # coverage masks of it let go unused, less its hits since
    maskBanUntil: int # no new mask of it before this coverage-cache tick
    fracs: array[4, int32] # the offset fractions it was last filled at (snapMoving)
    fracCount: int8 # how many of `fracs` hold one
    fracNext: int8 # the slot a new fraction replaces when all are full
    fracMoves: int8 # fills at a fraction not among `fracs` once all four were taken
    moving: bool # filled at a new fraction again and again: drawn at quarter pixels from then on
    seenId: uint32 # names it in the coverage cache's first-sight slots (0: not yet); never reused
    # A glyph path (`newGlyphPath`): no commands, only what names the glyph
    # and its bounds. A fill draws it from the glyph cache, or from the
    # outline made for that fill and let go (`glyphOutline`).
    glyphFace: GlyphSource
    glyphRune: int32
    glyphSize: float32

  SomePath* = Path | string

  PartitionEntry = object
    segment: Segment
    m, b: float32
    winding: int16

  Partition = object
    entries: seq[PartitionEntry]
    requiresAntiAliasing, twoNonintersectingSpanningSegments: bool
    top, bottom: int

  Fixed32 = int32 ## 24.8 fixed point

const
  epsilon: float32 = 0.0001 * PI ## Tiny value used for some computations.
  pixelErrorMargin: float32 = 0.2
  defaultMiterLimit*: float32 = 4

when defined(release):
  {.push checks: off.}

proc newPath*(): Path {.raises: [], rarely.} =
  ## Create a new Path.
  Path()

proc copy*(path: Path): Path {.raises: [], rarely.} =
  result = Path()
  result.commands = path.commands
  result.start = path.start
  result.at = path.at

proc pixelScale(transform: Mat3): float32 {.rarely.} =
  ## What is the largest scale factor of this transform?
  max(
    vec2(transform[0, 0], transform[0, 1]).length,
    vec2(transform[1, 0], transform[1, 1]).length
  )

proc isRelative(kind: PathCommandKind): bool {.inline.} =
  kind in {
    RMove, RLine, TQuad, RTQuad, RHLine, RVLine, RCubic, RSCubic, RQuad, RArc
  }

proc parameterCount(kind: PathCommandKind): int =
  ## Returns number of parameters a path command has.
  case kind:
  of Close: 0
  of Move, Line, RMove, RLine, TQuad, RTQuad: 2
  of HLine, VLine, RHLine, RVLine: 1
  of Cubic, RCubic: 6
  of SCubic, RSCubic, Quad, RQuad: 4
  of Arc, RArc: 7

proc hasJoins*(path: Path): bool {.raises: [], rarely.} =
  ## Whether a stroke of the path joins two segments anywhere: a subpath of
  ## more than one straight segment, a closed one, or a curve (a cusp turns
  ## as sharply as any corner). A single straight line has no join, whatever
  ## its stroke-linejoin says.
  var
    i = 0
    segments = 0
  while i < path.commands.len:
    let kind = path.commands[i].PathCommandKind
    inc i
    case kind:
    of Move, RMove:
      segments = 0
    of Line, HLine, VLine, RLine, RHLine, RVLine:
      inc segments
      if segments > 1:
        return true
    else:
      return true
    i += kind.parameterCount
  false

proc `$`*(path: Path): string {.raises: [], rarely.} =
  ## Turn path int into a string.
  var i: int
  while i < path.commands.len:
    let kind = path.commands[i].PathCommandKind
    inc i
    case kind
    of Move: result.add "M"
    of Line: result.add "L"
    of HLine: result.add "H"
    of VLine: result.add "V"
    of Cubic: result.add "C"
    of SCubic: result.add "S"
    of Quad: result.add "Q"
    of TQuad: result.add "T"
    of Arc: result.add "A"
    of RMove: result.add "m"
    of RLine: result.add "l"
    of RHLine: result.add "h"
    of RVLine: result.add "v"
    of RCubic: result.add "c"
    of RSCubic: result.add "s"
    of RQuad: result.add "q"
    of RTQuad: result.add "t"
    of RArc: result.add "a"
    of Close: result.add "Z"
    for _ in 0 ..< kind.parameterCount():
      let number = path.commands[i]
      if floor(number) == number:
        result.add $number.int
      else:
        result.add $number
      if i != path.commands.len - 1:
        result.add " "
      inc i

proc parsePath*(path: string): Path {.raises: [PixieError], rarely.} =
  ## Converts a SVG style path string into seq of commands.
  result = newPath()

  if path.len == 0:
    return

  var
    p, numberStart: int
    armed, hitDecimal: bool
    kind: PathCommandKind
    numbers: seq[float32]

  proc finishNumber() {.rarely.} =
    if numberStart > 0:
      try:
        numbers.add(parseFloat(path[numberStart ..< p]))
      except ValueError:
        failPixie("Invalid path, parsing parameter failed")
    numberStart = 0
    hitDecimal = false

  proc finishCommand(result: Path) {.rarely.} =
    finishNumber()

    if armed: # The first finishCommand() arms
      let paramCount = parameterCount(kind)
      if paramCount == 0:
        if numbers.len != 0:
          failPixie("Invalid path, unexpected parameters")
        result.commands.add(kind.float32)
      else:
        if numbers.len mod paramCount != 0:
          failPixie("Invalid path, wrong number of parameters")
        for batch in 0 ..< numbers.len div paramCount:
          if batch > 0:
            if kind == Move:
              kind = Line
            elif kind == RMove:
              kind = RLine
          result.commands.add(kind.float32)
          for i in 0 ..< paramCount:
            result.commands.add(numbers[batch * paramCount + i])
        numbers.setLen(0)

    armed = true

  template expectsArcFlag(): bool =
    kind in {Arc, RArc} and numbers.len mod 7 in [3, 4]

  while p < path.len:
    case path[p]:
    # Relative
    of 'm':
      finishCommand(result)
      kind = RMove
    of 'l':
      finishCommand(result)
      kind = RLine
    of 'h':
      finishCommand(result)
      kind = RHLine
    of 'v':
      finishCommand(result)
      kind = RVLine
    of 'c':
      finishCommand(result)
      kind = RCubic
    of 's':
      finishCommand(result)
      kind = RSCubic
    of 'q':
      finishCommand(result)
      kind = RQuad
    of 't':
      finishCommand(result)
      kind = RTQuad
    of 'a':
      finishCommand(result)
      kind = RArc
    of 'z':
      finishCommand(result)
      kind = Close
    # Absolute
    of 'M':
      finishCommand(result)
      kind = Move
    of 'L':
      finishCommand(result)
      kind = Line
    of 'H':
      finishCommand(result)
      kind = HLine
    of 'V':
      finishCommand(result)
      kind = VLine
    of 'C':
      finishCommand(result)
      kind = Cubic
    of 'S':
      finishCommand(result)
      kind = SCubic
    of 'Q':
      finishCommand(result)
      kind = Quad
    of 'T':
      finishCommand(result)
      kind = TQuad
    of 'A':
      finishCommand(result)
      kind = Arc
    of 'Z':
      finishCommand(result)
      kind = Close
    of '-', '+':
      if numberStart > 0 and path[p - 1] in {'e', 'E'}:
        discard
      else:
        finishNumber()
        numberStart = p
    of '.':
      if hitDecimal or expectsArcFlag():
        finishNumber()
      hitDecimal = true
      if numberStart == 0:
        numberStart = p
    of ' ', ',', '\r', '\n', '\t':
      finishNumber()
    else:
      if numberStart > 0 and expectsArcFlag():
        finishNumber()
      if p - 1 == numberStart and path[p - 1] == '0':
        # If the number starts with 0 and we've hit another digit, finish the 0
        # .. 01.3.. -> [..0, 1.3..]
        finishNumber()
      if numberStart == 0:
        numberStart = p

    inc p

  finishCommand(result)

proc transform*(path: Path, mat: Mat3) {.raises: [].} =
  ## Apply a matrix transform to a path.
  if mat == mat3():
    return

  if path.commands.len > 0 and path.commands[0] == RMove.float32:
    path.commands[0] = Move.float32

  var i: int
  while i < path.commands.len:
    let kind = path.commands[i].PathCommandKind
    inc i

    var mat = mat
    if kind.isRelative():
      mat.pos = vec2(0)

    case kind:
    of Close:
      discard
    of Move, Line, RMove, RLine, TQuad, RTQuad:
      var pos = vec2(path.commands[i + 0], path.commands[i + 1])
      pos = mat * pos
      path.commands[i + 0] = pos.x
      path.commands[i + 1] = pos.y
    of HLine, RHLine:
      var pos = vec2(path.commands[i + 0], 0)
      pos = mat * pos
      path.commands[i + 0] = pos.x
    of VLine, RVLine:
      var pos = vec2(0, path.commands[i + 0])
      pos = mat * pos
      path.commands[i + 0] = pos.y
    of Cubic, RCubic:
      var
        ctrl1 = vec2(path.commands[i + 0], path.commands[i + 1])
        ctrl2 = vec2(path.commands[i + 2], path.commands[i + 3])
        to = vec2(path.commands[i + 4], path.commands[i + 5])
      ctrl1 = mat * ctrl1
      ctrl2 = mat * ctrl2
      to = mat * to
      path.commands[i + 0] = ctrl1.x
      path.commands[i + 1] = ctrl1.y
      path.commands[i + 2] = ctrl2.x
      path.commands[i + 3] = ctrl2.y
      path.commands[i + 4] = to.x
      path.commands[i + 5] = to.y
    of SCubic, RSCubic, Quad, RQuad:
      var
        ctrl = vec2(path.commands[i + 0], path.commands[i + 1])
        to = vec2(path.commands[i + 2], path.commands[i + 3])
      ctrl = mat * ctrl
      to = mat * to
      path.commands[i + 0] = ctrl.x
      path.commands[i + 1] = ctrl.y
      path.commands[i + 2] = to.x
      path.commands[i + 3] = to.y
    of Arc, RArc:
      var
        radii = vec2(path.commands[i + 0], path.commands[i + 1])
        to = vec2(path.commands[i + 5], path.commands[i + 6])
      # Extract the scale from the matrix and only apply that to the radii
      radii = scale(vec2(mat[0, 0], mat[1, 1])) * radii
      to = mat * to
      path.commands[i + 0] = radii.x
      path.commands[i + 1] = radii.y
      path.commands[i + 5] = to.x
      path.commands[i + 6] = to.y

    i += kind.parameterCount()

proc addPath*(path: Path, other: Path) {.raises: [], rarely.} =
  ## Adds a path to the current path.
  path.commands.add(other.commands)

proc closePath*(path: Path) {.raises: [], rarely.} =
  ## Attempts to add a straight line from the current point to the start of
  ## the current sub-path. If the shape has already been closed or has only
  ## one point, this function does nothing.
  path.commands.add(Close.float32)
  path.at = path.start

proc moveTo*(path: Path, x, y: float32) {.raises: [], rarely.} =
  ## Begins a new sub-path at the point (x, y).
  path.commands.add(@[Move.float32, x, y])
  path.start = vec2(x, y)
  path.at = path.start

proc moveTo*(path: Path, v: Vec2) {.inline, raises: [].} =
  ## Begins a new sub-path at the point (x, y).
  path.moveTo(v.x, v.y)

proc lineTo*(path: Path, x, y: float32) {.raises: [], rarely.} =
  ## Adds a straight line to the current sub-path by connecting the sub-path's
  ## last point to the specified (x, y) coordinates.
  path.commands.add(@[Line.float32, x, y])
  path.at = vec2(x, y)

proc lineTo*(path: Path, v: Vec2) {.inline, raises: [].} =
  ## Adds a straight line to the current sub-path by connecting the sub-path's
  ## last point to the specified (x, y) coordinates.
  path.lineTo(v.x, v.y)

proc bezierCurveTo*(path: Path, x1, y1, x2, y2, x3, y3: float32) {.raises: [], rarely.} =
  ## Adds a cubic Bézier curve to the current sub-path. It requires three
  ## points: the first two are control points and the third one is the end
  ## point. The starting point is the latest point in the current path,
  ## which can be changed using moveTo() before creating the Bézier curve.
  path.commands.add(@[Cubic.float32, x1, y1, x2, y2, x3, y3])
  path.at = vec2(x3, y3)

proc bezierCurveTo*(path: Path, ctrl1, ctrl2, to: Vec2) {.inline, raises: [].} =
  ## Adds a cubic Bézier curve to the current sub-path. It requires three
  ## points: the first two are control points and the third one is the end
  ## point. The starting point is the latest point in the current path,
  ## which can be changed using moveTo() before creating the Bézier curve.
  path.bezierCurveTo(ctrl1.x, ctrl1.y, ctrl2.x, ctrl2.y, to.x, to.y)

proc quadraticCurveTo*(path: Path, x1, y1, x2, y2: float32) {.raises: [], rarely.} =
  ## Adds a quadratic Bézier curve to the current sub-path. It requires two
  ## points: the first one is a control point and the second one is the end
  ## point. The starting point is the latest point in the current path,
  ## which can be changed using moveTo() before creating the quadratic
  ## Bézier curve.
  path.commands.add(@[Quad.float32, x1, y1, x2, y2])
  path.at = vec2(x2, y2)

proc quadraticCurveTo*(path: Path, ctrl, to: Vec2) {.inline, raises: [].} =
  ## Adds a quadratic Bézier curve to the current sub-path. It requires two
  ## points: the first one is a control point and the second one is the end
  ## point. The starting point is the latest point in the current path,
  ## which can be changed using moveTo() before creating the quadratic
  ## Bézier curve.
  path.quadraticCurveTo(ctrl.x, ctrl.y, to.x, to.y)

proc ellipticalArcTo*(
  path: Path,
  rx, ry: float32,
  xAxisRotation: float32,
  largeArcFlag, sweepFlag: bool,
  x, y: float32
) {.raises: [], rarely.} =
  ## Adds an elliptical arc to the current sub-path, using the given radius
  ## ratios, sweep flags, and end position.
  path.commands.add(@[
    Arc.float32,
    rx, ry,
    xAxisRotation, largeArcFlag.float32, sweepFlag.float32,
    x, y
  ])
  path.at = vec2(x, y)

proc arc*(
  path: Path, x, y, r, a0, a1: float32, ccw: bool = false
) {.raises: [PixieError], rarely.} =
  ## Adds a circular arc to the current sub-path.
  if r == 0: # When radius is zero, do nothing.
    return
  if r < 0: # When radius is negative, error.
    failPixie("Invalid arc, negative radius: " & $r)

  let
    dx = r * cos(a0)
    dy = r * sin(a0)
    x0 = x + dx
    y0 = y + dy
    cw = not ccw

  if path.commands.len == 0: # Is this path empty? Move to (x0, y0).
    path.moveTo(x0, y0)
  elif abs(path.at.x - x0) > epsilon or abs(path.at.y - y0) > epsilon:
    path.lineTo(x0, y0)

  var angle =
    if ccw: a0 - a1
    else: a1 - a0
  if angle < 0:
    # When the angle goes the wrong way, flip the direction.
    angle = angle mod TAU + TAU

  if angle > TAU - epsilon:
    # Angle describes a complete circle. Draw it in two arcs.
    path.ellipticalArcTo(r, r, 0, true, cw, x - dx, y - dy)
    path.at.x = x0
    path.at.y = y0
    path.ellipticalArcTo(r, r, 0, true, cw, path.at.x, path.at.y)
  elif angle > epsilon:
    path.at.x = x + r * cos(a1)
    path.at.y = y + r * sin(a1)
    path.ellipticalArcTo(r, r, 0, angle >= PI, cw, path.at.x, path.at.y)

proc arc*(
  path: Path, pos: Vec2, r: float32, a: Vec2, ccw: bool = false
) {.inline, raises: [PixieError].} =
  ## Adds a circular arc to the current sub-path.
  path.arc(pos.x, pos.y, r, a.x, a.y, ccw)

proc arcTo*(path: Path, x1, y1, x2, y2, r: float32) {.raises: [PixieError], rarely.} =
  ## Adds a circular arc using the given control points and radius.
  ## Commonly used for making rounded corners.
  if r < 0: # When radius is negative, error.
    failPixie("Invalid arc, negative radius: " & $r)

  let
    x0 = path.at.x
    y0 = path.at.y
    x21 = x2 - x1
    y21 = y2 - y1
    x01 = x0 - x1
    y01 = y0 - y1
    l01_2 = x01 * x01 + y01 * y01

  if path.commands.len == 0: # Is this path empty? Move to (x0, y0).
    path.moveTo(x0, y0)
  elif not(l01_2 > epsilon): # Is (x1, y1) coincident with (x0, y0)? Do nothing.
    discard
  elif not(abs(y01 * x21 - y21 * x01) > epsilon) or r == 0: # Just a line?
    path.lineTo(x1, y1)
  else:
    let
      x20 = x2 - x0
      y20 = y2 - y0
      l21_2 = x21 * x21 + y21 * y21
      l20_2 = x20 * x20 + y20 * y20
      l21 = sqrt(l21_2)
      l01 = sqrt(l01_2)
      l = r * tan((PI - arccos((l21_2 + l01_2 - l20_2) / (2 * l21 * l01))) / 2)
      t01 = l / l01
      t21 = l / l21

    # If the start tangent is not coincident with (x0, y0), line to.
    if abs(t01 - 1) > epsilon:
      path.lineTo(x1 + t01 * x01, y1 + t01 * y01)

    path.at.x = x1 + t21 * x21
    path.at.y = y1 + t21 * y21
    path.ellipticalArcTo(r, r, 0, false, y01 * x20 > x01 * y20, path.at.x, path.at.y)

proc arcTo*(path: Path, a, b: Vec2, r: float32) {.inline, raises: [PixieError].} =
  ## Adds a circular arc using the given control points and radius.
  path.arcTo(a.x, a.y, b.x, b.y, r)

proc rect*(path: Path, x, y, w, h: float32, clockwise = true) {.raises: [], rarely.} =
  ## Adds a rectangle.
  ## Clockwise param can be used to subtract a rect from a path when using
  ## even-odd winding rule.
  if clockwise:
    path.moveTo(x, y)
    path.lineTo(x + w, y)
    path.lineTo(x + w, y + h)
    path.lineTo(x, y + h)
    path.closePath()
  else:
    path.moveTo(x, y)
    path.lineTo(x, y + h)
    path.lineTo(x + w, y + h)
    path.lineTo(x + w, y)
    path.closePath()

proc rect*(path: Path, rect: Rect, clockwise = true) {.inline, raises: [].} =
  ## Adds a rectangle.
  ## Clockwise param can be used to subtract a rect from a path when using
  ## even-odd winding rule.
  path.rect(rect.x, rect.y, rect.w, rect.h, clockwise)

const splineCircleK = 4.0 * (-1.0 + sqrt(2.0)) / 3
  ## Reference for magic constant:
  ## https://dl3.pushbulletusercontent.com/a3fLVC8boTzRoxevD1OgCzRzERB9z2EZ/unknown.png

proc roundedRect*(
  path: Path, x, y, w, h, nw, ne, se, sw: float32, clockwise = true
) {.raises: [], rarely.} =
  ## Adds a rounded rectangle.
  ## Clockwise param can be used to subtract a rect from a path when using
  ## even-odd winding rule.

  var
    nw = nw
    ne = ne
    se = se
    sw = sw
    maxRadius = min(w / 2, h / 2)

  nw = max(0, min(nw, maxRadius))
  ne = max(0, min(ne, maxRadius))
  se = max(0, min(se, maxRadius))
  sw = max(0, min(sw, maxRadius))

  if nw == 0 and ne == 0 and se == 0 and sw == 0:
    path.rect(x, y, w, h, clockwise)
    return

  let
    s = splineCircleK

    t1 = vec2(x + nw, y)
    t2 = vec2(x + w - ne, y)
    r1 = vec2(x + w, y + ne)
    r2 = vec2(x + w, y + h - se)
    b1 = vec2(x + w - se, y + h)
    b2 = vec2(x + sw, y + h)
    l1 = vec2(x, y + h - sw)
    l2 = vec2(x, y + nw)

    t1h = t1 + vec2(-nw * s, 0)
    t2h = t2 + vec2(+ne * s, 0)
    r1h = r1 + vec2(0, -ne * s)
    r2h = r2 + vec2(0, +se * s)
    b1h = b1 + vec2(+se * s, 0)
    b2h = b2 + vec2(-sw * s, 0)
    l1h = l1 + vec2(0, +sw * s)
    l2h = l2 + vec2(0, -nw * s)

  if clockwise:
    path.moveTo(t1)
    path.lineTo(t2)
    path.bezierCurveTo(t2h, r1h, r1)
    path.lineTo(r2)
    path.bezierCurveTo(r2h, b1h, b1)
    path.lineTo(b2)
    path.bezierCurveTo(b2h, l1h, l1)
    path.lineTo(l2)
    path.bezierCurveTo(l2h, t1h, t1)
  else:
    path.moveTo(t1)
    path.bezierCurveTo(t1h, l2h, l2)
    path.lineTo(l1)
    path.bezierCurveTo(l1h, b2h, b2)
    path.lineTo(b1)
    path.bezierCurveTo(b1h, r2h, r2)
    path.lineTo(r1)
    path.bezierCurveTo(r1h, t2h, t2)
    path.lineTo(t1)

  path.closePath()

proc roundedRect*(
  path: Path, rect: Rect, nw, ne, se, sw: float32, clockwise = true
) {.inline, raises: [].} =
  ## Adds a rounded rectangle.
  ## Clockwise param can be used to subtract a rect from a path when using
  ## even-odd winding rule.
  path.roundedRect(rect.x, rect.y, rect.w, rect.h, nw, ne, se, sw, clockwise)

proc ellipse*(path: Path, cx, cy, rx, ry: float32) {.raises: [], rarely.} =
  ## Adds a ellipse.
  let
    magicX = splineCircleK * rx
    magicY = splineCircleK * ry

  path.moveTo(cx + rx, cy)
  path.bezierCurveTo(cx + rx, cy + magicY, cx + magicX, cy + ry, cx, cy + ry)
  path.bezierCurveTo(cx - magicX, cy + ry, cx - rx, cy + magicY, cx - rx, cy)
  path.bezierCurveTo(cx - rx, cy - magicY, cx - magicX, cy - ry, cx, cy - ry)
  path.bezierCurveTo(cx + magicX, cy - ry, cx + rx, cy - magicY, cx + rx, cy)
  path.closePath()

proc ellipse*(path: Path, center: Vec2, rx, ry: float32) {.inline, raises: [].} =
  ## Adds a ellipse.
  path.ellipse(center.x, center.y, rx, ry)

proc circle*(path: Path, cx, cy, r: float32) {.inline, raises: [].} =
  ## Adds a circle.
  path.ellipse(cx, cy, r, r)

proc circle*(path: Path, circle: Circle) {.inline, raises: [].} =
  ## Adds a circle.
  path.ellipse(circle.pos.x, circle.pos.y, circle.radius, circle.radius)

proc polygon*(
  path: Path, x, y, size: float32, sides: int
) {.raises: [PixieError], rarely.} =
  ## Adds an n-sided regular polygon at (x, y) with the parameter size.
  ## Polygons "face" north.
  if sides <= 2:
    failPixie("Invalid polygon sides value")
  path.moveTo(x + size * sin(0.0), y - size * cos(0.0))
  for side in 1 .. sides - 1:
    path.lineTo(
      x + size * sin(side.float32 * 2.0 * PI / sides.float32),
      y - size * cos(side.float32 * 2.0 * PI / sides.float32)
    )
  path.closePath()

proc polygon*(
  path: Path, pos: Vec2, size: float32, sides: int
) {.inline, raises: [PixieError].} =
  ## Adds a n-sided regular polygon at (x, y) with the parameter size.
  path.polygon(pos.x, pos.y, size, sides)

proc commandsToShapes(
  path: Path, closeSubpaths: bool, pixelScale: float32
): seq[Polygon] {.rarely.} =
  ## Converts SVG-like commands to sequences of vectors.
  var
    start, at: Vec2
    shape: Polygon

  # Some commands use data from the previous command
  var
    prevCommandKind = Move
    prevCtrl, prevCtrl2: Vec2

  let errorMarginSq = pow(pixelErrorMargin / pixelScale, 2)

  proc addSegment(shape: var Polygon, at, to: Vec2) =
    # Don't add any 0 length lines
    if at - to != vec2(0, 0):
      # Don't double up points
      if shape.len == 0 or shape[^1] != at:
        shape.add(at)
      shape.add(to)

  proc addCubic(shape: var Polygon, at, ctrl1, ctrl2, to: Vec2) =
    ## Adds cubic segments to shape.
    proc compute(at, ctrl1, ctrl2, to: Vec2, t: float32): Vec2 {.inline.} =
      let
        t2 = t*t
        t3 = t2*t
      at * (-t3 + 3*t2 - 3*t + 1) +
      ctrl1 * (3*t3 - 6*t2 + 3*t) +
      ctrl2 * (-3*t3 + 3*t2) +
      to * (t3)

    proc computeDeriv(at, ctrl1, ctrl2, to: Vec2, t: float32): Vec2 {.inline.} =
      let t2 = t*t
      at * (-3*t2 + 6*t - 3) +
      ctrl1 * (9*t2 - 12*t + 3) +
      ctrl2 * (-9*t2 + 6*t) +
      to * (3 * t2)

    var
      t: float32       # Where we are at on the curve from [0, 1]
      step = 1.float32 # How far we want to try to move along the curve
      prev = at
      next = compute(at, ctrl1, ctrl2, to, t + step)
      halfway = compute(at, ctrl1, ctrl2, to, t + step / 2)
    while true:
      if step <= epsilon(float32):
        failPixie("Unable to discretize cubic")
      let
        midpoint = (prev + next) / 2
        lineTangent = midpoint - prev
        curveTangent = computeDeriv(at, ctrl1, ctrl2, to, t + step / 2)
        curveTangentScaled = curveTangent.normalize() * lineTangent.length()
        error = (midpoint - halfway).lengthSq
        errorTangent = (lineTangent - curveTangentScaled).lengthSq
      if error + errorTangent > errorMarginSq:
        next = halfway
        halfway = compute(at, ctrl1, ctrl2, to, t + step / 4)
        step /= 2
      else:
        shape.addSegment(prev, next)
        t += step
        if t == 1:
          break
        prev = next
        step = min(step * 2, 1 - t) # Optimistically attempt larger steps
        next = compute(at, ctrl1, ctrl2, to, t + step)
        halfway = compute(at, ctrl1, ctrl2, to, t + step / 2)

  proc addQuadratic(shape: var Polygon, at, ctrl, to: Vec2) =
    ## Adds quadratic segments to shape.
    proc compute(at, ctrl, to: Vec2, t: float32): Vec2 {.inline.} =
      let t2 = t*t
      at * (t2 - 2*t + 1) +
      ctrl * (-2*t2 + 2*t) +
      to * t2

    var
      t: float32       # Where we are at on the curve from [0, 1]
      step = 1.float32 # How far we want to try to move along the curve
      prev = at
      next = compute(at, ctrl, to, t + step)
      halfway = compute(at, ctrl, to, t + step / 2)
      halfStepping = false
    while true:
      if step <= epsilon(float32):
        failPixie("Unable to discretize quadratic")
      let
        midpoint = (prev + next) / 2
        error = (midpoint - halfway).lengthSq
      if error > errorMarginSq:
        next = halfway
        halfway = compute(at, ctrl, to, t + step / 4)
        halfStepping = true
        step /= 2
      else:
        shape.addSegment(prev, next)
        t += step
        if t == 1:
          break
        prev = next
        if halfStepping:
          step = min(step, 1 - t)
        else:
          step = min(step * 2, 1 - t) # Optimistically attempt larger steps
        next = compute(at, ctrl, to, t + step)
        halfway = compute(at, ctrl, to, t + step / 2)

  proc addArc(
    shape: var Polygon,
    at, radii: Vec2,
    rotation: float32,
    large, sweep: bool,
    to: Vec2
  ) {.rarely.} =
    ## Adds arc segments to shape.
    type ArcParams = object
      radii: Vec2
      rotMat: Mat3
      center: Vec2
      theta, delta: float32

    proc endpointToCenterArcParams(
      at, radii: Vec2, rotation: float32, large, sweep: bool, to: Vec2
    ): ArcParams {.rarely.} =
      var
        radii = vec2(abs(radii.x), abs(radii.y))
        radiiSq = vec2(radii.x * radii.x, radii.y * radii.y)

      let
        radians: float32 = rotation / 180 * PI
        d = vec2((at.x - to.x) / 2.0, (at.y - to.y) / 2.0)
        p = vec2(
          cos(radians) * d.x + sin(radians) * d.y,
          -sin(radians) * d.x + cos(radians) * d.y
        )
        pSq = vec2(p.x * p.x, p.y * p.y)

      let cr = pSq.x / radiiSq.x + pSq.y / radiiSq.y
      if cr > 1:
        radii *= sqrt(cr)
        radiiSq = vec2(radii.x * radii.x, radii.y * radii.y)

      let
        dq = radiiSq.x * pSq.y + radiiSq.y * pSq.x
        pq = (radiiSq.x * radiiSq.y - dq) / dq

      var q = sqrt(max(0, pq))
      if large == sweep:
        q = -q

      proc svgAngle(u, v: Vec2): float32 {.rarely.} =
        let
          dot = dot(u, v)
          len = length(u) * length(v)
        result = arccos(clamp(dot / len, -1, 1))
        if (u.x * v.y - u.y * v.x) < 0:
          result = -result

      let
        cp = vec2(q * radii.x * p.y / radii.y, -q * radii.y * p.x / radii.x)
        center = vec2(
          cos(radians) * cp.x - sin(radians) * cp.y + (at.x + to.x) / 2,
          sin(radians) * cp.x + cos(radians) * cp.y + (at.y + to.y) / 2
        )
        theta = svgAngle(vec2(1, 0), vec2((p.x-cp.x) / radii.x, (p.y - cp.y) / radii.y))

      var delta = svgAngle(
          vec2((p.x - cp.x) / radii.x, (p.y - cp.y) / radii.y),
          vec2((-p.x - cp.x) / radii.x, (-p.y - cp.y) / radii.y)
        )
      delta = delta mod (PI * 2)

      if sweep and delta < 0:
        delta += 2 * PI
      elif not sweep and delta > 0:
        delta -= 2 * PI

      # Normalize the delta
      while delta > PI * 2:
        delta -= PI * 2
      while delta < -PI * 2:
        delta += PI * 2

      ArcParams(
        radii: radii,
        rotMat: rotate(radians),
        center: center,
        theta: theta,
        delta: delta
      )

    proc compute(arc: ArcParams, a: float32): Vec2 {.rarely.} =
      result = vec2(cos(a) * arc.radii.x, sin(a) * arc.radii.y)
      result = arc.rotMat * result + arc.center

    let arc = endpointToCenterArcParams(at, radii, rotation, large, sweep, to)

    var
      t: float32       # Where we are at on the curve from [0, 1]
      step = 1.float32 # How far we want to try to move along the curve
      prev = at
    let before = shape.len
    while t != 1:
      if step <= epsilon(float32):
        failPixie("Unable to discretize arc")
      let
        aPrev = arc.theta + arc.delta * t
        a = arc.theta + arc.delta * (t + step)
        next = arc.compute(a)
        halfway = arc.compute(aPrev + (a - aPrev) / 2)
        midpoint = (prev + next) / 2
        error = (midpoint - halfway).lengthSq
      if error > errorMarginSq:
        let
          quarterway = arc.compute(aPrev + (a - aPrev) / 4)
          midpoint = (prev + halfway) / 2
          halfwayError = (midpoint - quarterway).lengthSq
        if halfwayError < errorMarginSq:
          shape.addSegment(prev, halfway)
          prev = halfway
          t += step / 2
          step = min(step / 2, 1 - t) # Assume next steps hould be the same size
        else:
          step = step / 4 # We know a half-step is too big
      else:
        shape.addSegment(prev, next)
        prev = next
        t += step
        step = min(step * 2, 1 - t) # Optimistically attempt larger steps
    # The arc ends where it was told to, not where the angles put it: a few
    # millionths of a pixel off, the next command started from `to` and left
    # a segment that short between them, often pointing back along the arc.
    # A stroke's join then saw two turns about, not the small one there was,
    # and the corner of a rounded rectangle drawn as one path had a seam
    # across its stroke or a miter sticking out of it (found with the Watch
    # faces, 2026-12-21); a closed path ending in an arc was not closed.
    if shape.len > before:
      shape[^1] = to

  var i: int
  while i < path.commands.len:
    let kind = path.commands[i].PathCommandKind
    inc i

    case kind:
    of Move:
      if shape.len > 0:
        if closeSubpaths:
          shape.addSegment(at, start)
        result.add(shape)
        shape = newSeq[Vec2]()
      at.x = path.commands[i + 0]
      at.y = path.commands[i + 1]
      start = at

    of Line:
      let to = vec2(path.commands[i + 0], path.commands[i + 1])
      shape.addSegment(at, to)
      at = to

    of HLine:
      let to = vec2(path.commands[i + 0], at.y)
      shape.addSegment(at, to)
      at = to

    of VLine:
      let to = vec2(at.x, path.commands[i + 0])
      shape.addSegment(at, to)
      at = to

    of Cubic:
      let
        ctrl1 = vec2(path.commands[i + 0], path.commands[i + 1])
        ctrl2 = vec2(path.commands[i + 2], path.commands[i + 3])
        to = vec2(path.commands[i + 4], path.commands[i + 5])
      shape.addCubic(at, ctrl1, ctrl2, to)
      at = to
      prevCtrl2 = ctrl2

    of SCubic:
      let
        ctrl2 = vec2(path.commands[i + 0], path.commands[i + 1])
        to = vec2(path.commands[i + 2], path.commands[i + 3])
      if prevCommandKind in {Cubic, SCubic, RCubic, RSCubic}:
        let ctrl1 = at * 2 - prevCtrl2
        shape.addCubic(at, ctrl1, ctrl2, to)
      else:
        shape.addCubic(at, at, ctrl2, to)
      at = to
      prevCtrl2 = ctrl2

    of Quad:
      let
        ctrl = vec2(path.commands[i + 0], path.commands[i + 1])
        to = vec2(path.commands[i + 2], path.commands[i + 3])
      shape.addQuadratic(at, ctrl, to)
      at = to
      prevCtrl = ctrl

    of TQuad:
      let
        to = vec2(path.commands[i + 0], path.commands[i + 1])
        ctrl =
          if prevCommandKind in {Quad, TQuad, RQuad, RTQuad}:
            at * 2 - prevCtrl
          else:
            at
      shape.addQuadratic(at, ctrl, to)
      at = to
      prevCtrl = ctrl

    of Arc:
      let
        radii = vec2(path.commands[i + 0], path.commands[i + 1])
        rotation = path.commands[i + 2]
        large = path.commands[i + 3] == 1
        sweep = path.commands[i + 4] == 1
        to = vec2(path.commands[i + 5], path.commands[i + 6])
      shape.addArc(at, radii, rotation, large, sweep, to)
      at = to

    of RMove:
      if shape.len > 0:
        result.add(shape)
        shape = newSeq[Vec2]()
      at.x += path.commands[i + 0]
      at.y += path.commands[i + 1]
      start = at

    of RLine:
      let to = vec2(at.x + path.commands[i + 0], at.y + path.commands[i + 1])
      shape.addSegment(at, to)
      at = to

    of RHLine:
      let to = vec2(at.x + path.commands[i + 0], at.y)
      shape.addSegment(at, to)
      at = to

    of RVLine:
      let to = vec2(at.x, at.y + path.commands[i + 0])
      shape.addSegment(at, to)
      at = to

    of RCubic:
      let
        ctrl1 = vec2(at.x + path.commands[i + 0], at.y + path.commands[i + 1])
        ctrl2 = vec2(at.x + path.commands[i + 2], at.y + path.commands[i + 3])
        to = vec2(at.x + path.commands[i + 4], at.y + path.commands[i + 5])
      shape.addCubic(at, ctrl1, ctrl2, to)
      at = to
      prevCtrl2 = ctrl2

    of RSCubic:
      let
        ctrl2 = vec2(at.x + path.commands[i + 0], at.y + path.commands[i + 1])
        to = vec2(at.x + path.commands[i + 2], at.y + path.commands[i + 3])
        ctrl1 =
          if prevCommandKind in {Cubic, SCubic, RCubic, RSCubic}:
            at * 2 - prevCtrl2
          else:
            at
      shape.addCubic(at, ctrl1, ctrl2, to)
      at = to
      prevCtrl2 = ctrl2

    of RQuad:
      let
        ctrl = vec2(at.x + path.commands[i + 0], at.y + path.commands[i + 1])
        to = vec2(at.x + path.commands[i + 2], at.y + path.commands[i + 3])
      shape.addQuadratic(at, ctrl, to)
      at = to
      prevCtrl = ctrl

    of RTQuad:
      let
        to = vec2(at.x + path.commands[i + 0], at.y + path.commands[i + 1])
        ctrl =
          if prevCommandKind in {Quad, TQuad, RQuad, RTQuad}:
            at * 2 - prevCtrl
          else:
            at
      shape.addQuadratic(at, ctrl, to)
      at = to
      prevCtrl = ctrl

    of RArc:
      let
        radii = vec2(path.commands[i + 0], path.commands[i + 1])
        rotation = path.commands[i + 2]
        large = path.commands[i + 3] == 1
        sweep = path.commands[i + 4] == 1
        to = vec2(at.x + path.commands[i + 5], at.y + path.commands[i + 6])
      shape.addArc(at, radii, rotation, large, sweep, to)
      at = to

    of Close:
      if at != start:
        shape.addSegment(at, start)
        at = start
      if shape.len > 0:
        result.add(shape)
        shape = newSeq[Vec2]()

    i += kind.parameterCount()
    prevCommandKind = kind

  if shape.len > 0:
    if closeSubpaths:
      shape.addSegment(at, start)
    result.add(shape)

proc shapesToSegments(
  shapes: seq[Polygon],
  skipHorizontal = true
): seq[(Segment, int16)] =
  ## Converts the shapes into a set of filtered segments with winding value.

  # Quantize the segment to prevent leaks
  template quantizeY(v: Vec2): Vec2 =
    vec2(v.x, v.y.quantize(1 / 256))

  # Room for every edge at once: grown as it filled, a coastline's 13,000
  # edges held the block before beside each new one (163 KB, then 327 KB of
  # an ESP32's memory) and kept what the last growth overshot.
  var edges = 0
  for poly in shapes:
    edges += poly.len
  result = newSeqOfCap[(Segment, int16)](edges)

  for poly in shapes:
    var
      vec1 = poly[^1].quantizeY()
      vec2: Vec2
      segment: Segment
    for i in 0 ..< poly.len:
      vec2 = poly[i].quantizeY()
      if i == 0 and vec1 == vec2:
        continue
      segment = segment(vec1, vec2)
      vec1 = vec2

      if skipHorizontal and segment.at.y == segment.to.y: # Skip horizontal
        continue
      var
        segment = segment
        winding = 1.int16
      if segment.at.y > segment.to.y:
        swap(segment.at, segment.to)
        winding = -1

      result.add((segment, winding))

proc transform(shapes: var seq[Polygon], transform: Mat3) =
  if transform != mat3():
    for shape in shapes.mitems:
      for vec in shape.mitems:
        vec = transform * vec

proc computeBounds(segments: seq[(Segment, int16)]): Rect =
  ## Compute the bounds of the segments.
  var
    xMin = float32.high
    xMax = float32.low
    yMin = float32.high
    yMax = float32.low
  for i, (segment, _) in segments:
    xMin = min(xMin, min(segment.at.x, segment.to.x))
    xMax = max(xMax, max(segment.at.x, segment.to.x))
    yMin = min(yMin, segment.at.y)
    yMax = max(yMax, segment.to.y)

  if xMin.isNaN() or xMax.isNaN() or yMin.isNaN() or yMax.isNaN():
    discard
  else:
    result.x = xMin
    result.y = yMin
    result.w = xMax - xMin
    result.h = yMax - yMin

proc sameCommands*(a, b: Path): bool {.raises: [], rarely.} =
  ## Whether two paths draw the same shape: the same path, or the same
  ## commands. (Where the pen is left for the next command does not matter
  ## to what either draws.)
  if a == b:
    return true
  if a.isNil or b.isNil:
    return false
  if not a.glyphFace.isNil or not b.glyphFace.isNil:
    return a.glyphFace == b.glyphFace and a.glyphRune == b.glyphRune and
      a.glyphSize == b.glyphSize
  a.commands == b.commands

proc computeBounds*(
  path: Path, transform = mat3()
): Rect {.raises: [PixieError], rarely.} =
  ## Compute the bounds of the path.
  var shapes = path.commandsToShapes(true, pixelScale(transform))
  shapes.transform(transform)
  computeBounds(shapes.shapesToSegments(skipHorizontal = false))

proc initPartitionEntry(segment: Segment, winding: int16): PartitionEntry =
  result.segment = segment
  result.winding = winding
  let d = segment.at.x - segment.to.x
  if d == 0:
    result.b = segment.at.x # Leave m = 0, store the x we want in b
  else:
    result.m = (segment.at.y - segment.to.y) / d
    result.b = segment.at.y - result.m * segment.at.x

proc solveX(entry: PartitionEntry, y: float32): float32 {.inline.} =
  if entry.m == 0:
    entry.b
  else:
    (y - entry.b) / entry.m

proc solveY(entry: PartitionEntry, x: float32): float32 {.inline.} =
  entry.m * x + entry.b

proc midpointX(segment: Segment): float32 {.inline.} =
  (segment.at.x + segment.to.x) * 0.5

proc requiresAntiAliasing(segment: Segment): bool {.inline.} =
  ## Returns true if the segment requires antialiasing.

  template hasFractional(v: float32): bool =
    v - trunc(v) != 0

  if segment.at.x != segment.to.x or
    segment.at.x.hasFractional() or # at.x and to.x are the same
    segment.at.y.hasFractional() or
    segment.to.y.hasFractional():
    # AA is required if all segments are not vertical or have fractional > 0
    return true

proc requiresAntiAliasing(entries: var seq[PartitionEntry]): bool =
  ## Returns true if the fill requires antialiasing.
  for entry in entries:
    if entry.segment.requiresAntiAliasing:
      return true

proc partitionSegments(
  segments: seq[(Segment, int16)], top, height: int
): seq[Partition] =
  ## Puts segments into the height partitions they intersect with.
  let
    maxPartitions = max(1, height div 4).uint32
    numPartitions = min(maxPartitions, max(1, segments.len div 2).uint32)

  result.setLen(numPartitions)

  let
    startY = top.uint32
    partitionHeight = height.uint32 div numPartitions

  # Set the bottom values for the partitions (y value where this partition ends)
  result[0].top = top
  result[0].bottom = top + partitionHeight.int
  for i in 1 ..< result.len:
    result[i].top = result[i - 1].bottom
    result[i].bottom = result[i - 1].bottom + partitionHeight.int

  # Ensure the final partition goes to the actual bottom
  # This is needed since the final partition includes
  # height - (height div numPartitions) * numPartitions
  result[^1].bottom = top + height

  if numPartitions == 1:
    result[0].entries = newSeq[PartitionEntry](segments.len)
    for i, (segment, winding) in segments:
      result[0].entries[i] = initPartitionEntry(segment, winding)
  else:
    iterator partitionRange(
      segment: Segment,
      numPartitions, startY, partitionHeight: uint32
    ): uint32 =
      var
        atPartition = max(0, segment.at.y - startY.float32).uint32
        toPartition = max(0, segment.to.y - startY.float32).uint32
      atPartition = atPartition div partitionHeight
      toPartition = toPartition div partitionHeight
      atPartition = min(atPartition, numPartitions - 1)
      toPartition = min(toPartition, numPartitions - 1)
      for partitionIndex in atPartition .. toPartition:
        yield partitionIndex

    var entryCounts = newSeq[int](numPartitions)
    for (segment, _) in segments:
      for partitionIndex in segment.partitionRange(
        numPartitions, startY, partitionHeight
      ):
        inc entryCounts[partitionIndex]

    for partitionIndex, entryCounts in entryCounts:
      result[partitionIndex].entries.setLen(entryCounts)

    # Each edge's entry made as it is handed out, not all of them in a seq
    # first: that seq was a third of what a large fill held at its peak (28
    # bytes an edge, beside the edges and the partitions' own copies).
    var indexes = newSeq[int](numPartitions)
    for (segment, winding) in segments:
      let entry = initPartitionEntry(segment, winding)
      for partitionIndex in segment.partitionRange(
        numPartitions, startY, partitionHeight
      ):
        result[partitionIndex].entries[indexes[partitionIndex]] = entry
        inc indexes[partitionIndex]

  for partition in result.mitems:
    partition.requiresAntiAliasing = requiresAntiAliasing(partition.entries)

    # Clip the entries to the parition bounds
    let
      top = partition.top.float32
      bottom = partition.bottom.float32
      topLine = line(vec2(0, top), vec2(1000, top))
      bottomLine = line(vec2(0, bottom), vec2(1000, bottom))
    for entry in partition.entries.mitems:
      if entry.segment.at.y <= top and entry.segment.to.y >= bottom:
        var at: Vec2
        discard intersects(entry.segment, topLine, at)
        entry.segment.at = at
        discard intersects(entry.segment, bottomLine, at)
        entry.segment.to = at

    if partition.entries.len == 2:
      let
        entry0 = partition.entries[0].segment
        entry1 = partition.entries[1].segment
      var at: Vec2
      if not intersectsInside(entry0, entry1, at):
        if entry0.at.y <= top and entry0.to.y >= bottom and
          entry1.at.y <= top and entry1.to.y >= bottom:
          # These two segments do not intersect and span the partition
          partition.twoNonintersectingSpanningSegments = true
          # Ensure entry[0] is on the left
          if entry0.midpointX > entry1.midpointX:
            swap partition.entries[1], partition.entries[0]

proc maxEntryCount(partitions: var seq[Partition]): int =
  for i in 0 ..< partitions.len:
    result = max(result, partitions[i].entries.len)

proc fixed32(f: float32): Fixed32 {.inline.} =
  Fixed32(f * 256)

proc integer(p: Fixed32): int {.inline.} =
  p div 256

proc trunc(p: Fixed32): Fixed32 {.inline.} =
  (p div 256) * 256

proc sortHits(hits: var seq[(Fixed32, int16)], len: int) {.inline.} =
  ## Insertion sort
  for i in 1 ..< len:
    var
      j = i - 1
      k = i
    while j >= 0 and hits[j][0] > hits[k][0]:
      swap(hits[j + 1], hits[j])
      dec j
      dec k

proc shouldFill(
  windingRule: WindingRule, count: int
): bool {.inline.} =
  ## Should we fill based on the current winding rule and count?
  case windingRule:
  of NonZero:
    count != 0
  of EvenOdd:
    count mod 2 != 0

iterator walk(
  hits: seq[(Fixed32, int16)],
  numHits: int,
  windingRule: WindingRule,
  y: int,
  width: int
): (Fixed32, Fixed32, int) =
  var
    i, count: int
    prevAt: Fixed32
  while i < numHits:
    let (at, winding) = hits[i]
    if at > 0:
      if shouldFill(windingRule, count):
        if i < numHits - 1:
          # Look ahead to see if the next hit is in the same spot as this hit.
          # If it is, see if this hit and the next hit's windings cancel out.
          # If they do, skip the hits. It will be yielded later in a
          # larger chunk.
          let (nextAt, nextWinding) = hits[i + 1]
          if nextAt == at and winding + nextWinding == 0:
            i += 2
            continue
          # Shortcut: we only care about when we stop filling (or the last hit).
          # If we continue filling, move to next hit.
          if windingRule == NonZero and count + winding != 0:
            count += winding
            inc i
            continue
        yield (prevAt, at, count)
      prevAt = at
    count += winding
    inc i

  when defined(pixieLeakCheck):
    if prevAt != width.float32.fixed32 and count != 0:
      echo "Leak detected: ", count, " @ (", prevAt, ", ", y, ")"

iterator walkInteger(
  hits: seq[(int32, int16)],
  numHits: int,
  windingRule: WindingRule,
  y, width: int
): (int, int) =
  for (prevAt, at, count) in hits.walk(numHits, windingRule, y, width):
    let
      fillStart = prevAt.integer
      fillLen = at.integer - fillStart
    if fillLen <= 0:
      continue
    yield (fillStart, fillLen)

proc computeCoverage(
  coverages: ptr UncheckedArray[uint8],
  hits: var seq[(Fixed32, int16)],
  numHits: var int,
  width: int,
  y, startX: int,
  partitions: var seq[Partition],
  partitionIndex: int,
  entryIndices: seq[int],
  numEntryIndices: int,
  windingRule: WindingRule
) {.inline.} =
  let
    aa = partitions[partitionIndex].requiresAntiAliasing
    quality = if aa: 5 else: 1 # Must divide 255 cleanly (1, 3, 5, 15, 17, 51, 85)
    sampleCoverage = (255 div quality).uint8
    offset = 1 / quality.float32
    initialOffset = offset / 2 + epsilon

  var yLine = y.float32 + initialOffset - offset
  for m in 0 ..< quality:
    yLine += offset
    numHits = 0
    for i in 0 ..< numEntryIndices:
      let
        entryIndex = entryIndices[i]
        entry = partitions[partitionIndex].entries[entryIndex].addr
      if entry.segment.at.y <= yLine and entry.segment.to.y >= yLine:
        let x =
          if entry.m == 0:
            entry.b
          else:
            (yLine - entry.b) / entry.m

        hits[numHits] = (min(x, width.float32).fixed32, entry.winding)
        inc numHits

    if numHits > 0:
      sortHits(hits, numHits)

    if aa:
      for (prevAt, at, count) in hits.walk(numHits, windingRule, y, width):
        var fillStart = prevAt.integer

        let
          pixelCrossed = at.integer != prevAt.integer
          leftCover =
            if pixelCrossed:
              prevAt.trunc + 1.0.fixed32 - prevAt
            else:
              at - prevAt
        if leftCover != 0:
          inc fillStart
          coverages[prevAt.integer - startX] +=
            (leftCover * sampleCoverage.int32).integer.uint8

        if pixelCrossed:
          let rightCover = at - at.trunc
          if rightCover > 0:
            coverages[at.integer - startX] +=
              (rightCover * sampleCoverage.int32).integer.uint8

        let fillLen = at.integer - fillStart
        if fillLen > 0:
          var i = fillStart
          when allowSimd:
            when defined(amd64):
              let sampleCoverageVec = mm_set1_epi8(sampleCoverage)
              for _ in 0 ..< fillLen div 16:
                var coverageVec = mm_loadu_si128(coverages[i - startX].addr)
                coverageVec = mm_add_epi8(coverageVec, sampleCoverageVec)
                mm_storeu_si128(coverages[i - startX].addr, coverageVec)
                i += 16
            elif defined(arm64):
              let sampleCoverageVec = vmovq_n_u8(sampleCoverage)
              for _ in 0 ..< fillLen div 16:
                var coverageVec = vld1q_u8(coverages[i - startX].addr)
                coverageVec = vaddq_u8(coverageVec, sampleCoverageVec)
                vst1q_u8(coverages[i - startX].addr, coverageVec)
                i += 16
          for j in i ..< fillStart + fillLen:
            coverages[j - startX] += sampleCoverage

proc fillGrey(image: Image, luma: uint8, start, len: int) =
  ## A solid span of a grey image: one memset in luma, dithered in 4 bits.
  if image.format == pfGray4: image.fillGray4(luma, start, len)
  else: fillUnsafe8(image.data8, luma, start, len)

proc clearUnsafe(image: Image, startX, startY, toX, toY: int) =
  ## Clears data from [start, to).
  if startX == image.width or startY == image.height:
    return
  if image.isContiguous:
    let
      start = image.dataIndex(startX, startY)
      len = image.dataIndex(toX, toY) - start
    if image.format == pfRgb565:
      fillUnsafe16(image.data16, 0, start, len)
    elif image.format >= pfGray8:
      image.fillGrey(0, start, len)
    else:
      fillUnsafe(image.data, rgbx(0, 0, 0, 0), start, len)
    return
  # A view: [start, to) wraps row by row inside the view, never into the
  # owner's pixels beside it.
  var y = startY
  var x = startX
  while y < toY or (y == toY and x < toX):
    let rowEnd = if y == toY: toX else: image.width
    if rowEnd > x:
      let start = image.dataIndex(x, y)
      if image.format == pfRgb565:
        fillUnsafe16(image.data16, 0, start, rowEnd - x)
      elif image.format >= pfGray8:
        image.fillGrey(0, start, rowEnd - x)
      else:
        fillUnsafe(image.data, rgbx(0, 0, 0, 0), start, rowEnd - x)
    x = 0
    inc y

type Blend565 = ref object
  ## What a 565 pixel becomes under one translucent colour blended normally,
  ## `rgbxToRgb565(blendNormal(rgb565ToRgbx(pixel), rgbx))`, a channel at a
  ## time: the blend and the pack each take a channel by itself, so that is
  ## three lookups by the pixel's own bits, ored. A pixel was the expansion,
  ## three multiplies and divides and the pack, 0.35 us of an ESP32-S3: a
  ## translucent sheet over a 480 px panel was 80 ms (2027-01-02).
  color: uint32 # the colour they are for, its four bytes; 0 for none (an alpha of 0 never asks)
  r, b: array[32, uint16]
  g: array[64, uint16]

var blend565 {.threadvar.}: Blend565 # one colour's: a fill asks a row at a time

proc blend565Tables(rgbx: ColorRGBX) {.rarely.} =
  ## `blend565`, for `rgbx`.
  if blend565.isNil:
    new blend565
  let t {.cursor.} = blend565
  for v in 0'u16 .. 31:
    t.r[v] = rgbxToRgb565(blendNormal(rgb565ToRgbx(v shl 11), rgbx)) and 0xF800
    t.b[v] = rgbxToRgb565(blendNormal(rgb565ToRgbx(v), rgbx)) and 0x001F
  for v in 0'u16 .. 63:
    t.g[v] = rgbxToRgb565(blendNormal(rgb565ToRgbx(v shl 5), rgbx)) and 0x07E0
  t.color = cast[uint32](rgbx)

template blended565(t: Blend565, pixel: uint16): uint16 =
  t.r[pixel shr 11] or t.g[(pixel shr 5) and 63] or t.b[pixel and 31]

proc blendTables565(rgbx: ColorRGBX, pixels: int): Blend565 {.inline.} =
  ## The tables for a translucent `rgbx` (an alpha from 1 to 254) about to
  ## blend `pixels` pixels; nil where making them is more than the pixels
  ## are (128 blends: a short run in a colour not the last one's).
  result = blend565
  if result.isNil or result.color != cast[uint32](rgbx):
    if pixels < 64:
      return nil
    blend565Tables(rgbx)
    result = blend565

template fillCoverageNarrowBody(
  image: Image,
  rgbx: ColorRGBX,
  startX, y: int,
  coverages: openArray[uint8],
  blendMode: BlendMode,
  data16: untyped,
  rgbxToRgb565, rgb565ToRgbx: untyped
) =
  ## `fillCoverage` for a narrow destination (565, grey). The source colour
  ## is scaled by the antialiasing coverage exactly as for RGBX — coverage
  ## lives in the source alpha, which is why AA survives a destination
  ## without one — and the backdrop is expanded to 8 bits, blended, and
  ## packed again per pixel. `data16` and the two converters name the
  ## format's buffer and its pack/unpack pair. A fully covered pixel of an
  ## opaque fill — the inside of every shape on a scanline that needs
  ## antialiasing — is the colour itself, stored packed once.
  var idx = image.dataIndex(startX, y)
  let packed = rgbxToRgb565(rgbx)
  case blendMode:
  of OverwriteBlend:
    for i in 0 ..< coverages.len:
      let coverage = coverages[i]
      if coverage == 255:
        data16[idx] = packed
      elif coverage != 0:
        data16[idx] = rgbxToRgb565(rgbx * coverage)
      inc idx
  of NormalBlend:
    let
      opaque = rgbx.a == 255
      # A translucent shape's inside, from its mask: whole coverage, so the
      # colour itself over the pixel.
      tables {.cursor.} = (if opaque or rgbx.a == 0: Blend565(nil) else: blendTables565(rgbx, coverages.len))
    for i in 0 ..< coverages.len:
      let coverage = coverages[i]
      if coverage == 255 and opaque:
        data16[idx] = packed
      elif coverage == 255 and not tables.isNil:
        data16[idx] = tables.blended565(data16[idx])
      elif coverage != 0:
        data16[idx] = rgbxToRgb565(
          blendNormal(rgb565ToRgbx(data16[idx]), rgbx * coverage))
      inc idx
  of MaskBlend:
    # A full pixel of an opaque mask leaves the pixel; a translucent mask
    # scales it there too (upstream pixie 5348cdb).
    let opaque = rgbx.a == 255
    for i in 0 ..< coverages.len:
      let coverage = coverages[i]
      if coverage != 255 or not opaque:
        data16[idx] = rgbxToRgb565(
          blendMask(rgb565ToRgbx(data16[idx]), rgbx * coverage))
      inc idx
    image.clearUnsafe(0, y, startX, y)
    image.clearUnsafe(startX + coverages.len, y, image.width, y)
  else:
    let blender = blendMode.blender()
    for i in 0 ..< coverages.len:
      let coverage = coverages[i]
      if coverage != 0:
        data16[idx] = rgbxToRgb565(
          blender(rgb565ToRgbx(data16[idx]), rgbx * coverage))
      inc idx

proc fillCoverage565(
  image: Image, rgbx: ColorRGBX, startX, y: int, coverages: openArray[uint8], blendMode: BlendMode
) =
  let data = image.data16
  image.fillCoverageNarrowBody(rgbx, startX, y, coverages, blendMode, data, rgbxToRgb565, rgb565ToRgbx)

proc fillCoverageGrey(
  image: Image, rgbx: ColorRGBX, startX, y: int, coverages: openArray[uint8], blendMode: BlendMode
) =
  ## `fillCoverage` for both grey destinations, 8-bit and 4-bit: one loop,
  ## the blend through `blender`, a fully covered solid pixel stored at once.
  let
    luma = rgbxToGray8(rgbx)
    blender = blendMode.blender()
    masking = blendMode == MaskBlend
    normal = blendMode == NormalBlend
    solid = blendMode == OverwriteBlend or (normal and rgbx.a == 255)
    # Only an opaque mask leaves a fully covered pixel as it is.
    keeps = masking and rgbx.a == 255
  image.greyRowStore(image.dataIndex(startX, y)):
    for i in 0 ..< coverages.len:
      let coverage = coverages[i]
      if coverage == 255 and (solid or keeps):
        if solid: store(luma) # a full mask leaves the pixel as it is
      elif coverage != 0 and normal:
        store(rgbxToGray8(blendNormal(backdrop(), rgbx * coverage)))
      elif coverage != 0 or masking:
        store(rgbxToGray8(blender(backdrop(), rgbx * coverage)))
      step()
  if masking:
    image.clearUnsafe(0, y, startX, y)
    image.clearUnsafe(startX + coverages.len, y, image.width, y)

proc blendLineCoverageOverwrite(
  line: ptr UncheckedArray[ColorRGBX],
  coverages: ptr UncheckedArray[uint8],
  rgbx: ColorRGBX,
  len: int
 ) {.hasSimd.} =
  for i in 0 ..< len:
    let coverage = coverages[i]
    if coverage != 0:
      line[i] = rgbx * coverage

proc blendLineCoverageNormal(
  line: ptr UncheckedArray[ColorRGBX],
  coverages: ptr UncheckedArray[uint8],
  rgbx: ColorRGBX,
  len: int
) {.hasSimd.} =
  for i in 0 ..< len:
    let coverage = coverages[i]
    if coverage == 0:
      discard
    else:
      line[i] = blendNormal(line[i], rgbx * coverage)

proc blendLineCoverageMask(
  line: ptr UncheckedArray[ColorRGBX],
  coverages: ptr UncheckedArray[uint8],
  rgbx: ColorRGBX,
  len: int
) {.hasSimd.} =
  for i in 0 ..< len:
    let coverage = coverages[i]
    if coverage == 255 and rgbx.a == 255:
      discard
    else:
      line[i] = blendMask(line[i], rgbx * coverage)

proc fillCoverage(
  image: Image,
  rgbx: ColorRGBX,
  startX, y: int,
  coverages: openArray[uint8],
  blendMode: BlendMode
) =
  if image.format == pfRgb565:
    image.fillCoverage565(rgbx, startX, y, coverages, blendMode)
    return
  if image.format >= pfGray8:
    image.fillCoverageGrey(rgbx, startX, y, coverages, blendMode)
    return

  var
    x = startX
    dataIndex = image.dataIndex(x, y)

  case blendMode:
  of OverwriteBlend:
    blendLineCoverageOverwrite(
      image.getUncheckedArray(startX, y),
      cast[ptr UncheckedArray[uint8]](coverages[0].unsafeAddr),
      rgbx,
      coverages.len
    )

  of NormalBlend:
    blendLineCoverageNormal(
      image.getUncheckedArray(startX, y),
      cast[ptr UncheckedArray[uint8]](coverages[0].unsafeAddr),
      rgbx,
      coverages.len
    )

  of MaskBlend:
    {.linearScanEnd.}
    blendLineCoverageMask(
      image.getUncheckedArray(startX, y),
      cast[ptr UncheckedArray[uint8]](coverages[0].unsafeAddr),
      rgbx,
      coverages.len
    )

    image.clearUnsafe(0, y, startX, y)
    image.clearUnsafe(startX + coverages.len, y, image.width, y)

  else:
    let blender = blendMode.blender()
    for x in x ..< startX + coverages.len:
      let coverage = coverages[x - startX]
      if coverage != 0:
        let backdrop = image.data[dataIndex]
        image.data[dataIndex] = blender(backdrop, rgbx * coverage)
      inc dataIndex

proc blendLineNormal(
  line: ptr UncheckedArray[ColorRGBX], rgbx: ColorRGBX, len: int
) {.hasSimd.} =
  for i in 0 ..< len:
    line[i] = blendNormal(line[i], rgbx)

proc blendLineMask(
  line: ptr UncheckedArray[ColorRGBX], rgbx: ColorRGBX, len: int
) {.hasSimd.} =
  for i in 0 ..< len:
    line[i] = blendMask(line[i], rgbx)

template fillHitsNarrowBody(
  image: Image,
  rgbx: ColorRGBX,
  startX, y: int,
  hits: seq[(Fixed32, int16)],
  numHits: int,
  windingRule: WindingRule,
  blendMode: BlendMode,
  maskClears: bool,
  data16: untyped,
  rgbxToRgb565, rgb565ToRgbx, fillUnsafe16: untyped
) =
  ## `fillHits` for a narrow destination (565, grey): the same span walk,
  ## with the solid spans stored packed and the blended ones done per pixel
  ## at 8 bits.
  let packed = rgbxToRgb565(rgbx)
  case blendMode:
  of OverwriteBlend:
    for (start, len) in hits.walkInteger(numHits, windingRule, y, image.width):
      fillUnsafe16(data16, packed, image.dataIndex(start, y), len)

  of NormalBlend:
    for (start, len) in hits.walkInteger(numHits, windingRule, y, image.width):
      if rgbx.a == 255:
        fillUnsafe16(data16, packed, image.dataIndex(start, y), len)
      else:
        var idx = image.dataIndex(start, y)
        let tables {.cursor.} = (if rgbx.a == 0: Blend565(nil) else: blendTables565(rgbx, len))
        if not tables.isNil:
          for _ in 0 ..< len:
            data16[idx] = tables.blended565(data16[idx])
            inc idx
        else:
          for _ in 0 ..< len:
            data16[idx] = rgbxToRgb565(blendNormal(rgb565ToRgbx(data16[idx]), rgbx))
            inc idx

  of MaskBlend:
    var filledTo = startX
    for (start, len) in hits.walkInteger(numHits, windingRule, y, image.width):
      if maskClears:
        let gapBetween = start - filledTo
        if gapBetween > 0:
          fillUnsafe16(data16, 0, image.dataIndex(filledTo, y), gapBetween)
      if rgbx.a != 255:
        var idx = image.dataIndex(start, y)
        for _ in 0 ..< len:
          data16[idx] = rgbxToRgb565(blendMask(rgb565ToRgbx(data16[idx]), rgbx))
          inc idx
      filledTo = start + len
    if maskClears:
      image.clearUnsafe(0, y, startX, y)
      image.clearUnsafe(filledTo, y, image.width, y)

  else:
    let blender = blendMode.blender()
    for (start, len) in hits.walkInteger(numHits, windingRule, y, image.width):
      var idx = image.dataIndex(start, y)
      for _ in 0 ..< len:
        data16[idx] = rgbxToRgb565(blender(rgb565ToRgbx(data16[idx]), rgbx))
        inc idx

proc fillHits565(
  image: Image, rgbx: ColorRGBX, startX, y: int, hits: seq[(Fixed32, int16)], numHits: int,
  windingRule: WindingRule, blendMode: BlendMode, maskClears: bool
) =
  let data = image.data16
  image.fillHitsNarrowBody(rgbx, startX, y, hits, numHits, windingRule, blendMode, maskClears,
    data, rgbxToRgb565, rgb565ToRgbx, fillUnsafe16)

proc blendSpanGrey(image: Image, rgbx: ColorRGBX, blendMode: BlendMode, x, y, len: int) =
  ## `len` pixels of `rgbx` blended onto a grey row. Blended normally, what
  ## a pixel becomes depends on its grey alone: a long span looks the
  ## answers up (sixteen for a 4-bit row, 256 for an 8-bit one).
  if blendMode == NormalBlend:
    if image.format == pfGray4 and len > 16:
      var lumas: array[16, uint8]
      for level in 0'u8 .. 15'u8:
        lumas[level] = rgbxToGray8(blendNormal(gray4ToRgbx(level), rgbx))
      image.greyRowStore(image.dataIndex(x, y)):
        for _ in 0 ..< len:
          store(lumas[gray4Level(data, idx)])
          step()
    elif image.format == pfGray8 and len > 512:
      var lumas: array[256, uint8]
      for luma in 0 .. 255:
        lumas[luma] = rgbxToGray8(blendNormal(gray8ToRgbx(luma.uint8), rgbx))
      let data = image.data8
      for i in image.dataIndex(x, y) ..< image.dataIndex(x, y) + len:
        data[i] = lumas[data[i]]
    else:
      image.greyRowStore(image.dataIndex(x, y)):
        for _ in 0 ..< len:
          store(rgbxToGray8(blendNormal(backdrop(), rgbx)))
          step()
    return
  let blender = blendMode.blender()
  image.greyRowStore(image.dataIndex(x, y)):
    for _ in 0 ..< len:
      store(rgbxToGray8(blender(backdrop(), rgbx)))
      step()

proc fillHitsGrey(
  image: Image, rgbx: ColorRGBX, startX, y: int, hits: seq[(Fixed32, int16)], numHits: int,
  windingRule: WindingRule, blendMode: BlendMode, maskClears: bool
) =
  ## `fillHits` for both grey destinations: solid spans through `fillGrey`,
  ## blended ones per pixel at 8 bits.
  let luma = rgbxToGray8(rgbx)
  if blendMode == MaskBlend:
    var filledTo = startX
    for (start, len) in hits.walkInteger(numHits, windingRule, y, image.width):
      if maskClears and start > filledTo:
        image.fillGrey(0, image.dataIndex(filledTo, y), start - filledTo)
      if rgbx.a != 255:
        image.blendSpanGrey(rgbx, MaskBlend, start, y, len)
      filledTo = start + len
    if maskClears:
      image.clearUnsafe(0, y, startX, y)
      image.clearUnsafe(filledTo, y, image.width, y)
    return
  let solid = blendMode == OverwriteBlend or (blendMode == NormalBlend and rgbx.a == 255)
  for (start, len) in hits.walkInteger(numHits, windingRule, y, image.width):
    if solid:
      image.fillGrey(luma, image.dataIndex(start, y), len)
    else:
      image.blendSpanGrey(rgbx, blendMode, start, y, len)

proc fillHits(
  image: Image,
  rgbx: ColorRGBX,
  startX, y: int,
  hits: seq[(Fixed32, int16)],
  numHits: int,
  windingRule: WindingRule,
  blendMode: BlendMode,
  maskClears = true
) =
  if image.format == pfRgb565:
    image.fillHits565(
      rgbx, startX, y, hits, numHits, windingRule, blendMode, maskClears)
    return
  if image.format >= pfGray8:
    image.fillHitsGrey(
      rgbx, startX, y, hits, numHits, windingRule, blendMode, maskClears)
    return

  case blendMode:
  of OverwriteBlend:
    for (start, len) in hits.walkInteger(numHits, windingRule, y, image.width):
      fillUnsafe(image.data, rgbx, image.dataIndex(start, y), len)

  of NormalBlend:
    for (start, len) in hits.walkInteger(numHits, windingRule, y, image.width):
      if rgbx.a == 255:
        fillUnsafe(image.data, rgbx, image.dataIndex(start, y), len)
      else:
        blendLineNormal(image.getUncheckedArray(start, y), rgbx, len)

  of MaskBlend:
    {.linearScanEnd.}
    var filledTo = startX
    for (start, len) in hits.walkInteger(numHits, windingRule, y, image.width):
      if maskClears: # Clear any gap between this fill and the previous fill
        let gapBetween = start - filledTo
        if gapBetween > 0:
          fillUnsafe(
            image.data,
            rgbx(0, 0, 0, 0),
            image.dataIndex(filledTo, y),
            gapBetween
          )
      block: # Handle this fill
        if rgbx.a != 255:
          blendLineMask(image.getUncheckedArray(start, y), rgbx, len)
        filledTo = start + len

    if maskClears:
      image.clearUnsafe(0, y, startX, y)
      image.clearUnsafe(filledTo, y, image.width, y)

  else:
    let blender = blendMode.blender()
    for (start, len) in hits.walkInteger(numHits, windingRule, y, image.width):
      var dataIndex = image.dataIndex(start, y)
      for _ in 0 ..< len:
        let backdrop = image.data[dataIndex]
        image.data[dataIndex] = blender(backdrop, rgbx)
        inc dataIndex

var rowsFast*, rowsTrap*, rowsAA*, rowsNoAA*, entriesAA*, pixelsAA*, edgePixels*: int
when defined(testing):
  var fillOccupiedPeak* {.threadvar.}: int
    ## The most memory in use at any fill, with its segments and partitions:
    ## where a long text's single path peaked. For tests, which cannot ask
    ## the allocator for a high-water mark of what was live.

template storeEdge(image: Image, index: int, color: ColorRGBX) =
  ## An antialiased edge pixel of a solid fill, stored as `fillCoverage`
  ## stores one: undithered on a dithered 565 canvas, whose dither is for
  ## what a picture or a gradient paints. A shape's first fill and its fill
  ## from kept coverage (`blitMask`) are then the same pixels; the edges of
  ## rows that took this shortcut were dithered and the others not.
  if image.format == pfRgb565:
    image.data16[index] = rgbxToRgb565(color)
  else:
    image.setPixel(index, color)

proc fillShapes(
  image: Image,
  shapes: seq[Polygon],
  color: SomeColor,
  windingRule: WindingRule,
  blendMode: BlendMode
) =
  template hasCoverage(area: float32): bool =
    # Whether an edge pixel is covered at all, apart from the paint's alpha
    # (a transparent overwrite, `clearRect`, still clears what it covers),
    # rounded as the source's conversion rounds on this backend. From
    # upstream pixie (a70a34b).
    when allowSimd and defined(amd64):
      mm_cvtss_si32(mm_set_ss(area * 255)) != 0
    else:
      round(area * 255) != 0

  # Figure out the total bounds of all the shapes,
  # rasterize only within the total bounds
  let
    rgbx = color.asRgbx()
    # A mask clears what it does not cover; every other blend leaves it.
    clearsUncovered = blendMode == MaskBlend
    segments = shapes.shapesToSegments()
    bounds = computeBounds(segments).snapToPixels()
    startX = max(0, bounds.x.int)
    startY = clamp(bounds.y.int, 0, image.height)
    pathWidth =
      if startX < image.width:
        min(bounds.w.int, image.width - startX)
      else:
        0
    pathHeight = clamp((bounds.y + bounds.h).int, 0, image.height)

  if pathWidth == 0:
    if blendMode == MaskBlend:
      # A mask wholly beside the image still masks: without this the mask
      # before it survived and a clip off the canvas clipped nothing
      # (upstream pixie bb0d51d).
      image.clearUnsafe(0, 0, 0, image.height)
    return

  if pathWidth < 0:
    failPixie("Path int overflow detected")

  var
    partitions = partitionSegments(segments, startY, pathHeight - startY)
    partitionIndex: int
    entryIndices = newSeq[int](partitions.maxEntryCount)
    numEntryIndices: int
    trapezoidSegments = newSeq[Segment](entryIndices.len)
    coverages = newSeq[uint8](pathWidth)
    hits = newSeq[(Fixed32, int16)](entryIndices.len)
    numHits: int

  when defined(testing):
    fillOccupiedPeak = max(fillOccupiedPeak, getOccupiedMem())

  var y = startY
  while y < pathHeight:
    breathe()
    if y >= partitions[partitionIndex].bottom:
      inc partitionIndex

    let
      partition = partitions[partitionIndex].addr
      partitionTop = partition.top
      partitionBottom = partition.bottom
      partitionHeight = partitionBottom - partitionTop
    if partitionHeight == 0:
      continue

    if partition.twoNonintersectingSpanningSegments:
      if not partition.requiresAntiAliasing:
        # No AA required, must be 2 vertical pixel-aligned lines
        let
          left = partition.entries[0].segment.at.x.int
          right = partition.entries[1].segment.at.x.int
          minX = left.clamp(0, image.width)
          maxX = right.clamp(0, image.width)
          skipBlending =
            blendMode == OverwriteBlend or
            (blendMode == NormalBlend and rgbx.a == 255)
        if skipBlending and minX == 0 and maxX == image.width:
          if image.isContiguous:
            # We can be greedy, just do one big mult-row fill
            let
              start = image.dataIndex(0, y)
              len = image.dataIndex(0, y + partitionHeight) - start
            if image.format == pfRgb565:
              fillUnsafe16(image.data16, rgbxToRgb565(rgbx), start, len)
            elif image.format >= pfGray8:
              image.fillGrey(rgbxToGray8(rgbx), start, len)
            else:
              fillUnsafe(image.data, rgbx, start, len)
          else:
            # A view: its rows are not back to back in the buffer, so one
            # flat run would spill into the owner's pixels beside it.
            for r in 0 ..< partitionHeight:
              let start = image.dataIndex(0, y + r)
              if image.format == pfRgb565:
                fillUnsafe16(image.data16, rgbxToRgb565(rgbx), start, image.width)
              elif image.format >= pfGray8:
                image.fillGrey(rgbxToGray8(rgbx), start, image.width)
              else:
                fillUnsafe(image.data, rgbx, start, image.width)
        else:
          for r in 0 ..< partitionHeight:
            hits[0] = (cast[Fixed32](minX * 256), 1.int16)
            hits[1] = (cast[Fixed32](maxX * 256), -1.int16)
            image.fillHits(rgbx, 0, y + r, hits, 2, NonZero, blendMode)

        y += partitionHeight
        rowsFast += partitionHeight
        continue

    let
      scanTop = y.float32
      scanBottom = (y + 1).float32

    var allEntriesInScanlineSpanIt = true
    numEntryIndices = 0
    if partition.twoNonintersectingSpanningSegments:
      numEntryIndices = 2
      entryIndices[0] = 0
      entryIndices[1] = 1
    else:
      for i in 0 ..< partition.entries.len:
        if partition.entries[i].segment.to.y <= scanTop or
          partition.entries[i].segment.at.y >= scanBottom:
          continue
        if partition.entries[i].segment.at.y > scanTop or
          partition.entries[i].segment.to.y < scanBottom:
          allEntriesInScanlineSpanIt = false
        entryIndices[numEntryIndices] = i
        inc numEntryIndices

    if allEntriesInScanlineSpanIt and numEntryIndices mod 2 == 0:
      for i in 0 ..< numEntryIndices:
        let index = entryIndices[i]
        trapezoidSegments[index].at.y = scanTop
        trapezoidSegments[index].to.y = scanBottom
        trapezoidSegments[index].at.x =
          partition.entries[index].solveX(scanTop)
        trapezoidSegments[index].to.x =
          partition.entries[index].solveX(scanBottom)

      # Sort the segments by midpoint. If they intersect this will be wrong
      # but it will get caught when we check partial coverage overlap and we
      # won't take the shortcut.

      var noEntriesInScanlineOverlap = true

      for i in 1 ..< numEntryIndices:
        var
          j = i - 1
          k = i
        while j >= 0 and
          trapezoidSegments[entryIndices[j]].midpointX >
          trapezoidSegments[entryIndices[k]].midpointX:
          swap(entryIndices[j + 1], entryIndices[j])
          dec j
          dec k

      # Only take this shortcut if the partial coverage areas on the
      # left and the right do not overlap
      for i in 0 ..< numEntryIndices - 1:
        let
          left = trapezoidSegments[entryIndices[i]]
          right = trapezoidSegments[entryIndices[i + 1]]
          leftMaxX = max(left.at.x, left.to.x)
          rightMinX = min(right.at.x, right.to.x)
        if leftMaxX.ceil.int > rightMinX.int:
          noEntriesInScanlineOverlap = false
          break

      if noEntriesInScanlineOverlap:
        # Confirm the pairs of points represent simple fills between them
        var
          onlySimpleFillPairs = true
          i, windingCount: int
        while i < numEntryIndices:
          windingCount += partition.entries[entryIndices[i]].winding
          if not windingRule.shouldFill(windingCount):
            onlySimpleFillPairs = false
            break
          windingCount += partition.entries[entryIndices[i + 1]].winding
          if windingRule.shouldFill(windingCount):
            onlySimpleFillPairs = false
            break
          i += 2

        if onlySimpleFillPairs:
          var i, filledTo: int
          while i < numEntryIndices:
            let
              left = partition.entries[entryIndices[i]]
              right = partition.entries[entryIndices[i + 1]]
              trapLeft = trapezoidSegments[entryIndices[i]]
              trapRight = trapezoidSegments[entryIndices[i + 1]]

            # Use trapezoid coverage at the edges and fill in the middle

            when allowSimd and defined(amd64):
              let vecRgbx = mm_set_ps(
                rgbx.a.float32,
                rgbx.b.float32,
                rgbx.g.float32,
                rgbx.r.float32
              )

            let
              leftMaxX = max(trapLeft.at.x, trapLeft.to.x)
              rightMinX = min(trapRight.at.x, trapRight.to.x)
              leftCoverEnd = leftMaxX.ceil.int
              rightCoverBegin = rightMinX.trunc.int
              blender = blendMode.blender()

            block: # Left-side partial coverage
              let
                inverted = trapLeft.at.x < trapLeft.to.x
                sliverStart = min(trapLeft.at.x, trapLeft.to.x)
                rectStart = leftMaxX
              var
                pen = sliverStart
                prevPen = pen
                penY = if inverted: y.float32 else: (y + 1).float32
                prevPenY = penY
              # From the pixel the sliver starts in: `.int` rounds towards
              # zero, so a sliver that starts up to a pixel left of the image
              # (of a view: a repaint's box) began at pixel 0 with a run of
              # more than one pixel, and that pixel was painted with more than
              # the whole colour.
              for x in sliverStart.floor.int ..< rectStart.ceil.int:
                prevPen = pen
                pen = (x + 1).float32
                var rightRectArea = 0.float32
                if pen > rectStart:
                  rightRectArea = pen - rectStart
                  pen = rectStart
                prevPenY = penY
                penY = left.solveY(pen)
                if x < 0 or x >= image.width:
                  continue
                let
                  run = pen - prevPen
                  triangleArea = 0.5.float32 * run * abs(penY - prevPenY)
                  rectArea =
                    if inverted:
                      (prevPenY - y.float32) * run
                    else:
                      ((y + 1).float32 - prevPenY) * run
                  area = triangleArea + rectArea + rightRectArea
                  dataIndex = image.dataIndex(x, y)
                  backdrop = image.getPixel(dataIndex)
                  source =
                    when allowSimd and defined(amd64):
                      applyOpacity(vecRgbx, area)
                    else:
                      rgbx * area
                # An edge pixel the shape does not reach is not written: an
                # overwrite wrote it transparent (upstream pixie ad3bffd).
                if hasCoverage(area) or clearsUncovered:
                  image.storeEdge(dataIndex, blender(backdrop, source))

            block: # Right-side partial coverage
              let
                inverted = trapRight.at.x > trapRight.to.x
                rectEnd = rightMinX
                sliverEnd = max(trapRight.at.x, trapRight.to.x)
              var
                pen = rectEnd
                prevPen = pen
                penY = if inverted: (y + 1).float32 else: y.float32
                prevPenY = penY
              for x in rectEnd.floor.int ..< sliverEnd.ceil.int: # as on the left
                prevPen = pen
                pen = (x + 1).float32
                let leftRectArea = prevPen.fractional
                if pen > sliverEnd:
                  pen = sliverEnd
                prevPenY = penY
                penY = right.solveY(pen)
                if x < 0 or x >= image.width:
                  continue
                let
                  run = pen - prevPen
                  triangleArea = 0.5.float32 * run * abs(penY - prevPenY)
                  rectArea =
                    if inverted:
                      (penY - y.float32) * run
                    else:
                      ((y + 1).float32 - penY) * run
                  area = leftRectArea + triangleArea + rectArea
                  dataIndex = image.dataIndex(x, y)
                  backdrop = image.getPixel(dataIndex)
                  source =
                    when allowSimd and defined(amd64):
                      applyOpacity(vecRgbx, area)
                    else:
                      rgbx * area
                # An edge pixel the shape does not reach is not written: an
                # overwrite wrote it transparent (upstream pixie ad3bffd).
                if hasCoverage(area) or clearsUncovered:
                  image.storeEdge(dataIndex, blender(backdrop, source))

            let
              fillBegin = leftCoverEnd.clamp(0, image.width)
              fillEnd = rightCoverBegin.clamp(0, image.width)
            hits[0] = (fixed32(fillBegin.float32), 1.int16)
            hits[1] = (fixed32(fillEnd.float32), -1.int16)
            image.fillHits(rgbx, 0, y, hits, 2, NonZero, blendMode, false)

            if blendMode == MaskBlend:
              let clearTo = min(trapLeft.at.x, trapLeft.to.x).int
              image.clearUnsafe(
                min(filledTo, image.width),
                y,
                min(clearTo, image.width),
                y
              )

            filledTo = max(trapRight.at.x, trapRight.to.x).ceil.int
            i += 2

          if blendMode == MaskBlend:
            image.clearUnsafe(min(filledTo, image.width), y, image.width, y)

          inc rowsTrap
          inc y
          continue

    computeCoverage(
      cast[ptr UncheckedArray[uint8]](coverages[0].addr),
      hits,
      numHits,
      image.width,
      y,
      startX,
      partitions,
      partitionIndex,
      entryIndices,
      numEntryIndices,
      windingRule
    )

    if partitions[partitionIndex].requiresAntiAliasing:
      inc rowsAA
      entriesAA += numEntryIndices
      pixelsAA += coverages.len
      image.fillCoverage(
        rgbx,
        startX,
        y,
        coverages,
        blendMode
      )
      zeroMem(coverages[0].addr, coverages.len)
    else:
      image.fillHits(
        rgbx,
        startX,
        y,
        hits,
        numHits,
        windingRule,
        blendMode
      )

    inc y

  if blendMode == MaskBlend:
    image.clearUnsafe(0, 0, 0, startY)
    image.clearUnsafe(0, pathHeight, 0, image.height)

proc miterLimitToAngle*(limit: float32): float32 {.inline.} =
  ## Converts miter-limit-ratio to miter-limit-angle.
  arcsin(1 / limit) * 2

proc angleToMiterLimit*(angle: float32): float32 {.inline.} =
  ## Converts miter-limit-angle to miter-limit-ratio.
  1 / sin(angle / 2)

const strokeBatchPolygons = 256
  ## How many polygons of an opaque stroke's outline are filled at a time
  ## (strokeShapes' `flush`): a rectangle and a join for each of about a
  ## hundred points of the path. Smaller batches were faster too, on the
  ## host: a 1,400-point hand-drawn line 12 ms -> 3 ms, 3,000 short roads
  ## 55 -> 51 ms (2,048 of them: 64 ms), the most held 8 MB -> 3 MB.

proc strokeShapes(
  shapes: openArray[Polygon],
  strokeWidth: float32,
  lineCap: LineCap,
  lineJoin: LineJoin,
  miterLimit: float32,
  dashes: seq[float32],
  pixelScale: float32,
  flush: proc(outline: var seq[Polygon]) {.raises: [PixieError].} = nil
): seq[Polygon] {.rarely.} =
  ## The outline of `shapes` stroked: rectangles, joins and caps, which
  ## together cover the stroke. With `flush`, handed over a few hundred
  ## polygons at a time as they are made (and the rest returned): an opaque
  ## stroke filled a batch at a time paints the same, and one long subpath
  ## (a hand-drawn line flattens to thousands of points) no longer needs
  ## its whole outline in memory at once.
  if strokeWidth <= 0:
    return

  let
    halfStroke = strokeWidth / 2
    miterAngleLimit = miterLimitToAngle(miterLimit)

  # The circle a round join or cap adds is the same circle every time: flatten
  # it once per stroke, at the origin, and move it. A round-joined outline of
  # an 11-glyph label added 303 of them, each a new Path, an ellipse and an
  # adaptive flattening (2026-11-07); the pictures are identical.
  var
    circle: Polygon
    circleTurnsLeft: bool # its winding, which a round join takes
  proc makeCircle(at: Vec2): Polygon =
    if circle.len == 0:
      let path = newPath()
      path.ellipse(vec2(0, 0), halfStroke, halfStroke)
      circle = path.commandsToShapes(true, pixelScale)[0]
      var area = 0'f32
      for i in 1 ..< circle.len:
        area += circle[i - 1].x * circle[i].y - circle[i].x * circle[i - 1].y
      circleTurnsLeft = area > 0
    result = newSeq[Vec2](circle.len)
    for i, p in circle:
      result[i] = p + at

  proc makeRect(at, to: Vec2): Polygon =
    # Rectangle corners
    let
      tangent = (to - at).normalize()
      normal = vec2(tangent.y, tangent.x)
      a = vec2(
        at.x + normal.x * halfStroke,
        at.y - normal.y * halfStroke
      )
      b = vec2(
        to.x + normal.x * halfStroke,
        to.y - normal.y * halfStroke
      )
      c = vec2(
        to.x - normal.x * halfStroke,
        to.y + normal.y * halfStroke
      )
      d = vec2(
        at.x - normal.x * halfStroke,
        at.y + normal.y * halfStroke
      )

    @[a, b, c, d, a]

  proc addRoundJoin(shape: var seq[Polygon], pos, prevPos, nextPos: Vec2, minArea: float32) =
    ## A round join: of the circle at the point, what the two segments'
    ## rectangles leave out is the sector on the outer side of the turn (a
    ## point within half the stroke's width of the line is that near a
    ## segment, inside its rectangle, or nearest a point, which puts it in
    ## that point's outer sector), so the join is that sector and not the
    ## whole circle. A long curve flattens to thousands of points, and a
    ## whole circle at each, dozens of points apiece, was megabytes for one
    ## stroke: the Sketchbook's 713-point eraser stroke took 6 MB on an
    ## ESP32 that had 5 (2026-11-25). Along a gentle curve the join is four
    ## points.
    let
      d1 = pos - prevPos
      d2 = nextPos - pos
    var
      u1, u2: Vec2
      turn = PI.float32 # a repeated point: no turn to measure
    if d1 != vec2(0, 0) and d2 != vec2(0, 0):
      u1 = d1.normalize()
      u2 = d2.normalize()
      turn = arctan2(u1.x * u2.y - u1.y * u2.x, u1.x * u2.x + u1.y * u2.y)
    if abs(turn) > PI.float32 - 1e-3:
      # Straight back (the gap is the half circle ahead, on either side) or
      # a repeated point: the whole circle, as before.
      if PI.float32 * halfStroke * halfStroke > minArea:
        shape.add makeCircle(pos)
      return
    if turn == 0:
      # Straight on: the rectangles meet corner on corner. Any other turn,
      # however small, gets its join: two rectangles that meet at an angle
      # leave the rasterizer's rounding along their edge, and a sector
      # skipped by its area (thin, but from the middle of the stroke to its
      # edge) was a faint line across the stroke.
      return
    discard makeCircle(pos) # flattens `circle` once: its step and its winding
    let
      # The outer side is away from the turn: right of a left turn. The
      # sector spans from one segment's outer edge to the next one's.
      outer = if turn > 0: vec2(u1.y, -u1.x) else: vec2(-u1.y, u1.x)
      lo = arctan2(outer.y, outer.x) + min(turn, 0)
      # Where a join met the rectangles edge to edge, the rasterizer's
      # rounding showed along the edge, 1/255 to 5/255 short inside the
      # stroke: on the outer side along the sector's sides, and on the inner
      # side where two rectangles at a slight angle meet. So the join is the
      # sector widened half a pixel at both ends and the same arc across
      # the circle, inside: one convex polygon that holds both segments'
      # ends with half a pixel to spare, and lies within the old circle.
      widen = min(0.5'f32 / max(pixelScale * halfStroke, 1e-6), 0.5)
      sweep = abs(turn) + 2 * widen
      n = max(1, int(ceil(sweep * max(circle.len - 1, 4).float32 / (2 * PI.float32))))
      # Wound as the rectangles and the circles are (the angles go up), or
      # the non-zero fill takes it for a hole where they overlap.
      backwards = not circleTurnsLeft
    var join = newSeq[Vec2](2 * n + 3)
    for side in 0 .. 1:
      for k in 0 .. n:
        let
          a = lo - widen + side.float32 * PI.float32 + sweep * k.float32 / n.float32
          i = side * (n + 1) + k
        join[(if backwards: 2 * n + 1 - i else: i)] = pos + vec2(cos(a), sin(a)) * halfStroke
    join[2 * n + 2] = join[0]
    shape.add join

  proc addJoin(shape: var seq[Polygon], prevPos, pos, nextPos: Vec2) =
    let minArea = pixelErrorMargin / pixelScale

    if lineJoin == RoundJoin:
      shape.addRoundJoin(pos, prevPos, nextPos, minArea)
      return

    let angle = fixAngle(angle(nextPos - pos) - angle(prevPos - pos))
    if abs(abs(angle) - PI) > epsilon:
      var
        a = (pos - prevPos).normalize() * halfStroke
        b = (pos - nextPos).normalize() * halfStroke
      if angle >= 0:
        a = vec2(-a.y, a.x)
        b = vec2(b.y, -b.x)
      else:
        a = vec2(a.y, -a.x)
        b = vec2(-b.y, b.x)

      var lineJoin = lineJoin
      if lineJoin == MiterJoin and abs(angle) < miterAngleLimit:
        lineJoin = BevelJoin

      case lineJoin:
      of MiterJoin:
        let
          la = line(prevPos + a, pos + a)
          lb = line(nextPos + b, pos + b)
        var at: Vec2
        if la.intersects(lb, at):
          let
            bisectorLengthSq = (at - pos).lengthSq
            areaSq = 0.25.float32 * (
              a.lengthSq * bisectorLengthSq + b.lengthSq * bisectorLengthSq
            )
          if areaSq > (minArea * minArea):
            shape.add @[pos + a, at, pos + b, pos, pos + a]

      of BevelJoin:
        let areaSq = 0.25.float32 * a.lengthSq * b.lengthSq
        if areaSq > (minArea * minArea):
          shape.add @[a + pos, b + pos, pos, a + pos]

      of RoundJoin:
        discard # Handled above, skipping angle calculation

  for shape in shapes:
    var shapeStroke: seq[Polygon]

    if shape[0] != shape[^1]:
      # This shape does not end at the same point it starts so draw the
      # first line cap.
      case lineCap:
      of ButtCap:
        discard
      of RoundCap:
        shapeStroke.add(makeCircle(shape[0]))
      of SquareCap:
        let tangent = (shape[1] - shape[0]).normalize()
        shapeStroke.add(makeRect(
          shape[0] - tangent * halfStroke,
          shape[0]
        ))

    var dashes = dashes
    if dashes.len mod 2 != 0:
      dashes.add(dashes)
    # Make sure gaps and dashes are more then zero, otherwise it will hang.
    for d in dashes:
      if d <= 0.0:
        failPixie("Invalid line dash value")

    for i in 1 ..< shape.len:
      let
        pos = shape[i]
        prevPos = shape[i - 1]
        mark = shapeStroke.len # where this segment's polygons start

      if dashes.len > 0:
        var distance = dist(prevPos, pos)
        let dir = dir(pos, prevPos)
        var currPos = prevPos
        block dashLoop:
          while true:
            for i, d in dashes:
              if i mod 2 == 0:
                let d = min(distance, d)
                shapeStroke.add(makeRect(currPos, currPos + dir * d))
              currPos += dir * d
              distance -= d
              if distance <= 0:
                break dashLoop
      else:
        shapeStroke.add(makeRect(prevPos, pos))

      # If we need a line join
      if i < shape.len - 1:
        shapeStroke.addJoin(prevPos, pos, shape[i + 1])

      if flush != nil and result.len + shapeStroke.len >= strokeBatchPolygons:
        # This segment's rectangle and join go into the next batch again:
        # the edge it shares with the next rectangle is then inside one
        # fill, not the soft edge of two across the stroke.
        let again = shapeStroke[mark .. ^1]
        result.add(shapeStroke)
        flush(result)
        result.setLen(0)
        shapeStroke = again

    if shape[0] == shape[^1]:
      shapeStroke.addJoin(shape[^2], shape[^1], shape[1])
    else:
      case lineCap:
      of ButtCap:
        discard
      of RoundCap:
        shapeStroke.add(makeCircle(shape[^1]))
      of SquareCap:
        let tangent = (shape[^1] - shape[^2]).normalize()
        shapeStroke.add(makeRect(
          shape[^1] + tangent * halfStroke,
          shape[^1]
        ))

    result.add(shapeStroke)

proc share*(path: Path) {.raises: [], rarely.} =
  ## Promises that `path` never changes again, so a fill may keep the shapes
  ## it flattens to: one path drawn every frame of an animation under a new
  ## translation (an SVG's path cache hands out such paths) is then
  ## flattened once per scale instead of once per frame, a sixth of an
  ## animated logo's raster on an ESP32. Changing a shared path afterwards
  ## leaves its fills drawing the old shape.
  path.shared = true

proc localBounds*(path: Path): Rect {.raises: [PixieError], rarely.} =
  ## The path's untransformed bounds, measured once for a shared one:
  ## measuring flattens every curve, which cost an animated logo 14 ms a
  ## frame on an ESP32 when done under each new transform.
  if not path.shared:
    return path.computeBounds()
  if not path.bounded:
    path.bounds = path.computeBounds()
    path.bounded = true
  path.bounds

proc closedShapes(path: Path, pixelScale: float32): seq[Polygon] {.rarely.} =
  ## commandsToShapes(true, pixelScale), from what a shared path kept when
  ## the scale is the one it was flattened at.
  if not path.shared:
    return path.commandsToShapes(true, pixelScale)
  if path.flatScale != pixelScale:
    path.flat = path.commandsToShapes(true, pixelScale)
    path.flatScale = pixelScale
  path.flat

proc parseSomePath(
  path: SomePath, closeSubpaths: bool, pixelScale: float32
): seq[Polygon] {.inline.} =
  ## Given SomePath, parse it in different ways.
  when type(path) is string:
    parsePath(path).commandsToShapes(closeSubpaths, pixelScale)
  elif type(path) is Path:
    if closeSubpaths:
      path.closedShapes(pixelScale)
    else:
      path.commandsToShapes(closeSubpaths, pixelScale)

const
  paintStripMinRows = 4
  strokeBatchPoints = 1024
    ## How many points of an opaque stroke's path are outlined and filled at
    ## a time (strokePath).

proc shapeBounds(path: SomePath, transform: Mat3): Rect {.raises: [PixieError], rarely.} =
  ## The box around a path's outline under `transform`, in the target's
  ## pixels (its flattening at that scale, so a shared path's cached one).
  var shapes = parseSomePath(path, true, transform.pixelScale())
  shapes.transform(transform)
  computeBounds(shapes.shapesToSegments(skipHorizontal = false))

proc paintStripRows*(width, height: int, coverageOnly = false): int {.raises: [], rarely.} =
  ## Rows per strip when a path is filled with a paint server (gradient or
  ## image paint). Such a fill goes through a coverage mask and a paint image
  ## the size of the strip, and pixie used to size both to the whole target:
  ## on a 1200x960 canvas that pair is 9.2 MB, which no ESP32 has spare. The
  ## pair may take half the decode budget and each image must fit the
  ## contiguous budget; with both unlimited (the host default) the strip is
  ## the whole image and nothing changes. `coverageOnly`: a gradient blended
  ## normally has no paint image and its mask is a byte a pixel, so its
  ## strips are eight times as tall.
  if width <= 0 or height <= 0:
    return max(1, height)
  let rowBytes = width.int64 * (if coverageOnly: 1 else: 4)
  var rows = height.int64
  let budget = decodeBudgetBytes()
  if budget > 0:
    rows = min(rows, budget.int64 div ((if coverageOnly: 2 else: 4) * rowBytes))
  let contiguous = decodeContiguousBudgetBytes()
  if contiguous > 0:
    rows = min(rows, contiguous.int64 div rowBytes)
  max(min(height.int64, paintStripMinRows.int64), rows).int

# -------- A gradient into an image, without a paint image
#
# Blended normally, a gradient needs no paint image: each row is painted
# where the shape covers it, the gradient evaluated there alone and stored
# straight into the canvas, with the arithmetic the paint image, its mask
# multiply and the normal composite had (a 565 canvas's dither and a
# sixteen-grey one's included), so the same pixels. An RGBX or 565 target
# takes a row of colours and blends them in without a call a pixel
# (`storeColorLine`: the colour e-paper panels' canvases, 2026-11-21). A grey target takes its rows as luma and alpha (`prepareGrey`)
# where the shape covers a pixel whole, two pixels of a sixteen-grey byte in
# one store. The rows are a job a host may share between its cores
# (`rowsRunner`).
#
# A page's background is a rectangle the size of the page filled with a
# gradient, often two or three of them over each other. Each was an RGBA
# image the size of the page made and cleared, the rectangle filled into it,
# and the fill reading it back a pixel at a time to learn that every pixel is
# covered whole: on a reTerminal E1003 (1872x1404, sixteen greys) three such
# fills were 8.8 s of Word clock's 10.3 s, 9 to 10.6 s of the 11 to 15 s of
# the other clocks and the chess puzzle (the hardware bench, 2026-11-18). A
# box of whole pixels has no mask at all (`fillGradientBox`), and any other
# shape's is a byte a pixel.

const boxEdgeSlack = 1'f32 / 1024
  ## How far from a whole pixel a box's edge may be: under it the mask's
  ## coverage of the pixels along that edge rounds to all or nothing too.

type GradientFillJob = object
  rows: ptr GradientRows
  data8: ptr UncheckedArray[uint8]
  data16: ptr UncheckedArray[uint16]
  data32: ptr UncheckedArray[ColorRGBX]
  four, dither, grey, rgbx, lines: bool ## `lines`: a grey target's rows as luma and alpha
  origin, stride: int ## the image's, as `dataIndex` reads them
  x0, x1, y0: int     ## the box in the image's pixels
  rowsX0: int         ## where the gradient rows count x from
  coverage: uint8     ## without a mask: every pixel's. With one: a whole pixel's
  mask: ptr UncheckedArray[uint8] ## the shape's coverage of the box, a byte a pixel from (x0, y0); nil = all of it
  scratch: ptr UncheckedArray[uint8] ## per worker `scratchBytes`: luma then alpha, or one row of colours
  scratchBytes: int

proc storeGreyLine(
  job: ptr GradientFillJob, start, n: int, luma, alpha: ptr UncheckedArray[uint8]
) {.inline.} =
  ## One run of luma and alpha blended normally into a grey image from the
  ## pixel at `start`: blended over a grey G, a colour's luma is its own plus
  ## G * (255 - alpha) / 255, exactly. A sixteen-grey byte holds two pixels
  ## and is read and written once.
  let data = job.data8
  template blended(backdrop: uint32, i: int): uint8 =
    luma[i] + uint8((backdrop * (255'u32 - alpha[i].uint32)) div 255)
  if not job.four:
    for i in 0 ..< n:
      let a = alpha[i]
      if a == 255: data[start + i] = luma[i]
      elif a != 0: data[start + i] = blended(data[start + i].uint32, i)
    return
  let cell = ((start div job.stride) and 3) * 4
  var
    column = start mod job.stride
    idx = start
    i = 0
  template level(value: uint8, col: int): uint8 =
    grayLevel16Ordered(value, OrderedThresholds4x4[cell + (col and 3)])
  template nibble(old: uint8, i, col: int): uint8 =
    # The pixel's new level, `old` (its level now) where nothing covers it.
    (if alpha[i] == 255: level(luma[i], col)
     elif alpha[i] == 0: old
     else: level(blended(old.uint32 * 17, i), col))
  if (idx and 1) != 0 and n > 0:
    gray4Put(data, idx, nibble(gray4Level(data, idx), 0, column))
    inc i
    inc idx
    inc column
  while i + 1 < n:
    let
      at = idx shr 1
      packed = data[at]
    data[at] = (nibble(packed shr 4, i, column) shl 4) or nibble(packed and 15, i + 1, column + 1)
    i += 2
    idx += 2
    column += 2
  if i < n:
    gray4Put(data, idx, nibble(gray4Level(data, idx), i, column))

proc storeColor(job: ptr GradientFillJob, idx: int, color: ColorRGBX, coverage: uint8) {.inline.} =
  ## One colour under a coverage, blended normally into the pixel at `idx`.
  var c = color
  if coverage != 255:
    c = blendMask(c, rgbx(coverage, coverage, coverage, coverage))
  if c.a == 0:
    return
  if job.rgbx:
    job.data32[idx] = blendNormal(job.data32[idx], c)
    return
  if not job.grey:
    if c.a != 255:
      c = blendNormal(rgb565ToRgbx(job.data16[idx]), c)
    job.data16[idx] = if job.dither: rgbxToRgb565Dithered(c, idx) else: rgbxToRgb565(c)
    return
  let data = job.data8
  if c.a != 255:
    c = blendNormal(
      (if job.four: gray4ToRgbx(gray4Level(data, idx)) else: gray8ToRgbx(data[idx])), c)
  let value = rgbxToGray8(c)
  if job.four:
    gray4Put(data, idx, grayLevel16Ordered(value,
      OrderedThresholds4x4[((idx div job.stride) and 3) * 4 + ((idx mod job.stride) and 3)]))
  else:
    data[idx] = value

proc storeColorLine(
  job: ptr GradientFillJob, start, n: int, colors: ptr UncheckedArray[ColorRGBX],
  covered: ptr UncheckedArray[uint8]
) {.inline.} =
  ## A run of colours blended normally into a 565 or RGBX image from the
  ## pixel at `start`, each under `covered[i]` (nil: the job's coverage):
  ## `storeColor`'s arithmetic, a row at a time with nothing called a pixel.
  ## blendMask, blendNormal and the 565 pack were procs the -O2 loop called
  ## for every pixel (a page's gradient was 0.92 µs a pixel on a reTerminal
  ## E1004's 565 canvas, the hardware bench of 2026-11-21); the templates
  ## here are the same integer steps, so the same pixels.
  template source(i: int, c: untyped) =
    ## `c`: colour `i` under its coverage (`covered`, as blendMask applies it).
    var c = colors[i]
    let m = (if covered.isNil: job.coverage else: covered[i])
    if m != 255:
      let k = m.uint32
      c.r = ((c.r.uint32 * k) div 255).uint8
      c.g = ((c.g.uint32 * k) div 255).uint8
      c.b = ((c.b.uint32 * k) div 255).uint8
      c.a = ((c.a.uint32 * k) div 255).uint8
  if job.rgbx:
    let data = job.data32
    for i in 0 ..< n:
      source(i, c)
      if c.a == 0:
        continue
      let idx = start + i
      if c.a == 255:
        data[idx] = c
        continue
      let d = data[idx]
      if d.a == 0:
        data[idx] = c
        continue
      # blendNormal, written out.
      let k = 255'u32 - c.a.uint32
      data[idx] = ColorRGBX(
        r: c.r + ((d.r.uint32 * k) div 255).uint8,
        g: c.g + ((d.g.uint32 * k) div 255).uint8,
        b: c.b + ((d.b.uint32 * k) div 255).uint8,
        a: c.a + ((d.a.uint32 * k) div 255).uint8)
    return
  let data = job.data16
  template run(dithered: static bool) =
    for i in 0 ..< n:
      source(i, c)
      if c.a == 0:
        continue
      let idx = start + i
      var r, g, b: uint8
      if c.a == 255:
        r = c.r
        g = c.g
        b = c.b
      else:
        # Over the opaque colour the 565 pixel expands to (rgb565ToRgbx).
        expandRgb565(data[idx], backR, backG, backB)
        let k = 255'u32 - c.a.uint32
        r = c.r + ((backR * k) div 255).uint8
        g = c.g + ((backG * k) div 255).uint8
        b = c.b + ((backB * k) div 255).uint8
      data[idx] = (when dithered: packRgb565Dithered(r, g, b, idx) else: packRgb565(r, g, b))
  if job.dither: run(true) else: run(false)

proc gradientFillSpan(
  job: ptr GradientFillJob, y, a, b: int, covered, scratch: ptr UncheckedArray[uint8]
) {.inline.} =
  ## Columns a ..< b of the box in row `y`: all of them covered, or as
  ## `covered` (the mask's row) says.
  let
    start = job.origin + job.stride * y + job.x0 + a
    rowsAt = job.x0 + a - job.rowsX0
  if not job.lines:
    let colors = cast[ptr UncheckedArray[ColorRGBX]](scratch)
    job.rows[].row(y, rowsAt, rowsAt + b - a, colors)
    if not job.grey:
      job.storeColorLine(start, b - a, colors,
        if covered.isNil: nil else: cast[ptr UncheckedArray[uint8]](covered[a].addr))
      return
    for i in 0 ..< b - a:
      job.storeColor(start + i, colors[i], if covered.isNil: job.coverage else: covered[a + i])
    return
  let alpha = cast[ptr UncheckedArray[uint8]](scratch[job.x1 - job.x0].addr)
  job.rows[].greyRow(y, rowsAt, rowsAt + b - a, scratch, alpha)
  if covered.isNil:
    job.storeGreyLine(start, b - a, scratch, alpha)
    return
  # Runs the shape covers whole, from the lines; its edge a pixel at a time,
  # the colour under that pixel's own coverage.
  var i = a
  while i < b:
    let m = covered[i]
    if m == job.coverage:
      var j = i + 1
      while j < b and covered[j] == job.coverage:
        inc j
      job.storeGreyLine(start + i - a, j - i,
        cast[ptr UncheckedArray[uint8]](scratch[i - a].addr), cast[ptr UncheckedArray[uint8]](alpha[i - a].addr))
      i = j
    else:
      if m != 0:
        var c: ColorRGBX
        job.rows[].row(y, rowsAt + i - a, rowsAt + i - a + 1, cast[ptr UncheckedArray[ColorRGBX]](c.addr))
        job.storeColor(start + i - a, c, m)
      inc i

proc gradientFillRows(ctx: pointer, worker, first, last: int32) {.cdecl, gcsafe, raises: [].} =
  ## Rows [first, last) of the box. On either core: its own rows, its own
  ## scratch, nothing allocated.
  let
    job = cast[ptr GradientFillJob](ctx)
    width = job.x1 - job.x0
    scratch = cast[ptr UncheckedArray[uint8]](job.scratch[worker.int * job.scratchBytes].addr)
    toRows = job.x0 - job.rowsX0
  var spans: array[2, tuple[a, b: int]]
  for r in first.int ..< last.int:
    if worker == 0:
      breathe()
    let
      y = job.y0 + r
      covered = if job.mask.isNil: nil else: cast[ptr UncheckedArray[uint8]](job.mask[r * width].addr)
    # What the row covers: all of the box, or the mask's first pixel to its last.
    var
      a = 0
      b = width
    if not covered.isNil:
      while a < width and covered[a] == 0:
        inc a
      if a == width:
        continue
      while covered[b - 1] == 0:
        dec b
    # And of that, where the gradient has any ink.
    for i in 0 ..< job.rows[].inkSpans(y, a + toRows, b + toRows, spans):
      job.gradientFillSpan(y, spans[i].a - toRows, spans[i].b - toRows, covered, scratch)

const
  gradientFillBlockRows = 16 ## a worker's share at a time
  gradientFillSharedPixels = 16 * 1024 ## a smaller fill is not worth waking the other core for

proc gradientFill(
  image: Image, rows: var GradientRows, x0, y0, x1, y1, rowsX0: int, coverage: uint8,
  mask: Image, scratch: var seq[uint8]
) {.raises: [], rarely.} =
  ## The rows of a gradient into the box (x0, y0) .. (x1, y1) of `image`:
  ## under `coverage` everywhere, or where a grey `mask` the
  ## size of the box says, whose whole pixels hold `coverage`. `rows` were
  ## prepared for that coverage if the image is grey (`prepareGrey`, which
  ## said yes: `lines`).
  let
    width = x1 - x0
    workers = max(1, rowsWorkers.int)
    grey = image.format >= pfGray8
    lines = grey and rows.greyReady
  var job = GradientFillJob(
    rows: rows.addr,
    data8: image.data8,
    data16: image.data16,
    data32: image.data,
    four: image.format == pfGray4,
    dither: image.ditherStores,
    grey: grey,
    rgbx: image.format == pfRgbx,
    lines: lines,
    origin: image.origin,
    stride: image.stride,
    x0: x0, x1: x1, y0: y0,
    rowsX0: rowsX0,
    coverage: coverage,
    mask: (if mask.isNil: nil else: mask.data8),
    scratchBytes: (if lines: 2 * width else: 4 * width))
  if scratch.len < workers * job.scratchBytes:
    scratch = newSeq[uint8](workers * job.scratchBytes)
  job.scratch = cast[ptr UncheckedArray[uint8]](scratch[0].addr)
  runRows(gradientFillRows, job.addr, y1 - y0, gradientFillBlockRows,
    rows.readsPlainRows and width * (y1 - y0) >= gradientFillSharedPixels)

var gradientBoxFills* {.threadvar.}: int ## fills that went without a mask so far (a test asks which way ran)

proc fillGradientBox(
  image: Image, path: SomePath, paint: Paint, transform: Mat3
): bool {.raises: [PixieError], rarely.} =
  ## The gradient `paint` blended normally into `image` over
  ## `path`, when the path under `transform` is one box of whole pixels;
  ## false, with nothing drawn, when it is anything else.
  if paint.blendMode != NormalBlend or
      paint.kind notin {LinearGradientPaint, RadialGradientPaint, AngularGradientPaint}:
    return false
  var shapes = parseSomePath(path, true, transform.pixelScale())
  if shapes.len != 1 or shapes[0].len notin {4, 5}:
    return false
  shapes.transform(transform)
  let s = shapes[0]
  if s.len == 5 and s[4] != s[0]:
    return false
  # Four corners, each edge along an axis.
  let flat = s[0].y == s[1].y
  for i in 0 ..< 4:
    let
      a = s[i]
      b = s[(i + 1) and 3]
    if (if ((i and 1) == 0) == flat: a.y != b.y else: a.x != b.x):
      return false
  let
    left = min(s[0].x, s[2].x)
    right = max(s[0].x, s[2].x)
    top = min(s[0].y, s[2].y)
    bottom = max(s[0].y, s[2].y)
  for edge in [left, right, top, bottom]:
    if not (abs(edge - round(edge)) <= boxEdgeSlack): # NaN is no box
      return false
  let
    x0 = clamp(round(left).int, 0, image.width)
    x1 = clamp(round(right).int, 0, image.width)
    y0 = clamp(round(top).int, 0, image.height)
    y1 = clamp(round(bottom).int, 0, image.height)
    # The masked fill's box (`paintThroughMask`), which its gradient is
    # set up for: the same table, the same colours.
    boxX0 = clamp(floor(left).int - 1, 0, image.width)
    boxY0 = clamp(floor(top).int - 1, 0, image.height)
    boxX1 = clamp(ceil(right).int + 1, boxX0, image.width)
    boxY1 = clamp(ceil(bottom).int + 1, boxY0, image.height)
    coverage = round(255 * paint.opacity).uint8 # as `applyOpacity` makes the mask's
    savedOpacity = paint.opacity
  if x1 <= x0 or y1 <= y0 or coverage == 0:
    return true
  # The colours `gradientColor` gives (the opacity is the coverage), for as
  # long as the rows read the paint: a vertical gradient's colour a row.
  paint.opacity = 1
  try:
    var rows = initGradientRows(paint, vec2(boxX0.float32, 0),
      false, image.width * image.height, boxX1 - boxX0, boxY1 - boxY0)
    if rows.empty:
      return true
    if image.format >= pfGray8 and not rows.prepareGrey(coverage):
      return false
    var scratch: seq[uint8]
    inc gradientBoxFills
    image.gradientFill(rows, x0, y0, x1, y1, boxX0, coverage, nil, scratch)
  finally:
    paint.opacity = savedOpacity
  true

template paintThroughMask(
  image: Image, paint: Paint, transform: Mat3, bounds: Rect, rasterise: untyped
) =
  ## The paint-server half of fillPath and strokePath: rasterise the shape
  ## as a coverage mask, paint the gradient or image, multiply, composite.
  ## `rasterise` draws the shape into `mask` under `stripTransform`, both
  ## injected.
  ##
  ## Done in horizontal strips of `paintStripRows` so the mask and paint
  ## images are strip-sized. Each strip re-rasterises the shape with the
  ## geometry moved up by the strip's integer row offset, so the mask holds
  ## the same scanlines the whole-image render would (a translation by a
  ## whole number of pixels moves coverage, not its shape — only float32
  ## rounding of the moved coordinates can nudge an antialiased edge sample).
  ## The paint is evaluated at the strip's true coordinates, so gradient
  ## colours are identical. One strip covering everything is the original
  ## algorithm, untouched.
  ##
  ## `bounds`: the shape's box in the image. A gradient under a blend that
  ## leaves what it does not cover as it was (all but the masks and
  ## overwrite) only needs that box: the mask, the paint and the composite
  ## are its size, not the image's, so a gradient button costs its own
  ## pixels (a 416x36 slider on a 480x480 canvas, 15,000 of them instead of
  ## 230,400 three times over). An image paint keeps the image's width: its
  ## bilinear samples would round differently through the moved matrix.
  var
    boxX0, boxY0 = 0
    boxX1 = image.width
    boxY1 = image.height
  if paint.kind in {LinearGradientPaint, RadialGradientPaint, AngularGradientPaint} and
      paint.blendMode notin {MaskBlend, OverwriteBlend, SubtractMaskBlend, ExcludeMaskBlend}:
    boxX0 = clamp(floor(bounds.x).int - 1, 0, image.width)
    boxY0 = clamp(floor(bounds.y).int - 1, 0, image.height)
    boxX1 = clamp(ceil(bounds.x + bounds.w).int + 1, boxX0, image.width)
    boxY1 = clamp(ceil(bounds.y + bounds.h).int + 1, boxY0, image.height)
  let
    boxW = boxX1 - boxX0
    savedOpacity = paint.opacity
    # A gradient blended normally: no paint image (`gradientFill`) and a
    # mask of a byte a pixel.
    narrowGradient = paint.blendMode == NormalBlend and
      paint.kind in {LinearGradientPaint, RadialGradientPaint, AngularGradientPaint}
    stripRows = paintStripRows(max(boxW, 1), max(boxY1 - boxY0, 1), narrowGradient)
    # A pixel the shape covers whole, as `applyOpacity` leaves it in the mask.
    wholeCoverage = round(255 * savedOpacity).uint8
  var
    gradientRows: GradientRows
    gradientScratch: seq[uint8]
  if narrowGradient and boxW > 0:
    # The table is chosen as for one pass over the whole image, as before
    # strips and boxes: every strip of the fill alike, the same colours.
    paint.opacity = 1
    gradientRows = initGradientRows(paint, vec2(boxX0.float32, 0),
      false, image.width * image.height, boxW, boxY1 - boxY0)
    paint.opacity = savedOpacity
    if image.format >= pfGray8:
      discard gradientRows.prepareGrey(wholeCoverage)
  var stripY = boxY0
  while boxW > 0 and stripY < boxY1:
    let
      stripHeight = min(stripRows, boxY1 - stripY)
      wholeImage = boxW == image.width and stripHeight == image.height
      stripOffset = vec2(-boxX0.float32, -stripY.float32)
      stripTransform {.inject.} =
        if wholeImage: transform else: translate(stripOffset) * transform
      # White into a grey image is the coverage, as white into an RGBA one
      # is its alpha.
      mask {.inject.} =
        if narrowGradient: newImageGray8(boxW, stripHeight) else: newImage(boxW, stripHeight)

    rasterise

    if narrowGradient:
      if savedOpacity != 1:
        mask.applyOpacity(savedOpacity)
      if not gradientRows.empty and wholeCoverage != 0:
        paint.opacity = 1 # the colours `gradientColor` gives, as the paint image had them
        image.gradientFill(gradientRows, boxX0, stripY, boxX1, stripY + stripHeight, boxX0,
          wholeCoverage, mask, gradientScratch)
        paint.opacity = savedOpacity
      stripY += stripHeight
      continue

    let fill = newImage(boxW, stripHeight)

    # Draw the image (maybe tiled) or gradients. Do this with opaque paint and
    # and then apply the paint's opacity to the mask.
    paint.opacity = 1

    case paint.kind:
      of SolidPaint:
        discard # Handled by the caller
      of ImagePaint:
        fill.draw(paint.image,
          if wholeImage: paint.imageMat else: translate(stripOffset) * paint.imageMat)
      of TiledImagePaint:
        fill.drawTiled(paint.image,
          if wholeImage: paint.imageMat else: translate(stripOffset) * paint.imageMat)
      of LinearGradientPaint, RadialGradientPaint, AngularGradientPaint:
        # The table is chosen as for one pass over the whole image, as before
        # strips and boxes: every strip of the fill alike, the same colours.
        fill.fillGradient(paint, -stripOffset, pixels = image.width * image.height)

    paint.opacity = savedOpacity

    if paint.opacity != 1:
      mask.applyOpacity(paint.opacity)

    fill.draw(mask, blendMode = MaskBlend)
    if wholeImage:
      image.draw(fill, blendMode = paint.blendMode)
    else:
      image.view(boxX0, stripY, boxW, stripHeight).draw(
        fill, blendMode = paint.blendMode)

    stripY += stripHeight

# -------- The coverage cache
#
# A shared path drawn again at the same subpixel offset (a label the UI memo
# kept, an icon's <path d> the SVG parser shares, a box the layout share()d)
# is drawn from the coverage it had last time: an 8-bit mask over its bounds,
# blended row by row with the per-format blends a fresh fill uses, so the
# pixels are the ones a fresh fill paints. On an ESP32 a toggled home-panel
# card re-rasterized every element its damage box touched, 68-98 ms for
# 28,564 pixels (2026-11-07); the geometry — flattening, partitioning, five
# sub-scanlines a row, the allocator — was 85-94% of it and the pixel stores
# the rest. Keyed by the path's identity (the entry holds the ref, so the
# address is not reused under it), the winding rule or the stroke, and the
# offset's fraction in 1/256 px. `coverageCacheBudget` bytes at most, 0 = off
# (the host sets it: 256 KB on an ESP32, more on a Pi, nothing in a test
# that did not ask); the least recently used entry goes first.

type
  CoverageMask = ref object
    path: Path
    key: CoverageKey
    x0, y0: int # the mask's top left, relative to the offset's integer part
    width, height: int
    data: seq[uint8] # width * height coverage values, row after row
    full: seq[(int32, int32)] # per row, the run [a, b) every pixel of which is covered whole
    bytes: int
    used: int
    hits: int

  CoverageKey = object
    path: uint
    stroke: bool
    rule: WindingRule
    fx, fy: int32 # the offset's fraction, 1/256 px
    sx, sy: int32 # an axis-aligned scale (an icon's viewBox), 1/4096
    strokeWidth, miterLimit: int32 # 1/256; 0 for a fill
    cap: LineCap
    join: LineJoin

const
  CoverageMaskMaxBytes = 48 * 1024
    ## A mask larger than this is not made (a 220 px square): a box larger
    ## than a card fills fast from its spans anyway, and a page-sized mask
    ## would take a fifth of an ESP32's budget for one element.

var
  coverageCacheBudget* {.threadvar.}: int ## bytes of masks kept on this thread; 0 = off
  coverageKeys {.threadvar.}: seq[uint32] # each kept mask's key hash, scanned for a lookup
  coverageMasks {.threadvar.}: seq[CoverageMask] # beside them, in the same order
    ## Two seqs, not a Table: a budget's worth is a few dozen masks, the
    ## scan reads one packed word each, and a Table of them cost 2 KB of
    ## flash in instantiations.
  coverageCacheBytes {.threadvar.}: int
  coverageCacheTick {.threadvar.}: int
  coverageCacheHits* {.threadvar.}: int
  coverageCacheMisses* {.threadvar.}: int
  coverageSeen {.threadvar.}: seq[uint32] # 1,024 slots, made on first use (not .bss)
    ## Drawn once already, by the key's hash in a direct-mapped slot: a mask
    ## is made the second time. A UI's toggle draws mostly paths it never
    ## draws again (the changed card's new text), and making a mask for each
    ## was slower than filling it. A fixed array, not a table: an animation
    ## draws its shapes at a new subpixel offset every frame, a new key each,
    ## and a table of them grew, rehashed and was cleared under it.
  coverageSeenIds {.threadvar.}: uint32
    ## The last `Path.seenId` handed out. The slots above hash the key with
    ## the path's id in place of its address: they hold no reference to it,
    ## and a new path at a freed one's address was taken for seen.

type PathProbeKind* = enum
  ppFill = "fill"          ## a fill rasterized
  ppFillMask = "fillMask"  ## a fill blended from a kept mask
  ppStroke = "stroke"      ## a stroke outlined and rasterized
  ppStrokeMask = "strokeMask"
  ppGlyph = "glyph"        ## a glyph path drawn from the glyph cache (made there when new)
  ppPaint = "paint"        ## a gradient or an image painted through its shape (`paintThroughMask`),
                           ## the shape's own fill into the mask included, which `fill` counts too

type CacheSkip* = enum
  csOff = "off", csNotShared = "notShared", csTransform = "transform", csBlend = "blend",
  csFirstSight = "first", csTooBig = "big", csLongStroke = "longStroke", csEmpty = "empty",
  csWasted = "wasted"

var
  pathProbeOn* {.threadvar.}: bool ## time fills and strokes (FrameOS's render probe)
  pathProbeNs* {.threadvar.}: array[PathProbeKind, int64]
  pathProbeCount* {.threadvar.}: array[PathProbeKind, int]
  cacheSkips* {.threadvar.}: array[CacheSkip, int] ## why a fill did not use the coverage cache

template skip(reason: CacheSkip): untyped =
  inc cacheSkips[reason]
  return false

proc pathProbeEnd(kind: PathProbeKind, probeStart: MonoTime) {.noinline.} =
  ## A probed fill or stroke took the time since `probeStart`: one call
  ## where it ends, not the clock's arithmetic and the two sums at each.
  pathProbeNs[kind] += getMonoTime().ticks - probeStart.ticks
  inc pathProbeCount[kind]

template pathProbe(kind: PathProbeKind, body: untyped) =
  # `body` once: an if/else with it in both branches compiled it twice.
  let probeStart = if pathProbeOn: getMonoTime() else: MonoTime()
  if true:
    body
  if pathProbeOn:
    pathProbeEnd(kind, probeStart)

proc clearCoverageCache*() {.raises: [], rarely.} =
  ## Lets every kept mask go (render memory is short; the thread is done).
  coverageKeys.setLen(0)
  coverageMasks.setLen(0)
  coverageSeen.setLen(0)
  coverageCacheBytes = 0

proc coverageCacheUsedBytes*(): int {.raises: [], rarely.} =
  coverageCacheBytes

proc isAxisAligned(m: Mat3): bool {.rarely.} =
  ## A scale along the axes and a translation: what a mask can be kept for.
  m[0, 1] == 0 and m[1, 0] == 0 and m[0, 2] == 0 and m[1, 2] == 0 and m[2, 2] == 1 and
    m[0, 0] > 0 and m[1, 1] > 0

const
  MaskWasteLimit = 2
    ## A path whose masks went unused this many times more than they were
    ## hit makes no new one for a while (MaskBanTicks).
  MaskBanTicks = 1024
    ## Fills, a few seconds of an animation: then one more mask is tried.
  MovingSteps = 4'f32
    ## A moving path's offsets are snapped to 1/MovingSteps px.
  SnapEarly = 1'f32 / 32
    ## A place snapped to quarter pixels (a moving path's, a glyph's) goes up
    ## from this much of a step under the half, 1/128 px. The halves are
    ## where places are (an eighth of a pixel: text and icons under a scale
    ## of 0.9 or 1.5), and a place is a sum of floats: the same place reached
    ## by another sum (through a view, a group that moves it) is a bit under
    ## or over, and fell to either side. No sum of those is 1/128 px out.
  MovesToMoving = 8
    ## Fills at a fraction not among the last four it had before a path
    ## counts as moving. Not taken back by fills at a known one: a frame
    ## drawn twice (a whole render beside a damage repaint) would cancel
    ## every move.

when defined(testing):
  var pathsTurnedMoving* {.threadvar.}: int
    ## How many paths came to count as moving (snapMoving). What such a path
    ## drew before stands up to an eighth of a pixel from what it draws
    ## after, so a test that compares a repaint with a whole render looks
    ## no further into a drawing in which this moved.

proc snapMoving(path: Path, transform: var Mat3) {.rarely.} =
  ## A shared path filled at a new subpixel offset fill after fill (an
  ## animation: the JSX DVD bounce lands its logo on a new 1/256 px fraction
  ## every frame, as `Date.now()` moves it) never meets its kept coverage
  ## again: the second-sight rule skips every fill, and the logo's six paths
  ## were rasterized afresh each frame, 19.8 ms of a 63 ms render on a
  ## SenseCAP Indicator (2026-11-15). Once it is moving, its offset is
  ## snapped to the nearest quarter pixel (an edge moves 1/8 px at most,
  ## which nobody sees on something in motion), so its fills come round to
  ## the same sixteen fractions and are blended from kept masks. A path
  ## filled where it always is, or at a few places in turn (one icon on
  ## several cards), keeps its exact fraction: the last four it had are
  ## remembered. Moving is for good: a path that went back and forth
  ## between exact and snapped would draw a seam where a damage box cuts it.
  ## The snap applies to the fresh fill too, so a fill the cache cannot take
  ## (seen through a small box, a first sight) draws the same pixels.
  if not path.shared or not transform.isAxisAligned():
    return
  let
    tx = transform[2, 0]
    ty = transform[2, 1]
  if not path.moving:
    let frac = (int32((tx - floor(tx)) * 256) shl 9) or int32((ty - floor(ty)) * 256)
    var known = false
    for i in 0 ..< path.fracCount.int:
      if path.fracs[i] == frac:
        known = true
    if known:
      discard
    elif path.fracCount.int < path.fracs.len:
      path.fracs[path.fracCount] = frac
      inc path.fracCount
    else:
      path.fracs[path.fracNext] = frac
      path.fracNext = int8((path.fracNext.int + 1) mod path.fracs.len)
      inc path.fracMoves
      if path.fracMoves >= MovesToMoving:
        path.moving = true
        when defined(testing):
          inc pathsTurnedMoving
    if not path.moving:
      return
  # Halves up on both sides of zero (`round` takes them away from it): under
  # a view that starts right of the path or below it, its offset is negative,
  # and it has to land where a whole render puts it.
  transform[2, 0] = floor(tx * MovingSteps + (0.5'f32 + SnapEarly)) / MovingSteps
  transform[2, 1] = floor(ty * MovingSteps + (0.5'f32 + SnapEarly)) / MovingSteps

proc evictCoverage(needed: int) {.rarely.} =
  while coverageMasks.len > 0 and coverageCacheBytes + needed > coverageCacheBudget:
    var oldest = 0
    for i in 1 ..< coverageMasks.len:
      if coverageMasks[i].used < coverageMasks[oldest].used:
        oldest = i
    let gone = coverageMasks[oldest]
    if gone.hits == 0:
      # Made and let go unused: a path that does this keeps a budget's worth
      # of masks churning. The JSX DVD bounce draws its logo at a new
      # fraction every frame — a hundred of them, as `Date.now()` is whole
      # milliseconds — so the second-sight rule let it make a 10 KB mask most
      # frames, each evicted before its fraction came round again: no hits,
      # a mask's making dearer than the fill, and the UI's masks pushed out
      # (2026-11-07, 0 hits and 1-2 misses a frame at a full 255 KB).
      inc gone.path.maskWaste
      if gone.path.maskWaste >= MaskWasteLimit:
        gone.path.maskBanUntil = coverageCacheTick + MaskBanTicks
    coverageCacheBytes -= gone.bytes
    coverageMasks.del(oldest)
    coverageKeys.del(oldest)

proc findCoverage(key: CoverageKey, h: uint32): CoverageMask {.rarely.} =
  for i in 0 ..< coverageKeys.len:
    if coverageKeys[i] == h and coverageMasks[i].key == key:
      return coverageMasks[i]

proc rasterizeMask(shapes: seq[Polygon], rule: WindingRule): CoverageMask =
  ## The coverage of `shapes` (already at their fractional offset) over their
  ## bounds, through the same filler a direct fill runs, into a luma image:
  ## white at a pixel's coverage is that coverage.
  let bounds = computeBounds(shapes.shapesToSegments(skipHorizontal = false))
  if bounds.w <= 0 or bounds.h <= 0:
    return nil
  let
    x0 = floor(bounds.x).int - 1
    y0 = floor(bounds.y).int - 1
    w = ceil(bounds.x + bounds.w).int - x0 + 1
    h = ceil(bounds.y + bounds.h).int - y0 + 1
  if w <= 0 or h <= 0 or w * h > CoverageMaskMaxBytes:
    return nil
  var local = shapes
  local.transform(translate(vec2(-x0.float32, -y0.float32)))
  let mask = newImageGray8(w, h)
  # A Color, as every other caller passes: fillShapes is generic in it, and
  # a ColorRGBX here was a second 4 KB copy of it (and took gcc's inlining
  # of computeCoverage, a call per scanline, out of the one every fill runs).
  mask.fillShapes(local, color(1, 1, 1, 1), rule, OverwriteBlend)
  result = CoverageMask(x0: x0, y0: y0, width: w, height: h, bytes: w * h + h * 8 + 96)
  result.data = newSeq[uint8](w * h)
  copyMem(result.data[0].addr, mask.data8[0].addr, w * h)
  result.full = newSeq[(int32, int32)](h)
  for r in 0 ..< h:
    # The longest run of whole coverage: a box's inside, blitted as a span.
    var
      best = (0'i32, 0'i32)
      start = -1
    for i in 0 .. w:
      if i < w and result.data[r * w + i] == 255:
        if start < 0: start = i
      elif start >= 0:
        if i - start > best[1] - best[0]: best = (start.int32, i.int32)
        start = -1
    result.full[r] = best

proc spanFill(image: Image, rgbx: ColorRGBX, x0, x1, y: int) =
  ## An opaque colour over [x0, x1) of row y, stored packed.
  let start = image.dataIndex(x0, y)
  case image.format
  of pfRgb565: fillUnsafe16(image.data16, rgbxToRgb565(rgbx), start, x1 - x0)
  of pfGray8, pfGray4: image.fillGrey(rgbxToGray8(rgbx), start, x1 - x0)
  of pfRgbx: fillUnsafe(image.data, rgbx, start, x1 - x0)

proc spanBlend565(image: Image, rgbx: ColorRGBX, x0, x1, y: int) {.inline.} =
  ## A translucent colour blended normally over [x0, x1) of a 565 row, every
  ## pixel covered whole: what fillCoverage gives a coverage of 255, without
  ## the coverage read and the branches a pixel.
  let data16 = image.data16
  var idx = image.dataIndex(x0, y)
  let tables {.cursor.} = blendTables565(rgbx, x1 - x0)
  if not tables.isNil:
    for _ in x0 ..< x1:
      data16[idx] = tables.blended565(data16[idx])
      inc idx
  else:
    for _ in x0 ..< x1:
      data16[idx] = rgbxToRgb565(blendNormal(rgb565ToRgbx(data16[idx]), rgbx))
      inc idx

proc blitMask(image: Image, mask: CoverageMask, ix, iy: int, rgbx: ColorRGBX, blendMode: BlendMode) =
  let
    solid = rgbx.a == 255 and blendMode in {NormalBlend, OverwriteBlend}
    # A translucent colour over 565: its inside blended a pixel through the
    # colour's tables. Through fillCoverage each pixel of it was its coverage
    # read, two compares and the same blend: a card at half opacity, 31,000
    # pixels, was 12 ms of an ESP32-S3's frame (2027-01-02).
    sheer = image.format == pfRgb565 and blendMode == NormalBlend and rgbx.a != 255 and rgbx.a != 0
  for r in 0 ..< mask.height:
    let y = iy + mask.y0 + r
    if y < 0 or y >= image.height:
      continue
    let
      x = ix + mask.x0
      xs = max(x, 0)
      xe = min(x + mask.width, image.width)
    if xe <= xs:
      continue
    let
      row = r * mask.width
      (fa, fb) = mask.full[r]
    if (solid or sheer) and fb - fa >= 8:
      # The edges blended by coverage, the inside stored as a span (blended
      # as one where the colour is translucent).
      let
        a = clamp(x + fa.int, xs, xe)
        b = clamp(x + fb.int, xs, xe)
      if a > xs:
        image.fillCoverage(rgbx, xs, y, mask.data.toOpenArray(row + xs - x, row + a - x - 1), blendMode)
      if b > a:
        if solid: image.spanFill(rgbx, a, b, y)
        else: image.spanBlend565(rgbx, a, b, y)
      if xe > b:
        image.fillCoverage(rgbx, b, y, mask.data.toOpenArray(row + b - x, row + xe - x - 1), blendMode)
    else:
      image.fillCoverage(rgbx, xs, y, mask.data.toOpenArray(row + xs - x, row + xe - x - 1), blendMode)

proc fillFromCoverageCache(
  image: Image, path: Path, color: Color, transform: Mat3, rule: WindingRule,
  blendMode: BlendMode, stroke: bool, strokeWidth: float32, cap: LineCap, join: LineJoin,
  miterLimit: float32, dashes: seq[float32]
): bool {.rarely.} =
  ## Draws a shared path from its kept coverage, keeping it first when it is
  ## new. False when the cache does not apply (off, the path not shared, a
  ## transform that is not a translation, a blend it does not do, a dashed or
  ## huge stroke, a mask too large): the caller draws as it always has.
  if coverageCacheBudget <= 0: skip(csOff)
  if not path.shared: skip(csNotShared)
  if not transform.isAxisAligned(): skip(csTransform)
  if blendMode notin {NormalBlend, OverwriteBlend} or (stroke and dashes.len > 0): skip(csBlend)
  let
    tx = transform[2, 0]
    ty = transform[2, 1]
    sx = transform[0, 0]
    sy = transform[1, 1]
    ix = floor(tx).int
    iy = floor(ty).int
    fx = tx - ix.float32
    fy = ty - iy.float32
    key = CoverageKey(path: cast[uint](path), stroke: stroke, rule: rule,
      fx: int32(fx * 256), fy: int32(fy * 256), sx: int32(sx * 4096), sy: int32(sy * 4096),
      strokeWidth: if stroke: int32(strokeWidth * 256) else: 0,
      miterLimit: if stroke: int32(miterLimit * 256) else: 0,
      cap: cap, join: join)
  inc coverageCacheTick
  let h = uint32(hash(key)) or 1
  var mask = findCoverage(key, h)
  if mask.isNil or mask.path != path:
    if coverageSeen.len == 0:
      coverageSeen = newSeq[uint32](1024)
    if path.seenId == 0:
      inc coverageSeenIds
      if coverageSeenIds == 0: inc coverageSeenIds
      path.seenId = coverageSeenIds
    var named = key
    named.path = path.seenId.uint
    let
      seen = uint32(hash(named)) or 1
      slot = int(seen and uint32(coverageSeen.high))
      other = slot xor 1 # two slots a key: one collision does not forget it
    if coverageSeen[slot] != seen and coverageSeen[other] != seen:
      # The first sight: drawn as always, remembered.
      if coverageSeen[slot] == 0: coverageSeen[slot] = seen
      elif coverageSeen[other] == 0: coverageSeen[other] = seen
      else:
        coverageSeen[other] = coverageSeen[slot]
        coverageSeen[slot] = seen
      skip(csFirstSight)
    if path.maskWaste >= MaskWasteLimit and coverageCacheTick < path.maskBanUntil:
      skip(csWasted)
    # A mask covers the whole path; a fill under a view only what shows.
    # A large path seen through a small damage box is filled.
    let
      lb = path.localBounds()
      reach = if stroke: strokeWidth * max(1'f32, miterLimit) / 2 else: 0
      bx = (lb.x - reach) * sx + tx
      by = (lb.y - reach) * sy + ty
      bw = (lb.w + reach * 2) * sx
      bh = (lb.h + reach * 2) * sy
      visible = max(0'f32, min(bx + bw, image.width.float32) - max(bx, 0)) *
        max(0'f32, min(by + bh, image.height.float32) - max(by, 0))
    if bw * bh > 4 * visible + 256 or (bw + 3) * (bh + 3) > CoverageMaskMaxBytes:
      skip(csTooBig)
    let pixelScale = max(sx, sy)
    var shapes: seq[Polygon]
    if stroke:
      var points = 0
      let open = path.commandsToShapes(false, pixelScale)
      for shape in open:
        points += shape.len
      if points > strokeBatchPoints:
        skip(csLongStroke) # outlined whole, that would need the memory the batches avoid
      shapes = strokeShapes(open, strokeWidth, cap, join, miterLimit, dashes, pixelScale)
    else:
      shapes = path.closedShapes(pixelScale)
    shapes.transform(translate(vec2(fx, fy)) * scale(vec2(sx, sy)))
    mask = rasterizeMask(shapes, rule)
    if mask.isNil:
      skip(csEmpty)
    mask.path = path
    mask.key = key
    inc coverageCacheMisses
    if mask.bytes <= coverageCacheBudget:
      evictCoverage(mask.bytes)
      coverageKeys.add h
      coverageMasks.add mask
      coverageCacheBytes += mask.bytes
  else:
    inc coverageCacheHits
    inc mask.hits
    if mask.path.maskWaste > 0: dec mask.path.maskWaste
  mask.used = coverageCacheTick
  image.blitMask(mask, ix, iy, color.asRgbx(), blendMode)
  true

proc fromCoverageCache*(path: Path, transform: Mat3, width, height: int): bool {.raises: [], rarely.} =
  ## Whether a fill of the path into a `width` x `height` image is one the
  ## coverage cache takes (fillFromCoverageCache): blended from a kept mask,
  ## the same pixels wherever a whole pixel moves it. What only the cache's
  ## history decides (the path's first sight, a mask let go) is not asked.
  if coverageCacheBudget <= 0 or not path.shared or not transform.isAxisAligned():
    return false
  try:
    let
      lb = path.localBounds()
      sx = transform[0, 0]
      sy = transform[1, 1]
      bx = lb.x * sx + transform[2, 0]
      by = lb.y * sy + transform[2, 1]
      bw = lb.w * sx
      bh = lb.h * sy
      visible = max(0'f32, min(bx + bw, width.float32) - max(bx, 0)) *
        max(0'f32, min(by + bh, height.float32) - max(by, 0))
    bw * bh <= 4 * visible + 256 and (bw + 3) * (bh + 3) <= CoverageMaskMaxBytes
  except PixieError:
    false

# -------- The glyph cache
#
# A glyph is drawn from its coverage at its size and quarter-pixel offset,
# kept here: four bits a pixel over the glyph's own bounds, and nothing else
# of it (no outline, no flattened shapes, no path). A text names its glyphs
# with glyph paths (`newGlyphPath`, made by fonts.nim's `glyphPath`), which
# carry the face, the rune, the size and the bounds a damage box needs; a
# fill of one at an axis-aligned, uniform scale and a solid colour is a
# lookup and a blit, and the outline is made only when the glyph is not kept
# (and let go after its mask is made). Anything else (a rotation, a skew, a
# gradient, a stroke, a mask blend, a glyph too large to keep) is filled
# from an outline made for that fill, as before.
#
# Keyed by the face's serial, the rune, the size under the transform's scale
# (1/64 px) and the offset's fraction in quarter pixels: a glyph lands at
# most 1/8 px from where it was put. Least recently used out first, within
# `glyphCacheBudget` bytes (data plus GlyphEntryBytes an entry); 0 = off,
# which is pixie's default: the host sets it per render thread.
#
# A host that starts a pass per render (`newGlyphCachePass`) gets a cache that
# a render larger than the budget does not empty: a miss never puts out a
# glyph the same pass drew. Plain LRU loses every glyph to the render that
# needs a few more than fit (each letter goes just before it is drawn again,
# the E1003's layout: 3 hits in 62 at 64 KB, 2026-11-20); with passes the
# glyphs that fit stay, and the rest are drawn from masks made and let go.

type
  GlyphKey = object
    face: uint32
    rune: int32
    size: int32 # 1/64 px
    frac: int32 # fx * GlyphSteps + fy

  GlyphMask = object
    key: GlyphKey
    x0, y0: int32 # the mask's top left, relative to the glyph's whole-pixel origin
    w, h: int32
    newer, older: int32 # the LRU list, -1 at its ends
    pass: uint32 # the pass that last drew it (newGlyphCachePass)
    chain: int32 # the next entry in its bucket, or in the free list; -1: none
    data: seq[uint8] # rows of (w + 1) div 2 bytes, the left pixel in the low nibble

const
  GlyphSteps = 4
    ## Offsets kept per pixel, each way.
  GlyphMaskMaxPixels = 48 * 1024
    ## A glyph larger than this (a 220 px square) is filled from its outline,
    ## as a coverage mask that large is not made either.
  GlyphEntryBytes = 48
    ## What an entry costs beside its data, counted against the budget.

var
  glyphCacheBudget* {.threadvar.}: int ## bytes of glyph masks kept on this thread; 0 = off
  glyphCacheHits* {.threadvar.}: int
  glyphCacheMisses* {.threadvar.}: int
  glyphMasks {.threadvar.}: seq[GlyphMask]
  glyphBuckets {.threadvar.}: seq[int32] # power of two, -1: empty
  glyphFree {.threadvar.}: int32 # a slot of glyphMasks to reuse, through `chain`
  glyphNewest {.threadvar.}: int32
  glyphOldest {.threadvar.}: int32
  glyphLive {.threadvar.}: int
  glyphCacheBytes {.threadvar.}: int
  glyphRow {.threadvar.}: seq[uint8] # one row's coverage, unpacked for the blit
  glyphPass {.threadvar.}: uint32 # 0: no passes, plain LRU

var glyphOutliner*: GlyphOutliner
  ## Set once by fonts.nim: how a glyph path's outline is made.

proc newGlyphPath*(face: GlyphSource, rune: int32, size: float32, bounds: Rect): Path {.raises: [], rarely.} =
  ## A path that names a glyph of `face` at `size` px, at the origin, with the
  ## bounds of its outline (`localBounds`); never changed (shared).
  Path(glyphFace: face, glyphRune: rune, glyphSize: size, shared: true,
    bounded: true, bounds: bounds)

proc isGlyph*(path: Path): bool {.inline, raises: [].} =
  not path.glyphFace.isNil

proc sameGlyphPath*(a, b: Path): bool {.inline, raises: [].} =
  ## Whether two glyph paths name the same glyph of the same face at the same
  ## size: a fill of one is a fill of the other.
  not a.isNil and not b.isNil and not a.glyphFace.isNil and a.glyphFace == b.glyphFace and
    a.glyphRune == b.glyphRune and a.glyphSize == b.glyphSize

proc glyphOutline*(path: Path): Path {.raises: [PixieError], rarely.} =
  ## A glyph path's outline, made now and not kept; any other path itself.
  if path.glyphFace.isNil:
    return path
  if glyphOutliner.isNil:
    return newPath()
  glyphOutliner(path.glyphFace, path.glyphRune, path.glyphSize)

proc clearGlyphCache*() {.raises: [], rarely.} =
  ## Lets every kept glyph go (render memory is short; the thread is done).
  glyphMasks.setLen(0)
  glyphBuckets.setLen(0)
  glyphRow.setLen(0)
  glyphLive = 0
  glyphCacheBytes = 0

proc glyphCachePass*(): uint32 {.raises: [], rarely.} =
  ## The pass the render drawing now began (newGlyphCachePass); 0 for none.
  glyphPass

proc newGlyphCachePass*() {.raises: [], rarely.} =
  ## A render begins: what it draws from now on is kept over what an earlier
  ## render drew, and never put out for a glyph drawn later in it.
  inc glyphPass
  if glyphPass == 0:
    glyphPass = 1

proc glyphCacheUsedBytes*(): int {.raises: [], rarely.} =
  glyphCacheBytes

proc glyphCacheEntries*(): int {.raises: [], rarely.} =
  glyphLive

proc glyphHash(key: GlyphKey): uint32 {.inline.} =
  var h = key.face * 0x9E3779B1'u32
  h = (h xor cast[uint32](key.rune)) * 0x85EBCA77'u32
  h = (h xor cast[uint32](key.size)) * 0xC2B2AE3D'u32
  h = (h xor cast[uint32](key.frac)) * 0x27D4EB2F'u32
  h xor (h shr 15)

proc glyphBucket(key: GlyphKey): int {.inline.} =
  int(glyphHash(key) and uint32(glyphBuckets.high))

proc rehashGlyphs(size: int) {.rarely.} =
  glyphBuckets = newSeq[int32](size)
  for i in 0 ..< size:
    glyphBuckets[i] = -1
  var i = glyphNewest
  while i >= 0:
    let b = glyphBucket(glyphMasks[i].key)
    glyphMasks[i].chain = glyphBuckets[b]
    glyphBuckets[b] = i
    i = glyphMasks[i].older

proc unlinkGlyph(i: int32) {.rarely.} =
  let
    newer = glyphMasks[i].newer
    older = glyphMasks[i].older
  if newer >= 0: glyphMasks[newer].older = older else: glyphNewest = older
  if older >= 0: glyphMasks[older].newer = newer else: glyphOldest = newer

proc pushNewestGlyph(i: int32) {.rarely.} =
  glyphMasks[i].newer = -1
  glyphMasks[i].older = glyphNewest
  if glyphNewest >= 0: glyphMasks[glyphNewest].newer = i
  glyphNewest = i
  if glyphOldest < 0: glyphOldest = i

proc dropOldestGlyph() {.rarely.} =
  let i = glyphOldest
  if i < 0:
    return
  unlinkGlyph(i)
  let b = glyphBucket(glyphMasks[i].key)
  if glyphBuckets[b] == i:
    glyphBuckets[b] = glyphMasks[i].chain
  else:
    var at = glyphBuckets[b]
    while at >= 0 and glyphMasks[at].chain != i:
      at = glyphMasks[at].chain
    if at >= 0:
      glyphMasks[at].chain = glyphMasks[i].chain
  glyphCacheBytes -= glyphMasks[i].data.len + GlyphEntryBytes
  glyphMasks[i].data = @[]
  glyphMasks[i].chain = glyphFree
  glyphFree = i
  dec glyphLive

proc findGlyph(key: GlyphKey): int32 {.rarely.} =
  if glyphBuckets.len == 0:
    return -1
  result = glyphBuckets[glyphBucket(key)]
  while result >= 0 and glyphMasks[result].key != key:
    result = glyphMasks[result].chain

proc keepGlyph(mask: var GlyphMask): int32 {.rarely.} =
  ## Takes `mask` in as the newest entry, letting the oldest go first while
  ## it would not fit; -1 (and `mask` left as it is) when that would put out
  ## a glyph this pass drew.
  let bytes = mask.data.len + GlyphEntryBytes
  if glyphBuckets.len == 0:
    glyphMasks.setLen(0)
    glyphNewest = -1
    glyphOldest = -1
    glyphFree = -1
    glyphLive = 0
    glyphCacheBytes = 0
    rehashGlyphs(64)
  while glyphOldest >= 0 and glyphCacheBytes + bytes > glyphCacheBudget:
    if glyphPass != 0 and glyphMasks[glyphOldest].pass == glyphPass:
      return -1
    dropOldestGlyph()
  mask.pass = glyphPass
  if glyphFree >= 0:
    result = glyphFree
    glyphFree = glyphMasks[result].chain
    glyphMasks[result] = move(mask)
  else:
    result = glyphMasks.len.int32
    glyphMasks.add move(mask)
  inc glyphLive
  glyphCacheBytes += bytes
  pushNewestGlyph(result)
  if glyphLive > glyphBuckets.len:
    rehashGlyphs(glyphBuckets.len * 2)
  else:
    let b = glyphBucket(glyphMasks[result].key)
    glyphMasks[result].chain = glyphBuckets[b]
    glyphBuckets[b] = result

proc rasterizeGlyph(path: Path, size: float32, key: GlyphKey, fx, fy: int): GlyphMask {.rarely.} =
  ## The glyph's coverage at `size` px and the offset's fraction, through the
  ## filler a direct fill runs, packed to four bits a pixel. w = 0: it draws
  ## nothing (kept like that too: a space is not outlined again); w = -1: too
  ## large for a mask.
  result = GlyphMask(key: key)
  let outline = glyphOutliner(path.glyphFace, path.glyphRune, size)
  var shapes = outline.commandsToShapes(true, 1)
  var
    minX = float32.high
    minY = float32.high
    maxX = float32.low
    maxY = float32.low
  for shape in shapes:
    for p in shape:
      minX = min(minX, p.x)
      minY = min(minY, p.y)
      maxX = max(maxX, p.x)
      maxY = max(maxY, p.y)
  if maxX <= minX or maxY <= minY:
    return
  let
    dx = fx.float32 / GlyphSteps
    dy = fy.float32 / GlyphSteps
    x0 = floor(minX + dx).int - 1
    y0 = floor(minY + dy).int - 1
    w = ceil(maxX + dx).int - x0 + 1
    h = ceil(maxY + dy).int - y0 + 1
  if w * h > GlyphMaskMaxPixels:
    result.w = -1
    return
  shapes.transform(translate(vec2(dx - x0.float32, dy - y0.float32)))
  let mask = newImageGray8(w, h)
  mask.fillShapes(shapes, color(1, 1, 1, 1), NonZero, OverwriteBlend)
  # Trim the rows and columns nothing covers (the margin above, a flat
  # glyph's empty ends).
  var
    top = h
    bottom = -1
    left = w
    right = -1
  for y in 0 ..< h:
    for x in 0 ..< w:
      if mask.data8[y * w + x] != 0:
        top = min(top, y)
        bottom = max(bottom, y)
        left = min(left, x)
        right = max(right, x)
  if bottom < 0:
    return
  let
    tw = right - left + 1
    th = bottom - top + 1
    rowBytes = (tw + 1) div 2
  result.x0 = int32(x0 + left)
  result.y0 = int32(y0 + top)
  result.w = tw.int32
  result.h = th.int32
  result.data = newSeq[uint8](rowBytes * th)
  for y in 0 ..< th:
    for x in 0 ..< tw:
      # 0 and 255 stay exact: an inside is stored as a span, an outside not at all.
      let q = (mask.data8[(y + top) * w + x + left].int * 15 + 127) div 255
      let at = y * rowBytes + x div 2
      if (x and 1) == 0:
        result.data[at] = result.data[at] or q.uint8
      else:
        result.data[at] = result.data[at] or uint8(q shl 4)

proc blitGlyph(image: Image, i: int32, ix, iy: int, rgbx: ColorRGBX, blendMode: BlendMode) =
  template m: untyped = glyphMasks[i]
  if m.w <= 0:
    return
  let rowBytes = (m.w.int + 1) div 2
  if glyphRow.len < m.w:
    glyphRow.setLen(m.w)
  for r in 0 ..< m.h.int:
    let y = iy + m.y0 + r
    if y < 0 or y >= image.height:
      continue
    let
      x = ix + m.x0
      xs = max(x, 0)
      xe = min(x + m.w, image.width)
    if xe <= xs:
      continue
    let
      base = r * rowBytes
      last = xe - x
    var
      px = xs - x
      o = 0
    if (px and 1) == 1:
      glyphRow[0] = (m.data[base + px shr 1] shr 4) * 17
      inc px
      inc o
    while px + 1 < last:
      let b = m.data[base + px shr 1]
      glyphRow[o] = (b and 15) * 17
      glyphRow[o + 1] = (b shr 4) * 17
      px += 2
      o += 2
    if px < last:
      glyphRow[o] = (m.data[base + px shr 1] and 15) * 17
    image.fillCoverage(rgbx, xs, y, glyphRow.toOpenArray(0, xe - xs - 1), blendMode)

proc fromGlyphCache*(path: Path, transform: Mat3, blendMode = NormalBlend): bool {.raises: [], rarely.} =
  ## Whether a fill of the glyph path is drawn from the glyph cache (fillGlyph):
  ## the same pixels wherever a whole pixel moves it. False when the cache
  ## does not apply (off, not a glyph, a transform that is not a translation
  ## and a scale the same both ways to an eighth of a pixel over the glyph, a
  ## blend it does not do, a glyph too large). A UI laid out at a render scale
  ## rounds its width and height each to a whole pixel, so it is stretched a
  ## hair more one way (410x502 at 320x392: 1.2813 and 1.2806); held to the
  ## same scale, every letter of it was filled from its outline.
  if glyphCacheBudget <= 0 or path.glyphFace.isNil or glyphOutliner.isNil:
    return false
  if blendMode notin {NormalBlend, OverwriteBlend} or not transform.isAxisAligned():
    return false
  let
    s = transform[0, 0]
    b = path.bounds
  if abs(transform[1, 1] - s) * max(abs(b.y), abs(b.y + b.h)) > 0.125'f32:
    return false
  (b.w * s + 3) * (b.h * s + 3) <= GlyphMaskMaxPixels.float32

proc glyphPlace*(t: float32): int {.inline, raises: [].} =
  ## Where the glyph cache puts a glyph translated by `t`, in quarter pixels.
  ## An eighth goes up on both sides of zero (`round` takes it away from
  ## zero): a glyph an eighth of a pixel off a quarter (text under a scale of
  ## 1.5) drawn into a view that starts right of it or below it (a repaint's
  ## box) has a negative offset there, and landed a quarter pixel from where
  ## a whole render puts it. And what is an eighth but for the last bit of a
  ## float goes up with it (`SnapEarly`): a place is a sum (a box's place, a
  ## group's move, a view's corner taken off), and -6.1250005 on the canvas
  ## was -8.125 in a view two pixels in, a quarter pixel apart again.
  floor(t * GlyphSteps + (0.5'f32 + SnapEarly)).int

proc onWholePixels*(path: Path, transform: Mat3, bounds: var Rect): bool {.raises: [].} =
  ## Whether `path` under `transform` is lines along the axes alone (moves,
  ## lines and closes, each line keeping its x or its y), every point on a
  ## whole pixel: a square box's shape or border ring. Filled, it covers each
  ## pixel wholly or not at all, so it fills the same pixels moved by whole
  ## pixels, kept coverage or not (a box moved as pixels, a scroll); `bounds`
  ## is then exactly the pixels it can cover.
  if transform[0, 1] != 0 or transform[1, 0] != 0 or path.commands.len == 0:
    return false
  var
    i = 0
    last, start: Vec2
    open = false
    lo = vec2(Inf.float32, Inf.float32)
    hi = vec2(-Inf.float32, -Inf.float32)
  while i < path.commands.len:
    let kind = PathCommandKind(path.commands[i])
    case kind
    of Move, Line:
      if i + 2 >= path.commands.len:
        return false
      let p = transform * vec2(path.commands[i + 1], path.commands[i + 2])
      if p.x != round(p.x) or p.y != round(p.y):
        return false
      lo = vec2(min(lo.x, p.x), min(lo.y, p.y))
      hi = vec2(max(hi.x, p.x), max(hi.y, p.y))
      if kind == Line:
        if not open or p.x != last.x and p.y != last.y:
          return false
      else:
        if open and last.x != start.x and last.y != start.y:
          return false
        start = p
        open = true
      last = p
      i += 3
    of Close:
      if not open or last.x != start.x and last.y != start.y:
        return false
      last = start
      inc i
    else:
      return false
  if open and last.x != start.x and last.y != start.y:
    return false
  bounds = rect(lo.x, lo.y, max(hi.x - lo.x, 0), max(hi.y - lo.y, 0))
  true

proc onWholePixels*(path: Path, transform: Mat3): bool {.inline, raises: [].} =
  var bounds: Rect
  path.onWholePixels(transform, bounds)

proc isMoving*(path: Path): bool {.inline, raises: [].} =
  ## Whether fills of the path are snapped to quarter pixels (snapMoving):
  ## where they land depends on what the path went through before.
  path.moving

proc fillGlyph*(
  image: Image, path: Path, color: Color, transform: Mat3, blendMode: BlendMode
): bool {.raises: [PixieError], rarely.} =
  ## Draws a glyph path from the glyph cache, keeping its mask first when it
  ## is new. False when the cache does not apply (fromGlyphCache): the caller
  ## fills its outline.
  if not path.fromGlyphCache(transform, blendMode):
    return false
  let size = path.glyphSize * transform[0, 0]
  template floorSteps(q: int): int =
    (if q >= 0: q div GlyphSteps else: -((GlyphSteps - 1 - q) div GlyphSteps))
  let
    qx = glyphPlace(transform[2, 0])
    qy = glyphPlace(transform[2, 1])
    ix = floorSteps(qx)
    iy = floorSteps(qy)
    fx = qx - ix * GlyphSteps
    fy = qy - iy * GlyphSteps
    key = GlyphKey(face: path.glyphFace.serial, rune: path.glyphRune,
      size: int32(round(size * 64)), frac: int32(fx * GlyphSteps + fy))
  var i = findGlyph(key)
  if i >= 0:
    inc glyphCacheHits
    glyphMasks[i].pass = glyphPass
    if i != glyphNewest:
      unlinkGlyph(i)
      pushNewestGlyph(i)
  else:
    inc glyphCacheMisses
    var mask = rasterizeGlyph(path, size, key, fx, fy)
    if mask.w < 0:
      return false
    if (mask.data.len + GlyphEntryBytes) * 4 <= glyphCacheBudget:
      i = keepGlyph(mask)
    if i < 0:
      # More than a quarter of the budget, or no room this pass: drawn from
      # the mask made, not kept.
      if mask.w == 0:
        return true
      let at = glyphMasks.len
      glyphMasks.add move(mask)
      image.blitGlyph(at.int32, ix, iy, color.asRgbx(), blendMode)
      glyphMasks.setLen(at)
      return true
  image.blitGlyph(i, ix, iy, color.asRgbx(), blendMode)
  true


proc fillWholePixels(image: Image, path: Path, color: Color, transform: Mat3, rule: WindingRule,
    blendMode: BlendMode): bool =
  ## A fill of a path of lines along the axes on whole pixels (onWholePixels:
  ## a square box, a border ring), drawn as the rasterizer draws a row it
  ## needs no antialiasing for: every pixel it covers it covers wholly, so each
  ## row's crossings go to `fillHits` (solid runs stored as runs, a box across
  ## whole rows of a contiguous image one run) and nothing else is touched. The
  ## same pixels with no flattening, no partitions, no coverage worked out: a
  ## desktop's bevels were 57 fills a frame of a window dragged, half a
  ## millisecond each on an ESP32-S3, for a few hundred pixels. False where it
  ## does not apply.
  if blendMode notin {NormalBlend, OverwriteBlend}:
    return false
  var bounds: Rect
  if not path.onWholePixels(transform, bounds):
    return false
  let rgbx = color.asRgbx()
  let
    y0 = max(bounds.y.int, 0)
    y1 = min((bounds.y + bounds.h).int, image.height)
  if y1 <= y0 or bounds.x.int >= image.width or (bounds.x + bounds.w).int <= 0:
    return true
  # Its vertical edges: x, the rows they span, and which way they go.
  var edges: seq[tuple[x, top, bottom, dir: int32]]
  var
    i = 0
    at, start: Vec2
  template edge(a, b: Vec2) =
    if a.x == b.x and a.y != b.y:
      edges.add (int32(a.x), int32(min(a.y, b.y)), int32(max(a.y, b.y)), (if b.y > a.y: 1'i32 else: -1'i32))
  while i < path.commands.len:
    let kind = PathCommandKind(path.commands[i])
    case kind
    of Move:
      edge(at, start)
      start = transform * vec2(path.commands[i + 1], path.commands[i + 2])
      at = start
      i += 3
    of Line:
      let p = transform * vec2(path.commands[i + 1], path.commands[i + 2])
      edge(at, p)
      at = p
      i += 3
    of Close:
      edge(at, start)
      at = start
      inc i
    else:
      return false
  edge(at, start)
  # A box across whole rows of a contiguous image, opaque: one run, as the
  # rasterizer fills such a partition (a page's background).
  if edges.len == 2 and edges[0].top == edges[1].top and edges[0].bottom == edges[1].bottom and
      min(edges[0].x, edges[1].x) <= 0 and max(edges[0].x, edges[1].x) >= image.width and
      (blendMode == OverwriteBlend or rgbx.a == 255) and image.isContiguous:
    let
      start = image.dataIndex(0, y0)
      len = image.dataIndex(0, y1) - start
    if image.format == pfRgb565:
      fillUnsafe16(image.data16, rgbxToRgb565(rgbx), start, len)
    elif image.format >= pfGray8:
      image.fillGrey(rgbxToGray8(rgbx), start, len)
    else:
      fillUnsafe(image.data, rgbx, start, len)
    return true
  # A box (most of them: a square box is one): the same run in every row.
  # Opaque, stored as that run, as fillHits stores it; see-through, its two
  # crossings are made once and not once a row. Made and sorted a row, with
  # the walk of them, a box was 2.6 us a row on an ESP32-S3 beside its
  # pixels: 5 ms of a frame of nine squares (2027-01-02).
  let box = edges.len == 2 and edges[0].top == edges[1].top and edges[0].bottom == edges[1].bottom and
    edges[0].dir != edges[1].dir
  if box and (blendMode == OverwriteBlend or rgbx.a == 255):
    let
      x0 = clamp(min(edges[0].x, edges[1].x).int, 0, image.width)
      x1 = clamp(max(edges[0].x, edges[1].x).int, 0, image.width)
    if x1 > x0:
      for y in y0 ..< y1:
        image.spanFill(rgbx, x0, x1, y)
    return true
  var hits: seq[(Fixed32, int16)]
  for y in y0 ..< y1:
    if not box or y == y0:
      hits.setLen(0)
      for e in edges:
        if e.top <= y and y < e.bottom:
          let at = cast[Fixed32](clamp(e.x.int, 0, image.width) * 256)
          var k = hits.len
          hits.add (at, e.dir.int16)
          while k > 0 and hits[k - 1][0] > at:
            swap(hits[k - 1], hits[k])
            dec k
    if hits.len >= 2:
      image.fillHits(rgbx, 0, y, hits, hits.len, rule, blendMode)
  true

proc fillPath*(
  image: Image,
  path: SomePath,
  paint: Paint,
  transform = mat3(),
  windingRule = NonZero
) {.raises: [PixieError], rarely.} =
  ## Fills a path.
  paint.opacity = clamp(paint.opacity, 0, 1)

  if paint.opacity == 0:
    return

  when path is Path:
    if path.isGlyph:
      # From the glyph cache where it can be; from an outline made for this
      # fill where it cannot.
      if paint.kind == SolidPaint and (paint.color.a > 0 or paint.blendMode == OverwriteBlend):
        var color = paint.color
        color.a *= paint.opacity
        var drawn: bool
        pathProbe(ppGlyph):
          drawn = image.fillGlyph(path, color, transform, paint.blendMode)
        if drawn:
          return
      elif paint.kind == SolidPaint:
        return
      image.fillPath(path.glyphOutline(), paint, transform, windingRule)
      return

  if paint.kind == SolidPaint:
    if paint.color.a > 0 or paint.blendMode == OverwriteBlend:
      var color = paint.color
      color.a *= paint.opacity
      var transform = transform
      when path is Path:
        var whole: bool
        pathProbe(ppFill):
          whole = image.fillWholePixels(path, color, transform, windingRule, paint.blendMode)
        if whole:
          return
        if coverageCacheBudget > 0:
          path.snapMoving(transform)
        var masked: bool
        pathProbe(ppFillMask):
          masked = image.fillFromCoverageCache(path, color, transform, windingRule, paint.blendMode,
            false, 0, ButtCap, MiterJoin, 0, @[])
        if masked:
          return
      pathProbe(ppFill):
        var shapes = parseSomePath(path, true, transform.pixelScale())
        shapes.transform(transform)
        image.fillShapes(shapes, color, windingRule, paint.blendMode)
    return

  pathProbe(ppPaint):
    if not image.fillGradientBox(path, paint, transform):
      image.paintThroughMask(paint, transform, shapeBounds(path, transform)):
        mask.fillPath(path, color(1, 1, 1, 1), stripTransform, windingRule)

proc strokeSolidShapes(
  image: Image,
  shapes: seq[Polygon],
  color: Color,
  transform: Mat3,
  pixelScale: float32,
  strokeWidth: float32,
  lineCap: LineCap,
  lineJoin: LineJoin,
  miterLimit: float32,
  dashes: seq[float32],
  blendMode: BlendMode
) {.raises: [PixieError], rarely.} =
  ## strokePath's one colour: `shapes` (the path flattened at `pixelScale`)
  ## outlined and filled. Not generic, so a Path and path data share it.
  let probeStart = if pathProbeOn: getMonoTime() else: MonoTime()
  defer:
    if pathProbeOn:
      pathProbeEnd(ppStroke, probeStart)
  let
    # An opaque color blended normally is filled a batch of its outline at
    # a time (strokeShapes' `flush`): what one batch paints, the next
    # painting again leaves as it was (bar the soft edge where two batches
    # cross). A stroke outlines every point and the fill holds every edge
    # of what it is given at once, so a long path outlined whole needed
    # megabytes that a frame does not have: a map's roads (thousands of
    # subpaths), a hand-drawn line (one subpath, thousands of points). A
    # translucent stroke stays one fill: two batches over the same pixels
    # would show where they cross.
    batches = color.a >= 1 and blendMode == NormalBlend
  proc fill(outline: var seq[Polygon]) {.raises: [PixieError], rarely.} =
    outline.transform(transform)
    image.fillShapes(outline, color, NonZero, blendMode)
  var flush: proc(outline: var seq[Polygon]) {.raises: [PixieError].}
  if batches:
    flush = fill
  var outline = strokeShapes(shapes, strokeWidth, lineCap, lineJoin, miterLimit, dashes,
    pixelScale, flush)
  fill(outline)

proc strokePath*(
  image: Image,
  path: SomePath,
  paint: Paint,
  transform = mat3(),
  strokeWidth: float32 = 1.0,
  lineCap = ButtCap,
  lineJoin = MiterJoin,
  miterLimit = defaultMiterLimit,
  dashes: seq[float32] = @[]
) {.raises: [PixieError], rarely.} =
  ## Strokes a path.
  paint.opacity = clamp(paint.opacity, 0, 1)

  if paint.opacity == 0:
    return

  when path is Path:
    if path.isGlyph:
      image.strokePath(path.glyphOutline(), paint, transform, strokeWidth, lineCap,
        lineJoin, miterLimit, dashes)
      return

  if paint.kind == SolidPaint:
    if paint.color.a > 0 or paint.blendMode == OverwriteBlend:
      var color = paint.color
      color.a *= paint.opacity
      when path is Path:
        var masked: bool
        pathProbe(ppStrokeMask):
          masked = image.fillFromCoverageCache(path, color, transform, NonZero, paint.blendMode,
            true, strokeWidth, lineCap, lineJoin, miterLimit, dashes)
        if masked:
          return
      let pixelScale = transform.pixelScale()
      image.strokeSolidShapes(parseSomePath(path, false, pixelScale), color,
        transform, pixelScale, strokeWidth, lineCap, lineJoin, miterLimit,
        dashes, paint.blendMode)
    return

  var bounds = shapeBounds(path, transform)
  let reach = strokeWidth * transform.pixelScale() * max(1'f32, miterLimit) / 2
  bounds.x -= reach
  bounds.y -= reach
  bounds.w += reach * 2
  bounds.h += reach * 2
  pathProbe(ppPaint):
    image.paintThroughMask(paint, transform, bounds):
      mask.strokePath(
        path,
        color(1, 1, 1, 1),
        stripTransform,
        strokeWidth,
        lineCap,
        lineJoin,
        miterLimit,
        dashes
      )

proc fillPathText*(
  image: Image,
  data: string,
  paint: Paint,
  transform = mat3(),
  windingRule = NonZero
) {.raises: [PixieError], rarely.} =
  ## fillPath for path data that is read here and let go (the SVG reader's
  ## long paths, `lateData`): one colour straight from the commands' flattening,
  ## any other paint through a Path. Draws what `fillPath(data, ...)` does
  ## without a second copy of fillPath made for strings.
  paint.opacity = clamp(paint.opacity, 0, 1)
  if paint.opacity == 0:
    return
  if paint.kind != SolidPaint:
    image.fillPath(parsePath(data), paint, transform, windingRule)
    return
  if paint.color.a > 0 or paint.blendMode == OverwriteBlend:
    var color = paint.color
    color.a *= paint.opacity
    pathProbe(ppFill):
      var shapes = parsePath(data).commandsToShapes(true, transform.pixelScale())
      shapes.transform(transform)
      image.fillShapes(shapes, color, windingRule, paint.blendMode)

proc strokePathText*(
  image: Image,
  data: string,
  paint: Paint,
  transform = mat3(),
  strokeWidth: float32 = 1.0,
  lineCap = ButtCap,
  lineJoin = MiterJoin,
  miterLimit = defaultMiterLimit,
  dashes: seq[float32] = @[]
) {.raises: [PixieError], rarely.} =
  ## strokePath for path data that is read here and let go, as fillPathText.
  paint.opacity = clamp(paint.opacity, 0, 1)
  if paint.opacity == 0:
    return
  if paint.kind != SolidPaint:
    image.strokePath(parsePath(data), paint, transform, strokeWidth, lineCap,
      lineJoin, miterLimit, dashes)
    return
  if paint.color.a > 0 or paint.blendMode == OverwriteBlend:
    var color = paint.color
    color.a *= paint.opacity
    let pixelScale = transform.pixelScale()
    image.strokeSolidShapes(parsePath(data).commandsToShapes(false, pixelScale),
      color, transform, pixelScale, strokeWidth, lineCap, lineJoin, miterLimit,
      dashes, paint.blendMode)

proc overlaps(
  shapes: seq[Polygon],
  test: Vec2,
  windingRule: WindingRule
): bool {.rarely.} =
  var hits: seq[(Fixed32, int16)]

  let
    scanline = line(vec2(0, test.y), vec2(1000, test.y))
    segments = shapes.shapesToSegments()
  for (segment, winding) in segments:
    if segment.at.y <= scanline.a.y and segment.to.y >= scanline.a.y:
      var at: Vec2
      if scanline.intersects(segment, at):
        if segment.to != at:
          hits.add((at.x.fixed32, winding))

  sortHits(hits, hits.len)

  let testX = test.x.fixed32

  var count: int
  for (at, winding) in hits:
    if at > testX:
      return shouldFill(windingRule, count)
    count += winding

proc fillOverlaps*(
  path: Path,
  test: Vec2,
  transform = mat3(), ## Applied to the path, not the test point.
  windingRule = NonZero
): bool {.raises: [PixieError], rarely.} =
  ## Returns whether or not the specified point is contained in the current path.
  var shapes = path.commandsToShapes(true, transform.pixelScale())
  shapes.transform(transform)
  shapes.overlaps(test, windingRule)

proc strokeOverlaps*(
  path: Path,
  test: Vec2,
  transform = mat3(), ## Applied to the path, not the test point.
  strokeWidth: float32 = 1.0,
  lineCap = ButtCap,
  lineJoin = MiterJoin,
  miterLimit = defaultMiterLimit,
  dashes: seq[float32] = @[],
): bool {.raises: [PixieError], rarely.} =
  ## Returns whether or not the specified point is inside the area contained
  ## by the stroking of a path.
  let pixelScale = transform.pixelScale()
  var strokeShapes = strokeShapes(
    path.commandsToShapes(false, pixelScale),
    strokeWidth,
    lineCap,
    lineJoin,
    miterLimit,
    dashes,
    pixelScale
  )
  strokeShapes.transform(transform)
  strokeShapes.overlaps(test, NonZero)

when defined(release):
  {.pop.}
