## The rules of this frame's link to its cloud provider that are no host's
## own: the Nim side of `fos_cloud_link.h` and `fos_url_guard.c`, the two
## files the ESP32's client compiles too (embedded/esp32/main/fos_cloud.c).
## What the protocol says of a redial, of a rejection, of a challenge, of a
## status of the provider and of an address is said there once
## (cloud/docs/cloud-frames.md "One set of rules for both clients").
##
## Values go in and a decision comes out: no ref, no JSON, no lock. The one
## text handed over is a network message that is text already (`messageId`).
## Everything here may be called from any thread; a `Redial` is its caller's.
##
## A new rule of the protocol that both clients follow is a function in the C
## and a line here, never a second copy in Nim. A number that differs by host
## (how long a redial waits) stays the caller's argument.

import std/[os, strutils, uri]

const cloudDir = currentSourcePath().parentDir
{.passC: "-I" & cloudDir.}
{.compile: "fos_url_guard.c".} # the firmware lists it in main/CMakeLists.txt
# The link's rules are a header. A release is cross-built from the C that
# `{.compile.}` names and the headers those files include, so one file here
# includes it (the firmware needs none: it includes the header).
{.compile: "fos_cloud_link.c".}
# `nim c -r` looks for changes in Nim files alone: after one in the C, compile
# without `-r` (testament does) or it runs the binary it had.

type
  Redial* {.importc: "fos_cloud_redial_t", header: "fos_cloud_link.h".} = object
    ## The redial window and the rejections in a row (fos_cloud_link.h).
    window_ms*: uint32
    rejections*: uint8
    counted*: bool

  ProviderAnswer* = enum
    ## What a status of the provider means for the request that got it:
    ## `fos_cloud_answer_t`, in its order.
    paOk      ## 200: the body is the answer
    paAgain   ## nothing was decided: ask again later
    paRefused ## decided, and not in the frame's favour

const
  CloudRejectionsMax* = 3
    ## Authentication rejections in a row that demote the link
    ## (`FOS_CLOUD_REJECTIONS_MAX`; test_cloud_link_rules.nim holds the two
    ## together).
  CloudNonceMinBytes* = 32
  CloudNonceMaxBytes* = 256
  MessageIdMaxLen = 80 ## with its terminator: the ESP32's room for an id

{.push importc, header: "fos_cloud_link.h".}
proc fos_cloud_redial_reset(redial: ptr Redial, minMs: uint32)
proc fos_cloud_redial_attempt(redial: ptr Redial)
proc fos_cloud_redial_delay(redial: ptr Redial, maxMs, random: uint32): uint32
proc fos_cloud_dial_rejected(httpStatus: cint): bool
proc fos_cloud_close_rejected(closeCode: cint): bool
proc fos_cloud_rejected(redial: ptr Redial): bool
proc fos_cloud_accepted(redial: ptr Redial)
proc fos_cloud_nonce_ok(decodedLen: csize_t): bool
proc fos_cloud_message_id(data: cstring, len: csize_t, output: cstring, outputLen: csize_t,
                          isNumber: ptr bool): bool
proc fos_cloud_enroll_answer(httpStatus: cint, linkToken: bool): cint
proc fos_cloud_poll_answer(httpStatus: cint): cint
proc fos_cloud_poll_interval_s(asked: cint): uint32
{.pop.}

{.push importc, header: "fos_url_guard.h".}
proc fos_url_host_is_local(host: cstring): bool
# `reason` is a `const char **`, which Nim has no name for (a `ptr cstring` is
# a `char **`, and GCC 14 refuses the one for the other): a plain pointer, and
# nil from here, where the words are the runtime's own.
proc fos_url_transport_ok(url: cstring, ws: bool, reason: pointer): bool
proc fos_url_host_port(url: cstring, ws: bool, host: cstring, hostLen: csize_t, port: ptr cint): bool
proc fos_ws_url_matches_provider(wsUrl, cloudUrl: cstring): bool
{.pop.}

# ---------------------------------------------------------------------------
# Redial and rejections

proc redialReset*(redial: var Redial, minMs: int) =
  ## The window back at `minMs`: the link has settled. The rejections in a
  ## row are another count.
  fos_cloud_redial_reset(addr redial, uint32(minMs))

proc redialAttempt*(redial: var Redial) =
  ## A new attempt began: its end has not been counted.
  fos_cloud_redial_attempt(addr redial)

proc redialDelayMs*(redial: var Redial, maxMs: int, random: uint32): int =
  ## An attempt ended: the milliseconds to wait before the next, drawn from
  ## the upper half of the window, which then doubles up to `maxMs`. 0 when
  ## this attempt's end was counted already.
  int(fos_cloud_redial_delay(addr redial, uint32(maxMs), random))

proc dialRejected*(httpStatus: int): bool =
  ## The upgrade's status: is it a rejection of the link token?
  fos_cloud_dial_rejected(cint(httpStatus))

proc closeRejected*(closeCode: int): bool =
  ## A socket's close code: 4401 is a rejection, 4408 never.
  fos_cloud_close_rejected(cint(closeCode))

proc rejected*(redial: var Redial): bool =
  ## One more rejection in a row. True when the link is to be demoted.
  fos_cloud_rejected(addr redial)

proc accepted*(redial: var Redial) =
  ## The row of rejections is over.
  fos_cloud_accepted(addr redial)

# ---------------------------------------------------------------------------
# Challenge, messages, answers

proc nonceOk*(decodedLen: int): bool =
  ## A challenge's nonce after its base64 is decoded: 32 to 256 bytes.
  decodedLen >= 0 and fos_cloud_nonce_ok(csize_t(decodedLen))

proc messageId*(message: string): tuple[found: bool, id: string, isNumber: bool] =
  ## The top-level `id` of a message nothing could parse, read off its bytes,
  ## so that it can still be answered. Not found for one cut short, one with
  ## an escape in it, or one of 80 bytes and more.
  var buffer: array[MessageIdMaxLen, char]
  var isNumber = false
  if fos_cloud_message_id(message.cstring, csize_t(message.len), cast[cstring](addr buffer[0]),
                          csize_t(buffer.len), addr isNumber):
    result = (true, $cast[cstring](addr buffer[0]), isNumber)

proc enrollAnswer*(httpStatus: int, linkToken: bool): ProviderAnswer =
  ## `POST /api/frames/enroll`: a claim token is refused for good by a 400
  ## alone, a link token (the device flow's bearer) by any 4xx but a 429.
  ProviderAnswer(fos_cloud_enroll_answer(cint(httpStatus), linkToken))

proc pollAnswer*(httpStatus: int): ProviderAnswer =
  ## `POST /api/device/poll`: 0, 428, 429 and 5xx leave the code up.
  ProviderAnswer(fos_cloud_poll_answer(cint(httpStatus)))

proc pollIntervalSeconds*(asked: BiggestInt): int =
  ## The provider's `interval` where it is 1 to 60, else 5. A number wider
  ## than the C's int is held to its range, never cut to it.
  int(fos_cloud_poll_interval_s(cint(clamp(asked, BiggestInt(low(cint)), BiggestInt(high(cint))))))

# ---------------------------------------------------------------------------
# The provider's address

proc hostIsLocal*(host: string): bool =
  ## A bare host (no port, no brackets) with nobody on the path: the machine
  ## itself, an mDNS name, a private, link-local or CGNAT address.
  '\0' notin host and fos_url_host_is_local(host.cstring)

proc transportOk*(url: string, ws = false): bool =
  ## The transport rule: https (wss) anywhere, plain http (ws) only to a
  ## local host. On top of the rule every host has, the host it checked has
  ## to be the host this runtime's own client would dial (std/uri reads an
  ## address for the HTTP client and for the socket's dial alike).
  if '\0' in url or not fos_url_transport_ok(url.cstring, ws, nil):
    return false
  let parsed = parseUri(url)
  let secure = parsed.scheme.toLowerAscii() == (if ws: "wss" else: "https")
  secure or hostIsLocal(parsed.hostname)

proc providerHostPort*(url: string, ws = false): string =
  ## "host:port" of the provider's own endpoint, lower case, the port the
  ## scheme's when none is written. "" for what is no plain host and port.
  if '\0' in url:
    return ""
  var host: array[256, char]
  var port: cint = 0
  if fos_url_host_port(url.cstring, ws, cast[cstring](addr host[0]), csize_t(host.len), addr port):
    result = ($cast[cstring](addr host[0])).toLowerAscii() & ":" & $port

proc wsUrlOk*(wsUrl, providerUrl: string): bool =
  ## May the management socket be dialed at `wsUrl`, the full `ws://` or
  ## `wss://` URL an enrollment answered with (docs/cloud-frames.md
  ## "Enrollment")? It is held to the provider URL's own transport rule, and
  ## one that names this machine itself counts only while the provider does
  ## too (`fos_ws_url_matches_provider`: anything else is a leftover of a
  ## development setup). False is "dial `{provider}{ws_path}`", never an
  ## error.
  wsUrl.len > 0 and '\0' notin providerUrl and transportOk(wsUrl, ws = true) and
    fos_ws_url_matches_provider(wsUrl.cstring, providerUrl.cstring)

proc wsDialUrl*(wsUrl: string): string =
  ## A `ws://` / `wss://` URL as the `http://` / `https://` one the upgrade is
  ## made on. "" for anything else.
  if wsUrl.toLowerAscii().startsWith("wss://"): "https://" & wsUrl[6 .. ^1]
  elif wsUrl.toLowerAscii().startsWith("ws://"): "http://" & wsUrl[5 .. ^1]
  else: ""
