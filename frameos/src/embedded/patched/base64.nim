# The embedded build's copy of Nim 2.2's lib/pure/base64.nim (config.nims,
# patchFile, frameosEmbedded only). Three changes, each with the same results
# and the same errors as the stock module on every input:
# - `decode` raises its "Invalid base64 format character" error from one
#   out-of-line proc, where the stock template built the message inline at
#   each of its nine reads (decode was 3.3 KB of the ESP32-S3 image; 2 KB
#   less this way).
# - `decode` reads a group's characters in one loop, not at nine places, and
#   writes its bytes where they go without asking the string each time (it was
#   959 bytes after the first change).
# - `encode` is one loop over one alphabet, picked before it, where the stock
#   template was written out once per alphabet with every index checked (1073
#   bytes).
# tests/test_patched_base64.nim holds the module to what the stock one does,
# and tests/test_patched_base64_stock.nim to the stock module itself, on
# every short text and on random ones.
when NimMajor != 2 or NimMinor != 2:
  {.error: "re-derive src/embedded/patched/base64.nim from this Nim's lib/pure/base64.nim".}

const fosBase64Patched* = true

#
#
#            Nim's Runtime Library
#        (c) Copyright 2010 Andreas Rumpf
#
#    See the file "copying.txt", included in this
#    distribution, for details about the copyright.
#

## This module implements a base64 encoder and decoder.
##
## Unstable API.
##
## Base64 is an encoding and decoding technique used to convert binary
## data to an ASCII string format.
## Each Base64 digit represents exactly 6 bits of data. Three 8-bit
## bytes (i.e., a total of 24 bits) can therefore be represented by
## four 6-bit Base64 digits.

##[
# Basic usage
## Encoding data
]##

runnableExamples:
  let encoded = encode("Hello World")
  assert encoded == "SGVsbG8gV29ybGQ="

##
## Apart from strings you can also encode lists of integers or characters:
##

runnableExamples:
  let encodedInts = encode([1'u8,2,3])
  assert encodedInts == "AQID"
  let encodedChars = encode(['h','e','y'])
  assert encodedChars == "aGV5"

##[
## Decoding data
]##

runnableExamples:
  let decoded = decode("SGVsbG8gV29ybGQ=")
  assert decoded == "Hello World"

##[
## URL Safe Base64
]##

runnableExamples:
  assert encode("c\xf7>", safe = true) == "Y_c-"
  assert encode("c\xf7>", safe = false) == "Y/c+"

## See also
## ========
##
## * `hashes module<hashes.html>`_ for efficient computations of hash values for diverse Nim types
## * `md5 module<md5.html>`_ for the MD5 checksum algorithm
## * `sha1 module<sha1.html>`_ for the SHA-1 checksum algorithm

template cbBase(a, b): untyped = [
  'A', 'B', 'C', 'D', 'E', 'F', 'G', 'H', 'I', 'J', 'K', 'L', 'M',
  'N', 'O', 'P', 'Q', 'R', 'S', 'T', 'U', 'V', 'W', 'X', 'Y', 'Z',
  'a', 'b', 'c', 'd', 'e', 'f', 'g', 'h', 'i', 'j', 'k', 'l', 'm',
  'n', 'o', 'p', 'q', 'r', 's', 't', 'u', 'v', 'w', 'x', 'y', 'z',
  '0', '1', '2', '3', '4', '5', '6', '7', '8', '9', a, b]

const
  cb64 = cbBase('+', '/')
  cb64safe = cbBase('-', '_')

const
  invalidChar = 255

template encodeSize(size: int): int = (size div 3 + size) + 6

template encodeImpl() {.dirty.} =
  ## encodes `s` into base64 representation.
  # FrameOS: one loop for whole groups and the last, shorter one, over the
  # alphabet `safe` picks. No index here can be out of range, so none is
  # checked: `inputIndex + 1` and `+ 2` are read only where `left` says they
  # are there, and a group's four characters are written where
  # `encodeSize(s.len)`, which is at least four characters a group begun, made
  # room for them.
  {.push checks: off.}
  let alphabet = if safe: unsafeAddr cb64safe else: unsafeAddr cb64
  result.setLen(encodeSize(s.len))
  let output = cast[ptr UncheckedArray[char]](addr result[0])
  var
    inputIndex = 0
    outputIndex = 0
  while inputIndex < s.len:
    let left = s.len - inputIndex
    var n = uint32(s[inputIndex]) shl 16
    if left > 1: n = n or uint32(s[inputIndex + 1]) shl 8
    if left > 2: n = n or uint32(s[inputIndex + 2])
    output[outputIndex] = alphabet[n shr 18]
    output[outputIndex + 1] = alphabet[(n shr 12) and 63]
    output[outputIndex + 2] = if left > 1: alphabet[(n shr 6) and 63] else: '='
    output[outputIndex + 3] = if left > 2: alphabet[n and 63] else: '='
    inputIndex += 3
    outputIndex += 4
  {.pop.}
  result.setLen(outputIndex)

proc encode*[T: byte|char](s: openArray[T], safe = false): string =
  ## Encodes `s` into base64 representation.
  ##
  ## If `safe` is `true` then it will encode using the
  ## URL-Safe and Filesystem-safe standard alphabet characters,
  ## which substitutes `-` instead of `+` and `_` instead of `/`.
  ## * https://en.wikipedia.org/wiki/Base64#URL_applications
  ## * https://tools.ietf.org/html/rfc4648#page-7
  ##
  ## **See also:**
  ## * `decode proc<#decode,string>`_ for decoding a string
  runnableExamples:
    assert encode("Hello World") == "SGVsbG8gV29ybGQ="
    assert encode(['n', 'i', 'm']) == "bmlt"
    assert encode(@['n', 'i', 'm']) == "bmlt"
    assert encode([1'u8, 2, 3, 4, 5]) == "AQIDBAU="
  encodeImpl()

proc encode*[T: SomeInteger and not byte](s: openArray[T], safe = false): string
  {.deprecated: "use `byte` or `char` instead".} =
  encodeImpl()

proc encodeMime*(s: string, lineLen = 75.Positive, newLine = "\r\n",
                 safe = false): string =
  ## Encodes `s` into base64 representation as lines.
  ## Used in email MIME format, use `lineLen` and `newline`.
  ##
  ## This procedure encodes a string according to MIME spec.
  ##
  ## If `safe` is `true` then it will encode using the
  ## URL-Safe and Filesystem-safe standard alphabet characters,
  ## which substitutes `-` instead of `+` and `_` instead of `/`.
  ## * https://en.wikipedia.org/wiki/Base64#URL_applications
  ## * https://tools.ietf.org/html/rfc4648#page-7
  ##
  ## **See also:**
  ## * `encode proc<#encode,openArray[T]>`_ for encoding an openArray
  ## * `decode proc<#decode,string>`_ for decoding a string
  runnableExamples:
    assert encodeMime("Hello World", 4, "\n") == "SGVs\nbG8g\nV29y\nbGQ="
  template cpy(l, src, idx) =
    b = l
    while i < b:
      result[i] = src[idx]
      inc i
      inc idx

  if s.len == 0: return
  let e = encode(s, safe)
  if e.len <= lineLen or newLine.len == 0:
    return e
  result = newString(e.len + newLine.len * ((e.len div lineLen) - int(e.len mod lineLen == 0)))
  var i, j, k, b: int = 0
  let nd = e.len - lineLen
  while j < nd:
    cpy(i + lineLen, e, j)
    cpy(i + newLine.len, newLine, k)
    k = 0
  cpy(result.len, e, j)

proc initDecodeTable*(): array[256, char] =
  # computes a decode table at compile time
  result = default(array[256, char])
  for i in 0 ..< 256:
    let ch = char(i)
    var code = invalidChar
    if ch >= 'A' and ch <= 'Z': code = i - 0x00000041
    if ch >= 'a' and ch <= 'z': code = i - 0x00000047
    if ch >= '0' and ch <= '9': code = i + 0x00000004
    if ch == '+' or ch == '-': code = 0x0000003E
    if ch == '/' or ch == '_': code = 0x0000003F
    result[i] = char(code)

const
  decodeTable = initDecodeTable()

proc raiseInvalidChar(s: string, inputIndex: int) {.noinline, noreturn.} =
  # The stock message, built in one place instead of at each of decode's
  # nine reads.
  raise newException(ValueError,
    "Invalid base64 format character `" & s[inputIndex] &
    "` (ord " & $s[inputIndex].ord & ") at location " & $inputIndex & ".")

proc decode*(s: string): string =
  ## Decodes string `s` in base64 representation back into its original form.
  ## The initial whitespace is skipped.
  ##
  ## **See also:**
  ## * `encode proc<#encode,openArray[T]>`_ for encoding an openarray
  runnableExamples:
    assert decode("SGVsbG8gV29ybGQ=") == "Hello World"
    assert decode("  SGVsbG8gV29ybGQ=") == "Hello World"
  result = ""
  if s.len == 0: return

  proc decodeSize(size: int): int =
    return (size * 3 div 4) + 6

  # pre allocate output string once
  result.setLen(decodeSize(s.len))
  # FrameOS: a group's bytes are written through this, with no check: a group
  # of four characters read gives three bytes, the last group of two or three
  # one or two, and `decodeSize(s.len)` is more than three bytes for every
  # four characters of `s`.
  let output = cast[ptr UncheckedArray[char]](addr result[0])
  var
    inputIndex = 0
    outputIndex = 0
    inputLen = s.len
    inputEnds = 0
  # strip trailing characters
  while inputLen > 0 and s[inputLen - 1] in {'\n', '\r', ' ', '='}:
    dec inputLen
  inputEnds = inputLen - 4
  # FrameOS: the stock module's hot loop (four characters at a time, white
  # space skipped before each four) and its last two or three characters, as
  # one loop: a turn reads `count` characters where the stock read them, in
  # the same order with the same checks, so the first one that is no base64
  # character, or that lies past the end of `s` (white space skipped can put
  # a group of four there), raises what it raised.
  while true:
    var count = 4
    if inputIndex <= inputEnds:
      while s[inputIndex] in {'\n', '\r', ' '}:
        inc inputIndex
    else:
      # do the last 2 or 3 characters
      count = abs((inputIndex - inputLen) mod 4)
      if count < 2: break
    var n = 0'u32
    for _ in 0 ..< count:
      let x = uint32(decodeTable[ord(s[inputIndex])])
      if x == invalidChar:
        raiseInvalidChar(s, inputIndex)
      n = (n shl 6) or x
      inc inputIndex
    n = n shl (6 * (4 - count))
    output[outputIndex] = char((n shr 16) and 255)
    if count > 2: output[outputIndex + 1] = char((n shr 8) and 255)
    if count > 3: output[outputIndex + 2] = char(n and 255)
    outputIndex += count - 1
    if count < 4: break
  result.setLen(outputIndex)
