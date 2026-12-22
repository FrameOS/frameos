## H.264 access units out of an Annex B stream (what `ffmpeg -c:v copy -bsf:v
## h264_mp4toannexb -f h264` writes), one picture at a time for a V4L2
## decoder (video/v4l2_decoder.nim): the VideoCore's takes a buffer as a
## whole picture. Pure: bytes in, byte ranges out.
##
## A new access unit starts (H.264 7.4.1.2.3) at an access unit delimiter,
## a sequence or picture parameter set, an SEI or NAL types 14 to 18 after
## the last picture's slices, or at a slice whose first_mb_in_slice is 0 (its
## first bit after the NAL header is 1).

type
  AnnexBSplitter* = object
    buf*: seq[byte]
    len*: int          ## bytes of `buf` in use
    start: int         ## where the access unit being gathered starts
    scan: int          ## where to look for the next start code
    hasPicture: bool   ## the access unit being gathered has a slice

proc compact(sp: var AnnexBSplitter) =
  ## Drops what was taken already.
  if sp.start > 0:
    let keep = sp.len - sp.start
    if keep > 0:
      moveMem(addr sp.buf[0], addr sp.buf[sp.start], keep)
    sp.len = keep
    sp.scan -= sp.start
    sp.start = 0

proc room*(sp: var AnnexBSplitter, wanted: int): ptr UncheckedArray[byte] =
  ## Space for `wanted` more bytes at the end (`added` says how many came).
  ## What was taken is dropped only when the space is short, so a read does
  ## not move the bytes read ahead each time.
  if sp.buf.len - sp.len < wanted:
    sp.compact()
    if sp.buf.len - sp.len < wanted:
      sp.buf.setLen(max(sp.buf.len * 2, sp.len + wanted))
  cast[ptr UncheckedArray[byte]](addr sp.buf[sp.len])

proc added*(sp: var AnnexBSplitter, count: int) =
  sp.len += count

proc add*(sp: var AnnexBSplitter, data: openArray[byte]) =
  if data.len == 0: return
  let dst = sp.room(data.len)
  copyMem(dst, unsafeAddr data[0], data.len)
  sp.added(data.len)

proc startCodeAt(sp: AnnexBSplitter, i: int): bool {.inline.} =
  i + 3 <= sp.len and sp.buf[i] == 0 and sp.buf[i + 1] == 0 and sp.buf[i + 2] == 1

proc nextUnit*(sp: var AnnexBSplitter, first, last: var int, eof = false): bool =
  ## The next whole access unit as `buf[first ..< last]`: true when there is
  ## one (the next unit's start seen, or the stream ended: `eof`). The range
  ## is good until the next `room` / `add`.
  var i = sp.scan
  # A start code is looked at once its NAL header and the byte after it are
  # in (first_mb_in_slice's first bit).
  while i + 5 <= sp.len:
    if not sp.startCodeAt(i):
      inc i
      continue
    let nal = i + 3
    let kind = int(sp.buf[nal] and 0x1f)
    let picture = kind >= 1 and kind <= 5
    var boundary = false
    if sp.hasPicture:
      if kind in {6, 7, 8, 9} or (kind >= 14 and kind <= 18):
        boundary = true
      elif picture and (sp.buf[nal + 1] and 0x80) != 0:
        boundary = true # first_mb_in_slice == 0: a new picture
    if boundary:
      # A four-byte start code's leading zero belongs to the next unit.
      let cut = if i > sp.start and sp.buf[i - 1] == 0: i - 1 else: i
      first = sp.start
      last = cut
      sp.start = cut
      sp.scan = i + 3
      sp.hasPicture = picture
      return true
    if picture:
      sp.hasPicture = true
    i = nal
  sp.scan = i
  if eof and sp.start < sp.len:
    first = sp.start
    last = sp.len
    sp.start = sp.len
    sp.scan = sp.len
    sp.hasPicture = false
    return true
  false

proc pending*(sp: AnnexBSplitter): int =
  ## Bytes not handed out yet.
  sp.len - sp.start

# A VideoCore's decoder makes no frame of some streams whose sequence
# parameter set describes their colors (video_signal_type in its VUI): a
# UniFi doorbell's hung on a Zero 2 W, and played with those bits alone gone
# (firmware of April 2024, 2026-12-22). They change no picture's decoding.

type
  SpsBits = object
    data: seq[byte]    ## the parameter set after its NAL header, unescaped
    at: int            ## in bits
    bad: bool          ## it ended early, or says what no stream does

proc bit(b: var SpsBits): int =
  if b.at >= b.data.len * 8:
    b.bad = true
    return 0
  result = int(b.data[b.at shr 3] shr (7 - (b.at and 7))) and 1
  inc b.at

proc bits(b: var SpsBits, count: int): int =
  for _ in 0 ..< count:
    result = (result shl 1) or b.bit()

proc golomb(b: var SpsBits): int =
  var zeros = 0
  while not b.bad and b.bit() == 0:
    inc zeros
    if zeros > 31:
      b.bad = true
  if b.bad: 0 else: (1 shl zeros) - 1 + b.bits(zeros)

proc skipScaling(b: var SpsBits, size: int) =
  ## A scaling list (7.3.2.1.1.1).
  var last, next = 8
  for _ in 0 ..< size:
    if b.bad: return
    if next != 0:
      let code = b.golomb()
      let delta = if (code and 1) == 1: (code + 1) div 2 else: -(code div 2)
      next = ((last + delta) mod 256 + 256) mod 256
    if next != 0:
      last = next

proc colorBits(b: var SpsBits): tuple[first, last: int] =
  ## Where the set's color description is, its flag included; (0, 0): none.
  let profile = b.bits(8)
  discard b.bits(16)
  discard b.golomb()
  if profile in [100, 110, 122, 244, 44, 83, 86, 118, 128, 138, 139, 134, 135]:
    let chroma = b.golomb()
    if chroma == 3: discard b.bit()
    discard b.golomb()
    discard b.golomb()
    discard b.bit()
    if b.bit() == 1:
      for i in 0 ..< (if chroma == 3: 12 else: 8):
        if b.bit() == 1:
          b.skipScaling(if i < 6: 16 else: 64)
  discard b.golomb()
  case b.golomb()
  of 0:
    discard b.golomb()
  of 1:
    discard b.bit()
    discard b.golomb()
    discard b.golomb()
    let count = b.golomb()
    if count > 255: b.bad = true
    for _ in 0 ..< min(count, 255):
      discard b.golomb()
  else:
    discard
  discard b.golomb()
  discard b.bit()
  discard b.golomb()
  discard b.golomb()
  if b.bit() == 0: discard b.bit()
  discard b.bit()
  if b.bit() == 1:
    for _ in 0 ..< 4: discard b.golomb()
  if b.bit() == 0: return
  if b.bit() == 1 and b.bits(8) == 255: discard b.bits(32)
  if b.bit() == 1: discard b.bit()
  let first = b.at
  if b.bit() == 0: return
  discard b.bits(4)
  if b.bit() == 1: discard b.bits(24)
  if not b.bad:
    result = (first, b.at)

proc addWithoutColors(dst: var seq[byte], nal: openArray[byte]): bool =
  ## The parameter set `nal` (its header first) added to `dst` without its
  ## color description; false, and nothing added, when it has none.
  var b: SpsBits
  var zeros = 0
  for i in 1 ..< nal.len:
    if zeros >= 2 and nal[i] == 3:
      zeros = 0
      continue
    b.data.add nal[i]
    zeros = if nal[i] == 0: zeros + 1 else: 0
  let (first, last) = b.colorBits()
  if b.bad or last <= first:
    return false
  # Up to its stop bit, the last 1 there is.
  var stop = b.data.len * 8 - 1
  while stop > last and ((b.data[stop shr 3] shr (7 - (stop and 7))) and 1) == 0:
    dec stop
  if stop < last:
    return false
  dst.add nal[0]
  var value, filled: int
  zeros = 0
  template put(one: int) =
    value = (value shl 1) or one
    inc filled
    if filled == 8:
      if zeros >= 2 and value <= 3:
        dst.add 3
        zeros = 0
      dst.add byte(value)
      zeros = if value == 0: zeros + 1 else: 0
      value = 0
      filled = 0
  b.at = 0
  while b.at < first:
    put(b.bit())
  put(0)
  b.at = last
  while b.at <= stop:
    put(b.bit())
  while filled != 0:
    put(0)
  true

proc withoutColors*(unit: openArray[byte], dst: var seq[byte]): bool =
  ## The access unit with its parameter sets' color descriptions gone, in
  ## `dst`; false when there are none (the unit is good as it is). Only the
  ## start of a unit is looked at: its parameter sets come before its picture.
  dst.setLen(0)
  var copied, i = 0
  while i + 4 <= unit.len:
    if not (unit[i] == 0 and unit[i + 1] == 0 and unit[i + 2] == 1):
      inc i
      continue
    let nal = i + 3
    let kind = int(unit[nal] and 0x1f)
    if kind >= 1 and kind <= 5:
      break
    i = nal
    if kind == 7:
      var last = nal
      while last < unit.len and not (last + 3 <= unit.len and unit[last] == 0 and unit[last + 1] == 0 and
          unit[last + 2] <= 1):
        inc last
      let before = dst.len
      dst.add unit.toOpenArray(copied, nal - 1)
      if dst.addWithoutColors(unit.toOpenArray(nal, last - 1)):
        copied = last
        result = true
      else:
        dst.setLen(before)
      i = last
  if result and copied < unit.len:
    dst.add unit.toOpenArray(copied, unit.len - 1)
