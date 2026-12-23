import std/unittest
import pixie
import pixie/paths
import pixie/fileformats/svg
import frameos/utils/font # installs the typeface resolver text uses
import frameos/ui/layout

# A UI's text is glyph paths (pixie's `glyphPath`: no outline kept), drawn
# from pixie's glyph cache: the picture is the outlines' within a step of
# the cache's sixteen coverage levels, a letter used twice is one mask, and
# with the cache off the same nodes draw from outlines made per fill.

proc el(tag, classes: string, children: varargs[SvgNode]): SvgNode =
  result = SvgNode(tag: tag)
  if classes.len > 0:
    result.attrs.add(("class", classes))
  for child in children:
    result.children.add child

proc txt(text: string): SvgNode = SvgNode(text: text)

proc ui(): SvgNode =
  el("div", "w-full h-full bg-white p-3 flex flex-col gap-2",
    el("div", "text-2xl text-slate-900", txt("Glyphs from the cache")),
    el("div", "text-sm text-slate-600", txt("every letter a kept mask, eeee")),
    el("div", "text-4xl font-bold text-sky-700", txt("21.5°")))

proc draw(canvas: Image, root: SvgNode): DisplayList =
  var input: UiInput
  var regions: seq[UiRegion]
  result = layoutUi(root, canvas.width, canvas.height, input, regions)
  result.renderInto(canvas)

proc glyphNodes(svg: ShownNode): seq[ShownNode] =
  for node in svg.children:
    if not node.path.isNil and node.path.isGlyph:
      result.add node
    result.add node.glyphNodes()

proc glyphNodes(list: DisplayList): seq[ShownNode] = list.svgOf.glyphNodes

proc maxDiff(a, b: Image): int =
  for y in 0 ..< a.height:
    for x in 0 ..< a.width:
      let
        p = a.unsafe[x, y]
        q = b.unsafe[x, y]
      result = max(result, max(abs(p.r.int - q.r.int), max(abs(p.g.int - q.g.int), abs(p.b.int - q.b.int))))

suite "glyph runs":
  test "text is glyph paths, drawn from the glyph cache like its outlines":
    let previous = glyphCacheBudget
    defer:
      glyphCacheBudget = previous
      clearGlyphCache()
    for kind in ["rgbx", "565"]:
      proc make(): Image =
        if kind == "565": newImage565(320, 160) else: newImage(320, 160)
      glyphCacheBudget = 0
      clearGlyphCache()
      let plain = make()
      let svg = plain.draw(ui())
      let glyphs = svg.glyphNodes()
      check glyphs.len > 40
      check glyphCacheEntries() == 0
      glyphCacheBudget = 64 * 1024
      glyphCacheHits = 0
      glyphCacheMisses = 0
      let cached = make()
      discard cached.draw(ui())
      # Glyphs are placed at quarter pixels by the layout, so what differs is
      # the coverage's four bits: half a step of sixteen a fill, twice where
      # the bold line's double strike fills a pixel again, a 565 channel's
      # step on top.
      check maxDiff(plain, cached) <= (if kind == "565": 24 else: 18)
      # "eeee" and the rest: far fewer masks than glyphs drawn, and the
      # bold line's double strike reuses its glyphs' masks.
      check glyphCacheMisses < glyphs.len
      check glyphCacheHits > 0
      check glyphCacheUsedBytes() <= glyphCacheBudget
      let misses = glyphCacheMisses
      let again = make()
      discard again.draw(ui())
      check glyphCacheMisses == misses
      check maxDiff(cached, again) == 0

proc inkBox(image: Image, isInk: proc(p: ColorRGBX): bool): tuple[x0, y0, x1, y1, count: int] =
  result = (image.width, image.height, -1, -1, 0)
  for y in 0 ..< image.height:
    for x in 0 ..< image.width:
      if isInk(image.unsafe[x, y]):
        result.x0 = min(result.x0, x)
        result.y0 = min(result.y0, y)
        result.x1 = max(result.x1, x)
        result.y1 = max(result.y1, y)
        inc result.count

suite "letters with an outline":
  # `stroke-N stroke-<color>`: the letters' outline, the same glyphs filled
  # in its color at whole pixels around each letter, under every fill.
  proc label(classes: string, extra = ""): SvgNode =
    el("div", "w-full h-full bg-[#808080] p-6",
      el("div", "text-[40px] text-white " & classes, txt("Keep at it!" & extra)))

  proc isWhite(p: ColorRGBX): bool = p.r > 200 and p.g > 200 and p.b > 200
  proc isBlack(p: ColorRGBX): bool = p.r < 50 and p.g < 50 and p.b < 50
  proc isSolid(p: ColorRGBX): bool = p.r == 255 and p.g == 255 and p.b == 255

  test "the outline is around the letters, as wide as asked, and under them":
    let plain = newImage(360, 120)
    let plainSvg = plain.draw(label(""))
    let white = plain.inkBox(isWhite)
    let solid = plain.inkBox(isSolid).count
    check solid > 500
    check plain.inkBox(isBlack).count == 0
    for width in [1, 2, 4]:
      let image = newImage(360, 120)
      let svg = image.draw(label("stroke-" & $width & " stroke-black"))
      # The letters are where they were, whole: no outline is over a fill
      # (their rim is blended with the outline now, their inside as it was).
      let letters = image.inkBox(isWhite)
      check (letters.x0, letters.y0, letters.x1, letters.y1) == (white.x0, white.y0, white.x1, white.y1)
      check image.inkBox(isSolid).count == solid
      # The outline reaches the asked width past them on every side, no further.
      let ink = image.inkBox(isBlack)
      check ink.count > 0
      check white.x0 - ink.x0 in width - 1 .. width + 1
      check ink.x1 - white.x1 in width - 1 .. width + 1
      check white.y0 - ink.y0 in width - 1 .. width + 1
      check ink.y1 - white.y1 in width - 1 .. width + 1
      # One node under each letter for its line, whatever the width.

      check svg.glyphNodes().len == plainSvg.glyphNodes().len * 2

  test "a width or a color alone draws none, and a bracketed pair does":
    let plain = newImage(360, 120)
    discard plain.draw(label(""))
    for classes in ["stroke-2", "stroke-black", "stroke-0 stroke-black", "stroke-2 stroke-transparent"]:
      let image = newImage(360, 120)
      discard image.draw(label(classes))
      check maxDiff(image, plain) == 0
    let image = newImage(360, 120)
    discard image.draw(label("stroke-[3px] stroke-[#ff0000]"))
    check image.inkBox(proc(p: ColorRGBX): bool = p.r > 200 and p.g < 60 and p.b < 60).count > 200

  test "it is inherited, and underlined text has it too":
    let inherited = newImage(360, 120)
    discard inherited.draw(el("div", "w-full h-full bg-[#808080] p-6 stroke-2 stroke-black",
      el("div", "text-[40px] text-white", txt("Keep at it!"))))
    let own = newImage(360, 120)
    discard own.draw(label("stroke-2 stroke-black"))
    check maxDiff(inherited, own) == 0
    let underlined = newImage(360, 120)
    discard underlined.draw(label("underline stroke-2 stroke-black"))
    let ink = underlined.inkBox(isBlack)
    check ink.count > own.inkBox(isBlack).count
