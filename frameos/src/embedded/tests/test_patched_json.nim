## The embedded build's `parseJson(text)` (patched/json.nim, which only
## frameosEmbedded compiles in) against the stock one, in one binary: the
## patched module is imported by its path beside std/json. Every text is
## parsed by both, to the same tree (kinds, key order, a whole number or a
## float and its bits, a string's bytes, a number kept as text) or to the
## same error with the same words.
##
## The stock parser is std/parsejson's lexer over std/lexbase's buffer over a
## StringStream; the patched one is that lexer over the string. What stock
## takes that JSON does not is taken by both, and this file lists it
## ("what the stock parser takes"). FRAMEOS_JSON_FUZZ=<n> runs n times the
## generated cases (CI runs 1).

import std/[algorithm, os, random, strutils, tables, unittest]
from std/unicode import Rune, toUTF8
import std/json as stock
import ../patched/json as patched
import ../../frameos/tests/repo_scenes

when not declared(patched.fosJsonPatched):
  {.error: "../patched/json.nim is not the patched module".}

let rounds = max(1, parseInt(getEnv("FRAMEOS_JSON_FUZZ", "1")))

proc sameTree(a: stock.JsonNode, b: patched.JsonNode): bool =
  if a.isNil or b.isNil: return a.isNil and b.isNil
  if ord(a.kind) != ord(b.kind): return false
  case a.kind
  of stock.JNull: true
  of stock.JBool: a.bval == b.bval
  of stock.JInt: a.num == b.num
  of stock.JFloat: cast[uint64](a.fnum) == cast[uint64](b.fnum)
  of stock.JString: a.str == b.str
  of stock.JArray:
    if a.elems.len != b.elems.len: return false
    for i in 0 ..< a.elems.len:
      if not sameTree(a.elems[i], b.elems[i]): return false
    true
  of stock.JObject:
    if a.fields.len != b.fields.len: return false
    var keys: seq[string]
    for key in a.fields.keys: keys.add key
    var i = 0
    for key, value in b.fields.pairs:
      # The same keys in the same order.
      if i >= keys.len or keys[i] != key or not sameTree(a.fields[key], value): return false
      inc i
    true

type Outcome = object
  failed: string ## the exception's type and words, "" where it parsed
  written: string

proc viaStock(text: string, rawIntegers, rawFloats: bool, tree: var stock.JsonNode): Outcome =
  try:
    tree = stock.parseJson(text, rawIntegers, rawFloats)
    result.written = $tree
  except Exception as e:
    result.failed = $e.name & ": " & e.msg

proc viaPatched(text: string, rawIntegers, rawFloats: bool, tree: var patched.JsonNode): Outcome =
  try:
    tree = patched.parseJson(text, rawIntegers, rawFloats)
    result.written = $tree
  except Exception as e:
    result.failed = $e.name & ": " & e.msg

var parsedBoth, refusedBoth = 0

proc differs(text: string, rawIntegers = false, rawFloats = false): string =
  ## "" where the two parsers agree on `text`, else what they said.
  var a: stock.JsonNode
  var b: patched.JsonNode
  let s = viaStock(text, rawIntegers, rawFloats, a)
  let p = viaPatched(text, rawIntegers, rawFloats, b)
  if s.failed.len > 0 or p.failed.len > 0:
    if s.failed != p.failed:
      return "stock: " & (if s.failed.len > 0: s.failed else: s.written) &
        " | patched: " & (if p.failed.len > 0: p.failed else: p.written)
    # Nothing but a parse error ever leaves either.
    if not s.failed.startsWith("JsonParsingError: "): return "raised " & s.failed
    inc refusedBoth
    return ""
  # `$` writes a number kept as text without quotes: the trees alone do not
  # tell it from a string.
  if s.written != p.written or not sameTree(a, b):
    return "stock: " & s.written & " | patched: " & p.written
  inc parsedBoth

proc shown(text: string): string =
  if text.len <= 300: text.escape() else: text[0 ..< 300].escape() & "… (" & $text.len & " bytes)"

template agree(text: string, rawIntegers = false, rawFloats = false) =
  block:
    let t = text
    let difference = differs(t, rawIntegers, rawFloats)
    if difference.len > 0:
      checkpoint "on " & shown(t)
      checkpoint difference
      fail()

# ---- generated text ---------------------------------------------------------

proc blank(rng: var Rand): string =
  for _ in 0 ..< rng.rand(2):
    case rng.rand(11)
    of 0, 1, 2: result.add ' '
    of 3: result.add '\n'
    of 4: result.add '\t'
    of 5: result.add '\r'
    of 6: result.add "\r\n"
    of 7: result.add "// a comment " & $rng.rand(99) & ["\n", "\r", "\r\n"][rng.rand(2)]
    of 8: result.add "/* a * comment / " & ["", "\n", "\r\n", "**"][rng.rand(3)] & "*/"
    else: discard

proc aString(rng: var Rand): string =
  ## A string as JSON writes one and as the stock lexer also takes one.
  result = "\""
  for _ in 0 ..< rng.rand(10):
    case rng.rand(22)
    of 0: result.add "\\n"
    of 1: result.add "\\\""
    of 2: result.add "\\\\"
    of 3: result.add "\\/"
    of 4: result.add ["\\b", "\\f", "\\r", "\\t", "\\v", "\\'"][rng.rand(5)]
    of 5: result.add "\\u00" & toHex(rng.rand(0x1f), 2).toLowerAscii()
    of 6: result.add "\\u" & toHex(rng.rand(0x20 .. 0xd7ff), 4)
    of 7:
      let code = rng.rand(0x10000 .. 0x10ffff) - 0x10000
      result.add "\\u" & toHex(0xd800 + (code shr 10), 4) & "\\u" & toHex(0xdc00 + (code and 0x3ff), 4).toLowerAscii()
    of 8: result.add Rune(rng.rand(0x80 .. 0xd7ff)).toUTF8()
    of 9: result.add Rune(rng.rand(0x10000 .. 0x10ffff)).toUTF8()
    of 10: result.add "\\u" & toHex(rng.rand(0xe000 .. 0xffff), 4)
    of 11: result.add "\\u" & toHex(rng.rand(0xdc00 .. 0xdfff), 4)   # the second half alone
    of 12: result.add ["\\x", "\\a", "\\0", "\\ ", "\\é", "\\U0041"][rng.rand(5)] # no escape at all
    of 13: result.add ["\n", "\r", "\r\n", "\t", "\x01", "\x7f", "\x1b"][rng.rand(6)] # raw control characters
    of 14: result.add ["\xff", "\xc3", "\xe2\x82", "\xf0\x9f\x98", "\xc0\x80", "\xed\xa0\x80"][rng.rand(5)] # no UTF-8
    of 15: result.add "\\u0000"
    of 16: result.add ["'", "/", "//", "/*", "*/", "{", "}", "[", "]", ",", ":"][rng.rand(10)]
    else:
      for _ in 0 .. rng.rand(20):
        let c = char(rng.rand(0x20 .. 0x7e))
        if c notin {'"', '\\'}: result.add c
  result.add "\""

proc aNumber(rng: var Rand): string =
  case rng.rand(19)
  of 0: $rng.rand(-1000 .. 1000)
  of 1: $rng.rand(int32.high.int .. int.high)
  of 2: "12345678901234567890123"            # past an int64: kept as text
  of 3: $(rng.rand(2000.0) - 1000.0)
  of 4: $rng.rand(100) & "e" & $rng.rand(-20 .. 20)
  of 5: "-" & $rng.rand(100) & "." & $rng.rand(1000) & "E+" & $rng.rand(10)
  of 6: "0"
  of 7: "-0.0"
  of 8: ["9223372036854775807", "9223372036854775808", "-9223372036854775808", "-9223372036854775809"][rng.rand(3)]
  of 9: ["1e308", "1e309", "-1e309", "4.9e-324", "1e-400", "2.2250738585072014e-308", "0.1e-999"][rng.rand(6)]
  of 10: ["." & $rng.rand(99), "-." & $rng.rand(99), $rng.rand(99) & ".", "-" & $rng.rand(9) & "."][rng.rand(3)]
  of 11: ["-", ".", "-.", "1e", "1e+", "1E-", "-e5", ".e1", "e"][rng.rand(7)] # numbers that are none
  of 12: ["007", "-00", "00.5", "01e1"][rng.rand(3)]
  of 13: $rng.rand(1 .. 9) & repeat("0", rng.rand(1 .. 40))
  of 14: "0." & repeat("0", rng.rand(1 .. 30)) & $rng.rand(1 .. 999)
  of 15: $rng.rand(1 .. 9) & "." & $rng.rand(int.high)
  of 16: "0.1234567890123456789012345678901234567890e" & $rng.rand(-330 .. 330)
  of 17: "-0"
  else: $rng.rand(int.low .. int.high)

proc aValue(rng: var Rand, depth: int): string =
  case (if depth >= 6: rng.rand(4) else: rng.rand(8))
  of 0: result = aString(rng)
  of 1, 2: result = aNumber(rng)
  of 3: result = ["true", "false"][rng.rand(1)]
  of 4: result = "null"
  of 5, 6:
    result = "[" & blank(rng)
    let n = rng.rand(4)
    for i in 0 ..< n:
      if i > 0: result.add "," & blank(rng)
      result.add aValue(rng, depth + 1) & blank(rng)
    if n > 0 and rng.rand(9) == 0: result.add "," & blank(rng) # a comma before the bracket
    result.add "]"
  else:
    result = "{" & blank(rng)
    let n = rng.rand(4)
    for i in 0 ..< n:
      if i > 0: result.add "," & blank(rng)
      # (A key now and then twice: the last one's value in the first one's place.)
      result.add (if rng.rand(7) == 0: "\"k\"" else: aString(rng))
      result.add blank(rng) & ":" & blank(rng) & aValue(rng, depth + 1) & blank(rng)
    if n > 0 and rng.rand(9) == 0: result.add "," & blank(rng)
    result.add "}"

proc aDocument(rng: var Rand): string =
  (if rng.rand(15) == 0: "\xEF\xBB\xBF" else: "") & blank(rng) & aValue(rng, 0) & blank(rng)

const pieces = ["{", "}", "[", "]", ",", ":", "\"", "\"\"", "\"a\"", "\\", "\\u", "\\ud83d", "\\ude00", "\\u00e9",
  "\\n", "\\\"", "0", "1", "9", "12", "-", "+", ".", "e", "E", "true", "false", "null", "nul", "True", "nulll",
  "_", "a1", " ", "\t", "\n", "\r", "\r\n", "/", "//", "/*", "*/", "*", "\0", "\xEF\xBB\xBF", "\xEF\xBB", "\xff",
  "\xc3\xa9", "'", "\x0b", "\x0c", "\x01", "d800", "DC00", "00", "x", "\\u12", "\"k\":", "1,", "[1,2]", "{\"a\":1}"]

proc soup(rng: var Rand): string =
  ## Pieces of JSON in no order: mostly no document at all.
  for _ in 0 .. rng.rand(14):
    result.add pieces[rng.rand(pieces.high)]

proc mutated(rng: var Rand, text: string): string =
  ## `text` with a few bytes changed, dropped, doubled or put in, or cut short.
  result = text
  for _ in 0 .. rng.rand(3):
    if result.len == 0: return
    let at = rng.rand(result.high)
    case rng.rand(9)
    of 0: result[at] = char(rng.rand(255))
    of 1: result.delete(at .. min(result.high, at + rng.rand(3)))
    of 2: result.insert(pieces[rng.rand(pieces.high)], at)
    of 3: result.insert($result[at], at)
    of 4: result.setLen(at)
    of 5: result[at] = ['"', '\\', '\n', '\r', '\0', '{', ']', ',', ':', '/'][rng.rand(9)]
    of 6:
      # A piece of it moved somewhere else.
      let n = min(result.len - at, rng.rand(1 .. 12))
      let piece = result[at ..< at + n]
      result.insert(piece, rng.rand(result.high))
    of 7: result = result[at .. ^1]
    else: result[at] = char(ord(result[at]) xor (1 shl rng.rand(7)))

proc realDocuments(): seq[string] =
  ## JSON the repository holds: the samples as a frame gets them (each app's
  ## files inside, so long strings of escapes), the e2e scenes, the fixtures.
  const root = currentSourcePath().parentDir() / ".." / ".." / ".." / ".."
  var samples, e2e: seq[string]
  for path in walkDirRec(root / "repo" / "scenes"):
    if path.extractFilename() == "scenes.json": samples.add path
  sort samples # the same twelve on every machine
  for path in samples[0 ..< min(12, samples.len)]:
    let scenes = repoScenes(path)
    result.add $scenes
    result.add stock.pretty(scenes)
  for path in walkDir(root / "e2e" / "scenes"):
    if path.path.endsWith(".json"): e2e.add path.path
  sort e2e
  for path in e2e: result.add readFile(path)
  for name in ["app-config-fixtures.json", "event-fixtures.json", "events-contract.json", "services.json",
      "scene-icon-fixtures.json", "schedule-fixtures.json"]:
    if fileExists(root / "docs" / name): result.add readFile(root / "docs" / name)

suite "patched std/json: parseJson(text) is the stock one":
  test "what the stock parser takes, and what it refuses":
    for text in [
      # JSON.
      "null", "true", "false", "0", "-1", "1.5", "1e3", "\"\"", "[]", "{}", " [ 1 , 2 ] ", "{\"a\":{\"b\":[1,{\"c\":null}]}}",
      "\"\\u00e9\\ud83d\\ude00\\n\\t\\\\\\\"\\/\\b\\f\\r\"",
      # Not JSON, and taken: comments, a comma before a closing bracket,
      "// one\n[1, /* two */ 2]", "[1] // the end", "[1] /* never closed", "/**/1", "/***/1", "[1,]", "{\"a\":1,}",
      # a number with no digits before or after its dot, or none at all (kept as text),
      ".5", "-.5", "5.", "-5.", "-", ".", "-.", "1e", "1e+", "-e5", "[-]", "007", "1.e5", ".e5",
      # a line break or any other control character inside a string, a CR LF there as its CR,
      "\"a\nb\"", "\"a\rb\"", "\"a\r\nb\"", "\"a\tb\x01\"", "\"a\r\n\r\nb\"", "\"a\n\rb\"",
      # escapes JSON has not and escapes that are none,
      "\"\\v\\'\"", "\"\\x41\"", "\"\\a\"", "\"\\\n\"", "\"\\\\u0041\"",
      # the second half of a pair alone, U+0000,
      "\"\\udc00\"", "\"\\u0000\"", "\"a\\u0000b\"",
      # an escape cut short ends its string, as a string, and what follows is read as it comes,
      "\"abc\\u12", "\"abc\\u", "[\"x\\u00,1]", "\"\\ud83d\"", "\"\\ud83dx\"", "\"\\ud83d\\u0041\"", "\"\\ud83d\\u12",
      "\"\\ud83d\\", "[\"\\ud83d\\ud83d\"]", "{\"a\\u1\":1}", "[\"\\uzzzz\"]", "\"\\u00e\"", "\"\\uD83D\\uDE0\"",
      # a byte order mark before the text, bytes that are no UTF-8 inside a string,
      "\xEF\xBB\xBF[1]", "\xEF\xBB\xBF", "\xEF\xBB[1]", "\"\xff\xfe\"", "\"\xc3\"",
      # whatever follows a NUL, which ends the text,
      "[1]\0 anything", "\0", "[1,\0 2]", "\"a\0b\"", "[\"a\0b\"]", "1\0\0", "tru\0e", "{\"a\":1}\0}",
      # a key twice (the last value, in the first one's place), keys that are no JSON strings,
      "{\"a\":1,\"b\":2,\"a\":3}", "{\"\":1}", "{\"a\\nb\":1}",
      # numbers past an int64 or a float.
      "9223372036854775807", "9223372036854775808", "-9223372036854775809", "1e400", "-1e400", "1e-400",
      "123456789012345678901234567890.5", "0.1e1", "-0", "-0.0", "0e0", "00",
      # Refused.
      "", " ", "\n", "[", "]", "{", "}", "[1", "[1,", "[1 2]", "{\"a\"}", "{\"a\":}", "{\"a\" 1}", "{a:1}", "{1:2}",
      "{\"a\":1 \"b\":2}", "[1],", "[1] 2", "[1]]", "nul", "nulll", "True", "NULL", "_", "truefalse", "true false",
      "'a'", "+1", "1+", "--1", "1.2.3", "1e5e5", "0x10", "\"", "\"abc", "\"abc\\", "\"abc\\\"", "[\"a\" \"b\"]",
      "[,]", "[,1]", "{,}", "{\"a\":1,,}", ":", ",", "/", "/ /", "/*", "*/", "\x0b1", "\x0c1", "\xff", "é",
      "[1]\n\n  x", "[1]\r\rx", "[1]\r\n\r\n   x", "{\n  \"a\": 1,\n  \"b\" 2\n}", "\xEF\xBB\xBF{\n\"a\" 1}", "\xEF\xBB\xBFx",
      "\"a\nb\" x", "\"a\r\nb\" x", "// c\r\nx", "/* c\n\r\n */ x", "[1 /* c \r c */ x]", "{\"a\":1}\n// c\n}",
    ]:
      agree text
      agree text, rawIntegers = true
      agree text, rawFloats = true
    check parsedBoth > 0 and refusedBoth > 0

  test "as deep as the stock parser goes":
    for depth in [1, 2, 31, 32, 33, 999, 1000, 1001, 1002, 1003, 1500]:
      agree repeat("[", depth) & repeat("]", depth)
      agree repeat("[", depth) & "1" & repeat("]", depth)
      agree repeat("{\"a\":", depth) & "1" & repeat("}", depth)
      agree repeat("[{\"a\":", depth div 2) & "null" & repeat("}]", depth div 2)
      agree repeat("[", depth)
      agree repeat("{\"a\":", depth)

  test "generated documents":
    var rng = initRand(20261226)
    for _ in 0 ..< 6000 * rounds:
      let text = aDocument(rng)
      agree text, rng.rand(7) == 0, rng.rand(7) == 0
    check parsedBoth > 3000

  test "generated documents, damaged":
    var rng = initRand(1226)
    for _ in 0 ..< 6000 * rounds:
      let text = mutated(rng, aDocument(rng))
      agree text, rng.rand(7) == 0, rng.rand(7) == 0
    check refusedBoth > 1000

  test "pieces in no order":
    var rng = initRand(26)
    for _ in 0 ..< 12000 * rounds:
      agree soup(rng)

  test "every prefix of documents":
    var rng = initRand(12)
    for _ in 0 ..< 40 * rounds:
      let text = aDocument(rng)
      for n in 0 .. text.len:
        agree text[0 ..< n]

  test "lexbase's buffer: text of 8192 bytes and its doublings, a line break at their ends":
    # The stock lexer reads 8192 bytes at a time up to the last line break
    # among them, and doubles its buffer when there is none.
    var rng = initRand(8192)
    for size in [8191, 8192, 8193, 16384, 16385]:
      for breakAt in [-1, 8190, 8191, 8192]:
        for ending in ["\n", "\r", "\r\n"]:
          # One string, a line break inside it or none, with the text's end
          # at `size`; then the same with tokens instead of one string.
          var inside = repeat('x', size)
          if breakAt in 0 ..< size - ending.len: inside[breakAt ..< breakAt + ending.len] = ending
          agree "\"" & inside & "\""
          agree "[\"" & inside & "\" 1]" # an error past the buffer: its line and column
          var list = "["
          var broken = breakAt < 0
          while list.len < size - 8:
            list.add $rng.rand(99999) & ","
            if not broken and list.len >= breakAt:
              list.add ending
              broken = true
          agree list & "1]"
          agree list & "x]"
    for _ in 0 ..< 40 * rounds:
      # Escapes, pairs, comments and line breaks wherever a buffer may end.
      var text = "["
      let target = 8192 * rng.rand(1 .. 2) + rng.rand(-12 .. 12)
      while text.len < target - 30:
        text.add [aString(rng), aNumber(rng), "true", "/* c */ null", "// c\r\n 1"][rng.rand(4)]
        text.add "," & blank(rng)
      text.add repeat(' ', max(0, target - 30 - text.len)) & "\"\\ud83d\\ude00\\u00e9\\n\r\n\"]"
      agree text
      agree mutated(rng, text)

  test "the repository's JSON, as it is and damaged":
    var rng = initRand(2026)
    let documents = realDocuments()
    check documents.len > 20
    var bytes = 0
    for text in documents:
      bytes += text.len
      agree text
      for _ in 0 ..< 2 * rounds:
        agree mutated(rng, text)
        # Cut short, anywhere and in the middle of an escape.
        agree text[0 ..< rng.rand(text.len)]
      let escape = text.find("\\u")
      if escape >= 0 and text.len < 100_000:
        for n in escape .. min(text.len, escape + 13): agree text[0 ..< n]
    check bytes > 1_000_000

  test "a path that ends at no object lets go of the node it ended at":
    # `return nil` over a `result` that held the node kept it for good.
    let node = patched.parseJson("""{"a": "a text", "b": [1, 2], "c": null}""")
    var found = 0
    proc look(times: int) =
      for _ in 0 ..< times:
        let own = patched.parseJson("""{"a": "a text of its own", "b": [1, 2]}""")
        if not patched.`{}`(own, "a", "x").isNil: inc found
        if not patched.`{}`(own, "b", "x", "y").isNil: inc found
        if not patched.`{}`(own, 3).isNil: inc found
      GC_fullCollect()
    look(100)
    let before = getOccupiedMem()
    look(2000)
    check getOccupiedMem() - before < 10_000
    check found == 0
    check patched.getStr(patched.`{}`(node, "a")) == "a text"
