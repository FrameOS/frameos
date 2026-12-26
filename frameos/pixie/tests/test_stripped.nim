import pixie/common, std/random
import std/unicode as stdUnicode

# `stripped` (pixie/common.nim) is std/unicode's `strip` written shorter, and
# what the SVG reader trims every attribute with. It has to give what std's
# gives for every text, the ones that are no UTF-8 included: a rune cut off
# at the end, a continuation byte with no lead, a lead of five or six bytes.
# Its rune reader, `runeAfter`, is held to std's `fastRuneAt` first.
#
# Every text of up to five bytes out of the bytes that white space of any
# script is written with, plus the ones that break a rune, and then long
# random ones made of whole spaces, letters and broken pieces.

const bytes = [
  ' ', '\t', '\n', 'a', # ASCII: two spaces std strips, one it also does, a letter
  '\xC2', '\xA0', '\x85', # U+00A0 and U+0085, and their lead alone
  '\xE2', '\x80', '\x8A', '\xA8', '\xAF', # U+2000 to U+200A, U+2028, U+202F
  '\xE3', '\xE1', '\x9A', # U+3000 and U+1680
  '\xF0', '\xFC' # leads of four and of six bytes
]

const pieces = [
  " ", "\t", "\n", "\v", "\f", "\r", "\x1C", "\x1F", "\xC2\x85", "\xC2\xA0",
  "\xE1\x9A\x80", "\xE2\x80\x80", "\xE2\x80\x8A", "\xE2\x80\xA8",
  "\xE2\x80\xA9", "\xE2\x80\xAF", "\xE2\x81\x9F", "\xE3\x80\x80",
  "a", "0", "-", "é", "日本", "😀", "\xE2\x80\x8B", # U+200B is no space
  "\xC2", "\xE2\x80", "\xE2", "\xF0\x9F", "\x80", "\xA0", "\xF8\x88", "\xFC", "\xFF"
]

block:
  # The rune reader by itself, against std's `fastRuneAt`: every first byte,
  # with every number of bytes after it up to the six a rune can take and one
  # more, those bytes of any value.
  var
    rng = initRand(1226)
    read = 0
  for first in 0 .. 255:
    for after in 0 .. 6:
      for round in 0 ..< 400:
        var s = "ab" & first.char
        for _ in 0 ..< after:
          # Half of them bytes that continue a rune, as in a text.
          s.add (if rng.rand(1) == 0: rng.rand(0x80 .. 0xBF) else: rng.rand(255)).char
        var
          wantAt, gotAt = 2
          want: stdUnicode.Rune
        stdUnicode.fastRuneAt(s, wantAt, want)
        let got = s.runeAfter(gotAt)
        doAssert got.int32 == want.int32 and gotAt == wantAt,
          "runeAfter(" & s.repr & ") is " & $got.int32 & " to " & $gotAt &
          ", std's " & $want.int32 & " to " & $wantAt
        inc read
  doAssert read == 256 * 7 * 400

var compared, stdRaised = 0

proc same(s: string) =
  for leading in [true, false]:
    for trailing in [true, false]:
      # The one text std's has no answer for: read forward it is spaces to
      # its end, read back from its end something else ends before that
      # (U+1680 and a stray A0 after it), so what is left has -1 bytes and
      # std asks for a string of that many, a RangeDefect. Nothing is left.
      var want = ""
      try:
        want = stdUnicode.strip(s, leading, trailing)
      except RangeDefect:
        inc stdRaised
      let got = s.stripped(leading, trailing)
      doAssert got == want,
        "stripped(" & s.repr & ", " & $leading & ", " & $trailing & ") is " &
        got.repr & ", std's " & want.repr
      inc compared

block:
  # Every text of up to five of the bytes.
  var s = ""
  same(s)
  for length in 1 .. 5:
    s.setLen(length)
    var at = newSeq[int](length)
    while true:
      for i in 0 ..< length:
        s[i] = bytes[at[i]]
      same(s)
      var i = 0
      while i < length:
        inc at[i]
        if at[i] < bytes.len:
          break
        at[i] = 0
        inc i
      if i == length:
        break

block:
  # Long ones: spaces of every kind at both ends and in the middle.
  var rng = initRand(20261226)
  for round in 0 ..< 200_000:
    var s = ""
    for _ in 0 ..< rng.rand(0 .. 24):
      s.add pieces[rng.rand(pieces.high)]
    same(s)
  # And bytes of any value.
  for round in 0 ..< 100_000:
    var s = newString(rng.rand(0 .. 12))
    for c in s.mitems:
      c = rng.rand(255).char
    same(s)

block:
  # Every rune by itself: `stripped` asks `isWhiteSpace`, std's `strip` goes by
  # a list of its own.
  for code in 0 .. 0x11000:
    if code notin 0xD800 .. 0xDFFF:
      same(stdUnicode.toUTF8(stdUnicode.Rune(code)))
      same("a" & stdUnicode.toUTF8(stdUnicode.Rune(code)) & "a")

block:
  # What std's own examples say.
  doAssert "\táñyóng   ".stripped == "áñyóng"
  doAssert "\táñyóng   ".stripped(leading = false) == "\táñyóng"
  doAssert "\táñyóng   ".stripped(trailing = false) == "áñyóng   "
  doAssert "".stripped == ""
  # Its oddities too. A space of several bytes is not taken off the end (read
  # back, its last byte is a rune of its own), unless that byte is a space's
  # number by itself (A0 and 85 are).
  doAssert "x\xE3\x80\x80".stripped == "x\xE3\x80\x80"
  doAssert "x\xC2\xA0".stripped == "x"
  doAssert "\xE3\x80\x80x".stripped == "x"
  # And the text std's raises on.
  doAssert "\xE1\x9A\x80\xA0".stripped == ""

doAssert compared > 7_000_000
doAssert stdRaised > 0
echo "stripped: ", compared, " texts as std/unicode strips them (", stdRaised, " it raises on: nothing left)"
