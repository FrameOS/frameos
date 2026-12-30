import json
import strutils
import pixie
import mummy
import mummy/routers
import httpcore
import locks
import frameos/channels
import frameos/local_access
import frameos/upgrade_requests
import frameos/utils/qr
import frameos/cloud/link_state
from frameos/cloud/hub_client import refreshLocalNetworkPolicy
import ../auth
import ../api
import ../rate_limit
import ./admin_api_assets_routes
import ./common

const
  ADMIN_LOGIN_LIMIT = 10
  ADMIN_LOGIN_WINDOW = 300.0
  # The panel code is six digits and single-use, but the endpoint should not be
  # a place to grind guesses either; the challenge itself only allows five.
  LOCAL_ACCESS_LIMIT = 10
  LOCAL_ACCESS_WINDOW = 300.0

proc respondUpgradeAnswer(request: Request, scheduled: httpcore.HttpCode, answer: UpgradeAnswer) {.gcsafe.} =
  ## What the system agent said of the update, as this route's response
  ## (frameos/upgrade_requests.nim). The status is the body as it came.
  case answer.kind
  of uaStatus:
    jsonTextResponse(request, scheduled, answer.text)
  of uaInFlight:
    jsonResponse(request, Http409, %*{"detail": "An upgrade is already under way"})
  of uaRefused:
    jsonResponse(request, Http400, %*{"detail": answer.text})
  of uaFailed:
    # A fixed, caller-safe `detail`, as respondInternalError gives: the
    # error's text (paths, errno strings) goes to the log only.
    {.gcsafe.}:
      log(%*{"event": "upgrade:error", "error": answer.text})
    jsonResponse(request, Http500, %*{"detail": "Failed to start the upgrade"})
  of uaUnasked:
    {.gcsafe.}:
      log(%*{"event": "upgrade:error", "error": answer.text})
    jsonResponse(request, Http503, %*{"detail": "The frame's system agent did not answer. Try again in a moment."})

proc addAdminApiRoutes*(router: var Router) =
  router.get("/api/admin/session", proc(request: Request) {.gcsafe.} =
    let authenticated = hasAuthenticatedAdminSession(request)
    jsonResponse(request, Http200, %*{"authenticated": authenticated})
  )

  router.post("/api/admin/login", proc(request: Request) {.gcsafe.} =
    if not adminAuthEnabled():
      jsonResponse(request, Http401, %*{"detail": "Admin auth disabled"})
      return
    # The admin password is the only thing between the LAN and this frame, and
    # sessions are stateless, so an unthrottled login is an offline-speed guess
    # loop over the network.
    if rateLimitExceeded(request, "admin:login", ADMIN_LOGIN_LIMIT, ADMIN_LOGIN_WINDOW):
      var limited: mummy.HttpHeaders
      limited["Retry-After"] = $retryAfterSeconds(request, "admin:login")
      limited["Content-Type"] = "application/json"
      request.respond(429, limited, $(%*{"detail": "Too many login attempts"}))
      return
    let payload = try:
        parseJson(if request.body == "": "{}" else: request.body)
      except CatchableError:
        jsonResponse(request, Http400, %*{"detail": "Invalid JSON"})
        return
    # The owner can switch the password off in favour of cloud login. The flag
    # only bites while cloud login can actually take over (localAdminLoginEnabled),
    # so a frame whose link is gone still opens with a password.
    var localLoginEnabled = true
    {.gcsafe.}:
      withLock cloudLinkLock:
        localLoginEnabled = localAdminLoginEnabled(loadCloudLinkState())
    if not localLoginEnabled:
      jsonResponse(request, Http403, %*{
        "detail": "Local password login is disabled on this frame. Sign in with FrameOS Cloud."})
      return
    let username = payload{"username"}.getStr("")
    let password = payload{"password"}.getStr("")
    if validateAdminCredentials(username, password):
      let sessionToken = createAdminSession()
      var headers: mummy.HttpHeaders
      headers["Content-Type"] = "application/json"
      headers["Set-Cookie"] = adminSessionCookieHeader(request, sessionToken)
      request.respond(Http200, headers, $(%*{"status": "ok"}))
    else:
      jsonResponse(request, Http401, %*{"detail": "Invalid credentials"})
  )

  router.post("/api/admin/logout", proc(request: Request) {.gcsafe.} =
    invalidateAdminSession(request)
    var headers: mummy.HttpHeaders
    headers["Content-Type"] = "application/json"
    headers["Set-Cookie"] = clearAdminSessionCookieHeader(request)
    request.respond(Http200, headers, $(%*{"status": "ok"}))
  )

  # The panel's QR: the frame page's link (the access key included), which is
  # nobody's idea of something to type off a glass screen. The runtime renders
  # it because the encoder is already here — the one system/index draws with.
  router.post("/api/admin/qr", proc(request: Request) {.gcsafe.} =
    if not hasAdminAccess(request):
      jsonResponse(request, Http401, %*{"detail": "Unauthorized"})
      return
    let payload = try:
        parseJson(if request.body == "": "{}" else: request.body)
      except CatchableError:
        jsonResponse(request, Http400, %*{"detail": "Invalid JSON"})
        return
    if payload.kind != JObject:
      jsonResponse(request, Http400, %*{"detail": "Invalid JSON"})
      return
    let data = payload{"data"}.getStr("")
    if data.len == 0 or data.len > 1024:
      jsonResponse(request, Http400, %*{"detail": "data: 1 to 1024 characters"})
      return
    var png: string
    {.gcsafe.}:
      try:
        png = qrEncode(data).qrImage(480, padding = 2).encodeImage(PngFormat)
      except ValueError:
        jsonResponse(request, Http400, %*{"detail": "Does not fit a QR code"})
        return
    var headers: mummy.HttpHeaders
    headers["Content-Type"] = "image/png"
    headers["Cache-Control"] = "no-store"
    request.respond(Http200, headers, png)
  )

  router.get("/api/settings", proc(request: Request) {.gcsafe.} =
    if not hasAdminAccess(request):
      jsonResponse(request, Http401, %*{"detail": "Unauthorized"})
      return
    {.gcsafe.}:
      jsonResponse(request, Http200, frameAdminEditableSettingsPayload())
  )

  router.post("/api/settings", proc(request: Request) {.gcsafe.} =
    if not hasAdminAccess(request):
      jsonResponse(request, Http401, %*{"detail": "Unauthorized"})
      return
    {.gcsafe.}:
      var payload: JsonNode
      try:
        payload = parseJson(if request.body.strip().len == 0: "{}" else: request.body)
      except JsonParsingError:
        jsonResponse(request, Http400, %*{"detail": "Invalid JSON"})
        return
      try:
        jsonResponse(request, Http200, persistFrameAdminSettingsUpdate(payload))
      except ValueError as error:
        jsonResponse(request, Http400, %*{"detail": error.msg})
      except CatchableError as error:
        respondInternalError(request, "settings:update:error", error, "Failed to save the settings")
  )

  # ---- private-network elevation (local-presence ceremony) -----------------
  # docs/lan-access.md: lifting the LAN deny on a cloud-managed frame takes
  # more than an admin session, which is only a password on a LAN-reachable
  # page. Ask for a challenge, read the six digits off the panel, send them
  # back. The decisions live in server/api.nim, shared with the cloud verbs.

  router.get("/api/network/local-access", proc(request: Request) {.gcsafe.} =
    if not hasAdminAccess(request):
      jsonResponse(request, Http401, %*{"detail": "Unauthorized"})
      return
    {.gcsafe.}:
      jsonResponse(request, Http200, localNetworkAccessPayload())
  )

  router.post("/api/network/local-access/challenge", proc(request: Request) {.gcsafe.} =
    if not hasAdminAccess(request):
      jsonResponse(request, Http401, %*{"detail": "Unauthorized"})
      return
    if rateLimitExceeded(request, "network:local-access", LOCAL_ACCESS_LIMIT, LOCAL_ACCESS_WINDOW):
      jsonResponse(request, Http429, %*{"detail": "Too many attempts"})
      return
    {.gcsafe.}:
      let payload = try:
          parseJson(if request.body.strip().len == 0: "{}" else: request.body)
        except JsonParsingError:
          jsonResponse(request, Http400, %*{"detail": "Invalid JSON", "error": "invalid_lan_access"})
          return
      let scopeNode = payload{"scope"}
      let scope =
        if scopeNode == nil or scopeNode.kind == JNull: LocalAccessScopeLocalNetwork
        elif scopeNode.kind == JString: scopeNode.getStr()
        else: $scopeNode
      # The device as frame.json has it, parsed on this worker
      # (requestFrameConfig), never a field read off the runner's config.
      let outcome = startLanAccessChallenge(requestFrameConfig().device, scope)
      if outcome.error.len > 0:
        jsonResponse(request, HttpCode(outcome.status),
          %*{"detail": outcome.detail, "error": outcome.error})
      else:
        jsonResponse(request, Http200, outcome.payload)
  )

  router.post("/api/network/local-access", proc(request: Request) {.gcsafe.} =
    if not hasAdminAccess(request):
      jsonResponse(request, Http401, %*{"detail": "Unauthorized"})
      return
    if rateLimitExceeded(request, "network:local-access", LOCAL_ACCESS_LIMIT, LOCAL_ACCESS_WINDOW):
      jsonResponse(request, Http429, %*{"detail": "Too many attempts"})
      return
    {.gcsafe.}:
      let payload = try:
          parseJson(if request.body.strip().len == 0: "{}" else: request.body)
        except JsonParsingError:
          jsonResponse(request, Http400, %*{"detail": "Invalid JSON", "error": "invalid_lan_access"})
          return
      let outcome = applyLanAccessChange(payload)
      if outcome.error.len > 0:
        jsonResponse(request, HttpCode(outcome.status),
          %*{"detail": outcome.detail, "error": outcome.error})
        return
      # Apply the deny now rather than on the hub thread's next pass.
      refreshLocalNetworkPolicy(requestFrameConfig())
      jsonResponse(request, Http200, outcome.payload)
  )

  router.get("/api/upgrade/status", proc(request: Request) {.gcsafe.} =
    if not hasAdminAccess(request):
      jsonResponse(request, Http401, %*{"detail": "Unauthorized"})
      return
    {.gcsafe.}:
      var checkLatest = request.queryParams.getOrDefault("check", "") in ["1", "true", "yes"]
      when defined(android):
        # The APK carries this runtime; there is no release tarball to fetch.
        checkLatest = false
      respondUpgradeAnswer(request, Http200, upgradeStatus(checkLatest))
  )

  router.post("/api/upgrade", proc(request: Request) {.gcsafe.} =
    if not hasAdminAccess(request):
      jsonResponse(request, Http401, %*{"detail": "Unauthorized"})
      return
    {.gcsafe.}:
      when defined(android):
        # An Android frame is updated by its app (which carries the runtime);
        # the Linux upgrade path would replace a binary the APK owns.
        jsonResponse(request, Http409, %*{"detail": "This frame updates with its app"})
        return
      var payload: JsonNode
      try:
        payload = parseJson(if request.body.strip().len == 0: "{}" else: request.body)
      except JsonParsingError:
        jsonResponse(request, Http400, %*{"detail": "Invalid JSON"})
        return

      if payload{"dry_run"}.getBool(false):
        respondUpgradeAnswer(request, Http200, upgradeDryRun())
      else:
        respondUpgradeAnswer(request, Http202, scheduleUpgrade())
  )

  addAdminApiAssetRoutes(router)

  router.post("/api/frames/@id/event/@name", proc(request: Request) {.gcsafe.} =
    if not hasAdminAccess(request):
      request.respond(Http401, body = "Unauthorized")
      return
    {.gcsafe.}:
      if not requestedFrameMatches(request):
        request.respond(Http404, body = "Not found!")
      else:
        log(%*{"event": "http", "post": request.path})
        var payload =
          try:
            parseJson(if request.body == "": "{}" else: request.body)
          except JsonParsingError:
            jsonResponse(request, Http400, %*{"detail": "Invalid JSON"})
            return
        sendEventOwned(request.pathParams["name"], move(payload), eoHttpAdmin)
        jsonResponse(request, Http200, %*{"status": "ok"})
  )

  router.post("/api/frames/@id/event", proc(request: Request) {.gcsafe.} =
    if not hasAdminAccess(request):
      request.respond(Http401, body = "Unauthorized")
      return
    {.gcsafe.}:
      if not requestedFrameMatches(request):
        request.respond(Http404, body = "Not found!")
      else:
        let payload =
          try:
            parseJson(if request.body == "": "{}" else: request.body)
          except JsonParsingError:
            jsonResponse(request, Http400, %*{"detail": "Invalid JSON"})
            return
        let eventName = payload{"event"}.getStr("")
        if eventName.len == 0:
          jsonResponse(request, Http400, %*{"detail": "Missing event"})
        else:
          # `{}` answers nil for a missing key (and for a body that is not an
          # object at all): `.kind` on that was a nil dereference, so
          # `{"event": "render"}` with no payload took the whole runtime down
          # with a SIGSEGV instead of rendering.
          let eventPayload = payload{"payload"}
          log(%*{"event": "http", "post": request.path, "eventName": eventName})
          sendEvent(eventName, (if eventPayload.isNil or eventPayload.kind == JNull: %*{} else: eventPayload), eoHttpAdmin)
          jsonResponse(request, Http200, %*{"status": "ok"})
  )
