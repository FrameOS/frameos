import pixie, pixie/fileformats/svg

# parseSvg with `previous`: a caller that makes each frame's tree with the
# nodes that did not change (frameos's JSX reader) has those parsed into the
# elements they were. What that must never change is the picture: every
# parse taken from one before draws what a parse from nothing draws, and
# finds the same damage against the frame before.

proc el(tag: string, attrs: seq[(string, string)], children: seq[SvgNode] = @[]): SvgNode =
  SvgNode(tag: tag, attrs: attrs, children: children)

proc root(children: seq[SvgNode]): SvgNode =
  el("svg", @[("width", "100"), ("height", "80"), ("viewBox", "0 0 100 80")], children)

proc drawn(svg: Svg): Image =
  # Every fill rasterized afresh: a path drawn again is blended from the
  # coverage it kept, a quarter pixel off at most, which is not what is
  # compared here.
  clearCoverageCache()
  result = newImage(100, 80)
  svg.renderInto(result)

proc same(a, b: Image): bool =
  if a.width != b.width or a.height != b.height:
    return false
  for y in 0 ..< a.height:
    for x in 0 ..< a.width:
      if a[x, y] != b[x, y]:
        return false
  true

proc ramp(id, x2: string): SvgNode =
  el("linearGradient", @[("id", id), ("gradientUnits", "userSpaceOnUse"), ("x1", "0"), ("y1", "0"),
    ("x2", x2), ("y2", "0")], @[el("stop", @[("offset", "0"), ("stop-color", "#000")]),
    el("stop", @[("offset", "1"), ("stop-color", "#fff")])])

let
  background = el("rect", @[("width", "100"), ("height", "80"), ("fill", "#fff")])
  dot1 = el("circle", @[("cx", "60"), ("cy", "20"), ("r", "8")])
  dot2 = el("circle", @[("cx", "80"), ("cy", "20"), ("r", "8")])
  arrow = el("path", @[("d", "M0 0L20 0L10 15Z"), ("fill", "#2a2")])
  bar = el("rect", @[("x", "50"), ("y", "60"), ("width", "40"), ("height", "10"), ("fill", "url(#r)")])
var cells: seq[SvgNode]
for i in 0 ..< 20:
  cells.add el("rect", @[("x", $(5 + (i mod 5) * 8)), ("y", $(5 + (i div 5) * 8)), ("width", "6"),
    ("height", "6"), ("fill", "#36c")])

proc frame(dots, arrowX, rampEnd: string, lit: int): SvgNode =
  ## A frame of the drawing: the same node objects for what it shares with
  ## the others, new ones for what changed.
  var row = cells
  if lit >= 0:
    row[lit] = el("rect", @[("x", $(5 + (lit mod 5) * 8)), ("y", $(5 + (lit div 5) * 8)), ("width", "6"),
      ("height", "6"), ("fill", "#c33")])
  root(@[background, el("g", @[], row), el("defs", @[], @[ramp("r", rampEnd)]), bar,
    el("g", @[("fill", dots)], @[dot1, dot2]),
    el("g", @[("transform", "translate(" & arrowX & " 40)")], @[arrow])])

block:
  let frames = [frame("#000", "5", "90", -1), frame("#000", "5", "90", 3), frame("#f00", "5", "90", 3),
    frame("#f00", "12", "90", 3), frame("#f00", "12", "70", 7), frame("#f00", "12", "70", 7)]
  var before = parseSvg(frames[0], 100, 80, spans = true)
  doAssert same(before.drawn, parseSvg(frames[0], 100, 80).drawn)
  for i in 1 .. frames.high:
    let
      taken = parseSvg(frames[i], 100, 80, spans = true, previous = before)
      fresh = parseSvg(frames[i], 100, 80)
    # The same picture, and the same damage against the frame before.
    doAssert same(taken.drawn, fresh.drawn), "frame " & $i
    let
      found = damageRects(before, taken, 100, 80, 8)
      wanted = damageRects(before, fresh, 100, 80, 8)
    doAssert found == wanted, "frame " & $i & ": " & $found & " against " & $wanted
    before = taken
  when defined(testing):
    # And they were taken: each frame shares most of its nodes with the last.
    doAssert svgNodesTakenForTest >= 5 * 20, $svgNodesTakenForTest
  # The last frame says what the one before said: nothing to repaint.
  doAssert damageRects(parseSvg(frames[4], 100, 80), before, 100, 80).rects.len == 0

block:
  # A group that holds the gradient its children are filled with is parsed
  # every time: the gradient is the document's, and a parse taken from one
  # before would leave the document without it.
  let
    holder = el("g", @[], @[el("defs", @[], @[ramp("h", "100")]),
      el("rect", @[("width", "100"), ("height", "80"), ("fill", "url(#h)")])])
    first = parseSvg(root(@[holder]), 100, 80, spans = true)
    second = parseSvg(root(@[holder]), 100, 80, spans = true, previous = first)
  doAssert same(second.drawn, parseSvg(root(@[holder]), 100, 80).drawn)
  doAssert second.coversOpaque(100, 80)

block:
  # Another size is another context: nothing taken, the picture as from nothing.
  let
    tree = frame("#000", "5", "90", -1)
    small = parseSvg(tree, 100, 80, spans = true)
    big = parseSvg(tree, 200, 160, spans = true, previous = small)
    wanted = newImage(200, 160)
  clearCoverageCache()
  parseSvg(tree, 200, 160).renderInto(wanted)
  clearCoverageCache()
  let got = newImage(200, 160)
  big.renderInto(got)
  doAssert same(got, wanted)

block:
  # A group that moves (the DVD logo: a transform of fractions and a scale,
  # a group of paths in it): its shapes are the elements they were under
  # the new transform, made as a parse from nothing makes it, and draw what
  # such a parse draws, with the same damage.
  let
    letters = el("path", @[("d", "M2 2C10 0 14 6 12 12L4 14Z")])
    disc = el("path", @[("d", "M0 16C6 14 14 14 20 16C14 19 6 19 0 16Z")])
    shine = el("rect", @[("x", "3"), ("y", "3"), ("width", "4"), ("height", "2"), ("fill", "#fff"),
      ("transform", "rotate(10 5 4)")])
    mark = el("g", @[("fill", "#38f"), ("fill-rule", "evenodd")], @[letters, disc, shine])
  proc place(x, y: float): SvgNode =
    root(@[background, el("g", @[("transform", "translate(" & $x & " " & $y & ") scale(1.25)")], @[mark])])
  var before = parseSvg(place(3.3, 4.1), 100, 80, spans = true)
  when defined(testing):
    svgNodesMovedForTest = 0
  for i in 1 .. 12:
    let
      tree = place(3.3 + i.float * 3.7, 4.1 + i.float * 2.35)
      taken = parseSvg(tree, 100, 80, spans = true, previous = before)
      fresh = parseSvg(tree, 100, 80)
    doAssert same(taken.drawn, fresh.drawn), "moved frame " & $i
    let
      found = damageRects(before, taken, 100, 80, 8)
      wanted = damageRects(before, fresh, 100, 80, 8)
    doAssert found == wanted, "moved frame " & $i & ": " & $found & " against " & $wanted
    before = taken
  when defined(testing):
    doAssert svgNodesMovedForTest == 3 * 12, $svgNodesMovedForTest

echo "svg previous ok"
