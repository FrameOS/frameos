import
  std/[os, osproc, strutils, tempfiles],
  crunchy, pixie, zippy, pixie/decodebudget, pixie/fileformats/[gif, png, svg]

proc addBigEndian(data: var string, value: uint32) =
  ## Appends an unsigned PNG length or checksum in network byte order.
  for shift in countdown(24, 0, 8):
    data.add(char((value shr shift) and 255))

proc addChunk(data: var string, kind, content: string) =
  ## Appends one CRC-checked PNG chunk for a controlled decoder fixture.
  data.addBigEndian(content.len.uint32)
  data.add(kind)
  data.add(content)
  data.addBigEndian(crc32(kind & content))

proc pngFixture(inflated: string, split = false, interlaced = false): string =
  ## Encodes a one-pixel header with independently chosen compressed data.
  result = "\x89PNG\r\n\x1a\n"
  var header = "\0\0\0\1\0\0\0\1\x08\x06\0\0\0"
  if interlaced:
    header[^1] = '\1'
  result.addChunk("IHDR", header)
  let compressed = compress(inflated, dataFormat = dfZlib)
  if split:
    let middle = compressed.len div 2
    result.addChunk("IDAT", compressed[0 ..< middle])
    result.addChunk("IDAT", compressed[middle .. ^1])
  else:
    result.addChunk("IDAT", compressed)
  result.addChunk("IEND", "")

proc gifFixture(pixels: int): string =
  ## Emits repeated clear/literal codes for a declared one-pixel GIF frame.
  result = "GIF89a\1\0\1\0\x80\0\0\0\0\0\xFF\xFF\xFF" &
    "\x2C\0\0\0\0\1\0\1\0\0\x02"
  var
    compressed = ""
    pending = 0
    count = 0
  proc addCode(code: int) =
    ## Packs one three-bit LZW code, with clear codes keeping the width fixed.
    pending = pending or (code shl count)
    count += 3
    if count >= 8:
      compressed.add(char(pending and 255))
      pending = pending shr 8
      count -= 8
  for i in 0 ..< pixels:
    addCode(4)
    addCode(0)
  addCode(5)
  if count > 0:
    compressed.add(char(pending and 255))
  var offset = 0
  while offset < compressed.len:
    let size = min(255, compressed.len - offset)
    result.add(char(size))
    result.add(compressed[offset ..< offset + size])
    offset += size
  result.add("\0\x3B")

proc checkBoundedFailure(path: string) =
  ## Requires malformed compressed data to fail before allocating its expansion.
  let data = readFile(path)
  when declared(getMaxMem):
    let before = getMaxMem()
  var failed = false
  try:
    discard decodeImage(data)
  except PixieError:
    failed = true
  doAssert failed
  when declared(getMaxMem):
    doAssert getMaxMem() - before < 4 * 1024 * 1024,
      "Malformed compressed data allocated beyond its declared image size."

if paramCount() == 2 and paramStr(1) == "--decode-limit":
  checkBoundedFailure(paramStr(2))
  quit(0)

block:
  echo "Testing bounded PNG and GIF expansion"
  let directory = createTempDir("pixie-image-limits-", "")
  defer:
    removeDir(directory)
  for split in [false, true]:
    for interlaced in [false, true]:
      let
        valid = pngFixture("\0\xFF\0\0\xFF", split, interlaced)
        image = decodeImage(valid)
        path = directory / ($split & "-" & $interlaced & ".png")
      doAssert image.width == 1 and image.height == 1
      doAssert image[0, 0] == rgbx(255, 0, 0, 255)
      writeFile(
        path,
        pngFixture(repeat('x', 8 * 1024 * 1024), split, interlaced)
      )
      let child = startProcess(
        getAppFilename(), args = ["--decode-limit", path],
        options = {poUsePath, poParentStreams}
      )
      doAssert child.waitForExit() == 0
      child.close()
  let
    gif = gifFixture(1)
    path = directory / "oversized.gif"
  doAssert decodeGif(gif).frames[0].width == 1
  writeFile(path, gifFixture(1024 * 1024))
  let child = startProcess(
    getAppFilename(), args = ["--decode-limit", path],
    options = {poUsePath, poParentStreams}
  )
  doAssert child.waitForExit() == 0
  child.close()

proc pngSized(width, height: uint32, bitDepth = 8, colorType = 6): string =
  ## A PNG that says it has this size, around one pixel's worth of data.
  result = "\x89PNG\r\n\x1a\n"
  var header = ""
  header.addBigEndian(width)
  header.addBigEndian(height)
  header.add(char(bitDepth))
  header.add(char(colorType))
  header.add("\0\0\0")
  result.addChunk("IHDR", header)
  result.addChunk("IDAT", compress("\0\xFF\0\0\xFF", dataFormat = dfZlib))
  result.addChunk("IEND", "")

proc refused(data: string, saying = ""): bool =
  ## The decode fails as an error a caller catches, and says `saying`.
  try:
    discard decodeImage(data)
  except PixieError as e:
    return saying in e.msg

block:
  echo "Testing PNG sizes an int of 32 bits does not hold"
  # A width with its top bit set: a negative one where an int is 32 bits,
  # and a decode that never ended there.
  for width in [0xFFFFFFFF'u32, 0x80000000'u32, 0x60000002'u32, 0x02000000'u32]:
    doAssert refused(pngSized(width, 1), "Invalid PNG width")
    doAssertRaises PixieError:
      discard decodeImageDimensions(pngSized(width, 1))
  doAssert refused(pngSized(1, 0x80000000'u32), "Invalid PNG height")
  # Two sizes whose product, at eight bytes a pixel, wrapped past an int64
  # to under any budget, and as an int of 32 bits to a seq of 2 pixels the
  # rows were then written past (a heap overflow on a board and in wasm).
  doAssert refused(pngSized(0x60000002'u32, 0x50000001'u32, 16, 0), "Invalid PNG width")
  doAssert refused(pngSized(0x60000004'u32, 0x68000001'u32), "Invalid PNG width")
  # The widest there is, and tall: its size is told, its whole decode refused
  # with or without a budget, before anything is made for its pixels.
  for bitDepth in [8, 16]:
    let tall = pngSized(0x01FFFFFF'u32, 0x7FFFFFFF'u32, bitDepth)
    let size = decodeImageDimensions(tall)
    doAssert size.width == 0x01FFFFFF and size.height == 0x7FFFFFFF
    doAssert refused(tall, "too large to decode whole")
    doAssert refused(pngSized(0x10000, 0x10000, bitDepth), "too large to decode whole")
    let scaled = newImage(4, 4)
    doAssertRaises PixieError:
      decodePngScaledInto(tall, scaled)

proc gifOf(width, height: int, interlaced: bool, left = 0, frames = 1): string =
  ## A GIF of four colors whose pixel at (x, y) is color (x + 3y) mod 4, its
  ## rows in the order an interlaced file has them when `interlaced`, every
  ## code a clear and a literal so its width stays three bits.
  proc le16(value: int): string =
    result.add(char(value and 0xff))
    result.add(char((value shr 8) and 0xff))
  result = "GIF89a" & le16(width) & le16(height) & "\x81\0\0" &
    "\x00\x00\x00\xFF\x00\x00\x00\xFF\x00\x00\x00\xFF"
  var rows: seq[int]
  if interlaced:
    for (first, step) in [(0, 8), (4, 8), (2, 4), (1, 2)]:
      for y in countup(first, height - 1, step):
        rows.add y
  else:
    for y in 0 ..< height:
      rows.add y
  for frame in 0 ..< frames:
    result.add "\x2C" & le16(left) & le16(0) & le16(width) & le16(height)
    result.add(if interlaced: "\x40" else: "\0")
    result.add "\x02"
    var
      compressed = ""
      pending = 0
      count = 0
    proc addCode(code: int) =
      pending = pending or (code shl count)
      count += 3
      while count >= 8:
        compressed.add(char(pending and 255))
        pending = pending shr 8
        count -= 8
    for y in rows:
      for x in 0 ..< width:
        addCode(4)
        addCode((x + 3 * y) mod 4)
    addCode(5)
    if count > 0:
      compressed.add(char(pending and 255))
    var offset = 0
    while offset < compressed.len:
      let size = min(255, compressed.len - offset)
      result.add(char(size))
      result.add(compressed[offset ..< offset + size])
      offset += size
    result.add("\0")
  result.add("\x3B")

block:
  echo "Testing an interlaced GIF's pixels"
  const colors = [rgbx(0, 0, 0, 255), rgbx(255, 0, 0, 255), rgbx(0, 255, 0, 255),
    rgbx(0, 0, 255, 255)]
  for (width, height) in [(5, 11), (64, 37), (400, 300)]:
    let
      plain = decodeImage(gifOf(width, height, interlaced = false))
      woven = decodeImage(gifOf(width, height, interlaced = true))
    doAssert woven.width == width and woven.height == height
    for y in 0 ..< height:
      for x in 0 ..< width:
        doAssert plain[x, y] == colors[(x + 3 * y) mod 4]
        doAssert woven[x, y] == plain[x, y], "interlaced rows are not where they belong"
    # Set one pixel to the right, onto a frame of the screen's size made
    # just after the rows were put in order: the frame was once given the
    # memory those rows had been let go from, and drew itself from itself.
    let moved = decodeImage(gifOf(width, height, interlaced = true, left = 1))
    for y in 0 ..< height:
      for x in 1 ..< width:
        doAssert moved[x, y] == colors[(x - 1 + 3 * y) mod 4], "an interlaced frame lost its pixels"

block:
  echo "Testing a GIF with no image, and one frame of many"
  doAssert refused("GIF89a\1\0\1\0\x80\0\0\0\0\0\xFF\xFF\xFF\x3B", "GIF has no image")
  let many = gifOf(8, 8, interlaced = false, frames = 5)
  doAssert decodeGif(many).frames.len == 5
  doAssert decodeGif(many, firstFrameOnly = true).frames.len == 1
  # What follows the first frame is not read for a still picture.
  doAssert decodeImage(many[0 ..< many.len - 40] ).width == 8

block:
  echo "Testing the GIF decode budget"
  setDecodeBudgetBytes(1024 * 1024)
  doAssert decodeImage(gifOf(64, 64, interlaced = true)).width == 64
  doAssert refused(gifOf(600, 600, interlaced = false), "memory budget")
  # Many small frames on a screen that fits once: every frame kept is a
  # screen, so all of them are over what one of them is under.
  let film = gifOf(200, 200, interlaced = false, frames = 12)
  doAssert decodeImage(film).width == 200
  var failed = false
  try:
    discard decodeGif(film)
  except PixieError as e:
    failed = "memory budget" in e.msg
  doAssert failed
  setDecodeBudgetBytes(0)

block:
  echo "Testing how deep an SVG may nest"
  proc nested(groups: int): string =
    result = """<svg xmlns="http://www.w3.org/2000/svg" width="8" height="8">"""
    result.add repeat("<g>", groups)
    result.add """<rect width="8" height="8" fill="#ff0000"/>"""
    result.add repeat("</g>", groups)
    result.add "</svg>"
  doAssert decodeImage(nested(maxSvgDepth - 2))[4, 4] == rgbx(255, 0, 0, 255)
  for groups in [maxSvgDepth, 1000, 200_000]:
    doAssert refused(nested(groups), "nested more than")
  # Depth, not how many there are: elements side by side are no deeper.
  doAssert decodeImage(
    """<svg xmlns="http://www.w3.org/2000/svg" width="8" height="8">""" &
    repeat("<g/><g></g><g><g><rect width=\"1\" height=\"1\"/></g></g>", 500) &
    """<rect width="8" height="8" fill="#00ff00"/></svg>""")[4, 4] == rgbx(0, 255, 0, 255)
  # A tree handed over as nodes, which no markup reader counted.
  var node = SvgNode(tag: "rect")
  node.attrs.add(("width", "8"))
  node.attrs.add(("height", "8"))
  for i in 0 ..< 5000:
    let group = SvgNode(tag: "g")
    group.children.add node
    node = group
  let root = SvgNode(tag: "svg")
  root.attrs.add(("width", "8"))
  root.attrs.add(("height", "8"))
  root.children.add node
  doAssertRaises PixieError:
    discard root.parseSvg()

echo "All compressed image limit tests passed."
