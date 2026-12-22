import std/[unittest, sequtils]
import ../panel_damage

proc canvas(width, height: int; value: uint8 = 255): seq[uint8] =
  result = newSeq[uint8](width * height)
  for i in 0 ..< result.len:
    result[i] = value

template pixels(data: seq[uint8]): untyped =
  cast[ptr UncheckedArray[uint8]](data[0].unsafeAddr)

template packed(data: seq[uint8]): untyped =
  cast[ptr UncheckedArray[uint8]](data[0].addr)

proc bit(buf: seq[uint8]; rowBytes, px, py: int): bool =
  (buf[py * rowBytes + (px shr 3)] and (0x80'u8 shr (px and 7))) != 0

proc runsOf(current, previous: seq[uint8]; width, height: int): tuple[runs: seq[ChangedRun], area: int] =
  result.runs = newSeq[ChangedRun](MaxRuns)
  var count = 0
  result.area = changedRuns(pixels(current), pixels(previous), width, height,
    cast[ptr UncheckedArray[ChangedRun]](result.runs[0].addr), count)
  result.runs.setLen(count)

proc run(y, left, right: int): ChangedRun = (y.uint16, left.uint16, right.uint16)

proc packRuns1bpp(gray: ptr UncheckedArray[uint8]; width, height: int; buf: ptr UncheckedArray[uint8];
    rowBytes: int; runs: openArray[ChangedRun]; rotate: int) =
  var errors = newSeq[int32](2 * (width + 2))
  panel_damage.packRuns1bpp(gray, width, height, buf, rowBytes, runs, rotate,
    cast[ptr UncheckedArray[int32]](errors[0].addr))

suite "changedRuns":
  test "identical canvases have nothing changed":
    let a = canvas(16, 8)
    let found = runsOf(a, a, 16, 8)
    check found.area == 0
    check found.runs.len == 0

  test "a run is bounded by what changed":
    let a = canvas(64, 4)
    var b = canvas(64, 4)
    b[1 * 64 + 5] = 0
    b[2 * 64 + 9] = 0
    b[2 * 64 + 12] = 0
    let found = runsOf(b, a, 64, 4)
    check found.runs == @[run(1, 5, 6), run(2, 9, 13)]
    check found.area == 5

  test "the last pixel of a row counts":
    let a = canvas(16, 2)
    var b = canvas(16, 2)
    b[16 + 15] = 0
    check runsOf(b, a, 16, 2).runs == @[run(1, 15, 16)]

  test "changes far apart on a row are separate runs":
    let a = canvas(100, 1)
    var b = canvas(100, 1)
    b[10] = 0
    b[90] = 0
    check runsOf(b, a, 100, 1).runs == @[run(0, 10, 11), run(0, 90, 91)]

  test "changes close together are one run":
    let a = canvas(100, 1)
    var b = canvas(100, 1)
    b[10] = 0
    b[20] = 0
    check runsOf(b, a, 100, 1).runs == @[run(0, 10, 21)]

  test "a crosshair that moved costs its pixels, not what is between its lines":
    let a = canvas(100, 100)
    var b = canvas(100, 100)
    for y in 0 ..< 100:
      b[y * 100 + 10] = 0
      b[y * 100 + 90] = 0
    check runsOf(b, a, 100, 100).area == 200

  test "too scattered a change is reported as the whole canvas":
    let a = canvas(800, 480)
    var b = canvas(800, 480)
    for y in 0 ..< 480:
      for x in countup(0, 799, 40):
        b[y * 800 + x] = 0
    check runsOf(b, a, 800, 480).area == 800 * 480

suite "packRuns1bpp":
  test "writes only the bits of the runs":
    let gray = canvas(16, 4, 0)
    var buf = newSeq[uint8](2 * 4)
    for i in 0 ..< buf.len:
      buf[i] = 0xFF
    packRuns1bpp(pixels(gray), 16, 4, packed(buf), 2, [run(1, 4, 8), run(2, 4, 8)], 0)
    check buf == @[0xFF'u8, 0xFF, 0xF0, 0xFF, 0xF0, 0xFF, 0xFF, 0xFF]

  test "two runs on a row":
    let gray = canvas(16, 1, 0)
    var buf = newSeq[uint8](2)
    buf[0] = 0xFF
    buf[1] = 0xFF
    packRuns1bpp(pixels(gray), 16, 1, packed(buf), 2, [run(0, 0, 2), run(0, 14, 16)], 0)
    check buf == @[0x3F'u8, 0xFC]

  test "sets white over black":
    let gray = canvas(8, 1, 255)
    var buf = newSeq[uint8](1)
    packRuns1bpp(pixels(gray), 8, 1, packed(buf), 1, [run(0, 0, 3)], 0)
    check buf[0] == 0xE0'u8

  test "lands where the frame's rotation puts it":
    # A 2x4 canvas on a 4x2 panel rotated 270: (x, y) lands at (y, srcW - 1 - x).
    let gray = canvas(2, 4, 255)
    var buf = newSeq[uint8](2)
    packRuns1bpp(pixels(gray), 2, 4, packed(buf), 1, [run(0, 0, 1)], 270)
    check bit(buf, 1, 0, 1)
    check not bit(buf, 1, 0, 0)

  test "a mid grey comes out dithered":
    let gray = canvas(8, 8, 128)
    var buf = newSeq[uint8](8)
    var runs: seq[ChangedRun]
    for y in 0 ..< 8:
      runs.add run(y, 0, 8)
    packRuns1bpp(pixels(gray), 8, 8, packed(buf), 1, runs, 0)
    var white = 0
    for py in 0 ..< 8:
      for px in 0 ..< 8:
        if bit(buf, 1, px, py): inc white
    check white in 28 .. 36

  test "no error crosses an unchanged row":
    # Dithered alone, the third row starts from no error, whatever is above.
    let gray = canvas(8, 3, 128)
    var together = newSeq[uint8](3)
    packRuns1bpp(pixels(gray), 8, 3, packed(together), 1, [run(0, 0, 8), run(2, 0, 8)], 0)
    var alone = newSeq[uint8](3)
    packRuns1bpp(pixels(gray), 8, 3, packed(alone), 1, [run(2, 0, 8)], 0)
    check together[2] == alone[2]

suite "rotateBits1bpp":
  test "a frame dithered upright and turned is the frame dithered onto the panel":
    # Uneven sizes (the last byte of a row partly padding), and whole bytes
    # (the eight-by-eight path).
    for (w, h) in [(21, 13), (24, 16), (48, 40)]:
      var gray = newSeq[uint8](w * h)
      for y in 0 ..< h:
        for x in 0 ..< w:
          gray[y * w + x] = uint8((x * 37 + y * 91 + (x * y) mod 23) mod 256)
      let g = cast[ptr UncheckedArray[uint8]](gray[0].addr)
      var rows: seq[ChangedRun]
      for y in 0 ..< h:
        rows.add run(y, 0, w)
      for rotate in [0, 90, 180, 270]:
        let (pw, ph) = if rotate == 90 or rotate == 270: (h, w) else: (w, h)
        let rowBytes = (pw + 7) div 8
        var direct = newSeq[uint8](rowBytes * ph)
        packRuns1bpp(g, w, h, cast[ptr UncheckedArray[uint8]](direct[0].addr), rowBytes, rows, rotate)
        var natural = newSeq[uint8](((w + 7) div 8) * h)
        packRuns1bpp(g, w, h, cast[ptr UncheckedArray[uint8]](natural[0].addr), (w + 7) div 8, rows, 0)
        var turned = newSeq[uint8](rowBytes * ph)
        rotateBits1bpp(cast[ptr UncheckedArray[uint8]](natural[0].addr), w, h,
          cast[ptr UncheckedArray[uint8]](turned[0].addr), rowBytes, rotate)
        # Padding bits past the panel's width are not pixels.
        for py in 0 ..< ph:
          for px in 0 ..< pw:
            let mask = 0x80'u8 shr (px and 7)
            check (direct[py * rowBytes + px shr 3] and mask) == (turned[py * rowBytes + px shr 3] and mask)

proc packRuns2bpp(gray: ptr UncheckedArray[uint8]; width, height: int; buf: ptr UncheckedArray[uint8];
    rowBytes: int; runs: openArray[ChangedRun]; rotate: int) =
  var errors = newSeq[int32](2 * (width + 2))
  panel_damage.packRuns2bpp(gray, width, height, buf, rowBytes, runs, rotate,
    cast[ptr UncheckedArray[int32]](errors[0].addr))

proc level(buf: seq[uint8]; rowBytes, px, py: int): int =
  int((buf[py * rowBytes + (px shr 2)] shr (6 - 2 * (px and 3))) and 3)

suite "packRuns2bpp":
  test "the four levels, nearest":
    var gray = newSeq[uint8](8)
    for i, v in [0'u8, 40, 50, 120, 140, 200, 220, 255]:
      gray[i] = v
    var buf = newSeq[uint8](2)
    # One pixel a run: no error carried to the next.
    var runs: seq[ChangedRun]
    for x in 0 ..< 8:
      runs.add run(0, x, x + 1)
    packRuns2bpp(pixels(gray), 8, 1, packed(buf), 2, runs, 0)
    check (0 ..< 8).toSeq.mapIt(level(buf, 2, it, 0)) == @[0, 0, 1, 1, 2, 2, 3, 3]

  test "writes only the pixels of the runs":
    let gray = canvas(8, 2, 0)
    var buf = @[0xFF'u8, 0xFF, 0xFF, 0xFF]
    packRuns2bpp(pixels(gray), 8, 2, packed(buf), 2, [run(1, 2, 5)], 0)
    # Row 1: pixels 0 and 1 white, 2 and 3 black; 4 black, 5 to 7 white.
    check buf == @[0xFF'u8, 0xFF, 0xF0, 0x3F]

  test "a whole upright row is the same as pixel by pixel":
    var gray = newSeq[uint8](16 * 4)
    for i in 0 ..< gray.len:
      gray[i] = uint8((i * 53) mod 256)
    var rows: seq[ChangedRun]
    for y in 0 ..< 4:
      rows.add run(y, 0, 16)
    var whole = newSeq[uint8](4 * 4)
    packRuns2bpp(pixels(gray), 16, 4, packed(whole), 4, rows, 0)
    # Turned 180 the same rows take the pixel by pixel path, with the same
    # error in the canvas's order: each pixel where the turn puts it.
    var slow = newSeq[uint8](4 * 4)
    packRuns2bpp(pixels(gray), 16, 4, packed(slow), 4, rows, 180)
    for y in 0 ..< 4:
      for x in 0 ..< 16:
        check level(whole, 4, x, y) == level(slow, 4, 15 - x, 3 - y)

  test "a mid grey between two levels comes out as both":
    let gray = canvas(8, 8, 128)
    var buf = newSeq[uint8](2 * 8)
    var runs: seq[ChangedRun]
    for y in 0 ..< 8:
      runs.add run(y, 0, 8)
    packRuns2bpp(pixels(gray), 8, 8, packed(buf), 2, runs, 0)
    var counts: array[4, int]
    for py in 0 ..< 8:
      for px in 0 ..< 8:
        inc counts[level(buf, 2, px, py)]
    check counts[0] == 0 and counts[3] == 0
    check counts[1] > 0 and counts[2] > 0
