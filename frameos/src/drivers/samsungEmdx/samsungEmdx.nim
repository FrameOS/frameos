## Samsung EMDX color e-paper (the 32" EM32DX, the 13" EM13DX) over the
## network.
##
## The display downloads its picture itself; the frame only tells it where.
## That is Samsung's MDC protocol on TCP 1515: the display greets with
## `MDCSTART<<TLS>>`, the frame starts TLS on the same socket and sends the
## display's six-digit PIN, the display answers `MDCAUTH<<PASS>>`, and the
## content download command (0xC7, 0x53 0x80 <url>) hands it a URL. The
## display then GETs a `content.json` from that URL (the schedule Samsung's
## own E-Paper app sends) and the picture it names. On the way the frame asks
## the display for its battery (0x1B 0x73) and puts the charge in the frame's
## metrics, and for its content source (0xC7 0x81): the display plays one
## source, Phone, USB, Samsung VXT or Custom in Samsung's app, and a picture
## sent over the network shows only on Phone. A display on another source is
## put on Phone after the download, so the switch shows the new picture.
##
## The frame serves both from a listener of its own that lives for one push:
## `render` binds it on the address the frame reaches the display from, sends
## the command and serves until the picture has gone out whole or the time is
## up. Nothing else listens, and the paths carry a token made for the push.
## The protocol is WeeJeWel's node-samsung-emdx / node-samsung-mdc.
##
## The PIN is never logged. The display's certificate is its own self-signed
## one, so the TLS is not verified (as Samsung's tools do not): it keeps the
## PIN off the wire for a passive listener, nothing more.
##
## The picture is dithered here, to the colors the display's six inks look
## like (the frame's palette fitted onto Spectra 6's, as every Spectra 6
## panel's), and each pixel written as its ink's pure color: the display
## shows a pure color as its ink and dithers anything else again, over ours
## (docs/usb-disk.md "Colors"). The EM32DX's glass is portrait, 1440x2560: a
## picture of another shape is shrunk into its middle, so a frame hung in
## landscape is a portrait frame turned 90 or 270 degrees.

import pixie
import pixie/fileformats/png
import std/[json, math, nativesockets, net, os, posix, strutils, sysrand, times]
import checksums/md5
import frameos/driver_context
import frameos/driver_render_hint
import frameos/utils/dither

const
  MdcPort* = 1515
  MdcGreeting = "MDCSTART<<TLS>>"
  MdcAuthPass = "MDCAUTH<<PASS>>"
  MdcAuthFail = "MDCAUTH<<FAIL"
  MdcHeader = 0xAA
  MdcResponse = 0xFF
  MdcContentDownload = 0xC7
  MdcBattery = 0x1B
  MdcBatteryQuery = 0x73
  ## The content source, a subcommand of 0xC7 ("launcher play via"): read and
  ## set on an EM32DX, software 1130.7 (2026-12-19).
  MdcContentSource = 0x81
  MdcSourceUsb* = 3
  MdcSourcePhone* = 4
  ConnectTimeoutMs = 5000
  IoTimeoutMs = 10000
  ## The battery is asked for on the way to the picture; a display that does
  ## not answer gets the picture a few seconds later, no more.
  BatteryTimeoutMs = 3000
  ## A display woken by Wake-on-LAN takes a while to listen on 1515.
  WakeWindowSeconds = 40.0
  ## From the command to the last byte of the picture. The display fetches at
  ## once, but a 32" picture is megabytes over the display's Wi-Fi.
  ServeWindowSeconds = 90.0
  MaxRequestLine = 8192
  ## After a failed push the frame asks to be called back with the same
  ## picture (driver_render_hint): a minute, doubling, at most half an hour.
  RetryFirstSeconds = 60.0
  RetryMaxSeconds = 1800.0
  ## A display with no MAC to wake it (an EM32DX without the Wake-on-LAN
  ## radio) is off the network while it sleeps and comes back on its own:
  ## at the wake-up times set on it, its ON button, Samsung's app. It then
  ## stays awake for its sleep delay, three minutes at the least, so the
  ## frame looks every minute (a connect, nothing more) while a picture
  ## waits, and pushes it the moment the display is back. A backoff to half
  ## an hour would sleep through most of those windows.
  AsleepRetrySeconds = 60.0
  ## Where Samsung's app has the display keep a downloaded picture.
  ContentPathPrefix = "/home/owner/content/Downloads/vxtplayer/epaper/mobile/contents/"

type
  Driver* = ref object of FrameOSDriver
    logger*: DriverLogger
    host*: string
    port*: int
    pin*: string
    mac*: string
    servePort*: int
    serveWindowSeconds*: float
    pushedHash*: string ## the picture the display has
    pendingHash*: string ## the picture `pendingPng` is
    pendingPng*: string
    failures*: int
    asleepSince*: float ## when the display stopped answering, 0 while it does
    warnedUnconfigured*: bool
    palette*: seq[(int, int, int)] ## what the inks look like; empty: Spectra 6's stock table

  DisplayUnreachable* = object of IOError
    ## Nothing listened on the MDC port: asleep, off or not on the network.

  MdcReply* = object
    ack*: bool
    command*: int
    payload*: string

  DisplayBattery* = object
    known*: bool
    percent*: int
    pluggedIn*: bool

  PushResult* = object
    localAddress*: string
    servePort*: int
    requests*: int
    battery*: DisplayBattery
    contentSource*: int ## what the display played, -1 not known
    contentSourceAfter*: int ## what it plays after being put on Phone, -1 not set

proc init*(frameOS: DriverContext): Driver =
  let config = frameOS.frameConfig.deviceConfig
  result = Driver(
    name: "samsungEmdx",
    logger: frameOS.logger,
    host: config.emdxHost.strip(),
    port: MdcPort,
    pin: config.emdxPin.strip(),
    mac: config.emdxMac.strip(),
    servePort: config.emdxServePort,
    serveWindowSeconds: ServeWindowSeconds,
    palette: fitPaletteOverride(
      if frameOS.frameConfig.palette.isNil: @[] else: frameOS.frameConfig.palette.colors,
      spectra6ColorPalette),
  )

# ---------------------------------------------------------------------------
# The protocol, pure.

proc mdcChecksum(bytes: string): char =
  var sum = 0
  for c in bytes:
    sum += ord(c)
  chr(sum mod 256)

proc mdcCommand*(command: int, data: string, displayId = 0): string =
  ## `AA <command> <id> <len> <data> <checksum>`; the checksum is the byte sum
  ## of everything after the header, mod 256.
  let payload = chr(command) & chr(displayId and 0xFF) & chr(data.len) & data
  chr(MdcHeader) & payload & mdcChecksum(payload)

proc contentDownloadCommand*(url: string, displayId = 0): string =
  ## `AA C7 <id> <len> 53 80 <url len> <url> <checksum>`.
  if url.len == 0:
    raise newException(ValueError, "Empty content URL")
  if url.len > 252:
    raise newException(ValueError, "Content URL longer than 252 bytes")
  mdcCommand(MdcContentDownload, "\x53\x80" & chr(url.len) & url, displayId)

proc batteryCommand*(displayId = 0): string =
  ## `AA 1B <id> 01 73 <checksum>`: the battery, asked.
  mdcCommand(MdcBattery, $chr(MdcBatteryQuery), displayId)

proc contentSourceCommand*(source = -1, displayId = 0): string =
  ## `AA C7 <id> 01 81 <checksum>` asks for the display's content source;
  ## with a `source`, `AA C7 <id> 02 81 <source> <checksum>` sets it.
  if source < 0:
    mdcCommand(MdcContentDownload, $chr(MdcContentSource), displayId)
  else:
    mdcCommand(MdcContentDownload, chr(MdcContentSource) & chr(source and 0xFF), displayId)

proc parseMdcReply*(header, rest: string): MdcReply =
  ## `header` is `AA FF <id> <len>`, `rest` the `<len>` data bytes and the
  ## checksum. Data is `A`/`N`, the command answered, then its payload.
  if header.len != 4 or ord(header[0]) != MdcHeader or ord(header[1]) != MdcResponse:
    raise newException(IOError, "The display answered something that is not an MDC reply")
  let length = ord(header[3])
  if length < 2 or rest.len != length + 1:
    raise newException(IOError, "The display's MDC reply is cut short")
  let data = rest[0 ..< length]
  if mdcChecksum(header[1 .. 3] & data) != rest[length]:
    raise newException(IOError, "The display's MDC reply has a bad checksum")
  result.command = ord(data[1])
  result.payload = data[2 .. ^1]
  case data[0]
  of 'A': result.ack = true
  of 'N': result.ack = false
  else:
    raise newException(IOError, "The display's MDC reply is neither ACK nor NAK")

proc parseBattery*(reply: MdcReply): DisplayBattery =
  ## The answer to `batteryCommand`: `73 ?? warning ?? percent ?? power`,
  ## power 2 on the charger (node-samsung-mdc's reading of it). An EM32DX on
  ## its charger answered `73 00 01 01 1D 02 02`: 29 %. Anything else is not
  ## known, never an error: the battery rides along with a push.
  let data = reply.payload
  if not reply.ack or reply.command != MdcBattery or data.len < 7 or
      ord(data[0]) != MdcBatteryQuery or ord(data[4]) > 100:
    return
  DisplayBattery(known: true, percent: ord(data[4]), pluggedIn: ord(data[6]) == 2)

proc parseContentSource*(reply: MdcReply): int =
  ## The answer to `contentSourceCommand`, `81 <source>`: an EM32DX answered
  ## 3 on USB and 4 on Phone. -1 when it is not one.
  if not reply.ack or reply.command != MdcContentDownload or reply.payload.len < 2 or
      ord(reply.payload[0]) != MdcContentSource:
    return -1
  ord(reply.payload[1])

proc sourceName*(source: int): string =
  case source
  of MdcSourcePhone: "phone"
  of MdcSourceUsb: "usb"
  elif source < 0: "unknown"
  else: $source

proc parseMac*(mac: string): string =
  ## Six bytes from `aa:bb:cc:dd:ee:ff` (or `-`, or none); "" when it is not one.
  var hex = ""
  for c in mac.strip():
    if c in {':', '-', '.'}:
      continue
    if c notin HexDigits:
      return ""
    hex.add(c)
  if hex.len != 12:
    return ""
  for i in 0 ..< 6:
    result.add(chr(parseHexInt(hex[i * 2 .. i * 2 + 1])))

proc magicPacket*(macBytes: string): string =
  result = repeat('\xFF', 6)
  for i in 0 ..< 16:
    result.add(macBytes)

proc randomHex(bytes: int): string =
  for b in urandom(bytes):
    result.add(toHex(b.int, 2))

proc newFileId*(): string =
  ## An upper-case UUID v4, as Samsung's app names a picture.
  var bytes = urandom(16)
  bytes[6] = byte((bytes[6].int and 0x0F) or 0x40)
  bytes[8] = byte((bytes[8].int and 0x3F) or 0x80)
  var hex = ""
  for b in bytes:
    hex.add(toHex(b.int, 2))
  hex[0 ..< 8] & "-" & hex[8 ..< 12] & "-" & hex[12 ..< 16] & "-" & hex[16 ..< 20] & "-" & hex[20 ..< 32]

proc contentJson*(imageUrl, fileId, fileName: string, fileSize: int, createTime: string): string =
  ## The schedule Samsung's E-Paper app hands the display: one picture, shown
  ## from 1970 to 2999. Slashes escaped as the app writes them.
  let content = %*{
    "schedule": [{
      "start_date": "1970-01-01",
      "stop_date": "2999-12-31",
      "start_time": "00:00:00",
      "contents": [{
        "image_url": imageUrl,
        "file_id": fileId,
        "file_path": ContentPathPrefix & fileId & "/" & fileName,
        "duration": 91326,
        "file_size": $fileSize,
        "file_name": fileName,
      }],
    }],
    "name": "FrameOS",
    "version": 1,
    "create_time": createTime,
    "id": fileId,
    "program_id": "com.samsung.ios.ePaper",
    "content_type": "ImageContent",
    "deploy_type": "MOBILE",
  }
  ($content).replace("/", "\\/")

proc parseByteRange*(header: string, total: int): tuple[ok: bool, first, last: int] =
  ## One `bytes=a-b`, `bytes=a-` or `bytes=-n` range; not ok when there is no
  ## usable one (the whole body is sent then).
  let value = header.strip()
  if total <= 0 or not value.toLowerAscii().startsWith("bytes=") or ',' in value:
    return (false, 0, 0)
  let spec = value[6 .. ^1].strip()
  let dash = spec.find('-')
  if dash < 0:
    return (false, 0, 0)
  try:
    let a = spec[0 ..< dash].strip()
    let b = spec[dash + 1 .. ^1].strip()
    var first, last: int
    if a.len == 0:
      if b.len == 0:
        return (false, 0, 0)
      first = max(0, total - parseInt(b))
      last = total - 1
    else:
      first = parseInt(a)
      last = if b.len == 0: total - 1 else: min(parseInt(b), total - 1)
    if first < 0 or first > last or first >= total:
      return (false, 0, 0)
    (true, first, last)
  except ValueError:
    (false, 0, 0)

const spectra6Inks* = [(0, 0, 0), (255, 255, 255), (255, 255, 0), (255, 0, 0), (0, 0, 0), (0, 0, 255), (0, 255, 0)]
  ## Spectra 6's inks in their pure colors, by the table's index
  ## (spectra6ColorPalette: black, white, yellow, red, the hole, blue,
  ## green): what the display takes as the ink itself and dithers no further.

proc inkedPicture*(image: Image, palette: seq[(int, int, int)] = @[]): string =
  ## The picture as packed RGB in the display's inks: anything transparent
  ## laid on white, dithered to the colors the inks look like (`palette`, the
  ## stock table when empty; a photo's own sidecar palette wins, through
  ## activePalette) and each pixel written as its ink's pure color.
  var source = image
  if not image.isOpaque():
    source = newImage(image.width, image.height)
    source.fill(rgba(255, 255, 255, 255))
    source.draw(image)
  let width = image.width
  result = newString(width * image.height * 3)
  source.forEachPaletteDithered(activePalette(if palette.len > 0: palette else: spectra6ColorPalette), x, y, index):
    let
      ink = spectra6Inks[min(index.int, spectra6Inks.high)]
      at = (y * width + x) * 3
    result[at] = chr(ink[0])
    result[at + 1] = chr(ink[1])
    result[at + 2] = chr(ink[2])

# ---------------------------------------------------------------------------
# Sockets.

proc setIoTimeouts(socket: Socket, ms: int) =
  var tv = Timeval(tv_sec: posix.Time(ms div 1000), tv_usec: Suseconds((ms mod 1000) * 1000))
  discard setsockopt(socket.getFd(), SOL_SOCKET, SO_RCVTIMEO, addr tv, SockLen(sizeof(tv)))
  discard setsockopt(socket.getFd(), SOL_SOCKET, SO_SNDTIMEO, addr tv, SockLen(sizeof(tv)))

proc sendWakeOnLan(self: Driver) =
  let macBytes = parseMac(self.mac)
  if macBytes.len == 0:
    raise newException(ValueError, "The display's MAC address is not one: " & self.mac)
  let socket = newSocket(Domain.AF_INET, SockType.SOCK_DGRAM, Protocol.IPPROTO_UDP)
  try:
    socket.setSockOpt(OptBroadcast, true)
    socket.sendTo("255.255.255.255", Port(9), magicPacket(macBytes))
  finally:
    socket.close()

proc connectDisplay(self: Driver): Socket =
  ## One connect, or with a MAC to wake the display, a wake and connects until
  ## it listens.
  let deadline = epochTime() + (if self.mac.len > 0: WakeWindowSeconds else: 0.0)
  var lastError = ""
  while true:
    if self.mac.len > 0:
      self.sendWakeOnLan()
    let socket = newSocket()
    try:
      socket.connect(self.host, Port(self.port), timeout = ConnectTimeoutMs)
      return socket
    except CatchableError as e:
      socket.close()
      lastError = e.msg
    if epochTime() >= deadline:
      break
    os.sleep(2000)
  raise newException(DisplayUnreachable, "Could not reach the display at " & self.host & ":" &
    $self.port & ": " & lastError)

proc displayTlsContext(): SslContext =
  ## Unverified (the display's certificate is its own), and OpenSSL's
  ## security level 1 so an older display's TLS 1.2 suite is not refused.
  ## LibreSSL has no levels and takes the plain context.
  try:
    newContext(verifyMode = CVerifyNone, cipherList = "DEFAULT:@SECLEVEL=1")
  except SslError:
    newContext(verifyMode = CVerifyNone)

proc authenticate(self: Driver, socket: Socket, ctx: SslContext) =
  let greeting = socket.recv(MdcGreeting.len, timeout = IoTimeoutMs)
  if greeting != MdcGreeting:
    raise newException(IOError, "The display did not offer TLS on " & $self.port &
      " (is it an EMDX, and is its secured MDC on?)")
  ctx.wrapConnectedSocket(socket, handshakeAsClient)
  socket.send(self.pin)
  let answer = socket.recv(MdcAuthPass.len, timeout = IoTimeoutMs)
  if answer == MdcAuthPass:
    return
  if answer.startsWith(MdcAuthFail):
    var code = ""
    try:
      code = socket.recv(5, timeout = 1000)
    except CatchableError:
      discard
    if code.startsWith("x01"):
      raise newException(IOError, "The display refused the PIN")
    if code.startsWith("x02"):
      raise newException(IOError, "The display is blocking connections after wrong PINs; wait and try again")
    raise newException(IOError, "The display refused the connection")
  raise newException(IOError, "The display answered the PIN with something unexpected")

proc readReply(socket: Socket, timeoutMs = IoTimeoutMs): MdcReply =
  let header = socket.recv(4, timeout = timeoutMs)
  if header.len < 4:
    raise newException(IOError, "The display closed the MDC connection")
  let rest = socket.recv(ord(header[3]) + 1, timeout = timeoutMs)
  parseMdcReply(header, rest)

proc respond(client: Socket, status: string, contentType: string, body: string,
             headOnly: bool, extraHeaders = "") =
  var head = "HTTP/1.1 " & status & "\r\n" &
    "Content-Type: " & contentType & "\r\n" &
    "Content-Length: " & $body.len & "\r\n" &
    "Cache-Control: no-store\r\n" &
    extraHeaders &
    "Connection: close\r\n\r\n"
  client.send(head)
  if not headOnly and body.len > 0:
    client.send(body)

proc serveRequest(client: Socket, token, fileName, content, png: string): bool =
  ## One request from the display. True once the picture's last byte has
  ## gone out.
  client.setIoTimeouts(IoTimeoutMs)
  let requestLine = client.recvLine(timeout = IoTimeoutMs, maxLength = MaxRequestLine)
  var rangeHeader = ""
  while true:
    let line = client.recvLine(timeout = IoTimeoutMs, maxLength = MaxRequestLine)
    if line.len == 0 or line == "\r\n":
      break
    if line.toLowerAscii().startsWith("range:"):
      rangeHeader = line[6 .. ^1]
  let parts = requestLine.splitWhitespace()
  if parts.len < 2:
    return false
  let httpMethod = parts[0]
  var path = parts[1]
  let query = path.find('?')
  if query >= 0:
    path = path[0 ..< query]
  if httpMethod notin ["GET", "HEAD"]:
    client.respond("405 Method Not Allowed", "text/plain", "", headOnly = true)
    return false
  let headOnly = httpMethod == "HEAD"
  if path == "/" & token & "/content.json":
    client.respond("200 OK", "application/json", content, headOnly)
    return false
  if path != "/" & token & "/" & fileName:
    client.respond("404 Not Found", "text/plain", "", headOnly = true)
    return false
  let byteRange = parseByteRange(rangeHeader, png.len)
  if byteRange.ok:
    client.respond("206 Partial Content", "image/png", png[byteRange.first .. byteRange.last], headOnly,
      "Accept-Ranges: bytes\r\nContent-Range: bytes " & $byteRange.first & "-" & $byteRange.last &
      "/" & $png.len & "\r\n")
    return not headOnly and byteRange.last == png.len - 1
  client.respond("200 OK", "image/png", png, headOnly, "Accept-Ranges: bytes\r\n")
  not headOnly

proc push*(self: Driver, png: string): PushResult =
  ## Tell the display to download `png` and serve it the download. Raises
  ## with what went wrong; returns once the picture has gone out whole.
  let ctx = displayTlsContext()
  var mdc: Socket = nil
  var mdcOpen = false
  var listener: Socket = nil
  try:
    mdc = self.connectDisplay()
    mdcOpen = true
    mdc.setIoTimeouts(IoTimeoutMs)
    # The address the frame reaches the display from is the one the display
    # can reach the frame on.
    let localAddress = mdc.getLocalAddr()[0]
    listener = newSocket()
    listener.setSockOpt(OptReuseAddr, true)
    listener.bindAddr(Port(max(0, self.servePort)), localAddress)
    listener.listen()
    let servePort = listener.getLocalAddr()[1].int
    result = PushResult(localAddress: localAddress, servePort: servePort, contentSource: -1,
      contentSourceAfter: -1)

    self.authenticate(mdc, ctx)

    # The battery, while the display is awake and listening anyway. Nothing
    # rides on the answer: a display that does not know the question, or
    # answers late, gets its picture all the same.
    try:
      mdc.send(batteryCommand())
      result.battery = parseBattery(readReply(mdc, BatteryTimeoutMs))
    except CatchableError:
      discard
    # Which source the display plays, the same way.
    try:
      mdc.send(contentSourceCommand())
      result.contentSource = parseContentSource(readReply(mdc, BatteryTimeoutMs))
    except CatchableError:
      discard

    let token = randomHex(16)
    let fileId = newFileId()
    let fileName = fileId & ".png"
    let base = "http://" & localAddress & ":" & $servePort & "/" & token & "/"
    let content = contentJson(base & fileName, fileId, fileName, png.len,
      now().utc.format("yyyy-MM-dd HH:mm:ss"))
    mdc.send(contentDownloadCommand(base & "content.json"))

    # The command's answer and the display's requests may come in either
    # order: wait for both on one poll.
    let deadline = epochTime() + self.serveWindowSeconds
    var acked = false
    var served = false
    while not served:
      let remainingMs = int((deadline - epochTime()) * 1000)
      if remainingMs <= 0:
        if acked:
          raise newException(IOError, "The display took the command but did not download the picture in " &
            $int(self.serveWindowSeconds) & " s (can it reach " & localAddress & ":" & $servePort & "?)")
        raise newException(IOError, "The display did not answer the content download command")
      var ready = @[listener.getFd()]
      if mdcOpen:
        ready.add(mdc.getFd())
      if mdcOpen and mdc.hasDataBuffered():
        ready = @[mdc.getFd()]
      elif selectRead(ready, min(remainingMs, 1000)) <= 0:
        continue
      if mdcOpen and mdc.getFd() in ready:
        # A reply that does not come or does not read is no failure on its
        # own: whether the display downloads says that. A NAK is.
        var reply: MdcReply
        var replied = false
        try:
          reply = readReply(mdc)
          replied = true
        except CatchableError:
          discard
        if replied and (reply.command != MdcContentDownload or parseContentSource(reply) >= 0):
          continue # the battery's or the source's answer, late: the command's is still to come
        mdc.close()
        mdcOpen = false
        if replied:
          if not reply.ack:
            raise newException(IOError, "The display refused the content download (NAK " &
              reply.payload.toHex() & ")")
          acked = true
      if listener.getFd() in ready:
        var client: Socket
        listener.accept(client)
        try:
          inc result.requests
          served = serveRequest(client, token, fileName, content, png)
        except CatchableError:
          discard # the display asks again, or the window ends
        finally:
          client.close()

    # The display plays its content source alone, and kept the picture
    # whatever that is: on Phone it shows. Set after the download, so the
    # switch shows this picture and not the one before it, on a connection of
    # its own (the display may have closed the first). Nothing rides on it.
    if result.contentSource >= 0 and result.contentSource != MdcSourcePhone:
      if mdcOpen:
        mdc.close()
        mdcOpen = false
      try:
        mdc = self.connectDisplay()
        mdcOpen = true
        mdc.setIoTimeouts(IoTimeoutMs)
        self.authenticate(mdc, ctx)
        mdc.send(contentSourceCommand(MdcSourcePhone))
        if readReply(mdc, BatteryTimeoutMs).ack:
          mdc.send(contentSourceCommand())
          result.contentSourceAfter = parseContentSource(readReply(mdc, BatteryTimeoutMs))
      except CatchableError:
        discard
  finally:
    if mdcOpen:
      mdc.close()
    if listener != nil:
      listener.close()
    ctx.destroyContext()

# ---------------------------------------------------------------------------
# The driver.

proc logError(self: Driver, message: string) =
  self.logger.log(%*{
    "event": "driver:samsungEmdx:error",
    "host": self.host,
    "error": message,
  })

proc retryLater(self: Driver, message: string) =
  ## A display that answered and failed (a wrong PIN, a refused command, no
  ## download), or one a wake did not bring back: back off, so a wrong PIN
  ## does not keep it blocking connections.
  inc self.failures
  let retry = min(RetryMaxSeconds, RetryFirstSeconds * float(1 shl min(self.failures - 1, 5)))
  self.logError(message & "; trying again in " & $int(retry) & " s")
  requestEarlierRender(retry)

proc render*(self: Driver, image: Image) =
  if self.host.len == 0 or self.pin.len == 0:
    if not self.warnedUnconfigured:
      self.warnedUnconfigured = true
      self.logError("No display address or PIN set for the Samsung EMDX")
    return
  try:
    let rgb = inkedPicture(image, self.palette)
    if rgb.len == 0:
      return
    let hash = $getMD5(rgb)
    if hash == self.pushedHash:
      return
    if hash != self.pendingHash:
      self.pendingPng = encodePng(image.width, image.height, 3, rgb[0].unsafeAddr, rgb.len)
      self.pendingHash = hash
    let started = epochTime()
    let bytes = self.pendingPng.len
    let pushed = self.push(self.pendingPng)
    self.pushedHash = hash
    self.pendingHash = ""
    self.pendingPng = ""
    self.failures = 0
    var entry = %*{
      "event": "driver:samsungEmdx",
      "host": self.host,
      "bytes": bytes,
      "served": pushed.localAddress & ":" & $pushed.servePort,
      "requests": pushed.requests,
      "seconds": round(epochTime() - started, 2),
    }
    if self.asleepSince > 0:
      entry["waitedSeconds"] = %int(epochTime() - self.asleepSince)
      self.asleepSince = 0
    if pushed.contentSource >= 0:
      entry["contentSource"] = %sourceName(pushed.contentSource)
    if pushed.contentSource >= 0 and pushed.contentSource != MdcSourcePhone:
      entry["contentSourceAfter"] = %sourceName(pushed.contentSourceAfter)
    if pushed.battery.known:
      entry["battery"] = %pushed.battery.percent
      entry["pluggedIn"] = %pushed.battery.pluggedIn
      # Into the frame's next metrics sample (frameos/driver_render_hint).
      reportDisplayBattery(pushed.battery.percent, onBattery = not pushed.battery.pluggedIn)
    self.logger.log(entry)
  except DisplayUnreachable as e:
    if self.mac.len > 0:
      self.retryLater(e.msg)
    else:
      # Asleep, most likely: wait for it to wake, and say so once.
      if self.asleepSince == 0:
        self.asleepSince = epochTime()
        self.logError(e.msg & "; it may be asleep: trying again every " &
          $int(AsleepRetrySeconds) & " s until it wakes")
      requestEarlierRender(AsleepRetrySeconds)
  except CatchableError as e:
    self.asleepSince = 0
    self.retryLater(e.msg)
