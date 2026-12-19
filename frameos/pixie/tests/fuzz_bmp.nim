## bmp.nim: the test files with a byte changed and cut short, then RLE8 and
## RLE4 streams made op by op (runs past the row end, deltas past the edges,
## absolute runs cut short, indices past the palette, noise), each read
## whole, scaled from memory and pulled through a callback. Whatever is
## broken ends in a PixieError or in some picture, never in a read or a
## write outside a buffer: the bitmap sits in an allocation of exactly its
## size (see fuzzing.nim). An RLE stream the three ways read must come out
## the same picture all three times.

import flatty/binny, fuzzing, os, pixie/[common, images],
  pixie/fileformats/bmp, random, strformat

var rng = fuzzRand()

var originals = @["tests/fileformats/bmp/knight.32.bmp"]
for file in walkFiles("tests/fileformats/bmp/bmpsuite/*"):
  originals.add(file)
for file in walkFiles("tests/fileformats/bmp/rle*.bmp"):
  originals.add(file)

for i in 0 ..< 1000:
  fuzzRound()
  let file = originals[rng.rand(originals.len-1)]
  var data = readFile(file)
  let
    pos = rng.rand(data.len-1)
    value = rng.rand(255).char
  data[pos] = value

  let
    width = data.readInt32(18).int
    height = data.readInt32(22).int
  if abs(width) > 1000 or abs(height) > 1000:
    echo "too big"
    continue

  echo &"{i} {file} {pos} {repr(value)}"
  try:
    let img = decodeBmp(data)
    doAssert img.height > 0 and img.width > 0
  except PixieError:
    discard

  data = data[0 ..< pos]
  try:
    let img = decodeBmp(data)
    doAssert img.height > 0 and img.width > 0
  except PixieError:
    discard

proc addLe(data: var string, value, bytes: int) =
  for i in 0 ..< bytes:
    data.add(char((value shr (8 * i)) and 0xff))

proc makeRle(rng: var Rand, bits: int, desc: var string): string =
  ## A BMP of an RLE stream: mostly ops a writer would make, with the ones
  ## that go wrong mixed in.
  let
    width = rng.rand(1 .. 64)
    height = rng.rand(1 .. 64)
    colors = if rng.rand(3) == 0: 0 else: rng.rand(1 .. (1 shl bits))
    paletteLen = if colors == 0: 1 shl bits else: colors
  template index(odds: int): int =
    # Now and then past the palette
    rng.rand(0 .. (
      if rng.rand(odds) == 0: (1 shl bits) - 1 else: paletteLen - 1))
  var stream: string
  for _ in 0 ..< rng.rand(0 .. 400):
    case rng.rand(39)
    of 0 .. 17: # Encoded, now and then past the row
      stream.add(char(rng.rand(1 .. (if rng.rand(7) == 0: 255 else: 16))))
      stream.add(char(
        if bits == 8: index(255) else: index(63) * 16 + index(63)))
    of 18 .. 23: # End of line
      stream.add("\0\0")
    of 24 .. 27: # Delta, mostly small
      stream.add("\0\x02")
      stream.add(char(if rng.rand(3) == 0: rng.rand(255) else: rng.rand(4)))
      stream.add(char(if rng.rand(3) == 0: rng.rand(255) else: rng.rand(2)))
    of 28 .. 36: # Absolute, with its pad
      let count = rng.rand(3 .. (if rng.rand(7) == 0: 255 else: 20))
      stream.add('\0')
      stream.add(char(count))
      let bytes = if bits == 8: count else: (count + 1) div 2
      for _ in 0 ..< bytes:
        stream.add(char(
          if bits == 8: index(2047) else: index(1023) * 16 + index(1023)))
      if (bytes and 1) == 1:
        stream.add('\0')
    of 37: # End of bitmap, with something after it
      stream.add("\0\x01")
    else: # Noise
      for _ in 0 ..< rng.rand(1 .. 6):
        stream.add(char(rng.rand(255)))
  let offset = 14 + 40 + paletteLen * 4
  result.add("BM")
  result.addLe(offset + stream.len, 4)
  result.addLe(0, 4)
  result.addLe(offset, 4)
  result.addLe(40, 4)
  result.addLe(width, 4)
  result.addLe(height, 4)
  result.addLe(1, 2)
  result.addLe(bits, 2)
  result.addLe(if bits == 8: 1 else: 2, 4)
  result.addLe(stream.len, 4)
  result.addLe(0, 12)
  result.addLe(colors, 4)
  result.addLe(0, 4)
  for _ in 0 ..< paletteLen * 4:
    result.add(char(rng.rand(255)))
  result.add(stream)
  desc = &"rle{bits} {width}x{height} colors={colors} stream={stream.len}"

proc pull(data: HeapBytes, readSize: int): ImageSourceProc =
  var pos = 0
  result = proc (dst: pointer, maxBytes: int): int =
    let n = min(min(readSize, maxBytes), data.len - pos)
    if n <= 0:
      return 0
    copyMem(dst, data.data[pos].addr, n)
    pos += n
    n

proc full(bytes: HeapBytes): Image =
  if bytes.len < 15:
    raise newException(PixieError, "short")
  decodeDib(bytes.data[14].addr, bytes.len - 14)

proc rleRound(rng: var Rand, i: int) =
  var desc: string
  var data = rng.makeRle(if rng.rand(1) == 0: 8 else: 4, desc)
  if rng.rand(3) == 0:
    desc.add rng.mutate(data)
  if data.len >= 26:
    let
      width = data.readInt32(18).int
      height = data.readInt32(22).int
    if abs(width) > 1000 or abs(height) > 1000:
      return
  let readSize = rng.rand(1 .. 64)
  echo &"{i} {desc} read={readSize}"

  var bytes = heapBytes(data)
  defer: bytes.free()

  var whole: Image
  try:
    whole = full(bytes)
    doAssert whole.width > 0 and whole.height > 0
  except PixieError:
    discard

  # Scaled from memory, at the bitmap's own size and at another
  var same: Image
  try:
    let size = decodeBmpDimensions(bytes.data, bytes.len)
    if size.width > 0 and size.height > 0:
      same = newImage(size.width, size.height)
      decodeBmpScaledInto(bytes.data, bytes.len, same)
  except PixieError:
    same = nil
  try:
    decodeBmpScaledInto(bytes.data, bytes.len,
      newImage(rng.rand(1 .. 40), rng.rand(1 .. 40)),
      ScaledDecodeFit(rng.rand(ScaledDecodeFit.high.int)))
  except PixieError:
    discard

  # Pulled, a few bytes at a time
  var pulled: Image
  if same != nil:
    try:
      pulled = newImage(same.width, same.height)
      decodeBmpStreamScaledInto(pull(bytes, readSize),
        (if rng.rand(1) == 0: bytes.len else: 0), pulled)
    except PixieError:
      pulled = nil

  # What all three read, they read alike. (Where one refuses and another
  # does not, it is at the edges of the headers, which they read apart.)
  if whole != nil and same != nil:
    doAssert same.pixelsEqual(whole), "scaled at its own size"
  if whole != nil and pulled != nil:
    doAssert pulled.pixelsEqual(whole), "pulled"

for i in 0 ..< fuzzIterations(100_000_000):
  fuzzRound()
  rng.rleRound(i)
