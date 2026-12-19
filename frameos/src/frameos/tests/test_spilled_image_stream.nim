# Spilled downloads (HTTP bodies too large for PSRAM, written to SD/SPIFFS)
# must decode by streaming from the file — never by buffering the body back
# into memory. This pins the pixie API the embedded decodeSpilledImageInto
# path relies on, using the exact source-proc type it passes (JpegSourceProc,
# an alias of ImageSourceProc shared by every file-streaming branch).
#
# decodeSpilledImageInto guards each branch with `when compiles(...)`, so a
# renamed or re-typed pixie proc would not fail the build — it would silently
# turn that format back into "no file-backed streaming decoder" at runtime.
# These tests are what catches that.
import std/[os, strutils, unittest]
import pixie
import pixie/fileformats/bmp as pixie_bmp
import pixie/fileformats/jpeg as pixie_jpeg
import pixie/fileformats/png as pixie_png
import pixie/fileformats/ppm as pixie_ppm
import pixie/fileformats/webp as pixie_webp

proc fileSource(file: File): JpegSourceProc =
  # Mirrors fileJpegSource in utils/image.nim (private there)
  result = proc(dst: pointer, maxBytes: int): int =
    try:
      file.readBuffer(dst, maxBytes)
    except IOError, OSError:
      0

let source = newImage(320, 480)
for y in 0 ..< source.height:
  for x in 0 ..< source.width:
    source.unsafe[x, y] = rgbx(
      uint8((x * 3) mod 256), uint8((y * 5) mod 256),
      uint8((x + y) mod 256), 255)

suite "spilled PNG file-backed streaming decode":
  let encoded = encodePng(source)
  let path = getTempDir() / "frameos_test_spilled.png"
  writeFile(path, encoded)
  defer: removeFile(path)

  test "streams from a file source, pixel-identical to buffered decode":
    for fit in [fitCover, fitContain, fitStretch]:
      let expected = newImage(120, 90)
      var buffered = encoded
      discard decodeImageScaledInto(buffered, expected, fit)

      var file: File
      check file.open(path)
      let target = newImage(120, 90)
      # JpegSourceProc must satisfy the PNG source parameter: this is the
      # call shape decodeSpilledImageInto makes under `when compiles`, so a
      # type mismatch here means the device branch silently compiles out.
      decodePngStreamScaledInto(fileSource(file), encoded.len, target, fit)
      file.close()

      for i in 0 ..< target.dataLen:
        check target.data[i] == expected.data[i]

  test "truncated spill files fail with a catchable error":
    let truncatedPath = getTempDir() / "frameos_test_spilled_truncated.png"
    writeFile(truncatedPath, encoded[0 ..< encoded.len div 2])
    defer: removeFile(truncatedPath)
    var file: File
    check file.open(truncatedPath)
    defer: file.close()
    let target = newImage(64, 48)
    expect PixieError:
      decodePngStreamScaledInto(fileSource(file), encoded.len, target, fitCover)

suite "spilled BMP file-backed streaming decode":
  # Bottom-up rows, the layout every encoder in the wild writes: the streaming
  # engine walks them in file order and maps them to descending target rows.
  let encoded = encodeBmp(source)
  let path = getTempDir() / "frameos_test_spilled.bmp"
  writeFile(path, encoded)
  defer: removeFile(path)

  test "streams from a file source, pixel-identical to buffered decode":
    for fit in [fitCover, fitContain, fitStretch]:
      let expected = newImage(120, 90)
      var buffered = encoded
      decodeBmpScaledInto(buffered, expected, fit)

      var file: File
      check file.open(path)
      let target = newImage(120, 90)
      decodeBmpStreamScaledInto(fileSource(file), encoded.len, target, fit)
      file.close()

      for i in 0 ..< target.dataLen:
        check target.data[i] == expected.data[i]

  test "an RLE bitmap streams from a file source too":
    # BI_RLE8, as Winamp's own skin and many old Windows bitmaps are: its rows
    # have no fixed size, so the stream is read on a block at a time.
    let rlePath = currentSourcePath().parentDir / ".." / ".." / ".." /
      "pixie" / "tests" / "fileformats" / "bmp" / "rle8.bmp"
    let rle = readFile(rlePath)
    for fit in [fitCover, fitContain, fitStretch]:
      let expected = newImage(50, 31)
      var buffered = rle
      decodeBmpScaledInto(buffered, expected, fit)

      var file: File
      check file.open(rlePath)
      let target = newImage(50, 31)
      decodeBmpStreamScaledInto(fileSource(file), rle.len, target, fit)
      file.close()

      check target.pixelsEqual(expected)

  test "truncated spill files fail with a catchable error":
    let truncatedPath = getTempDir() / "frameos_test_spilled_truncated.bmp"
    writeFile(truncatedPath, encoded[0 ..< encoded.len div 2])
    defer: removeFile(truncatedPath)
    var file: File
    check file.open(truncatedPath)
    defer: file.close()
    let target = newImage(64, 48)
    expect PixieError:
      decodeBmpStreamScaledInto(fileSource(file), encoded.len, target, fitCover)

suite "spilled PPM file-backed streaming decode":
  let encoded = encodePpm(source)
  let path = getTempDir() / "frameos_test_spilled.ppm"
  writeFile(path, encoded)
  defer: removeFile(path)

  test "streams from a file source, matching the shared box sampler":
    # PPM has no buffered scaled decoder to compare against (decodeImageScaled
    # would fall back to decode-then-resize, which interpolates), so the
    # reference is the full decode folded through the same RowBoxSampler the
    # streaming engine uses. Pixels outside the fitted rect stay untouched
    # by contract — both images start zeroed, so a whole-buffer comparison
    # still pins that.
    let full = decodePpm(encoded)
    for fit in [fitCover, fitContain, fitStretch]:
      let expected = newImage(120, 90)
      var rowRgbx = newSeq[ColorRGBX](full.width)
      var sampler = initRowBoxSampler(full.width, full.height,
        expected.width, expected.height, fit)
      for y in 0 ..< full.height:
        if not sampler.wantsRow(y):
          continue
        for x in 0 ..< full.width:
          rowRgbx[x] = full.unsafe[x, y]
        sampler.feedRow(expected, y, rowRgbx)
      sampler.finish(expected)

      var file: File
      check file.open(path)
      let target = newImage(120, 90)
      decodePpmStreamScaledInto(fileSource(file), encoded.len, target, fit)
      file.close()

      for i in 0 ..< target.dataLen:
        check target.data[i] == expected.data[i]

suite "spilled WEBP file-backed streaming decode":
  # pixie cannot encode WebP, so the sources are checked-in fixtures — one
  # plain lossy, one lossy with a losslessly-compressed alpha plane, the two
  # halves of the format a gallery is likely to serve.
  for fixture in ["lossy.webp", "lossy-alpha.webp"]:
    let encoded = readFile("src/frameos/tests/fixtures" / fixture)
    let path = getTempDir() / ("frameos_test_spilled_" & fixture)
    writeFile(path, encoded)
    defer: removeFile(path)

    test "streams " & fixture & " from a file source, pixel-identical to buffered decode":
      for fit in [fitCover, fitContain, fitStretch]:
        let expected = newImage(120, 90)
        var buffered = encoded
        discard decodeImageScaledInto(buffered, expected, fit)

        var file: File
        check file.open(path)
        # The call shape decodeSpilledImageInto makes under `when compiles`:
        # a JpegSourceProc satisfying the WebP source parameter. A re-typed
        # pixie proc would silently compile the device branch out; this is
        # what catches that.
        let target = newImage(120, 90)
        decodeWebpStreamScaledInto(fileSource(file), encoded.len, target, fit)
        file.close()

        for i in 0 ..< target.dataLen:
          check target.data[i] == expected.data[i]

    test "truncated " & fixture & " spill fails with a catchable error":
      let truncatedPath = getTempDir() / ("frameos_test_spilled_truncated_" & fixture)
      writeFile(truncatedPath, encoded[0 ..< encoded.len div 2])
      defer: removeFile(truncatedPath)
      var file: File
      check file.open(truncatedPath)
      defer: file.close()
      let target = newImage(64, 48)
      expect PixieError:
        decodeWebpStreamScaledInto(fileSource(file), encoded.len, target, fitCover)

suite "spilled progressive JPEG file-backed streaming decode":
  # A progressive JPEG's coefficients used to have to be resident whole, so a
  # spilled one (too big for PSRAM) was an error frame. The decoder now reads
  # it in strips, a pass over the file per strip, through the rewind the
  # file source hands it; a source that cannot rewind (the socket) is told
  # so, catchably and not as a budget refusal, so its caller buffers instead.
  const fixture = currentSourcePath().parentDir / "fixtures" / "progressive-480x720.jpg"
  let encoded = readFile(fixture)
  doAssert decodeJpegInfo(encoded).progressive

  test "reads the file once per strip and lands on the buffered pixels":
    setJpegStripMcuRows(3) # 45 MCU rows: fifteen strips, a rewind each
    defer: setJpegStripMcuRows(0)
    for fit in [fitCover, fitContain, fitStretch]:
      let expected = newImage(120, 90)
      var buffered = encoded
      decodeJpegScaledInto(buffered, expected, fit)

      var file: File
      check file.open(fixture)
      var rewinds = 0
      let rewind = proc(): bool {.gcsafe, raises: [].} =
        try:
          file.setFilePos(0)
          inc rewinds
          true
        except IOError, OSError:
          false
      let target = newImage(120, 90)
      decodeJpegStreamScaledInto(fileSource(file), encoded.len, target, fit, rewind)
      file.close()
      check rewinds == 14

      for i in 0 ..< target.dataLen:
        check target.data[i] == expected.data[i]

  test "a source that cannot rewind is refused, not as a budget refusal":
    setJpegStripMcuRows(3)
    defer: setJpegStripMcuRows(0)
    var file: File
    check file.open(fixture)
    defer: file.close()
    let target = newImage(120, 90)
    try:
      decodeJpegStreamScaledInto(fileSource(file), encoded.len, target, fitCover)
      check false
    except PixieError as e:
      check "cannot be decoded from a stream" in e.msg
      check "memory budget" notin e.msg

  test "held whole, a stream needs no rewind":
    let expected = newImage(120, 90)
    var buffered = encoded
    decodeJpegScaledInto(buffered, expected, fitCover)
    var file: File
    check file.open(fixture)
    defer: file.close()
    let target = newImage(120, 90)
    decodeJpegStreamScaledInto(fileSource(file), encoded.len, target, fitCover)
    for i in 0 ..< target.dataLen:
      check target.data[i] == expected.data[i]
