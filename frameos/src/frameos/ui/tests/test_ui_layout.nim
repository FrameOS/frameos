import std/[algorithm, json, math, monotimes, os, sequtils, strutils, times, unittest]
import pixie
import pixie/fileformats/svg
import frameos/utils/font # installs the typeface resolver text uses
import frameos/ui/tailwind
import frameos/ui/layout
import frameos/ui/keyboard
import frameos/ui/events
from frameos/events_gen import SceneYieldId
from frameos/utils/memory import waitingTextDrops

# The UI layout: Tailwind classes read, boxes placed the way a browser places
# them for the subset it supports, and the SVG that comes out drawn by pixie.

proc el(tag, classes: string, children: varargs[SvgNode]): SvgNode =
  result = SvgNode(tag: tag)
  if classes.len > 0:
    result.attrs.add(("class", classes))
  for child in children:
    result.children.add child

proc txt(text: string): SvgNode = SvgNode(text: text)

type ListAt = object
  ## A layout's display list as a picture of a size (what parseSvg made of
  ## its SVG): drawn by the list's own rasterizer.
  list: DisplayList
  w, h: int

proc parseSvg(list: DisplayList, w, h: int, reuse = false): ListAt = ListAt(list: list, w: w, h: h)
proc newImage(at: ListAt): Image = at.list.picture(at.w, at.h)
proc coversOpaque(at: ListAt, w, h: int): bool = at.list.coversOpaque(w, h)
proc children(list: DisplayList): seq[ShownNode] =
  ## The list as the SVG nodes the layout drew before (display_list svgOf).
  list.svgOf.children

proc layoutUi(root: SvgNode, width, height: int, input: UiInput, regions: var seq[UiRegion],
    memo: UiMemo): DisplayList =
  ## A layout for an input nothing keeps: a copy of it.
  var copy = input
  layout.layoutUi(root, width, height, copy, regions, memo)

proc fillOf(node: ShownNode): string =
  ## A node's fill as "#rrggbb": the layout gives it as a value (`filled`).
  if not node.filled:
    return node.attr("fill")
  const digits = "0123456789abcdef"
  result = "#"
  for v in [node.fill.r, node.fill.g, node.fill.b]:
    result.add digits[int(v) shr 4]
    result.add digits[int(v) and 15]

proc rects(svg: DisplayList): seq[(int, int, int, int, string)] =
  ## Every background the layout drew: x, y, width, height, fill.
  for node in svg.children:
    if node.tag == "rect":
      result.add((parseInt(node.attr("x")), parseInt(node.attr("y")),
        parseInt(node.attr("width")), parseInt(node.attr("height")), node.fillOf))

proc geom(r: (int, int, int, int, string)): (int, int, int, int) = (r[0], r[1], r[2], r[3])

proc classes(s: string, w = 800'f32, h = 480'f32): (Box, Text) =
  var
    box = initBox()
    text = initText()
  box.applyClasses(text, s, w, h)
  (box, text)

suite "tailwind classes":
  test "spacing, sizes and fractions":
    let (box, _) = classes("p-4 px-2 mt-1 w-1/2 h-[37px] gap-x-3 gap-y-[5px]")
    check box.pad == [16'f32, 8, 16, 8]
    check box.margin[0] == px(4)
    check box.w == Len(kind: lkPct, v: 50)
    check box.h == px(37)
    check box.gapX == 12
    check box.gapY == 5

  test "colours from the palette, with opacity and in brackets":
    let (box, text) = classes("bg-red-500 text-sky-950 border-black/50")
    check box.bg == rgba(0xef, 0x44, 0x44, 255)
    check text.color == rgba(0x08, 0x2f, 0x49, 255)
    check box.borderColor == rgba(0, 0, 0, 128)
    check classes("bg-[#123456]")[0].bg == rgba(0x12, 0x34, 0x56, 255)
    check classes("text-[tomato]")[1].color == rgba(255, 99, 71, 255)

  test "text sizes come with their line height; leading wins":
    let (_, text) = classes("text-2xl font-bold italic uppercase text-center")
    check text.size == 24
    check text.lineHeight == 32
    check text.weight == 700
    check text.italic
    check text.textCase == UpperCase
    check text.align == CenterAlign
    check classes("leading-[1.2] text-xl")[1].leading == 1.2'f32
    check classes("text-[20px]")[1].size == 20

  test "breakpoints and orientation look at the image":
    check classes("p-1 md:p-2", 800, 480)[0].pad[0] == 8
    check classes("p-1 md:p-2", 600, 480)[0].pad[0] == 4
    check classes("p-1 portrait:p-3", 480, 800)[0].pad[0] == 12
    check classes("p-1 hover:p-3")[0].pad[0] == 4

  test "corners, borders, negatives, grids, clamps":
    let (box, text) = classes("rounded-t-lg border-b-2 -mt-2 grid grid-cols-3 col-span-2 line-clamp-2")
    check box.radius == [8'f32, 8, 0, 0]
    check box.border == [0'f32, 0, 2, 0]
    check box.margin[0] == px(-8)
    check box.display == diGrid
    check box.cols == 3
    check box.span == 2
    check text.lines == 2

suite "ui layout":
  test "a row with gaps, and the root fills the image":
    let svg = layoutUi(el("div", "flex gap-2 bg-black",
      el("div", "w-10 h-10 bg-red-500"),
      el("div", "w-10 h-10 bg-green-500"),
      el("div", "w-10 h-10 bg-blue-500")), 200, 100)
    let r = svg.rects
    check r[0] == (0, 0, 200, 100, "#000000")
    check r[1].geom == (0, 0, 40, 40)
    check r[2].geom == (48, 0, 40, 40)
    check r[3].geom == (96, 0, 40, 40)
    check parseSvg(svg, 200, 100).coversOpaque(200, 100)

  test "white space between items is no item":
    let svg = layoutUi(el("div", "flex gap-2 bg-black",
      txt(" "),
      el("div", "w-10 h-10 bg-red-500"), txt(" "),
      el("div", "w-10 h-10 bg-green-500"), txt("\n  "),
      el("div", "w-10 h-10 bg-blue-500")), 200, 100)
    let r = svg.rects
    check r.len == 4
    check r[1].geom == (0, 0, 40, 40)
    check r[2].geom == (48, 0, 40, 40)
    check r[3].geom == (96, 0, 40, 40)

  test "justify, align and grow":
    let r = layoutUi(el("div", "flex justify-between items-center h-full",
      el("div", "w-10 h-10 bg-red-500"),
      el("div", "w-10 h-20 bg-blue-500")), 200, 100).rects
    check r[0].geom == (0, 30, 40, 40)
    check r[1].geom == (160, 10, 40, 80)
    let g = layoutUi(el("div", "flex",
      el("div", "w-20 bg-red-500"),
      el("div", "flex-1 bg-blue-500")), 200, 100).rects
    check g[0].geom == (0, 0, 80, 100)
    check g[1].geom == (80, 0, 120, 100)

  test "flex-1 in a column with no height of its own is its content's size":
    let r = layoutUi(el("div", "", el("div", "flex flex-col gap-2",
      el("div", "flex-1 h-6 bg-red-500"), el("div", "flex-1 bg-red-500", el("div", "h-4")))), 200, 100).rects
    check r[0].geom == (0, 0, 200, 24)
    check r[1].geom == (0, 32, 200, 16)

  test "a column too short keeps its items' content heights and overflows, as min-height: auto does":
    # Three lines of 24 px in 60 px: a browser keeps each item as tall as its
    # text and lets the column overflow. They were squashed to 20 px each, so
    # every line of text overlapped the next item.
    proc column(itemClasses: string, boxClasses = ""): SvgNode =
      el("div", "flex flex-col h-[60px] w-[200px] " & boxClasses,
        el("div", "bg-red-500 " & itemClasses, txt("One")),
        el("div", "bg-green-500 " & itemClasses, txt("Two")),
        el("div", "bg-blue-500 " & itemClasses, txt("Three")))
    let r = layoutUi(column(""), 200, 100).rects
    check r[0].geom == (0, 0, 200, 24)
    check r[1].geom == (0, 24, 200, 24)
    check r[2].geom == (0, 48, 200, 24)
    # min-h-0, or an item that clips, may still be squashed.
    for classes in ["min-h-0", "overflow-hidden", "min-h-[10px]"]:
      let s = layoutUi(column(classes), 200, 100).rects
      check s[0].geom == (0, 0, 200, 20)
      check s[1].geom == (0, 20, 200, 20)
      check s[2].geom == (0, 40, 200, 20)
    # shrink-0 is as before: an item that does not shrink; nor does one with a
    # set size, unless a min-h-* says how far it may.
    let k = layoutUi(column("shrink-0"), 200, 100).rects
    check k[2].geom == (0, 48, 200, 24)
    check layoutUi(column("h-[24px]"), 200, 100).rects[2].geom == (0, 48, 200, 24)
    check layoutUi(column("h-[24px] min-h-0"), 200, 100).rects[2].geom == (0, 40, 200, 20)
    # The same column scrolling: what overflows is what it scrolls by.
    var
      regions: seq[UiRegion]
      input: UiInput
    discard layout.layoutUi(column("", "overflow-y-auto"), 200, 100, input, regions)
    var scroll = -1'f32
    for region in regions:
      if region.scrollY > 0: scroll = region.scrollY
    check scroll == 12

  test "flex-1 items grow from their content, never below it":
    # Two flex-1 items in 100 px, one holding 80 px: 50 each would cut it, so
    # it keeps 80 and the other gets what is left, as a browser shares it.
    let r = layoutUi(el("div", "flex flex-col h-[100px]",
      el("div", "flex-1 bg-red-500", el("div", "h-[80px]")),
      el("div", "flex-1 bg-blue-500", el("div", "h-[10px]"))), 200, 100).rects
    check r[0].geom == (0, 0, 200, 80)
    check r[1].geom == (0, 80, 200, 20)
    let z = layoutUi(el("div", "flex flex-col h-[100px]",
      el("div", "flex-1 min-h-0 bg-red-500", el("div", "h-[80px]")),
      el("div", "flex-1 min-h-0 bg-blue-500", el("div", "h-[10px]"))), 200, 100).rects
    check z[0].geom == (0, 0, 200, 50)
    check z[1].geom == (0, 50, 200, 50)

  test "a row too narrow keeps its items' min-content widths, as min-width: auto does":
    # 80 + 60 px of boxes in 100: they keep their widths and overflow; with
    # min-w-0 they shrink in proportion, 57 and 43.
    proc row(itemClasses: string): seq[(int, int, int, int)] =
      for rect in layoutUi(el("div", "flex w-[100px] h-[20px]",
          el("div", "bg-red-500 " & itemClasses, el("div", "w-[80px] h-[20px]")),
          el("div", "bg-blue-500 " & itemClasses, el("div", "w-[60px] h-[20px]"))), 200, 100).rects:
        result.add rect.geom
    check row("") == @[(0, 0, 80, 20), (80, 0, 60, 20)]
    check row("min-w-0") == @[(0, 0, 57, 20), (57, 0, 43, 20)]
    # A word is not broken to fit a row: beside 100 px that does not shrink,
    # "Wonderful" in the 50 px left keeps its one line, its width its own.
    let t = layoutUi(el("div", "flex items-start w-[150px]",
      el("div", "w-[100px] shrink-0 h-[10px] bg-red-500"),
      el("span", "bg-blue-500", txt("Wonderful"))), 200, 100).rects
    check t[1].geom[1] == 0 and t[1].geom[3] == 24
    check t[1].geom[2] > 50
    let broken = layoutUi(el("div", "flex items-start w-[150px]",
      el("div", "w-[100px] shrink-0 h-[10px] bg-red-500"),
      el("span", "min-w-0 bg-blue-500", txt("Wonderful"))), 200, 100).rects
    check broken[1].geom[2] == 50 and broken[1].geom[3] > 24
    # Words that fit wrap as before: the floor is the longest word, not the line.
    let w = layoutUi(el("div", "flex items-start w-[150px]",
      el("div", "w-[100px] shrink-0 h-[10px] bg-red-500"),
      el("span", "bg-blue-500", txt("a b c d e f g h i j k"))), 200, 100).rects
    check w[1].geom[2] == 50
    # truncate is overflow: hidden: it gives way and cuts, in the row or in a
    # box inside it.
    let cut = layoutUi(el("div", "flex items-start w-[150px]",
      el("div", "w-[100px] shrink-0 h-[10px] bg-red-500"),
      el("span", "truncate bg-blue-500", txt("A long line that does not fit"))), 200, 100).rects
    check cut[1].geom == (100, 0, 50, 24)
    let inside = layoutUi(el("div", "flex items-start w-[150px]",
      el("div", "w-[100px] shrink-0 h-[10px] bg-red-500"),
      el("div", "bg-blue-500", el("div", "truncate", txt("A long line that does not fit")))), 200, 100).rects
    check inside[1].geom == (100, 0, 50, 24)

  test "a truncate text as wide as its box is whole, whatever its alignment":
    # Up next's round card, the UX bench 2026-11-27: "Room 2" in a centred
    # row came out "Roo…" at every other text size, though the row had room.
    # The text was set into a pixel to spare and centred in it: half a pixel
    # in, its glyphs rounded a pixel wider than its box.
    proc glyphs(svg: DisplayList): int =
      for node in svg.children:
        if node.tag == "path": inc result
    for size in 12 .. 24:
      for align in ["", "text-center", "text-right"]:
        let row = layoutUi(el("div", "flex justify-center w-[200px] " & align & " text-[" & $size & "px]",
          el("span", "truncate", txt("Room 2"))), 240, 60)
        check glyphs(row) == 5 # R o o m 2, no ellipsis
    # A text that does not fit is still cut, centred or not.
    for align in ["", "text-center", "text-right"]:
      let cut = layoutUi(el("div", "flex w-[60px] " & align & " text-[20px]",
        el("span", "truncate", txt("A long line that does not fit"))), 240, 60)
      check glyphs(cut) < 10

  test "a block stacks and stretches; padding is inside the size":
    let r = layoutUi(el("div", "w-20 p-2 bg-black",
      el("div", "h-4 bg-red-500"),
      el("div", "h-6 mt-1 bg-blue-500")), 200, 100).rects
    check r[0].geom == (0, 0, 80, 100)
    check r[1].geom == (8, 8, 64, 16)
    check r[2].geom == (8, 28, 64, 24)

  test "a column centers and mx-auto centers":
    let r = layoutUi(el("div", "flex flex-col items-center",
      el("div", "w-10 h-10 bg-red-500")), 200, 100).rects
    check r[0].geom == (80, 0, 40, 40)
    let m = layoutUi(el("div", "",
      el("div", "w-10 h-10 mx-auto bg-red-500")), 200, 100).rects
    check m[0].geom == (80, 0, 40, 40)

  test "a grid and absolute children":
    let r = layoutUi(el("div", "grid grid-cols-2 gap-4 p-4 relative",
      el("div", "h-10 bg-red-500"),
      el("div", "h-12 bg-green-500"),
      el("div", "col-span-2 h-4 bg-blue-500"),
      el("div", "absolute top-2 right-2 w-4 h-4 bg-black")), 200, 100).rects
    check r[0].geom == (16, 16, 76, 40) # its own height in a taller row
    check r[1].geom == (108, 16, 76, 48)
    check r[2].geom == (16, 80, 168, 16)
    check r[3].geom == (176, 8, 16, 16)

  test "a negative inset places an absolute child, as a browser does":
    # A badge over a corner (`-top-1 -right-1`), a box hanging off the left
    # edge (`left-[-40px]`), and one stretched between two negative insets.
    let r = layoutUi(el("div", "relative w-[200px] h-[100px]",
      el("div", "absolute -top-1 -right-1 w-4 h-4 bg-red-500"),
      el("div", "absolute left-[-40px] top-[10px] w-[100px] h-[20px] bg-green-500"),
      el("div", "absolute left-[-10px] right-[-10px] top-[50px] h-[10px] bg-blue-500")), 200, 100).rects
    check r[0].geom == (188, -4, 16, 16)
    check r[1].geom == (-40, 10, 100, 20)
    check r[2].geom == (-10, 50, 220, 10)

  test "a grid sized to its content is as wide as its columns need":
    let r = layoutUi(el("div", "flex items-start",
      el("div", "grid grid-cols-3 gap-2 bg-black",
        el("div", "w-6 h-6 bg-red-500"), el("div", "w-4 h-4 bg-red-500"), el("div", "w-4 h-4 bg-red-500"))), 400, 100).rects
    check r[0].geom == (0, 0, 3 * 24 + 2 * 8, 24)
    # with more cells than one row: rows of three, whatever the room
    var cells: seq[SvgNode]
    for i in 0 ..< 7:
      cells.add el("div", "w-6 h-6 bg-red-500")
    let grid = el("div", "grid grid-cols-3 gap-2 bg-black")
    grid.children = cells
    check layoutUi(el("div", "flex items-start", grid), 400, 200).rects[0].geom ==
      (0, 0, 3 * 24 + 2 * 8, 3 * 24 + 2 * 8)

  test "flex-wrap breaks lines, and a set height spreads them":
    proc third(height: string): (int, int, int, int) =
      layoutUi(el("div", "", el("div", "flex flex-wrap gap-2 w-[100px] " & height,
        el("div", "w-10 h-4 bg-red-500"),
        el("div", "w-10 h-4 bg-red-500"),
        el("div", "w-10 h-4 bg-red-500"))), 200, 100).rects[2].geom
    check third("") == (0, 24, 40, 16)
    check third("h-[80px]") == (0, 44, 40, 16) # two lines of (80 - 8) / 2

  test "text is measured, wrapped, aligned and clamped":
    let one = layoutUi(el("div", "flex items-start",
      el("div", "bg-red-500 text-base", txt("Hello"))), 400, 100)
    let width = one.rects[0][2]
    check width in 30 .. 50 # "Hello" at 16 px in Ubuntu
    check one.rects[0][3] == 24 # one line of text-base
    check layoutUi(el("div", "flex",
      el("div", "bg-red-500", txt("Hello"))), 400, 100).rects[0][3] == 100 # stretched
    proc boxed(classes: string): int =
      layoutUi(el("div", "", el("div", "w-[60px] bg-red-500 " & classes,
        txt("one two three four five"))), 400, 100).rects[0][3]
    check boxed("") > 48 # several lines
    check boxed("line-clamp-2") == 48
    check boxed("truncate") == 24

  test "inline elements flow with the text, items in a row":
    let svg = layoutUi(el("div", "text-black",
      txt("Hi "), el("b", "text-red-500", txt("there")), txt("!")), 400, 100)
    # Text is drawn a glyph at a time (emitGlyphs): the runs, by colour.
    var runs: seq[string]
    var red, struck: int
    var last: ShownNode
    for node in svg.children:
      if node.tag == "path":
        let fill = node.fillOf
        if runs.len == 0 or runs[^1] != fill: runs.add fill
        if fill == "#ef4444": inc red
        # <b>: each glyph filled twice, the second a little to the right
        # (no bold face on an ESP32).
        if not last.isNil and last.path == node.path and node.offset.x > last.offset.x: inc struck
        last = node
    check runs == @["#000000", "#ef4444", "#000000"]
    check red == 10 and struck == 5 # "there", twice

  test "a translucent box over a flat opaque one is drawn as the colour it makes":
    let ui = el("div", "bg-slate-900 p-4", el("div", "w-20 h-20 rounded-xl bg-white/10"),
      el("div", "absolute top-0 left-0 w-10 h-10 bg-white/10"))
    let svg = layoutUi(ui, 200, 200)
    var fills, opacities: seq[string]
    for node in svg.children:
      fills.add node.fillOf
      opacities.add (if node.fill.a < 255: $node.fill.a else: "")
    # The page, the in-flow card pre-blended (opaque), the absolute one as it was.
    check fills.len == 3
    check fills[1] != "#ffffff" and opacities[1] == ""
    check fills[2] == "#ffffff" and opacities[2] != ""
    # And it draws what the blend drew, within a step of rounding.
    let
      got = newImage(parseSvg(svg, 200, 200))
      slate = parseHtmlColor("#0f172a").rgbx
      want = [slate.r.float32 * 0.9 + 25.5, slate.g.float32 * 0.9 + 25.5, slate.b.float32 * 0.9 + 25.5]
    check abs(got[40, 40].r.float32 - want[0]) <= 1.5
    check abs(got[40, 40].g.float32 - want[1]) <= 1.5
    check abs(got[40, 40].b.float32 - want[2]) <= 1.5

  test "text around a value keeps its spaces":
    proc drawn(children: varargs[SvgNode]): Image =
      newImage(parseSvg(layoutUi(el("div", "bg-white text-black", children), 300, 60), 300, 60))
    proc inkRight(image: Image): int =
      result = -1
      for x in countdown(image.width - 1, 0):
        for y in 0 ..< image.height:
          if image[x, y].r < 128:
            return x
    let whole = drawn(txt("42 items")).inkRight
    # `{n} items`: the value and the text after it are two children
    let split = drawn(txt("42"), txt(" items")).inkRight
    let joined = drawn(txt("42"), txt("items")).inkRight
    checkpoint "ink ends at " & $whole & " whole, " & $split & " split, " & $joined & " without the space"
    check abs(split - whole) <= 1
    check joined < whole - 2

  test "a gradient fades to transparent":
    let svg = layoutUi(el("div", "bg-white", el("div", "h-full bg-gradient-to-b from-black to-transparent")), 20, 100)
    let image = newImage(parseSvg(svg, 20, 100))
    check image[10, 1].r < 10        # black at the top
    check image[10, 50].r in 100'u8 .. 160'u8
    check image[10, 98].r > 245      # the white under it at the bottom


  test "a memo keeps the text that did not change, as the same nodes":
    # A card's switch flipped: the count above is set again, the labels that
    # did not change come back as the very nodes (and paths) of the last
    # layout, so pixie's damage sees them unchanged by identity.
    proc panel(on: bool): SvgNode =
      el("div", "flex flex-col gap-2 p-2 bg-slate-900 text-white",
        el("span", "", txt(if on: "1 of 2 on" else: "0 of 2 on")),
        el("div", if on: "p-2 bg-amber-300" else: "p-2 bg-slate-700", el("span", "font-semibold", txt("Lamp"))),
        el("div", "p-2 bg-slate-700", el("span", "", txt("Heating"))))
    proc paths(svg: DisplayList): seq[ShownNode] =
      for node in svg.children:
        if node.tag == "path": result.add node
    let memo = UiMemo()
    var regions: seq[UiRegion]
    let
      first = layoutUi(panel(false), 200, 120, UiInput(), regions, memo)
      second = layoutUi(panel(true), 200, 120, UiInput(), regions, memo)
      a = first.paths
      b = second.paths
    # A glyph a node, spaces none: the count ("0 of 2 on" -> "1 of 2 on", 6
    # glyphs), Lamp twice (bold, 8), Heating (7).
    check a.len == 21 and b.len == 21
    proc texts(list: DisplayList): seq[DlItem] =
      for item in list.items:
        if item.kind == dlText: result.add item
    let (ta, tb) = (first.texts, second.texts)
    check ta.len == 3 and tb.len == 3
    check tb[0] != ta[0]                          # the count: set again
    check tb[1] == ta[1] and tb[2] == ta[2]       # the labels: the same items
    check b[7].path == b[6].path and b[7].offset.x > b[6].offset.x # bold's second strike, kept too
    # What the memo hands back draws what a layout without it draws.
    let
      got = newImage(parseSvg(second, 200, 120))
      want = newImage(parseSvg(layoutUi(panel(true), 200, 120), 200, 120))
    var same = true
    for y in 0 ..< 120:
      for x in 0 ..< 200:
        if got[x, y] != want[x, y]: same = false
    check same

  test "a text that comes back a few layouts later is the same nodes, until memory is short":
    # A switch's status going "On", "Off", "Paused" and back: the text set
    # three layouts ago waits in the memo, and comes back as the very nodes.
    proc status(text: string): SvgNode =
      el("div", "p-2 bg-slate-900 text-white", el("span", "", txt(text)))
    proc glyphs(svg: DisplayList): seq[DlItem] =
      # Its text: one run of glyphs, kept as one item.
      for item in svg.items:
        if item.kind == dlText: result.add item
    let memo = UiMemo()
    var regions: seq[UiRegion]
    let on = layoutUi(status("On"), 200, 60, UiInput(), regions, memo).glyphs
    discard layoutUi(status("Off"), 200, 60, UiInput(), regions, memo)
    discard layoutUi(status("Paused"), 200, 60, UiInput(), regions, memo)
    let back = layoutUi(status("On"), 200, 60, UiInput(), regions, memo).glyphs
    check on.len == 1 and back.len == 1 and back[0] == on[0] and back[0].glyphs.len == 2
    # Memory short (or a scene gone, utils/memory): the waiting texts go.
    discard layoutUi(status("Off"), 200, 60, UiInput(), regions, memo)
    discard layoutUi(status("Paused"), 200, 60, UiInput(), regions, memo)
    inc waitingTextDrops
    let again = layoutUi(status("On"), 200, 60, UiInput(), regions, memo).glyphs
    check again.len == 1 and again[0] != on[0]

  test "a key pressed in a grid lays out that key alone":
    # The Calculator sample's keypad: every label is measured in the room
    # its cell offers and then set in the width it took, and every cell is
    # asked three questions a layout. Kept answers for each and two
    # arrangements per label, a press (the key's active look) neither sets
    # another label in type nor lays another key out (2026-11-24: ~200 memo
    # lookups and every node laid out again, 25 ms of a tap on a SenseCAP).
    proc pad(pressed: int): SvgNode =
      # The sample's shape: a column of rows of keys, each flex-1.
      var keys = el("div", "flex-1 flex flex-col gap-2")
      for r, row in [["C", "±", "%", "÷"], ["7", "8", "9", "×"], ["4", "5", "6", "−"], ["1", "2", "3", "+"]]:
        let line = el("div", "flex-1 flex gap-2")
        for c, label in row:
          line.children.add el("div", (if r * 4 + c == pressed: "bg-neutral-500" else: "bg-neutral-700") &
            " flex-1 rounded-2xl flex items-center justify-center text-3xl", txt(label))
        keys.children.add line
      result = el("div", "flex flex-col gap-3 p-4 bg-black text-white",
        el("div", "flex flex-col items-end justify-end px-3 h-20",
          el("span", "text-lg h-6 text-neutral-500", txt("")),
          el("span", "text-5xl truncate", txt("123"))),
        keys)
    let memo = UiMemo()
    var regions: seq[UiRegion]
    let first = layoutUi(pad(-1), 480, 480, UiInput(), regions, memo)
    discard layoutUi(pad(-1), 480, 480, UiInput(), regions, memo)
    textsSetForTest = 0
    layoutsMadeForTest = 0
    let pressed = layoutUi(pad(4), 480, 480, UiInput(), regions, memo)
    # The pressed key's label is new (its cell was built again): looked up,
    # in its widths. What holds it is laid out again; the fifteen other keys
    # and their labels answer from what they kept. Before: 161 texts looked
    # up or set and 335 layout calls made for this press, 3 and 55 now.
    check textsSetForTest <= 4
    # Its row, its column and the page take the last layout's answers (the
    # relayout boundary): the pressed key and its label alone. 55 before it.
    check layoutsMadeForTest <= 17
    let released = layoutUi(pad(-1), 480, 480, UiInput(), regions, memo)
    proc drawn(svg: DisplayList): Image = newImage(parseSvg(svg, 480, 480))
    let (a, b, c) = (drawn(first), drawn(pressed), drawn(released))
    var pressedDiffers, releasedSame = true
    pressedDiffers = false
    for y in 0 ..< 480:
      for x in 0 ..< 480:
        if a[x, y] != c[x, y]: releasedSame = false
        if a[x, y] != b[x, y]: pressedDiffers = true
    check releasedSame
    check pressedDiffers

  test "the relayout boundary: what did not change size lays out nothing around it, and what did lays out as new":
    # A row of cells in a column of rows (the Calculator's shape), and a
    # label that grows. A cell whose look changed but not its size takes the
    # last layout's place for its row, its column and the page
    # (layout.takesLastAnswers); a label that grows moves what is beside it,
    # exactly as a layout from nothing places it. Every picture is the one a
    # fresh layout draws.
    proc page(lit, grown: int): SvgNode =
      result = el("div", "flex flex-col gap-2 p-2 bg-black text-white")
      for r in 0 ..< 4:
        let row = el("div", "flex gap-2 items-center")
        for c in 0 ..< 4:
          let i = r * 4 + c
          row.children.add el("div", (if i == lit: "bg-green-600" else: "bg-slate-700") &
            " w-16 h-10 rounded flex items-center justify-center", txt($i))
        row.children.add el("span", "text-sm", txt(if r == grown: "a label that grew longer" else: "label"))
        row.children.add el("div", "w-6 h-6 bg-red-500")
        result.children.add row
    proc fresh(svg: DisplayList): Image = newImage(parseSvg(svg, 480, 320))
    proc same(a, b: Image): bool =
      for y in 0 ..< a.height:
        for x in 0 ..< a.width:
          if a[x, y] != b[x, y]: return false
      true
    let memo = UiMemo()
    var regions: seq[UiRegion]
    discard layoutUi(page(-1, -1), 480, 320, UiInput(), regions, memo)
    discard layoutUi(page(-1, -1), 480, 320, UiInput(), regions, memo)
    var steps = @[(5, -1), (6, -1), (6, 2), (6, -1), (-1, 0), (9, 0), (9, -1)]
    for (lit, grown) in steps:
      layoutsMadeForTest = 0
      let kept = layoutUi(page(lit, grown), 480, 320, UiInput(), regions, memo)
      let made = layoutsMadeForTest
      var regionsFresh: seq[UiRegion]
      let anew = layoutUi(page(lit, grown), 480, 320, UiInput(), regionsFresh, UiMemo())
      check same(fresh(kept), fresh(anew))
      check regions == regionsFresh
      if (lit, grown) in [(5, -1), (6, -1)]:
        # One cell lit, another put out (and once a label back to its
        # size): those and their labels, not the 16 cells, rows and page.
        check made <= 12
  test "a text that changed is its changed glyphs, or the text where most of them did":
    # A clock's last digit is that digit's box: a letter set again is the
    # same letter, though its glyph path is another object. A text in another
    # colour, or of other words, is the text's own bounds, measured once for
    # the draw anyway: a box a glyph was as many boxes as it has words, each
    # joined glyph by glyph (14 labels in another colour, 20 ms of an
    # ESP32-S3's frame). (That every frame drawn so is the whole render is
    # the damage fuzzer's to hold: utils/tests/damage_fuzz.nim.)
    proc page(clock, label, color: string): SvgNode =
      el("div", "flex flex-col gap-4 p-4 w-full h-full bg-slate-900 text-white",
        el("span", "text-2xl", txt(clock)),
        el("span", "text-base " & color, txt(label)))
    proc damageOf(a, b: SvgNode): DlDamage =
      let memo = UiMemo()
      var regions: seq[UiRegion]
      let
        before = layoutUi(a, 300, 200, UiInput(), regions, memo)
        changed = layoutUi(b, 300, 200, UiInput(), regions, memo)
      var placedA, placedB: Placed
      before.place(300, 200, placedA)
      changed.place(300, 200, placedB)
      result = diffLists(before, placedA, before.versionsOf, changed, placedB)
    let words = "The quick brown fox jumps over it"
    # One digit: its own box, a few pixels wide.
    let digit = damageOf(page("12:34:56", words, "text-sky-300"), page("12:34:57", words, "text-sky-300"))
    check not digit.full and digit.boxes.len == 1
    check digit.boxes[0].w < 30
    # Another colour: every glyph differs, and the damage is one box, the
    # label's (its words were a box each: the space between two is wider
    # than the pixel around a glyph).
    let colored = damageOf(page("12:34:56", words, "text-sky-300"), page("12:34:56", words, "text-amber-300"))
    check not colored.full and colored.boxes.len == 1
    check colored.boxes[0].w > 200 and colored.boxes[0].h < 40
    # Other words: the two texts, joined where they meet.
    let reworded = damageOf(page("12:34:56", words, "text-sky-300"), page("12:34:56", "Nothing of that is left here", "text-sky-300"))
    check not reworded.full and reworded.boxes.len == 1
    check reworded.boxes[0].w > 200 and reworded.boxes[0].h < 40

  test "a change in a list that scrolls is that row alone":
    # A box that clips is a group of the display list, and a row that changed
    # in one (a to-do list, the switcher's tiles) is that row's items, the
    # rest the same: the damage is the row.
    proc list(done: int): SvgNode =
      result = el("div", "flex flex-col gap-2 p-2 h-full overflow-y-auto bg-slate-900 text-white")
      for i in 0 ..< 12:
        result.children.add el("div", (if i == done: "bg-green-600" else: "bg-slate-700") &
          " p-2 rounded-lg", el("span", "", txt("Item number " & $i)))
    let memo = UiMemo()
    var regions: seq[UiRegion]
    discard layoutUi(list(-1), 300, 300, UiInput(), regions, memo)
    let
      before = layoutUi(list(-1), 300, 300, UiInput(), regions, memo)
      changed = layoutUi(list(3), 300, 300, UiInput(), regions, memo)
    var fresh = 0
    for item in changed.items:
      if item notin before.items: inc fresh
    # The row's box (its label's glyphs are the same run), and the group
    # around it once more: a handful, where the whole list was some 150.
    check fresh <= 3
    var placedA, placedB: Placed
    before.place(300, 300, placedA)
    changed.place(300, 300, placedB)
    let damage = diffLists(before, placedA, before.versionsOf, changed, placedB)
    check not damage.full and damage.boxes.len == 1
    check damage.boxes[0].h < 60
    let
      kept = changed.picture(300, 300)
      whole = layoutUi(list(3), 300, 300).picture(300, 300)
    var same = true
    for y in 0 ..< 300:
      for x in 0 ..< 300:
        if kept[x, y] != whole[x, y]: same = false
    check same

  test "a square box in another colour is repainted in its own pixels, over nothing":
    # On whole pixels a square box touches its pixels and none around them,
    # so those are its damage, and there it hides what is under it: the page
    # behind a box that changed was painted under it first, every pixel of
    # the box twice (and with the pixel counted around it, a box beside it).
    proc page(box: string): SvgNode =
      el("div", "relative w-full h-full bg-slate-900",
        el("div", "absolute top-[30px] w-[100px] h-[60px] " & box))
    proc changedTo(a, b: string): tuple[damage: DlDamage, drawn: int, same: bool] =
      let memo = UiMemo()
      var regions: seq[UiRegion]
      let
        before = layoutUi(page(a), 300, 200, UiInput(), regions, memo)
        changed = layoutUi(page(b), 300, 200, UiInput(), regions, memo)
      var placedA, placedB: Placed
      before.place(300, 200, placedA)
      changed.place(300, 200, placedB)
      result.damage = diffLists(before, placedA, before.versionsOf, changed, placedB)
      let kept = before.picture(300, 200)
      dlItemsDrawnForTest = 0
      for box in result.damage.boxes:
        let r = (x: int(floor(box.x)), y: int(floor(box.y)), w: int(ceil(box.x + box.w)) - int(floor(box.x)),
          h: int(ceil(box.y + box.h)) - int(floor(box.y)))
        changed.renderInto(kept.view(r.x, r.y, r.w, r.h), r.x, r.y, placedB, 300, 200)
      result.drawn = dlItemsDrawnForTest
      let whole = layoutUi(page(b), 300, 200).picture(300, 200)
      result.same = true
      for y in 0 ..< 200:
        for x in 0 ..< 300:
          if kept[x, y] != whole[x, y]: result.same = false
    let onPixels = changedTo("left-[40px] bg-red-500", "left-[40px] bg-sky-500")
    check not onPixels.damage.full and onPixels.damage.boxes == @[rect(40, 30, 100, 60)]
    check onPixels.drawn == 1 # the box: the page is hidden under it
    check onPixels.same
    # A see-through box keeps what is under it.
    let sheer = changedTo("left-[40px] bg-red-500/50", "left-[40px] bg-sky-500/50")
    check sheer.damage.boxes == @[rect(40, 30, 100, 60)]
    check sheer.drawn == 2
    check sheer.same

  test "an <svg> in a UI that changed one element is that element's box":
    # The tree reads an <svg> anew at every render, so it is never the same
    # item: the whole of it was damage, and a chess board drew all its
    # squares again at every render (the E1003's Chess puzzle, 75 ms to 1.2 s
    # a warm render, 2026-12-20). Its elements are compared, as a drawing's.
    proc board(lit: int): SvgNode =
      let drawing = SvgNode(tag: "svg", attrs: @[("width", "240"), ("height", "240"), ("viewBox", "0 0 240 240")])
      for i in 0 ..< 64:
        let (x, y) = (i mod 8 * 30, i div 8 * 30)
        let fill = if i == lit: "#f59e0b" elif (i + i div 8) mod 2 == 0: "#eeeed2" else: "#769656"
        drawing.children.add SvgNode(tag: "rect", attrs: @[("x", $x), ("y", $y), ("width", "30"),
          ("height", "30"), ("fill", fill)])
      # Its background is the <svg>'s first element, not a box's: the list's
      # first paint covers the target only by pixie's answer for the <svg>.
      drawing.children.insert(SvgNode(tag: "rect", attrs: @[("width", "240"), ("height", "240"),
        ("fill", "#1e293b")]), 0)
      el("div", "w-full h-full", drawing)
    let memo = UiMemo()
    var regions: seq[UiRegion]
    let
      before = layoutUi(board(-1), 240, 240, UiInput(), regions, memo)
      changed = layoutUi(board(27), 240, 240, UiInput(), regions, memo)
    var placedA, placedB: Placed
    before.place(240, 240, placedA)
    changed.place(240, 240, placedB)
    keepingParses:
      check changed.coversOpaque(240, 240)
      let damage = diffLists(before, placedA, before.versionsOf, changed, placedB)
      check not damage.full
      var area = 0'f32
      for b in damage.boxes: area += b.w * b.h
      # One square of 30x30 (and its antialiased edge), not the board's 240x240.
      check damage.boxes.len >= 1
      check area < 1600
      # And drawn so, the kept frame is the whole render's.
      let kept = before.picture(240, 240)
      for b in damage.boxes:
        let r = (x: int(floor(b.x)), y: int(floor(b.y)), w: int(ceil(b.x + b.w)) - int(floor(b.x)),
          h: int(ceil(b.y + b.h)) - int(floor(b.y)))
        changed.renderInto(kept.view(r.x, r.y, r.w, r.h), r.x, r.y, placedB, 240, 240)
      let whole = layoutUi(board(27), 240, 240).picture(240, 240)
      var same = true
      for y in 0 ..< 240:
        for x in 0 ..< 240:
          if kept[x, y] != whole[x, y]: same = false
      check same

  test "a text moved up or down is asked a line at a time, with a glyph's own answer":
    # Whether a text draws the same pixels moved (a scroll moves them then)
    # is every glyph's quarter pixel before and after. Moved up or down
    # alone, a line's glyphs share the answer, and one of them is asked:
    # held here to the answer of every glyph asked, over texts as they are
    # laid out and moves of every kind (whole pixels and not, sideways too,
    # scaled, turned, places a hair off a quarter pixel).
    let words = "The quick brown fox jumps over the lazy dog, twice. " &
      "Pack my box with five dozen liquor jugs! 0123456789"
    var regions: seq[UiRegion]
    let list = layoutUi(el("div", "w-full h-full bg-white text-black p-3",
      el("p", "text-base", txt(words & " " & words)),
      el("p", "text-sm font-bold", txt(words)),
      el("p", "text-xs text-center", txt(words))), 260, 400, UiInput(), regions, UiMemo())
    var texts: seq[DlItem]
    for item in list.items:
      if item.kind == dlText and item.glyphs.len > 0: texts.add item
    check texts.len >= 3
    let budget = glyphCacheBudget
    glyphCacheBudget = 128 * 1024
    var
      seed = 12345'u32
      yes, no = 0
    proc next(): uint32 =
      seed = seed * 1664525'u32 + 1013904223'u32
      seed shr 8
    proc pick[T](values: openArray[T]): T = values[int(next() mod uint32(values.len))]
    const
      Fractions = [0'f32, 0, 0, 0.25, 0.5, 0.75, 0.125, 0.1249999, 0.1250001, 0.3749, 0.62501, 1'f32 / 3]
      Scales = [1'f32, 1, 1, 1.25, 1.5, 2, 0.5]
      Steps = [0'f32, 0, 1, -1, 7, -13, 40, 0.5, 0.25, -2.75]
    for round in 0 ..< 4000:
      let
        item = texts[int(next() mod uint32(texts.len))]
        scale = pick(Scales)
        turned = next() mod 23 == 0
        origin = vec2(float32(int(next() mod 600) - 300) + pick(Fractions),
          float32(int(next() mod 2000) - 1000) + pick(Fractions))
        by = vec2((if next() mod 3 == 0: pick(Steps) else: 0'f32), pick(Steps))
      var ma = translate(origin) * scale(vec2(scale, scale))
      if turned:
        ma = ma * rotate(0.1'f32)
      var mb = ma
      mb[2, 0] = ma[2, 0] + by.x
      mb[2, 1] = ma[2, 1] + by.y
      let (got, want) = (item.textMovesForTest(ma, mb), item.textMovesGlyphByGlyph(ma, mb))
      if got != want:
        checkpoint "a text at " & $origin & " scaled " & $scale & " moved by " & $by & ": " & $got &
          ", every glyph asked " & $want
      check got == want
      if want: inc yes else: inc no
    glyphCacheBudget = budget
    # Both answers are there to hold: a move by whole pixels, and one that
    # is not (or a glyph a hair from a quarter pixel's edge).
    check yes > 400 and no > 400

  test "a tree that did not change comes back as the same nodes":
    # React's diff, without its API: the second layout of an equal tree (a
    # new walk of the same JSX) takes every node back, laid out and emitted.
    proc card(name: string, on: bool): SvgNode =
      el("div", if on: "p-2 rounded-xl bg-amber-300" else: "p-2 rounded-xl bg-slate-700",
        el("span", "font-semibold", txt(name)), el("div", "w-4 h-4 rounded-full bg-white"))
    proc panel(on: array[3, bool], extra = false): SvgNode =
      result = el("div", "flex flex-col gap-2 p-2 bg-slate-900 text-white")
      if extra:
        result.children.add el("div", "h-6 bg-red-500")
      for i, name in ["Lamp", "Heating", "Fan"]:
        result.children.add card(name, on[i])
    proc drawn(svg: DisplayList): Image = newImage(parseSvg(svg, 200, 200))
    proc samePicture(a, b: DisplayList): bool =
      let (x, y) = (drawn(a), drawn(b))
      for j in 0 ..< 200:
        for i in 0 ..< 200:
          if x[i, j] != y[i, j]: return false
      true
    let memo = UiMemo()
    var regions: seq[UiRegion]
    let
      first = layoutUi(panel([false, true, false]), 200, 200, UiInput(), regions, memo)
      again = layoutUi(panel([false, true, false]), 200, 200, UiInput(), regions, memo)
    check again.items.len == first.items.len
    var same = 0
    for i in 0 ..< again.items.len:
      if again.items[i] == first.items[i]: inc same
    check same == again.items.len
    # One card changed: its items are new, the others' the same objects.
    let flipped = layoutUi(panel([true, true, false]), 200, 200, UiInput(), regions, memo)
    var kept, fresh: int
    for item in flipped.items:
      if item in again.items: inc kept else: inc fresh
    check fresh > 0 and kept > fresh
    check samePicture(flipped, layoutUi(panel([true, true, false]), 200, 200))
    # A box above them moves the cards down: drawn where they are now.
    let moved = layoutUi(panel([true, true, false], extra = true), 200, 200, UiInput(), regions, memo)
    check samePicture(moved, layoutUi(panel([true, true, false], extra = true), 200, 200))

  test "an unchanged tree is kept once, not once by the layout and once by the app":
    # A map's `<svg>` is a third of a megabyte of path data. The layout keeps
    # the element it was built from when the next render's says the same, so
    # the next render's copy has to go, from the tree the app keeps for the
    # pointer's render too: both stood on a reTerminal E1004 from the second
    # render on (the hardware bench, 2026-11-18).
    proc map(label: string): SvgNode =
      let drawing = SvgNode(tag: "svg", attrs: @[("width", "200"), ("height", "100"), ("viewBox", "0 0 200 100")])
      drawing.children.add SvgNode(tag: "path", attrs: @[("d", "M10 10h180v80h-180z"), ("fill", "#a7d3f5")])
      el("div", "flex flex-col", el("div", "text-sm", txt(label)), drawing)
    let memo = UiMemo()
    var regions: seq[UiRegion]
    let first = map("London")
    discard layoutUi(first, 200, 120, UiInput(), regions, memo)
    check memo.source == first
    # The same again: the first tree is the one laid out, whole.
    let second = map("London")
    discard layoutUi(second, 200, 120, UiInput(), regions, memo)
    check memo.source == first
    # A new label over the same drawing: a new tree, holding the first's
    # drawing in place of its own equal one.
    let third = map("Paris")
    let drawn = layoutUi(third, 200, 120, UiInput(), regions, memo)
    check memo.source == third
    check third.children[1] == first.children[1]
    check third.children[0] != first.children[0]
    proc picture(svg: DisplayList): Image = newImage(parseSvg(svg, 200, 120))
    let (a, b) = (picture(drawn), picture(layoutUi(map("Paris"), 200, 120)))
    var same = true
    for y in 0 ..< 120:
      for x in 0 ..< 200:
        if a[x, y] != b[x, y]: same = false
    check same

  test "the pointer rebuilds only what it changes":
    proc keys(memo: UiMemo, pressed: seq[int]): (DisplayList, seq[UiRegion]) =
      var regions: seq[UiRegion]
      let tree = el("div", "flex gap-2 p-2 bg-black",
        el("div", "w-10 h-10 bg-orange-500 active:bg-orange-300", txt("1")),
        el("div", "w-10 h-10 bg-orange-500 active:bg-orange-300", txt("2")))
      (layoutUi(tree, 120, 60, UiInput(pressed: pressed), regions, memo), regions)
    let memo = UiMemo()
    let (a, regions) = keys(memo, @[])
    let (b, _) = keys(memo, @[regions[1].key])
    check b.items.len == a.items.len
    # [the root's background, key 1's box and label, key 2's]: the pressed
    # key's box is new; the other key comes back as it was.
    check b.items[1] == a.items[1] and b.items[2] == a.items[2]
    check b.items[3] != a.items[3]
    let (c, _) = keys(memo, @[])
    check c.items.len == a.items.len

  test "an icon's currentColor is never written into the app's nodes":
    let icon = el("svg", "w-4 h-4", SvgNode(tag: "path", attrs: @[("d", "M0 0h24v24z"), ("fill", "currentColor")]))
    icon.attrs.add(("viewBox", "0 0 24 24"))
    discard layoutUi(el("div", "flex text-red-500 bg-white", icon), 40, 40)
    check icon.children[0].attr("fill") == "currentColor"

  test "it draws":
    let svg = layoutUi(el("div", "flex items-center justify-center bg-slate-900",
      el("div", "w-10 h-10 rounded-full bg-red-500"),
      el("div", "w-10 h-10 border-4 border-white ml-2")), 120, 60)
    let image = newImage(parseSvg(svg, 120, 60))
    check image[1, 1] == rgbx(0x0f, 0x17, 0x2a, 255)
    check image[36, 30] == rgbx(0xef, 0x44, 0x44, 255) # the circle's middle
    check image[19, 11] == rgbx(0x0f, 0x17, 0x2a, 255) # its corner, rounded off
    check image[65, 30] == rgbx(255, 255, 255, 255)    # the border
    check image[80, 30] == rgbx(0x0f, 0x17, 0x2a, 255) # inside it

proc input(tag, classes: string, attrs: openArray[(string, string)]): SvgNode =
  result = el(tag, classes)
  for attr in attrs:
    result.attrs.add attr

proc viewports(svg: DisplayList): seq[ShownNode] =
  for node in svg.children:
    if node.tag == "svg": result.add node

proc color(image: Image, x, y: int): ColorRGBX = image[x, y]

suite "fields, clipping and scrolling":
  test "overflow classes, focus: and placeholder:":
    check classes("overflow-hidden")[0].overflowX == ovHidden
    check classes("overflow-hidden")[0].overflowY == ovHidden
    check classes("overflow-y-auto")[0].overflowY == ovScroll
    check classes("overflow-y-auto")[0].overflowX == ovVisible
    check classes("overflow-x-scroll overflow-y-clip")[0].overflowX == ovScroll
    check classes("overflow-x-scroll overflow-y-clip")[0].overflowY == ovHidden
    var
      box = initBox()
      text = initText()
    box.applyClasses(text, "bg-white focus:bg-sky-100 placeholder:text-red-500", 100, 100, {usFocus})
    check box.bg == rgba(0xe0, 0xf2, 0xfe, 255)
    check text.color == rgba(0, 0, 0, 255)
    box.applyClasses(text, "placeholder:text-red-500", 100, 100, {usPlaceholder})
    check text.color == rgba(0xef, 0x44, 0x44, 255)

  test "a box that clips draws nothing outside it":
    let svg = layoutUi(el("div", "bg-white",
      el("div", "w-[40px] h-[20px] overflow-hidden", el("div", "w-[80px] h-[60px] bg-red-500"))), 100, 100)
    let image = newImage(parseSvg(svg, 100, 100))
    check image.color(10, 10) == rgbx(0xef, 0x44, 0x44, 255)
    check image.color(60, 10) == rgbx(255, 255, 255, 255) # beside the box
    check image.color(10, 40) == rgbx(255, 255, 255, 255) # below it
    check svg.viewports.len == 1

  test "a text drawn into a window fills the glyphs that can touch it":
    # A window of the picture (a repaint's box, a strip that scrolled in) is a
    # line or two of a long text. Those glyphs are filled and the others are
    # asked nothing but their box, and the window holds what a whole render
    # has there: across lines, down a column of them, at the picture's edges,
    # through a bold text (each glyph filled a second time, a little to the
    # right) and a turned one (which is drawn whole).
    var words = ""
    for i in 0 ..< 160:
      words.add ["Lorem", "ipsum", "dolor", "sit", "amet,", "consectetur", "adipiscing"][i mod 7] & " "
    let list = layoutUi(el("div", "w-full h-full bg-white p-2",
      el("p", "text-[14px] leading-[18px] text-black", txt(words)),
      el("p", "text-[14px] leading-[18px] font-bold text-sky-700", txt("Bold: " & words[0 ..< 200])),
      el("div", "rotate-6 text-[14px] text-red-600", txt("Turned a little, so nothing of it is left out"))),
      300, 700)
    var placed: Placed
    list.place(300, 700, placed)
    # With a device's glyph cache, and every glyph drawn once before: a glyph
    # is blitted from its mask then, the same pixels wherever it lands (its
    # very first draw, before its mask, can be a coverage level off).
    glyphCacheBudget = 256 * 1024
    discard list.picture(300, 700)
    dlGlyphsDrawnForTest = 0
    let whole = list.picture(300, 700)
    let all = dlGlyphsDrawnForTest
    check all > 1000
    for (x, y, w, h, most) in [(0, 100, 300, 12, all div 8), (0, 0, 300, 5, 0), (0, 8, 300, 6, all div 10),
        (130, 40, 9, 400, all div 6), (0, 520, 300, 12, all div 8), (291, 0, 9, 700, all div 10),
        (0, 300, 2, 2, 0), (0, 0, 300, 700, all)]:
      let kept = whole.copy()
      for py in y ..< y + h:
        for px in x ..< x + w:
          kept[px, py] = rgbx(255, 0, 255, 255)
      dlGlyphsDrawnForTest = 0
      list.renderInto(kept.view(x, y, w, h), x, y, placed, 300, 700)
      checkpoint "window " & $x & "," & $y & " " & $w & "x" & $h & ": " & $dlGlyphsDrawnForTest & " of " & $all &
        " glyphs filled"
      check dlGlyphsDrawnForTest <= most
      check (most == 0) == (dlGlyphsDrawnForTest == 0)
      var same = true
      for py in 0 ..< 700:
        for px in 0 ..< 300:
          if kept[px, py] != whole[px, py]:
            same = false
      check same
    glyphCacheBudget = 0
    clearGlyphCache()

  test "a list that scrolls: its height, its regions and what shows":
    proc list(): SvgNode =
      result = el("div", "flex flex-col h-full bg-white")
      result.children.add el("div", "h-[20px] bg-black")
      let rows = el("div", "flex-1 overflow-y-auto")
      for i in 0 ..< 10:
        let row = el("div", if i mod 2 == 0: "h-[40px] bg-red-500" else: "h-[40px] bg-green-500")
        row.attrs.add(("on-click", $i))
        rows.children.add row
      result.children.add rows
    var
      regions: seq[UiRegion]
      state: UiInput
    var svg = layout.layoutUi(list(), 100, 120, state, regions)
    # The list is the 100 px under the header; 400 px of rows, 300 out of sight.
    var box = -1
    for i, r in regions:
      if r.scrollY > 0: box = i
    check box >= 0
    check regions[box].y == 20 and regions[box].h == 100 and regions[box].scrollY == 300
    check regions[box].scrollX == 0
    # Rows below the list's bottom answer nothing; the third shows its top.
    var rows = 0
    for r in regions:
      if r.handlers[ueClick] > 0: inc rows
    check rows == 3
    var image = newImage(parseSvg(svg, 100, 120))
    check image.color(50, 25) == rgbx(0xef, 0x44, 0x44, 255) # row 0
    check image.color(50, 65) == rgbx(0x22, 0xc5, 0x5e, 255) # row 1
    # Scrolled by 50: row 1's lower part at the top, the header untouched.
    state.scrollTo(regions[box].key, 0, 50)
    regions.setLen(0)
    svg = layout.layoutUi(list(), 100, 120, state, regions)
    image = newImage(parseSvg(svg, 100, 120))
    check image.color(50, 10) == rgbx(0, 0, 0, 255)          # the header
    check image.color(50, 25) == rgbx(0x22, 0xc5, 0x5e, 255) # row 1: 40..80, at 10..50
    check image.color(50, 55) == rgbx(0xef, 0x44, 0x44, 255) # row 2 from 50
    var first = -1
    for r in regions:
      if r.handlers[ueClick] > 0 and first < 0:
        first = r.handlers[ueClick] - 1
        check r.y == 20 + 40 - 50 and r.visible[1] == 20 # cut at the list's top
    check first == 1
    # Past the end: kept in range.
    state.scrollTo(regions[box].key, 0, 1000)
    regions.setLen(0)
    discard layout.layoutUi(list(), 100, 120, state, regions)
    check state.scrolled(regions[box].key)[1] == 300

  test "an input shows its value, a placeholder or dots; the focused one a caret":
    let field = input("input", "w-[200px] h-[30px] px-2 text-black bg-white", {"value": "Hello"})
    var
      regions: seq[UiRegion]
      state: UiInput
    let memo = UiMemo()
    discard layout.layoutUi(el("div", "bg-white", field), 240, 60, state, regions, memo)
    check regions.len == 1 and regions[0].field == 1 and memo.fieldText(regions[0].key) == "Hello"
    # Focused, with a tap at its left edge: the caret before the H.
    state.focus = regions[0].key + 1
    state.text = "Hello"
    state.place = true
    state.placeX = 4
    state.placeY = 15
    regions.setLen(0)
    var svg = layout.layoutUi(el("div", "bg-white", field), 240, 60, state, regions)
    check state.caret == 0 and not state.place
    # At the end: the caret after the o, a 1 px bar in the text color.
    state.caret = 5
    regions.setLen(0)
    svg = layout.layoutUi(el("div", "bg-white", field), 240, 60, state, regions)
    let view = svg.viewports[0]
    let caret = view.children[^1]
    check caret.tag == "rect" and caret.attr("width") == "1" and caret.fillOf == "#000000"
    check parseFloat(caret.attr("x")) > 40
    # A placeholder at half the color, dots for a password, both a line tall.
    let empty = input("input", "w-[200px] px-2 text-black", {"value": "", "placeholder": "Name"})
    let image = newImage(parseSvg(layoutUi(el("div", "bg-white", empty), 240, 60), 240, 60))
    var grey = false
    for x in 0 ..< 60:
      for y in 0 ..< 30:
        let c = image[x, y]
        if c.r > 60 and c.r < 200 and c.r == c.g: grey = true
    check grey
    let secret = input("input", "w-[200px] text-black", {"value": "abc", "type": "password"})
    regions.setLen(0)
    discard layout.layoutUi(el("div", "", secret), 240, 60, state, regions, memo)
    check memo.fieldText(regions[0].key) == "abc"

  test "a textarea: Up and Down walk its lines, and it scrolls like a box":
    # Three lines, 24 px each (text-base), in a box two lines tall.
    let area = input("textarea", "w-[200px] h-[40px] text-black bg-white", {"value": "ab\ncd\nef"})
    var
      regions: seq[UiRegion]
      state: UiInput
    discard layout.layoutUi(el("div", "bg-white", area), 240, 60, state, regions)
    check regions.len == 1 and regions[0].field == 2
    check regions[0].scrollY > 0 and regions[0].scrollY < 40 # 72 px of lines, 40 shown
    let key = regions[0].key
    # Focused with the caret before the d (byte 4, line 1): a line up is the
    # same column on line 0 (after the a); up again is the start.
    state.focus = key + 1
    state.text = "ab\ncd\nef"
    state.caret = 4
    state.lineStep = -1
    regions.setLen(0)
    discard layout.layoutUi(el("div", "bg-white", area), 240, 60, state, regions)
    check state.caret == 1 and state.lineStep == 0 and state.goal
    state.lineStep = -1
    regions.setLen(0)
    discard layout.layoutUi(el("div", "bg-white", area), 240, 60, state, regions)
    check state.caret == 0
    # Down keeps the column it set out from: line 1 after the c, line 2
    # after the e, then the end.
    for expected in [4, 7, 8]:
      state.lineStep = 1
      regions.setLen(0)
      discard layout.layoutUi(el("div", "bg-white", area), 240, 60, state, regions)
      check state.caret == expected
    # The caret on the last line scrolled the box to show it ...
    check state.scrolled(key)[1] > 0
    # ... and a scroll by hand stays: a layout nothing asked to reveal keeps
    # the caret out of sight, a line step brings it back.
    state.scrollTo(key, 0, 0)
    regions.setLen(0)
    discard layout.layoutUi(el("div", "bg-white", area), 240, 60, state, regions)
    check state.scrolled(key)[1] == 0
    state.lineStep = -1
    regions.setLen(0)
    discard layout.layoutUi(el("div", "bg-white", area), 240, 60, state, regions)
    check state.caret == 4 and state.scrolled(key)[1] > 0 # line 1 under the end: after the c
    # Let go of the keyboard, it keeps where it was scrolled to (an input
    # shows its text from the start again), and draws its bar.
    state.focus = 0
    state.scrollTo(key, 0, 20)
    regions.setLen(0)
    let svg = layout.layoutUi(el("div", "bg-white", area), 240, 60, state, regions)
    check state.scrolled(key)[1] == 20 and regions[0].scrollY > 0
    var bars = 0
    for node in svg.children:
      if node.tag == "path": inc bars
    check bars == 1
    let line = input("input", "w-[40px] h-[30px] text-black bg-white", {"value": "Hello there"})
    state = UiInput()
    regions.setLen(0)
    discard layout.layoutUi(el("div", "bg-white", line), 240, 60, state, regions)
    state.scrollTo(regions[0].key, 30, 0)
    regions.setLen(0)
    discard layout.layoutUi(el("div", "bg-white", line), 240, 60, state, regions)
    check state.scrolled(regions[0].key)[0] == 0 and regions[0].scrollY == 0

  test "a field's spans color its value; what does not spell it is one run":
    proc colored(value: string): SvgNode =
      result = input("textarea", "w-[200px] h-[40px] text-black bg-white whitespace-nowrap", {"value": value})
      result.children.add el("span", "text-[#ff0000]", txt("let"))
      result.children.add txt(" x  = ")
      result.children.add el("span", "text-[#0000ff]", txt("1"))
    proc inks(svg: DisplayList): (bool, bool) =
      let image = newImage(parseSvg(svg, 240, 60))
      for y in 0 ..< 60:
        for x in 0 ..< 240:
          let c = image[x, y]
          if c.r > 150 and c.g < 80 and c.b < 80: result[0] = true
          if c.b > 150 and c.r < 80 and c.g < 80: result[1] = true
    check inks(layoutUi(el("div", "bg-white", colored("let x  = 1")), 240, 60)) == (true, true)
    # Spans that do not spell the value (an edit the app has not seen): its
    # text in the field's color.
    check inks(layoutUi(el("div", "bg-white", colored("let y = 1")), 240, 60)) == (false, false)
    # Its lines unwrapped: a long one scrolls the field sideways.
    var regions: seq[UiRegion]
    let wide = input("textarea", "w-[100px] text-black whitespace-nowrap overflow-x-auto",
      {"value": "a line far longer than the field is wide\nb"})
    var state: UiInput
    discard layout.layoutUi(el("div", "bg-white", wide), 240, 60, state, regions)
    check regions.len == 1 and regions[0].scrollX > 100 and regions[0].scrollY == 0

  test "a value the app changed keeps the caret on its text, before or after":
    let area = proc(value: string): SvgNode =
      el("div", "bg-white", input("textarea", "w-[200px] h-[40px] text-black", {"value": value}))
    var
      regions: seq[UiRegion]
      state: UiInput
    discard layout.layoutUi(area("b\nc"), 240, 60, state, regions)
    state.focus = regions[0].key + 1
    state.text = "b\nc"
    state.caret = 2 # before the c
    for (value, caret) in [("a\nb\nc", 4), ("a\nb\nc\nd", 4), ("b\nc\nd", 2), ("XYZ", 3), ("", 0)]:
      regions.setLen(0)
      discard layout.layoutUi(area(value), 240, 60, state, regions)
      check state.text == value and state.caret == caret
    # A selection moves with it.
    state.text = "abc"
    state.caret = 3
    state.sel = 2 # "bc"
    regions.setLen(0)
    discard layout.layoutUi(area("x\nabc"), 240, 60, state, regions)
    check state.caret == 5 and state.sel == 4

  test "a textarea taller than the box around it: an edit reveals its caret's line":
    # 20 lines of 24 px (480 px) below 50 px of something else, in 100 px.
    var lines: seq[string]
    for i in 0 ..< 20: lines.add "line " & $i
    let value = lines.join("\n")
    proc page(): SvgNode =
      el("div", "flex flex-col h-[100px] w-[240px] overflow-y-auto bg-white",
        el("div", "shrink-0 h-[50px]"),
        input("textarea", "shrink-0 w-[200px] text-black whitespace-nowrap", {"value": value}))
    var
      regions: seq[UiRegion]
      state: UiInput
    discard layout.layoutUi(page(), 240, 100, state, regions)
    var box, field = -1
    for i, r in regions:
      if r.field == 2: field = i
      elif r.scrollY > 0: box = i
    check field >= 0 and box >= 0
    check regions[field].scrollY == 0 # as tall as its lines: nothing of its own to scroll
    state.focus = regions[field].key + 1
    state.text = value
    state.caret = value.find("line 15")
    state.reveal = true
    let boxKey = regions[box].key
    regions.setLen(0)
    discard layout.layoutUi(page(), 240, 100, state, regions)
    let sy = state.scrolled(boxKey)[1]
    checkpoint "scrolled to " & $sy
    check sy > 50 + 15 * 24 + 24 - 100 - 1 and sy < 50 + 15 * 24 + 1

  test "onScroll hears where a finger or the wheel scrolled a box to":
    let target = uiTarget("scrolled", 5)
    target.input.slow = false
    var heard: seq[(int, float)]
    target.call = proc(handler: int, name: string, event: JsonNode, hit: UiHit) =
      if name == "scroll": heard.add((handler, event{"scrollTop"}.getFloat()))
    proc relayout() =
      let rows = el("div", "h-[100px] w-[100px] overflow-y-auto bg-white", el("div", "h-[400px]"))
      rows.attrs.add(("on-scroll", "4"))
      target.regions.setLen(0)
      discard layout.layoutUi(rows, 100, 100, target.input, target.regions, target.memo)
    relayout()
    check target.regions.len == 1 and target.regions[0].handlers[ueScroll] == 5
    proc at(event: string, y: float32): bool =
      dispatchUiEvent("scrolled", event, %*{"x": 50, "y": y, "pointerId": 1,
        "pointerType": "touch", "buttons": (if event == "pointerUp": 0 else: 1)})
    discard at("pointerDown", 80)
    discard at("pointerMove", 60)
    check heard == @[(4, 20.0)] and not target.inputOnly
    discard at("pointerMove", 30)
    discard at("pointerUp", 30)
    check heard[^1] == (4, 50.0) and heard.len == 2
    relayout()
    check dispatchUiEvent("scrolled", "wheel", %*{"x": 50, "y": 50, "deltaY": 1})
    check heard[^1] == (4, 50.0 + 72.0)
    # A slow panel hears it once, when the finger lifts.
    target.input.slow = true
    heard.setLen(0)
    relayout()
    discard at("pointerDown", 80)
    discard at("pointerMove", 60)
    discard at("pointerMove", 40)
    check heard.len == 0
    discard at("pointerUp", 40)
    check heard == @[(4, 122.0 + 40.0)]
    # A scroll the layout made (a caret brought into sight) is heard with
    # the next event, once.
    target.input.scrollTo(target.regions[0].key, 0, 250)
    discard dispatchUiEvent("scrolled", "uiTimer", newJObject())
    check heard.len == 1
    discard at("pointerDown", 10)
    check heard[^1] == (4, 250.0) and heard.len == 2
    discard at("pointerUp", 10)
    check heard.len == 2

  test "a box let go moving goes on a little and slows to a stop":
    let target = uiTarget("coasting", 5)
    target.input.slow = false
    var heard: seq[float]
    target.call = proc(handler: int, name: string, event: JsonNode, hit: UiHit) =
      if name == "scroll": heard.add(event{"scrollTop"}.getFloat())
    proc relayout() =
      let rows = el("div", "h-[100px] w-[100px] overflow-y-auto bg-white", el("div", "h-[2000px]"))
      rows.attrs.add(("on-scroll", "1"))
      target.regions.setLen(0)
      discard layout.layoutUi(rows, 100, 100, target.input, target.regions, target.memo)
    relayout()
    let key = target.regions[0].key
    proc at(event: string, y: float32, atMs: int64): bool =
      dispatchUiEvent("coasting", event, %*{"x": 50, "y": y, "pointerId": 1, "pointerType": "touch",
        "buttons": (if event == "pointerUp": 0 else: 1), "atMs": atMs})
    proc tick(): bool = dispatchUiEvent("coasting", "uiTimer", newJObject())
    proc drag(base: int64) =
      # Up 10 px every 10 ms, lifted moving: about a pixel a millisecond.
      discard at("pointerDown", 90, base)
      for i in 1 .. 4:
        discard at("pointerMove", 90 - 10 * i.float32, base + 10 * i)
      discard at("pointerUp", 40, base + 50)
    proc nowMs(): int64 = getMonoTime().ticks div 1_000_000
    # A fast panel: the box followed the finger, 40 px past the slop; let go,
    # it goes on by what the box shows at most (100 px), timed from the lift,
    # and the lift's own picture is the glide's first: let go long ago, it is
    # at rest at once.
    drag(nowMs() - 2000)
    check target.input.scrolled(key)[1] == 140 and heard[^1] == 140 and not uiTimersPending()
    # Let go 20 ms ago: the lift's picture is already a step on, about as far
    # as the finger went meanwhile and never farther (it leaves at the
    # finger's speed and slows), so the box does not stand still at the lift.
    drag(nowMs() - 50 - 20)
    let first = target.input.scrolled(key)[1]
    checkpoint "the lift's step: " & $first
    check first > 180 + 15 and first < 180 + 40 and heard[^1] == first and uiTimersPending()
    # On a whole pixel: what the box holds is where the drag had it, to the
    # fraction, so pixie draws it from what it kept.
    check first == round(first)
    # The next picture once a layout drew this one, and then at once.
    check not uiGlideDue() and not tick()
    relayout()
    sleep(5) # the glide is timed in whole ms
    check uiGlideDue() and tick()
    let mid = target.input.scrolled(key)[1]
    check mid > first and mid < 280 and mid == round(mid) and heard[^1] == mid and not uiGlideDue()
    # A finger on it again stops it where it shows.
    let now = nowMs()
    discard at("pointerDown", 50, now)
    discard at("pointerUp", 50, now + 10)
    relayout()
    check not tick() and target.input.scrolled(key)[1] == mid and not uiGlideDue()
    # A finger that stopped before it lifted throws nothing.
    discard at("pointerDown", 90, now - 2000)
    discard at("pointerMove", 60, now - 1990)
    discard at("pointerUp", 60, now - 1500)
    check not uiTimersPending() and target.input.scrolled(key)[1] == mid + 30

  test "on a slow panel a box let go shows where it got to, and no more":
    # E-paper takes a drag whole: nothing moved under the finger, so nothing
    # glides after it either, however fast it went.
    let target = uiTarget("stepping", 5)
    target.input.slow = true
    var heard: seq[float]
    target.call = proc(handler: int, name: string, event: JsonNode, hit: UiHit) =
      if name == "scroll": heard.add(event{"scrollTop"}.getFloat())
    let rows = el("div", "h-[100px] w-[100px] overflow-y-auto bg-white", el("div", "h-[2000px]"))
    rows.attrs.add(("on-scroll", "1"))
    discard layout.layoutUi(rows, 100, 100, target.input, target.regions, target.memo)
    let key = target.regions[0].key
    let base = getMonoTime().ticks div 1_000_000
    proc at(event: string, y: float32, atMs: int64): bool =
      dispatchUiEvent("stepping", event, %*{"x": 50, "y": y, "pointerId": 1, "pointerType": "touch",
        "buttons": (if event == "pointerUp": 0 else: 1), "atMs": base + atMs})
    discard at("pointerDown", 90, 0)
    discard at("pointerMove", 0, 10)
    discard at("pointerMove", -110, 20)
    check heard.len == 0
    check at("pointerUp", -110, 25)
    check target.input.scrolled(key)[1] == 200 and heard == @[200.0]
    check not uiTimersPending()

  test "scrollTop scrolls a box when the app changes it":
    proc page(top: string): SvgNode =
      result = input("div", "h-[100px] w-[100px] overflow-y-auto", {"scroll-top": top})
      result.children.add el("div", "h-[400px]")
    var
      regions: seq[UiRegion]
      state: UiInput
    let memo = UiMemo()
    discard layout.layoutUi(page("50"), 100, 100, state, regions, memo)
    let key = regions[0].key
    check state.scrolled(key) == (0'f32, 50'f32)
    # Scrolled by hand since, the same scrollTop leaves it where it went.
    state.scrollTo(key, 0, 80)
    regions.setLen(0)
    discard layout.layoutUi(page("50"), 100, 100, state, regions, memo)
    check state.scrolled(key) == (0'f32, 80'f32)
    regions.setLen(0)
    discard layout.layoutUi(page("0"), 100, 100, state, regions, memo)
    check state.scrolled(key) == (0'f32, 0'f32)
    regions.setLen(0)
    discard layout.layoutUi(page("9000"), 100, 100, state, regions, memo)
    check state.scrolled(key) == (0'f32, 300'f32) # kept in range

  test "a drag along a way the box under it does not scroll scrolls the box around it":
    let target = uiTarget("nested", 6)
    target.input.slow = false
    target.call = proc(handler: int, name: string, event: JsonNode, hit: UiHit) = discard
    proc relayout() =
      # A page that scrolls down, and in it a row that scrolls sideways.
      let page = el("div", "h-[100px] w-[100px] overflow-y-auto bg-white",
        el("div", "h-[40px] w-[100px] overflow-x-auto", el("div", "h-[40px] w-[300px]")),
        el("div", "h-[300px]"))
      target.regions.setLen(0)
      discard layout.layoutUi(page, 100, 100, target.input, target.regions, target.memo)
    relayout()
    check target.regions.len == 2
    let (outer, inner) = (target.regions[0].key, target.regions[1].key)
    proc at(event: string, x, y: float32): bool =
      dispatchUiEvent("nested", event, %*{"x": x, "y": y, "pointerId": 1,
        "pointerType": "touch", "buttons": (if event == "pointerUp": 0 else: 1)})
    # Down on the row, up the screen: the page scrolls.
    discard at("pointerDown", 50, 30)
    discard at("pointerMove", 50, 10)
    discard at("pointerUp", 50, 10)
    check target.input.scrolled(outer) == (0'f32, 20'f32) and target.input.scrolled(inner) == (0'f32, 0'f32)
    # Sideways on it: the row does.
    relayout()
    discard at("pointerDown", 80, 10)
    discard at("pointerMove", 50, 10)
    discard at("pointerUp", 50, 10)
    check target.input.scrolled(inner) == (30'f32, 0'f32) and target.input.scrolled(outer) == (0'f32, 20'f32)

  test "the on-screen keyboard: under the UI, its keys regions":
    let field = input("input", "w-full h-[30px] bg-white", {"value": ""})
    var
      regions: seq[UiRegion]
      state: UiInput
    discard layout.layoutUi(el("div", "bg-slate-900", field), 480, 480, state, regions)
    state.focus = regions[0].key + 1
    state.keyboard = true
    regions.setLen(0)
    let svg = layout.layoutUi(el("div", "bg-slate-900", field), 480, 480, state, regions)
    let kb = keyboardHeight(480, 480)
    check kb > 150 and kb <= 240
    # Held upright, no key is much taller than wide: the Sticky's 480 x 800 at
    # 1.25x, a row 44 of a pitch of 38 (it was 60).
    check keyboardHeight(384, 640) == 4 * 44 + 3 * 5 + 2 * 7
    check keyboardHeight(800, 480) == kb
    # The UI's page first, over everything, so a key repaints only itself.
    check svg.children[0].tag == "rect" and svg.children[0].attr("height") == "480"
    var keys, letters: int
    for r in regions:
      if r.handlers[ueClick] > KeyBase:
        inc keys
        check r.y >= float32(480 - kb)
        if r.handlers[ueClick] - 1 - KeyBase in ord('a') .. ord('z'): inc letters
    check letters == 26
    check keys > 30
    let image = newImage(parseSvg(svg, 480, 480))
    check image.color(240, 470) != rgbx(0x0f, 0x17, 0x2a, 255)
    # The field gone: nothing has the keyboard.
    regions.setLen(0)
    discard layout.layoutUi(el("div", "bg-slate-900"), 480, 480, state, regions)
    check state.focus == 0 and not state.keyboard

suite "a held key's accents":
  # docs/jsx-ui.md "Fields and the keyboard": a key held shows its accented
  # forms above it, the one nearest the finger's x lit; the finger slides
  # along (at any height near the row) and lifts, or goes far and taps.
  test "the table: which keys have forms, and their capitals by arithmetic":
    check accentCount(ord('a')) == 8 and accentCount(ord('e')) == 7 and accentCount(ord('y')) == 1
    check accentCount(ord('b')) == 0 and accentCount(ord(' ')) == 0 and accentCount(ord(kShift)) == 0
    check accentCount(ord('$')) == 4 and accentCount(ord('"')) == 5 and accentCount(ord('0')) == 1
    check accentText(ord('a'), 0, 0) == "à" and accentText(ord('a'), 4, 0) == "æ" and accentText(ord('a'), 7, 0) == "ā"
    check accentText(ord('a'), 8, 0) == "" and accentText(ord('b'), 0, 0) == ""
    # Latin-1 (æ, ø, ÿ), Latin Extended-A at an even capital (ā, œ, š) and
    # at an odd one (ń, ł, ž); ß and a symbol have no capital.
    check accentText(ord('a'), 4, 1) == "Æ" and accentText(ord('o'), 5, 2) == "Ø" and accentText(ord('y'), 0, 1) == "Ÿ"
    check accentText(ord('a'), 7, 1) == "Ā" and accentText(ord('o'), 4, 1) == "Œ" and accentText(ord('s'), 2, 1) == "Š"
    check accentText(ord('n'), 1, 1) == "Ń" and accentText(ord('l'), 0, 1) == "Ł" and accentText(ord('z'), 0, 1) == "Ž"
    check accentText(ord('s'), 0, 1) == "ß" and accentText(ord('$'), 0, 1) == "€" and accentText(ord('-'), 1, 1) == "—"
    check accentText(ord('i'), 5, 1) == "Ì" and accentText(ord('u'), 4, 1) == "Ū" and accentText(ord('c'), 1, 1) == "Ć"

  proc keyRegion(regions: seq[UiRegion], code: int): UiRegion =
    for r in regions:
      if r.handlers[ueClick] - 1 == KeyBase + code: return r
    doAssert false, "no key " & $code

  proc accentRegions(regions: seq[UiRegion]): seq[UiRegion] =
    ## The held key's forms, first to last (a row may run either way).
    for r in regions:
      if r.handlers[ueClick] - 1 >= AccentBase and r.handlers[ueClick] - 1 < OptionBase: result.add r
    result.sort(proc (a, b: UiRegion): int = cmp(a.handlers[ueClick], b.handlers[ueClick]))

  proc withKeyboard(width, height: int, state: var UiInput, regions: var seq[UiRegion], memo: UiMemo = nil,
      value = ""): DisplayList =
    let field = input("input", "w-full h-[30px] bg-white", {"value": value})
    regions.setLen(0)
    discard layout.layoutUi(el("div", "bg-slate-900", field), width, height, state, regions, memo)
    if state.focus == 0:
      state.focus = regions[0].key + 1
      state.keyboard = true
    regions.setLen(0)
    layout.layoutUi(el("div", "bg-slate-900", field), width, height, state, regions, memo)

  test "the row sits above the held key, its forms keys of the key's size":
    var
      regions: seq[UiRegion]
      state: UiInput
    discard withKeyboard(480, 480, state, regions)
    check accentRegions(regions).len == 0
    let e = keyRegion(regions, ord('u'))
    # Keys with forms take a long press, the others do not.
    check e.handlers[ueLongPress] - 1 == KeyBase + ord('u')
    check keyRegion(regions, ord('b')).handlers[ueLongPress] - 1 == KeyBase + ord('b') # its symbol, ':'
    check keyRegion(regions, ord(',')).handlers[ueLongPress] == 0
    check keyRegion(regions, ord(kShift)).handlers[ueLongPress] == 0
    # Backspace takes one too: held, it erases again and again.
    check keyRegion(regions, ord(kBackspace)).handlers[ueLongPress] - 1 == KeyBase + ord(kBackspace)
    state.accents = ord('u')
    discard withKeyboard(480, 480, state, regions)
    let forms = accentRegions(regions)
    check forms.len == 6 # 7, then û ü ù ú ū
    for i, f in forms:
      check f.handlers[ueClick] - 1 == AccentBase + i
      check abs(f.w - e.w) < 1 and abs(f.h - e.h) < 1
      check f.y + f.h < e.y # above the key ...
      check f.x >= 0 and f.x + f.w <= 480 # ... on the screen
    # Its symbol (7) right over the u, the rest running left, where the room is.
    check abs(forms[0].x + forms[0].w / 2 - (e.x + e.w / 2)) < 2
    check forms[1].x < forms[0].x
    # A letter's row starts right over the key where the screen has room (w:
    # 2, alone), its symbol where the finger is.
    let w = keyRegion(regions, ord('w'))
    state.accents = ord('w')
    discard withKeyboard(480, 480, state, regions)
    let two = accentRegions(regions)
    check two.len == 1 and abs(two[0].x + two[0].w / 2 - (w.x + w.w / 2)) < 2
    # Any other row is centred on its key, as far as the screen allows.
    state.page = kpSymbols
    discard withKeyboard(480, 480, state, regions)
    let dollar = keyRegion(regions, ord('$'))
    state.accents = ord('$')
    discard withKeyboard(480, 480, state, regions)
    let money = accentRegions(regions)
    check money.len == 4
    check abs((money[0].x + money[^1].x + money[^1].w) / 2 - (dollar.x + dollar.w / 2)) < 2
    state.accents = 0
    state.page = kpLetters
    let svg = withKeyboard(480, 480, state, regions)
    # The held key is drawn lit: light where it was dark.
    state.accents = ord('u')
    let held = withKeyboard(480, 480, state, regions)
    let image = newImage(parseSvg(held, 480, 480))
    let c = image.color(int(e.x + 3), int(e.y + e.h - 3))
    check c.r > 200 and c.g > 200
    discard svg
    # The key still there (the keyboard is not replaced by the row).
    check keyRegion(regions, ord('q')).w > 0

  test "at the edge the row stays on the screen, under shift it shows capitals, on a round panel inside the circle":
    var
      regions: seq[UiRegion]
      state: UiInput
    discard withKeyboard(480, 480, state, regions)
    state.accents = ord('a') # the first key of its row
    state.shift = 1
    discard withKeyboard(480, 480, state, regions)
    var forms = accentRegions(regions)
    # The symbol over a, the row on the screen.
    check forms.len == 9 and forms[0].x >= 4 and forms[^1].x + forms[^1].w <= 476
    # The row's keys read as capitals (the layout outlines the text, so ask
    # the tree it was built from).
    var texts: seq[string]
    for key in accentTree(ord('a'), 1, 40, 40, 4, false, kpLetters).children:
      texts.add key.children[0].text
    check texts == @["@", "À", "Á", "Â", "Ä", "Æ", "Ã", "Å", "Ā"] # a symbol has no capital
    # A 240 px round panel: the row stays inside the circle (RoundInset in
    # from the rim), where the screen's corners are not.
    state = UiInput()
    state.round = true
    regions.setLen(0)
    discard withKeyboard(240, 240, state, regions)
    let a = keyRegion(regions, ord('a'))
    state.accents = ord('a')
    discard withKeyboard(240, 240, state, regions)
    forms = accentRegions(regions)
    check forms.len == 9 and forms[0].w <= a.w
    for f in [forms[0], forms[^1]]:
      for (x, y) in [(f.x, f.y), (f.x + f.w, f.y), (f.x, f.y + f.h), (f.x + f.w, f.y + f.h)]:
        check (x - 120) * (x - 120) + (y - 120) * (y - 120) <= 108'f32 * 108
    # The page turned: the key is gone, and so is the row.
    state.page = kpNumbers
    discard withKeyboard(240, 240, state, regions)
    check state.accents == 0 and accentRegions(regions).len == 0

  test "every page's keys stay inside the keyboard, upright, across, small and wide":
    # The number pad's last row was five keys wide in a grid of four: half of
    # its Tab and half of its enter were off a panel held upright.
    for (width, height) in [(480, 800), (240, 296), (800, 480), (480, 480), (1404, 1872), (1872, 1404)]:
      for page in KeyboardPage:
        var
          regions: seq[UiRegion]
          state: UiInput
        state.page = page
        discard withKeyboard(width, height, state, regions)
        var rows: seq[float32]
        for r in regions:
          if r.handlers[ueClick] <= KeyBase + 1 or r.w > width.float32 * 0.9: continue
          checkpoint $page & " at " & $width & "x" & $height & ": " & $r
          check r.x >= 0 and r.x + r.w <= width.float32
          if r.y notin rows: rows.add r.y
        check rows.len == 4
    # The number pad is four by four, every key as wide as the next.
    var
      regions: seq[UiRegion]
      state: UiInput
    state.page = kpNumbers
    discard withKeyboard(480, 800, state, regions)
    for (above, below) in [(ord('1'), ord(kTab)), (ord('2'), ord(',')), (ord('3'), ord('0')), (ord('-'), ord(kEnter))]:
      let a = keyRegion(regions, above)
      let b = keyRegion(regions, below)
      check abs(a.x - b.x) < 1 and abs(a.w - b.w) < 1

  test "a letter's symbol lights first, and the finger's slide walks the row":
    var
      regions: seq[UiRegion]
      state: UiInput
    discard withKeyboard(480, 480, state, regions)
    let e = keyRegion(regions, ord('e'))
    state.accents = ord('e')
    state.accentX = e.x + e.w / 2
    state.accentFrom = state.accentX
    let svg = withKeyboard(480, 480, state, regions)
    let forms = accentRegions(regions)
    # Held still: the symbol, 3.
    check forms.len == 8 and state.accentLit == 0
    let image = newImage(parseSvg(svg, 480, 480))
    let lit = image.color(int(forms[0].x + 3), int(forms[0].y + 3))
    let dim = image.color(int(forms[^1].x + 3), int(forms[^1].y + 3))
    check lit.r > 200 and dim.r < 128
    # Two forms' width to the right: é.
    state.accentX += 2 * (forms[1].x - forms[0].x)
    discard withKeyboard(480, 480, state, regions)
    check state.accentLit == 2
    # Far to the left: the first; far to the right: the last.
    state.accentX = 0
    discard withKeyboard(480, 480, state, regions)
    check state.accentLit == 0
    state.accentX = 479
    discard withKeyboard(480, 480, state, regions)
    check state.accentLit == forms.len - 1
    # At the right edge (p, o) the row runs left: its symbol right over the
    # key, the rest in order toward the room, so the finger slides left
    # through them all.
    let o = keyRegion(regions, ord('o'))
    state.accents = ord('o')
    state.accentX = o.x + o.w / 2
    state.accentFrom = state.accentX
    discard withKeyboard(480, 480, state, regions)
    check state.accentLit == 0
    let oForms = accentRegions(regions)
    check oForms.len == 9
    check abs(oForms[0].x + oForms[0].w / 2 - (o.x + o.w / 2)) < 2 # 9 over the o
    check oForms[1].x < oForms[0].x and oForms[^1].x >= 4
    state.accentX -= 3 * (oForms[0].x - oForms[1].x)
    discard withKeyboard(480, 480, state, regions)
    check state.accentLit == 3
    state.accentX = 0
    discard withKeyboard(480, 480, state, regions)
    check state.accentLit == oForms.len - 1
    # No finger near it: none.
    state.accentX = -1
    discard withKeyboard(480, 480, state, regions)
    check state.accentLit == -1
    # A row with no symbol (the symbols page's $) lights by the finger's x.
    state.page = kpSymbols
    state.accents = 0
    discard withKeyboard(480, 480, state, regions)
    let dollar = keyRegion(regions, ord('$'))
    state.accents = ord('$')
    state.accentX = dollar.x + dollar.w / 2
    discard withKeyboard(480, 480, state, regions)
    check state.accentLit in [1, 2] # the middle of four

  test "the letters carry their symbols, SwiftKey's":
    const L = kpLetters
    check hintOf(ord('q'), L) == "1" and hintOf(ord('p'), L) == "0" and hintOf(ord('a'), L) == "@"
    check hintOf(ord('l'), L) == ")" and hintOf(ord('z'), L) == "_" and hintOf(ord('c'), L) == "\"" and hintOf(ord('m'), L) == "/"
    check hintOf(ord('1'), L) == "" and hintOf(ord(','), L) == "" and hintOf(ord(kShift), L) == ""
    check formCount(ord('a'), L) == 9 and formCount(ord('b'), L) == 1 and formCount(ord(','), L) == 0
    check formCount(ord('$'), kpSymbols) == 4
    check formText(ord('a'), 0, 1, L) == "@" and formText(ord('a'), 1, 1, L) == "À"
    check formText(ord('$'), 0, 0, kpSymbols) == "€" and formText(ord('b'), 1, 0, L) == ""
    # The letters page's full stop holds ! and ?, which that page has no keys
    # for, then its …; its corner shows the !. The symbols page has ! and ?
    # keys, and the number pad's full stop is a decimal point: there it holds
    # the … alone.
    check hintOf(ord('.'), L) == "!" and formCount(ord('.'), L) == 3
    check formText(ord('.'), 0, 1, L) == "!" and formText(ord('.'), 1, 1, L) == "?"
    check formText(ord('.'), 2, 0, L) == "…" and formText(ord('.'), 3, 0, L) == ""
    check hintOf(ord('.'), kpSymbols) == "" and hintOf(ord('.'), kpNumbers) == ""
    check formCount(ord('.'), kpNumbers) == 1 and formText(ord('.'), 0, 0, kpNumbers) == "…"
    # Drawn small in the key's corner: a text node in the key's top right.
    var
      regions: seq[UiRegion]
      state: UiInput
    let svg = withKeyboard(480, 480, state, regions)
    let w = keyRegion(regions, ord('w'))
    let image = newImage(parseSvg(svg, 480, 480))
    var corner, opposite = 0
    for y in int(w.y) + 1 ..< int(w.y + w.h / 4):
      for x in int(w.x + w.w / 2) ..< int(w.x + w.w) - 1:
        if image.color(x, y).r > 110: inc corner
      for x in int(w.x) + 1 ..< int(w.x + w.w / 2):
        if image.color(x, y).r > 110: inc opposite
    checkpoint "corner " & $corner & ", opposite " & $opposite
    check corner > 5 and opposite == 0

  test "held, slid along and lifted; held, lifted far and tapped; tapped away":
    let target = uiTarget("scene", 7)
    target.input.paper = false
    target.input.slow = false
    target.call = proc(handler: int, name: string, event: JsonNode, hit: UiHit) = discard
    proc relayout(): DisplayList =
      # The field shows what was typed, as an app's onChange would make it.
      withKeyboard(480, 480, target.input, target.regions, target.memo, target.input.text)
    discard relayout()
    proc at(r: UiRegion, event: string, pointer = 1, buttons = 0): bool =
      dispatchUiEvent("scene", event, %*{"x": r.x + r.w / 2, "y": r.y + r.h / 2, "pointerId": pointer,
        "pointerType": "touch", "buttons": buttons})
    check uiListens("scene", "longPress")
    check not uiListens("scene", "pointerMove")
    # Hold e: the row comes up while the finger is down, and no tap follows.
    let e = keyRegion(target.regions, ord('e'))
    check at(e, "pointerDown", buttons = 1)
    check at(e, "longPress")
    check target.input.accents == ord('e')
    check uiListens("scene", "pointerMove")
    discard relayout()
    var forms = accentRegions(target.regions)
    check forms.len == 8
    # Held still, its symbol lights (3).
    check target.input.accentLit == 0
    # Slid sideways, on the key's own row and not up onto the forms: the
    # one the slide reaches lights; lifted there, typed.
    proc atXY(x, y: float32, event: string, pointer = 1, buttons = 0): bool =
      dispatchUiEvent("scene", event, %*{"x": x, "y": y, "pointerId": pointer,
        "pointerType": "touch", "buttons": buttons})
    let y = e.y + e.h / 2
    check atXY(forms[2].x + forms[2].w / 2, y, "pointerMove", buttons = 1)
    check target.input.accentX == forms[2].x + forms[2].w / 2
    discard relayout()
    check target.input.accentLit == 2
    check atXY(forms[2].x + forms[2].w / 2 + 2, y, "pointerUp")
    check target.input.text == "é" and target.input.accents == 0
    discard relayout()
    check accentRegions(target.regions).len == 0
    # Hold a, lift on it: its symbol is typed (@). Hold it again and
    # slide far below the row: nothing is lit, and lifted there the row
    # stays; a tap on a form types it.
    var a = keyRegion(target.regions, ord('a'))
    check at(a, "pointerDown", buttons = 1)
    check at(a, "longPress")
    discard relayout()
    check at(a, "pointerUp")
    check target.input.text == "é@" and target.input.accents == 0
    target.input.text = "é"
    target.input.caret = target.input.text.len
    discard relayout()
    a = keyRegion(target.regions, ord('a'))
    check at(a, "pointerDown", buttons = 1)
    check at(a, "longPress")
    discard relayout()
    check atXY(a.x + a.w / 2, 479, "pointerMove", buttons = 1)
    check target.input.accentX < 0
    discard relayout()
    check target.input.accentLit == -1
    discard atXY(a.x + a.w / 2, 479, "pointerUp")
    check target.input.accents == ord('a') and target.input.text == "é"
    discard relayout()
    forms = accentRegions(target.regions)
    check at(forms[4], "tap")
    check target.input.text == "éä" and target.input.accents == 0
    # Hold o, lift on it, then tap q instead: the row goes and q is typed.
    discard relayout()
    let o = keyRegion(target.regions, ord('o'))
    check at(o, "pointerDown", buttons = 1)
    check at(o, "longPress")
    discard atXY(o.x + o.w / 2, 479, "pointerMove", buttons = 1)
    discard atXY(o.x + o.w / 2, 479, "pointerUp")
    discard relayout()
    check accentRegions(target.regions).len == 9
    check at(keyRegion(target.regions, ord('q')), "tap")
    check target.input.text == "éäq" and target.input.accents == 0
    # Hold the full stop, lift on it: its first symbol, !, is typed, and the
    # row held ? and … next to it. Held again and slid one key along: ?.
    discard relayout()
    let stop = keyRegion(target.regions, ord('.'))
    check at(stop, "pointerDown", buttons = 1)
    check at(stop, "longPress")
    discard relayout()
    let stopForms = accentRegions(target.regions)
    check stopForms.len == 3
    check target.input.accentLit == 0
    check at(stop, "pointerUp")
    check target.input.text == "éäq!" and target.input.accents == 0
    discard relayout()
    check at(stop, "pointerDown", buttons = 1)
    check at(stop, "longPress")
    discard relayout()
    let along = stop.x + stop.w / 2 + (stopForms[1].x - stopForms[0].x)
    check atXY(along, stop.y + stop.h / 2, "pointerMove", buttons = 1)
    discard relayout()
    check target.input.accentLit == 1
    check atXY(along, stop.y + stop.h / 2, "pointerUp")
    check target.input.text == "éäq!?" and target.input.accents == 0
    # Hold the comma: nothing comes up. Hold u, then back: the row goes, the keyboard stays.
    discard relayout()
    check not at(keyRegion(target.regions, ord(',')), "longPress")
    check target.input.accents == 0
    check at(keyRegion(target.regions, ord('u')), "longPress")
    check target.input.accents == ord('u')
    check dismissKeyboard("scene", 7)
    check target.input.accents == 0 and target.input.keyboard and target.input.focus > 0
    # On e-paper (slow, and in its look) a slide along the row asks for a
    # refresh too, so the lit form follows the finger, and lifting on a form
    # types it.
    target.input.paper = true
    target.input.slow = true
    discard relayout()
    let s = keyRegion(target.regions, ord('s'))
    check not at(s, "pointerDown", buttons = 1) # no press to show on paper
    check target.input.pressed.len == 0 and target.input.hovered.len == 0
    check at(s, "longPress")
    discard relayout()
    forms = accentRegions(target.regions)
    check at(forms[1], "pointerMove", buttons = 1)
    check at(forms[1], "pointerUp") # # ß ś š
    check target.input.text == "éäq!?ß"
    forgetUiTarget("scene", 7)

suite "the keyboard in time":
  # docs/jsx-ui.md "Fields and the keyboard": a key just typed stays lit a
  # moment once a render shows it; backspace held erases until the finger
  # lifts; the space bar dragged walks the caret.
  proc keyRegion(regions: seq[UiRegion], code: int): UiRegion =
    for r in regions:
      if r.handlers[ueClick] - 1 == KeyBase + code: return r
    doAssert false, "no key " & $code

  proc setup(id: string, text: string): UiTarget =
    result = uiTarget(id, 3)
    let target = result
    target.input.paper = false
    target.input.slow = false
    target.call = proc(handler: int, name: string, event: JsonNode, hit: UiHit) = discard
    let field = input("input", "w-full h-[30px] bg-white", {"value": text})
    discard layout.layoutUi(el("div", "bg-slate-900", field), 480, 480, target.input, target.regions, target.memo)
    target.input.focus = target.regions[0].key + 1
    target.input.keyboard = true
    target.input.text = text
    target.input.caret = text.len

  proc relayout(target: UiTarget) =
    let field = input("input", "w-full h-[30px] bg-white", {"value": target.input.text})
    target.regions.setLen(0)
    discard layout.layoutUi(el("div", "bg-slate-900", field), 480, 480, target.input, target.regions, target.memo)

  proc at(id: string, r: UiRegion, event: string, dx = 0'f32, dy = 0'f32, pointer = 1): bool =
    dispatchUiEvent(id, event, %*{"x": r.x + r.w / 2 + dx, "y": r.y + r.h / 2 + dy, "pointerId": pointer,
      "pointerType": "touch", "buttons": (if event in ["pointerUp", "tap"]: 0 else: 1)})

  test "a key just typed stays lit a moment after a render shows it":
    let id = "timed-flash"
    let target = setup(id, "")
    target.relayout()
    let k = keyRegion(target.regions, ord('k'))
    check not uiTimersPending()
    check at(id, k, "tap")
    check target.input.text == "k" and target.input.flash == ord('k')
    check uiTimersPending() and uiListens(id, "uiTimer")
    # Nothing is due before a render has shown it.
    var now = getMonoTime()
    check not uiTimerDue(id, now + initDuration(seconds = 5))
    target.relayout()
    check target.input.flashDrawn
    # Shown: from now, its time runs.
    check not uiTimerDue(id, now)
    check not uiTimerDue(id, now + initDuration(milliseconds = 100))
    check uiTimerDue(id, now + initDuration(milliseconds = 400))
    # Another scene's timers are not this one's.
    check not uiTimerDue("another-scene", now + initDuration(milliseconds = 400))
    # The scene hears `uiTimer`, and the light goes out.
    sleep(300)
    check dispatchUiEvent(id, "uiTimer", newJObject())
    check target.input.flash == 0 and not uiTimersPending()
    # E-paper: slow, so no light to put out.
    target.input.paper = true
    target.input.slow = true
    target.relayout()
    check at(id, keyRegion(target.regions, ord('j')), "tap")
    check target.input.text == "kj" and target.input.flash == 0
    # A fast e-paper keeps e-paper's look and lights the key as an LCD does:
    # what a change costs is `slow`, never `paper`.
    target.input.slow = false
    target.relayout()
    check at(id, keyRegion(target.regions, ord('k')), "tap")
    check target.input.text == "kjk" and target.input.flash == ord('k')
    forgetUiTarget(id, 3)

  test "the key just typed is drawn as it was while pressed":
    var
      regions: seq[UiRegion]
      state: UiInput
    let field = input("input", "w-full h-[30px] bg-white", {"value": ""})
    discard layout.layoutUi(el("div", "bg-slate-900", field), 480, 480, state, regions)
    state.focus = regions[0].key + 1
    state.keyboard = true
    regions.setLen(0)
    var image = newImage(parseSvg(layout.layoutUi(el("div", "bg-slate-900", field), 480, 480, state, regions), 480, 480))
    let k = keyRegion(regions, ord('k'))
    let before = image.color(int(k.x + 3), int(k.y + 3))
    state.flash = ord('k')
    regions.setLen(0)
    image = newImage(parseSvg(layout.layoutUi(el("div", "bg-slate-900", field), 480, 480, state, regions), 480, 480))
    let after = image.color(int(k.x + 3), int(k.y + 3))
    check after.r.int > before.r.int + 40 # zinc-400 where it was zinc-600
    check state.flashDrawn

  test "backspace held erases until the finger lifts":
    let id = "timed-repeat"
    let target = setup(id, "hello world")
    target.relayout()
    let bs = keyRegion(target.regions, ord(kBackspace))
    check at(id, bs, "pointerDown")
    check at(id, bs, "longPress")
    check target.input.text == "hello worl" # one at the long press
    check uiTimersPending()
    var now = getMonoTime()
    check not uiTimerDue(id, now)
    check uiTimerDue(id, now + initDuration(milliseconds = 150))
    sleep(120)
    check dispatchUiEvent(id, "uiTimer", newJObject())
    check target.input.text == "hello wor"
    sleep(120)
    check dispatchUiEvent(id, "uiTimer", newJObject())
    check target.input.text == "hello wo"
    # Lifted: no more, and no tap after a long press.
    discard at(id, bs, "pointerUp")
    target.relayout()
    sleep(120)
    discard dispatchUiEvent(id, "uiTimer", newJObject())
    check target.input.text == "hello wo"
    # A scene no longer showing lets its held key go.
    check at(id, bs, "pointerDown", pointer = 2)
    check at(id, bs, "longPress", pointer = 2)
    check target.input.text == "hello w"
    discard uiTimerDue("another-scene", getMonoTime())
    sleep(120)
    discard dispatchUiEvent(id, "uiTimer", newJObject())
    check target.input.text == "hello w"
    forgetUiTarget(id, 3)

  test "the space bar dragged walks the caret, and types no space":
    let id = "space-drag"
    let target = setup(id, "abcdef")
    target.relayout()
    let space = keyRegion(target.regions, ord(' '))
    check uiListens(id, "pointerDown")
    check not uiListens(id, "pointerMove")
    check at(id, space, "pointerDown")
    check uiListens(id, "pointerMove")
    # Within the slop: nothing yet.
    check not at(id, space, "pointerMove", dx = -2)
    check target.input.caret == 6
    # Left, three steps of the bar's step (0.45 of its height).
    let step = space.h * 0.45
    check at(id, space, "pointerMove", dx = -3.2 * step)
    check target.input.caret == 3
    # Back right one.
    check at(id, space, "pointerMove", dx = -2.2 * step)
    check target.input.caret == 4
    discard at(id, space, "pointerUp", dx = -2.2 * step)
    # Its tap is swallowed: no space.
    discard at(id, space, "tap", dx = -2.2 * step)
    check target.input.text == "abcdef" and target.input.caret == 4
    # A plain tap on it still types a space, where the caret is.
    target.relayout()
    check at(id, space, "pointerDown")
    discard at(id, space, "pointerUp")
    check at(id, space, "tap")
    check target.input.text == "abcd ef"
    # A thumb landing low on the bar and rolling up onto the letters is a
    # key, not the caret: a drag starts sideways ("banana" came out "ana|b").
    target.relayout()
    check at(id, space, "pointerDown")
    check not at(id, space, "pointerMove", dx = -3, dy = -1.5 * space.h)
    check target.input.caret == 5
    discard at(id, space, "pointerUp", dx = -3, dy = -1.5 * space.h)
    check at(id, space, "tap", dx = -3, dy = -1.5 * space.h)
    check target.input.text.len == 8 and target.input.text.count(' ') == 1 and target.input.caret == 6
    # Sideways first, then up in an <input>: to its start.
    target.relayout()
    check at(id, space, "pointerDown")
    check at(id, space, "pointerMove", dx = -1.2 * step)
    check target.input.caret == 5
    check at(id, space, "pointerMove", dx = -1.2 * step, dy = -1.5 * space.h)
    check target.input.caret == 0
    discard at(id, space, "pointerUp", dx = -1.2 * step, dy = -1.5 * space.h)
    forgetUiTarget(id, 3)

  test "two thumbs a controller took for one finger type both keys":
    # The FT6336U glides its one point from the first thumb to the second
    # when the second lands before the first lifts: the tap comes where the
    # second is, and the first key is typed with it.
    let id = "glide"
    let target = setup(id, "")
    target.relayout()
    let
      a = keyRegion(target.regions, ord('a'))
      s = keyRegion(target.regions, ord('s'))
      f = keyRegion(target.regions, ord('f'))
      x = keyRegion(target.regions, ord('x'))
      space = keyRegion(target.regions, ord(' '))
    proc press(down, up: UiRegion, pause = 0) =
      discard at(id, down, "pointerDown")
      if pause > 0: sleep(pause)
      discard at(id, up, "pointerMove")
      discard at(id, up, "pointerUp")
      discard at(id, up, "tap")
      target.relayout()
    # Three keys sideways, quickly: both, in order.
    press(a, f)
    check target.input.text == "af"
    # One key over: a finger that rolled, the key it lifts on.
    press(a, s)
    check target.input.text == "afs"
    # Up a row: a thumb rolling, the key it lifts on.
    press(x, s)
    check target.input.text == "afss"
    # Slowly: a finger sliding to choose, the key it lifts on.
    press(f, a, pause = 300)
    check target.input.text == "afssa"
    # Onto the space bar sideways: a space alone, never the letter too.
    discard at(id, a, "pointerDown")
    discard at(id, space, "pointerUp", dx = -space.w / 2 + 2)
    discard at(id, space, "tap", dx = -space.w / 2 + 2)
    check target.input.text == "afssa "
    target.relayout()
    # Under shift, the first is the capital and the second is not.
    target.input.shift = 1
    press(a, f)
    check target.input.text == "afssa Af"
    forgetUiTarget(id, 3)

suite "a <select>":
  proc options(count: int): seq[SvgNode] =
    for i in 0 ..< count:
      let option = el("option", "", txt("Network " & $i))
      option.attrs.add(("value", "n" & $i))
      result.add option

  proc select(y, count: int, value = "n0"): SvgNode =
    ## A select 40 px tall, `y` from the top of a 480 x 480 page.
    let box = el("select", "absolute left-[20px] w-[300px] h-[40px] top-[" & $y & "px] bg-zinc-800", options(count))
    box.attrs.add(("value", value))
    box.attrs.add(("on-change", "7"))
    el("div", "w-full h-full bg-black text-white", box)

  proc listOf(root: SvgNode, input: var UiInput): (UiRegion, seq[UiRegion]) =
    ## The list's box and its rows, as the layout placed them.
    var regions: seq[UiRegion]
    discard layout.layoutUi(root, 480, 480, input, regions)
    result[1] = regions.filterIt(it.handlers[ueClick] > OptionBase)
    for r in regions:
      if r.scrollY > 0:
        result[0] = r

  proc opened(y, count: int, value = "n0"): (float32, float32, float32, seq[UiRegion]) =
    ## Opened on the select at `y`: the top and the bottom of what the rows
    ## cover, how far the list can scroll, and the rows.
    var input: UiInput
    var regions: seq[UiRegion]
    let root = select(y, count, value)
    discard layout.layoutUi(root, 480, 480, input, regions)
    let key = regions.filterIt(it.field == 4)[0].key
    input.open = key + 1
    input.fresh = true
    let (box, rows) = root.listOf(input)
    var top = 1e9'f32
    var bottom = -1e9'f32
    for r in rows:
      top = min(top, r.visible[1])
      bottom = max(bottom, r.visible[3])
    (top, bottom, box.scrollY, rows)

  test "closed, it shows what it holds and has a region of its own":
    var input: UiInput
    var regions: seq[UiRegion]
    let svg = layout.layoutUi(select(100, 3, "n1"), 480, 480, input, regions)
    check regions.anyIt(it.field == 4 and it.handlers[ueChange] == 8)
    check svg.children.len > 0

  test "a short list opens below, all of it, with nothing to scroll":
    let (top, bottom, scroll, rows) = opened(100, 3)
    check rows.len == 3
    check top >= 140
    check bottom <= 280
    check scroll == 0

  test "near the bottom it opens above":
    let (top, bottom, _, rows) = opened(420, 3)
    check rows.len == 3
    check bottom <= 420
    check top >= 8

  test "a long list stays on the screen and scrolls":
    let (top, bottom, scroll, _) = opened(100, 60)
    check top >= 140
    check bottom <= 472
    check scroll > 0
    # And above, the same.
    let (above, ending, scrollUp, _) = opened(400, 60)
    check above >= 8
    check ending <= 400
    check scrollUp > 0

  test "it opens with what it holds in sight":
    let (top, bottom, _, rows) = opened(100, 60, "n40")
    let shown = rows.filterIt(it.handlers[ueClick] == OptionBase + 40 + 1)
    check shown.len == 1
    check shown[0].visible[1] >= top
    check shown[0].visible[3] <= bottom

  test "on a very small screen it still fits":
    var input: UiInput
    var regions: seq[UiRegion]
    let box = el("select", "absolute left-[0px] top-[30px] w-[100px] h-[40px]", options(9))
    let root = el("div", "w-full h-full", box)
    discard layout.layoutUi(root, 100, 100, input, regions)
    input.open = regions.filterIt(it.field == 4)[0].key + 1
    regions.setLen(0)
    discard layout.layoutUi(root, 100, 100, input, regions)
    for r in regions.filterIt(it.handlers[ueClick] > OptionBase):
      check r.visible[1] >= 8
      check r.visible[3] <= 92

  test "deep in boxes inside each other it has a key a 32-bit build keeps, and opens":
    # Twelve boxes deep (a theme's bevels in a row of a scrolling page): its key
    # is 31 times its parent's and more each level, which a 32-bit int (the
    # browser's wasm, an ESP32, a 32-bit Pi) wrapped to below zero, and an open
    # select is kept as its key + 1, 0 for none.
    var root = select(100, 3)
    for i in 0 ..< 12:
      root = el("div", "flex flex-1 min-w-0 min-h-0 w-full h-full", root)
    var input: UiInput
    var regions: seq[UiRegion]
    discard layout.layoutUi(root, 480, 480, input, regions)
    for r in regions:
      check r.key >= 0 and r.key < (1 shl 30)
    input.open = regions.filterIt(it.field == 4)[0].key + 1
    input.fresh = true
    let (_, rows) = root.listOf(input)
    check rows.len == 3
    check input.open > 0

  test "with no options there is nothing to open":
    var input: UiInput
    var regions: seq[UiRegion]
    let root = select(100, 0)
    discard layout.layoutUi(root, 480, 480, input, regions)
    input.open = regions.filterIt(it.field == 4)[0].key + 1
    regions.setLen(0)
    discard layout.layoutUi(root, 480, 480, input, regions)
    check input.open == 0
    check regions.anyIt(it.field == 4)

suite "a quick tap's press":
  # docs/jsx-ui.md "Press and hover": on an ESP32 a tap's two ends are often
  # handled in one go behind a busy render, so no render ever drew its
  # `active:` look; it stays with the tap's answer for a moment instead.
  proc button(): SvgNode =
    result = el("div", "w-full h-full bg-white")
    let b = el("div", "w-[100px] h-[50px] bg-orange-500 active:bg-orange-300")
    b.attrs.add(("on-click", "1"))
    result.children.add b

  proc setup(id: string): UiTarget =
    result = uiTarget(id, 4)
    result.input.slow = false
    result.call = proc(handler: int, name: string, event: JsonNode, hit: UiHit) = discard
    result.regions.setLen(0)
    discard layout.layoutUi(button(), 200, 100, result.input, result.regions, result.memo)

  proc tap(id: string, event: string): bool =
    dispatchUiEvent(id, event, %*{"x": 50, "y": 25, "pointerId": 1, "pointerType": "touch",
      "buttons": (if event == "pointerUp": 0 else: 1)})

  test "lifted before a render drew it: it lingers until a render has, then a moment more":
    quickTapLingers = true
    let id = "quick-tap"
    let target = setup(id)
    check tap(id, "pointerDown")
    check target.input.pressed.len == 1 and not target.input.pressedDrawn
    discard tap(id, "pointerUp")
    check target.input.pressed.len == 1 # kept: no render showed it
    check uiTimersPending()
    let now = getMonoTime()
    check not uiTimerDue(id, now) # not before a render draws it
    target.regions.setLen(0)
    discard layout.layoutUi(button(), 200, 100, target.input, target.regions, target.memo)
    check target.input.pressedDrawn
    check not uiTimerDue(id, now)
    check uiTimerDue(id, now + initDuration(milliseconds = 200))
    sleep(200)
    check dispatchUiEvent(id, "uiTimer", newJObject())
    check target.input.pressed.len == 0 and not uiTimersPending()
    forgetUiTarget(id, 4)

  test "drawn before the lift: it goes at the lift, as always":
    quickTapLingers = true
    let id = "slow-tap"
    let target = setup(id)
    check tap(id, "pointerDown")
    target.regions.setLen(0)
    discard layout.layoutUi(button(), 200, 100, target.input, target.regions, target.memo)
    discard tap(id, "pointerUp")
    check target.input.pressed.len == 0 and not uiTimersPending()
    forgetUiTarget(id, 4)

  test "never drawn at all: let go of after a second":
    quickTapLingers = true
    let id = "lost-tap"
    let target = setup(id)
    check tap(id, "pointerDown")
    discard tap(id, "pointerUp")
    check uiTimersPending()
    check not uiTimerDue(id, getMonoTime())
    check uiTimerDue(id, getMonoTime() + initDuration(milliseconds = 1100))
    sleep(1050)
    check dispatchUiEvent(id, "uiTimer", newJObject())
    check target.input.pressed.len == 0 and not uiTimersPending()
    forgetUiTarget(id, 4)

  test "off an ESP32 and on e-paper it does not linger":
    quickTapLingers = false
    let id = "pi-tap"
    var target = setup(id)
    check tap(id, "pointerDown")
    discard tap(id, "pointerUp")
    check target.input.pressed.len == 0 and not uiTimersPending()
    forgetUiTarget(id, 4)
    quickTapLingers = true
    target = setup(id)
    target.input.slow = true
    discard tap(id, "pointerDown")
    discard tap(id, "pointerUp")
    check target.input.pressed.len == 0 and not uiTimersPending()
    forgetUiTarget(id, 4)
    quickTapLingers = false

suite "motion":
  proc box(classes: string): SvgNode =
    el("div", "relative w-full h-full bg-white", el("div", "absolute left-10 top-10 w-10 h-10 bg-red-500 " & classes))
  proc picture(classes: string, input = UiInput(), memo = UiMemo()): Image =
    var regions: seq[UiRegion]
    newImage(parseSvg(layoutUi(box(classes), 200, 120, input, regions, memo), 200, 120))
  proc firstGroup(n: ShownNode): ShownNode =
    if n.tag == "g": return n
    for c in n.children:
      result = firstGroup(c)
      if not result.isNil: return
  proc firstGroup(list: DisplayList): ShownNode = firstGroup(list.svgOf)

  test "translate, scale and rotate move a box about its center":
    let plain = picture("")
    check plain[45, 45] == rgbx(0xef, 0x44, 0x44, 255)
    let moved = picture("translate-x-4 -translate-y-1/2")
    check moved[45, 45] == rgbx(255, 255, 255, 255) # it left x 40..56 ...
    check moved[90, 25] == rgbx(0xef, 0x44, 0x44, 255) # ... for 56..96, and up by half its height
    let grown = picture("scale-150")
    check grown[32, 32] == rgbx(0xef, 0x44, 0x44, 255) # 30..90 about its center 60
    var regions: seq[UiRegion]
    let turned = layoutUi(box("rotate-90"), 200, 120, UiInput(), regions, UiMemo())
    let g = firstGroup(turned)
    check not g.isNil and g.attr("transform").startsWith("matrix(0 1 -1 0 ")

  test "origin-* is the point a box turns and scales about":
    let red = rgbx(0xef, 0x44, 0x44, 255)
    let white = rgbx(255, 255, 255, 255)
    let fromCorner = picture("scale-150 origin-top-left") # 40..100 about 40
    check fromCorner[95, 95] == red and fromCorner[35, 35] == white
    let fromOther = picture("scale-150 origin-bottom-right") # 20..80 about 80
    check fromOther[25, 25] == red and fromOther[85, 85] == white
    let fromTop = picture("scale-150 origin-top") # x 30..90 about 60, y 40..100 about 40
    check fromTop[32, 95] == red and fromTop[60, 35] == white
    let fromCenter = picture("scale-150 origin-center")
    check fromCenter[32, 32] == red

  test "a transition eases from what was shown to its new value, without another tree":
    let memo = UiMemo()
    var regions: seq[UiRegion]
    motionNow = 10
    discard layoutUi(box("opacity-0 transition-opacity duration-1000 ease-linear"), 200, 120, UiInput(), regions, memo)
    check not layoutMotionLive()
    let tree = box("opacity-100 transition-opacity duration-1000 ease-linear")
    discard layoutUi(tree, 200, 120, UiInput(), regions, memo)
    check layoutMotionLive() # began at 10
    motionNow = 10.5
    let half = newImage(parseSvg(layoutUi(tree, 200, 120, UiInput(), regions, memo), 200, 120))
    check layoutMotionLive()
    check half[50, 50].g.int in 150 .. 175 # red over white at half
    motionNow = 11.2
    let done = newImage(parseSvg(layoutUi(tree, 200, 120, UiInput(), regions, memo), 200, 120))
    check not layoutMotionLive()
    check done[50, 50] == rgbx(0xef, 0x44, 0x44, 255)
    # A slow panel draws where it goes at once.
    motionNow = 20
    let paper = UiMemo()
    discard layoutUi(box("opacity-0 transition-opacity duration-1000"), 200, 120, UiInput(slow: true), regions, paper)
    let jumped = newImage(parseSvg(layoutUi(tree, 200, 120, UiInput(slow: true), regions, paper), 200, 120))
    check not layoutMotionLive()
    check jumped[50, 50] == rgbx(0xef, 0x44, 0x44, 255)

  test "an animation runs on the clock from when its node came, and not on a slow panel":
    let memo = UiMemo()
    var regions: seq[UiRegion]
    motionNow = 3
    let tree = box("animate-spin")
    discard layoutUi(tree, 200, 120, UiInput(), regions, memo)
    check layoutMotionLive()
    motionNow = 3.25
    let quarter = firstGroup(layoutUi(tree, 200, 120, UiInput(), regions, memo))
    check not quarter.isNil and quarter.attr("transform").startsWith("matrix(0 1 -1 0 ")
    motionNow = 3.5
    let half = firstGroup(layoutUi(tree, 200, 120, UiInput(), regions, memo))
    check not half.isNil and half.attr("transform").startsWith("matrix(-1 0 0 -1 ")
    discard layoutUi(tree, 200, 120, UiInput(slow: true), regions, UiMemo())
    check not layoutMotionLive()

suite "an embedded scene's size":
  proc yieldIn(root: SvgNode): (int, int, int, int) =
    var regions: seq[UiRegion]
    let memo = UiMemo()
    discard layoutUi(root, 480, 800, UiInput(), regions, memo)
    let holes = memo.seekHoles(UiInput(), yieldReady = true)
    check holes.count == 1
    let hole = holes.items[0]
    (hole.x.int, hole.y.int, hole.w.int, hole.h.int)

  proc slot(classes = ""): SvgNode =
    result = el("Scene", classes)
    result.attrs.add(("id", SceneYieldId))

  test "a <yield /> takes the room a block of a set height leaves, as in a flex column":
    check yieldIn(el("div", "w-full h-full", slot())) == (0, 0, 480, 800)
    check yieldIn(el("div", "w-full h-full", el("div", "h-[50px]"), slot())) == (0, 50, 480, 750)
    check yieldIn(el("div", "flex flex-col w-full h-full", el("div", "h-[50px]"), slot())) == (0, 50, 480, 750)

  test "a size it says is kept, and a block as tall as what it holds has no room to give":
    check yieldIn(el("div", "w-full h-full", slot("h-[100px]"))) == (0, 0, 480, 100)
    check yieldIn(el("div", "w-full h-full", slot("aspect-video"))) == (0, 0, 480, 270)
    check yieldIn(el("div", "w-full h-full", el("div", "w-full", slot()))) == (0, 0, 480, 480)

  test "what a block's other children leave is counted at the height they are placed at":
    # A block places a child at its own height, whatever its flex classes or its least and most say.
    for classes in ["", "flex-1", "basis-[200px]", "min-h-[200px]", "max-h-[20px]"]:
      checkpoint classes
      let header = el("div", classes, el("div", "h-[50px]"))
      check yieldIn(el("div", "w-full h-full", header, slot())) == (0, 50, 480, 750)
    let footer = el("div", "flex-1", el("div", "h-[30px]"))
    check yieldIn(el("div", "w-full h-full", el("div", "h-[50px]"), slot(), footer)) == (0, 50, 480, 720)
