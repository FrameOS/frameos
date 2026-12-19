## The Samsung EMDX driver against a fake display: MDC on a local port with
## the display's TLS-after-greeting and PIN, the content download command,
## then the display's own downloads of content.json and the picture.
import std/[httpclient, json, nativesockets, net, options, os, posix, strutils, unittest]
import pixie

import ../samsungEmdx
import frameos/driver_context
import frameos/driver_render_hint

const
  # Self-signed P-256 for localhost / 127.0.0.1 (utils/tests/test_tls_client's).
  displayCert = """-----BEGIN CERTIFICATE-----
MIIBmjCCAUGgAwIBAgIUZamAN7dinEGglG7utfMsGMaoY5swCgYIKoZIzj0EAwIw
FDESMBAGA1UEAwwJbG9jYWxob3N0MCAXDTI2MDkxMjEyMjAwMFoYDzIxMjYwODE5
MTIyMDAwWjAUMRIwEAYDVQQDDAlsb2NhbGhvc3QwWTATBgcqhkjOPQIBBggqhkjO
PQMBBwNCAASMI/JAkpfQaY6MDcq29H17JILDjmU+ewB91LvQhsxdpaE5OaszaSUA
ZNK9QzwNkdAzyY1K0TAToIc5i46mQGm7o28wbTAdBgNVHQ4EFgQUJ4P/LWfu8ZcB
SLelGeRgm5ioawQwHwYDVR0jBBgwFoAUJ4P/LWfu8ZcBSLelGeRgm5ioawQwDwYD
VR0TAQH/BAUwAwEB/zAaBgNVHREEEzARgglsb2NhbGhvc3SHBH8AAAEwCgYIKoZI
zj0EAwIDRwAwRAIgId13ZagrbcVFwPpJKQoawNrBB0m0zXb9UAKYErVrt+gCIBvt
ed4IFxd0P+pnRIL9P6rkTp35FXAiA3YX696h4QuJ
-----END CERTIFICATE-----
"""
  displayKey = """-----BEGIN EC PRIVATE KEY-----
MHcCAQEEIJyAmtKAVs7XPLTMJD7guygpiNJd3O9y2MtywgoTnARroAoGCCqGSM49
AwEHoUQDQgAEjCPyQJKX0GmOjA3KtvR9eySCw45lPnsAfdS70IbMXaWhOTmrM2kl
AGTSvUM8DZHQM8mNStEwE6CHOYuOpkBpuw==
-----END EC PRIVATE KEY-----
"""
  displayPin = "123456"

type
  DisplayMode = enum
    ackFirst      ## answers the command, then downloads
    downloadFirst ## downloads, then answers (the driver must not wait on the answer)
    nak           ## refuses the command
    noDownload    ## answers and never downloads

  BatteryAnswer = enum
    batteryOnCharger ## 29 %, plugged in: what an EM32DX answered
    batteryUnknown   ## refuses the question
    batteryTwice     ## answers, and again before it answers the command

  DisplayArgs = object
    port: int
    mode: DisplayMode
    battery: BatteryAnswer
    source: int ## its content source; -1 refuses the question
    certFile, keyFile: string

  DisplayReport = object
    pin: string
    batteryAsked: bool
    sourceAsked: bool
    sourceSet: int ## what a second connection set the source to, -1 none
    command: string
    contentUrl: string
    content: string
    imageUrl: string
    imageStatus: string
    imageType: string
    image: string
    rangeStatus: string
    rangeBody: string

var ready: Channel[bool]
var reports: Channel[DisplayReport]
ready.open()
reports.open()

proc mdcReply(ack: bool, command: int, payload = ""): string =
  let data = (if ack: "A" else: "N") & chr(command) & payload
  let body = "\xFF\x00" & chr(data.len) & data
  var sum = 0
  for c in body:
    sum += ord(c)
  "\xAA" & body & chr(sum mod 256)

proc download(report: var DisplayReport) =
  let client = newHttpClient(timeout = 10000)
  try:
    report.content = client.getContent(report.contentUrl)
    let content = parseJson(report.content)
    report.imageUrl = content["schedule"][0]["contents"][0]["image_url"].getStr()
    client.headers = newHttpHeaders({"Range": "bytes=0-7"})
    let head = client.get(report.imageUrl)
    report.rangeStatus = head.status
    report.rangeBody = head.body
    client.headers = newHttpHeaders()
    let image = client.get(report.imageUrl)
    report.imageStatus = image.status
    report.imageType = image.headers.getOrDefault("Content-Type")
    report.image = image.body
  finally:
    client.close()

proc fakeDisplay(args: DisplayArgs) {.thread.} =
  var report = DisplayReport(sourceSet: -1)
  let listener = newSocket()
  listener.setSockOpt(OptReuseAddr, true)
  listener.bindAddr(Port(args.port), "127.0.0.1")
  listener.listen()
  ready.send(true)
  var client: Socket
  listener.accept(client)
  var open = true
  try:
    # A driver that goes away must not hang the display (and the test).
    var tv = Timeval(tv_sec: posix.Time(5), tv_usec: Suseconds(0))
    discard setsockopt(client.getFd(), SOL_SOCKET, SO_RCVTIMEO, addr tv, SockLen(sizeof(tv)))
    client.send("MDCSTART<<TLS>>")
    let ctx = newContext(verifyMode = CVerifyNone, certFile = args.certFile, keyFile = args.keyFile)
    ctx.wrapConnectedSocket(client, handshakeAsServer)
    report.pin = client.recv(6, timeout = 5000)
    if report.pin != displayPin:
      client.send("MDCAUTH<<FAIL:0x01>>")
      return
    client.send("MDCAUTH<<PASS>>")
    let batteryAnswer = mdcReply(true, 0x1B, "\x73\x00\x01\x01\x1D\x02\x02")
    var header = client.recv(4, timeout = 5000)
    report.command = header & client.recv(ord(header[3]) + 1, timeout = 5000)
    while ord(report.command[1]) == 0x1B or report.command == contentSourceCommand():
      if ord(report.command[1]) == 0x1B:
        report.batteryAsked = report.command == batteryCommand()
        client.send(if args.battery == batteryUnknown: mdcReply(false, 0x1B, "\x73") else: batteryAnswer)
      else:
        report.sourceAsked = true
        client.send(if args.source < 0: mdcReply(false, 0xC7, "\x81")
                    else: mdcReply(true, 0xC7, "\x81" & chr(args.source)))
      header = client.recv(4, timeout = 5000)
      report.command = header & client.recv(ord(header[3]) + 1, timeout = 5000)
    report.contentUrl = report.command[7 ..< 7 + ord(report.command[6])]
    if args.battery == batteryTwice:
      client.send(batteryAnswer)
    case args.mode
    of nak:
      client.send(mdcReply(false, 0xC7))
    of ackFirst:
      client.send(mdcReply(true, 0xC7))
      report.download()
    of downloadFirst:
      report.download()
      client.send(mdcReply(true, 0xC7))
    of noDownload:
      client.send(mdcReply(true, 0xC7))
    # Not on Phone: the driver comes back once the picture is in, to set it.
    if args.source >= 0 and args.source != MdcSourcePhone and args.mode in {ackFirst, downloadFirst}:
      client.close()
      open = false
      var waiting = @[listener.getFd()]
      if selectRead(waiting, 5000) > 0:
        # A socket of its own: accept reuses the one it is given, TLS and all.
        client = nil
        listener.accept(client)
        open = true
        discard setsockopt(client.getFd(), SOL_SOCKET, SO_RCVTIMEO, addr tv, SockLen(sizeof(tv)))
        client.send("MDCSTART<<TLS>>")
        ctx.wrapConnectedSocket(client, handshakeAsServer)
        discard client.recv(6, timeout = 5000)
        client.send("MDCAUTH<<PASS>>")
        header = client.recv(4, timeout = 5000)
        let set = header & client.recv(ord(header[3]) + 1, timeout = 5000)
        if set == contentSourceCommand(ord(set[5])):
          report.sourceSet = ord(set[5])
          client.send(mdcReply(true, 0xC7, "\x81" & set[5]))
          header = client.recv(4, timeout = 5000)
          discard client.recv(ord(header[3]) + 1, timeout = 5000)
          client.send(mdcReply(true, 0xC7, "\x81" & set[5]))
  except CatchableError as e:
    report.imageStatus = "error: " & e.msg
  finally:
    if open:
      client.close()
    listener.close()
    reports.send(report)

type LogSink = ref object
  entries: seq[JsonNode]

proc makeLogger(sink: LogSink): DriverLogger =
  result = DriverLogger(enabled: true)
  result.log = proc(payload: JsonNode) =
    sink.entries.add(copy(payload))

let certFile = getTempDir() / ("frameos-emdx-test-" & $getCurrentProcessId() & ".crt")
let keyFile = getTempDir() / ("frameos-emdx-test-" & $getCurrentProcessId() & ".key")
writeFile(certFile, displayCert)
writeFile(keyFile, displayKey)
var nextPort = 19560

proc runAgainstDisplay(mode: DisplayMode, pin: string, image: Image,
                       sink: LogSink, driver: var Driver,
                       battery = batteryOnCharger, source = MdcSourcePhone): DisplayReport =
  inc nextPort
  var thread: Thread[DisplayArgs]
  createThread(thread, fakeDisplay, DisplayArgs(port: nextPort, mode: mode,
    battery: battery, source: source, certFile: certFile, keyFile: keyFile))
  discard ready.recv()
  driver = Driver(name: "samsungEmdx", logger: makeLogger(sink), host: "127.0.0.1",
    port: nextPort, pin: pin, serveWindowSeconds: 5.0)
  driver.render(image)
  result = reports.recv()
  joinThread(thread)

proc picture(): Image =
  ## The red ink as Spectra 6's stock table says it looks.
  result = newImage(64, 36)
  result.fill(rgba(107, 17, 25, 255))

suite "samsungEmdx protocol":
  test "the content download command is framed and summed as MDC":
    let url = "http://10.0.0.2:3000/content.json"
    let command = contentDownloadCommand(url)
    check ord(command[0]) == 0xAA
    check ord(command[1]) == 0xC7
    check ord(command[2]) == 0
    check ord(command[3]) == url.len + 3
    check command[4 .. 5] == "\x53\x80"
    check ord(command[6]) == url.len
    check command[7 ..< 7 + url.len] == url
    var sum = 0
    for c in command[1 ..< ^1]:
      sum += ord(c)
    check ord(command[^1]) == sum mod 256
    expect ValueError:
      discard contentDownloadCommand(repeat('a', 253))

  test "a reply is read, and a bad checksum is not":
    let ack = mdcReply(true, 0xC7)
    let reply = parseMdcReply(ack[0 .. 3], ack[4 .. ^1])
    check reply.ack
    check reply.command == 0xC7
    var broken = ack
    broken[^1] = chr((ord(broken[^1]) + 1) mod 256)
    expect IOError:
      discard parseMdcReply(broken[0 .. 3], broken[4 .. ^1])
    let refused = mdcReply(false, 0xC7)
    check not parseMdcReply(refused[0 .. 3], refused[4 .. ^1]).ack

  test "the battery is asked and read as an EM32DX answered it":
    check batteryCommand() == "\xAA\x1B\x00\x01\x73\x8F"
    let answer = mdcReply(true, 0x1B, "\x73\x00\x01\x01\x1D\x02\x02")
    let battery = parseBattery(parseMdcReply(answer[0 .. 3], answer[4 .. ^1]))
    check battery.known and battery.percent == 29 and battery.pluggedIn
    let onCell = mdcReply(true, 0x1B, "\x73\x00\x01\x01\x40\x02\x01")
    check not parseBattery(parseMdcReply(onCell[0 .. 3], onCell[4 .. ^1])).pluggedIn
    let refused = mdcReply(false, 0x1B, "\x73")
    check not parseBattery(parseMdcReply(refused[0 .. 3], refused[4 .. ^1])).known
    let nonsense = mdcReply(true, 0x1B, "\x73\x00\x01\x01\xC8\x02\x02")
    check not parseBattery(parseMdcReply(nonsense[0 .. 3], nonsense[4 .. ^1])).known

  test "MAC addresses and the magic packet":
    check parseMac("00:11:22:aa:BB:ff") == "\x00\x11\x22\xAA\xBB\xFF"
    check parseMac("00-11-22-aa-bb-ff").len == 6
    check parseMac("001122aabbff").len == 6
    check parseMac("00:11:22:aa:bb") == ""
    check parseMac("zz:11:22:aa:bb:ff") == ""
    let packet = magicPacket(parseMac("00:11:22:aa:bb:ff"))
    check packet.len == 102
    check packet[0 .. 5] == repeat('\xFF', 6)
    check packet[96 .. 101] == "\x00\x11\x22\xAA\xBB\xFF"

  test "byte ranges":
    check parseByteRange("bytes=0-7", 100) == (true, 0, 7)
    check parseByteRange("bytes=90-", 100) == (true, 90, 99)
    check parseByteRange("bytes=-10", 100) == (true, 90, 99)
    check parseByteRange("bytes=50-500", 100) == (true, 50, 99)
    check parseByteRange("bytes=100-", 100).ok == false
    check parseByteRange("bytes=0-1,4-5", 100).ok == false
    check parseByteRange("", 100).ok == false

  test "content.json is Samsung's schedule with its slashes escaped":
    let text = contentJson("http://10.0.0.2:3000/t/A.png", "A", "A.png", 1234, "2026-12-02 10:00:00")
    check "http:\\/\\/10.0.0.2:3000\\/t\\/A.png" in text
    let content = parseJson(text)
    let item = content["schedule"][0]["contents"][0]
    check item["file_size"].getStr() == "1234"
    check item["file_path"].getStr() == "/home/owner/content/Downloads/vxtplayer/epaper/mobile/contents/A/A.png"
    check content["program_id"].getStr() == "com.samsung.ios.ePaper"
    check content["content_type"].getStr() == "ImageContent"

  test "file ids are upper-case UUID v4s":
    let id = newFileId()
    check id.len == 36
    check id == id.toUpperAscii()
    check id[14] == '4'
    check id[19] in {'8', '9', 'A', 'B'}

  test "the picture is dithered to the inks and written in their pure colors":
    # Transparent is white, the stock red the red ink.
    let image = newImage(2, 1)
    image[0, 0] = rgba(107, 17, 25, 255)
    check inkedPicture(image) == "\xFF\x00\x00\xFF\xFF\xFF"
    # A gradient is dithered: only inks, more than two of them.
    let gradient = newImage(48, 32)
    for y in 0 ..< 32:
      for x in 0 ..< 48:
        gradient[x, y] = rgba(uint8(x * 5), uint8(y * 7), uint8((x + y) * 3), 255)
    let rgb = inkedPicture(gradient)
    var seen: seq[(int, int, int)]
    for i in countup(0, rgb.len - 3, 3):
      let color = (ord(rgb[i]), ord(rgb[i + 1]), ord(rgb[i + 2]))
      check color in spectra6Inks
      if color notin seen: seen.add color
    check seen.len > 2
    # The frame's palette is what it dithers to: a red that looks (200, 0, 0)
    # makes (200, 0, 0) the red ink alone.
    let bright = newImage(4, 4)
    bright.fill(rgba(200, 0, 0, 255))
    let measured = @[(25, 20, 38), (178, 193, 192), (199, 187, 0), (200, 0, 0), (999, 999, 999), (24, 83, 154), (42, 85, 49)]
    check inkedPicture(bright, measured) == "\xFF\x00\x00".repeat(16)

suite "samsungEmdx against a display":
  test "the display is told where, authenticates and downloads the picture":
    let sink = LogSink()
    var driver: Driver
    let report = runAgainstDisplay(ackFirst, displayPin, picture(), sink, driver)
    check report.pin == displayPin
    check report.contentUrl.startsWith("http://127.0.0.1:")
    check report.contentUrl.endsWith("/content.json")
    check report.imageStatus.startsWith("200")
    check report.imageType == "image/png"
    let decoded = decodeImage(report.image)
    check decoded.width == 64 and decoded.height == 36
    # Dithered to the inks and written in their pure colors: the red ink.
    check decoded[3, 3] == rgba(255, 0, 0, 255)
    check report.rangeStatus.startsWith("206")
    check report.rangeBody == report.image[0 .. 7]
    check sink.entries.len == 1
    check sink.entries[0]["event"].getStr() == "driver:samsungEmdx"
    check sink.entries[0]["requests"].getInt() == 3
    check displayPin notin $sink.entries[0]
    check takeEarlierRenderRequest().isNone
    check report.batteryAsked
    check sink.entries[0]["battery"].getInt() == 29
    check sink.entries[0]["pluggedIn"].getBool()
    check takeDisplayBattery() == some((percent: 29, onBattery: false))
    check report.sourceAsked
    check sink.entries[0]["contentSource"].getStr() == "phone"
    check not sink.entries[0].hasKey("contentSourceAfter")
    check report.sourceSet == -1

    # The same picture again is not pushed: there is no display to ask.
    driver.render(picture())
    check sink.entries.len == 1

  test "a display that downloads before it answers is served":
    let sink = LogSink()
    var driver: Driver
    let report = runAgainstDisplay(downloadFirst, displayPin, picture(), sink, driver)
    check report.imageStatus.startsWith("200")
    check sink.entries.len == 1
    check sink.entries[0]["event"].getStr() == "driver:samsungEmdx"

  test "a wrong PIN is an error, never logged, and asks for a retry":
    let sink = LogSink()
    var driver: Driver
    discard runAgainstDisplay(ackFirst, "000000", picture(), sink, driver)
    check sink.entries.len == 1
    check sink.entries[0]["event"].getStr() == "driver:samsungEmdx:error"
    check "refused the PIN" in sink.entries[0]["error"].getStr()
    check "000000" notin $sink.entries[0]
    check takeEarlierRenderRequest().get() == 60.0
    check driver.pushedHash == ""

  test "a refused command is an error":
    let sink = LogSink()
    var driver: Driver
    discard runAgainstDisplay(nak, displayPin, picture(), sink, driver)
    check sink.entries.len == 1
    check "NAK" in sink.entries[0]["error"].getStr()
    discard takeEarlierRenderRequest()

  test "a display that never downloads is an error once the window ends":
    let sink = LogSink()
    var driver: Driver
    discard runAgainstDisplay(noDownload, displayPin, picture(), sink, driver)
    check sink.entries.len == 1
    check "did not download" in sink.entries[0]["error"].getStr()
    discard takeEarlierRenderRequest()

  test "an unreachable display is an error":
    let sink = LogSink()
    let driver = Driver(name: "samsungEmdx", logger: makeLogger(sink), host: "127.0.0.1",
      port: 1, pin: displayPin, serveWindowSeconds: 5.0)
    driver.render(picture())
    check sink.entries.len == 1
    check "Could not reach the display" in sink.entries[0]["error"].getStr()
    discard takeEarlierRenderRequest()

  test "a display on USB is put on Phone once it has the picture":
    let sink = LogSink()
    var driver: Driver
    let report = runAgainstDisplay(ackFirst, displayPin, picture(), sink, driver, source = MdcSourceUsb)
    check report.imageStatus.startsWith("200")
    check report.sourceSet == MdcSourcePhone
    check sink.entries.len == 1
    check sink.entries[0]["event"].getStr() == "driver:samsungEmdx"
    check sink.entries[0]["contentSource"].getStr() == "usb"
    check sink.entries[0]["contentSourceAfter"].getStr() == "phone"

  test "a display that does not say its source gets the picture and is left as it is":
    let sink = LogSink()
    var driver: Driver
    let report = runAgainstDisplay(ackFirst, displayPin, picture(), sink, driver, source = -1)
    check report.imageStatus.startsWith("200")
    check report.sourceAsked
    check report.sourceSet == -1
    check sink.entries.len == 1
    check not sink.entries[0].hasKey("contentSource")

  test "a display that does not know its battery still gets the picture":
    discard takeDisplayBattery()
    let sink = LogSink()
    var driver: Driver
    let report = runAgainstDisplay(ackFirst, displayPin, picture(), sink, driver, batteryUnknown)
    check report.imageStatus.startsWith("200")
    check sink.entries.len == 1
    check sink.entries[0]["event"].getStr() == "driver:samsungEmdx"
    check not sink.entries[0].hasKey("battery")
    check takeDisplayBattery().isNone

  test "a late battery answer is not taken for the command's":
    let sink = LogSink()
    var driver: Driver
    discard runAgainstDisplay(nak, displayPin, picture(), sink, driver, batteryTwice)
    check sink.entries.len == 1
    check "refused the content download" in sink.entries[0]["error"].getStr()
    discard takeEarlierRenderRequest()

  test "a display asleep with no MAC to wake it is waited for every minute, said once":
    let sink = LogSink()
    let driver = Driver(name: "samsungEmdx", logger: makeLogger(sink), host: "127.0.0.1",
      port: 1, pin: displayPin, serveWindowSeconds: 5.0)
    driver.render(picture())
    check takeEarlierRenderRequest().get() == 60.0
    driver.render(picture())
    check takeEarlierRenderRequest().get() == 60.0
    check sink.entries.len == 1
    check "may be asleep" in sink.entries[0]["error"].getStr()
    check driver.failures == 0

    # It wakes on its own: the picture goes, and the log says how long it took.
    inc nextPort
    var thread: Thread[DisplayArgs]
    createThread(thread, fakeDisplay, DisplayArgs(port: nextPort, mode: ackFirst,
      certFile: certFile, keyFile: keyFile))
    discard ready.recv()
    driver.port = nextPort
    driver.asleepSince -= 120
    driver.render(picture())
    let report = reports.recv()
    joinThread(thread)
    check report.imageStatus.startsWith("200")
    check sink.entries.len == 2
    check sink.entries[1]["event"].getStr() == "driver:samsungEmdx"
    check sink.entries[1]["waitedSeconds"].getInt() >= 120
    check driver.asleepSince == 0
    check takeEarlierRenderRequest().isNone

  test "no address or PIN logs once and does nothing":
    let sink = LogSink()
    let driver = Driver(name: "samsungEmdx", logger: makeLogger(sink))
    driver.render(picture())
    driver.render(picture())
    check sink.entries.len == 1

removeFile(certFile)
removeFile(keyFile)
