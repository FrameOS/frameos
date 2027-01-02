import std/[math, random]
import pixie, pixie/blends

# A picture drawn turned or sheared is sampled a row at a time by
# smoothSamples (images.nim), which reads an RGBX or RGB565 picture's pixels
# where they lie. Every sample is held here to getRgbaSmooth at the same
# place, which reads through the accessor of every format: inside the
# picture, across its edges and outside, at whole pixels, at halves, a hair
# either side of where a weight rounds up, over runs of one colour (where
# nothing is mixed) and in a view of a larger picture.

randomize(20270102)

proc picture(format: PixelFormat, w, h: int): Image =
  result = if format == pfRgbx: newImage(w, h) else: newImage565(w, h)
  for y in 0 ..< h:
    for x in 0 ..< w:
      # Runs of one colour among the noise, and see-through pixels in RGBX.
      let flat = (x div 5 + y div 3) mod 4 == 0
      var c =
        if flat: rgba(40, 90, 200, 255)
        else: rgba(uint8(rand(255)), uint8(rand(255)), uint8(rand(255)), uint8(if rand(3) == 0: rand(255) else: 255))
      result[x, y] = c

const Fractions = [0'f32, 0.5, 0.25, 0.75, 0.001, 0.999, 1'f32 / 3, 0.5 / 255, 1.5 / 255, 100.5 / 255, 253.5 / 255,
  254.5 / 255]

proc near(v: float32): float32 =
  ## `v`, or the float just under or over it.
  case rand(3)
  of 0: cast[float32](cast[uint32](v) - (if v > 0: 1 else: 0))
  of 1: cast[float32](cast[uint32](v) + (if v > 0: 1 else: 0))
  else: v

var checked, mixedRows = 0
for format in [pfRgbx, pfRgb565]:
  let whole = picture(format, 37, 29)
  for image in [whole, whole.view(3, 2, 21, 17), picture(format, 1, 1), picture(format, 2, 9)]:
    for trial in 0 ..< 1500:
      let
        start = vec2(
          float32(rand(-6 .. image.width + 5)) + near(Fractions[rand(Fractions.high)]),
          float32(rand(-6 .. image.height + 5)) + near(Fractions[rand(Fractions.high)]))
        angle = rand(1.0) * 2 * PI
        scale = [1'f32, 1, 0.5, 2, 0.73, 1.37][rand(5)]
        step =
          case rand(4)
          of 0: vec2(1, 0)
          of 1: vec2(0, 1)
          of 2: vec2(0.5, 0)
          else: vec2(float32(cos(angle)) * scale, float32(sin(angle)) * scale)
        count = rand(1 .. 48)
      var got = newSeq[ColorRGBX](count)
      image.smoothSamples(cast[ptr UncheckedArray[ColorRGBX]](got[0].addr), count, start, step)
      var at = start
      for i in 0 ..< count:
        let want = image.getRgbaSmooth(at.x, at.y)
        if got[i] != want:
          echo "smooth samples: ", format, " ", image.width, "x", image.height, " at ", at, " (sample ", i,
            " from ", start, " by ", step, ") is ", got[i], ", getRgbaSmooth has ", want
          quit 1
        at += step
        inc checked
      inc mixedRows

# And a picture drawn turned, as a whole, still is what it was: the pixels
# of a draw through the samples, against every pixel asked of getRgbaSmooth.
block:
  let
    src = picture(pfRgbx, 40, 30)
    transform = translate(vec2(50, 40)) * rotate(0.6'f32) * translate(vec2(-20, -15))
    inverse = transform.inverse()
    canvas = newImage(100, 80)
  canvas.fill(rgba(255, 255, 255, 255))
  canvas.draw(src, transform)
  var differ = 0
  for y in 0 ..< 80:
    for x in 0 ..< 100:
      let
        at = inverse * vec2(x.float32 + 0.5, y.float32 + 0.5)
        sample = src.getRgbaSmooth(at.x - 0.5, at.y - 0.5)
        want = blendNormal(rgbx(255, 255, 255, 255), sample)
        got = canvas[x, y]
      # The draw steps along a row by adding, this asks each place afresh:
      # a weight may fall a step apart at a pixel or two.
      if abs(got.r.int - want.r.int) > 2 or abs(got.g.int - want.g.int) > 2 or abs(got.b.int - want.b.int) > 2:
        inc differ
  doAssert differ == 0, $differ & " pixels of a turned picture are not the samples'"

echo "smooth samples ok: ", checked, " samples in ", mixedRows, " rows"
