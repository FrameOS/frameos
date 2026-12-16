## The pieces a reader of JSON text is written with: the space between
## values, a string, a number, a flag, a symbol, a scalar as a JsonNode.
##
## The scene reader's (interpreter.nim, "Reading scenes.json"), which is a
## loop per type over the keys of a text it never builds whole. Until
## 2026-12-17 these pieces were jsony's, the one use of that package in the
## ESP32 image beside std/json's parser: 5.7 KB of flash for a second reader
## of strings and numbers, compiled with its checks off over text that is
## anyone's (a `\u` escape at the end of a scene read past it). These read
## valid JSON to the same values, byte for byte (tests/test_json_text.nim
## reads generated documents both ways), and keep every index inside the
## text: what ends early is refused here, with an error the caller can show.
##
## As lenient as jsony was where a scene may have relied on it: a control
## character inside a string is itself, an unknown escape is the character
## after the backslash, a lone surrogate is written as it is, and a number is
## whatever std's parseInt or parseFloat take.

import std/[json, parseutils, strutils]

type JsonTextError* = object of ValueError

const JsonSpace = {' ', '\n', '\t', '\r'}

proc refuse(what: string, i: int) {.noreturn, noinline.} =
  raise newException(JsonTextError, what & " at offset " & $i)

proc eatSpace*(s: string, i: var int) {.inline.} =
  while i < s.len and s[i] in JsonSpace: inc i

proc readSymbol*(s: string, i: var int): string =
  ## What stands at `i` up to the next comma, closing bracket or space: a
  ## number, true, false or null, as written.
  eatSpace(s, i)
  let start = i
  while i < s.len and s[i] notin {',', '}', ']'} + JsonSpace: inc i
  s[start ..< i]

proc hex4(s: string, i: var int): int =
  ## The four hex digits of a `\u` escape, `i` moved past them.
  if i + 4 > s.len: refuse("A \\u escape ends early", i)
  for _ in 0 ..< 4:
    let c = s[i]
    let digit =
      case c
      of '0'..'9': ord(c) - ord('0')
      of 'a'..'f': ord(c) - ord('a') + 10
      of 'A'..'F': ord(c) - ord('A') + 10
      else: -1
    if digit < 0: refuse("A \\u escape is not four hex digits", i)
    result = (result shl 4) or digit
    inc i

proc addUtf8(v: var string, code: int) =
  if code < 0x80:
    v.add char(code)
  elif code < 0x800:
    v.add char(0xC0 or (code shr 6))
    v.add char(0x80 or (code and 0x3F))
  elif code < 0x10000:
    v.add char(0xE0 or (code shr 12))
    v.add char(0x80 or ((code shr 6) and 0x3F))
    v.add char(0x80 or (code and 0x3F))
  else:
    v.add char(0xF0 or (code shr 18))
    v.add char(0x80 or ((code shr 12) and 0x3F))
    v.add char(0x80 or ((code shr 6) and 0x3F))
    v.add char(0x80 or (code and 0x3F))

proc readString*(s: string, i: var int): string =
  ## The string at `i`; `null` is "". Anything else is refused.
  eatSpace(s, i)
  if i < s.len and s[i] == '"':
    inc i
  elif s.continuesWith("null", i):
    i += 4
    return
  else:
    refuse("Expected a string", i)
  while true:
    # What stands as it is, up to the closing quote or the next escape, in
    # one copy: an app's source is long runs between its `\n`s.
    let run = i
    while i < s.len and s[i] notin {'"', '\\'}: inc i
    if i >= s.len: refuse("A string does not end", i)
    if i > run:
      if result.len == 0 and s[i] == '"':
        result = s[run ..< i]
      else:
        let at = result.len
        result.setLen(at + i - run)
        copyMem(addr result[at], unsafeAddr s[run], i - run)
    if s[i] == '"':
      inc i
      return
    inc i
    if i >= s.len: refuse("A string does not end", i)
    let c = s[i]
    inc i
    case c
    of 'b': result.add '\b'
    of 'f': result.add '\f'
    of 'n': result.add '\n'
    of 'r': result.add '\r'
    of 't': result.add '\t'
    of 'u':
      var code = hex4(s, i)
      if (code and 0xFC00) == 0xD800:
        # The first half of a pair: the second follows as an escape of its
        # own. One that is no second half is dropped, as jsony dropped it.
        if not s.continuesWith("\\u", i): refuse("Half a surrogate pair", i)
        i += 2
        let low = hex4(s, i)
        if (low and 0xFC00) == 0xDC00:
          code = 0x10000 + (((code - 0xD800) shl 10) or (low - 0xDC00))
      result.addUtf8(code)
    else: result.add c

proc readFloat*(s: string, i: var int): float =
  eatSpace(s, i)
  let chars = parseutils.parseFloat(s, result, i)
  if chars == 0: refuse("Expected a number", i)
  i += chars

proc readBool*(s: string, i: var int): bool =
  eatSpace(s, i)
  if s.continuesWith("true", i):
    i += 4
    return true
  if s.continuesWith("false", i):
    i += 5
    return false
  refuse("Expected true or false", i)

proc readScalar*(s: string, i: var int): JsonNode =
  ## A value that is no list and no object, as a JsonNode: a whole number is
  ## a JInt where it fits an int, any other number a JFloat.
  eatSpace(s, i)
  if i < s.len and s[i] == '"':
    return newJString(readString(s, i))
  let symbol = readSymbol(s, i)
  case symbol
  of "null": return newJNull()
  of "true": return newJBool(true)
  of "false": return newJBool(false)
  if symbol.len > 0 and symbol[0] in {'0'..'9', '-', '+'}:
    try:
      return newJInt(parseInt(symbol))
    except ValueError:
      try:
        return newJFloat(parseFloat(symbol))
      except ValueError:
        discard
  refuse("Expected a value", i)
