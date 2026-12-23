## A colour e-paper panel's packed picture (the ESP32's formats 5, 6 and 7:
## palette indices, 2 or 4 bits a pixel), dithered out of the scene canvas by
## `forEachPaletteDithered` — into a buffer of its own, or into the canvas's
## own bytes (docs/realtime-rendering.md, "The picture in the canvas").
##
## Why the canvas can hold its own picture: the dither reads canvas row y + 1
## into its error row BEFORE it hands out the first pixel of row y, and reads
## nothing of the canvas after that until row y + 2. So while row y is packed,
## every canvas byte below C * (y + 2) has been read already (C the canvas's
## bytes a row, R the picture's). Packed row y is the bytes R * y ..< R * (y + 1),
## and with R <= C those lie below C * (y + 1): bytes of rows that are read.
## The writes trail the reads by at least one canvas row the whole way down.
## That holds in scan order only: a turned pack writes down the panel's columns
## (the last canvas row lands in the first packed bytes), so it never runs in
## place (`packsInPlace`). But the dither runs in the canvas's order either
## way, so a turned picture is the unturned one with its pixels moved: packed
## in place at the canvas's head, then turned into the canvas's tail, where the
## 565 colours have been read by then (`packsInTail`). A canvas of two bytes a
## pixel has room for four such pictures. The bytes are those of a pack into a
## buffer of its own, and the rows run on both cores as the unturned ones do.
## test_palette_pack.nim packs the same canvas every way and compares them.
##
## Nothing is cleared first: in scan order the first pixel of each packed byte
## stores it and the rest OR into it, which is what clearing the buffer and
## ORing every pixel gives, byte for byte — and a clear up front would wipe
## canvas rows not read yet. A turned pack, which visits a byte's pixels in
## another order, clears its buffer first as before.

import pixie
import dither, dither_rows

# The firmware is built for size; this loop runs over every pixel of a frame
# and is compiled at -O2 there, as embedded_main.nim's packers are.
when defined(frameosEmbedded):
  from ../hot_loop import hotLoopDecl
  {.pragma: hotLoop, codegenDecl: hotLoopDecl.}
else:
  {.pragma: hotLoop.}

proc paletteBits*(paletteLen: int): int =
  if paletteLen <= 2: 1 elif paletteLen <= 4: 2 elif paletteLen <= 16: 4 else: 8

proc paletteRowBytes*(panelWidth, paletteLen: int): int =
  ## The packed picture's bytes a row.
  let pixelsPerByte = 8 div paletteBits(paletteLen)
  (panelWidth + pixelsPerByte - 1) div pixelsPerByte

proc canvasRowBytes(image: Image): int =
  case image.format
  of pfRgbx: image.width * 4
  of pfRgb565: image.width * 2
  of pfGray8: image.width
  of pfGray4: (image.width + 1) div 2

proc packsInPlace*(image: Image; paletteLen, panelWidth, panelHeight, rotate: int): bool =
  ## Whether the picture can be packed into `image`'s own bytes: unturned, the
  ## panel's size, the canvas's rows from the start of its buffer one after
  ## another (not a view), and no more picture bytes a row than canvas bytes.
  not image.isNil and rotate == 0 and not image.isView and image.width == panelWidth and
    image.height == panelHeight and image.dataIndex(0, 0) == 0 and
    paletteRowBytes(panelWidth, paletteLen) <= canvasRowBytes(image)

proc canvasBytes(image: Image): int =
  canvasRowBytes(image) * image.height

proc packsInTail*(image: Image; paletteLen, panelWidth, panelHeight, rotate, at: int): bool =
  ## Whether a turned picture can be packed into `image`'s own bytes from byte
  ## `at` on: what packs unturned in place at its head ends before that, and
  ## the turned picture ends with the canvas.
  if image.isNil or rotate notin [90, 180, 270]:
    return false
  let (width, height) = if rotate == 180: (panelWidth, panelHeight) else: (panelHeight, panelWidth)
  packsInPlace(image, paletteLen, width, height, 0) and
    paletteRowBytes(width, paletteLen) * height <= at and
    at + paletteRowBytes(panelWidth, paletteLen) * panelHeight <= canvasBytes(image)

{.push boundChecks: off, overflowChecks: off, rangeChecks: off.}

const paletteRowsSharedPixels = 64 * 1024 ## a smaller picture is not worth waking the other core for

proc paletteRowsJob(ctx: pointer, worker, first, last: int32) {.cdecl, gcsafe, raises: [].} =
  ## Rows [first, last), in order, on either core: plain pointers, nothing
  ## allocated, nothing that raises.
  for y in first.int ..< last.int:
    if worker == 0:
      breathe()
    ditherRow(cast[ptr PaletteRows](ctx), y)

proc packPaletteRows(
    image: Image;
    buf: ptr UncheckedArray[uint8];
    palette: seq[(int, int, int)];
    rowBytes: int
  ) =
  ## The scan-order pack as rows both cores take (dither_rows.nim).
  var job: PaletteRows
  job.start(image, palette, ditherJitterAmp, paletteRing, buf, rowBytes, paletteBits(palette.len))
  runRows(paletteRowsJob, job.addr, image.height, 1, image.width * image.height >= paletteRowsSharedPixels)
  job.finish()

proc turnPacked(
    src, dst: ptr UncheckedArray[uint8];
    width, height, bits, srcRowBytes, dstRowBytes, dstLen, rotate: int
  ) {.hotLoop.} =
  ## A packed picture of `width` x `height` pixels turned into another. In
  ## tiles, so the rows of one picture and the columns of the other stay in
  ## the data cache: both lie in PSRAM on an ESP32.
  const tile = 32
  let
    perByte = 8 div bits
    last = perByte - 1
    mask = (1 shl bits) - 1
  for i in 0 ..< dstLen:
    dst[i] = 0
  var top = 0
  while top < height:
    var left = 0
    let bottom = min(height, top + tile)
    while left < width:
      for y in top ..< bottom:
        let row = y * srcRowBytes
        for x in left ..< min(width, left + tile):
          let
            index = (src[row + x div perByte].int shr ((last - x mod perByte) * bits)) and mask
            px = case rotate
              of 90: height - 1 - y
              of 180: width - 1 - x
              else: y
            py = case rotate
              of 90: x
              of 180: height - 1 - y
              else: width - 1 - x
            at = py * dstRowBytes + px div perByte
          dst[at] = dst[at] or uint8(index shl ((last - px mod perByte) * bits))
      left += tile
    top += tile
    breathe()

proc packPalette*(
    image: Image;
    buf: ptr UncheckedArray[uint8];
    bufLen: int;
    palette: seq[(int, int, int)];
    panelWidth, panelHeight, rotate: int
  ): bool {.hotLoop.} =
  ## `image` dithered into `palette`'s indices, packed for the panel. `buf` may
  ## be `image`'s own buffer where `packsInPlace` says so, and for a turned
  ## picture a place further on in it where `packsInTail` does. False, and
  ## nothing written, when `bufLen` is not the panel's picture or the canvas
  ## cannot hold it.
  let
    width = image.width
    height = image.height
    bits = paletteBits(palette.len)
    pixelsPerByte = 8 div bits
    rowBytes = paletteRowBytes(panelWidth, palette.len)
  if rowBytes * panelHeight != bufLen:
    return false
  if cast[pointer](buf) == image.bufferPointer and
      not packsInPlace(image, palette.len, panelWidth, panelHeight, rotate):
    return false
  if rotate != 0 and not image.isNil and not image.bufferPointer.isNil:
    let at = cast[int](buf) - cast[int](image.bufferPointer)
    if at > 0 and at < canvasBytes(image):
      if not packsInTail(image, palette.len, panelWidth, panelHeight, rotate, at):
        return false
      let
        head = cast[ptr UncheckedArray[uint8]](image.bufferPointer)
        headRowBytes = paletteRowBytes(width, palette.len)
      packPaletteRows(image, head, palette, headRowBytes)
      turnPacked(head, buf, width, height, bits, headRowBytes, rowBytes, bufLen, rotate)
      return true
  # Scan order over the whole panel: each byte's first pixel comes first.
  let scanOrder = rotate == 0 and width == panelWidth and height == panelHeight
  if scanOrder and width > 0 and height > 0 and palette.len > 0:
    packPaletteRows(image, buf, palette, rowBytes)
    return true
  if not scanOrder:
    for i in 0 ..< bufLen:
      buf[i] = 0

  image.forEachPaletteDithered(palette, x, y, index):
    # panelPoint, as two plain ints: its tuple was four zeroed temporaries
    # a pixel, each a call from this -O2 loop (dither.clip8).
    let
      px = case rotate
        of 90: height - 1 - y
        of 180: width - 1 - x
        of 270: y
        else: x
      py = case rotate
        of 90: x
        of 180: height - 1 - y
        of 270: width - 1 - x
        else: y
      outputIndex = py * rowBytes + px div pixelsPerByte
      value =
        case bits
        of 8: index.uint8
        of 4: (index shl ((1 - (px mod 2)) * 4)).uint8
        of 2: (index shl ((3 - (px mod 4)) * 2)).uint8
        else: (index shl (7 - (px mod 8))).uint8
    if scanOrder and px mod pixelsPerByte == 0:
      buf[outputIndex] = value
    else:
      buf[outputIndex] = buf[outputIndex] or value

  true

{.pop.}
