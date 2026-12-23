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
## All of this is FrameOS Warm, which a frame asks for (`setDitherWarm`, from
## frame.json `colors.dither`). FrameOS Neutral, the default, and a palette
## that is no body in RGB (black and white, greys, black, white and one accent)
## have none of it: `inkLightFor` is nil for them, and nothing is made or kept.

import math

when defined(frameosEmbedded):
  from ../hot_loop import hotLoopDecl
  {.pragma: hotLoop, codegenDecl: hotLoopDecl.}
else:
  {.pragma: hotLoop.}

const
  LightTop* = 4095
  LightLow* = -1024 ## how far past black and white a row's error may carry a pixel
  LightHigh* = LightTop + 1024
  InkGridStep = 15
  InkGridSize = 18 ## 255 / InkGridStep + 1
  InkMaxColors = 8
  InkMaxFaces = 56 ## every three of them
  InkMaxBands = 6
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
    ## One block without a pointer in it, made once a thread and kept: 27 KB,
    ## which an ESP32 has in PSRAM.
    inkCount: int
    inks: array[InkMaxColors, array[3, uint8]] ## the palette's colors, without its hole
    mixes: bool   ## the inks have a body: there is something to work out
    hasGrid: bool
    hole: int     ## the palette's entry that is no color (a Spectra's index 4)
    faceCount, bandCount: int
    faces: array[InkMaxFaces, InkFace]
    bands: array[InkMaxBands, InkBand]
    whiteIndex, blackIndex: int
    bright: int   ## the white ink's brightness, in light
    black, white: Vec
    light: array[256, int16] ## an sRGB number -> light
    adapted: array[3, array[256, int16]] ## the same for a pixel's channels
    solids: array[3, array[256, uint16]] ## which inks a channel's number can be
    numbers: array[LightTop + 1, uint8] ## light -> its sRGB number
    grid: array[InkGridSize * InkGridSize * InkGridSize * 3, uint8]
      ## at each grid point of sRGB, the color it becomes: 3 bytes, r major

{.push boundChecks: off, overflowChecks: off, rangeChecks: off.}

proc linear*(level: int): float32 =
  let v = level.float32 / 255'f32
  if v <= 0.04045'f32: v / 12.92'f32 else: pow((v.float + 0.055) / 1.055, 2.4).float32 # the pow the image has

proc luma(c: Vec): float32 = c[0] * LumaR + c[1] * LumaG + c[2] * LumaB
template dot(a, b: Vec): float32 = a[0] * b[0] + a[1] * b[1] + a[2] * b[2]
proc mix(a, b: Vec, t: float32): Vec =
  for i in 0 .. 2: result[i] = a[i] + (b[i] - a[i]) * t

proc lightOf*(color: (int, int, int)): tuple[r, g, b: float32] =
  (linear(color[0]), linear(color[1]), linear(color[2]))

template nearest(v: float32): int = int(v + (if v < 0: -0.5'f32 else: 0.5'f32)) ## `round`

proc paperShare(y: float32): float32 =
  ## The panel white's share in a grey of brightness `y`: `InkDarkPaper` up to
  ## a quarter of white's light, 1 from a little over half.
  let t = min(1'f32, max(0'f32, (y - 0.25'f32) / 0.3'f32))
  InkDarkPaper + (1 - InkDarkPaper) * t * t * (3 - 2 * t)

proc isInk(color: (int, int, int)): bool =
  color[0] in 0 .. 255 and color[1] in 0 .. 255 and color[2] in 0 .. 255

proc findFaces(light: ptr InkLight, inks: ptr UncheckedArray[Vec]) =
  ## The convex hull's faces; none for inks that lie in one plane. Every three
  ## inks are tried: a panel has seven at most.
  let count = light.inkCount
  for i in 0 ..< count:
    for j in i + 1 ..< count:
      for k in j + 1 ..< count:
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
        for m in 0 ..< count:
          let side = dot(n, inks[m]) - d
          if side > 1e-4'f32: above = true
          elif side < -1e-4'f32: below = true
        if above == below: # inside the body, or every ink in this plane
          continue
        let sign = if above: -1'f32 else: 1'f32
        let face = light.faces[light.faceCount].addr
        face.d = d * sign
        for c in 0 .. 2:
          face.n[c] = n[c] * sign
          face.ni[c] = nearest(face.n[c] * InkFaceScale).int32
        face.di = nearest(face.d * InkFaceScale * LightTop.float32).int32 + InkFaceSlack
        inc light.faceCount

proc reach(light: ptr InkLight, start, to: Vec): float32 =
  ## How far from `start`, inside the hull, towards `to` the inks go: 0 .. 1.
  result = 1
  for i in 0 ..< light.faceCount:
    let
      f = light.faces[i].addr
      from0 = dot(f.n, start)
      along = dot(f.n, to) - from0
    if along > 1e-7'f32:
      result = min(result, max(0'f32, (f.d - from0) / along))

proc okLab(c: Vec): Vec =
  let
    l = cbrt(max(0'f32, 0.4122215'f32 * c[0] + 0.5363325'f32 * c[1] + 0.0514460'f32 * c[2]))
    m = cbrt(max(0'f32, 0.2119035'f32 * c[0] + 0.6806995'f32 * c[1] + 0.1073970'f32 * c[2]))
    s = cbrt(max(0'f32, 0.0883025'f32 * c[0] + 0.2817188'f32 * c[1] + 0.6299787'f32 * c[2]))
  [0.2104543'f32 * l + 0.7936178'f32 * m - 0.0040720'f32 * s,
    1.9779985'f32 * l - 2.4285922'f32 * m + 0.4505937'f32 * s,
    0.0259040'f32 * l + 0.7827718'f32 * m - 0.8086758'f32 * s]

proc findBands(light: ptr InkLight, inks: ptr UncheckedArray[Vec]) =
  ## The bands of the inks the palette has: one without a blue has no blue
  ## band, and cyan, which is no ink, needs both its neighbours.
  const
    pure: array[4, Vec] = [[1'f32, 0, 0], [1'f32, 1, 0], [0'f32, 1, 0], [0'f32, 0, 1]]
    around = [(0, 32, 144, 0), (5760, 32, 224, 0), (960, 100, 288, 1), (1920, 96, 400, 2), (3840, 128, 400, 3),
      (2960, 192, 512, 4)] ## at, flat, wide, and of which: red, yellow, green, blue, cyan
  var
    found: array[5, Vec]
    has: array[5, bool]
  proc color(c: Vec): Vec =
    let mean = (c[0] + c[1] + c[2]) / 3
    [c[0] - mean, c[1] - mean, c[2] - mean]
  for p in 0 .. 3:
    # The ink of a pure color's hue, by the angle between their colorfulness.
    let target = color(pure[p])
    var best = 0.8'f32
    for i in 0 ..< light.inkCount:
      let
        own = color(inks[i])
        size = sqrt(dot(own, own))
      if i == light.blackIndex or i == light.whiteIndex or size < 1e-6'f32:
        continue
      let near = dot(own, target) / (size * sqrt(dot(target, target)))
      if near > best:
        best = near
        found[p] = inks[i]
        has[p] = true
  has[4] = has[2] and has[3]
  for c in 0 .. 2: found[4][c] = 0.45'f32 * found[3][c] + 0.35'f32 * light.white[c] + 0.2'f32 * found[2][c]
  for (at, flat, wide, which) in around:
    if has[which]:
      light.bands[light.bandCount] = InkBand(at: at, flat: flat, wide: wide, ink: found[which])
      inc light.bandCount

template eased(v: int): int = (v * v * (768 - 2 * v)) shr 16 ## 0 .. 256, smooth at both ends

proc pureShare(light: ptr InkLight, r, g, b: int): int {.gcsafe, raises: [], noinline, hotLoop.} =
  ## How pure a color of sRGB numbers is, 0 .. 256, and above it of which band.
  ## Nothing under a saturation of 0.6 is (`mayBePure`): greys, skin, wood.
  let
    top = max(r, max(g, b))
    span = top - min(r, min(g, b))
  var hue =
    if top == r: 960 * (g - b) div span
    elif top == g: 1920 + 960 * (b - r) div span
    else: 3840 + 960 * (r - g) div span
  if hue < 0: hue += 5760
  var near, band = 0
  for n in 0 ..< light.bandCount:
    let
      own = light.bands[n].addr
      here = min(256, (own.wide - abs(hue - own.at)) * 256 div (own.wide - own.flat))
    if here > near:
      near = here
      band = n
  if near > 0:
    let full = min(256, (span * 2560 div top - 1536) div 3)
    result = (eased(full) * eased(near) shr 8) or (band shl 9)

template mayBePure(r, g, b: int): bool =
  (let top = max(r, max(g, b)); (top - min(r, min(g, b))) * 10 > top * 6)

proc towardsInk(c, ink, black, white: Vec): Vec =
  ## A pure color as its ink shows it: paler as the color is, and no brighter.
  let
    top = max(c[0], max(c[1], c[2]))
    low = min(c[0], min(c[1], c[2]))
    pale = mix(ink, white, low / max(1e-6'f32, top))
    dark = luma(black)
  mix(black, pale, min(1'f32, max(0'f32, (luma(c) - dark) / max(1e-6'f32, luma(pale) - dark))))

proc share1(v: float32): float32 = min(1'f32, max(0'f32, v))

proc fillGrid(light: ptr InkLight) =
  ## What every 15th level of each channel becomes. A color the inks can mix
  ## is itself.
  let
    (black, white) = (light.black, light.white)
    (dark, bright) = (luma(black), luma(white))
  var neutral: Vec
  for c in 0 .. 2: neutral[c] = white[c] / bright
  let greyLab = okLab(neutral)
  proc greyAt(y: float32): Vec =
    ## The grey of a brightness, as near as the inks have it: at the ends it
    ## is the black ink and the white one.
    let mixed = mix(black, white, (y - dark) / max(1e-6'f32, bright - dark))
    var grey: Vec
    let share = paperShare(y)
    for c in 0 .. 2: grey[c] = (1 + (neutral[c] - 1) * share) * y
    mix(mixed, grey, light.reach(mixed, grey))
  # Worked out once per wake of a battery frame, on an FPU with no division:
  # so what a face says of the greys and of a color is worked out once, and a
  # step down the brightness is a few products a face (202 M instructions on
  # an ESP32-S3 as it was first written).
  let faceCount = light.faceCount
  var
    axis: array[InkAxisLevels + 1, Vec]
    colorDots: array[InkMaxFaces, float32]
  let axisDots = cast[ptr UncheckedArray[float32]](alloc((InkAxisLevels + 1) * faceCount * sizeof(float32)))
  for level in 0 .. InkAxisLevels:
    axis[level] = greyAt(dark + (bright - dark) * level.float32 / InkAxisLevels.float32)
    for f in 0 ..< faceCount:
      axisDots[level * faceCount + f] = dot(light.faces[f].n, axis[level])
  let perLevel = InkAxisLevels.float32 / max(1e-6'f32, bright - dark)
  var at = 0
  for i in 0 ..< InkGridSize:
    for j in 0 ..< InkGridSize:
      for k in 0 ..< InkGridSize:
        const unit = 1'f32 / LightTop.float32
        let
          at3 = [i * InkGridStep, j * InkGridStep, k * InkGridStep]
          packed = if mayBePure(at3[0], at3[1], at3[2]): light.pureShare(at3[0], at3[1], at3[2]) else: 0
          pure = packed and 511
        var plain, own: Vec
        for c in 0 .. 2:
          plain[c] = light.light[at3[c]].float32 * unit
          own[c] = light.adapted[c][at3[c]].float32 * unit
        let
          share256 = pure.float32 * (1'f32 / 256)
          # A bright yellow keeps its own hue too: under the panel's white it
          # leaned green, past what the inks mix, and went grey.
          slant = plain[1] / max(1e-6'f32, plain[0])
          yellow = share1(5 * slant - 3.5'f32) * share1(11 - 10 * slant) *
            share1(4 - 4 * plain[2] / max(1e-6'f32, plain[1])) * share1(5 * luma(plain) / bright - 3)
          color = mix(own, plain, max(share256, yellow))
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
                var room = light.faces[f].d - grey
                if room < 0: room = 0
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
          found = mix(found, towardsInk(plain, light.bands[packed shr 9].ink, black, white), share256)
        for c in 0 .. 2:
          light.grid[at] = light.numbers[max(0, min(LightTop, int(found[c] * LightTop.float32 + 0.5'f32)))]
          inc at
  dealloc(axisDots)
  light.hasGrid = true

proc work(light: ptr InkLight) =
  ## Everything but the grid, from the inks.
  var inks: array[InkMaxColors, Vec]
  for i in 0 ..< light.inkCount:
    for c in 0 .. 2: inks[i][c] = linear(light.inks[i][c].int)
  let own = cast[ptr UncheckedArray[Vec]](inks.addr)
  if light.inkCount >= 4: light.findFaces(own)
  light.mixes = light.faceCount > 0
  if not light.mixes: return
  for level in 0 .. 255:
    light.light[level] = nearest(linear(level) * LightTop.float32).int16
  # The nearest number of each light, walked up the table: no root to take.
  var level = 0
  for value in 0 .. LightTop:
    while level < 255 and light.light[level + 1].int - value <= value - light.light[level].int:
      inc level
    light.numbers[value] = level.uint8
  for i in 0 ..< light.inkCount:
    if min(inks[i][0], min(inks[i][1], inks[i][2])) >
        min(inks[light.whiteIndex][0], min(inks[light.whiteIndex][1], inks[light.whiteIndex][2])): light.whiteIndex = i
    if luma(inks[i]) < luma(inks[light.blackIndex]): light.blackIndex = i
  light.white = inks[light.whiteIndex]
  light.black = inks[light.blackIndex]
  light.bright = int(luma(light.white) * LightTop.float32)
  for channel in 0 .. 2:
    let solids = light.solids[channel].addr
    for v in 0 .. 255:
      let number = light.light[v].float32
      light.adapted[channel][v] = nearest(min(LightTop.float32,
        number * (1 + (light.white[channel] / luma(light.white) - 1) * paperShare(number / LightTop.float32)))).int16
      if v < 2: solids[v] = SolidBlack
      if v > 253: solids[v] = SolidWhite
      for i in 0 ..< light.inkCount:
        if abs(light.inks[i][channel].int - v) <= 1: solids[v] = solids[v] or (1'u16 shl i)
  light.findBands(own)

var
  ditherWarm {.threadvar.}: bool
  inkLightKept {.threadvar.}: ptr InkLight

proc setDitherWarm*(warm: bool) =
  ## Which of the two dithers this thread's pictures get (FrameOS Warm, or
  ## FrameOS Neutral). A driver library has its own copy (frameos/driver_abi).
  ditherWarm = warm

proc ditherIsWarm*(): bool = ditherWarm

proc inkLightFor*(palette: seq[(int, int, int)], grid = true): ptr InkLight =
  ## The palette's tables, kept on this thread for the next picture: a panel
  ## dithers to one palette. The automatic fit asks without the grid, which
  ## only the dither reads, and its palette has no hole in it: the same
  ## tables. Nil where the picture is dithered over the numbers.
  if not ditherWarm: return
  var
    inks: array[InkMaxColors, array[3, uint8]]
    count = 0
    hole = high(int)
  for i, color in palette:
    if not color.isInk:
      if hole < high(int): return
      hole = i
    elif count == InkMaxColors: return
    else:
      inks[count] = [color[0].uint8, color[1].uint8, color[2].uint8]
      inc count
  if inkLightKept.isNil: inkLightKept = create(InkLight)
  let light = inkLightKept
  if light.inkCount != count or light.inks != inks:
    zeroMem(light, sizeof(InkLight))
    light.inkCount = count
    light.inks = inks
    light.work()
  if light.mixes:
    light.hole = hole
    if grid and not light.hasGrid: light.fillGrid()
    result = light

proc numbersOf*(light: ptr InkLight): ptr UncheckedArray[uint8] =
  cast[ptr UncheckedArray[uint8]](light.numbers.addr)

proc inkRange*(light: ptr InkLight): tuple[lo, hi: float32] =
  ## The light of the darkest ink and of the brightest.
  result = (1'f32, 0'f32)
  for i in 0 ..< light.inkCount:
    let y = luma([linear(light.inks[i][0].int), linear(light.inks[i][1].int), linear(light.inks[i][2].int)])
    result = (min(result.lo, y), max(result.hi, y))

proc levelOf*(light: ptr InkLight, number: int): int =
  ## The light of a palette's number on the rows; its hole is as far as white.
  if number in 0 .. 255: light.light[number].int else: LightTop

proc rowIntoLight*(light: ptr InkLight, row: ptr UncheckedArray[int16], width: int) {.gcsafe, raises: [], hotLoop.} =
  ## A row of sRGB numbers, 3 a pixel, made what the dither works on, before
  ## any error reaches it. Runs on either core of an ESP32: it reads the
  ## tables and allocates nothing.
  let
    faces = cast[ptr UncheckedArray[InkFace]](light.faces.addr)
    faceCount = light.faceCount
    grid = cast[ptr UncheckedArray[uint8]](light.grid.addr)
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
        if index >= light.hole: inc index
        lastR = int16(SolidInk + index)
        lastG = 0
        lastB = 0
        row[x * 3 + 0] = lastR
        row[x * 3 + 1] = lastG
        row[x * 3 + 2] = lastB
        continue
      lastR = light.adapted[0][r]
      lastG = light.adapted[1][g]
      lastB = light.adapted[2][b]
      # A pure color aims at an ink, not at the ink's place under the panel's white.
      let pure = if mayBePure(r, g, b): light.pureShare(r, g, b) and 511 else: 0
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
