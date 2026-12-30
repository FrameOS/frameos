import json
import locks
import std/monotimes
import strutils
import tables
import threadpool
import times
import mummy
import mummy/routers
import httpcore
import frameos/channels
import frameos/events
import frameos/config
import frameos/types
import frameos/portal as netportal
import frameos/utils/url
import ../state
import ../hotspot_listener
import ../auth
import ../api
import ../embedded_assets
import ./admin_api_assets_routes
import ./common

proc clientAcceptsGzip(request: Request): bool =
  if not request.headers.contains("Accept-Encoding"):
    return false

  var wildcardAllowed = false
  for entry in request.headers["Accept-Encoding"].split(","):
    let parts = entry.strip().split(";")
    if parts.len == 0:
      continue

    let encoding = parts[0].strip().toLowerAscii()
    var quality = 1.0
    for i in 1 ..< parts.len:
      let param = parts[i].strip()
      if param.startsWith("q="):
        try:
          quality = parseFloat(param[2 .. param.high])
        except ValueError:
          quality = 0.0

    if encoding == "gzip":
      return quality > 0
    if encoding == "*":
      wildcardAllowed = quality > 0

  wildcardAllowed

proc redirectTo(request: Request, location: string) {.gcsafe.} =
  var headers: mummy.HttpHeaders
  headers["Location"] = location
  request.respond(Http302, headers)

proc respondAdminWebApp(request: Request) {.gcsafe.} =
  if not adminPanelEnabled():
    request.respond(Http401, body = "Admin panel disabled")
  elif not hasAdminSession(request):
    redirectTo(request, "/login")
  else:
    request.respond(Http200, pageHeaders(), frameWebHtml(frameAdminMode = true))

proc respondFrameWebAsset(request: Request, assetPath: string) {.gcsafe.} =
  if not allowUnauthenticatedStaticAssets() and not hasAccess(request, Read):
    request.respond(Http401, body = "Unauthorized")
    return
  try:
    var headers: mummy.HttpHeaders
    headers["Content-Type"] = contentTypeForAsset(assetPath)
    headers["X-Content-Type-Options"] = "nosniff"
    headers["Vary"] = "Accept-Encoding"
    let asset =
      if clientAcceptsGzip(request):
        headers["Content-Encoding"] = "gzip"
        getCompressedFrameWebAsset(assetPath)
      else:
        getFrameWebAsset(assetPath)
    request.respond(Http200, headers, asset)
  except KeyError:
    request.respond(Http404, body = "Not found!")

const captiveProbePaths* = [
  "/generate_204", "/gen_204",                       # Android, Chrome
  "/hotspot-detect.html", "/library/test/success.html", # Apple
  "/connecttest.txt", "/ncsi.txt", "/redirect",      # Windows
  "/success.txt", "/canonical.html",                 # Firefox, Ubuntu
  "/check_network_status.txt", "/nm-check.txt",      # NetworkManager
]

when defined(testing):
  import std/atomics
  var setupPeerOutsideHotspotForTest*: Atomic[bool]
    ## A test's requests all come from loopback: set, they count as coming
    ## from the frame's network instead of its hotspot.

proc fromSetupHotspot(request: Request): bool {.gcsafe.} =
  ## The setup routes take no login. They are for whoever joined the frame's
  ## own hotspot: never for the rest of a network the frame is on as well
  ## while the hotspot is up, nor for the frame's own scenes (hotspot_listener.nim).
  when defined(testing):
    {.gcsafe.}:
      if setupPeerOutsideHotspotForTest.load:
        return false
    if request.remoteAddress.startsWith("127."):
      return true
  isHotspotPeer(request.remoteAddress)

proc hotspotSetupUrl(): string {.gcsafe.} =
  {.gcsafe.}:
    let port = hotspotSetupPort(globalFrameOS.frameConfig)
    "http://10.42.0.1" & (if port == 80: "" else: ":" & $port) & "/"

proc captivePortalRedirect*(request: Request): bool {.gcsafe.} =
  ## While the setup hotspot is up, any request that is not for the hotspot's
  ## own address AND port is a connectivity probe, a stray page load from a
  ## device whose DNS now points everywhere at 10.42.0.1, or a hit on the
  ## captive listener (10.42.0.1:80, redirect-only): send it to the setup
  ## form. Returns false when there is nothing to redirect (no hotspot, or
  ## the request already targets the setup URL by name and port).
  {.gcsafe.}:
    if not netportal.isHotspotActive(globalFrameOS):
      return false
    # Only a device on the hotspot is captive: a browser on the frame's own
    # network gets the page it asked for.
    if not fromSetupHotspot(request):
      return false
    var host = ""
    var hostPort = 80
    if request.headers.contains("Host"):
      let parts = request.headers["Host"].split(':')
      host = parts[0].strip()
      if parts.len > 1:
        hostPort = try: parseInt(parts[1].strip()) except ValueError: 80
    if host == "10.42.0.1" and hostPort == hotspotSetupPort(globalFrameOS.frameConfig) and
        request.path notin captiveProbePaths:
      return false
    var headers: mummy.HttpHeaders
    headers["Location"] = hotspotSetupUrl()
    headers["Cache-Control"] = "no-store"
    request.respond(Http302, headers)
    return true

# `GET /wifi` is open while the setup hotspot is up, and every call used to
# be a Wi-Fi scan — `iw scan` / `nmcli` as root, seconds each — on the mummy
# worker that took it. The frame has one to four workers: a phone's worth of
# requests held the whole server, setup form included. One scan at a time,
# and its answer serves everyone for a few seconds. An empty list is not
# kept: the first scan after the hotspot comes up often is, and the setup
# page asks again after one second for exactly that reason. Plain values
# under a lock, copied out — never a node (docs/todo.md, "refs shared across
# HTTP worker threads").
const WifiScanCacheSeconds = 5
var
  wifiScanLock: Lock
  wifiScanCached: seq[string]
  wifiScanCachedAt: MonoTime
  wifiScanCacheValid = false
initLock(wifiScanLock)

proc resetWifiScanCacheForTest*() =
  withLock wifiScanLock:
    wifiScanCacheValid = false
    wifiScanCached = @[]

proc cachedAvailableNetworks*(scan: proc(): seq[string] {.gcsafe.}): seq[string] {.gcsafe.} =
  {.gcsafe.}:
    # Held across the scan on purpose: the callers that pile up behind it
    # would each have run their own, and they leave with this one's answer.
    withLock wifiScanLock:
      if wifiScanCacheValid and
          (getMonoTime() - wifiScanCachedAt).inSeconds < WifiScanCacheSeconds:
        return wifiScanCached
      result = scan()
      wifiScanCacheValid = result.len > 0
      wifiScanCached = result
      wifiScanCachedAt = getMonoTime()

proc addWebRoutes*(router: var Router, connectionsState: ConnectionsState, adminConnectionsState: ConnectionsState) =
  router.get("/", proc(request: Request) {.gcsafe.} =
    {.gcsafe.}:
      if netportal.isHotspotActive(globalFrameOS) and fromSetupHotspot(request):
        # A hit on the captive listener (10.42.0.1:80) or under a foreign
        # Host goes to the one setup URL; the form itself is served there.
        if captivePortalRedirect(request):
          return
        log(%*{"event": "portal:http", "get": request.path})
        request.respond(Http200, pageHeaders(), netportal.setupHtml(globalFrameOS))
      else:
        let accessKey = frameAccessKeyValue()
        if accessKey != "" and request.queryParams.contains("k") and
            constantTimeEquals(request.queryParams["k"], accessKey):
          var headers: mummy.HttpHeaders
          headers["Location"] = "/"
          headers["Set-Cookie"] = accessCookieHeader(request, accessKey)
          request.respond(Http302, headers)
        elif adminPanelEnabled() and hasAdminSession(request):
          redirectTo(request, "/admin")
        elif not hasAccess(request, Read):
          if adminPanelEnabled():
            # A private frame used to answer a bare-body 401 here, which a
            # browser renders as a blank page. Whoever typed the frame's
            # address wants the admin login, so send them there.
            redirectTo(request, "/login")
          else:
            request.respond(Http401, body = "Unauthorized")
        else:
          request.respond(Http200, pageHeaders(frameable = true), frameWebHtml())
  )

  router.get("/admin", proc(request: Request) {.gcsafe.} =
    respondAdminWebApp(request)
  )

  router.get("/control", proc(request: Request) {.gcsafe.} =
    if not adminPanelEnabled():
      request.respond(Http401, body = "Admin panel disabled")
    else:
      redirectTo(request, "/admin")
  )

  router.get("/login", proc(request: Request) {.gcsafe.} =
    if not adminPanelEnabled():
      request.respond(Http401, body = "Admin panel disabled")
    elif not adminAuthEnabled():
      redirectTo(request, "/admin")
    elif hasAdminSession(request):
      redirectTo(request, "/admin")
    else:
      request.respond(Http200, pageHeaders(), frameWebHtml(frameAdminMode = true))
  )

  router.get("/logout", proc(request: Request) {.gcsafe.} =
    invalidateAdminSession(request)
    var headers: mummy.HttpHeaders
    headers["Location"] = "/login"
    headers["Set-Cookie"] = clearAdminSessionCookieHeader(request)
    request.respond(Http302, headers)
  )

  for path in [
    "/frames",
    "/frames/**",
    "/scenes",
    "/scenes/**",
    "/apps",
    "/apps/**",
    "/settings",
    "/signup",
    "/setup-unavailable",
  ]:
    router.get(path, respondAdminWebApp)

  router.get("/static/@asset", proc(request: Request) {.gcsafe.} =
    {.gcsafe.}:
      let assetPath = "assets/compiled/frame_web/static/" & request.pathParams["asset"]
      respondFrameWebAsset(request, assetPath)
  )

  router.get("/img/**", proc(request: Request) {.gcsafe.} =
    {.gcsafe.}:
      respondFrameWebAsset(request, "assets/compiled/frame_web" & request.path)
  )

  router.post("/setup", proc(request: Request) {.gcsafe.} =
    {.gcsafe.}:
      if not netportal.isHotspotActive(globalFrameOS):
        request.respond(Http400, body = "Not in setup mode")
        return
      # No login guards this form: it sets the frame's Wi-Fi, its backend or
      # its cloud claim. Whoever is on the hotspot may; whoever merely
      # reaches the frame over a network it is also on may not.
      if not fromSetupHotspot(request):
        request.respond(Http403, body = "Setup is open from the frame's own hotspot only")
        return
      let params = parseUrlEncoded(request.body)
      log(%*{"event": "portal:http", "post": request.path, "params": netportal.loggableSetupParams(params)})
      if not params.hasKey("ssid"):
        request.respond(Http400, body = "Missing ssid")
        return
      # This worker's own parse of frame.json, never the runtime's live
      # config (AGENTS.md, "Refs do not cross threads").
      let frameConfig = netportal.portalRequestConfig(globalFrameOS)
      let options = netportal.parseSetupOptions(params, frameConfig)
      let problem = netportal.setupOptionsProblem(options, frameConfig)
      if problem.len > 0:
        request.respond(Http400, body = problem)
        return
      if not netportal.persistPortalSetup(globalFrameOS, options):
        request.respond(Http500, pageHeaders(), netportal.setupHtml(globalFrameOS))
        return
      spawn netportal.connectToWifiDetached(netportal.runtimeHandle(globalFrameOS), options)
      request.respond(Http200, pageHeaders(), netportal.confirmHtml(globalFrameOS, ssid = options.ssid))
  )

  # Polled by the "Saved!" page from the hotspot origin AND from the frame's
  # LAN address: it moves the browser over once the frame is online.
  # Unauthenticated on purpose, but not for everyone: cross-origin reads are
  # allowed only from the setup hotspot's own origin (it used to be `*`, so
  # any page the owner visited could read the home SSID out of `error`), and
  # once the hotspot is down the answer carries no error text at all — the
  # setup window is over and the details belong to the admin log.
  router.get("/setup/status", proc(request: Request) {.gcsafe.} =
    {.gcsafe.}:
      var headers: mummy.HttpHeaders
      headers["Content-Type"] = "application/json"
      headers["Cache-Control"] = "no-store"
      let origin = request.headers["Origin"]
      if netportal.isSetupHotspotOrigin(origin):
        headers["Access-Control-Allow-Origin"] = origin
        headers["Vary"] = "Origin"
      let hotspot = netportal.isHotspotActive(globalFrameOS)
      request.respond(Http200, headers,
        $netportal.setupStatusJson(globalFrameOS, includeError = hotspot and fromSetupHotspot(request)))
  )

  # Captive-portal probes. While the setup hotspot is up, a phone that joined
  # it asks these well-known URLs whether the internet is reachable; anything
  # but the expected body means "sign-in required" and the OS opens the page
  # we redirect to. (Only reaches us once the hotspot's DNS answers every
  # name with 10.42.0.1 and port 80 lands on this server — docs/todo.md.)
  for path in captiveProbePaths:
    router.get(path, proc(request: Request) {.gcsafe.} =
      {.gcsafe.}:
        if not captivePortalRedirect(request):
          request.respond(Http404, body = "Not found!")
    )

  router.get("/ping", proc(request: Request) {.gcsafe.} =
    request.respond(Http200, body = "pong")
  )

  router.get("/setup", proc(request: Request) {.gcsafe.} =
    var headers: mummy.HttpHeaders
    headers["Location"] = "/"
    request.respond(Http302, headers)
  )

  router.get("/wifi", proc(request: Request) {.gcsafe.} =
    {.gcsafe.}:
      if not netportal.isHotspotActive(globalFrameOS):
        request.respond(Http400, body = "Not in setup mode")
      elif not fromSetupHotspot(request):
        request.respond(Http403, body = "Setup is open from the frame's own hotspot only")
      else:
        var headers: mummy.HttpHeaders
        headers["Content-Type"] = "application/json"
        let nets = cachedAvailableNetworks(proc(): seq[string] {.gcsafe.} =
          {.gcsafe.}:
            netportal.availableNetworks(globalFrameOS))
        request.respond(Http200, headers, $(%*{"networks": nets}))
  )

  router.get("/ws", proc(request: Request) {.gcsafe.} =
    if not hasAccess(request, Read):
      request.respond(Http401, body = "Unauthorized")
      return
    try:
      let websocket = request.upgradeToWebSocket()
      addConnection(connectionsState, websocket)
    except CatchableError:
      request.respond(Http500, body = "WebSocket upgrade failed")
  )

  router.get("/ws/admin", proc(request: Request) {.gcsafe.} =
    if not hasAdminAccess(request):
      request.respond(Http401, body = "Unauthorized")
      return
    try:
      let websocket = request.upgradeToWebSocket()
      addConnection(adminConnectionsState, websocket)
    except CatchableError:
      request.respond(Http500, body = "WebSocket upgrade failed")
  )

  router.get("/image", proc(request: Request) {.gcsafe.} =
    if not hasAccess(request, Read):
      request.respond(Http401, body = "Unauthorized")
      return
    {.gcsafe.}:
      log(%*{"event": "http", "get": request.path})
      let (status, headers, body) = buildFrameImageResponse(request)
      request.respond(status, headers, body)
  )

  router.get("/states", proc(request: Request) {.gcsafe.} =
    # Secret-typed fields only for an admin session or the backend: the
    # access key sets a scene's fields, it does not read the tokens in them.
    let full = hasControlReadAccess(request)
    if not full and not hasAccess(request, Write):
      request.respond(Http401, body = "Unauthorized")
      return
    log(%*{"event": "http", "get": request.path})
    {.gcsafe.}:
      let payload = frameStatesPayload(exposeSecrets = full)
      jsonResponse(request, Http200, %*{"sceneId": $payload.sceneId, "states": payload.states})
  )

  router.get("/getUploadedScenes", proc(request: Request) {.gcsafe.} =
    # The scene JSON itself, every node's config with what was typed into it:
    # an admin session or the backend's bearer, never the access key that is
    # printed on the frame's QR code (auth.nim `hasControlReadAccess`).
    if not hasControlReadAccess(request):
      request.respond(Http401, body = "Unauthorized")
      return
    log(%*{"event": "http", "get": request.path})
    {.gcsafe.}:
      let payload = %*{"scenes": uploadedScenesPayload()}
      jsonResponse(request, Http200, payload)
  )

  router.get("/state", proc(request: Request) {.gcsafe.} =
    let full = hasControlReadAccess(request)
    if not full and not hasAccess(request, Write):
      request.respond(Http401, body = "Unauthorized")
      return
    log(%*{"event": "http", "get": request.path})
    {.gcsafe.}:
      let payload = frameStatePayload(exposeSecrets = full)
      jsonResponse(request, Http200, %*{"sceneId": $payload.sceneId, "state": payload.state})
  )

  router.get("/c", proc(request: Request) {.gcsafe.} =
    if not hasAccess(request, Write):
      request.respond(Http401, body = "Unauthorized")
      return
    renderControlPage(request)
  )

  router.post("/event/@name", proc(request: Request) {.gcsafe.} =
    # Scene events take frame write access (the access key, or `public`
    # mode). The control-plane verbs the runner handles itself — reload,
    # restart, reboot, uploadScenes — take an admin session or the backend's
    # serverApiKey bearer instead; see ControlEvents in auth.nim.
    let eventName = request.pathParams["name"]
    # The credential is the origin (docs/events.md): an admin session or the
    # backend's bearer speaks as `http:admin`, the access key as `http:write`.
    # The dispatcher asks the allow-list again; this is the 401 it cannot give.
    let origin = if hasControlAccess(request): eoHttpAdmin else: eoHttpWrite
    let allowed =
      if originMayEmit(eoHttpWrite, eventName): hasAccess(request, Write)
      else: origin == eoHttpAdmin
    if not allowed:
      request.respond(Http401, body = "Unauthorized")
      return
    log(%*{"event": "http", "post": request.path})
    var payload =
      try:
        parseJson(if request.body == "": "{}" else: request.body)
      except JsonParsingError:
        jsonResponse(request, Http400, %*{"detail": "Invalid JSON"})
        return
    # `uploadScenes` arrives here too (the backend's deploy), megabytes at a
    # time: hand the parse over rather than copy it.
    sendEventOwned(eventName, move(payload), origin)
    jsonResponse(request, Http200, %*{"status": "ok"})
  )

  router.post("/uploadScenes", proc(request: Request) {.gcsafe.} =
    if not hasControlAccess(request):
      request.respond(Http401, body = "Unauthorized")
      return
    log(%*{"event": "http", "post": request.path})
    var payload =
      try:
        parseJson(if request.body == "": "{}" else: request.body)
      except JsonParsingError:
        jsonResponse(request, Http400, %*{"detail": "Invalid JSON"})
        return
    sendEventOwned("uploadScenes", move(payload), eoHttpAdmin)
    jsonResponse(request, Http200, %*{"status": "ok"})
  )

  router.post("/reload", proc(request: Request) {.gcsafe.} =
    if not hasControlAccess(request):
      request.respond(Http401, body = "Unauthorized")
      return
    try:
      {.gcsafe.}:
        # Parse the config here only to validate it (and 500 on a broken
        # frame.json). The shared FrameConfig is mutated exclusively by the
        # runner thread's "reload" handler: reassigning ~35 ref fields of an
        # object other threads are reading is a use-after-free waiting to
        # happen under ORC. readConfig, not loadConfig: the latter also
        # rewrites the global path pixie resolves SVG fonts against, under
        # the render thread.
        discard readConfig()
      sendEvent("reload", %*{}, eoHttpAdmin)
      jsonResponse(request, Http200, %*{"status": "ok"})
    except CatchableError as e:
      log(%*{"event": "reload:error", "error": e.msg})
      jsonResponse(request, Http500, %*{"status": "error", "error": "Failed to reload the configuration"})
  )
