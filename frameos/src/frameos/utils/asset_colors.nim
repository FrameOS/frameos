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
##
## **The arithmetic is C** (fos_asset_colors.c, one file every host compiles):
## the sliders on a pixel, the table a linear profile is, the histogram, the
## end points, and a fitted photo's rows. This module has the sidecar's JSON,
## the panel's palette, which rectangle is fitted, and what pixie packs.

import std/[json, math, options, os, strutils]
import pixie

import ./dither
import ../panel_shape
import ../render_probe

const utilsDir = currentSourcePath().rsplit({'/', '\\'}, 1)[0]
{.passC: "-I" & utilsDir.}
{.emit: "/*INCLUDESECTION*/\n#include \"fos_asset_colors.h\"\n".} # for the claims below
{.compile: "fos_asset_colors.c".} # the firmware's CMake has it of its own (components/frameos_nim)

const
  AssetColorSidecarSuffix* = ".frameos.json"
  ## Sidecars are tiny; a bigger file is not one of ours.
  AssetColorSidecarMaxBytes = 65536
  ## The hue ranges, in the order the sidecar lists them (their centres:
  ## fos_asset_colors.c `k_hue_centres`).
  HueRangeNames* = ["red", "orange", "yellow", "green", "aqua", "blue", "purple", "magenta"]
  ## How far the end points travel at ±100: a white point of 1.4 is what a
  ## Spectra panel's white (luminance 0.74) needs to take a photo's full
  ## range, which is what the automatic fit asks for. The C's
  ## FOS_COLORS_END_POINT_RANGE.
  EndPointRange* = 0.4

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

  CProfile {.importc: "fos_color_profile_t", header: "fos_asset_colors.h".} = object
    ## A profile's numbers, as the C reads them: an AssetColorProfile as far
    ## as its palette.
  FitRows {.importc: "fos_fit_rows_t", header: "fos_asset_colors.h".} = object
    ## A rectangle of a canvas for the C's row jobs. Its tables are the C's
    ## own types; here they are addresses.
    pixels: pointer
    base, step, width: int
    histograms, lut, t5, t6: pointer
    dither: bool
    breathe: proc() {.cdecl, gcsafe, raises: [].}

# C's own word that the profile here is the C's, number for number: the fields
# are doubles on both sides, so the places of the first of each kind say it.
{.emit: ["_Static_assert(offsetof(", AssetColorProfile, ", saturation) == offsetof(fos_color_profile_t, saturation) && ",
  "offsetof(", AssetColorProfile, ", shadows) == offsetof(fos_color_profile_t, shadows) && ",
  "offsetof(", AssetColorProfile, ", highlights) == offsetof(fos_color_profile_t, highlights) && ",
  "offsetof(", AssetColorProfile, ", hues) == offsetof(fos_color_profile_t, hues) && ",
  "offsetof(", AssetColorProfile, ", palette) == sizeof(fos_color_profile_t) && ",
  "sizeof(", ToneRange, ") == sizeof(fos_tone_range_t) && sizeof(", HueRange, ") == sizeof(fos_hue_range_t), ",
  "\"utils/asset_colors.nim and utils/fos_asset_colors.h say different things\");"].}

{.push header: "fos_asset_colors.h", importc, cdecl, gcsafe, raises: [].}
proc fos_colors_has_adjustments(profile: ptr CProfile): bool
proc fos_colors_is_linear(profile: ptr CProfile): bool
proc fos_colors_adjust(profile: ptr CProfile, rgb: ptr float)
proc fos_colors_adjust_bytes(profile: ptr CProfile, rgb: ptr uint8)
proc fos_colors_linear_lut(profile: ptr CProfile, lut: ptr uint8)
proc fos_colors_luminance(r, g, b: float): float
proc fos_colors_bin(r, g, b: cint): cint
proc fos_colors_histogram_rows_565(job: pointer, worker, first, last: int32)
proc fos_colors_histogram_rows_rgbx(job: pointer, worker, first, last: int32)
proc fos_colors_lut_rows_565(job: pointer, worker, first, last: int32)
proc fos_colors_lut_rows_rgbx(job: pointer, worker, first, last: int32)
proc fos_colors_levels(histogram: pointer, total: int, levels: pointer)
proc fos_colors_palette_range(palette: pointer, count: int, range: ptr float)
proc fos_colors_end_points(histogram: pointer, total: int, range, ends: ptr float): bool
proc fos_colors_load_row(pixels: pointer, rgb565: bool, width: int, lut: ptr uint8, colors: pointer)
proc fos_colors_blur_row(lumas, blurred: pointer, width: int)
proc fos_colors_sum_rows(sums, ahead, behind, enters, middle, leaves, next: pointer, width: int)
proc fos_colors_sharpen_row(colors, lumas, sums: pointer, width: int)
{.pop.}
{.push header: "fos_asset_colors.h".}
var # what an RGB565 pixel's 5- and 6-bit levels are as bytes
  fos_colors_expand5 {.importc, nodecl.}: array[32, uint8]
  fos_colors_expand6 {.importc, nodecl.}: array[64, uint8]
{.pop.}

template numbers(profile: AssetColorProfile): ptr CProfile =
  cast[ptr CProfile](profile.unsafeAddr)

proc sidecarPathFor*(imagePath: string): string =
  imagePath & AssetColorSidecarSuffix

proc isSidecarPath*(path: string): bool =
  path.endsWith(AssetColorSidecarSuffix)

proc hasAdjustments*(profile: AssetColorProfile): bool =
  ## Whether applying the profile could change a pixel.
  fos_colors_has_adjustments(profile.numbers)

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
  ## The grey weights the dither uses (utils/dither: toGrayscaleFloat).
  fos_colors_luminance(r, g, b)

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
# (the E1004 again, measured on the device). So each format has a loop of
# its own over its buffer (fos_asset_colors.c), with nothing called per
# pixel: a 565 pixel's channels go through 32- and 64-entry tables, and its
# store through tables of what pixie's own pack (dithered or not) makes of
# each level, built here per fit. A grey canvas keeps the accessors. The bins
# and the stored pixels are the same as before, bit for bit
# (test_asset_colors.nim compares them).

{.push boundChecks: off, overflowChecks: off, rangeChecks: off.}

proc luminanceBin*(r, g, b: uint8): int =
  ## `round(luminance(r, g, b))` on 0 .. 255 channels, in integers.
  fos_colors_bin(r.cint, g.cint, b.cint)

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

proc breatheRow() {.cdecl, gcsafe, raises: [].} =
  breathe()

proc runFit(image: Image, rows: RowsProc, job: var FitRows, xStart, yStart, xEnd, yEnd: int) =
  ## One of the C's row jobs over a rectangle of a 565 or an RGBX canvas.
  job.pixels = if image.format == pfRgb565: cast[pointer](image.data16) else: cast[pointer](image.data)
  job.base = image.dataIndex(xStart, yStart)
  job.step = image.dataIndex(xStart, yStart + 1) - job.base
  job.width = xEnd - xStart
  if not renderBreathe.isNil:
    job.breathe = breatheRow
  runRows(rows, job.addr, yEnd - yStart, 16, job.width * (yEnd - yStart) >= fitRowsSharedPixels)

proc fitHistogram(image: Image, xStart, yStart, xEnd, yEnd: int,
    histogram: var array[256, int]) =
  if image.format in {pfRgb565, pfRgbx}:
    var
      counts: array[2, array[256, int]]
      job = FitRows(histograms: counts.addr)
    image.runFit((if image.format == pfRgb565: fos_colors_histogram_rows_565 else: fos_colors_histogram_rows_rgbx),
      job, xStart, yStart, xEnd, yEnd)
    for level in 0 .. 255:
      histogram[level] += counts[0][level] + counts[1][level]
    return
  let width = xEnd - xStart
  for y in yStart ..< yEnd:
    breathe()
    let rowStart = image.dataIndex(xStart, y)
    for index in rowStart ..< rowStart + width:
      let p = image.getPixel(index)
      inc histogram[fos_colors_bin(p.r.cint, p.g.cint, p.b.cint)]

proc applyLut(image: Image, lut: array[256, uint8], xStart, yStart, xEnd, yEnd: int) =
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
        t5[cell][v] = pack(lut[fos_colors_expand5[v]]) shr 11
      for v in 0 ..< 64:
        t6[cell][v] = (pack(lut[fos_colors_expand6[v]]) shr 5) and 63
    var job = FitRows(t5: t5.addr, t6: t6.addr, dither: image.ditherStores)
    image.runFit(fos_colors_lut_rows_565, job, xStart, yStart, xEnd, yEnd)
  of pfRgbx:
    var job = FitRows(lut: lut.unsafeAddr)
    image.runFit(fos_colors_lut_rows_rgbx, job, xStart, yStart, xEnd, yEnd)
  else:
    let width = xEnd - xStart
    for y in yStart ..< yEnd:
      breathe()
      let rowStart = image.dataIndex(xStart, y)
      for index in rowStart ..< rowStart + width:
        var p = image.getPixel(index)
        p.r = lut[p.r]
        p.g = lut[p.g]
        p.b = lut[p.b]
        image.setPixel(index, p)

const
  SharpReach = 4 ## rows and pixels to each side the sharpening looks at
  SharpRows = 2 * SharpReach + 2 ## of brightness kept: what one row more needs
  SharpColors = SharpReach + 1 ## rows of colors kept: the row stored and those ahead of it

proc storePhotoRow(image: Image, start, width: int, colors: ptr UncheckedArray[uint32]) {.hotLoop.} =
  ## What the C's `fos_colors_load_row` read, as the canvas stores it. A pixel
  ## one sees through is left as drawn: it is stored times its alpha.
  let dither = image.ditherStores
  for x in 0 ..< width:
    let
      c = colors[x]
      (r, g, b) = (uint8(c and 255), uint8((c shr 8) and 255), uint8((c shr 16) and 255))
      at = start + x
    if image.format == pfRgb565:
      image.data16[at] = if dither: packRgb565Dithered(r, g, b, at) else: packRgb565(r, g, b)
    elif image.data[at].a == 255:
      image.data[at] = rgbx(r, g, b, 255)

proc applyPhotoLut(image: Image, lut: array[256, uint8], xStart, yStart, xEnd, yEnd: int, light: ptr InkLight) =
  ## A photo's fit on color inks: the table, what makes it look natural there
  ## (`photoRow`) and a little sharpening (half of what a pixel differs from
  ## its surroundings by is added to it: the C's `fos_colors_sharpen_row`). In
  ## place, a row at a time: a row is stored once the four below it have been
  ## read, so what is kept is a few rows (36 bytes a pixel of the width, 43 KB
  ## on a 1200 pixel canvas), never a second picture.
  let
    width = xEnd - xStart
    height = yEnd - yStart
    base = image.dataIndex(xStart, yStart)
    step = image.dataIndex(xStart, yStart + 1) - base
  # One block: the rows' colors, the sums, their brightness and its blur. The
  # sums are the row's own, the five rows ahead and the five behind.
  let memory = cast[ptr UncheckedArray[uint8]](alloc0(width * (SharpColors * 5 + SharpRows + 6)))
  defer: dealloc(memory)
  template colorsAt(row: int): ptr UncheckedArray[uint32] =
    cast[ptr UncheckedArray[uint32]](memory[(row mod SharpColors) * width * 4].addr)
  template sumsAt(which: int): ptr UncheckedArray[int16] =
    cast[ptr UncheckedArray[int16]](memory[(SharpColors * 4 + which * 2) * width].addr)
  template lumasAt(row: int): ptr UncheckedArray[uint8] =
    cast[ptr UncheckedArray[uint8]](memory[(SharpColors * 4 + 6 + row mod SharpColors) * width].addr)
  template blurredAt(row: int): ptr UncheckedArray[uint8] =
    cast[ptr UncheckedArray[uint8]](memory[(SharpColors * 5 + 6 + max(0, min(height - 1, row)) mod SharpRows) * width].addr)
  # Row `ahead` is read as row `y`, four above it, is sharpened and stored.
  for ahead in 0 ..< height + SharpReach:
    let y = ahead - SharpReach
    if y >= 0:
      breathe()
    if ahead < height:
      let at = base + step * ahead
      fos_colors_load_row((if image.format == pfRgb565: cast[pointer](image.data16[at].addr)
        else: cast[pointer](image.data[at].addr)), image.format == pfRgb565, width, lut[0].unsafeAddr, colorsAt(ahead))
      light.photoRow(colorsAt(ahead), lumasAt(ahead), width)
      fos_colors_blur_row(lumasAt(ahead), blurredAt(ahead), width)
    if y < 0:
      continue
    if y == 0:
      for k in -4 .. 4:
        let row = blurredAt(k)
        for x in 0 ..< width:
          sumsAt(0)[x] += int16(row[x].int * (5 - abs(k)))
          if k >= 0: sumsAt(1)[x] += row[x].int16 # rows 0 .. 4: row 5 enters and 0 leaves
          if k <= 0: sumsAt(2)[x] += row[x].int16
    else:
      # The colors of the row stored last made room for the one read now.
      fos_colors_sum_rows(sumsAt(0), sumsAt(1), sumsAt(2), blurredAt(y + 4), blurredAt(y - 1), blurredAt(y - 5),
        blurredAt(y), width)
    fos_colors_sharpen_row(colorsAt(y), lumasAt(y), sumsAt(0), width)
    image.storePhotoRow(base + step * y, width, colorsAt(y))

proc paletteRange*(palette: seq[(int, int, int)]): tuple[lo, hi: float] =
  ## The darkest and brightest luminance a palette can show, 0 .. 1.
  fos_colors_palette_range((if palette.len > 0: cast[pointer](palette[0].unsafeAddr) else: nil), palette.len,
    result.lo.addr)

{.pop.}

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
# frame.json's `colors` block: `{"dither": "neutral" | "warm", "autoFit":
# "default" | "on" | "off", "global": {<the sidecar's colors object>}}`.
# `dither` is the look of a color e-paper: FrameOS Neutral, which is also what
# anything else means, or FrameOS Warm (ink_light.nim). The automatic fit runs on
# every image drawn onto the canvas (apps/render/image, the JS runtime) and
# maps the photo's range onto the panel palette's; `default` means on when
# the panel has a palette. The global correction runs once on the finished
# canvas, on every display. Both live in thread-local values the host sets
# from its config (runner.nim per pass, embedded_main per render).

type
  FrameColorSettings* = object
    warm*: bool ## `dither` is "warm"
    autoFit*: string ## "default", "on" or "off"
    global*: AssetColorProfile

var frameColorSettings* {.threadvar.}: FrameColorSettings

proc parseFrameColorSettings*(node: JsonNode): FrameColorSettings =
  result = FrameColorSettings(autoFit: "default")
  if node.isNil or node.kind != JObject:
    return
  result.warm = node{"dither"}.getStr() == "warm"
  let mode = node{"autoFit"}.getStr("default")
  result.autoFit = if mode in ["on", "off"]: mode else: "default"
  let global = node{"global"}
  if not global.isNil and global.kind == JObject:
    result.global = parseAssetColorAdjustments(global)
    result.global.palette = @[] # a global correction has no palette of its own

proc setFrameColorSettings*(settings: FrameColorSettings) =
  frameColorSettings = settings
  setDitherWarm(settings.warm)

proc autoFitActive*(): bool =
  ## Whether images drawn from now on get the automatic fit.
  case frameColorSettings.autoFit
  of "on": true
  of "off": false
  else: assetColorsPanelPalette.len > 0

# ------------------------------------------------------- the automatic fit

proc levelsOf(histogram: array[256, int], total: int): tuple[lo, hi: int] =
  ## The luminance percentiles 0.5 and 99.5 of `total` pixels.
  fos_colors_levels(histogram.unsafeAddr, total, result.addr)

proc endPointsOf(histogram: array[256, int], total: int, palette: seq[(int, int, int)],
    ends: var tuple[whites, blacks: float]): bool =
  ## autoEndPoints' answer from a histogram of `total` pixels.
  var range = paletteRange(palette)
  fos_colors_end_points(histogram.unsafeAddr, total, range.lo.addr, ends.whites.addr)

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
  var
    histogram: array[256, int]
    ends: tuple[whites, blacks: float]
  fitHistogram(image, xStart, yStart, xEnd, yEnd, histogram)
  if endPointsOf(histogram, (xEnd - xStart) * (yEnd - yStart), palette, ends): some(ends)
  else: none(tuple[whites, blacks: float])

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
# fos_asset_colors.c, mirrored line for line by
# frontend/src/utils/assetColors/adjust.ts. The order is the order a
# photographer expects to reason about: exposure, the end points, contrast,
# the tonal tints, saturation, then the per-hue corrections.

proc adjustPixel*(profile: AssetColorProfile, r0, g0, b0: float): tuple[r, g, b: float] =
  ## One pixel, channels 0 .. 1 in and out.
  result = (r0, g0, b0)
  fos_colors_adjust(profile.numbers, result.r.addr)

proc isLinearProfile*(profile: AssetColorProfile): bool =
  ## Only the per-channel steps (exposure, the end points, contrast): the
  ## same map for every channel, so a 256-entry table replaces the float
  ## pipeline. The automatic fit is always linear.
  fos_colors_is_linear(profile.numbers)

proc linearLut*(profile: AssetColorProfile): array[256, uint8] =
  ## The 8-bit map a linear profile is: `adjustPixel` evaluated once per
  ## level, so the two never disagree.
  fos_colors_linear_lut(profile.numbers, result[0].addr)

proc applyAssetColors*(image: Image, profile: AssetColorProfile,
    x0 = 0, y0 = 0, width = -1, height = -1) =
  ## Adjusts every pixel of `image` — or of one rectangle of it, for an image
  ## decoded straight into the render canvas that only owns the fitted part —
  ## in place. Alpha is kept; the colors are taken as straight (a photo has
  ## no transparency to speak of).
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
      var p = image.unsafe[x, y]
      fos_colors_adjust_bytes(profile.numbers, p.r.addr) # r, g, b; alpha as it was
      image.unsafe[x, y] = p

# ----------------------------------------------------------------- hooks

proc lightFitLut*(light: ptr InkLight, histogram: array[256, int], total: int,
    lut: var array[256, uint8]): bool =
  ## The fit of a panel dithered in light (ink_light.nim), in light too: the
  ## picture's darkest and brightest greys (the same percentiles as
  ## `endPointsOf`) go to the panel's, and what lies between keeps its share
  ## of the light between them, lifted by a power of 0.75 of the sRGB numbers
  ## from a little above the black ink up: with the light alone faces were too
  ## dark on a panel, and stretched between the numbers they were bleached. No picture is stretched further
  ## than the Whites and Blacks sliders go (`EndPointRange`). Nothing goes
  ## below the black ink: no panel shows it, and the sRGB numbers down there
  ## are so far apart that one level of a picture became seventeen. False for a
  ## flat rectangle.
  let ends = levelsOf(histogram, total)
  if ends.hi - ends.lo < 3:
    return
  const limit = int(EndPointRange * 255)
  let
    numbers = light.numbersOf
    srcLo = linear(min(ends.lo, limit))
    srcHi = linear(max(ends.hi, 255 - limit))
    (dstLo, dstHi) = light.inkRange
    scale = (dstHi - dstLo) / (srcHi - srcLo)
    inkLo = numbers[int(dstLo * LightTop.float32)].float32
    inkHi = numbers[int(dstHi * LightTop.float32)].float32
    liftFrom = inkLo + (inkHi - inkLo) * 0.05'f32
    liftSpan = inkHi - liftFrom
  for level in 0 .. 255:
    let value = dstLo + max(0'f32, linear(level) - srcLo) * scale
    lut[level] = numbers[min(LightTop, int(value * LightTop.float32 + 0.5'f32))]
    let share = (lut[level].float32 - liftFrom) / liftSpan
    if share > 0 and share < 1:
      let
        lifted = pow(share.float, 0.75).float32
        near = min(1'f32, max(0'f32, (lifted - 0.5'f32) / 0.46'f32)) # near whites are white, not grey dots
      lut[level] = uint8(liftFrom + liftSpan * min(1'f32, lifted + 0.04'f32 * near * near * (3 - 2 * near)) + 0.5'f32)
  true

type FittedRect = object
  buffer: pointer
  x0, y0, x1, y1: int

const FittedPhotosKept = 6
var
  fittedPhotos {.threadvar.}: array[FittedPhotosKept, FittedRect]
    ## Where this render's photos were fitted, by buffer: a view of the canvas
    ## is the canvas. What is drawn over one and leaves some of it to see (a
    ## caption, a sticker) is left as drawn: fitted again, the photo below got
    ## paler and lost its color each time (docs/asset-color-profiles.md). FrameOS
    ## Warm alone keeps them, the newest of them.
  fittedPhotoCount {.threadvar.}: int

proc forgetFittedPhotos*() =
  ## A render starts: its photos are drawn again (interpreter.nim `runEvent`).
  fittedPhotoCount = 0

proc fittedRect(canvas: Image, r: array[4, int]): FittedRect =
  let
    at = canvas.dataIndex(r[0], r[1])
    stride = max(1, canvas.dataIndex(0, 1) - canvas.dataIndex(0, 0))
    (x, y) = (at mod stride, at div stride)
  FittedRect(buffer: canvas.bufferPointer, x0: x, y0: y, x1: x + r[2] - r[0], y1: y + r[3] - r[1])

proc overFittedPhoto(canvas: Image, r: array[4, int]): bool =
  if fittedPhotoCount == 0: return
  let own = canvas.fittedRect(r)
  for i in 0 ..< min(fittedPhotoCount, FittedPhotosKept):
    let f = fittedPhotos[i].addr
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
    let light = inkLightFor(assetColorsPanelPalette, grid = false)
    if not light.isNil:
      var lut: array[256, uint8]
      if light.lightFitLut(histogram, total, lut):
        for r in rects:
          if canvas.format in {pfRgb565, pfRgbx}:
            applyPhotoLut(canvas, lut, r[0], r[1], r[2], r[3], light)
            fittedPhotos[fittedPhotoCount mod FittedPhotosKept] = canvas.fittedRect(r)
            inc fittedPhotoCount
          else: # greys have no colors to look after
            applyLut(canvas, lut, r[0], r[1], r[2], r[3])
      return
    var ends: tuple[whites, blacks: float]
    if endPointsOf(histogram, total, assetColorsPanelPalette, ends):
      var profile = AssetColorProfile()
      profile.whites = ends.whites
      profile.blacks = ends.blacks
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
