## Tailwind class names, read into the styles the UI layout uses
## (`frameos/ui/layout.nim`, `docs/jsx-ui.md`).
##
## A subset of Tailwind CSS 3: flexbox and grid, sizing, spacing, positions,
## colors from its palette, borders, corners, opacity, gradients and text.
## Lengths are pixels of the image the tree is drawn into: `p-2` is 8 px, as
## in a browser at the default 16 px rem. The `sm:` .. `2xl:` breakpoints and
## `portrait:` / `landscape:` test that image's size. A class this does not
## know draws nothing, as an unknown class does in a browser.
##
## **The reader is C** (fos_style.c, one file every host compiles;
## docs/greenfield.md step 5.5): a new class is a row of its table, or a case
## of `apply_class` where one field and one value will not do. This module has
## the structs as the layout knows them and the two questions the C asks back:
## a CSS color and a font's name.

import std/[macros, strutils]
import pixie
from frameos/cursor_shape import CursorEdges, csNone, csPointer, cursorCode

const uiDir = currentSourcePath().rsplit({'/', '\\'}, 1)[0]
{.passC: "-I" & uiDir.}
{.emit: "/*INCLUDESECTION*/\n#include \"fos_style.h\"\n".} # for `sameInC`, also where nothing here is called
{.compile: "fos_style.c".} # the firmware's CMake has it of its own (components/frameos_nim)

type
  LenKind* = enum
    lkAuto, lkPx, lkPct

  Len* = object
    kind*: LenKind
    v*: float32

  Display* = enum
    diBlock, diFlex, diGrid, diNone

  Align* = enum
    alAuto, alStart, alCenter, alEnd, alStretch

  Justify* = enum
    juStart, juCenter, juEnd, juBetween, juAround, juEvenly

  Fit* = enum
    fitFill, fitContain, fitCover

  Overflow* = enum
    ## What a box does with what does not fit in it: shows it, clips it at
    ## its padding box, or clips it and scrolls (`overflow-auto`, `-scroll`).
    ovVisible, ovHidden, ovScroll

  Box* = object
    ## What an element's classes say about its own box. Not inherited.
    display*: Display
    col*: bool          ## flex-col; a block lays its children out as a column
    wrap*, absolute*: bool
    items*, self*: Align
    justify*: Justify
    grow*, shrink*: float32
    basis*, w*, h*, minW*, minH*, maxW*, maxH*: Len
    pad*: array[4, float32] ## top, right, bottom, left
    margin*: array[4, Len]
    inset*: array[4, Len]
    gapX*, gapY*: float32
    bg*: ColorRGBA
    gradient*: int      ## 0 none, else 1..8: t, tr, r, br, b, bl, l, tl
    gradFrom*, gradVia*, gradTo*: ColorRGBA
    hasVia*, hasTo*: bool
    border*: array[4, float32]
    borderColor*: ColorRGBA
    radius*: array[4, float32] ## top-left, top-right, bottom-right, bottom-left
    opacity*: float32
    cols*, span*: int
    aspect*: float32
    fit*: Fit
    overflowX*, overflowY*: Overflow
    # `cursor-*`: the mouse cursor over it (cursor_shape.nim `cursorCode`,
    # or `CursorEdges` for `cursor-resize`, `cursorBand` wide at its edges).
    cursor*: uint8
    cursorBand*: float32

  Moves* = object
    ## Motion (docs/jsx-ui.md "Motion"): a transform about its center, which
    ## of its values ease into a new one and how, and what it does by itself.
    ## Apart from the box, which every node of a UI keeps: few have any.
    translate*: array[2, Len] ## x, y: px, or % of its own size
    scale*: array[2, float32] ## x, y: 1 none
    rotate*: float32          ## degrees, clockwise
    transition*: uint8        ## TransitionOpacity, TransitionTransform, TransitionColors bits
    ease*: uint8              ## EaseDefault ...
    animate*: uint8           ## AnimateNone ...
    any*: uint8               ## a transform, transition or animate class set something
    duration*, delay*: uint16 ## ms
    origin*: array[2, uint8]  ## where it turns and scales about: x, y, % of its size

  Text* = object
    ## The text style. Inherited: a child starts from its parent's.
    color*: ColorRGBA
    size*: float32
    lineHeight*: float32 ## px, from the `text-*` size
    leading*: float32    ## `leading-*`, which wins over it: < 0 unset
    leadingPx*: bool     ## leading is px, else a multiple of the size
    weight*: int
    italic*, underline*, strike*, nowrap*: bool
    align*: HorizontalAlignment
    textCase*: TextCase
    family*: int         ## fontFamilies index: 0 the default face
    lines*: int          ## line-clamp / truncate: 0 is no clamp
    stroke*: float32     ## `stroke-N`: an outline around the letters, px
    strokeColor*: ColorRGBA ## `stroke-<color>`: its color; none without one

  UiState* = enum
    ## What the pointer is doing to an element, for its `hover:`, `active:`
    ## and `group-hover:` classes; a field that has the keyboard (`focus:`),
    ## and a field's placeholder text (`placeholder:`).
    usHover, usActive, usGroupHover, usFocus, usPlaceholder

  ClassFlag* = enum
    cfPointer ## hover:, active:, focus: or group: the pointer or a focus changes it
    cfHover   ## hover: of its own, not group-hover:
    cfActive
    cfGroup   ## the class `group`

var fontFamilies* {.threadvar.}: seq[string]
  ## Names for Text.family: the default face, the generic families, and the
  ## ones `font-[Name]` asked for (at most 128: the Fonts sample names every
  ## font on the frame, and a face read where it lies costs next to nothing).
  ## Per thread, as layouts are.

macro sameInC(T: typed, inC: static string): untyped =
  ## C's own word that `T` is the struct `inC`, every field where it is there
  ## (`minW` is `min_w`).
  result = newStmtList()
  var claims = @[("sizeof(", ") == sizeof(" & inC & ")")]
  for field in T.getImpl[2][2]:
    for i in 0 ..< field.len - 2:
      let name = field[i].basename.strVal
      var snake = ""
      for ch in name:
        if ch in {'A' .. 'Z'}: snake.add '_'
        snake.add ch.toLowerAscii
      claims.add(("offsetof(", ", " & name & ") == offsetof(" & inC & ", " & snake & ")"))
  for (left, right) in claims:
    result.add nnkPragma.newTree(nnkExprColonExpr.newTree(ident"emit", nnkBracket.newTree(
      newLit("_Static_assert(" & left), T,
      newLit(right & ", \"ui/tailwind.nim and ui/fos_style.h say different things\");"))))

const
  TransitionOpacity* = 1'u8
  TransitionTransform* = 2'u8
  TransitionColors* = 4'u8
  EaseDefault* = 0'u8
  EaseLinear* = 1'u8
  EaseIn* = 2'u8
  EaseOut* = 3'u8
  EaseInOut* = 4'u8
  AnimateNone* = 0'u8
  AnimateSpin* = 1'u8
  AnimatePing* = 2'u8
  AnimatePulse* = 3'u8
  AnimateBounce* = 4'u8

sameInC(Len, "fos_len_t")
sameInC(Box, "fos_box_t")
sameInC(Text, "fos_text_t")
sameInC(Moves, "fos_moves_t")
static:
  # The enums the C writes as numbers.
  doAssert [ord(diNone), ord(alStretch), ord(juEvenly), ord(fitCover), ord(ovScroll)] == [3, 4, 5, 2, 2]
  doAssert [CursorEdges, csPointer.cursorCode, csNone.cursorCode] == [255'u8, 2, 9]
  doAssert [ord(CenterAlign), ord(RightAlign), ord(UpperCase), ord(LowerCase), ord(TitleCase)] == [1, 2, 1, 2, 3]

{.push header: "fos_style.h", importc.}
proc fos_style_init_box(box: pointer)
proc fos_style_init_text(text: pointer)
proc fos_style_init_moves(moves: pointer)
proc fos_style_apply(box, text, moves: pointer, classes: cstring, len: csize_t, width, height: float32, states: uint8)
proc fos_style_flags(classes: cstring, len: csize_t): uint8
proc fos_style_number(s, stop: pointer, value: pointer): bool
{.pop.}

{.push boundChecks: off, overflowChecks: off, rangeChecks: off, raises: [].}

proc named(s: ptr UncheckedArray[char], len: csize_t): string =
  result = newString(len.int)
  copyMem(addr result[0], s, len.int)

proc fos_style_css_color(s: ptr UncheckedArray[char], len: csize_t, color: ptr ColorRGBA): bool {.exportc, cdecl.} =
  ## What stands in a class's `[...]`, any color CSS writes.
  try:
    color[] = parseHtmlColor(named(s, len)).rgba
    result = true
  except CatchableError:
    discard

proc fos_style_family(s: ptr UncheckedArray[char], len: csize_t): int {.exportc, cdecl.} =
  ## `font-[Ubuntu_Mono]`: the family's number, spaces written as underscores.
  var name = named(s, len)
  for ch in name.mitems:
    if ch == '_': ch = ' '
  result = fontFamilies.find(name)
  if result < 0:
    result = 0
    if fontFamilies.len < 128:
      fontFamilies.add name
      result = fontFamilies.high

proc number*(s: string, a, b: int, value: var float32): bool =
  ## A plain decimal number in s[a ..< b]: "4", "0.5", "-2". No exponents.
  let at = cast[uint](s.cstring)
  fos_style_number(cast[pointer](at + a.uint), cast[pointer](at + b.uint), addr value)

proc px*(v: float32): Len = Len(kind: lkPx, v: v)

proc isAuto*(l: Len): bool {.inline.} = l.kind == lkAuto

proc resolve*(l: Len, base: float32): float32 =
  ## Pixels, a percentage of `base`, or -1 for auto (and for a percentage of
  ## a size that is not known, which CSS also treats as auto).
  case l.kind
  of lkPx: l.v
  of lkPct: (if base >= 0: l.v * base / 100 else: -1)
  of lkAuto: -1

proc initBox*(): Box {.noinit.} = fos_style_init_box(addr result)

proc initText*(): Text {.noinit.} = fos_style_init_text(addr result)

proc initMoves*(): Moves {.noinit.} = fos_style_init_moves(addr result)

proc applyClasses*(box: var Box, text: var Text, moves: var Moves, classes: string, width, height: float32,
    states: set[UiState] = {}) =
  ## Applies a `className` to `box`, `text` and `moves`, left to right, so a
  ## later class wins as it does when Tailwind's own order agrees. `width` x
  ## `height` is the image's size; `states` what the pointer is doing to the
  ## element.
  if fontFamilies.len == 0:
    fontFamilies = @["", "serif", "monospace"]
  fos_style_apply(addr box, addr text, addr moves, classes.cstring, classes.len.csize_t, width, height,
    cast[uint8](states))

proc applyClasses*(box: var Box, text: var Text, classes: string, width, height: float32,
    states: set[UiState] = {}) =
  ## `applyClasses` where what moves is not wanted.
  var moves {.noinit.}: Moves
  fos_style_init_moves(addr moves)
  box.applyClasses(text, moves, classes, width, height, states)

proc classFlags*(classes: string): set[ClassFlag] =
  ## What a class string asks of the pointer.
  cast[set[ClassFlag]](fos_style_flags(classes.cstring, classes.len.csize_t))

{.pop.}
