import std/[httpclient, net, os, strutils, times, unittest]

import zippy
import ../../spool
import ../http_client

## A tiny blocking HTTP server on a thread that routes canned responses by
## path, so the bounded client can be tested end to end without the network.

var serverPort: Port
var serverThread: Thread[void]

proc respond(client: Socket, raw: string) =
  client.send(raw)
  client.close()

proc serverLoop() {.thread.} =
  var server = newSocket()
  server.setSockOpt(OptReuseAddr, true)
  server.bindAddr(Port(0), "127.0.0.1")
  server.listen()
  var boundAddr: string
  var boundPort: Port
  (boundAddr, boundPort) = server.getLocalAddr()
  serverPort = boundPort

  while true:
    var client: Socket
    server.accept(client)
    var requestLine = ""
    var authHeader = ""
    var apiKeyHeader = ""
    var hostHeader = ""
    var extraHeader = ""
    try:
      requestLine = client.recvLine(timeout = 5000)
      # drain headers, remembering the credentials the client chose to send
      while true:
        let line = client.recvLine(timeout = 5000)
        if line == "\r\n" or line.len == 0:
          break
        if line.toLowerAscii().startsWith("authorization:"):
          authHeader = line.split(':', 1)[1].strip()
        if line.toLowerAscii().startsWith("host:"):
          hostHeader = line.split(':', 1)[1].strip()
        if line.toLowerAscii().startsWith("x-frameos-test:"):
          extraHeader = line.split(':', 1)[1].strip()
        if line.toLowerAscii().startsWith("x-api-key:"):
          apiKeyHeader = line.split(':', 1)[1].strip()
    except CatchableError:
      client.close()
      continue

    let parts = requestLine.splitWhitespace()
    let path = if parts.len >= 2: parts[1] else: "/"

    case path
    of "/quit":
      respond(client, "HTTP/1.1 200 OK\r\nContent-Length: 0\r\n\r\n")
      break
    of "/content-length":
      respond(client, "HTTP/1.1 200 OK\r\nContent-Length: 11\r\nEtag: \"abc123\"\r\n\r\nhello world")
    of "/chunked":
      respond(client, "HTTP/1.1 200 OK\r\nTransfer-Encoding: chunked\r\n\r\n" &
        "5\r\nhello\r\n6\r\n world\r\n0\r\n\r\n")
    of "/chunk-size-overflow":
      # The first chunk is fine; the second says it is int64's highest long.
      respond(client, "HTTP/1.1 200 OK\r\nTransfer-Encoding: chunked\r\n\r\n" &
        "1\r\nx\r\n7fffffffffffffff\r\nabc")
    of "/chunk-size-negative":
      respond(client, "HTTP/1.1 200 OK\r\nTransfer-Encoding: chunked\r\n\r\n" &
        "ffffffffffffffff\r\nabc")
    of "/endless-headers":
      var raw = "HTTP/1.1 200 OK\r\n"
      for i in 0 ..< 400:
        raw.add("X-Pad-" & $i & ": " & "y".repeat(1000) & "\r\n")
      respond(client, raw & "Content-Length: 2\r\n\r\nok")
    of "/eof-body":
      respond(client, "HTTP/1.1 200 OK\r\nConnection: close\r\n\r\nstreamed until close")
    of "/redirect":
      respond(client, "HTTP/1.1 302 Found\r\nLocation: /content-length\r\nContent-Length: 0\r\n\r\n")
    of "/echo-api-key":
      respond(client, "HTTP/1.1 200 OK\r\nContent-Length: " & $apiKeyHeader.len &
        "\r\n\r\n" & apiKeyHeader)
    of "/redirect-other-origin-api-key":
      respond(client, "HTTP/1.1 302 Found\r\nLocation: http://localhost:" &
        $int(serverPort) & "/echo-api-key\r\nContent-Length: 0\r\n\r\n")
    of "/echo-auth":
      respond(client, "HTTP/1.1 200 OK\r\nContent-Length: " & $authHeader.len &
        "\r\n\r\n" & authHeader)
    of "/echo-host":
      respond(client, "HTTP/1.1 200 OK\r\nContent-Length: " & $hostHeader.len &
        "\r\n\r\n" & hostHeader)
    of "/echo-extra":
      respond(client, "HTTP/1.1 200 OK\r\nContent-Length: " & $extraHeader.len &
        "\r\n\r\n" & extraHeader)
    of "/redirect-same-origin":
      respond(client, "HTTP/1.1 302 Found\r\nLocation: /echo-auth\r\nContent-Length: 0\r\n\r\n")
    of "/redirect-other-origin":
      # Same server, different origin as far as the URL is concerned.
      respond(client, "HTTP/1.1 302 Found\r\nLocation: http://localhost:" &
        $int(serverPort) & "/echo-auth\r\nContent-Length: 0\r\n\r\n")
    of "/redirect-loop", "/redirect-loop?token=pk_secret":
      respond(client, "HTTP/1.1 302 Found\r\nLocation: /redirect-loop\r\nContent-Length: 0\r\n\r\n")
    of "/big":
      respond(client, "HTTP/1.1 200 OK\r\nContent-Length: 1000\r\n\r\n" & "x".repeat(1000))
    of "/spool-large":
      var body = newStringOfCap(200_000)
      for i in 0 ..< 200_000:
        body.add(chr(ord('a') + i mod 26))
      respond(client, "HTTP/1.1 200 OK\r\nContent-Length: " & $body.len & "\r\n\r\n" & body)
    of "/spool-redirect":
      # The 302 carries a body of its own; none of it may end up in the spool.
      respond(client, "HTTP/1.1 302 Found\r\nLocation: /spool-large\r\n" &
        "Content-Length: 22\r\n\r\nredirect body, not you")
    of "/slow":
      # Accept, then never send anything: the client's IO timeout must fire.
      sleep(3000)
      client.close()
    of "/not-found":
      respond(client, "HTTP/1.1 404 Not Found\r\nContent-Length: 9\r\n\r\nnot found")
    else:
      respond(client, "HTTP/1.1 500 Internal Server Error\r\nContent-Length: 0\r\n\r\n")

  server.close()

proc baseUrl(): string =
  "http://127.0.0.1:" & $int(serverPort)

suite "bounded http client":
  setup:
    discard

  test "starts test server":
    createThread(serverThread, serverLoop)
    for _ in 0 ..< 100:
      if int(serverPort) != 0:
        break
      sleep(10)
    check int(serverPort) != 0

  test "reads content-length bodies":
    check boundedGetContent(baseUrl() & "/content-length") == "hello world"

  test "reads chunked bodies":
    check boundedGetContent(baseUrl() & "/chunked") == "hello world"

  test "a chunk size no body can have is an IOError, never a Defect":
    # A Defect passes every `except CatchableError`: on a worker thread
    # (js_runtime/js_io.nim, the logger, the hub client) it ends the runtime.
    for path in ["/chunk-size-overflow", "/chunk-size-negative"]:
      expect IOError:
        discard boundedGetContent(baseUrl() & path)

  test "a compressed body is inflated, to a bound and no further":
    let page = "a page that packs well, ".repeat(4000)
    let gzipped = compress(page, BestCompression, dfGzip)
    let zlibbed = compress(page, BestCompression, dfZlib)
    check inflatedBody(gzipped, "Content-Encoding: gzip") == page
    check inflatedBody(zlibbed, "content-encoding: deflate") == page
    check inflatedBody(page, "Content-Type: text/html") == page
    # Exactly the bound is in, a byte more is not.
    check inflatedBody(gzipped, "Content-Encoding: gzip", page.len) == page
    for (body, encoding) in [(gzipped, "gzip"), (zlibbed, "deflate")]:
      expect CatchableError:
        discard inflatedBody(body, "Content-Encoding: " & encoding, page.len - 1)
      # Cut anywhere, it is an error (never a Defect, never a read past the end).
      for cut in [0, 1, 5, 10, 17, 18, 25, body.len div 2, body.len - 9]:
        if cut == 0: check inflatedBody("", "Content-Encoding: " & encoding) == ""
        else:
          expect CatchableError:
            discard inflatedBody(body[0 ..< cut], "Content-Encoding: " & encoding)
    var damaged = gzipped
    damaged[^6] = chr(ord(damaged[^6]) xor 1)
    expect CatchableError:
      discard inflatedBody(damaged, "Content-Encoding: gzip")

  test "response headers have a bound of their own":
    expect IOError:
      discard boundedGetContent(baseUrl() & "/endless-headers")

  test "reads connection-close bodies to EOF":
    check boundedGetContent(baseUrl() & "/eof-body") == "streamed until close"

  test "follows redirects":
    check boundedGetContent(baseUrl() & "/redirect") == "hello world"

  test "gives up on redirect loops":
    expect HttpRequestError:
      discard boundedGetContent(baseUrl() & "/redirect-loop")

  # Request errors reach scene JS, the log and (through an app's error
  # panel) the screen; a URL's path and query can be a share token or a key.
  test "a request error names the URL by its origin only":
    try:
      discard boundedGetContent(baseUrl() & "/redirect-loop?token=pk_secret")
      check false
    except HttpRequestError as e:
      check e.msg == "Too many HTTP redirects fetching " & baseUrl()
    for (url, shown) in [("ftp://user:pw@example.com/x?key=pk_secret", "ftp://example.com"),
                         (baseUrl() & "/a b?key=pk_secret", baseUrl()),
                         ("pk_secret", InvalidUrlText)]:
      try:
        discard boundedRequestWithHeaders(url)
        check false
      except ValueError as e:
        check e.msg.endsWith(shown)
        check "pk_secret" notin e.msg

  test "the embedded and wasm request errors name the URL by its origin only":
    # boundedRequestBuffer / openHttpBodyStream on those targets raise
    # exactly these texts; the native build cannot reach those branches.
    let url = "https://user:pw@cloud.frameos.net/api/photos/shared/pk_secret/photo?index=3"
    check httpRequestFailedMessage(url) == "HTTP request failed: https://cloud.frameos.net"
    check httpRequestFailedMessage(url, "connect failed: ESP_ERR_HTTP_CONNECT") ==
      "HTTP request failed: https://cloud.frameos.net (connect failed: ESP_ERR_HTTP_CONNECT)"
    check renderDeadlineRefusalMessage(url) ==
      "HTTP request refused: the render's wall-clock deadline has passed (https://cloud.frameos.net)"

  test "raises HttpRequestError on 4xx":
    expect HttpRequestError:
      discard boundedGetContent(baseUrl() & "/not-found")

  test "enforces maxBytes":
    expect IOError:
      discard boundedGetContent(baseUrl() & "/big", maxBytes = 100)

  test "head metadata returns length and etag":
    let meta = boundedHeadMetadata(baseUrl() & "/content-length")
    check meta.contentLength == 11
    check meta.etag == "\"abc123\""

  test "a silent server times out within the deadline":
    let startedAt = epochTime()
    expect CatchableError:
      discard boundedGetContent(baseUrl() & "/slow", timeoutMs = 500, maxSeconds = 1.0)
    check epochTime() - startedAt < 2.5

  test "rejects invalid urls":
    expect ValueError:
      discard boundedGetContent("ftp://example.com/x")

  # Scene JS chooses the URL and the headers of `httpRequest` (js_runtime/
  # app_runtime.nim), so the client has to refuse what would splice a second
  # request or header into the stream, or take over the framing it owns.
  test "refuses a URL carrying CR, LF, NUL, space or other control bytes":
    for url in [
      baseUrl() & "/x\r\nX-Injected: 1",
      baseUrl() & "/x\nX-Injected: 1",
      baseUrl() & "/x\rX",
      baseUrl() & "/x\0",
      baseUrl() & "/a b",
      baseUrl() & "/x\x7f",
      baseUrl() & "/x\x01",
      "javascript://x",
      "",
    ]:
      expect ValueError:
        discard boundedRequestWithHeaders(url)

  test "refuses header names that are not tokens":
    for name in ["X-Bad\r\nInjected", "X-Bad\nInjected", "X-Bad:Colon", "X Bad", "X-Bad\0",
                 "X-Bad\x7f", "X-Bad\x01"]:
      expect ValueError:
        discard boundedRequestWithHeaders(baseUrl() & "/echo-extra",
          headers = @[(name, "value")])

  test "refuses header values carrying control bytes":
    for value in ["a\r\nInjected: 1", "a\nInjected: 1", "a\r", "a\0b", "a\x7f", "a\x01"]:
      expect ValueError:
        discard boundedRequestWithHeaders(baseUrl() & "/echo-extra",
          headers = @[("X-FrameOS-Test", value)])

  test "refuses caller-supplied hop-by-hop and framing headers, any case":
    for name in ["Host", "host", "HOST", "Content-Length", "content-length",
                 "Transfer-Encoding", "Connection", "Upgrade", "Keep-Alive", "TE", "Trailer",
                 "Proxy-Authorization", "proxy-connection", "Proxy-Anything"]:
      expect ValueError:
        discard boundedRequestWithHeaders(baseUrl() & "/echo-host",
          headers = @[(name, "evil")])
    # The HttpHeaders entry point is the same client.
    expect ValueError:
      discard boundedRequest(baseUrl() & "/echo-host",
        headers = newHttpHeaders({"Host": "evil"}))

  test "the Host header always comes from the URL":
    check boundedRequestContent(baseUrl() & "/echo-host") == "127.0.0.1:" & $int(serverPort)

  test "ordinary headers still go out, with a tab allowed in the value":
    check boundedRequestWithHeaders(baseUrl() & "/echo-extra",
      headers = @[("X-FrameOS-Test", "one\ttwo")]).body == "one\ttwo"
    check boundedRequestWithHeaders(baseUrl() & "/echo-extra",
      headers = @[(" X-FrameOS-Test ", " padded ")]).body == "padded"

  test "the validators are exported for the scene bridge":
    validateHttpHeader("X-Ok", "fine")
    validateHttpHeaders(@[("", "skipped-empty-name"), ("X-Ok", "fine")])
    expect ValueError:
      validateHttpHeader("Host", "x")
    expect ValueError:
      validateHttpHeader("X-Ok", "bad\r\n")
    expect ValueError:
      validateHttpRequestUrl("http://example.com/a\r\nb")
    check isReservedHttpHeader("Proxy-Authorization")
    check not isReservedHttpHeader("Authorization")

  test "an unresolvable host fails fast the second time":
    # The first attempt pays the resolver's own timeout; the failure is then
    # cached, which is what stops a blackholed resolver from parking every
    # worker thread on every request.
    forgetResolvedHosts()
    let host = "no-such-host.frameos-tests.invalid"
    expect CatchableError:
      discard boundedGetContent("http://" & host & "/x", timeoutMs = 2000, maxSeconds = 5.0)
    let startedAt = epochTime()
    expect CatchableError:
      discard boundedGetContent("http://" & host & "/x", timeoutMs = 2000, maxSeconds = 5.0)
    check epochTime() - startedAt < 0.2

  test "honours a redirect cap below the default":
    # /redirect bounces once, so a cap of zero must refuse to follow it.
    expect HttpRequestError:
      discard boundedRequest(baseUrl() & "/redirect", maxRedirects = 0)
    check boundedRequestContent(baseUrl() & "/redirect", maxRedirects = 1) == "hello world"


  test "credentials survive a same-origin redirect":
    var headers = newHttpHeaders({"Authorization": "Bearer secret-token"})
    check boundedRequestContent(baseUrl() & "/redirect-same-origin", headers = headers) ==
      "Bearer secret-token"

  test "credentials are stripped when a redirect crosses origins":
    # An open redirect on the first host must not hand the caller's bearer
    # token to whatever the Location header names.
    var headers = newHttpHeaders({"Authorization": "Bearer secret-token"})
    check boundedRequestContent(baseUrl() & "/redirect-other-origin", headers = headers) == ""
    # The header the caller passed in is untouched for its own next use.
    check headers["Authorization"] == "Bearer secret-token"
    # The Immich-style API key header is a credential too.
    var apiKey = newHttpHeaders({"X-Api-Key": "immich-key"})
    check boundedRequestContent(baseUrl() & "/redirect-other-origin-api-key", headers = apiKey) == ""

  test "a large body streams into a file-backed spool":
    # The whole point of boundedGetSpool: past the threshold the body lands in
    # a file as it comes off the socket, and never exists whole in memory.
    let dir = getTempDir() / "frameos-http-spool-test"
    removeDir(dir)
    var expected = newStringOfCap(200_000)
    for i in 0 ..< 200_000:
      expected.add(chr(ord('a') + i mod 26))
    let spooled = boundedGetSpool(baseUrl() & "/spool-large",
      spoolThresholdBytes = 16 * 1024, spoolDir = dir)
    check spooled.isFileBacked()
    check spooled.len == 200_000
    check spooled.materialize() == expected

  test "a small body stays an in-memory spool":
    let spooled = boundedGetSpool(baseUrl() & "/content-length",
      spoolThresholdBytes = 16 * 1024)
    check not spooled.isFileBacked()
    check spooled.materialize() == "hello world"

  test "chunked transfer streams into the spool too":
    let spooled = boundedGetSpool(baseUrl() & "/chunked",
      spoolThresholdBytes = 4,
      spoolDir = getTempDir() / "frameos-http-spool-test")
    check spooled.isFileBacked()
    check spooled.materialize() == "hello world"

  test "a redirect hop's own body never reaches the spool":
    let spooled = boundedGetSpool(baseUrl() & "/spool-redirect",
      spoolThresholdBytes = 16 * 1024,
      spoolDir = getTempDir() / "frameos-http-spool-test")
    check spooled.len == 200_000
    check spooled.materialize().startsWith("abcdefgh")

  test "4xx raises with the error body and leaves no spool file behind":
    let dir = getTempDir() / "frameos-http-spool-404"
    removeDir(dir)
    expect HttpRequestError:
      discard boundedGetSpool(baseUrl() & "/not-found",
        spoolThresholdBytes = 4, spoolDir = dir)
    # The sink only sees 2xx bodies, so nothing was ever written.
    var leftovers = 0
    if dirExists(dir):
      for _ in walkDirRec(dir): inc leftovers
    check leftovers == 0

  test "maxBytes aborts a streaming spool and cleans up its file":
    let dir = getTempDir() / "frameos-http-spool-capped"
    removeDir(dir)
    expect IOError:
      discard boundedGetSpool(baseUrl() & "/spool-large",
        maxBytes = 50_000, spoolThresholdBytes = 4 * 1024, spoolDir = dir)
    var leftovers = 0
    if dirExists(dir):
      for _ in walkDirRec(dir): inc leftovers
    check leftovers == 0

  # boundedDownloadToFile is what the FrameOS release upgrade downloads
  # through — deliberately instead of shelling out to curl/wget, after
  # busybox's TLS-less wget applet killed every buildroot upgrade. Its
  # contract: a destination that exists is always a complete 2xx body.
  test "boundedDownloadToFile streams a body straight into the file":
    let path = getTempDir() / "frameos-http-download-ok.bin"
    defer: removeFile(path)
    boundedDownloadToFile(baseUrl() & "/big", path)
    check readFile(path) == "x".repeat(1000)

  test "boundedDownloadToFile follows redirects to the real body":
    let path = getTempDir() / "frameos-http-download-redirect.bin"
    defer: removeFile(path)
    boundedDownloadToFile(baseUrl() & "/redirect", path)
    check readFile(path) == "hello world"

  test "boundedDownloadToFile raises on 4xx and leaves no partial file":
    let path = getTempDir() / "frameos-http-download-404.bin"
    expect HttpRequestError:
      boundedDownloadToFile(baseUrl() & "/not-found", path)
    check not fileExists(path)

  test "boundedDownloadToFile removes the partial when the byte cap aborts":
    let path = getTempDir() / "frameos-http-download-capped.bin"
    expect IOError:
      boundedDownloadToFile(baseUrl() & "/spool-large", path, maxBytes = 50_000)
    check not fileExists(path)

  test "stops test server":
    try:
      discard boundedGetContent(baseUrl() & "/quit", timeoutMs = 1000, maxSeconds = 2.0)
    except CatchableError:
      discard
    check true
