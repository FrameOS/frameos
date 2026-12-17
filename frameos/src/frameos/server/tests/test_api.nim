import unittest
import strutils
import times
import os
import mummy
import tables
import json
import zippy
import locks
import jsony

import ../api
import ../state
from ../../scenes import getLastPublicState, setUploadedScenePayload
import ../../types
import ../../config

proc baseConfig(assetsPath = ""): FrameConfig =
  FrameConfig(
    name: "Unit Frame",
    mode: "web_only",
    frameHost: "localhost",
    framePort: 8787,
    frameAccess: "private",
    frameAccessKey: "test-key",
    frameAdminAuth: %*{},
    httpsProxy: HttpsProxyConfig(
      enable: true,
      port: 9443,
      exposeOnlyPort: true,
      serverCert: "server-cert",
      serverKey: "server-key",
    ),
    serverHost: "localhost",
    serverPort: 8989,
    serverApiKey: "api",
    width: 800,
    height: 480,
    rotate: 0,
    flip: "",
    scalingMode: "contain",
    device: "web_only",
    metricsInterval: 60,
    assetsPath: assetsPath,
    saveAssets: %*(false),
    timeZone: "Europe/Brussels",
    timeZoneUpdates: TimeZoneUpdatesConfig(enabled: false, hour: 4, url: "https://example.test/tz.json.gz"),
    network: NetworkConfig(networkCheck: false),
    mountpoints: MountpointsConfig(enabled: true, items: @[
      MountpointConfig(enabled: true, source: "//nas/photos", target: "/mnt/photos", username: "frame", password: "secret")
    ]),
    errorBehavior: ErrorBehaviorConfig(
      mode: "silent_retry",
      retrySeconds: 30,
      silentRetrySeconds: 15,
      silentRetryForever: true,
      silentWindowMinutes: 7,
      showErrorRetrySeconds: 20,
    ),
  )


proc writeFrameJson(path: string, config: FrameConfig, extra: JsonNode = nil) =
  ## frame.json as the runtime would have loaded `config` from. The admin API
  ## describes the file (requestFrameConfig): a live config that differs from
  ## it is not a state a frame can be in, so the tests do not build one.
  var complete = FrameConfig()
  complete[] = config[]
  setConfigDefaults(complete)
  let node = parseJson(complete.toJson())
  if extra != nil:
    for key, value in extra:
      node[key] = value
  writeFile(path, $node)

suite "Server API helpers":
  test "a save that never saw the secrets keeps them (blank = unchanged)":
    # frameApiPayload masks secrets to "" without an admin session and the
    # SPA posts the whole form back; the merge must not turn that into a wipe.
    let existing = %*{
      "frameAccessKey": "access-1", "serverApiKey": "server-1",
      "frameAdminAuth": {"enabled": true, "user": "admin", "pass": "secret"},
      "network": {"wifiHotspotSsid": "FrameOS-Setup", "wifiHotspotPassword": "frame1234"},
      "agent": {"agentEnabled": false, "agentSharedSecret": "shh"},
    }
    let blanked = frontendFramePayloadToRuntimeConfig(%*{
      "frame_access_key": "", "server_api_key": "",
      "frame_admin_auth": {"enabled": true, "user": "", "pass": ""},
      "network": {"wifiHotspotSsid": "Renamed", "wifiHotspotPassword": ""},
      "agent": {"agentEnabled": true, "agentSharedSecret": ""},
      "scenes": [],
    }, existing)
    check blanked["frameAccessKey"].getStr() == "access-1"
    check blanked["serverApiKey"].getStr() == "server-1"
    check blanked["frameAdminAuth"]["user"].getStr() == "admin"
    check blanked["frameAdminAuth"]["pass"].getStr() == "secret"
    check blanked["frameAdminAuth"]["enabled"].getBool()
    check blanked["network"]["wifiHotspotSsid"].getStr() == "Renamed"
    check blanked["network"]["wifiHotspotPassword"].getStr() == "frame1234"
    check blanked["agent"]["agentEnabled"].getBool()
    check blanked["agent"]["agentSharedSecret"].getStr() == "shh"
    # The stored echo of the payload is what GET prefers for these fields:
    # it must carry the kept secrets, not the blanks.
    check blanked["frameApi"]["frame_admin_auth"]["pass"].getStr() == "secret"
    check blanked["frameApi"]["frame_admin_auth"]["user"].getStr() == "admin"
    check blanked["frameApi"]["frame_access_key"].getStr() == "access-1"
    check blanked["frameApi"]["server_api_key"].getStr() == "server-1"
    # The scenes are scenes.json(.gz)'s, never echoed into frame.json, and an
    # echo an older runtime kept goes at the next save.
    check not blanked["frameApi"].hasKey("scenes")
    let older = frontendFramePayloadToRuntimeConfig(%*{"name": "Kitchen"},
      %*{"frameApi": {"scenes": [{"id": "scene/a"}], "name": "Hall"}})
    check not older["frameApi"].hasKey("scenes")
    check older["frameApi"]["name"].getStr() == "Kitchen"

    # A real new value still replaces, and disabling still disables.
    let changed = frontendFramePayloadToRuntimeConfig(%*{
      "frame_access_key": "access-2",
      "frame_admin_auth": {"enabled": false, "user": "root", "pass": "other"},
    }, existing)
    check changed["frameAccessKey"].getStr() == "access-2"
    check changed["frameAdminAuth"]["enabled"].getBool() == false
    check changed["frameAdminAuth"]["user"].getStr() == "root"
    check changed["frameAdminAuth"]["pass"].getStr() == "other"

    # No stored secret to keep: a blank stays blank.
    let fresh = frontendFramePayloadToRuntimeConfig(%*{
      "frame_admin_auth": {"enabled": true, "user": "admin", "pass": ""},
    }, %*{})
    check fresh["frameAdminAuth"]["pass"].getStr() == ""

  test "a scheme or port typed into server_host lands in serverScheme and serverPort":
    let existing = %*{"serverHost": "10.0.0.5", "serverPort": 8989, "serverScheme": "http"}
    let typed = frontendFramePayloadToRuntimeConfig(
      %*{"server_host": "https://backend.local:8443/", "server_port": 8989, "server_scheme": "http"}, existing)
    check typed["serverHost"].getStr() == "backend.local"
    check typed["serverPort"].getInt() == 8443
    check typed["serverScheme"].getStr() == "https"
    # A bare host keeps the payload's own scheme and port.
    let bare = frontendFramePayloadToRuntimeConfig(
      %*{"server_host": "backend.local", "server_port": 9000, "server_scheme": "https"}, existing)
    check bare["serverHost"].getStr() == "backend.local"
    check bare["serverPort"].getInt() == 9000
    check bare["serverScheme"].getStr() == "https"
    # A save that does not mention the host does not touch it.
    let untouched = frontendFramePayloadToRuntimeConfig(%*{"server_port": 9000}, existing)
    check untouched["serverHost"].getStr() == "10.0.0.5"
    check untouched["serverPort"].getInt() == 9000

  test "url encoded parser decodes values":
    let parsed = parseUrlEncoded("name=Frame%20One&flag=true&empty=")
    check parsed["name"] == "Frame One"
    check parsed["flag"] == "true"
    check parsed["empty"] == ""

  test "if-modified-since handling for mummy headers":
    let referenceTime = parse("Wed, 21 Oct 2015 07:28:00 GMT", "ddd, dd MMM yyyy HH:mm:ss 'GMT'", utc())
    let referenceUnix = referenceTime.toTime().toUnix().float
    var headers: mummy.HttpHeaders
    headers["If-Modified-Since"] = "Wed, 21 Oct 2015 07:28:00 GMT"
    check shouldReturnNotModified(headers, referenceUnix)

  test "frameApiPayload reflects config active connections and scene payload fallback":
    let tempRoot = getTempDir() / "frameos-api-frame-payload"
    createDir(tempRoot)
    let configPath = tempRoot / "frame.json"
    globalFrameConfig = baseConfig(tempRoot)
    # A frame.json from before frames lost their interval still holds one:
    # read past, never reported.
    writeFrameJson(configPath, globalFrameConfig, %*{
      "interval": 42,
      "color": "#ffffff"
    })
    putEnv("FRAMEOS_CONFIG", configPath)

    let scenesGzPath = tempRoot / "scenes.json.gz"
    writeFile(scenesGzPath, compress("""[{"id":"scene/a"}]""", dataFormat = dfGzip))
    putEnv("FRAMEOS_SCENES_JSON", scenesGzPath)

    let state = initConnectionsState()
    withLock state.lock:
      state.items.add(default(WebSocket))
      state.items.add(default(WebSocket))

    let payload = frameApiPayload(state)
    check not payload.hasKey("interval")
    # A hand-built config reads back with defaults applied, like a loaded one.
    check payload{"max_http_response_bytes"}.getInt() == DefaultMaxHttpResponseBytes
    check payload{"active_connections"}.getInt() == 2
    # The active scene rides the payload so the panel marks its tile on load.
    check payload{"active_scene_id"}.getStr("") == getLastPublicState()[0].string or
      not payload.hasKey("active_scene_id")
    check payload{"scenes"}.kind == JArray
    check payload{"scenes"}.len == 1
    check payload{"frame_access_key"}.getStr() == ""
    check payload{"server_api_key"}.getStr() == ""
    check payload{"frame_admin_auth"}{"enabled"}.getBool() == false
    check payload{"https_proxy"}{"port"}.getInt() == 9443
    check payload{"https_proxy"}{"certs"}{"server"}.getStr() == ""
    check payload{"timezone"}.getStr() == "Europe/Brussels"
    check payload{"timezone_updater"}{"enabled"}.getBool() == false
    check payload{"error_behavior"}{"mode"}.getStr() == "silent_retry"
    check payload{"error_behavior"}{"silent_retry_forever"}.getBool() == true
    check payload{"mountpoints"}{"enabled"}.getBool() == true
    check payload{"mountpoints"}{"items"}[0]{"password"}.getStr() == ""

    let privilegedPayload = frameApiPayload(state, exposeSecrets = true)
    check privilegedPayload{"frame_access_key"}.getStr() == globalFrameConfig.frameAccessKey
    check privilegedPayload{"server_api_key"}.getStr() == globalFrameConfig.serverApiKey
    check privilegedPayload{"https_proxy"}{"certs"}{"server"}.getStr() == "server-cert"
    check privilegedPayload{"mountpoints"}{"items"}[0]{"password"}.getStr() == "secret"

    putEnv("FRAMEOS_SCENES_JSON", tempRoot / "invalid-scenes.json")
    writeFile(tempRoot / "invalid-scenes.json", "{not-json")
    let invalidScenesPayload = frameApiPayload(state)
    check invalidScenesPayload{"scenes"}.kind == JArray
    check invalidScenesPayload{"scenes"}.len == 0

suite "the event map a frame reports":
  test "a HyperPixel never given one runs its edge swipes and reports null":
    # device_event_map.nim: the default is what the runtime runs with, but a
    # control plane compares the frame API with what it wrote, so the map
    # frame.json does not hold reads back as null, and an empty one as [].
    let tempRoot = getTempDir() / "frameos-api-event-map"
    createDir(tempRoot)
    let configPath = tempRoot / "frame.json"
    putEnv("FRAMEOS_CONFIG", configPath)
    let state = initConnectionsState()
    let raw = %*{"name": "Unit Frame", "device": "pimoroni.hyperpixel4sq_touch",
                 "frameAccessKey": "test-key", "assetsPath": tempRoot}
    writeFile(configPath, $raw)
    globalFrameConfig = parseFrameConfig($raw)
    # Left, right, up from the bottom and down from the top.
    check globalFrameConfig.eventMap.len == 4
    check frameApiPayload(state){"event_map"}.kind == JNull

    raw["eventMap"] = %*[]
    writeFile(configPath, $raw)
    globalFrameConfig = parseFrameConfig($raw)
    check globalFrameConfig.eventMap.len == 0
    check frameApiPayload(state){"event_map"} == %*[]

suite "the scenes a frame reports to a provider (scenes_get)":
  test "uploaded scenes first, disk scenes after, an old compiled stamp sent too":
    let tempRoot = getTempDir() / "frameos-api-device-scenes"
    createDir(tempRoot)
    let scenesPath = tempRoot / "scenes.json"
    writeFile(scenesPath, $(%*[
      {"id": "clock", "name": "Clock (disk)", "settings": {"execution": "interpreted"}},
      {"id": "photos", "name": "Photos", "settings": {"execution": "interpreted"}},
      {"id": "legacy", "name": "Legacy", "settings": {"execution": "compiled"}},
      {"name": "no id"},
    ]))
    putEnv("FRAMEOS_SCENES_JSON", scenesPath)
    setUploadedScenePayload($(%*[{"id": "clock", "name": "Clock (uploaded)"}]))
    try:
      let payload = deviceScenesPayload()
      check payload{"scenes"}.len == 3
      # The uploaded copy wins an id both stores hold.
      check payload{"scenes"}[0]{"name"}.getStr() == "Clock (uploaded)"
      check payload{"scenes"}[1]{"id"}.getStr() == "photos"
      # Every scene is interpreted since 2026.12.0, whatever it was stamped.
      check payload{"scenes"}[2]{"id"}.getStr() == "legacy"
      check payload{"skipped_compiled"}.getInt() == 0
    finally:
      setUploadedScenePayload("")
      delEnv("FRAMEOS_SCENES_JSON")

suite "private-network elevation is not a bulk-savable setting":
  test "a config save cannot flip allowLocalNetworkAccess either way":
    # Both the cloud verb path and the admin page's frame save land in
    # frontendFramePayloadToRuntimeConfig. Neither may carry this field: it
    # only moves through the on-panel ceremony (frameos/local_access.nim).
    let existingOff = %*{"network": {"networkCheck": true, "allowLocalNetworkAccess": false}}
    let turnOn = %*{"network": {"networkCheck": true, "allowLocalNetworkAccess": true}}
    let elevated = frontendFramePayloadToRuntimeConfig(turnOn, existingOff)
    check elevated{"network"}{"allowLocalNetworkAccess"}.getBool() == false
    # Unrelated fields in the same object still save normally.
    check elevated{"network"}{"networkCheck"}.getBool() == true

    # And it cannot be revoked that way either, so a stale payload replayed by
    # the backend does not silently re-arm the deny mid-session.
    let existingOn = %*{"network": {"allowLocalNetworkAccess": true}}
    let turnOff = %*{"network": {"allowLocalNetworkAccess": false}}
    check frontendFramePayloadToRuntimeConfig(turnOff, existingOn){"network"}{
      "allowLocalNetworkAccess"}.getBool() == true

  test "a frame with no stored value does not gain one from a payload":
    let fresh = frontendFramePayloadToRuntimeConfig(
      %*{"network": {"allowLocalNetworkAccess": true}}, %*{})
    check not fresh{"network"}.hasKey("allowLocalNetworkAccess")

suite "no-op settings pushes are detectable":
  # The cloud's set_settings verb delivers the full allowlisted object on
  # every "push scenes & settings" click; frameApiUpdateChangesConfig is what
  # lets the hub client ack values already in effect without a config reload
  # (which re-inits the scene and re-renders the panel).
  test "an identical payload reports no change; a different one does":
    let dir = getTempDir() / "frameos-api-noop-test"
    createDir(dir)
    defer:
      removeDir(dir)
      delEnv("FRAMEOS_CONFIG")
    let configPath = dir / "frame.json"
    putEnv("FRAMEOS_CONFIG", configPath)
    # Runtime key names, exactly as frame.json stores them — note timeZone,
    # not timezone: the merge maps the API's snake_case onto these, and a
    # fixture with the wrong casing makes the merge ADD a key, which reads
    # (correctly) as a change.
    writeFile(configPath, $(%*{
      "name": "Kitchen", "rotate": 90,
      "scalingMode": "cover", "timeZone": "Europe/Brussels", "debug": false,
    }))

    check not frameApiUpdateChangesConfig(%*{
      "name": "Kitchen", "rotate": 90,
      "scaling_mode": "cover", "timezone": "Europe/Brussels", "debug": false,
    })
    check frameApiUpdateChangesConfig(%*{"name": "Hallway"})
    check frameApiUpdateChangesConfig(%*{"rotate": 180})
    # Empty and malformed payloads change nothing, by definition.
    check not frameApiUpdateChangesConfig(%*{})
    check not frameApiUpdateChangesConfig(newJNull())

  test "the probe agrees with what persistFrameApiUpdate then writes":
    # The probe runs the SAME merge as the persist — this pins that: a
    # payload the probe calls unchanged must leave the runtime-visible config
    # identical after a real persist, and vice versa. `frameApi` is excluded
    # from the comparison on both sides: it is sync bookkeeping the merge
    # rewrites on every call (a payload echo plus a fresh revision stamp),
    # which is exactly why the probe has to ignore it too.
    proc runtimeVisible(path: string): JsonNode =
      result = parseJson(readFile(path))
      if result.hasKey("frameApi"):
        result.delete("frameApi")

    let dir = getTempDir() / "frameos-api-noop-roundtrip"
    createDir(dir)
    defer:
      removeDir(dir)
      delEnv("FRAMEOS_CONFIG")
    let configPath = dir / "frame.json"
    putEnv("FRAMEOS_CONFIG", configPath)
    writeFile(configPath, $(%*{"name": "Kitchen", "rotate": 90}))

    let unchanged = %*{"name": "Kitchen", "rotate": 90}
    check not frameApiUpdateChangesConfig(unchanged)
    let before = runtimeVisible(configPath)
    persistFrameApiUpdate(unchanged)
    check runtimeVisible(configPath) == before

    let changed = %*{"rotate": 270}
    check frameApiUpdateChangesConfig(changed)
    persistFrameApiUpdate(changed)
    check runtimeVisible(configPath){"rotate"}.getInt(0) == 270
    check not frameApiUpdateChangesConfig(changed)

suite "a settings change is classified by what it takes to apply":
  # The route reads these flags (frame_api_routes.nim POST /api/frames/@id):
  # listeners are rebound before the write, restart keys restart instead of
  # reload, and the system steps go to settings_apply.nim's worker.
  test "nothing changed":
    let stored = %*{"name": "Kitchen", "framePort": 8787, "frameApi": {"frame_sync_current_revision": "rev-1"}}
    let change = classifyFrameConfigChange(stored, %*{"name": "Kitchen", "framePort": 8787,
      "frameApi": {"frame_sync_current_revision": "rev-2"}})
    check not change.any
    check not change.listeners
    check not change.restart

  test "a reload-only key":
    let change = classifyFrameConfigChange(%*{"name": "Kitchen", "rotate": 0}, %*{"name": "Hallway", "rotate": 0})
    check change.any
    check not change.listeners
    check not change.restart
    check not change.device
    check not change.timezone
    check not change.mounts

  test "the processor speed is deviceConfig.cpuMode, and a reload, not a restart":
    # cpu_mode_linux.nim applies the governor on the runner's reload. A cloud
    # push says `cpu_mode`; the form (backend and this API) says it inside
    # device_config. Both land in one place, the drivers' keys untouched.
    let stored = %*{"name": "Kitchen", "deviceConfig": {"partial": true, "vcom": -1.5}}
    let pushed = frontendFramePayloadToRuntimeConfig(%*{"cpu_mode": "performance"}, stored)
    check pushed{"deviceConfig"} == %*{"partial": true, "vcom": -1.5, "cpuMode": "performance"}
    check not pushed.hasKey("cpuMode")
    let change = classifyFrameConfigChange(stored, pushed)
    check change.any
    check not change.restart
    check not change.listeners
    let formed = frontendFramePayloadToRuntimeConfig(%*{"device_config": {"cpuMode": "battery"}}, stored)
    check formed{"deviceConfig"} == %*{"partial": true, "vcom": -1.5, "cpuMode": "battery"}
    check not classifyFrameConfigChange(stored, formed).restart
    # A driver's own key next to it still restarts.
    check classifyFrameConfigChange(stored, frontendFramePayloadToRuntimeConfig(
      %*{"cpu_mode": "battery", "device_config": {"partial": false}}, stored)).restart

  test "an experimental waveform and its options are deviceConfig's, and a restart":
    # docs/epaper-waveforms.md: the panel's driver reads both at its init. A
    # cloud push says `epaper_waveform` and `epaper_waveform_options`.
    let stored = %*{"name": "Kitchen", "deviceConfig": {"partial": true}}
    let pushed = frontendFramePayloadToRuntimeConfig(
      %*{"epaper_waveform": "fastwave", "epaper_waveform_options": "stock_every=100"}, stored)
    check pushed{"deviceConfig"} == %*{"partial": true, "epaperWaveform": "fastwave",
                                        "epaperWaveformOptions": "stock_every=100"}
    check classifyFrameConfigChange(stored, pushed).restart
    let tuned = frontendFramePayloadToRuntimeConfig(%*{"epaper_waveform_options": "stock_every=50"}, pushed)
    check tuned{"deviceConfig", "epaperWaveform"}.getStr() == "fastwave"
    check classifyFrameConfigChange(pushed, tuned).restart
    # The panel's own waveform and no options say what their absence says: a
    # plane that starts sending them restarts nothing.
    let plain = frontendFramePayloadToRuntimeConfig(
      %*{"epaper_waveform": "stock", "epaper_waveform_options": ""}, stored)
    check not classifyFrameConfigChange(stored, plain).restart
    check classifyFrameConfigChange(pushed, frontendFramePayloadToRuntimeConfig(
      %*{"epaper_waveform": "stock", "epaper_waveform_options": ""}, pushed)).restart

  test "port, bind address and every HTTPS field are listener changes":
    check classifyFrameConfigChange(%*{"framePort": 8787}, %*{"framePort": 8080}).listeners
    check classifyFrameConfigChange(%*{}, %*{"bindHost": "127.0.0.1"}).listeners
    check classifyFrameConfigChange(%*{"httpsProxy": {"enable": false}}, %*{"httpsProxy": {"enable": true}}).listeners
    check classifyFrameConfigChange(%*{"httpsProxy": {"enable": true, "port": 8443}},
      %*{"httpsProxy": {"enable": true, "port": 9443}}).listeners
    check classifyFrameConfigChange(%*{"httpsProxy": {"enable": true, "exposeOnlyPort": false}},
      %*{"httpsProxy": {"enable": true, "exposeOnlyPort": true}}).listeners
    check classifyFrameConfigChange(%*{"httpsProxy": {"serverCert": "a", "serverKey": "b"}},
      %*{"httpsProxy": {"serverCert": "c", "serverKey": "b"}}).listeners
    check not classifyFrameConfigChange(%*{"httpsProxy": {"enable": true}}, %*{"httpsProxy": {"enable": true}}).listeners

  test "the API spelling of deviceConfig is not a restart on its own":
    # A frame set up through the portal has no `deviceConfig` in frame.json,
    # so apiDeviceConfig serves the TYPED one — renaming httpUploadUrl to
    # uploadUrl and dropping the -1 "driver default" pins. The SPA posts that
    # back, and the very first save used to restart the runtime for a
    # difference that means nothing to any driver (2026-09-13 bench).
    let runtimeSpelling = %*{"deviceConfig": {
      "vcom": 0.0, "partial": false, "httpUploadUrl": "", "httpUploadHeaders": [],
      "pins": {"rst": -1, "dc": -1, "cs": -1, "busy": -1}}}
    let apiSpelling = %*{"deviceConfig": {
      "vcom": 0.0, "partial": false, "uploadUrl": "", "uploadHeaders": []}}
    let change = classifyFrameConfigChange(runtimeSpelling, apiSpelling)
    check not change.restart
    check not change.any

    # A pin someone actually chose is still a change, and still a restart.
    let withPin = %*{"deviceConfig": {
      "vcom": 0.0, "partial": false, "uploadUrl": "", "uploadHeaders": [], "pins": {"rst": 17}}}
    check classifyFrameConfigChange(runtimeSpelling, withPin).restart
    # And so is a value that differs under either spelling.
    check classifyFrameConfigChange(runtimeSpelling,
      %*{"deviceConfig": {"vcom": 0.0, "partial": true, "uploadUrl": "", "uploadHeaders": []}}).restart

  test "driver-init keys and the network block need a restart":
    for key in ["device", "deviceConfig", "gpioButtons", "palette", "width", "height", "network"]:
      let change = classifyFrameConfigChange(%*{key: "before"}, %*{key: "after"})
      check change.restart
      check change.device == (key == "device")
    check not classifyFrameConfigChange(%*{"rotate": 0}, %*{"rotate": 90}).restart

  test "time zone and mountpoints are system steps":
    let tz = classifyFrameConfigChange(%*{"timeZone": "UTC"}, %*{"timeZone": "Europe/Tallinn"})
    check tz.timezone
    check not tz.mounts
    check not tz.restart
    let mounts = classifyFrameConfigChange(%*{"mountpoints": {"enabled": false}},
      %*{"mountpoints": {"enabled": true, "items": []}})
    check mounts.mounts
    check not mounts.timezone

suite "a save that moves the frame to another backend says so":
  test "a different server host, port or scheme is a move; a key rotation is not":
    let existing = %*{"serverHost": "10.0.0.5", "serverPort": 8989, "serverApiKey": "old"}
    check backendChangeNotice(existing, %*{"serverHost": "10.0.0.5", "serverPort": 8989, "serverApiKey": "new"}) == nil
    check backendChangeNotice(existing, existing) == nil
    let moved = backendChangeNotice(existing, %*{"serverHost": "10.0.0.9", "serverPort": 8989, "serverApiKey": "new"})
    check moved != nil
    check moved["event"].getStr() == "server:changed"
    check moved["previousServer"].getStr() == "http://10.0.0.5:8989"
    check moved["server"].getStr() == "http://10.0.0.9:8989"
    check moved["message"].getStr().contains("http://10.0.0.9:8989")
    check moved["message"].getStr().contains("no longer receives its logs")
    let rePorted = backendChangeNotice(existing, %*{"serverHost": "10.0.0.5", "serverPort": 8443})
    check rePorted != nil
    check rePorted["server"].getStr() == "https://10.0.0.5:8443"

  test "a frame that had no backend moves nowhere":
    check backendChangeNotice(%*{}, %*{"serverHost": "10.0.0.9", "serverPort": 8989}) == nil
    check backendChangeNotice(%*{"serverHost": "", "serverPort": 8989}, %*{"serverHost": "10.0.0.9", "serverPort": 8989}) == nil

  test "clearing the address detaches, and the backend being left is told":
    # The disconnect used to be the one move that said nothing: the backend
    # kept the frame, stopped hearing from it, and offered a frame.json merge
    # for its own address instead (2026-09-13 bench).
    let detached = backendChangeNotice(%*{"serverHost": "10.0.0.5", "serverPort": 8989},
      %*{"serverHost": "", "serverPort": 0})
    check detached != nil
    check detached["event"].getStr() == "server:detached"
    check detached["previousServer"].getStr() == "http://10.0.0.5:8989"
    check detached["server"].getStr() == ""
    check detached["message"].getStr().contains("no longer managed by any server")
    check detached["message"].getStr().contains("http://10.0.0.5:8989")

  test "the notice cannot be delivered without an address, and a dead one does not throw":
    check notifyPreviousBackend(%*{}, %*{"event": "server:changed"}) == 0
    # 127.0.0.1:9 — discard port, nothing listens: the bounded client fails
    # fast and the save goes on.
    check notifyPreviousBackend(%*{"serverHost": "127.0.0.1", "serverPort": 9, "serverApiKey": "k"},
      %*{"event": "server:changed"}) == 0

suite "the frame payload round-trips what the device stores":
  test "device_config is patched, never replaced, and read back verbatim":
    let tempRoot = getTempDir() / "frameos-api-device-config"
    createDir(tempRoot)
    let configPath = tempRoot / "frame.json"
    writeFile(configPath, """{
      "deviceConfig": {"vcom": -1.5, "pins": {"rst": 17, "cs2": 2}, "renderMode": "local", "uploadUrl": "http://up"},
      "palette": {"name": "Spectra", "colors": ["#ffffff", "#000000"], "colorNames": ["white", "black"]}
    }""")
    putEnv("FRAMEOS_CONFIG", configPath)
    globalFrameConfig = baseConfig(tempRoot)
    let state = initConnectionsState()

    # A form that only knows the partial-refresh keys must not wipe the wiring.
    let merged = frontendFramePayloadToRuntimeConfig(
      %*{"device_config": {"partial": true, "partialMaxAreaPercent": 20, "uploadUrl": nil}},
      parseJson(readFile(configPath)))
    check merged["deviceConfig"]{"partial"}.getBool() == true
    check merged["deviceConfig"]{"partialMaxAreaPercent"}.getInt() == 20
    check merged["deviceConfig"]{"pins"}{"rst"}.getInt() == 17
    check merged["deviceConfig"]{"pins"}{"cs2"}.getInt() == 2
    check merged["deviceConfig"]{"renderMode"}.getStr() == "local"
    check merged["deviceConfig"]{"vcom"}.getFloat() == -1.5
    check not merged["deviceConfig"].hasKey("uploadUrl") # null deletes

    let payload = frameApiPayload(state, exposeSecrets = true)
    check payload{"device_config"}{"pins"}{"cs2"}.getInt() == 2
    check payload{"device_config"}{"renderMode"}.getStr() == "local"
    check payload{"palette"}{"colors"}[0].getStr() == "#ffffff"
    check payload{"palette"}{"colorNames"}[1].getStr() == "black"
    check not payload.hasKey("settings")

  test "the typed fallback hides driver-default pins and speaks the API's upload keys":
    let tempRoot = getTempDir() / "frameos-api-typed-device-config"
    createDir(tempRoot)
    let configPath = tempRoot / "frame.json"
    putEnv("FRAMEOS_CONFIG", configPath)
    var config = baseConfig(tempRoot)
    setConfigDefaults(config)
    config.deviceConfig.pins.rst = 5
    config.deviceConfig.httpUploadUrl = "http://upload.local"
    config.palette = PaletteConfig(colors: @[(255, 0, 0)])
    config.controlCode.enabled = true
    globalFrameConfig = config
    # A frame.json that does not exist yet: the typed view is all there is.
    removeFile(configPath)
    let payload = frameApiPayload(initConnectionsState(), exposeSecrets = true)
    check payload{"device_config"}{"pins"} == %*{"rst": 5}
    check payload{"device_config"}{"uploadUrl"}.getStr() == "http://upload.local"
    check not payload{"device_config"}.hasKey("httpUploadUrl")
    check payload{"palette"}{"colors"}[0].getStr() == "#FF0000"
    check payload{"control_code"}{"enabled"}.getBool() == true
    check payload{"control_code"}{"qrCodeColor"}.getStr() == "#000000"
    check payload{"timezone_updater"}{"url"}.getStr() == "https://example.test/tz.json.gz"
    check payload{"schedule"}{"events"}.kind == JArray
    check payload{"gpio_buttons"}.kind == JArray

  test "hotspot and agent secrets stay off the unprivileged payload":
    let tempRoot = getTempDir() / "frameos-api-secrets"
    createDir(tempRoot)
    putEnv("FRAMEOS_CONFIG", tempRoot / "frame.json")
    var config = baseConfig(tempRoot)
    setConfigDefaults(config)
    config.network.wifiHotspotSsid = "FrameOS-Setup"
    config.network.wifiHotspotPassword = "hotspot-secret"
    config.agent = AgentConfig(agentEnabled: true, agentSharedSecret: "agent-secret")
    globalFrameConfig = config
    writeFrameJson(tempRoot / "frame.json", config)
    let state = initConnectionsState()
    let public = frameApiPayload(state)
    check public{"network"}{"wifiHotspotPassword"}.getStr() == ""
    check public{"network"}{"wifiHotspotSsid"}.getStr() == "FrameOS-Setup"
    check public{"agent"}{"agentSharedSecret"}.getStr() == ""
    check public{"agent"}{"agentEnabled"}.getBool() == true
    let privileged = frameApiPayload(state, exposeSecrets = true)
    check privileged{"network"}{"wifiHotspotPassword"}.getStr() == "hotspot-secret"
    check privileged{"agent"}{"agentSharedSecret"}.getStr() == "agent-secret"

  test "service settings never ride the frame payload, masked or not":
    # `settings` (OpenAI / Immich / Home Assistant keys) is in frameApiKeyMap
    # so the SPA form round-trips it on POST, but the GET payload drops it on
    # BOTH branches: a masked payload that carried it would hand every
    # service key to whoever holds only the frame access key. /api/settings
    # is the admin-only reader.
    let tempRoot = getTempDir() / "frameos-api-settings-off-payload"
    createDir(tempRoot)
    writeFile(tempRoot / "frame.json", $(%*{
      "settings": {"openAI": {"apiKey": "sk-stored-openai"}},
      "frameApi": {"settings": {"immich": {"apiKey": "immich-echoed"}}},
    }))
    putEnv("FRAMEOS_CONFIG", tempRoot / "frame.json")
    var config = baseConfig(tempRoot)
    setConfigDefaults(config)
    config.settings = %*{"openAI": {"apiKey": "sk-live-openai"}, "homeAssistant": {"accessToken": "ha-token"}}
    globalFrameConfig = config
    let state = initConnectionsState()
    for exposeSecrets in [false, true]:
      let payload = frameApiPayload(state, exposeSecrets = exposeSecrets)
      check not payload.hasKey("settings")
      let serialized = $payload
      check "sk-live-openai" notin serialized
      check "sk-stored-openai" notin serialized
      check "immich-echoed" notin serialized
      check "ha-token" notin serialized
