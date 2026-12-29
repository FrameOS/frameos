import std/[json, os, strutils, tables, unittest]

import zippy

import ../../[channels, types]
import ../../scenes
import ./helpers/http_harness
import ../[auth, state]
from ../routes/web_routes import cachedAvailableNetworks, resetWifiScanCacheForTest,
  setupPeerOutsideHotspotForTest
import std/atomics
from ../hotspot_listener import isHotspotPeer

var server = startRouterServer(19331)

const stableStaticAssetPath = "/static/main.js"
const stableImageAssetPath = "/img/logo-2/logo-white-colors.svg"

suite "web route behavior":
  setup:
    drainEventChannel()

  test "root route handles hotspot and access-key redirects":
    var config = defaultFrameConfig()
    configureServerState(config, hotspotActive = true)
    let hotspotResponse = httpRequest(server.port, "GET", "/", headers = [("Host", "10.42.0.1:" & $config.framePort)])
    check hotspotResponse.status == 200
    check hotspotResponse.body.contains("Set up your Frame")
    # The same page asked for on the captive listener's port (a bare Host is
    # port 80) is sent to the setup URL instead of being served twice.
    let captive = httpRequest(server.port, "GET", "/", headers = [("Host", "10.42.0.1")])
    check captive.status == 302
    check captive.header("location") == "http://10.42.0.1:" & $config.framePort & "/"

    configureServerState(config, hotspotActive = false)
    let unauthorized = httpRequest(server.port, "GET", "/")
    check unauthorized.status == 401

    let authRedirect = httpRequest(server.port, "GET", "/?k=test-key")
    check authRedirect.status == 302
    check authRedirect.header("location") == "/"
    check authRedirect.header("set-cookie").contains("frame_access_key=test-key")
    check "Secure" notin authRedirect.header("set-cookie")

    let proxiedAuthRedirect = httpRequest(
      server.port,
      "GET",
      "/?k=test-key",
      headers = [("X-Forwarded-Proto", "https")],
    )
    check proxiedAuthRedirect.status == 302
    check proxiedAuthRedirect.header("set-cookie").contains("frame_access_key=test-key")
    check proxiedAuthRedirect.header("set-cookie").contains("Secure")

  test "setup status is public and uncached, cross-origin only for the hotspot page":
    var config = defaultFrameConfig()
    configureServerState(config, hotspotActive = true)
    let response = httpRequest(server.port, "GET", "/setup/status")
    check response.status == 200
    # No Origin header (same-origin poll): no CORS grant, and none for a
    # stranger's page either — the wildcard used to hand any site the SSID.
    check response.header("access-control-allow-origin") == ""
    check response.header("cache-control") == "no-store"
    let status = parseJson(response.body)
    check status["hotspot"].getBool()
    check status.hasKey("internet")
    check status.hasKey("network")
    check status.hasKey("error")
    check status["frameUrl"].getStr().len > 0

    let foreign = httpRequest(server.port, "GET", "/setup/status",
      headers = [("Origin", "https://evil.example")])
    check foreign.header("access-control-allow-origin") == ""
    let hotspotPage = httpRequest(server.port, "GET", "/setup/status",
      headers = [("Origin", "http://10.42.0.1")])
    check hotspotPage.header("access-control-allow-origin") == "http://10.42.0.1"
    check hotspotPage.header("vary") == "Origin"

    configureServerState(config, hotspotActive = false)
    let after = parseJson(httpRequest(server.port, "GET", "/setup/status").body)
    check after["hotspot"].getBool() == false
    # Once the hotspot is down the error text (SSID, driver output) stays home.
    check after["error"].getStr() == ""

  test "the open setup routes answer the hotspot, not the rest of a network the frame is on":
    # The form sets the frame's Wi-Fi, backend and cloud claim with no login.
    # It is served by the frame's ordinary listeners, on every interface, so
    # while the hotspot is up a frame with Ethernet (or a listener that fell
    # back to every interface) would have offered it to its whole LAN.
    check isHotspotPeer("10.42.0.23")
    check isHotspotPeer("::ffff:10.42.0.23")
    # The frame itself: a scene's own request to the setup form.
    check not isHotspotPeer("127.0.0.1")
    check not isHotspotPeer("::ffff:127.0.0.1")
    check not isHotspotPeer("::1")
    check not isHotspotPeer("10.42.0.1")
    check not isHotspotPeer("192.168.1.40")
    check not isHotspotPeer("10.42.1.5")
    check not isHotspotPeer("10.4.0.16")
    check not isHotspotPeer("")

    var config = defaultFrameConfig()
    configureServerState(config, hotspotActive = true)
    setupPeerOutsideHotspotForTest.store(true)
    try:
      let post = httpRequest(server.port, "POST", "/setup",
        headers = [("Content-Type", "application/x-www-form-urlencoded")],
        body = "ssid=elsewhere&password=x")
      check post.status == 403
      check httpRequest(server.port, "GET", "/wifi").status == 403
      # The frame's own network asks for the frame, not for the setup form.
      let root = httpRequest(server.port, "GET", "/", headers = [("Host", "10.42.0.1:" & $config.framePort)])
      check root.status == 401
      check not root.body.contains("Set up your Frame")
      let stray = httpRequest(server.port, "GET", "/some/app/page", headers = [("Host", "example.com")])
      check stray.status == 404
      let status = parseJson(httpRequest(server.port, "GET", "/setup/status").body)
      check status["hotspot"].getBool()
      check status["error"].getStr() == ""
    finally:
      setupPeerOutsideHotspotForTest.store(false)
    # From the hotspot (here: loopback, the frame itself) it is all there.
    let root = httpRequest(server.port, "GET", "/", headers = [("Host", "10.42.0.1:" & $config.framePort)])
    check root.status == 200
    check root.body.contains("Set up your Frame")
    configureServerState(config, hotspotActive = false)

  test "captive-portal probes and stray hosts redirect to the setup form while the hotspot is up":
    var config = defaultFrameConfig()
    configureServerState(config, hotspotActive = true)
    let probe = httpRequest(server.port, "GET", "/generate_204", headers = [("Host", "connectivitycheck.gstatic.com")])
    check probe.status == 302
    check probe.header("location") == "http://10.42.0.1:" & $config.framePort & "/"
    let apple = httpRequest(server.port, "GET", "/hotspot-detect.html", headers = [("Host", "captive.apple.com")])
    check apple.status == 302
    # Any unknown page from a device whose DNS now points at the frame.
    let stray = httpRequest(server.port, "GET", "/some/app/page", headers = [("Host", "example.com")])
    check stray.status == 302
    check stray.header("location") == "http://10.42.0.1:" & $config.framePort & "/"
    # A real 404 against the hotspot's own address stays a 404.
    let own = httpRequest(server.port, "GET", "/some/app/page", headers = [("Host", "10.42.0.1:" & $config.framePort)])
    check own.status == 404

    configureServerState(config, hotspotActive = false)
    check httpRequest(server.port, "GET", "/generate_204", headers = [("Host", "connectivitycheck.gstatic.com")]).status == 404
    check httpRequest(server.port, "GET", "/some/app/page").status == 404

  test "admin and control routes enforce session/redirect expectations":
    var config = defaultFrameConfig()
    config.frameAdminAuth = %*{
      "enabled": true,
      "user": "admin",
      "pass": "secret",
    }
    configureServerState(config)

    # A private frame with the admin panel enabled sends anonymous browsers to
    # the login page — a bare 401 renders as a blank page and reads as "the
    # frame serves nothing".
    let rootNoSession = httpRequest(server.port, "GET", "/")
    check rootNoSession.status == 302
    check rootNoSession.header("location") == "/login"

    let adminNoSession = httpRequest(server.port, "GET", "/admin")
    check adminNoSession.status == 302
    check adminNoSession.header("location") == "/login"

    let adminLogin = httpRequest(
      server.port,
      "POST",
      "/api/admin/login",
      headers = [("Content-Type", "application/json")],
      body = $(%*{"username": "admin", "password": "secret"}),
    )
    let adminCookie = adminLogin.header("set-cookie").split(";", 1)[0]
    let adminWithSession = httpRequest(
      server.port,
      "GET",
      "/admin",
      headers = [("Cookie", adminCookie)],
    )
    check adminWithSession.status == 200

    globalFrameOS.network.hotspotStatus = HotspotStatus.enabled
    let hotspotAdminNoSession = httpRequest(server.port, "GET", "/admin")
    check hotspotAdminNoSession.status == 302
    check hotspotAdminNoSession.header("location") == "/login"

    let hotspotAdminWithSession = httpRequest(
      server.port,
      "GET",
      "/admin",
      headers = [("Cookie", adminCookie)],
    )
    check hotspotAdminWithSession.status == 200

    globalFrameOS.network.hotspotStatus = HotspotStatus.disabled

    let frameRootWithAdminSession = httpRequest(
      server.port,
      "GET",
      "/",
      headers = [("Cookie", adminCookie)],
    )
    check frameRootWithAdminSession.status == 302
    check frameRootWithAdminSession.header("location") == "/admin"

    for path in ["/frames/1?tool=settings", "/frames/1?tool=schedule", "/scenes/1/demo", "/apps/1/demo/node-1"]:
      let adminDeepLink = httpRequest(
        server.port,
        "GET",
        path,
        headers = [("Cookie", adminCookie)],
      )
      check adminDeepLink.status == 200
      check adminDeepLink.body.contains("frameAdminMode: true")
      check adminDeepLink.body.contains("""href="/static/main.css"""")
      check adminDeepLink.body.contains("""src="/static/main.js"""")
      check not adminDeepLink.body.contains("""href="static/main.css"""")
      check not adminDeepLink.body.contains("""src="static/main.js"""")

    let adminDeepLinkNoSession = httpRequest(server.port, "GET", "/frames/1?tool=settings")
    check adminDeepLinkNoSession.status == 302
    check adminDeepLinkNoSession.header("location") == "/login"

    let controlWithAdminSession = httpRequest(
      server.port,
      "GET",
      "/c",
      headers = [("Cookie", adminCookie)],
    )
    check controlWithAdminSession.status == 401

    let adminWithFrameKey = httpRequest(server.port, "GET", "/admin?k=test-key")
    check adminWithFrameKey.status == 302
    check adminWithFrameKey.header("location") == "/login"
    check adminWithFrameKey.header("set-cookie") == ""

    let loginWithSession = httpRequest(
      server.port,
      "GET",
      "/login",
      headers = [("Cookie", adminCookie)],
    )
    check loginWithSession.status == 302
    check loginWithSession.header("location") == "/admin"

    config.frameAdminAuth = %*{}
    configureServerState(config)
    let adminUnauthorized = httpRequest(server.port, "GET", "/admin")
    check adminUnauthorized.status == 401
    check adminUnauthorized.body.contains("Admin panel disabled")

    let loginDisabled = httpRequest(server.port, "GET", "/login")
    check loginDisabled.status == 401
    check loginDisabled.body.contains("Admin panel disabled")

    let adminAccessKey = httpRequest(server.port, "GET", "/admin?k=test-key")
    check adminAccessKey.status == 401
    check adminAccessKey.body.contains("Admin panel disabled")

    let controlResponse = httpRequest(server.port, "GET", "/control")
    check controlResponse.status == 401
    check controlResponse.body.contains("Admin panel disabled")

    let logoutResponse = httpRequest(server.port, "GET", "/logout")
    check logoutResponse.status == 302
    check logoutResponse.header("location") == "/login"
    check logoutResponse.header("set-cookie").contains("frame_admin_session=;")

    let proxiedLogoutResponse = httpRequest(
      server.port,
      "GET",
      "/logout",
      headers = [("X-Forwarded-Proto", "https")],
    )
    check proxiedLogoutResponse.status == 302
    check proxiedLogoutResponse.header("set-cookie").contains("Secure")

    let setupGet = httpRequest(server.port, "GET", "/setup")
    check setupGet.status == 302
    check setupGet.header("location") == "/"

  test "legacy auth-disabled admin configs do not expose the admin routes":
    var config = defaultFrameConfig()
    config.frameAdminAuth = %*{
      "enabled": true,
      "authEnabled": false,
    }
    configureServerState(config)

    let adminPage = httpRequest(server.port, "GET", "/admin")
    check adminPage.status == 401
    check adminPage.body.contains("Admin panel disabled")

    let loginPage = httpRequest(server.port, "GET", "/login")
    check loginPage.status == 401
    check loginPage.body.contains("Admin panel disabled")

  test "static assets load without frame auth when admin auth is enabled":
    var config = defaultFrameConfig()
    config.frameAdminAuth = %*{
      "enabled": true,
      "user": "admin",
      "pass": "secret",
    }
    configureServerState(config)

    let loginPage = httpRequest(server.port, "GET", "/login")
    check loginPage.status == 200

    let loginJs = httpRequest(server.port, "GET", stableStaticAssetPath)
    check loginJs.status == 200

    let loginCss = httpRequest(server.port, "GET", "/static/main.css")
    check loginCss.status == 200

    let loginLogo = httpRequest(server.port, "GET", stableImageAssetPath)
    check loginLogo.status == 200
    check loginLogo.header("content-type") == "image/svg+xml"

  test "static assets load without auth for public and protected frame access":
    var config = defaultFrameConfig()
    config.frameAccess = "public"
    configureServerState(config)

    let publicAsset = httpRequest(server.port, "GET", stableStaticAssetPath)
    check publicAsset.status == 200
    let publicLogo = httpRequest(server.port, "GET", stableImageAssetPath)
    check publicLogo.status == 200

    config.frameAccess = "protected"
    configureServerState(config)

    let protectedAsset = httpRequest(server.port, "GET", stableStaticAssetPath)
    check protectedAsset.status == 200
    let protectedLogo = httpRequest(server.port, "GET", stableImageAssetPath)
    check protectedLogo.status == 200

  test "static assets reuse embedded gzip data when requested":
    var config = defaultFrameConfig()
    config.frameAccess = "public"
    configureServerState(config)

    let plainAsset = httpRequest(server.port, "GET", stableStaticAssetPath)
    check plainAsset.status == 200
    check plainAsset.header("content-encoding") == ""

    let gzipAsset = httpRequest(
      server.port,
      "GET",
      stableStaticAssetPath,
      headers = [("Accept-Encoding", "br, gzip;q=1.0")],
    )
    check gzipAsset.status == 200
    check gzipAsset.header("content-encoding") == "gzip"
    check gzipAsset.header("vary") == "Accept-Encoding"
    check uncompress(gzipAsset.body, dataFormat = dfGzip) == plainAsset.body

    let gzipDisabled = httpRequest(
      server.port,
      "GET",
      stableStaticAssetPath,
      headers = [("Accept-Encoding", "gzip;q=0, *;q=0")],
    )
    check gzipDisabled.status == 200
    check gzipDisabled.header("content-encoding") == ""
    check gzipDisabled.body == plainAsset.body

  test "private frames without admin auth require frame authentication for static assets":
    let config = defaultFrameConfig()
    configureServerState(config)

    let privateAsset = httpRequest(server.port, "GET", stableStaticAssetPath)
    check privateAsset.status == 401
    let privateLogo = httpRequest(server.port, "GET", stableImageAssetPath)
    check privateLogo.status == 401

    let authedPrivateAsset = httpRequest(
      server.port,
      "GET",
      stableStaticAssetPath,
      headers = [("Cookie", ACCESS_COOKIE & "=test-key")],
    )
    check authedPrivateAsset.status == 200

    let authedPrivateLogo = httpRequest(
      server.port,
      "GET",
      stableImageAssetPath,
      headers = [("Cookie", ACCESS_COOKIE & "=test-key")],
    )
    check authedPrivateLogo.status == 200

  test "pages are never sniffed, and only the viewer may be framed by another site":
    var config = defaultFrameConfig()
    config.frameAdminAuth = %*{"enabled": true, "user": "admin", "pass": "secret"}
    configureServerState(config)
    let adminLogin = httpRequest(server.port, "POST", "/api/admin/login",
      headers = [("Content-Type", "application/json")],
      body = $(%*{"username": "admin", "password": "secret"}))
    let adminCookie = adminLogin.header("set-cookie").split(";", 1)[0]
    for (path, headers) in [("/admin", @[("Cookie", adminCookie)]), ("/c?k=test-key", newSeq[(string, string)]())]:
      let page = httpRequest(server.port, "GET", path, headers = headers)
      check page.status == 200
      check page.header("content-type").startsWith("text/html")
      check page.header("x-content-type-options") == "nosniff"
      check page.header("x-frame-options") == "SAMEORIGIN"
      check page.header("content-security-policy") == "frame-ancestors 'self'"
    config.frameAdminAuth = %*{}
    configureServerState(config)
    let viewer = httpRequest(server.port, "GET", "/", headers = [("Cookie", ACCESS_COOKIE & "=test-key")])
    check viewer.status == 200
    check viewer.header("x-content-type-options") == "nosniff"
    check viewer.header("x-frame-options") == ""
    let asset = httpRequest(server.port, "GET", stableStaticAssetPath, headers = [("Cookie", ACCESS_COOKIE & "=test-key")])
    check asset.header("x-content-type-options") == "nosniff"
    let json = httpRequest(server.port, "GET", "/states?k=test-key")
    check json.header("content-type") == "application/json"
    check json.header("x-content-type-options") == "nosniff"

  test "unauthorized gated routes return 401":
    let config = defaultFrameConfig()
    configureServerState(config)

    for path in ["/static/foo.js", stableImageAssetPath, "/image", "/states", "/state", "/getUploadedScenes", "/ws",
                 "/ws/admin"]:
      let response = httpRequest(server.port, "GET", path)
      check response.status == 401

    for path in ["/event/test", "/uploadScenes", "/reload"]:
      let response = httpRequest(
        server.port,
        "POST",
        path,
        headers = [("Content-Type", "application/json")],
        body = "{}",
      )
      check response.status == 401

  test "legacy control endpoints use frame write access for scene events":
    var config = defaultFrameConfig()
    config.frameAdminAuth = %*{
      "enabled": true,
      "user": "admin",
      "pass": "secret",
    }
    configureServerState(config)

    let adminLogin = httpRequest(
      server.port,
      "POST",
      "/api/admin/login",
      headers = [("Content-Type", "application/json")],
      body = $(%*{"username": "admin", "password": "secret"}),
    )
    let adminCookie = adminLogin.header("set-cookie").split(";", 1)[0]

    let controlWithFrameKey = httpRequest(server.port, "GET", "/c?k=test-key")
    check controlWithFrameKey.status == 200

    let eventWithAdminSession = httpRequest(
      server.port,
      "POST",
      "/event/test",
      headers = [("Cookie", adminCookie), ("Content-Type", "application/json")],
      body = "{}",
    )
    check eventWithAdminSession.status == 401

    let legacyEvent = httpRequest(
      server.port,
      "POST",
      "/event/test",
      headers = [
        ("Authorization", "Bearer test-key"),
        ("Content-Type", "application/json"),
      ],
      body = $(%*{"value": 7}),
    )
    check legacyEvent.status == 200
    let (eventReceived, eventPayload) = eventChannel.tryRecv()
    check eventReceived
    check eventPayload[1] == "test"
    check eventPayload[2]["value"].getInt() == 7

    # The backend's serverApiKey bearer is at least as good as the access key
    # for a scene event (defaultFrameConfig's serverApiKey is "api").
    let backendEvent = httpRequest(
      server.port,
      "POST",
      "/event/setCurrentScene",
      headers = [
        ("Authorization", "Bearer api"),
        ("Content-Type", "application/json"),
      ],
      body = $(%*{"sceneId": "demo"}),
    )
    check backendEvent.status == 200
    let (backendReceived, backendPayload) = eventChannel.tryRecv()
    check backendReceived
    check backendPayload[1] == "setCurrentScene"

  test "the scene JSON and secret fields take an admin session or the backend, never the access key":
    # The access key is printed on the frame's QR code for whoever should
    # pick a scene and set its fields. It reads neither the scenes themselves
    # (node config, with the links and tokens typed into it) nor the value of
    # a field marked secret.
    var config = defaultFrameConfig()
    config.frameAdminAuth = %*{"enabled": true, "user": "admin", "pass": "secret"}
    configureServerState(config)
    let adminLogin = httpRequest(server.port, "POST", "/api/admin/login",
      headers = [("Content-Type", "application/json")],
      body = $(%*{"username": "admin", "password": "secret"}))
    let adminCookie = adminLogin.header("set-cookie").split(";", 1)[0]

    for headers in [@[("Authorization", "Bearer test-key")], @[("Cookie", ACCESS_COOKIE & "=test-key")]]:
      check httpRequest(server.port, "GET", "/getUploadedScenes", headers = headers).status == 401
    check httpRequest(server.port, "GET", "/getUploadedScenes?k=test-key").status == 401
    for headers in [@[("Authorization", "Bearer api")], @[("Cookie", adminCookie)]]:
      let scenes = httpRequest(server.port, "GET", "/getUploadedScenes", headers = headers)
      check scenes.status == 200
      check parseJson(scenes.body).hasKey("scenes")

    var target = "".SceneId
    for id, _ in exportedScenes:
      target = id
      break
    require target.string.len > 0
    let before = exportedScenes[target].publicStateFields
    exportedScenes[target].publicStateFields = @[
      StateField(name: "city", label: "City", fieldType: "string", value: %""),
      StateField(name: "token", label: "Token", fieldType: "string", value: %"", secret: true),
    ]
    refreshExportedScenes()
    setLastPublicSceneId(target)
    updateLastPublicState(FrameScene(id: target, state: %*{"city": "Tallinn", "token": "s3cret-value"}))

    for path in ["/states", "/state"]:
      let viaKey = httpRequest(server.port, "GET", path & "?k=test-key")
      check viaKey.status == 200
      check viaKey.body.contains("Tallinn")
      check not viaKey.body.contains("s3cret-value")
      for headers in [@[("Authorization", "Bearer api")], @[("Cookie", adminCookie)]]:
        let full = httpRequest(server.port, "GET", path, headers = headers)
        check full.status == 200
        check full.body.contains("Tallinn")
        check full.body.contains("s3cret-value")

    # The control page writes no secret into its form, and says which field
    # is one so its script sends nothing for a field left empty.
    let page = httpRequest(server.port, "GET", "/c?k=test-key")
    check page.status == 200
    check page.body.contains("Tallinn")
    check not page.body.contains("s3cret-value")
    check page.body.contains("type='password' id='token'")
    check page.body.contains("\"secret\":true")

    # `public` access is the access key with nobody asked for it.
    config.frameAccess = "public"
    configureServerState(config)
    check httpRequest(server.port, "GET", "/getUploadedScenes").status == 401
    let publicStates = httpRequest(server.port, "GET", "/states")
    check publicStates.status == 200
    check not publicStates.body.contains("s3cret-value")

    exportedScenes[target].publicStateFields = before
    refreshExportedScenes()

  test "control-plane verbs refuse the frame access key and public mode":
    # The access key is printed on the frame's QR code: it may pick a scene,
    # not replace the scene set or reboot-loop the device.
    var config = defaultFrameConfig()
    config.frameAdminAuth = %*{
      "enabled": true,
      "user": "admin",
      "pass": "secret",
    }
    configureServerState(config)

    let controlPaths = [
      "/event/reboot", "/event/restart", "/event/reload", "/event/uploadScenes", "/uploadScenes",
    ]
    let keyPresentations = [
      @[("Authorization", "Bearer test-key")],
      @[("Cookie", ACCESS_COOKIE & "=test-key")],
    ]
    for path in controlPaths:
      for presentation in keyPresentations:
        var headers = presentation
        headers.add(("Content-Type", "application/json"))
        let refused = httpRequest(server.port, "POST", path, headers = headers,
          body = $(%*{"sceneId": "demo"}))
        check refused.status == 401
      let viaQuery = httpRequest(server.port, "POST", path & "?k=test-key",
        headers = [("Content-Type", "application/json")], body = $(%*{"sceneId": "demo"}))
      check viaQuery.status == 401
    let (leaked, _) = eventChannel.tryRecv()
    check not leaked

    # public mode: scene events open, control plane still closed.
    config.frameAccess = "public"
    configureServerState(config)
    for path in controlPaths:
      let refused = httpRequest(server.port, "POST", path,
        headers = [("Content-Type", "application/json")], body = $(%*{"sceneId": "demo"}))
      check refused.status == 401
    let openEvent = httpRequest(server.port, "POST", "/event/setCurrentScene",
      headers = [("Content-Type", "application/json")], body = $(%*{"sceneId": "demo"}))
    check openEvent.status == 200
    let (publicReceived, publicPayload) = eventChannel.tryRecv()
    check publicReceived
    check publicPayload[1] == "setCurrentScene"
    let (leakedPublic, _) = eventChannel.tryRecv()
    check not leakedPublic

  test "control-plane verbs accept an admin session and the backend bearer":
    var config = defaultFrameConfig()
    config.frameAdminAuth = %*{
      "enabled": true,
      "user": "admin",
      "pass": "secret",
    }
    configureServerState(config)

    let adminLogin = httpRequest(
      server.port,
      "POST",
      "/api/admin/login",
      headers = [("Content-Type", "application/json")],
      body = $(%*{"username": "admin", "password": "secret"}),
    )
    let adminCookie = adminLogin.header("set-cookie").split(";", 1)[0]

    for credential in [("Cookie", adminCookie), ("Authorization", "Bearer api")]:
      let uploadScenes = httpRequest(
        server.port,
        "POST",
        "/uploadScenes",
        headers = [credential, ("Content-Type", "application/json")],
        body = $(%*{"sceneId": "demo"}),
      )
      check uploadScenes.status == 200
      let (uploadReceived, uploadPayload) = eventChannel.tryRecv()
      check uploadReceived
      check uploadPayload[1] == "uploadScenes"
      check uploadPayload[2]["sceneId"].getStr() == "demo"

      for event in ["reboot", "restart", "reload", "uploadScenes"]:
        let response = httpRequest(
          server.port,
          "POST",
          "/event/" & event,
          headers = [credential, ("Content-Type", "application/json")],
          body = "{}",
        )
        check response.status == 200
        let (received, payload) = eventChannel.tryRecv()
        check received
        check payload[1] == event

    # A wrong backend key is nothing.
    let wrongKey = httpRequest(
      server.port,
      "POST",
      "/uploadScenes",
      headers = [("Authorization", "Bearer ap"), ("Content-Type", "application/json")],
      body = $(%*{"sceneId": "demo"}),
    )
    check wrongKey.status == 401

  test "reload endpoint takes control access, returns 200 and 500":
    let config = defaultFrameConfig()
    configureServerState(config)

    let tempRoot = getTempDir() / "frameos-web-reload-tests"
    createDir(tempRoot)
    let configPath = tempRoot / "frame.json"
    let hadConfigEnv = existsEnv("FRAMEOS_CONFIG")
    let previousConfigEnv = if hadConfigEnv: getEnv("FRAMEOS_CONFIG") else: ""
    writeFile(configPath, """{
      "mode": "web_only",
      "serverHost": "localhost",
      "serverPort": 8989,
      "frameHost": "localhost",
      "framePort": 8787,
      "frameAccess": "private",
      "frameAccessKey": "test-key",
      "width": 800,
      "height": 480
    }""")

    try:
      putEnv("FRAMEOS_CONFIG", configPath)
      let withAccessKey = httpRequest(
        server.port,
        "POST",
        "/reload",
        headers = [
          ("Authorization", "Bearer test-key"),
          ("Content-Type", "application/json"),
        ],
        body = "{}",
      )
      check withAccessKey.status == 401
      let (leaked, _) = eventChannel.tryRecv()
      check not leaked

      let success = httpRequest(
        server.port,
        "POST",
        "/reload",
        headers = [
          ("Authorization", "Bearer api"),
          ("Content-Type", "application/json"),
        ],
        body = "{}",
      )
      check success.status == 200
      let (reloadReceived, reloadPayload) = eventChannel.tryRecv()
      check reloadReceived
      check reloadPayload[1] == "reload"

      putEnv("FRAMEOS_CONFIG", tempRoot / "missing.json")
      let failed = httpRequest(
        server.port,
        "POST",
        "/reload",
        headers = [
          ("Authorization", "Bearer api"),
          ("Content-Type", "application/json"),
        ],
        body = "{}",
      )
      check failed.status == 500
    finally:
      if hadConfigEnv:
        putEnv("FRAMEOS_CONFIG", previousConfigEnv)
      else:
        delEnv("FRAMEOS_CONFIG")

  test "wifi route reflects hotspot mode":
    let config = defaultFrameConfig()

    configureServerState(config, hotspotActive = false)
    let notHotspot = httpRequest(server.port, "GET", "/wifi")
    check notHotspot.status == 400
    check notHotspot.body.contains("Not in setup mode")

    configureServerState(config, hotspotActive = true)
    let hotspot = httpRequest(server.port, "GET", "/wifi")
    check hotspot.status == 200
    let payload = parseJson(hotspot.body)
    check payload.hasKey("networks")

  test "the open wifi scan runs once for everyone who asks":
    resetWifiScanCacheForTest()
    var scans = 0
    let scan = proc(): seq[string] {.gcsafe.} =
      {.cast(gcsafe).}:
        inc scans
        if scans == 1: @[] else: @["Home", "Neighbour"]
    # An empty answer is not kept (the first scan after the hotspot comes up).
    check cachedAvailableNetworks(scan).len == 0
    check cachedAvailableNetworks(scan) == @["Home", "Neighbour"]
    for i in 0 ..< 20:
      check cachedAvailableNetworks(scan) == @["Home", "Neighbour"]
    check scans == 2
    resetWifiScanCacheForTest()
    check cachedAvailableNetworks(scan) == @["Home", "Neighbour"]
    check scans == 3
    resetWifiScanCacheForTest()
