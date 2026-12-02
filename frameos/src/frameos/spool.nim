## A string value that does not have to be in memory.
##
## The byte side of the value pipeline is a **fold, not a stream-through**: an
## ICS feed or an RSS document can be several MB on the way in, while what the
## graph actually wants out of it is a small JSON array. Materializing the
## input whole is what costs, and on a device with a few MB of usable PSRAM it
## is what fails.
##
## A `Spool` is the tier ladder for those bytes (docs/value-pipeline.md,
## principle 3):
##
## * **in memory** below a threshold — indistinguishable from today's `string`;
## * **backed by a file** above it, with only a window resident;
## * and `materialize` as the floor, which every consumer can always fall back
##   to and which raises rather than lying when the bytes will not fit.
##
## Consumers that can work incrementally read `windows` or a `newStream` and
## never hold more than the window. Consumers that cannot call `materialize` and
## behave exactly as they did before.

import std/[os, streams, strutils]
import frameos/utils/system
import frameos/utils/temp_dir

const
  DefaultWindowBytes* = 8 * 1024
    ## Window size for incremental reads. Small enough to be nothing on a
    ## constrained device, large enough that a line-oriented parser is not
    ## doing a syscall per line.

type
  SpoolKind* = enum
    skMemory, skFile

  SpoolObj = object
    case kind: SpoolKind
    of skMemory:
      data: string
    of skFile:
      path: string
      size: int
      owned: bool ## delete the file when this spool dies

  Spool* = ref SpoolObj

proc `=destroy`(spool: SpoolObj) =
  ## A spilled body is a single-use temp file. Tying its lifetime to the value
  ## that refers to it means a scene that drops the value mid-render does not
  ## leave the file behind — boot sweeps exist for crashes, not for the normal
  ## path.
  ##
  ## A user `=destroy` REPLACES the generated one: the fields are ours to free.
  ## Leaving them out leaked every in-memory body whole — an uncached
  ## downloadUrl at a 0.2 s interval took a 470 MB Pi to the watchdog in two
  ## hours.
  case spool.kind
  of skMemory:
    `=destroy`(spool.data)
  of skFile:
    if spool.owned and spool.path.len > 0:
      try:
        removeFile(spool.path)
      except CatchableError:
        discard
    `=destroy`(spool.path)

type
  ImageSpoolObj = object
    ## An image whose pixels live in a file as raw premultiplied RGBX rows —
    ## the disk tier of the image side (docs/value-pipeline.md). This object is
    ## only the claim ticket: dimensions and the file. The pixel IO lives in
    ## utils/image.nim, next to everything else that touches an Image's buffer.
    path: string
    width, height: int
    owned: bool

  ImageSpool* = ref ImageSpoolObj

proc `=destroy`(spool: ImageSpoolObj) =
  ## Same lifetime rule as a byte spool: the file belongs to the value. A cache
  ## entry that gets replaced or a scene that unloads drops the last reference,
  ## and the pixels leave the disk with it.
  if spool.owned and spool.path.len > 0:
    try:
      removeFile(spool.path)
    except CatchableError:
      discard
  `=destroy`(spool.path)

proc newImageSpool*(path: string, width, height: int, owned = true): ImageSpool =
  ImageSpool(path: path, width: width, height: height, owned: owned)

proc path*(spool: ImageSpool): string =
  if spool.isNil: "" else: spool.path

proc width*(spool: ImageSpool): int =
  if spool.isNil: 0 else: spool.width

proc height*(spool: ImageSpool): int =
  if spool.isNil: 0 else: spool.height

proc byteSize*(spool: ImageSpool): int =
  ## What materializing it would cost, which is also exactly the file's size.
  if spool.isNil: 0 else: spool.width * spool.height * 4

proc newMemorySpool*(data: sink string): Spool =
  Spool(kind: skMemory, data: data)

proc newFileSpool*(path: string, size: int, owned = true): Spool =
  ## `owned` transfers deletion to the spool. Pass false for a file the caller
  ## keeps (an asset on the SD card, say) rather than a spilled body.
  Spool(kind: skFile, path: path, size: size, owned: owned)

proc kind*(spool: Spool): SpoolKind =
  if spool.isNil: skMemory else: spool.kind

proc isFileBacked*(spool: Spool): bool =
  not spool.isNil and spool.kind == skFile

proc path*(spool: Spool): string =
  if spool.isFileBacked(): spool.path else: ""

proc len*(spool: Spool): int =
  if spool.isNil: return 0
  case spool.kind
  of skMemory: spool.data.len
  of skFile: spool.size

proc disown*(spool: Spool) =
  ## Give up responsibility for deleting the backing file. For handing the
  ## path to something that will consume and remove it itself.
  if spool.isFileBacked():
    spool.owned = false

iterator windows*(spool: Spool, windowBytes = DefaultWindowBytes): string =
  ## Successive chunks of the bytes, never more than `windowBytes` at a time.
  ## A file-backed spool holds one window of the file; an in-memory one yields
  ## bounded slices too, so a consumer accumulating windows (`lines` does)
  ## never ends up holding a second copy of the whole body.
  if not spool.isNil:
    case spool.kind
    of skMemory:
      var offset = 0
      let step = max(1, windowBytes)
      while offset < spool.data.len:
        let stop = min(offset + step, spool.data.len)
        yield spool.data[offset ..< stop]
        offset = stop
    of skFile:
      var file: File
      if not file.open(spool.path):
        raise newException(IOError, "Cannot open spooled body: " & spool.path)
      try:
        var buffer = newString(max(1, windowBytes))
        while true:
          let got = file.readBuffer(addr buffer[0], buffer.len)
          if got <= 0:
            break
          yield buffer[0 ..< got]
      finally:
        file.close()

type SpoolMemoryStream = ref object of StreamObj
  ## Reads an in-memory spool in place: a copy for the stream would be a
  ## second body, which is what a spool is there to avoid.
  spool: Spool
  pos: int

proc memoryAtEnd(s: Stream): bool =
  let stream = SpoolMemoryStream(s)
  stream.pos >= stream.spool.data.len

proc memorySetPosition(s: Stream, pos: int) =
  let stream = SpoolMemoryStream(s)
  stream.pos = clamp(pos, 0, stream.spool.data.len)

proc memoryGetPosition(s: Stream): int =
  SpoolMemoryStream(s).pos

proc memoryReadData(s: Stream, buffer: pointer, length: int): int =
  let stream = SpoolMemoryStream(s)
  result = min(length, stream.spool.data.len - stream.pos)
  if result > 0:
    copyMem(buffer, addr stream.spool.data[stream.pos], result)
    stream.pos += result
  else:
    result = 0

proc newStream*(spool: Spool): Stream =
  ## The bytes as a Stream, from the top. A file-backed spool's stream holds
  ## the file open, so whoever keeps the stream keeps the spool too: the file
  ## goes with the spool.
  if spool.isFileBacked():
    result = newFileStream(spool.path, fmRead)
    if result.isNil:
      raise newException(IOError, "Cannot open spooled body: " & spool.path)
  else:
    let stream = SpoolMemoryStream(spool: (if spool.isNil: newMemorySpool("") else: spool))
    stream.atEndImpl = memoryAtEnd
    stream.setPositionImpl = memorySetPosition
    stream.getPositionImpl = memoryGetPosition
    stream.readDataImpl = memoryReadData
    result = stream

proc startsWithBytes*(spool: Spool, prefix: string): bool =
  ## Prefix test that reads only as far as it has to. "Is this a URL rather
  ## than a document" is a question about the first few bytes, and answering it
  ## must not be the thing that pulls a 4MB body into memory.
  if spool.isNil or prefix.len == 0:
    return prefix.len == 0
  if spool.len < prefix.len:
    return false
  case spool.kind
  of skMemory:
    spool.data.startsWith(prefix)
  of skFile:
    for window in spool.windows(max(prefix.len, 64)):
      return window.len >= prefix.len and window[0 ..< prefix.len] == prefix
    false

proc materialize*(spool: Spool, maxBytes = 0): string =
  ## The tier floor: hand back the whole thing as a plain string.
  ##
  ## Raises past `maxBytes` rather than attempting the allocation, because the
  ## honest answer to "this does not fit" is an error a scene can show, not an
  ## OOM that takes the device with it.
  if spool.isNil:
    return ""
  if maxBytes > 0 and spool.len > maxBytes:
    raise newException(IOError,
      "Spooled value is " & $(spool.len div 1024) & "K, over the " &
      $(maxBytes div 1024) & "K limit for materializing it in memory")
  case spool.kind
  of skMemory:
    result = spool.data
  of skFile:
    result = newStringOfCap(spool.size)
    for window in spool.windows():
      result.add(window)

proc usableScratchDir(path: string): bool =
  ## Existence first, then a leaf-only mkdir, then a probe file. Never
  ## `createDir`: it mkdirs every path component, and on the ESP32 the SD
  ## card is mounted wholesale at "/srv/assets" — "/srv" is not a directory
  ## in any filesystem, just the name prefix the VFS matches — so the
  ## recursive walk fails on it and a perfectly writable, already-existing
  ## spill dir reads as "no storage". Found live by the disk tier's refusal
  ## log; the leaf mkdir under the mount point is what the filesystem
  ## actually supports. The probe is for SPIFFS (the ESP32's state
  ## partition): it has no directories at all — a slash is just a character
  ## in a file name — so neither `dirExists` nor `mkdir` can say yes there,
  ## but a file under the prefix opens fine.
  if path.len == 0:
    return false
  try:
    if dirExists(path):
      return true
    try:
      discard existsOrCreateDir(path)
    except CatchableError:
      discard
    let probe = path / ".spool-probe"
    var file: File
    if not file.open(probe, fmWrite):
      return false
    file.close()
    removeFile(probe)
    true
  except CatchableError:
    false

proc spoolFallbackDir(): string =
  ## Where a spool goes when the caller's storage of choice is not usable:
  ## the platform temp dir on a host; on the ESP32, which has no /tmp, a
  ## name prefix on the SPIFFS state partition (the firmware's own HTTP body
  ## spill uses "/state" the same way, main.c). Whether the partition can
  ## actually take a spill is the free-space check below, not the choice of
  ## directory — the generic 8 MB layout's 1 MB state partition cannot hold
  ## an 800×480 canvas, the 16/32 MB layouts' 8/24 MB partitions can.
  when defined(frameosEmbedded):
    "/state/spool"
  else:
    frameosTempDir() / "frameos-spool"

proc spoolScratchDir*(preferred = ""): string =
  ## Where a file-backed spool lives. `preferred` is the caller's storage of
  ## choice — the SD card's `.cache` on embedded — and is used only if it is
  ## or can be made usable; otherwise the fallback above.
  if usableScratchDir(preferred):
    return preferred
  let fallback = spoolFallbackDir()
  if usableScratchDir(fallback):
    return fallback
  ""

const SpoolFreeMarginBytes* = 256 * 1024
  ## What a spill must leave free besides its own bytes: the state partition
  ## also holds the scene store and its updates, and SPIFFS needs slack to
  ## garbage-collect; an SD card is never this tight.

var spoolFreeSpaceProbe*: proc(dir: string): int64 {.nimcall, gcsafe.} = getAvailableDiskSpace
  ## How the spool asks a directory's filesystem for its free bytes (-1 for
  ## "unknown"). A variable so tests can stand in a filesystem of any size.

proc spoolHeadroomShortfall*(dir: string, bytes: int): string =
  ## "" when `bytes` fit under `dir` with the margin to spare, otherwise why
  ## not — the refusal reason the interpreter logs. Unknown free space is not
  ## a shortfall: a filesystem that cannot answer is still written to, and the
  ## write itself stays the last check.
  let free = spoolFreeSpaceProbe(dir)
  if free < 0:
    return ""
  let needed = bytes.int64 + SpoolFreeMarginBytes
  if free < needed:
    return $(free div 1024) & "K free under " & dir & " cannot hold the " &
      $(bytes div 1024) & "K spill with " & $(SpoolFreeMarginBytes div 1024) &
      "K to spare"
  ""

proc sweepSpoolScratchDir*(preferred = ""): int =
  ## Deletes every leftover spill file from a previous run — a crash or a
  ## power cut mid-render leaves the spool's files behind, and nothing else
  ## ever names them again (newSpillFilePath counts from zero per process).
  ## Boot-time only: while the process is up, live spools own their files.
  ## Sweeps the directory in use AND the temp fallback, since the one chosen
  ## last boot may not be the one chosen now (an SD card that came or went).
  ## Returns the number of files removed; never raises.
  var dirs: seq[string] = @[]
  let chosen = spoolScratchDir(preferred)
  if chosen.len > 0:
    dirs.add(chosen)
  let fallback = spoolFallbackDir()
  if fallback != chosen and (dirExists(fallback) or usableScratchDir(fallback)):
    dirs.add(fallback)
  for dir in dirs:
    try:
      for kind, path in walkDir(dir):
        if kind != pcFile:
          continue
        try:
          removeFile(path)
          inc result
        except CatchableError:
          discard
    except CatchableError:
      discard

type SpoolWriter* = object
  ## Accumulates bytes and decides, as they arrive, whether they still fit in
  ## memory. Nothing touches storage until the threshold is crossed, so the
  ## common small response never pays for a file.
  buffer: string
  file: File
  path: string
  written: int
  threshold: int
  dir: string
  opened: bool
  probed: bool ## a failed storage probe is not retried for every later chunk

proc initSpoolWriter*(thresholdBytes: int, dir = ""): SpoolWriter =
  SpoolWriter(threshold: max(0, thresholdBytes), dir: dir)

var spoolSequence: int
  ## Spill files need names no live spool can share. The obvious name — the
  ## node that produced the body — is stable across renders and across scenes,
  ## so reusing it verbatim would truncate a file the previous render's spool
  ## still reads, and deleting that spool would then remove the new spool's
  ## bytes. A process-wide counter keeps the node name for attribution while
  ## making every file its own.

proc newSpillFilePath*(name: string, preferred = ""): string =
  ## A fresh, unique path in the spill scratch dir for `name` to be written to,
  ## or "" when there is no writable storage. Shared by the byte writer below
  ## and the image spill in utils/image.nim, so every spilled value lands in
  ## the same swept directory under the same naming scheme.
  let dir = spoolScratchDir(preferred)
  if dir.len == 0:
    return ""
  dir / ($atomicInc(spoolSequence) & "-" & name)

proc dropSpillFile(writer: var SpoolWriter) =
  writer.file.close()
  writer.opened = false
  try:
    removeFile(writer.path)
  except CatchableError:
    discard
  writer.path = ""

proc spillNow(writer: var SpoolWriter, name: string): bool {.discardable.} =
  ## Tries to move to the storage tier. Returns false when there is nowhere to
  ## write — no SD card, a read-only or full filesystem — and the writer just
  ## keeps buffering in memory.
  ##
  ## Degrading rather than raising is the point of principle 3: the storage
  ## tier is a preference, and the tier below it is exactly what this code did
  ## before spooling existed. A frame with no card must not start failing
  ## downloads that used to work.
  if writer.opened:
    return true
  if writer.probed:
    return false
  writer.probed = true
  let path = newSpillFilePath(name, writer.dir)
  if path.len == 0:
    return false
  if not writer.file.open(path, fmWrite):
    return false
  writer.path = path
  writer.opened = true
  if writer.buffer.len > 0:
    # The buffered prefix is still intact until this write succeeds, so a disk
    # that fills right here degrades cleanly: drop the file, keep the memory
    # tier.
    if writer.file.writeBuffer(addr writer.buffer[0], writer.buffer.len) != writer.buffer.len:
      writer.dropSpillFile()
      return false
    writer.buffer.setLen(0)
  true

proc unspill(writer: var SpoolWriter, keepBytes: int) =
  ## The storage tier failed mid-body — card full, pulled, gone read-only.
  ## Fall back to the memory tier by reading back what made it to the file;
  ## that is at most threshold-plus-a-chunk bytes, which is what the memory
  ## tier would have held anyway. Raises only when the read-back fails too,
  ## because then there is no tier left that has the bytes.
  writer.file.close()
  writer.opened = false
  var recovered = ""
  try:
    recovered = readFile(writer.path)
  except CatchableError:
    recovered = ""
  try:
    removeFile(writer.path)
  except CatchableError:
    discard
  writer.path = ""
  if recovered.len < keepBytes:
    raise newException(IOError,
      "Spool storage failed mid-write and only " & $recovered.len & " of " &
      $keepBytes & " bytes could be recovered")
  recovered.setLen(keepBytes)
  writer.buffer = recovered

proc add*(writer: var SpoolWriter, data: openArray[char], name = "body.tmp") =
  if data.len == 0:
    return
  writer.written += data.len
  if not writer.opened and writer.threshold > 0 and writer.written > writer.threshold:
    discard writer.spillNow(name)
  if writer.opened:
    # A short write is a wrong answer, not a smaller one: pretending the chunk
    # landed would hand the consumer a silently truncated body. Degrade to the
    # memory tier instead, chunk included.
    if writer.file.writeBuffer(unsafeAddr data[0], data.len) == data.len:
      return
    writer.unspill(writer.written - data.len)
  let start = writer.buffer.len
  writer.buffer.setLen(start + data.len)
  copyMem(addr writer.buffer[start], unsafeAddr data[0], data.len)

proc add*(writer: var SpoolWriter, data: string, name = "body.tmp") =
  writer.add(data.toOpenArray(0, data.high), name)

proc len*(writer: SpoolWriter): int = writer.written

proc spilled*(writer: SpoolWriter): bool = writer.path.len > 0
  ## Whether the storage tier was actually reached — false either because the
  ## body stayed under the threshold, or because the probe failed and it fell
  ## back to memory. Reads the same before and after `finish`, which closes the
  ## file but does not un-make the decision.

proc finish*(writer: var SpoolWriter): Spool =
  if writer.opened:
    writer.file.close()
    writer.opened = false
    newFileSpool(writer.path, writer.written)
  else:
    newMemorySpool(move(writer.buffer))
