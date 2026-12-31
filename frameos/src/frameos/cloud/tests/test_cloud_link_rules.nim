## The cloud link's rules as this runtime reaches them: `link_rules.nim` over
## `fos_cloud_link.h` and `fos_url_guard.c`, the two files the ESP32's client
## compiles too. The C has its own host test with a fuzz of its reader
## (embedded/esp32/main/tests/test_fos_cloud_link.c); this one holds the Nim
## side to it (the struct, the enum's order, the constants) and holds the
## address rule to this runtime's own reader of an address: the host that is
## checked has to be the host that is dialed.

import std/[json, random, strutils, unittest, uri]

import ../link_rules
import ../link_state

# The C's own answer, without what link_rules.transportOk asks of std/uri on
# top of it: the fuzz below holds the rule itself to this runtime's reader.
proc fos_url_transport_ok(url: cstring, ws: bool, reason: pointer): bool {.
  importc, header: "fos_url_guard.h".}

suite "the redial window and the rejections that demote":
  test "a delay is drawn from the upper half of a window that doubles":
    var redial: Redial
    redial.redialReset(3000)
    check redial.window_ms == 3000
    check redial.redialDelayMs(60_000, 0) == 1500
    check redial.window_ms == 6000
    # The same attempt ending twice is one end.
    check redial.redialDelayMs(60_000, 5) == 0
    check redial.window_ms == 6000
    redial.redialAttempt()
    check redial.redialDelayMs(60_000, 3000) == 6000
    var windows: seq[int] = @[]
    for _ in 0 ..< 5:
      redial.redialAttempt()
      let before = int(redial.window_ms)
      let delay = redial.redialDelayMs(60_000, uint32(rand(high(int32))))
      check delay >= before div 2 and delay <= before
      windows.add(int(redial.window_ms))
    check windows == @[24_000, 48_000, 60_000, 60_000, 60_000]
    redial.redialReset(3000)
    check redial.window_ms == 3000

  test "three rejections in a row demote, and an accepted session ends the row":
    check CloudRejectionsMax == 3
    var redial: Redial
    check not redial.rejected()
    check not redial.rejected()
    redial.accepted()
    check redial.rejections == 0
    check not redial.rejected()
    check not redial.rejected()
    check redial.rejected()
    # The window is another count.
    redial.redialReset(3000)
    check redial.rejections == 3

  test "which signals of the socket are rejections":
    check dialRejected(401) and dialRejected(403)
    for status in [0, 101, 400, 404, 429, 500, 502]:
      check not dialRejected(status)
    check closeRejected(4401)
    # 4408 is a challenge nobody answered in time (a frame mid-refresh), 1013
    # a provider shedding load.
    for code in [4408, 1013, 1000, 1006, 0, -1]:
      check not closeRejected(code)

suite "the challenge and the provider's answers":
  test "a nonce is 32 to 256 bytes once decoded":
    check CloudNonceMinBytes == 32 and CloudNonceMaxBytes == 256
    check not nonceOk(0) and not nonceOk(31) and not nonceOk(-1)
    check nonceOk(32) and nonceOk(256)
    check not nonceOk(257)

  test "an enrollment's status":
    check enrollAnswer(200, linkToken = false) == paOk
    check enrollAnswer(400, linkToken = false) == paRefused
    # The account's quota (403) leaves a claim token's budget as it was.
    for status in [0, 401, 403, 404, 409, 429, 500, 503]:
      check enrollAnswer(status, linkToken = false) == paAgain
    for status in [400, 401, 403, 404, 409]:
      check enrollAnswer(status, linkToken = true) == paRefused
    for status in [0, 429, 500, 503]:
      check enrollAnswer(status, linkToken = true) == paAgain

  test "a device-flow poll's status":
    check pollAnswer(200) == paOk
    for status in [0, 428, 429, 500, 502, 503]:
      check pollAnswer(status) == paAgain
    for status in [400, 401, 403, 404, 410]:
      check pollAnswer(status) == paRefused
    check pollIntervalSeconds(5) == 5 and pollIntervalSeconds(1) == 1 and pollIntervalSeconds(60) == 60
    check pollIntervalSeconds(0) == 5 and pollIntervalSeconds(-1) == 5 and pollIntervalSeconds(3600) == 5
    check pollIntervalSeconds(high(BiggestInt)) == 5

suite "the id of a message nothing could parse":
  test "read off the bytes, the outermost object's alone":
    check messageId("""{"id":"7f3c2e1a-0000-4000-8000-000000000001","type":"set_scenes","scenes":[{"id":"s1","nodes":[{"da""") ==
      (true, "7f3c2e1a-0000-4000-8000-000000000001", false)
    check messageId("""{"scenes":[{"id":"inner"}],"id":"outer" oops""") == (true, "outer", false)
    check messageId("""{"id": 42, "type": """) == (true, "42", true)
    check not messageId("""{"scenes":[{"id":"inner"}]""").found
    check not messageId("""{"id":"cut sho""").found
    check not messageId("""{"id":"a\nb"}""").found
    check not messageId("").found
    check not messageId("not json").found
    # The length is the message's, a NUL in it or not.
    check messageId("{\"x\":\"\0\",\"id\":\"after\"}") == (true, "after", false)
    check not messageId("{\"id\":\"a\0b\"}").found
    # 79 bytes are an id; 80 do not fit, and are never cut to fit.
    check messageId("{\"id\":\"" & repeat('a', 79) & "\"}").id.len == 79
    check not messageId("{\"id\":\"" & repeat('a', 80) & "\"}").found

suite "the provider's address":
  test "the transport rule is the one the ESP32 has":
    for url in ["https://cloud.frameos.net", "HTTPS://cloud.example", "http://localhost:3000",
                "http://frameos.local", "http://10.4.0.16:3000", "http://[::1]:3000", "http://[fd12:3456::1]:3000"]:
      check transportOk(url)
    for url in ["wss://hub.example/ws", "ws://localhost:3100/api/frames/ws", "ws://[::1]:3100", "ws://10.0.0.5:3100"]:
      check transportOk(url, ws = true)
    for url in ["ws://hub.example/ws", "https://hub.example", "ws://8.8.8.8:3100", ""]:
      check not transportOk(url, ws = true)

  test "what a resolver or another reader takes for a public host is no local one":
    # Each of these was taken for a private address by the rule this runtime
    # had of its own until 2026.12.10, or by the ESP32's.
    for url in [
      "http://010.0.0.1:3000",       # octal to the resolver: 8.0.0.1
      "http://0127.0.0.1",
      "http://10.0.0.01",
      "http://fd.example.com::/",    # std/uri: host fd.example.com
      "http://fc.example.com:80:1/", # std/uri: host fc.example.com, port 801
      "http://fdevil.example:1:/x",
      "http://fe80:example.com:1/",
      "http://[::1]@evil.example",   # std/uri: host evil.example
      "http://[::1]:80@evil.example/",
      "http://[::1].evil.example:80/",
      "http://[fd00::1]evil.example/",
      "http://::1",
      "http://localhost\0.evil.example",
      "http://10.0.0.1\0.evil.example",
    ]:
      checkpoint url
      check not transportOk(url)
      check providerTransportProblem(url) != ""
    check not hostIsLocal("localhost\0.evil.example")
    check not hostIsLocal("fd.example.com::")
    check not hostIsLocal("010.0.0.1")

  test "the provider's endpoint, as the network deny exempts it":
    check providerHostPort("https://cloud.frameos.net") == "cloud.frameos.net:443"
    check providerHostPort("http://Dev.Local:3000/x") == "dev.local:3000"
    check providerHostPort("http://10.0.0.5") == "10.0.0.5:80"
    check providerHostPort("http://[::1]:3000") == "::1:3000"
    check providerHostPort("https://[FD12:3456::1]") == "fd12:3456::1:443"
    check providerHostPort("ws://10.0.0.5:3100/api/frames/ws", ws = true) == "10.0.0.5:3100"
    for url in ["", "ftp://host", "http://user@10.0.0.5:3000", "http://10.0.0.5:", "http://10.0.0.5:0",
                "http://10.0.0.5:65536", "http://10.0.0.5:30a0", "http://fd.example.com::",
                "http://[::1]@evil.example", "http://10.0.0.5\0:80"]:
      checkpoint url
      check providerHostPort(url) == ""

  test "the host that is checked is the host that is dialed":
    # Addresses made of the pieces an address is confused with: whatever the
    # rule lets through over plain http, std/uri (the reader behind this
    # runtime's HTTP client and its socket's dial) names a local host for,
    # and the endpoint the deny exempts is the endpoint it would dial.
    randomize(20261230)
    const pieces = ["localhost", "127.0.0.1", "10.0.0.1", "010.0.0.1", "192.168.1.9", "frame.local",
                    ".local", "evil.example", "fd", "fc", "fe80", "::", ":", "::1", "[", "]", "@", ".",
                    "/", "?", "#", "\\", "%", " ", "80", "3000", "a", "0", "x"]
    var accepted = 0
    for round in 0 ..< 200_000:
      var hostPart = ""
      for _ in 0 ..< rand(1 .. 6):
        hostPart.add(pieces[rand(pieces.high)])
      let url = "http://" & hostPart
      if not fos_url_transport_ok(url.cstring, false, nil):
        check not transportOk(url)
        continue
      accepted.inc
      let parsed = parseUri(url)
      if not hostIsLocal(parsed.hostname) or not transportOk(url):
        checkpoint url
        check hostIsLocal(parsed.hostname)
        check transportOk(url)
        break
      let endpoint = providerHostPort(url)
      if endpoint.len > 0:
        let port = if parsed.port.len > 0: parsed.port else: "80"
        if endpoint != parsed.hostname.toLowerAscii() & ":" & port:
          checkpoint url
          check endpoint == parsed.hostname.toLowerAscii() & ":" & port
          break
    # The fuzz has to get past the rule often enough to say something.
    check accepted > 1000

suite "the socket's own address":
  test "a ws_url is held to the provider URL's transport rule":
    check wsUrlOk("wss://hub.example.com/api/frames/ws", "https://cloud.example.com")
    check wsUrlOk("ws://10.0.0.5:3100/api/frames/ws", "http://10.0.0.5:3000")
    check wsUrlOk("ws://frame-dev.local:3100/ws", "https://cloud.example.com")
    # Plain ws to the open internet, a scheme that is no socket's, nothing.
    check not wsUrlOk("ws://hub.example.com/api/frames/ws", "https://cloud.example.com")
    check not wsUrlOk("https://hub.example.com/api/frames/ws", "https://cloud.example.com")
    check not wsUrlOk("ws://[::1]@hub.example.com/ws", "http://localhost:3000")
    check not wsUrlOk("", "https://cloud.example.com")

  test "one that names this machine counts only while the provider does":
    check wsUrlOk("ws://localhost:3100/api/frames/ws", "http://localhost:3000")
    check wsUrlOk("ws://127.0.0.1:3100/api/frames/ws", "http://localhost:3000")
    check not wsUrlOk("ws://localhost:3100/api/frames/ws", "https://cloud.example.com")
    check not wsUrlOk("ws://127.0.0.1:3100/api/frames/ws", "http://10.0.0.5:3000")
    check not wsUrlOk("wss://localhost/api/frames/ws", "https://cloud.example.com")

  test "the upgrade is made on the http form of it":
    check wsDialUrl("wss://hub.example.com/api/frames/ws") == "https://hub.example.com/api/frames/ws"
    check wsDialUrl("ws://10.0.0.5:3100/ws?x=1") == "http://10.0.0.5:3100/ws?x=1"
    check wsDialUrl("WSS://Hub.example.com/ws") == "https://Hub.example.com/ws"
    check wsDialUrl("https://hub.example.com/ws") == ""
    check wsDialUrl("") == ""

suite "a message that is no JSON":
  test "is answered invalid_json under its id":
    # hub_client.unparseableReply is tested with the verbs (test_hub_verbs);
    # here only that an id the reader found is a JSON value again.
    let (found, id, isNumber) = messageId("""{"id": 12, "x": """)
    check found and isNumber
    check parseJson(id).getInt() == 12
