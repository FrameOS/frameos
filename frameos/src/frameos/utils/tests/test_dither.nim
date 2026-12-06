import std/[unittest, math]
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
# is checked rather than remembered.

proc referencePaletteIndexed(image: Image, palette: seq[(int, int, int)]): seq[uint8] =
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
  # Every pixel within the inks' reach first, as the streamed walk pulls
  # each row when it loads it, before any error reaches it.
  let reach = inkReach(palette)
  if reach.faces.len > 0:
    for i in 0 ..< width * height:
      let q = pulledIntoInks(reach, img.data[i].r.int, img.data[i].g.int, img.data[i].b.int)
      img.data[i].r = q[0].uint8
      img.data[i].g = q[1].uint8
      img.data[i].b = q[2].uint8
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

suite "the inks' reach":
  let spectra = spectra6ColorPalette
  let faces = inkFaces(spectra)
  let reach = inkReach(spectra)

  proc share(image: Image, palette: seq[(int, int, int)], index: int): float =
    var hits = 0
    image.forEachPaletteDithered(palette, x, y, picked):
      if picked == index: inc hits
    hits / (image.width * image.height)

  proc swatch(r, g, b: uint8): Image =
    result = newImage(64, 64)
    result.fill(rgbx(r, g, b, 255))

  proc lcg(s: var uint32): (int, int, int) =
    s = s * 1664525'u32 + 1013904223'u32
    (int(s shr 24), int((s shr 16) and 255), int((s shr 8) and 255))

  test "the Spectra 6 hull has a face on every side":
    check faces.len == 8

  test "a color the inks can mix is left as it is":
    for ink in spectra:
      if ink[0] <= 255:
        check nearestInkMix(faces, ink[0], ink[1], ink[2]) == ink
        check pulledIntoInks(reach, ink[0], ink[1], ink[2]) == ink
    for grey in [(100, 100, 100), (128, 128, 128)]:
      check nearestInkMix(faces, grey[0], grey[1], grey[2]) == grey
      check pulledIntoInks(reach, grey[0], grey[1], grey[2]) == grey

  test "a color past them goes to the nearest one they can mix":
    # Brighter than the white ink: the white ink. Darker than the black: the black.
    for (color, nearest) in [((255, 255, 255), (178, 193, 192)), ((0, 0, 0), (25, 20, 38)),
        ((255, 255, 0), (199, 187, 0)), ((0, 0, 255), (24, 83, 154)),
        # Pure green: between the green ink and the yellow.
        ((0, 255, 0), (97, 121, 32)), ((255, 0, 0), (134, 68, 18))]:
      check nearestInkMix(faces, color[0], color[1], color[2]) == nearest
      check pulledIntoInks(reach, color[0], color[1], color[2]) == nearest

  test "the nearest, checked against mixes of the inks":
    # Every three of the inks mixed in 1/24ths; the pull is never farther
    # than the nearest of them (plus its own rounding).
    var mixes: seq[(float, float, float)] = @[]
    var inks: seq[(int, int, int)] = @[]
    for ink in spectra:
      if ink[0] <= 255: inks.add(ink)
    for i in 0 ..< inks.len:
      for j in i ..< inks.len:
        for k in j ..< inks.len:
          for wi in 0 .. 24:
            for wj in 0 .. 24 - wi:
              let wk = 24 - wi - wj
              mixes.add(((inks[i][0] * wi + inks[j][0] * wj + inks[k][0] * wk) / 24,
                (inks[i][1] * wi + inks[j][1] * wj + inks[k][1] * wk) / 24,
                (inks[i][2] * wi + inks[j][2] * wj + inks[k][2] * wk) / 24))
    var s = 7'u32
    for _ in 0 ..< 200:
      let (r, g, b) = lcg(s)
      let q = nearestInkMix(faces, r, g, b)
      let pulled = sqrt(float((q[0] - r) ^ 2 + (q[1] - g) ^ 2 + (q[2] - b) ^ 2))
      var best = 1e9
      for m in mixes:
        best = min(best, sqrt((m[0] - r.float) ^ 2 + (m[1] - g.float) ^ 2 + (m[2] - b.float) ^ 2))
      check pulled <= best + 1.0

  test "neighbouring colors are pulled to neighbouring points":
    # The nearest point moves no farther than the color does: across the
    # seam of two faces too (their points compared before rounding).
    var s = 11'u32
    var worstExact, worstGrid = 0
    for _ in 0 ..< 20000:
      let (r, g, b) = lcg(s)
      let (r1, g1, b1) = (min(r + 1, 255), g, b)
      let a = nearestInkMix(faces, r, g, b)
      let c = nearestInkMix(faces, r1, g1, b1)
      worstExact = max(worstExact, max(abs(a[0] - c[0]), max(abs(a[1] - c[1]), abs(a[2] - c[2]))))
      let q = pulledIntoInks(reach, r, g, b)
      worstGrid = max(worstGrid, max(abs(q[0] - a[0]), max(abs(q[1] - a[1]), abs(q[2] - a[2]))))
    check worstExact <= 1
    # The grid is within a few units of the exact point.
    check worstGrid <= 6

  test "a palette on a line has no hull, and greys dither as before":
    check inkFaces(@[(0, 0, 0), (255, 255, 255)]).len == 0
    check inkFaces(@[(0, 0, 0), (85, 85, 85), (170, 170, 170), (255, 255, 255)]).len == 0
    # Three colors in a plane: the triangle, from both sides.
    check inkFaces(@[(0, 0, 0), (255, 0, 0), (255, 255, 255)]).len == 2

  test "an ink is drawn solid, pure green is mixed with yellow":
    # The measured green ink: every pixel that ink.
    check swatch(42, 85, 49).share(spectra, 6) == 1.0
    # Pure green was solid green ink; now about two thirds of it, the rest yellow.
    let green = swatch(0, 255, 0)
    check green.share(spectra, 6) in 0.55 .. 0.75
    check green.share(spectra, 2) in 0.25 .. 0.45
    # Pure white and black stay the white and black inks.
    check swatch(255, 255, 255).share(spectra, 1) == 1.0
    check swatch(0, 0, 0).share(spectra, 0) == 1.0

  test "the reach is kept for the palette and made again for another":
    let first = inkReachFor(spectra)
    check first[].faces.len == 8
    check inkReachFor(@[(0, 0, 0), (255, 255, 255)])[].faces.len == 0
    check inkReachFor(spectra)[].faces.len == 8
