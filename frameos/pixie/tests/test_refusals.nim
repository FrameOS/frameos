import
  std/[os, sequtils, strutils],
  crunchy, pixie, zippy, pixie/decodebudget, pixie/inflatestream,
  pixie/fileformats/[bmp, jpeg, png, webp]

# What a decoder says when it refuses, and what it takes a chunk for. A
# refusal that names sizes is written by one call (failPixie's numbers), and
# what a PNG or WebP chunk is is read off its four letters as a number or by
# one walk of a list: the words and the outcomes are held here.

proc refusal(body: proc()): string =
  ## What `body` is refused with, "" when it is not.
  try:
    body()
  except PixieError as e:
    result = e.msg

proc shaped(message, before, after: string): bool =
  ## `message` is `before`, a number, `after`.
  if not message.startsWith(before) or not message.endsWith(after) or
      message.len <= before.len + after.len:
    return false
  for c in message[before.len ..< message.len - after.len]:
    if c notin {'0' .. '9'}:
      return false
  true

when compiles(failPixie("", [1'i64])):
  block:
    echo "Testing a failure's numbers and name"
    proc said(message: string, numbers: openArray[int64], name = ""): string =
      try:
        failPixie(message, numbers, name)
      except PixieError as e:
        result = e.msg
    doAssert said("@ decode of #x# needs #K of decode buffers, over the #K memory budget", [320'i64, 240, 71, 40],
      "PNG") == "PNG decode of 320x240 needs 71K of decode buffers, over the 40K memory budget"
    doAssert said("no numbers, no name", []) == "no numbers, no name"
    doAssert said("#", [0'i64]) == "0"
    doAssert said("# and #", [-1'i64, int64.high]) == "-1 and 9223372036854775807"
    doAssert said("#", [int64.low]) == "-9223372036854775808"
    # More marks than numbers: the marks left are themselves. A name is put
    # in as it is, its own marks not read again.
    doAssert said("# of # (#)", [1'i64, 2]) == "1 of 2 (#)"
    doAssert said("file @ is #K", [3'i64], "a#b@c") == "file a#b@c is 3K"
    doAssert said("@@", [], "ab") == "abab"
    doAssert said("@ none", []) == " none"

proc addBigEndian(data: var string, value: uint32) =
  for shift in countdown(24, 0, 8):
    data.add(char((value shr shift) and 255))

proc addChunk(data: var string, kind, content: string) =
  data.addBigEndian(content.len.uint32)
  data.add(kind)
  data.add(content)
  data.addBigEndian(crc32(kind & content))

proc onePixel(colorType: char, pixel: string, before: openArray[(string, string)]): string =
  ## A PNG of one pixel of `colorType`, with `before` as chunks ahead of its
  ## image data.
  result = "\x89PNG\r\n\x1a\n"
  result.addChunk("IHDR", "\0\0\0\1\0\0\0\1\x08" & colorType & "\0\0\0")
  for (kind, content) in before:
    result.addChunk(kind, content)
  result.addChunk("IDAT", compress("\0" & pixel, dataFormat = dfZlib))
  result.addChunk("IEND", "")

type Cursor = ref object
  data: string
  pos: int

proc source(c: Cursor): ImageSourceProc =
  result = proc(dst: pointer, maxBytes: int): int {.gcsafe, raises: [].} =
    let n = min(min(maxBytes, 7), c.data.len - c.pos)
    if n <= 0:
      return 0
    copyMem(dst, unsafeAddr c.data[c.pos], n)
    c.pos += n
    n

template way(answers: var seq[string], body: untyped) =
  try:
    answers.add body
  except PixieError as e:
    answers.add "refused: " & e.msg

proc everyWay(data: string): seq[string] =
  ## What each of the PNG reader's ways in says of `data`, the pixel as a
  ## color or the refusal: whole, into a target, from pieces, from a stream.
  result.way:
    $decodePng(data).convertToImage()[0, 0]
  result.way:
    let target = newImage(1, 1)
    decodePngScaledInto(data, target, fitStretch)
    $target[0, 0]
  result.way:
    let
      target = newImage(1, 1)
      bytes = cast[ptr UncheckedArray[uint8]](data.cstring)
      half = data.len div 2
    decodePngScaledInto([
      InflateSegment(data: bytes, len: half),
      InflateSegment(data: cast[ptr UncheckedArray[uint8]](bytes[half].addr), len: data.len - half)
    ], target, fitStretch)
    $target[0, 0]
  result.way:
    let target = newImage(1, 1)
    decodePngStreamScaledInto(Cursor(data: data).source(), data.len, target, fitStretch)
    $target[0, 0]

proc all(answers: seq[string], refused: string): bool =
  ## Every way in refused with `refused`.
  answers.len == 4 and answers.count("refused: " & refused) == 4

proc drew(answers: seq[string], pixel: ColorRGBX): bool =
  ## Every way in drew `pixel`.
  answers.len == 4 and answers.count($pixel) == 4

block:
  echo "Testing what a PNG chunk is taken for"
  const
    red = "\xFF\0\0"
    invalid = "Invalid PNG buffer, unable to load"
  doAssert onePixel('\2', red, []).everyWay().drew(rgbx(255, 0, 0, 255))
  # A chunk nobody knows: passed over when its first letter is small (it is
  # ancillary), refused by its name when it is not.
  doAssert onePixel('\2', red, [("teSt", "abc")]).everyWay().drew(rgbx(255, 0, 0, 255))
  doAssert onePixel('\2', red, [("tEXt", "a\0b"), ("zzzz", "")]).everyWay().drew(rgbx(255, 0, 0, 255))
  doAssert onePixel('\2', red, [("TEst", "abc")]).everyWay().all("Unrecognized PNG critical chunk TEst")
  # A known chunk's letters in another case are another chunk.
  doAssert onePixel('\2', red, [("IDAt", "abc")]).everyWay().all("Unrecognized PNG critical chunk IDAt")
  doAssert onePixel('\2', red, [("idat", "abc")]).everyWay().drew(rgbx(255, 0, 0, 255))
  doAssert onePixel('\2', red, [("PLTe", "abc")]).everyWay().all("Unrecognized PNG critical chunk PLTe")
  doAssert onePixel('\2', red, [("IHDR", "\0\0\0\1\0\0\0\1\x08\2\0\0\0")]).everyWay().all(invalid)
  # Transparency is as long as the color type says: two bytes for grey, six
  # for RGB, at most the palette for a palette, and none where there is alpha.
  doAssert onePixel('\2', red, [("tRNS", "\0\xFF\0\0\0\0")]).everyWay().drew(rgbx(0, 0, 0, 0))
  doAssert onePixel('\2', red, [("tRNS", "\0\1\0\0\0\0")]).everyWay().drew(rgbx(255, 0, 0, 255))
  doAssert onePixel('\2', red, [("tRNS", "\0\xFF\0\0\0")]).everyWay().all(invalid)
  doAssert onePixel('\2', red, [("tRNS", "\0\xFF")]).everyWay().all(invalid)
  doAssert onePixel('\0', "\x80", [("tRNS", "\0\x80")]).everyWay().drew(rgbx(0, 0, 0, 0))
  doAssert onePixel('\0', "\x80", [("tRNS", "\0\x80\0")]).everyWay().all(invalid)
  doAssert onePixel('\0', "\x80", [("tRNS", "\0\x80\0\0\0\0")]).everyWay().all(invalid)
  doAssert onePixel('\3', "\0", [("PLTE", "\0\xFF\0"), ("tRNS", "\xFF")]).everyWay().drew(rgbx(0, 255, 0, 255))
  doAssert onePixel('\3', "\0", [("PLTE", "\0\xFF\0"), ("tRNS", "\0")]).everyWay().drew(rgbx(0, 0, 0, 0))
  doAssert onePixel('\3', "\0", [("PLTE", "\0\xFF\0"), ("tRNS", "\xFF\xFF")]).everyWay().all(invalid)
  doAssert onePixel('\6', "\xFF\0\0\xFF", [("tRNS", "\0\xFF")]).everyWay().all(invalid)
  doAssert onePixel('\4', "\x80\xFF", [("tRNS", "\0\x80")]).everyWay().all(invalid)
  doAssert onePixel('\2', red, [("tRNS", "\0\1\0\0\0\0"), ("tRNS", "\0\1\0\0\0\0")]).everyWay().all(invalid)

block:
  echo "Testing what a WebP chunk is taken for"
  const kinds = {"VP8 ": Vp8Chunk, "VP8L": Vp8LChunk, "VP8X": Vp8XChunk, "ALPH": AlphaChunk, "ANIM": AnimChunk,
    "ANMF": AnimFrameChunk, "ICCP": IccpChunk, "EXIF": ExifChunk, "XMP ": XmpChunk}
  var seen: set[WebpChunkKind]
  for path in walkFiles("tests/fileformats/webp/*.webp"):
    var info: WebpInfo
    try:
      info = decodeWebpInfo(readFile(path))
    except PixieError:
      continue
    for chunk in info.chunks:
      var expected = UnknownWebpChunk
      for (fourcc, kind) in kinds:
        if chunk.fourcc == fourcc:
          expected = kind
      doAssert chunk.kind == expected, path & " " & chunk.fourcc
      seen.incl chunk.kind
  doAssert {Vp8Chunk, Vp8LChunk, Vp8XChunk, AlphaChunk} <= seen
  # Chunks of every name after a picture: each is what its letters say, the
  # letters in another case or cut short are nothing known, and the picture
  # is the one it was.
  let
    plain = readFile("tests/fileformats/webp/lossless1.webp")
    names = ["ICCP", "EXIF", "XMP ", "ABCD", "vp8l", "VP8x", "XMP\0", "EXIf", "    "]
  var more = plain
  for name in names:
    more.add name & "\2\0\0\0ab"
  let size = (more.len - 8).uint32
  for i in 0 ..< 4:
    more[4 + i] = char((size shr (8 * i)) and 255)
  let
    info = decodeWebpInfo(more)
    first = decodeWebpInfo(plain).chunks.len
  doAssert info.chunks.len == first + names.len
  for i, expected in [IccpChunk, ExifChunk, XmpChunk, UnknownWebpChunk, UnknownWebpChunk, UnknownWebpChunk,
      UnknownWebpChunk, UnknownWebpChunk, UnknownWebpChunk]:
    doAssert info.chunks[first + i].kind == expected, names[i]
    doAssert info.chunks[first + i].fourcc == names[i]
  doAssert info.hasIccp and info.hasExif and info.hasXmp
  let
    a = decodeWebp(more)
    b = decodeWebp(plain)
  doAssert a.width == b.width and a.height == b.height
  for y in 0 ..< a.height:
    for x in 0 ..< a.width:
      doAssert a.unsafe[x, y] == b.unsafe[x, y]
  # A chunk that says it is longer than what is left of the file.
  more.add "ABCD\x09\0\0\0ab"
  let longer = (more.len - 8).uint32
  for i in 0 ..< 4:
    more[4 + i] = char((longer shr (8 * i)) and 255)
  doAssert refusal(proc() = discard decodeWebpInfo(more)) == "Invalid WebP, truncated ABCD chunk"

block:
  echo "Testing a refusal for lack of memory, format by format"
  let picture = newImage(64, 48)
  picture.fill(rgbx(10, 20, 30, 255))
  let
    png = encodePng(picture)
    bmp = encodeBmp(picture)
    jpeg = readFile("tests/fileformats/jpeg/masters/16x16.jpg")
    webp = readFile("tests/fileformats/webp/lossless1.webp")
    info = decodeWebpInfo(webp)
  setDecodeBudgetBytes(2048)
  doAssert shaped(refusal(proc() = discard decodePng(png)),
    "PNG decode of 64x48 needs ", "K of decode buffers, over the 2K memory budget")
  doAssert shaped(refusal(proc() = discard decodeBmp(bmp)),
    "BMP decode of 64x48 needs ", "K of decode buffers, over the 2K memory budget")
  doAssert shaped(refusal(proc() = discard decodeWebp(webp)),
    "WebP decode of " & $info.width & "x" & $info.height & " needs ", "K of decode buffers, over the 2K memory budget")
  doAssert shaped(refusal(proc() = discard decodeJpeg(jpeg)),
    "Invalid JPEG, JPEG decode of 16x16 needs ", "K of decode buffers, over the 2K memory budget")
  doAssert shaped(refusal(proc() =
      let target = newImage(8, 8)
      decodeWebpStreamScaledInto(Cursor(data: webp).source(), webp.len, target, fitStretch)),
    "WebP stream of ", "K is over the 2K memory budget")
  # One buffer too big for the largest free block, with room in all.
  setDecodeBudgetBytes(64 * 1024 * 1024)
  setDecodeContiguousBudgetBytes(100)
  doAssert shaped(refusal(proc() = discard decodeJpeg(jpeg)),
    "Invalid JPEG, JPEG decode of 16x16 needs one ", "K buffer, over the 0K contiguous memory budget")
  setDecodeBudgetBytes(0)
  setDecodeContiguousBudgetBytes(0)

echo "All refusal tests passed."
