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
## White is the white ink and black the black one, solid.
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
  InkPaperNeutral* {.booldefine: "frameosPaperNeutral".} = false
    ## What grey is: a true grey, or (with -d:frameosPaperNeutral, to compare
    ## the two on a panel) the grey of the panel's own white, which on a
    ## Spectra 6 is a little cyan.
  LightTop* = 4095
  LightSlack = 1024 ## how far past black and white a row's error may carry a pixel
  InkGridStep = 15
  InkGridSize = 18 ## 255 / InkGridStep + 1
  InkMaxColors = 16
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

type
  Vec = array[3, float32]
  InkFace = object
    n: Vec        ## outward, of length 1
    d: float32
    ni: array[3, int32]
    di: int32     ## the same in integers: n·c > d is past the face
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

proc okLightnessChroma(c: Vec): (float32, float32) =
  let
    l = cbrt(max(0'f32, 0.4122215'f32 * c[0] + 0.5363325'f32 * c[1] + 0.0514460'f32 * c[2]))
    m = cbrt(max(0'f32, 0.2119035'f32 * c[0] + 0.6806995'f32 * c[1] + 0.1073970'f32 * c[2]))
    s = cbrt(max(0'f32, 0.0883025'f32 * c[0] + 0.2817188'f32 * c[1] + 0.6299787'f32 * c[2]))
    a = 1.9779985'f32 * l - 2.4285922'f32 * m + 0.4505937'f32 * s
    b = 0.0259040'f32 * l + 0.7827718'f32 * m - 0.8086758'f32 * s
  (0.2104543'f32 * l + 0.7936178'f32 * m - 0.0040720'f32 * s, sqrt(a * a + b * b))

proc fillGrid(light: var InkLight, inks: seq[Vec]) {.hotLoop.} =
  ## What every 15th level of each channel becomes. A color the inks can mix
  ## is itself.
  var white, black = inks[0]
  for ink in inks:
    if min(ink[0], min(ink[1], ink[2])) > min(white[0], min(white[1], white[2])): white = ink
    if luma(ink) < luma(black): black = ink
  let (dark, bright) = (luma(black), luma(white))
  var neutral: Vec = [1'f32, 1, 1]
  if InkPaperNeutral:
    for c in 0 .. 2: neutral[c] = white[c] / bright
  proc greyAt(faces: seq[InkFace], y: float32): Vec =
    ## The grey of a brightness, as near as the inks have it: at the ends it
    ## is the black ink and the white one.
    let mixed = mix(black, white, (y - dark) / max(1e-6'f32, bright - dark))
    var grey: Vec
    for c in 0 .. 2: grey[c] = neutral[c] * y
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
  {.push boundChecks: off, overflowChecks: off, rangeChecks: off.}
  var at = 0
  for i in 0 ..< InkGridSize:
    for j in 0 ..< InkGridSize:
      for k in 0 ..< InkGridSize:
        let color: Vec = [
          light.adapted[0][i * InkGridStep].float32 * (1'f32 / LightTop.float32),
          light.adapted[1][j * InkGridStep].float32 * (1'f32 / LightTop.float32),
          light.adapted[2][k * InkGridStep].float32 * (1'f32 / LightTop.float32)]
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
            (lightness, chroma) = okLightnessChroma(color)
            # The cube root of `first`: both scale with it.
            root = if y > bright: cbrt(first) else: 1'f32
          var best = Inf.float32
          for step in 0 ..< InkDarkSteps:
            let
              left = 1'f32 - step.float32 * (1'f32 / InkDarkSteps.float32)
              share = first * left * left * left # a sixteenth of the lightness less a step
              stepY = y * share
              lostLight = lightness * root * (1'f32 - left)
              costLight = InkLightWeight * lostLight * lostLight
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
        for c in 0 .. 2:
          light.grid[at] = light.numbers[max(0, min(LightTop, int(found[c] * LightTop.float32 + 0.5'f32)))]
          inc at
  {.pop.}

proc initInkLight*(palette: seq[(int, int, int)]): InkLight =
  result.palette = palette
  var inks: seq[Vec]
  for color in palette:
    if color.isInk:
      let ink = lightOf(color)
      inks.add([ink.r, ink.g, ink.b])
  if inks.len in 4 .. InkMaxColors:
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
  if InkPaperNeutral:
    var white = inks[0]
    for ink in inks:
      if min(ink[0], min(ink[1], ink[2])) > min(white[0], min(white[1], white[2])): white = ink
    for channel in 0 .. 2:
      for v in 0 .. 255:
        result.adapted[channel][v] = int16(min(LightTop.float32,
          round(result.light[v].float32 * white[channel] / luma(white))))
  for color in palette:
    let ink = color.isInk
    result.inkR.add(if ink: result.light[color[0]].int else: LightTop)
    result.inkG.add(if ink: result.light[color[1]].int else: LightTop)
    result.inkB.add(if ink: result.light[color[2]].int else: LightTop)
  result.fillGrid(inks)

var inkLightKept {.threadvar.}: InkLight

proc inkLightFor*(palette: seq[(int, int, int)]): ptr InkLight =
  ## The palette's tables, kept on this thread for the next picture: a panel
  ## dithers to one palette.
  if inkLightKept.palette.len == 0 or inkLightKept.palette != palette:
    inkLightKept = initInkLight(palette)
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
      lastR = light.adapted[0][r]
      lastG = light.adapted[1][g]
      lastB = light.adapted[2][b]
      var past = false
      for f in 0 ..< faceCount:
        if faces[f].ni[0] * lastR.int32 + faces[f].ni[1] * lastG.int32 +
            faces[f].ni[2] * lastB.int32 > faces[f].di:
          past = true
          break
      if past:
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
        lastR = at(0)
        lastG = at(1)
        lastB = at(2)
    row[x * 3 + 0] = lastR
    row[x * 3 + 1] = lastG
    row[x * 3 + 2] = lastB

{.pop.}
