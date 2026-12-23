import std/[math, unittest]
import pixie

import ../dither

proc setPixel(image: Image, x, y: int, r, g, b: uint8) =
  let idx = image.dataIndex(x, y)
  image.data[idx].r = r
  image.data[idx].g = g
  image.data[idx].b = b
  image.data[idx].a = 255

suite "dither helpers":
  test "closestPalette picks nearest index and color":
    let palette = @[(0, 0, 0), (255, 255, 255), (200, 10, 10)]
    let closest = closestPalette(palette, 210, 0, 0)
    check closest[0] == 2
    check closest[1] == 200
    check closest[2] == 10
    check closest[3] == 10

  test "toGrayscaleFloat applies weighted conversion":
    let image = newImage(2, 1)
    setPixel(image, 0, 0, 255, 0, 0)
    setPixel(image, 1, 0, 0, 255, 0)
    var grayscale = newSeq[float](2)

    toGrayscaleFloat(image, grayscale, multiple = 2.0)
    check abs(grayscale[0] - 0.42) < 0.01
    check abs(grayscale[1] - 1.44) < 0.01

  test "ditherPaletteIndexed packs bytes for 1 2 4 and 8 bit palettes":
    # This test pins the PACKING with palettes whose entries sit 1 unit
    # apart, where any quantizer jitter changes the picks; turn it off.
    let savedJitter = ditherJitterAmp
    ditherJitterAmp = 0
    defer: ditherJitterAmp = savedJitter
    let bwPalette = @[(0, 0, 0), (255, 255, 255)]
    let bwImage = newImage(8, 1)
    for x in 0 ..< 8:
      if x mod 2 == 0:
        setPixel(bwImage, x, 0, 255, 255, 255)
      else:
        setPixel(bwImage, x, 0, 0, 0, 0)
    let packed1 = ditherPaletteIndexed(bwImage, bwPalette)
    check packed1 == @[170'u8]

    let palette2Bit = @[(0, 0, 0), (80, 80, 80), (160, 160, 160), (255, 255, 255)]
    let image2Bit = newImage(4, 1)
    for x in 0 ..< 4:
      let c = uint8(palette2Bit[x][0])
      setPixel(image2Bit, x, 0, c, c, c)
    let packed2 = ditherPaletteIndexed(image2Bit, palette2Bit)
    check packed2 == @[27'u8] # 00 01 10 11

    var palette4Bit: seq[(int, int, int)] = @[]
    for i in 0 .. 15:
      palette4Bit.add((i * 10, i * 10, i * 10))
    let image4Bit = newImage(2, 1)
    setPixel(image4Bit, 0, 0, uint8(palette4Bit[10][0]), uint8(palette4Bit[10][1]), uint8(palette4Bit[10][2]))
    setPixel(image4Bit, 1, 0, uint8(palette4Bit[3][0]), uint8(palette4Bit[3][1]), uint8(palette4Bit[3][2]))
    let packed4 = ditherPaletteIndexed(image4Bit, palette4Bit)
    check packed4 == @[163'u8] # 0xA3

    var palette8Bit: seq[(int, int, int)] = @[]
    for i in 0 .. 16:
      palette8Bit.add((i, i, i))
    let image8Bit = newImage(2, 1)
    setPixel(image8Bit, 0, 0, 0, 0, 0)
    setPixel(image8Bit, 1, 0, 16, 16, 16)
    let packed8 = ditherPaletteIndexed(image8Bit, palette8Bit)
    check packed8 == @[0'u8, 16'u8]

  test "ditherPaletteIndexed packs 1 bit MSB-first past the first byte of a row":
    # (7 - x) mod 8 was negative for every x >= 8 in Nim, so only the first
    # byte of each row (and the last pixel of every later byte) survived:
    # unpacked, a two-colour picture came back as vertical stripes.
    let savedJitter = ditherJitterAmp
    ditherJitterAmp = 0
    defer: ditherJitterAmp = savedJitter
    let bwPalette = @[(0, 0, 0), (255, 255, 255)]
    # 21 pixels: three bytes a row, the last one padded.
    let rows = @[@[0xA5'u8, 0x3C, 0xF0], @[0x01'u8, 0x80, 0x58]]
    let width = 21
    let image = newImage(width, rows.len)
    for y in 0 ..< rows.len:
      for x in 0 ..< width:
        let on = ((rows[y][x div 8] shr (7 - (x mod 8))) and 1) == 1
        let c = if on: 255'u8 else: 0'u8
        setPixel(image, x, y, c, c, c)
    let packed = ditherPaletteIndexed(image, bwPalette)
    check packed == @[0xA5'u8, 0x3C, 0xF0, 0x01, 0x80, 0x58]
    # And unpacked it is the picture again, pixel for pixel.
    for y in 0 ..< rows.len:
      for x in 0 ..< width:
        let bit = (packed[y * 3 + x div 8] shr (7 - (x mod 8))) and 1
        check bit == (if image.data[image.dataIndex(x, y)].r == 255: 1'u8 else: 0'u8)

# ---------------------------------------------------------------------------
# The row-streamed dither must produce the bytes the in-place version did.
# The reference below IS the old implementation, kept here so the equivalence
# is checked rather than remembered. FrameOS Warm (ink_light.nim) dithers color
# inks in light, which `referenceLight` has written out plainly: whole-picture
# arrays, `rowIntoLight` a pixel at a time.

proc referenceLight(image: Image, palette: seq[(int, int, int)]): seq[uint8] =
  let
    light = inkLightFor(palette)
    numbers = light.numbersOf
    (width, height) = (image.width, image.height)
    rowWidth = if palette.len <= 4: (width + 3) div 4 else: (width + 1) div 2
  result = newSeq[uint8](height * rowWidth)
  var values = newSeq[int](width * height * 3)
  for i in 0 ..< width * height:
    let p = image.unsafe[i mod width, i div width]
    var pixel = [p.r.int16, p.g.int16, p.b.int16]
    light.rowIntoLight(cast[ptr UncheckedArray[int16]](pixel[0].addr), 1)
    for c in 0 .. 2: values[i * 3 + c] = pixel[c].int
  for y in 0 ..< height:
    for x in 0 ..< width:
      let
        i = y * width + x
        solid = values[i * 3] >= SolidInk
        jitter = if ditherJitterAmp > 0: inkJitterFor(inkJitterRow(y), x, ditherJitterAmp * InkJitterTimes) else: 0
      proc pick(c: int): int = max(0, min(255, numbers[max(0, min(LightTop, values[i * 3 + c]))].int + jitter))
      let
        index = if solid: values[i * 3] - SolidInk else: closestPalette(palette, pick(0), pick(1), pick(2))[0]
        ink = [light.levelOf(palette[index][0]), light.levelOf(palette[index][1]), light.levelOf(palette[index][2])]
      if palette.len <= 4:
        result[y * rowWidth + x div 4] = result[y * rowWidth + x div 4] or uint8(index shl ((3 - x mod 4) * 2))
      else:
        result[y * rowWidth + x div 2] = result[y * rowWidth + x div 2] or uint8(index shl ((1 - x mod 2) * 4))
      for (dx, dy, weight) in [(1, 0, 7), (-1, 1, 3), (0, 1, 5), (1, 1, 1)]:
        if not solid and x + dx in 0 ..< width and y + dy < height and
            values[(i + dy * width + dx) * 3] < SolidInk:
          for c in 0 .. 2:
            let at = (i + dy * width + dx) * 3 + c
            values[at] = max(LightLow, min(LightHigh, values[at] + (values[i * 3 + c] - ink[c]) * weight div 16))

proc referencePaletteIndexed(image: Image, palette: seq[(int, int, int)]): seq[uint8] =
  if not inkLightFor(palette).isNil:
    return referenceLight(image, palette)
  let
    img = image.copy
    width = img.width
    height = img.height
    distribution = [7, 3, 5, 1]
    dy = [0, 1, 1, 1]
    dx = [1, -1, 0, 1]
    bits = if palette.len <= 2: 1 elif palette.len <= 4: 2 elif palette.len <= 16: 4 else: 8
    divider = if palette.len <= 2: 8 elif palette.len <= 4: 4 elif palette.len <= 16: 2 else: 1
  proc clip8(value: int): uint8 =
    if value < 0: 0'u8 elif value > 255: 255'u8 else: value.uint8
  let rowWidth = ceil(width.float / divider.float).int
  var output = newSeq[uint8](height * rowWidth)
  for y in 0..<height:
    for x in 0..<width:
      let dataIndex = y * width + x
      let outputIndex = y * rowWidth + x div divider
      let imageR = img.data[dataIndex].r.int
      let imageG = img.data[dataIndex].g.int
      let imageB = img.data[dataIndex].b.int
      # Same threshold modulation as the streamed template: jitter the
      # pick, diffuse the true error.
      let jitter =
        if ditherJitterAmp > 0: ditherJitterFor(dataIndex, ditherJitterAmp)
        else: 0
      let (index, palR, palG, palB) = closestPalette(palette,
        clip8(imageR + jitter).int, clip8(imageG + jitter).int,
        clip8(imageB + jitter).int)
      let errorR = imageR - palR
      let errorG = imageG - palG
      let errorB = imageB - palB
      case bits:
        of 8: output[outputIndex] = index.uint8
        of 4: output[outputIndex] = output[outputIndex] or (index shl ((1 - (x mod 2)) * 4)).uint8
        of 2: output[outputIndex] = output[outputIndex] or (index shl ((3 - (x mod 4)) * 2)).uint8
        of 1: output[outputIndex] = output[outputIndex] or (index shl (7 - (x mod 8))).uint8
        else: discard
      for i in 0..<4:
        if (x + dx[i] >= 0) and (x + dx[i] < width) and (y + dy[i] < height):
          let errorIndex = (y + dy[i]) * width + (x + dx[i])
          img.data[errorIndex].r = clip8(img.data[errorIndex].r.int + (errorR * distribution[i] div 16))
          img.data[errorIndex].g = clip8(img.data[errorIndex].g.int + (errorG * distribution[i] div 16))
          img.data[errorIndex].b = clip8(img.data[errorIndex].b.int + (errorB * distribution[i] div 16))
  output

proc noisyImage(width, height: int, seed: uint32): Image =
  ## Deterministic pseudo-random colours, with smooth regions too so the
  ## error diffusion has saturating runs to clip on.
  result = newImage(width, height)
  var s = seed
  for y in 0 ..< height:
    for x in 0 ..< width:
      s = s * 1664525'u32 + 1013904223'u32
      let noise = (s shr 24).int
      let grad = (x * 255) div max(1, width - 1)
      let r = if y < height div 2: grad else: noise
      let g = if x < width div 2: 255 - grad else: (noise * 3) mod 256
      let b = (grad + noise) mod 256
      result.unsafe[x, y] = rgbx(r.uint8, g.uint8, b.uint8, 255)

suite "row-streamed dither equals the in-place reference":
  test "palette dither, every bit depth, RGBX, 565 and grey canvases":
    let palettes = @[
      @[(0, 0, 0), (255, 255, 255)],
      saturated4ColorPalette,
      spectra6ColorPalette,
      saturated7ColorPalette,
      (block:
        var p: seq[(int, int, int)] = @[]
        for i in 0 .. 16: p.add((i * 15, i * 15, i * 15))
        p),
    ]
    for warm in [false, true]:
     setDitherWarm(warm)
     for (w, h) in [(37, 23), (64, 8), (1, 5), (9, 1)]:
       let image = noisyImage(w, h, uint32(w * 31 + h))
       for palette in palettes:
         check ditherPaletteIndexed(image, palette) == referencePaletteIndexed(image, palette)
         # A 565 canvas holding the quantised picture dithers like the RGBX
         # image holding that same quantised picture.
         let packed = image.toRgb565Image()
         check ditherPaletteIndexed(packed, palette) ==
           referencePaletteIndexed(packed.toRgbxImage(), palette)
         # And a grey canvas like the RGBX image of its greys (the
         # reTerminal E1003's: a grey panel past RGBX draws in luma).
         let grey = image.toGray8Image()
         check ditherPaletteIndexed(grey, palette) ==
           referencePaletteIndexed(grey.toRgbxImage(), palette)
         # And a view dithers as the sub-image it addresses.
         if w >= 8 and h >= 4:
           let v = image.view(2, 1, w - 4, h - 2)
           check ditherPaletteIndexed(v, palette) == referencePaletteIndexed(v.copy(), palette)
    setDitherWarm(false)

  test "grey dither equals toGrayscaleFloat + floydSteinberg":
    for maxLevel in [1, 3, 15]:
      for (w, h) in [(37, 23), (64, 8), (1, 5)]:
        let image = noisyImage(w, h, uint32(maxLevel * 7 + w))
        var gray = newSeq[float](w * h)
        image.toGrayscaleFloat(gray, maxLevel.float)
        # The streamed template jitters its quantizer (threshold
        # modulation); the reference must use the same unit to stay
        # comparable.
        gray.floydSteinberg(w, h, jitterUnit = maxLevel / 255)
        var streamed = newSeq[int](w * h)
        image.forEachGrayDithered(maxLevel, x, y, level):
          streamed[y * w + x] = level
        for i in 0 ..< w * h:
          let reference = max(0, min(maxLevel, round(gray[i]).int))
          check streamed[i] == reference
        # A grey canvas holds the luma of what an RGBX one would: it
        # dithers like the RGBX image of those greys.
        let grey = image.toGray8Image()
        var fromGrey = newSeq[int](w * h)
        grey.forEachGrayDithered(maxLevel, x, y, level):
          fromGrey[y * w + x] = level
        var fromRgbx = newSeq[int](w * h)
        grey.toRgbxImage().forEachGrayDithered(maxLevel, x, y, level):
          fromRgbx[y * w + x] = level
        check fromGrey == fromRgbx

suite "a 4-bit canvas packed for the panel":
  proc numbered(width, height: int): Image =
    result = newImageGray4(width, height)
    for y in 0 ..< height:
      for x in 0 ..< width:
        let v = uint8(((x + y * 3) mod 16) * 17)
        result[x, y] = rgba(v, v, v, 255)

  test "unrotated it is the canvas's bytes":
    let image = numbered(8, 4)
    var buf = newSeq[uint8](16)
    check packGray4Canvas(image, cast[ptr UncheckedArray[uint8]](buf[0].addr), 8, 4, 0)
    for y in 0 ..< 4:
      for x in 0 ..< 8:
        check gray4Level(cast[ptr UncheckedArray[uint8]](buf[0].addr), y * 8 + x).int ==
          image.unsafe[x, y].r.int div 17

  test "a canvas that is the panel buffer is packed already":
    # An unrotated ESP32 sixteen-grey panel draws in its panel buffer
    # (frameos_nim_share_canvas), and the pack is handed that buffer: it
    # leaves the bytes as they are, which are what packing the same picture
    # into a buffer of its own gives. Odd widths too, whose rows end in half
    # a byte.
    for (width, height) in [(8, 4), (7, 5), (33, 9)]:
      var shared = newSeq[uint8](((width + 1) div 2) * height)
      let canvas = newImageGray4Over(width, height, shared[0].addr)
      for y in 0 ..< height:
        for x in 0 ..< width:
          let v = uint8(((x * 5 + y * 3) mod 16) * 17)
          canvas[x, y] = rgba(v, v, v, 255)
      let drawn = shared
      var own = newSeq[uint8](shared.len)
      check packGray4Canvas(canvas, cast[ptr UncheckedArray[uint8]](own[0].addr),
        width, height, 0)
      check packGray4Canvas(canvas, cast[ptr UncheckedArray[uint8]](shared[0].addr),
        width, height, 0)
      check shared == drawn
      check own == drawn
      for y in 0 ..< height:
        for x in 0 ..< width:
          check gray4Level(cast[ptr UncheckedArray[uint8]](shared[0].addr),
            y * ((width + 1) and not 1) + x).int == canvas.unsafe[x, y].r.int div 17

  test "turned, each pixel lands where the panel shows it":
    # The canvas of a 90 or 270 degree frame has the panel's sides swapped.
    for rotate in [90, 180, 270]:
      let
        (canvasW, canvasH) = if rotate == 180: (40, 36) else: (36, 40)
        (panelW, panelH) = (40, 36)
        image = numbered(canvasW, canvasH)
      var buf = newSeq[uint8](((panelW + 1) div 2) * panelH)
      let wire = cast[ptr UncheckedArray[uint8]](buf[0].addr)
      check packGray4Canvas(image, wire, panelW, panelH, rotate)
      for y in 0 ..< canvasH:
        for x in 0 ..< canvasW:
          let (px, py) =
            case rotate
            of 90: (canvasH - 1 - y, x)
            of 180: (canvasW - 1 - x, canvasH - 1 - y)
            else: (y, canvasW - 1 - x)
          check gray4Level(wire, py * panelW + px).int == image.unsafe[x, y].r.int div 17

  test "a view or another size is not this path":
    var buf = newSeq[uint8](64)
    let wire = cast[ptr UncheckedArray[uint8]](buf[0].addr)
    check not packGray4Canvas(numbered(8, 8).view(0, 0, 4, 4), wire, 8, 8, 0)
    check not packGray4Canvas(numbered(4, 4), wire, 8, 8, 0)
    check not packGray4Canvas(newImageGray8(8, 8), wire, 8, 8, 0)

suite "ordered sixteen greys":
  test "the sixteen exact levels are flat, black and white among them":
    for level in 0 .. 15:
      for threshold in OrderedThresholds4x4:
        check grayLevel16Ordered(uint8(level * 17), threshold) == level.uint8

  test "every grey averages out to itself over the matrix":
    for gray in 0 .. 255:
      var total = 0
      for threshold in OrderedThresholds4x4:
        let level = grayLevel16Ordered(gray.uint8, threshold).int
        check level in 0 .. 15
        total += level
      check abs(total.float / 16.0 - gray.float * 15.0 / 255.0) <= 0.5

  test "the thresholds are each used once":
    var seen: array[16, bool]
    for threshold in OrderedThresholds4x4:
      seen[threshold.int] = true
    for wasSeen in seen:
      check wasSeen

suite "render palette override":
  test "activePalette is the default until a matching override is set":
    clearRenderPaletteOverride()
    check activePalette(saturated7ColorPalette) == saturated7ColorPalette
    let six = @[(1, 1, 1), (2, 2, 2), (3, 3, 3), (4, 4, 4), (5, 5, 5), (6, 6, 6)]
    setRenderPaletteOverride(six)
    # Six colours against the seven-entry Spectra table: the hole goes back
    # at index 4, so the packed indices still skip it.
    let spectra = activePalette(spectra6ColorPalette)
    check spectra.len == 7
    check spectra[0 ..< 4] == six[0 ..< 4]
    check spectra[4] == (999, 999, 999)
    check spectra[5 ..< 7] == six[4 ..< 6]
    # A six-colour override is not for a seven-colour panel.
    check activePalette(saturated7ColorPalette) == saturated7ColorPalette
    check activePalette(saturated4ColorPalette) == saturated4ColorPalette
    let seven = saturated7ColorPalette[0 ..< 6] & @[(9, 9, 9)]
    setRenderPaletteOverride(seven)
    check activePalette(saturated7ColorPalette) == seven
    clearRenderPaletteOverride()
    check activePalette(spectra6ColorPalette) == spectra6ColorPalette


suite "FrameOS Warm: a palette of color inks is dithered in light":
  setup: setDitherWarm(true)
  teardown: setDitherWarm(false)

  proc flat(color: (int, int, int), size = 96): Image =
    result = newImage(size, size)
    result.fill(rgbx(color[0].uint8, color[1].uint8, color[2].uint8, 255))

  proc shown(image: Image, palette: seq[(int, int, int)]): tuple[r, g, b: float] =
    ## The light the dots average to, past the first rows.
    var count = 0
    image.forEachPaletteDithered(palette, x, y, index):
      if y >= 16:
        let ink = lightOf(palette[index])
        result.r += ink.r
        result.g += ink.g
        result.b += ink.b
        inc count
    result.r /= count.float
    result.g /= count.float
    result.b /= count.float

  proc picks(image: Image, palette: seq[(int, int, int)]): set[uint8] =
    image.forEachPaletteDithered(palette, x, y, index): result.incl index.uint8

  test "which palettes":
    check not inkLightFor(spectra6ColorPalette).isNil
    check not inkLightFor(saturated7ColorPalette).isNil
    check not inkLightFor(saturated4ColorPalette).isNil
    check inkLightFor(@[(0, 0, 0), (255, 255, 255)]).isNil
    check inkLightFor(@[(0, 0, 0), (255, 0, 0), (255, 255, 255)]).isNil
    check inkLightFor(@[(0, 0, 0), (80, 80, 80), (160, 160, 160), (255, 255, 255)]).isNil
    setDitherWarm(false) # FrameOS Neutral has no tables
    check inkLightFor(spectra6ColorPalette).isNil

  test "a grey gives back its light, in the panel's own white":
    for palette in [spectra6ColorPalette, saturated7ColorPalette]:
      let white = lightOf(palette[1])
      let bright = 0.2126 * white.r + 0.7152 * white.g + 0.0722 * white.b
      for level in [80, 96, 128]:
        let
          want = lightOf((level, level, level)).r
          got = shown(flat((level, level, level)), palette)
        check abs(got.r - want * white.r / bright) < 0.015
        check abs(got.g - want * white.g / bright) < 0.015
        check abs(got.b - want * white.b / bright) < 0.02

  test "every ink, white and black are solid, whatever is beside them":
    for palette in [spectra6ColorPalette, saturated7ColorPalette, saturated4ColorPalette]:
      var solids = @[((0, 0, 0), 0), ((255, 255, 255), 1)]
      for index, color in palette:
        if color[0] < 999: solids.add (color, index)
      for (color, index) in solids:
        check picks(flat(color), palette) == {index.uint8}
        # A square of it in a picture: no error comes in, none goes out.
        let around = newImage(48, 48)
        for y in 0 ..< 48:
          for x in 0 ..< 48:
            around[x, y] = if x in 16 ..< 32 and y in 16 ..< 32: rgbx(color[0].uint8, color[1].uint8, color[2].uint8, 255)
              else: rgbx(uint8(x * 5), uint8(y * 5), 120, 255)
        var stray = 0
        around.forEachPaletteDithered(palette, x, y, got):
          if x in 16 ..< 32 and y in 16 ..< 32 and got != index: inc stray
        check stray == 0

  test "a color no ink is does not lie in a uniform patch":
    # The hash alone left a cheek of one lattice of red and green dots: rows
    # repeating every few pixels. No short step repeats the picks here.
    let image = flat((150, 96, 78), 128)
    var picked = newSeq[int](128 * 128)
    image.forEachPaletteDithered(spectra6ColorPalette, x, y, index): picked[y * 128 + x] = index
    for (dx, dy) in [(2, 0), (3, 0), (4, 0), (0, 2), (0, 3), (1, 1), (2, 2), (1, 2), (2, 1)]:
      var (same, all) = (0, 0)
      for y in 32 ..< 120:
        for x in 8 ..< 120:
          inc all
          if picked[y * 128 + x] == picked[(y + dy) * 128 + x + dx]: inc same
      check same.float / all.float < 0.75

  test "a face does not turn yellow":
    # CIELAB hue, 45 a red orange and 90 yellow, the shown one seen against
    # the panel's own white. The nearest mix by distance, #1257's rule, made
    # a dark cheek of 46 degrees one of 70.
    proc hue(c, white: tuple[r, g, b: float]): float =
      proc f(c: tuple[r, g, b: float]): array[3, float] =
        [0.4125 * c.r + 0.3576 * c.g + 0.1804 * c.b, 0.2127 * c.r + 0.7152 * c.g + 0.0722 * c.b,
          0.0193 * c.r + 0.1192 * c.g + 0.9503 * c.b]
      var v = f(c)
      let w = f(white)
      for i in 0 .. 2: v[i] = cbrt(v[i] / w[i])
      radToDeg(arctan2(200 * (v[1] - v[2]), 500 * (v[0] - v[1])))
    proc wide(c: (int, int, int)): tuple[r, g, b: float] =
      let light = lightOf(c)
      (light.r.float, light.g.float, light.b.float)
    for skin in [(224, 172, 140), (200, 130, 98), (176, 104, 76), (150, 90, 65), (110, 65, 45)]:
      let
        want = hue(wide(skin), (1.0, 1.0, 1.0))
        got = hue(shown(flat(skin), spectra6ColorPalette), wide(spectra6ColorPalette[1]))
      check got > 25
      check got < want + 12

  test "a pure color keeps its color rather than its brightness":
    let red = shown(flat((255, 0, 0)), spectra6ColorPalette)
    check red.r > 3 * red.g
    let green = shown(flat((0, 255, 0)), spectra6ColorPalette)
    check green.g > 1.3 * green.r and green.g > 1.3 * green.b
    let yellow = shown(flat((255, 255, 0)), spectra6ColorPalette)
    check yellow.r > 0.9 * lightOf(spectra6ColorPalette[2]).r # solid, not olive
    check yellow.b < 0.03
    let cyan = shown(flat((0, 255, 255)), spectra6ColorPalette)
    check cyan.b > 1.5 * cyan.r # not nearly white
    check cyan.g > cyan.r

  test "a palette with no blue sends a blue to no other ink":
    let blue = shown(flat((0, 0, 255)), saturated4ColorPalette)
    check blue.b >= blue.r - 0.05

  test "colors beside a pure one change smoothly":
    # Along the hues at full saturation and from grey to a pure color, a step
    # of a few levels never jumps from one mix to another.
    let light = inkLightFor(spectra6ColorPalette)
    proc becomes(r, g, b: int): array[3, int] =
      var row = [r.int16, g.int16, b.int16]
      light.rowIntoLight(cast[ptr UncheckedArray[int16]](row[0].addr), 1)
      if row[0].int >= SolidInk:
        let ink = row[0].int - SolidInk
        return [light.levelOf(spectra6ColorPalette[ink][0]), light.levelOf(spectra6ColorPalette[ink][1]),
          light.levelOf(spectra6ColorPalette[ink][2])]
      [row[0].int, row[1].int, row[2].int]
    var worst = 0
    template walk(steps: int, color: untyped) =
      var last: array[3, int]
      for i {.inject.} in 0 .. steps:
        let c = color
        let now = becomes(c[0], c[1], c[2])
        if i > 0:
          for k in 0 .. 2: worst = max(worst, abs(now[k] - last[k]))
        last = now
    walk(100, [220, 20 + i * 2, 20])
    walk(100, [20 + i * 2, 220, 20])
    walk(100, [20, 220, 20 + i * 2])
    walk(100, [20, 20 + i * 2, 220])
    walk(100, [200, 200, 200 - i * 2])
    walk(100, [200 - i * 2, 200, 200])
    checkpoint "the largest step: " & $worst
    check worst < 320
