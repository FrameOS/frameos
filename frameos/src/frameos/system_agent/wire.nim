## The frames the engine and its system agent exchange (docs/system-agent.md
## "How it works").
##
## One frame is a length and a payload:
##
##   frame   := n:u32le | payload[n]
##   payload := kind:u8 | flags:u8 | verb:u16le | id:u32le | field*
##   field   := len:u32le | bytes[len]
##
## The fields run to the end of the payload. A field is bytes: a text, a
## number as its digits, "1" or "" for a flag. Nothing here knows what a verb
## means, and nothing here allocates more than the frame it was handed: a
## length over `MaxFrameBytes` is a broken channel, not a buffer to grow.
##
## Both ends are the same binary (the agent is `/proc/self/exe agent`), so
## there is no version field in a frame: the hello says which build is
## talking and the engine refuses another (protocol.nim).
##
## Pure: no socket, no thread, no global. `test_agent_wire.nim` holds it to
## random bytes and to every cut of a stream.

const
  FrameHeaderBytes* = 8
  MaxFrameBytes* = 1024 * 1024
    ## The payload's cap. What crosses is small: a verb and a few words, a
    ## log line, an upgrade's status. A megabyte is a scan's list on the
    ## noisiest street with room to spare.
  MaxFrameFields* = 256

type
  FrameKind* = enum
    fkHello = 1   ## the agent's first frame: the build it is
    fkRequest = 2 ## engine to agent: do this, answer under this id
    fkReply = 3   ## agent to engine: the answer to that id
    fkEvent = 4   ## agent to engine, unasked: a log line, a fact that moved

  Frame* = object
    kind*: FrameKind
    ok*: bool      ## a reply's outcome; false on every other kind
    verb*: uint16  ## which request or event (protocol.nim)
    id*: uint32    ## a request's id and its reply's; 0 on an event
    fields*: seq[string]

  DecodeStatus* = enum
    dsNeedMore ## no whole frame in the buffer yet
    dsFrame    ## `frame` holds the next one
    dsBroken   ## the stream is not frames: close it

  Decoder* = object
    ## The bytes read and not yet made frames of.
    buffer: string
    at: int

const FlagOk = 1'u8

proc putU16(target: var string, value: uint16) =
  target.add(char(value and 0xff))
  target.add(char((value shr 8) and 0xff))

proc putU32(target: var string, value: uint32) =
  target.add(char(value and 0xff))
  target.add(char((value shr 8) and 0xff))
  target.add(char((value shr 16) and 0xff))
  target.add(char((value shr 24) and 0xff))

proc u16At(source: string, at: int): uint16 =
  uint16(source[at]) or (uint16(source[at + 1]) shl 8)

proc u32At(source: string, at: int): uint32 =
  uint32(source[at]) or (uint32(source[at + 1]) shl 8) or
    (uint32(source[at + 2]) shl 16) or (uint32(source[at + 3]) shl 24)

proc encodedBytes*(frame: Frame): int =
  ## The payload's size, without its length prefix.
  result = FrameHeaderBytes
  for field in frame.fields:
    result += 4 + field.len

proc encode*(frame: Frame): string =
  ## The frame as bytes, or "" for one that may not be sent: over the cap or
  ## with too many fields. The caller answers that with an error of its own.
  if frame.fields.len > MaxFrameFields:
    return ""
  let payload = encodedBytes(frame)
  if payload > MaxFrameBytes:
    return ""
  result = newStringOfCap(4 + payload)
  result.putU32(uint32(payload))
  result.add(char(ord(frame.kind)))
  result.add(char(if frame.ok: FlagOk else: 0'u8))
  result.putU16(frame.verb)
  result.putU32(frame.id)
  for field in frame.fields:
    result.putU32(uint32(field.len))
    result.add(field)

proc feed*(decoder: var Decoder, data: openArray[char]) =
  ## More bytes off the channel.
  if decoder.at > 0 and decoder.at == decoder.buffer.len:
    decoder.buffer.setLen(0)
    decoder.at = 0
  elif decoder.at > 64 * 1024:
    # What was read is let go once it is worth a copy.
    decoder.buffer = decoder.buffer[decoder.at .. ^1]
    decoder.at = 0
  let start = decoder.buffer.len
  decoder.buffer.setLen(start + data.len)
  for i in 0 ..< data.len:
    decoder.buffer[start + i] = data[i]

proc pendingBytes*(decoder: Decoder): int =
  decoder.buffer.len - decoder.at

proc next*(decoder: var Decoder, frame: var Frame): DecodeStatus =
  ## The next whole frame of what was fed, if there is one.
  let have = decoder.buffer.len - decoder.at
  if have < 4:
    return dsNeedMore
  let stated = u32At(decoder.buffer, decoder.at)
  if stated < uint32(FrameHeaderBytes) or stated > uint32(MaxFrameBytes):
    return dsBroken
  let payload = int(stated)
  if have - 4 < payload:
    return dsNeedMore
  var at = decoder.at + 4
  let stop = at + payload
  let kind = ord(decoder.buffer[at])
  if kind < ord(low(FrameKind)) or kind > ord(high(FrameKind)):
    return dsBroken
  frame = Frame(kind: FrameKind(kind))
  frame.ok = (uint8(decoder.buffer[at + 1]) and FlagOk) != 0
  frame.verb = u16At(decoder.buffer, at + 2)
  frame.id = u32At(decoder.buffer, at + 4)
  at += FrameHeaderBytes
  while at < stop:
    if stop - at < 4:
      return dsBroken
    let stated = u32At(decoder.buffer, at)
    at += 4
    if stated > uint32(stop - at):
      return dsBroken
    if frame.fields.len >= MaxFrameFields:
      return dsBroken
    let length = int(stated)
    var field = newString(length)
    for i in 0 ..< length:
      field[i] = decoder.buffer[at + i]
    frame.fields.add(field)
    at += length
  decoder.at = stop
  dsFrame

proc field*(frame: Frame, index: int): string =
  ## A field, or "" where the frame has none there.
  if index >= 0 and index < frame.fields.len: frame.fields[index] else: ""

proc flagField*(frame: Frame, index: int): bool =
  frame.field(index) == "1"

proc flag*(value: bool): string =
  if value: "1" else: ""
