## The relay between the ffmpeg that reads a video and the one that decodes
## it (video/fos_relay.c, docs/audio.md "One read"): every byte, in order,
## held while its reader waits, and its reader's end of input at the end.

import std/[os, posix, unittest]

const relayDir = currentSourcePath().parentDir.parentDir
{.passC: "-I" & relayDir.}
{.compile: "../fos_relay.c".}

type FosRelay {.importc: "fos_relay_t", header: "fos_relay.h", incompleteStruct.} = object
proc fos_relay_start(inFd, outFd: cint, cap: csize_t): ptr FosRelay {.importc, header: "fos_relay.h".}
proc fos_relay_held(r: ptr FosRelay): csize_t {.importc, header: "fos_relay.h".}
proc fos_relay_done(r: ptr FosRelay): cint {.importc, header: "fos_relay.h".}
proc fos_relay_stop(r: ptr FosRelay) {.importc, header: "fos_relay.h".}

# A writer whose reader went gets EPIPE, as in the runtime (utils/process.nim).
posix.signal(SIGPIPE, SIG_IGN)

proc byteAt(i: int): byte = byte((i * 7 + i div 4096) and 0xff)

type Writing = object
  fd: cint
  bytes: int

proc writer(arg: Writing) {.thread.} =
  var buf: array[16384, byte]
  var at = 0
  while at < arg.bytes:
    let n = min(buf.len, arg.bytes - at)
    for i in 0 ..< n:
      buf[i] = byteAt(at + i)
    var put = 0
    while put < n:
      let w = posix.write(arg.fd, addr buf[put], n - put)
      if w <= 0: break
      put += w
    at += n
  discard posix.close(arg.fd)

proc readAll(fd: cint, slow: bool): tuple[bytes: int, inOrder: bool] =
  result.inOrder = true
  var buf: array[65536, byte]
  var reads = 0
  while true:
    let n = posix.read(fd, addr buf[0], buf.len)
    if n <= 0: break
    for i in 0 ..< n:
      if buf[i] != byteAt(result.bytes + i):
        result.inOrder = false
    result.bytes += n
    inc reads
    if slow and reads mod 16 == 0:
      sleep(1)

suite "the relay of one read":
  test "every byte in order, through a buffer that grows, and the end of input at the end":
    var a, b: array[2, cint]
    check posix.pipe(a) == 0 and posix.pipe(b) == 0
    let relay = fos_relay_start(a[0], b[1], csize_t(4 * 1024 * 1024))
    check not relay.isNil
    var thread: Thread[Writing]
    createThread(thread, writer, Writing(fd: a[1], bytes: 12 * 1024 * 1024 + 123))
    let got = readAll(b[0], slow = true)
    joinThread(thread)
    check got.bytes == 12 * 1024 * 1024 + 123
    check got.inOrder
    check fos_relay_done(relay) == 1
    fos_relay_stop(relay)
    discard posix.close(b[0])

  test "while its reader waits it holds up to its cap, and stops when told":
    var a, b: array[2, cint]
    check posix.pipe(a) == 0 and posix.pipe(b) == 0
    let relay = fos_relay_start(a[0], b[1], csize_t(3 * 1024 * 1024))
    var thread: Thread[Writing]
    createThread(thread, writer, Writing(fd: a[1], bytes: 6 * 1024 * 1024))
    var held = 0
    for i in 0 ..< 200:
      held = int(fos_relay_held(relay))
      if held >= 3 * 1024 * 1024: break
      sleep(10)
    # More than its first megabyte, as much as its cap.
    check held == 3 * 1024 * 1024
    check fos_relay_done(relay) == 0
    # Stopped with the writer still blocked: its pipe closes under it.
    fos_relay_stop(relay)
    joinThread(thread)
    discard posix.close(b[0])
