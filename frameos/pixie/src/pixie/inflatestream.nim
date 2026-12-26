import common

## Self-contained streaming zlib/deflate decompressor for PNG scanline
## decoding. Emits output through a callback as bytes leave the 32KB
## back-reference window, so peak memory is a fixed ~64KB working buffer
## regardless of the uncompressed size.
##
## The huffman machinery and constants are vendored from zippy 0.10.16
## (https://github.com/guzba/zippy, MIT license) so this module has no
## dependency beyond pixie/common. The zlib adler32 trailer is not verified
## (the output is not retained to hash); PNG chunk CRCs cover integrity.
##
## The ESP32 firmware (`frameosEmbedded`) does not link that machinery: its
## ROM has an inflater (tinfl, miniz 1.15's), and there every stream of this
## module goes through it ("The ROM's inflater" below; the image is 4 KB
## smaller for it, and a stream takes 44 KB of heap where it took 66 KB and
## 5 KB of stack). The calls and what they hand over are the same. So is
## what they refuse, but for streams no deflater writes: tinfl inflates a few
## that this module's own code refuses (a reference back past the first byte
## of a stream of unknown length reads zeros, a length code deflate gives no
## meaning is a match of three bytes), and a refusal's words can be the other
## of the two. `-d:pixieRomInflater` builds that path on a host, over miniz
## 1.15's own tinfl (tests/tinfl), which is how the tests and the fuzzers run
## it: tools/run_pixie_tests.sh, tools/run_pixie_fuzzers.sh.

when defined(clang):
  func builtinBitreverse16(v: uint16): uint16 {.importc: "__builtin_bitreverse16", nodecl.}
  proc reverseBits(v: uint16): uint16 {.inline.} =
    builtinBitreverse16(v)
else:
  import std/bitops

const
  maxLitLenCodes = 286
  maxDistanceCodes = 30
  maxFixedLitLenCodes = 288

  baseLengths = [
    3.uint16, 4, 5, 6, 7, 8, 9, 10, # 257 - 264
    11, 13, 15, 17, # 265 - 268
    19, 23, 27, 31, # 269 - 273
    35, 43, 51, 59, # 274 - 276
    67, 83, 99, 115, # 278 - 280
    131, 163, 195, 227, # 281 - 284
    258 # 285
  ]

  baseLengthsExtraBits = [
    0.uint8, 0, 0, 0, 0, 0, 0, 0, # 257 - 264
    1, 1, 1, 1, # 265 - 268
    2, 2, 2, 2, # 269 - 273
    3, 3, 3, 3, # 274 - 276
    4, 4, 4, 4, # 278 - 280
    5, 5, 5, 5, # 281 - 284
    0 # 285
  ]

  baseDistances = [
    1.uint16, 2, 3, 4, # 0-3
    5, 7, # 4-5
    9, 13, # 6-7
    17, 25, # 8-9
    33, 49, # 10-11
    65, 97, # 12-13
    129, 193, # 14-15
    257, 385, # 16-17
    513, 769, # 18-19
    1025, 1537, # 20-21
    2049, 3073, # 22-23
    4097, 6145, # 24-25
    8193, 12289, # 26-27
    16385, 24577 # 28-29
  ]

  baseDistanceExtraBits = [
    0.uint8, 0, 0, 0, # 0-3
    1, 1, # 4-5
    2, 2, # 6-7
    3, 3, # 8-9
    4, 4, # 10-11
    5, 5, # 12-13
    6, 6, # 14-15
    7, 7, # 16-17
    8, 8, # 18-19
    9, 9, # 20-21
    10, 10, # 22-23
    11, 11, # 24-25
    12, 12, # 26-27
    13, 13 # 28-29
  ]

  clclOrder = [
    16.uint8, 17, 18, 0, 8, 7, 9, 6, 10, 5, 11, 4, 12, 3, 13, 2, 14, 1, 15
  ]

  fixedLitLenCodeLengths = block:
    var lengths = newSeq[uint8](maxFixedLitLenCodes)
    for i in 0 ..< lengths.len:
      if i <= 143:
        lengths[i] = 8
      elif i <= 255:
        lengths[i] = 9
      elif i <= 279:
        lengths[i] = 7
      else:
        lengths[i] = 8
    lengths

  fixedDistanceCodeLengths = block:
    var lengths = newSeq[uint8](maxDistanceCodes)
    for i in 0 ..< lengths.len:
      lengths[i] = 5
    lengths

  fastBits = 9
  fastMask = (1 shl fastBits) - 1

  inflateWindowSize = 32768 # Max deflate back-reference distance (RFC 1951)
  inflateChunkSize = 32768
  # Room for the longest match (258) plus copy64's 13-byte overwrite slack
  inflateMatchRoom = 288
  inflateBufferSize = inflateWindowSize + inflateChunkSize + inflateMatchRoom

  romInflater = defined(frameosEmbedded) or defined(pixieRomInflater)
    ## The streams are inflated by the ESP32 ROM's tinfl, not by this module.

type
  InflateOnData* = proc (data: openArray[uint8]) {.gcsafe, raises: [PixieError].}

  InflateSegment* = object
    ## One piece of a compressed stream. Lets callers hand over data that is
    ## not contiguous in memory (e.g. a PNG's many IDAT chunks) without
    ## first concatenating it into one big allocation.
    data*: ptr UncheckedArray[uint8]
    len*: int

  InflatePull* = proc (): InflateSegment {.gcsafe, raises: [PixieError].}
    ## Pull callback for streaming input: returns the next segment of the
    ## compressed stream, or a segment with len <= 0 at end of input. Each
    ## segment is consumed fully before the next pull, so the callback may
    ## reuse the same backing buffer (e.g. one file-read buffer) every call.

  BitStreamReader = object
    segments: seq[InflateSegment]
    pull: InflatePull
    segIndex: int
    src: ptr UncheckedArray[uint8] # Current segment's data
    len, pos: int                  # Current segment's length and read position
    when (defined(arm64) and defined(macosx)) or sizeof(int) == 4:
      bitBuffer: uint32
    else:
      bitBuffer: uint64
    bitsBuffered: int

  Huffman = object
    firstCode, firstSymbol: array[16, uint16]
    maxCodes: array[17, uint32]
    values: array[288, uint16]
    fast: array[1 shl fastBits, uint16]

  InflateStreamState = object
    buf: string
    op: int      # Write position; buf[0 ..< op] is not yet emitted
    emitted: int # Total bytes handed to onData so far
    onData: InflateOnData
    dict: ptr UncheckedArray[uint8] # A preset dictionary, read in place:
    dictLen: int                    # the bytes before the output's first

template failStream() =
  failPixie("Invalid buffer, unable to uncompress")

template failStreamEOF() =
  failPixie("Cannot read further, at end of buffer")

when defined(release):
  {.push checks: off.}

proc read64(src: ptr UncheckedArray[uint8], ip: int): uint64 {.inline.} =
  copyMem(result.addr, src[ip].unsafeAddr, 8)

proc write64(dst: ptr UncheckedArray[uint8], op: int, v: uint64) {.inline.} =
  copyMem(dst[op].unsafeAddr, v.unsafeAddr, 8)

proc copy64(dst, src: ptr UncheckedArray[uint8], op, ip: int) {.inline.} =
  write64(dst, op, read64(src, ip))

proc advanceSegment(b: var BitStreamReader): bool =
  ## Moves to the next non-empty segment. Returns false at end of input.
  while b.segIndex + 1 < b.segments.len:
    inc b.segIndex
    let segment = b.segments[b.segIndex]
    if segment.len > 0:
      b.src = segment.data
      b.len = segment.len
      b.pos = 0
      return true
  if b.pull != nil:
    let segment = b.pull()
    if segment.len > 0 and segment.data != nil:
      b.src = segment.data
      b.len = segment.len
      b.pos = 0
      return true
    b.pull = nil
  false

proc initBitStreamReader(segments: openArray[InflateSegment]): BitStreamReader =
  result = BitStreamReader(segments: @segments, segIndex: -1)
  if not result.advanceSegment():
    # No data at all; leave an empty current segment so reads hit EOF paths
    result.src = nil
    result.len = 0
    result.pos = 0

proc initBitStreamReader(pull: InflatePull): BitStreamReader =
  result = BitStreamReader(segIndex: -1, pull: pull)
  if not result.advanceSegment():
    result.src = nil
    result.len = 0
    result.pos = 0

proc fillBitBufferSlow(b: var BitStreamReader) =
  ## Byte-at-a-time refill for segment boundaries and the end of the stream.
  ## Bits above bitsBuffered are always either zero or the true next stream
  ## bits (see fillBitBuffer), so OR-ing the same byte again is harmless.
  let bufferBitSize = sizeof(b.bitBuffer) * 8
  while b.bitsBuffered <= bufferBitSize - 8:
    if b.pos >= b.len:
      if not b.advanceSegment():
        return # At end of input: consumers drive bitsBuffered negative
      continue
    b.bitBuffer = b.bitBuffer or
      (typeof(b.bitBuffer)(b.src[b.pos]) shl b.bitsBuffered)
    inc b.pos
    b.bitsBuffered += 8

proc fillBitBuffer(b: var BitStreamReader) {.inline.} =
  # Fast path: a whole bit-buffer's worth of bytes remains in the current
  # segment. Loads the full word; bits beyond the bytes accounted for are the
  # true next stream bytes, so the next fill ORs identical values over them.
  if b.pos + sizeof(b.bitBuffer) <= b.len:
    let
      bufferBitSize = sizeof(b.bitBuffer).uint * 8
      bytesNeeded = cast[int]((bufferBitSize - cast[uint](b.bitsBuffered)) div 8)
    var src: typeof(b.bitBuffer)
    copyMem(src.addr, b.src[b.pos].addr, sizeof(src))
    b.bitBuffer = b.bitBuffer or (src shl b.bitsBuffered)
    b.pos += bytesNeeded
    b.bitsBuffered += 8 * bytesNeeded
  else:
    b.fillBitBufferSlow()

proc readBits(
  b: var BitStreamReader,
  bits: int,
  fillBitBuffer: static[bool] = true
): uint16 {.inline.} =
  assert bits >= 0 and bits <= 16

  when fillBitBuffer:
    b.fillBitBuffer()

  result = (b.bitBuffer and ((1.uint32 shl bits) - 1)).uint16
  b.bitBuffer = b.bitBuffer shr bits
  b.bitsBuffered -= bits # Can go negative if we've read past the end

proc readBytes(b: var BitStreamReader, dst: pointer, len: int) =
  if b.bitsBuffered mod 8 != 0:
    failPixie("Must be at a byte boundary")

  let dst = cast[ptr UncheckedArray[uint8]](dst)
  var i = 0
  # Drain whole bytes already sitting in the bit buffer (they may have been
  # loaded from an earlier segment, so rewinding pos is not an option)
  while i < len and b.bitsBuffered >= 8:
    dst[i] = uint8(b.bitBuffer and 0xff)
    b.bitBuffer = b.bitBuffer shr 8
    b.bitsBuffered -= 8
    inc i
  if b.bitsBuffered == 0:
    b.bitBuffer = 0 # Clear any true-next-byte bits loaded beyond bitsBuffered
  # Copy the rest straight from the segments
  while i < len:
    if b.pos >= b.len:
      if not b.advanceSegment():
        failStreamEOF()
      continue
    let take = min(len - i, b.len - b.pos)
    copyMem(dst[i].addr, b.src[b.pos].addr, take)
    i += take
    b.pos += take

proc skipRemainingBitsInCurrentByte(b: var BitStreamReader) =
  let mod8 = b.bitsBuffered mod 8
  if mod8 != 0:
    b.bitsBuffered -= mod8
    b.bitBuffer = b.bitBuffer shr mod8

proc initHuffman(codeLengths: openArray[uint8]): Huffman =
  ## See https://raw.githubusercontent.com/madler/zlib/master/doc/algorithm.txt
  var histogram: array[17, uint16]
  for i in 0 ..< codeLengths.len:
    inc histogram[codeLengths[i]]
  histogram[0] = 0

  for i in 1 ..< 16:
    if histogram[i] > (1.uint16 shl i):
      failStream()

  var
    code: uint32
    k: uint16
    nextCode: array[16, uint32]
  for i in 1 ..< 16:
    nextCode[i] = code
    result.firstCode[i] = code.uint16
    result.firstSymbol[i] = k
    code = code + histogram[i]
    if histogram[i] > 0.uint16 and code - 1 >= (1.uint32 shl i):
      failStream()
    result.maxCodes[i] = (code shl (16 - i))
    code = code shl 1
    k += histogram[i]

  result.maxCodes[16] = 1 shl 16

  for i, len in codeLengths:
    if len > 0.uint8:
      let symbolId =
        nextCode[len] - result.firstCode[len] + result.firstSymbol[len]
      result.values[symbolId] = i.uint16
      if len <= fastBits:
        let fast = (len.uint16 shl fastBits) or i.uint16
        var k = reverseBits(nextCode[len].uint16) shr (16.uint16 - len)
        while k < (1 shl fastBits):
          result.fast[k] = fast
          k += (1.uint16 shl len)
      inc nextCode[len]

proc decodeSymbolSlow(b: var BitStreamReader, h: Huffman): uint16 =
  let
    k = reverseBits(b.bitBuffer.uint16)
    maxCodeLength = h.maxCodes.len.uint16
  var codeLength = fastBits.uint16 + 1
  while codeLength < maxCodeLength:
    if k.uint32 < h.maxCodes[codeLength]:
      break
    inc codeLength

  if codeLength >= 16.uint16:
    # Let the callers' checks on the return value raise
    return uint16.high

  let symbolId =
    (k shr (16.uint16 - codeLength)) -
    h.firstCode[codeLength] +
    h.firstSymbol[codeLength]

  result = h.values[symbolId]
  b.bitBuffer = b.bitBuffer shr codeLength
  b.bitsBuffered -= codeLength.int

proc decodeSymbol(b: var BitStreamReader, h: Huffman): uint16 {.inline.} =
  let fast = h.fast[b.bitBuffer and fastMask]
  if fast > 0.uint16:
    let codeLength = fast shr fastBits
    result = fast and fastMask
    b.bitBuffer = b.bitBuffer shr codeLength
    b.bitsBuffered -= codeLength.int
  else: # Slow path
    result = b.decodeSymbolSlow(h)

proc totalOut(s: InflateStreamState): int {.inline.} =
  s.emitted + s.op

proc flushWindow(s: var InflateStreamState) =
  ## Emits everything except the trailing window, then slides the window to
  ## the front of the buffer. Back-references only reach inflateWindowSize
  ## bytes back, so the retained tail is all the history the stream needs.
  let emitLen = s.op - inflateWindowSize
  if emitLen <= 0:
    # Only a buffer smaller than the window fills up before it has a window
    # to keep (inflateToString's, for an output known to be small): the
    # stream holds more than it said.
    failStream()
  s.onData(s.buf.toOpenArrayByte(0, emitLen - 1))
  s.emitted += emitLen
  moveMem(s.buf[0].addr, s.buf[emitLen].addr, inflateWindowSize)
  s.op = inflateWindowSize

proc finishStream(s: var InflateStreamState) =
  if s.op > 0:
    s.onData(s.buf.toOpenArrayByte(0, s.op - 1))
    s.emitted += s.op
    s.op = 0

proc inflateBlockStream(
  s: var InflateStreamState,
  b: var BitStreamReader,
  fixedCodes: bool
) =
  var literalsHuffman, distancesHuffman: Huffman
  if fixedCodes:
    literalsHuffman = initHuffman(fixedLitLenCodeLengths)
    distancesHuffman = initHuffman(fixedDistanceCodeLengths)
  else:
    let
      hlit = b.readBits(5).int + 257
      hdist = b.readBits(5).int + 1
      hclen = b.readBits(4).int + 4

    if hlit > maxLitLenCodes:
      failStream()

    if hdist > maxDistanceCodes:
      failStream()

    var clcls: array[19, uint8]
    for i in 0 ..< hclen:
      clcls[clclOrder[i]] = b.readBits(3).uint8

    let clclsHuffman = initHuffman(clcls)

    var
      unpacked: array[320, uint8]
      i: int
    while i != hlit + hdist:
      if b.bitsBuffered < 15:
        b.fillBitBuffer()
      let symbol = decodeSymbol(b, clclsHuffman)
      if b.bitsBuffered < 0:
        failStreamEOF()
      if symbol <= 15:
        unpacked[i] = symbol.uint8
        inc i
      elif symbol == 16:
        if i == 0:
          failStream()
        let
          prev = unpacked[i - 1]
          repeatCount = b.readBits(2).int + 3
        if i + repeatCount > unpacked.len:
          failStream()
        for _ in 0 ..< repeatCount:
          unpacked[i] = prev
          inc i
      elif symbol == 17:
        let repeatZeroCount = b.readBits(3).int + 3
        i += repeatZeroCount
      elif symbol == 18:
        let repeatZeroCount = b.readBits(7).int + 11
        i += repeatZeroCount
      else:
        failPixie("Invalid symbol")

      if i > hlit + hdist:
        failStream()

    literalsHuffman = initHuffman(unpacked.toOpenArray(0, hlit - 1))
    distancesHuffman = initHuffman(unpacked.toOpenArray(hlit, hlit + hdist - 1))

  while true:
    if b.bitsBuffered < 15:
      b.fillBitBuffer()
    let symbol = decodeSymbol(b, literalsHuffman)
    if b.bitsBuffered < 0:
      failStreamEOF()
    if symbol <= 255:
      if s.op >= s.buf.len:
        s.flushWindow()
      s.buf[s.op] = symbol.char
      inc s.op
    elif symbol == 256:
      break
    else:
      b.fillBitBuffer()

      let lengthIdx = (symbol - 257).int
      if lengthIdx >= baseLengths.len:
        failStream()

      let copyLength = (
        baseLengths[lengthIdx] +
        b.readBits(baseLengthsExtraBits[lengthIdx].int, false) # Up to 5
      ).int

      let distanceIdx = decodeSymbol(b, distancesHuffman) # Up to 15
      if distanceIdx >= baseDistances.len.uint16:
        failStream()

      when sizeof(b.bitBuffer) == 4:
        if b.bitsBuffered < 13:
          b.fillBitBuffer()

      let distance = (
        baseDistances[distanceIdx] +
        b.readBits(baseDistanceExtraBits[distanceIdx].int, false) # Up to 13
      ).int

      if distance > s.totalOut:
        # Back past the output's first byte: into the preset dictionary,
        # which comes before it. Nothing was emitted yet (a flush leaves a
        # whole window behind, and a distance reaches no further), so the
        # output starts at buf[0].
        let start = s.op - distance
        if s.emitted != 0 or -start > s.dictLen or s.op + copyLength > s.buf.len:
          failStream()
        for i in 0 ..< copyLength:
          let at = start + i
          s.buf[s.op + i] =
            if at < 0: s.dict[s.dictLen + at].char
            else: s.buf[at]
        s.op += copyLength
        continue

      # Min match is 3 so leave room to overwrite by 13
      if s.op + copyLength + 13 > s.buf.len:
        s.flushWindow()
        # Only the full buffer flushes (workingBufferLen), and it keeps a
        # match's room past the window; checked here, once per flush, so no
        # buffer can ever be written past.
        if s.op + copyLength + 13 > s.buf.len:
          failStream()

      # After a flush s.op >= inflateWindowSize >= distance, so the
      # back-reference always lands inside the buffer
      let dst = cast[ptr UncheckedArray[uint8]](s.buf[0].addr)

      if copyLength <= 16 and distance >= 8:
        copy64(dst, dst, s.op, s.op - distance)
        copy64(dst, dst, s.op + 8, s.op - distance + 8)
      else:
        var
          copyFrom = s.op - distance
          copyTo = s.op
          remaining = copyLength
        while copyTo - copyFrom < 8:
          copy64(dst, dst, copyTo, copyFrom)
          remaining -= copyTo - copyFrom
          copyTo += copyTo - copyFrom
        while remaining > 0:
          copy64(dst, dst, copyTo, copyFrom)
          copyFrom += 8
          copyTo += 8
          remaining -= 8
      s.op += copyLength

proc inflateNoCompressionStream(
  s: var InflateStreamState,
  b: var BitStreamReader
) =
  b.skipRemainingBitsInCurrentByte()
  var len = b.readBits(16).int
  let nlen = b.readBits(16).int
  if len + nlen != 65535:
    failStream()
  while len > 0:
    if s.op >= s.buf.len:
      s.flushWindow()
    let take = min(len, s.buf.len - s.op)
    b.readBytes(s.buf[s.op].addr, take)
    s.op += take
    len -= take

proc workingBufferLen(asked: int): int =
  ## The working buffer for an output told to need `asked` bytes. A buffer no
  ## bigger than the window never flushes (a stream that outgrows it is
  ## refused), and one bigger than the window must keep a whole match's room
  ## past the window after every flush: a buffer in between would let the
  ## match after a flush write past its end. So anything over the window
  ## gets the full buffer.
  if asked > 0 and asked <= inflateWindowSize: asked
  else: inflateBufferSize

when romInflater:
  # The ROM's inflater.
  #
  # tinfl_decompress is a coroutine: it is given what there is of the input
  # and of the room for output, and returns when either runs out. It keeps
  # its 11 KB of state (three Huffman tables) where it is told, so this
  # module's own tables, on the stack, are not made.
  #
  # Two ways of calling it, by workingBufferLen as before:
  # - an output said to be no longer than the window is inflated in a buffer
  #   of that size, which tinfl is told does not wrap. A preset dictionary
  #   stands before the output in it, so a reference back into the dictionary
  #   reads it and one back past it is refused, by tinfl.
  # - anything else goes through a 32 KB window that wraps: tinfl fills it,
  #   it is handed over whole, and tinfl fills it again. A reference back
  #   wraps with it, so a preset dictionary is put at its end, where "before
  #   the first byte" is. tinfl checks no reference here: one back past the
  #   stream's first byte (and past the dictionary) reads the window as it
  #   was made, zeros, where this module's own code refuses the stream.
  #
  # The ROM's tinfl is miniz 1.15's, of 2013, and cannot be mended. Three
  # things it does with a stream no deflater writes, and what is done here:
  # - A length code of 286 or 287 (the fixed tree has them, RFC 1951 gives
  #   them no meaning) is a match of no bytes to it, and its copy loop writes
  #   three bytes before it looks: up to three bytes past the room it was
  #   given when it stands at its end. So the room has `tinflSpill` bytes
  #   more than tinfl is told of, and an output that says it went past its
  #   room is refused. (With room for them the three bytes are a match of
  #   three, and the stream goes on: this module's own code refuses it.)
  # - A tree with one code leaves the other bit patterns to mean "literal 0,
  #   of no bits": such a stream writes zeros for ever and reads nothing. A
  #   call that filled half a window and took no input is that (32 bits, all
  #   tinfl holds between calls, are 16 matches at most: 4128 bytes), and is
  #   refused. Only the window has it: any other room ends.
  # - Told that no more input follows, it reads zeros past the end. It is
  #   always told more follows, and when it asks and there is none the stream
  #   is cut short, which is refused as before.
  # tests/test_inflate_rom.nim has a stream of each.
  when not defined(frameosEmbedded):
    # A host has no ROM: miniz 1.15's tinfl, as its source has it.
    import std/os
    const tinflDir = currentSourcePath().parentDir.parentDir.parentDir / "tests" / "tinfl"
    {.passC: "-I" & quoteShell(tinflDir).}
    {.compile: tinflDir / "tinfl.c".}

  type TinflState {.importc: "tinfl_decompressor", header: "miniz.h".} = object
    m_state: uint32

  proc tinfl_decompress(
    r: ptr TinflState, input: pointer, inputLen: ptr csize_t,
    outputStart, output: pointer, outputLen: ptr csize_t, flags: uint32
  ): cint {.importc, header: "miniz.h".}

  const
    tinflHasMoreInput = 2'u32
    tinflDoesNotWrap = 4'u32
    tinflDone = 0
    tinflNeedsMoreInput = 1
    tinflHasMoreOutput = 2
    tinflSpill = 8 # the three bytes a match of none can write past its room
    tinflStall = inflateWindowSize div 2

  proc nextByte(b: var BitStreamReader): int =
    ## The stream's next byte, or -1 at its end.
    while b.pos >= b.len:
      if not b.advanceSegment():
        return -1
    result = b.src[b.pos].int
    inc b.pos

  proc romInflateStream(
    onData: InflateOnData,
    b: var BitStreamReader,
    bufLen: int,
    dict: ptr UncheckedArray[uint8],
    dictLen: int
  ) =
    let
      wraps = workingBufferLen(bufLen) == inflateBufferSize
      room = if wraps: inflateWindowSize else: bufLen
      before = if wraps: 0 else: dictLen # the dictionary, before the output
      stateLen = sizeof(TinflState)
    # tinfl's state, then the room, in one piece: zeros, as tinfl_init leaves
    # its state and as an unwritten window has to read.
    var mem = newString(stateLen + before + room + tinflSpill)
    let
      state = cast[ptr TinflState](mem[0].addr)
      start = cast[ptr UncheckedArray[uint8]](mem[stateLen].addr)
      flags = tinflHasMoreInput or (if wraps: 0'u32 else: tinflDoesNotWrap)
    if dictLen > 0:
      if wraps:
        let kept = min(dictLen, inflateWindowSize)
        copyMem(start[inflateWindowSize - kept].addr, dict[dictLen - kept].addr, kept)
      else:
        copyMem(start, dict, dictLen)
    var at = 0 # bytes of output in the room, not handed over yet
    while true:
      var
        inputLen = csize_t(b.len - b.pos)
        outputLen = csize_t(room - at)
      let status = tinfl_decompress(
        state, (if b.src == nil: nil else: b.src[b.pos].addr), inputLen.addr,
        start, start[before + at].addr, outputLen.addr, flags
      ).int
      b.pos += inputLen.int
      if outputLen.int > room - at:
        failStream()
      at += outputLen.int
      if status == tinflDone:
        break
      elif status == tinflNeedsMoreInput:
        if not b.advanceSegment():
          failStreamEOF()
      elif status == tinflHasMoreOutput:
        if not wraps or (inputLen == 0 and outputLen.int >= tinflStall):
          # It holds more than it said, or it writes without reading.
          failStream()
        onData(toOpenArray(start, 0, at - 1))
        at = 0
      else:
        failStream()
    if at > 0:
      onData(toOpenArray(start, before, before + at - 1))

proc inflateStream(
  onData: InflateOnData,
  b: var BitStreamReader,
  bufLen = inflateBufferSize,
  dict: ptr UncheckedArray[uint8] = nil,
  dictLen = 0
) =
  when romInflater:
    romInflateStream(onData, b, bufLen, dict, dictLen)
  else:
    var
      s = InflateStreamState(
        buf: newString(workingBufferLen(bufLen)), onData: onData, dict: dict, dictLen: dictLen
      )
      finalBlock: bool
    while not finalBlock:
      let
        bfinal = b.readBits(1)
        btype = b.readBits(2)

      if bfinal != 0.uint16:
        finalBlock = true

      case btype:
      of 0: # No compression
        inflateNoCompressionStream(s, b)
      of 1: # Compressed with fixed Huffman codes
        inflateBlockStream(s, b, true)
      of 2: # Compressed with dynamic Huffman codes
        inflateBlockStream(s, b, false)
      else:
        failPixie("Invalid block header")

    s.finishStream()

proc uncompressZlibFrom(
  onData: InflateOnData,
  b: var BitStreamReader,
  bufLen = inflateBufferSize
) {.raises: [PixieError].} =
  when romInflater:
    # Two bytes, and no more: the rest of the input is tinfl's to read.
    let
      first = b.nextByte()
      second = b.nextByte()
    if first < 0 or second < 0:
      failStreamEOF()
    let
      cmf = first.uint8
      flg = second.uint8
  else:
    let
      cmf = b.readBits(8).uint8
      flg = b.readBits(8).uint8
    if b.bitsBuffered < 0:
      failStreamEOF()
  let
    cm = cmf and 0b00001111
    cinfo = cmf shr 4

  if cm != 8: # DEFLATE
    failPixie("Unsupported compression method")

  if cinfo > 7.uint8:
    failPixie("Invalid compression info")

  if ((cmf.uint16 * 256) + flg.uint16) mod 31 != 0:
    failPixie("Invalid header")

  if (flg and 0b00100000) != 0: # FDICT
    failPixie("Preset dictionary is not yet supported")

  inflateStream(onData, b, bufLen)

proc uncompressStreamZlib*(
  onData: InflateOnData,
  segments: openArray[InflateSegment]
) {.raises: [PixieError].} =
  ## Uncompresses a zlib stream split across any number of segments (e.g. a
  ## PNG's IDAT chunks), emitting output through onData in order as it is
  ## decompressed. Peak memory stays at a fixed ~64KB working buffer
  ## regardless of the uncompressed size; the segments are never copied
  ## into a contiguous buffer.
  var total = 0
  for segment in segments:
    total += segment.len
  if total < 6:
    failStream()

  var b = initBitStreamReader(segments)
  uncompressZlibFrom(onData, b)

proc uncompressStreamZlib*(
  onData: InflateOnData,
  pull: InflatePull
) {.raises: [PixieError].} =
  ## Uncompresses a zlib stream whose input arrives on demand from `pull`
  ## (e.g. read from a file), emitting output through onData in order as it
  ## is decompressed. Only the pull callback's current segment is held at a
  ## time, so neither the compressed input nor the output ever needs to fit
  ## in memory.
  var b = initBitStreamReader(pull)
  uncompressZlibFrom(onData, b)

proc uncompressStreamDeflate*(
  onData: InflateOnData,
  pull: InflatePull
) {.raises: [PixieError].} =
  ## Uncompresses a raw deflate stream (no zlib header or trailer: a ZIP
  ## member's data) whose input arrives on demand from `pull`, as the zlib
  ## overload does. onData may raise to stop early: nothing past the bytes it
  ## has been handed is decompressed.
  var b = initBitStreamReader(pull)
  inflateStream(onData, b)

proc uncompressStreamZlib*(
  onData: InflateOnData,
  src: pointer,
  len: int
) {.raises: [PixieError].} =
  ## Uncompresses a contiguous zlib stream; see the segmented overload.
  let segment = [InflateSegment(
    data: cast[ptr UncheckedArray[uint8]](src), len: len
  )]
  uncompressStreamZlib(onData, segment)

proc inflateToString(
  b: var BitStreamReader, zlib: bool, expected: int,
  dict: ptr UncheckedArray[uint8] = nil, dictLen = 0, limit = 0
): string {.raises: [PixieError].} =
  ## The whole output in one string. `expected`, when known, sizes it once,
  ## and an output smaller than the window is inflated in a buffer of its own
  ## size instead of the 64 KB one (a font block is 2 KB). `limit`, when
  ## known, is the most the output may be: a stream that says more is
  ## refused before it is kept, not after it filled memory.
  var output = newStringOfCap(max(expected, 0))
  let onData = proc (data: openArray[uint8]) {.gcsafe, raises: [PixieError].} =
    if data.len > 0:
      let at = output.len
      if limit > 0 and data.len > limit - at:
        failPixie("Compressed data is longer than it says")
      output.setLen(at + data.len)
      copyMem(output[at].addr, data[0].unsafeAddr, data.len)
  let bufLen =
    if expected > 0: expected + inflateMatchRoom
    else: inflateBufferSize
  if zlib:
    uncompressZlibFrom(onData, b, bufLen)
  else:
    inflateStream(onData, b, bufLen, dict, dictLen)
  move output

proc uncompressZlib*(
  segments: openArray[InflateSegment], expected = 0, limit = 0
): string {.raises: [PixieError].} =
  ## A zlib stream split across segments (a PNG's IDAT chunks), uncompressed
  ## into one string; `expected` is the output's length when known, `limit`
  ## the most it may be.
  var total = 0
  for segment in segments:
    total += segment.len
  if total < 6:
    failStream()
  var b = initBitStreamReader(segments)
  inflateToString(b, true, expected, limit = limit)

proc uncompressDeflate*(
  src: pointer, len: int, expected = 0, dict: pointer = nil, dictLen = 0
): string {.raises: [PixieError].} =
  ## A raw deflate stream (no zlib header or trailer) uncompressed into one
  ## string; `expected` is the output's length when known. `dict` is the
  ## preset dictionary the stream was deflated against (zlib's
  ## `deflateSetDictionary`), `dictLen` bytes read where they lie: an indexed
  ## font's raw blocks, for the blocks deflated against them.
  let segment = [InflateSegment(data: cast[ptr UncheckedArray[uint8]](src), len: len)]
  var b = initBitStreamReader(segment)
  inflateToString(b, false, expected, cast[ptr UncheckedArray[uint8]](dict), dictLen)

when defined(release):
  {.pop.}
