## What is drawn into a view lands where it lands in the whole image: a
## repaint's box is a view of the canvas, drawn into with the box's corner
## taken off every place, and what it draws has to be the pixels a whole
## render draws there. Three places where it was not (found by the damage
## repaint's long run, frameos/tools/damage_fuzz.sh, 2026-12-30).

import std/math
import pixie, pixie/paths, pixie/fileformats/svg

proc worst(a, b: Image, x0, y0, w, h: int): int =
  ## The most a channel of a pixel differs in the rectangle.
  for y in y0 ..< y0 + h:
    for x in x0 ..< x0 + w:
      let (p, q) = (a[x, y], b[x, y])
      result = max(result, max(abs(p.r.int - q.r.int), max(abs(p.g.int - q.g.int), abs(p.b.int - q.b.int))))

block a_sliver_begun_left_of_the_view:
  # A turned box's slanted edge is a run of slivers a row. One that begins
  # left of the view's first column (between -1 and 0 of it) was begun at
  # column 0: `int` of a place just under zero is zero, and the column got
  # the cover of the one left of it too.
  const (W, H) = (192, 60)
  let path = newPath()
  path.rect(8, 8, 176, 20)
  let
    m = translate(vec2(96, 18)) * rotate(6'f32 * PI.float32 / 180) * translate(vec2(-96, -18))
    whole = newImage(W, H)
  whole.fill(rgba(11, 16, 32, 255))
  whole.fillPath(path, rgba(14, 165, 233, 255), m)
  for x0 in 0 ..< 40:
    let canvas = newImage(W, H)
    canvas.fill(rgba(11, 16, 32, 255))
    canvas.view(x0, 0, 60, 50).fillPath(path, rgba(14, 165, 233, 255), translate(vec2(-x0.float32, 0)) * m)
    # Two levels: an edge's cover is rounded from where the fill starts.
    doAssert worst(canvas, whole, x0, 0, 60, 50) <= 2, "a view from column " & $x0

block a_glyph_an_eighth_off_a_quarter:
  # The glyph cache draws a glyph at a quarter pixel. One an eighth off a
  # quarter (text under a scale of 1.5) was rounded away from zero: up on the
  # canvas, and down in a view that starts right of it, a quarter pixel apart.
  let typeface = readTypeface("tests/fonts/Roboto-Regular_1.ttf")
  let font = newFont(typeface)
  font.size = 18
  font.paint.color = color(1, 0.9, 0.5, 1)
  let wasBudget = glyphCacheBudget
  glyphCacheBudget = 256 * 1024
  defer: glyphCacheBudget = wasBudget
  const (W, H) = (160, 60)
  for (x, y) in [(10.125'f32, 12.125'f32), (10.375'f32, 12.625'f32), (10.625'f32, 12.375'f32)]:
    let whole = newImage(W, H)
    whole.fill(rgba(11, 16, 32, 255))
    whole.fillText(font, "Photos", translate(vec2(x, y)))
    for (x0, y0) in [(20, 0), (20, 20), (0, 20), (37, 23)]:
      let canvas = newImage(W, H)
      canvas.fill(rgba(11, 16, 32, 255))
      canvas.view(x0, y0, W - x0, H - y0).fillText(font, "Photos", translate(vec2(x - x0.float32, y - y0.float32)))
      doAssert worst(canvas, whole, x0, y0, W - x0, H - y0) == 0,
        "text at " & $x & ", " & $y & " in a view from " & $x0 & ", " & $y0
  # And an eighth but for the last bit of a float: the place is a sum, and
  # the sum through a view comes out a bit over or under the one without.
  for t in [-6.125'f32, 6.125, 0.125, -0.125, 23.375, -23.375, 1000.125, -1000.125]:
    for bit in [-1, 0, 1]:
      let near = cast[float32](cast[int32](t) + bit.int32)
      for corner in [0'f32, 2, 37, 400]:
        doAssert glyphPlace(near - corner) == glyphPlace(t) - 4 * corner.int,
          "a glyph at " & $near & " in a view from " & $corner

block a_picture_in_a_window:
  # A stretched picture's edges are rounded to the pixel. With the window's
  # corner taken off its place first, an edge on a pixel's centre (a picture
  # under a scale of 1.1) fell on one side in the canvas and on the other in
  # a window of it. drawPicture is told where the window starts instead, and
  # works the picture's place out on the canvas.
  let picture = newImage(16, 24)
  for y in 0 ..< 24:
    for x in 0 ..< 16:
      picture[x, y] = rgbx(uint8(x * 15), uint8(y * 10), uint8(255 - x * 9), 255)
  const (W, H) = (96, 96)
  for step in 0 ..< 40:
    let
      at = vec2(6 + step.float32 * 0.35, 4 + step.float32 * 0.15)
      m = translate(at) * scale(vec2(1.1, 1.1))
      box = rect(0, 0, 32, 48)
      whole = newImage(W, H)
    whole.fill(rgba(11, 16, 32, 255))
    whole.drawPicture(picture, box, rect(0, 0, -1, -1), m, 1, false, true)
    for (x0, y0, w, h) in [(30, 0, 40, 96), (0, 40, 96, 30), (41, 57, 20, 20), (7, 5, 60, 70)]:
      let canvas = newImage(W, H)
      canvas.fill(rgba(11, 16, 32, 255))
      canvas.view(x0, y0, w, h).drawPicture(picture, box, rect(0, 0, -1, -1), m, 1, false, true, x0, y0)
      doAssert worst(canvas, whole, x0, y0, w, h) == 0, "a picture at " & $at & " in a window from " & $x0 & ", " & $y0

echo "test_view_places: ok"
