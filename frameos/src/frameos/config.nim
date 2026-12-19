## frame.json → FrameConfig.
##
## The file is jsony-parsed straight into the typed config: field names ARE
## the JSON keys (camelCase, as the backend's get_frame_json and the SPA's
## on-device save both write them). What used to be a hand-written getter per
## field now lives in three kinds of hooks:
##
## - `newHook`  — the defaults an absent key or an absent object leaves behind
## - `renameHook` — the few keys whose JSON spelling differs from the field
## - `postHook` — clamps and trims that need the whole object first
##
## plus lenient scalar hooks: frame.json is written by several hands (the
## backend, the SPA form posting straight to the device, the cloud, a person
## with an editor), and a number sometimes arrives quoted, an integer as a
## float, a boolean as "true". Those parse; a value that cannot be read leaves
## the field at its default instead of refusing to boot the frame — the same
## posture the old `getStr(default)` accessors had. Only malformed JSON is
## fatal.
##
## The lenient hooks are exported because jsony resolves hooks at the
## instantiation site: a module that parses one of these config types itself
## needs to see them. Nothing else in the runtime should parse a config type
## from JSON — go through parseFrameConfig / loadConfig.

import json, jsony, pixie, os, strutils, parseutils, locks
import std/atomics
import zippy
from frameos/cpu_governor import normalizeCpuMode
from frameos/epaper_waveforms import normalizeEpaperWaveform
import frameos/device_event_map
import frameos/hal/files
import frameos/hotspot_credentials
import frameos/local_access
import frameos/types
import frameos/utils/font
import frameos/utils/image
import lib/tz

export jsony.fromJson

const
  DefaultTimeZoneUpdatesUrl* = "https://tz.frameos.net/tzdata.json.gz"
  DefaultAssetsPath* = "/srv/assets"
  ## Where a NEW assets folder may be: scenes and the asset routes write
  ## there, so it must never be, or contain, the runtime's own files
  ## (state/local_access.json, the release, frame.json). Enforced where a
  ## value is written (server/routes/frame_api_routes.nim, the backend, the
  ## form), not when frame.json is read: a folder stored before the rule
  ## keeps working.
  AssetsPathRoots* = ["/srv/assets", "/mnt", "/media"]
  AssetsPathRule* = "The assets path must be /srv/assets, /mnt or /media, or a folder inside one of them."

# ---------------------------------------------------------------------------
# Lenient scalars
# ---------------------------------------------------------------------------

proc numberToken(s: string, i: var int): string =
  ## The run of number-ish characters at `i` (empty for anything else).
  var j = i
  while j < s.len and s[j] in {'0'..'9', '.', '-', '+', 'e', 'E'}:
    inc j
  result = s[i ..< j]
  i = j

proc parseHook*(s: string, i: var int, v: var int) =
  eatSpace(s, i)
  var text: string
  if i < s.len and s[i] == '"':
    parseHook(s, i, text)
    text = text.strip()
  else:
    text = numberToken(s, i)
    if text.len == 0:
      skipValue(s, i)
      return
  var parsed: float
  if parseutils.parseFloat(text, parsed) == text.len and text.len > 0:
    v = int(parsed)

proc parseHook*(s: string, i: var int, v: var float) =
  eatSpace(s, i)
  var text: string
  if i < s.len and s[i] == '"':
    parseHook(s, i, text)
    text = text.strip()
  else:
    text = numberToken(s, i)
    if text.len == 0:
      skipValue(s, i)
      return
  var parsed: float
  if parseutils.parseFloat(text, parsed) == text.len and text.len > 0:
    v = parsed

proc parseHook*(s: string, i: var int, v: var bool) =
  eatSpace(s, i)
  if i < s.len and s[i] in {'t', 'f'}:
    jsony.parseHook(s, i, v)
    return
  var text: string
  if i < s.len and s[i] == '"':
    parseHook(s, i, text)
    text = text.strip().toLowerAscii()
  else:
    text = numberToken(s, i)
    if text.len == 0:
      skipValue(s, i)
      return
  if text in ["true", "1", "yes", "on"]:
    v = true
  elif text in ["false", "0", "no", "off"]:
    v = false

proc parseHook*(s: string, i: var int, v: var string) =
  eatSpace(s, i)
  if i < s.len and s[i] == '"':
    jsony.parseHook(s, i, v)
  elif i + 3 < s.len and s[i] == 'n':
    jsony.parseHook(s, i, v) # null: leaves the default
  else:
    # A bare number or boolean where text was expected: take its spelling.
    let text = numberToken(s, i)
    if text.len > 0:
      v = text
    else:
      var flag: bool
      let start = i
      try:
        jsony.parseHook(s, i, flag)
        v = $flag
      except jsony.JsonError:
        i = start
        skipValue(s, i)

proc parseHook*(s: string, i: var int, v: var Color) =
  ## "#rrggbb" (or any pixie-parseable colour). Anything unreadable stays the
  ## zero colour, which the owning object's postHook turns into its default.
  eatSpace(s, i)
  if i < s.len and s[i] == '"':
    var text: string
    parseHook(s, i, text)
    try:
      v = parseHtmlColor(text)
    except Exception: # pixie raises a Defect on "", not a CatchableError
      discard
  else:
    skipValue(s, i)

# ---------------------------------------------------------------------------
# Defaults, renames, clamps
# ---------------------------------------------------------------------------

proc newHook*(v: var HttpsProxyConfig) =
  v = HttpsProxyConfig(port: 8443)

proc newHook*(v: var PinOverrides) =
  ## -1 = keep the driver's default pin.
  v = PinOverrides(rst: -1, dc: -1, cs: -1, busy: -1, sclk: -1, mosi: -1, pwr: -1)

proc renameHook*(v: var PinOverrides, fieldName: var string) =
  if fieldName == "sck":
    fieldName = "sclk"

proc newHook*(v: var DeviceConfig) =
  v = DeviceConfig()
  newHook(v.pins)
  when not defined(frameosEmbedded) and not defined(frameosWasm):
    v.volume = 100 # a frame.json from before sound: as loud as it can

proc renameHook*(v: var DeviceConfig, fieldName: var string) =
  case fieldName
  of "uploadUrl": fieldName = "httpUploadUrl"
  of "uploadHeaders": fieldName = "httpUploadHeaders"
  else: discard

proc postHook*(v: var DeviceConfig) =
  if v.pins == nil:
    newHook(v.pins)
  var headers: seq[HttpHeaderPair] = @[]
  for header in v.httpUploadHeaders:
    let name = header.name.strip()
    if name.len > 0:
      headers.add(HttpHeaderPair(name: name, value: header.value))
  v.httpUploadHeaders = headers

proc newHook*(v: var ControlCode) =
  v = ControlCode(enabled: false, position: "top-right", size: 2, padding: 1,
                  qrCodeColor: parseHtmlColor("#000000"),
                  backgroundColor: parseHtmlColor("#ffffff"))

proc postHook*(v: var ControlCode) =
  # An unreadable (or fully transparent) colour is not a QR code anyone can
  # scan; fall back the way the old loader did.
  if v.qrCodeColor.a == 0: v.qrCodeColor = parseHtmlColor("#000000")
  if v.backgroundColor.a == 0: v.backgroundColor = parseHtmlColor("#ffffff")
  if v.position == "": v.position = "top-right"

proc assetsPathAllowed*(path: string): bool =
  ## AssetsPathRoots, or a folder inside one: absolute, no `.`, `..` or empty
  ## segments (which could climb out of the root), a trailing slash allowed.
  ## A relative path would land in the runtime's own folder.
  let trimmed = path.strip(leading = false, trailing = true, chars = {'/'})
  if not trimmed.startsWith("/"):
    return false
  for segment in trimmed[1 .. ^1].split('/'):
    if segment.len == 0 or segment == "." or segment == "..":
      return false
  for root in AssetsPathRoots:
    if trimmed == root or trimmed.startsWith(root & "/"):
      return true
  false

proc newHook*(v: var NetworkConfig) =
  v = NetworkConfig(
    networkCheck: false,
    networkCheckTimeoutSeconds: 30,
    networkCheckUrl: "https://networkcheck.frameos.net",
    networkCheckOnTouch: false,
    wifiHotspot: "disabled",
    wifiHotspotSsid: "FrameOS-Setup",
    wifiHotspotPassword: "frame1234",
    wifiHotspotTimeoutSeconds: 300,
    wifiCountry: "",
    networkBackend: "auto",
    allowLocalNetworkAccess: false,
  )

proc newHook*(v: var JsRuntimeConfig) =
  ## Defaults live in js_runtime/burrito.nim (DefaultJs*); -1 means "keep what
  ## this build target chose", so an unset frame.json changes nothing.
  v = JsRuntimeConfig(executionTimeoutMs: -1, memoryLimitMb: -1, maxStackKb: -1, assetSandbox: "frame",
                      renderDeadlineMs: -1, dispatchBudget: -1)

proc postHook*(v: var JsRuntimeConfig) =
  if v.assetSandbox notin ["frame", "scene"]:
    v.assetSandbox = "frame"

proc newHook*(v: var AgentConfig) =
  v = AgentConfig(agentEnabled: false)

proc newHook*(v: var MountpointConfig) =
  v = MountpointConfig(enabled: true)

proc postHook*(v: var MountpointConfig) =
  v.source = v.source.strip()
  v.target = v.target.strip()
  v.options = v.options.strip()

proc newHook*(v: var MountpointsConfig) =
  v = MountpointsConfig(enabled: false, items: @[])

proc postHook*(v: var MountpointsConfig) =
  # A null entry in the list is dropped, not mounted.
  var items: seq[MountpointConfig] = @[]
  for item in v.items:
    if item != nil:
      items.add(item)
  v.items = items

proc newHook*(v: var InputSettingsConfig) =
  ## Keyboards are grabbed by default: the runtime is the only thing on the
  ## frame that should hear them (docs/events.md).
  v = InputSettingsConfig(keyboardLayout: "us", grabKeyboard: true)

proc newHook*(v: var ErrorBehaviorConfig) =
  v = ErrorBehaviorConfig(mode: "show_error_retry", retrySeconds: 60, silentRetrySeconds: 60,
                          silentRetryForever: false, silentWindowMinutes: 10, showErrorRetrySeconds: 60)

proc renameHook*(v: var ErrorBehaviorConfig, fieldName: var string) =
  # The pre-2026.6 spelling.
  if fieldName == "silentRetryMinutes":
    fieldName = "silentWindowMinutes"

proc postHook*(v: var ErrorBehaviorConfig) =
  if v.mode notin ["safe_mode", "show_error_retry", "silent_retry"]:
    v.mode = "show_error_retry"
  if v.retrySeconds <= 0: v.retrySeconds = 60
  if v.silentRetrySeconds <= 0: v.silentRetrySeconds = 60
  if v.silentWindowMinutes <= 0: v.silentWindowMinutes = 10
  if v.showErrorRetrySeconds <= 0: v.showErrorRetrySeconds = 60

proc newHook*(v: var TimeZoneUpdatesConfig) =
  v = TimeZoneUpdatesConfig(enabled: true, hour: 3, url: DefaultTimeZoneUpdatesUrl)

proc postHook*(v: var TimeZoneUpdatesConfig) =
  if v.hour < 0 or v.hour > 23: v.hour = 3
  if v.url == "": v.url = DefaultTimeZoneUpdatesUrl

proc newHook*(v: var FrameSchedule) =
  v = FrameSchedule(events: @[])

proc postHook*(v: var FrameSchedule) =
  var events: seq[ScheduledEvent] = @[]
  for event in v.events:
    if event != nil:
      events.add(event)
  v.events = events

proc newHook*(v: var PaletteConfig) =
  v = PaletteConfig(colors: @[])

proc parseHook*(s: string, i: var int, v: var PaletteConfig) =
  ## {"colors": ["#rrggbb", …]} → RGB triples. One unreadable colour empties
  ## the whole palette (the driver then uses its built-in one) rather than
  ## shifting every colour after it.
  var data: JsonNode
  parseHook(s, i, data)
  newHook(v)
  if data == nil or data.kind != JObject or data{"colors"} == nil or data{"colors"}.kind != JArray:
    return
  for entry in data["colors"].items:
    try:
      let color = parseHtmlColor(entry.getStr())
      v.colors.add((int(color.r * 255), int(color.g * 255), int(color.b * 255)))
    except Exception:
      echo "Warning: Invalid color in palette: ", entry.getStr()
      v.colors = @[]
      return

proc newHook*(v: var FrameConfig) =
  v = FrameConfig(
    mode: "rpios",
    serverSendLogs: true,
    metricsInterval: 60,
    maxHttpResponseBytes: DefaultMaxHttpResponseBytes,
    frameAdminAuth: %*{},
    assetsPath: DefaultAssetsPath,
    saveAssets: %*false,
    gpioButtons: @[],
    frameSettingsOnScreen: true,
  )
  newHook(v.httpsProxy)
  newHook(v.inputSettings)
  newHook(v.deviceConfig)
  newHook(v.timeZoneUpdates)
  newHook(v.schedule)
  newHook(v.controlCode)
  newHook(v.network)
  newHook(v.agent)
  newHook(v.mountpoints)
  newHook(v.errorBehavior)
  newHook(v.palette)
  newHook(v.js)

proc setConfigDefaults*(config: var FrameConfig) =
  ## Zero values → defaults, and every nested object present. Also the safety
  ## net for configs built by hand (tests, the embedded builds) and for a
  ## frame.json that spells a whole section as `null`.
  if config == nil: newHook(config)
  normalizeServerAddressFields(config.serverHost, config.serverPort, config.serverScheme)
  if config.serverPort == 0: config.serverPort = 8989
  config.serverScheme = normalizeServerScheme(config.serverScheme, config.serverPort)
  if config.width == 0: config.width = 1920
  if config.height == 0: config.height = 1080
  if config.device == "": config.device = "web_only"
  # A frame never given an event map takes its device's (a HyperPixel's edge
  # swipes); an empty list is a choice and stays empty.
  if config.eventMap.isNil or config.eventMap.kind == JNull:
    config.eventMap = deviceEventMap(config.device)
  # 0 means "metrics disabled" (metrics.nim); only a negative value — never a
  # real period — falls back to the default. An absent key defaults in newHook.
  if config.metricsInterval < 0: config.metricsInterval = 60
  if config.maxHttpResponseBytes <= 0: config.maxHttpResponseBytes = DefaultMaxHttpResponseBytes
  if config.scalingMode == "": config.scalingMode = "cover"
  # 0 is automatic; anything the contract would refuse is too.
  if not (config.renderScale >= 0.0 and config.renderScale <= 4.0): config.renderScale = 0.0
  if config.framePort == 0: config.framePort = 8787
  if config.frameHost == "": config.frameHost = "localhost"
  if config.httpsProxy == nil: newHook(config.httpsProxy)
  if config.httpsProxy.port == 0: config.httpsProxy.port = 8443
  if config.frameAccess == "": config.frameAccess = "private"
  if config.frameAdminAuth == nil: config.frameAdminAuth = %*{}
  if config.name == "": config.name = config.frameHost
  if config.deviceConfig == nil: newHook(config.deviceConfig)
  if config.deviceConfig.pins == nil: newHook(config.deviceConfig.pins)
  when not defined(frameosEmbedded) and not defined(frameosWasm):
    # A mode the contract names, else `auto` (a frame.json from before it).
    config.deviceConfig.cpuMode = normalizeCpuMode(config.deviceConfig.cpuMode)
    # A waveform the contract names, else the panel's own.
    config.deviceConfig.epaperWaveform = normalizeEpaperWaveform(config.deviceConfig.epaperWaveform)
    config.deviceConfig.volume = clamp(config.deviceConfig.volume, 0, 100)
  if config.network == nil: newHook(config.network)
  if config.agent == nil: newHook(config.agent)
  if config.mountpoints == nil: newHook(config.mountpoints)
  if config.controlCode == nil: newHook(config.controlCode)
  if config.schedule == nil: newHook(config.schedule)
  if config.palette == nil: newHook(config.palette)
  if config.js == nil: newHook(config.js)
  if config.errorBehavior == nil: newHook(config.errorBehavior)
  postHook(config.errorBehavior)
  if config.inputSettings == nil: newHook(config.inputSettings)
  if config.assetsPath == "": config.assetsPath = DefaultAssetsPath
  config.assetsPath = config.assetsPath.strip(leading = false, trailing = true, chars = {'/'})
  if config.saveAssets == nil: config.saveAssets = %*false
  if config.timeZone == "": config.timeZone = detectSystemTimeZone()
  if config.timeZoneUpdates == nil: newHook(config.timeZoneUpdates)
  postHook(config.timeZoneUpdates)

proc parseFrameConfig*(data: string): FrameConfig =
  ## frame.json text → a complete FrameConfig (defaults applied). Pure: no
  ## file, environment or command-line reads — loadConfig layers those on.
  result = data.fromJson(FrameConfig)
  setConfigDefaults(result)

# ---------------------------------------------------------------------------
# Loading
# ---------------------------------------------------------------------------

proc getConfigFilename*(overridePath = ""): string =
  if overridePath.len > 0:
    return overridePath
  result = getEnv("FRAMEOS_CONFIG")
  if result == "":
    result = "./frame.json"

proc readConfig*(configPath = ""): FrameConfig =
  ## frame.json as the runtime would load it, into an object only the caller
  ## holds — and nothing else: no process-wide state is touched. This is the
  ## one for any thread that is not the runtime's own (the HTTP workers
  ## validating a save, answering the admin API, drawing the status screen):
  ## the live FrameConfig's nested refs are the runner's, and a worker that
  ## copies one races its refcounts (docs/todo.md, "refs shared across HTTP
  ## worker threads").
  let path = getConfigFilename(configPath)
  let encoded = readTextFile(path)
  result = parseFrameConfig(if path.endsWith(".gz"): uncompress(encoded) else: encoded)
  if commandLineParams().contains("--debug"):
    result.debug = true
  # The private-network elevation lives in state/, not here — a backend deploy
  # rewrites frame.json wholesale and would drop it. Fold the stored value in
  # on every load, including the reload after a deploy, so the in-memory config
  # every reader consults (the hub's policy refresh, the admin API payload)
  # agrees with what the frame is actually enforcing.
  result.network.allowLocalNetworkAccess =
    resolveLocalNetworkAccess(result.network.allowLocalNetworkAccess)
  # The hotspot's name and password as the frame really uses them: left
  # blank, a frame with a screen makes them up (kept in state/ for the same
  # reason; hotspot_credentials.nim).
  (result.network.wifiHotspotSsid, result.network.wifiHotspotPassword) = resolveHotspotCredentials(
    result.device, result.network.wifiHotspotSsid, result.network.wifiHotspotPassword)

proc requestConfig*(live: FrameConfig): FrameConfig =
  ## The frame's config for ONE request on a thread that is not the
  ## runtime's (a mummy worker, the portal's connect thread): readConfig.
  ## Anything that needs more of the config than a scalar field works on
  ## this, never on the live config: a shallow copy of that takes a
  ## reference to every nested object (httpsProxy, network, settings, …)
  ## while other workers and the runner do the same, and ORC refcounts are
  ## not atomic (AGENTS.md, "Refs do not cross threads").
  ##
  ## `live` only stands in when there is no readable frame.json, which on a
  ## frame means never (the runtime could not have started) and in the
  ## tests means a config built by hand on the test's own thread.
  try:
    result = readConfig()
  except CatchableError:
    result = FrameConfig()
    if live != nil:
      result[] = live[]
    setConfigDefaults(result)

proc loadConfig*(configPath = ""): FrameConfig =
  ## readConfig for the runtime itself (boot, the runner's reload).
  result = readConfig(configPath)
  # SVG <text> resolves font-family names against the same fonts directory the
  # text apps use. pixie asks through a global hook, so it has to be told where
  # the assets live once, here, rather than per render. The hook's path is a
  # plain global string: only the runtime's own thread may call this, which
  # is why the HTTP routes validate a config with readConfig instead.
  setSvgFontAssetsPath(result.assetsPath)

# Every FrameConfig payload that has ever been live, kept for the life of the
# process. See updateFrameConfigFrom.
var retiredFrameConfigs: seq[FrameConfig] = @[]
var retiredSettingsNodes: seq[JsonNode] = @[]
var retiredConfigLock: Lock
initLock(retiredConfigLock)
# Moves on every swap below, so a thread that keeps values copied off the live
# config (the hub client) knows when to copy them again.
var liveConfigGeneration: Atomic[int]

proc currentFrameConfigGeneration*(): int =
  liveConfigGeneration.load(moAcquire)

proc noteFrameConfigChanged*() =
  ## For a writer that changed the live config in place rather than through
  ## the swaps below (the tests do).
  discard liveConfigGeneration.fetchAdd(1, moRelease)

template withLiveConfigLock*(body: untyped) =
  ## Runs `body` while no reload can swap the live config: the swaps below
  ## hold this lock. A thread that is not the runtime's copies values out
  ## (strings, numbers) here, never a ref — a string read straight off the
  ## live object is two words, and a reload landing between them would tear
  ## it (AGENTS.md, "Refs do not cross threads").
  withLock retiredConfigLock:
    body

proc updateFrameConfigFrom*(target: FrameConfig, source: FrameConfig) =
  ## Reload in place: every holder of the FrameConfig ref (the runner, the
  ## scheduler, the hub client, globalFrameConfig) sees the new values.
  ##
  ## Only the runner thread calls this, but four mummy workers, the logger,
  ## the metrics thread and the hub client read the same object without a
  ## lock. A plain `target[] = source[]` ran the destructors of the outgoing
  ## fields — freeing the JsonNodes, strings and seqs a worker may be in the
  ## middle of reading (the writer-side twin of the auth-cache
  ## use-after-free). So the swap is done with raw copies that run no
  ## destructor at all, and the outgoing payload is parked in a list that is
  ## never released. A reload happens on a deploy, so this leaks one config's
  ## worth of small objects per deploy — a price worth paying for readers
  ## that never see freed memory.
  ##
  ## `source` is emptied rather than parked: `target` now holds its buffers
  ## with their refcounts (one owner, as before the swap), so a `source` that
  ## kept pointing at them would be a second, uncounted owner — harmless
  ## while nothing reads it, but its destruction at process exit freed what
  ## a dead `target` had already freed (a test binary that swapped a config
  ## built on the stack died with SIGSEGV on the way out, 2026-10-16).
  if target == nil or source == nil:
    return
  {.gcsafe.}:
    let retired = FrameConfig()
    withLock retiredConfigLock:
      copyMem(addr retired[], addr target[], sizeof(target[]))
      copyMem(addr target[], addr source[], sizeof(target[]))
      zeroMem(addr source[], sizeof(source[]))
      retiredFrameConfigs.add(retired)
      noteFrameConfigChanged()

proc swapConfigNode(field: ptr JsonNode, value: sink JsonNode) =
  ## `field[] = value` with no destructor run: see replaceFrameConfigSettings.
  {.gcsafe.}:
    withLock retiredConfigLock:
      var incoming = move(value)
      if incoming != nil:
        # The list's own reference, taken before any other thread can see the
        # node: racing readers then never hold the last one.
        retiredSettingsNodes.add(incoming)
      var outgoing: JsonNode
      copyMem(addr outgoing, field, sizeof(pointer))
      copyMem(field, addr incoming, sizeof(pointer))
      # `incoming`'s reference now belongs to the field, the field's old one
      # to `outgoing`.
      wasMoved(incoming)
      if outgoing != nil:
        retiredSettingsNodes.add(move(outgoing))
      noteFrameConfigChanged()

proc replaceFrameConfigSettings*(target: FrameConfig, settings: sink JsonNode) =
  ## `target.settings = settings` for a config other threads are reading.
  ##
  ## The service-key saves are not the runner's: the admin page's
  ## `POST /api/settings` runs on a mummy worker and the cloud's settings pull
  ## on the hub client's thread, while the render thread reads
  ## `frameConfig.settings{"openAI"}{"apiKey"}` from inside an app. A plain
  ## assignment drops the outgoing node's last reference and frees it under
  ## that reader — updateFrameConfigFrom's problem, one field wide. Same
  ## answer: swap the pointer without running a destructor and park both nodes
  ## for the life of the process (a save is rare and the object is a few
  ## hundred bytes). The caller hands over a node nothing else holds (`sink`:
  ## a fresh `copy(...)` or `%*{...}` is moved in), so every refcount change
  ## below happens before another thread can see the node and none after.
  if target == nil:
    return
  swapConfigNode(addr target.settings, settings)

proc replaceFrameConfigServiceKeys*(target: FrameConfig, serviceKeys: sink JsonNode) =
  ## `target.serviceKeys = serviceKeys`, the same way and for the same
  ## readers as replaceFrameConfigSettings (docs/service-keys.md).
  if target == nil:
    return
  swapConfigNode(addr target.serviceKeys, serviceKeys)
