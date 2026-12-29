## Bounded HTTP helpers.
##
## Nim's stdlib HttpClient applies its `timeout` only to response reads: the
## connect, TLS-handshake and send phases block without limit, which lets a
## flaky network park the calling thread — often the render thread — for the
## full TCP retransmission window. The `bounded*` procs below speak HTTP/1.1
## over a raw socket with a connect timeout and SO_RCVTIMEO/SO_SNDTIMEO set
## before the TLS handshake, so every phase is bounded.
##
## DNS is the one phase the socket API will not let us bound: `getAddrInfo`
## runs inside `connect` before its timeout is armed. Instead of resolving per
## connect (once per redirect hop), requests resolve once up front through a
## short-lived cache that also remembers failures, so an unreachable resolver
## stalls one request per TTL window rather than every request on every worker
## thread.
##
## The embedded (ESP32) build has no std/net; requests go through
## esp_http_client + mbedTLS on the firmware's C side instead, via the
## fos_nim_http_request hook exported by the frameos_nim glue.

const
  DefaultFetchTimeoutMs* = 30000
  DefaultFetchMaxBytes* = 10 * 1024 * 1024
  DefaultFetchMaxSeconds* = 35.0
  DefaultFetchMaxRedirects* = 5

import frameos/utils/failing
import std/[monotimes, os, strutils, times]
import frameos/js_runtime/run_budget
import frameos/hal/clock
import frameos/spool
import frameos/utils/redacted_url

export redacted_url

type
  SimpleHttpHeader* = tuple[name: string, value: string]

## Request hygiene, shared by every target.
##
## Scene JS supplies header names, values and URLs (`httpRequest` in
## js_runtime/app_runtime.nim), so each is untrusted input: a CR/LF splices a
## second header or request line into the stream, a NUL truncates whatever the
## other end parses, and a caller-set Host / Content-Length /
## Transfer-Encoding rewrites framing the client itself is responsible for.
## Both the Linux socket client below and the embedded esp_http_client bridge
## run these before a byte goes out.
const
  HttpTokenChars = {'!', '#', '$', '%', '&', '\'', '*', '+', '-', '.', '^', '_',
                    '`', '|', '~', '0'..'9', 'a'..'z', 'A'..'Z'}
  ## Hop-by-hop and framing headers the client owns. `Proxy-*` is matched by
  ## prefix.
  ReservedRequestHeaders = ["host", "content-length", "transfer-encoding",
                            "connection", "upgrade", "keep-alive", "te", "trailer"]

proc isReservedHttpHeader*(name: string): bool =
  let lowered = name.strip().toLowerAscii()
  lowered in ReservedRequestHeaders or lowered.startsWith("proxy-")

proc validateHttpHeader*(name, value: string) =
  ## Raises ValueError for a header the client refuses to send: a non-token
  ## name (RFC 9110 tchar — which rules out CR, LF, NUL, ':' and whitespace),
  ## a control character in the value (HTAB is allowed), or a reserved
  ## hop-by-hop / framing name.
  if name.len == 0:
    failValue("Invalid HTTP header name: empty")
  for c in name:
    if c notin HttpTokenChars:
      failValue("Invalid HTTP header name: " & name.escape())
  if isReservedHttpHeader(name):
    failValue("Reserved HTTP header: " & name)
  for c in value:
    if c != '\t' and (ord(c) < 0x20 or ord(c) == 0x7f):
      failValue("Invalid HTTP header value for " & name &
        ": control character")

proc validateHttpHeaders*(headers: seq[SimpleHttpHeader]) =
  for header in headers:
    let name = header.name.strip()
    if name.len == 0:
      continue
    validateHttpHeader(name, header.value.strip())

proc validateHttpRequestUrl*(url: string) =
  ## The URL is copied onto the request line as-is, so anything that ends the
  ## line, splits the target from the version, or is a control byte is refused
  ## along with any scheme other than http(s). The messages name the URL by
  ## its origin only (redacted_url.nim), like every request error.
  if url.strip().len == 0:
    failValue("Invalid HTTP URL: empty")
  for c in url:
    if ord(c) <= 0x20 or ord(c) == 0x7f:
      failValue("Invalid HTTP URL: control character or space in a URL for " &
        redactedUrl(url))
  let lowered = url.toLowerAscii()
  if not (lowered.startsWith("http://") or lowered.startsWith("https://")):
    failValue("Invalid HTTP URL: " & redactedUrl(url))

proc httpRequestFailedMessage*(url: string, detail = ""): string =
  ## What a request that got no response at all raises on the embedded and
  ## wasm targets, where the transport is C or JavaScript and only says
  ## "failed" (and sometimes why). Scene JS hands the text to the app, which
  ## may draw it.
  "HTTP request failed: " & redactedUrl(url) &
    (if detail.len > 0: " (" & detail & ")" else: "")

proc renderDeadlineRefusalMessage*(url: string): string =
  "HTTP request refused: the render's wall-clock deadline has passed (" &
    redactedUrl(url) & ")"

proc httpHostOf*(url: string): string =
  ## The host of `url` (and its port, when the URL names one), for messages a
  ## person reads: its redactedUrl without the scheme, so never more of the
  ## URL than an error message may carry.
  result = redactedUrl(url)
  let mark = result.find("://")
  if mark >= 0:
    result = result.substr(mark + 3)

proc noteHttpWait(what, url: string, startedAt: MonoTime) =
  ## Lets the render deadline name the request that ate its time.
  let ms = int(millisSince(startedAt))
  if noteSlowerWait(ms):
    noteNativeWait(what & " " & httpHostOf(url), ms)

when defined(frameosEmbedded) or defined(frameosWasm):
  import std/strformat
  import frameos/utils/memory

  type
    HttpRequestError* = object of IOError

    BoundedHttpResponse* = object
      code*: int
      status*: string
      body*: string
      headers*: string ## with `wantHeaders`: the "name: value\n" lines

    HttpBodyChunk* = object
      ## One piece of a response body. Embedded targets download into
      ## fixed-size PSRAM chunks so no response needs one large contiguous
      ## allocation; decoders consume the chunks as segments.
      data*: pointer
      len*: int

    BoundedHttpBufferResponse* = object
      code*: int
      status*: string
      body*: pointer # Contiguous view; nil when the body spans >1 chunk
      bodyLen*: int  # Total length across all chunks (or the spill file size)
      chunks*: seq[HttpBodyChunk]
      spillPath*: string # Non-empty when the body was spilled to a temp file
                         # (SD/SPIFFS) because PSRAM could not buffer it; the
                         # chunks are then empty and bodyLen is the file size.
                         # freeHttpBufferResponse deletes the file.
      headers*: string # With `wantHeaders`: the final response's headers as
                       # "name: value\n" lines, as many as fit the glue's
                       # FOS_NIM_HTTP_HEADERS_BYTES.
      when defined(frameosEmbedded):
        rawChunks: pointer
        rawChunkCount: csize_t

    HttpResponseMetadata* = object
      contentLength*: int
      etag*: string

  const HttpResponseHeadersBytes = 2048
    ## The glue's FOS_NIM_HTTP_HEADERS_BYTES (frameos_nim.h), and the wasm
    ## library's limit for the same block.

  proc fos_nim_http_request(httpMethod: cstring, url: cstring,
                            body: pointer, bodyLen: csize_t,
                            headers: pointer, headersLen: csize_t,
                            timeoutMs: cint, maxBytes: csize_t,
                            outStatus: ptr cint, outLen: ptr csize_t,
                            outHeaders: pointer):
                            pointer {.importc: "fos_nim_http_request", cdecl.}
    ## The wasm library's (tools/wasm/frameos_library.js). The ESP32 glue's
    ## one of that name takes no `outHeaders` and is never called from here.
  proc fos_nim_http_free(p: pointer) {.importc: "fos_nim_http_free", cdecl.}

  when defined(frameosEmbedded):
    type FosNimHttpChunk {.pure.} = object
      data: pointer
      len: csize_t

    proc fos_nim_http_request_chunked_spill(httpMethod: cstring, url: cstring,
                            body: pointer, bodyLen: csize_t,
                            headers: pointer, headersLen: csize_t,
                            timeoutMs: cint, maxBytes: csize_t,
                            outStatus: ptr cint, outChunkCount: ptr csize_t,
                            outSpillPath: ptr cstring, outSpillLen: ptr csize_t,
                            outHeaders: pointer):
                            ptr UncheckedArray[FosNimHttpChunk]
                            {.importc: "fos_nim_http_request_chunked_spill", cdecl.}
    proc fos_nim_http_free_chunks(chunks: pointer, count: csize_t)
                            {.importc: "fos_nim_http_free_chunks", cdecl.}
    proc c_remove(path: cstring): cint
                            {.importc: "remove", header: "<stdio.h>".}

    var
      # What the C side holds for a Nim call in progress: response bodies not
      # yet freed, spilled bodies not yet removed, streams not yet closed.
      # The call that took each one gives it back in a `finally`/`defer`; an
      # out-of-memory abort is a longjmp that skips those, and these lists
      # are how releaseStrandedHttp finds what it stranded.
      heldBodyChunks: seq[tuple[chunks: pointer, count: csize_t]]
      heldSpillPaths: seq[string]
      heldStreams: seq[pointer]

  proc encodeSimpleHeaders(headers: seq[SimpleHttpHeader]): string =
    ## Newline-separated `Name: value` block for the C side (frameos_nim_glue
    ## set_extra_headers). Validated first: the block's own framing is the
    ## newline, so a value carrying one would become a second header.
    for header in headers:
      let name = header.name.strip()
      if name.len == 0:
        continue
      let value = header.value.strip()
      validateHttpHeader(name, value)
      result.add(name & ": " & value & "\n")

  proc requireHttpResponseWithinLimit*(content: string, maxBytes: int) =
    if maxBytes > 0 and content.len > maxBytes:
      failIo(&"HTTP response exceeded {maxBytes} bytes")

  proc freeHttpBufferResponse*(response: var BoundedHttpBufferResponse) =
    when defined(frameosEmbedded):
      if response.spillPath.len > 0:
        # Spilled bodies are single-use temp files; remove as soon as the
        # consumer is done. Boot-time sweeps catch crash leftovers.
        discard c_remove(response.spillPath.cstring)
        let held = heldSpillPaths.find(response.spillPath)
        if held >= 0:
          heldSpillPaths.del(held)
        response.spillPath = ""
      if response.rawChunks != nil:
        for i in countdown(heldBodyChunks.high, 0):
          if heldBodyChunks[i].chunks == response.rawChunks:
            heldBodyChunks.del(i)
            break
        fos_nim_http_free_chunks(response.rawChunks, response.rawChunkCount)
        response.rawChunks = nil
        response.rawChunkCount = 0
        response.body = nil
        response.bodyLen = 0
        response.chunks = @[]
        return
    if response.body != nil:
      fos_nim_http_free(response.body)
      response.body = nil
      response.bodyLen = 0
      response.chunks = @[]

  when defined(frameosEmbedded):
    proc fos_nim_http_stream_open(url: cstring, headers: pointer, headersLen: csize_t,
                                  timeoutMs: cint, outStatus: ptr cint,
                                  outContentLength: ptr int64,
                                  outUrl: cstring, outUrlLen: csize_t,
                                  errBuf: cstring, errLen: csize_t): pointer
                                  {.importc: "fos_nim_http_stream_open", cdecl.}
    proc fos_nim_http_stream_read(stream: pointer, buf: pointer, len: csize_t): cint
                                  {.importc: "fos_nim_http_stream_read", cdecl.}
    proc fos_nim_http_stream_close(stream: pointer)
                                  {.importc: "fos_nim_http_stream_close", cdecl.}

    const FinalUrlBytes = 1024

    var streamedFrom*: string
      ## Where a redirect led a download's stream, "" when none did. Emptied
      ## where a download starts: its later requests ask there (image.nim).

    const HttpBodyStreamReplayBytes = 16 * 1024
      ## How much of the body's start is kept so a rewind can replay it
      ## instead of re-issuing the GET. The streaming decoders check their
      ## memory plan as soon as they have parsed the image header — a
      ## PNG's IHDR and first IDAT header, a JPEG's SOF (past the DQT/DHT
      ## tables, or past a camera's EXIF block) — so a budget refusal on
      ## the full-resolution rung usually lands inside the first few KB.
      ## 16K covers imgix/Unsplash output with room to spare; a JPEG with
      ## a large embedded EXIF thumbnail still reopens. Half the JPEG
      ## decoder's own 32K window, transient, and freed with the stream.

    type
      HttpStreamReopenError* = object of IOError
        ## `rewindHttpBodyStream` could not restart the body from byte 0:
        ## the re-issued GET failed to connect, answered an error status
        ## (a 429 or 503 page must not be fed to an image decoder as if it
        ## were the picture), or came back with a different length than
        ## the decoder was told. Callers fall back to the buffered fetch,
        ## which surfaces the failure the way it always did.

      HttpBodyStream* = ref object
        ## A GET whose body is pulled straight off the socket, for decoders
        ## that read their input sequentially (pixie's windowed JPEG/PNG
        ## paths). Only the first `HttpBodyStreamReplayBytes` of the body
        ## are retained (the format-sniff peek lives in the same buffer),
        ## so the download costs no PSRAM and never needs the flash spill.
        ## `rewind` replays that buffer when nothing past it was read and
        ## reopens the request otherwise: the decode-with-degrade ladder
        ## restarts the decode from byte 0 on every rung.
        handle: pointer
        url: string
        headerBlock: string
        timeoutMs: int
        code*: int
        contentLength*: int64 ## -1 when the response carries no Content-Length
        prefix: string        ## the retained start of the body, served first
        prefixPos: int
        consumed: int64       ## bytes handed out past the retained prefix;
                              ## once > 0 a rewind must reopen the request
        interrupted*: bool    ## a read failed: the network cut the body short
        openedAt: MonoTime

    proc closeHttpBodyStream*(stream: HttpBodyStream) =
      if stream.isNil or stream.handle == nil:
        return
      noteHttpWait("the download from", stream.url, stream.openedAt)
      let held = heldStreams.find(stream.handle)
      if held >= 0:
        heldStreams.del(held)
      fos_nim_http_stream_close(stream.handle)
      stream.handle = nil

    proc openStreamHandle(stream: HttpBodyStream) =
      var status: cint = 0
      var contentLength: int64 = -1
      # 224: the whole "local network access is off" sentence (frameos_nim_glue.c).
      var errBuf = newString(224)
      let headerPtr = if stream.headerBlock.len > 0: unsafeAddr stream.headerBlock[0] else: nil
      stream.openedAt = getMonoTime()
      var led = newString(FinalUrlBytes)
      stream.handle = fos_nim_http_stream_open(stream.url.cstring, headerPtr,
        stream.headerBlock.len.csize_t, stream.timeoutMs.cint, addr status, addr contentLength,
        led.cstring, FinalUrlBytes.csize_t, errBuf.cstring, errBuf.len.csize_t)
      if led[0] != '\0': streamedFrom = $led.cstring
      # A rewind asks for the same body: where a redirect led, for an address
      # that gives another each time. (The headers were for the address.)
      if streamedFrom.len > 0 and stream.headerBlock.len == 0: stream.url = streamedFrom
      if stream.handle != nil:
        heldStreams.add(stream.handle)
      stream.prefix = ""
      stream.prefixPos = 0
      stream.consumed = 0
      stream.interrupted = false
      if stream.handle == nil:
        noteHttpWait("a reply from", stream.url, stream.openedAt)
        let detail = $errBuf.cstring
        failIo(if detail.len > 0: detail else: httpRequestFailedMessage(stream.url))
      stream.code = status.int
      stream.contentLength = contentLength

    proc httpBodyStreamFailed*(stream: HttpBodyStream): bool =
      ## The one status rule for both the first open and every reopen: the
      ## C glue follows redirects itself, so anything 4xx/5xx (or a 3xx it
      ## gave up on) is an error page, not an image body.
      stream.code >= 300

    proc openHttpBodyStream*(url: string, headers: seq[SimpleHttpHeader] = @[],
        timeoutMs = DefaultFetchTimeoutMs): HttpBodyStream =
      ## Opens the request; raises IOError when no response arrives at all.
      ## An HTTP error status is not an exception — check
      ## `httpBodyStreamFailed` / `code`.
      validateHttpRequestUrl(url)
      result = HttpBodyStream(url: url, headerBlock: encodeSimpleHeaders(headers),
        timeoutMs: timeoutMs, contentLength: -1)
      result.openStreamHandle()

    proc readRaw(stream: HttpBodyStream, dst: pointer, maxBytes: int): int =
      if stream.handle == nil or maxBytes <= 0:
        return 0
      let got = fos_nim_http_stream_read(stream.handle, dst, maxBytes.csize_t)
      if got <= 0:
        # A whole body ends with 0. A timeout, or the connection closing
        # before the Content-Length, is negative (esp_http_client_read); a
        # decoder sees both as the end of its input and calls the picture
        # invalid, so say that the network cut it.
        if got < 0:
          stream.interrupted = true
        return 0
      got.int

    proc retainFromSocket(stream: HttpBodyStream, bytes: int): int =
      ## Pulls up to `bytes` more of the body into the retained prefix
      ## (fewer at EOF or when the socket hands over less); 0 at EOF.
      let room = min(bytes, HttpBodyStreamReplayBytes - stream.prefix.len)
      if room <= 0:
        return 0
      let start = stream.prefix.len
      stream.prefix.setLen(start + room)
      let got = stream.readRaw(addr stream.prefix[start], room)
      stream.prefix.setLen(start + got)
      got

    proc peekHttpBodyStream*(stream: HttpBodyStream, bytes: int): string =
      ## The first `bytes` of the body (fewer at EOF), kept so the reads that
      ## follow still see the body from byte 0. `bytes` is capped by the
      ## replay buffer.
      if stream.consumed > 0:
        failIo("cannot peek an HTTP body stream after reading it")
      while stream.prefix.len < min(bytes, HttpBodyStreamReplayBytes):
        if stream.retainFromSocket(bytes - stream.prefix.len) <= 0:
          break
      stream.prefix[0 ..< min(bytes, stream.prefix.len)]

    proc readHttpBodyStream*(stream: HttpBodyStream, dst: pointer, maxBytes: int): int =
      ## Sequential read: the retained prefix first, then the socket. Socket
      ## bytes are added to the prefix while it has room, so a rewind that
      ## comes early (a decoder's plan check refusing on its header) costs
      ## nothing; past that the bytes are gone and a rewind reopens.
      if maxBytes <= 0 or dst == nil:
        return 0
      if stream.prefixPos >= stream.prefix.len and stream.consumed == 0 and
          stream.prefix.len < HttpBodyStreamReplayBytes:
        if stream.retainFromSocket(maxBytes) <= 0:
          return 0 # EOF (or a read timeout: do not block on it twice)
      if stream.prefixPos < stream.prefix.len:
        let n = min(maxBytes, stream.prefix.len - stream.prefixPos)
        copyMem(dst, unsafeAddr stream.prefix[stream.prefixPos], n)
        stream.prefixPos += n
        return n
      let got = stream.readRaw(dst, maxBytes)
      if got > 0:
        stream.consumed += got
      got

    proc rewindHttpBodyStream*(stream: HttpBodyStream) =
      ## Back to byte 0. Free while only the retained prefix was consumed;
      ## otherwise the request is reopened (a second GET) and checked the
      ## way the first open was — raising HttpStreamReopenError when the
      ## reopened response is not the same body the decoder started on.
      if stream.consumed == 0:
        stream.prefixPos = 0
        return
      let expectedCode = stream.code
      let expectedLength = stream.contentLength
      stream.closeHttpBodyStream()
      try:
        stream.openStreamHandle()
      except IOError as e:
        raise newException(HttpStreamReopenError,
          "reopen for rewind failed: " & e.msg)
      if stream.httpBodyStreamFailed:
        raise newException(HttpStreamReopenError,
          "reopen for rewind answered HTTP " & $stream.code &
          " (first response was HTTP " & $expectedCode & "): " & redactedUrl(stream.url))
      if stream.contentLength != expectedLength:
        raise newException(HttpStreamReopenError,
          "reopen for rewind changed Content-Length from " & $expectedLength &
          " to " & $stream.contentLength & ": " & redactedUrl(stream.url))

    proc httpBodyStreamSource*(stream: HttpBodyStream):
        proc(dst: pointer, maxBytes: int): int {.gcsafe, raises: [].} =
      ## Pull callback shape pixie's streaming decoders take.
      result = proc(dst: pointer, maxBytes: int): int {.gcsafe, raises: [].} =
        try:
          {.cast(gcsafe).}:
            stream.readHttpBodyStream(dst, maxBytes)
        except CatchableError:
          0

    proc releaseStrandedHttp*(): int =
      ## After an out-of-memory abort (embedded_main.nim): close the streams
      ## and free the bodies the aborted call was holding; returns how many.
      ## A stream left open keeps its socket and TLS session, in the internal
      ## RAM every later HTTPS request needs; a body is up to the response
      ## cap of PSRAM. Every one of them belongs to the call the abort
      ## jumped out of: none outlives the call that took it.
      for handle in heldStreams:
        fos_nim_http_stream_close(handle)
      for held in heldBodyChunks:
        fos_nim_http_free_chunks(held.chunks, held.count)
      for path in heldSpillPaths:
        discard c_remove(path.cstring)
      result = heldStreams.len + heldBodyChunks.len + heldSpillPaths.len
      heldStreams.setLen(0)
      heldBodyChunks.setLen(0)
      heldSpillPaths.setLen(0)

  proc boundedRequestBuffer*(
      url: string,
      httpMethod = "GET",
      body = "",
      timeoutMs = DefaultFetchTimeoutMs,
      maxBytes = DefaultFetchMaxBytes,
      maxSeconds = DefaultFetchMaxSeconds,
      headers: seq[SimpleHttpHeader] = @[],
      wantHeaders = false
    ): BoundedHttpBufferResponse =
    ## Returns the C-owned response buffer directly on embedded targets.
    ## Callers must release it with freeHttpBufferResponse once they have
    ## decoded or copied the bytes they need. `wantHeaders` fills `headers`.
    validateHttpRequestUrl(url)
    # The run's wall-clock deadline (js_runtime/run_budget.nim) bounds every
    # request made while a scene renders — built-in apps and scene JS alike —
    # so a slow upstream costs the render its remaining time, not the whole
    # watchdog window. Refused outright once the deadline has passed.
    if renderDeadlineRemainingMs() == 0:
      failIo(renderDeadlineRefusalMessage(url))
    let effectiveTimeoutMs = capToRenderDeadline(timeoutMs)
    var status: cint = 0
    let bodyPtr = if body.len > 0: unsafeAddr body[0] else: nil
    let headerBlock = encodeSimpleHeaders(headers)
    let headerPtr = if headerBlock.len > 0: unsafeAddr headerBlock[0] else: nil
    if wantHeaders:
      result.headers = newString(HttpResponseHeadersBytes)
    let outHeaders = if wantHeaders: addr result.headers[0] else: nil
    let startedAt = getMonoTime()
    when defined(frameosEmbedded):
      var chunkCount: csize_t = 0
      var spillPath: cstring = nil
      var spillLen: csize_t = 0
      let rawChunks = fos_nim_http_request_chunked_spill(httpMethod.cstring, url.cstring,
                                     bodyPtr, body.len.csize_t,
                                     headerPtr, headerBlock.len.csize_t,
                                     effectiveTimeoutMs.cint, maxBytes.csize_t,
                                     addr status, addr chunkCount,
                                     addr spillPath, addr spillLen, outHeaders)
      noteHttpWait("a reply from", url, startedAt)
      if wantHeaders:
        result.headers.setLen(cstring(result.headers).len)
      if status == 0:
        # No HTTP response at all: the glue's one chunk is the reason
        # ("Could not connect to example.com"), raised like the Pi's client
        # raises, so a scene sees `error` instead of a made-up status.
        var reason = ""
        if rawChunks != nil:
          if chunkCount > 0 and rawChunks[0].len > 0:
            reason = newString(rawChunks[0].len.int)
            copyMem(addr reason[0], rawChunks[0].data, rawChunks[0].len.int)
          fos_nim_http_free_chunks(rawChunks, chunkCount)
        if spillPath != nil:
          discard c_remove(spillPath)
          fos_nim_http_free(spillPath)
        failIo(if reason.len > 0: reason else: httpRequestFailedMessage(url))
      if rawChunks != nil:
        heldBodyChunks.add((cast[pointer](rawChunks), chunkCount))
      result.code = status.int
      result.status = $status
      result.rawChunks = rawChunks
      result.rawChunkCount = chunkCount
      var total = 0
      if rawChunks != nil:
        result.chunks = newSeq[HttpBodyChunk](chunkCount.int)
        for i in 0 ..< chunkCount.int:
          result.chunks[i] = HttpBodyChunk(
            data: rawChunks[i].data, len: rawChunks[i].len.int)
          total += rawChunks[i].len.int
      if spillPath != nil:
        # The whole body lives in a temp file; the chunk array is a single
        # empty placeholder. Leave `body` nil so nobody misreads it.
        result.spillPath = $spillPath
        heldSpillPaths.add(result.spillPath)
        fos_nim_http_free(spillPath)
        result.bodyLen = spillLen.int
      else:
        result.bodyLen = total
        if result.chunks.len == 1:
          result.body = result.chunks[0].data
    else:
      var outLen: csize_t = 0
      let buf = fos_nim_http_request(httpMethod.cstring, url.cstring,
                                     bodyPtr, body.len.csize_t,
                                     headerPtr, headerBlock.len.csize_t,
                                     effectiveTimeoutMs.cint, maxBytes.csize_t,
                                     addr status, addr outLen, outHeaders)
      noteHttpWait("a reply from", url, startedAt)
      if wantHeaders:
        result.headers.setLen(cstring(result.headers).len)
      if status == 0:
        var reason = ""
        if buf != nil:
          if outLen > 0:
            reason = newString(outLen.int)
            copyMem(addr reason[0], buf, outLen.int)
          fos_nim_http_free(buf)
        failIo(if reason.len > 0: reason else: httpRequestFailedMessage(url))
      result.code = status.int
      result.status = $status
      result.body = buf
      result.bodyLen = outLen.int
      if buf != nil:
        result.chunks = @[HttpBodyChunk(data: buf, len: outLen.int)]

  proc requireRoomForBody(bytes: int) =
    ## Before a body is copied into one string: an allocation of a download's
    ## size that fails is the end of the render on an ESP32
    ## (memory.roomForBlock), so one that would is an error for the caller's
    ## node instead.
    if not makeRoomForBlock(bytes + 1):
      failIo(&"HTTP response ({bytes} bytes) does not fit in the frame's free memory")

  proc boundedRequest*(
      url: string,
      httpMethod = "GET",
      body = "",
      timeoutMs = DefaultFetchTimeoutMs,
      maxBytes = DefaultFetchMaxBytes,
      maxSeconds = DefaultFetchMaxSeconds,
      headers: seq[SimpleHttpHeader] = @[],
      wantHeaders = false
    ): BoundedHttpResponse =
    ## The C glue follows up to 5 redirects itself (the manual open/read flow
    ## bypasses esp_http_client_perform's redirect handling) and bounds every
    ## phase with its own timeout; maxSeconds is approximated by the C side's
    ## overall timeout.
    var response = boundedRequestBuffer(
      url,
      httpMethod = httpMethod,
      body = body,
      timeoutMs = timeoutMs,
      maxBytes = maxBytes,
      maxSeconds = maxSeconds,
      headers = headers,
      wantHeaders = wantHeaders
    )
    try:
      if response.spillPath.len > 0:
        # The body only exists because it did NOT fit in memory; copying it
        # into a Nim string would recreate the OOM this path avoids. Only
        # buffer-aware consumers (image decode) handle spilled bodies.
        failIo(&"HTTP response ({response.bodyLen} bytes) was spilled to storage; " &
          "it is too large to load into memory")
      result.code = response.code
      result.status = response.status
      result.headers = move response.headers
      if response.bodyLen > 0:
        requireRoomForBody(response.bodyLen)
        result.body = newString(response.bodyLen)
        var pos = 0
        for chunk in response.chunks:
          if chunk.len > 0:
            copyMem(addr result.body[pos], chunk.data, chunk.len)
            pos += chunk.len
    finally:
      response.freeHttpBufferResponse()

  proc boundedRequestContent*(
      url: string,
      httpMethod = "GET",
      body = "",
      timeoutMs = DefaultFetchTimeoutMs,
      maxBytes = DefaultFetchMaxBytes,
      maxSeconds = DefaultFetchMaxSeconds,
      headers: seq[SimpleHttpHeader] = @[]
    ): string =
    let response = boundedRequest(url, httpMethod, body, timeoutMs, maxBytes, maxSeconds, headers)
    if response.code >= 400:
      let detail = if response.body.len > 0: ": " & response.body else: ""
      raise newException(HttpRequestError, "HTTP " & response.status & detail)
    result = response.body

  proc boundedGetContent*(
      url: string,
      timeoutMs = DefaultFetchTimeoutMs,
      maxBytes = DefaultFetchMaxBytes,
      maxSeconds = DefaultFetchMaxSeconds,
      headers: seq[SimpleHttpHeader] = @[]
    ): string =
    boundedRequestContent(url, httpMethod = "GET", timeoutMs = timeoutMs,
                          maxBytes = maxBytes, maxSeconds = maxSeconds,
                          headers = headers)

  proc boundedPostContent*(
      url: string,
      body = "",
      timeoutMs = DefaultFetchTimeoutMs,
      maxBytes = DefaultFetchMaxBytes,
      maxSeconds = DefaultFetchMaxSeconds,
      headers: seq[SimpleHttpHeader] = @[]
    ): string =
    boundedRequestContent(url, httpMethod = "POST", body = body,
                          timeoutMs = timeoutMs, maxBytes = maxBytes,
                          maxSeconds = maxSeconds, headers = headers)

  proc bufferChunksToString(response: BoundedHttpBufferResponse): string =
    if response.bodyLen > 0:
      requireRoomForBody(response.bodyLen)
    result = newString(response.bodyLen)
    var pos = 0
    for chunk in response.chunks:
      if chunk.len > 0:
        copyMem(addr result[pos], chunk.data, chunk.len)
        pos += chunk.len

  const HttpErrorDetailBytes = 300
    ## How much of a refused request's body its error quotes.

  proc boundedGetWhole*(
      url: string,
      use: proc(text: cstring, len: int),
      timeoutMs = DefaultFetchTimeoutMs,
      maxBytes = DefaultFetchMaxBytes
    ) =
    ## A GET's body lent to `use` as one NUL-terminated block, for a reader
    ## that wants its text whole and keeps none of it (a JSON parser): the
    ## block the body arrived in where it arrived in one (an ESP32's chunk,
    ## the size of a stated Content-Length up to 512 KB), a string of the
    ## pieces otherwise. `frameos.fetchJson` made a string of the body, a JS
    ## string of that (two bytes a character once one of them is past
    ## Latin-1) and, in JSON.parse, a UTF-8 copy of that: about 1.7 MB of
    ## text for a 341 KB map, which a reTerminal E1004 did not have beside
    ## its canvas (the hardware bench, 2026-11-18). An empty body is `use`d
    ## as "". Raises as boundedGetContent does.
    var response = boundedRequestBuffer(url, timeoutMs = timeoutMs, maxBytes = maxBytes)
    try:
      if response.spillPath.len > 0:
        failIo(&"HTTP response ({response.bodyLen} bytes) was spilled to storage; " &
          "it is too large to load into memory")
      if response.code >= 400:
        var detail = ""
        for chunk in response.chunks:
          if chunk.len > 0 and detail.len == 0:
            detail = newString(min(chunk.len, HttpErrorDetailBytes))
            copyMem(addr detail[0], chunk.data, detail.len)
        raise newException(HttpRequestError,
          "HTTP " & response.status & (if detail.len > 0: ": " & detail else: ""))
      when defined(frameosEmbedded):
        # One chunk, which the glue ends with a NUL: used where it is.
        if response.body != nil and response.bodyLen > 0:
          use(cast[cstring](response.body), response.bodyLen)
          return
      let text = bufferChunksToString(response)
      response.freeHttpBufferResponse()
      use(text.cstring, text.len)
    finally:
      response.freeHttpBufferResponse()

  proc httpBufferText*(response: BoundedHttpBufferResponse): string =
    ## A buffered body as one string (the caller still frees the buffer).
    bufferChunksToString(response)

  proc encodeHttpHeaders*(headers: seq[SimpleHttpHeader]): string =
    ## The glue's header block, for a request made on another task
    ## (js_runtime/js_io.nim).
    encodeSimpleHeaders(headers)

  when defined(frameosEmbedded):
    proc adoptHttpChunks*(status: int, rawChunks: pointer, count: csize_t):
        tuple[response: BoundedHttpBufferResponse, error: string] =
      ## A chunked body another task downloaded with the glue
      ## (components/frameos_nim/fos_js_io.c), as boundedRequestBuffer hands one back: freed
      ## with freeHttpBufferResponse, and released by releaseStrandedHttp if
      ## an out-of-memory abort skips that. Status 0 is no answer at all: the
      ## one chunk is the reason, returned as `error` and freed here.
      let raw = cast[ptr UncheckedArray[FosNimHttpChunk]](rawChunks)
      if status == 0:
        if raw != nil:
          if count > 0 and raw[0].len > 0:
            result.error = newString(raw[0].len.int)
            copyMem(addr result.error[0], raw[0].data, raw[0].len.int)
          fos_nim_http_free_chunks(rawChunks, count)
        if result.error.len == 0:
          result.error = "request failed"
        return
      result.response.code = status
      result.response.status = $status
      if raw == nil:
        return
      heldBodyChunks.add((rawChunks, count))
      result.response.rawChunks = rawChunks
      result.response.rawChunkCount = count
      result.response.chunks = newSeq[HttpBodyChunk](count.int)
      var total = 0
      for i in 0 ..< count.int:
        result.response.chunks[i] = HttpBodyChunk(data: raw[i].data, len: raw[i].len.int)
        total += raw[i].len.int
      result.response.bodyLen = total
      if count == 1:
        result.response.body = raw[0].data

  proc boundedGetSpool*(
      url: string,
      timeoutMs = DefaultFetchTimeoutMs,
      maxBytes = DefaultFetchMaxBytes,
      maxSeconds = DefaultFetchMaxSeconds,
      headers: seq[SimpleHttpHeader] = @[],
      spoolThresholdBytes = 0,
      spoolDir = "",
      spoolName = "body.tmp"
    ): Spool =
    ## GET whose 2xx body lands in a Spool without a whole-body copy.
    ##
    ## A body the C side already spilled to storage (PSRAM could not buffer
    ## it) is ADOPTED as the spool's backing file — the download that used to
    ## be refused outright ("too large to load into memory") now costs a
    ## window to consume. A body still sitting in PSRAM chunks is either
    ## windowed into the spool writer past the threshold or assembled into an
    ## in-memory spool below it, which is exactly what today's string path
    ## paid.
    var response = boundedRequestBuffer(
      url, httpMethod = "GET", timeoutMs = timeoutMs, maxBytes = maxBytes,
      maxSeconds = maxSeconds, headers = headers)
    try:
      if response.code >= 400:
        # Error bodies become the error message; a spilled error body (odd,
        # but possible) is not worth pulling back into memory for one.
        let detail =
          if response.spillPath.len == 0 and response.bodyLen > 0:
            ": " & bufferChunksToString(response)
          else:
            ""
        raise newException(HttpRequestError, "HTTP " & response.status & detail)
      if response.spillPath.len > 0:
        # Take ownership: the spill file IS the spool's file. Clearing
        # spillPath keeps freeHttpBufferResponse from deleting it; the spool's
        # destructor inherits that job.
        let path = response.spillPath
        response.spillPath = ""
        return newFileSpool(path, response.bodyLen)
      if spoolThresholdBytes > 0 and response.bodyLen > spoolThresholdBytes:
        var writer = initSpoolWriter(spoolThresholdBytes, spoolDir)
        for chunk in response.chunks:
          if chunk.len > 0:
            writer.add(toOpenArray(cast[ptr UncheckedArray[char]](chunk.data),
              0, chunk.len - 1), spoolName)
        return writer.finish()
      newMemorySpool(bufferChunksToString(response))
    finally:
      response.freeHttpBufferResponse()

  proc boundedRequestWithHeaders*(
      url: string,
      httpMethod = "GET",
      body = "",
      headers: seq[SimpleHttpHeader] = @[],
      timeoutMs = DefaultFetchTimeoutMs,
      maxBytes = DefaultFetchMaxBytes,
      maxSeconds = DefaultFetchMaxSeconds,
      maxRedirects = DefaultFetchMaxRedirects,
      wantHeaders = false
    ): BoundedHttpResponse =
    ## maxRedirects is accepted for signature parity with the native build; the
    ## C glue caps redirects itself. `wantHeaders` fills `headers` with the
    ## response's header lines (a Pi's response always has its own).
    discard maxRedirects
    boundedRequest(url, httpMethod = httpMethod, body = body, timeoutMs = timeoutMs,
                   maxBytes = maxBytes, maxSeconds = maxSeconds, headers = headers,
                   wantHeaders = wantHeaders)

else:
  import std/[httpclient, locks, nativesockets, net, os, posix, strformat,
              tables, times, uri]
  import pixie/common as pixieCommon
  import pixie/inflatestream
  import zippy/crc
  import frameos/utils/tls_client

  const
    RecvChunkBytes = 65536
    MaxResponseHeaderBytes = 256 * 1024
    DnsSuccessTtlSeconds = 60.0
    DnsFailureTtlSeconds = 10.0
    DnsCacheMaxEntries = 64

  type DnsCacheEntry = object
    address: string ## empty when the last resolution failed
    expiresAt: float

  var
    dnsCacheLock: Lock
    dnsCache: Table[string, DnsCacheEntry]

  initLock(dnsCacheLock)

  proc cachedAddress(host: string): tuple[hit: bool, address: string] {.gcsafe.} =
    let now = epochTime()
    {.gcsafe.}:
      withLock dnsCacheLock:
        if dnsCache.hasKey(host):
          let entry = dnsCache[host]
          if entry.expiresAt > now:
            return (true, entry.address)
          dnsCache.del(host)
    (false, "")

  proc rememberAddress(host, address: string, ttl: float) {.gcsafe.} =
    let expiresAt = epochTime() + ttl
    {.gcsafe.}:
      withLock dnsCacheLock:
        if dnsCache.len >= DnsCacheMaxEntries and not dnsCache.hasKey(host):
          # Crude bound instead of an LRU: the cache only exists to absorb
          # bursts, so a full reset costs one resolution per live host.
          dnsCache.clear()
        dnsCache[host] = DnsCacheEntry(address: address, expiresAt: expiresAt)

  proc forgetResolvedHosts*() {.gcsafe.} =
    ## Test seam, and worth calling if the resolver config ever changes.
    {.gcsafe.}:
      withLock dnsCacheLock:
        dnsCache.clear()

  # ---- private-network policy (cloud-managed frames) ------------------------
  # docs/cloud-frames.md: scenes installed by a cloud provider run *inside the
  # owner's LAN*, so on a managed frame HTTP to private/link-local addresses is
  # denied by default — otherwise a compromised account becomes an SSRF pivot
  # onto routers and IoT devices. The check sits on the one address every
  # request funnels through (literal or resolved, redirects included). The
  # policy is flipped by frameos/cloud/hub_client.nim from the cloud link
  # state; the only override is the frame's local network access, turned on
  # with the code from the panel (frameos/local_access.nim).

  var
    localNetworkPolicyLock: Lock
    localNetworkPolicyBlock = false
    localNetworkPolicyExempt: seq[string] ## lowercase "host:port" entries

  initLock(localNetworkPolicyLock)

  proc isPrivateNetworkAddress*(address: string): bool {.gcsafe.} =
    ## True for addresses a cloud-installed scene must not reach: loopback,
    ## RFC1918, link-local, CGNAT, 0.0.0.0/8, broadcast — and their IPv6
    ## equivalents (loopback/unspecified, ULA, link-local, mapped IPv4).
    ## Unparseable input classifies as private: the caller is about to hand
    ## the string to connect(), so failing closed is the only safe answer.
    var ip: IpAddress
    try:
      ip = parseIpAddress(address)
    except ValueError:
      return true
    case ip.family
    of IpAddressFamily.IPv4:
      let b = ip.address_v4
      if b[0] == 0: return true                               # 0.0.0.0/8 incl. unspecified
      if b[0] == 10: return true                              # 10/8
      if b[0] == 100 and (b[1] and 0b1100_0000'u8) == 64: return true # 100.64/10 CGNAT
      if b[0] == 127: return true                             # loopback
      if b[0] == 169 and b[1] == 254: return true             # link-local
      if b[0] == 172 and (b[1] and 0b1111_0000'u8) == 16: return true # 172.16/12
      if b[0] == 192 and b[1] == 0 and b[2] == 0: return true  # 192.0.0.0/24 IETF protocol assignments
      if b[0] == 192 and b[1] == 168: return true             # 192.168/16
      if b[0] == 198 and (b[1] and 0b1111_1110'u8) == 18: return true # 198.18/15 benchmarking
      if (b[0] and 0b1111_0000'u8) == 224: return true        # 224/4 multicast
      if b[0] >= 240: return true                             # 240/4 reserved, incl. 255.255.255.255
      false
    of IpAddressFamily.IPv6:
      let b = ip.address_v6
      # ::ffff:a.b.c.d (IPv4-mapped) and ::a.b.c.d (the deprecated
      # IPv4-compatible form, which has no ffff marker at all): both carry an
      # IPv4 address in the low 32 bits, so classify that instead. Missing the
      # second form let ::127.0.0.1 through as "public".
      var zeroPrefix = true
      for i in 0 .. 9:
        if b[i] != 0: zeroPrefix = false
      let embedsIPv4 = zeroPrefix and
        ((b[10] == 0xff and b[11] == 0xff) or (b[10] == 0 and b[11] == 0))
      # :: and ::1 first: they are the unspecified/loopback addresses, not an
      # embedded 0.0.0.x.
      var allZero = true
      for i in 0 .. 14:
        if b[i] != 0: allZero = false
      if allZero and b[15] <= 1: return true
      if embedsIPv4:
        return isPrivateNetworkAddress($b[12] & "." & $b[13] & "." & $b[14] & "." & $b[15])
      # 64:ff9b::/96 — the well-known NAT64 prefix, another wrapper around an
      # IPv4 destination.
      if b[0] == 0 and b[1] == 0x64 and b[2] == 0xff and b[3] == 0x9b and
          b[4] == 0 and b[5] == 0 and b[6] == 0 and b[7] == 0 and
          b[8] == 0 and b[9] == 0 and b[10] == 0 and b[11] == 0:
        return isPrivateNetworkAddress($b[12] & "." & $b[13] & "." & $b[14] & "." & $b[15])
      # 64:ff9b:1::/48 — a network's own NAT64 (RFC 8215), its IPv4 somewhere
      # in the rest; 2002::/16 — 6to4, an IPv4 network's address behind it.
      if b[0] == 0 and b[1] == 0x64 and b[2] == 0xff and b[3] == 0x9b and
          b[4] == 0 and b[5] == 1: return true
      if b[0] == 0x20 and b[1] == 0x02:
        return isPrivateNetworkAddress($b[2] & "." & $b[3] & "." & $b[4] & "." & $b[5])
      if (b[0] and 0xfe) == 0xfc: return true                 # fc00::/7 ULA
      if b[0] == 0xfe and (b[1] and 0x80) != 0: return true    # fe80::/10 link-local, fec0::/10 site-local
      if b[0] == 0xff: return true                            # ff00::/8 multicast
      false

  const LanAccessOffStart* = "Local network access is off for this frame"
    ## How every refusal of the deny starts (the logs panel's match).

  proc lanAccessOffMessage*(hostname: string, address: string): string {.gcsafe.} =
    ## What a refused request fails with. The SPA's logs panel matches the
    ## prefix to offer a link to the setting, and the ESP32 (fos_netguard)
    ## says the same words: keep the start and the end exactly as they are.
    let target =
      if address.len == 0 or cmpIgnoreCase(hostname, address) == 0: hostname
      else: hostname & " (" & address & ")"
    LanAccessOffStart & ", so " & target &
      " cannot be reached. Turn on local network access in the frame settings."

  proc setLocalNetworkPolicy*(blockLocal: bool, exemptHostPorts: seq[string] = @[]) {.gcsafe.} =
    ## Activates/deactivates the private-network deny and replaces the exempt
    ## "host:port" list (the cloud provider's own API endpoint, which the local
    ## admin linked deliberately — possibly a dev provider on the LAN).
    {.gcsafe.}:
      withLock localNetworkPolicyLock:
        localNetworkPolicyBlock = blockLocal
        localNetworkPolicyExempt = @[]
        for entry in exemptHostPorts:
          localNetworkPolicyExempt.add(entry.toLowerAscii())

  proc localNetworkPolicySnapshot*(): tuple[active: bool, exemptHostPorts: seq[string]] {.gcsafe.} =
    {.gcsafe.}:
      withLock localNetworkPolicyLock:
        result = (localNetworkPolicyBlock, localNetworkPolicyExempt)

  proc enforceLocalNetworkPolicy(hostname: string, port: Port, address: string) {.gcsafe.} =
    {.gcsafe.}:
      var blocked = false
      withLock localNetworkPolicyLock:
        if localNetworkPolicyBlock:
          let key = hostname.toLowerAscii() & ":" & $int(port)
          if key notin localNetworkPolicyExempt and isPrivateNetworkAddress(address):
            blocked = true
      if blocked:
        failIo(lanAccessOffMessage(hostname, address))

  proc resolveHostBounded(host: string): string {.gcsafe.}

  proc localNetworkPolicyPin*(host: string, port: int): tuple[refusal: string, address: string] {.gcsafe.} =
    ## The private-network check for callers that hand a URL to a child
    ## process (a headless browser, ffmpeg) instead of this client — they
    ## have no connect() of their own to put the check on, so they ask here
    ## with the same resolver and the same classifier before spawning.
    ## `refusal` is "" when `host:port` may be reached under the current
    ## policy. `address` is the literal the check was made against, and it
    ## is only ever non-empty while the deny is active: the child must be
    ## made to connect to exactly that address (a resolver rule, the host
    ## rewritten in the URL) — resolving the name a second time in the
    ## child is a DNS-rebinding hole, since the second answer can be a
    ## router address the first one was not. With the deny off there is
    ## nothing to pin and the child resolves for itself.
    {.gcsafe.}:
      if not localNetworkPolicySnapshot().active:
        return ("", "")
      try:
        let address = resolveHostBounded(host)
        enforceLocalNetworkPolicy(host, Port(port), address)
        ("", address)
      except CatchableError as error:
        (error.msg, "")

  proc localNetworkPolicyRefusal*(host: string, port: int): string {.gcsafe.} =
    ## "" when `host:port` may be reached under the current private-network
    ## policy, otherwise why not. See localNetworkPolicyPin for the callers
    ## that also need the address.
    localNetworkPolicyPin(host, port).refusal

  proc resolveHostBounded(host: string): string {.gcsafe.} =
    ## Resolve `host` to an IPv4 literal once per request instead of once per
    ## connect. `getAddrInfo` is bounded only by the system resolver, and
    ## `Socket.connect` runs it *before* arming its own timeout, so a blackholed
    ## resolver parks the calling thread — with 1-4 HTTP workers that is the
    ## whole server. Results are cached, failures included: a dead resolver then
    ## costs one stalled request per TTL window rather than one per request.
    ##
    ## AF_INET only, matching `newSocket()`'s domain — resolving anything the
    ## socket cannot connect to would only turn a DNS answer into a connect
    ## error.
    if host.len == 0:
      failValue("Invalid HTTP URL: empty host")
    if host.isIpAddress():
      return host
    let cached = cachedAddress(host)
    if cached.hit:
      if cached.address.len == 0:
        failIo(&"Could not resolve {host} (cached failure)")
      return cached.address

    var info: ptr AddrInfo = nil
    try:
      info = getAddrInfo(host, Port(0), AF_INET)
    except OSError as err:
      rememberAddress(host, "", DnsFailureTtlSeconds)
      failIo(&"Could not resolve {host}: {err.msg}")
    try:
      if info != nil and info.ai_addr != nil:
        result = getAddrString(info.ai_addr)
    finally:
      if info != nil:
        freeAddrInfo(info)
    if result.len == 0:
      rememberAddress(host, "", DnsFailureTtlSeconds)
      failIo(&"Could not resolve {host}")
    rememberAddress(host, result, DnsSuccessTtlSeconds)

  proc fetchHeaders(headers: HttpHeaders): HttpHeaders =
    result = newHttpHeaders()
    if headers != nil:
      for key, value in headers:
        result[key] = value
    if not result.hasKey("Accept-Encoding"):
      result["Accept-Encoding"] = "identity"

  proc guardFetchProgress(startedAt: float, maxBytes: int, maxSeconds: float):
      proc(total, progress, speed: BiggestInt) {.closure, gcsafe.} =
    result = proc(total, progress, speed: BiggestInt) {.closure, gcsafe.} =
      if maxBytes > 0 and (total > maxBytes.BiggestInt or progress > maxBytes.BiggestInt):
        failIo(&"HTTP response exceeded {maxBytes} bytes")
      if maxSeconds > 0 and epochTime() > startedAt + maxSeconds:
        failIo(&"HTTP response exceeded {maxSeconds} seconds")

  # Headers that authenticate the caller to one specific origin. A redirect to
  # a different origin must not carry them: an open redirect (or a compromised
  # first hop) would otherwise hand a bearer token, session cookie or the
  # Immich-style API key to whatever host the Location header names. The
  # ESP32 client keeps the same list (frameos_nim_glue.c s_cross_origin_headers).
  const CrossOriginHeaders = ["authorization", "proxy-authorization", "cookie", "x-api-key"]

  proc effectiveHttpPort(uri: Uri): string =
    if uri.port.len > 0: uri.port
    elif uri.scheme.toLowerAscii() == "https": "443"
    else: "80"

  proc sameHttpOrigin(a, b: Uri): bool =
    a.scheme.toLowerAscii() == b.scheme.toLowerAscii() and
      a.hostname.toLowerAscii() == b.hostname.toLowerAscii() and
      effectiveHttpPort(a) == effectiveHttpPort(b)

  proc withoutCrossOriginHeaders(headers: HttpHeaders): HttpHeaders =
    result = newHttpHeaders()
    if headers == nil:
      return
    for key, value in headers:
      if key.toLowerAscii() in CrossOriginHeaders:
        continue
      result.add(key, value)

  proc validateHttpUrl(url: string) =
    validateHttpRequestUrl(url)
    let parsed = parseUri(url)
    let scheme = parsed.scheme.toLowerAscii()
    if scheme notin ["http", "https"] or parsed.hostname.len == 0:
      failValue("Invalid HTTP URL: " & redactedUrl(url))

  proc validateRequestHeaders(headers: HttpHeaders) =
    if headers == nil:
      return
    for key, value in headers:
      validateHttpHeader(key.strip(), value)

  proc limitHttpResponse*(client: HttpClient, maxBytes: int, maxSeconds = DefaultFetchMaxSeconds) =
    client.onProgressChanged = guardFetchProgress(epochTime(), maxBytes, maxSeconds)

  proc requireHttpResponseWithinLimit*(content: string, maxBytes: int) =
    if maxBytes > 0 and content.len > maxBytes:
      failIo(&"HTTP response exceeded {maxBytes} bytes")

  proc headerValue*(headers: HttpHeaders, name: string): string =
    seq[string](headers.getOrDefault(name)).join(", ").strip()

  proc setSocketSendRecvTimeouts*(socket: Socket, ms: int) =
    ## Bounds everything a connect timeout does not: the TLS handshake and
    ## blocking sends/recvs, which otherwise ride TCP retransmission for many
    ## minutes when the network goes flaky mid-connection.
    var tv = Timeval(tv_sec: posix.Time(ms div 1000), tv_usec: Suseconds((ms mod 1000) * 1000))
    discard setsockopt(socket.getFd(), SOL_SOCKET, SO_RCVTIMEO, addr tv, SockLen(sizeof(tv)))
    discard setsockopt(socket.getFd(), SOL_SOCKET, SO_SNDTIMEO, addr tv, SockLen(sizeof(tv)))

  type
    BoundedHttpResponse* = object
      code*: int
      status*: string
      headers*: HttpHeaders
      body*: string
      url*: string ## where the answer came from: the request's URL, or a redirect's last

    HttpResponseMetadata* = object
      contentLength*: int
      etag*: string

  proc ioTimeoutMs(timeoutMs: int, deadline: float): int =
    ## Per-operation socket timeout, clamped to whatever remains of the
    ## request's overall deadline.
    if deadline <= 0:
      return timeoutMs
    let remaining = int((deadline - epochTime()) * 1000)
    if remaining <= 0:
      failIo("HTTP request exceeded time limit")
    min(timeoutMs, remaining)

  type HttpBodySink* = proc(chunk: string) {.closure, gcsafe.}
    ## Receives body bytes as they come off the socket. What makes the byte
    ## side of the value pipeline work: a consumer that folds (a SpoolWriter,
    ## a hash) never needs the body to exist whole in memory.

  proc readBodyToSink(socket: Socket, headers: HttpHeaders, timeoutMs: int,
                      deadline: float, maxBytes: int, sink: HttpBodySink) =
    var received = 0
    proc push(chunk: string) =
      received += chunk.len
      if maxBytes > 0 and received > maxBytes:
        failIo(&"HTTP response exceeded {maxBytes} bytes")
      sink(chunk)
    proc recvExactToSink(n: int) =
      var remaining = n
      while remaining > 0:
        let chunk = socket.recv(min(remaining, RecvChunkBytes),
                                timeout = ioTimeoutMs(timeoutMs, deadline))
        if chunk.len == 0:
          failIo("Connection closed mid HTTP response body")
        remaining -= chunk.len
        push(chunk)

    let contentLengthValue = headerValue(headers, "Content-Length")
    if "chunked" in headerValue(headers, "Transfer-Encoding").toLowerAscii():
      while true:
        let sizeLine = socket.recvLine(timeout = ioTimeoutMs(timeoutMs, deadline))
        if sizeLine.len == 0:
          failIo("Connection closed mid chunked HTTP response")
        if sizeLine == "\r\n":
          continue # the CRLF that terminates the previous chunk
        let chunkSize = parseHexInt(sizeLine.split(';')[0].strip())
        if chunkSize < 0:
          failIo("Invalid HTTP chunk size")
        if chunkSize == 0:
          # consume optional trailers until the final blank line
          while true:
            let trailer = socket.recvLine(timeout = ioTimeoutMs(timeoutMs, deadline))
            if trailer == "\r\n" or trailer.len == 0:
              break
          break
        # Never as a sum: the size is the server's to say, and one near int's
        # highest made it an OverflowDefect, which no CatchableError handler
        # stops: on a fetch's worker thread the runtime ended.
        if maxBytes > 0 and chunkSize > maxBytes - received:
          failIo(&"HTTP response exceeded {maxBytes} bytes")
        recvExactToSink(chunkSize)
    elif contentLengthValue.len > 0:
      let contentLength = parseInt(contentLengthValue)
      if maxBytes > 0 and contentLength > maxBytes:
        failIo(&"HTTP response exceeded {maxBytes} bytes")
      recvExactToSink(contentLength)
    else:
      # No length information: we always send Connection: close, so read to EOF.
      while true:
        let chunk = socket.recv(RecvChunkBytes, timeout = ioTimeoutMs(timeoutMs, deadline))
        if chunk.len == 0:
          break
        push(chunk)

  proc readBoundedBody(socket: Socket, headers: HttpHeaders, timeoutMs: int,
                       deadline: float, maxBytes: int): string =
    var accumulated = ""
    readBodyToSink(socket, headers, timeoutMs, deadline, maxBytes,
      proc(chunk: string) = accumulated.add(chunk))
    accumulated

  when defined(testing):
    var httpRequestSeam*: proc(url: string): tuple[code: int, body: string] {.nimcall, gcsafe.} = nil
      ## The request seam: a test answers every request of a host's client in
      ## the network's stead (a body a sink takes goes to it, as off a socket).
      ## A plain proc pointer, so the workers that request stay GC-safe.

  proc singleBoundedRequest(url: string, httpMethod: HttpMethod, body: string,
                            headers: HttpHeaders, timeoutMs: int, maxBytes: int,
                            deadline: float,
                            bodySink: HttpBodySink = nil): BoundedHttpResponse =
    when defined(testing):
      if httpRequestSeam != nil:
        let answer = httpRequestSeam(url)
        result = BoundedHttpResponse(code: answer.code, status: $answer.code, headers: newHttpHeaders())
        if bodySink != nil and answer.code div 100 == 2: bodySink(answer.body)
        else: result.body = answer.body
        return
    let parsed = parseUri(url)
    let isSsl = parsed.scheme.toLowerAscii() == "https"
    let port =
      if parsed.port.len > 0: Port(parseInt(parsed.port))
      elif isSsl: Port(443)
      else: Port(80)

    # Resolve before opening the socket: resolution can block, and the deadline
    # check below then aborts a request whose DNS already ate the budget
    # instead of starting a connect that cannot finish in time.
    let address = resolveHostBounded(parsed.hostname)
    # Every request — literal IP or DNS name, redirects included — passes its
    # connect address through the managed-frame private-network policy.
    enforceLocalNetworkPolicy(parsed.hostname, port, address)

    var sslContext: SslContext = nil
    var socket = newSocket()
    try:
      # Connect by address, but keep the hostname for SNI and the Host header.
      socket.connect(address, port, timeout = ioTimeoutMs(timeoutMs, deadline))
      socket.setSocketSendRecvTimeouts(ioTimeoutMs(timeoutMs, deadline))
      if isSsl:
        sslContext = clientTlsContext()
        # An IP literal's certificate must name the address too (std/net
        # checks names only).
        sslContext.wrapTlsClient(socket, parsed.hostname)

      var path = if parsed.path.len > 0: parsed.path else: "/"
      if parsed.query.len > 0:
        path &= "?" & parsed.query
      var requestHeaders = fetchHeaders(headers)
      # Host, Connection and Content-Length are the client's, never the
      # caller's: validateRequestHeaders refused them up front, and they are
      # derived from the URL and body here so a redirect hop cannot carry a
      # stale one either.
      requestHeaders["Host"] =
        if parsed.port.len > 0: parsed.hostname & ":" & parsed.port else: parsed.hostname
      requestHeaders["Connection"] = "close"
      if body.len > 0 or httpMethod in {HttpPost, HttpPut, HttpPatch}:
        requestHeaders["Content-Length"] = $body.len

      var request = $httpMethod & " " & path & " HTTP/1.1\r\n"
      for key, value in requestHeaders:
        request &= key & ": " & value & "\r\n"
      request &= "\r\n"
      socket.send(request & body)

      # Read the status line and headers, skipping any 1xx interim responses.
      var headerBytes = 0
      while true:
        let statusLine = socket.recvLine(timeout = ioTimeoutMs(timeoutMs, deadline))
        if statusLine.len == 0:
          failIo("Connection closed before HTTP status line")
        let parts = statusLine.splitWhitespace(maxsplit = 2)
        if parts.len < 2 or not parts[0].startsWith("HTTP/"):
          failIo("Invalid HTTP status line: " & statusLine)
        result.code = parseInt(parts[1])
        result.status = (if parts.len > 2: parts[1] & " " & parts[2] else: parts[1])
        result.headers = newHttpHeaders()
        while true:
          let line = socket.recvLine(timeout = ioTimeoutMs(timeoutMs, deadline))
          if line == "\r\n" or line.len == 0:
            break
          # maxBytes is the body's: header lines without end are kept too.
          headerBytes += line.len
          if headerBytes > MaxResponseHeaderBytes:
            failIo("HTTP response headers exceeded " & $MaxResponseHeaderBytes & " bytes")
          let colon = line.find(':')
          if colon > 0:
            result.headers.add(line[0 ..< colon].strip(), line[colon + 1 .. ^1].strip())
        if result.code div 100 != 1:
          break

      if httpMethod != HttpHead and result.code notin [204, 304]:
        if bodySink != nil and result.code div 100 == 2:
          # The caller folds the body as it arrives; `result.body` stays empty
          # on purpose. Only success bodies stream — a redirect or error body
          # is small and is about to become a Location header read or an error
          # message, both of which want a materialized string.
          readBodyToSink(socket, result.headers, timeoutMs, deadline, maxBytes, bodySink)
        else:
          result.body = readBoundedBody(socket, result.headers, timeoutMs, deadline, maxBytes)
    finally:
      socket.close()
      if sslContext != nil:
        sslContext.destroyContext()

  proc boundedRequest*(
      url: string,
      httpMethod = HttpGet,
      body = "",
      headers: HttpHeaders = nil,
      timeoutMs = DefaultFetchTimeoutMs,
      maxBytes = DefaultFetchMaxBytes,
      maxSeconds = DefaultFetchMaxSeconds,
      maxRedirects = DefaultFetchMaxRedirects,
      bodySink: HttpBodySink = nil
    ): BoundedHttpResponse =
    ## HTTP request with every phase bounded. Each redirect is a fresh connect
    ## (and a fresh resolution for a new host), so callers that talk to a known
    ## endpoint should keep `maxRedirects` low.
    ##
    ## With `bodySink`, a 2xx body is handed to the sink chunk by chunk as it
    ## comes off the socket and `result.body` stays empty; everything else
    ## (redirect hops, error bodies) materializes as before.
    validateHttpUrl(url)
    validateRequestHeaders(headers)
    let deadline = if maxSeconds > 0: epochTime() + maxSeconds else: 0.0
    let startedAt = getMonoTime()
    defer: noteHttpWait("a reply from", url, startedAt)
    var currentUrl = url
    var currentMethod = httpMethod
    var currentBody = body
    var currentHeaders = headers
    for _ in 0 .. max(maxRedirects, 0):
      result = singleBoundedRequest(currentUrl, currentMethod, currentBody, currentHeaders,
                                    timeoutMs, maxBytes, deadline, bodySink)
      result.url = currentUrl
      if result.code notin [301, 302, 303, 307, 308]:
        return result
      let location = headerValue(result.headers, "Location")
      if location.len == 0:
        return result
      let previousUri = parseUri(currentUrl)
      currentUrl = $combine(previousUri, parseUri(location))
      validateHttpUrl(currentUrl)
      if not sameHttpOrigin(previousUri, parseUri(currentUrl)):
        currentHeaders = withoutCrossOriginHeaders(currentHeaders)
      if result.code in [301, 302, 303] and currentMethod notin {HttpGet, HttpHead}:
        currentMethod = HttpGet
        currentBody = ""
      # A redirect chain is also a chain of resolutions and connects; make sure
      # what is left of the budget can still cover one.
      discard ioTimeoutMs(timeoutMs, deadline)
    raise newException(HttpRequestError, "Too many HTTP redirects fetching " & redactedUrl(url))

  proc boundedHeadMetadata*(
      url: string,
      headers: HttpHeaders = nil,
      timeoutMs = DefaultFetchTimeoutMs,
      maxBytes = DefaultFetchMaxBytes,
      maxSeconds = DefaultFetchMaxSeconds
    ): HttpResponseMetadata =
    let response = boundedRequest(url, HttpHead, "", headers, timeoutMs, maxBytes, maxSeconds)
    if response.code >= 400:
      raise newException(HttpRequestError, response.status)
    let contentLengthValue = headerValue(response.headers, "Content-Length")
    result = HttpResponseMetadata(
      contentLength: (if contentLengthValue.len > 0: parseInt(contentLengthValue) else: -1),
      etag: headerValue(response.headers, "etag")
    )
    if maxBytes > 0 and result.contentLength > maxBytes:
      failIo(&"HTTP response exceeded {maxBytes} bytes")

  proc boundedRequestContent*(
      url: string,
      httpMethod = HttpGet,
      body = "",
      headers: HttpHeaders = nil,
      timeoutMs = DefaultFetchTimeoutMs,
      maxBytes = DefaultFetchMaxBytes,
      maxSeconds = DefaultFetchMaxSeconds,
      maxRedirects = DefaultFetchMaxRedirects
    ): string =
    let response = boundedRequest(url, httpMethod, body, headers, timeoutMs, maxBytes,
                                  maxSeconds, maxRedirects)
    if response.code >= 400:
      raise newException(HttpRequestError, response.status)
    result = response.body

  proc boundedGetContent*(
      url: string,
      headers: HttpHeaders = nil,
      timeoutMs = DefaultFetchTimeoutMs,
      maxBytes = DefaultFetchMaxBytes,
      maxSeconds = DefaultFetchMaxSeconds
    ): string =
    boundedRequestContent(
      url,
      httpMethod = HttpGet,
      headers = headers,
      timeoutMs = timeoutMs,
      maxBytes = maxBytes,
      maxSeconds = maxSeconds
    )

  proc boundedGetWhole*(
      url: string,
      use: proc(text: cstring, len: int),
      timeoutMs = DefaultFetchTimeoutMs,
      maxBytes = DefaultFetchMaxBytes
    ) =
    ## A GET's body lent to `use` as one NUL-terminated block (the ESP32's
    ## says why: there it is the block the body arrived in).
    let text = boundedGetContent(url, timeoutMs = timeoutMs, maxBytes = maxBytes)
    use(text.cstring, text.len)

  proc boundedPostContent*(
      url: string,
      body = "",
      headers: HttpHeaders = nil,
      timeoutMs = DefaultFetchTimeoutMs,
      maxBytes = DefaultFetchMaxBytes,
      maxSeconds = DefaultFetchMaxSeconds
    ): string =
    boundedRequestContent(
      url,
      httpMethod = HttpPost,
      body = body,
      headers = headers,
      timeoutMs = timeoutMs,
      maxBytes = maxBytes,
      maxSeconds = maxSeconds
    )

  const InflatedBodyMaxBytes* = 64 * 1024 * 1024
    ## The most a compressed answer may be once inflated. A request's maxBytes
    ## holds what crosses the network, and deflate packs a thousand to one.

  proc inflatedWithin(data: string, start, stop: int, zlib: bool, limit: int): string =
    ## The deflate stream at data[start ..< stop] (with a zlib header or none),
    ## given up at `limit` bytes of output and not after it filled memory.
    if stop <= start:
      failIo("Compressed HTTP response is cut short")
    var output = newStringOfCap(min(limit, (stop - start) * 4))
    let outputAt = addr output # a var cannot be captured
    let onData = proc(piece: openArray[uint8]) {.gcsafe, raises: [PixieError].} =
      if piece.len > 0:
        let at = outputAt[].len
        if piece.len > limit - at:
          raise newException(PixieError, "Compressed HTTP response inflates to more than " & $limit & " bytes")
        outputAt[].setLen(at + piece.len)
        copyMem(addr outputAt[][at], unsafeAddr piece[0], piece.len)
    let bytes = cast[ptr UncheckedArray[uint8]](unsafeAddr data[start])
    if zlib:
      uncompressStreamZlib(onData, bytes, stop - start)
    else:
      var given = false
      uncompressStreamDeflate(onData, proc(): InflateSegment {.gcsafe, raises: [PixieError].} =
        if not given:
          given = true
          result = InflateSegment(data: bytes, len: stop - start))
    move output

  proc gunzippedWithin(data: string, limit: int): string =
    ## One gzip member (RFC 1952), its checksum and length held to.
    const cut = "Compressed HTTP response is cut short"
    if data.len < 18 or data[0] != '\x1f' or data[1] != '\x8b' or data[2] != '\x08':
      failIo("HTTP response is no gzip")
    let flags = ord(data[3])
    var pos = 10
    if (flags and 4) != 0: # FEXTRA
      pos += 2 + ord(data[10]) + ord(data[11]) * 256
    for flag in [8, 16]: # FNAME, FCOMMENT: text up to a zero byte
      if (flags and flag) != 0:
        pos = data.find('\0', min(pos, data.len)) + 1
        if pos == 0: failIo(cut)
    if (flags and 2) != 0: # FHCRC
      pos += 2
    if pos + 8 >= data.len:
      failIo(cut)
    result = inflatedWithin(data, pos, data.len - 8, zlib = false, limit)
    proc word(at: int): uint32 =
      for i in 0 .. 3:
        result = result or (uint32(ord(data[at + i])) shl (8 * i))
    if word(data.len - 8) != crc32(result) or word(data.len - 4) != uint32(result.len):
      failIo("Compressed HTTP response is damaged")

  proc inflatedBody*(body, headerLines: string, limit = InflatedBodyMaxBytes): string =
    ## A body its `Content-Encoding` (among the response's "name: value"
    ## lines) says is gzip or deflate, inflated to at most `limit` bytes; any
    ## other as it is. Raises when it does not inflate, or to more.
    result = body
    for line in headerLines.splitLines():
      let colon = line.find(':')
      if colon > 0 and body.len > 0 and cmpIgnoreCase(line[0 ..< colon].strip(), "Content-Encoding") == 0:
        case line[colon + 1 .. ^1].strip().toLowerAscii()
        of "gzip", "x-gzip": return gunzippedWithin(body, limit)
        of "deflate": return inflatedWithin(body, 0, body.len, zlib = true, limit)
        else: discard

  proc simpleHeaders(headers: seq[SimpleHttpHeader]): HttpHeaders =
    result = newHttpHeaders()
    for header in headers:
      let name = header.name.strip()
      if name.len > 0:
        result[name] = header.value

  proc simpleMethod(methodName: string): HttpMethod =
    case methodName.toUpperAscii()
    of "POST": HttpPost
    of "PUT": HttpPut
    of "PATCH": HttpPatch
    of "DELETE": HttpDelete
    of "HEAD": HttpHead
    else: HttpGet

  proc boundedRequestWithHeaders*(
      url: string,
      httpMethod = "GET",
      body = "",
      headers: seq[SimpleHttpHeader] = @[],
      timeoutMs = DefaultFetchTimeoutMs,
      maxBytes = DefaultFetchMaxBytes,
      maxSeconds = DefaultFetchMaxSeconds,
      maxRedirects = DefaultFetchMaxRedirects,
      wantHeaders = false
    ): BoundedHttpResponse =
    discard wantHeaders # the response always carries its headers here
    boundedRequest(
      url,
      httpMethod = simpleMethod(httpMethod),
      body = body,
      headers = simpleHeaders(headers),
      timeoutMs = timeoutMs,
      maxBytes = maxBytes,
      maxSeconds = maxSeconds,
      maxRedirects = maxRedirects
    )

  proc boundedGetSpool*(
      url: string,
      timeoutMs = DefaultFetchTimeoutMs,
      maxBytes = DefaultFetchMaxBytes,
      maxSeconds = DefaultFetchMaxSeconds,
      headers: seq[SimpleHttpHeader] = @[],
      spoolThresholdBytes = 0,
      spoolDir = "",
      spoolName = "body.tmp"
    ): Spool =
    ## GET whose 2xx body lands in a Spool without ever existing whole in
    ## memory: chunks stream off the socket into a SpoolWriter, which buffers
    ## a small body and spills a large one past the threshold
    ## (frameos/spool.nim). Peak memory is the window, not the document.
    ## Redirects and error bodies still materialize — they are about to become
    ## a Location hop or an error message.
    var writer = initSpoolWriter(spoolThresholdBytes, spoolDir)
    try:
      let response = boundedRequest(url, HttpGet, "", simpleHeaders(headers),
        timeoutMs, maxBytes, maxSeconds, DefaultFetchMaxRedirects,
        bodySink = proc(chunk: string) = writer.add(chunk, spoolName))
      if response.code >= 400:
        let detail = if response.body.len > 0: ": " & response.body else: ""
        raise newException(HttpRequestError, "HTTP " & response.status & detail)
      writer.finish()
    except CatchableError:
      # Close and drop whatever was written; a dropped file-backed spool
      # removes its own file.
      discard writer.finish()
      raise

  proc boundedDownloadToFile*(
      url: string,
      destination: string,
      timeoutMs = DefaultFetchTimeoutMs,
      maxBytes = DefaultFetchMaxBytes,
      maxSeconds = DefaultFetchMaxSeconds,
      headers: seq[SimpleHttpHeader] = @[]
    ) =
    ## GET streamed straight into a file: each chunk is written as it comes
    ## off the socket, so peak memory is one recv window, not the document.
    ##
    ## This exists so nothing has to shell out to curl or wget for large
    ## downloads. Probing for shell downloaders is how every buildroot cloud
    ## upgrade died — busybox ships a `wget` applet that `command -v` happily
    ## finds but that is built without TLS — and a downloader the binary
    ## carries itself cannot be absent, misbuilt, or shadowed on the device.
    ##
    ## On ANY failure — a non-2xx answer (an unfollowed redirect included),
    ## the byte/time caps, a full disk — the partial file is removed, so a
    ## destination that exists is always a complete 2xx body.
    var output = open(destination, fmWrite)
    var complete = false
    try:
      let response = boundedRequest(url, HttpGet, "", simpleHeaders(headers),
        timeoutMs, maxBytes, maxSeconds, DefaultFetchMaxRedirects,
        bodySink = proc(chunk: string) = output.write(chunk))
      if response.code div 100 != 2:
        let detail = if response.body.len > 0: ": " & response.body else: ""
        raise newException(HttpRequestError, "HTTP " & response.status & detail)
      complete = true
    finally:
      output.close()
      if not complete:
        try:
          removeFile(destination)
        except CatchableError:
          discard
