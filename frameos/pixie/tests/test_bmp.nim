import os, strutils, pixie, pixie/decodebudget, pixie/fileformats/bmp

proc addLe16(data: var string, value: int) =
  data.add(char(value and 0xff))
  data.add(char((value shr 8) and 0xff))

proc addLe32(data: var string, value: int) =
  data.add(char(value and 0xff))
  data.add(char((value shr 8) and 0xff))
  data.add(char((value shr 16) and 0xff))
  data.add(char((value shr 24) and 0xff))

proc makeIndexedBmp(bits: int, pixelData: string): string =
  let
    paletteEntries = 1 shl bits
    pixelDataOffset = 14 + 40 + paletteEntries * 4
    fileSize = pixelDataOffset + pixelData.len

  result.add("BM")
  result.addLe32(fileSize)
  result.addLe16(0)
  result.addLe16(0)
  result.addLe32(pixelDataOffset)
  result.addLe32(40) # BITMAPINFOHEADER
  result.addLe32(1) # Width
  result.addLe32(1) # Height
  result.addLe16(1) # Planes
  result.addLe16(bits)
  result.addLe32(0) # BI_RGB
  result.addLe32(pixelData.len)
  result.addLe32(0)
  result.addLe32(0)
  result.addLe32(0) # clrUsed = 0 means use the default palette size.
  result.addLe32(0)

  for i in 0 ..< paletteEntries:
    if i == paletteEntries - 1:
      result.add("\xff\xff\xff\x00")
    else:
      result.add("\x00\x00\x00\x00")

  result.add(pixelData)

# block:
#   var image = newImage(4, 2)

#   image[0, 0] = rgba(0, 0, 255, 255)
#   image[1, 0] = rgba(0, 255, 0, 255)
#   image[2, 0] = rgba(255, 0, 0, 255)
#   image[3, 0] = rgba(255, 255, 255, 255)

#   image[0, 1] = rgba(0, 0, 255, 127)
#   image[1, 1] = rgba(0, 255, 0, 127)
#   image[2, 1] = rgba(255, 0, 0, 127)
#   image[3, 1] = rgba(255, 255, 255, 127)

#   writeFile("tests/fileformats/bmp/test4x2.bmp", encodeBmp(image))

#   var image2 = decodeBmp(encodeBmp(image))
#   doAssert image2.width == image.width
#   doAssert image2.height == image.height
#   doAssert image2.pixelsEqual(image)

# block:
#   var image = newImage(16, 16)
#   image.fill(rgba(255, 0, 0, 127))
#   writeFile("tests/fileformats/bmp/test16x16.bmp", encodeBmp(image))

#   var image2 = decodeBmp(encodeBmp(image))
#   doAssert image2.width == image.width
#   doAssert image2.height == image.height
#   doAssert image2.pixelsEqual(image)

block:
  for bits in [32, 24]:
    let
      path = "tests/fileformats/bmp/knight." & $bits & ".master.bmp"
      image = decodeBmp(readFile(path))
    writeFile("tests/fileformats/bmp/knight." & $bits & ".bmp", encodeBmp(image))

block:
  for fixture in [(1, "\x80\x00\x00\x00"), (4, "\xf0\x00\x00\x00")]:
    let image = decodeBmp(makeIndexedBmp(fixture[0], fixture[1]))
    doAssert image.width == 1
    doAssert image.height == 1
    doAssert image.data[0] == rgbx(255, 255, 255, 255)

block:
  let image = decodeBmp(readFile(
    "tests/fileformats/bmp/rgb.24.master.bmp"
  ))
  writeFile("tests/fileformats/bmp/rgb.24.bmp", encodeBmp(image))

block:
  for file in walkFiles("tests/fileformats/bmp/bmpsuite/*"):
    # echo file
    let
      image = decodeBmp(readFile(file))
      dimensions = decodeBmpDimensions(readFile(file))
    #image.writeFile(file.replace("bmpsuite", "output") & ".png")
    doAssert image.width == dimensions.width
    doAssert image.height == dimensions.height

block:
  let image = newImage(100, 100)
  image.fill(color(1, 0, 0, 1))

  let
    encoded = encodeDib(image)
    decoded = decodeDib(encoded.cstring, encoded.len, true)

  doAssert image.pixelsEqual(decoded)

block: # identity-size scaled decodes match the reference decoder exactly
  var files: seq[string]
  for file in walkFiles("tests/fileformats/bmp/bmpsuite/*"):
    files.add(file)
  files.add("tests/fileformats/bmp/knight.24.master.bmp")
  files.add("tests/fileformats/bmp/knight.32.master.bmp")
  for file in files:
    let
      data = readFile(file)
      expected = decodeBmp(data)
      target = newImage(expected.width, expected.height)
    decodeBmpScaledInto(data, target, fitStretch)
    doAssert target.pixelsEqual(expected), file

block: # streaming sampling matches nearest-neighbour on the full decode
  let
    data = readFile("tests/fileformats/bmp/knight.24.master.bmp")
    full = decodeBmp(data)
    target = newImage(37, 23)
  decodeBmpScaledInto(data, target, fitStretch)
  for y in 0 ..< target.height:
    let srcY = min(y * full.height div target.height, full.height - 1)
    for x in 0 ..< target.width:
      let srcX = min(x * full.width div target.width, full.width - 1)
      doAssert target.unsafe[x, y] == full.unsafe[srcX, srcY]

block: # pull sources decode identically to buffered ones
  # A download spilled to disk decodes through a sequential read callback;
  # the file is never in memory. Exercise awkward read granularities so
  # headers, palettes and row payloads all straddle read boundaries.
  proc sourceOf(data: string, readSize: int): ImageSourceProc =
    var pos = 0
    result = proc (dst: pointer, maxBytes: int): int =
      let n = min(min(readSize, maxBytes), data.len - pos)
      if n <= 0:
        return 0
      copyMem(dst, data[pos].unsafeAddr, n)
      pos += n
      n

  for file in [
    "tests/fileformats/bmp/bmpsuite/24bpp-321x240.bmp", # padded stride
    "tests/fileformats/bmp/bmpsuite/24bpp-topdown-320x240.bmp",
    "tests/fileformats/bmp/bmpsuite/32bpp-topdown-320x240.bmp",
    "tests/fileformats/bmp/bmpsuite/32bpp-101110-320x240.bmp", # bitfields
    "tests/fileformats/bmp/bmpsuite/8bpp-320x240.bmp",
    "tests/fileformats/bmp/bmpsuite/4bpp-327x240.bmp",
    "tests/fileformats/bmp/bmpsuite/1bpp-329x240.bmp",
    "tests/fileformats/bmp/knight.32.master.bmp" # bitfields with alpha
  ]:
    let data = readFile(file)
    for (tw, th) in [(89, 47), (320, 240), (401, 333)]:
      for fit in ScaledDecodeFit:
        let expected = newImage(tw, th)
        decodeBmpScaledInto(data, expected, fit)
        for readSize in [7, 4096, 1 shl 20]:
          let target = newImage(tw, th)
          decodeBmpStreamScaledInto(sourceOf(data, readSize), data.len, target, fit)
          doAssert target.pixelsEqual(expected),
            file & " " & $tw & "x" & $th & " read=" & $readSize & " fit=" & $fit

  # Single-byte reads and unknown totalLen on a small file
  block:
    let data = readFile("tests/fileformats/bmp/bmpsuite/1bpp-1x1.bmp")
    for totalLen in [data.len, 0]:
      let
        expected = newImage(3, 3)
        target = newImage(3, 3)
      decodeBmpScaledInto(data, expected, fitStretch)
      decodeBmpStreamScaledInto(sourceOf(data, 1), totalLen, target, fitStretch)
      doAssert target.pixelsEqual(expected)

  # Truncated input fails instead of hanging on the exhausted source
  block:
    let
      data = readFile("tests/fileformats/bmp/bmpsuite/24bpp-320x240.bmp")
      truncated = data[0 ..< data.len div 2]
    try:
      let target = newImage(8, 8)
      decodeBmpStreamScaledInto(
        sourceOf(truncated, 100), truncated.len, target, fitStretch)
      doAssert false
    except PixieError:
      discard

block: # var string scaled decodes release the source buffer
  var data = readFile("tests/fileformats/bmp/bmpsuite/8bpp-320x240.bmp")
  let expected = decodeBmpScaled(data.cstring, data.len, 64, 48)
  let image = decodeBmpScaled(data, 64, 48)
  doAssert data.len == 0
  doAssert image.pixelsEqual(expected)

block: # the format dispatchers route BMPs to the streaming decoder
  let
    data = readFile("tests/fileformats/bmp/bmpsuite/24bpp-320x240.bmp")
    expected = newImage(64, 48)
  decodeBmpScaledInto(data, expected, fitCover)
  let scaled = decodeImageScaled(data, 64, 48, fitCover)
  doAssert scaled.pixelsEqual(expected)
  let target = newImage(64, 48)
  discard decodeImageScaledInto(data, target, fitCover)
  doAssert target.pixelsEqual(expected)

block: # decode budget: full decodes over budget fail, streaming fits
  setDecodeBudgetBytes(64 * 1024)
  let data = readFile("tests/fileformats/bmp/bmpsuite/24bpp-320x240.bmp")
  try:
    discard decodeBmp(data) # 320x240x4 pixel buffer is over budget
    doAssert false
  except PixieError as e:
    doAssert "memory budget" in e.msg
  # The streaming path only needs row buffers and stays under it
  let target = newImage(64, 48)
  decodeBmpScaledInto(data, target, fitStretch)
  setDecodeBudgetBytes(0)

# ------------------------------------------------------------------------
# Run-length encoded bitmaps (BI_RLE8, BI_RLE4)

proc makeRleBmp(
  bits, width, height: int, palette: openArray[ColorRGBA], stream: string
): string =
  ## A BMP of `stream` as it is, with a palette of exactly these colors.
  let pixelDataOffset = 14 + 40 + palette.len * 4
  result.add("BM")
  result.addLe32(pixelDataOffset + stream.len)
  result.addLe16(0)
  result.addLe16(0)
  result.addLe32(pixelDataOffset)
  result.addLe32(40)
  result.addLe32(width)
  result.addLe32(height)
  result.addLe16(1)
  result.addLe16(bits)
  result.addLe32(if bits == 8: 1 else: 2) # BI_RLE8, BI_RLE4
  result.addLe32(stream.len)
  result.addLe32(0)
  result.addLe32(0)
  result.addLe32(palette.len)
  result.addLe32(0)
  for color in palette:
    result.add(char(color.b))
    result.add(char(color.g))
    result.add(char(color.r))
    result.add('\0')
  result.add(stream)

proc bytesOf(values: varargs[int]): string =
  for value in values:
    result.add(char(value))

const
  rleRed = rgba(255, 0, 0, 255)
  rleGreen = rgba(0, 255, 0, 255)
  rleBlue = rgba(0, 0, 255, 255)
  rleNone = rgbx(0, 0, 0, 0)
  rleColors = [rleRed, rleGreen, rleBlue]

proc rowsOf(image: Image): seq[seq[ColorRGBX]] =
  ## The pixels, top row first.
  for y in 0 ..< image.height:
    var row: seq[ColorRGBX]
    for x in 0 ..< image.width:
      row.add(image[x, y])
    result.add(row)

proc refused(data: string): bool =
  try:
    discard decodeBmp(data)
  except PixieError:
    return true

block: # RLE8 and RLE4 fixtures read as Pillow reads them
  # tests/fileformats/bmp/rle{8,4}.bmp: 37x23 grids written op by op (encoded
  # runs of 1 to 37 pixels, the RLE4 ones of two alternating indices,
  # absolute runs of 3 to 9 indices, odd and even, so the pad byte is there,
  # an end of line a row and an end of bitmap), the RLE8 one with a palette
  # of 40 colors. The .png beside each is Pillow 13's decode of the .bmp,
  # which is also the grid it was written from.
  for name in ["rle8", "rle4"]:
    let
      data = readFile("tests/fileformats/bmp/" & name & ".bmp")
      image = decodeBmp(data)
      expected = decodeImage(readFile("tests/fileformats/bmp/" & name & ".png"))
      dimensions = decodeBmpDimensions(data)
    doAssert image.width == 37 and image.height == 23
    doAssert dimensions.width == 37 and dimensions.height == 23
    doAssert image.pixelsEqual(expected), name

block: # RLE8: end of line, delta and end of bitmap leave pixels transparent
  # File rows bottom up, 4 pixels wide:
  #   row 0: green x2, then end of line (the rest skipped)
  #   row 1: absolute red green blue (odd: one pad byte), end of line
  #   row 2: delta 2 right, 0 up; blue; delta 1 right, 1 up (to row 3, x 4)
  #   row 3: end of line (nothing drawn); row 4: green x1; end of bitmap
  #   row 5: never reached
  let
    stream = bytesOf(
      2, 1, 0, 0,
      0, 3, 0, 1, 2, 0, 0, 0,
      0, 2, 2, 0, 1, 2, 0, 2, 1, 1,
      0, 0,
      1, 1, 0, 1)
    image = decodeBmp(makeRleBmp(8, 4, 6, rleColors, stream))
    red = rleRed.rgbx
    green = rleGreen.rgbx
    blue = rleBlue.rgbx
  doAssert image.rowsOf == @[
    @[rleNone, rleNone, rleNone, rleNone], # row 5
    @[green, rleNone, rleNone, rleNone],   # row 4
    @[rleNone, rleNone, rleNone, rleNone], # row 3
    @[rleNone, rleNone, blue, rleNone],    # row 2
    @[red, green, blue, rleNone],          # row 1
    @[green, green, rleNone, rleNone]      # row 0
  ]

block: # RLE4: encoded runs alternate their two indices, absolute runs pad
  # Width 7. Row 0: encoded 5 of 0x01 (red green red green red), encoded 2
  # of 0x22 (blue blue), end of line. Row 1: absolute 5, indices 2 1 0 1 2
  # (3 bytes, so one pad byte), encoded 1 of 0x1f (green: the low index is
  # not drawn, so 15 is no index past the palette), end of line. Row 2:
  # absolute 3, indices 0 0 1 (2 bytes, no pad), end of bitmap.
  let
    stream = bytesOf(
      5, 0x01, 2, 0x22, 0, 0,
      0, 5, 0x21, 0x01, 0x20, 0, 1, 0x1f, 0, 0,
      0, 3, 0x00, 0x10, 0, 1)
    image = decodeBmp(makeRleBmp(4, 7, 3, rleColors, stream))
    red = rleRed.rgbx
    green = rleGreen.rgbx
    blue = rleBlue.rgbx
  doAssert image.rowsOf == @[
    @[red, red, green, rleNone, rleNone, rleNone, rleNone],
    @[blue, green, red, green, blue, green, rleNone],
    @[red, green, red, green, red, blue, blue]
  ]

block: # a run past the end of its row is clipped, and the stream stays read
  # Width 4. Row 0: encoded 10 green (clipped to 4), end of line.
  # Row 1: absolute 5 (blue red green blue red: one past the end, then a
  # pad byte), encoded 3 red (all past the end), end of line.
  # Row 2: delta 3 right, then encoded 2 blue (one clipped), end of bitmap.
  for bits in [8, 4]:
    let
      stream =
        if bits == 8:
          bytesOf(10, 1, 0, 0,
            0, 5, 2, 0, 1, 2, 0, 0, 3, 0, 0, 0,
            0, 2, 3, 0, 2, 2, 0, 1)
        else:
          bytesOf(10, 0x11, 0, 0,
            0, 5, 0x20, 0x12, 0x00, 0, 3, 0x00, 0, 0,
            0, 2, 3, 0, 2, 0x22, 0, 1)
      image = decodeBmp(makeRleBmp(bits, 4, 3, rleColors, stream))
      red = rleRed.rgbx
      green = rleGreen.rgbx
      blue = rleBlue.rgbx
    doAssert image.rowsOf == @[
      @[rleNone, rleNone, rleNone, blue],
      @[blue, red, green, blue],
      @[green, green, green, green]
    ], $bits

block: # a delta past the right edge ends the row, past the top the image
  # Row 0: red, delta 200 right (to the edge), green (clipped), end of line.
  # Row 1: green, delta 200 up (past the top), blue (never read).
  let
    stream = bytesOf(1, 0, 0, 2, 200, 0, 1, 1, 0, 0, 1, 1, 0, 2, 0, 200, 1, 2)
    image = decodeBmp(makeRleBmp(8, 3, 2, rleColors, stream))
  doAssert image.rowsOf == @[
    @[rleGreen.rgbx, rleNone, rleNone],
    @[rleRed.rgbx, rleNone, rleNone]
  ]

block: # an index past the palette is refused, in every kind of run
  for (bits, stream) in [
    (8, bytesOf(2, 3, 0, 1)),                   # encoded 3 of 3 colors
    (8, bytesOf(0, 3, 0, 1, 7, 0, 0, 1)),       # absolute
    (4, bytesOf(2, 0x13, 0, 1)),                # the second index
    (4, bytesOf(0, 3, 0x01, 0x50, 0, 1)),       # absolute, the third index
    (8, bytesOf(9, 0, 5, 9, 0, 1))              # clipped past the row end
  ]:
    doAssert refused(makeRleBmp(bits, 4, 1, rleColors, stream)), $stream.len
  # The low index of an odd run's last byte is not a pixel
  discard decodeBmp(makeRleBmp(4, 4, 1, rleColors,
    bytesOf(1, 0x2f, 0, 3, 0x01, 0x2f, 0, 1)))

block: # what Windows refuses: top down, or an RLE of another bit count
  let stream = bytesOf(2, 1, 0, 1)
  var data = makeRleBmp(8, 2, 1, rleColors, stream)
  data[22 .. 25] = "\xff\xff\xff\xff" # height -1
  doAssert refused(data)
  data = makeRleBmp(8, 2, 1, rleColors, stream)
  data[28] = char(4) # RLE8 of 4 bits a pixel
  doAssert refused(data)
  data = makeRleBmp(4, 2, 1, rleColors, stream)
  data[28] = char(8) # RLE4 of 8 bits a pixel
  doAssert refused(data)

block: # a stream cut short ends where it was cut, at every byte
  for name in ["rle8", "rle4"]:
    let
      data = readFile("tests/fileformats/bmp/" & name & ".bmp")
      whole = decodeBmp(data)
      pixelData = 14 + 40 + (if name == "rle8": 40 else: 16) * 4
    for cut in 0 ..< data.len:
      let part = data[0 ..< cut]
      if cut <= pixelData:
        # The headers and the palette are not optional
        doAssert refused(part), $cut
        continue
      let image = decodeBmp(part)
      doAssert image.width == whole.width and image.height == whole.height
      var drawn = 0
      for y in 0 ..< image.height:
        for x in 0 ..< image.width:
          if image[x, y] == rleNone:
            continue
          doAssert image[x, y] == whole[x, y], name & " " & $cut
          inc drawn
      # Without its end of bitmap, the stream has drawn every pixel
      doAssert cut < data.len - 2 or drawn == whole.width * whole.height

block: # RLE scaled and pulled decodes: the same pixels as the full one
  proc pull(data: string, readSize: int): ImageSourceProc =
    var pos = 0
    result = proc (dst: pointer, maxBytes: int): int =
      let n = min(min(readSize, maxBytes), data.len - pos)
      if n <= 0:
        return 0
      copyMem(dst, data[pos].unsafeAddr, n)
      pos += n
      n

  let skips = makeRleBmp(8, 4, 6, rleColors, bytesOf(
    2, 1, 0, 0, 0, 3, 0, 1, 2, 0, 0, 0, 0, 2, 2, 0, 1, 2, 0, 2, 1, 1,
    0, 0, 1, 1, 0, 1))
  for data in [
    readFile("tests/fileformats/bmp/rle8.bmp"),
    readFile("tests/fileformats/bmp/rle4.bmp"),
    skips
  ]:
    let whole = decodeBmp(data)
    let same = newImage(whole.width, whole.height)
    decodeBmpScaledInto(data, same, fitStretch)
    doAssert same.pixelsEqual(whole)
    for readSize in [1, 7, 4096]:
      let pulled = newImage(whole.width, whole.height)
      decodeBmpStreamScaledInto(
        pull(data, readSize), data.len, pulled, fitStretch)
      doAssert pulled.pixelsEqual(whole), $readSize
    for (tw, th) in [(13, 9), (80, 51)]:
      for fit in ScaledDecodeFit:
        let
          expected = newImage(tw, th)
          pulled = newImage(tw, th)
        decodeBmpScaledInto(data, expected, fit)
        decodeBmpStreamScaledInto(pull(data, 5), 0, pulled, fit)
        doAssert pulled.pixelsEqual(expected)
    # The format dispatcher reaches it too
    doAssert decodeImage(data).pixelsEqual(whole)
