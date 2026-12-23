## The on-screen keyboard a UI's field gets when the frame has no keyboard of
## its own (`docs/jsx-ui.md` "Fields"): a US layout, drawn by the UI layout
## like any element (ui/layout.nim lays it out under the UI, which is laid
## out in what is left), its keys regions that ui/events.nim edits the field
## with. Built here as a tree of elements with Tailwind classes, the way the
## scene switcher builds its grid: no QuickJS, no second rasterizer.
##
## A page is a string, one byte a key and a newline a row; a byte below 32
## is a key that does something other than type itself (`Key`). A key's
## handler number is `KeyBase` plus that byte, so the hit test tells a key
## from an app's handler by its number alone.
##
## A key held (the dispatcher's `longPress`, delivered while the finger is
## down) shows the accented forms of its character in a row above it
## (`accentTree`), as a phone's keyboard does: the finger slides onto one
## and lifts, or lifts and taps one. The forms are one packed string
## (`Accents`): an ASCII byte starts a key's entry, the UTF-8 runes after it
## are its forms, and under shift the Latin letters among them are their
## capitals by arithmetic (`accentText`), not by a second table.
##
## Every letter also has a symbol (`Hints`, after SwiftKey: the digits over
## the top row, `@ # & * - + = ( )` and `_ $ " ' : ; /` over the others), and
## so does the letters page's full stop (`!` and `?`, then its `…`),
## drawn small and dim in the key's corner and first in its held row
## (`formCount` / `formText`), right over the key and lit, so holding a
## letter and lifting types its symbol, and sliding along reaches the
## accents.
##
## Flash is the budget on an ESP32: five short strings, three drawn icons,
## and classes appended in place (see the scene switcher's notes).
##
## On a round panel (frameos/panel_shape.nim) the keyboard sits higher, its
## last row where the circle is still wide enough for it, and every row is
## cut to the chord it sits on, its keys narrower where the circle is. No
## round ESP32 board (the Waveshare 1.75" AMOLED) gets the same. On glass
## with rounded corners (the ESP-Mosaico, a watch) a row the corners reach
## is as wide as the glass is at its lower edge, its keys narrower there.

import std/unicode
import pixie/fileformats/svg
import frameos/ui/theme
import frameos/ui/tree
import frameos/panel_shape

{.push overflowChecks: off, rangeChecks: off, boundChecks: off, fieldChecks: off, stackTrace: off,
  lineTrace: off, raises: [].}

type
  Key* = enum
    ## The keys that are not a character, by the byte that stands for them
    ## in a page.
    kNone, kShift, kBackspace, kEnter, kLetters, kSymbols, kMore, kCapsLock, kTab

  KeyboardPage* = enum
    kpLetters, kpSymbols, kpMore, kpNumbers

const
  KeyBase* = 1 shl 20
    ## A key's handler number: KeyBase + its byte. An app's handlers are
    ## numbered from 0, never this far.
  AccentBase* = KeyBase + 256
    ## The accents of a held key, in a row above it: this handler + n for its
    ## form number n. Above every key, below a <select>'s options.
  SelectBase* = AccentBase + 192
    ## A field's selection on a touch screen: its handles (this handler + 0
    ## its start, + 1 its end) and its menu's items (+ EditCut ...). Above
    ## every accent, below a <select>'s options.
  EditCut* = 2
  EditCopy* = 3
  EditPaste* = 4
  EditSelectAll* = 5
  EditWords: array[EditCut .. EditSelectAll, string] = ["Cut", "Copy", "Paste", "Select all"]
  Accents = "aàáâäæãåācçćčeèéêëēėęiîïíīįìlłnñńoôöòóœøōõsßśšuûüùúūyÿzžźż" &
    "$€£¥¢-–—•\"“”„«»'‘’‚‹›.…?¿!¡0°%‰"
    ## Each key's accented forms, after the key's own ASCII byte (the one
    ## byte below 0x80 in its entry, so the entries need no separator).
  Hints = "q1w2e3r4t5y6u7i8o9p0a@s#d&f*g-h+j=k(l)z_x$c\"v'b:n;m/.!.?"
    ## Each letter's symbol, after it, and the full stop's two: the letters
    ## page has no ! or ? key of its own. A key named twice holds both, in
    ## that order.
  Pages: array[KeyboardPage, string] = [
    "qwertyuiop\nasdfghjkl\n\x01zxcvbnm\x02\n\x05\x08, .\x03",
    "1234567890\n-/:;()$&@\"\n\x06.,?!'\x02\n\x04\x08 \x03",
    "[]{}#%^*+=\n_\\|~<>`$&@\n\x05.,?!'\x02\n\x04\x08 \x03",
    "123-\n456.\n789\x02\n\x08,0\x03",
  ]
  # The drawn keys, in a 24-unit box: shift's arrow, backspace and enter.
  ShiftPath = "M12 4 3.5 12.5H8V20h8v-7.5h4.5z"
  BackspacePath = "M9 5h11a1 1 0 0 1 1 1v12a1 1 0 0 1-1 1H9l-6-7zm3 4 6 6m0-6-6 6"
  EnterPath = "M20 5v6a3 3 0 0 1-3 3H5m4-4-4 4 4 4"
  TabPath = "M4 12h13m-4-4 4 4-4 4M20 6v12"
    ## Tab: the next field (ui/events.nim `nextField`), held the one before.

proc keyboardHeight*(width, height: int): int =
  ## How tall the keyboard is on a UI `width` by `height` px: four rows of keys
  ## a finger can hit, never half of it, and no key much taller than the tenth
  ## of the width it has (on a reTerminal Sticky held upright a key was twice as
  ## tall as wide).
  let row = clamp(min(height * 95 div 1000, width * 115 div 1000), 28, 60)
  min(4 * row + 3 * max(row div 8, 3) + 2 * max(row div 6, 4), height div 2)

proc keyboardBox*(width, height: int, round = false): (int, int) =
  ## Where the keyboard goes on a `width` x `height` UI: its top and its
  ## height. At the bottom; on a round panel with its last row four fifths of
  ## the way from the circle's centre to its rim, and the UI above it.
  let tall = keyboardHeight(width, height)
  result = (height - tall, tall)
  if round:
    let radius = max(min(width, height) div 2 - RoundInset, 8)
    result[0] = max(min(height div 2 + radius * 4 div 5, height) - tall, 0)

proc icon*(d: string, filled: bool, size: int): SvgNode =
  var c = "shrink-0"
  c.px("size", size)
  result = SvgNode(tag: "svg", attrs: @[("viewBox", "0 0 24 24"), ("class", c)])
  result.children.add SvgNode(tag: "path", attrs: @[("d", d),
    ("fill", if filled: "currentColor" else: "none"), ("stroke", "currentColor"),
    ("stroke-width", "2"), ("stroke-linecap", "round"), ("stroke-linejoin", "round")])

proc keyTextSize*(rowH: int): int =
  ## The text size of a key in a row `rowH` px tall.
  clamp(rowH * 9 div 20, 10, 28)

proc accentSpan(code: int): (int, int) =
  ## Where key `code`'s forms are in `Accents`: from the byte after its own
  ## to the next ASCII byte; (0, 0) for a key without forms.
  var i = 0
  while i < Accents.len:
    if ord(Accents[i]) == code:
      var j = i + 1
      while j < Accents.len and ord(Accents[j]) >= 0x80:
        inc j
      return (i + 1, j)
    inc i

proc accentCount*(code: int): int =
  ## How many accented forms key `code` has; 0 for most keys.
  let (a, b) = accentSpan(code)
  var i = a
  while i < b:
    inc result
    i += runeLenAt(Accents, i)

proc capital(r: Rune): Rune =
  ## The capital of a Latin-1 or Latin Extended-A small letter, by the
  ## blocks' arithmetic: no case table. Anything else is itself (ß stays).
  let c = int32(r)
  if c >= 0xE0 and c <= 0xFE and c != 0xF7:
    return Rune(c - 0x20)
  if c == 0xFF:
    return Rune(0x178)
  if c >= 0x100 and c <= 0x17E:
    # Pairs are (capital, small): at an even code in most of the block, at
    # an odd one for U+0139–U+0148 and U+0179–U+017E.
    let oddCapital = (c >= 0x139 and c <= 0x148) or c >= 0x179
    if (c and 1) == (if oddCapital: 0 else: 1):
      return Rune(c - 1)
  r

proc accentText*(code, index, shift: int): string =
  ## Form number `index` of key `code`, a capital while `shift` is up; ""
  ## past the last.
  let (a, b) = accentSpan(code)
  var i = a
  var n = 0
  while i < b:
    let r = runeAt(Accents, i)
    if n == index:
      return (if shift > 0: capital(r) else: r).toUTF8
    inc n
    i += runeLenAt(Accents, i)

proc heldSymbols(code: int, page: KeyboardPage): string =
  ## Every symbol a key holds on the letters page, in order (`Hints`: a
  ## letter's one, the full stop's ! and ?); "" for any other key or page.
  ## The number pad's full stop is a decimal point, and the symbols page has
  ## a ! and a ? key.
  if page == kpLetters:
    var i = 0
    while i + 1 < Hints.len:
      if ord(Hints[i]) == code:
        result.add Hints[i + 1]
      i += 2

proc hintOf*(code: int, page: KeyboardPage): string =
  ## The symbol drawn in the key's corner: the first it holds, "" for none.
  let held = heldSymbols(code, page)
  if held.len > 0: $held[0] else: ""

proc formCount*(code: int, page: KeyboardPage): int =
  ## What key `code`'s held row holds on `page`: its symbols, then its accents.
  accentCount(code) + heldSymbols(code, page).len

proc formText*(code, index, shift: int, page: KeyboardPage): string =
  ## Form number `index` of key `code`'s held row on `page`: its symbols
  ## first (never capitals), then its accents; "" past the last.
  let held = heldSymbols(code, page)
  if index < held.len: $held[index]
  else: accentText(code, index - held.len, shift)

proc typed*(code: int, shift: int): string =
  ## What a character key types: its own byte, a letter in capitals under
  ## shift; "" for the keys that do something else.
  if code < 32 or code > 126:
    return ""
  result = $chr(code)
  if shift > 0 and result[0] in {'a' .. 'z'}:
    result[0] = chr(code - 32)

proc keyboardTree*(width, height: int, page: KeyboardPage, shift: int, paper: bool,
    round = false, top = 0, canvasHeight = 0, held = 0, flash = 0, corners = 0): SvgNode =
  ## The keyboard for a `width` x `height` box: `page`'s keys, letters in
  ## capitals while `shift` is 1 (the next letter) or 2 (caps lock). On an
  ## LCD dark keys that light while pressed; on e-paper outlined keys and no
  ## press to show, since a refresh to show one costs seconds. `round`: the
  ## box is `top` px down a round `width` x `canvasHeight` panel, and each
  ## row stays inside its circle, on no band of its own. `held`: the key
  ## whose accents are showing (its byte), drawn lit like shift. `flash`:
  ## the key just typed, drawn as it was while pressed for a moment after
  ## (ui/events.nim times it), so a quick tap shows which key it was.
  ## `corners`: the box is `top` px down glass `canvasHeight` tall whose
  ## corners are rounded off that much, and each row stays clear of them.
  let
    pad = max(height div 40, 4)
    gap = max(height div 36, 3)
    rows = 4
    rowH = (height - 2 * pad - (rows - 1) * gap) div rows
    cols = if page == kpNumbers: 4 else: 10
    unit = min((width - 2 * pad - (cols - 1) * gap) div cols,
      if page == kpNumbers: rowH * 5 div 2 else: rowH * 3 div 2)
    size = keyTextSize(rowH)
    text = Pages[page]
  var c = "flex flex-col items-center"
  c.px("p", pad)
  c.px("gap", gap)
  c.px("text", size)
  if round: c.add(if paper: " text-black" else: " text-white")
  elif paper: c.add " bg-white text-black border-t-2 border-black"
  else: c.add " bg-zinc-900 text-white"
  # `move`, not a plain `c`: Nim 2.2.4 passes the plain one to a sink
  # without clearing it, and the next `c = ...` in the loop frees what the
  # node holds.
  result = el("div", move c)
  # The layout theme's `keyboard` (ui/theme.nim); its keys `key`, `keyMod` (the
  # keys that do something else) and `keyLit` (shift on, held, just typed).
  if not round: result = result.role("keyboard")
  # A tap between the keys is the keyboard's too: the nearest key (ui/events.nim),
  # and the field keeps the keyboard.
  result.attrs.add(("on-click", $KeyBase))
  var
    row: SvgNode
    rowUnit = unit
    rowIndex = 0
  for i in -1 ..< text.len:
    if i < 0 or text[i] == '\n':
      c = "flex justify-center"
      c.px("gap", gap)
      c.px("h", rowH)
      rowUnit = unit
      var across = 0
      if round:
        # As wide as the circle is at the row's edge farther from its
        # centre.
        let
          radius = max(min(width, canvasHeight) div 2 - RoundInset, 8)
          y0 = top + pad + rowIndex * (rowH + gap) - canvasHeight div 2
        across = min(max(2 * chordHalf(radius, max(abs(y0), abs(y0 + rowH))) - 4, 8), width - 2 * pad)
      elif corners > 0:
        # Clear of the glass's rounded corners where they reach the row: as
        # wide as the glass is at its lower edge.
        let
          below = canvasHeight - (top + pad + rowIndex * (rowH + gap) + rowH)
          room = width - 2 * max(pad, cornerCut(corners, below) + 2)
        if room < cols * unit + (cols - 1) * gap:
          across = max(room, 8)
      if across > 0:
        # The row's keys in units that fit there: a character one, enter
        # two, the others one and a half, space at least three (every key
        # one on the number pad, a grid of four by four).
        var
          halves = 0
          keys = 0
        for j in i + 1 ..< text.len:
          if text[j] == '\n': break
          inc keys
          let code = ord(text[j])
          halves += (if text[j] == ' ': 6 elif code >= 32 or page == kpNumbers: 2
            elif code == ord(kEnter): 4 else: 3)
        rowUnit = max(min(unit, (across - (keys - 1) * gap) * 2 div max(halves, 1)), 8)
      # As wide as the page's widest row (its `cols` keys), not the panel: on a
      # wide panel the keys stop growing, and a row as wide as the panel gave
      # the space bar all of what they left (the reTerminal E1003, 2026-11-21).
      c.px("w", if across > 0: across else: cols * unit + (cols - 1) * gap)
      inc rowIndex
      row = el("div", move c)
      result.children.add row
      continue
    let
      ch = text[i]
      code = ord(ch)
      lit = code == ord(kShift) and shift > 0 or code == held and code >= 32
    # Its width: a character one unit, space what is left, enter two, the
    # other keys one and a half. On the number pad every key is one: an enter
    # of two there made its row five wide in a grid of four, half of its Tab
    # and half of its enter off a panel held upright (2026-12-15).
    c = "flex items-center justify-center rounded-md"
    if ch == ' ': c.add " grow"
    elif code >= 32 or page == kpNumbers: c.px("w", rowUnit)
    elif code == ord(kEnter): c.px("w", rowUnit * 2)
    else: c.px("w", rowUnit * 3 div 2)
    if paper:
      c.add " border-2 border-black"
      if lit: c.add " bg-black text-white"
    else:
      c.add(if code < 32: " bg-zinc-700" else: " bg-zinc-600")
      if lit: c.add " bg-zinc-100 text-zinc-900"
      elif code == flash: c.add " bg-zinc-400"
      c.add " active:bg-zinc-400"
    var label: SvgNode
    if code == ord(kShift): label = icon(ShiftPath, lit, size)
    elif code == ord(kBackspace): label = icon(BackspacePath, false, size)
    elif code == ord(kEnter): label = icon(EnterPath, false, size)
    elif code == ord(kTab): label = icon(TabPath, false, size)
    elif code < 32:
      var t = "font-bold"
      t.px("text", size * 3 div 4)
      label = el("div", move t, SvgNode(text: if code == ord(kSymbols): "123" elif code == ord(kMore): "#+=" else: "ABC"))
    elif ch != ' ':
      label = SvgNode(text: typed(code, shift))
    let hint = hintOf(code, page)
    if hint.len > 0:
      c.add " relative"
    let key = el("div", move c, label)
    if hint.len > 0:
      # The symbol a hold gives, small and dim in the top right corner.
      var h = "absolute leading-none"
      h.px("top", max(rowH div 14, 2))
      h.px("right", max(rowUnit div 10, 2))
      h.px("text", max(size * 3 div 5, 10))
      if lit and not paper: h.add " text-zinc-500"
      elif paper and lit: h.add " text-white"
      elif not paper: h.add " text-zinc-400"
      key.children.add el("div", move h, SvgNode(text: hint))
    key.attrs.add(("on-click", $(KeyBase + code)))
    if code == ord(kShift):
      # Shift tapped twice: caps lock, until shift again.
      key.attrs.add(("on-double-click", $(KeyBase + ord(kCapsLock))))
    elif formCount(code, page) > 0 or code == ord(kBackspace) or code == ord(kTab):
      # Held: its accents (ui/events.nim opens them, ui/layout.nim draws
      # them), backspace erasing again and again, or Tab going back.
      key.attrs.add(("on-long-press", $(KeyBase + code)))
    row.children.add key.role(if lit or code == flash and not paper: "keyLit" elif code < 32: "keyMod" else: "key")

proc accentTree*(code, shift, keyW, keyH, gap: int, paper: bool, page: KeyboardPage,
    lit = -1, reversed = false): SvgNode =
  ## The accents of key `code` on `page` as a row of keys, each `keyW` x `keyH` with
  ## `gap` between and around them, in the keyboard's look: number `lit` is
  ## the one nearest the finger, which lifting types. ui/layout.nim puts it
  ## above the key; `reversed`, the first form is at the row's right end.
  var c = "flex rounded-lg border-2"
  c.px("p", gap)
  c.px("gap", gap)
  c.px("text", keyTextSize(keyH))
  if paper: c.add " bg-white text-black border-black"
  else: c.add " bg-zinc-800 text-white border-zinc-500"
  result = el("div", move c).role("keyboard")
  let count = formCount(code, page)
  for n in 0 ..< count:
    let i = if reversed: count - 1 - n else: n
    c = "flex items-center justify-center rounded-md"
    c.px("w", keyW)
    c.px("h", keyH)
    if paper:
      c.add " border-2 border-black"
      if i == lit: c.add " bg-black text-white"
    elif i == lit: c.add " bg-zinc-100 text-zinc-900"
    else: c.add " bg-zinc-600"
    let key = el("div", move c, SvgNode(text: formText(code, i, shift, page)))
    key.attrs.add(("on-click", $(AccentBase + i)))
    result.children.add key.role(if i == lit: "keyLit" else: "key")

proc editMenuTree*(items: set[EditCut .. EditSelectAll], size: int, paper: bool): SvgNode =
  ## The menu over a selection made by touch, in the keyboard's look (the
  ## accents' row's classes, the same strings in flash): a row of `items`
  ## (Cut, Copy, Paste, Select all) with text `size` px tall, each a handler
  ## of its own (SelectBase + the item). ui/layout.nim places it. E-paper
  ## shows no press, as on its keyboard.
  var c = "flex rounded-lg border-2"
  c.px("text", size)
  c.px("p", max(size div 6, 2))
  if paper: c.add " bg-white text-black border-black"
  else: c.add " bg-zinc-800 text-white border-zinc-500"
  result = el("div", move c).role("keyboard")
  for item in items:
    c = "flex items-center justify-center rounded-md"
    c.add " whitespace-nowrap"
    c.px("px", size * 2 div 3)
    c.px("h", size * 2)
    if not paper: c.add " active:bg-zinc-400"
    let button = el("div", move c, SvgNode(text: EditWords[item]))
    button.attrs.add(("on-click", $(SelectBase + item)))
    result.children.add button.role("key")

{.pop.}
