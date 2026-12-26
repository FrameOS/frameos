import pixie/common, pixie/inflatestream, std/strutils

# Streams no deflater writes, which the inflater has to end on its own terms:
# with a PixieError or with some output, never with a write outside its
# buffers and never without end. They are written here bit by bit.
#
# The firmware inflates through the ESP32 ROM's tinfl (inflatestream.nim, "The
# ROM's inflater"), which is miniz 1.15's and has three ways to go wrong on
# such a stream; each has its stream below. This file is run both ways
# (tools/run_pixie_tests.sh): as pixie's own inflater, and with
# -d:pixieRomInflater over miniz 1.15's tinfl, and under AddressSanitizer with
# the fuzzers' flags it shows the three bytes tinfl writes past its room
# landing in the room it is not told about.

const rom = defined(pixieRomInflater) or defined(frameosEmbedded)

type Bits = object
  bytes: string
  used: int # bits of the last byte

proc put(b: var Bits, value, count: int) =
  ## `count` bits of `value`, lowest first: deflate's fields.
  for i in 0 ..< count:
    if b.used == 0:
      b.bytes.add '\0'
    if ((value shr i) and 1) != 0:
      b.bytes[^1] = char(b.bytes[^1].uint8 or (1'u8 shl b.used))
    b.used = (b.used + 1) mod 8

proc code(b: var Bits, value, count: int) =
  ## A Huffman code, highest bit first.
  for i in countdown(count - 1, 0):
    b.put((value shr i) and 1, 1)

proc fixedBlock(b: var Bits, final = true) =
  b.put(if final: 1 else: 0, 1)
  b.put(1, 2)

proc symbol(b: var Bits, s: int) =
  ## A literal or length symbol in the fixed tree.
  if s <= 143: b.code(0x30 + s, 8)
  elif s <= 255: b.code(0x190 + s - 144, 9)
  elif s <= 279: b.code(s - 256, 7)
  else: b.code(0xC0 + s - 280, 8)

proc distance(b: var Bits, s: int) =
  b.code(s, 5)

proc refusal(run: proc ()): string =
  ## What it was refused with, or "" when it was not.
  try:
    run()
  except PixieError as e:
    return e.msg
  ""

proc stream(data: string, limit = 1 shl 20): string =
  ## Through the window, pulled a few bytes at a time. An output past `limit`
  ## is a stream that never ends.
  var
    output = ""
    at = 0
  let onData = proc (bytes: openArray[uint8]) {.gcsafe, raises: [PixieError].} =
    for c in bytes:
      output.add c.char
    doAssert output.len <= limit, "the stream does not end"
  let pull = proc (): InflateSegment {.gcsafe, raises: [PixieError].} =
    if at < data.len:
      let take = min(7, data.len - at)
      result = InflateSegment(data: cast[ptr UncheckedArray[uint8]](data[at].unsafeAddr), len: take)
      at += take
  uncompressStreamDeflate(onData, pull)
  output

proc sized(data: string, expected: int, dictionary = ""): string =
  uncompressDeflate(data[0].unsafeAddr, data.len, expected,
    (if dictionary.len > 0: dictionary[0].unsafeAddr else: nil), dictionary.len)

proc main() =
  block:
    # The length codes 286 and 287, which the fixed tree has and deflate gives
    # no meaning: refused where they stand at the end of the room (tinfl writes
    # three bytes there, past it), in a buffer of the output's size and in the
    # window alike.
    for lengthCode in [286, 287]:
      # A buffer sized in advance has 288 bytes more than it was told.
      for told in [1, 100, 2000]:
        var b: Bits
        b.fixedBlock()
        for i in 0 ..< told + 288:
          b.symbol('A'.int)
        b.symbol(lengthCode)
        b.distance(0)
        b.symbol(256)
        let data = b.bytes
        doAssert refusal(proc () = discard sized(data, told)).len > 0, $lengthCode & " sized " & $told
      # The window, filled to its last byte, to its last but one and two.
      for short in 0 .. 3:
        var b: Bits
        b.fixedBlock()
        for i in 0 ..< 32768 - short:
          b.symbol('A'.int)
        b.symbol(lengthCode)
        b.distance(0)
        for i in 0 ..< 40:
          b.symbol('B'.int)
        b.symbol(256)
        let data = b.bytes
        var got = ""
        let why = refusal(proc () = got = stream(data))
        when rom:
          # Three bytes written: past the window when fewer are left of it.
          if short < 3:
            doAssert why.len > 0, $lengthCode & " window " & $short
          else:
            doAssert got.len == 32768 + 40, $got.len
        else:
          doAssert why.len > 0, $lengthCode & " window " & $short

  block:
    # A tree of one code. The other bit pattern means nothing, and tinfl reads
    # it as a literal 0 of no bits: zeros without end, from no input.
    var b: Bits
    b.put(1, 1) # the last block
    b.put(2, 2) # with its own trees
    b.put(0, 5) # 257 literal and length codes
    b.put(0, 5) # 1 distance code
    b.put(14, 4) # 18 lengths of the code length code, in its order:
    for s in [16, 17, 18, 0, 8, 7, 9, 6, 10, 5, 11, 4, 12, 3, 13, 2, 14, 1]:
      b.put(if s == 18 or s == 1: 1 else: 0, 3)
    # Code lengths: 65 zeros, a 1 for 'A', 192 zeros. Symbol 1 is code 0 and
    # symbol 18 (so many zeros, 7 bits of count) code 1.
    b.code(1, 1); b.put(65 - 11, 7)
    b.code(0, 1)
    b.code(1, 1); b.put(138 - 11, 7)
    b.code(1, 1); b.put(54 - 11, 7)
    # 'A' is the code 0. Then the pattern that is no code, and nothing more.
    b.code(0, 1)
    for i in 0 ..< 64:
      b.code(1, 1)
    let data = b.bytes
    var got = ""
    let why = refusal(proc () = got = stream(data))
    doAssert why.len > 0 or got.len < 100_000, "a tree of one code: " & $got.len & " bytes"
    when rom:
      doAssert why.len > 0, "a tree of one code is refused"
    # In a buffer of its own size the room ends it.
    discard refusal(proc () = discard sized(data, 500))

  block:
    # A reference back past the stream's first byte.
    var b: Bits
    b.fixedBlock()
    b.symbol(257) # three bytes
    b.distance(4) # from five back
    b.symbol(256)
    let data = b.bytes
    # Sized in advance: refused.
    doAssert refusal(proc () = discard sized(data, 3)).len > 0
    # With the dictionary it reaches into, it is the dictionary's bytes, however
    # long the dictionary is; with less of it than it reaches, refused.
    doAssert sized(data, 3, "0123456789") == "567"
    doAssert sized(data, 3, repeat("x", 40_000) & "abcde") == "abc"
    doAssert refusal(proc () = discard sized(data, 3, "0123")).len > 0
    # Not sized: the same through the window.
    doAssert sized(data, 0, "0123456789") == "567"
    doAssert sized(data, 0, repeat("x", 40_000) & "abcde") == "abc"
    var got = "none"
    let why = refusal(proc () = got = stream(data))
    when rom:
      # tinfl checks no reference in a window: it reads the window as it was
      # made, which is zeros.
      doAssert why.len == 0 and got == "\0\0\0", why
    else:
      doAssert why.len > 0

  block:
    # A block of the type deflate reserves.
    var b: Bits
    b.put(1, 1)
    b.put(3, 2)
    b.put(0, 13)
    let data = b.bytes
    doAssert refusal(proc () = discard stream(data)).len > 0
    doAssert refusal(proc () = discard sized(data, 10)).len > 0

  block:
    # A stream cut short, at every byte: refused.
    var b: Bits
    b.fixedBlock(final = false)
    for i in 0 ..< 300:
      b.symbol(i mod 256)
    b.symbol(285); b.distance(3)
    b.symbol(256)
    b.put(1, 1); b.put(0, 2) # stored
    while b.used != 0: b.put(0, 1)
    b.bytes.add "\x05\x00\xfa\xffhello"
    let whole = b.bytes
    let text = stream(whole)
    doAssert text.len == 300 + 258 + 5 and text.endsWith("hello")
    doAssert sized(whole, text.len) == text
    for cut in 0 ..< whole.len:
      let data = whole[0 ..< cut]
      for sizedInAdvance in [false, true]:
        if cut == 0 and sizedInAdvance:
          continue
        let why = refusal(proc () =
          if sizedInAdvance: discard sized(data, text.len) else: discard stream(data))
        when rom:
          doAssert why == "Cannot read further, at end of buffer", $cut
        else:
          # pixie's own reads zeros past the end before it looks, so a cut
          # inside a stored block's lengths is that block refused.
          doAssert why == "Cannot read further, at end of buffer" or
            why == "Invalid buffer, unable to uncompress", $cut
    # A stored block whose length and its complement disagree.
    var broken = whole
    broken[^8] = '\x06'
    doAssert refusal(proc () = discard stream(broken)) == "Invalid buffer, unable to uncompress"

  block:
    # A zlib header's four refusals and its end, in the same words.
    proc zlib(header: string): string =
      var b: Bits
      b.fixedBlock()
      b.symbol('A'.int)
      b.symbol(256)
      let data = header & b.bytes & "\0\0\0\0\0\0"
      var got = ""
      let onData = proc (bytes: openArray[uint8]) {.gcsafe, raises: [PixieError].} =
        for c in bytes: got.add c.char
      let why = refusal(proc () =
        var at = 0
        let pull = proc (): InflateSegment {.gcsafe, raises: [PixieError].} =
          if at < data.len:
            result = InflateSegment(data: cast[ptr UncheckedArray[uint8]](data[at].unsafeAddr), len: 1)
            inc at
        uncompressStreamZlib(onData, pull))
      if why.len > 0: why else: "got " & got
    doAssert zlib("\x78\x9c") == "got A"
    doAssert zlib("\x78\x01") == "got A"
    doAssert zlib("\x79\x9c") == "Unsupported compression method"
    doAssert zlib("\x88\x1c") == "Invalid compression info"
    doAssert zlib("\x78\x9d") == "Invalid header"
    doAssert zlib("\x78\xbb") == "Preset dictionary is not yet supported"
    let onData = proc (bytes: openArray[uint8]) {.gcsafe, raises: [PixieError].} = discard
    for n in 0 .. 1:
      let data = "\x78\x9c"[0 ..< n]
      doAssert refusal(proc () =
        var given = false
        let pull = proc (): InflateSegment {.gcsafe, raises: [PixieError].} =
          if not given and data.len > 0:
            given = true
            result = InflateSegment(data: cast[ptr UncheckedArray[uint8]](data[0].unsafeAddr), len: data.len)
        uncompressStreamZlib(onData, pull)) == "Cannot read further, at end of buffer", $n

main()
echo "inflate, streams no deflater writes: ok (", (if rom: "the ROM's tinfl" else: "pixie's own"), ")"
