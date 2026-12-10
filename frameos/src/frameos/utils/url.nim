import strformat
import strutils
import frameos/types
when not defined(frameosEmbedded) and not defined(frameosWasm):
  # The hotspot listener lives on the mummy server, which the embedded
  # firmware and the wasm bundle do not compile.
  import frameos/server/hotspot_listener
  import std/net as system_net
import frameos/utils/http_client

proc publicScheme*(config: FrameConfig): string =
  if config.httpsProxy.enable: "https" else: "http"

proc publicPort*(config: FrameConfig): int =
  if config.httpsProxy.enable and config.httpsProxy.port > 0:
    config.httpsProxy.port
  else:
    config.framePort

proc publicHost*(config: FrameConfig): string =
  if config.frameHost.len > 0: config.frameHost else: "localhost"

proc hotspotSetupPort*(config: FrameConfig): int =
  ## The port the hotspot scene and captive portal send the phone to: the
  ## hotspot's own listener while one is up, the frame port otherwise.
  when not defined(frameosEmbedded) and not defined(frameosWasm):
    let port = hotspotListenerPort()
    if port > 0:
      return port
  if config.framePort > 0: config.framePort else: 8787

proc primaryIpAddress*(): string =
  ## The local address the kernel would route external traffic through:
  ## "connect" a UDP socket to a public address (no packet is sent) and read
  ## the socket's own address back. Empty when there is no usable network,
  ## and on the wasm and embedded builds, which have no sockets here.
  when defined(frameosWasm) or defined(frameosEmbedded):
    ""
  else:
    try:
      let socket = system_net.newSocket(system_net.Domain.AF_INET,
        system_net.SockType.SOCK_DGRAM, system_net.Protocol.IPPROTO_UDP)
      defer: socket.close()
      socket.connect("1.1.1.1", system_net.Port(53))
      let (address, _) = socket.getLocalAddr()
      if address.len > 0 and address != "0.0.0.0":
        return address
      ""
    except CatchableError:
      ""

proc linkHost*(config: FrameConfig, ipAddress: string): string =
  ## The host a link the frame hands to somebody else names (a QR code a
  ## phone scans). frame.json's frameHost, unless it reaches nobody but the
  ## frame itself (`localhost`, the runtime's and the setup script's default;
  ## `0.0.0.0`) or only mDNS resolves it (`.local`: the generic image's
  ## `frame.local`, the setup portal's `<hostname>.local`; Android, VPNs and
  ## Windows without Bonjour do not): then the address the frame is on, when
  ## it knows one. Not behind the HTTPS proxy, whose certificate names the
  ## configured host. The status screen shows both (system/index). The
  ## embedded and wasm builds know no address here (`primaryIpAddress`), so
  ## they carry none of this (ESP32 flash).
  when defined(frameosEmbedded) or defined(frameosWasm):
    publicHost(config)
  else:
    let host = config.frameHost.strip().toLowerAscii()
    if ipAddress.len > 0 and not config.httpsProxy.enable and
        (host in ["", "localhost", "127.0.0.1", "0.0.0.0"] or host.endsWith(".local")):
      ipAddress
    else:
      publicHost(config)

proc publicBaseUrl*(config: FrameConfig, host = ""): string =
  let shownHost = if host.len > 0: host else: publicHost(config)
  &"{publicScheme(config)}://{shownHost}:{publicPort(config)}"

proc authenticatedFrameUrl*(config: FrameConfig, path: string, requireWriteAccess = true, host = ""): string =
  ## A link into the frame's HTTP API with the access key it takes. No `k=`
  ## when the frame has no key: an empty one opens nothing (auth.nim
  ## `hasAccess`), and a link that carries it only looks like it should work.
  let shouldIncludeAccessKey =
    config.frameAccessKey.len > 0 and (
      if requireWriteAccess:
        config.frameAccess != "public"
      else:
        config.frameAccess == "private")

  result = publicBaseUrl(config, host) & path
  if shouldIncludeAccessKey:
    result &= (if path.contains("?"): "&" else: "?") & "k=" & config.frameAccessKey

proc frameLink*(config: FrameConfig, control: bool, ipAddress: string): string =
  ## The link a code of the frame's own address holds (the QR Code app's
  ## "Frame Control URL" and "Frame Image URL", frameos.qrImage's `link`):
  ## its control page or its picture. A phone scans it, so it names the
  ## address the phone can reach (`linkHost`), with the frame's access key
  ## when it takes one.
  let host = linkHost(config, ipAddress)
  if control:
    authenticatedFrameUrl(config, "/c", host = host)
  else:
    authenticatedFrameUrl(config, "/", requireWriteAccess = false, host = host)

proc downloadUrl*(url: string): string =
  boundedGetContent(url, maxBytes = DefaultMaxHttpResponseBytes)

proc downloadUrl*(config: FrameConfig, url: string): string =
  let maxBytes =
    if config != nil and config.maxHttpResponseBytes > 0:
      config.maxHttpResponseBytes
    else:
      DefaultMaxHttpResponseBytes
  boundedGetContent(url, maxBytes = maxBytes)
