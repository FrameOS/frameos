## The embedded build's base64 (patched/base64.nim) against the module it
## stands in for, Nim's own std/base64, both in one program: the same string
## or the same error for every text the two are given. `encode` and `decode`
## are written differently there (one loop each), so "the same" is checked
## here, on every short text over the characters that matter and on random
## ones, not argued.
##
## Built WITHOUT the patch (no .nims beside this file): `std/base64` is the
## stock module, and the patched one is imported by its path.
##
## As the suite runs it: 588,609 texts, a few seconds. `-d:base64Long` runs
## 16 million (every text a character longer, 4 million random ones: a
## minute), for a change to the module.

import std/[base64, random, unittest]
import ../patched/base64 as patched

when declared(base64.fosBase64Patched):
  {.error: "built with a patchFile for base64: std/base64 must be the stock module here".}

type Outcome = object
  text: string ## what came back
  error: string ## or what was raised: the exception's name and message

proc outcome(run: proc (): string): Outcome =
  try:
    result.text = run()
  except ValueError as e:
    result.error = "ValueError: " & e.msg
  except IndexDefect as e:
    result.error = "IndexDefect: " & e.msg
  except CatchableError as e:
    result.error = "other: " & $e.name & ": " & e.msg
  except Defect as e:
    result.error = "defect: " & $e.name & ": " & e.msg

proc stockDecode(s: string): Outcome =
  outcome(proc (): string = base64.decode(s))

proc patchedDecode(s: string): Outcome =
  outcome(proc (): string = patched.decode(s))

const
  long = defined(base64Long)
  allTo = if long: 5 else: 4 ## the longest text over the fifteen characters
  fewTo = if long: 9 else: 7 ## and over the six
  randomRounds = if long: 4_000_000 else: 200_000

var decodes, raised, indexDefects: int

proc sameDecode(s: string): bool =
  let
    want = stockDecode(s)
    got = patchedDecode(s)
  inc decodes
  if want.error.len > 0: inc raised
  if want.error.len > 11 and want.error[0 .. 10] == "IndexDefect": inc indexDefects
  if want != got:
    checkpoint "decode " & s.repr & ": stock " & want.repr & ", patched " & got.repr
    return false
  true

proc sameEncode(s: string): bool =
  var bytes = newSeq[byte](s.len)
  for i, c in s: bytes[i] = byte(c)
  for safe in [false, true]:
    let want = base64.encode(s, safe)
    if patched.encode(s, safe) != want or patched.encode(bytes, safe) != want or
        base64.encode(bytes, safe) != want:
      checkpoint "encode " & s.repr & " safe=" & $safe
      return false
    # A view into a longer text, as `encode(text.toOpenArray(a, b))` gives.
    let padded = "xy" & s & "z"
    if patched.encode(padded.toOpenArray(2, 1 + s.len), safe) != want:
      checkpoint "encode of a view " & s.repr & " safe=" & $safe
      return false
  true

suite "patched base64 against std/base64":
  test "encode: every length to 300, every byte":
    var rng = initRand(20261226)
    var ok = true
    for n in 0 .. 300:
      for round in 0 ..< 8:
        var s = newString(n)
        for c in s.mitems:
          c = case round
            of 0: '\0'
            of 1: '\xff'
            else: char(rng.rand(255))
        ok = ok and sameEncode(s)
    var all = ""
    for i in 0 .. 255: all.add char(i)
    for shift in 0 .. 2:
      ok = ok and sameEncode(all[shift .. ^1] & all)
    check ok

  test "decode: every short text over what decode tells apart":
    # A base64 character of each alphabet, the padding, each white space the
    # module skips or strips, one it does not, a character that is nothing,
    # NUL (what stands after a string's last character) and a byte over 127.
    const alphabet = ['A', 'z', '9', '+', '/', '-', '_', '=', ' ', '\n', '\r', '\t', '$', '\0', '\xff']
    var ok = true
    for n in 0 .. allTo:
      var counter = newSeq[int](n)
      var s = newString(n)
      while true:
        for i in 0 ..< n: s[i] = alphabet[counter[i]]
        ok = sameDecode(s) and ok
        var at = 0
        while at < n:
          inc counter[at]
          if counter[at] < alphabet.len: break
          counter[at] = 0
          inc at
        if at == n: break
    check ok
    # Longer, over the few that decide where a group begins and ends.
    const few = ['A', '/', '=', ' ', '\n', '$']
    for n in allTo + 1 .. fewTo:
      var counter = newSeq[int](n)
      var s = newString(n)
      while true:
        for i in 0 ..< n: s[i] = few[counter[i]]
        ok = sameDecode(s) and ok
        var at = 0
        while at < n:
          inc counter[at]
          if counter[at] < few.len: break
          counter[at] = 0
          inc at
        if at == n: break
    check ok

  test "decode: random texts":
    var rng = initRand(7)
    const
      valid = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/-_"
      space = " \n\r"
    var ok = true
    for round in 0 ..< randomRounds:
      var s = ""
      case round mod 4
      of 0:
        # What an encoder wrote, sometimes wrapped, sometimes cut or hurt.
        var raw = newString(rng.rand(0 .. 90))
        for c in raw.mitems: c = char(rng.rand(255))
        s = case rng.rand(3)
          of 0: base64.encode(raw)
          of 1: base64.encode(raw, safe = true)
          of 2: base64.encodeMime(raw, lineLen = rng.rand(1 .. 20), newLine = "\n")
          else: base64.encodeMime(raw, lineLen = rng.rand(1 .. 20))
        for _ in 0 ..< rng.rand(0 .. 2):
          if s.len == 0: break
          case rng.rand(3)
          of 0: s.setLen(rng.rand(0 .. s.len))
          of 1: s[rng.rand(s.high)] = char(rng.rand(255))
          of 2: s.insert($space[rng.rand(space.high)], rng.rand(0 .. s.len))
          else: s.add "="
      of 1:
        # Base64 characters, white space and padding, in any order.
        for _ in 0 ..< rng.rand(0 .. 40):
          let pick = rng.rand(9)
          s.add(
            if pick < 6: valid[rng.rand(valid.high)]
            elif pick < 8: space[rng.rand(space.high)]
            elif pick == 8: '='
            else: char(rng.rand(255)))
      of 2:
        # Any bytes.
        s = newString(rng.rand(0 .. 24))
        for c in s.mitems: c = char(rng.rand(255))
      else:
        # White space before groups, so a group of four starts late.
        for _ in 0 ..< rng.rand(0 .. 6):
          for _ in 0 ..< rng.rand(0 .. 3): s.add space[rng.rand(space.high)]
          for _ in 0 ..< rng.rand(0 .. 5): s.add valid[rng.rand(valid.high)]
        for _ in 0 ..< rng.rand(0 .. 3): s.add "= \n"[rng.rand(2)]
      ok = sameDecode(s) and ok
    check ok

  test "the texts above reached every way decode ends":
    # Or the tests above compared nothing: results, the invalid character's
    # ValueError, and the IndexDefect of a group that white space moved past
    # the end of the text.
    check decodes > 580_000
    check raised > 100_000
    check indexDefects > 1_000
    check stockDecode("    A").error == "IndexDefect: index 5 not in 0 .. 4"
    check patchedDecode("    A").error == "IndexDefect: index 5 not in 0 .. 4"
