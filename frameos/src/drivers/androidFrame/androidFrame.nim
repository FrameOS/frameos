## The Android frame's panel: the picture into a shared file, a finger back
## over an abstract Unix socket.
##
## A frame whose glass is an Android app has no `/dev/fb0` and no evdev. This
## driver is its panel: the runtime draws into an RGB565 canvas it keeps
## (`reportPanelCanvas`), every render copies that canvas into one of two slots
## of shared memory, and a thread reads touches from the app and hands them to
## the host as `DriverInputEvent`s (`frameos/channels.sendInputEvent`).
##
## The memory is an ashmem region the app allocates and maps (`ShmFdEnv`: its
## fd, inherited). With no such fd the region is a memory-mapped file
## (`$FRAMEOS_ANDROID_DIR/frame.bin`) instead — a stand on a host, where the two
## processes have no other way to name the same pages.
##
## The panel never changes size: the app is locked to the display's natural
## orientation and turns the picture on its own canvas (`rotates = true`), so
## the driver is handed the scene as it was drawn and the app draws it turned
## by the `rotate` in the header. A rotation only swaps width and height, so a
## slot still fits and the region never grows.
##
## What either side maps:
##
##     u32 magic 'ARMF', width, height, stride, slotSeq, frames, rotate,
##     panelWidth << 16 | panelHeight
##     then two RGB565 slots of width * height * 2 bytes
##
## `slotSeq` is `seq << 1 | slot`, published once the slot holds a whole frame,
## with the geometry that describes it — so a reader that sees the new word
## reads a whole picture.
##
## The app owns the socket (an abstract one, so there is no file and no SELinux
## file label to allow): this driver dials it and reconnects when the app
## restarts. Input is a line protocol, pixels in the panel's own coordinates:
## a finger is `d id x y` (down), `m id x y` (move) or `u id x y` (up) with the
## id the app gave it (`touch.nim`), `c` lets every finger go, and `a x y z`
## is the app's accelerometer as the sensor reads it: the force on the
## unrotated panel's axes (x right, y down, z out of the glass) in thousandths
## of g. panel_motion.nim (the ESP32's fos_motion.c) turns it into gravity
## along the picture, for setPanelGravity, and the tilt, flick, shake and
## orientation gestures. The app's window is the panel (it never resizes), so
## a finger is already a panel pixel. The other way there is one line, `s`:
## show the app's settings (frameos/app_settings.nim).
##
## The app is also the frame's sound (sound_link.nim, docs/audio.md "The
## Android frame"): it plays what `frameos.audio` asks, says how each sound
## goes and what was heard of it, and its media volume is the frame's.
##
## Why a swapped driver (docs/android-frame.md): the release binary loads
## `drivers/frameBuffer.so` and looks up generic symbols (`frameos_driver_*`),
## so this module is built as that library and the runtime is not rebuilt for
## it.

import std/[os, posix, strutils, json, atomics, locks, monotimes, options, times]
import pixie
import frameos/driver_context
import frameos/app_settings
import frameos/device_setup
import frameos/driver_abi
import frameos/driver_render_hint
import frameos/panel_gravity
import frameos/panel_motion
import frameos/channels as hostChannels
import ./touch
import ./sound_link

const
  DirEnv* = "FRAMEOS_ANDROID_DIR"
    ## Where `frame.bin` lives; the app maps the same file. Unused when the
    ## app hands over an ashmem region (`ShmFdEnv`): then there is no file.
  SocketEnv* = "FRAMEOS_ANDROID_SOCK"
    ## The abstract socket name the app binds for touch. Default: `SocketName`.
  SocketName* = "frameos-input"
  ShmSocketEnv* = "FRAMEOS_ANDROID_SHM_SOCK"
    ## Where the app hands over the frame's region: its fd, in SCM_RIGHTS. A
    ## process Android spawns cannot inherit a fd, and two processes have no
    ## other way to name the same memory without a path on the flash.
  ShmSocketName* = "frameos-shm"
  HeaderWords = 8
  Magic = 0x464D5241'u32
    ## "ARMF": a reader that does not know this file refuses it.
  WireMax = 32767
    ## docs/events-contract.json `pointer.wireMax`: the driver→host scale.
  PointerId = 17
    ## deviceId 1 * PointersPerDevice 16 + 1: this panel's first contact.
  PanelCanvasRgb565 = 1
    ## `fos_pixel_format_t` RGB565: an LCD window.

type
  Driver* = ref object of FrameOSDriver
    logger*: DriverLogger
    dir*: string
    width*: int
    height*: int
    slotBytes*: int
    fd*: cint
    shmFd*: cint
    shmBytes*: int
    map*: pointer
    hdr*: ptr UncheckedArray[uint32]
    seq*: uint32
    panelWidth*: int
    panelHeight*: int

  InputArgs = object
    ## Values only, nothing a second runtime could own (frameos/driver_abi).
    name*: array[64, char]
    width*: int
    height*: int

  ## The three C pieces of an SCM_RIGHTS message (no Nim wrapper for them).
  IoVec {.importc: "struct iovec", header: "<sys/uio.h>", bycopy, completeStruct.} = object
    iovBase {.importc: "iov_base".}: pointer
    iovLen {.importc: "iov_len".}: csize_t
  MsgHdr {.importc: "struct msghdr", header: "<sys/socket.h>", bycopy, completeStruct.} = object
    msgName {.importc: "msg_name".}: pointer
    msgNamelen {.importc: "msg_namelen".}: SockLen
    msgIov {.importc: "msg_iov".}: ptr IoVec
    msgIovlen {.importc: "msg_iovlen".}: csize_t
    msgControl {.importc: "msg_control".}: pointer
    msgControllen {.importc: "msg_controllen".}: csize_t
    msgFlags {.importc: "msg_flags".}: cint
  Cmsghdr {.importc: "struct cmsghdr", header: "<sys/socket.h>", bycopy, completeStruct.} = object
    cmsgLen {.importc: "cmsg_len".}: csize_t
    cmsgLevel {.importc: "cmsg_level".}: cint
    cmsgType {.importc: "cmsg_type".}: cint

const
  # CMSG_SPACE(sizeof(int)), not the two sizes added: the kernel aligns both the
  # header and the data to sizeof(long), so on a 64-bit build the buffer is 24
  # bytes, not 20 — a shorter one truncates the message and the fd read out of
  # it is garbage (EBADF on mmap). 32-bit builds land on 16 either way.
  CmsgAlign = sizeof(clong)
  CmsgSpaceInt = (sizeof(Cmsghdr) + CmsgAlign - 1) div CmsgAlign * CmsgAlign +
    (sizeof(cint) + CmsgAlign - 1) div CmsgAlign * CmsgAlign

var MSG_NOSIGNAL {.importc, header: "<sys/socket.h>".}: cint
when defined(linux) or defined(android):
  var SO_PEERCRED {.importc, header: "<sys/socket.h>".}: cint

proc cRecvMsg(fd: cint, msg: ptr MsgHdr, flags: cint): int {.
  importc: "recvmsg", header: "<sys/socket.h>".}

var
  appLock: Lock
  appConn: cint = -1
    ## The input thread's connection to the app, under `appLock`: the render
    ## thread writes to it (openAppSettingsOnApp) while that one reads.
  inputThread: Thread[InputArgs]
  motionDetector: MotionDetector
    ## The input thread's alone: it is made before that thread starts.
  pictureRotate: Atomic[int]
    ## The rotation the last picture was drawn at (the render thread's
    ## renderRotation), for the input thread's accelerometer.

proc frameFile(d: Driver): string = d.dir / "frame.bin"

proc logEvent(d: Driver, event: string, extra: JsonNode = nil) =
  var payload = %*{"event": event}
  if extra != nil and extra.kind == JObject:
    for key, value in extra:
      payload[key] = value
  if d.logger != nil and d.logger.log != nil:
    d.logger.log(payload)
  else:
    echo payload

# ------------------------------------------------------------------ the frame

proc initHeader(d: Driver, width, height: int) =
  d.hdr = cast[ptr UncheckedArray[uint32]](d.map)
  d.hdr[0] = Magic
  d.hdr[1] = width.uint32 # image width, rewritten per frame
  d.hdr[2] = height.uint32 # image height
  d.hdr[3] = width.uint32 # stride, in pixels
  # hdr[4] (slotSeq) keeps whatever the previous runtime published: a host
  # already watching reads it as "seen", and a reset to 0 looked like a frame
  # naming slot 0 before this runtime had drawn anything (a stale picture).
  d.hdr[5] = 0 # frames published
  d.hdr[6] = 0 # the frame's rotation, degrees
  d.hdr[7] = (d.panelWidth.uint32 shl 16) or d.panelHeight.uint32
  d.seq = (d.hdr[4] shr 1) + 1
    # Continue the count: the first publish of this runtime is then a number
    # the host has not seen, and seq 0 is not published twice.

proc openShm(d: Driver, width, height: int, bytes: int): bool =
  ## The app's ashmem region: it sized and mapped it already, so there is
  ## nothing to create. A region shorter than the frame would fault on the
  ## pages past its end, so the size is checked, never assumed.
  if d.shmBytes > 0 and bytes > d.shmBytes:
    return false
  d.map = mmap(nil, bytes, PROT_READ or PROT_WRITE, MAP_SHARED, d.shmFd, 0.Off)
  if d.map == MAP_FAILED:
    return false
  d.initHeader(width, height)
  true

proc openFrameFile(d: Driver, width, height: int): bool =
  ## Creates the file and maps it. The size never shrinks: a file that gets
  ## shorter under an app's live mapping is a SIGBUS in that app (a page past
  ## the new end cannot be materialised), so the panel can only grow.
  let bytes = HeaderWords * 4 + d.slotBytes * 2
  try:
    createDir(d.dir)
  except OSError:
    discard
  d.fd = posix.open(frameFile(d).cstring, O_RDWR or O_CREAT, Mode(0o666))
  # 0666 for real: the app maps it READ_ONLY as another uid, and the runtime's
  # umask (077 under su) would leave a fresh 0666 create at 0600.
  if d.fd >= 0:
    discard fchmod(d.fd, Mode(0o666))
  if d.fd < 0:
    return false
  var existing: Stat
  if fstat(d.fd, existing) != 0:
    return false
  if int(existing.st_size) < bytes:
    if posix.ftruncate(d.fd, bytes.int64.Off) != 0:
      return false
  d.map = mmap(nil, bytes, PROT_READ or PROT_WRITE, MAP_SHARED, d.fd, 0.Off)
  if d.map == MAP_FAILED:
    return false
  d.initHeader(width, height)
  true

proc openFrame(d: Driver, width, height: int): bool =
  d.width = width
  d.height = height
  d.slotBytes = width * height * 2
  if d.shmFd >= 0:
    return d.openShm(width, height, HeaderWords * 4 + d.slotBytes * 2)
  d.openFrameFile(width, height)

proc slotPtr(d: Driver, index: int): ptr UncheckedArray[uint8] =
  cast[ptr UncheckedArray[uint8]](cast[int](d.map) + HeaderWords * 4 + index * d.slotBytes)

proc pack565(c: ColorRGBX): uint16 {.inline.} =
  ((c.r shr 3).uint16 shl 11) or ((c.g shr 2).uint16 shl 5) or (c.b shr 3).uint16

proc copyFrame(d: Driver, image: Image) =
  ## The image is the scene as it was drawn: the driver told the host it turns
  ## frames itself (`rotates = true`), so a rotation only swapped its width and
  ## height and the app draws it turned by `hdr[6]`. A slot still fits.
  let width = image.width
  let height = image.height
  if width <= 0 or height <= 0 or width * height * 2 > d.slotBytes:
    return
  let dst = d.slotPtr(int(d.seq and 1))
  if image.format == pfRgb565:
    for y in 0 ..< height:
      copyMem(addr dst[y * width * 2], image.data16[image.dataIndex(0, y)].addr,
              width * 2)
  else:
    for y in 0 ..< height:
      let row = cast[ptr UncheckedArray[uint16]](addr dst[y * width * 2])
      for x in 0 ..< width:
        row[x] = pack565(image.data[image.dataIndex(x, y)])
  # The geometry travels with the pixels, before the release store: a reader
  # that sees the new slotSeq reads the size that slot holds.
  d.hdr[1] = width.uint32
  d.hdr[2] = height.uint32
  d.hdr[3] = width.uint32
  d.hdr[6] = renderRotation().uint32
  pictureRotate.store(renderRotation(), moRelaxed)

proc publish(d: Driver) =
  ## The release store: every pixel byte and the geometry that describes them
  ## are in memory before the word that names the slot.
  let cell = cast[ptr Atomic[uint32]](addr d.hdr[4])
  cell[].store((d.seq shl 1) or uint32(d.seq and 1), moRelease)
  d.seq += 1
  d.hdr[5] = d.seq

# ----------------------------------------------------------------- the touch

proc wire(value, extent: int): int =
  if extent <= 1:
    return 0
  max(0, min(WireMax, value * WireMax div (extent - 1)))

proc emit(kind: DriverInputKind, pointerId, x, y, width, height: int) =
  hostChannels.sendInputEvent(DriverInputEvent(
    kind: kind.cint,
    deviceId: 1,
    pointerId: pointerId.cint,
    pointerType: dptTouch.ord.cint,
    code: 0,
    x: wire(x, width).cint,
    y: wire(y, height).cint,
    value: 0,
    flags: (if kind in {dikPointerDown, dikPointerUp}: difHasPosition.ord.cint else: 0)))

proc handleLine(line: string, width, height: int) =
  let parts = line.strip().splitWhitespace()
  if parts.len == 0:
    return
  if parts[0] == "a" and parts.len >= 4:
    # The accelerometer's reading, the force on the panel's axes in thousandths
    # of g (docs/accelerometer.md): the same numbers an ESP32's chip gives
    # fos_motion.c, which makes the gestures here as it does there.
    var force: array[3, int]
    for i in 0 .. 2:
      force[i] = try: parseInt(parts[i + 1]) except CatchableError: 0
    let rotate = pictureRotate.load(moRelaxed)
    let nowMs = getMonoTime().ticks div 1_000_000
    for event in motionDetector.step(force, nowMs, rotate):
      hostChannels.sendEvent(event.name, event.payload, eoDriver)
    # frameos.accelerometer() reads the smoothed gravity along the picture, as
    # on an ESP32 (about 60 ms).
    var gravity: array[3, int]
    if motionDetector.gravityMg(rotate, gravity):
      setPanelGravity(gravity[0].float / 1000.0, gravity[1].float / 1000.0, gravity[2].float / 1000.0)
    return
  let touch = parseTouch(line)
  if touch.isNone:
    return
  let t = touch.get
  case t.kind
  of 'd': emit(dikPointerDown, PointerId + t.pointerId, t.x, t.y, width, height)
  of 'm': emit(dikPointerAbs, PointerId + t.pointerId, t.x, t.y, width, height)
  of 'u': emit(dikPointerUp, PointerId + t.pointerId, t.x, t.y, width, height)
  # -1: every pointer of this device lets go (input_state.cancelPointers).
  of 'c': emit(dikPointerCancel, -1, 0, 0, width, height)
  else: discard

proc peerIsOurs(fd: cint): bool =
  ## Whether the other end is a process of this one's own user. An abstract
  ## name belongs to whoever binds it first, and before Android 9 any app may
  ## connect to any: one that took ours would be handed the picture and could
  ## touch the frame. Android gives each app a user of its own.
  when declared(SO_PEERCRED):
    # struct ucred: pid, uid, gid.
    var peer: array[3, uint32]
    var length = SockLen(sizeof(peer))
    posix.getsockopt(SocketHandle(fd), SOL_SOCKET, SO_PEERCRED, addr peer, addr length) == 0 and
      int(length) == sizeof(peer) and peer[1] == uint32(posix.getuid())
  else:
    true  # a developer's Mac, which has no abstract names either

proc connectInput*(name: cstring): cint =
  let fd = posix.socket(AF_UNIX, posix.SOCK_STREAM, 0)
  if int(fd) < 0:
    return -1
  var address: Sockaddr_un
  zeroMem(addr address, sizeof(address))
  address.sun_family = cast[typeof(address.sun_family)](AF_UNIX)
  # Abstract namespace: sun_path[0] is NUL and the name follows it. The socket
  # is the app's (it binds it), so there is no file and no file label.
  let length = name.len
  if length == 0 or length + 1 >= address.sun_path.len:
    discard posix.close(cint(fd))
    return -1
  copyMem(addr address.sun_path[1], name, length)
  proc cConnect(fd: cint, address: pointer, length: SockLen): cint {.
    importc: "connect", header: "<sys/socket.h>".}
  if cConnect(cint(fd), addr address, SockLen(2 + 1 + length)) != 0:
    discard posix.close(cint(fd))
    return -1
  if not peerIsOurs(cint(fd)):
    discard posix.close(cint(fd))
    return -1
  cint(fd)

proc requestShm(name: cstring): tuple[fd: cint, bytes: int] =
  ## Asks the app for its frame region: one text (the size) and the ashmem fd
  ## attached. Retried, because the app opens its socket while this process is
  ## already coming up.
  result = (-1.cint, 0)
  for _ in 0 ..< 40:
    let conn = connectInput(name)
    if conn < 0:
      sleep(300)
      continue
    var ask = "F\n"
    discard posix.write(conn, cast[pointer](addr ask[0]), ask.len)
    var text: array[32, char]
    zeroMem(addr text, sizeof(text))
    var iov = IoVec(iovBase: addr text[0], iovLen: csize_t(text.len - 1))
    var control: array[CmsgSpaceInt, byte]
    var mh: MsgHdr
    mh.msgIov = addr iov
    mh.msgIovlen = csize_t(1)
    mh.msgControl = addr control[0]
    mh.msgControllen = csize_t(control.len)
    let got = cRecvMsg(conn, addr mh, 0)
    discard posix.close(conn)
    if got <= 0:
      sleep(300)
      continue
    var bytes = 0
    try:
      bytes = parseInt($cast[cstring](addr text[0]))
    except CatchableError:
      bytes = 0
    if mh.msgControllen >= CmsgSpaceInt:
      let c = cast[ptr Cmsghdr](mh.msgControl)
      if c.cmsgLevel == SOL_SOCKET and c.cmsgType == SCM_RIGHTS:
        return (cast[ptr cint](cast[int](c) + sizeof(Cmsghdr))[], bytes)
    sleep(300)

proc openAppSettingsOnApp() {.nimcall, gcsafe, raises: [].} =
  ## Not a plain write: an app that just went away would be a SIGPIPE here.
  {.cast(gcsafe).}:
    var line = ['s', '\n']
    withLock appLock:
      if appConn >= 0:
        discard posix.send(SocketHandle(appConn), addr line[0], line.len, MSG_NOSIGNAL)

proc sendToApp(text: string): bool =
  ## A whole line to the app, under the lock the render thread's `s` takes;
  ## false once it is gone.
  {.cast(gcsafe).}:
    var line = text & "\n"
    var sent = 0
    withLock appLock:
      if appConn < 0:
        return false
      while sent < line.len:
        let n = posix.send(SocketHandle(appConn), addr line[sent], line.len - sent, MSG_NOSIGNAL)
        if n <= 0:
          return false
        sent += n
    true

proc setFrameVolume(volume: int, muted: bool) {.nimcall, gcsafe.} =
  ## Android's media volume moved: the frame's, as a volume command sets it
  ## (kept in frame.json, a `sound:volume` line the planes adopt). -1: the
  ## mute alone, the frame's volume kept.
  {.cast(gcsafe).}:
    let payload = if volume >= 0: %*{"volume": volume, "muted": muted} else: %*{"muted": muted}
    hostChannels.sendEvent("setVolume", payload, eoDriver)

proc setAppConn(fd: cint) =
  ## Before the old connection is closed, so nothing writes to its number.
  {.cast(gcsafe).}:
    withLock appLock:
      appConn = fd

proc inputLoop(args: InputArgs) {.thread.} =
  ## One client (the app). A touch costs a read and a channel send, not a
  ## render, so a scene asleep on a long interval hears it at once. Between
  ## reads it tells the app what to play and the frame's volume
  ## (sound_link.nim), as often as `pollMs` says.
  const BufferBytes = 16384
  var connFd: cint = -1
  var reader: AppReader
  var link: SoundLink
  var said: seq[AppSaid]
  let buffer = cast[ptr UncheckedArray[char]](alloc(BufferBytes))
  let name = cast[cstring](args.name[0].unsafeAddr)
  while true:
    if connFd < 0:
      let fd = connectInput(name)
      if fd < 0:
        sleep(300)
        continue
      connFd = fd
      setAppConn(fd)
      reader = AppReader()
      link = SoundLink()
    var ready = TPollfd(fd: connFd, events: POLLIN)
    let polled = posix.poll(addr ready, 1, link.pollMs.cint)
    var lost = false
    if polled > 0:
      let got = posix.read(connFd, buffer, BufferBytes)
      if got <= 0:
        lost = true
      else:
        said.setLen(0)
        reader.feed(toOpenArray(buffer, 0, got - 1), said)
        for item in said:
          if item.line.len == 0:
            link.heard(item)
          elif not link.hear(item.line, setFrameVolume):
            # The panel is fixed (the app locks its window): a touch arrives
            # in the panel's own pixels and the runtime turns it by `rotate`.
            handleLine(item.line, args.width, args.height)
    if not lost:
      for line in link.due(int64(epochTime() * 1000)):
        if not sendToApp(line):
          lost = true
          break
    if lost:
      link.gone()
      setAppConn(-1)
      discard posix.close(connFd)
      connFd = -1

# ---------------------------------------------------------------------- host

proc setup*(frameOS: DriverContext = nil): SetupResult =
  ## Nothing to install: no pins, no overlay, no console.
  setupOk()

proc init*(frameOS: DriverContext): Driver =
  let width = if frameOS.frameConfig != nil and frameOS.frameConfig.width > 0:
      frameOS.frameConfig.width else: 1280
  let height = if frameOS.frameConfig != nil and frameOS.frameConfig.height > 0:
      frameOS.frameConfig.height else: 800
  result = Driver(
    name: "androidFrame",
    dir: getEnv(DirEnv, "/tmp/frameos-android"),
    logger: frameOS.logger,
    panelWidth: width,
    panelHeight: height,
    shmFd: -1,
    fd: -1,
  )
  motionDetector = initMotionDetector()
  # The picture's memory first: the app hands over its region, or the driver
  # falls back to a file on a stand that has no app (the host, the emulator).
  var shm = getEnv(ShmSocketEnv, ShmSocketName)
  var shmName: array[64, char]
  for i in 0 ..< min(shm.len, shmName.len - 1):
    shmName[i] = shm[i]
  let given = requestShm(cast[cstring](addr shmName[0]))
  result.shmFd = given.fd
  result.shmBytes = given.bytes
  if not result.openFrame(width, height):
    result.logEvent("android:frame:error", %*{
      "path": (if result.shmFd >= 0: "ashmem " & $result.shmFd else: result.frameFile)})
  # The panel takes RGB565 as it is, and it never changes size: the app is
  # locked to the display's natural orientation and turns the picture on its
  # own canvas, so the host hands the scene over unturned and keeps one 565
  # canvas for every frame.
  var name = getEnv(SocketEnv, SocketName)
  var args = InputArgs(width: width, height: height)
  for i in 0 ..< min(name.len, args.name.len - 1):
    args.name[i] = name[i]
  initLock(appLock)
  openAppSettingsHook = openAppSettingsOnApp
  createThread(inputThread, inputLoop, args)
  result.logEvent("android:frame:ready", %*{"width": width, "height": height,
    "rotates": true, "shm": result.shmFd >= 0, "file": result.frameFile,
    "socket": name})

proc render*(self: Driver, image: Image) =
  if self.map == nil or image.isNil:
    return
  # The host polls this on the render thread and folds it in after the call
  # (frameos/driver_render_hint), so it is said here: a `threadvar` written at
  # init is not what the render thread reads. The panel is fixed; the app
  # turns the picture on its own canvas.
  reportPanelCanvas(self.panelWidth, self.panelHeight, PanelCanvasRgb565, rotates = true)
  try:
    self.copyFrame(image)
    self.publish()
  except Exception as e:
    self.logEvent("android:frame:error", %*{"error": e.msg})

proc turnOn*(self: Driver) =
  discard

proc turnOff*(self: Driver) =
  discard
