## The frames between the engine and its system agent (system_agent/wire.nim): what
## is encoded is what is decoded, however the stream is cut, and bytes that
## are not frames end as `dsBroken` or `dsNeedMore`, never as a read outside
## the buffer or a frame bigger than the cap.
import std/[random, unittest]
import ../protocol
import ../wire

proc sample(rng: var Rand): Frame =
  result = Frame(kind: FrameKind(rng.rand(1 .. 4)), ok: rng.rand(1) == 1,
                 verb: uint16(rng.rand(0 .. 65535)), id: uint32(rng.rand(0 .. int(high(int32)))))
  for i in 0 ..< rng.rand(0 .. 6):
    var field = newString(rng.rand(0 .. 300))
    for j in 0 ..< field.len:
      field[j] = char(rng.rand(0 .. 255))
    result.fields.add(field)

proc decodeAll(stream: string, cut: int): seq[Frame] =
  ## Feeds `stream` in pieces of `cut` bytes.
  var decoder: Decoder
  var at = 0
  while at < stream.len:
    let stop = min(at + cut, stream.len)
    decoder.feed(stream.toOpenArray(at, stop - 1))
    at = stop
    while true:
      var frame: Frame
      case decoder.next(frame)
      of dsNeedMore: break
      of dsBroken: raise newException(ValueError, "broken at " & $at)
      of dsFrame: result.add(frame)
  doAssert decoder.pendingBytes == 0

suite "system agent wire":
  test "a frame comes back as it went":
    let frame = Frame(kind: fkRequest, verb: 7, id: 0xDEADBEEF'u32,
                      fields: @["Europe/Tallinn", "", "\0\1\2", "caf\xc3\xa9"])
    var decoder: Decoder
    decoder.feed(encode(frame))
    var back: Frame
    check decoder.next(back) == dsFrame
    check back == frame
    check decoder.next(back) == dsNeedMore
    check back.field(0) == "Europe/Tallinn"
    check back.field(9) == ""

  test "a reply keeps its outcome and an event has no id":
    var decoder: Decoder
    decoder.feed(encode(Frame(kind: fkReply, ok: true, verb: 1, id: 5)))
    decoder.feed(encode(Frame(kind: fkReply, ok: false, verb: 1, id: 6, fields: @["no"])))
    decoder.feed(encode(Frame(kind: fkEvent, verb: 1, fields: @["1.5", "x", "{}"])))
    var frame: Frame
    check decoder.next(frame) == dsFrame
    check frame.ok and frame.id == 5
    check decoder.next(frame) == dsFrame
    check (not frame.ok) and frame.field(0) == "no"
    check decoder.next(frame) == dsFrame
    check frame.kind == fkEvent and frame.id == 0 and frame.fields.len == 3

  test "any cut of a stream gives the same frames":
    var rng = initRand(20261230)
    var frames: seq[Frame]
    var stream = ""
    for i in 0 ..< 200:
      frames.add(sample(rng))
      stream.add(encode(frames[^1]))
    for cut in [1, 2, 3, 7, 8, 9, 64, 1000, stream.len]:
      check decodeAll(stream, cut) == frames

  test "a frame over the cap is not sent and not read":
    var big = Frame(kind: fkRequest, fields: @[newString(MaxFrameBytes)])
    check encode(big) == ""
    big.fields = @[newString(MaxFrameBytes - FrameHeaderBytes - 4)]
    check encode(big).len == 4 + MaxFrameBytes
    var many = Frame(kind: fkRequest)
    for i in 0 .. MaxFrameFields:
      many.fields.add("")
    check encode(many) == ""
    # A length past the cap is refused before a byte of it is waited for.
    var decoder: Decoder
    decoder.feed("\x01\x00\x10\x00")
    var frame: Frame
    check decoder.next(frame) == dsBroken
    # And one below the header is no frame either.
    var short: Decoder
    short.feed("\x07\x00\x00\x00abcdefg")
    check short.next(frame) == dsBroken

  test "a field that says more than the frame holds is refused":
    var bytes = encode(Frame(kind: fkRequest, fields: @["abc"]))
    # The field's length is the four bytes after the header.
    bytes[4 + FrameHeaderBytes] = '\xff'
    var decoder: Decoder
    decoder.feed(bytes)
    var frame: Frame
    check decoder.next(frame) == dsBroken
    # A kind this build has none for.
    var unknown = encode(Frame(kind: fkRequest))
    unknown[4] = '\x09'
    var other: Decoder
    other.feed(unknown)
    check other.next(frame) == dsBroken

  test "random bytes never read outside the buffer":
    # With bounds checks on (a test build): a wrong index raises here.
    var rng = initRand(7)
    for round in 0 ..< 20000:
      var bytes = newString(rng.rand(0 .. 64))
      for i in 0 ..< bytes.len:
        bytes[i] = char(rng.rand(0 .. 255))
      # Half the time a small stated length, so the field walk is reached.
      if bytes.len >= 4 and rng.rand(1) == 0:
        bytes[0] = char(rng.rand(0 .. 60)); bytes[1] = '\0'; bytes[2] = '\0'; bytes[3] = '\0'
      var decoder: Decoder
      decoder.feed(bytes)
      var frame: Frame
      for step in 0 ..< 8:
        if decoder.next(frame) != dsFrame:
          break
        check encodedBytes(frame) <= MaxFrameBytes

  test "a mutated stream of real frames ends broken, short or as frames":
    var rng = initRand(99)
    for round in 0 ..< 5000:
      var stream = ""
      for i in 0 ..< 4:
        stream.add(encode(sample(rng)))
      for flips in 0 ..< rng.rand(1 .. 4):
        stream[rng.rand(0 ..< stream.len)] = char(rng.rand(0 .. 255))
      var decoder: Decoder
      decoder.feed(stream)
      var frame: Frame
      var steps = 0
      while decoder.next(frame) == dsFrame:
        steps += 1
        check steps <= 64

  test "verbs and events are numbers this build knows":
    var verb: SystemVerb
    check verbOf(uint16(ord(svPing)), verb) and verb == svPing
    check verbOf(uint16(ord(high(SystemVerb))), verb)
    check not verbOf(0, verb)
    check not verbOf(uint16(ord(high(SystemVerb)) + 1), verb)
    var event: SystemEvent
    check eventOf(uint16(ord(seLog)), event)
    check not eventOf(0, event)
    check laneOf(svPing) == slInline
    check systemAgentHello().len > 0
