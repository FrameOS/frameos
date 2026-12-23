## Per-image colour profiles: the `<image>.frameos.json` sidecar.
##
## A photo on the assets folder may sit next to a small JSON file that says
## how it should be adjusted before the panel dither sees it: exposure,
## contrast, the black and white points, saturation, a tint per tonal range
## (shadows / midtones / highlights), hue, saturation and luminance per hue
## range, and optionally the palette the dither should quantise this one
## photo against. The editor's "Auto" is a preset that fills the white and
## black points in from the photo's histogram; the runtime only ever applies
## sliders. The editor in
## the Assets panel (`frontend/src/utils/assetColors/`) writes the file and
## previews it with the same arithmetic; `docs/asset-color-profiles.md` is
## the contract for both sides. Keep the two in step: a slider that behaves
## differently on the panel than in the preview is a bug in one of them.
##
## The name is deliberately not dot-prefixed. Every device write path refuses
## hidden names (the cloud hub, the ESP32, the admin upload sanitiser), and
## the file must be writable through the same verbs an image is.
##
## Why it exists: a six-colour Spectra panel's measured white is (178, 193,
## 192). Everything in a photo brighter than that quantises to solid white,
## with the diffused error clipped away — the highlights are flat. Pulling
## the white point down (the editor's Auto preset does it from the photo's
## histogram) puts the texture back; the rest is ordinary grading.

import std/[json, math, options, os, strutils]
import pixie

import ./dither
import ../panel_shape
import ../render_probe


const
  AssetColorSidecarSuffix* = ".frameos.json"
  ## Sidecars are tiny; a bigger file is not one of ours.
  AssetColorSidecarMaxBytes = 65536
  ## Hue range centres, degrees, in the order the sidecar lists them.
  HueRangeNames* = ["red", "orange", "yellow", "green", "aqua", "blue", "purple", "magenta"]
  HueRangeCentres = [0.0, 30.0, 60.0, 120.0, 180.0, 240.0, 280.0, 320.0]
  ## How far the end points travel at ±100: a white point of 1.4 is what a
  ## Spectra panel's white (luminance 0.74) needs to take a photo's full
  ## range, which is what the automatic fit asks for.
  EndPointRange* = 0.4
  # The grey weights the dither uses (utils/dither: toGrayscaleFloat).
  LumR = 0.21
  LumG = 0.72
  LumB = 0.07

type
  ToneRange* = object
    ## -100 .. 100 each. `luminance` lifts or drops the range, the tints
    ## push it towards (or away from) red, green and blue.
    luminance*, r*, g*, b*: float
  HueRange* = object
    ## A hue rotation in degrees (-180 .. 180), then a saturation scale and
    ## a luminance shift (-100 .. 100) for the colors near one hue centre.
    hue*, saturation*, luminance*: float
  AssetColorProfile* = object
    exposure*: float   ## stops, -3 .. 3
    contrast*: float   ## -100 .. 100
    whites*: float     ## -100 .. 100; negative pulls the highlights below the panel's white
    blacks*: float     ## -100 .. 100; positive lifts the shadows
    saturation*: float ## -100 .. 100
    shadows*, midtones*, highlights*: ToneRange
    hues*: array[8, HueRange]
    ## The dither palette for this photo, or empty for the panel's own.
    palette*: seq[(int, int, int)]

proc sidecarPathFor*(imagePath: string): string =
  imagePath & AssetColorSidecarSuffix

proc isSidecarPath*(path: string): bool =
  path.endsWith(AssetColorSidecarSuffix)

proc hasAdjustments*(profile: AssetColorProfile): bool =
  ## Whether applying the profile could change a pixel.
  if profile.exposure != 0 or profile.contrast != 0 or
      profile.whites != 0 or profile.blacks != 0 or profile.saturation != 0:
    return true
  for tone in [profile.shadows, profile.midtones, profile.highlights]:
    if tone.luminance != 0 or tone.r != 0 or tone.g != 0 or tone.b != 0:
      return true
  for hue in profile.hues:
    if hue.hue != 0 or hue.saturation != 0 or hue.luminance != 0:
      return true
  false

proc hasPaletteOverride*(profile: AssetColorProfile): bool =
  profile.palette.len > 0

# ----------------------------------------------------------------- parsing

proc clampSlider(value: float, lo = -100.0, hi = 100.0): float =
  if value != value: 0.0 else: max(lo, min(hi, value))

proc sliderOf(node: JsonNode, key: string, lo = -100.0, hi = 100.0): float =
  if node.isNil or node.kind != JObject or not node.hasKey(key):
    return 0.0
  let value = node[key]
  case value.kind
  of JInt, JFloat: clampSlider(value.getFloat(), lo, hi)
  of JString:
    try:
      clampSlider(parseFloat(value.getStr()), lo, hi)
    except ValueError:
      0.0
  else: 0.0

proc toneOf(node: JsonNode, key: string): ToneRange =
  let tone = if node.isNil or node.kind != JObject: nil else: node{key}
  ToneRange(
    luminance: sliderOf(tone, "luminance"),
    r: sliderOf(tone, "r"),
    g: sliderOf(tone, "g"),
    b: sliderOf(tone, "b"),
  )

proc parseHexColor(text: string): Option[(int, int, int)] =
  var hex = text.strip()
  if hex.startsWith("#"):
    hex = hex[1 ..^ 1]
  if hex.len != 6:
    return none((int, int, int))
  try:
    return some((parseHexInt(hex[0 .. 1]), parseHexInt(hex[2 .. 3]), parseHexInt(hex[4 .. 5])))
  except ValueError:
    return none((int, int, int))

proc parsePalette(node: JsonNode): seq[(int, int, int)] =
  ## `["#rrggbb", …]` or `[[r, g, b], …]`; one bad entry voids the whole
  ## override — the panel's own palette is always a better fallback than a
  ## partial one.
  if node.isNil or node.kind != JArray or node.len == 0:
    return @[]
  for entry in node:
    case entry.kind
    of JString:
      let color = parseHexColor(entry.getStr())
      if color.isNone:
        return @[]
      result.add(color.get())
    of JArray:
      if entry.len != 3:
        return @[]
      var channels: array[3, int]
      for i in 0 .. 2:
        if entry[i].kind notin {JInt, JFloat}:
          return @[]
        channels[i] = max(0, min(255, entry[i].getFloat().round().int))
      result.add((channels[0], channels[1], channels[2]))
    else:
      return @[]

proc parseAssetColorAdjustments*(colors: JsonNode): AssetColorProfile =
  ## The `colors` object alone (the sidecar's inner object, or frame.json's
  ## `colors.global`). Missing keys are neutral; unknown keys are ignored.
  result = AssetColorProfile(
    exposure: sliderOf(colors, "exposure", -3.0, 3.0),
    contrast: sliderOf(colors, "contrast"),
    whites: sliderOf(colors, "whites"),
    blacks: sliderOf(colors, "blacks"),
    saturation: sliderOf(colors, "saturation"),
    shadows: toneOf(colors, "shadows"),
    midtones: toneOf(colors, "midtones"),
    highlights: toneOf(colors, "highlights"),
    palette: parsePalette(if colors.isNil: nil else: colors{"palette"}),
  )
  let hues = if colors.isNil or colors.kind != JObject: nil else: colors{"hues"}
  for i, name in HueRangeNames:
    let hue = if hues.isNil or hues.kind != JObject: nil else: hues{name}
    result.hues[i] = HueRange(
      hue: sliderOf(hue, "hue", -180.0, 180.0),
      saturation: sliderOf(hue, "saturation"),
      luminance: sliderOf(hue, "luminance"),
    )

proc parseAssetColorProfile*(root: JsonNode): Option[AssetColorProfile] =
  ## `{"version": 1, "colors": {...}}`. Unknown keys are ignored, missing
  ## ones are neutral, so an older runtime reads a newer file.
  if root.isNil or root.kind != JObject:
    return none(AssetColorProfile)
  let colors = root{"colors"}
  if colors.isNil or colors.kind != JObject:
    return none(AssetColorProfile)
  some(parseAssetColorAdjustments(colors))

proc loadAssetColorProfile*(imagePath: string): Option[AssetColorProfile] =
  ## The profile next to `imagePath`, or none when there is no sidecar or it
  ## does not parse. Never raises: a broken sidecar must not take the photo
  ## down with it.
  let sidecar = sidecarPathFor(imagePath)
  try:
    if not fileExists(sidecar):
      return none(AssetColorProfile)
    if getFileSize(sidecar) > AssetColorSidecarMaxBytes:
      return none(AssetColorProfile)
    parseAssetColorProfile(parseJson(readFile(sidecar)))
  except CatchableError:
    none(AssetColorProfile)

proc luminance*(r, g, b: float): float {.inline.} =
  LumR * r + LumG * g + LumB * b

# ------------------------------------------------- the per-pixel loops
#
# The automatic fit runs over every pixel an image covers, twice (the
# histogram, then the table), on every render of a palette panel: 1.92 M
# pixels a pass on a 13.3" Spectra. Written the obvious way — `float`
# luminance and `round()` per pixel — that was ~6 µs a pixel on an ESP32-S3,
# whose FPU has no double precision (every `float` op is a soft-float call),
# and the render task on one core for seconds without letting its idle task
# run (the task watchdog; the hardware bench, reTerminal E1004, 2026-11-16).
# Integers alone were not enough: through `getPixel` / `setPixel` each pixel
# was still ~1.2 µs a pass, because the loop's -O2 kept gcc from inlining the
# -Os helpers it called (the 565 expand and pack, the bin, three zeroed
# temporaries), and a raw read of the same canvas took a twentieth of that
# (the E1004 again, measured on the device). So each format gets a loop of
# its own over its buffer, with nothing called per pixel (and no -O2 of its
# own: there is nothing to inline, and it cost flash): a 565 pixel's
# channels go through 32- and 64-entry tables, and its store through tables
# of what pixie's own pack (dithered or not) makes of each level, built per
# fit. A grey canvas keeps the accessors. The bins and the stored pixels are
# the same as before, bit for bit (test_asset_colors.nim compares them).

static:
  # The integer bins below are these weights in hundredths.
  doAssert LumR == 0.21 and LumG == 0.72 and LumB == 0.07

proc tieBin(r, g, b: int): int {.noinline.} =
  ## A sum ending in .50 is decided by the float sum, whose rounding error
  ## can put it on either side, exactly as before.
  max(0, min(255, luminance(r.float, g.float, b.float).round().int))

template binOf(r, g, b: int): int =
  ## `round(luminance(r, g, b))` on 0 .. 255 channels, in integers: the
  ## weights are whole hundredths, so the sum is exact.
  (let hundredths = 21 * r + 72 * g + 7 * b;
   if hundredths mod 100 != 50: (hundredths + 50) div 100 else: tieBin(r, g, b))

proc expandTable(bits: static int): array[1 shl bits, uint8] =
  for v in 0 ..< (1 shl bits):
    result[v] = (if bits == 5: (v shl 3) or (v shr 2) else: (v shl 2) or (v shr 4)).uint8

const
  Expand5 = expandTable(5)
  Expand6 = expandTable(6)

{.push boundChecks: off, overflowChecks: off, rangeChecks: off.}

proc luminanceBin*(r, g, b: uint8): int =
  binOf(r.int, g.int, b.int)

# The fit's two passes over a drawn rectangle (a histogram, then the table)
# were 0.75 to 1.45 s of every photo render on the reTerminal E1004, whose
# drawn rectangle is often the whole 1200x1600 canvas (the hardware bench,
# 2026-11-21): compiled for size, on one core. On a 565 or RGBX canvas they
# are row jobs both cores take (pixie's `rowsRunner`, fos_rows.c), each
# compiled at -O2 as the packers are; the histogram is one per worker, added
# up after. The pixels and the counts are the same as one loop's.
when defined(frameosEmbedded):
  from ../hot_loop import hotLoopDecl
  {.pragma: hotLoop, codegenDecl: hotLoopDecl.}
else:
  {.pragma: hotLoop.}

const fitRowsSharedPixels = 64 * 1024 ## a smaller rectangle is not worth waking the other core for

type FitRowsJob = object
  data16: ptr UncheckedArray[uint16]
  rgbx: ptr UncheckedArray[ColorRGBX]
  base, step: int ## dataIndex(xStart, yStart + r) = base + step * r
  width: int
  histograms: ptr array[2, array[256, int]]
  lut: ptr array[256, uint8]
  t5: ptr array[16, array[32, uint16]]
  t6: ptr array[16, array[64, uint16]]
  dither: bool

proc histogramRows565(ctx: pointer, worker, first, last: int32) {.cdecl, gcsafe, raises: [], hotLoop.} =
  let job = cast[ptr FitRowsJob](ctx)
  let px = job.data16
  {.cast(gcsafe).}:
    for r in first.int ..< last.int:
      if worker == 0: breathe()
      let rowStart = job.base + job.step * r
      for index in rowStart ..< rowStart + job.width:
        let p = px[index].int
        inc job.histograms[worker][binOf(Expand5[p shr 11].int, Expand6[(p shr 5) and 63].int, Expand5[p and 31].int)]

proc histogramRowsRgbx(ctx: pointer, worker, first, last: int32) {.cdecl, gcsafe, raises: [], hotLoop.} =
  let job = cast[ptr FitRowsJob](ctx)
  let px = job.rgbx
  for r in first.int ..< last.int:
    if worker == 0: breathe()
    let rowStart = job.base + job.step * r
    for index in rowStart ..< rowStart + job.width:
      inc job.histograms[worker][binOf(px[index].r.int, px[index].g.int, px[index].b.int)]

proc fitHistogram(image: Image, xStart, yStart, xEnd, yEnd: int,
    histogram: var array[256, int]) =
  let width = xEnd - xStart
  if image.format in {pfRgb565, pfRgbx}:
    var
      counts: array[2, array[256, int]]
      job = FitRowsJob(
        data16: (if image.format == pfRgb565: image.data16 else: nil),
        rgbx: (if image.format == pfRgbx: image.data else: nil),
        base: image.dataIndex(xStart, yStart),
        step: image.dataIndex(xStart, yStart + 1) - image.dataIndex(xStart, yStart),
        width: width, histograms: counts.addr)
    runRows((if image.format == pfRgb565: histogramRows565 else: histogramRowsRgbx), job.addr,
      yEnd - yStart, 16, width * (yEnd - yStart) >= fitRowsSharedPixels)
    for level in 0 .. 255:
      histogram[level] += counts[0][level] + counts[1][level]
    return
  for y in yStart ..< yEnd:
    breathe()
    let rowStart = image.dataIndex(xStart, y)
    case image.format
    of pfRgb565:
      let px = image.data16
      for index in rowStart ..< rowStart + width:
        let p = px[index].int
        inc histogram[binOf(Expand5[p shr 11].int, Expand6[(p shr 5) and 63].int, Expand5[p and 31].int)]
    of pfRgbx:
      let px = image.data
      for index in rowStart ..< rowStart + width:
        inc histogram[binOf(px[index].r.int, px[index].g.int, px[index].b.int)]
    else:
      for index in rowStart ..< rowStart + width:
        let p = image.getPixel(index)
        inc histogram[binOf(p.r.int, p.g.int, p.b.int)]

proc lutRows565(ctx: pointer, worker, first, last: int32) {.cdecl, gcsafe, raises: [], hotLoop.} =
  let job = cast[ptr FitRowsJob](ctx)
  let
    px = job.data16
    dither = job.dither
  for r in first.int ..< last.int:
    if worker == 0: breathe()
    let rowStart = job.base + job.step * r
    for index in rowStart ..< rowStart + job.width:
      let
        p = px[index].int
        cell = if dither: ((index.uint32 * 0x9E3779B1'u32) shr 28).int else: 0
      px[index] = (job.t5[cell][p shr 11] shl 11) or (job.t6[cell][(p shr 5) and 63] shl 5) or job.t5[cell][p and 31]

proc lutUnder(lut: array[256, uint8], value, alpha: uint8): uint8 {.inline.} =
  ## A channel of a pixel one sees through: it is stored times its alpha, so
  ## the table is asked for the color itself. Mapped as stored, a clear pixel
  ## got a color without an alpha, and a mask drew specks of it along its edge.
  let
    a = alpha.int
    color = min(255, (value.int * 255 + a div 2) div a)
  uint8((lut[color].int * a + 127) div 255)

proc lutRowsRgbx(ctx: pointer, worker, first, last: int32) {.cdecl, gcsafe, raises: [], hotLoop.} =
  let job = cast[ptr FitRowsJob](ctx)
  let px = job.rgbx
  for r in first.int ..< last.int:
    if worker == 0: breathe()
    let rowStart = job.base + job.step * r
    for index in rowStart ..< rowStart + job.width:
      let alpha = px[index].a
      if alpha == 255:
        px[index].r = job.lut[px[index].r]
        px[index].g = job.lut[px[index].g]
        px[index].b = job.lut[px[index].b]
      elif alpha > 0:
        px[index].r = lutUnder(job.lut[], px[index].r, alpha)
        px[index].g = lutUnder(job.lut[], px[index].g, alpha)
        px[index].b = lutUnder(job.lut[], px[index].b, alpha)

proc applyLut(image: Image, lut: array[256, uint8], xStart, yStart, xEnd, yEnd: int) =
  let width = xEnd - xStart
  case image.format
  of pfRgb565:
    # What the pack stores for each 5- and 6-bit level, per dither cell (one
    # cell when the stores are not dithered): rgbxToRgb565(Dithered) itself,
    # on a grey of the mapped level, so the result cannot drift from it.
    let cells = if image.ditherStores: 16 else: 1
    var
      at: array[16, int] # an index in each dither cell, -1 until found
      found = 0
      t5: array[16, array[32, uint16]]
      t6: array[16, array[64, uint16]]
    if image.ditherStores:
      for cell in 0 ..< 16:
        at[cell] = -1
      var index = 0
      while found < 16:
        let cell = ((index.uint32 * 0x9E3779B1'u32) shr 28).int
        if at[cell] < 0:
          at[cell] = index
          inc found
        inc index
    for cell in 0 ..< cells:
      template pack(v: uint8): uint16 =
        (let c = rgbx(v, v, v, 255);
         if image.ditherStores: rgbxToRgb565Dithered(c, at[cell]) else: rgbxToRgb565(c))
      for v in 0 ..< 32:
        t5[cell][v] = pack(lut[Expand5[v]]) shr 11
      for v in 0 ..< 64:
        t6[cell][v] = (pack(lut[Expand6[v]]) shr 5) and 63
    var job = FitRowsJob(
      data16: image.data16,
      base: image.dataIndex(xStart, yStart),
      step: image.dataIndex(xStart, yStart + 1) - image.dataIndex(xStart, yStart),
      width: width, t5: t5.addr, t6: t6.addr, dither: image.ditherStores)
    runRows(lutRows565, job.addr, yEnd - yStart, 16, width * (yEnd - yStart) >= fitRowsSharedPixels)
  of pfRgbx:
    var lutCopy = lut
    var job = FitRowsJob(
      rgbx: image.data,
      base: image.dataIndex(xStart, yStart),
      step: image.dataIndex(xStart, yStart + 1) - image.dataIndex(xStart, yStart),
      width: width, lut: lutCopy.addr)
    runRows(lutRowsRgbx, job.addr, yEnd - yStart, 16, width * (yEnd - yStart) >= fitRowsSharedPixels)
  else:
    for y in yStart ..< yEnd:
      breathe()
      let rowStart = image.dataIndex(xStart, y)
      for index in rowStart ..< rowStart + width:
        let p = image.getPixel(index)
        if p.a == 255:
          image.setPixel(index, rgbx(lut[p.r], lut[p.g], lut[p.b], 255))
        elif p.a > 0:
          image.setPixel(index, rgbx(lutUnder(lut, p.r, p.a), lutUnder(lut, p.g, p.a), lutUnder(lut, p.b, p.a), p.a))

const
  SharpReach = 4 ## rows and pixels to each side the sharpening looks at
  SharpRows = 2 * SharpReach + 2 ## of brightness kept: what one row more needs
  SharpColors = SharpReach + 1 ## rows of colors kept: the row stored and those ahead of it

proc blurRow(lumas, blurred: ptr UncheckedArray[uint8], width: int) {.gcsafe, raises: [], hotLoop.} =
  ## Each pixel's mean with four to each side, weighted 1 2 3 4 5 4 3 2 1 (a
  ## Gaussian of 2 pixels, near enough), by running sums.
  template at(i: int): int = lumas[max(0, min(width - 1, i))].int
  var ahead, behind, sum = 0
  for i in 1 .. 5: ahead += at(i)
  for i in -4 .. 0: behind += at(i)
  for i in -4 .. 4: sum += at(i) * (5 - abs(i))
  for x in 0 ..< width:
    blurred[x] = uint8((sum * 41943 + (1 shl 19)) shr 20) # a 25th
    sum += ahead - behind
    if x >= 4 and x < width - 6:
      ahead += lumas[x + 6].int - lumas[x + 1].int
      behind += lumas[x + 1].int - lumas[x - 4].int
    else:
      ahead += at(x + 6) - at(x + 1)
      behind += at(x + 1) - at(x - 4)

proc sharpenRow(colors: ptr UncheckedArray[uint32], lumas: ptr UncheckedArray[uint8],
    sums: ptr UncheckedArray[int16], width: int) {.gcsafe, raises: [], hotLoop.} =
  ## Half of what a pixel differs from its surroundings by is added to it, 24
  ## levels at most: the dither of six inks lost a tenth to a fifth of the
  ## contrast of leaves and grass, and this is that much. Skin in the shade
  ## gets twice as much, or a small face there had no eyes; the brighter the
  ## skin, the less, for it gets rough: about as much as leaves where it is
  ## as bright as the fit leaves skin (160), none from 200 up.
  for x in 0 ..< width:
    let
      color = colors[x]
      skin = int(color shr 24)
      shade = max(0, min(64, 200 - lumas[x].int)) # all of it from 136 down
      off = max(-1200, min(1200, 25 * lumas[x].int - sums[x].int)) * (255 - skin + (skin * shade shr 5))
      add = (off * 41 + (1 shl 18)) shr 19 # a 12750th
    if add != 0:
      template channel(shift: int): uint32 =
        max(0, min(255, int((color shr shift) and 255) + add)).uint32 shl shift
      colors[x] = channel(0) or channel(8) or channel(16)

proc sumRows(sums, ahead, behind: ptr UncheckedArray[int16], enters, middle, leaves: ptr UncheckedArray[uint8],
    next: ptr UncheckedArray[uint8], width: int) {.gcsafe, raises: [], hotLoop.} =
  ## The running sums of `blurRow`, down the rows: from row y's to y + 1's.
  for x in 0 ..< width:
    ahead[x] += enters[x].int16 - middle[x].int16
    sums[x] += ahead[x] - behind[x]
    behind[x] += next[x].int16 - leaves[x].int16

proc loadPhotoRow(image: Image, start, width: int, lut: array[256, uint8],
    colors: ptr UncheckedArray[uint32]) {.hotLoop.} =
  if image.format == pfRgb565:
    let px = image.data16
    for x in 0 ..< width:
      let p = px[start + x].int
      colors[x] = lut[Expand5[p shr 11]].uint32 or (lut[Expand6[(p shr 5) and 63]].uint32 shl 8) or
        (lut[Expand5[p and 31]].uint32 shl 16)
  else:
    let px = image.data
    var clear = 0'u32 # a pixel with no color of its own takes the last one's: no halo beside it
    for x in 0 ..< width:
      let p = px[start + x]
      if p.a == 255:
        clear = lut[p.r].uint32 or (lut[p.g].uint32 shl 8) or (lut[p.b].uint32 shl 16)
      elif p.a > 0:
        let a = p.a.int
        template own(v: uint8): uint32 = lut[min(255, (v.int * 255 + a div 2) div a)].uint32
        clear = own(p.r) or (own(p.g) shl 8) or (own(p.b) shl 16)
      colors[x] = clear

proc storePhotoRow(image: Image, start, width: int, colors: ptr UncheckedArray[uint32],
    store5, store6: ptr UncheckedArray[uint8]) {.hotLoop.} =
  if image.format == pfRgb565:
    let px = image.data16
    let dither = image.ditherStores
    for x in 0 ..< width:
      let
        c = colors[x]
        cell = if dither: (((start + x).uint32 * 0x9E3779B1'u32) shr 28).int * 256 else: 0
      px[start + x] = (store5[cell + int(c and 255)].uint16 shl 11) or
        (store6[cell + int((c shr 8) and 255)].uint16 shl 5) or store5[cell + int((c shr 16) and 255)].uint16
  else:
    let px = image.data
    for x in 0 ..< width:
      let
        c = colors[x]
        a = px[start + x].a
      template under(shift: int): uint8 =
        (let v = int((c shr shift) and 255);
         if a == 255: v.uint8 else: uint8((v * a.int + 127) div 255))
      if a > 0:
        px[start + x] = rgbx(under(0), under(8), under(16), a)

proc applyPhotoLut(image: Image, lut: array[256, uint8], xStart, yStart, xEnd, yEnd: int, light: ptr InkLight) =
  ## A photo's fit on color inks: the table, what makes it look natural there
  ## (`photoRow`) and a little sharpening. In place, a row at a time: a row is
  ## stored once the four below it have been read, so what is kept is a few
  ## rows (36 bytes a pixel of the width, 43 KB on a 1200 pixel canvas),
  ## never a second picture.
  if image.format notin {pfRgb565, pfRgbx}: # greys have no colors to look after
    applyLut(image, lut, xStart, yStart, xEnd, yEnd)
    return
  let
    width = xEnd - xStart
    height = yEnd - yStart
    base = image.dataIndex(xStart, yStart)
    step = image.dataIndex(xStart, yStart + 1) - base
  var store5, store6: seq[uint8]
  if image.format == pfRgb565:
    # The bits a number is stored as, 256 a dither cell (applyLut's tables).
    let cells = if image.ditherStores: 16 else: 1
    store5 = newSeq[uint8](cells * 256)
    store6 = newSeq[uint8](cells * 256)
    var index, found = 0
    var seen: array[16, bool]
    while found < cells:
      let cell = if cells == 1: 0 else: ((index.uint32 * 0x9E3779B1'u32) shr 28).int
      if not seen[cell]:
        seen[cell] = true
        inc found
        for v in 0 .. 255:
          let c = rgbx(v.uint8, v.uint8, v.uint8, 255)
          let stored = if image.ditherStores: rgbxToRgb565Dithered(c, index) else: rgbxToRgb565(c)
          store5[cell * 256 + v] = uint8(stored and 31)
          store6[cell * 256 + v] = uint8((stored shr 5) and 63)
      inc index
  var
    colors = newSeq[uint32](width * SharpColors)
    lumas = newSeq[uint8](width * SharpColors)
    blurred = newSeq[uint8](width * SharpRows)
    sums = newSeq[int16](width * 3) # the row's sum, the five rows ahead, the five behind
  template colorsAt(row: int): ptr UncheckedArray[uint32] =
    cast[ptr UncheckedArray[uint32]](colors[(row mod SharpColors) * width].addr)
  template lumasAt(row: int): ptr UncheckedArray[uint8] =
    cast[ptr UncheckedArray[uint8]](lumas[(row mod SharpColors) * width].addr)
  template blurredAt(row: int): ptr UncheckedArray[uint8] =
    cast[ptr UncheckedArray[uint8]](blurred[(max(0, min(height - 1, row)) mod SharpRows) * width].addr)
  template sumsAt(which: int): ptr UncheckedArray[int16] =
    cast[ptr UncheckedArray[int16]](sums[which * width].addr)
  proc read(row: int) =
    if row < height:
      image.loadPhotoRow(base + step * row, width, lut, colorsAt(row))
      light.photoRow(colorsAt(row), lumasAt(row), width)
      blurRow(lumasAt(row), blurredAt(row), width)
  for row in 0 ..< SharpReach: read(row)
  for y in 0 ..< height:
    breathe()
    if y == 0:
      read(SharpReach)
      for k in -4 .. 4:
        let row = blurredAt(k)
        for x in 0 ..< width:
          sums[x] += int16(row[x].int * (5 - abs(k)))
          if k >= 0: sums[width + x] += row[x].int16 # rows 0 .. 4: row 5 enters and 0 leaves
          if k <= 0: sums[2 * width + x] += row[x].int16
    else:
      # The colors of the row stored last make room for the one read now.
      read(y + SharpReach)
      sumRows(sumsAt(0), sumsAt(1), sumsAt(2), blurredAt(y + 4), blurredAt(y - 1), blurredAt(y - 5), blurredAt(y), width)
    sharpenRow(colorsAt(y), lumasAt(y), sumsAt(0), width)
    image.storePhotoRow(base + step * y, width, colorsAt(y),
      (if store5.len > 0: cast[ptr UncheckedArray[uint8]](store5[0].addr) else: nil),
      (if store6.len > 0: cast[ptr UncheckedArray[uint8]](store6[0].addr) else: nil))

{.pop.}

proc paletteRange*(palette: seq[(int, int, int)]): tuple[lo, hi: float] =
  ## The darkest and brightest luminance a palette can show, 0 .. 1.
  if palette.len == 0:
    return (0.0, 1.0)
  result = (1.0, 0.0)
  for color in palette:
    if color[0] >= 999:
      continue
    let lum = luminance(color[0].float, color[1].float, color[2].float) / 255.0
    result.lo = min(result.lo, lum)
    result.hi = max(result.hi, lum)
  if result.hi <= result.lo:
    result = (0.0, 1.0)

# ------------------------------------------------------------ panel palette

## The palette the panel dithers to, as far as the host knows it: the Linux
## runner sets it from the device name at boot, the ESP32 from the display
## format at render. The automatic fit aims for its range; empty means "no
## palette" (a full-colour display), where the fit is off by default.
var assetColorsPanelPalette* {.threadvar.}: seq[(int, int, int)]

proc setAssetColorsPanelPalette*(colors: seq[(int, int, int)]) =
  assetColorsPanelPalette = @[]
  for color in colors:
    # The Spectra table's placeholder entry is not a colour.
    if color[0] < 999:
      assetColorsPanelPalette.add(color)

proc panelPaletteForDevice*(device: string, custom: seq[(int, int, int)] = @[]): seq[(int, int, int)] =
  ## The measured palette a device dithers to, as far as the host can tell
  ## without asking the driver: a six-colour custom palette on a Spectra
  ## panel wins (that is what the driver uses too), then the panel family by
  ## its name. Empty for panels the host cannot place — greyscale and
  ## two-colour ones, full-colour displays — where the fit stays off unless
  ## asked for. Mirrors `panelPaletteKindForDevice` in devicePalette.ts.
  let name = device.toLowerAscii()
  let spectra = name.endsWith("e") and (name.contains("13in3e") or name.contains("9in7e") or name.contains("7in3e") or
      name.contains("4in0e") or name.contains("photopainter")) or
    name.contains("inky_impression_4_2025") or name.contains("inky_impression_4_spectra6") or
    name.contains("inky_impression_7_2025") or name.contains("inky_impression_13") or
    name == "pimoroni.inky_impression_7" or name == "pimoroni.inky_impression_4" or
    name.startsWith("samsung.em") # the EMDX's inks: drivers/samsungEmdx
  if spectra:
    if custom.len == 6:
      return custom
    result = @[]
    for color in spectra6ColorPalette:
      if color[0] < 999:
        result.add(color)
    return result
  if name.contains("7in3f") or name.contains("5in65f") or name.contains("4in01f") or
      name.contains("inky_impression_4_7_color") or name.contains("inky_impression_5_7") or
      name.contains("inky_impression_7_3") or name == "pimoroni.inky_impression":
    return saturated7ColorPalette
  if name.endsWith("g") and name.startsWith("waveshare.") or name.contains("inky_phat_4") or
      name.contains("inky_what_4"):
    return saturated4ColorPalette
  @[]

proc panelShowsColor*(device: string, canvasFormat = pfRgbx): bool =
  ## Whether the panel shows colors (an LCD, a four-, six- or seven-ink
  ## e-paper), as a scene asks through `app.frame.color`: false on a
  ## black-and-white or grey panel, where the real-time scenes' "auto" draws
  ## in high contrast. A board says by its panel (panel_shape.boardPanelFormat:
  ## an ESP32's own, the one a control plane draws for). A Pi says by its
  ## device: anything that is not e-paper, or e-paper with a palette. Without
  ## either, the canvas: an LCD's RGB565 and a color e-paper's RGBX, where
  ## every grey and black-and-white panel draws in pixie's grey surfaces.
  if boardPanelFormat > 0:
    return boardPanelFormat notin PanelFormatsGrey
  if canvasFormat == pfRgb565:
    return true
  # A grey canvas shows no color anywhere: the preview running as a grey
  # ESP32 draws in one, as that board does.
  if canvasFormat in {pfGray8, pfGray4}:
    return false
  when defined(frameosEmbedded):
    canvasFormat == pfRgbx
  else:
    let name = device.toLowerAscii()
    let paper = name == "embedded" or name.startsWith("waveshare.") or name.startsWith("inky") or
      name.startsWith("pimoroni.inky")
    not paper or panelPaletteForDevice(device).len >= 4

# ------------------------------------------------------- frame colour rules
#
# frame.json's `colors` block: `{"autoFit": "default" | "on" | "off",
# "global": {<the sidecar's colors object>}}`. The automatic fit runs on
# every image drawn onto the canvas (apps/render/image, the JS runtime) and
# maps the photo's range onto the panel palette's; `default` means on when
# the panel has a palette. The global correction runs once on the finished
# canvas, on every display. Both live in thread-local values the host sets
# from its config (runner.nim per pass, embedded_main per render).

type
  FrameColorSettings* = object
    autoFit*: string ## "default", "on" or "off"
    global*: AssetColorProfile

var frameColorSettings* {.threadvar.}: FrameColorSettings

proc parseFrameColorSettings*(node: JsonNode): FrameColorSettings =
  result = FrameColorSettings(autoFit: "default")
  if node.isNil or node.kind != JObject:
    return
  let mode = node{"autoFit"}.getStr("default")
  result.autoFit = if mode in ["on", "off"]: mode else: "default"
  let global = node{"global"}
  if not global.isNil and global.kind == JObject:
    result.global = parseAssetColorAdjustments(global)
    result.global.palette = @[] # a global correction has no palette of its own

proc setFrameColorSettings*(settings: FrameColorSettings) =
  frameColorSettings = settings

proc autoFitActive*(): bool =
  ## Whether images drawn from now on get the automatic fit.
  case frameColorSettings.autoFit
  of "on": true
  of "off": false
  else: assetColorsPanelPalette.len > 0

# ------------------------------------------------------- the automatic fit

proc endPointsOf(histogram: array[256, int], total: int,
    palette: seq[(int, int, int)]): Option[tuple[whites, blacks: float]]

proc autoEndPoints*(image: Image, x0, y0, width, height: int,
    palette: seq[(int, int, int)]): Option[tuple[whites, blacks: float]] =
  ## The Whites and Blacks that map the luminance percentiles 0.5 and 99.5
  ## of one rectangle onto the darkest and brightest luminance of `palette`
  ## — the editor's Auto preset, as the frontend's `autoEndPoints` computes
  ## it, so a saved preset and the frame's own fit agree. None for a flat
  ## rectangle (nothing to fit).
  if image.isNil or width <= 0 or height <= 0:
    return none(tuple[whites, blacks: float])
  let
    xStart = max(0, x0)
    yStart = max(0, y0)
    xEnd = min(image.width, x0 + width)
    yEnd = min(image.height, y0 + height)
  if xEnd <= xStart or yEnd <= yStart:
    return none(tuple[whites, blacks: float])
  var histogram: array[256, int]
  fitHistogram(image, xStart, yStart, xEnd, yEnd, histogram)
  endPointsOf(histogram, (xEnd - xStart) * (yEnd - yStart), palette)

proc levelsOf(histogram: array[256, int], total: int): tuple[lo, hi: int] =
  ## The luminance percentiles 0.5 and 99.5 of `total` pixels.
  let
    loCount = (total.float * 0.005).int
    hiCount = (total.float * 0.995).int
  var
    seen = 0
    loFound = false
  result = (0, 255)
  for level in 0 .. 255:
    seen += histogram[level]
    if not loFound and seen > loCount:
      result.lo = level
      loFound = true
    if seen >= hiCount:
      result.hi = level
      break

proc endPointsOf(histogram: array[256, int], total: int,
    palette: seq[(int, int, int)]): Option[tuple[whites, blacks: float]] =
  ## autoEndPoints' answer from a histogram of `total` pixels.
  let (lo, hi) = levelsOf(histogram, total)
  if hi - lo < 3:
    return none(tuple[whites, blacks: float])
  let
    src = (lo: lo.float / 255.0, hi: hi.float / 255.0)
    dst = paletteRange(palette)
    scale = (dst.hi - dst.lo) / (src.hi - src.lo)
    span = 1.0 / scale
    blackPoint = src.lo - dst.lo / scale
    whitePoint = blackPoint + span
  proc clampSlider(value: float): float = max(-100.0, min(100.0, value.round()))
  some((
    whites: clampSlider((1.0 - whitePoint) / EndPointRange * 100.0),
    blacks: clampSlider(-blackPoint / EndPointRange * 100.0),
  ))

# ----------------------------------------------------- graded image marks
#
# A photo whose sidecar the producer already applied must not get the
# automatic fit on top. The producer marks the image it graded; the consumer
# asks before fitting. Weak pointers in a small ring, cleared on a scene
# change: a stale entry can only ever match an image some other app produced
# later at the same address, and all that does is skip one fit.

const GradedImageSlots = 16
var
  gradedImages {.threadvar.}: array[GradedImageSlots, pointer]
  gradedImageNext {.threadvar.}: int

proc markImageGraded*(image: Image) =
  if image.isNil:
    return
  let key = cast[pointer](image)
  for slot in gradedImages:
    if slot == key:
      return
  gradedImages[gradedImageNext] = key
  gradedImageNext = (gradedImageNext + 1) mod GradedImageSlots

proc unmarkImageGraded*(image: Image) =
  if image.isNil:
    return
  let key = cast[pointer](image)
  for i in 0 ..< GradedImageSlots:
    if gradedImages[i] == key:
      gradedImages[i] = nil

proc isImageGraded*(image: Image): bool =
  if image.isNil:
    return false
  let key = cast[pointer](image)
  for slot in gradedImages:
    if slot == key:
      return true
  false

proc clearGradedImages*() =
  for i in 0 ..< GradedImageSlots:
    gradedImages[i] = nil
  gradedImageNext = 0

# --------------------------------------------------------------- the maths
#
# Mirrored line for line by frontend/src/utils/assetColors/adjust.ts. The
# order is the order a photographer expects to reason about: exposure, the
# end points, contrast, the tonal tints, saturation, then the per-hue
# corrections.

proc clamp01(value: float): float {.inline.} =
  if value < 0.0: 0.0 elif value > 1.0: 1.0 else: value

proc hueWeights(hue: float): array[8, float] =
  ## Piecewise-linear interpolation between neighbouring hue centres, so a
  ## hue between red (0°) and orange (30°) is partly both and the weights
  ## always sum to one.
  var h = hue mod 360.0
  if h < 0: h += 360.0
  for i in 0 ..< 8:
    let
      c0 = HueRangeCentres[i]
      c1 = if i == 7: 360.0 else: HueRangeCentres[i + 1]
    if h >= c0 and h < c1:
      let t = (h - c0) / (c1 - c0)
      result[i] = 1.0 - t
      result[if i == 7: 0 else: i + 1] = t
      return

proc rgbToHsl(r, g, b: float): tuple[h, s, l: float] =
  let
    maxC = max(r, max(g, b))
    minC = min(r, min(g, b))
    delta = maxC - minC
  result.l = (maxC + minC) / 2.0
  if delta <= 0.0:
    return (0.0, 0.0, result.l)
  result.s = if result.l > 0.5: delta / (2.0 - maxC - minC) else: delta / (maxC + minC)
  var h =
    if maxC == r: (g - b) / delta + (if g < b: 6.0 else: 0.0)
    elif maxC == g: (b - r) / delta + 2.0
    else: (r - g) / delta + 4.0
  h = h * 60.0
  if h >= 360.0: h -= 360.0
  result.h = h

proc hueToRgb(p, q, t: float): float =
  var t = t
  if t < 0.0: t += 1.0
  if t > 1.0: t -= 1.0
  if t < 1.0 / 6.0: return p + (q - p) * 6.0 * t
  if t < 0.5: return q
  if t < 2.0 / 3.0: return p + (q - p) * (2.0 / 3.0 - t) * 6.0
  p

proc hslToRgb(h, s, l: float): tuple[r, g, b: float] =
  if s <= 0.0:
    return (l, l, l)
  let
    q = if l < 0.5: l * (1.0 + s) else: l + s - l * s
    p = 2.0 * l - q
    hk = h / 360.0
  (hueToRgb(p, q, hk + 1.0 / 3.0), hueToRgb(p, q, hk), hueToRgb(p, q, hk - 1.0 / 3.0))

proc adjustPixel*(profile: AssetColorProfile, r0, g0, b0: float): tuple[r, g, b: float] =
  ## One pixel, channels 0 .. 1 in and out.
  var
    r = r0
    g = g0
    b = b0
  if profile.exposure != 0:
    let gain = pow(2.0, profile.exposure)
    r *= gain
    g *= gain
    b *= gain
  if profile.blacks != 0 or profile.whites != 0:
    let
      blackPoint = -profile.blacks / 100.0 * EndPointRange
      whitePoint = 1.0 - profile.whites / 100.0 * EndPointRange
      span = max(whitePoint - blackPoint, 0.2)
    r = (r - blackPoint) / span
    g = (g - blackPoint) / span
    b = (b - blackPoint) / span
  if profile.contrast != 0:
    let factor = max(1.0 + profile.contrast / 100.0, 0.0)
    r = (r - 0.5) * factor + 0.5
    g = (g - 0.5) * factor + 0.5
    b = (b - 0.5) * factor + 0.5
  r = clamp01(r)
  g = clamp01(g)
  b = clamp01(b)
  block tones:
    let
      lum = luminance(r, g, b)
      wShadows = (1.0 - lum) * (1.0 - lum)
      wHighlights = lum * lum
      wMidtones = 1.0 - wShadows - wHighlights
    for pair in [(wShadows, profile.shadows), (wMidtones, profile.midtones), (wHighlights, profile.highlights)]:
      let (weight, tone) = pair
      if tone.luminance == 0 and tone.r == 0 and tone.g == 0 and tone.b == 0:
        continue
      let lift = weight * tone.luminance / 100.0 * 0.5
      r += lift + weight * tone.r / 100.0 * 0.35
      g += lift + weight * tone.g / 100.0 * 0.35
      b += lift + weight * tone.b / 100.0 * 0.35
    r = clamp01(r)
    g = clamp01(g)
    b = clamp01(b)
  if profile.saturation != 0:
    let
      lum = luminance(r, g, b)
      factor = max(1.0 + profile.saturation / 100.0, 0.0)
    r = clamp01(lum + (r - lum) * factor)
    g = clamp01(lum + (g - lum) * factor)
    b = clamp01(lum + (b - lum) * factor)
  block hues:
    var anyHue = false
    for hue in profile.hues:
      if hue.hue != 0 or hue.saturation != 0 or hue.luminance != 0:
        anyHue = true
        break
    if not anyHue:
      break hues
    let hsl = rgbToHsl(r, g, b)
    if hsl.s <= 0.001:
      break hues
    let weights = hueWeights(hsl.h)
    var
      hueShift = 0.0
      satScale = 0.0
      lumShift = 0.0
    for i in 0 ..< 8:
      if weights[i] == 0.0:
        continue
      hueShift += weights[i] * profile.hues[i].hue
      satScale += weights[i] * profile.hues[i].saturation / 100.0
      lumShift += weights[i] * profile.hues[i].luminance / 100.0
    let
      h = hsl.h + hueShift
      s = clamp01(hsl.s * max(1.0 + satScale, 0.0))
      # Luminance moves only coloured pixels: a grey has no hue to belong to.
      l = clamp01(hsl.l + lumShift * 0.3 * hsl.s)
    let rgb = hslToRgb(h, s, l)
    r = clamp01(rgb.r)
    g = clamp01(rgb.g)
    b = clamp01(rgb.b)
  (r, g, b)

proc isLinearProfile*(profile: AssetColorProfile): bool =
  ## Only the per-channel steps (exposure, the end points, contrast): the
  ## same map for every channel, so a 256-entry table replaces the float
  ## pipeline. The automatic fit is always linear.
  if profile.saturation != 0:
    return false
  for tone in [profile.shadows, profile.midtones, profile.highlights]:
    if tone.luminance != 0 or tone.r != 0 or tone.g != 0 or tone.b != 0:
      return false
  for hue in profile.hues:
    if hue.hue != 0 or hue.saturation != 0 or hue.luminance != 0:
      return false
  true

proc linearLut*(profile: AssetColorProfile): array[256, uint8] =
  ## The 8-bit map a linear profile is: `adjustPixel` evaluated once per
  ## level, so the two never disagree.
  for level in 0 .. 255:
    let v = level.float / 255.0
    let adjusted = adjustPixel(profile, v, v, v)
    result[level] = uint8(max(0.0, min(255.0, (adjusted.r * 255.0).round())))

proc applyAssetColors*(image: Image, profile: AssetColorProfile,
    x0 = 0, y0 = 0, width = -1, height = -1) =
  ## Adjusts every pixel of `image` — or of one rectangle of it, for an image
  ## decoded straight into the render canvas that only owns the fitted part —
  ## in place. Alpha is kept, and a pixel one sees through keeps to it where
  ## the profile is the end points alone; the other adjustments take colors
  ## as straight (a photo has no transparency to speak of).
  if image.isNil or image.width <= 0 or image.height <= 0 or not profile.hasAdjustments():
    return
  let
    xStart = max(0, x0)
    yStart = max(0, y0)
    xEnd = if width < 0: image.width else: min(image.width, x0 + width)
    yEnd = if height < 0: image.height else: min(image.height, y0 + height)
  if xEnd <= xStart or yEnd <= yStart:
    return
  if profile.isLinearProfile():
    # Three table lookups per pixel: what makes the fit affordable on every
    # render of a 13.3" panel on an ESP32.
    let lut = linearLut(profile)
    applyLut(image, lut, xStart, yStart, xEnd, yEnd)
    return
  for y in yStart ..< yEnd:
    breathe()
    for x in xStart ..< xEnd:
      let p = image.unsafe[x, y]
      let adjusted = adjustPixel(profile, p.r.float / 255.0, p.g.float / 255.0, p.b.float / 255.0)
      image.unsafe[x, y] = rgbx(
        uint8(max(0.0, min(255.0, (adjusted.r * 255.0).round()))),
        uint8(max(0.0, min(255.0, (adjusted.g * 255.0).round()))),
        uint8(max(0.0, min(255.0, (adjusted.b * 255.0).round()))),
        p.a,
      )

# ----------------------------------------------------------------- hooks

proc lightFitLut*(histogram: array[256, int], total: int,
    palette: seq[(int, int, int)]): Option[array[256, uint8]] =
  ## The fit of a panel dithered in light (ink_light.nim), in light too: the
  ## picture's darkest and brightest greys (the same percentiles as
  ## `endPointsOf`) go to the panel's, and what lies between keeps its share
  ## of the light between them, lifted by a power of 0.75 of the sRGB numbers
  ## from a little above the black ink up: with the light alone faces were too
  ## dark on a panel, and stretched between the numbers they were bleached. No picture is stretched further
  ## than the Whites and Blacks sliders go (`EndPointRange`). Nothing goes
  ## below the black ink: no panel shows it, and the sRGB numbers down there
  ## are so far apart that one level of a picture became seventeen. None for a
  ## flat rectangle.
  let ends = levelsOf(histogram, total)
  if ends.hi - ends.lo < 3:
    return
  proc lightLevel(level: int): float32 = lightOf((level, 0, 0)).r
  const limit = int(EndPointRange * 255)
  let
    srcLo = lightLevel(min(ends.lo, limit))
    srcHi = lightLevel(max(ends.hi, 255 - limit))
  var dstLo = 1'f32
  var dstHi = 0'f32
  for color in palette:
    if color[0] < 999:
      let ink = lightOf(color)
      let y = 0.2126'f32 * ink.r + 0.7152'f32 * ink.g + 0.0722'f32 * ink.b
      dstLo = min(dstLo, y)
      dstHi = max(dstHi, y)
  let
    numbers = inkLightForFit(palette).numbersOf
    scale = (dstHi - dstLo) / (srcHi - srcLo)
    inkLo = numbers[int(dstLo * LightTop.float32)].float32
    inkHi = numbers[int(dstHi * LightTop.float32)].float32
    liftFrom = inkLo + (inkHi - inkLo) * 0.05'f32
    liftSpan = inkHi - liftFrom
  var lut: array[256, uint8]
  for level in 0 .. 255:
    let light = dstLo + max(0'f32, lightLevel(level) - srcLo) * scale
    lut[level] = numbers[max(0, min(LightTop, int(round(light * LightTop.float32))))]
    let share = (lut[level].float32 - liftFrom) / liftSpan
    if share > 0 and share < 1:
      let
        lifted = pow(share, 0.75'f32)
        near = min(1'f32, max(0'f32, (lifted - 0.5'f32) / 0.46'f32)) # near whites are white, not grey dots
      lut[level] = uint8(round(liftFrom + liftSpan * min(1'f32, lifted + 0.04'f32 * near * near * (3 - 2 * near))))
  some(lut)

type FittedRect = tuple[buffer: pointer, x0, y0, x1, y1: int]
var fittedPhotos {.threadvar.}: seq[FittedRect]
  ## Where this render's photos were fitted, by buffer: a view of the canvas is
  ## the canvas. What is drawn over one and leaves some of it to see (a
  ## caption, a sticker) is left as drawn: fitted again, the photo below got
  ## paler and lost its color each time (docs/asset-color-profiles.md).

proc forgetFittedPhotos*() =
  ## A render starts: its photos are drawn again (interpreter.nim `runEvent`).
  fittedPhotos.setLen(0)

proc fittedRect(canvas: Image, r: array[4, int]): FittedRect =
  let
    at = canvas.dataIndex(r[0], r[1])
    stride = max(1, canvas.dataIndex(0, 1) - canvas.dataIndex(0, 0))
    buffer = if canvas.format == pfRgb565: cast[pointer](canvas.data16) else: cast[pointer](canvas.data)
  (buffer, at mod stride, at div stride, at mod stride + r[2] - r[0], at div stride + r[3] - r[1])

proc overFittedPhoto(canvas: Image, r: array[4, int]): bool =
  let own = canvas.fittedRect(r)
  for f in fittedPhotos:
    if f.buffer == own.buffer and f.x0 < own.x1 and own.x0 < f.x1 and f.y0 < own.y1 and own.y0 < f.y1:
      return true

proc fitRects(canvas: Image, rects: openArray[array[4, int]]) =
  ## The fit, for both hooks below: one histogram of the rectangles (x0, y0,
  ## x1, y1, inside the canvas), the Whites and Blacks it gives
  ## (autoEndPoints' answer), and each rectangle adjusted by them.
  probe(phFit):
    var histogram: array[256, int]
    var total = 0
    for r in rects:
      fitHistogram(canvas, r[0], r[1], r[2], r[3], histogram)
      total += (r[2] - r[0]) * (r[3] - r[1])
    if inkLightForFit(assetColorsPanelPalette).mixes:
      let lut = lightFitLut(histogram, total, assetColorsPanelPalette)
      if lut.isSome:
        for r in rects:
          applyPhotoLut(canvas, lut.get(), r[0], r[1], r[2], r[3], inkLightForFit(assetColorsPanelPalette))
          if canvas.format in {pfRgb565, pfRgbx}: fittedPhotos.add canvas.fittedRect(r)
      return
    let endPoints = endPointsOf(histogram, total, assetColorsPanelPalette)
    if endPoints.isSome:
      var profile = AssetColorProfile()
      profile.whites = endPoints.get().whites
      profile.blacks = endPoints.get().blacks
      for r in rects:
        applyAssetColors(canvas, profile, r[0], r[1], r[2] - r[0], r[3] - r[1])

proc applyAutoFitToDrawn*(canvas: Image, x0, y0, width, height: int, source: Image = nil,
    over = false) =
  ## The consumer's half: called by whoever just drew an image onto the
  ## canvas, with the rectangle it landed on. Fits that rectangle into the
  ## panel's range when the frame asks for it and the source was not graded
  ## by its own sidecar. `over`: what was drawn may leave what was there
  ## before it to see, as a UI does; a `source` with holes is seen to here.
  if canvas.isNil or not autoFitActive():
    return
  if not source.isNil and isImageGraded(source):
    return
  if source.isNil and isImageGraded(canvas):
    return
  # The rectangle inside the canvas, as autoEndPoints takes it.
  let
    xStart = max(0, x0)
    yStart = max(0, y0)
    xEnd = min(canvas.width, x0 + width)
    yEnd = min(canvas.height, y0 + height)
  if xEnd > xStart and yEnd > yStart:
    let rect = [xStart, yStart, xEnd, yEnd]
    if canvas.overFittedPhoto(rect) and (over or (not source.isNil and not source.isOpaque)):
      return
    fitRects(canvas, [rect])

proc rectsAround*(width, height: int, around: openArray[array[4, int]]): seq[array[4, int]] =
  ## The canvas but for the rectangles `around` (x0, y0, x1, y1), as
  ## rectangles: bands between the rectangles' top and bottom edges, each cut
  ## where a rectangle covers it.
  var ys = @[0, height]
  for r in around:
    for y in [clamp(r[1], 0, height), clamp(r[3], 0, height)]:
      if y notin ys: ys.add y
  for i in 1 ..< ys.len: # a few edges: an insertion sort, no import for it
    var j = i
    while j > 0 and ys[j - 1] > ys[j]:
      swap(ys[j - 1], ys[j])
      dec j
  for i in 0 ..< ys.len - 1:
    let (ya, yb) = (ys[i], ys[i + 1])
    if yb <= ya:
      continue
    var cuts: seq[(int, int)]
    for r in around:
      if r[1] <= ya and r[3] >= yb and r[2] > r[0]:
        cuts.add (clamp(r[0], 0, width), clamp(r[2], 0, width))
    for k in 1 ..< cuts.len:
      var j = k
      while j > 0 and cuts[j - 1][0] > cuts[j][0]:
        swap(cuts[j - 1], cuts[j])
        dec j
    var x = 0
    for (a, b) in cuts:
      if a > x: result.add [x, ya, a, yb]
      x = max(x, b)
    if x < width: result.add [x, ya, width, yb]

proc applyAutoFitAround*(canvas: Image, around: openArray[array[4, int]]) =
  ## The consumer's half for a picture drawn straight into the whole canvas
  ## that holds scenes of its own (a layout's `<yield />`, a `<Scene>`):
  ## their rectangles (`around`) were fitted by their own scenes' consumers,
  ## and a second fit over them stretched the panel's range twice (a
  ## Spectra's white, #bdbebd once, came out #949294: every scene in the
  ## reTerminal layout dithered to colour confetti; the UX bench,
  ## 2026-11-27). The rest is fitted as one, by one histogram.
  if canvas.isNil or not autoFitActive() or isImageGraded(canvas):
    return
  let rects = rectsAround(canvas.width, canvas.height, around)
  if rects.len == 0:
    return
  fitRects(canvas, rects)

proc applyGlobalColorCorrection*(canvas: Image) =
  ## The frame-wide correction, once per render on the finished canvas.
  if canvas.isNil or not frameColorSettings.global.hasAdjustments():
    return
  applyAssetColors(canvas, frameColorSettings.global)
