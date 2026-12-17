## The scene reader's pieces (utils/json_text.nim) against jsony's, which
## they replaced: generated documents read both ways, to the same values and
## the same place in the text; and text that ends early, which jsony read
## past with its checks off and these refuse.

import std/[json, random, strutils, unicode, unittest]
from jsony import nil
import ../json_text

proc text(rng: var Rand, depth: int): string

proc aString(rng: var Rand): string =
  ## A JSON string: plain runs, every escape there is, characters outside
  ## ASCII written raw and as `\u` escapes, pairs for the ones past U+FFFF.
  result = "\""
  for _ in 0 ..< rng.rand(12):
    case rng.rand(13)
    of 0: result.add "\\n"
    of 1: result.add "\\\""
    of 2: result.add "\\\\"
    of 3: result.add "\\/"
    of 4: result.add ["\\b", "\\f", "\\r", "\\t"][rng.rand(3)]
    of 5: result.add "\\u00" & toHex(rng.rand(0x1f), 2).toLowerAscii()
    of 6: result.add "\\u" & toHex(rng.rand(0x20 .. 0xd7ff), 4)
    of 7:
      let code = rng.rand(0x10000 .. 0x10ffff) - 0x10000
      result.add "\\u" & toHex(0xd800 + (code shr 10), 4) & "\\u" & toHex(0xdc00 + (code and 0x3ff), 4).toLowerAscii()
    of 8: result.add Rune(rng.rand(0x80 .. 0xd7ff)).toUTF8()
    of 9: result.add Rune(rng.rand(0x10000 .. 0x10ffff)).toUTF8()
    of 10: result.add "\\u" & toHex(rng.rand(0xe000 .. 0xffff), 4)
    else:
      for _ in 0 .. rng.rand(20): result.add char(rng.rand(0x20 .. 0x7e)).`$`.replace("\"", "'").replace("\\", "|")
  result.add "\""

proc aNumber(rng: var Rand): string =
  case rng.rand(7)
  of 0: $rng.rand(-1000 .. 1000)
  of 1: $rng.rand(int32.high.int .. int.high)       # past an ESP32's int
  of 2: "12345678901234567890123"                    # past any int: a float
  of 3: $(rng.rand(2000.0) - 1000.0)
  of 4: $rng.rand(100) & "e" & $rng.rand(-20 .. 20)
  of 5: "-" & $rng.rand(100) & "." & $rng.rand(1000) & "E+" & $rng.rand(10)
  of 6: "0"
  else: "-0.0"

proc space(rng: var Rand): string =
  for _ in 0 ..< rng.rand(2): result.add [" ", "\n", "\t", "\r"][rng.rand(3)]

proc text(rng: var Rand, depth: int): string =
  case (if depth >= 5: rng.rand(4) else: rng.rand(7))
  of 0: result = aString(rng)
  of 1, 2: result = aNumber(rng)
  of 3: result = ["true", "false"][rng.rand(1)]
  of 4: result = "null"
  of 5, 6:
    result = "[" & space(rng)
    for n in 0 ..< rng.rand(4):
      if n > 0: result.add "," & space(rng)
      result.add text(rng, depth + 1) & space(rng)
    result.add "]"
  else:
    result = "{" & space(rng)
    for n in 0 ..< rng.rand(4):
      if n > 0: result.add "," & space(rng)
      result.add aString(rng) & space(rng) & ":" & space(rng) & text(rng, depth + 1) & space(rng)
    result.add "}"

proc tree(s: string, i: var int): JsonNode =
  ## A document on the pieces, as interpreter.nim's readJson is written.
  eatSpace(s, i)
  if i >= s.len or s[i] notin {'{', '['}:
    return readScalar(s, i)
  let closing = if s[i] == '{': '}' else: ']'
  result = if closing == '}': newJObject() else: newJArray()
  inc i
  while true:
    eatSpace(s, i)
    if i < s.len and s[i] == ',': inc i
    eatSpace(s, i)
    if i >= s.len: raise newException(JsonTextError, "ends early")
    if s[i] == closing:
      inc i
      return
    if closing == '}':
      let key = readString(s, i)
      eatSpace(s, i)
      if i >= s.len or s[i] != ':': raise newException(JsonTextError, "no colon")
      inc i
      result[key] = tree(s, i)
    else:
      result.add tree(s, i)

suite "the scene reader's pieces":
  test "strings, as jsony read them":
    var rng = initRand(20261217)
    for _ in 0 ..< 20_000:
      let s = space(rng) & aString(rng) & ","
      var i, j = 0
      var theirs: string
      jsony.parseHook(s, j, theirs)
      let ours = readString(s, i)
      check ours == theirs
      check i == j
      if ours != theirs or i != j:
        echo s
        break

  test "what a string may hold that JSON does not write":
    for (s, expected) in [
        ("\"a\x01b\tc\"", "a\x01b\tc"),          # control characters as they are
        ("\"\\q\\'\"", "q'"),                    # an unknown escape is its character
        ("\"\\udc00\"", "\xed\xb0\x80"),         # a second half alone
        ("\"\\ud83d\\u0041!\"", "\xed\xa0\xbd!"), # a first half and no second: the escape after it goes
        ("null", ""), ("\"\"", "")]:
      var i, j = 0
      var theirs: string
      jsony.parseHook(s, j, theirs)
      check readString(s, i) == expected
      check theirs == expected
      check i == j

  test "numbers, flags and scalars, as jsony read them":
    var rng = initRand(7)
    for _ in 0 ..< 20_000:
      let s = space(rng) & aNumber(rng) & [",", " ", "]", "}", ""][rng.rand(4)]
      var i, j = 0
      var theirs: float
      jsony.parseHook(s, j, theirs)
      check readFloat(s, i) == theirs
      check i == j
      i = 0
      j = 0
      var node: JsonNode
      jsony.parseHook(s, j, node)
      let ours = readScalar(s, i)
      check ours.kind == node.kind
      check ours == node
      check i == j
    for s in ["true", "false", " true,", "\nfalse]", "true}"]:
      var i, j = 0
      var theirs: bool
      jsony.parseHook(s, j, theirs)
      check readBool(s, i) == theirs
      check i == j
    for s in ["null", "true", "false", " null ,", "-12", "+7", "1_000", "-inf", "1e400"]:
      var i, j = 0
      var node: JsonNode
      jsony.parseHook(s, j, node)
      let ours = readScalar(s, i)
      check ours.kind == node.kind
      check $ours == $node
      check i == j

  test "whole documents, as jsony read them":
    var rng = initRand(42)
    for _ in 0 ..< 3000:
      let s = space(rng) & text(rng, 0) & space(rng)
      var i = 0
      let ours = tree(s, i)
      let theirs = jsony.fromJson(s, JsonNode)
      check ours == theirs
      if ours != theirs:
        echo s
        break

  test "text that ends early is refused, never read past":
    # jsony read these with its checks off: a `\u` at the end of the text was
    # four bytes past it. Every cut of a document is read here with the
    # checks a test build has on, so an index past the end fails the test.
    var rng = initRand(99)
    var refused = 0
    for _ in 0 ..< 300:
      let whole = text(rng, 0)
      for cut in 0 ..< whole.len:
        let s = whole[0 ..< cut]
        var i = 0
        try:
          discard tree(s, i)
        except JsonTextError:
          inc refused
        check i <= s.len
    check refused > 0
    for s in ["\"", "\"abc", "\"abc\\", "\"\\u", "\"\\u12", "\"\\u12g4\"", "\"\\ud83d\"", "\"\\ud83d\\", "\"\\ud83d\\u",
        "\"\\ud83d\\ude", "nul", "nope", "", "tru", "fals", "-", "+", "x", "1x", "{", "[1,"]:
      var i = 0
      expect JsonTextError:
        if s.len > 0 and s[0] in {'t', 'f'}: discard readBool(s, i)
        elif s.len > 0 and s[0] in {'-', '+'}: discard readFloat(s, i)
        elif s.len > 0 and s[0] in {'"', 'n'}: discard readString(s, i)
        else: discard tree(s, i)
