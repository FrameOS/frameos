## Enrollment behavior tests: a tiny mummy server plays the provider so no
## real network is involved. The test chdirs into a temp dir so the relative
## ./state/cloud_link.json paths stay isolated from the repo checkout.

import std/[json, locks, net, os, strutils, times, unittest]
from frameos/utils/system import setSystemHostnameForTest
import mummy
import mummy/routers

import ../enrollment
import ../identity
import ../link_state
import ../../types

const TestPort = 19461

let workDir = getTempDir() / ("frameos-test-enrollment-" & $(epochTime().int64) & "-" & $getCurrentProcessId())
createDir(workDir)
setCurrentDir(workDir)
putEnv("FRAMEOS_CLOUD_DEVICE_KEY_PATH", workDir / "cloud_device_key")
putEnv("FRAMEOS_CLOUD_ENROLL_PENDING_PATH", workDir / "cloud_enroll_pending.json")

# ---------------------------------------------------------------------------
# Provider stub
# ---------------------------------------------------------------------------

var stubLock: Lock
initLock(stubLock)
var receivedBodies: seq[JsonNode]
var receivedAuthHeaders: seq[string]
var nextResponseCode = 200
var nextResponseBody = ""

proc setStubResponse(code: int, body: JsonNode) =
  withLock stubLock:
    nextResponseCode = code
    nextResponseBody = $body
    receivedBodies = @[]
    receivedAuthHeaders = @[]

proc recordedRequests(): (seq[JsonNode], seq[string]) =
  withLock stubLock:
    result = (receivedBodies, receivedAuthHeaders)

var router: Router
router.post("/api/frames/enroll", proc(request: Request) {.gcsafe.} =
  {.gcsafe.}:
    var code = 200
    var body = ""
    withLock stubLock:
      try:
        receivedBodies.add(parseJson(request.body))
      except CatchableError:
        receivedBodies.add(%*{})
      var auth = ""
      for (name, value) in request.headers:
        if cmpIgnoreCase(name, "authorization") == 0:
          auth = value
      receivedAuthHeaders.add(auth)
      code = nextResponseCode
      body = nextResponseBody
    var headers: mummy.HttpHeaders
    headers["Content-Type"] = "application/json"
    request.respond(code, headers, body)
)

var server = newServer(router.toHandler(), workerThreads = 1)
var serverThread: Thread[(mummy.Server, Port)]
proc serveStub(args: (mummy.Server, Port)) {.thread.} =
  try:
    args[0].serve(args[1], "127.0.0.1")
  except CatchableError:
    discard
createThread(serverThread, serveStub, (server, Port(TestPort)))
sleep(200)

let providerUrl = "http://127.0.0.1:" & $TestPort

proc standaloneConfig(): FrameConfig =
  FrameConfig(name: "Test frame", mode: "buildroot", device: "web_only",
              width: 800, height: 480, serverHost: "")

proc linkState(): JsonNode =
  withLock cloudLinkLock:
    result = loadCloudLinkState()

proc clearLinkState() =
  withLock cloudLinkLock:
    if fileExists(CLOUD_LINK_STATE_PATH):
      removeFile(CLOUD_LINK_STATE_PATH)

suite "cloud enrollment":
  test "claim-token enrollment stores a managed link":
    clearLinkState()
    setStubResponse(200, %*{
      "access_token": "frame-token-1",
      "token_type": "Bearer",
      "scope": "frame:managed telemetry:logs",
      "frame_id": "frame-abc",
      "status": "pending",
      "ws_path": "/api/frames/ws",
    })
    let outcome = enrollManagedFrame(providerUrl, "FRCT-test-1", "", "Kitchen", standaloneConfig())
    check outcome.ok
    let (bodies, authHeaders) = recordedRequests()
    check bodies.len == 1
    check bodies[0]{"claim_token"}.getStr("") == "FRCT-test-1"
    check bodies[0]{"name"}.getStr("") == "Kitchen"
    check bodies[0]{"public_key"}.getStr("").len > 0
    check bodies[0]{"hardware"}{"platform"}.getStr("") == "buildroot"
    check bodies[0]{"hardware"}{"width"}.getInt(0) == 800
    check authHeaders[0] == ""
    let state = linkState()
    check state{"mode"}.getStr("") == "managed"
    check state{"status"}.getStr("") == "connected"
    check state{"access_token"}.getStr("") == "frame-token-1"
    check state{"frame_id"}.getStr("") == "frame-abc"
    check state{"ws_path"}.getStr("") == "/api/frames/ws"
    check state{"scope"}.getStr("") == "frame:managed telemetry:logs"
    check isManagedLink(state)
    check hasDeviceKeypair()
    # The persisted state file is 0600.
    when not defined(windows):
      let permissions = getFilePermissions(CLOUD_LINK_STATE_PATH)
      for other in [fpGroupRead, fpOthersRead]:
        check other notin permissions

  test "a ws_url that holds is kept, and any other is dropped":
    # docs/cloud-frames.md "Enrollment": the device dials `ws_url` in place of
    # `{cloud_url}{ws_path}`, and ignores a value that fails the transport
    # rule. Until 2026.12.10 the runtime ignored them all.
    clearLinkState()
    setStubResponse(200, %*{"access_token": "t", "frame_id": "f", "ws_path": "/api/frames/ws",
                            "ws_url": "wss://hub.example.com/api/frames/ws"})
    check enrollManagedFrame(providerUrl, "FRCT-ws-1", "", "Kitchen", standaloneConfig()).ok
    check linkState(){"ws_url"}.getStr("") == "wss://hub.example.com/api/frames/ws"
    check linkState(){"ws_path"}.getStr("") == "/api/frames/ws"

    # Plain ws to the open internet: ignored, and the one kept before goes.
    setStubResponse(200, %*{"access_token": "t", "frame_id": "f", "ws_path": "/api/frames/ws",
                            "ws_url": "ws://hub.example.com/api/frames/ws"})
    check enrollManagedFrame(providerUrl, "FRCT-ws-2", "", "Kitchen", standaloneConfig()).ok
    check not linkState().hasKey("ws_url")
    check linkState(){"mode"}.getStr("") == "managed"

    # None in the answer: the ws_path flow, as before.
    setStubResponse(200, %*{"access_token": "t", "frame_id": "f", "ws_path": "/api/frames/ws"})
    check enrollManagedFrame(providerUrl, "FRCT-ws-3", "", "Kitchen", standaloneConfig()).ok
    check not linkState().hasKey("ws_url")

  test "enrollment is refused while a backend manages this frame":
    clearLinkState()
    setStubResponse(200, %*{"access_token": "x", "frame_id": "y"})
    var config = standaloneConfig()
    config.serverHost = "backend.example.com"
    let outcome = enrollManagedFrame(providerUrl, "FRCT-test-2", "", "", config)
    check not outcome.ok
    check outcome.status == 409
    check outcome.error == "backend_managed"
    check not outcome.retryable
    # Never even talked to the provider.
    check recordedRequests()[0].len == 0
    check not isManagedLink(linkState())

  test "a loopback serverHost is a placeholder, not a control plane":
    # Generic release SD images shipped frame.json with serverHost
    # "localhost"; treating that as a real backend rejected every boot
    # enrollment as backend_managed and shredded the claim token.
    for host in ["localhost", "127.0.0.1", "::1", "[::1]", " Localhost ", ""]:
      var config = standaloneConfig()
      config.serverHost = host
      check not otherControlPlaneActive(config)
    var config = standaloneConfig()
    config.serverHost = "backend.example.com"
    check otherControlPlaneActive(config)

  test "claim-token enrollment succeeds despite the localhost placeholder":
    clearLinkState()
    setStubResponse(200, %*{
      "access_token": "frame-token-lo",
      "scope": "frame:managed",
      "frame_id": "frame-lo",
      "ws_path": "/api/frames/ws",
    })
    var config = standaloneConfig()
    config.serverHost = "localhost"
    let outcome = enrollManagedFrame(providerUrl, "FRCT-test-lo", "", "", config)
    check outcome.ok
    check isManagedLink(linkState())

  test "writePendingEnrollment queues a claim token for the hub thread":
    discard clearPendingEnrollment()
    check not writePendingEnrollment("   ", "https://cloud.frameos.net", "")
    check loadPendingEnrollment() == nil
    check writePendingEnrollment(" FRCT-portal-1 ", "", "Kitchen frame")
    let pending = loadPendingEnrollment()
    check pending != nil
    check pending{"claim_token"}.getStr("") == "FRCT-portal-1"
    check pending{"provider_url"}.getStr("") == DEFAULT_CLOUD_PROVIDER_URL
    check pending{"name"}.getStr("") == "Kitchen frame"
    when not defined(windows):
      let permissions = getFilePermissions(pendingEnrollmentPath())
      for other in [fpGroupRead, fpOthersRead]:
        check other notin permissions
    discard clearPendingEnrollment()

  test "enrollment nudge is a one-shot flag":
    check not takeEnrollmentNudge()
    requestEnrollmentNudge()
    check takeEnrollmentNudge()
    check not takeEnrollmentNudge()

  test "provider rejection is surfaced and not retryable":
    clearLinkState()
    setStubResponse(400, %*{"error": "invalid_claim_token"})
    let outcome = enrollManagedFrame(providerUrl, "FRCT-dead", "", "", standaloneConfig())
    check not outcome.ok
    check outcome.status == 400
    check outcome.error == "invalid_claim_token"
    check not outcome.retryable
    check not isManagedLink(linkState())

  test "5xx and network errors are retryable":
    clearLinkState()
    setStubResponse(503, %*{"error": "overloaded"})
    check enrollManagedFrame(providerUrl, "FRCT-x", "", "", standaloneConfig()).retryable
    let dead = enrollManagedFrame("http://127.0.0.1:1", "FRCT-x", "", "", standaloneConfig())
    check not dead.ok
    check dead.retryable

  test "a full account leaves the claim token good, and the frame asks again":
    # docs/cloud-frames.md "Enrollment": a use is spent only when a frame is
    # made, so the same token works once the owner has made room. One rule for
    # both hosts (fos_cloud_enroll_answer): until 2026.12.10 a 403 here dropped
    # the card's claim for good.
    clearLinkState()
    for (code, error) in [(403, "frame_quota_exceeded"), (403, "cloud_rendered_frame_quota_exceeded"),
                          (429, "rate_limited"), (409, "conflict")]:
      setStubResponse(code, %*{"error": error})
      let outcome = enrollManagedFrame(providerUrl, "FRCT-quota", "", "", standaloneConfig())
      check not outcome.ok
      check outcome.status == code
      check outcome.error == error
      check outcome.retryable
    setStubResponse(403, %*{"error": "frame_quota_exceeded"})
    writeFile(pendingEnrollmentPath(), $(%*{
      "claim_token": "FRCT-boot-quota",
      "provider_url": providerUrl,
    }))
    let (resolved, attempted, outcome, _) = processPendingCloudEnrollment(standaloneConfig())
    check attempted and not resolved and outcome.retryable
    check fileExists(pendingEnrollmentPath())
    discard clearPendingEnrollment()

  test "a link token the provider refuses is refused for good":
    # The device flow's bearer: 401 invalid, 403 scope, 409 another key. Only
    # a rate limit and a server in trouble are worth asking again.
    clearLinkState()
    for (code, again) in [(400, false), (401, false), (403, false), (409, false), (429, true), (503, true)]:
      setStubResponse(code, %*{"error": "no"})
      let outcome = enrollManagedFrame(providerUrl, "", "bearer-token-1", "", standaloneConfig())
      check not outcome.ok
      check outcome.retryable == again

  test "pending boot enrollment file is consumed on success":
    clearLinkState()
    setStubResponse(200, %*{
      "access_token": "frame-token-2",
      "scope": "frame:managed",
      "frame_id": "frame-boot",
      "ws_path": "/api/frames/ws",
    })
    writeFile(pendingEnrollmentPath(), $(%*{
      "claim_token": "FRCT-boot-1",
      "provider_url": providerUrl,
      "name": "Boot frame",
      "time_zone": "Europe/Brussels",
    }))
    let (resolved, attempted, outcome, personalization) = processPendingCloudEnrollment(standaloneConfig())
    check resolved and attempted and outcome.ok
    check not fileExists(pendingEnrollmentPath())
    # What the hub thread writes into frame.json, in the admin API's spelling.
    check personalization == %*{"name": "Boot frame", "timezone": "Europe/Brussels"}
    check pendingPersonalization(%*{"claim_token": "x"}) == %*{}
    check pendingPersonalization(%*{"name": "  ", "time_zone": "UTC"}) == %*{"timezone": "UTC"}
    # The zone is joined onto /usr/share/zoneinfo for /etc/localtime, so only
    # an IANA zone name survives; a traversal is dropped, not applied.
    check pendingPersonalization(%*{"time_zone": "../../etc/shadow"}) == %*{}
    check pendingPersonalization(%*{"time_zone": "Europe//Berlin"}) == %*{}
    let state = linkState()
    check state{"mode"}.getStr("") == "managed"
    check state{"frame_id"}.getStr("") == "frame-boot"
    let (bodies, _) = recordedRequests()
    check bodies[0]{"name"}.getStr("") == "Boot frame"

  test "a claim-token enrollment records where the admin page lives":
    # The provider pins the cloud sign-in redirect to the linked client's
    # local_origin and refuses without one, so a boot-time enrollment (no
    # browser in the loop) reports the address the device knows itself by.
    var config = standaloneConfig()
    config.frameHost = "kitchen.local"
    config.framePort = 8787
    check deviceLocalOrigin(config) == "http://kitchen.local:8787"
    config.framePort = 80
    check deviceLocalOrigin(config) == "http://kitchen.local"
    config.httpsProxy = HttpsProxyConfig(enable: true)
    config.framePort = 443
    check deviceLocalOrigin(config) == "https://kitchen.local"
    config.httpsProxy = nil
    config.framePort = 8787
    # The image placeholder is no address at all; the OS hostname stands in.
    config.frameHost = "localhost"
    setSystemHostnameForTest("hallway")
    check deviceLocalOrigin(config) == "http://hallway.local:8787"
    setSystemHostnameForTest("")
    check deviceLocalOrigin(nil) == ""

    clearLinkState()
    setStubResponse(200, %*{
      "access_token": "frame-token-origin",
      "scope": "frame:managed",
      "frame_id": "frame-origin",
      "ws_path": "/api/frames/ws",
    })
    writeFile(pendingEnrollmentPath(), $(%*{
      "claim_token": "FRCT-boot-origin",
      "provider_url": providerUrl,
    }))
    config.frameHost = "kitchen.local"
    let (resolved, _, outcome, _) = processPendingCloudEnrollment(config)
    check resolved and outcome.ok
    let (bodies, _) = recordedRequests()
    check bodies[0]{"local_origin"}.getStr("") == "http://kitchen.local:8787"
    check linkState(){"local_origin"}.getStr("") == "http://kitchen.local:8787"
    # An explicit origin (the browser that pasted the token) wins.
    clearLinkState()
    setStubResponse(200, %*{"access_token": "t", "frame_id": "f", "ws_path": "/api/frames/ws"})
    check enrollManagedFrame(providerUrl, "FRCT-browser", "", "", config,
                             localOrigin = "http://10.0.0.7:8787").ok
    check recordedRequests()[0][0]{"local_origin"}.getStr("") == "http://10.0.0.7:8787"
    check linkState(){"local_origin"}.getStr("") == "http://10.0.0.7:8787"

  test "pending enrollment with a dead token is dropped, not retried":
    clearLinkState()
    setStubResponse(400, %*{"error": "invalid_claim_token"})
    writeFile(pendingEnrollmentPath(), $(%*{
      "claim_token": "FRCT-boot-dead",
      "provider_url": providerUrl,
    }))
    let (resolved, attempted, outcome, _) = processPendingCloudEnrollment(standaloneConfig())
    check resolved and attempted and not outcome.ok
    check not fileExists(pendingEnrollmentPath())
    check not isManagedLink(linkState())

  test "pending enrollment retries on network errors until expiry":
    clearLinkState()
    writeFile(pendingEnrollmentPath(), $(%*{
      "claim_token": "FRCT-boot-retry",
      "provider_url": "http://127.0.0.1:1",
    }))
    let (resolved, attempted, outcome, _) = processPendingCloudEnrollment(standaloneConfig())
    check attempted and not resolved and outcome.retryable
    check fileExists(pendingEnrollmentPath())
    # The first attempt stamps a default expiry into the pending file.
    let pending = parseJson(readFile(pendingEnrollmentPath()))
    check pending{"expires_epoch"}.getInt(0) > int(epochTime())
    # An expired pending file resolves without another provider call.
    pending["expires_epoch"] = %(int(epochTime()) - 10)
    writeFile(pendingEnrollmentPath(), $pending)
    let (resolvedAfter, attemptedAfter, outcomeAfter, _) = processPendingCloudEnrollment(standaloneConfig())
    check resolvedAfter and not attemptedAfter
    check outcomeAfter.error == "claim_token_expired"
    check not fileExists(pendingEnrollmentPath())

  test "a pre-NTP expiry stamp is discarded, not treated as expired":
    # A Pi Zero has no RTC: the hub thread's first pass stamped
    # "now + 24h" while the clock still read 2025, NTP then jumped the
    # clock forward, and the next pass deleted the pending enrollment as
    # expired — no request ever left the frame. The bogus stamp must be
    # discarded and the enrollment must still go through.
    clearLinkState()
    setStubResponse(200, %*{
      "access_token": "frame-token-ntp",
      "scope": "frame:managed",
      "frame_id": "frame-ntp",
      "ws_path": "/api/frames/ws",
    })
    writeFile(pendingEnrollmentPath(), $(%*{
      "claim_token": "FRCT-boot-ntp",
      "provider_url": providerUrl,
      # What a pre-NTP clock stamps: far in the past relative to real time,
      # below the sanity epoch.
      "expires_epoch": PENDING_ENROLL_CLOCK_SANITY_EPOCH - 1000,
    }))
    let (resolved, attempted, outcome, _) = processPendingCloudEnrollment(standaloneConfig())
    check resolved and attempted and outcome.ok
    check not fileExists(pendingEnrollmentPath())
    check linkState(){"frame_id"}.getStr("") == "frame-ntp"

  test "device-flow bearer enrollment upgrades an existing link":
    clearLinkState()
    withLock cloudLinkLock:
      let state = loadCloudLinkState()
      state["provider_url"] = %providerUrl
      state["status"] = %"connected"
      state["access_token"] = %"bearer-token-1"
      state["scope"] = %"frame:link frame:managed"
      saveCloudLinkState(state)
    setStubResponse(200, %*{"frame_id": "frame-flow-b", "ws_path": "/api/frames/ws",
                            "scope": "frame:managed telemetry:metrics"})
    let outcome = enrollManagedFrame(providerUrl, "", "bearer-token-1", "", standaloneConfig())
    check outcome.ok
    let (bodies, authHeaders) = recordedRequests()
    check bodies.len == 1
    check not bodies[0].hasKey("claim_token")
    check bodies[0]{"public_key"}.getStr("").len > 0
    check authHeaders[0] == "Bearer bearer-token-1"
    let state = linkState()
    check state{"mode"}.getStr("") == "managed"
    check state{"frame_id"}.getStr("") == "frame-flow-b"
    # The device-flow token stays; flow B never mints a new one.
    check state{"access_token"}.getStr("") == "bearer-token-1"
    # The enroll response's scope is merged in, not substituted.
    check state{"scope"}.getStr("") == "frame:link frame:managed telemetry:metrics"

  test "flow B keeps every scope the device-flow grant already carried":
    clearLinkState()
    withLock cloudLinkLock:
      let state = loadCloudLinkState()
      state["provider_url"] = %providerUrl
      state["status"] = %"connected"
      state["access_token"] = %"bearer-token-2"
      state["scope"] = %"frame:link frame:managed auth:login telemetry:logs"
      saveCloudLinkState(state)
    # The enroll endpoint always answers with just the managed scope.
    setStubResponse(200, %*{"frame_id": "frame-flow-b2", "ws_path": "/api/frames/ws",
                            "scope": "frame:managed"})
    check enrollManagedFrame(providerUrl, "", "bearer-token-2", "", standaloneConfig()).ok
    let scopes = linkScopes(linkState())
    for scope in ["frame:link", "frame:managed", "auth:login", "telemetry:logs"]:
      check scope in scopes
    # Merged, not duplicated.
    check scopes.len == 4

  test "the pending enrollment file is shredded, not just unlinked":
    clearLinkState()
    setStubResponse(200, %*{
      "access_token": "frame-token-3",
      "scope": "frame:managed",
      "frame_id": "frame-shred",
      "ws_path": "/api/frames/ws",
    })
    let path = pendingEnrollmentPath()
    writeFile(path, $(%*{"claim_token": "FRCT-secret-shred", "provider_url": providerUrl}))
    # Keep the inode alive so we can read what was left behind on disk.
    let copyPath = path & ".hardlink"
    createHardlink(path, copyPath)
    let (resolved, _, outcome, _) = processPendingCloudEnrollment(standaloneConfig())
    check resolved and outcome.ok
    check not fileExists(path)
    check "FRCT-secret-shred" notin readFile(copyPath)
    removeFile(copyPath)

  test "disconnect-style reset clears the managed fields":
    let before = linkState()
    check before{"mode"}.getStr("") == "managed"
    withLock cloudLinkLock:
      let state = loadCloudLinkState()
      resetLinkState(state)
      saveCloudLinkState(state)
    let state = linkState()
    check state{"status"}.getStr("") == "disconnected"
    for key in ["mode", "frame_id", "ws_path", "access_token", "scenes_checksum"]:
      check not state.hasKey(key)

suite "board detection":
  # /proc/device-tree/compatible is NUL-separated, and every entry after the
  # board's own name is a fallback the kernel matches on.
  test "BCM2712 is the Pi 5 image, on either architecture":
    check boardForCompatible("raspberrypi,5-model-b\0brcm,bcm2712", "arm64") ==
      "raspberry-pi-5"
    check boardForCompatible("raspberrypi,5-compute-module\0brcm,bcm2712", "arm") ==
      "raspberry-pi-5"

  test "every other Pi is told apart by the architecture it was built for":
    check boardForCompatible("raspberrypi,3-model-b\0brcm,bcm2837", "arm64") ==
      "raspberry-pi-64"
    check boardForCompatible("raspberrypi,model-zero-w\0brcm,bcm2835", "arm") ==
      "raspberry-pi-32"

  test "a board with no published image reports nothing rather than a guess":
    check boardForCompatible("luckfox,pico\0rockchip,rv1103", "arm") == ""
    check boardForCompatible("", "arm64") == ""
    # A Pi on an architecture FrameOS publishes no image for is still unknown.
    check boardForCompatible("raspberrypi,2-model-b\0brcm,bcm2836", "i386") == ""

  test "detectBoard is silent when the device tree is not there":
    # The test host is not a Pi; the point is that it answers rather than
    # raising, because it runs inside the enrollment payload.
    check detectBoard() == "" or detectBoard().startsWith("raspberry-pi-")

suite "hardware payload":
  test "reports the button map the runtime binds, pin and label only":
    # A provider shows what the frame runs with before it ever pushed a
    # list; the role is the provider's to set, so it never travels back.
    let config = FrameConfig(mode: "buildroot", device: "pimoroni.inky_impression_13",
      gpioButtons: @[GPIOButton(pin: 5, label: "A", role: "primary"), GPIOButton(pin: 6, label: "B")])
    let payload = hardwarePayload(config)
    check payload["device"].getStr == "pimoroni.inky_impression_13"
    check payload["gpioButtons"] == %*[{"pin": 5, "label": "A"}, {"pin": 6, "label": "B"}]
    # No buttons is an empty list, so the provider can tell "none" from
    # "firmware too old to say".
    check hardwarePayload(FrameConfig(mode: "buildroot", device: "web_only"))["gpioButtons"] == %*[]
    check hardwarePayload(nil)["gpioButtons"] == %*[]

# No server.close(): it segfaults in mummy's shutdown path *after* the suite
# has passed, turning a green run into exit code 1. It reproduces on demand —
# adding close() to test_hub_session.nim (which never had one and never failed)
# crashes it the same way every time. The stub server dies with the process,
# which is all this test needs.
removeDir(workDir)

suite "frame display name":
  test "the image placeholder yields to the hostname first boot gave the card":
    setSystemHostnameForTest("uus2w")
    try:
      check frameDisplayName(FrameConfig(name: "FrameOS Setup")) == "uus2w"
      check frameDisplayName(FrameConfig(name: "")) == "uus2w"
      check frameDisplayName(nil) == "uus2w"
      check frameDisplayName(FrameConfig(name: "Kitchen")) == "Kitchen"
    finally:
      setSystemHostnameForTest("")
