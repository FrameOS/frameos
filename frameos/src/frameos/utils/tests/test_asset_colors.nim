import std/[json, os, options, unittest]
import pixie

import ../asset_colors
import ../dither
import ../image

proc gradient(width, height: int): Image =
  ## A deterministic test photo: red ramps across, green ramps down, blue
  ## fixed — enough hue, saturation and luminance variety for every slider
  ## to have something to do. The same picture is built by the frontend's
  ## parity test (cloud/apps/auth-web/src/test/shared-spa/asset-colors.test.ts).
  result = newImage(width, height)
  for y in 0 ..< height:
    for x in 0 ..< width:
      result.unsafe[x, y] = rgbx(
        uint8((x * 255) div max(width - 1, 1)),
        uint8((y * 255) div max(height - 1, 1)),
        96'u8, 255'u8)

proc pixelsOf(image: Image): seq[int] =
  for y in 0 ..< image.height:
    for x in 0 ..< image.width:
      let p = image.unsafe[x, y]
      result.add(p.r.int)
      result.add(p.g.int)
      result.add(p.b.int)

proc profileOf(colors: string): AssetColorProfile =
  let parsed = parseAssetColorProfile(parseJson("""{"version": 1, "colors": """ & colors & "}"))
  check parsed.isSome
  parsed.get()

suite "asset colour profiles":
  test "sidecar naming":
    check sidecarPathFor("/srv/assets/photos/cat.jpg") == "/srv/assets/photos/cat.jpg.frameos.json"
    check isSidecarPath("cat.jpg.frameos.json")
    check not isSidecarPath("cat.jpg")

  test "a neutral profile changes nothing and reports no adjustments":
    let profile = profileOf("{}")
    check not profile.hasAdjustments()
    check not profile.hasPaletteOverride()
    let image = gradient(6, 4)
    let before = pixelsOf(image)
    applyAssetColors(image, profile)
    check pixelsOf(image) == before

  test "parsing clamps sliders, accepts strings and ignores unknown keys":
    let profile = profileOf("""{"exposure": "1.5", "contrast": 250, "whites": -40, "novel": 1,
      "shadows": {"luminance": 10, "r": -5}, "hues": {"blue": {"saturation": 30}}}""")
    check profile.exposure == 1.5
    check profile.contrast == 100
    check profile.whites == -40
    check profile.shadows.luminance == 10
    check profile.shadows.r == -5
    check profile.shadows.g == 0
    check profile.hues[5].saturation == 30
    check profile.hasAdjustments()

  test "a broken or missing sidecar is no profile":
    check parseAssetColorProfile(parseJson("""{"version": 1}""")).isNone
    check parseAssetColorProfile(parseJson("[]")).isNone
    check loadAssetColorProfile("/nonexistent/photo.jpg").isNone

  test "the palette override parses hex and triplets, and voids on one bad entry":
    let hex = profileOf("""{"palette": ["#191426", "#b2c1c0", "#c7bb00", "#6b1119", "#18539a", "#2a5531"]}""")
    check hex.palette.len == 6
    check hex.palette[0] == (0x19, 0x14, 0x26)
    check hex.palette[5] == (0x2a, 0x55, 0x31)
    check hex.hasPaletteOverride()
    check not hex.hasAdjustments()
    let triplets = profileOf("""{"palette": [[0, 0, 0], [255, 255, 255]]}""")
    check triplets.palette == @[(0, 0, 0), (255, 255, 255)]
    let broken = profileOf("""{"palette": ["#191426", "nope"]}""")
    check broken.palette.len == 0

  test "negative whites pull the highlights below the panel's white":
    let profile = profileOf("""{"whites": -100}""")
    let image = newImage(1, 1)
    image.unsafe[0, 0] = rgbx(255, 255, 255, 255)
    applyAssetColors(image, profile)
    let p = image.unsafe[0, 0]
    # whitePoint = 1.4: 1 / 1.4 = 0.714 → 182
    check p.r == 182
    check p.g == 182
    check p.b == 182
    check p.a == 255

  test "positive blacks lift the shadows":
    let profile = profileOf("""{"blacks": 100}""")
    let image = newImage(1, 1)
    image.unsafe[0, 0] = rgbx(0, 0, 0, 255)
    applyAssetColors(image, profile)
    # blackPoint = -0.4: 0.4 / 1.4 = 0.286 → 73
    check image.unsafe[0, 0].r == 73

  test "exposure is in stops":
    let profile = profileOf("""{"exposure": 1}""")
    let image = newImage(1, 1)
    image.unsafe[0, 0] = rgbx(60, 60, 60, 255)
    applyAssetColors(image, profile)
    check image.unsafe[0, 0].r == 120

  test "saturation -100 is greyscale with the dither's grey weights":
    let profile = profileOf("""{"saturation": -100}""")
    let image = newImage(1, 1)
    image.unsafe[0, 0] = rgbx(255, 0, 0, 255)
    applyAssetColors(image, profile)
    let p = image.unsafe[0, 0]
    check p.r == p.g and p.g == p.b
    check p.r == 54 # 0.21 * 255

  test "hue ranges leave greys alone":
    let profile = profileOf("""{"hues": {"red": {"hue": 30, "saturation": 100, "luminance": 100}}}""")
    let image = newImage(2, 1)
    image.unsafe[0, 0] = rgbx(128, 128, 128, 255)
    image.unsafe[1, 0] = rgbx(200, 40, 40, 255)
    applyAssetColors(image, profile)
    check image.unsafe[0, 0] == rgbx(128, 128, 128, 255)
    let red = image.unsafe[1, 0]
    # +30° towards orange, brighter, more saturated.
    check red.g > 40
    check red.r >= 200

  test "a rectangle of a bigger canvas can be adjusted alone":
    let profile = profileOf("""{"exposure": 1}""")
    let canvas = newImage(4, 2)
    canvas.fill(rgbx(60, 60, 60, 255))
    applyAssetColors(canvas, profile, 2, 0, 2, 2)
    check canvas.unsafe[1, 0].r == 60
    check canvas.unsafe[2, 0].r == 120
    check canvas.unsafe[3, 1].r == 120

  test "loading a sidecar from disk":
    let root = getTempDir() / "frameos-asset-colors-" & $getCurrentProcessId()
    createDir(root)
    defer: removeDir(root)
    let image = root / "photo.jpg"
    writeFile(image, "not really a jpeg")
    check loadAssetColorProfile(image).isNone
    writeFile(sidecarPathFor(image), """{"version": 1, "colors": {"contrast": 20}}""")
    let loaded = loadAssetColorProfile(image)
    check loaded.isSome
    check loaded.get().contrast == 20
    writeFile(sidecarPathFor(image), "{ not json")
    check loadAssetColorProfile(image).isNone

  test "parity vector for the frontend preview":
    # The same photo, profile and arithmetic as the TypeScript port; the
    # expected bytes are what the Nim pipeline produced when the port was
    # written (2026-10-10; end points widened and hue made a degree rotation the same day). A change here
    # must be mirrored in adjust.ts.
    let profile = profileOf("""{"exposure": 0.4, "contrast": 25, "whites": -30, "blacks": 15,
      "saturation": 20, "shadows": {"luminance": -10, "b": 20}, "midtones": {"r": 10},
      "highlights": {"luminance": 15, "g": -10},
      "hues": {"red": {"hue": 40, "saturation": -30, "luminance": 20},
               "green": {"hue": -50, "saturation": 60, "luminance": -20},
               "blue": {"luminance": 30}}}""")
    let image = gradient(4, 3)
    applyAssetColors(image, profile)
    check pixelsOf(image) == @[
      0, 0, 192, 109, 0, 142, 248, 8, 109, 247, 14, 105,
      0, 160, 83, 116, 177, 87, 240, 190, 130, 248, 198, 135,
      0, 238, 1, 190, 255, 71, 252, 255, 110, 255, 255, 114]

  test "dither parity vector for the frontend preview":
    # forEachPaletteDithered on the same gradient against the Spectra table
    # (hole included), jitter amplitude 8: the indices the TypeScript port
    # (frontend/src/utils/assetColors/dither.ts) must reproduce exactly.
    let image = gradient(8, 4)
    var indices: seq[int] = @[]
    image.forEachPaletteDithered(spectra6ColorPalette, x, y, index):
      indices.add(index)
    check indices == @[0, 0, 0, 3, 3, 3, 3, 3, 5, 5, 5, 5, 1, 3, 1, 3,
      6, 6, 1, 2, 1, 1, 2, 1, 5, 6, 6, 1, 2, 1, 2, 1]

  test "the dither of a small gradient, pinned: FrameOS Warm":
    setDitherWarm(true)
    defer: setDitherWarm(false)
    let image = gradient(8, 4)
    var indices: seq[int] = @[]
    image.forEachPaletteDithered(spectra6ColorPalette, x, y, index):
      indices.add(index)
    check indices == @[0, 0, 0, 3, 0, 3, 3, 3, 6, 5, 6, 1, 3, 0, 3, 3,
      6, 6, 6, 0, 1, 2, 1, 3, 6, 6, 0, 6, 0, 0, 0, 2]

  test "FrameOS Warm's corpus, which the previews' port replays":
    # docs/ink-light-fixtures.json: frontend/src/utils/assetColors/inkLight.ts
    # is held to it by asset-colors.test.ts. INK_LIGHT_FIXTURES=write writes it.
    setDitherWarm(true)
    defer:
      setDitherWarm(false)
      setFrameColorSettings(parseFrameColorSettings(nil))
      setAssetColorsPanelPalette(@[])
    const path = currentSourcePath().parentDir / "../../../../../docs/ink-light-fixtures.json"
    var colors: seq[(int, int, int)]
    for r in [0, 25, 90, 170, 255]:
      for g in [0, 60, 130, 205, 255]:
        for b in [0, 45, 120, 190, 255]: colors.add((r, g, b))
    for color in [(205, 150, 120), (160, 110, 85), (190, 125, 85), (180, 100, 110), (110, 130, 70), (200, 212, 235)]:
      colors.add(color) # skin, warm light indoors, lips, leaves, a flag's white
    let panels = newJArray()
    for palette in [panelPaletteForDevice("waveshare.EPD_13in3e"), saturated7ColorPalette, saturated4ColorPalette]:
      let light = inkLightFor(palette)
      let (inLight, photo, luts) = (newJArray(), newJArray(), newJArray())
      for (r, g, b) in colors:
        var
          row = [r.int16, g.int16, b.int16]
          color = r.uint32 or (g.uint32 shl 8) or (b.uint32 shl 16)
          luma: uint8
        light.rowIntoLight(cast[ptr UncheckedArray[int16]](row[0].addr), 1)
        light.photoRow(cast[ptr UncheckedArray[uint32]](color.addr), cast[ptr UncheckedArray[uint8]](luma.addr), 1)
        inLight.add(%*[row[0].int, row[1].int, row[2].int])
        photo.add(%*[int(color and 255), int((color shr 8) and 255), int((color shr 16) and 255),
          int(color shr 24), luma.int])
      for (lo, hi) in [(0, 255), (30, 157)]:
        var
          histogram: array[256, int]
          lut: array[256, uint8]
          levels: seq[int]
        histogram[lo] = 500
        histogram[hi] = 500
        check light.lightFitLut(histogram, 1000, lut)
        for level in lut: levels.add(level.int)
        luts.add(%*{"lo": lo, "hi": hi, "lut": levels})
      var image = gradient(24, 16)
      setAssetColorsPanelPalette(palette)
      setFrameColorSettings(FrameColorSettings(autoFit: "on", warm: true))
      forgetFittedPhotos()
      applyAutoFitToDrawn(image, 0, 0, 24, 16)
      let fitted = pixelsOf(image)
      image = gradient(24, 16)
      var indices: seq[int]
      image.forEachPaletteDithered(palette, x, y, index):
        indices.add(index)
      let inks = newJArray()
      for (r, g, b) in palette: inks.add(%*[r, g, b])
      panels.add(%*{"palette": inks, "inLight": inLight, "photo": photo, "fit": luts,
        "gradientFitted": fitted, "gradientDithered": indices})
    let tried = newJArray()
    for (r, g, b) in colors: tried.add(%*[r, g, b])
    if getEnv("INK_LIGHT_FIXTURES") == "write":
      writeFile(path, $(%*{"colors": tried, "panels": panels}) & "\n")
    # The tables are floats: a level more or less is another C library's.
    proc near(a, b: JsonNode, slack: int): bool =
      if a.kind == JInt: return abs(a.getInt() - b.getInt()) <= slack
      if a.len != b.len: return false
      for i in 0 ..< a.len:
        if not near(a[i], b[i], slack): return false
      true
    let kept = parseFile(path)
    check kept["colors"] == tried
    check kept["panels"].len == panels.len
    for i in 0 ..< panels.len:
      let (now, was) = (panels[i], kept["panels"][i])
      check now["palette"] == was["palette"]
      check near(now["inLight"], was["inLight"], 2)
      check near(now["photo"], was["photo"], 1)
      check near(now["gradientFitted"], was["gradientFitted"], 2)
      check now["gradientDithered"] == was["gradientDithered"]
      for j in 0 .. 1: check near(now["fit"][j]["lut"], was["fit"][j]["lut"], 1)

suite "the frame's automatic fit":
  setup:
    setAssetColorsPanelPalette(spectra6ColorPalette)
    setFrameColorSettings(parseFrameColorSettings(nil))
    clearGradedImages()

  test "the panel palette follows the device name":
    check panelPaletteForDevice("waveshare.EPD_13in3e").len == 6
    check panelPaletteForDevice("waveshare.EPD_9in7e").len == 6
    check panelPaletteForDevice("pimoroni.inky_impression_7_2025").len == 6
    check panelPaletteForDevice("pimoroni.inky_impression_7").len == 6
    check panelPaletteForDevice("samsung.em32dx").len == 6
    check panelPaletteForDevice("samsung.em13dx").len == 6
    check panelPaletteForDevice("pimoroni.inky_impression_7_3") == saturated7ColorPalette
    check panelPaletteForDevice("waveshare.EPD_7in3f") == saturated7ColorPalette
    check panelPaletteForDevice("waveshare.EPD_2in13g") == saturated4ColorPalette
    check panelPaletteForDevice("waveshare.EPD_7in5_V2").len == 0
    check panelPaletteForDevice("framebuffer").len == 0
    let custom = @[(1, 1, 1), (2, 2, 2), (3, 3, 3), (4, 4, 4), (5, 5, 5), (6, 6, 6)]
    check panelPaletteForDevice("waveshare.EPD_7in3e", custom) == custom
    check panelPaletteForDevice("waveshare.EPD_7in3f", custom) == saturated7ColorPalette

  test "the end points map the photo's range onto the palette's":
    let image = gradient(16, 16)
    let endPoints = autoEndPoints(image, 0, 0, 16, 16, assetColorsPanelPalette)
    check endPoints.isSome
    # Brighter than the panel's white → pulled down; the floor lifted to the
    # palette's black.
    check endPoints.get().whites < -50
    check endPoints.get().blacks > 0
    var profile = AssetColorProfile()
    profile.whites = endPoints.get().whites
    profile.blacks = endPoints.get().blacks
    applyAssetColors(image, profile)
    let bright = image.unsafe[15, 15]
    let lum = luminance(bright.r.float, bright.g.float, bright.b.float) / 255.0
    check abs(lum - paletteRange(assetColorsPanelPalette).hi) < 0.06
    # A flat rectangle has nothing to fit.
    let flat = newImage(4, 4)
    flat.fill(rgbx(100, 100, 100, 255))
    check autoEndPoints(flat, 0, 0, 4, 4, assetColorsPanelPalette).isNone

  test "the lookup table is the float pipeline, level for level":
    let profile = profileOf("""{"exposure": 0.3, "contrast": 20, "whites": -40, "blacks": 10}""")
    check profile.isLinearProfile()
    let lut = linearLut(profile)
    for level in 0 .. 255:
      let v = level.float / 255.0
      let viaFloat = adjustPixel(profile, v, v, v)
      check lut[level] == uint8(max(0.0, min(255.0, (viaFloat.r * 255.0).round())))
    check not profileOf("""{"saturation": 5}""").isLinearProfile()
    check not profileOf("""{"hues": {"red": {"hue": 5}}}""").isLinearProfile()

  test "the integer luminance bin is round() of the float luminance, for every colour":
    # The fit's histogram (16.7 M colours: every one the bins can see).
    var mismatches = 0
    for r in 0 .. 255:
      for g in 0 .. 255:
        for b in 0 .. 255:
          let viaFloat = max(0, min(255, luminance(r.float, g.float, b.float).round().int))
          if luminanceBin(r.uint8, g.uint8, b.uint8) != viaFloat:
            inc mismatches
    check mismatches == 0

  test "the fit stores what the per-pixel float loop stored, on every canvas format":
    # The loops as they were before they went row by row and integer (one
    # `unsafe[x, y]` and a float luminance per pixel): the reference.
    proc referenceFit(image: Image, x0, y0, width, height: int) =
      var histogram: array[256, int]
      for y in y0 ..< y0 + height:
        for x in x0 ..< x0 + width:
          let p = image.unsafe[x, y]
          histogram[max(0, min(255, luminance(p.r.float, p.g.float, p.b.float).round().int))] += 1
      let total = width * height
      let (loCount, hiCount) = ((total.float * 0.005).int, (total.float * 0.995).int)
      var (seen, lo, hi, loFound) = (0, 0, 255, false)
      for level in 0 .. 255:
        seen += histogram[level]
        if not loFound and seen > loCount:
          lo = level
          loFound = true
        if seen >= hiCount:
          hi = level
          break
      # Same histogram, same end points: compare those through the public proc.
      let endPoints = autoEndPoints(image, x0, y0, width, height, assetColorsPanelPalette)
      check endPoints.isSome == (hi - lo >= 3)
      if endPoints.isNone:
        return
      var profile = AssetColorProfile()
      profile.whites = endPoints.get().whites
      profile.blacks = endPoints.get().blacks
      var lut = linearLut(profile)
      if ditherIsWarm():
        check inkLightFor(assetColorsPanelPalette).lightFitLut(histogram, total, lut)
      for y in y0 ..< y0 + height:
        for x in x0 ..< x0 + width:
          let p = image.unsafe[x, y]
          image.unsafe[x, y] = rgbx(lut[p.r], lut[p.g], lut[p.b], p.a)

    proc photoInto(image: Image) =
      for y in 0 ..< image.height:
        for x in 0 ..< image.width:
          image.unsafe[x, y] = rgbx(uint8((x * 37 + y * 11) mod 256), uint8((y * 255) div image.height),
            uint8((x * y) mod 251), 255)

    proc samePixels(a, b: Image): bool =
      for y in 0 ..< a.height:
        for x in 0 ..< a.width:
          if a.unsafe[x, y] != b.unsafe[x, y]:
            return false
      true

    proc makers(w, h: int): seq[proc(): Image] =
      result.add(proc(): Image = newImage(w, h))
      result.add(proc(): Image =
        let image = newImage565(w, h)
        image.ditherStores = true
        image)
      result.add(proc(): Image = newImage565(w, h))
      result.add(proc(): Image = newImageGray8(w, h))
      result.add(proc(): Image = newImageGray4(w, h))

    # The fit of color inks sharpens too: written out, from a copy.
    proc referencePhotoFit(image: Image, x0, y0, width, height: int) =
      var histogram: array[256, int]
      for y in y0 ..< y0 + height:
        for x in x0 ..< x0 + width:
          let p = image.unsafe[x, y]
          inc histogram[luminanceBin(p.r, p.g, p.b)]
      let light = inkLightFor(assetColorsPanelPalette)
      var lut: array[256, uint8]
      check light.lightFitLut(histogram, width * height, lut)
      var colors = newSeq[uint32](width * height)
      var lumas = newSeq[uint8](width * height)
      for y in 0 ..< height:
        for x in 0 ..< width:
          let p = image.unsafe[x0 + x, y0 + y]
          colors[y * width + x] = lut[p.r].uint32 or (lut[p.g].uint32 shl 8) or (lut[p.b].uint32 shl 16)
        light.photoRow(cast[ptr UncheckedArray[uint32]](colors[y * width].addr),
          cast[ptr UncheckedArray[uint8]](lumas[y * width].addr), width)
      for y in 0 ..< height:
        for x in 0 ..< width:
          var sum = 0
          for j in -4 .. 4:
            var row = 0
            for i in -4 .. 4:
              row += lumas[clamp(y + j, 0, height - 1) * width + clamp(x + i, 0, width - 1)].int * (5 - abs(i))
            sum += (row + 12) div 25 * (5 - abs(j))
          let
            color = colors[y * width + x]
            skin = int(color shr 24)
            shade = clamp((200 - lumas[y * width + x].int) / 64, 0.0, 1.0)
            off = clamp(25 * lumas[y * width + x].int - sum, -1200, 1200) * (255 - skin + int(2 * skin.float * shade))
            add = (off * 41 + (1 shl 18)) shr 19
          template channel(shift: int): uint8 = clamp(int((color shr shift) and 255) + add, 0, 255).uint8
          image.unsafe[x0 + x, y0 + y] = rgbx(channel(0), channel(8), channel(16), 255)

    # Rows split between two workers, as on an ESP32 (fos_rows.c): blocks
    # handed to worker 0 and 1 in turn, so both histograms fill and are added.
    proc alternate(fn: RowsProc, ctx: pointer, rows, blockRows: int32) {.cdecl, gcsafe, raises: [].} =
      var first = 0'i32
      while first < rows:
        let last = min(rows, first + max(1'i32, blockRows))
        fn(ctx, (first div max(1'i32, blockRows)) and 1, first, last)
        first = last
    var cases: seq[proc(): Image]
    for make in makers(61, 37): cases.add make
    let savedRunner = rowsRunner
    let savedWorkers = rowsWorkers
    rowsRunner = alternate
    rowsWorkers = 2
    defer:
      rowsRunner = savedRunner
      rowsWorkers = savedWorkers
    # Big enough to be shared between the workers (64 K pixels).
    for make in makers(331, 211): cases.add make

    for light in [false, true]:
     setDitherWarm(light)
     for make in cases:
       proc reference(image: Image, x0, y0, width, height: int) =
         if light and image.format in {pfRgb565, pfRgbx}: referencePhotoFit(image, x0, y0, width, height)
         else: referenceFit(image, x0, y0, width, height)
       # The whole image, a rectangle of it, and a view of it.
       let (fast, slow) = (make(), make())
       photoInto(fast)
       photoInto(slow)
       applyAutoFitToDrawn(fast, 0, 0, fast.width, fast.height)
       reference(slow, 0, 0, slow.width, slow.height)
       check samePixels(fast, slow)

       let (fastRect, slowRect) = (make(), make())
       photoInto(fastRect)
       photoInto(slowRect)
       applyAutoFitToDrawn(fastRect, 7, 5, 40, 23)
       reference(slowRect, 7, 5, 40, 23)
       check samePixels(fastRect, slowRect)

       let (fastBase, slowBase) = (make(), make())
       photoInto(fastBase)
       photoInto(slowBase)
       let (fastView, slowView) = (fastBase.view(9, 3, 30, 20), slowBase.view(9, 3, 30, 20))
       applyAutoFitToDrawn(fastView, 0, 0, fastView.width, fastView.height)
       reference(slowView, 0, 0, slowView.width, slowView.height)
       check samePixels(fastBase, slowBase)

  test "a level more or less at a picture's darkest tone hardly moves the fit of color inks":
    setDitherWarm(true)
    proc curve(lo, hi: int): array[256, uint8] =
      var histogram: array[256, int]
      for level in lo .. hi: histogram[level] = 100
      check inkLightFor(spectra6ColorPalette).lightFitLut(histogram, 100 * (hi - lo + 1), result)
    for (lo, hi) in [(0, 255), (30, 157), (54, 182), (90, 140)]:
      let (one, other) = (curve(lo, hi), curve(lo + 1, hi))
      for level in 0 .. 255:
        # 12 is a picture of 50 levels stretched to the panel's 170, by the
        # black ink, where the lift is steepest. Below that ink it was 17.
        check abs(one[level].int - other[level].int) <= (if hi - lo > 100: 8 else: 12)
        if level > 0: check one[level] >= one[level - 1]

  test "the fit of color inks: a midtone between its share of the light and of the numbers":
    setDitherWarm(true)
    var histogram: array[256, int]
    histogram[0] = 500
    histogram[255] = 500
    let light = inkLightFor(spectra6ColorPalette)
    var lut, dull: array[256, uint8]
    check light.lightFitLut(histogram, 1000, lut)
    let (dark, grey, white) = (lightOf((lut[0].int, 0, 0)).r, lightOf((lut[128].int, 0, 0)).r,
      lightOf((lut[255].int, 0, 0)).r)
    check (grey - dark) / (white - dark) > lightOf((128, 0, 0)).r + 0.05 # faces were too dark
    check lut[128].int < (lut[0].int + lut[255].int) div 2 + 24           # and bleached
    for level in 1 .. 255:
      check lut[level] >= lut[level - 1]
    # Nothing to fit in a flat picture, and a dull one is not torn apart.
    var one: array[256, int]
    one[90] = 1000
    check not light.lightFitLut(one, 1000, dull)
    one[110] = 1000
    check light.lightFitLut(one, 2000, dull)
    check dull[110].int - dull[90].int < 100

  proc asPhoto(r, g, b: int): tuple[r, g, b, skin: int] =
    ## One fitted color as `photoRow` makes it.
    var
      color = r.uint32 or (g.uint32 shl 8) or (b.uint32 shl 16)
      luma: uint8
    inkLightFor(spectra6ColorPalette).photoRow(cast[ptr UncheckedArray[uint32]](color.addr),
      cast[ptr UncheckedArray[uint8]](luma.addr), 1)
    (int(color and 255), int((color shr 8) and 255), int((color shr 16) and 255), int(color shr 24))

  test "a pale yellow stays bright and yellow":
    # The glow behind a parrot went grey: (157, 167, 139) and darker than its neighbors.
    setDitherWarm(true)
    let light = inkLightFor(spectra6ColorPalette)
    for c in [[191, 190, 154], [191, 190, 142], [190, 187, 128], [189, 182, 108]]:
      var row: array[3, int16]
      for i in 0 .. 2: row[i] = c[i].int16
      light.rowIntoLight(cast[ptr UncheckedArray[int16]](row[0].addr), 1)
      check row[0] > 1640 # sRGB 170, of 4095
      check row[1] > 1640
      check row[2] < row[1] * 3 div 4

  test "what the fit makes of a photo's colors: greys, blues and pure colors stay":
    setDitherWarm(true)
    for level in 0 .. 255:
      check asPhoto(level, level, level) == (level, level, level, 0)
      check asPhoto(level div 2, level div 2, level) == (level div 2, level div 2, level, 0)
    for (r, g, b) in [(0, 255, 0), (0, 0, 255), (0, 255, 255)]:
      check asPhoto(r, g, b) == (r, g, b, 0)
    for (r, g, b) in [(255, 0, 0), (200, 20, 25), (190, 30, 60)]: # a red jacket is no skin
      let red = asPhoto(r, g, b)
      check red.skin == 0
      check red.r == r and red.g == g and red.b in b div 2 .. b

  test "what the fit makes of a photo's colors: skin and lips lose color, lips more, and stay pink":
    setDitherWarm(true)
    proc strength(c: tuple[r, g, b, skin: int]): float = (max(c.r, max(c.g, c.b)) - min(c.r, min(c.g, c.b))) / max(c.r, max(c.g, c.b))
    proc before(r, g, b: int): float = strength((r, g, b, 0))
    for (r, g, b) in [(205, 150, 120), (160, 110, 85), (230, 180, 150)]:
      let skin = asPhoto(r, g, b)
      check skin.skin > 200
      check skin.r > skin.g and skin.g > skin.b
      check strength(skin) < before(r, g, b)
    let lips = asPhoto(180, 100, 110)
    check lips.skin > 200
    check lips.b > lips.g # pink: the warmth made them red
    check strength(lips) / before(180, 100, 110) < strength(asPhoto(180, 120, 90)) / before(180, 120, 90)

  test "what the fit makes of a photo's colors: leaves are calmer, yellower and no paler":
    setDitherWarm(true)
    for (r, g, b) in [(110, 130, 70), (90, 120, 60), (150, 160, 90)]:
      let leaf = asPhoto(r, g, b)
      check leaf.skin == 0
      check leaf.g > leaf.r and leaf.g < g
      check leaf.g - leaf.r < g - r
      check leaf.r - leaf.b >= r - b # the yellow stays: a forest was cold without

  test "what the fit makes of a photo's colors: a pale blue near white is whiter, a dim or a strong one stays":
    setDitherWarm(true)
    proc blueness(c: tuple[r, g, b, skin: int]): int = c.b - c.r
    check blueness(asPhoto(200, 212, 235)) < 25
    check asPhoto(100, 106, 118) == (100, 106, 118, 0)
    check asPhoto(110, 130, 220) == (110, 130, 220, 0)

  test "in light: a pale blue stays bright, a dark grey has less of the paper's tint than a light one":
    setDitherWarm(true)
    proc inLight(r, g, b: int): array[3, float] =
      var row = [r.int16, g.int16, b.int16]
      inkLightFor(spectra6ColorPalette).rowIntoLight(cast[ptr UncheckedArray[int16]](row[0].addr), 1)
      [row[0].float, row[1].float, row[2].float]
    proc bright(c: array[3, float]): float = 0.2126 * c[0] + 0.7152 * c[1] + 0.0722 * c[2]
    # The white of a flag and blue sand, fitted: they were half as bright as greys of their light.
    for (r, g, b, grey) in [(153, 173, 216, 172), (168, 172, 255, 178)]:
      check bright(inLight(r, g, b)) > 0.8 * bright(inLight(grey, grey, grey))
    # Red beside green: brown hair and shadows were green with all of the tint.
    let (dark, light) = (inLight(70, 70, 70), inLight(175, 175, 175))
    check light[0] < light[1]
    check dark[0] / dark[1] > light[0] / light[1] + 0.02

  test "the fit of color inks sharpens leaves, and skin the more the darker it is":
    setDitherWarm(true)
    proc contrast(a, b: ColorRGBA): float =
      ## Between stripes 6 pixels wide, of what the same colors have in blocks.
      proc drawn(stripe: int): float =
        let image = newImage(192, 96)
        for y in 0 ..< 96:
          for x in 0 ..< 192: # its ends of black and white fix the curve
            image.unsafe[x, y] = (if y < 8: rgba(0, 0, 0, 255) elif y >= 88: rgba(255, 255, 255, 255)
              elif (x div stripe) mod 2 == 0: a else: b).rgbx
        applyAutoFitToDrawn(image, 0, 0, 192, 96)
        abs(image[96 + stripe div 2, 48].g.float - image[96 - stripe div 2, 48].g.float)
      drawn(6) / drawn(96)
    setAssetColorsPanelPalette(spectra6ColorPalette)
    check contrast(rgba(110, 130, 70, 255), rgba(70, 85, 45, 255)) > 1.1
    let
      bright = contrast(rgba(250, 205, 180, 255), rgba(235, 188, 162, 255))
      shaded = contrast(rgba(120, 80, 62, 255), rgba(95, 62, 48, 255))
    checkpoint("bright skin " & $bright & ", in the shade " & $shaded)
    check bright in 1.0 .. 1.3
    check shaded > bright + 0.1 # a small face in a dark room had no eyes

  test "the fit of color inks leaves a pixel one sees through as drawn":
    setDitherWarm(true)
    let image = newImage(64, 64)
    for y in 0 ..< 64:
      for x in 0 ..< 64:
        let v = uint8(x * 3 + 20)
        image[x, y] = rgba(v, v div 2, v div 3, if y < 32: 128 else: 255).rgbx
    let before = image.copy
    applyAutoFitToDrawn(image, 0, 0, 64, 64)
    for x in 0 ..< 64: check image[x, 10] == before[x, 10]
    check image[60, 50] != before[60, 50]

  test "the fit and the dither share one set of tables":
    setDitherWarm(true)
    var noHole: seq[(int, int, int)]
    for color in spectra6ColorPalette:
      if color[0] < 999: noHole.add color
    # Made for the fit first: the dither's picture is what it is without.
    let image = gradient(16, 8)
    var alone, after: seq[int]
    discard inkLightFor(saturated7ColorPalette)
    image.forEachPaletteDithered(spectra6ColorPalette, x, y, index): alone.add index
    discard inkLightFor(saturated7ColorPalette)
    let fits = inkLightFor(noHole, grid = false)
    check inkLightFor(spectra6ColorPalette) == fits
    image.forEachPaletteDithered(spectra6ColorPalette, x, y, index): after.add index
    check alone == after

  test "a drawn photo is fitted by default on a palette panel and left alone elsewhere":
    let canvas = gradient(16, 16)
    let before = pixelsOf(canvas)
    applyAutoFitToDrawn(canvas, 0, 0, 16, 16)
    check pixelsOf(canvas) != before
    # Off by default without a palette (an HDMI frame)…
    setAssetColorsPanelPalette(@[])
    let hdmi = gradient(16, 16)
    applyAutoFitToDrawn(hdmi, 0, 0, 16, 16)
    check pixelsOf(hdmi) == before
    # …unless asked for, and never when switched off.
    setFrameColorSettings(parseFrameColorSettings(parseJson("""{"autoFit": "on"}""")))
    applyAutoFitToDrawn(hdmi, 0, 0, 16, 16)
    check pixelsOf(hdmi) != before
    setAssetColorsPanelPalette(spectra6ColorPalette)
    setFrameColorSettings(parseFrameColorSettings(parseJson("""{"autoFit": "off"}""")))
    let off = gradient(16, 16)
    applyAutoFitToDrawn(off, 0, 0, 16, 16)
    check pixelsOf(off) == before

  test "only the drawn rectangle is fitted":
    let canvas = newImage(8, 4)
    canvas.fill(rgbx(255, 255, 255, 255))
    for y in 0 ..< 4:
      for x in 0 ..< 4:
        canvas.unsafe[x, y] = rgbx(uint8(x * 80), uint8(y * 80), 255, 255)
    applyAutoFitToDrawn(canvas, 0, 0, 4, 4)
    check canvas.unsafe[6, 2] == rgbx(255, 255, 255, 255)
    check canvas.unsafe[3, 3] != rgbx(240, 240, 255, 255)

  test "a caption over a fitted photo leaves the photo's look alone, a new photo gets its own":
    setDitherWarm(true)
    forgetFittedPhotos()
    let leaf = rgba(100, 130, 60, 255)
    proc drawn(): Image =
      result = newImage565(64, 64)
      for y in 0 ..< 64:
        for x in 0 ..< 64: result[x, y] = if y < 8: rgba(0, 0, 0, 255) elif y >= 56: rgba(255, 255, 255, 255) else: leaf
    proc green(image: Image): int = image[32, 32].rgba.g.int - image[32, 32].rgba.r.int
    let photo = drawn()
    photo.applyAutoFitToDrawn(0, 0, 64, 64)
    let once = photo.green
    let fitted = photo[32, 32]
    check once < 30
    # Over half of it, through a view of the canvas: a view's rectangle is the canvas's.
    photo.view(0, 16, 64, 48).applyAutoFitToDrawn(0, 0, 64, 40, over = true)
    check photo[32, 32] == fitted
    photo.applyAutoFitToDrawn(0, 0, 64, 64) # a photo that covers it is one
    check photo[32, 32] != fitted
    # The next render's photo.
    forgetFittedPhotos()
    let again = drawn()
    again.applyAutoFitToDrawn(0, 0, 64, 64)
    check again.green == once
    forgetFittedPhotos()

  test "the canvas around a layout's scenes is fitted once, the scenes not again":
    # The canvas but for two rectangles, as bands cut where they stand.
    let rects = rectsAround(10, 6, [[2, 1, 5, 4], [6, 2, 8, 6]])
    var covered = 0
    for r in rects:
      covered += (r[2] - r[0]) * (r[3] - r[1])
      for (hx0, hy0, hx1, hy1) in [(2, 1, 5, 4), (6, 2, 8, 6)]:
        check r[2] <= hx0 or r[0] >= hx1 or r[3] <= hy0 or r[1] >= hy1
    check covered == 60 - 9 - 8
    check rectsAround(4, 4, []) == @[[0, 0, 4, 4]]
    check rectsAround(4, 4, [[0, 0, 4, 4]]).len == 0
    # A layout's picture with a scene in its hole: the chrome is fitted, the
    # hole is left as its scene left it (a second fit dimmed a Spectra's white
    # from #bdbebd to #949294 under the reTerminal layout; the UX bench,
    # 2026-11-27).
    setAssetColorsPanelPalette(spectra6ColorPalette)
    setFrameColorSettings(parseFrameColorSettings(parseJson("""{"autoFit": "on"}""")))
    let canvas = gradient(16, 16)
    for y in 4 ..< 12:
      for x in 4 ..< 12:
        canvas.unsafe[x, y] = rgbx(189, 190, 189, 255)
    let hole = pixelsOf(canvas.subImage(4, 4, 8, 8))
    let chrome = canvas.unsafe[0, 0]
    applyAutoFitAround(canvas, [[4, 4, 12, 12]])
    check pixelsOf(canvas.subImage(4, 4, 8, 8)) == hole
    check canvas.unsafe[0, 0] != chrome

  test "a photo graded by its sidecar is not fitted on top":
    let graded = gradient(16, 16)
    markImageGraded(graded)
    check isImageGraded(graded)
    let canvas = gradient(16, 16)
    let before = pixelsOf(canvas)
    applyAutoFitToDrawn(canvas, 0, 0, 16, 16, graded)
    check pixelsOf(canvas) == before
    unmarkImageGraded(graded)
    check not isImageGraded(graded)
    applyAutoFitToDrawn(canvas, 0, 0, 16, 16, graded)
    check pixelsOf(canvas) != before
    markImageGraded(graded)
    clearGradedImages()
    check not isImageGraded(graded)

  test "the global correction runs on the whole canvas, on any display":
    setAssetColorsPanelPalette(@[])
    setFrameColorSettings(parseFrameColorSettings(parseJson("""{"global": {"exposure": 1}}""")))
    check frameColorSettings.global.exposure == 1
    check frameColorSettings.global.palette.len == 0
    let canvas = newImage(2, 1)
    canvas.fill(rgbx(60, 60, 60, 255))
    applyGlobalColorCorrection(canvas)
    check canvas.unsafe[1, 0].r == 120
    # Neutral settings touch nothing.
    setFrameColorSettings(parseFrameColorSettings(parseJson("""{"autoFit": "nonsense", "global": {}}""")))
    check frameColorSettings.autoFit == "default"
    check not ditherIsWarm() and not frameColorSettings.warm
    for (word, warm) in [("warm", true), ("neutral", false), ("hot", false)]:
      setFrameColorSettings(parseFrameColorSettings(%*{"dither": word}))
      check ditherIsWarm() == warm
    setFrameColorSettings(parseFrameColorSettings(nil))
    applyGlobalColorCorrection(canvas)
    check canvas.unsafe[1, 0].r == 120

  test "the drawn rectangle follows the placement":
    check drawnImageRect(800, 480, 1600, 1200, "cover") == (0, 0, 800, 480)
    check drawnImageRect(800, 480, 400, 400, "contain") == (160, 0, 480, 480)
    check drawnImageRect(800, 480, 400, 400, "stretch") == (0, 0, 800, 480)
    check drawnImageRect(800, 480, 100, 50, "center") == (350, 215, 100, 50)
    check drawnImageRect(800, 480, 100, 50, "top-left", 10, 20) == (10, 20, 100, 50)
    check drawnImageRect(800, 480, 100, 50, "bottom-right") == (700, 430, 100, 50)
    check drawnImageRect(800, 480, 800, 480, "cover", 100, 0) == (100, 0, 700, 480)
    check drawnImageRect(800, 480, 100, 50, "top-left", 900, 0) == (0, 0, 0, 0)

  test "whether the panel shows colors, by its canvas, then its device":
    # A scene's "auto" draws in high contrast where it does not (app.frame.color).
    check panelShowsColor("wasm", pfRgb565)
    check panelShowsColor("wasm", pfRgbx)
    check not panelShowsColor("wasm", pfGray8)
    check not panelShowsColor("waveshare.EPD_7in3e", pfGray4)
    check not panelShowsColor("waveshare.EPD_10in3", pfRgbx)
    check panelShowsColor("waveshare.EPD_7in3e", pfRgbx)
