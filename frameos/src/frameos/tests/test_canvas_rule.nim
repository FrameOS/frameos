import std/[json, os, strutils, unittest]

import frameos/canvas_rule

# The canvas rule (canvas/fos_canvas_rule.c), held to its corpus,
# docs/device-limits-fixtures.json. The same replay runs against the wasm
# runtime's exports (frameos/tools/wasm_canvas_rule.mjs), which is where the
# control planes read the rule.

const MiB = 1024 * 1024

# The rule's answers as ints, so a check reads as its sum does.
proc buffer(width, height, format: int): int = panelBufferBytes(width.cint, height.cint, format.cint).int
proc bits(width, height, format: int): int = canvasBits(width.cint, height.cint, format.cint).int
proc bytes(width, height, format: int): int = canvasBytes(width.cint, height.cint, format.cint).int
proc shares(width, height, psram, format, rotate: int): int =
  boardSharesPanel(width.cint, height.cint, psram.uint32, format.cint, rotate.cint).int
proc needs(width, height, format, frameBuffers: int): int =
  ## As the firmware asks, which knows its bus; below 0, as a plane does.
  if frameBuffers < 0: boardRenderPsramBytes(width.cint, height.cint, format.cint).int
  else: renderPsramSum(canvasBytes(width.cint, height.cint, format.cint),
    panelBufferBytes(width.cint, height.cint, format.cint), frameBuffers.uint32).int

let fixtures = parseJson(readFile(currentSourcePath().parentDir / ".." / ".." / ".." / ".." / "docs" /
  "device-limits-fixtures.json"))

proc versionNumbers(node: JsonNode): array[3, cint] =
  ## A FrameOS version as its three numbers ("v2026.11.6+sha"), 0.0.0 for one
  ## that is no version: what a plane hands the rule.
  if node.isNil or node.kind != JString:
    return
  var text = node.getStr().strip()
  if text.startsWith("v"):
    text = text[1 .. ^1]
  let parts = text.split('+')[0].split('.')
  var numbers: array[3, cint]
  for index, part in parts:
    if part.len == 0 or not part.allCharsInSet(Digits):
      return
    if index < 3:
      numbers[index] = part.parseInt().cint
  numbers

suite "the canvas rule":
  test "a board's ceiling, its canvas and what the canvas costs here: the corpus":
    for fixture in fixtures["cases"]:
      let
        width = fixture["width"].getInt().cint
        height = fixture["height"].getInt().cint
        psram = fixture["psramBytes"].getInt().uint32
        format = fixture{"pixelFormat"}.getInt(0).cint
        rotate = if fixture{"rotate"}.isNil or fixture{"rotate"}.kind != JInt: -1.cint
                 else: fixture["rotate"].getInt().cint
        heap = boardHeapBytes(width, height, psram, format, rotate)
        overhead = boardOverheadBytes(width, height, format)
      checkpoint fixture["name"].getStr()
      check int(heap + overhead) == fixture["memoryBytes"].getInt()
      check overhead.int == fixture["previewOverheadBytes"].getInt()
      check canvasBits(width, height, format).float == fixture["canvasBytesPerPixel"].getFloat() * 8

  test "the rotation a firmware's canvas goes by: the corpus":
    for fixture in fixtures["canvasRotation"]["cases"]:
      let
        version = versionNumbers(fixture{"firmwareVersion"})
        format = fixture{"pixelFormat"}.getInt(0).cint
        rotate = if fixture{"rotate"}.isNil or fixture{"rotate"}.kind != JInt: -1.cint
                 else: fixture["rotate"].getInt().cint
        expected = if fixture["expected"].kind == JInt: fixture["expected"].getInt() else: -1
      checkpoint $fixture
      check canvasRotation(format, rotate, version[0], version[1], version[2]).int == expected

  test "a panel's buffer is its packed picture":
    check buffer(800, 480, 1) == 100 * 480 # one bit a pixel
    check buffer(801, 480, 1) == 101 * 480 # rows of whole bytes
    check buffer(800, 480, 2) == 2 * 100 * 480 # two planes of one bit
    check buffer(800, 480, 3) == 2 * 100 * 480
    check buffer(128, 296, 4) == 32 * 296 # four greys, two bits
    check buffer(127, 296, 5) == 32 * 296
    check buffer(800, 480, 6) == 400 * 480 # a nibble a pixel
    check buffer(1200, 1600, 7) == 600 * 1600
    check buffer(1872, 1404, 8) == 936 * 1404
    check buffer(480, 480, 9) == 480 * 480 * 2 # RGB565
    check buffer(0, 480, 7) == 0
    check buffer(800, -1, 7) == 0
    # A format nobody named, or one past the table: four bits a pixel.
    for format in [0, 10, 99, -1]:
      check buffer(801, 480, format) == 401 * 480

  test "the canvas by its panel":
    check bits(1872, 1404, 8) == 4
    check bits(800, 480, 1) == 8
    check bits(800, 480, 4) == 8
    for format in [0, 2, 3, 5, 6, 7, 9, 10, 99, -1]:
      check bits(800, 480, format) == 16
    check bits(0, 0, 7) == 0
    check bytes(0, 480, 7) == 0
    check bytes(1872, 1404, 8) == 936 * 1404
    check bytes(1871, 3, 8) == 936 * 3 # rows of whole bytes
    check bytes(800, 480, 1) == 800 * 480
    check bytes(800, 480, 7) == 800 * 480 * 2

  test "where the canvas and the panel's picture are one block":
    # A sixteen-grey panel unturned: the canvas is the picture, byte for byte.
    check shares(1872, 1404, 8 * MiB, 8, 0) == CanvasIsPicture
    check shares(1872, 1404, 8 * MiB, 8, 90) == CanvasApart
    check shares(1872, 1404, 8 * MiB, 8, -1) == CanvasApart
    # A colour panel where the two apart take more than half the PSRAM: the
    # E1004 on 8 MB (3.84 + 0.96 MB), turned too. Not on 16 MB, not at 800x480.
    check shares(1200, 1600, 8 * MiB, 7, 0) == CanvasHoldsPicture
    check shares(1200, 1600, 8 * MiB, 7, 180) == CanvasHoldsPicture
    check shares(1200, 1600, 8 * MiB, 7, -1) == CanvasApart
    check shares(1200, 1600, 16 * MiB, 7, 0) == CanvasApart
    check shares(800, 480, 8 * MiB, 7, 0) == CanvasApart
    check shares(800, 480, 8 * MiB, 5, 0) == CanvasApart
    # No other panel shares: black and white, an LCD, one nobody named.
    for format in [0, 1, 2, 3, 4, 9]:
      check shares(1200, 1600, 8 * MiB, format, 0) == CanvasApart

  test "the PSRAM a panel needs before the firmware renders for it":
    # 800x480 black and white: a luma canvas, the packed bits and the reserve.
    check needs(800, 480, 1, 0) == 800 * 480 + 100 * 480 + 1536 * 1024
    # The same size in colour: 565, a nibble a pixel packed, the reserve.
    check needs(800, 480, 7, 0) == 800 * 480 * 2 + 400 * 480 + 1536 * 1024
    # An RGB LCD scans three frame buffers beside its packed one; a QSPI
    # AMOLED two. With no bus said, an RGB565 panel is taken for the first.
    check needs(480, 480, 9, 3) == 5 * 480 * 480 * 2 + 1536 * 1024
    check needs(466, 466, 9, 2) == 4 * 466 * 466 * 2 + 1536 * 1024
    check needs(480, 480, 9, -1) == needs(480, 480, 9, 3)
    check needs(1200, 1600, 7, -1) < 8 * MiB
    # With no size it is the reserve alone: what the renderer needs beside any panel.
    check needs(0, 0, 7, -1) == 1536 * 1024
    check shares(0, 0, 8 * MiB, 8, 0) == CanvasApart
    # A 13.3" panel does not fit a 2 MB module.
    check needs(1200, 1600, 7, -1) > 2 * MiB
