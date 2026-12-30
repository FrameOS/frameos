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
    spans: seq[SvgSpan]
      ## What each node was parsed into, kept for the next parse of the same
      ## drawing (parseSvg's `spans`, `previous`): a node seen again under
      ## what it inherited then is its elements again, not parsed.
    reuse: ptr SvgReuse ## while a parse that keeps spans runs: its scratch, on parseSvg's stack

  SvgNode* {.acyclic.} = ref object
    ## What `parseSvg` reads: an element (`tag`, `attrs`, `children`), a run
    ## of text inside one (an empty `tag`), or the text of an entity, which
    ## keeps its spaces (`tag` "&"). Markup becomes a tree of these
    ## (`parseSvgNodes`); a caller that holds a drawing in some other form
    ## builds the tree itself and skips the markup — the larger half of an
    ## animated document's parse. Such a caller can also hand over the picture
    ## an `<image>` draws (`image`), which markup has no words for. (A UI's
    ## layout emitted these, its numbers and colours as attribute text, until
    ## it made display lists of its own: frameos/ui/display_list.nim.)
    tag*: string
    text*: string
    attrs*: seq[(string, string)]
    children*: seq[SvgNode]
    image*: Image
    markBits: uint64 ## the caller's own (`mark`)

  SvgReuse = object
    ## A parse that keeps spans, while it runs: what each level of it
    ## inherits, hashed, the parse it takes nodes from (`previous`) and that
    ## one's spans by node (an index + 1 a slot), and how many gradients it
    ## parsed (a node with one under it is never taken again).
    contexts: seq[(uint64, uint64)] ## what each level inherits, and the same but for its transforms
    previous: Svg
    lookup: seq[int32]
    gradients: int32

  SvgSpan = object
    ## A node of a parse and the elements it became (`first` ..< `last`),
    ## under what it inherited (`context`, 0: never taken again), and the
    ## spans of the nodes under it (`inner`, after it). `moved`: the same
    ## but for the transforms it inherited, so a shape a moved group holds is
    ## its elements again, under the group's new transform.
    node: SvgNode
    context, moved: uint64
    first, last, inner: int32

  SvgElement = ref object
    ## One thing an SVG draws. Never changed once made, so every frame a
    ## caller keeps for its damage shares it: a pointer per element, not a
    ## copy of its properties each.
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
    imageOpaque: bool # a picture with no alpha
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

const maxSvgDepth* = 64
  ## How deep a document's elements may nest: the markup reader and the
  ## parse both call themselves once a level, on a stack that is 8 MB on a
  ## Pi and a few tens of KB on a board, and a file of a few KB can open
  ## thousands of groups. The depth an app's JSX may have (FrameOS's jsx.nim),
  ## so no tree that reader made is refused here.

const svgTooDeep = "elements nested more than " & $maxSvgDepth & " deep"

template failInvalid() =
  failPixie("Invalid SVG data")

# vmath hands a matrix over by value, 36 bytes of it at every product: these
# take it by its address and make the same product, 40 call sites of this
# module a third the size on an ESP32.
proc `*`(a {.byref.}, b {.byref.}: Mat3): Mat3 {.noinline.} =
  vmath.`*`(a, b)

proc `*`(a {.byref.}: Mat3, b: Vec2): Vec2 {.noinline.} =
  vmath.`*`(a, b)

proc newSvgElement(path: Path, props: SvgProperties, late: SvgNode = nil): SvgElement =
  # An element is never changed once made, its path neither: shared, so its
  # bounds and flattened shapes are kept, and a fill that draws it again (a
  # kept icon's <circle> or <line>) blends its kept coverage (paths.nim).
  if not path.isNil:
    path.share()
  SvgElement(path: path, late: late, props: props, bounds: rect(0, 0, -1, -1))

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

proc mark*(node: SvgNode): uint64 {.inline.} =
  ## The caller's own, never read here (what the element the node was read
  ## from said, hashed: frameos's JSX reader knows an element again by it);
  ## 0 for nothing.
  node.markBits

proc `mark=`*(node: SvgNode, mark: uint64) {.inline.} =
  node.markBits = mark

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

proc wordIndex(words: string, value: openArray[char], atEnd = false): int =
  ## Which word of `words` (one space between them) `value` is, or with
  ## `atEnd` ends with: the first that fits, counted from 0, and -1 for none
  ## (an empty value and one with a space in it are no word). The keywords of
  ## an attribute are one list and this loop: in a `case` of strings each was
  ## a literal with a header and a comparison of its own, about 40 bytes of an
  ## ESP32's flash a keyword. The list is walked to the word that fits, so
  ## the words met most stand first where their order is free.
  if value.len == 0:
    return -1 # most attributes of most nodes: not worth a walk
  var start = 0
  while start < words.len:
    var stop = start
    while stop < words.len and words[stop] != ' ':
      inc stop
    let
      len = stop - start
      at = value.len - len
    if at == 0 or (atEnd and at > 0):
      var same = 0
      while same < len and value[at + same] == words[start + same]:
        inc same
      if same == len:
        return
    inc result
    start = stop + 1
  -1

proc wordAt(words: string, index: int): string =
  ## The word of `words` that wordIndex counts as `index`.
  var
    start = 0
    left = index
  while left > 0 and start < words.len:
    if words[start] == ' ':
      dec left
    inc start
  var stop = start
  while stop < words.len and words[stop] != ' ':
    inc stop
  words[start ..< stop]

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
  var v = value.stripped()
  if v.len == 0:
    return inherited
  const
    absolute = [9'f32, 10, 13, 16, 18, 24, 32] # xx-small to xx-large
    unitChars = [2, 3, 2, 2, 2, 2, 2, 2, 1]
    unitPixels = [1'f32, 0, 0, 96 / 72, 16, 96, 96 / 2.54, 96 / 25.4, 0]
      ## what one of each unit is in pixels; 0: it goes by the inherited size
  let word = wordIndex("xx-small x-small small medium large x-large xx-large larger smaller inherit", v)
  if word >= 0:
    return
      if word < absolute.len: absolute[word]
      elif word == 7: inherited * 1.2
      elif word == 8: inherited / 1.2
      else: inherited

  var scale: float32 = 1
  let unit = wordIndex("px rem em pt pc in cm mm %", v, atEnd = true) # "rem" before "em"
  if unit >= 0:
    v.setLen(v.len - unitChars[unit])
    scale =
      if unitPixels[unit] != 0: unitPixels[unit]
      elif unit == 8: inherited / 100
      else: inherited

  try:
    result = parseFloat(v.stripped()) * scale
  except ValueError:
    result = inherited
  if result <= 0:
    result = 0

proc parseSvgFontWeight(value: string, inherited: int): int =
  let v = value.stripped()
  if v.len == 0:
    return inherited
  case wordIndex("normal book regular bold bolder lighter inherit", v)
  of 0 .. 2: 400
  of 3: 700
  of 4: min(inherited + 300, 900)
  of 5: max(inherited - 300, 100)
  of 6: inherited
  else:
    try:
      clamp(parseInt(v), 1, 1000)
    except ValueError:
      inherited

proc splitArgs(s: string): seq[string] =
  # Handles (1,1) or (1 1) or (1, 1) or (1,1 2,2) etc
  let tmp = s.replace(',', ' ').split(' ')
  for entry in tmp:
    if entry.len > 0:
      result.add(entry)

proc number(values: seq[string], i: int): float =
  parseFloat(values[i])

proc parseSvgTransform(transform: string): Mat3 =
  ## A `transform` (or `gradientTransform`) attribute: a list of matrix,
  ## translate, rotate and scale functions, composed left to right.
  result = mat3()
  var remaining = transform
  while remaining.len > 0:
    # One function: its name is what stands before its "(", its numbers what
    # stands between that and the ")" that ends it.
    let
      index = remaining.find(")")
      f = if index < 0: "" else: remaining[0 .. index].stripped()
      open = f.find('(')
      function = wordIndex("matrix translate rotate scale", f.toOpenArray(0, max(open, 0) - 1))
      values = if function < 0: newSeq[string]() else: splitArgs(f[open + 1 .. ^2])
    if function < 0 or (function == 0 and values.len != 6):
      failPixie("Unsupported SVG transform: " & transform)
    remaining = remaining[index + 1 .. ^1]
    template value(i: int): float = values.number(i)

    case function
    of 0: # matrix
      var m = mat3()
      for i in 0 .. 5:
        m[i div 2, i mod 2] = value(i)
      result = result * m
    of 1: # translate
      let
        tx = value(0)
        ty = if values.len == 1: 0.0 else: value(1)
      result = result * translate(vec2(tx, ty))
    of 2: # rotate
      let angle: float32 = value(0) * PI / 180
      var cx, cy: float32
      if values.len > 1:
        cx = value(1)
      if values.len > 2:
        cy = value(2)
      let center = vec2(cx, cy)
      result = result * translate(center) * rotate(angle) * translate(-center)
    else: # scale
      let
        sx: float32 = value(0)
        sy: float32 = if values.len > 1: value(1) else: sx
      result = result * scale(vec2(sx, sy))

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

when defined(testing):
  proc forgetPathsForTest*() =
    ## Lets the kept paths go, and with them what each went through (its
    ## offsets, whether it counts as moving): a test whose drawings must not
    ## depend on the ones drawn before them.
    pathCache.setLen(0)
    pathCacheChars = 0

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
      let key = parts[0].stripped()
      var known = false
      for k in SvgAttr:
        if svgStyleNames[k].len > 0 and (key == svgStyleNames[k] or
            (k == saBaseline and key == "alignment-baseline")):
          known = true
          if a[k].len == 0:
            a[k] = parts[1].stripped()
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
    result.display = display.stripped() != "none"

  if opacity.len > 0:
    result.opacity = clamp(parseFloat(opacity), 0, 1)

  if fillRule == "":
    discard # Inherit
  elif fillRule == "nonzero":
    result.fillRule = NonZero
  elif fillRule == "evenodd":
    result.fillRule = EvenOdd
  else:
    failPixie("Invalid fill-rule value " & fillRule)

  if fill == "" or fill == "currentColor":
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
    # LineCap's values in their order, then what leaves it as it is.
    let cap = wordIndex("butt round square inherit", strokeLineCap)
    if cap < 0:
      failPixie("Invalid stroke-linecap value " & strokeLineCap)
    if cap <= ord(LineCap.high):
      result.strokeLineCap = LineCap(cap)

  if strokeLineJoin == "":
    discard # Inherit
  else:
    let join = wordIndex("miter round bevel inherit", strokeLineJoin) # LineJoin's, as above
    if join < 0:
      failPixie("Invalid stroke-linejoin value " & strokeLineJoin)
    if join <= ord(LineJoin.high):
      result.strokeLineJoin = LineJoin(join)

  if strokeMiterLimit == "":
    discard
  else:
    result.strokeMiterLimit = parseFloat(strokeMiterLimit)

  if fontFamily.len > 0 and fontFamily != "inherit":
    result.fontFamily = fontFamily

  result.fontSize = parseSvgFontSize(fontSize, inherited.fontSize)
  result.fontWeight = parseSvgFontWeight(fontWeight, inherited.fontWeight)

  # None of the three, or a word that is none of its list: inherited, not
  # refused.
  let style = wordIndex("italic oblique normal", fontStyle.stripped())
  if style >= 0:
    result.fontItalic = style < 2

  let anchor = wordIndex("start middle end", textAnchor.stripped()) # SvgTextAnchor's order
  if anchor >= 0:
    result.textAnchor = SvgTextAnchor(anchor)

  case wordIndex("middle central hanging text-before-edge top text-after-edge ideographic bottom " &
      "auto alphabetic baseline mathematical", baseline.stripped())
  of 0 .. 1: result.baseline = MiddleBaseline
  of 2 .. 4: result.baseline = HangingBaseline
  of 5 .. 7: result.baseline = IdeographicBaseline
  of 8 .. 11: result.baseline = AlphabeticBaseline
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
  if name == "nbsp":
    return " " # A normal space: fonts often lack U+00A0 and would draw tofu
  let entity = wordIndex(
    "ndash mdash hellip lsquo rsquo ldquo rdquo bull middot times deg copy reg trade euro pound yen", name)
  if entity >= 0:
    result = wordAt("– — … ‘ ’ “ ” • · × ° © ® ™ € £ ¥", entity)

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
  var s = value.stripped()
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
    let family = candidate.stripped().strip(chars = {'"', '\'', ' '})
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
    if child.tag.len == 0:
      let text = collapseSvgWhitespace(child.text, lastWasSpace)
      if text.len > 0:
        runs.add SvgTextRun(text: text, props: props, pos: pending)
        pending = SvgTextPosition()
    elif child.tag == "&":
      if child.text.len > 0:
        lastWasSpace = false
        runs.add SvgTextRun(text: child.text, props: props, pos: pending)
        pending = SvgTextPosition()
    elif wordIndex("tspan text a", child.tag) >= 0:
      child.walkSvgText(props, runs, lastWasSpace, pending)
    # Anything else (<textPath>, <title>, <desc>, <tref>) has no v1 support,
    # and dropping the element is better than losing the document it sits in.

proc addColorGlyphs(
  elements: var seq[SvgElement], arrangement: Arrangement, font: Font,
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
    elements.add newSvgElement(box, p)

proc parseSvgText(
  node: SvgNode, props: SvgProperties, elements: var seq[SvgElement]
) =
  ## Turns a `<text>` element into glyph outlines, added to `elements`. They
  ## are ordinary paths from there on: fill, stroke, gradients, opacity and
  ## transforms all apply exactly as they do to a `<path>`.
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

  for i in 0 ..< runs.len:
    template run: untyped = runs[i] # where it is, not a copy of it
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

  for i in 0 ..< runs.len:
    template run: untyped = runs[i]
    if fonts[i] == nil or run.text.stripped().len == 0:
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
        elements.add newSvgElement(glyph, props)
      elements.addColorGlyphs(arrangement, font, origin, run.props)
      continue
    let path = arrangements[i].computePath()
    path.transform(translate(origin))
    elements.add newSvgElement(path, run.props)
    elements.addColorGlyphs(arrangements[i], font, origin, run.props)

proc parseSvgLength(value: string, reference: float32): float32 =
  ## A gradient coordinate: a user-space number, or a percentage of
  ## `reference` (the viewport's width, height or normalised diagonal).
  let v = value.stripped()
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
          case parts[0].stripped():
          of "stop-color":
            if color == "":
              color = parts[1].stripped()
          of "stop-opacity":
            if opacity == "":
              opacity = parts[1].stripped()
          else:
            when defined(pixieDebugSvg):
              echo parts[0], ": ", parts[1]
        elif pair.len > 0:
          when defined(pixieDebugSvg):
            echo "Invalid style pair: ", pair

      if color == "":
        failPixie("Invalid SVG gradient, missing stop-color")

      var stop = ColorStop(
        color: color.parseHtmlColor(),
        position: parseSvgLength(child.attr("offset"), 1)
      )
      if opacity != "":
        stop.color.a *= parseFloat(opacity).clamp(0, 1)
      result.add stop
    else:
      failPixie("Unexpected SVG tag: " & child.tag)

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
    failPixie("Unsupported gradient units: " & gradientUnits)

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
  if not svg.reuse.isNil:
    inc svg.reuse.gradients

proc pictureBox*(image: Image, x, y, w, h: float32, aspect: string): tuple[box: Rect, clip: bool] =
  ## Where an `<image>` draws its picture in its x/y/width/height box, fitted
  ## the way `preserveAspectRatio` (`aspect`) says — `none` stretches, `meet`
  ## (the default) fits inside and `slice` covers, clipped to the box (`clip`),
  ## both aligned by xMin/xMid/xMax and YMin/YMid/YMax.
  result.box = rect(x, y, w, h)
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
    result.box = rect(x + (w - fw) * ax, y + (h - fh) * ay, fw, fh)
    result.clip = slice

proc parseSvgImage(node: SvgNode, props: var SvgProperties): Path =
  ## An `<image>` whose picture the caller decoded (`SvgNode.image`): drawn
  ## into its x/y/width/height box (the picture's own size when absent), fitted
  ## as pictureBox says. Its picture and boxes into `props`; nil for a box of
  ## no size, which draws nothing.
  let image = node.image
  if image.isNil or image.width <= 0 or image.height <= 0:
    failPixie("Unsupported SVG tag: image")
  let
    x = parseSvgCoordinate(node.attr("x"))
    y = parseSvgCoordinate(node.attr("y"))
    w = parseSvgCoordinate(node.attr("width"), image.width.float32)
    h = parseSvgCoordinate(node.attr("height"), image.height.float32)
  if w <= 0 or h <= 0:
    return nil
  let (box, clip) = pictureBox(image, x, y, w, h, node.attr("preserveAspectRatio"))
  props.imageClip = clip
  props.image = image
  props.imagePixelated = node.attr("image-rendering") == "pixelated"
  props.imageOpaque = image.format == pfRgb565
  props.imageBox = box
  props.rectX = x
  props.rectY = y
  props.rectW = w
  props.rectH = h
  # The element's box, for its bounds (damage); never filled.
  result = newPath()
  result.rect(x, y, w, h)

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
  let viewBox = root.attr("viewBox").stripped()
  if viewBox.len > 0:
    let box = strutils.splitWhitespace(viewBox.replace(",", " "))
    if box.len != 4:
      failPixie("Invalid SVG viewBox: " & viewBox)
    result = (
      parseFloat(box[0]).float32, parseFloat(box[1]).float32,
      parseFloat(box[2]).float32, parseFloat(box[3]).float32
    )
    if result.width <= 0 or result.height <= 0:
      failPixie("Invalid SVG viewBox: " & viewBox)
    return
  # A percentage has nothing to be a percentage of without a viewBox.
  let
    rootWidth = root.attr("width").stripped()
    rootHeight = root.attr("height").stripped()
    w = if rootWidth.endsWith("%"): -1f32 else: parseSvgCoordinate(rootWidth, -1)
    h = if rootHeight.endsWith("%"): -1f32 else: parseSvgCoordinate(rootHeight, -1)
  if w > 0 and h > 0:
    return (0f32, 0f32, w, h)
  if width > 0 and height > 0:
    return (0f32, 0f32, width.float32, height.float32)
  failPixie("SVG has no viewBox and no width/height")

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

proc contextOf(outer: (uint64, uint64), node: SvgNode): (uint64, uint64) =
  ## What the children of `node` inherit, as a hash: `outer`, what `node`
  ## inherited, with its tag and attributes (a group's or a nested `<svg>`'s
  ## properties are those of the one around it read with its own attributes,
  ## and the document's are its size's), so two nodes that are one node parse
  ## into the same elements under the same context. Never 0. And the same
  ## without the `transform`s: what they inherit but where they are.
  var (h, m) = outer
  template mix(x: var uint64, v: uint64) = x = (x xor v) * 1099511628211'u64
  template mixS(t: string, moves: bool) =
    mix(h, t.len.uint64)
    for c in t: mix(h, c.uint64)
    if not moves:
      mix(m, t.len.uint64)
      for c in t: mix(m, c.uint64)
  mixS(node.tag, false)
  for (name, value) in node.attrs:
    let moves = name == "transform"
    mixS(name, moves)
    mixS(value, moves)
  (h or 1, m or 1)

type SvgTag = enum
  ## The elements parseSvgNode reads: svgTagNames' words in their order.
  stOther, stG, stPath, stRect, stCircle, stLine, stEllipse, stPolyline,
  stPolygon, stImage, stText, stSvg, stDefs, stLinearGradient, stRadialGradient,
  stTitle, stDesc

const
  svgTagNames = "g path rect circle line ellipse polyline polygon image text svg defs " &
    "linearGradient radialGradient title desc" # a drawing's many first
  MovableShapes = {stPath .. stImage}
    ## A node that is its own elements, each under its own `transform` and
    ## what it inherited: under a group that moved, the same elements with that
    ## transform (parseSvgElement).

proc svgTag(node: SvgNode): SvgTag =
  SvgTag(wordIndex(svgTagNames, node.tag) + 1)

proc slotOf(spans: seq[SvgSpan], lookup: var seq[int32], node: SvgNode): int =
  ## The slot of `lookup` (spans by node, open addressing) that holds the
  ## first span of `node`, or the empty one where it would go. The start is
  ## masked before it is an int, which is 32 bits on an ESP32 and in wasm.
  let mask = lookup.len - 1
  result = int(((cast[uint](node).uint64 shr 3) * 0x9E3779B97F4A7C15'u64 shr 32) and mask.uint64)
  while lookup[result] != 0 and spans[lookup[result] - 1].node != node:
    result = (result + 1) and mask

proc spanLookup(svg: Svg): seq[int32] =
  ## `svg`'s spans by node: open addressing over twice their count.
  var size = 16
  while size < svg.spans.len * 2:
    size *= 2
  result = newSeq[int32](size)
  for k in 0 ..< svg.spans.len:
    let at = svg.spans.slotOf(result, svg.spans[k].node)
    if result[at] == 0:
      result[at] = int32(k + 1)

proc parseSvgNode(
  node: SvgNode, svg: Svg, propertiesStack: var seq[SvgProperties],
  elements: var seq[SvgElement]
)

when defined(testing):
  var
    svgNodesTakenForTest* = 0  ## nodes a parse took from the parse before (`previous`)
    svgNodesParsedForTest* = 0 ## nodes a parse that keeps spans parsed
    svgNodesMovedForTest* = 0  ## shapes a parse took from the parse before under a new transform

proc parseSvgElement(
  node: SvgNode, svg: Svg, propertiesStack: var seq[SvgProperties],
  elements: var seq[SvgElement]
) =
  ## A node parsed into `elements`, under what it inherits (the top of the
  ## stack). In a parse that keeps spans, a node of the parse before
  ## (`previous`) under the same context is its elements again, the very
  ## same objects, and the spans under it come along; anything else is
  ## parsed and its span kept. A node with a gradient under it (`<defs>`) is
  ## parsed every time: the gradients are the document's, not an element's.
  let reuse = svg.reuse
  if reuse.isNil or node.isText:
    node.parseSvgNode(svg, propertiesStack, elements)
    return
  let
    (context, unmoved) = reuse.contexts[^1]
    before = reuse.previous
  if not before.isNil:
    let k = before.spans.slotOf(reuse.lookup, node)
    if reuse.lookup[k] != 0 and before.spans[reuse.lookup[k] - 1].context == context:
      let
        k = reuse.lookup[k] - 1
        span = before.spans[k]
        shift = elements.len.int32 - span.first
      for i in span.first ..< span.last:
        elements.add before.elements[i]
      for j in k .. k + span.inner.int:
        # Moved, not copied: the parse before gives its spans up.
        var moved = move(before.spans[j])
        moved.first += shift
        moved.last += shift
        svg.spans.add moved
      when defined(testing):
        inc svgNodesTakenForTest
      return
    if reuse.lookup[k] != 0 and before.spans[reuse.lookup[k] - 1].moved == unmoved and
        before.spans[reuse.lookup[k] - 1].moved != 0 and before.spans[reuse.lookup[k] - 1].inner == 0 and
        node.svgTag in MovableShapes and node.children.len == 0 and node.attr("style").len == 0:
      # A shape under a group that moved (the DVD logo's): what it inherited
      # but the transforms is the same, so its elements are the ones before
      # under the new transform, made as the parse makes it (what it inherits,
      # times its own), not parsed again.
      let
        k = reuse.lookup[k] - 1
        span = before.spans[k]
        own = node.attr("transform")
        inherited = propertiesStack[^1].transform
        transform = if own.len == 0: inherited else: inherited * parseSvgTransform(own)
        first = elements.len.int32
      for i in span.first ..< span.last:
        let was = before.elements[i]
        var props = was.props
        props.transform = transform
        elements.add SvgElement(path: was.path, late: was.late, props: props, bounds: rect(0, 0, -1, -1))
      svg.spans.add SvgSpan(node: node, context: context, moved: unmoved, first: first,
        last: elements.len.int32)
      when defined(testing):
        inc svgNodesMovedForTest
      return
  when defined(testing):
    inc svgNodesParsedForTest
  let
    at = svg.spans.len
    defs = reuse.gradients
  svg.spans.add SvgSpan(node: node, context: context, moved: unmoved, first: elements.len.int32)
  node.parseSvgNode(svg, propertiesStack, elements)
  svg.spans[at].last = elements.len.int32
  svg.spans[at].inner = int32(svg.spans.len - at - 1)
  if reuse.gradients != defs:
    svg.spans[at].context = 0
    svg.spans[at].moved = 0

proc num(node: SvgNode, name: string): float =
  ## A number a shape's attribute gives, 0 when it has none.
  parseFloat(node.attrOrDefault(name, "0"))

proc parseSvgShape(node: SvgNode, tag: SvgTag, props: var SvgProperties): Path =
  ## The path of a `<line>`, a `<polyline>` or `<polygon>`, a `<rect>`, a
  ## `<circle>` or an `<ellipse>`; nil for one that draws nothing (a
  ## rectangle of no size).
  case tag
  of stLine:
    let
      x1 = node.num("x1")
      y1 = node.num("y1")
      x2 = node.num("x2")
      y2 = node.num("y2")

    result = shapeCached(shapeKey(node, ["x1", "y1", "x2", "y2"])):
      let p = newPath()
      p.moveTo(x1, y1)
      p.lineTo(x2, y2)
      p

  of stPolyline, stPolygon:
    let
      points = node.attr("points")
      words = points.split(" ")

    var vecs: seq[Vec2]
    if points.contains(","):
      for pair in words:
        let parts = pair.split(",")
        if parts.len != 2:
          failInvalid()
        vecs.add(vec2(parseFloat(parts[0]), parseFloat(parts[1])))
    else:
      if words.len mod 2 != 0:
        failInvalid()
      for i in 0 ..< words.len div 2:
        vecs.add(vec2(parseFloat(words[i * 2]), parseFloat(words[i * 2 + 1])))

    if vecs.len == 0:
      failInvalid()

    result = shapeCached("\x01" & node.tag & " " & points):
      let p = newPath()
      p.moveTo(vecs[0])
      for i in 1 ..< vecs.len:
        p.lineTo(vecs[i])
      # The difference between polyline and polygon is whether we close the
      # path and fill or not
      if tag == stPolygon:
        p.closePath()
      p

  of stRect:
    let
      x = node.num("x")
      y = node.num("y")
      width = node.num("width")
      height = node.num("height")

    if width == 0 or height == 0:
      return nil

    var
      rx = max(node.num("rx"), 0)
      ry = max(node.num("ry"), 0)

    if rx > 0 or ry > 0:
      let roundKey = shapeKey(node, ["x", "y", "width", "height", "rx", "ry"])
      result = cachedPathFor(roundKey)
      if not result.isNil:
        return
      if rx == 0:
        rx = ry
      elif ry == 0:
        ry = rx
      rx = min(rx, width / 2)
      ry = min(ry, height / 2)

      result = newPath()
      result.moveTo(x + rx, y)
      result.lineTo(x + width - rx, y)
      result.ellipticalArcTo(rx, ry, 0, false, true, x + width, y + ry)
      result.lineTo(x + width, y + height - ry)
      result.ellipticalArcTo(rx, ry, 0, false, true, x + width - rx, y + height)
      result.lineTo(x + rx, y + height)
      result.ellipticalArcTo(rx, ry, 0, false, true, x, y + height - ry)
      result.lineTo(x, y + ry)
      result.ellipticalArcTo(rx, ry, 0, false, true, x + rx, y)
      keepPath(roundKey, result)
    else:
      result = newPath()
      result.rect(x, y, width, height)
      props.isRect = true
      props.rectX = x
      props.rectY = y
      props.rectW = width
      props.rectH = height

  else: # stCircle, stEllipse
    let
      cx = node.num("cx")
      cy = node.num("cy")

    var rx, ry: float32
    if tag == stCircle:
      rx = parseFloat(node.attr("r"))
      ry = rx
    else:
      rx = node.num("rx")
      ry = node.num("ry")

    result = shapeCached(shapeKey(node, ["cx", "cy", "r", "rx", "ry"])):
      let p = newPath()
      p.ellipse(cx, cy, rx, ry)
      p

proc parseSvgNode(
  node: SvgNode, svg: Svg, propertiesStack: var seq[SvgProperties],
  elements: var seq[SvgElement]
) =
  if node.isText:
    return

  let tag = node.svgTag
  case tag
  of stTitle, stDesc:
    discard

  of stDefs:
    # Where documents keep their gradients. Anything else defined here
    # (patterns, clip paths, symbols) is not drawn, as before.
    for child in node.children:
      if child.svgTag in {stLinearGradient, stRadialGradient}:
        child.parseSvgGradient(svg)

  of stLinearGradient, stRadialGradient:
    node.parseSvgGradient(svg)

  of stText:
    node.parseSvgText(propertiesStack[^1], elements)

  of stG, stSvg:
    if propertiesStack.len > maxSvgDepth:
      failPixie("Invalid SVG: " & svgTooDeep)
    var props = node.parseSvgProperties(propertiesStack[^1])
    if tag == stSvg and not node.nestedViewport(props):
      return
    propertiesStack.add(props)
    let reuse = svg.reuse
    if not reuse.isNil:
      reuse.contexts.add contextOf(reuse.contexts[^1], node)
    for child in node.children:
      child.parseSvgElement(svg, propertiesStack, elements)
    discard propertiesStack.pop()
    if not reuse.isNil:
      discard reuse.contexts.pop()

  of stPath .. stImage:
    # What draws: its properties read under what it inherits, then its path.
    var
      props = node.parseSvgProperties(propertiesStack[^1])
      path: Path
      late: SvgNode
    if tag == stImage:
      path = node.parseSvgImage(props)
    elif tag != stPath:
      path = node.parseSvgShape(tag, props)
    elif svg.lateData and node.attrLen("d") * 4 > PathCacheMaxChars:
      # Too long for the path cache, in a document drawn once: its commands
      # are made when it is drawn and go when it has been (pathOf), instead
      # of every such path's standing beside the others from the parse to
      # the last fill. A map of 49,000 points was 1.15 MB of them at once,
      # twelve bytes a point, on a frame with 2 MB to draw it in.
      late = node
    else:
      path = parsePathCached(node.attr("d"))
    if not path.isNil or not late.isNil:
      elements.add newSvgElement(path, props, late)

  of stOther:
    failPixie("Unsupported SVG tag: " & node.tag)

proc parseSvg*(
  root: SvgNode, width = 0, height = 0, lateData = false, spans = false, previous: Svg = nil
): Svg {.raises: [PixieError].} =
  ## Parse an SVG node tree. Defaults to the SVG's view box size.
  ##
  ## `lateData`: for a document drawn once and let go. A `<path>` whose data
  ## is too long for the path cache keeps it as text in its node and reads
  ## it when the element is drawn, one path's commands at a time; the tree
  ## must stay as it is until the Svg has been drawn.
  ##
  ## `spans` (not with `lateData`): what each node became is kept, for the
  ## next parse of the drawing. `previous`, such a parse of the tree before
  ## (a caller that makes the next tree with the nodes that did not change,
  ## as frameos's JSX reader does): a node of it under the same context is
  ## its elements again, the same objects, not parsed, and `damageRects`
  ## knows them for unchanged by identity. Its spans move to the new parse
  ## (`previous` keeps its elements, and no spans). The nodes must not be
  ## changed after a parse that keeps spans.
  try:
    if root.tag != "svg":
      failInvalid()

    let box = parseSvgViewBox(root, width, height)

    var rootProps = initSvgProperties()
    rootProps = root.parseSvgProperties(rootProps)

    result = Svg(
      viewBoxWidth: box.width,
      viewBoxHeight: box.height,
      lateData: lateData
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
      reuse: SvgReuse
    if spans and not lateData:
      let size = uint64(result.width) shl 32 or uint64(result.height)
      reuse.contexts.add contextOf((size, size), root)
      if not previous.isNil and previous.spans.len > 0:
        reuse.previous = previous
        reuse.lookup = previous.spanLookup()
      result.reuse = addr reuse
    for node in root.children:
      node.parseSvgElement(result, propertiesStack, result.elements)
    result.reuse = nil
    if not reuse.previous.isNil:
      reuse.previous.spans = @[]
  except PixieError as e:
    raise e
  except:
    raise currentExceptionAsPixieError()

proc parseSvgUnder*(
  content: SvgNode, transform: Mat3, width, height: float32, lateData = false
): Svg {.raises: [PixieError].} =
  ## `content` (an element or a group) parsed as a child of a document of
  ## `width` x `height` user units whose root is placed by `transform`: for a
  ## drawing that is part of a bigger picture (frameos/ui's display list: an
  ## `<svg>` in a UI), its elements where that picture has them. `lateData`:
  ## drawn once and let go, as parseSvg's.
  try:
    var rootProps = initSvgProperties()
    rootProps.transform = transform
    result = Svg(viewBoxWidth: width, viewBoxHeight: height, width: int(width), height: int(height),
      lateData: lateData)
    var stack = @[rootProps]
    content.parseSvgElement(result, stack, result.elements)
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
    depth: int         # elements open around the one being read (readNode)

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
  failPixie("Invalid SVG at line " & $line & ", column " &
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
    if r.depth >= maxSvgDepth:
      r.raiseXml(svgTooDeep)
    inc r.depth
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
        dec r.depth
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

proc drawPicture*(target: Image, picture: Image, box: Rect, clip: Rect, transform: Mat3,
    opacity: float32, pixelated, opaque: bool, originX = 0, originY = 0) {.raises: [PixieError].}

proc drawSvgImage(target: Image, props: SvgProperties) {.raises: [PixieError].} =
  ## An `<image>` element: its picture stretched into `imageBox`, and with
  ## `imageClip` only where it falls inside the element's box, which an axis
  ## aligned transform keeps a rectangle of the target.
  target.drawPicture(props.image, props.imageBox,
    (if props.imageClip: rect(props.rectX, props.rectY, props.rectW, props.rectH) else: rect(0, 0, -1, -1)),
    props.transform, props.opacity * props.fillOpacity, props.imagePixelated, props.imageOpaque)

proc drawPicture*(target: Image, picture: Image, box: Rect, clip: Rect, transform: Mat3,
    opacity: float32, pixelated, opaque: bool, originX = 0, originY = 0) {.raises: [PixieError].} =
  ## A picture stretched into `box` under `transform` (what an `<image>`
  ## element draws), and with a `clip` (w >= 0) only where it falls inside
  ## that box, which an axis aligned transform keeps a rectangle of the
  ## target. `opaque`: every pixel of it is (a 565 picture's are).
  ##
  ## `target` is the window of a canvas that starts at (`originX`, `originY`)
  ## of it, and `transform` places the picture on the canvas: where it lies is
  ## worked out there and moved by whole pixels after. With the window's
  ## start in the transform, an edge on a pixel's centre (a picture under a
  ## scale of 1.1) fell to one side on the canvas and to the other in a
  ## window of it, by the last bit of a float32: a repaint's box left the
  ## picture's last column as it was.
  var image = picture
  let
    m = transform
    lo = m * vec2(box.x, box.y)
    hi = m * vec2(box.x + box.w, box.y + box.h)
    axisAligned = m[0, 1] == 0 and m[1, 0] == 0
    # What a layout emits (a JSX `<img>`): scaled and moved, not turned or
    # mirrored. Drawn in fixed point (images.nim drawResampled), its opacity
    # in the weights: no copy of the picture at any size. Through the general
    # draw it was 40 s of an ESP32-S3 for a 1848x1179 window (2026-11-10). At
    # its own size on whole pixels and opaque, the general draw is a row blend.
    resampled = axisAligned and m[0, 0] > 0 and m[1, 1] > 0 and not pixelated and
      not (opacity >= 1 and hi.x - lo.x == image.width.float32 and
        hi.y - lo.y == image.height.float32 and lo.x == round(lo.x) and lo.y == round(lo.y))
    full = translate(vec2(-originX.float32, -originY.float32)) * m * translate(vec2(box.x, box.y)) *
      scale(vec2(box.w / image.width.float32, box.h / image.height.float32))
  if not resampled and opacity < 1:
    image = image.copy()
    image.applyOpacity(opacity)
  var
    area = target
    x0, y0 = 0
  if clip.w >= 0 and axisAligned:
    let
      a = m * vec2(clip.x, clip.y)
      b = m * vec2(clip.x + clip.w, clip.y + clip.h)
      x1 = clamp(round(max(a.x, b.x)).int - originX, 0, target.width)
      y1 = clamp(round(max(a.y, b.y)).int - originY, 0, target.height)
    x0 = clamp(round(min(a.x, b.x)).int - originX, 0, target.width)
    y0 = clamp(round(min(a.y, b.y)).int - originY, 0, target.height)
    if x1 <= x0 or y1 <= y0:
      return
    area = target.view(x0, y0, x1 - x0, y1 - y0)
  if not resampled and opacity >= 1 and opaque and image.format == target.format and axisAligned and
      m[0, 0] == 1 and m[1, 1] == 1 and hi.x - lo.x == image.width.float32 and
      hi.y - lo.y == image.height.float32 and lo.x == round(lo.x) and lo.y == round(lo.y):
    # A picture in the target's own format at its own size on whole pixels,
    # opaque: its rows copied, what it holds exactly (a scrolled box's layer,
    # frameos/utils/scroll_layers.nim). Blended, a 565 picture's every pixel
    # was widened and dithered again by its new place.
    let
      dx = lo.x.int - originX - x0
      dy = lo.y.int - originY - y0
      left = max(dx, 0)
      right = min(dx + image.width, area.width)
    if right > left:
      let (top, bottom) = (max(dy, 0), min(dy + image.height, area.height))
      when defined(testing):
        svgCopiedForTest += (right - left) * (bottom - top)
      area.copyPixelRows(left, top, image, left - dx, top - dy, right - left, bottom - top)
  elif resampled:
    area.drawResampled(image, lo.x.float64 - (originX + x0).float64, lo.y.float64 - (originY + y0).float64,
      hi.x - lo.x, hi.y - lo.y, opacity)
  elif area != target:
    area.draw(image, translate(vec2(-x0.float32, -y0.float32)) * full)
  elif not (pixelated and target.drawNearest565(image, full)):
    target.draw(image, full)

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

proc transformedBounds*(bounds: Rect, m: Mat3): Rect =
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
  var margin = 1.0'f32 + 0.5'f32 * scale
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

proc fillBounds*(path: Path, transform: Mat3, stamp = 0'f32): Rect {.raises: [PixieError].} =
  ## The pixels a fill of `path` under `transform` can touch, drawn `stamp`
  ## around its place as well (a letter's outline, frameos/ui's display
  ## list): the path's bounds under the transform and a pixel of
  ## antialiasing, as paintBounds measures an element with no stroke.
  let
    m = transform
    scale = sqrt(max(m[0, 0] * m[0, 0] + m[0, 1] * m[0, 1],
      m[1, 0] * m[1, 0] + m[1, 1] * m[1, 1]))
    margin = 1.0'f32 + (0.5'f32 + stamp) * scale
  result = transformedBounds(localBounds(path), m)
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
  # Whole rows of pixels only: a row the element covers part of shows what
  # is under it, so two rects that meet inside a row do not hide that row
  # between them (hiddenUnder joins the bands end to end).
  top = max(ceil(y0), window.y)
  bottom = min(floor(y1), window.y + window.h)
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
              failPixie("Malformed fill: " & props.fill)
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
              failPixie("Missing SVG resource " & id)
          else:
            paint = (if props.fillSolid: props.fillColor else: parseHtmlColor(props.fill)).rgbx

          paint.opacity = props.fillOpacity * props.opacity
          paint.blendMode = blendMode

          if late and paint.kind == SolidPaint:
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
  ## Whether the first thing `svg` paints is an opaque, square-cornered
  ## rectangle over all of a `width` x `height` target — a background rect —
  ## so that rendering it overwrites every pixel of the target whatever was
  ## there before. A caller that would clear the target first (FrameOS paints
  ## a scene's background colour before its first node draws) can skip that
  ## pass. Its fill is a colour or a gradient whose every stop is opaque (a
  ## sky, a dial's ground: what a gradient pads its ends with is a stop's
  ## colour, so every pixel is one). Conservative: false whenever it cannot be
  ## sure (any opacity, rounded corners, a rotation, an edge short of the
  ## target's, a gradient with nowhere to go).
  if svg.isNil or svg.elements.len == 0 or width <= 0 or height <= 0:
    return false
  let first = svg.elements[0]
  template props: untyped = first.props # in place, not a copy
  if not props.isRect or not props.display or props.clip.w >= 0:
    return false
  if props.opacity < 1 or props.fillOpacity < 1:
    return false
  if props.fill.len == 0 or props.fill == "none":
    return false
  if props.fill.startsWith("url("):
    let close = props.fill.find(")", 5)
    if close < 0:
      return false
    # One not there has no stops.
    let gradient = svg.gradients.getOrDefault(props.fill[5 ..< close])
    if gradient.stops.len == 0 or (if gradient.kind == RadialGradientPaint: gradient.r <= 0
        else: gradient.x1 == gradient.x2 and gradient.y1 == gradient.y2):
      return false
    for stop in gradient.stops:
      if stop.color.a < 1:
        return false
  else:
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

proc renderOffset*(svg: Svg, target: Image, offset: Mat3, window = rect(0, 0, 0, 0)) {.raises: [PixieError].} =
  ## renderInto with `offset` mapping the image the SVG was parsed for onto
  ## `target` (a translation, for `window` to mean anything): only the
  ## elements that can touch `window` (in the parsed image), when it has an
  ## area. For a drawing that is part of a bigger picture (frameos/ui's
  ## display list: an `<svg>` in a UI).
  svg.renderSvg(target, NormalBlend, offset, window)

proc paintedBounds*(svg: Svg): Rect {.raises: [].} =
  ## The box around the pixels every element can touch, in the parsed image:
  ## the whole image when one cannot be measured; w = 0 when nothing paints.
  if svg.isNil:
    return
  var first = true
  for element in svg.elements:
    if not element.props.display or element.props.opacity <= 0:
      continue
    var b: Rect
    try:
      b = element.paintBounds()
    except PixieError:
      return rect(0, 0, svg.width.float32, svg.height.float32)
    if b.w <= 0 or b.h <= 0:
      continue
    if first:
      result = b
      first = false
    else:
      let
        x = min(result.x, b.x)
        y = min(result.y, b.y)
      result = rect(x, y, max(result.x + result.w, b.x + b.w) - x, max(result.y + result.h, b.y + b.h) - y)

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

proc newImage*(svg: Svg): Image {.raises: [PixieError].} =
  ## Render SVG and return the image.
  result = newImage(svg.width, svg.height)
  svg.renderSvg(result, OverwriteBlend) # Fresh image: overwrite == normal

