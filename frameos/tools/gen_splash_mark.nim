## Rasterizes the FrameOS mark (src/frameos/utils/status_screen/frameos_mark.svg)
## for the boot splash of the ESP32's RGB LCDs
## (embedded/esp32/components/frameos_display/lcd_splash.c). The splash shows
## before the runtime and pixie are up, so the mark ships rasterized: the
## frame and each of the three squares as a layer of its own, anti-aliased,
## run-length encoded by row, so the squares can be recolored while it boots.
## The lines under it (what the boot is waiting for) are rendered here too,
## in the runtime's default font (Ubuntu Regular), the same way. All of it is
## one raw deflate stream in the image, inflated while the splash shows
## (docs/esp32-image-size.md "The boot splash, deflated"). Re-run after
## changing the SVG or a line:
##
##   cd frameos && nim r tools/gen_splash_mark.nim
##
import std/[dynlib, os, strutils, strformat, unicode]
import pixie
import zippy
import pixie/fileformats/svg as pixie_svg

const
  markHeight = 160
  svgPath = "../src/frameos/utils/status_screen/frameos_mark.svg"
  header = "../../embedded/esp32/components/frameos_display/include/lcd_splash_runs.h"
  fontPath = "../assets/compiled/fonts/Ubuntu-Regular.ttf"
  textSize = 22.0
  # lcd_splash.h's fos_lcd_splash_status_t, in order from 1.
  statusLines = ["Connecting to Wi-Fi", "Updating firmware", "Starting"]
  # A scene store says "Updating" (lcd_splash.h FOS_LCD_SPLASH_UPDATING): the
  # first word of line 1, drawn clipped to its width, so it costs no runs.
  updatingLine = 1
  updatingWord = "Updating"

let source = readFile(currentSourcePath().parentDir() / svgPath)
let open = source.find("<svg")
let groupOpen = source.find("<g", open)
let groupEnd = source.find(">", groupOpen) + 1
let svgHead = source[open ..< groupEnd]

# The four shapes in document order: the frame, then the squares from the
# bottom-left one to the top-right one.
var paths: seq[string] = @[]
var at = 0
while true:
  let start = source.find("<path", at)
  if start < 0:
    break
  let stop = source.find("/>", start) + 2
  paths.add(source[start ..< stop])
  at = stop
doAssert paths.len == 4, "the mark is a frame and three squares, found " & $paths.len & " paths"

let width = int(round(markHeight.float * 464.0 / 544.0))
var layers: seq[Image] = @[]
for path in paths:
  layers.add(newImage(pixie_svg.parseSvg(svgHead & path & "</g></svg>", width, markHeight)))

proc encode(layers: seq[Image], runs: var seq[uint16]): seq[int] =
  ## Appends the layers' rows to `runs` and returns where each row starts,
  ## and where the last one ends. A run is (length << 8) | (layer << 5) |
  ## alpha: `length` pixels (1..255) of layer `layer` (0 none, then the
  ## layers from 1) at coverage alpha/31.
  let (w, h) = (layers[0].width, layers[0].height)
  for y in 0 ..< h:
    result.add(runs.len)
    var current = -1
    var length = 0
    for x in 0 ..< w:
      var layer = 0
      var alpha = 0
      for i, image in layers:
        let a = int(image[x, y].a)
        if a > alpha:
          alpha = a
          layer = i + 1
      let alpha5 = (alpha * 31 + 127) div 255
      let cell = if alpha5 == 0: 0 else: (layer shl 5) or alpha5
      if cell == current and length < 255:
        inc length
      else:
        if length > 0:
          runs.add(uint16((length shl 8) or current))
        current = cell
        length = 1
    if length > 0:
      runs.add(uint16((length shl 8) or current))
  result.add(runs.len)
  doAssert runs.len < 65536

proc encodeText(image: Image, runs: var seq[uint8]): seq[int] =
  ## As `encode` for one layer, a byte a run: ((length - 1) << 5) | alpha,
  ## `length` pixels (1..8) at coverage alpha/31, a longer stretch as more
  ## runs. A row ends at its last inked pixel: the rest of it is the black
  ## the line is drawn over.
  for y in 0 ..< image.height:
    result.add(runs.len)
    var row: seq[int] = @[]
    for x in 0 ..< image.width:
      row.add((int(image[x, y].a) * 31 + 127) div 255)
    while row.len > 0 and row[^1] == 0:
      row.setLen(row.len - 1)
    var x = 0
    while x < row.len:
      var length = 1
      while length < 8 and x + length < row.len and row[x + length] == row[x]:
        inc length
      runs.add(uint8(((length - 1) shl 5) or row[x]))
      x += length
  result.add(runs.len)
  doAssert runs.len < 65536

var runs: seq[uint16] = @[]
let rows = encode(layers, runs)

# The status lines: white on transparent, one line height for all of them,
# each as wide as its text.
var font = newFont(readTypeface(currentSourcePath().parentDir() / fontPath))
font.size = textSize
font.paint = color(1, 1, 1, 1)
let lineHeight = int(ceil(font.defaultLineHeight)) + 2
var textRuns: seq[uint8] = @[]
var textRows: seq[int] = @[]
var textWidths: seq[int] = @[]
for line in statusLines:
  let arrangement = typeset(font, line)
  let lineWidth = int(ceil(arrangement.layoutBounds().x)) + 2
  let image = newImage(lineWidth, lineHeight)
  image.fillText(arrangement, translate(vec2(1, 1)))
  textWidths.add(lineWidth)
  let starts = encodeText(image, textRuns)
  for i in 0 ..< lineHeight:
    textRows.add(starts[i])
textRows.add(textRuns.len)
# Where the first word of the "Updating firmware" line ends: its runes'
# advance (the space after it has no ink), plus the pixel the line is
# shifted by when drawn.
doAssert statusLines[updatingLine].startsWith(updatingWord & " ")
let updatingRects = typeset(font, statusLines[updatingLine]).selectionRects
let updatingRect = updatingRects[updatingWord.runeLen - 1]
let updatingWidth = int(ceil(updatingRect.x + updatingRect.w)) + 1

proc deflated(bytes: string): string =
  ## A raw deflate stream: the smallest of zippy's and of the host's own
  ## zlib's strategies, read back before it is written.
  type
    ZStream {.pure.} = object
      nextIn: pointer
      availIn: cuint
      totalIn: culong
      nextOut: pointer
      availOut: cuint
      totalOut: culong
      msg, state, zalloc, zfree, opaque: pointer
      dataType: cint
      adler, reserved: culong
    DeflateInit2 = proc (s: ptr ZStream, level, meth, bits, mem, strategy: cint, version: cstring,
      size: cint): cint {.cdecl.}
    Deflate = proc (s: ptr ZStream, flush: cint): cint {.cdecl.}
    DeflateEnd = proc (s: ptr ZStream): cint {.cdecl.}
  result = compress(bytes, BestCompression, dfDeflate)
  for name in ["libz.so.1", "libz.dylib", "libz.so"]:
    let lib = loadLib(name)
    if lib.isNil: continue
    let
      init2 = cast[DeflateInit2](lib.symAddr("deflateInit2_"))
      run = cast[Deflate](lib.symAddr("deflate"))
      done = cast[DeflateEnd](lib.symAddr("deflateEnd"))
    for strategy in 0.cint .. 1.cint: # the default one and Z_FILTERED
      for memory in 1.cint .. 9.cint: # a smaller one ends its blocks sooner
        var stream: ZStream
        var buffer = newString(bytes.len + 1024)
        doAssert init2(addr stream, 9, 8, -15, memory, strategy, "1", sizeof(ZStream).cint) == 0
        stream.nextIn = unsafeAddr bytes[0]
        stream.availIn = bytes.len.cuint
        stream.nextOut = addr buffer[0]
        stream.availOut = buffer.len.cuint
        doAssert run(addr stream, 4) == 1 # Z_FINISH, Z_STREAM_END
        buffer.setLen(stream.totalOut.int)
        discard done(addr stream)
        if buffer.len < result.len: result = buffer
    break
  doAssert uncompress(result, dfDeflate) == bytes

# What the splash inflates to, in lcd_splash_runs.h's `struct fos_lcd_splash`:
# like bytes stand together, which is what deflate finds.
var bytes = ""
for run in runs: bytes.add(char(run shr 8))
for run in runs: bytes.add(char(run and 255))
for i in 0 ..< textRows.len - 1:
  doAssert textRows[i + 1] - textRows[i] < 256
  bytes.add(char(textRows[i + 1] - textRows[i]))
for run in textRuns: bytes.add(char(run))
let stream = deflated(bytes)

let lines = &"""/* Generated by frameos/tools/gen_splash_mark.nim from
 * frameos/src/frameos/utils/status_screen/frameos_mark.svg: do not edit. */
#pragma once
#include <stdint.h>

#define FOS_SPLASH_MARK_W {width}
#define FOS_SPLASH_MARK_H {markHeight}
#define FOS_SPLASH_MARK_RUN_COUNT {runs.len}

#define FOS_SPLASH_TEXT_COUNT {statusLines.len}
#define FOS_SPLASH_TEXT_H {lineHeight}
#define FOS_SPLASH_TEXT_MAX_W {max(textWidths)}
/* Line {updatingLine} clipped to this many pixels reads "{updatingWord}". */
#define FOS_SPLASH_TEXT_UPDATING_LINE {updatingLine}
#define FOS_SPLASH_TEXT_UPDATING_W {updatingWidth}

/* What FOS_SPLASH_DEFLATED inflates to. */
struct fos_lcd_splash {{
    /* The mark, row after row, each row's runs {width} pixels together: run i is
     * mark_lengths[i] pixels of mark_shades[i], (layer << 5) | alpha: layer
     * 0 none, 1 the frame, 2..4 the squares from the bottom-left one to the
     * top-right one, at coverage alpha/31. */
    uint8_t mark_lengths[FOS_SPLASH_MARK_RUN_COUNT];
    uint8_t mark_shades[FOS_SPLASH_MARK_RUN_COUNT];
    /* The lines (fos_lcd_splash_status_t i + 1), in Ubuntu Regular at {int(textSize)} px:
     *   0: "{statusLines[0]}"
     *   1: "{statusLines[1]}"
     *   2: "{statusLines[2]}"
     * each FOS_SPLASH_TEXT_W[i] wide. Row y of line i is the next
     * text_counts[i * FOS_SPLASH_TEXT_H + y] of text_runs. A run is
     * ((length - 1) << 5) | alpha: `length` pixels (1..8) at coverage
     * alpha/31. A row ends at its last inked pixel. */
    uint8_t text_counts[FOS_SPLASH_TEXT_COUNT * FOS_SPLASH_TEXT_H];
    uint8_t text_runs[{textRuns.len}];
}};

static const uint8_t FOS_SPLASH_TEXT_W[FOS_SPLASH_TEXT_COUNT] = {{
"""
var text = lines
proc table(values: seq[int]) =
  var line = "   "
  for value in values:
    line.add(&" 0x{value:02X},")
    if line.len > 94:
      text.add(line & "\n")
      line = "   "
  if line.strip().len > 0: text.add(line & "\n")
  text.add("};\n")
doAssert max(textWidths) < 256
table(textWidths)
text.add("\n/* A raw deflate stream of a struct fos_lcd_splash. */\n")
text.add(&"static const uint8_t FOS_SPLASH_DEFLATED[{stream.len}] = {{\n")
var streamBytes: seq[int]
for c in stream: streamBytes.add(ord(c))
table(streamBytes)
let path = currentSourcePath().parentDir() / header
writeFile(path, text)
echo "wrote ", path.normalizedPath(), " (", width, "x", markHeight, " and ", statusLines.len, " lines: ",
  bytes.len, " bytes, deflated ", stream.len, ")"
