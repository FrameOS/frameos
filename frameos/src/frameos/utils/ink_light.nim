## What a color e-paper's dither works in: light, and the colors its inks mix
## (docs/asset-color-profiles.md "Dithering in light").
##
## The eye averages the light of the dots, and an sRGB number is not light:
## 96 is an eighth of white, not three eighths. Error diffusion over the
## numbers gives a region whose numbers average right and whose light does
## not: a flat grey of 96 on a Spectra 6 looked like 120, and every midtone,
## faces first, came out washed out. So for a palette of color inks the rows
## hold light, 0 .. 4095, and the error is light. The ink is still picked by
## the distance between sRGB numbers, which are closer to how different two
## colors look.
##
## The inks can mix only the colors inside their convex hull (in light, where
## mixing is adding). A color outside it is first made one they can mix:
##
## * its hue stays: it moves towards the grey of its own brightness, never to
##   the nearest mix by distance, which turned the bright side of a face
##   yellow;
## * it stays as bright as it was where that costs little color, and gets
##   darker where staying bright would cost most of it (`InkLightWeight`): a
##   face stays light, and a pure red, five times as bright as the red ink,
##   is red and not pink.
##
## * a pure red, yellow, green, blue or cyan (`InkBand`) aims at its own ink,
##   cyan at a mix of them: hue and brightness alone made yellow an olive and
##   cyan nearly white.
##
## Grey is the panel's own white, darkened: a Spectra 6's is a little cyan,
## and a true grey beside it has red dots in it, which faces showed most. The
## darks have only a part of that tint (`InkDarkPaper`): all of it was green.
##
## White is the white ink, black the black one and an ink's own color that
## ink, solid: such a pixel takes no error and passes none on (`SolidInk`).
##
## A palette that is no body in RGB (black and white, greys, black, white and
## one accent) keeps the arithmetic it had, on the sRGB numbers: the same
## loops run with tables that change nothing.

import math

when defined(frameosEmbedded):
  from ../hot_loop import hotLoopDecl
  {.pragma: hotLoop, codegenDecl: hotLoopDecl.}
else:
  {.pragma: hotLoop.}

const
  LightTop* = 4095
  LightSlack = 1024 ## how far past black and white a row's error may carry a pixel
  InkGridStep = 15
  InkGridSize = 18 ## 255 / InkGridStep + 1
  InkMaxColors = 14
  SolidWhite = 1'u16 shl 14 ## beside a bit an ink, in `solids`
  SolidBlack = 1'u16 shl 15
  SolidInk* = 16384 ## a row's first value at or over this: the pixel is ink `value - SolidInk`
  InkFaceEase = 200 ## of 4095: how far past a face a color is wholly the grid's. All at once, a
    ## smooth highlight had an edge where it left what the inks mix.
  InkFaceScale = 4096.0'f32
  InkFaceSlack = 6 * 4096 ## a color this little past a face (of 4095) is on it: the inks are
  InkDarkSteps = 16
  InkAxisLevels = 64 ## greys between the black ink and the white one
  LumaR = 0.2126'f32
  LumaG = 0.7152'f32
  LumaB = 0.0722'f32

const InkLightWeight = 0.1'f32
  ## What a color losing brightness costs beside its losing color (squares of
  ## OKLab distances). Held to its brightness whatever it costs, a pure green
  ## was white and an orange pale pink; at 0.1 they are green and orange, and
  ## faces are as good (seven photos: mean CIELAB distance 17.1 -> 14.0).

const InkBlueLightWeight = 0.5'f32
  ## The same for a blue: it keeps its brightness more than its color. The
  ## white of a flag, a little blue in the photo, was grey, and a ray on blue
  ## sand could not be told from the sand.

const InkDarkPaper = 0.6'f32
  ## How much of the panel white's tint a dark grey has; a light one has all of
  ## it. With all of it in the darks, brown hair had no red left and shadows
  ## looked green beside a room's own greys; with 0.4 faces were too red.

type
  Vec = array[3, float32]
  InkFace = object
    n: Vec        ## outward, of length 1
    d: float32
    ni: array[3, int32]
    di: int32     ## the same in integers: n·c > d is past the face
  InkBand = object
    ## The hues around a pure color, in sixteenths of a degree: all of it
    ## within `flat` of `at`, none from `wide` on. Narrow on purpose: every
    ## saturated color sent to its ink made an orange hat tan.
    at, flat, wide: int
    ink: Vec
  InkLight* = object
    palette: seq[(int, int, int)]
    mixes*: bool  ## the rows are light, held to what the inks mix
    top*: int     ## a row's white: 4095, or 255 for the numbers themselves
    low*, high*: int ## what a pixel with its neighbours' error is held to
    inkR*, inkG*, inkB*: seq[int] ## the inks as the rows have them
    numbers: seq[uint8] ## a row's value -> its sRGB number
    light: array[256, int16] ## an sRGB number -> light
    adapted: array[3, array[256, int16]] ## the same for a pixel's channels
    faces: seq[InkFace]
    bands: seq[InkBand]
    solids: array[3, array[256, uint16]] ## which inks a channel's number can be
    whiteIndex, blackIndex: int
    bright: int   ## the white ink's brightness, in light
    grid: seq[uint8] ## at each grid point of sRGB, the color it becomes: 3 bytes, r major

proc linear(level: int): float32 =
  let v = level.float32 / 255'f32
  if v <= 0.04045'f32: v / 12.92'f32 else: pow((v + 0.055'f32) / 1.055'f32, 2.4'f32)

proc luma(c: Vec): float32 = c[0] * LumaR + c[1] * LumaG + c[2] * LumaB
proc dot(a, b: Vec): float32 = a[0] * b[0] + a[1] * b[1] + a[2] * b[2]
proc mix(a, b: Vec, t: float32): Vec =
  for i in 0 .. 2: result[i] = a[i] + (b[i] - a[i]) * t

proc lightOf*(color: (int, int, int)): tuple[r, g, b: float32] =
  (linear(color[0]), linear(color[1]), linear(color[2]))

proc paperShare(y: float32): float32 =
  ## The panel white's share in a grey of brightness `y`: `InkDarkPaper` up to
  ## a quarter of white's light, 1 from a little over half.
  let t = min(1'f32, max(0'f32, (y - 0.25'f32) / 0.3'f32))
  InkDarkPaper + (1 - InkDarkPaper) * t * t * (3 - 2 * t)

proc isInk(color: (int, int, int)): bool =
  color[0] in 0 .. 255 and color[1] in 0 .. 255 and color[2] in 0 .. 255

proc inkFaces(inks: seq[Vec]): seq[InkFace] =
  ## The convex hull's faces; none for inks that lie in one plane. Every three
  ## inks are tried: a panel has seven at most.
  for i in 0 ..< inks.len:
    for j in i + 1 ..< inks.len:
      for k in j + 1 ..< inks.len:
        var u, v, n: Vec
        for c in 0 .. 2:
          u[c] = inks[j][c] - inks[i][c]
          v[c] = inks[k][c] - inks[i][c]
        n = [u[1] * v[2] - u[2] * v[1], u[2] * v[0] - u[0] * v[2], u[0] * v[1] - u[1] * v[0]]
        let size = sqrt(dot(n, n))
        if size < 1e-6'f32:
          continue
        for c in 0 .. 2: n[c] = n[c] / size
        let d = dot(n, inks[i])
        var above, below = false
        for m in inks:
          let side = dot(n, m) - d
          if side > 1e-4'f32: above = true
          elif side < -1e-4'f32: below = true
        if above == below: # inside the body, or every ink in this plane
          continue
        let sign = if above: -1'f32 else: 1'f32
        var face = InkFace(d: d * sign)
        for c in 0 .. 2:
          face.n[c] = n[c] * sign
          face.ni[c] = int32(round(face.n[c] * InkFaceScale))
        face.di = int32(round(face.d * InkFaceScale * LightTop.float32)) + InkFaceSlack
        result.add(face)

proc reach(faces: seq[InkFace], start, to: Vec): float32 =
  ## How far from `start`, inside the hull, towards `to` the inks go: 0 .. 1.
  result = 1
  for f in faces:
    let along = dot(f.n, to) - dot(f.n, start)
    if along > 1e-7'f32:
      result = min(result, max(0'f32, (f.d - dot(f.n, start)) / along))

proc okLab(c: Vec): Vec =
  let
    l = cbrt(max(0'f32, 0.4122215'f32 * c[0] + 0.5363325'f32 * c[1] + 0.0514460'f32 * c[2]))
    m = cbrt(max(0'f32, 0.2119035'f32 * c[0] + 0.6806995'f32 * c[1] + 0.1073970'f32 * c[2]))
    s = cbrt(max(0'f32, 0.0883025'f32 * c[0] + 0.2817188'f32 * c[1] + 0.6299787'f32 * c[2]))
  [0.2104543'f32 * l + 0.7936178'f32 * m - 0.0040720'f32 * s,
    1.9779985'f32 * l - 2.4285922'f32 * m + 0.4505937'f32 * s,
    0.0259040'f32 * l + 0.7827718'f32 * m - 0.8086758'f32 * s]

proc inkBands(inks: seq[Vec], black, white: Vec): seq[InkBand] =
  ## The bands of the inks the palette has: one without a blue has no blue
  ## band, and cyan, which is no ink, needs both its neighbours.
  proc nearest(want: Vec, found: var Vec): bool =
    ## The ink of a pure color's hue, by the angle between their colorfulness.
    proc color(c: Vec): Vec =
      let mean = (c[0] + c[1] + c[2]) / 3
      [c[0] - mean, c[1] - mean, c[2] - mean]
    let target = color(want)
    var best = 0.8'f32
    for ink in inks:
      let
        own = color(ink)
        size = sqrt(dot(own, own))
      if ink == black or ink == white or size < 1e-6'f32:
        continue
      let near = dot(own, target) / (size * sqrt(dot(target, target)))
      if near > best:
        best = near
        found = ink
        result = true
  template band(degrees, flatTo, wideTo: float, color: Vec) =
    result.add InkBand(at: int(degrees * 16), flat: int(flatTo * 16), wide: int(wideTo * 16), ink: color)
  var red, yellow, green, blue: Vec
  if nearest([1'f32, 0, 0], red):
    band(0, 2, 9, red)
    band(360, 2, 14, red)
  if nearest([1'f32, 1, 0], yellow):
    band(60, 6.3, 18, yellow)
  let hasGreen = nearest([0'f32, 1, 0], green)
  let hasBlue = nearest([0'f32, 0, 1], blue)
  if hasGreen:
    band(120, 6, 25, green)
  if hasBlue:
    band(240, 8, 25, blue)
  if hasGreen and hasBlue:
    var cyan: Vec
    for c in 0 .. 2: cyan[c] = 0.45'f32 * blue[c] + 0.35'f32 * white[c] + 0.2'f32 * green[c]
    band(185, 12, 32, cyan)

template eased(v: int): int = (v * v * (768 - 2 * v)) shr 16 ## 0 .. 256, smooth at both ends

template pureShare(bands: ptr UncheckedArray[InkBand], bandCount, r, g, b: int; share, band: untyped) =
  ## How pure a color of sRGB numbers is, 0 .. 256, and of which band. Nothing
  ## under a saturation of 0.6 is: greys, skin, wood.
  let
    top = max(r, max(g, b))
    span = top - min(r, min(g, b))
  if span * 10 > top * 6:
    var hue =
      if top == r: 960 * (g - b) div span
      elif top == g: 1920 + 960 * (b - r) div span
      else: 3840 + 960 * (r - g) div span
    if hue < 0: hue += 5760
    var near = 0
    for n in 0 ..< bandCount:
      let here = min(256, (bands[n].wide - abs(hue - bands[n].at)) * 256 div (bands[n].wide - bands[n].flat))
      if here > near:
        near = here
        band = n
    if near > 0:
      let full = min(256, (span * 2560 div top - 1536) div 3)
      share = eased(full) * eased(near) shr 8

proc towardsInk(c, ink, black, white: Vec): Vec =
  ## A pure color as its ink shows it: paler as the color is, and no brighter.
  let
    top = max(c[0], max(c[1], c[2]))
    low = min(c[0], min(c[1], c[2]))
    pale = mix(ink, white, low / max(1e-6'f32, top))
    dark = luma(black)
  mix(black, pale, min(1'f32, max(0'f32, (luma(c) - dark) / max(1e-6'f32, luma(pale) - dark))))

proc fillGrid(light: var InkLight, black, white: Vec) {.hotLoop.} =
  ## What every 15th level of each channel becomes. A color the inks can mix
  ## is itself.
  let (dark, bright) = (luma(black), luma(white))
  var neutral: Vec
  for c in 0 .. 2: neutral[c] = white[c] / bright
  let greyLab = okLab(neutral)
  proc greyAt(faces: seq[InkFace], y: float32): Vec =
    ## The grey of a brightness, as near as the inks have it: at the ends it
    ## is the black ink and the white one.
    let mixed = mix(black, white, (y - dark) / max(1e-6'f32, bright - dark))
    var grey: Vec
    let share = paperShare(y)
    for c in 0 .. 2: grey[c] = (1 + (neutral[c] - 1) * share) * y
    mix(mixed, grey, reach(faces, mixed, grey))
  # Worked out once per wake of a battery frame, on an FPU with no division:
  # so what a face says of the greys and of a color is worked out once, and a
  # step down the brightness is a few products a face (202 M instructions on
  # an ESP32-S3 as it was first written).
  let faceCount = light.faces.len
  var
    axis: array[InkAxisLevels + 1, Vec]
    axisDots = newSeq[float32]((InkAxisLevels + 1) * faceCount)
    colorDots = newSeq[float32](faceCount)
  for level in 0 .. InkAxisLevels:
    axis[level] = greyAt(light.faces, dark + (bright - dark) * level.float32 / InkAxisLevels.float32)
    for f in 0 ..< faceCount:
      axisDots[level * faceCount + f] = dot(light.faces[f].n, axis[level])
  let perLevel = InkAxisLevels.float32 / max(1e-6'f32, bright - dark)
  light.grid = newSeq[uint8](InkGridSize * InkGridSize * InkGridSize * 3)
  let bands = cast[ptr UncheckedArray[InkBand]](if light.bands.len > 0: light.bands[0].addr else: nil)
  {.push boundChecks: off, overflowChecks: off, rangeChecks: off.}
  var at = 0
  for i in 0 ..< InkGridSize:
    for j in 0 ..< InkGridSize:
      for k in 0 ..< InkGridSize:
        const unit = 1'f32 / LightTop.float32
        var pure, band = 0
        pureShare(bands, light.bands.len, i * InkGridStep, j * InkGridStep, k * InkGridStep, pure, band)
        let
          share256 = pure.float32 * (1'f32 / 256)
          plain: Vec = [light.light[i * InkGridStep].float32 * unit, light.light[j * InkGridStep].float32 * unit,
            light.light[k * InkGridStep].float32 * unit]
          color = mix([light.adapted[0][i * InkGridStep].float32 * unit,
            light.adapted[1][j * InkGridStep].float32 * unit,
            light.adapted[2][k * InkGridStep].float32 * unit], plain, share256)
        var
          found = color
          inside = true
        for f in 0 ..< faceCount:
          colorDots[f] = dot(light.faces[f].n, color)
          if colorDots[f] > light.faces[f].d + 0.001'f32:
            inside = false
        if not inside:
          let
            y = luma(color)
            first = if y > bright: bright / y else: 1'f32
            lab = okLab(color)
            lightness = lab[0]
            # Its colorfulness is what it has beyond the grey of its
            # brightness: measured from a true grey, whites had some to lose
            # and were darkened for it.
            tint = cbrt(y)
            offA = lab[1] - greyLab[1] * tint
            offB = lab[2] - greyLab[2] * tint
            chroma = sqrt(offA * offA + offB * offB)
            # The cube root of `first`: both scale with it.
            root = if y > bright: cbrt(first) else: 1'f32
            # A blue by how far it stands above the other two, in light.
            blue = min(1'f32, max(0'f32, 1.6'f32 - 2 * max(plain[0], plain[1]) / max(1e-6'f32, plain[2])))
            lightWeight = InkLightWeight + (InkBlueLightWeight - InkLightWeight) * blue
          var best = Inf.float32
          for step in 0 ..< InkDarkSteps:
            let
              left = 1'f32 - step.float32 * (1'f32 / InkDarkSteps.float32)
              share = first * left * left * left # a sixteenth of the lightness less a step
              stepY = y * share
              lostLight = lightness * root * (1'f32 - left)
              costLight = lightWeight * lostLight * lostLight
            if costLight >= best or (step > 0 and stepY < dark):
              break
            let
              place = min(InkAxisLevels.float32, max(0'f32, (stepY - dark) * perLevel))
              level = min(InkAxisLevels - 1, place.int)
              part = place - level.float32
            # How far from the grey towards the color the inks go: the least
            # of the faces' shares, compared as fractions.
            var over, under = 1'f32
            for f in 0 ..< faceCount:
              let
                low = axisDots[level * faceCount + f]
                grey = low + (axisDots[(level + 1) * faceCount + f] - low) * part
                along = colorDots[f] * share - grey
              if along > 1e-7'f32:
                let room = max(0'f32, light.faces[f].d - grey)
                if room * under < over * along:
                  over = room
                  under = along
            let
              kept = over / under
              lostColor = chroma * root * (1'f32 - kept * left)
              cost = costLight + lostColor * lostColor
            if cost < best:
              best = cost
              for c in 0 .. 2:
                let grey = axis[level][c] + (axis[level + 1][c] - axis[level][c]) * part
                found[c] = grey + (color[c] * share - grey) * kept
        if pure > 0:
          found = mix(found, towardsInk(plain, bands[band].ink, black, white), share256)
        for c in 0 .. 2:
          light.grid[at] = light.numbers[max(0, min(LightTop, int(found[c] * LightTop.float32 + 0.5'f32)))]
          inc at
  {.pop.}

proc initInkLight*(palette: seq[(int, int, int)], grid = true): InkLight =
  result.palette = palette
  var inks: seq[Vec]
  for color in palette:
    if color.isInk:
      let ink = lightOf(color)
      inks.add([ink.r, ink.g, ink.b])
  if inks.len >= 4 and palette.len <= InkMaxColors:
    result.faces = inkFaces(inks)
  result.mixes = result.faces.len > 0
  if not result.mixes:
    result.top = 255
    result.high = 255
    result.numbers = newSeq[uint8](256)
    for level in 0 .. 255: result.numbers[level] = level.uint8
    for color in palette:
      result.inkR.add(color[0])
      result.inkG.add(color[1])
      result.inkB.add(color[2])
    return
  result.top = LightTop
  result.low = -LightSlack
  result.high = LightTop + LightSlack
  for level in 0 .. 255:
    result.light[level] = int16(round(linear(level) * LightTop.float32))
  # The nearest number of each light, walked up the table: no root to take.
  result.numbers = newSeq[uint8](LightTop + 1)
  var level = 0
  for value in 0 .. LightTop:
    while level < 255 and result.light[level + 1].int - value <= value - result.light[level].int:
      inc level
    result.numbers[value] = level.uint8
  for channel in 0 .. 2: result.adapted[channel] = result.light
  var white, black = inks[0]
  for ink in inks:
    if min(ink[0], min(ink[1], ink[2])) > min(white[0], min(white[1], white[2])): white = ink
    if luma(ink) < luma(black): black = ink
  for channel in 0 .. 2:
    for v in 0 .. 255:
      let own = result.light[v].float32
      result.adapted[channel][v] = int16(min(LightTop.float32,
        round(own * (1 + (white[channel] / luma(white) - 1) * paperShare(own / LightTop.float32)))))
  result.bands = inkBands(inks, black, white)
  result.bright = int(luma(white) * LightTop.float32)
  for index, color in palette:
    if color.isInk:
      let ink = lightOf(color)
      if [ink.r, ink.g, ink.b] == white: result.whiteIndex = index
      if [ink.r, ink.g, ink.b] == black: result.blackIndex = index
      for channel, value in [color[0], color[1], color[2]]:
        for v in max(0, value - 1) .. min(255, value + 1):
          result.solids[channel][v] = result.solids[channel][v] or (1'u16 shl index)
  for channel in 0 .. 2:
    for v in [0, 1]: result.solids[channel][v] = result.solids[channel][v] or SolidBlack
    for v in [254, 255]: result.solids[channel][v] = result.solids[channel][v] or SolidWhite
  for color in palette:
    let ink = color.isInk
    result.inkR.add(if ink: result.light[color[0]].int else: LightTop)
    result.inkG.add(if ink: result.light[color[1]].int else: LightTop)
    result.inkB.add(if ink: result.light[color[2]].int else: LightTop)
  if grid:
    result.fillGrid(black, white)

var inkLightKept {.threadvar.}: InkLight

proc inkLightFor*(palette: seq[(int, int, int)]): ptr InkLight =
  ## The palette's tables, kept on this thread for the next picture: a panel
  ## dithers to one palette.
  if inkLightKept.palette.len == 0 or inkLightKept.palette != palette or
      (inkLightKept.mixes and inkLightKept.grid.len == 0):
    inkLightKept = initInkLight(palette)
  inkLightKept.addr

proc inkLightForFit*(palette: seq[(int, int, int)]): ptr InkLight =
  ## The same for the automatic fit, which reads the light of numbers and no
  ## grid, and whose palette has no holes in it (a Spectra's index 4): what the
  ## dither keeps does for it, and it never makes a grid the dither would make
  ## again.
  var at = 0
  var same = palette.len > 0
  for color in inkLightKept.palette:
    if color.isInk:
      if at >= palette.len or palette[at] != color:
        same = false
        break
      inc at
  if not same or at != palette.len:
    inkLightKept = initInkLight(palette, grid = false)
  inkLightKept.addr

proc numbersOf*(light: ptr InkLight): ptr UncheckedArray[uint8] =
  cast[ptr UncheckedArray[uint8]](light.numbers[0].addr)

{.push boundChecks: off, overflowChecks: off, rangeChecks: off.}

proc rowIntoLight*(light: ptr InkLight, row: ptr UncheckedArray[int16], width: int) {.gcsafe, raises: [], hotLoop.} =
  ## A row of sRGB numbers, 3 a pixel, made what the dither works on, before
  ## any error reaches it. Runs on either core of an ESP32: it reads the
  ## tables and allocates nothing.
  if not light.mixes:
    return
  let
    faces = cast[ptr UncheckedArray[InkFace]](light.faces[0].addr)
    faceCount = light.faces.len
    bands = cast[ptr UncheckedArray[InkBand]](if light.bands.len > 0: light.bands[0].addr else: nil)
    bandCount = light.bands.len
    grid = cast[ptr UncheckedArray[uint8]](light.grid[0].addr)
  var
    lastKey = -1
    lastR, lastG, lastB: int16
  for x in 0 ..< width:
    let
      r = row[x * 3 + 0].int
      g = row[x * 3 + 1].int
      b = row[x * 3 + 2].int
      key = (r shl 16) or (g shl 8) or b
    if key != lastKey:
      lastKey = key
      let solid = light.solids[0][r] and light.solids[1][g] and light.solids[2][b]
      if solid != 0:
        var index = 0
        if (solid and SolidWhite) != 0: index = light.whiteIndex
        elif (solid and SolidBlack) != 0: index = light.blackIndex
        else:
          while (solid and (1'u16 shl index)) == 0: inc index
        lastR = int16(SolidInk + index)
        lastG = light.inkG[index].int16
        lastB = light.inkB[index].int16
        row[x * 3 + 0] = lastR
        row[x * 3 + 1] = lastG
        row[x * 3 + 2] = lastB
        continue
      lastR = light.adapted[0][r]
      lastG = light.adapted[1][g]
      lastB = light.adapted[2][b]
      # A pure color aims at an ink, not at the ink's place under the panel's white.
      var pure, band = 0
      pureShare(bands, bandCount, r, g, b, pure, band)
      if pure > 0:
        lastR = int16(lastR.int + (light.light[r].int - lastR.int) * pure div 256)
        lastG = int16(lastG.int + (light.light[g].int - lastG.int) * pure div 256)
        lastB = int16(lastB.int + (light.light[b].int - lastB.int) * pure div 256)
      var past = 0'i32
      for f in 0 ..< faceCount:
        past = max(past, faces[f].ni[0] * lastR.int32 + faces[f].ni[1] * lastG.int32 +
          faces[f].ni[2] * lastB.int32 - faces[f].di)
      if past > 0:
        # Between the four corners of the grid's tetrahedron around the color
        # (Sakamoto's interpolation).
        let
          i = min(r div InkGridStep, InkGridSize - 2)
          j = min(g div InkGridStep, InkGridSize - 2)
          k = min(b div InkGridStep, InkGridSize - 2)
          fx = r - i * InkGridStep
          fy = g - j * InkGridStep
          fz = b - k * InkGridStep
          c0 = ((i * InkGridSize + j) * InkGridSize + k) * 3
        const
          stepR = InkGridSize * InkGridSize * 3
          stepG = InkGridSize * 3
          stepB = 3
          c3 = stepR + stepG + stepB
        var c1, c2, w1, w2, w3: int
        if fx >= fy:
          if fy >= fz: (c1 = stepR; c2 = stepR + stepG; w1 = fx; w2 = fy; w3 = fz)
          elif fx >= fz: (c1 = stepR; c2 = stepR + stepB; w1 = fx; w2 = fz; w3 = fy)
          else: (c1 = stepB; c2 = stepR + stepB; w1 = fz; w2 = fx; w3 = fy)
        else:
          if fz > fy: (c1 = stepB; c2 = stepG + stepB; w1 = fz; w2 = fy; w3 = fx)
          elif fz > fx: (c1 = stepG; c2 = stepG + stepB; w1 = fy; w2 = fz; w3 = fx)
          else: (c1 = stepG; c2 = stepR + stepG; w1 = fy; w2 = fx; w3 = fz)
        template at(channel: int): int16 =
          light.light[(grid[c0 + channel].int * (InkGridStep - w1) + grid[c0 + c1 + channel].int * (w1 - w2) +
            grid[c0 + c2 + channel].int * (w2 - w3) + grid[c0 + c3 + channel].int * w3 +
            InkGridStep div 2) div InkGridStep]
        let ease = min(256, (past.int shr 12) * 256 div InkFaceEase)
        lastR = int16(lastR.int + (at(0).int - lastR.int) * ease div 256)
        lastG = int16(lastG.int + (at(1).int - lastG.int) * ease div 256)
        lastB = int16(lastB.int + (at(2).int - lastB.int) * ease div 256)
    row[x * 3 + 0] = lastR
    row[x * 3 + 1] = lastG
    row[x * 3 + 2] = lastB

template share256(v: int): int = max(0, min(256, v))

proc photoRow*(light: ptr InkLight, colors: ptr UncheckedArray[uint32], lumas: ptr UncheckedArray[uint8],
    width: int) {.gcsafe, raises: [], hotLoop.} =
  ## A row of a fitted photo (sRGB numbers, red in the low byte) as it looks
  ## natural on color inks. Each part was judged on a 13.3" Spectra 6, beside
  ## the photo (docs/asset-color-profiles.md "What the fit does to a photo"):
  ##
  ## * warmth: an eighth of the light by which blue is less than red comes off
  ##   the blue, never more than twice what green is less than red, so grass
  ##   gets none, and pink none either, whose lips it made red;
  ## * leaves and grass: more than half of the way from green to yellow, and a
  ##   fifth of the blue off: calmer, and as warm as they were (paler too, a
  ##   forest was cold);
  ## * skin: a fifth less color, a little more light in the shade and a tenth
  ##   less where it is bright; lips, which are pinker, lose more color, or
  ##   they stood out red in a paler face;
  ## * whites: a pale blue nearly as bright as the white ink is made whiter, or
  ##   a flag's white in the shade is blue and grey dots.
  ##
  ## A red jacket is too saturated to be skin, and a pure green to be a leaf.
  ## What a pixel has of skin, 0 .. 255, is left in the high byte, and the
  ## number of its brightness in `lumas`: `applyPhotoLut` sharpens by them.
  var lastKey, lastColor = 0'u32
  var lastLuma = 0'u8 # black is black
  for x in 0 ..< width:
    let key = colors[x] and 0xffffff'u32
    if key != lastKey:
      lastKey = key
      let
        r = int(key and 255)
        g = int((key shr 8) and 255)
        b = int(key shr 16)
        top = max(r, max(g, b))
        span = top - min(r, min(g, b))
      if span == 0:
        lastColor = key
        lastLuma = r.uint8
      else:
        let saturation = span * 256 div top
        var skin, pink = 0
        if top == r:
          let hue = 960 * (g - b) div span # sixteenths of a degree
          if hue > -640 and hue < 832:
            let known = (eased(share256((saturation - 15) * 10)) * eased(share256((200 - saturation) * 5)) shr 8) *
              eased(share256((top - 40) * 41 div 8)) shr 8
            pink = (eased(share256((hue + 640) * 16 div 15)) * eased(share256((192 - hue) * 8 div 5)) shr 8) * known shr 8
            skin = (eased(share256((hue - 32) * 2)) * eased(share256((832 - hue) * 4 div 3)) shr 8) * known shr 8
        var
          lr = light.light[r].int
          lg = light.light[g].int
          lb = light.light[b].int
        let over = min(lr - lb, 2 * (lr - lg))
        if over > 0:
          lb -= min((over * 31 * (256 - pink)) shr 16, lb * 3 div 5)
        if lg > lb and lg * 4 > lr * 3:
          let leaf = (share256((lg * 256 div max(1, lr) - 192) * 5) * share256((lg - lb) * 256 div lg * 5) shr 8) *
            share256((236 - saturation) * 5) shr 8
          if leaf > 0:
            lg -= max(0, lg - max(lr, lb)) * leaf * 150 shr 16
            let
              y = (lr * 54 + lg * 183 + lb * 19) shr 8
              kept = 256 - (leaf * 20 shr 8)
            lr = y + ((lr - y) * kept) div 256
            lg = y + ((lg - y) * kept) div 256
            lb = y + ((lb - y) * kept) div 256
            lb -= lb * leaf * 46 shr 16
        var y = (lr * 54 + lg * 183 + lb * 19) shr 8
        let lips = pink * (256 - skin) shr 8 # pinker than skin
        if skin + pink > 0:
          let kept = ((256 - (skin * 51 shr 8)) * (256 - (pink shr 2)) shr 8) * (256 - (lips * 51 shr 8)) shr 8
          skin = max(skin, lips)
          let gain = 4096 + (123 - 532 * share256((y - 819) * 5 div 16) div 256) * skin div 256 # 1.03 to 0.9
          lr = (y + ((lr - y) * kept) div 256) * gain shr 12
          lg = (y + ((lg - y) * kept) div 256) * gain shr 12
          lb = (y + ((lb - y) * kept) div 256) * gain shr 12
          y = y * gain shr 12
        if top == b and saturation < 102:
          let from5 = light.bright * 5 div 8
          if y > from5:
            let whiter = (share256((y - from5) * 1376 div light.bright) * share256((102 - saturation) * 5) shr 8) * 205 shr 8
            lr += (y - lr) * whiter div 256
            lg += (y - lg) * whiter div 256
            lb += (y - lb) * whiter div 256
        lastColor = light.numbers[max(0, min(LightTop, lr))].uint32 or
          (light.numbers[max(0, min(LightTop, lg))].uint32 shl 8) or
          (light.numbers[max(0, min(LightTop, lb))].uint32 shl 16) or (min(255, skin).uint32 shl 24)
        lastLuma = light.numbers[max(0, min(LightTop, y))]
    colors[x] = lastColor
    lumas[x] = lastLuma

{.pop.}
