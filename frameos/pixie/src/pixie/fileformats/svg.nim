## Load SVG files.

import std/hashes
import bumpy, chroma, ../common, ../fonts, ../images, ../internal, ../paints,
    ../paths, parsexml, strtabs, strutils, tables, unicode, vmath, xmlparser, xmltree

const
  xmlSignature* = "<?xml"
  svgSignature* = "<svg"

type
  Svg* = ref object
    width*, height*: int
    elements: seq[SvgElement]
    gradients: Table[string, SvgGradient]
    viewBoxWidth, viewBoxHeight: float32 # what percentage lengths refer to
    lateData: bool # long path data is read when its element is drawn (parseSvg)
    reuse: bool # nodes handed over again keep their parse (parseSvg's `reuse`)
    viewports: seq[SvgViewport] # the nested `<svg>`s, outer before inner (scrollDamage)

  SvgViewport = object
    ## A nested `<svg>` of a parse: its clip in the image's pixels, where its
    ## user box lands (its transform's translation: a scroll moves it), and
    ## its elements, `elements[first ..< last]`.
    clip: Rect
    tx, ty: float32
    first, last: int32

  SvgNodePaint = object
    fill: ColorRGBA
    opacity: float32

  SvgNodeShared {.union.} = object
    ## Room a node uses one way or the other, never both: a node one fills
    ## by value (`filled`) has its colour and opacity there, any other its
    ## caller's mark. Two words, so that a node is no larger for it.
    paint: SvgNodePaint
    mark: array[2, uint32]

  SvgNode* {.acyclic.} = ref object
    ## What `parseSvg` reads: an element (`tag`, `attrs`, `children`), a run
    ## of text inside one (an empty `tag`), or the text of an entity, which
    ## keeps its spaces (`tag` "&"). Markup becomes a tree of these
    ## (`parseSvgNodes`); a caller that holds a drawing in some other form
    ## builds the tree itself and skips the markup — the larger half of an
    ## animated document's parse. Such a caller can also hand over what markup
    ## has no words for: the picture an `<image>` draws (`image`) and the
    ## outline of a `<path>` (`path`, in place of its `d`).
    tag*: string
    text*: string
    attrs*: seq[(string, string)]
    children*: seq[SvgNode]
    image*: Image
    path*: Path
    offset*: Vec2 ## a translation after `transform`: what a caller would
                  ## otherwise write as a transform string for every glyph
                  ## of a text run (frameos/ui/layout.nim emitText)
    shared: SvgNodeShared ## with `filled` its fill and opacity, else the
                          ## caller's mark (the accessors below)
    stamp*: float32 ## the fill is drawn this far around the node's place
                    ## (in its own units), and not at it: the line around a
                    ## letter that another node fills over it
                    ## (frameos/ui/layout.nim emitOutline). Rings of eight
                    ## copies, two of the target's pixels apart, at whole
                    ## pixels: nothing is stroked, and a glyph's copies are
                    ## the one mask the glyph cache has of it.
    filled*: bool ## `fill` and `opacity`, not attributes, say how the node
                  ## is filled: a caller that has the colour as a value (a
                  ## UI's every box and glyph) writes no "#rrggbb" for the
                  ## parse to read back.
    opaque*: bool ## an `<image>` whose every pixel is opaque, as its caller
                  ## knows (a picture with no alpha is so by its format): at
                  ## its own size on whole pixels it is copied, not blended,
                  ## and hides what is under it.
    # What parseSvg made of this node as a child of the document, and under
    # which inherited properties: a caller that hands the same node over
    # again (a UI's unchanged card) gets the same elements back unparsed.
    # A node is not changed once parsed, as a shared path is not. The
    # properties are the document's, one object for every node parsed
    # with them, not a copy in each.
    parsed: seq[SvgElement]
    parsedUnder: ref SvgProperties # nil: not parsed

  SvgElement = ref object
    ## One thing an SVG draws. Never changed once made, so the parses that
    ## bring a node's elements back (`SvgNode.parsed`) and every frame a
    ## caller keeps for its damage share it: a pointer per element, not a
    ## copy of its properties each. The same element in two parses is one
    ## object, which is how damageRects knows it without comparing.
    path: Path
    late: SvgNode # the `<path>` whose data is read when it is drawn, `path`
                  # nil until then and after (parseSvg's `lateData`)
    props: SvgProperties
    bounds: Rect # paintBounds, once measured (w < 0: not yet)

  SvgTextAnchor = enum
    StartAnchor, MiddleAnchor, EndAnchor

  SvgBaseline = enum
    AlphabeticBaseline, MiddleBaseline, HangingBaseline, IdeographicBaseline

  SvgProperties = object
    display: bool
    fillRule: WindingRule
    fill: string
    # `fill` parsed once, when it is a plain colour (fillSolid): a UI's every
    # glyph and box was a parseHtmlColor per element per draw.
    fillColor: Color
    fillSolid: bool
    stamp: float32 # SvgNode.stamp: the node's own, never inherited
    stroke: ColorRGBX
    strokeWidth: float32
    strokeLineCap: LineCap
    strokeLineJoin: LineJoin
    strokeMiterLimit: float32
    strokeDashArray: seq[float32]
    transform: Mat3
    opacity, fillOpacity, strokeOpacity: float32
    fontFamily: string
    fontSize: float32
    fontWeight: int
    fontItalic: bool
    textAnchor: SvgTextAnchor
    baseline: SvgBaseline
    # A square-cornered `<rect>` element's own box, before `transform`
    # (`coversOpaque`). Never inherited: parseSvgProperties clears it.
    isRect: bool
    rectX, rectY, rectW, rectH: float32
    # An `<image>`: the picture, the box it is drawn stretched into, and
    # whether it is clipped to the element's own box (rectX.., `slice`).
    # Never inherited either.
    image: Image
    imageBox: Rect
    imageClip: bool
    imagePixelated: bool # image-rendering="pixelated"
    imageOpaque: bool # SvgNode.opaque, or a picture with no alpha
    # The viewport of a nested `<svg>` it is inside (and of every one around
    # that), in the parsed image's pixels: nothing is drawn outside it. An
    # axis-aligned box; w < 0: none. Inherited.
    clip: Rect

  SvgGradient = object
    kind: PaintKind         # LinearGradientPaint or RadialGradientPaint
    x1, y1, x2, y2: float32 # linear: the gradient vector, user space
    cx, cy, r: float32      # radial: centre and radius, user space
    transform: Mat3         # gradientTransform
    stops: seq[ColorStop]

  SvgTypefaceResolver* = proc(
    family: string, weight: int, italic: bool
  ): Typeface {.gcsafe, raises: [].}
    ## Turns a CSS font-family name into a typeface for `<text>`. Called once
    ## per candidate in a `font-family` list, most-preferred first; return nil
    ## to decline and let the next candidate try. Called a final time with an
    ## empty family for the default face, so returning nil there means the text
    ## is skipped rather than the SVG failing.

template failInvalid() =
  raise newException(PixieError, "Invalid SVG data")

proc newSvgElement(path: Path, props: SvgProperties): SvgElement =
  # An element is never changed once made, its path neither: shared, so its
  # bounds and flattened shapes are kept, and a fill that draws it again (a
  # kept icon's <circle> or <line>) blends its kept coverage (paths.nim).
  if not path.isNil:
    path.share()
  SvgElement(path: path, props: props, bounds: rect(0, 0, -1, -1))

proc newSvgElement(element: (Path, SvgProperties)): SvgElement =
  newSvgElement(element[0], element[1])

var svgTypefaceResolverImpl: SvgTypefaceResolver

proc setSvgTypefaceResolver*(resolver: SvgTypefaceResolver) {.raises: [].} =
  ## Installs the hook `<text>` uses to find typefaces. Pixie ships no fonts, so
  ## without one `<text>` elements are skipped: an application that wants text
  ## rendered supplies its own font lookup here (see `readTypeface`).
  svgTypefaceResolverImpl = resolver

proc svgTypefaceResolver*(): SvgTypefaceResolver {.raises: [].} =
  ## The currently installed typeface resolver, or nil.
  {.cast(gcsafe).}:
    result = svgTypefaceResolverImpl

proc attr*(node: SvgNode, name: string): string =
  ## The value of attribute `name`, or "" when the element has none. A
  ## handful of attributes per element: a scan beats a hash table, and costs
  ## no table.
  for i in 0 ..< node.attrs.len:
    if node.attrs[i][0] == name:
      return node.attrs[i][1]

proc attrLen(node: SvgNode, name: string): int =
  ## The length of attribute `name`'s value, without a copy of it.
  for i in 0 ..< node.attrs.len:
    if node.attrs[i][0] == name:
      return node.attrs[i][1].len

proc fill*(node: SvgNode): ColorRGBA {.inline.} =
  ## With `filled`: the colour, its alpha the fill-opacity.
  node.shared.paint.fill

proc `fill=`*(node: SvgNode, color: ColorRGBA) {.inline.} =
  node.shared.paint.fill = color

proc opacity*(node: SvgNode): float32 {.inline.} =
  ## With `filled`: the node's opacity.
  node.shared.paint.opacity

proc `opacity=`*(node: SvgNode, opacity: float32) {.inline.} =
  node.shared.paint.opacity = opacity

proc filledNode*(tag: string, path: Path, fill: ColorRGBA, opacity = 1'f32, stamp = 0'f32,
    offset = vec2(0, 0)): SvgNode =
  ## A node filled by value (`filled`): its outline, colour and opacity.
  result = SvgNode(tag: tag, path: path, filled: true, stamp: stamp, offset: offset)
  result.fill = fill
  result.opacity = opacity

proc paintLike*(node, other: SvgNode) {.inline.} =
  ## `node` filled as `other` is: by value where `other` is, else not.
  node.filled = other.filled
  node.shared = other.shared

proc mark*(node: SvgNode): uint64 {.inline.} =
  ## Without `filled`: the caller's own, never read here (what the element
  ## the node was read from said, hashed: frameos's JSX reader knows an
  ## element again by it); 0 for nothing.
  node.shared.mark[0].uint64 or (node.shared.mark[1].uint64 shl 32)

proc `mark=`*(node: SvgNode, mark: uint64) {.inline.} =
  node.shared.mark = [uint32(mark and 0xffff_ffff'u64), uint32(mark shr 32)]

proc setAttr*(node: SvgNode, name, value: string) =
  for i in 0 ..< node.attrs.len:
    if node.attrs[i][0] == name:
      node.attrs[i][1] = value
      return
  node.attrs.add((name, value))

proc isText(node: SvgNode): bool {.inline.} =
  node.tag.len == 0 or node.tag == "&"

proc attrOrDefault(node: SvgNode, name, default: string): string =
  result = node.attr(name)
  if result.len == 0:
    result = default

var fillColors {.threadvar.}: seq[(string, Color)] # 64 slots, made on first use
  ## Colour strings parsed lately, by hash: a UI's nodes say the same few
  ## colours over and over, and parseHtmlColor was ~0.1 ms a call on an ESP32.

proc parseFillColor(fill: string): Color {.raises: [PixieError, ValueError].} =
  if fillColors.len == 0:
    fillColors = newSeq[(string, Color)](64)
  let slot = hash(fill) and fillColors.high
  if fillColors[slot][0] == fill and fill.len > 0:
    return fillColors[slot][1]
  result = parseHtmlColor(fill)
  fillColors[slot] = (fill, result)

proc initSvgProperties(): SvgProperties =
  result.display = true
  result.fill = "black"
  result.fillColor = color(0, 0, 0, 1)
  result.fillSolid = true
  result.strokeWidth = 1
  result.transform = mat3()
  result.strokeMiterLimit = defaultMiterLimit
  result.opacity = 1
  result.fillOpacity = 1
  result.strokeOpacity = 1
  result.fontSize = 16 # CSS initial value
  result.fontWeight = 400
  result.clip = rect(0, 0, -1, -1)

proc parseSvgFontSize(value: string, inherited: float32): float32 =
  ## font-size in CSS units, resolved to pixels. An unparseable size inherits
  ## rather than failing: a broken font-size must not lose the whole drawing.
  var v = value.strip()
  if v.len == 0:
    return inherited
  case v
  of "xx-small": return 9
  of "x-small": return 10
  of "small": return 13
  of "medium": return 16
  of "large": return 18
  of "x-large": return 24
  of "xx-large": return 32
  of "larger": return inherited * 1.2
  of "smaller": return inherited / 1.2
  of "inherit": return inherited
  else: discard

  var scale: float32 = 1
  template cut(suffix: string, factor: float32) =
    v.setLen(v.len - suffix.len)
    scale = factor
  if v.endsWith("px"): cut("px", 1)
  elif v.endsWith("rem"): cut("rem", inherited)
  elif v.endsWith("em"): cut("em", inherited)
  elif v.endsWith("pt"): cut("pt", 96 / 72)
  elif v.endsWith("pc"): cut("pc", 16)
  elif v.endsWith("in"): cut("in", 96)
  elif v.endsWith("cm"): cut("cm", 96 / 2.54)
  elif v.endsWith("mm"): cut("mm", 96 / 25.4)
  elif v.endsWith("%"): cut("%", inherited / 100)

  try:
    result = parseFloat(v.strip()) * scale
  except ValueError:
    result = inherited
  if result <= 0:
    result = 0

proc parseSvgFontWeight(value: string, inherited: int): int =
  case value.strip():
  of "": inherited
  of "normal", "book", "regular": 400
  of "bold": 700
  of "bolder": min(inherited + 300, 900)
  of "lighter": max(inherited - 300, 100)
  of "inherit": inherited
  else:
    try:
      clamp(parseInt(value.strip()), 1, 1000)
    except ValueError:
      inherited

proc splitArgs(s: string): seq[string] =
  # Handles (1,1) or (1 1) or (1, 1) or (1,1 2,2) etc
  let tmp = s.replace(',', ' ').split(' ')
  for entry in tmp:
    if entry.len > 0:
      result.add(entry)

proc parseSvgTransform(transform: string): Mat3 =
  ## A `transform` (or `gradientTransform`) attribute: a list of matrix,
  ## translate, rotate and scale functions, composed left to right.
  template failInvalidTransform(transform: string) =
    raise newException(
        PixieError, "Unsupported SVG transform: " & transform
      )

  result = mat3()
  var remaining = transform
  while remaining.len > 0:
    let index = remaining.find(")")
    if index == -1:
      failInvalidTransform(transform)
    let f = remaining[0 .. index].strip()
    remaining = remaining[index + 1 .. ^1]

    if f.startsWith("matrix("):
      let arr = splitArgs(f[7 .. ^2])
      if arr.len != 6:
        failInvalidTransform(transform)
      var m = mat3()
      m[0, 0] = parseFloat(arr[0])
      m[0, 1] = parseFloat(arr[1])
      m[1, 0] = parseFloat(arr[2])
      m[1, 1] = parseFloat(arr[3])
      m[2, 0] = parseFloat(arr[4])
      m[2, 1] = parseFloat(arr[5])
      result = result * m
    elif f.startsWith("translate("):
      let
        components = splitArgs(f[10 .. ^2])
        tx = parseFloat(components[0])
        ty =
          if components.len == 1:
            0.0
          else:
            parseFloat(components[1])
      result = result * translate(vec2(tx, ty))
    elif f.startsWith("rotate("):
      let
        values = splitArgs(f[7 .. ^2])
        angle: float32 = parseFloat(values[0]) * PI / 180
      var cx, cy: float32
      if values.len > 1:
        cx = parseFloat(values[1])
      if values.len > 2:
        cy = parseFloat(values[2])
      let center = vec2(cx, cy)
      result = result * translate(center) * rotate(angle) * translate(-center)
    elif f.startsWith("scale("):
      let
        values = splitArgs(f[6 .. ^2])
        sx: float32 = parseFloat(values[0])
        sy: float32 =
          if values.len > 1:
            parseFloat(values[1])
          else:
            sx
      result = result * scale(vec2(sx, sy))
    else:
      failInvalidTransform(transform)

const
  PathCacheEntries = 32
  PathCacheMaxChars = 64 * 1024 ## all cached path data together

var
  pathCache {.threadvar.}: seq[(string, Path)]
  pathCacheChars {.threadvar.}: int

proc cachedPathFor(key: string): Path =
  ## The path the path cache holds for `key`, made most recent; nil.
  for i in countdown(pathCache.high, 0):
    if pathCache[i][0] == key:
      result = pathCache[i][1]
      if i != pathCache.high:
        let entry = pathCache[i]
        pathCache.delete(i)
        pathCache.add(entry)
      return

proc keepPath(key: string, path: Path) =
  path.share()
  pathCache.add((key, path))
  pathCacheChars += key.len
  while pathCache.len > PathCacheEntries or pathCacheChars > PathCacheMaxChars:
    pathCacheChars -= pathCache[0][0].len
    pathCache.delete(0)

proc shapeKey(node: SvgNode, names: openArray[string]): string =
  ## The cache key of a shape element: its tag and its geometry attributes'
  ## own text, behind a byte no path data starts with.
  result = "\x01" & node.tag
  for name in names:
    result.add ' '
    result.add node.attr(name)

template shapeCached(key: string, body: untyped): Path =
  ## A shape element's path (a <line>, a <circle>, ...), shared by every SVG
  ## that draws it with the same geometry, as `<path d>` is: a UI's icon is
  ## parsed again whenever its node is new, and a new path every time kept
  ## its coverage from ever being kept (paths.nim). Keyed by the tag and the
  ## attributes' own text, a byte no path data starts with in front.
  let shapeKey = key
  var shapePath = cachedPathFor(shapeKey)
  if shapePath.isNil:
    shapePath = body
    keepPath(shapeKey, shapePath)
  shapePath

proc parsePathCached(d: string): Path {.raises: [PixieError].} =
  ## `<path d>` parsed once and shared by every SVG that holds the same data.
  ## An animation renders the same shapes under a new transform every frame,
  ## and parsing their data was a third of the parse on an ESP32; sharing one
  ## path also makes "this element did not change" a pointer comparison
  ## (`damage`). Paths parsed here are only ever read — rendered and measured
  ## — never changed, so sharing them is safe. Per thread, bounded by count
  ## and by total characters; data too long for the bound is parsed each time.
  if d.len * 4 > PathCacheMaxChars:
    return parsePath(d)
  for i in countdown(pathCache.high, 0):
    if pathCache[i][0] == d:
      result = pathCache[i][1]
      if i != pathCache.high:
        let entry = pathCache[i]
        pathCache.delete(i)
        pathCache.add(entry)
      return
  result = parsePath(d)
  result.share() # fills keep what it flattens to (paths.share)
  pathCache.add((d, result))
  pathCacheChars += d.len
  while pathCache.len > PathCacheEntries or pathCacheChars > PathCacheMaxChars:
    pathCacheChars -= pathCache[0][0].len
    pathCache.delete(0)

type SvgAttr = enum
  ## The attributes parseSvgProperties reads, a slot each.
  saFillRule, saFill, saStroke, saStrokeWidth, saStrokeLineCap, saStrokeLineJoin,
  saStrokeMiterLimit, saStrokeDashArray, saTransform, saStyle, saDisplay,
  saOpacity, saFillOpacity, saStrokeOpacity, saFontFamily, saFontSize,
  saFontWeight, saFontStyle, saTextAnchor, saBaseline

const
  svgAttrNames: array[SvgAttr, string] = ["fill-rule", "fill", "stroke",
    "stroke-width", "stroke-linecap", "stroke-linejoin", "stroke-miterlimit",
    "stroke-dasharray", "transform", "style", "display", "opacity",
    "fill-opacity", "stroke-opacity", "font-family", "font-size", "font-weight",
    "font-style", "text-anchor", "dominant-baseline"]
  svgStyleNames: array[SvgAttr, string] = ["fill-rule", "fill", "stroke",
    "stroke-width", "stroke-linecap", "stroke-linejoin", "stroke-miterlimit",
    "stroke-dasharray", "", "", "display", "opacity",
    "fillOpacity", "strokeOpacity", "font-family", "font-size", "font-weight",
    "font-style", "text-anchor", "dominant-baseline"]
    ## The key a style="" pair sets each by ("": none; the opacities in camel
    ## case, as pixie has always read them), "alignment-baseline" the
    ## baseline's too. One table and a loop, not a variable and a branch an
    ## attribute: 2 KB of an ESP32's flash.

proc parseSvgProperties(node: SvgNode, inherited: SvgProperties): SvgProperties =
  result = inherited
  result.isRect = false
  result.image = nil
  result.imageClip = false
  result.imagePixelated = false
  result.imageOpaque = false

  var a: array[SvgAttr, string]
  for k in SvgAttr:
    a[k] = node.attr(svgAttrNames[k])
  if a[saBaseline].len == 0:
    a[saBaseline] = node.attr("alignment-baseline")

  when defined(pixieDebugSvg):
    proc maybeLogPair(k, v: string) =
      if k notin [
          "fill-rule", "fill", "stroke", "stroke-width", "stroke-linecap",
          "stroke-linejoin", "stroke-miterlimit", "stroke-dasharray",
          "transform", "style", "version", "viewBox", "width", "height",
          "xmlns", "x", "y", "x1", "x2", "y1", "y2", "id", "d", "cx", "cy",
          "r", "points", "rx", "ry", "enable-background", "xml:space",
          "xmlns:xlink", "data-name", "role", "class", "opacity",
          "fill-opacity", "stroke-opacity", "font-family", "font-size",
          "font-weight", "font-style", "text-anchor", "dominant-baseline",
          "alignment-baseline", "dx", "dy"
        ]:
          echo k, ": ", v

    for (k, v) in node.attrs:
      maybeLogPair(k, v)

  # Most elements have no style: splitting "" still allocates a seq.
  let pairs = if a[saStyle].len > 0: a[saStyle].split(';') else: @[]
  for pair in pairs:
    let parts = pair.split(':')
    if parts.len == 2:
      # Do not override element properties
      let key = parts[0].strip()
      var known = false
      for k in SvgAttr:
        if svgStyleNames[k].len > 0 and (key == svgStyleNames[k] or
            (k == saBaseline and key == "alignment-baseline")):
          known = true
          if a[k].len == 0:
            a[k] = parts[1].strip()
          break
      if not known:
        when defined(pixieDebugSvg):
          maybeLogPair(parts[0], parts[1])
    elif pair.len > 0:
      when defined(pixieDebugSvg):
        echo "Invalid style pair: ", pair

  template fillRule: untyped = a[saFillRule]
  template fill: untyped = a[saFill]
  template stroke: untyped = a[saStroke]
  template strokeWidth: untyped = a[saStrokeWidth]
  template strokeLineCap: untyped = a[saStrokeLineCap]
  template strokeLineJoin: untyped = a[saStrokeLineJoin]
  template strokeMiterLimit: untyped = a[saStrokeMiterLimit]
  template strokeDashArray: untyped = a[saStrokeDashArray]
  template transform: untyped = a[saTransform]
  template display: untyped = a[saDisplay]
  template opacity: untyped = a[saOpacity]
  template fillOpacity: untyped = a[saFillOpacity]
  template strokeOpacity: untyped = a[saStrokeOpacity]
  template fontFamily: untyped = a[saFontFamily]
  template fontSize: untyped = a[saFontSize]
  template fontWeight: untyped = a[saFontWeight]
  template fontStyle: untyped = a[saFontStyle]
  template textAnchor: untyped = a[saTextAnchor]
  template baseline: untyped = a[saBaseline]

  if display.len > 0:
    result.display = display.strip() != "none"

  if opacity.len > 0:
    result.opacity = clamp(parseFloat(opacity), 0, 1)

  if fillRule == "":
    discard # Inherit
  elif fillRule == "nonzero":
    result.fillRule = NonZero
  elif fillRule == "evenodd":
    result.fillRule = EvenOdd
  else:
    raise newException(
      PixieError, "Invalid fill-rule value " & fillRule
    )

  if node.filled:
    # The colour as a value (`filled`): the attributes are not read. The text
    # only has to say "a colour" to everything that looks at it ("none",
    # "url(" and empty are the others).
    result.fill = "#"
    result.fillColor = color(node.fill.r.float32 / 255, node.fill.g.float32 / 255,
      node.fill.b.float32 / 255, 1)
    result.fillSolid = true
    # As the attributes were: an opaque colour or a whole opacity says
    # nothing, and what is inherited stays.
    if node.fill.a < 255:
      result.fillOpacity = node.fill.a.float32 / 255
    if node.opacity < 1:
      result.opacity = max(node.opacity, 0)
  elif fill == "" or fill == "currentColor":
    result.fill = inherited.fill
    result.fillColor = inherited.fillColor
    result.fillSolid = inherited.fillSolid
  else:
    result.fill = fill
    result.fillSolid = false
    if fill != "none" and not fill.startsWith("url("):
      try:
        result.fillColor = parseFillColor(fill)
        result.fillSolid = true
      except CatchableError:
        discard # parsed again where it is drawn, and refused there as before

  if stroke == "":
    discard # Inherit
  elif stroke == "currentColor":
    if result.stroke == rgbx(0, 0, 0, 0):
      result.stroke = rgbx(0, 0, 0, 255)
  elif stroke == "none":
    result.stroke = ColorRGBX()
  else:
    result.stroke = parseHtmlColor(stroke).rgbx

  if fillOpacity.len > 0:
    result.fillOpacity = parseFloat(fillOpacity).clamp(0, 1)

  if strokeOpacity.len > 0:
    result.strokeOpacity = parseFloat(strokeOpacity).clamp(0, 1)

  if strokeWidth == "":
    discard # Inherit
  else:
    if strokeWidth.endsWith("px"):
      strokeWidth = strokeWidth[0 .. ^3]
    result.strokeWidth = parseFloat(strokeWidth)
    if result.stroke == rgbx(0, 0, 0, 0):
      result.stroke = rgbx(0, 0, 0, 255)

  if strokeLineCap == "":
    discard # Inherit
  else:
    case strokeLineCap:
    of "butt":
      result.strokeLineCap = ButtCap
    of "round":
      result.strokeLineCap = RoundCap
    of "square":
      result.strokeLineCap = SquareCap
    of "inherit":
      discard
    else:
      raise newException(
        PixieError, "Invalid stroke-linecap value " & strokeLineCap
      )

  if strokeLineJoin == "":
    discard # Inherit
  else:
    case strokeLineJoin:
    of "miter":
      result.strokeLineJoin = MiterJoin
    of "round":
      result.strokeLineJoin = RoundJoin
    of "bevel":
      result.strokeLineJoin = BevelJoin
    of "inherit":
      discard
    else:
      raise newException(
        PixieError, "Invalid stroke-linejoin value " & strokeLineJoin
      )

  if strokeMiterLimit == "":
    discard
  else:
    result.strokeMiterLimit = parseFloat(strokeMiterLimit)

  if fontFamily.len > 0 and fontFamily != "inherit":
    result.fontFamily = fontFamily

  result.fontSize = parseSvgFontSize(fontSize, inherited.fontSize)
  result.fontWeight = parseSvgFontWeight(fontWeight, inherited.fontWeight)

  case fontStyle.strip():
  of "": discard # Inherit
  of "italic", "oblique": result.fontItalic = true
  of "normal": result.fontItalic = false
  else: discard # Unknown font-style: keep inheriting rather than fail

  case textAnchor.strip():
  of "": discard # Inherit
  of "middle": result.textAnchor = MiddleAnchor
  of "end": result.textAnchor = EndAnchor
  of "start": result.textAnchor = StartAnchor
  else: discard

  case baseline.strip():
  of "": discard # Inherit
  of "middle", "central": result.baseline = MiddleBaseline
  of "hanging", "text-before-edge", "top": result.baseline = HangingBaseline
  of "text-after-edge", "ideographic", "bottom":
    result.baseline = IdeographicBaseline
  of "auto", "alphabetic", "baseline", "mathematical":
    result.baseline = AlphabeticBaseline
  else: discard

  if strokeDashArray == "":
    discard
  else:
    var values = splitArgs(strokeDashArray)
    for value in values:
      result.strokeDashArray.add(parseFloat(value))

  if transform == "":
    discard # Inherit
  else:
    result.transform = result.transform * parseSvgTransform(transform)
  if node.offset.x != 0 or node.offset.y != 0:
    result.transform = result.transform * translate(node.offset)
  result.stamp = node.stamp

type
  SvgTextPosition = object
    hasX, hasY: bool
    x, y, dx, dy: float32

  SvgTextRun = object
    text: string
    props: SvgProperties
    pos: SvgTextPosition

proc svgEntityText(name: string): string =
  ## `parsexml` resolves numeric entities and the five predefined ones itself,
  ## so what reaches an entity node is a named entity. These are the ones that
  ## turn up in hand-written and generated SVG; anything else contributes
  ## nothing rather than failing the drawing.
  case name
  of "nbsp": " " # A normal space: fonts often lack U+00A0 and would draw tofu
  of "ndash": "–"
  of "mdash": "—"
  of "hellip": "…"
  of "lsquo": "‘"
  of "rsquo": "’"
  of "ldquo": "“"
  of "rdquo": "”"
  of "bull": "•"
  of "middot": "·"
  of "times": "×"
  of "deg": "°"
  of "copy": "©"
  of "reg": "®"
  of "trade": "™"
  of "euro": "€"
  of "pound": "£"
  of "yen": "¥"
  else: ""

proc collapseSvgWhitespace(text: string, lastWasSpace: var bool): string =
  ## XML whitespace inside `<text>` is layout, not content: newlines and the
  ## indentation around a `<tspan>` collapse to a single space. `lastWasSpace`
  ## carries across runs so `<text> a <tspan>b</tspan> </text>` does not gain
  ## spaces at the seams, and starts true so leading indentation disappears.
  for c in text:
    if c in Whitespace:
      if not lastWasSpace:
        result.add ' '
        lastWasSpace = true
    else:
      result.add c
      lastWasSpace = false

proc parseSvgCoordinate(value: string, default: float32 = 0): float32 =
  ## The first number of an SVG coordinate attribute. `x="10 20 30"` positions
  ## glyphs individually; v1 takes the first and advances the rest normally.
  var s = value.strip()
  let sep = s.find({' ', ',', '\t', '\n', '\r'})
  if sep > 0:
    s.setLen(sep)
  # SVG2 allows units on geometry attributes; treat them as user units.
  while s.len > 0 and s[^1] in {'a' .. 'z', 'A' .. 'Z', '%'}:
    s.setLen(s.len - 1)
  try:
    parseFloat(s)
  except ValueError:
    default

proc resolveSvgTypeface(props: SvgProperties): Typeface =
  ## Walks the font-family list, most-preferred first, and asks the resolver for
  ## each. An unknown family falls through to the resolver's default rather than
  ## failing: text in the wrong face still says what it says.
  let resolver = svgTypefaceResolver()
  if resolver == nil:
    return nil
  for candidate in props.fontFamily.split(','):
    let family = candidate.strip().strip(chars = {'"', '\'', ' '})
    if family.len == 0:
      continue
    let typeface = resolver(family, props.fontWeight, props.fontItalic)
    if typeface != nil:
      return typeface
  resolver("", props.fontWeight, props.fontItalic)

proc walkSvgText(
  node: SvgNode,
  inherited: SvgProperties,
  runs: var seq[SvgTextRun],
  lastWasSpace: var bool,
  pending: var SvgTextPosition
) =
  ## Flattens a `<text>` element (and any nested `<tspan>`s) into runs of text,
  ## each carrying the properties and the pending position adjustment that apply
  ## to its first character.
  let props = node.parseSvgProperties(inherited)

  let
    x = node.attr("x")
    y = node.attr("y")
    dx = node.attr("dx")
    dy = node.attr("dy")
  if x.len > 0:
    pending.hasX = true
    pending.x = parseSvgCoordinate(x)
  if y.len > 0:
    pending.hasY = true
    pending.y = parseSvgCoordinate(y)
  if dx.len > 0:
    pending.dx += parseSvgCoordinate(dx)
  if dy.len > 0:
    pending.dy += parseSvgCoordinate(dy)

  for child in node.children:
    case child.tag
    of "":
      let text = collapseSvgWhitespace(child.text, lastWasSpace)
      if text.len > 0:
        runs.add SvgTextRun(text: text, props: props, pos: pending)
        pending = SvgTextPosition()
    of "&":
      if child.text.len > 0:
        lastWasSpace = false
        runs.add SvgTextRun(text: child.text, props: props, pos: pending)
        pending = SvgTextPosition()
    of "tspan", "text", "a":
      child.walkSvgText(props, runs, lastWasSpace, pending)
    else:
      # <textPath>, <title>, <desc>, <tref>: no v1 support, and dropping the
      # element is better than losing the document it sits in.
      discard

proc addColorGlyphs(
  elements: var seq[(Path, SvgProperties)], arrangement: Arrangement, font: Font,
  origin: Vec2, props: SvgProperties
) =
  ## The run's colour (emoji) glyphs as `<image>` elements where the pen puts
  ## them: a colour glyph is a picture, not an outline, so the text's paths
  ## have nothing of it (fonts.nim `colorGlyphImage`, docs/jsx-ui.md). Drawn
  ## by the same pass as everything else, damage and all.
  for j, rune in arrangement.runes:
    if rune.isWhiteSpace or rune.int32 < 0x80:
      continue
    var offset: Vec2
    let image =
      try: font.typeface.colorGlyphImage(rune, font.size, offset)
      except PixieError: nil
    if image.isNil:
      continue
    let at = origin + arrangement.positions[j] + offset
    var p = props
    p.image = image
    p.imageClip = false
    p.imagePixelated = false
    p.imageOpaque = false
    p.imageBox = rect(round(at.x), round(at.y), image.width.float32, image.height.float32)
    let box = newPath()
    box.rect(p.imageBox) # its bounds (damage); never filled
    elements.add (box, p)

proc parseSvgText(
  node: SvgNode, props: SvgProperties
): seq[(Path, SvgProperties)] =
  ## Turns a `<text>` element into glyph outlines. They are ordinary paths from
  ## there on: fill, stroke, gradients, opacity and transforms all apply exactly
  ## as they do to a `<path>`.
  if svgTypefaceResolver() == nil:
    # No font source installed. Skipping the text keeps the rest of the
    # drawing, which is what a missing font should cost.
    return

  var
    runs: seq[SvgTextRun]
    lastWasSpace = true
    pending = SvgTextPosition(hasX: true, hasY: true) # x=0 y=0 unless given
  node.walkSvgText(props, runs, lastWasSpace, pending)
  if runs.len == 0:
    return

  if runs[^1].text.endsWith(" "):
    # Renders nothing, but would widen the chunk that text-anchor centers.
    runs[^1].text.setLen(runs[^1].text.len - 1)

  var
    arrangements = newSeq[Arrangement](runs.len)
    fonts = newSeq[Font](runs.len)
    origins = newSeq[Vec2](runs.len)
    widths = newSeq[float32](runs.len)
    chunkStarts: seq[int]
    pen: Vec2

  for i, run in runs:
    if run.pos.hasX:
      pen.x = run.pos.x
      chunkStarts.add i
    if run.pos.hasY:
      pen.y = run.pos.y
    pen.x += run.pos.dx
    pen.y += run.pos.dy
    origins[i] = pen

    if run.props.fontSize <= 0:
      continue
    let typeface = resolveSvgTypeface(run.props)
    if typeface == nil:
      continue
    let font = newFont(typeface)
    font.size = run.props.fontSize
    fonts[i] = font
    # No bounds, no wrapping: SVG text is one line unless the author breaks it
    # into positioned tspans.
    arrangements[i] = font.typeset(run.text, wrap = false)
    widths[i] = arrangements[i].layoutBounds().x
    pen.x += widths[i]

  for c, start in chunkStarts:
    let
      stop = if c + 1 < chunkStarts.len: chunkStarts[c + 1] - 1 else: runs.high
      anchor = runs[start].props.textAnchor
    if anchor == StartAnchor:
      continue
    let
      width = origins[stop].x + widths[stop] - origins[start].x
      shift = if anchor == MiddleAnchor: -width / 2 else: -width
    for i in start .. stop:
      origins[i].x += shift

  for i, run in runs:
    if fonts[i] == nil or run.text.strip().len == 0:
      continue
    let
      font = fonts[i]
      typeface = font.typeface
      scale = font.scale
      baselineShift =
        case run.props.baseline
        of AlphabeticBaseline: 0.float32
        of MiddleBaseline: (typeface.ascent + typeface.descent) / 2 * scale
        of HangingBaseline: typeface.ascent * scale
        of IdeographicBaseline: typeface.descent * scale
      # `typeset` puts the first baseline at `baselineOffset` below the top of
      # the block; SVG gives us the baseline itself, so shift the block up by that.
      origin = vec2(origins[i].x, origins[i].y + baselineShift - font.baselineOffset)
    if glyphCacheBudget > 0 and run.props.fillSolid and
        not (run.props.stroke.a > 0 and run.props.strokeWidth > 0):
      # One colour and no stroke: a glyph path an element, each drawn from
      # the glyph cache (paths.nim) where its transform lets it be.
      let arrangement = arrangements[i]
      for j, rune in arrangement.runes:
        if rune.isWhiteSpace:
          continue
        let glyph = typeface.glyphPath(rune, font.size)
        if glyph.isNil:
          continue
        var props = run.props
        props.transform = props.transform * translate(origin + arrangement.positions[j])
        result.add (glyph, props)
      result.addColorGlyphs(arrangement, font, origin, run.props)
      continue
    let path = arrangements[i].computePath()
    path.transform(translate(origin))
    result.add (path, run.props)
    result.addColorGlyphs(arrangements[i], font, origin, run.props)

proc parseSvgLength(value: string, reference: float32): float32 =
  ## A gradient coordinate: a user-space number, or a percentage of
  ## `reference` (the viewport's width, height or normalised diagonal).
  let v = value.strip()
  if v.endsWith("%"):
    parseFloat(v[0 .. ^2]).float32 / 100 * reference
  else:
    parseFloat(v)

proc parseSvgGradientStops(node: SvgNode): seq[ColorStop] =
  for child in node.children:
    if child.isText:
      # Whitespace between the stops, reported for documents with text in
      # them (see parseSvgNodes).
      continue
    if child.tag == "stop":
      var
        color = child.attr("stop-color")
        opacity = child.attr("stop-opacity")

      let
        style = child.attr("style")
        pairs = style.split(';')
      for pair in pairs:
        let parts = pair.split(':')
        if parts.len == 2:
          # Do not override element properties
          case parts[0].strip():
          of "stop-color":
            if color == "":
              color = parts[1].strip()
          of "stop-opacity":
            if opacity == "":
              opacity = parts[1].strip()
          else:
            when defined(pixieDebugSvg):
              echo parts[0], ": ", parts[1]
        elif pair.len > 0:
          when defined(pixieDebugSvg):
            echo "Invalid style pair: ", pair

      if color == "":
        raise newException(
          PixieError, "Invalid SVG gradient, missing stop-color"
        )

      var stop = ColorStop(
        color: color.parseHtmlColor(),
        position: parseSvgLength(child.attr("offset"), 1)
      )
      if opacity != "":
        stop.color.a *= parseFloat(opacity).clamp(0, 1)
      result.add stop
    else:
      raise newException(PixieError, "Unexpected SVG tag: " & child.tag)

proc parseSvgGradient(node: SvgNode, svg: Svg) =
  ## `<linearGradient>` and `<radialGradient>`, registered by id for fills to
  ## reference as `url(#id)`. Coordinates are user space (`gradientUnits=
  ## "userSpaceOnUse"`, the only supported units), numbers or percentages of
  ## the viewport, with the SVG defaults when absent; `gradientTransform`
  ## applies on top. A radial gradient's focal point (fx, fy) and
  ## `spreadMethod` are read as their defaults: the ramp is centred and pads.
  let
    id = node.attr("id")
    gradientUnits = node.attr("gradientUnits")
    gradientTransform = node.attr("gradientTransform")

  if gradientUnits != "userSpaceOnUse":
    raise newException(
      PixieError, "Unsupported gradient units: " & gradientUnits
    )

  var gradient: SvgGradient
  gradient.transform =
    if gradientTransform == "": mat3()
    else: parseSvgTransform(gradientTransform)

  let
    w = svg.viewBoxWidth
    h = svg.viewBoxHeight
  if node.tag == "linearGradient":
    gradient.kind = LinearGradientPaint
    gradient.x1 = parseSvgLength(node.attrOrDefault("x1", "0%"), w)
    gradient.y1 = parseSvgLength(node.attrOrDefault("y1", "0%"), h)
    gradient.x2 = parseSvgLength(node.attrOrDefault("x2", "100%"), w)
    gradient.y2 = parseSvgLength(node.attrOrDefault("y2", "0%"), h)
  else:
    gradient.kind = RadialGradientPaint
    gradient.cx = parseSvgLength(node.attrOrDefault("cx", "50%"), w)
    gradient.cy = parseSvgLength(node.attrOrDefault("cy", "50%"), h)
    gradient.r = parseSvgLength(
      node.attrOrDefault("r", "50%"), sqrt((w * w + h * h) / 2)
    )

  gradient.stops = node.parseSvgGradientStops()
  svg.gradients[id] = gradient

proc parseKept*(node: SvgNode): bool =
  ## Whether the node still has the parse it was last given: nothing under it
  ## changed since (forgetParse), as far as its caller said.
  not node.parsedUnder.isNil

proc forgetParse*(node: SvgNode) =
  ## The caller changed what the node draws (its picture): the next parse
  ## reads it again instead of bringing its elements back.
  node.parsed.setLen(0)
  node.parsedUnder = nil

proc parseSvgImage(node: SvgNode, props: SvgProperties): (Path, SvgProperties) =
  ## An `<image>` whose picture the caller decoded (`SvgNode.image`): drawn
  ## into its x/y/width/height box (the picture's own size when absent), fitted
  ## the way `preserveAspectRatio` says — `none` stretches, `meet` (the
  ## default) fits inside and `slice` covers, clipped to the box, both aligned
  ## by xMin/xMid/xMax and YMin/YMid/YMax.
  let image = node.image
  if image.isNil or image.width <= 0 or image.height <= 0:
    raise newException(PixieError, "Unsupported SVG tag: image")
  let
    x = parseSvgCoordinate(node.attr("x"))
    y = parseSvgCoordinate(node.attr("y"))
    w = parseSvgCoordinate(node.attr("width"), image.width.float32)
    h = parseSvgCoordinate(node.attr("height"), image.height.float32)
    aspect = node.attr("preserveAspectRatio")
  if w <= 0 or h <= 0:
    return
  var box = rect(x, y, w, h)
  result[1] = props
  if aspect != "none":
    let
      slice = aspect.endsWith("slice")
      sx = w / image.width.float32
      sy = h / image.height.float32
      s = if slice: max(sx, sy) else: min(sx, sy)
      fw = image.width.float32 * s
      fh = image.height.float32 * s
      ax = if "xMin" in aspect: 0f32 elif "xMax" in aspect: 1f32 else: 0.5f32
      ay = if "YMin" in aspect: 0f32 elif "YMax" in aspect: 1f32 else: 0.5f32
    box = rect(x + (w - fw) * ax, y + (h - fh) * ay, fw, fh)
    result[1].imageClip = slice
  result[1].image = image
  result[1].imagePixelated = node.attr("image-rendering") == "pixelated"
  result[1].imageOpaque = node.opaque or image.format == pfRgb565
  result[1].imageBox = box
  result[1].rectX = x
  result[1].rectY = y
  result[1].rectW = w
  result[1].rectH = h
  # The element's box, for its bounds (damage); never filled.
  result[0] = newPath()
  result[0].rect(x, y, w, h)

proc parseSvgViewBox(
  root: SvgNode, width, height: int
): tuple[minX, minY, width, height: float32] =
  ## The user coordinate box the document is drawn in. `viewBox` when there is
  ## one (four numbers, whitespace and/or commas between them, decimals
  ## allowed). Otherwise the root's own width/height: an SVG without a viewBox
  ## maps user units 1:1 onto that viewport, so those ARE its box — a document
  ## a JS app hand-builds as `<svg width="600" height="480">` used to fail here
  ## with `invalid integer` the moment it was rasterized at any other size.
  ## Otherwise the size the caller asked for, so a bare document still renders
  ## unscaled at that size. Only a document with none of the three is refused,
  ## and by name.
  let viewBox = root.attr("viewBox").strip()
  if viewBox.len > 0:
    let box = strutils.splitWhitespace(viewBox.replace(",", " "))
    if box.len != 4:
      raise newException(PixieError, "Invalid SVG viewBox: " & viewBox)
    result = (
      parseFloat(box[0]).float32, parseFloat(box[1]).float32,
      parseFloat(box[2]).float32, parseFloat(box[3]).float32
    )
    if result.width <= 0 or result.height <= 0:
      raise newException(PixieError, "Invalid SVG viewBox: " & viewBox)
    return
  # A percentage has nothing to be a percentage of without a viewBox.
  let
    rootWidth = root.attr("width").strip()
    rootHeight = root.attr("height").strip()
    w = if rootWidth.endsWith("%"): -1f32 else: parseSvgCoordinate(rootWidth, -1)
    h = if rootHeight.endsWith("%"): -1f32 else: parseSvgCoordinate(rootHeight, -1)
  if w > 0 and h > 0:
    return (0f32, 0f32, w, h)
  if width > 0 and height > 0:
    return (0f32, 0f32, width.float32, height.float32)
  raise newException(PixieError, "SVG has no viewBox and no width/height")

proc intersect(a, b: Rect): Rect =
  ## The part of `a` inside `b`, or an empty box (w = 0) where they miss.
  let
    x = max(a.x, b.x)
    y = max(a.y, b.y)
  rect(x, y, max(min(a.x + a.w, b.x + b.w) - x, 0), max(min(a.y + a.h, b.y + b.h) - y, 0))

proc nestedViewport(node: SvgNode, props: var SvgProperties): bool =
  ## A nested `<svg>`'s viewport into `props` (its own, read under what it
  ## inherits): its content drawn from (x, y), its viewBox (when it has one)
  ## fitted to width x height, and nothing of it outside that box, whose
  ## corners an axis-aligned transform keeps a rectangle of the image (a UI's
  ## scrolled list, its clipped picture). False for a size of 0, which draws
  ## nothing, as in SVG.
  let
    x = parseSvgCoordinate(node.attr("x"))
    y = parseSvgCoordinate(node.attr("y"))
    w = parseSvgCoordinate(node.attr("width"))
    h = parseSvgCoordinate(node.attr("height"))
    m = props.transform
  if w <= 0 or h <= 0:
    return false
  let
    a = m * vec2(x, y)
    b = m * vec2(x + w, y + h)
    box = rect(min(a.x, b.x), min(a.y, b.y), abs(b.x - a.x), abs(b.y - a.y))
  props.clip = if props.clip.w < 0: box else: box.intersect(props.clip)
  # Its user box, read as the document's is (the viewBox, else its
  # size), onto (x, y, w, h): m times a scale and a move, written out
  # (nine products where three 3x3 ones were 81).
  let
    view = parseSvgViewBox(node, 0, 0)
    sx = w / view.width
    sy = h / view.height
    tx = x - view.minX * sx
    ty = y - view.minY * sy
  for r in 0 .. 2:
    props.transform[0, r] = m[0, r] * sx
    props.transform[1, r] = m[1, r] * sy
    props.transform[2, r] = m[0, r] * tx + m[1, r] * ty + m[2, r]
  true

proc parseSvgElement(
  node: SvgNode, svg: Svg, propertiesStack: var seq[SvgProperties],
  elements: var seq[SvgElement]
)

proc movedOnly(was, now: SvgProperties, d: var Vec2): bool =
  ## Whether `now` is `was` moved: the same in everything but the
  ## transform's translation, which moved by `d`.
  var same = now
  same.transform[2, 0] = was.transform[2, 0]
  same.transform[2, 1] = was.transform[2, 1]
  if same != was:
    return false
  d = vec2(now.transform[2, 0] - was.transform[2, 0], now.transform[2, 1] - was.transform[2, 1])
  true

proc movedBy(element: SvgElement, d: Vec2): SvgElement =
  ## `element` drawn `d` further on (its transform's translation).
  var props = element.props
  props.transform[2, 0] += d.x
  props.transform[2, 1] += d.y
  SvgElement(path: element.path, props: props, bounds: rect(0, 0, -1, -1))

when defined(testing):
  var svgNodesParsedForTest* = 0 ## nodes parseSvgElement read (FrameOS's tests)

proc parseViewportChildren(
  node: SvgNode, svg: Svg, propertiesStack: var seq[SvgProperties],
  elements: var seq[SvgElement]
) =
  ## A nested `<svg>`'s children with `reuse`: a viewport that only moved (a
  ## UI's scrolled list, whose children the layout hands over again as the
  ## same nodes and whose viewBox alone changed) brings each child's elements
  ## back moved with it, without a parse; one that did not move, the very
  ## same elements. Only a child drawn wholly in this viewport's clip is kept:
  ## a viewport inside it cuts its own clip, which a move would change.
  let props = propertiesStack[^1]
  var
    under: ref SvgProperties # `props`, for the children parsed or moved here
    was: ref SvgProperties   # the last `parsedUnder` looked at, and
    moved = false            # whether `props` is it moved,
    d: Vec2                  # by this much
  for child in node.children:
    if not child.parsedUnder.isNil:
      if child.parsedUnder != was:
        was = child.parsedUnder
        moved = movedOnly(was[], props, d)
      if moved:
        if d.x == 0 and d.y == 0:
          elements.add child.parsed
        else:
          if under.isNil:
            under = new(SvgProperties)
            under[] = props
          for i in 0 ..< child.parsed.len:
            child.parsed[i] = child.parsed[i].movedBy(d)
          elements.add child.parsed
          child.parsedUnder = under
        continue
    let
      first = elements.len
      gradients = svg.gradients.len
    child.parseSvgElement(svg, propertiesStack, elements)
    var keep = svg.gradients.len == gradients
    for i in first ..< elements.len:
      if elements[i].late != nil or elements[i].props.clip != props.clip:
        keep = false
        break
    if keep:
      if under.isNil:
        under = new(SvgProperties)
        under[] = props
      child.parsed = elements[first .. ^1]
      child.parsedUnder = under
    else:
      child.parsed = @[]
      child.parsedUnder = nil

proc parseSvgElement(
  node: SvgNode, svg: Svg, propertiesStack: var seq[SvgProperties],
  elements: var seq[SvgElement]
) =
  if node.isText:
    return
  when defined(testing):
    inc svgNodesParsedForTest

  case node.tag:
  of "title", "desc":
    discard

  of "defs":
    # Where documents keep their gradients. Anything else defined here
    # (patterns, clip paths, symbols) is not drawn, as before.
    for child in node.children:
      if child.tag in ["linearGradient", "radialGradient"]:
        child.parseSvgGradient(svg)

  of "g", "svg":
    var props = node.parseSvgProperties(propertiesStack[^1])
    if node.tag == "svg" and not node.nestedViewport(props):
      return
    propertiesStack.add(props)
    let at = svg.viewports.len
    if node.tag == "svg":
      svg.viewports.add SvgViewport(clip: props.clip, tx: props.transform[2, 0],
        ty: props.transform[2, 1], first: elements.len.int32)
    if node.tag == "svg" and svg.reuse:
      node.parseViewportChildren(svg, propertiesStack, elements)
    else:
      for child in node.children:
        child.parseSvgElement(svg, propertiesStack, elements)
    if node.tag == "svg":
      svg.viewports[at].last = elements.len.int32
    discard propertiesStack.pop()

  of "text":
    for element in node.parseSvgText(propertiesStack[^1]):
      elements.add newSvgElement(element)

  of "image":
    let element = node.parseSvgImage(node.parseSvgProperties(propertiesStack[^1]))
    if not element[0].isNil:
      elements.add newSvgElement(element)

  of "path":
    let props = node.parseSvgProperties(propertiesStack[^1])
    if node.path.isNil and svg.lateData and node.attrLen("d") * 4 > PathCacheMaxChars:
      # Too long for the path cache, in a document drawn once: its commands
      # are made when it is drawn and go when it has been (pathOf), instead
      # of every such path's standing beside the others from the parse to
      # the last fill. A map of 49,000 points was 1.15 MB of them at once,
      # twelve bytes a point, on a frame with 2 MB to draw it in.
      elements.add SvgElement(late: node, props: props, bounds: rect(0, 0, -1, -1))
    else:
      let path = if node.path.isNil: parsePathCached(node.attr("d")) else: node.path
      elements.add newSvgElement(path, props)

  of "line":
    let
      props = node.parseSvgProperties(propertiesStack[^1])
      x1 = parseFloat(node.attrOrDefault("x1", "0"))
      y1 = parseFloat(node.attrOrDefault("y1", "0"))
      x2 = parseFloat(node.attrOrDefault("x2", "0"))
      y2 = parseFloat(node.attrOrDefault("y2", "0"))

    let path = shapeCached(shapeKey(node, ["x1", "y1", "x2", "y2"])):
      let p = newPath()
      p.moveTo(x1, y1)
      p.lineTo(x2, y2)
      p

    elements.add newSvgElement(path, props)

  of "polyline", "polygon":
    let
      props = node.parseSvgProperties(propertiesStack[^1])
      points = node.attr("points")

    var vecs: seq[Vec2]
    if points.contains(","):
      for pair in points.split(" "):
        let parts = pair.split(",")
        if parts.len != 2:
          failInvalid()
        vecs.add(vec2(parseFloat(parts[0]), parseFloat(parts[1])))
    else:
      let points = points.split(" ")
      if points.len mod 2 != 0:
        failInvalid()
      for i in 0 ..< points.len div 2:
        vecs.add(vec2(parseFloat(points[i * 2]), parseFloat(points[i * 2 + 1])))

    if vecs.len == 0:
      failInvalid()

    let path = shapeCached("\x01" & node.tag & " " & points):
      let p = newPath()
      p.moveTo(vecs[0])
      for i in 1 ..< vecs.len:
        p.lineTo(vecs[i])
      # The difference between polyline and polygon is whether we close the
      # path and fill or not
      if node.tag == "polygon":
        p.closePath()
      p

    elements.add newSvgElement(path, props)

  of "rect":
    let
      props = node.parseSvgProperties(propertiesStack[^1])
      x = parseFloat(node.attrOrDefault("x", "0"))
      y = parseFloat(node.attrOrDefault("y", "0"))
      width = parseFloat(node.attrOrDefault("width", "0"))
      height = parseFloat(node.attrOrDefault("height", "0"))

    if width == 0 or height == 0:
      return

    var
      rx = max(parseFloat(node.attrOrDefault("rx", "0")), 0)
      ry = max(parseFloat(node.attrOrDefault("ry", "0")), 0)

    var path = newPath()
    var rectProps = props
    if rx > 0 or ry > 0:
      let roundKey = shapeKey(node, ["x", "y", "width", "height", "rx", "ry"])
      let cachedRound = cachedPathFor(roundKey)
      if not cachedRound.isNil:
        elements.add newSvgElement(cachedRound, rectProps)
        return
      if rx == 0:
        rx = ry
      elif ry == 0:
        ry = rx
      rx = min(rx, width / 2)
      ry = min(ry, height / 2)

      path.moveTo(x + rx, y)
      path.lineTo(x + width - rx, y)
      path.ellipticalArcTo(rx, ry, 0, false, true, x + width, y + ry)
      path.lineTo(x + width, y + height - ry)
      path.ellipticalArcTo(rx, ry, 0, false, true, x + width - rx, y + height)
      path.lineTo(x + rx, y + height)
      path.ellipticalArcTo(rx, ry, 0, false, true, x, y + height - ry)
      path.lineTo(x, y + ry)
      path.ellipticalArcTo(rx, ry, 0, false, true, x + rx, y)
      keepPath(roundKey, path)
    else:
      path.rect(x, y, width, height)
      rectProps.isRect = true
      rectProps.rectX = x
      rectProps.rectY = y
      rectProps.rectW = width
      rectProps.rectH = height

    elements.add newSvgElement(path, rectProps)

  of "circle", "ellipse":
    let
      props = node.parseSvgProperties(propertiesStack[^1])
      cx = parseFloat(node.attrOrDefault("cx", "0"))
      cy = parseFloat(node.attrOrDefault("cy", "0"))

    var rx, ry: float32
    if node.tag == "circle":
      rx = parseFloat(node.attr("r"))
      ry = rx
    else:
      rx = parseFloat(node.attrOrDefault("rx", "0"))
      ry = parseFloat(node.attrOrDefault("ry", "0"))

    let path = shapeCached(shapeKey(node, ["cx", "cy", "r", "rx", "ry"])):
      let p = newPath()
      p.ellipse(cx, cy, rx, ry)
      p

    elements.add newSvgElement(path, props)

  of "linearGradient", "radialGradient":
    node.parseSvgGradient(svg)

  else:
    raise newException(PixieError, "Unsupported SVG tag: " & node.tag)

proc parseSvg*(
  root: SvgNode, width = 0, height = 0, reuse = false, lateData = false
): Svg {.raises: [PixieError].} =
  ## Parse an SVG node tree. Defaults to the SVG's view box size.
  ##
  ## `reuse`: the caller hands over nodes it handed over before (a UI's
  ## layout keeps what did not change): a child of the root parsed under the
  ## same inherited properties brings its elements back without a parse,
  ## and damageRects knows them for the same elements without comparing
  ## them. Each child keeps what it made for that.
  ##
  ## `lateData`: for a document drawn once and let go. A `<path>` whose data
  ## is too long for the path cache keeps it as text in its node and reads
  ## it when the element is drawn, one path's commands at a time; the tree
  ## must stay as it is until the Svg has been drawn. Not with `reuse`: a
  ## frame kept for its damage would read the data again for every box.
  try:
    if root.tag != "svg":
      failInvalid()

    let box = parseSvgViewBox(root, width, height)

    var rootProps = initSvgProperties()
    rootProps = root.parseSvgProperties(rootProps)

    result = Svg(
      viewBoxWidth: box.width,
      viewBoxHeight: box.height,
      lateData: lateData and not reuse,
      reuse: reuse
    )

    if width == 0 and height == 0: # Default to the view box size
      result.width = round(box.width).int
      result.height = round(box.height).int
    else:
      result.width = width
      result.height = height

      let
        scaleX = width.float32 / box.width
        scaleY = height.float32 / box.height
      rootProps.transform = rootProps.transform * scale(vec2(scaleX, scaleY))

    # The viewBox's corner at the image's: moved in user units, inside the
    # scale, as a nested viewport is (tx = x - minX * sx). Moved after it, a
    # viewBox that starts left of 0 and is drawn at another size landed off
    # by minX * (1 - scale): a clock laid out round its centre on a panel of
    # another shape stood to one side (the UX bench, 2026-11-27).
    if box.minX != 0 or box.minY != 0:
      let viewBoxMin = vec2(-box.minX, -box.minY)
      rootProps.transform = rootProps.transform * translate(viewBoxMin)

    var
      propertiesStack = @[rootProps]
      under: ref SvgProperties # rootProps, for the nodes parsed here
    for node in root.children:
      if not reuse:
        node.parseSvgElement(result, propertiesStack, result.elements)
        continue
      if not node.parsedUnder.isNil and
          (node.parsedUnder == under or node.parsedUnder[] == rootProps):
        under = node.parsedUnder
        if node.tag == "svg":
          # A viewport that did not move: on the record all the same, for the
          # frame after it to find if that one scrolled it (scrollDamage).
          var props = node.parseSvgProperties(rootProps)
          if node.nestedViewport(props):
            result.viewports.add SvgViewport(clip: props.clip, tx: props.transform[2, 0],
              ty: props.transform[2, 1], first: result.elements.len.int32,
              last: (result.elements.len + node.parsed.len).int32)
        result.elements.add node.parsed
        continue
      let
        first = result.elements.len
        gradients = result.gradients.len
      node.parseSvgElement(result, propertiesStack, result.elements)
      # Kept unless it defined gradients (the document's, not the node's).
      if result.gradients.len == gradients:
        if under.isNil:
          under = new(SvgProperties)
          under[] = rootProps
        node.parsed = result.elements[first .. ^1]
        node.parsedUnder = under
      else:
        node.parsed = @[]
        node.parsedUnder = nil
  except PixieError as e:
    raise e
  except:
    raise currentExceptionAsPixieError()

proc addSvgNode(siblings: var seq[SvgNode], node: XmlNode) =
  ## `node` as what parseSvg reads, appended to `siblings`: comments and
  ## processing instructions go, an entity becomes the text it stands for.
  case node.kind
  of xnElement:
    let element = SvgNode(tag: node.tag)
    if node.attrs != nil:
      for key, value in node.attrs:
        element.attrs.add((key, value))
    for child in node:
      element.children.addSvgNode(child)
    siblings.add element
  of xnText, xnCData, xnVerbatimText:
    siblings.add SvgNode(text: node.text)
  of xnEntity:
    siblings.add SvgNode(tag: "&", text: svgEntityText(node.text))
  else:
    discard

proc toSvgNode*(root: XmlNode): SvgNode {.raises: [].} =
  ## An XML tree as the node tree parseSvg reads.
  var nodes: seq[SvgNode]
  try:
    nodes.addSvgNode(root)
  except KeyError:
    discard # attrs iteration: not raised for a table it is walking
  if nodes.len > 0: nodes[0] else: SvgNode(tag: "svg")

proc parseSvg*(
  root: XmlNode, width = 0, height = 0
): Svg {.raises: [PixieError].} =
  ## Parse SVG XML. Defaults to the SVG's view box size.
  root.toSvgNode().parseSvg(width, height)

proc holdsText(data: string): bool =
  ## Whether the markup has a `<text` or `<tspan` tag: one pass from `<` to
  ## `<` (memchr), where two substring searches walked the whole document
  ## twice.
  var i = data.find('<')
  while i >= 0 and i + 1 < data.len:
    if data[i + 1] == 't' and
        (data.continuesWith("text", i + 1) or data.continuesWith("tspan", i + 1)):
      return true
    i = data.find('<', i + 1)
  false

const
  xmlNameStart = {'A'..'Z', 'a'..'z', '_', ':', '\128'..'\255'}
  xmlNameChar = {'A'..'Z', 'a'..'z', '0'..'9', '.', '-', '_', ':', '\128'..'\255'}
  xmlSpace = {' ', '\t', '\c', '\L'}

proc xmlAttrValue(data: string, start, stop: int): string =
  ## An attribute's value the way std/parsexml reads it: every run of
  ## whitespace is one space, and a run at the end is dropped.
  var clean = true
  for i in start ..< stop:
    let c = data[i]
    if c in {'\t', '\c', '\L'} or (c == ' ' and (i + 1 == stop or data[i + 1] == ' ')):
      clean = false
      break
  if clean:
    return data[start ..< stop]
  result = newStringOfCap(stop - start)
  var pendingSpace = false
  for i in start ..< stop:
    let c = data[i]
    if c in xmlSpace:
      pendingSpace = true
    else:
      if pendingSpace:
        result.add ' '
        pendingSpace = false
      result.add c

type
  XmlToken = enum
    xtNone, xtText, xtSpace, xtEof, xtStart, xtOpen, xtEnd, xtClose, xtAttr,
    xtCData, xtComment, xtSpecial, xtPi, xtEntity, xtError
  XmlState = enum
    xsStart, xsNormal, xsAttr, xsEmpty, xsError
  XmlError = enum
    xeNone = "no error", xeCData = "']]>' expected", xeName = "name expected",
    xeSemicolon = "';' expected", xePi = "'?>' expected", xeGt = "'>' expected",
    xeEq = "'=' expected", xeQuote = "'\"' or \"'\" expected",
    xeComment = "'-->' expected"
  SvgXmlReader = object
    ## std/parsexml's tokenizer (with `reportComments`) over the markup in
    ## place: a token's text is cut out of it a run at a time, where std adds
    ## it a character at a time (half the parse of an animated logo on an
    ## ESP32 was that). A NUL ends the markup, as it ends std's.
    data: ptr string
    buf: ptr UncheckedArray[char] # the data's characters, read unchecked
    n, pos: int
    state: XmlState
    err: XmlError      # the last error, kept as std keeps it
    spaces: bool       # every run of white space is a token (reportWhitespace)
    keep: bool         # text is read (a document with `<text>`)
    kind: XmlToken
    a, b, saved: string # the token's name or text, an attribute's value
    savedEmpty: bool

template at(r: SvgXmlReader, i: int): char =
  (if i < r.n: r.buf[i] else: '\0')

proc fail(r: var SvgXmlReader, err: XmlError) {.inline.} =
  r.err = err
  r.state = xsError

proc addRun(r: SvgXmlReader, dest: var string, start, stop: int) =
  ## `data[start ..< stop]` with every CR LF and lone CR one LF, as std
  ## reads them.
  let at = dest.len
  if stop <= start:
    return
  dest.setLen(at + stop - start)
  copyMem(dest[at].addr, r.buf[start].addr, stop - start)
  if '\c' in dest.toOpenArray(at, dest.high):
    var j = at
    var i = at
    while i < dest.len:
      if dest[i] == '\c':
        dest[j] = '\L'
        if i + 1 < dest.len and dest[i + 1] == '\L':
          inc i
      else:
        dest[j] = dest[i]
      inc i
      inc j
    dest.setLen(j)

proc skipSpace(r: var SvgXmlReader) =
  while r.at(r.pos) in xmlSpace:
    inc r.pos

proc readName(r: var SvgXmlReader, dest: var string) =
  let start = r.pos
  if r.at(r.pos) notin xmlNameStart:
    r.fail(xeName)
    return
  inc r.pos
  while r.at(r.pos) in xmlNameChar:
    inc r.pos
  let at = dest.len # a name has no line end in it
  dest.setLen(at + r.pos - start)
  copyMem(dest[at].addr, r.buf[start].addr, r.pos - start)

proc readUntil(r: var SvgXmlReader, stop: string, err: XmlError, dest: var string, keep: bool) =
  ## Up to `stop`, which is read past; what came before it into `dest`.
  var i = r.data[].find(stop, r.pos)
  if i < 0 or i >= r.n:
    i = r.n
    r.fail(err)
  if keep:
    r.addRun(dest, r.pos, i)
  r.pos = min(i + stop.len, r.n)

proc readEntity(r: var SvgXmlReader, dest: var string) =
  ## `&…;` at pos, what it stands for added to `dest`.
  var pos = r.pos + 1
  r.kind = xtText
  template named(word: string, value: char): bool =
    r.data[].continuesWith(word, pos) and pos + word.len <= r.n and
      (dest.add value; pos += word.len - 1; true)
  if r.at(pos) == '#':
    var value = 0
    inc pos
    if r.at(pos) == 'x':
      inc pos
      while true:
        let c = r.at(pos)
        let digit = case c
          of '0'..'9': ord(c) - ord('0')
          of 'a'..'f': ord(c) - ord('a') + 10
          of 'A'..'F': ord(c) - ord('A') + 10
          else: -1
        if digit < 0:
          break
        value = min((value shl 4) or digit, int32.high.int)
        inc pos
    else:
      while r.at(pos) in {'0'..'9'}:
        value = min(value * 10 + ord(r.at(pos)) - ord('0'), int32.high.int)
        inc pos
    dest.add Rune(value).toUTF8
  elif named("lt;", '<') or named("gt;", '>') or named("amp;", '&') or
      named("apos;", '\'') or named("quot;", '"'):
    discard
  else:
    r.pos = pos
    var name: string
    r.readName(name)
    pos = r.pos
    if r.err != xeName and r.at(pos) == ';':
      r.kind = xtEntity
    else:
      dest.add '&'
    dest.add name
  if r.at(pos) == ';':
    inc pos
  else:
    r.err = xeSemicolon # benign: std goes on
  r.pos = pos

proc readToken(r: var SvgXmlReader) =
  r.kind = xtError
  r.a.setLen(0)
  let c = r.at(r.pos)
  case c
  of '<':
    case r.at(r.pos + 1)
    of '/':
      r.pos += 2
      r.readName(r.a)
      r.skipSpace()
      if r.at(r.pos) == '>':
        inc r.pos
      else:
        r.fail(xeGt)
      r.kind = xtEnd
    of '!':
      if r.data[].continuesWith("<![CDATA[", r.pos) and r.pos + 9 <= r.n:
        r.pos += 9
        r.readUntil("]]>", xeCData, r.a, r.keep)
        r.kind = xtCData
      elif r.at(r.pos + 2) == '-' and r.at(r.pos + 3) == '-':
        r.pos += 4
        r.readUntil("-->", xeComment, r.a, false)
        r.kind = xtComment
      else:
        # A declaration, the < and > inside it counted.
        r.pos += 2
        var open = 0
        while true:
          let d = r.at(r.pos)
          if d == '\0':
            r.fail(xeGt)
            break
          inc r.pos
          if d == '<':
            inc open
          elif d == '>':
            if open <= 0:
              break
            dec open
        r.kind = xtSpecial
    of '?':
      r.pos += 2
      r.readName(r.a)
      var rest: string
      r.readUntil("?>", xePi, rest, false)
      r.kind = xtPi
    else:
      inc r.pos
      r.readName(r.a)
      if r.a.len == 0:
        r.kind = xtText
        r.a.add '<'
        return
      r.skipSpace()
      if r.at(r.pos) in xmlNameStart:
        r.kind = xtOpen
        r.state = xsAttr
        r.saved = r.a
        r.savedEmpty = false
      else:
        r.kind = xtStart
        let slash = r.at(r.pos) == '/'
        if slash:
          inc r.pos
        if slash and r.at(r.pos) == '>':
          inc r.pos
          r.state = xsEmpty
          r.saved.setLen(0)
          r.savedEmpty = true
        elif r.at(r.pos) == '>':
          inc r.pos
        else:
          r.fail(xeGt)
  of ' ', '\t', '\c', '\L':
    let start = r.pos
    r.skipSpace()
    if r.keep:
      r.addRun(r.a, start, r.pos)
    r.kind = xtSpace
  of '\0':
    r.kind = xtEof
  of '&':
    r.readEntity(r.a)
  else:
    let start = r.pos
    while r.at(r.pos) notin {'<', '&', '\0'}:
      inc r.pos
    if r.keep:
      r.addRun(r.a, start, r.pos)
    r.kind = xtText

proc readAttribute(r: var SvgXmlReader) =
  r.kind = xtAttr
  r.a.setLen(0)
  r.b.setLen(0)
  r.readName(r.a)
  if r.a.len == 0:
    r.fail(xeGt)
    return
  r.skipSpace()
  if r.at(r.pos) != '=':
    r.fail(xeEq)
    return
  inc r.pos
  r.skipSpace()
  let quote = r.at(r.pos)
  if quote in {'"', '\''}:
    inc r.pos
    var stop = r.data[].find(quote, r.pos)
    if stop < 0 or stop >= r.n:
      stop = r.n
    # One look at the value: whether it has entities, and whether it is
    # already what std makes of it (no white space to fold).
    var
      entities = false
      plain = true
    for i in r.pos ..< stop:
      case r.buf[i]
      of '&':
        entities = true
        break
      of '\t', '\c', '\L':
        plain = false
      of ' ':
        if i + 1 == stop or r.buf[i + 1] == ' ':
          plain = false
      else:
        discard
    if plain and not entities:
      r.b.setLen(stop - r.pos)
      if stop > r.pos:
        copyMem(r.b[0].addr, r.buf[r.pos].addr, stop - r.pos)
    elif not entities:
      r.b = xmlAttrValue(r.data[], r.pos, stop)
    else:
      var space = false
      while r.pos < stop:
        let c = r.at(r.pos)
        if c == '&':
          if space:
            r.b.add ' '
            space = false
          r.readEntity(r.b)
        elif c in xmlSpace:
          space = true
          inc r.pos
        else:
          if space:
            r.b.add ' '
            space = false
          r.b.add c
          inc r.pos
      r.kind = xtAttr # readEntity set it
    r.pos = stop
    if stop >= r.n:
      r.fail(xeQuote)
    else:
      inc r.pos
  else:
    r.fail(xeQuote)
    while r.at(r.pos) != '>' and r.at(r.pos) > ' ':
      r.b.add r.at(r.pos)
      inc r.pos
  r.skipSpace()

proc nextToken(r: var SvgXmlReader) =
  ## The next token: one white space is only after text, a comment or an
  ## entity, unless every run is one.
  while true:
    let last = r.kind
    r.readToken()
    if r.kind != xtSpace or r.spaces or last in {xtText, xtComment, xtEntity}:
      break

proc next(r: var SvgXmlReader) =
  case r.state
  of xsError:
    r.kind = xtError
    r.state = xsNormal
  of xsAttr:
    case r.at(r.pos)
    of '>':
      r.kind = xtClose
      inc r.pos
      r.state = xsNormal
    of '/':
      inc r.pos
      if r.at(r.pos) == '>':
        r.kind = xtClose
        inc r.pos
        r.state = xsEmpty
      else:
        r.fail(xeGt) # the token stays what it was, as std's does
    else:
      r.readAttribute()
  of xsEmpty:
    r.state = xsNormal
    r.kind = xtEnd
    if not r.savedEmpty:
      r.a = r.saved
  of xsStart, xsNormal:
    let first = r.state == xsStart
    r.state = xsNormal
    r.nextToken()
    if first and r.kind == xtPi and r.a == "xml":
      r.nextToken() # the declaration, read past even when it failed

proc raiseXml(r: SvgXmlReader, message: string) {.noreturn.} =
  ## std's first error, and where the reader was.
  var line = 1
  var lineStart = 0
  var i = 0
  while i < r.pos:
    let c = r.data[][i]
    if c == '\c' or c == '\L':
      if c == '\c' and i + 1 < r.pos and r.data[][i + 1] == '\L':
        inc i
      inc line
      lineStart = i + 1
    inc i
  raise newException(PixieError, "Invalid SVG at line " & $line & ", column " &
    $(r.pos - lineStart) & ": " & message)

proc readNode(r: var SvgXmlReader): SvgNode =
  ## What the token at hand starts, nil for what parseSvg has no use for.
  case r.kind
  of xtText, xtSpace, xtCData:
    if r.keep:
      result = SvgNode(text: move r.a)
    r.next()
  of xtEntity:
    if r.keep:
      result = SvgNode(tag: "&", text: svgEntityText(r.a))
    r.next()
  of xtComment, xtPi, xtSpecial:
    r.next()
  of xtStart, xtOpen:
    result = SvgNode(tag: r.a)
    let opened = r.kind == xtOpen
    r.next()
    if opened:
      while r.kind == xtAttr:
        result.setAttr(r.a, r.b) # the last of a repeated one, as std
        r.next()
      if r.kind == xtError:
        r.raiseXml($r.err)
      if r.kind != xtClose:
        r.raiseXml("'>' expected")
      r.next()
    while true:
      case r.kind
      of xtEnd:
        if r.a != result.tag:
          break
        r.next()
        return
      of xtEof:
        break
      else:
        let child = r.readNode()
        if child != nil:
          result.children.add child
    r.raiseXml("</" & result.tag & "> expected")
  of xtEnd:
    r.raiseXml("unexpected ending tag: " & r.a)
  of xtError:
    r.raiseXml($r.err)
  of xtAttr, xtClose:
    r.raiseXml("<some_tag> expected")
  of xtNone, xtEof:
    discard

proc parseSvgNodes*(data: string): SvgNode {.raises: [PixieError].} =
  ## Parses SVG markup into the node tree parseSvg reads: what std/xmlparser
  ## reads (with `reportComments`), its first error raised with where it was.
  ## The text and its white space are kept only in a document with `<text>`
  ## (as `reportWhitespace`: inside `<text>` the space in `…</tspan> tail`
  ## is content); nothing reads them in any other.
  var r = SvgXmlReader(data: data.unsafeAddr, n: data.len)
  if data.len > 0:
    r.buf = cast[ptr UncheckedArray[char]](data[0].unsafeAddr)
  let nul = data.find('\0')
  if nul >= 0:
    r.n = nul
  r.keep = data.holdsText()
  r.spaces = r.keep
  while true:
    r.next()
    case r.kind
    of xtStart, xtOpen:
      return r.readNode()
    of xtComment, xtSpace, xtSpecial, xtPi:
      discard
    of xtError:
      r.raiseXml($r.err)
    else:
      r.raiseXml("<some_tag> expected")

proc parseSvgXml*(data: string): XmlNode {.raises: [PixieError].} =
  ## Parses SVG markup into std/xmltree's XML the way `parseSvg` reads it:
  ## with the whitespace that follows a closing tag when the document has
  ## text (Nim's parser drops it otherwise, and inside `<text>` the space in
  ## `…</tspan> tail` is content). parseSvgNodes reads the same markup into
  ## the same nodes without std/xmlparser (nothing on a frame links it, 9 KB
  ## of an ESP32 image); this is what its tests compare it with.
  try:
    var options = {reportComments}
    if data.holdsText():
      options.incl reportWhitespace
    result = parseXml(data, options)
  except PixieError as e:
    raise e
  except:
    raise currentExceptionAsPixieError()

proc parseSvg*(data: string, width = 0, height = 0): Svg {.raises: [PixieError].} =
  ## Parse SVG data. Defaults to the SVG's view box size.
  parseSvgNodes(data).parseSvg(width, height)

proc drawNearest565(target, image: Image, transform: Mat3): bool {.raises: [].} =
  ## `image-rendering="pixelated"`: a 565 picture scaled onto a 565 target,
  ## axis aligned, as the source pixel under each target pixel's centre,
  ## unfiltered and with nothing allocated. For a picture that follows two
  ## fingers and is redrawn when they lift: blocky is fine and slow is not.
  ## Through `draw` a scaled 480x480 picture was an RGBX copy and the float
  ## sampler, 600 ms a frame on an ESP32-S3 (2026-11-08). False when this is
  ## not that case, and nothing is drawn.
  let
    sx = transform[0, 0].float64
    sy = transform[1, 1].float64
    tx = transform[2, 0].float64
    ty = transform[2, 1].float64
  if target.format != pfRgb565 or image.format != pfRgb565 or
      transform[0, 1] != 0 or transform[1, 0] != 0 or sx <= 0 or sy <= 0:
    return false
  if sx == 1 and sy == 1 and tx == floor(tx) and ty == floor(ty):
    return false # `draw` copies these rows as they are
  let
    x0 = clamp(ceil(tx - 0.5).int, 0, target.width)
    y0 = clamp(ceil(ty - 0.5).int, 0, target.height)
    y1 = clamp(ceil(ty + image.height.float64 * sy - 0.5).int, 0, target.height)
    # 16.16 source columns: 4096 px fit, and truncating the step only ever
    # falls short of the picture's last column.
    uStart = (max(0.0, (x0.float64 + 0.5 - tx) / sx) * 65536.0).uint32
    du = (65536.0 / sx).uint32
  var x1 = clamp(ceil(tx + image.width.float64 * sx - 0.5).int, 0, target.width)
  while x1 > x0 and ((uStart + du * (x1 - 1 - x0).uint32) shr 16).int >= image.width:
    dec x1
  result = true
  let
    count = x1 - x0
    dst = target.data16
    src = image.data16
  if count <= 0:
    return
  var
    lastRow = -1
    lastOut = 0
  for y in y0 ..< y1:
    let row = floor((y.float64 + 0.5 - ty) / sy).int
    if row < 0 or row >= image.height:
      continue
    let at = target.dataIndex(x0, y)
    if row == lastRow:
      copyMem(dst[at].addr, dst[lastOut].addr, count * 2)
    else:
      let line = image.dataIndex(0, row)
      var u = uStart
      for i in 0 ..< count:
        dst[at + i] = src[line + (u shr 16).int]
        u += du
      lastRow = row
    lastOut = at

when defined(testing):
  var svgCopiedForTest* = 0 ## pixels drawSvgImage copied row for row (FrameOS's tests)

proc drawSvgImage(target: Image, props: SvgProperties) {.raises: [PixieError].} =
  ## An `<image>` element: its picture stretched into `imageBox`, and with
  ## `imageClip` only where it falls inside the element's box, which an axis
  ## aligned transform keeps a rectangle of the target.
  var image = props.image
  let
    box = props.imageBox
    m = props.transform
    opacity = props.opacity * props.fillOpacity
    lo = m * vec2(box.x, box.y)
    hi = m * vec2(box.x + box.w, box.y + box.h)
    axisAligned = m[0, 1] == 0 and m[1, 0] == 0
    # What a layout emits (a JSX `<img>`): scaled and moved, not turned or
    # mirrored. Drawn in fixed point (images.nim drawResampled), its opacity
    # in the weights: no copy of the picture at any size. Through the general
    # draw it was 40 s of an ESP32-S3 for a 1848x1179 window (2026-11-10). At
    # its own size on whole pixels and opaque, the general draw is a row blend.
    resampled = axisAligned and m[0, 0] > 0 and m[1, 1] > 0 and not props.imagePixelated and
      not (opacity >= 1 and hi.x - lo.x == image.width.float32 and
        hi.y - lo.y == image.height.float32 and lo.x == round(lo.x) and lo.y == round(lo.y))
    transform = m * translate(vec2(box.x, box.y)) *
      scale(vec2(box.w / image.width.float32, box.h / image.height.float32))
  if not resampled and opacity < 1:
    image = image.copy()
    image.applyOpacity(opacity)
  var
    area = target
    x0, y0 = 0
  if props.imageClip and axisAligned:
    let
      a = m * vec2(props.rectX, props.rectY)
      b = m * vec2(props.rectX + props.rectW, props.rectY + props.rectH)
      x1 = clamp(round(max(a.x, b.x)).int, 0, target.width)
      y1 = clamp(round(max(a.y, b.y)).int, 0, target.height)
    x0 = clamp(round(min(a.x, b.x)).int, 0, target.width)
    y0 = clamp(round(min(a.y, b.y)).int, 0, target.height)
    if x1 <= x0 or y1 <= y0:
      return
    area = target.view(x0, y0, x1 - x0, y1 - y0)
  if not resampled and opacity >= 1 and props.imageOpaque and image.format == target.format and axisAligned and
      m[0, 0] == 1 and m[1, 1] == 1 and hi.x - lo.x == image.width.float32 and
      hi.y - lo.y == image.height.float32 and lo.x == round(lo.x) and lo.y == round(lo.y):
    # A picture in the target's own format at its own size on whole pixels,
    # opaque: its rows copied, what it holds exactly (a scrolled box's layer,
    # frameos/utils/scroll_layers.nim). Blended, a 565 picture's every pixel
    # was widened and dithered again by its new place.
    let
      dx = lo.x.int - x0
      dy = lo.y.int - y0
      left = max(dx, 0)
      right = min(dx + image.width, area.width)
    if right > left:
      let (top, bottom) = (max(dy, 0), min(dy + image.height, area.height))
      when defined(testing):
        svgCopiedForTest += (right - left) * (bottom - top)
      area.copyPixelRows(left, top, image, left - dx, top - dy, right - left, bottom - top)
  elif resampled:
    area.drawResampled(image, lo.x - x0.float32, lo.y - y0.float32, hi.x - lo.x, hi.y - lo.y, opacity)
  elif area != target:
    area.draw(image, translate(vec2(-x0.float32, -y0.float32)) * transform)
  elif not (props.imagePixelated and target.drawNearest565(image, transform)):
    target.draw(image, transform)

let noPathData = ""

proc lateData(element: SvgElement): lent string =
  ## The path data waiting in a `late` element's node, where it lies.
  for i in 0 ..< element.late.attrs.len:
    if element.late.attrs[i][0] == "d":
      return element.late.attrs[i][1]
  noPathData

proc pathOf(element: SvgElement): Path {.raises: [PixieError].} =
  ## The element's outline: its own, or, for one whose data waits in its node
  ## (`late`), that data read now, for the caller to draw or measure and let
  ## go. Not shared and not kept: keeping it is what `late` is there to avoid.
  if not element.path.isNil or element.late.isNil:
    return element.path
  parsePath(element.lateData)

proc sameElement(a: Svg, i: int, b: Svg, j: int): bool =
  ## Element i of `a` and j of `b` draw the same: one element, handed over
  ## twice (the same node's parse), or two equal ones.
  let
    x = a.elements[i]
    y = b.elements[j]
  if x == y:
    return true
  if not x.late.isNil or not y.late.isNil:
    # Data not read yet: the same when it is the same text.
    return not x.late.isNil and not y.late.isNil and x.props == y.props and
      (x.late == y.late or x.late.attr("d") == y.late.attr("d"))
  sameCommands(x.path, y.path) and x.props == y.props

proc transformedBounds(bounds: Rect, m: Mat3): Rect =
  ## The box around a box's four corners under `m`: it holds whatever the box
  ## held, for any affine transform.
  let corners = [
    m * vec2(bounds.x, bounds.y), m * vec2(bounds.x + bounds.w, bounds.y),
    m * vec2(bounds.x, bounds.y + bounds.h), m * vec2(bounds.x + bounds.w, bounds.y + bounds.h)
  ]
  var
    minX = corners[0].x
    minY = corners[0].y
    maxX = minX
    maxY = minY
  for corner in corners:
    minX = min(minX, corner.x)
    minY = min(minY, corner.y)
    maxX = max(maxX, corner.x)
    maxY = max(maxY, corner.y)
  rect(minX, minY, maxX - minX, maxY - minY)

proc paintBounds(path: Path, props: SvgProperties): Rect {.raises: [PixieError].} =
  ## The pixels an element can touch: the path's bounds, grown by its stroke
  ## and a pixel of antialiasing on each side. Measured untransformed (once,
  ## for a shared path) and mapped through the transform, which can only
  ## grow the box; flattening at the untransformed scale can put a curve a
  ## fraction of a unit inside its true extent, so that fraction, scaled,
  ## goes into the margin too.
  let
    m = props.transform
    scale = sqrt(max(m[0, 0] * m[0, 0] + m[0, 1] * m[0, 1],
      m[1, 0] * m[1, 0] + m[1, 1] * m[1, 1]))
  result = transformedBounds(localBounds(path), m)
  var margin = 1.0'f32 + (0.5'f32 + props.stamp) * scale
  if props.stroke.a > 0 and props.strokeWidth > 0:
    # How far the stroke reaches past the path, in half widths: a miter join
    # as far as the miter limit lets it, a square cap to its corners, and
    # round or bevel joins, round or butt caps and a line with no join at
    # all half the width. A finger painting round-capped lines repaints a box
    # around each, not one four widths wider on every side.
    var reach = 1'f32
    if props.strokeLineJoin == MiterJoin and path.hasJoins:
      reach = max(reach, props.strokeMiterLimit)
    if props.strokeLineCap == SquareCap:
      reach = max(reach, sqrt(2'f32))
    margin += props.strokeWidth * scale * reach / 2
  result.x -= margin
  result.y -= margin
  result.w += margin * 2
  result.h += margin * 2

proc paintBounds(element: SvgElement): Rect {.raises: [PixieError].} =
  ## The element's paintBounds, measured once per element, whatever parses
  ## share it: a frame's repaint boxes each look at every element, and
  ## damageRects at the changed ones of the frame before as well.
  if element.bounds.w < 0:
    let
      props = element.props
      m = props.transform
    if not props.image.isNil and props.stroke.a == 0 and m[0, 0] == 1 and m[1, 1] == 1 and
        m[0, 1] == 0 and m[1, 0] == 0 and props.imageBox.w == props.image.width.float32 and
        props.imageBox.h == props.image.height.float32 and
        m[2, 0] + props.imageBox.x == round(m[2, 0] + props.imageBox.x) and
        m[2, 1] + props.imageBox.y == round(m[2, 1] + props.imageBox.y):
      # A picture at its own size on whole pixels touches its box and no
      # pixel around it (no edge to blend): its box, so that a picture that
      # covers its repaint box hides what is under it there (hidesWindow).
      element.bounds = rect(m[2, 0] + props.imageBox.x, m[2, 1] + props.imageBox.y,
        props.imageBox.w, props.imageBox.h)
    else:
      element.bounds = paintBounds(element.pathOf(), element.props)
    if element.props.clip.w >= 0:
      element.bounds = element.bounds.intersect(element.props.clip)
  element.bounds

proc parsedRows*(node: SvgNode, rows: var tuple[y0, y1: float32]): bool =
  ## The rows what the node's last parse draws can touch, into `rows`
  ## (empty: none); false when that is not known (no parse kept, an element
  ## not measured).
  if node.parsedUnder.isNil:
    return false
  rows = (0'f32, 0'f32)
  for element in node.parsed:
    var b: Rect
    try:
      b = element.paintBounds()
    except PixieError:
      return false
    if b.w <= 0 or b.h <= 0:
      continue
    if rows.y1 <= rows.y0:
      rows = (b.y, b.y + b.h)
    else:
      rows = (min(rows.y0, b.y), max(rows.y1, b.y + b.h))
  true

proc join(a, b: Rect): Rect =
  let
    x = min(a.x, b.x)
    y = min(a.y, b.y)
  rect(x, y, max(a.x + a.w, b.x + b.w) - x, max(a.y + a.h, b.y + b.h) - y)

proc meets(a, b: Rect): bool =
  ## The two share a pixel's edge at least: repainting them as one costs
  ## nothing a second pass over the overlap would not.
  a.x <= b.x + b.w and b.x <= a.x + a.w and a.y <= b.y + b.h and b.y <= a.y + a.h

proc hiddenBand(element: SvgElement, window: Rect, top, bottom: var float32): bool =
  ## Whether the element paints a band of `window` opaquely, the window's whole
  ## width from `top` to `bottom`, so nothing drawn before it shows there: a
  ## solid square-cornered rect, or an opaque picture (a 565 one has no
  ## alpha), at full opacity, axis-aligned. False whenever it cannot be sure.
  # Read in place: a copy of the properties is two strings and a seq
  # allocated for every element looked at, at every render.
  template props: untyped = element.props
  if not props.display or props.opacity < 1 or props.fillOpacity < 1:
    return false
  let m = props.transform
  if m[0, 1] != 0 or m[1, 0] != 0:
    return false
  var
    lo, hi: Vec2
    edge = 0'f32
  if not props.image.isNil:
    if not props.imageOpaque:
      return false
    let box = props.imageBox
    lo = vec2(box.x, box.y)
    hi = vec2(box.x + box.w, box.y + box.h)
    if props.imageClip:
      lo = vec2(max(lo.x, props.rectX), max(lo.y, props.rectY))
      hi = vec2(min(hi.x, props.rectX + props.rectW), min(hi.y, props.rectY + props.rectH))
    # A scaled picture blends its edge pixels with nothing; one at its own
    # size on whole pixels is copied (a scroll layer's), exactly its box.
    let
      a = m * vec2(box.x, box.y)
      b = m * vec2(box.x + box.w, box.y + box.h)
    if not (m[0, 0] == 1 and m[1, 1] == 1 and box.w == props.image.width.float32 and
        box.h == props.image.height.float32 and a.x == round(a.x) and a.y == round(a.y)):
      edge = 1
  elif props.isRect:
    lo = vec2(props.rectX, props.rectY)
    hi = vec2(props.rectX + props.rectW, props.rectY + props.rectH)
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
  if props.clip.w >= 0:
    x0 = max(x0, props.clip.x)
    x1 = min(x1, props.clip.x + props.clip.w)
    y0 = max(y0, props.clip.y)
    y1 = min(y1, props.clip.y + props.clip.h)
  if x0 > window.x or x1 < window.x + window.w:
    return false
  top = max(y0, window.y)
  bottom = min(y1, window.y + window.h)
  if bottom <= top:
    return false
  if not props.image.isNil:
    return true
  if props.fill.len == 0 or props.fill == "none" or props.fill.startsWith("url("):
    return false
  if props.fillSolid:
    return props.fillColor.a >= 1
  try:
    parseHtmlColor(props.fill).a >= 1
  except:
    false

proc hidesWindow(element: SvgElement, window: Rect): bool =
  ## Whether the element paints every pixel of `window` opaquely (hiddenBand,
  ## the window's whole height).
  var top, bottom: float32
  element.hiddenBand(window, top, bottom) and top <= window.y and bottom >= window.y + window.h

proc hiddenUnder(svg: Svg, window: Rect): int =
  ## The topmost element under which nothing shows in `window` (0: none): the
  ## lowest of the elements whose opaque bands, together, cover it (one that
  ## hides it alone, or a box that scrolls drawn as the two pictures of its
  ## ring, utils/svg_frames.nim in FrameOS).
  const MaxBands = 8
  var
    bands: array[MaxBands, tuple[top, bottom: float32]]
    count = 0
  for i in countdown(svg.elements.high, 0):
    var top, bottom: float32
    if not svg.elements[i].hiddenBand(window, top, bottom):
      continue
    if top <= window.y and bottom >= window.y + window.h:
      return i
    if count == MaxBands:
      continue
    bands[count] = (top, bottom)
    inc count
    # Covered when the bands, end to end from the window's top, reach its bottom.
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
  0

proc renderSvg(
  svg: Svg, target: Image, firstBlendMode: BlendMode, offset = mat3(),
  window = rect(0, 0, 0, 0)
) {.raises: [PixieError].} =
  ## `offset` maps the image the SVG was parsed for onto `target`: a
  ## translation when `target` is a window of it (renderInto with an origin).
  ## `window`, when it has an area: that window, in the parsed image. An
  ## element that cannot touch it is skipped, and so is everything under the
  ## topmost one that hides it (a canvas picture over its page), so
  ## repainting a small box costs the elements that show in it, not every
  ## element's flattening and stroke.
  try:
    var
      blendMode = firstBlendMode
      first = 0
    if window.w > 0:
      first = svg.hiddenUnder(window)
    for i in first ..< svg.elements.len:
      let element = svg.elements[i]
      template elementProps: untyped = element.props
      if window.w > 0 and elementProps.display and elementProps.opacity > 0:
        var bounds = window
        try:
          bounds = element.paintBounds()
        except PixieError:
          discard # unmeasured: drawn
        if not bounds.meets(window):
          continue
      # The properties are read in place (a copy is two strings and a seq
      # allocated for every element drawn); only the transform changes here.
      template props: untyped = elementProps
      var transform = offset * elementProps.transform
      var target = target
      if props.clip.w >= 0:
        # Inside a nested viewport: drawn into the view of the target that
        # is the viewport, and nothing at all when they miss.
        let
          a = offset * vec2(props.clip.x, props.clip.y)
          x0 = clamp(round(a.x).int, 0, target.width)
          y0 = clamp(round(a.y).int, 0, target.height)
          x1 = clamp(round(a.x + props.clip.w).int, 0, target.width)
          y1 = clamp(round(a.y + props.clip.h).int, 0, target.height)
        if x1 <= x0 or y1 <= y0:
          continue
        target = target.view(x0, y0, x1 - x0, y1 - y0)
        transform = translate(vec2(-x0.float32, -y0.float32)) * transform
      if not props.image.isNil:
        if props.display and props.opacity > 0:
          var imageProps = elementProps
          imageProps.transform = transform
          target.drawSvgImage(imageProps)
          blendMode = NormalBlend
        continue
      if props.display and props.opacity > 0:
        # A long path's data waiting in its node (`late`) is read by the fill
        # and by the stroke for themselves where the paint is one color
        # (fillPath and strokePath of the text): its commands go as soon as
        # they are flattened, before the edges of the fill are made, where a
        # Path held here stood beside them for the whole of both. A paint
        # server fills in strips, each asking for the outline again: there
        # the commands are made once, as for any other element.
        let late = not element.late.isNil
        var path = element.path
        if props.fill != "none":
          var paint: Paint
          if props.fill.startsWith("url("):
            let closingParen = props.fill.find(")", 5)
            if closingParen == -1:
              raise newException(PixieError, "Malformed fill: " & props.fill)
            let id = props.fill[5 .. closingParen - 1]
            if id in svg.gradients:
              let
                gradient = svg.gradients[id]
                gradientTransform = transform * gradient.transform
              paint = newPaint(gradient.kind)
              case gradient.kind
              of RadialGradientPaint:
                # pixie's radial paint takes the centre plus a point on the
                # circle along each axis; the transform turns those into the
                # ellipse the SVG asks for.
                paint.gradientHandlePositions = @[
                  gradientTransform * vec2(gradient.cx, gradient.cy),
                  gradientTransform * vec2(gradient.cx + gradient.r, gradient.cy),
                  gradientTransform * vec2(gradient.cx, gradient.cy + gradient.r)
                ]
              else:
                paint.gradientHandlePositions = @[
                  gradientTransform * vec2(gradient.x1, gradient.y1),
                  gradientTransform * vec2(gradient.x2, gradient.y2)
                ]
              paint.gradientStops = gradient.stops
            else:
              raise newException(PixieError, "Missing SVG resource " & id)
          else:
            paint = (if props.fillSolid: props.fillColor else: parseHtmlColor(props.fill)).rgbx

          paint.opacity = props.fillOpacity * props.opacity
          paint.blendMode = blendMode

          if props.stamp > 0:
            # Around its place and not at it (SvgNode.stamp), in the target's
            # pixels: rings of eight, two pixels apart out to the width, the
            # slanted ones 0.7 as far for a round corner.
            if late and path.isNil:
              path = element.pathOf()
            var reach = round(props.stamp * sqrt(transform[0, 0] * transform[0, 0] + transform[0, 1] * transform[0, 1]))
            while reach >= 1:
              let slant = max(1, round(reach * 0.7071'f32))
              for step in [[1'i8, 0], [-1, 0], [0, 1], [0, -1], [1, 1], [1, -1], [-1, 1], [-1, -1]]:
                let by = if step[0] != 0 and step[1] != 0: slant else: reach
                target.fillPath(path, paint,
                  translate(vec2(step[0].float32 * by, step[1].float32 * by)) * transform, props.fillRule)
                paint.blendMode = NormalBlend # the copies lie over each other
              reach -= 2
          elif late and paint.kind == SolidPaint:
            target.fillPathText(element.lateData, paint, transform, props.fillRule)
          else:
            if late and path.isNil:
              path = element.pathOf()
            target.fillPath(path, paint, transform, props.fillRule)

        blendMode = NormalBlend # Switch to normal when compositing multiple paths

        if props.stroke != rgbx(0, 0, 0, 0) and props.strokeWidth > 0:
          let paint = props.stroke.copy()
          paint.color.a *= (props.opacity * props.strokeOpacity)
          if late and paint.kind == SolidPaint:
            target.strokePathText(
              element.lateData,
              paint,
              transform,
              props.strokeWidth,
              props.strokeLineCap,
              props.strokeLineJoin,
              miterLimit = props.strokeMiterLimit,
              dashes = props.strokeDashArray
            )
          else:
            if late and path.isNil:
              path = element.pathOf()
            target.strokePath(
              path,
              paint,
              transform,
              props.strokeWidth,
              props.strokeLineCap,
              props.strokeLineJoin,
              miterLimit = props.strokeMiterLimit,
              dashes = props.strokeDashArray
            )
  except PixieError as e:
    raise e
  except:
    raise currentExceptionAsPixieError()

type SvgPicture* = tuple
  image: Image  ## what an `<image>` element draws
  box: Rect     ## the box it is stretched into, before `transform`
  clip: Rect    ## the element's own box it is clipped to (`slice`); w < 0: none
  transform: Mat3

iterator pictures*(svg: Svg): SvgPicture {.raises: [].} =
  ## The pictures the SVG draws, and where: for a caller that changes a
  ## picture's pixels in place (a canvas an app draws into) and must repaint
  ## them, which damageRects cannot see (the element is the same, and so is
  ## its picture, by identity).
  if not svg.isNil:
    for element in svg.elements:
      template props: untyped = element.props # in place, not a copy
      if not props.image.isNil and props.display and props.opacity > 0:
        yield (props.image, props.imageBox,
          (if props.imageClip: rect(props.rectX, props.rectY, props.rectW, props.rectH)
           else: rect(0, 0, -1, -1)),
          props.transform)

proc coversOpaque*(svg: Svg, width, height: int): bool {.raises: [].} =
  ## Whether the first thing `svg` paints is an opaque, solid, square-cornered
  ## rectangle over all of a `width` x `height` target — a background rect —
  ## so that rendering it overwrites every pixel of the target whatever was
  ## there before. A caller that would clear the target first (FrameOS paints
  ## a scene's background colour before its first node draws) can skip that
  ## pass. Conservative: false whenever it cannot be sure (a gradient, any
  ## opacity, rounded corners, a rotation, an edge short of the target's).
  if svg.isNil or svg.elements.len == 0 or width <= 0 or height <= 0:
    return false
  let first = svg.elements[0]
  template props: untyped = first.props # in place, not a copy
  if not props.isRect or not props.display or props.clip.w >= 0:
    return false
  if props.opacity < 1 or props.fillOpacity < 1:
    return false
  if props.fill.len == 0 or props.fill == "none" or props.fill.startsWith("url("):
    return false
  var color: Color
  if props.fillSolid:
    color = props.fillColor
  else:
    try:
      color = parseHtmlColor(props.fill)
    except:
      return false
  if color.a < 1:
    return false
  let m = props.transform
  # Scale and translation only: a rotated or skewed box is not axis-aligned.
  if m[0, 1] != 0 or m[1, 0] != 0:
    return false
  let
    a = m * vec2(props.rectX, props.rectY)
    b = m * vec2(props.rectX + props.rectW, props.rectY + props.rectH)
  min(a.x, b.x) <= 0 and min(a.y, b.y) <= 0 and
    max(a.x, b.x) >= width.float32 and max(a.y, b.y) >= height.float32

proc renderInto*(svg: Svg, target: Image) {.raises: [PixieError].} =
  ## Render SVG into an existing image, compositing onto whatever is already
  ## there. Nothing is allocated: for a caller that already owns a correctly
  ## sized buffer — a render canvas, a cell of a larger image — this is the
  ## difference between one image and two.
  ##
  ## Unlike `newImage`, the first path composites rather than overwrites.
  ## `newImage` can start in overwrite because its image is freshly
  ## transparent, where the two are identical; on a target that already has
  ## content they are not, and a semi-transparent first path would replace what
  ## is underneath instead of blending with it.
  svg.renderSvg(target, NormalBlend)

proc renderInto*(
  svg: Svg, target: Image, originX, originY: int
) {.raises: [PixieError].} =
  ## renderInto for a window: `target` is the part of the image the SVG was
  ## parsed for that starts at (originX, originY) — a `view` of it, say — and
  ## what falls inside it is drawn exactly as a whole render would draw it
  ## there. With `damageRects`, an animation or a UI repaints the boxes that
  ## changed instead of the whole canvas; an element that cannot touch the
  ## window is skipped, so a small box costs the elements over it.
  svg.renderSvg(target, NormalBlend,
    translate(vec2(-originX.float32, -originY.float32)),
    rect(originX.float32, originY.float32, target.width.float32, target.height.float32))

proc addBox(boxes: var seq[Rect], box: Rect) =
  ## `box` into `boxes`, joined with every box it meets (and those with the
  ## boxes they then meet).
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

proc changedGradients(previous, next: Svg): seq[string] =
  ## The ids of the gradients defined differently in the two, or in one only.
  for id, gradient in previous.gradients:
    if id notin next.gradients or next.gradients.getOrDefault(id) != gradient:
      result.add id
  for id in next.gradients.keys:
    if id notin previous.gradients:
      result.add id

proc paintChanged(element: SvgElement, changed: seq[string]): bool =
  ## Whether the element is filled with one of the `changed` gradients.
  changed.len > 0 and element.props.fill.startsWith("url(#") and
    element.props.fill.find(")") > 5 and
    element.props.fill[5 ..< element.props.fill.find(")")] in changed

proc pixelBoxes(boxes: var seq[Rect], maxRects, width, height: int): seq[tuple[x, y, w, h: int]] =
  ## `boxes` (each joined with those it meets already) as at most `maxRects`
  ## boxes of whole pixels in the `width` x `height` image: past that many,
  ## the two whose join adds the least area are joined.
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

proc damageRects*(
  previous, next: Svg, width, height: int, maxRects = 4
): tuple[full: bool, rects: seq[tuple[x, y, w, h: int]]] {.raises: [].} =
  ## Where rendering `next` changes a `width` x `height` target that holds
  ## exactly what `previous` rendered there (both parsed for that size), as
  ## at most `maxRects` boxes. The two lists of elements are matched in
  ## order, identical with identical, the way a keyed list is reconciled:
  ## an element in one with no match in the other (changed, added, removed)
  ## is damage where it is. Everything outside the boxes is drawn by matched
  ## elements in the same order, so repainting each box (renderInto with an
  ## origin, into a view) leaves the target exactly as a whole render of
  ## `next` would. Two changes far apart (a switch and the count it updates)
  ## are two small boxes, not the canvas between them: boxes that meet are
  ## joined, and past `maxRects` the two whose join adds the least area.
  ##
  ## The match looks `Resync` elements ahead for an element added or
  ## removed; a longer run than that is damage too, if more of it. An
  ## element filled with a gradient whose definition differs between the
  ## two (a progress bar's ramp stretched to its new width) differs however
  ## equal the rest of it is. `full` when bounds cannot be measured. No
  ## boxes when nothing differs.
  ##
  ## A nested `<svg>` many of whose elements differ (a box that scrolled:
  ## every line in it moved) is damage whole, its viewport one box, and the
  ## rest of what is in it is passed over without a look: matching a
  ## thousand moved glyphs one by one, each with a look `Resync` ahead and a
  ## box of its own to join, was 390 ms of a scrolled page's frame on an
  ## ESP32-S3 against 20 ms of raster (2026-11-24). A few that differ (a row
  ## ticked in a list) stay boxes of their own.
  if previous.isNil or next.isNil or width <= 0 or height <= 0:
    return (true, @[(0, 0, width, height)])
  const
    Resync = 8
    WholeAfter = 8 # elements of one viewport that differ before it is damage whole
  var
    whole = rect(0, 0, -1, -1) # the viewport that is: w < 0 for none
    missed = rect(0, 0, -1, -1) # the viewport of the last element that differed
    misses = 0                  # how many in a row differed in it
  template inWhole(element: SvgElement): bool =
    whole.w >= 0 and element.props.clip.w >= 0 and
      element.props.clip.x >= whole.x and element.props.clip.y >= whole.y and
      element.props.clip.x + element.props.clip.w <= whole.x + whole.w and
      element.props.clip.y + element.props.clip.h <= whole.y + whole.h
  template a: untyped = previous.elements
  template b: untyped = next.elements
  let changed = changedGradients(previous, next)
  template same(i, j: int): bool =
    sameElement(previous, i, next, j) and not previous.elements[i].paintChanged(changed)
  var boxes: seq[Rect]
  proc add(boxes: var seq[Rect], svg: Svg, i: int) {.raises: [PixieError].} =
    let element = svg.elements[i]
    if element.props.clip.w >= 0:
      if inWhole(element):
        return
      if element.props.clip == missed:
        inc misses
        if misses > WholeAfter:
          whole = missed
          boxes.addBox(whole)
          return
      else:
        missed = element.props.clip
        misses = 1
    if element.props.display and element.props.opacity > 0:
      # An element scrolled out of its viewport paints nothing anywhere.
      let bounds = element.paintBounds()
      if bounds.w > 0 and bounds.h > 0:
        boxes.addBox(bounds)
  try:
    var i, j = 0
    while i < a.len or j < b.len:
      if whole.w >= 0:
        # In a viewport that is damage whole: nothing in it needs a look.
        let (i0, j0) = (i, j)
        while i < a.len and inWhole(a[i]): inc i
        while j < b.len and inWhole(b[j]): inc j
        if i != i0 or j != j0:
          continue
      if i < a.len and j < b.len and same(i, j):
        inc i
        inc j
        continue
      # The nearest place the two agree again: `added` elements of `next`
      # before a[i] reappears, or `removed` of `previous` before b[j] does.
      var added, removed = 0
      for k in 1 .. Resync:
        if i < a.len and j + k < b.len and same(i, j + k):
          added = k
        elif j < b.len and i + k < a.len and same(i + k, j):
          removed = k
        if added + removed > 0:
          break
      if added > 0:
        for _ in 1 .. added:
          boxes.add(next, j)
          inc j
      elif removed > 0:
        for _ in 1 .. removed:
          boxes.add(previous, i)
          inc i
      else:
        if i < a.len:
          boxes.add(previous, i)
          inc i
        if j < b.len:
          boxes.add(next, j)
          inc j
  except:
    return (true, @[(0, 0, width, height)])
  result.rects = boxes.pixelBoxes(maxRects, width, height)

proc damage*(
  previous, next: Svg, width, height: int
): tuple[full: bool, x, y, w, h: int] {.raises: [].} =
  ## damageRects as one box: the box around every element that differs. An
  ## empty box (w = 0) when nothing differs.
  let found = damageRects(previous, next, width, height, 1)
  if found.full:
    return (true, 0, 0, width, height)
  if found.rects.len == 0:
    return (false, 0, 0, 0, 0)
  let r = found.rects[0]
  (false, r.x, r.y, r.w, r.h)

type ScrollDamage* = object
  ## What `scrollDamage` found: a viewport whose content moved by whole pixels.
  found*: bool
  x*, y*, w*, h*: int ## the viewport's pixels, whose picture moves
  dx*, dy*: int       ## by this much
  rects*: seq[tuple[x, y, w, h: int]]
    ## Then repainted: what scrolled in, and everything else that changed.
  still*: seq[tuple[x, y, w, h: int]]
    ## Without the move: the viewport and everything else that changed (no
    ## damageRects needed). Empty when the content was not looked at.
  leap*: bool
    ## The viewport moved by `most` of its size or more (x .. dy say how):
    ## nothing looked at, and `found` false.

proc overlaps(a, b: Rect): bool =
  ## The two share pixels (an area, not an edge).
  a.x < b.x + b.w and b.x < a.x + a.w and a.y < b.y + b.h and b.y < a.y + a.h

proc onWholePixels(props: SvgProperties): bool =
  ## A square-cornered rect whose edges land between pixels: every pixel it
  ## touches wholly covered, the same wherever whole pixels move it.
  let m = props.transform
  if not props.isRect or m[0, 1] != 0 or m[1, 0] != 0:
    return false
  let
    a = m * vec2(props.rectX, props.rectY)
    b = m * vec2(props.rectX + props.rectW, props.rectY + props.rectH)
  a.x == round(a.x) and a.y == round(a.y) and b.x == round(b.x) and b.y == round(b.y)

proc movedAs(a, b: SvgElement, d: Vec2, clip: Rect, width, height: int): bool =
  ## Whether `b` draws exactly what `a` drew `d` further on (whole pixels),
  ## inside the viewport `clip`, which stayed, on a `width` x `height`
  ## target: the same shape and paint, its translation `d` on, its clip the
  ## viewport's or its own moved by `d`, and drawn from what pixie keeps (a
  ## glyph from the glyph cache, a shape from kept coverage) both times. The
  ## differences are exact (in float64, where two float32 differ exactly):
  ## an element whose place picked up a rounding is drawn afresh. A picture
  ## or a gradient never moves: a dithered canvas stores what they paint by
  ## its place on the panel.
  if not a.late.isNil or not b.late.isNil:
    return false
  template pa: untyped = a.props
  template pb: untyped = b.props
  if pb.transform[2, 0].float64 - pa.transform[2, 0].float64 != d.x.float64 or
      pb.transform[2, 1].float64 - pa.transform[2, 1].float64 != d.y.float64:
    return false
  if not pa.image.isNil or pa.fill.startsWith("url(") or
      (pa.strokeWidth > 0 and pa.stroke.a > 0) or pa.stamp > 0:
    # A picture or a gradient: a dithered canvas stores them by their place.
    # A stroke: its outline is made where it is drawn, its rounding with it.
    # Copies around a place (`stamp`): not shown to move exactly yet.
    return false
  if a.path.isGlyph:
    # The glyph cache blits a kept mask at a whole pixel: the same pixels
    # wherever it goes, and the same mask if it lands on the same quarter.
    # An outline filled where it lands rounds by where that is.
    if not a.path.fromGlyphCache(pa.transform) or
        glyphPlace(pb.transform[2, 0]) - glyphPlace(pa.transform[2, 0]) != 4 * d.x.int or
        glyphPlace(pb.transform[2, 1]) - glyphPlace(pa.transform[2, 1]) != 4 * d.y.int:
      return false
  elif a.path.isMoving or b.path.isMoving:
    # Snapped to quarter pixels or not by what the path went through since.
    return false
  elif not (pa.onWholePixels and pb.onWholePixels) and
      not (a.path.fromCoverageCache(pa.transform, width, height) and
        b.path.fromCoverageCache(pb.transform, width, height)):
    # Filled afresh (too large for a mask, mostly off the target): its
    # outline rounds by where it lands, and a dithered canvas stores its
    # antialiased edge by its place.
    return false
  if pa.clip == clip:
    if pb.clip != clip:
      return false
  elif pa.clip.w != pb.clip.w or pa.clip.h != pb.clip.h or
      pb.clip.x.float64 - pa.clip.x.float64 != d.x.float64 or
      pb.clip.y.float64 - pa.clip.y.float64 != d.y.float64 or
      min(pa.clip.x, pb.clip.x) < 0 or min(pa.clip.y, pb.clip.y) < 0:
    # A box that clips inside it, moved with what it holds; on the canvas,
    # where its edge rounds to the same pixel either way.
    return false
  # Everything else the same, field by field: a copy of `a`'s properties with
  # `b`'s place was 40% of a scroll's look, its strings copied for each.
  if not sameCommands(a.path, b.path):
    return false
  for name, x, y in fieldPairs(pa, pb):
    when name == "transform":
      for i in 0 .. 2:
        for j in 0 .. 2:
          if (i != 2 or j == 2) and x[i, j] != y[i, j]: # [2, 0], [2, 1]: the place, above
            return false
    elif name != "clip": # above
      if x != y:
        return false
  true

proc align(
  ia0, ia1, ib0, ib1: int, same: proc(i, j: int): bool {.raises: [].},
  onlyA, onlyB: proc(i: int) {.raises: [PixieError].},
  lost: proc(): bool {.raises: [].} = nil
) {.raises: [PixieError].} =
  ## Elements `ia0 ..< ia1` of one parse against `ib0 ..< ib1` of another,
  ## matched in order (damageRects' way, `same` saying which agree); the
  ## ones left over to `onlyA` and `onlyB`, until `lost` says the rest does
  ## not matter. Where a pair does not agree, the nearest place the two agree
  ## again: a few added or removed, or a run that differs where it is (a
  ## row lit: its box and its words; a shape out of sight that is filled
  ## afresh, so it never moves), then, a few times, a look both ways at once
  ## for the nearer: the pieces of a long list built and let go as it
  ## scrolls are hundreds of elements at a time.
  ##
  ## Every way of matching in order gives a right answer (what is left over
  ## is drawn where it was and where it is); what the order of the looks
  ## decides is the cost. A look to the end first, both ways in full, was
  ## nine `same` in ten of an ESP-Mosaico scene switcher's look at a scroll
  ## (6,800 for 457 elements, 21 ms) and two in three of the Browser's on a
  ## long page: every element just out of sight took one.
  const
    Resync = 8
    LongRun = 64 # a run that differs in place, looked along
    LongLooks = 8
  var
    i = ia0
    j = ib0
    looks = 0
  while i < ia1 or j < ib1:
    if i < ia1 and j < ib1 and same(i, j):
      inc i
      inc j
      continue
    if not lost.isNil and lost():
      return
    var added, removed, replaced = 0
    for k in 1 .. Resync:
      if i < ia1 and j + k < ib1 and same(i, j + k):
        added = k
      elif j < ib1 and i + k < ia1 and same(i + k, j):
        removed = k
      elif i + k < ia1 and j + k < ib1 and same(i + k, j + k):
        replaced = k
      if added + removed + replaced > 0:
        break
    if added + removed + replaced == 0:
      var k = Resync + 1
      while k <= LongRun and i + k < ia1 and j + k < ib1:
        if same(i + k, j + k):
          replaced = k
          break
        inc k
    if replaced == 0 and added + removed == 0 and i < ia1 and j < ib1 and looks < LongLooks:
      inc looks
      var
        k = j + Resync + 1
        l = i + Resync + 1
      while k < ib1 or l < ia1:
        if k < ib1:
          if same(i, k):
            added = k - j
            break
          inc k
        if l < ia1:
          if same(l, j):
            removed = l - i
            break
          inc l
    if replaced > 0:
      for _ in 1 .. replaced:
        onlyA(i)
        inc i
        onlyB(j)
        inc j
    elif added > 0:
      for _ in 1 .. added:
        onlyB(j)
        inc j
    elif removed > 0:
      for _ in 1 .. removed:
        onlyA(i)
        inc i
    else:
      if i < ia1:
        onlyA(i)
        inc i
      if j < ib1:
        onlyB(j)
        inc j

when defined(testing):
  var scrollLooksForTest*: tuple[calls, elements: int]
    ## The last scrollDamage's looks at a pair of its content (`movedAs`),
    ## and the content's elements in both parses (FrameOS's tests).

proc scrollDamage*(
  previous, next: Svg, width, height: int, maxRects = 4, most = 1'f32
): ScrollDamage {.raises: [].} =
  ## A box that scrolled, as a move: when a nested `<svg>` of `next` is one of
  ## `previous` (the same clip) whose content moved by whole pixels, and
  ## moving the pixels of a `width` x `height` target that holds exactly what
  ## `previous` rendered, then repainting `rects`, leaves it exactly as a
  ## whole render of `next` would (the boxes damageRects would give hold the
  ## whole viewport). What must hold for that, else `found` is false:
  ##
  ## - Behind the content, inside the viewport, one flat color: the topmost
  ##   element under it that covers the viewport is an opaque solid
  ##   square-cornered fill, the same in both. Anything between that and the
  ##   content (a rounded box, a gradient, a picture fixed behind it) is
  ##   repainted where it is and where its pixels moved to, and so is
  ##   anything drawn over the viewport (a scroll bar, an overlay).
  ## - The content: matched in order with elements of `previous` that draw
  ##   the same moved by the same whole pixels (`movedAs`): a glyph from the
  ##   glyph cache, a shape from kept coverage or a square box on whole
  ##   pixels. One that is new, gone, changed, a picture, a gradient, a
  ##   stroke or a shape filled afresh (too large for a mask, mostly off the
  ##   target) is repainted where it is in `next` and where `previous`'s
  ##   moved to.
  ## - Everything outside the viewport: matched as damageRects matches it.
  ##
  ## A move is no good on a canvas whose stores depend on the place (a
  ## sixteen-grey one dithers by position): the caller decides by format,
  ## and by what each costs: `still` is the damage if nothing moves. A step
  ## of `most` of the viewport's size or more is a `leap`, the content not
  ## looked at: what a move would save of it is less than the look costs.
  ## What the cache's history decides is not asked: a shape's first fill,
  ## before its coverage is kept, can differ in an edge pixel from the kept
  ## coverage's blend, and a move carries that pixel along as the damage
  ## repaint leaves it in place.
  if previous.isNil or next.isNil or width <= 0 or height <= 0:
    return
  # The viewport: the first of `next` that one of `previous` with the same
  # clip is the same as, moved by whole pixels.
  var va, vb = -1
  var d: Vec2
  block finding:
    for j in 0 ..< next.viewports.len:
      template n: untyped = next.viewports[j]
      if n.last <= n.first or n.clip.w <= 0 or n.clip.h <= 0 or
          n.clip.x != round(n.clip.x) or n.clip.y != round(n.clip.y) or
          n.clip.w != round(n.clip.w) or n.clip.h != round(n.clip.h):
        continue # a box with no content, or edges a pixel shares
      for i in 0 ..< previous.viewports.len:
        template p: untyped = previous.viewports[i]
        if p.clip != n.clip or p.last <= p.first:
          continue
        let
          mx = n.tx.float64 - p.tx.float64
          my = n.ty.float64 - p.ty.float64
        # Any whole-pixel step (bounded for the conversion to pixels below):
        # one of most of the box is a leap.
        if (mx != 0 or my != 0) and mx == round(mx) and my == round(my) and
            abs(mx) < 1e6 and abs(my) < 1e6:
          (va, vb, d) = (i, j, vec2(mx.float32, my.float32))
          break finding
  if va < 0:
    return
  let
    clip = next.viewports[vb].clip
    (a0, a1) = (previous.viewports[va].first.int, previous.viewports[va].last.int)
    (b0, b1) = (next.viewports[vb].first.int, next.viewports[vb].last.int)
    x0 = clamp(round(clip.x).int, 0, width)
    y0 = clamp(round(clip.y).int, 0, height)
    x1 = clamp(round(clip.x + clip.w).int, 0, width)
    y1 = clamp(round(clip.y + clip.h).int, 0, height)
    (dx, dy) = (d.x.int, d.y.int)
  (result.x, result.y, result.w, result.h, result.dx, result.dy) = (x0, y0, x1 - x0, y1 - y0, dx, dy)
  if x1 - x0 <= 0 or y1 - y0 <= 0:
    return
  if abs(dx).float32 >= most * (x1 - x0).float32 or abs(dy).float32 >= most * (y1 - y0).float32 or
      x1 - x0 <= abs(dx) or y1 - y0 <= abs(dy):
    # Nothing, or too little, left in sight to move.
    result.leap = true
    return
  let window = rect(x0.float32, y0.float32, (x1 - x0).float32, (y1 - y0).float32)
  template a: untyped = previous.elements
  template b: untyped = next.elements
  var
    boxes: seq[Rect]
    misses = 0
  const MaxMisses = 64
    # Changes in sight past which it is not a scroll: the viewport is
    # repainted, and their boxes (each joined with the rest) go unmade.
  proc inWindow(box: Rect): Rect =
    box.intersect(window)
  proc moved(box: Rect): Rect =
    rect(box.x + d.x, box.y + d.y, box.w, box.h).intersect(window)
  proc addArea(boxes: var seq[Rect], box: Rect) =
    if box.w > 0 and box.h > 0:
      boxes.addBox(box)
  proc visible(element: SvgElement): bool =
    element.props.display and element.props.opacity > 0
  try:
    # Under the content: one flat color, the same in both.
    proc under(svg: Svg, first: int, shift: bool, boxes: var seq[Rect]): int {.raises: [PixieError].} =
      ## The topmost element under the content covering the viewport with one
      ## color (-1: none), the ones above it that show in the viewport into
      ## `boxes` (moved, for `previous`).
      for k in countdown(first - 1, 0):
        let element = svg.elements[k]
        if not element.visible:
          continue
        let bounds = element.paintBounds()
        if not bounds.overlaps(window):
          continue
        if element.props.image.isNil and element.hidesWindow(window):
          return k
        boxes.addArea(if shift: bounds.moved else: bounds.inWindow)
      -1
    let
      hb = under(next, b0, false, boxes)
      ha = under(previous, a0, true, boxes)
    if hb < 0 or ha < 0:
      return
    template color(element: SvgElement): Color =
      (if element.props.fillSolid: element.props.fillColor else: parseHtmlColor(element.props.fill))
    if b[hb].color != a[ha].color:
      return
    # Over the viewport (its scroll bar, an overlay): repainted where it is,
    # and where its pixels moved to.
    for k in b1 ..< b.len:
      if b[k].visible:
        let bounds = b[k].paintBounds()
        if bounds.overlaps(window):
          boxes.addArea(bounds.inWindow)
    for k in a1 ..< a.len:
      if a[k].visible:
        let bounds = a[k].paintBounds()
        if bounds.overlaps(window):
          boxes.addArea(bounds.moved)
    # Outside the viewport, as damageRects matches.
    let changed = changedGradients(previous, next)
    proc sameOutside(i, j: int): bool {.raises: [].} =
      sameElement(previous, i, next, j) and not a[i].paintChanged(changed)
    proc onlyA(i: int) {.raises: [PixieError].} =
      if a[i].visible:
        boxes.addArea(a[i].paintBounds())
    proc onlyB(j: int) {.raises: [PixieError].} =
      if b[j].visible:
        boxes.addArea(b[j].paintBounds())
    align(0, a0, 0, b0, sameOutside, onlyA, onlyB)
    align(a1, a.len, b1, b.len, sameOutside, onlyA, onlyB)
    # The content: moved, or repainted.
    when defined(testing):
      scrollLooksForTest = (0, a1 - a0 + b1 - b0)
    proc sameMoved(i, j: int): bool {.raises: [].} =
      when defined(testing):
        inc scrollLooksForTest.calls
      movedAs(a[i], b[j], d, clip, width, height)
    proc goneA(i: int) {.raises: [PixieError].} =
      if misses <= MaxMisses and a[i].visible:
        let box = a[i].paintBounds().moved
        if box.w > 0 and box.h > 0:
          inc misses
          boxes.addBox(box)
    proc newB(j: int) {.raises: [PixieError].} =
      if misses <= MaxMisses and b[j].visible:
        let box = b[j].paintBounds().inWindow
        if box.w > 0 and box.h > 0:
          inc misses
          boxes.addBox(box)
    proc lost(): bool {.raises: [].} =
      misses > MaxMisses # not a scroll: the rest of it is not looked at
    align(a0, a1, b0, b1, sameMoved, goneA, newB, lost)
  except:
    return
  # Not moved: the viewport whole, with what changed outside it.
  var still = @[window]
  for box in boxes:
    still.addBox(box)
  result.still = still.pixelBoxes(maxRects, width, height)
  if misses > MaxMisses:
    return
  result.found = true
  result.rects = boxes.pixelBoxes(maxRects, width, height)
  # What scrolled in: a band at the edge the content moved away from.
  if dy > 0: result.rects.add((x0, y0, x1 - x0, dy))
  elif dy < 0: result.rects.add((x0, y1 + dy, x1 - x0, -dy))
  if dx > 0: result.rects.add((x0, y0, dx, y1 - y0))
  elif dx < 0: result.rects.add((x1 + dx, y0, -dx, y1 - y0))

proc newImage*(svg: Svg): Image {.raises: [PixieError].} =
  ## Render SVG and return the image.
  result = newImage(svg.width, svg.height)
  svg.renderSvg(result, OverwriteBlend) # Fresh image: overwrite == normal

