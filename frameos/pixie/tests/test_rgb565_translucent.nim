## A translucent colour over a 565 canvas is the blend of every pixel,
## whichever way it is stored. A long run of one translucent colour goes
## through three tables (paths.nim Blend565); a short one, and a pixel at a
## shape's edge, through the blend itself. The same 16 bits either way, for
## every value of each channel a 565 pixel can hold against the others'.

import pixie, pixie/blends, pixie/paths, strformat

const
  W = 256
  H = 100

proc held(x, y: int): uint16 =
  ## Every green with every red and a blue (the first rows), every red and
  ## blue with a green, then a mix.
  if y < 32: uint16(y shl 11) or uint16((x and 63) shl 5) or uint16(x shr 3)
  elif y < 64: uint16((x and 31) shl 11) or uint16((x shr 2) shl 5) or uint16(y - 32)
  else: uint16(((x * 7 + y * 3) and 31) shl 11) or uint16(((x * 5 + y) and 63) shl 5) or uint16((x + y * 11) and 31)

proc canvasOf(): Image =
  result = newImage565(W, H)
  for y in 0 ..< H:
    for x in 0 ..< W:
      result.data16[result.dataIndex(x, y)] = held(x, y)

var
  colors: seq[Color]
  pixels = 0
for alpha in [1, 2, 3, 64, 127, 128, 129, 200, 253, 254]:
  colors.add color(1, 1, 1, alpha.float32 / 255)
  colors.add color(0, 0, 0, alpha.float32 / 255)
  colors.add color(0.93, 0.27, 0.27, alpha.float32 / 255)
  colors.add color(0.06, 0.72, 0.5, alpha.float32 / 255)

for c in colors:
  let rgbx = c.asRgbx()
  # Whole pixels, every row a span: 200 wide (the tables), then 5 in a
  # colour of its own (too short to make them for) and 5 in the last one's.
  for (x0, w, other) in [(20, 200, false), (3, 5, true), (3, 5, false)]:
    let canvas = canvasOf()
    if other:
      # Another colour first, so the tables are not this one's.
      let far = newPath()
      far.rect(100, 95, 100, 5)
      canvas.fillPath(far, color(0.2, 0.4, 0.6, 0.5))
    let path = newPath()
    path.rect(x0.float32, 10, w.float32, 80)
    canvas.fillPath(path, c)
    for y in 0 ..< 94:
      for x in 0 ..< W:
        let
          inside = x >= x0 and x < x0 + w and y >= 10 and y < 90
          want = if inside: rgbxToRgb565(blendNormal(rgb565ToRgbx(held(x, y)), rgbx)) else: held(x, y)
          got = canvas.data16[canvas.dataIndex(x, y)]
        doAssert got == want, &"{c} over {held(x, y)} at ({x}, {y}) of a {w} px box: {got}, the blend gives {want}"
        inc pixels
  # A rounded box, antialiased: its rows by coverage, the inside whole.
  let canvas = canvasOf()
  let path = newPath()
  path.roundedRect(20.5, 10.5, 200, 80, 12, 12, 12, 12)
  canvas.fillPath(path, c)
  for y in 24 ..< 78:
    for x in 34 ..< 208:
      let
        want = rgbxToRgb565(blendNormal(rgb565ToRgbx(held(x, y)), rgbx))
        got = canvas.data16[canvas.dataIndex(x, y)]
      doAssert got == want, &"{c} over {held(x, y)} at ({x}, {y}) inside a rounded box: {got}, the blend gives {want}"
      inc pixels

# A shape drawn from its kept coverage (the coverage cache: a shared path's
# second draw and every one after): the inside is one span blended, the edges
# by their coverage. Every pixel is what the same shape filled without the
# cache gives it, at a whole offset and a part of one, run in and out of the
# canvas on every side.
var masked = 0
for c in colors:
  for (dx, dy) in [(0'f32, 0'f32), (0.25'f32, 0.5'f32), (-150'f32, -30'f32), (120.75'f32, 55.5'f32)]:
    let shape = newPath()
    shape.roundedRect(20, 10, 200, 80, 12, 12, 12, 12)
    shape.share()
    let
      at = translate(vec2(dx, dy))
      paint = newPaint(SolidPaint)
    paint.color = c
    coverageCacheBudget = 0
    let plain = canvasOf()
    plain.fillPath(shape, paint, at)
    coverageCacheBudget = 1024 * 1024
    clearCoverageCache()
    coverageCacheHits = 0
    var kept: Image
    for draw in 1 .. 3: # the first sight is filled, the second makes the mask, the third is a hit
      kept = canvasOf()
      kept.fillPath(shape, paint, at)
    doAssert coverageCacheHits == 1, &"the third draw of {c} is from the kept mask: {coverageCacheHits} hits"
    for y in 0 ..< H:
      for x in 0 ..< W:
        let
          got = kept.data16[kept.dataIndex(x, y)]
          want = plain.data16[plain.dataIndex(x, y)]
          # A mask is made at the offset's part of a pixel with the whole
          # pixels taken off, so an edge pixel's coverage can be a step off
          # (test_coverage_cache.nim). Inside, it is the blend to the bit.
          # These rows are whole from one side of the shape to the other.
          inside = x.float32 >= 21 + dx and x.float32 < 219 + dx and y.float32 >= 24 + dy and y.float32 < 76 + dy
        if inside:
          doAssert got == want and got == rgbxToRgb565(blendNormal(rgb565ToRgbx(held(x, y)), c.asRgbx())),
            &"{c} from its mask at ({x}, {y}), moved ({dx}, {dy}): {got}, filled {want}"
          inc masked
        else:
          # One step of a 565 channel (two of green's six bits).
          doAssert abs((got shr 11).int - (want shr 11).int) <= 1 and
            abs(((got shr 5) and 63).int - ((want shr 5) and 63).int) <= 2 and
            abs((got and 31).int - (want and 31).int) <= 1,
            &"{c} from its mask at ({x}, {y}), moved ({dx}, {dy}): {got}, filled {want}"
    coverageCacheBudget = 0
    clearCoverageCache()

echo &"test_rgb565_translucent ok: {colors.len} colours, {pixels} pixels, {masked} from a kept mask"
