import std/random
import pixie

# A path of lines along the axes on whole pixels (a square box, a border
# ring) is filled without the rasterizer (paths.nim fillWholePixels): every
# pixel it covers wholly, through the store the rasterizer uses at full
# coverage. Each one here is checked against the same shape drawn the
# rasterizer's way (a straight cubic in it, which only that way takes), in
# every pixel format, both winding rules, opaque and translucent, normal and
# overwrite, moved and scaled.

proc rectPath(x, y, w, h: float32, clockwise = true, slow = false): Path =
  result = newPath()
  if slow:
    # The same rectangle, its top side a straight cubic.
    result.moveTo(x, y)
    result.bezierCurveTo(x + w / 3, y, x + w * 2 / 3, y, x + w, y)
    if clockwise:
      result.lineTo(x + w, y + h)
      result.lineTo(x, y + h)
    else:
      discard
    result.closePath()
    if not clockwise:
      # (only clockwise is drawn the slow way here)
      discard
  else:
    result.rect(x, y, w, h, clockwise)

proc ring(x, y, w, h, t: float32, slow: bool): Path =
  result = rectPath(x, y, w, h, true, slow)
  let inner = newPath()
  inner.rect(x + t, y + t, w - 2 * t, h - 2 * t, clockwise = false)
  result.addPath(inner)

proc img(format: PixelFormat, w, h: int): Image =
  result =
    case format
    of pfRgbx: newImage(w, h)
    of pfRgb565: newImage565(w, h)
    of pfGray8: newImageGray8(w, h)
    of pfGray4: newImageGray4(w, h)
  result.ditherStores = format == pfRgb565
  # Something under it, so a translucent fill blends over pixels that differ.
  for y in 0 ..< h:
    for x in 0 ..< w:
      result[x, y] = rgba(uint8(x * 7), uint8(y * 5), uint8((x + y) * 3), 255)

randomize(1221)
var checked = 0
for format in [pfRgbx, pfRgb565, pfGray8, pfGray4]:
  for trial in 0 ..< 300:
    let
      x = float32(rand(-10 .. 50))
      y = float32(rand(-10 .. 50))
      w = float32(rand(1 .. 40))
      h = float32(rand(1 .. 40))
      t = float32(rand(1 .. 6))
      shifted = vec2(float32(rand(-5 .. 5)), float32(rand(-5 .. 5)))
      scaled = rand(0 .. 3) == 0
      m = translate(shifted) * (if scaled: scale(vec2(2, 2)) else: mat3())
      color = rgba(uint8(rand(255)), uint8(rand(255)), uint8(rand(255)), uint8(if rand(1) == 0: 255 else: rand(255)))
      blend = if rand(4) == 0: OverwriteBlend else: NormalBlend
      rule = if rand(1) == 0: NonZero else: EvenOdd
      ringed = rand(1) == 0 and w > 2 * t and h > 2 * t
      fast = if ringed: ring(x, y, w, h, t, false) else: rectPath(x, y, w, h)
      slow = if ringed: ring(x, y, w, h, t, true) else: rectPath(x, y, w, h, slow = true)
    var paint = newPaint(SolidPaint)
    paint.color = color.color
    paint.blendMode = blend
    let (a, b) = (img(format, 64, 64), img(format, 64, 64))
    a.fillPath(fast, paint, m, rule)
    b.fillPath(slow, paint, m, rule)
    for py in 0 ..< 64:
      for px in 0 ..< 64:
        doAssert a[px, py] == b[px, py], $format & " trial " & $trial & " at " & $px & "," & $py &
          ": " & $a[px, py] & " against " & $b[px, py] & " (ring " & $ringed & ", " & $rule & ", " & $blend & ")"
    inc checked
# Boxes across whole rows (filled as one run where the image is contiguous):
# opaque and translucent, normal and overwrite, on an image and on a view of
# one, which is not contiguous, with its owner's pixels beside it untouched.
for format in [pfRgbx, pfRgb565, pfGray8, pfGray4]:
  for trial in 0 ..< 40:
    let
      y = float32(rand(-10 .. 50))
      h = float32(rand(1 .. 40))
      color = rgba(uint8(rand(255)), uint8(rand(255)), uint8(rand(255)), uint8(if rand(1) == 0: 255 else: rand(255)))
      blend = if rand(2) == 0: OverwriteBlend else: NormalBlend
      onView = rand(1) == 0
    var paint = newPaint(SolidPaint)
    paint.color = color.color
    paint.blendMode = blend
    let (ownerA, ownerB) = (img(format, 80, 64), img(format, 80, 64))
    let
      a = if onView: ownerA.view(8, 0, 64, 64) else: ownerA
      b = if onView: ownerB.view(8, 0, 64, 64) else: ownerB
      wide = float32(if onView: 64 else: 80)
    a.fillPath(rectPath(float32(-rand(0 .. 6)), y, wide + 12, h), paint, mat3(), NonZero)
    b.fillPath(rectPath(-6, y, wide + 12, h, slow = true), paint, mat3(), NonZero)
    for py in 0 ..< 64:
      for px in 0 ..< 80:
        doAssert ownerA[px, py] == ownerB[px, py], $format & " row box " & $trial & " at " & $px & "," & $py &
          ": " & $ownerA[px, py] & " against " & $ownerB[px, py] & " (view " & $onView & ", " & $blend & ")"
    inc checked
echo "fill whole pixels ok: ", checked, " shapes"
