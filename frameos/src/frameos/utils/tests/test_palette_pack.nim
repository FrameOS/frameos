import std/unittest
import pixie

import ../dither
import ../palette_pack
from ../panel_damage import panelPoint

# A colour e-paper ESP32 whose canvas is 565 (the 1200x1600 Spectra 6 on an
# 8 MB board, the reTerminal E1004) packs its picture into the canvas's own
# bytes and keeps no panel buffer of its own (palette_pack.nim). These pin that
# the picture packed in place is the picture packed into a buffer of its own,
# and that both are what the packer gave before it stopped clearing its buffer.

proc paint(image: Image, seed: uint32) =
  ## Noise, a gradient and flat runs, so the dither clips and carries error.
  var s = seed
  for y in 0 ..< image.height:
    for x in 0 ..< image.width:
      s = s * 1664525'u32 + 1013904223'u32
      let
        noise = (s shr 24).int
        grad = (x * 255) div max(1, image.width - 1)
        r = if y < image.height div 2: grad else: noise
        g = if x < image.width div 3: 255 - grad else: (noise * 3) mod 256
        b = if y mod 7 == 0: 255 else: (grad + noise) mod 256
      image[x, y] = rgba(r.uint8, g.uint8, b.uint8, 255)

proc referencePack(image: Image; palette: seq[(int, int, int)];
    panelWidth, panelHeight, rotate: int): seq[uint8] =
  ## The packer as it was: clear the buffer, OR every pixel in.
  let
    bits = paletteBits(palette.len)
    pixelsPerByte = 8 div bits
    rowBytes = paletteRowBytes(panelWidth, palette.len)
  result = newSeq[uint8](rowBytes * panelHeight)
  image.forEachPaletteDithered(palette, x, y, index):
    let
      (px, py) = panelPoint(x, y, image.width, image.height, rotate)
      outputIndex = py * rowBytes + px div pixelsPerByte
    case bits
    of 8: result[outputIndex] = index.uint8
    of 4: result[outputIndex] = result[outputIndex] or (index shl ((1 - (px mod 2)) * 4)).uint8
    of 2: result[outputIndex] = result[outputIndex] or (index shl ((3 - (px mod 4)) * 2)).uint8
    of 1: result[outputIndex] = result[outputIndex] or (index shl (7 - (px mod 8))).uint8
    else: discard

proc canvasOver(format: PixelFormat, width, height: int, memory: var seq[uint8]): Image =
  let bytes =
    case format
    of pfRgb565: width * height * 2
    of pfRgbx: width * height * 4
    of pfGray8: width * height
    of pfGray4: ((width + 1) div 2) * height
  memory = newSeq[uint8](bytes)
  case format
  of pfRgb565: newImage565Over(width, height, memory[0].addr)
  of pfRgbx: newImageOver(width, height, memory[0].addr)
  of pfGray8: newImageGray8Over(width, height, memory[0].addr)
  of pfGray4: newImageGray4Over(width, height, memory[0].addr)

let palettes = @[
  ("Spectra 6", spectra6ColorPalette),
  ("seven colours", saturated7ColorPalette),
  ("four colours", saturated4ColorPalette),
  ("black and white", @[(0, 0, 0), (255, 255, 255)]),
]

for warm in [false, true]:
 suite "a colour picture packed into its own canvas, FrameOS " & (if warm: "Warm" else: "Neutral"):
  setup: setDitherWarm(warm)
  teardown: setDitherWarm(false)

  test "in place is the same bytes as into a buffer of its own":
    for (name, palette) in palettes:
      for format in [pfRgb565, pfRgbx, pfGray8]:
        for (width, height) in [(40, 30), (37, 23), (1, 5), (64, 1), (121, 17)]:
          for amp in [0, DitherJitterDefaultAmp]:
            ditherJitterAmp = amp
            var memory: seq[uint8]
            let canvas = canvasOver(format, width, height, memory)
            canvas.paint(uint32(width * 7919 + height + amp))
            let expected = referencePack(canvas, palette, width, height, 0)
            var own = newSeq[uint8](expected.len)
            check packPalette(canvas, cast[ptr UncheckedArray[uint8]](own[0].addr), own.len,
              palette, width, height, 0)
            check own == expected
            check packsInPlace(canvas, palette.len, width, height, 0)
            check packPalette(canvas, cast[ptr UncheckedArray[uint8]](memory[0].addr), expected.len,
              palette, width, height, 0)
            if memory[0 ..< expected.len] != expected:
              checkpoint name & " " & $format & " " & $width & "x" & $height & " amp " & $amp
              fail()
    ditherJitterAmp = DitherJitterDefaultAmp

  test "two colours pack 1 bit MSB-first across the whole row":
    let savedJitter = ditherJitterAmp
    ditherJitterAmp = 0
    defer: ditherJitterAmp = savedJitter
    let rows = @[@[0xA5'u8, 0x3C, 0xF0], @[0x01'u8, 0x80, 0x58]]
    var memory: seq[uint8]
    let canvas = canvasOver(pfRgbx, 21, 2, memory)
    for y in 0 ..< 2:
      for x in 0 ..< 21:
        let c = if ((rows[y][x div 8] shr (7 - (x mod 8))) and 1) == 1: 255'u8 else: 0'u8
        canvas[x, y] = rgba(c, c, c, 255)
    var own = newSeq[uint8](6)
    check packPalette(canvas, cast[ptr UncheckedArray[uint8]](own[0].addr), own.len,
      @[(0, 0, 0), (255, 255, 255)], 21, 2, 0)
    check own == @[0xA5'u8, 0x3C, 0xF0, 0x01, 0x80, 0x58]

  test "a buffer holding an old picture is written whole, not ORed into":
    var memory: seq[uint8]
    let canvas = canvasOver(pfRgb565, 33, 9, memory)
    canvas.paint(42)
    let expected = referencePack(canvas, spectra6ColorPalette, 33, 9, 0)
    var own = newSeq[uint8](expected.len)
    for i in 0 ..< own.len: own[i] = 0xff
    check packPalette(canvas, cast[ptr UncheckedArray[uint8]](own[0].addr), own.len,
      spectra6ColorPalette, 33, 9, 0)
    check own == expected

  test "turned, the pack goes into a buffer of its own as before":
    for rotate in [90, 180, 270]:
      let (canvasW, canvasH) = if rotate == 180: (24, 18) else: (18, 24)
      var memory: seq[uint8]
      let canvas = canvasOver(pfRgb565, canvasW, canvasH, memory)
      canvas.paint(uint32(rotate))
      let expected = referencePack(canvas, spectra6ColorPalette, 24, 18, rotate)
      var own = newSeq[uint8](expected.len)
      for i in 0 ..< own.len: own[i] = 0xa5
      check packPalette(canvas, cast[ptr UncheckedArray[uint8]](own[0].addr), own.len,
        spectra6ColorPalette, 24, 18, rotate)
      check own == expected
      # Never into its own bytes: the last canvas row lands in the first
      # packed bytes.
      check not packsInPlace(canvas, spectra6ColorPalette.len, 24, 18, rotate)
      let before = memory
      check not packPalette(canvas, cast[ptr UncheckedArray[uint8]](memory[0].addr), expected.len,
        spectra6ColorPalette, 24, 18, rotate)
      check memory == before

  test "turned inside its own canvas, the bytes are those of a buffer of its own":
    # Packed unturned at the canvas's head, then turned into its tail: what a
    # reTerminal E1004 held sideways does on its 8 MB (main.c
    # canvas_picture_offset). Sizes past a turning tile, and odd ones.
    for (name, palette) in palettes:
      for (panelW, panelH) in [(24, 18), (120, 160), (64, 33), (37, 70), (130, 41)]:
        for rotate in [90, 180, 270]:
          for amp in [0, DitherJitterDefaultAmp]:
            ditherJitterAmp = amp
            let (canvasW, canvasH) = if rotate == 180: (panelW, panelH) else: (panelH, panelW)
            var memory: seq[uint8]
            let canvas = canvasOver(pfRgb565, canvasW, canvasH, memory)
            canvas.paint(uint32(panelW * 131 + panelH + rotate + amp))
            let expected = referencePack(canvas, palette, panelW, panelH, rotate)
            let at = memory.len - expected.len
            check packsInTail(canvas, palette.len, panelW, panelH, rotate, at)
            check packPalette(canvas, cast[ptr UncheckedArray[uint8]](memory[at].addr), expected.len,
              palette, panelW, panelH, rotate)
            if memory[at .. ^1] != expected:
              checkpoint name & " " & $panelW & "x" & $panelH & " rotate " & $rotate & " amp " & $amp
              fail()
    ditherJitterAmp = DitherJitterDefaultAmp

  test "a canvas with no room to turn its picture in is refused, untouched":
    var memory: seq[uint8]
    let canvas = canvasOver(pfRgb565, 18, 24, memory)
    canvas.paint(9)
    let
      before = memory
      picture = paletteRowBytes(24, spectra6ColorPalette.len) * 18
    proc pack(at, rotate: int): bool =
      packPalette(canvas, cast[ptr UncheckedArray[uint8]](memory[at].addr), picture, spectra6ColorPalette, 24, 18, rotate)
    # Over the picture at the head, and past the canvas's end.
    check not pack(picture - 8, 90)
    check not pack(memory.len - picture + 8, 270)
    check memory == before
    # A 4-bit canvas is its picture's size: nowhere to turn it.
    var greyMemory: seq[uint8]
    let grey = canvasOver(pfGray4, 18, 24, greyMemory)
    check not packsInTail(grey, 7, 24, 18, 90, 18 * 24 div 4)
    # Another size, a view, and nothing to turn.
    check not packsInTail(canvas, 7, 24, 24, 90, picture)
    check not packsInTail(canvas.view(0, 0, 18, 12), 7, 12, 18, 90, 108)
    check not packsInTail(canvas, 7, 18, 24, 0, picture)

  test "what cannot hold its picture is refused, untouched":
    var memory: seq[uint8]
    let canvas = canvasOver(pfRgb565, 16, 16, memory)
    canvas.paint(7)
    let before = memory
    # A view of the canvas, another size, the wrong length.
    check not packsInPlace(canvas.view(0, 0, 8, 8), 7, 8, 8, 0)
    check not packsInPlace(canvas, 7, 32, 8, 0)
    check not packPalette(canvas, cast[ptr UncheckedArray[uint8]](memory[0].addr), 100,
      spectra6ColorPalette, 16, 16, 0)
    check memory == before
    # A 4-bit canvas has half a byte a pixel: room for a 4-bit picture, not
    # for an 8-bit one.
    var greyMemory: seq[uint8]
    let grey = canvasOver(pfGray4, 16, 16, greyMemory)
    check packsInPlace(grey, 7, 16, 16, 0)
    check not packsInPlace(grey, 17, 16, 16, 0)

# ------------------------------------------------------------- on two threads
#
# The pack's rows run on both cores of an ESP32 (palette_pack.nim, "on both
# cores"). Here pixie's `rowsRunner` is two real threads claiming rows one at
# a time as fos_rows.c hands them out, one of them stalling at random so the
# rows meet in every order the wait rule allows: the bytes must be the
# one-core loop's every time.

import std/atomics

var
  runnerNext: Atomic[int32]
  runnerFn: RowsProc
  runnerCtx: pointer
  runnerRows, runnerBlock: int32
  stallWorker: Atomic[int32] ## which worker stalls: 0, 1, or -1 for neither

proc stall(seed: var uint32) =
  seed = seed * 1664525'u32 + 1013904223'u32
  if (seed shr 28) < 5:
    var spin = 0
    for i in 0 ..< int((seed shr 16) and 2047):
      spin += i
    if spin == -1: echo spin

proc claimRows(worker: int32) {.gcsafe.} =
  {.cast(gcsafe).}:
    var seed = uint32(worker + 1) * 2654435761'u32
    while true:
      let first = runnerNext.fetchAdd(runnerBlock)
      if first >= runnerRows:
        return
      if stallWorker.load == worker:
        stall(seed)
      runnerFn(runnerCtx, worker, first, min(runnerRows, first + runnerBlock))

proc helperMain(worker: int32) {.thread.} =
  claimRows(worker)

proc twoThreads(fn: RowsProc, ctx: pointer, rows, blockRows: int32) {.cdecl, gcsafe, raises: [].} =
  {.cast(gcsafe).}:
    runnerFn = fn
    runnerCtx = ctx
    runnerRows = rows
    runnerBlock = max(1'i32, blockRows)
    runnerNext.store(0)
    var helper: Thread[int32]
    try:
      createThread(helper, helperMain, 1'i32)
    except CatchableError:
      claimRows(0)
      return
    claimRows(0)
    joinThread(helper)

for warm in [false, true]:
 suite "a colour picture packed on two cores, FrameOS " & (if warm: "Warm" else: "Neutral"):
  setup: setDitherWarm(warm)
  teardown: setDitherWarm(false)

  test "the bytes are the one-core loop's, whoever is slower":
    let savedRunner = rowsRunner
    let savedWorkers = rowsWorkers
    rowsRunner = twoThreads
    rowsWorkers = 2
    defer:
      rowsRunner = savedRunner
      rowsWorkers = savedWorkers
      ditherJitterAmp = DitherJitterDefaultAmp
    var checked = 0
    for (name, palette) in palettes:
      for format in [pfRgb565, pfRgbx, pfGray8, pfGray4]:
        # Big enough to be shared (64 K pixels), and odd sizes around it. Every
        # row is one wait for the row above, and a test binary shares its cores
        # with fifteen others on CI: a 2x40000 picture here was 40000 waits a
        # pack, 96% of the suite's, and timed the test out under that load.
        for (width, height) in [(320, 205), (257, 256), (1201, 57), (64, 1031)]:
          for amp in [0, DitherJitterDefaultAmp]:
            for who in [-1'i32, 0, 1]:
              stallWorker.store(who)
              ditherJitterAmp = amp
              var memory: seq[uint8]
              let canvas = canvasOver(format, width, height, memory)
              canvas.paint(uint32(width * 31 + height * 7 + amp + who + 1))
              let expected = referencePack(canvas, palette, width, height, 0)
              var own = newSeq[uint8](expected.len)
              for i in 0 ..< own.len: own[i] = 0x5a
              check packPalette(canvas, cast[ptr UncheckedArray[uint8]](own[0].addr), own.len,
                palette, width, height, 0)
              if own != expected:
                checkpoint name & " " & $format & " " & $width & "x" & $height & " amp " & $amp & " stall " & $who
                fail()
              # In place, where the canvas can hold it.
              if packsInPlace(canvas, palette.len, width, height, 0):
                check packPalette(canvas, cast[ptr UncheckedArray[uint8]](memory[0].addr), expected.len,
                  palette, width, height, 0)
                if memory[0 ..< expected.len] != expected:
                  checkpoint "in place: " & name & " " & $format & " " & $width & "x" & $height & " stall " & $who
                  fail()
              inc checked
    check checked > 0
