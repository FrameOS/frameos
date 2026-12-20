## Pair positioning behind an extension lookup (GPOS lookup type 9), where a
## big font keeps its kerning (every FiraGO face does): read by the whole
## parse (opentype.nim) and by the reader of a file where it lies
## (filefont.nim) alike. From upstream pixie (2911810), with the file reader
## and the shipped FiraGO added.

import
  std/[os, tempfiles, unicode],
  flatty/binny, pixie, pixie/fontformats/[filefont, opentype]

proc words(values: openArray[int]): string =
  ## Encodes big-endian words for small OpenType test tables.
  for value in values:
    result.add(char((value shr 8) and 255))
    result.add(char(value and 255))

proc writeOffset(data: var string, position, value: int) =
  ## Writes a big-endian 32-bit table offset.
  for i in 0 ..< 4:
    data[position + i] = char((value shr ((3 - i) * 8)) and 255)

proc positioning(pair: string, extensionOffset = 0): string =
  ## Wraps a pair table in a direct or extended GPOS lookup.
  let lookupType =
    if extensionOffset == 0:
      2
    else:
      9
  result = words([1, 0, 0, 0, 10, 1, 4, lookupType, 0, 1, 8])
  if extensionOffset > 0:
    result.add(words([1, 2, 0, 0]))
    result.writeOffset(26, extensionOffset)
    result.setLen(22 + extensionOffset)
  result.add(pair)

const plex = "tests/fonts/IBMPlexSans-Regular_2.ttf"

let scratch = createTempDir("pixie-kerning-", "")

proc fontDataWithPositioning(positioning: string): string =
  ## Substitutes a synthetic positioning table into an existing valid font.
  result = readFile(plex)
  let count = result.readUint16(4).swap().int
  for i in 0 ..< count:
    let record = 12 + i * 16
    if result[record ..< record + 4] == "GPOS":
      result.writeOffset(record + 8, result.len)
      result.writeOffset(record + 12, positioning.len)
      result.add(positioning)
      return
  doAssert false, "The test font must contain a GPOS table"

proc fontWithPositioning(positioning: string): OpenType =
  parseOpenType(fontDataWithPositioning(positioning))

proc fileWithPositioning(positioning: string): FileFont =
  ## The same font, read where it lies.
  let
    data = fontDataWithPositioning(positioning)
    path = scratch / "font.ttf"
  writeFile(path, data)
  openFileFont(path, data.len)

proc expectMalformed(positioning: string) =
  ## Requires malformed extension data to raise the public Pixie error, from
  ## both readers.
  var failed = false
  try:
    discard fontWithPositioning(positioning)
  except PixieError:
    failed = true
  doAssert failed
  failed = false
  try:
    discard fileWithPositioning(positioning)
  except PixieError:
    failed = true
  doAssert failed

block:
  let
    original = openFileFont(plex, readFile(plex).len)
    left = original.glyphIdOf('A'.int32)
    right = original.glyphIdOf('V'.int32)
    pairs = [
      words([1, 12, 4, 0, 1, 18, 1, 1, left, 1, right, -49]),
      words([
        2, 24, 4, 0, 30, 38, 2, 2, 0, 0, 0, -49,
        1, 1, left, 1, left, 1, 1, 1, right, 1, 1
      ])
    ]
  echo "Testing direct and extended glyph and class kerning"
  for pair in pairs:
    for extensionOffset in [0, 8, 70_000]:
      let font = fontWithPositioning(positioning(pair, extensionOffset))
      doAssert font.getKerningAdjustment(Rune('A'), Rune('V')) == -49
      doAssert font.getKerningAdjustment(Rune('A'), Rune('A')) == 0
      doAssert font.getKerningAdjustment(Rune('V'), Rune('A')) == 0
      let file = fileWithPositioning(positioning(pair, extensionOffset))
      doAssert file.kerning(left, right) == -49
      doAssert file.kerning(left, left) == 0
      doAssert file.kerning(right, left) == 0

  echo "Testing malformed positioning extensions"
  var invalid = positioning(pairs[0], 8)
  invalid[23] = char(2)
  expectMalformed(invalid)
  invalid = positioning(pairs[0], 8)
  invalid.writeOffset(26, 0)
  expectMalformed(invalid)
  invalid.writeOffset(26, int(uint32.high))
  expectMalformed(invalid)
  invalid = positioning(pairs[0], 8)
  invalid.setLen(29)
  expectMalformed(invalid)

block:
  # The shipped FiraGO kerns: every pair positioning lookup it has is behind
  # an extension, so before this it was set with no kerning at all.
  let path = "../assets/copied/fonts/FiraGO-Regular.ttf"
  if not fileExists(path):
    echo "no ", path, ": skipped (pixie checked out by itself)"
  else:
    let
      whole = readTypeface(path)
      file = openTypefaceFile(path)
    doAssert whole.getKerningAdjustment(Rune('A'), Rune('V')) < 0
    doAssert whole.getKerningAdjustment(Rune('T'), Rune('o')) < 0
    for l in 0x20 .. 0x17F:
      for r in 0x41 .. 0x7A:
        doAssert file.getKerningAdjustment(Rune(l), Rune(r)) ==
          whole.getKerningAdjustment(Rune(l), Rune(r)), $l & " " & $r
    echo "FiraGO kerns, the file as the whole parse"

removeDir(scratch)
