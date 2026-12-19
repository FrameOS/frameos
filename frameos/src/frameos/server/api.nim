import json
import jsony
import pixie
import chroma
import times
import std/[os, strformat, strutils, tables, algorithm, sequtils]
import locks
import zippy
import mummy
import httpcore
import assets/apps as appsAsset
import drivers/drivers as drivers
import frameos/apps
import frameos/service_keys
import frameos/channels
import frameos/layout_choice
import frameos/local_access
import frameos/types
import frameos/utils/image
import frameos/utils/font
import frameos/utils/show_if
import frameos/utils/system
from frameos/cloud/enrollment import detectBoard
import frameos/config
import frameos/version
from frameos/metrics import defaultProcessMemoryUsage
from frameos/logger import LoggerSettings, postLogLinesOnce
from frameos/scenes import getLastImagePng, getLastPublicState, getLastPublicSceneState, getAllPublicStates,
    getUploadedScenePayload, getDynamicSceneOptions, publicStateFieldsCopy
import ./embedded_assets
import ./state
from ./auth import frameAdminAuthSnapshot

proc h*(message: string): string =
  message.replace("&", "&amp;").replace("<", "&lt;").replace(">", "&gt;").replace("\"", "&quot;").replace("'", "&#039;")

proc s*(message: string): string =
  message.replace("'", "\\'").replace("\n", "\\n")

proc shouldReturnNotModified*(headers: httpcore.HttpHeaders, lastUpdate: float): bool {.gcsafe.} =
  if lastUpdate <= 0.0:
    return false
  let ifModifiedSince = seq[string](headers.getOrDefault("if-modified-since")).join(", ")
  if ifModifiedSince == "":
    return false
  try:
    let ifModifiedTime = parse(ifModifiedSince, "ddd, dd MMM yyyy HH:mm:ss 'GMT'", utc())
    return int64(lastUpdate) <= ifModifiedTime.toTime().toUnix()
  except CatchableError:
    return false

proc shouldReturnNotModified*(headers: mummy.HttpHeaders, lastUpdate: float): bool {.gcsafe.} =
  if lastUpdate <= 0.0:
    return false
  var values: seq[string]
  for (name, value) in headers:
    if cmpIgnoreCase(name, "if-modified-since") == 0:
      values.add(value)
  let ifModifiedSince = values.join(", ")
  if ifModifiedSince == "":
    return false
  try:
    let ifModifiedTime = parse(ifModifiedSince, "ddd, dd MMM yyyy HH:mm:ss 'GMT'", utc())
    return int64(lastUpdate) <= ifModifiedTime.toTime().toUnix()
  except CatchableError:
    return false

proc parseUrlEncoded*(body: string): Table[string, string] =
  for pair in body.split('&'):
    if pair == "":
      continue
    let kv = pair.split('=', 1)
    let key = decodeQueryComponent(kv[0])
    let value = if kv.len > 1: decodeQueryComponent(kv[1]) else: ""
    result[key] = value

proc jsonResponse*(request: Request, statusCode: httpcore.HttpCode, payload: JsonNode) =
  var headers: mummy.HttpHeaders
  headers["Content-Type"] = "application/json"
  headers["X-Content-Type-Options"] = "nosniff"
  request.respond(int(statusCode), headers, $payload)

proc pageHeaders*(frameable = false): mummy.HttpHeaders =
  ## An HTML page of the frame's own. Never sniffed as anything else. Unless
  ## `frameable`, only the frame's own pages may put it in a frame: the admin
  ## app, the login, the control page and the setup form have buttons a page
  ## of somebody else's could lay a frame over. The viewer stays frameable,
  ## as a dashboard or a kiosk page shows it.
  result["Content-Type"] = "text/html; charset=utf-8"
  result["X-Content-Type-Options"] = "nosniff"
  if not frameable:
    result["X-Frame-Options"] = "SAMEORIGIN"
    result["Content-Security-Policy"] = "frame-ancestors 'self'"

proc loadConfigJson(): JsonNode =
  try:
    return parseFile(getConfigFilename())
  except CatchableError:
    return %*{}

proc networkConfigJson*(): JsonNode =
  ## A copy of frame.json's `network` object (empty object when absent), for
  ## callers that must send the whole object back because the update path
  ## replaces it rather than merging.
  let config = loadConfigJson()
  if config != nil and config.kind == JObject and config{"network"} != nil and
      config["network"].kind == JObject:
    return copy(config["network"])
  newJObject()

proc activeScenesJsonPath*(): tuple[path: string, compressed: bool] =
  let configuredPath = getEnv("FRAMEOS_SCENES_JSON")
  if configuredPath.len > 0:
    return (path: configuredPath, compressed: configuredPath.endsWith(".gz"))
  if fileExists("./scenes.json.gz"):
    return (path: "./scenes.json.gz", compressed: true)
  if fileExists("./scenes.json"):
    return (path: "./scenes.json", compressed: false)
  (path: "./scenes.json.gz", compressed: true)

proc loadScenePayload*(): JsonNode =
  ## The frame's own (deployed) scenes as they are on disk; [] without any.
  var data = ""
  let source = activeScenesJsonPath()
  try:
    if source.path.len > 0 and fileExists(source.path):
      data = if source.compressed: uncompress(readFile(source.path)) else: readFile(source.path)
  except CatchableError:
    data = ""
  if data.len == 0:
    return %*[]
  try:
    let payload = parseJson(data)
    if payload.kind == JArray:
      return payload
  except JsonParsingError, CatchableError:
    discard
  return %*[]

proc fileModifiedIso(path: string): JsonNode =
  try:
    if path.len > 0 and fileExists(path):
      let modified = getFileInfo(path).lastWriteTime
      return %format(fromUnix(modified.toUnix()), "yyyy-MM-dd'T'HH:mm:ss'Z'", utc())
  except CatchableError:
    discard
  newJNull()

const frameSyncCurrentRevisionKey = "frame_sync_current_revision"
const frameSyncDeployedRevisionKey = "frame_sync_deployed_revision"
const frameSyncMarkDeployedKey = "frame_sync_mark_deployed"
const layoutChoiceKey* = "layout_choice"
  ## The layout chosen on the frame for every scene (layout_choice.nim), in a
  ## save and in what GET answers: a layout's id, "none", or "" for each
  ## scene's own. No setting of frame.json's, so it is not echoed there.

proc nextFrameSyncRevision(frameApi: JsonNode): string =
  let previous = frameApi{frameSyncCurrentRevisionKey}.getStr("")
  let micros = int64(epochTime() * 1000000.0)
  result = "rev-" & $micros
  if result == previous:
    result = "rev-" & $(micros + 1)

proc shouldBumpFrameSyncRevision(payload: JsonNode): bool =
  if payload == nil or payload.kind != JObject or payload{frameSyncMarkDeployedKey}.getBool(false):
    return false
  for key in payload.keys:
    if key notin [
      "next_action",
      "skip_runtime_reload",
      frameSyncMarkDeployedKey,
      "last_successful_deploy",
      "last_successful_deploy_at",
    ]:
      return true
  false

proc ensureParentDir(path: string) =
  let dir = splitFile(path).dir
  if dir.len > 0 and not dirExists(dir):
    createDir(dir)

proc writeTextFileAtomically(path: string, body: string) =
  ## Only frame.json comes through here, and it holds every secret the frame
  ## has — so the temp file is born 0600 (mkstemp, an unguessable name) and
  ## the rename carries that mode. rename(2) replaces the target in one
  ## step: an unlink-then-rename left a window with no frame.json at all and
  ## the secrets sitting under a predictable `.tmp` name.
  ensureParentDir(path)
  writePrivateFile(path, body)

# frame.json now has two writers: the local admin API (mummy worker threads) and
# the cloud hub client's own thread applying set_settings. Both read-modify-write
# the whole file, so without this lock a concurrent admin save and cloud push
# lose one of the two edits — the individual writes are atomic, the sequence is
# not.
var frameConfigWriteLock*: Lock
initLock(frameConfigWriteLock)

proc serviceStringFields(group: JsonNode): seq[tuple[field: string, value: JsonNode]] =
  ## A settings group's string fields with a field's name: what the admin
  ## page edits (docs/service-keys.md). Any service id is a group; no list of
  ## vendors here. A `backend…` field is a plane's own key kept in a vendor's
  ## group (`openAI.backendApiKey`, which older backends wrote to frame.json):
  ## never the frame's to show.
  if group == nil or group.kind != JObject:
    return
  for field, value in group.pairs:
    if isFieldName(field) and value.kind == JString and not field.startsWith("backend"):
      result.add((field, value))

proc frameAdminSettingsSource(configJson: JsonNode): JsonNode =
  ## frame.json's `settings`, and only frame.json's: this runs on the HTTP
  ## workers and the hub client's thread, and the live config's `settings`
  ## node belongs to the render thread (docs/todo.md, "refs shared across HTTP
  ## worker threads"). The file is what the runtime loaded it from anyway.
  if configJson != nil and configJson.kind == JObject and configJson{"settings"} != nil and
      configJson{"settings"}.kind == JObject:
    return copy(configJson["settings"])
  %*{}

proc publishLiveSettings(settings: JsonNode) =
  ## The saved service keys, into the running config. globalFrameOS.frameConfig
  ## is the same object as globalFrameConfig on a frame; tests build them apart.
  if globalFrameConfig != nil:
    replaceFrameConfigSettings(globalFrameConfig, copy(settings))
  if globalFrameOS != nil and globalFrameOS.frameConfig != nil and
      cast[pointer](globalFrameOS.frameConfig) != cast[pointer](globalFrameConfig):
    replaceFrameConfigSettings(globalFrameOS.frameConfig, copy(settings))

proc frameAdminEditableSettingsPayload*(settings: JsonNode = nil): JsonNode =
  let source =
    if settings != nil and settings.kind == JObject:
      settings
    else:
      frameAdminSettingsSource(loadConfigJson())
  result = %*{}
  for section, group in source.pairs:
    if not isServiceId(section):
      continue
    for (field, value) in serviceStringFields(group):
      if result{section} == nil:
        result[section] = %*{}
      result[section][field] = copy(value)

proc persistFrameAdminSettingsUpdate*(payload: JsonNode): JsonNode =
  if payload == nil or payload.kind != JObject:
    raise newException(ValueError, "Settings payload must be an object")

  # A read-modify-write of the whole file, like every other frame.json
  # writer: without the lock a service-key save racing a frame save (another
  # worker) or a cloud settings pull (the hub thread) loses one of the edits.
  var settings: JsonNode
  withLock frameConfigWriteLock:
    let configPath = getConfigFilename()
    var configJson = loadConfigJson()
    if configJson == nil or configJson.kind != JObject:
      configJson = %*{}

    settings = frameAdminSettingsSource(configJson)
    for section, sectionPayload in payload.pairs:
      if not isServiceId(section):
        continue
      if sectionPayload.kind == JNull:
        # A group the plane no longer sends (frame_sync's push), or one the
        # admin cleared: gone.
        if settings.hasKey(section):
          settings.delete(section)
        continue
      for (field, value) in serviceStringFields(sectionPayload):
        if settings{section} == nil or settings{section}.kind != JObject:
          settings[section] = %*{}
        settings[section][field] = copy(value)

    # Which scene gets which key (docs/service-keys.md): an object replaces
    # it, `null` takes it away, absent leaves it.
    var keysChanged = false
    var keys: JsonNode = nil
    if payload.hasKey("serviceKeys"):
      let incoming = payload["serviceKeys"]
      keys = if incoming.kind == JObject: copy(incoming) else: nil
      keysChanged = configJson{"serviceKeys"} != keys
      if keys == nil:
        if configJson.hasKey("serviceKeys"): configJson.delete("serviceKeys")
      else:
        configJson["serviceKeys"] = keys

    configJson["settings"] = settings
    writeTextFileAtomically(configPath, pretty(configJson, indent = 4) & "\n")
    publishLiveSettings(settings)
    if keysChanged:
      proc fresh(): JsonNode = (if keys == nil: nil else: copy(keys))
      if globalFrameConfig != nil:
        replaceFrameConfigServiceKeys(globalFrameConfig, fresh())
      if globalFrameOS != nil and globalFrameOS.frameConfig != nil and
          cast[pointer](globalFrameOS.frameConfig) != cast[pointer](globalFrameConfig):
        replaceFrameConfigServiceKeys(globalFrameOS.frameConfig, fresh())

  frameAdminEditableSettingsPayload(settings)

proc putJsonIfPresent(target: JsonNode, source: JsonNode, sourceKey, targetKey: string) =
  if source.kind != JObject or not source.hasKey(sourceKey):
    return
  if source[sourceKey].kind == JNull:
    if target.kind == JObject and target.hasKey(targetKey):
      target.delete(targetKey)
  else:
    target[targetKey] = copy(source[sourceKey])

proc objectNodeOrEmpty(value: JsonNode): JsonNode =
  if value != nil and value.kind == JObject:
    return copy(value)
  %*{}

proc frontendHttpsProxyToRuntime(value: JsonNode, existing: JsonNode): JsonNode =
  result = objectNodeOrEmpty(existing)
  if value == nil or value.kind != JObject:
    return
  putJsonIfPresent(result, value, "enable", "enable")
  putJsonIfPresent(result, value, "port", "port")
  putJsonIfPresent(result, value, "expose_only_port", "exposeOnlyPort")
  if value.hasKey("certs") and value["certs"].kind == JObject:
    let certs = value["certs"]
    putJsonIfPresent(result, certs, "server", "serverCert")
    putJsonIfPresent(result, certs, "server_key", "serverKey")

proc frontendErrorBehaviorToRuntime(value: JsonNode, existing: JsonNode): JsonNode =
  result = objectNodeOrEmpty(existing)
  if value == nil or value.kind != JObject:
    return
  putJsonIfPresent(result, value, "mode", "mode")
  putJsonIfPresent(result, value, "retry_seconds", "retrySeconds")
  putJsonIfPresent(result, value, "silent_retry_seconds", "silentRetrySeconds")
  putJsonIfPresent(result, value, "silent_retry_forever", "silentRetryForever")
  putJsonIfPresent(result, value, "silent_window_minutes", "silentWindowMinutes")
  putJsonIfPresent(result, value, "show_error_retry_seconds", "showErrorRetrySeconds")

# The admin API's snake_case key ↔ frame.json's camelCase key, for every
# top-level field the SPA's frame form can carry. One table, both directions:
# frontendFramePayloadToRuntimeConfig writes through it and frameApiPayload
# reads back through it, so a key cannot exist in one and not the other.
# Keys the runtime does not consume (interval, reboot, buildroot, …) still
# round-trip through frame.json — the on-device admin page is the backend's
# frame form pointed at one frame, and it needs them back.
const frameApiKeyMap* = [
  ("name", "name"),
  ("mode", "mode"),
  ("frame_host", "frameHost"),
  ("frame_port", "framePort"),
  ("frame_access_key", "frameAccessKey"),
  ("frame_access", "frameAccess"),
  ("server_host", "serverHost"),
  ("server_port", "serverPort"),
  ("server_scheme", "serverScheme"),
  ("server_api_key", "serverApiKey"),
  ("server_send_logs", "serverSendLogs"),
  ("width", "width"),
  ("height", "height"),
  ("device", "device"),
  ("device_config", "deviceConfig"),
  ("metrics_interval", "metricsInterval"),
  ("max_http_response_bytes", "maxHttpResponseBytes"),
  ("rotate", "rotate"),
  ("flip", "flip"),
  ("scaling_mode", "scalingMode"),
  ("render_scale", "renderScale"),
  ("frame_settings_on_screen", "frameSettingsOnScreen"),
  ("settings", "settings"),
  ("assets_path", "assetsPath"),
  ("save_assets", "saveAssets"),
  ("upload_fonts", "uploadFonts"),
  ("log_to_file", "logToFile"),
  ("debug", "debug"),
  ("timezone", "timeZone"),
  ("timezone_updater", "timeZoneUpdates"),
  ("schedule", "schedule"),
  ("gpio_buttons", "gpioButtons"),
  ("event_map", "eventMap"),
  ("input_settings", "inputSettings"),
  ("control_code", "controlCode"),
  ("network", "network"),
  ("agent", "agent"),
  ("mountpoints", "mountpoints"),
  ("palette", "palette"),
  ("colors", "colors"),
  ("color", "color"),
  ("reboot", "reboot"),
  ("buildroot", "buildroot"),
  ("embedded", "embedded"),
  ("rpios", "rpios"),
]

proc mergeDeviceConfig(existing: JsonNode, patch: JsonNode): JsonNode =
  ## deviceConfig is PATCHED, never replaced: the SPA form only knows the keys
  ## it renders, and the cloud's set_settings sends the partial-refresh subset
  ## alone — a wholesale replace from either would drop the panel's pin
  ## overrides, render mode or SD-card wiring. Present keys win, `null`
  ## deletes, absent keys keep what the device already had.
  result = objectNodeOrEmpty(existing)
  if patch == nil or patch.kind != JObject:
    return
  for key in patch.keys:
    putJsonIfPresent(result, patch, key, key)

proc keepSecretIfBlank(target, existing: JsonNode, key: string) =
  ## An empty string for a secret means "unchanged", never "wipe it".
  if target == nil or target.kind != JObject or existing == nil or existing.kind != JObject:
    return
  if target{key} != nil and target[key].kind == JString and target[key].getStr("").len == 0 and
      existing{key} != nil and existing[key].kind == JString and existing[key].getStr("").len > 0:
    target[key] = copy(existing[key])

proc keepExistingSecrets(result, existing: JsonNode) =
  ## frameApiPayload masks every secret to "" for a session that may not see
  ## them (a viewer with the frame access key, no admin login), and the SPA
  ## posts the whole form back on Save — so a form that never saw the admin
  ## password used to write frameAdminAuth.pass = "" (2026-09-06, Zero 2 W:
  ## one scene added and saved → logged out, "Admin panel disabled": the
  ## session fingerprint covers user+pass and the panel needs both). Blank
  ## secrets keep their stored value; an explicit new value still replaces
  ## it, and `enabled: false` still disables the panel.
  if existing == nil or existing.kind != JObject:
    return
  for key in ["frameAccessKey", "serverApiKey"]:
    keepSecretIfBlank(result, existing, key)
  if result{"frameAdminAuth"} != nil and result["frameAdminAuth"].kind == JObject:
    for key in ["user", "pass"]:
      keepSecretIfBlank(result["frameAdminAuth"], existing{"frameAdminAuth"}, key)
  if result{"network"} != nil and result["network"].kind == JObject:
    keepSecretIfBlank(result["network"], existing{"network"}, "wifiHotspotPassword")
  if result{"agent"} != nil and result["agent"].kind == JObject:
    keepSecretIfBlank(result["agent"], existing{"agent"}, "agentSharedSecret")

proc frontendFramePayloadToRuntimeConfig*(payload: JsonNode, existing: JsonNode): JsonNode =
  result = if existing != nil and existing.kind == JObject: copy(existing) else: %*{}
  if payload == nil or payload.kind != JObject:
    return

  for (apiKey, configKey) in frameApiKeyMap:
    if apiKey == "device_config":
      if payload.hasKey(apiKey):
        result[configKey] = mergeDeviceConfig(result{configKey}, payload[apiKey])
      continue
    putJsonIfPresent(result, payload, apiKey, configKey)

  # The processor speed: a cloud push's `cpu_mode` (the contract's wire key)
  # lives in deviceConfig, where a backend's deploy and this API's own form
  # keep it (cpu_governor.nim).
  if payload.hasKey("cpu_mode"):
    result["deviceConfig"] = mergeDeviceConfig(result{"deviceConfig"}, %*{"cpuMode": payload["cpu_mode"]})
  # The experimental e-paper waveform (docs/epaper-waveforms.md) likewise: the
  # driver reads it from deviceConfig at init, so it restarts the runtime.
  if payload.hasKey("epaper_waveform"):
    result["deviceConfig"] = mergeDeviceConfig(result{"deviceConfig"},
                                               %*{"epaperWaveform": payload["epaper_waveform"]})
  # Its options, text the driver reads with it (docs "Options").
  if payload.hasKey("epaper_waveform_options"):
    result["deviceConfig"] = mergeDeviceConfig(
      result{"deviceConfig"}, %*{"epaperWaveformOptions": payload["epaper_waveform_options"]})
  # The frame's sound (docs/audio.md): kept where a backend keeps it, applied
  # on the reload (sound.nim).
  for (wire, key) in [("volume", "volume"), ("muted", "muted"), ("sound_route", "soundRoute"),
                      ("microphone_off", "microphoneOff"), ("input_gain", "inputGain")]:
    if payload.hasKey(wire):
      result["deviceConfig"] = mergeDeviceConfig(result{"deviceConfig"}, %*{key: payload[wire]})

  # A scheme or port typed into the host field ("https://backend:8443") goes
  # to serverScheme / serverPort and wins over the payload's own; the host
  # stays bare, which is what the log shipper dials.
  if payload.hasKey("server_host") and result{"serverHost"} != nil and result["serverHost"].kind == JString:
    var host = result["serverHost"].getStr()
    var port = result{"serverPort"}.getInt(0)
    var scheme = result{"serverScheme"}.getStr("")
    normalizeServerAddressFields(host, port, scheme)
    result["serverHost"] = %host
    if port > 0: result["serverPort"] = %port
    if scheme.len > 0: result["serverScheme"] = %scheme

  # The private-network elevation never rides along with a bulk config save.
  # The cloud is already blocked from it by CLOUD_SETTINGS_ALLOWLIST, but the
  # admin page came through here too, and an admin session is a password on a
  # LAN-reachable page — not proof that anyone is standing at the frame. It
  # moves only through the on-panel ceremony in frameos/local_access.nim now,
  # so whatever the payload claims, the stored value wins.
  if result{"network"} != nil and result["network"].kind == JObject:
    let stored =
      if existing != nil and existing.kind == JObject and
          existing{"network"} != nil and existing["network"].kind == JObject:
        existing["network"]{"allowLocalNetworkAccess"}
      else:
        nil
    if stored != nil:
      result["network"]["allowLocalNetworkAccess"] = copy(stored)
    elif result["network"].hasKey("allowLocalNetworkAccess"):
      result["network"].delete("allowLocalNetworkAccess")

  if payload.hasKey("frame_admin_auth"):
    putJsonIfPresent(result, payload, "frame_admin_auth", "frameAdminAuth")
  keepExistingSecrets(result, existing)
  if payload.hasKey("https_proxy"):
    result["httpsProxy"] = frontendHttpsProxyToRuntime(payload["https_proxy"], result{"httpsProxy"})
  if payload.hasKey("error_behavior"):
    result["errorBehavior"] = frontendErrorBehaviorToRuntime(payload["error_behavior"], result{"errorBehavior"})

  var frameApi = if result{"frameApi"} != nil and result{"frameApi"}.kind == JObject: copy(result["frameApi"]) else: %*{}
  # `settings` lives once, under its own key: the echo must not keep a
  # second copy of the service keys that GET then has to strip again. Nor of
  # the scenes, which are scenes.json(.gz) and which GET reads from there: a
  # backend's push echoed them into frame.json, 320 KB for 20 scenes on a Pi,
  # parsed again on every config read (2026-11-24 bench).
  for key in payload.keys:
    if key != "next_action" and key != "skip_runtime_reload" and key != frameSyncMarkDeployedKey and
        key != "settings" and key != "scenes" and key != layoutChoiceKey:
      frameApi[key] = copy(payload[key])
  if frameApi.hasKey("scenes"):
    frameApi.delete("scenes") # an older runtime's echo
  # The echo is what GET prefers for these fields, so it carries what was
  # actually kept — never the blank a secret-less form sent back.
  if frameApi.hasKey("frame_admin_auth") and result{"frameAdminAuth"} != nil:
    frameApi["frame_admin_auth"] = copy(result["frameAdminAuth"])
  for (apiKey, configKey) in [("frame_access_key", "frameAccessKey"), ("server_api_key", "serverApiKey")]:
    if frameApi.hasKey(apiKey) and result{configKey} != nil:
      frameApi[apiKey] = copy(result[configKey])
  if payload{frameSyncMarkDeployedKey}.getBool(false):
    var revision = payload{frameSyncCurrentRevisionKey}.getStr("")
    if revision.len == 0:
      revision = frameApi{frameSyncCurrentRevisionKey}.getStr("")
    if revision.len == 0:
      revision = nextFrameSyncRevision(frameApi)
    frameApi[frameSyncCurrentRevisionKey] = %revision
    frameApi[frameSyncDeployedRevisionKey] = %revision
  elif shouldBumpFrameSyncRevision(payload):
    let previousRevision = frameApi{frameSyncCurrentRevisionKey}.getStr("")
    if frameApi{frameSyncDeployedRevisionKey}.getStr("").len == 0:
      let deployedRevision = if previousRevision.len > 0: previousRevision else: "legacy-deploy"
      frameApi[frameSyncDeployedRevisionKey] = %deployedRevision
    frameApi[frameSyncCurrentRevisionKey] = %nextFrameSyncRevision(frameApi)
  elif frameApi{frameSyncCurrentRevisionKey}.getStr("").len == 0:
    let revision = nextFrameSyncRevision(frameApi)
    frameApi[frameSyncCurrentRevisionKey] = %revision
    if frameApi{frameSyncDeployedRevisionKey}.getStr("").len == 0:
      frameApi[frameSyncDeployedRevisionKey] = %revision
  result["frameApi"] = frameApi

proc persistScenesPayload*(scenes: JsonNode) =
  if scenes == nil or scenes.kind != JArray:
    return
  let target = activeScenesJsonPath()
  let prettyScenes = pretty(scenes, indent = 4) & "\n"
  let body = if target.compressed: compress(prettyScenes, dataFormat = dfGzip) else: prettyScenes
  writeTextFileAtomically(target.path, body)

proc persistCloudServiceSettingsUpdate*(payload: JsonNode): bool {.discardable.} =
  ## Applies one cloud service-settings pull (docs/service-keys.md) to
  ## frame.json and to the live config, and reports whether anything changed.
  ##
  ## `payload` is the pull's body (`{settings, serviceKeys, groups}`), or a
  ## bare `settings` object. What the plane owns is REPLACED: each group it
  ## sends replaces the frame's copy, and each it sent last time
  ## (`serviceSettingsOwned` in frame.json), or one of the legacy six, that
  ## it no longer sends is DELETED — revoking a key in the provider account,
  ## or dropping the last scene that used it, has to take the key off the
  ## device. `serviceKeys` is replaced whole, and goes with a pull that has
  ## none. `nil` (or a non-object) clears it all, which is what the
  ## provider's `403 insufficient_scope` means. Other settings stay.
  withLock frameConfigWriteLock:
    let configPath = getConfigFilename()
    var configJson = loadConfigJson()
    if configJson == nil or configJson.kind != JObject:
      configJson = %*{}
    var current = frameAdminSettingsSource(configJson)
    if current == nil or current.kind != JObject:
      current = %*{}

    let pull = servicePull(payload)
    var owned: seq[string] = @LegacyPlaneServiceGroups
    let before = configJson{"serviceSettingsOwned"}
    if before != nil and before.kind == JArray:
      for group in before.elems:
        if group.kind == JString and isServiceId(group.getStr()) and group.getStr() notin owned:
          owned.add group.getStr()
    for group in pull.owned:
      if group notin owned:
        owned.add group
    var changed = false
    for group in owned:
      let desired = if pull.settings == nil: nil else: deliveredServiceGroup(pull.settings{group})
      let existing = current{group}
      if desired == nil:
        if existing != nil:
          current.delete(group)
          changed = true
      elif existing == nil or existing.kind != JObject or existing != desired:
        current[group] = desired
        changed = true
    let ownedNow = %pull.owned
    if configJson{"serviceSettingsOwned"} != ownedNow:
      configJson["serviceSettingsOwned"] = ownedNow
    let keysBefore = configJson{"serviceKeys"}
    let keysChanged = (if pull.serviceKeys == nil: keysBefore != nil else: keysBefore != pull.serviceKeys)
    if keysChanged:
      if pull.serviceKeys == nil: configJson.delete("serviceKeys")
      else: configJson["serviceKeys"] = copy(pull.serviceKeys)
    if not changed and not keysChanged:
      # A group listed with no value yet is kept in the owned list for the
      # next pull; nothing for the scenes to reload.
      var newlyOwned = false
      for group in pull.owned:
        if group notin LegacyPlaneServiceGroups and (before == nil or before.kind != JArray or %group notin before.elems):
          newlyOwned = true
      if newlyOwned:
        writeTextFileAtomically(configPath, pretty(configJson, indent = 4) & "\n")
      return false

    configJson["settings"] = current
    writeTextFileAtomically(configPath, pretty(configJson, indent = 4) & "\n")
    publishLiveSettings(current)
    if keysChanged:
      proc fresh(): JsonNode = (if pull.serviceKeys == nil: nil else: copy(pull.serviceKeys))
      if globalFrameConfig != nil:
        replaceFrameConfigServiceKeys(globalFrameConfig, fresh())
      if globalFrameOS != nil and globalFrameOS.frameConfig != nil and
          cast[pointer](globalFrameOS.frameConfig) != cast[pointer](globalFrameConfig):
        replaceFrameConfigServiceKeys(globalFrameOS.frameConfig, fresh())
    result = true

proc configuredServerAddress(config: JsonNode): tuple[host: string, port: int, scheme: string] =
  ## The backend a frame.json points at, as the frame would dial it.
  if config == nil or config.kind != JObject:
    return ("", 0, "")
  let host = config{"serverHost"}.getStr("").strip()
  let port = config{"serverPort"}.getInt(0)
  (host, port, normalizeServerScheme(config{"serverScheme"}.getStr(""), port))

proc serverAddressLabel(server: tuple[host: string, port: int, scheme: string]): string =
  if server.host.len == 0:
    return ""
  if server.port > 0:
    server.scheme & "://" & server.host & ":" & $server.port
  else:
    server.scheme & "://" & server.host

proc backendChangeNotice*(existing, next: JsonNode): JsonNode =
  ## Non-nil when a save moves the frame from one backend to another: a
  ## second backend adopting a frame writes its own server_host/port through
  ## `POST /api/frames/1`, and until now nothing said what became of the
  ## first. The notice is logged locally AND delivered to the backend being
  ## left (notifyPreviousBackend) — that is the only place its owner would
  ## look for the answer. A key rotation on the same server is not a move.
  let previous = configuredServerAddress(existing)
  let current = configuredServerAddress(next)
  if previous.host.len == 0:
    return nil
  let previousLabel = serverAddressLabel(previous)
  if current.host.len == 0:
    # Clearing the backend address IS the disconnect, and it used to be the one
    # move that said nothing: the backend kept the frame, stopped hearing from
    # it, and offered a frame.json merge for its own address instead
    # (2026-09-13). Tell it, in the same breath and over the same channel as a
    # move to another server.
    return %*{
      "event": "server:detached",
      "previousServer": previousLabel,
      "server": "",
      "message": "This frame is no longer managed by any server. " & previousLabel &
        " no longer receives its logs and can no longer control it; remove the frame there, " &
        "or adopt it again to take it back.",
    }
  if previous.host == current.host and previous.port == current.port and previous.scheme == current.scheme:
    return nil
  let currentLabel = serverAddressLabel(current)
  %*{
    "event": "server:changed",
    "previousServer": previousLabel,
    "server": currentLabel,
    "message": "This frame is now managed by " & currentLabel & ". The server at " & previousLabel &
      " no longer receives its logs and can no longer control it; remove the frame there, " &
      "or adopt it again to take it back.",
  }

proc notifyPreviousBackend*(existing: JsonNode, notice: JsonNode): int =
  ## Best-effort, bounded delivery of `notice` to the backend named in
  ## `existing`, with the API key that backend issued. Returns the HTTP
  ## status (0 when nothing was sent, or on a transport error, which is
  ## logged); the save never waits on more than the log client's timeouts.
  let previous = configuredServerAddress(existing)
  if previous.host.len == 0 or previous.port <= 0:
    return 0
  let settings = LoggerSettings(
    serverHost: previous.host,
    serverPort: previous.port,
    useTls: previous.scheme == "https",
    serverApiKey: existing{"serverApiKey"}.getStr(""),
    serverSendLogs: true,
  )
  # The notice carries its own event name — a move is `server:changed`, a
  # disconnect `server:detached` — and the backend reads that, so it must not
  # be flattened to one label here.
  let event = notice{"event"}.getStr("server:changed")
  try:
    result = postLogLinesOnce(settings, @[SerializedLog(timestamp: epochTime(), event: event,
      line: $notice)])
    if result != 200:
      log(%*{"event": event & ":notify:error", "server": serverAddressLabel(previous), "status": result})
  except CatchableError as e:
    log(%*{"event": event & ":notify:error", "server": serverAddressLabel(previous), "error": e.msg})
    result = 0

proc persistFrameAdminLogin*(user, pass: string) =
  ## frame.json's `frameAdminAuth`, switched on with this login, and nothing
  ## else: an adoption by a backend that read the code off the panel
  ## (routes/adopt_routes.nim) on a frame that had no admin login to hand over.
  withLock frameConfigWriteLock:
    let configPath = getConfigFilename()
    let nextConfig = loadConfigJson()
    if nextConfig.kind != JObject or nextConfig.len == 0:
      # An unreadable frame.json reads as {}: written back, it would be a
      # frame with nothing but a login.
      raise newException(IOError, "frame.json could not be read")
    nextConfig["frameAdminAuth"] = %*{"enabled": true, "user": user, "pass": pass}
    writeTextFileAtomically(configPath, pretty(nextConfig, indent = 4) & "\n")

proc persistFrameApiUpdate*(payload: JsonNode) =
  if payload == nil or payload.kind != JObject:
    raise newException(ValueError, "Frame update payload must be a JSON object")

  withLock frameConfigWriteLock:
    let configPath = getConfigFilename()
    let existing = loadConfigJson()
    let nextConfig = frontendFramePayloadToRuntimeConfig(payload, existing)
    if payload.hasKey("scenes"):
      persistScenesPayload(payload["scenes"])
    writeTextFileAtomically(configPath, pretty(nextConfig, indent = 4) & "\n")

type
  FrameConfigChange* = object
    ## What a settings save changes about the runtime-visible config, decided
    ## by comparing frame.json before and after the SAME merge the persist
    ## runs — never by a hand-kept key list that drifts the moment the merge
    ## learns a new field. Each flag names something the save has to do
    ## beyond writing the file; the route and settings_apply.nim act on them.
    any*: bool       ## anything differs: the runtime reloads its config
    listeners*: bool ## framePort / bindHost / httpsProxy: the sockets change
    restart*: bool   ## a value a driver copies at init: the process must come back up
    device*: bool    ## the display driver itself: driver setup first
    timezone*: bool  ## timeZone: /etc/localtime has to follow
    mounts*: bool    ## mountpoints: /etc/fstab and mount -a

# framePort and bindHost decide the plain listener; httpsProxy (enable, port,
# exposeOnlyPort, the certificate and key) the TLS one — server/listeners.nim.
const frameConfigListenerKeys = ["framePort", "bindHost", "httpsProxy"]
# The display drivers copy these into their own context at init
# (drivers/drivers.nim) and the boot sequence reads the network block once
# (network check, hotspot mode, Wi-Fi country): a reload cannot apply them.
# Same rule the cloud's set_settings uses (CLOUD_SETTINGS_RESTART_KEYS),
# extended to the keys the cloud cannot push at all.
const frameConfigRestartKeys = ["device", "deviceConfig", "gpioButtons", "inputSettings", "palette", "width", "height", "network"]

proc canonicalDeviceConfig(node: JsonNode): JsonNode =
  ## One spelling of deviceConfig, so a save that only re-spells it is not a
  ## restart.
  ##
  ## `apiDeviceConfig` serves the TYPED device config when frame.json has no
  ## `deviceConfig` of its own — renaming `httpUploadUrl` to `uploadUrl` and
  ## dropping the `-1` "driver default" pins on the way out. The SPA posts that
  ## shape back, so on a freshly set up frame the very first save looked like a
  ## deviceConfig change and restarted the runtime for nothing (2026-09-13
  ## bench: the panel went dark ~7 s after the first Save). Both spellings mean
  ## the same thing to every driver, so both sides are compared in the API's.
  # Anything that is not an object is passed through untouched: there is
  # nothing to re-spell, and flattening it to {} would hide a real change.
  if node == nil or node.kind != JObject:
    return node
  result = copy(node)
  for (runtimeKey, apiKey) in [("httpUploadUrl", "uploadUrl"), ("httpUploadHeaders", "uploadHeaders")]:
    if result.hasKey(runtimeKey):
      if not result.hasKey(apiKey):
        result[apiKey] = result[runtimeKey]
      result.delete(runtimeKey)
  # The panel's own waveform and no options say what their absence says: a
  # plane that starts sending them restarts nothing.
  for (key, none) in [("epaperWaveform", "stock"), ("epaperWaveformOptions", "")]:
    if result{key} != nil and result[key].kind == JString and result[key].getStr() in ["", none]:
      result.delete(key)
  if result{"pins"} != nil and result["pins"].kind == JObject:
    var pins = %*{}
    for key, value in result["pins"].pairs:
      if value.kind == JInt and value.getInt() >= 0:
        pins[key] = value
    if pins.len > 0: result["pins"] = pins else: result.delete("pins")

const ReloadedDeviceKeys = ["cpuMode", "volume", "muted", "soundRoute", "microphoneOff", "inputGain"]
  ## deviceConfig's keys the runtime applies on a reload, never a restart:
  ## the processor speed (cpu_mode_linux.nim) and the sound (sound.nim).

proc withoutCpuMode(node: JsonNode): JsonNode =
  ## deviceConfig as the drivers see it (ReloadedDeviceKeys are the runtime's).
  if node == nil or node.kind != JObject:
    return node
  result = copy(node)
  for key in ReloadedDeviceKeys:
    if result.hasKey(key):
      result.delete(key)

proc runtimeVisibleConfig(node: JsonNode): JsonNode =
  ## frameApi is sync BOOKKEEPING, not runtime config: an echo of the last
  ## payload plus a frame_sync revision the merge freshly stamps on every
  ## call. Comparing it would make every redelivery read as a change.
  result = if node != nil and node.kind == JObject: copy(node) else: %*{}
  if result.hasKey("frameApi"):
    result.delete("frameApi")
  if result.hasKey("deviceConfig"):
    result["deviceConfig"] = canonicalDeviceConfig(result["deviceConfig"])

proc classifyFrameConfigChange*(existing, next: JsonNode): FrameConfigChange =
  let before = runtimeVisibleConfig(existing)
  let after = runtimeVisibleConfig(next)
  result.any = before != after
  if not result.any:
    return
  proc differs(key: string): bool =
    if key == "deviceConfig":
      withoutCpuMode(before{key}) != withoutCpuMode(after{key})
    else:
      before{key} != after{key}
  for key in frameConfigListenerKeys:
    if differs(key):
      result.listeners = true
  for key in frameConfigRestartKeys:
    if differs(key):
      result.restart = true
  result.device = differs("device")
  result.timezone = differs("timeZone")
  result.mounts = differs("mountpoints")

proc previewFrameApiUpdate*(payload: JsonNode): tuple[existing: JsonNode, next: JsonNode, change: FrameConfigChange] =
  ## What persistFrameApiUpdate would write, and how it differs from what is
  ## stored — without writing. The route binds new listeners from `next`
  ## before it persists, so a value the frame cannot serve on never lands
  ## in frame.json.
  withLock frameConfigWriteLock:
    let existing = loadConfigJson()
    let next = frontendFramePayloadToRuntimeConfig(payload, existing)
    result = (existing, next, classifyFrameConfigChange(existing, next))

proc frameApiUpdateChangesConfig*(payload: JsonNode): bool =
  ## Would persistFrameApiUpdate write anything different?
  ##
  ## The cloud client uses this to skip the reload on an idempotent
  ## `set_settings`: every "Upgrade FrameOS / push scenes" click delivers the
  ## full settings object whether or not anything changed, and reloading the
  ## config re-inits the active scene and re-renders the panel — an e-ink
  ## flash and a page of reload/render log lines for a write that changed
  ## nothing.
  if payload == nil or payload.kind != JObject or payload.len == 0:
    return false
  # Scenes ride their own persistence and are never a no-op to skip here.
  if payload.hasKey("scenes"):
    return true
  previewFrameApiUpdate(payload).change.any

proc localNetworkAccessPayload*(): JsonNode =
  ## `GET /api/network/local-access`, and the answer of a successful change.
  # Through the state file's cache, so a change made a moment ago shows here.
  let enabled = resolveLocalNetworkAccess(globalFrameConfig != nil and
    globalFrameConfig.network != nil and globalFrameConfig.network.allowLocalNetworkAccess)
  %*{
    "allowLocalNetworkAccess": enabled,
    # Chromium unsandboxed as root (chromiumScreenshot); same ceremony,
    # second fact.
    "allowShellApps": storedAllowShellApps(),
    "challengePending": activeLocalAccessCode().len > 0,
    "challengeSecondsLeft": localAccessChallengeSecondsLeft(),
  }

proc setShellAppsAccess*(enabled: bool): JsonNode =
  ## Whether chromiumScreenshot may run Chromium unsandboxed where FrameOS runs
  ## as root. Only ever called after the on-panel code has been matched.
  persistAllowShellApps(enabled)
  localNetworkAccessPayload()

proc setLocalNetworkAccess*(enabled: bool): JsonNode =
  ## Applies local network access. Turning it on is only ever called after the on-panel
  ## code has been matched (applyLanAccessChange) — see
  ## frameos/local_access.nim for why the bulk config save is not allowed to
  ## reach this field, and why it is persisted under state/ rather than in
  ## frame.json.
  persistLocalNetworkAccess(enabled)
  # The callers recompute the deny at once (hub_client.refreshLocalNetworkPolicy),
  # and the hub thread would within two seconds regardless.
  localNetworkAccessPayload()

type LanAccessOutcome* = object
  ## One answer of the local network access ceremony, shared by the frame's own admin
  ## API (server/routes/admin_api_routes.nim) and the cloud verbs
  ## (cloud/hub_client.nim) so the two cannot drift. `error` is "" on success
  ## and otherwise the contract's token (docs/cloud-frames-contract.json,
  ## `lan_access_challenge` / `lan_access_set`); `status` is the HTTP status
  ## the route answers with; `payload` is localNetworkAccessPayload() after a
  ## successful change. Never carries the code.
  status*: int
  error*: string
  detail*: string
  payload*: JsonNode

proc lanAccessRefusal(status: int, error, detail: string): LanAccessOutcome =
  LanAccessOutcome(status: status, error: error, detail: detail)

proc startLanAccessChallenge*(device: string,
                              scope = LocalAccessScopeLocalNetwork): LanAccessOutcome =
  ## Shows a fresh code on the panel. `device` is the frame's (frame.json
  ## `device`): a frame with no physical panel has nowhere to show it and
  ## answers `no_panel`; a frame whose wrong-code budget is spent answers
  ## `rate_limited`. The runner picks the new code up within a sleep slice
  ## and repaints (runner.nim), so nothing here asks for a render.
  if not isLocalAccessScope(scope):
    return lanAccessRefusal(400, "invalid_lan_access", "Unknown scope: " & scope)
  if not localAccessPanelDevice(device):
    return lanAccessRefusal(409, "no_panel",
      "This frame has no screen to show a code on, so local network access cannot be turned on.")
  # Before the pending challenge is replaced: a new one must not be a way
  # around the wrong-code budget.
  if localAccessRateLimited():
    return lanAccessRefusal(429, "rate_limited", LocalAccessRateLimitedDetail)
  try:
    let challenge = startLocalAccessChallenge(scope)
    # No "code" anywhere in the answer, on purpose: a caller who could read it
    # without seeing the panel is precisely who this keeps out.
    LanAccessOutcome(status: 200, payload: %*{
      "status": "ok",
      "codeLength": challenge.code.len,
      "expiresInSeconds": LocalAccessChallengeTtlSeconds,
    })
  except CatchableError as error:
    log(%*{"event": "network:local-access:error", "stage": "challenge", "error": error.msg})
    lanAccessRefusal(500, "challenge_failed", "Failed to start the challenge")

proc applyLanAccessChange*(payload: JsonNode): LanAccessOutcome =
  ## `{enabled, code?, scope?}`. Turning a fact off needs no code and clears
  ## any pending challenge; turning it on needs the code on the panel, for the
  ## scope it was shown for, while the wrong-code budget lasts (`rate_limited`
  ## otherwise, local_access.nim). Every check that costs nothing — the shape,
  ## the scope — runs BEFORE the code is looked at, so a malformed request
  ## never spends one of its five tries.
  if payload == nil or payload.kind != JObject:
    return lanAccessRefusal(400, "invalid_lan_access", "Expected an object with `enabled`")
  let enabledNode = payload{"enabled"}
  if enabledNode == nil or enabledNode.kind != JBool:
    return lanAccessRefusal(400, "invalid_lan_access", "`enabled` must be true or false")
  let scopeNode = payload{"scope"}
  var scope = LocalAccessScopeLocalNetwork
  if scopeNode != nil and scopeNode.kind != JNull:
    if scopeNode.kind != JString or not isLocalAccessScope(scopeNode.getStr()):
      return lanAccessRefusal(400, "invalid_lan_access",
        "Unknown scope: " & (if scopeNode.kind == JString: scopeNode.getStr() else: $scopeNode))
    scope = scopeNode.getStr()
  let codeNode = payload{"code"}
  if codeNode != nil and codeNode.kind notin {JString, JNull}:
    return lanAccessRefusal(400, "invalid_lan_access", "`code` must be a string")
  let enabled = enabledNode.getBool()
  if enabled:
    let verdict = consumeLocalAccessCode(
      if codeNode != nil and codeNode.kind == JString: codeNode.getStr() else: "", scope)
    if not verdict.ok:
      # A spent challenge (too many tries, expiry) leaves the panel on its
      # own: the runner sees the code is gone and repaints.
      return lanAccessRefusal(if verdict.error == "rate_limited": 429 else: 403,
        verdict.error, verdict.detail)
  else:
    # Off takes no code, and leaves none behind: whatever challenge was
    # pending comes off the panel (the runner repaints when it notices).
    clearLocalAccessChallenge()
  try:
    let updated =
      if scope == LocalAccessScopeShellApps: setShellAppsAccess(enabled)
      else: setLocalNetworkAccess(enabled)
    log(%*{"event": "network:local-access", "scope": scope, "enabled": enabled})
    LanAccessOutcome(status: 200, payload: updated)
  except CatchableError as error:
    log(%*{"event": "network:local-access:error", "stage": "persist", "scope": scope,
           "error": error.msg})
    lanAccessRefusal(500, "persist_failed", "Failed to save the change")

proc storedFrameApiPayload(configJson: JsonNode): JsonNode =
  if configJson.kind == JObject and configJson{"frameApi"} != nil and configJson{"frameApi"}.kind == JObject:
    return copy(configJson["frameApi"])
  %*{}

proc touchFrameSyncRevision*() =
  let configPath = getConfigFilename()
  var configJson = loadConfigJson()
  if configJson == nil or configJson.kind != JObject:
    configJson = %*{}
  var frameApi = storedFrameApiPayload(configJson)
  let previousRevision = frameApi{frameSyncCurrentRevisionKey}.getStr("")
  if frameApi{frameSyncDeployedRevisionKey}.getStr("").len == 0:
    let deployedRevision = if previousRevision.len > 0: previousRevision else: "legacy-deploy"
    frameApi[frameSyncDeployedRevisionKey] = %deployedRevision
  frameApi[frameSyncCurrentRevisionKey] = %nextFrameSyncRevision(frameApi)
  configJson["frameApi"] = frameApi
  writeTextFileAtomically(configPath, pretty(configJson, indent = 4) & "\n")

proc storedConfigValue(configJson: JsonNode, key: string, fallback: JsonNode): JsonNode =
  if configJson.kind == JObject and configJson.hasKey(key):
    return copy(configJson[key])
  fallback

proc storedApiOrConfigValue(
  configJson: JsonNode, storedFrameApi: JsonNode, apiKey, configKey: string, fallback: JsonNode
): JsonNode =
  if storedFrameApi.kind == JObject and storedFrameApi.hasKey(apiKey):
    return copy(storedFrameApi[apiKey])
  storedConfigValue(configJson, configKey, fallback)

proc storedFrameAdminAuthValue(configJson: JsonNode, storedFrameApi: JsonNode, exposeSecrets: bool): JsonNode =
  let source =
    if storedFrameApi.kind == JObject and storedFrameApi{"frame_admin_auth"} != nil and
        storedFrameApi{"frame_admin_auth"}.kind == JObject:
      storedFrameApi["frame_admin_auth"]
    elif configJson.kind == JObject and configJson{"frameAdminAuth"} != nil and configJson{"frameAdminAuth"}.kind == JObject:
      configJson["frameAdminAuth"]
    else:
      # The runtime's own copy (set by the portal before frame.json has an
      # admin block), as a node of this thread's: auth.nim reads the shared
      # one under its lock and hands back plain values.
      frameAdminAuthSnapshot()

  result = %*{
    "enabled": source{"enabled"}.getBool(false),
  }
  if exposeSecrets:
    result["user"] = %source{"user"}.getStr("")
    result["pass"] = %source{"pass"}.getStr("")

# --- typed config → admin API ------------------------------------------------

proc dumpHook*(s: var string, v: Color) =
  s.add('"' & v.toHtmlHex() & '"')

proc dumpHook*(s: var string, v: PaletteConfig) =
  ## The SPA's Palette shape: colours as "#rrggbb" strings.
  s.add("{\"colors\":[")
  if v != nil:
    for index, (r, g, b) in v.colors:
      if index > 0: s.add(',')
      s.add('"' & rgb(r.uint8, g.uint8, b.uint8).color.toHtmlHex() & '"')
  s.add("]}")

proc frameConfigJson(config: FrameConfig): JsonNode =
  ## A config in frame.json's own spelling (camelCase, defaults applied), via
  ## jsony — no per-section hand serializers. Defaults are applied on a copy
  ## so a hand-built config (tests, embedded builds) reads back exactly like
  ## a loaded one; loadConfig already did this for the runtime's own.
  if config == nil:
    return %*{}
  var complete = FrameConfig()
  complete[] = config[]
  setConfigDefaults(complete)
  parseJson(complete.toJson())

proc requestFrameConfig*(): FrameConfig =
  ## This worker's own parse of frame.json (config.nim, requestConfig). The
  ## admin API's frame payload used to be frameConfigJson(globalFrameConfig),
  ## a reference to every nested object of the live config on every
  ## `GET /api/frames/1`: the auth-cache crash again.
  requestConfig(globalFrameConfig)

proc typedFrameConfigJson(): JsonNode =
  frameConfigJson(requestFrameConfig())

proc apiHttpsProxy(node: JsonNode, exposeSecrets: bool): JsonNode =
  let proxy = objectNodeOrEmpty(node)
  let port = proxy{"port"}.getInt(0)
  %*{
    "enable": proxy{"enable"}.getBool(false),
    "port": if port > 0: port else: 8443,
    "expose_only_port": proxy{"exposeOnlyPort"}.getBool(true),
    "certs": {
      "server": if exposeSecrets: proxy{"serverCert"}.getStr("") else: "",
      "server_key": if exposeSecrets: proxy{"serverKey"}.getStr("") else: "",
      "client_ca": "",
    },
    "server_cert_not_valid_after": newJNull(),
    "client_ca_cert_not_valid_after": newJNull(),
  }

proc apiErrorBehavior(node: JsonNode): JsonNode =
  let behavior = objectNodeOrEmpty(node)
  %*{
    "mode": behavior{"mode"}.getStr("show_error_retry"),
    "retry_seconds": behavior{"retrySeconds"}.getFloat(60),
    "silent_retry_seconds": behavior{"silentRetrySeconds"}.getFloat(60),
    "silent_retry_forever": behavior{"silentRetryForever"}.getBool(false),
    "silent_window_minutes": behavior{"silentWindowMinutes"}.getFloat(10),
    "show_error_retry_seconds": behavior{"showErrorRetrySeconds"}.getFloat(60),
  }

proc apiDeviceConfig(stored: JsonNode, typed: JsonNode): JsonNode =
  ## What frame.json holds, verbatim — the SPA writes far more into
  ## deviceConfig (renderMode, sdCardAssets, ESP32 power keys, pin overrides)
  ## than the runtime types, and the form must read all of it back or its
  ## next save loses it. The typed view only stands in when the file has none.
  if stored != nil and stored.kind == JObject:
    return copy(stored)
  result = objectNodeOrEmpty(typed)
  if result.hasKey("httpUploadUrl"):
    result["uploadUrl"] = result["httpUploadUrl"]
    result.delete("httpUploadUrl")
  if result.hasKey("httpUploadHeaders"):
    result["uploadHeaders"] = result["httpUploadHeaders"]
    result.delete("httpUploadHeaders")
  # -1 is "driver default", not a pin anyone chose; the form shows blanks.
  if result{"pins"} != nil and result["pins"].kind == JObject:
    var pins = %*{}
    for key, value in result["pins"].pairs:
      if value.kind == JInt and value.getInt() >= 0:
        pins[key] = value
    if pins.len > 0: result["pins"] = pins else: result.delete("pins")

proc maskedCopy(node: JsonNode, keys: openArray[string]): JsonNode =
  result = objectNodeOrEmpty(node)
  for key in keys:
    if result.hasKey(key):
      result[key] = %""

proc frameApiPayload*(connectionsState: ConnectionsState, exposeSecrets = false): JsonNode =
  let configPath = getConfigFilename()
  let configJson = loadConfigJson()
  let storedFrameApi = storedFrameApiPayload(configJson)
  let live = typedFrameConfigJson()
  let scenesSource = activeScenesJsonPath()
  var activeConnections = 0
  withLock connectionsState.lock:
    activeConnections = connectionsState.items.len

  # Everything the runtime types, straight from the live config; everything
  # it does not (interval, reboot, buildroot, …) from frame.json / the last
  # saved payload; then the handful whose API shape differs, below.
  result = %*{}
  for (apiKey, configKey) in frameApiKeyMap:
    if live.hasKey(configKey):
      result[apiKey] = live[configKey]
    else:
      result[apiKey] = storedApiOrConfigValue(configJson, storedFrameApi, apiKey, configKey, newJNull())
  result["upload_fonts"] = storedApiOrConfigValue(configJson, storedFrameApi, "upload_fonts", "uploadFonts", %"")
  result["https_proxy"] = apiHttpsProxy(live{"httpsProxy"}, exposeSecrets)
  result["error_behavior"] = apiErrorBehavior(live{"errorBehavior"})
  result["device_config"] = apiDeviceConfig(configJson{"deviceConfig"}, live{"deviceConfig"})
  # The map frame.json holds, not the device's default the runtime runs with
  # when it holds none (device_event_map.nim): a control plane compares this
  # with what it wrote, and "never given one" must read back as null.
  result["event_map"] = storedConfigValue(configJson, "eventMap", newJNull())
  # The stored palette carries the SPA's name/colorNames next to the colours.
  if configJson{"palette"} != nil and configJson["palette"].kind == JObject:
    result["palette"] = copy(configJson["palette"])
  result["frame_admin_auth"] = storedFrameAdminAuthValue(configJson, storedFrameApi, exposeSecrets)
  if not exposeSecrets:
    result["frame_access_key"] = %""
    result["server_api_key"] = %""
    result["network"] = maskedCopy(result{"network"}, ["wifiHotspotPassword"])
    result["agent"] = maskedCopy(result{"agent"}, ["agentSharedSecret"])
    if result{"mountpoints"}{"items"} != nil and result["mountpoints"]["items"].kind == JArray:
      var items: seq[JsonNode] = @[]
      for item in result["mountpoints"]["items"].items:
        items.add(maskedCopy(item, ["password"]))
      result["mountpoints"]["items"] = %items
  if result{"network"} != nil and result["network"].kind == JObject:
    # Provisioning detail, not a setting the form edits.
    result["network"].delete("networkBackend")
  # A Buildroot frame names the board its image was built for, the way cloud
  # enrollment does: a backend adopting a standalone card needs the platform
  # to pick release images, and nothing else on the card records it.
  if result{"mode"}.getStr("") == "buildroot":
    var buildroot = objectNodeOrEmpty(result{"buildroot"})
    if buildroot{"platform"}.getStr("").len == 0:
      let board = detectBoard()
      if board.len > 0:
        buildroot["platform"] = %board
    result["buildroot"] = buildroot

  result["id"] = %frameApiId()
  result["project_id"] = %0
  result["ssh_user"] = %""
  result["ssh_pass"] = %""
  result["ssh_port"] = %22
  result["ssh_keys"] = %*[]
  result["status"] = %"ready"
  result["archived"] = %false
  result["version"] = %compiledFrameOSVersion()
  result["scenes"] = loadScenePayload()
  result[layoutChoiceKey] = %layoutChoiceTold()
  result["last_log_at"] = newJNull()
  result["terminal_history"] = storedApiOrConfigValue(
    configJson, storedFrameApi, "terminal_history", "terminalHistory", %*[])
  result["last_successful_deploy"] = storedApiOrConfigValue(
    configJson, storedFrameApi, "last_successful_deploy", "lastSuccessfulDeploy", newJNull())
  result["last_successful_deploy_at"] = storedApiOrConfigValue(
    configJson, storedFrameApi, "last_successful_deploy_at", "lastSuccessfulDeployAt", newJNull())
  result["frame_sync"] = %*{
    "current_revision": storedFrameApi{frameSyncCurrentRevisionKey}.getStr(""),
    "deployed_revision": storedFrameApi{frameSyncDeployedRevisionKey}.getStr(""),
    "frame_config_modified_at": fileModifiedIso(configPath),
    "scenes_modified_at": fileModifiedIso(scenesSource.path),
  }
  result["active_connections"] = %activeConnections
  # The backend's row carries the scene the frame last reported; the panel
  # marks that tile "Active" on load. Here the runtime IS the source, and
  # without this the badge waited for the next scene change.
  let (activeSceneId, _, _) = getLastPublicSceneState()
  if activeSceneId.string.len > 0:
    result["active_scene_id"] = %activeSceneId.string
  # The last payload the admin saved wins for admins: what they typed is what
  # they read back, richer form state (colorNames, ESP32 fields) included.
  for key in storedFrameApi.keys:
    if exposeSecrets or not result.hasKey(key):
      result[key] = copy(storedFrameApi[key])
  # App service keys never ride the frame payload (see /api/settings, the
  # admin-only reader). This has to come LAST: the echo loop above used to
  # put `settings` back after an earlier delete — for a masked reader
  # precisely because the delete had made the key "absent".
  result.delete("settings")

const frameSyncExposeHeaders = "X-Scene-Id, X-FrameOS-Sync-Changed, X-FrameOS-Sync-Revision, X-FrameOS-Deployed-Revision, X-FrameOS-Frame-Config-Modified-At, X-FrameOS-Scenes-Modified-At, X-FrameOS-Last-Successful-Deploy-At"

proc putHeaderIfPresent(headers: var mummy.HttpHeaders, name: string, value: string) =
  if value.len > 0:
    headers[name] = value

proc addFrameSyncHeaders(headers: var mummy.HttpHeaders) =
  let configPath = getConfigFilename()
  let scenesSource = activeScenesJsonPath()
  let configJson = loadConfigJson()
  let storedFrameApi = storedFrameApiPayload(configJson)
  let currentRevision = storedFrameApi{frameSyncCurrentRevisionKey}.getStr("")
  let deployedRevision = storedFrameApi{frameSyncDeployedRevisionKey}.getStr("")
  let lastSuccessfulDeployAt = storedApiOrConfigValue(
    configJson, storedFrameApi, "last_successful_deploy_at", "lastSuccessfulDeployAt", newJNull()
  ).getStr("")
  let hasChanges = currentRevision.len > 0 and deployedRevision.len > 0 and currentRevision != deployedRevision
  headers["X-FrameOS-Sync-Changed"] = if hasChanges: "1" else: "0"
  putHeaderIfPresent(headers, "X-FrameOS-Sync-Revision", currentRevision)
  putHeaderIfPresent(headers, "X-FrameOS-Deployed-Revision", deployedRevision)
  putHeaderIfPresent(headers, "X-FrameOS-Frame-Config-Modified-At", fileModifiedIso(configPath).getStr(""))
  putHeaderIfPresent(headers, "X-FrameOS-Scenes-Modified-At", fileModifiedIso(scenesSource.path).getStr(""))
  putHeaderIfPresent(headers, "X-FrameOS-Last-Successful-Deploy-At", lastSuccessfulDeployAt)
  headers["Access-Control-Expose-Headers"] = frameSyncExposeHeaders

# The last `/image` PNG, keyed by the driver render it was encoded from.
# Encoding 1920×1080 takes a second on a Pi and several while the runner is
# busy saving a scene snapshot; the admin page asks twice per render (the
# sidebar and the dashboard tile) on two signals (the WebSocket "render" ping
# and the render:done log line), so without this one render cost four
# encodes and the preview pulsed "loading" for most of a minute.
type CachedFrameImage = object
  generation: int
  rotate: int
  flip: string
  source: string
  png: string

var frameImageCacheLock: Lock
initLock(frameImageCacheLock)
var frameImageCache {.guard: frameImageCacheLock.}: CachedFrameImage

proc cachedFrameImagePng(generation: int): tuple[hit: bool, source: string, png: string] {.gcsafe.} =
  ## The PNG encoded for this driver render, if it is the one in the cache.
  ## Generation 0 is "nothing has been pushed to the panel yet" and an odd
  ## one "a push is under way" (channels.nim) — neither is cached, so a frame
  ## that is still booting or refreshing its panel keeps answering live.
  if generation <= 0 or generation mod 2 == 1:
    return (hit: false, source: "", png: "")
  {.gcsafe.}:
    withLock frameImageCacheLock:
      if frameImageCache.generation == generation and frameImageCache.rotate == globalFrameConfig.rotate and
          frameImageCache.flip == globalFrameConfig.flip and frameImageCache.png.len > 0:
        return (hit: true, source: frameImageCache.source, png: frameImageCache.png)
  (hit: false, source: "", png: "")

proc rememberFrameImagePng(generation: int, source: string, png: string) {.gcsafe.} =
  if generation <= 0 or generation mod 2 == 1 or png.len == 0:
    return
  {.gcsafe.}:
    withLock frameImageCacheLock:
      frameImageCache = CachedFrameImage(generation: generation, rotate: globalFrameConfig.rotate,
        flip: globalFrameConfig.flip, source: source, png: png)

when defined(testing):
  var frameDriverPngHook*: proc(rotate: int, flip: string): string {.nimcall, gcsafe.} = nil
    ## Test seam for the drivers' own PNG: no driver is loaded in a test, and
    ## the local network access code's interplay with that PNG is what needs a test.

proc frameDriverPng(rotate: int, flip: string): string =
  when defined(testing):
    if frameDriverPngHook != nil:
      return frameDriverPngHook(rotate, flip)
  drivers.toPng(rotate, flip)

proc frameImageHeaders(sceneId: SceneId, lastUpdate: float): mummy.HttpHeaders =
  ## The headers a `/image` answer carries — the same set for GET and HEAD,
  ## because the admin page reads the sync hints off a HEAD after every
  ## image load and used to get a 405 from the device for its trouble.
  result["Content-Type"] = "image/png"
  result["Content-Disposition"] = &"inline; filename=\"{sceneId}.png\""
  result["X-Scene-Id"] = $sceneId
  addFrameSyncHeaders(result)
  if lastUpdate > 0.0:
    result["Last-Modified"] = format(fromUnix(int64(lastUpdate)), "ddd, dd MMM yyyy HH:mm:ss 'GMT'", utc())

proc buildFrameImageHeadResponse*(request: Request): tuple[status: httpcore.HttpCode, headers: mummy.HttpHeaders, body: string] =
  ## HEAD /image: the GET's headers without encoding anything.
  let (sceneId, _, lastUpdate) = getLastPublicSceneState()
  if shouldReturnNotModified(request.headers, lastUpdate):
    var headers: mummy.HttpHeaders
    headers["X-Scene-Id"] = $sceneId
    addFrameSyncHeaders(headers)
    return (Http304, headers, "")
  (Http200, frameImageHeaders(sceneId, lastUpdate), "")

proc buildFrameImageResponse*(request: Request): tuple[status: httpcore.HttpCode, headers: mummy.HttpHeaders, body: string] =
  let startedAt = epochTime()
  let logImageRequest = globalFrameConfig.debug
  let memoryBefore = if logImageRequest: defaultProcessMemoryUsage() else: newJObject()
  let (sceneId, _, lastUpdate) = getLastPublicSceneState()
  if shouldReturnNotModified(request.headers, lastUpdate):
    var headers: mummy.HttpHeaders
    headers["X-Scene-Id"] = $sceneId
    addFrameSyncHeaders(headers)
    if logImageRequest:
      log(%*{
        "event": "http:image",
        "source": "notModified",
        "status": int(Http304),
        "sceneId": $sceneId,
        "bytes": 0,
        "ms": (epochTime() - startedAt) * 1000.0,
        "processMemoryBefore": memoryBefore,
        "processMemoryAfter": defaultProcessMemoryUsage(),
      })
    return (Http304, headers, "")

  var headers = frameImageHeaders(sceneId, lastUpdate)
  let renderGeneration = driverRenderGenerationValue()
  # A local network access code on the panel (frameos/local_access.nim) is in the
  # drivers' own PNG — e-ink drivers encode the pixels they last sent — but
  # never in the stored last image. While one may be up, answer from the
  # latter only, and do not trust a cached driver PNG either.
  let panelBefore = localAccessPanelMark()
  let cached =
    if panelBefore.shown: (hit: false, source: "", png: "")
    else: cachedFrameImagePng(renderGeneration)
  if cached.hit:
    if logImageRequest:
      log(%*{
        "event": "http:image",
        "source": "cache:" & cached.source,
        "status": int(Http200),
        "sceneId": $sceneId,
        "bytes": cached.png.len,
        "ms": (epochTime() - startedAt) * 1000.0,
        "processMemoryBefore": memoryBefore,
        "processMemoryAfter": defaultProcessMemoryUsage(),
      })
    return (Http200, headers, cached.png)
  var driverPreview = "unknown"
  var driverPreviewError = ""
  try:
    let image =
      if panelBefore.shown: ""
      else: frameDriverPng(360 - globalFrameConfig.rotate, globalFrameConfig.flip)
    if panelBefore.shown or
        (image != "" and localAccessCodeMayBeOnPanel(panelBefore, localAccessPanelMark())):
      # Also when a code went out while the driver was encoding: what it
      # read may be half of the new picture.
      driverPreview = "localAccessCode"
    elif image != "":
      rememberFrameImagePng(renderGeneration, "driver", image)
      if logImageRequest:
        log(%*{
          "event": "http:image",
          "source": "driver",
          "status": int(Http200),
          "sceneId": $sceneId,
          "bytes": image.len,
          "ms": (epochTime() - startedAt) * 1000.0,
          "processMemoryBefore": memoryBefore,
          "processMemoryAfter": defaultProcessMemoryUsage(),
        })
      return (Http200, headers, image)
    else:
      driverPreview = "unavailable"
  except Exception as e:
    driverPreview = "error"
    driverPreviewError = e.msg
  try:
    let image = getLastImagePng()
    rememberFrameImagePng(renderGeneration, "lastImage", image)
    if logImageRequest:
      var payload = %*{
        "event": "http:image",
        "source": "lastImage",
        "status": int(Http200),
        "sceneId": $sceneId,
        "bytes": image.len,
        "ms": (epochTime() - startedAt) * 1000.0,
        "driverPreview": driverPreview,
        "processMemoryBefore": memoryBefore,
        "processMemoryAfter": defaultProcessMemoryUsage(),
      }
      if driverPreviewError.len > 0:
        payload["driverPreviewError"] = %driverPreviewError
      log(payload)
    return (Http200, headers, image)
  except Exception as fallbackError:
    let image = renderError(globalFrameConfig.renderWidth(), globalFrameConfig.renderHeight(),
      &"Error: {$fallbackError.msg}\n{$fallbackError.getStackTrace()}").encodeImage(PngFormat)
    if logImageRequest:
      var payload = %*{
        "event": "http:image",
        "source": "error",
        "status": int(Http200),
        "sceneId": $sceneId,
        "bytes": image.len,
        "ms": (epochTime() - startedAt) * 1000.0,
        "driverPreview": driverPreview,
        "fallbackError": fallbackError.msg,
        "processMemoryBefore": memoryBefore,
        "processMemoryAfter": defaultProcessMemoryUsage(),
      }
      if driverPreviewError.len > 0:
        payload["driverPreviewError"] = %driverPreviewError
      log(payload)
    return (Http200, headers, image)

proc renderControlPage*(request: Request) =
  var fieldsHtml = ""
  var fieldsMeta = newJArray()
  let (currentSceneId, values, fields, _) = getLastPublicState()

  # Values used for showIf checks: field defaults overlaid with current state
  var showIfValues = %*{}
  for field in fields:
    if not field.value.isNil and field.value.kind != JNull:
      showIfValues[field.name] = field.value
  if not values.isNil and values.kind == JObject:
    for key in values.keys:
      showIfValues[key] = values[key]

  for field in fields:
    let key = field.name
    let label = if field.label != "": field.label else: key
    let placeholder = field.placeholder
    let fieldType = field.fieldType
    let value = if values.hasKey(key): values{key} else: field.value
    var stringValue =
      if value.isNil or value.kind == JNull: ""
      elif fieldType == "integer": $value.getInt()
      elif fieldType == "float": $value.getFloat()
      elif fieldType == "boolean": $value.getBool()
      elif value.kind == JString: value.getStr()
      else: $value

    var fieldMeta = %*{"name": key, "type": fieldType}
    if field.secret:
      # Never written into the page: whoever holds the access key may set a
      # secret field, not read it. Left empty it is left as it is (the page's
      # script sends no value for it).
      stringValue = ""
      fieldMeta["secret"] = %true
    if not field.showIf.isNil and field.showIf.kind == JArray and field.showIf.len > 0:
      fieldMeta["showIf"] = field.showIf
    fieldsMeta.add(fieldMeta)

    let hiddenStyle =
      if shouldShowField(field.showIf, showIfValues, key): ""
      else: " style='display:none'"
    fieldsHtml.add(fmt"<div class='state-field' id='stateField--{h($key)}'{hiddenStyle}>")
    fieldsHtml.add(fmt"<label for='{h($key)}'>{h(label)}</label><br/>")
    if field.secret:
      fieldsHtml.add(fmt"<input type='password' id='{h($key)}' placeholder='(unchanged)' autocomplete='off' value='' /><br/><br/>")
    elif fieldType == "text":
      fieldsHtml.add(fmt"<textarea id='{h($key)}' placeholder='{h(placeholder)}' rows=5>{h(stringValue)}</textarea><br/><br/>")
    elif fieldType == "select" or fieldType == "boolean" or fieldType == "font":
      fieldsHtml.add(fmt"<select id='{h($key)}' placeholder='{h(placeholder)}'>")
      {.gcsafe.}:
        let options = if fieldType == "boolean":
          @[StateFieldOption(value: "true", label: "true"), StateFieldOption(value: "false", label: "false")]
        elif fieldType == "font":
          getAvailableFonts(liveConfigValue(assetsPath)).mapIt(StateFieldOption(value: it, label: it))
        else:
          field.options
      for option in options:
        let selected = if option.value == stringValue: " selected" else: ""
        let optionLabel = if option.label != "": option.label else: option.value
        fieldsHtml.add(fmt"<option value='{h(option.value)}'{selected}>{h(optionLabel)}</option>")
      fieldsHtml.add("</select><br/><br/>")
    elif fieldType == "date":
      fieldsHtml.add(fmt"<input type='date' id='{h($key)}' placeholder='{h(placeholder)}' value='{h(stringValue)}' /><br/><br/>")
    else:
      fieldsHtml.add(fmt"<input type='text' id='{h($key)}' placeholder='{h(placeholder)}' value='{h(stringValue)}' /><br/><br/>")
    fieldsHtml.add("</div>")

  var sceneOptionsHtml = ""
  var allSceneOptions: seq[tuple[id: SceneId, name: string]]
  var seenSceneIds = initTable[string, bool]()

  proc addSceneOption(sceneId: SceneId, sceneName: string) =
    let sceneIdString = sceneId.string
    if seenSceneIds.hasKey(sceneIdString):
      return
    seenSceneIds[sceneIdString] = true
    allSceneOptions.add((id: sceneId, name: sceneName))

  var dynamicSceneOptions: seq[tuple[id: SceneId, name: string]]
  {.gcsafe.}:
    dynamicSceneOptions = getDynamicSceneOptions()
  for (sceneId, sceneName) in dynamicSceneOptions:
    addSceneOption(sceneId, sceneName)

  allSceneOptions.sort(proc(a, b: tuple[id: SceneId, name: string]): int =
    result = cmpIgnoreCase(a.name, b.name)
    if result == 0:
      result = cmp(a.id.string, b.id.string)
  )

  for sceneOption in allSceneOptions:
    let selected = if sceneOption.id == currentSceneId: " selected" else: ""
    sceneOptionsHtml.add(
      fmt"<option value='{h(sceneOption.id.string)}'{selected}>{h(sceneOption.name)}</option>"
    )

  fieldsHtml.add("<input type='submit' id='setSceneState' value='Set Scene State'>")
  # Keep the metadata JSON inert inside the <script> block AND as HTML, in
  # case field text carries a template placeholder that relocates it
  let fieldsMetaJson = ($fieldsMeta).replace("<", "\\u003c")
  {.gcsafe.}:
    let frameName = liveConfigValue(name)
    # Single pass: substituted content (which may contain user-supplied
    # text) is never rescanned for the other placeholders
    let controlHtml = getWebAsset("assets/compiled/web/control.html").multiReplace(
      ("/*$$fieldsHtml$$*/", fieldsHtml),
      ("[/*$$fieldsMetaJson$$*/]", fieldsMetaJson),
      ("/*$$sceneOptionsHtml$$*/", sceneOptionsHtml),
      ("Frame Control", if frameName != "": h(frameName) else: "Frame Control"))
    request.respond(int(Http200), pageHeaders(), controlHtml)

proc appsPayload*(): string =
  appsAsset.getAppsJson()

proc withoutSecretFields(sceneId: SceneId, state: JsonNode) =
  ## A scene's public state less its secret-typed fields (`secret: true` on
  ## the field): what the frame access key reads. The key sets a scene's
  ## fields; it is not shown the tokens somebody else typed into them.
  if state.isNil or state.kind != JObject:
    return
  for field in publicStateFieldsCopy(sceneId):
    if field.secret and state.hasKey(field.name):
      state.delete(field.name)

proc frameStatePayload*(exposeSecrets: bool): tuple[sceneId: SceneId, state: JsonNode] =
  let (sceneId, state, _) = getLastPublicSceneState()
  if not exposeSecrets:
    withoutSecretFields(sceneId, state)
  (sceneId: sceneId, state: state)

proc frameStatesPayload*(exposeSecrets: bool): tuple[sceneId: SceneId, states: JsonNode] =
  result = getAllPublicStates()
  if not exposeSecrets and not result.states.isNil and result.states.kind == JObject:
    for sceneId, state in result.states.pairs:
      withoutSecretFields(SceneId(sceneId), state)

proc uploadedScenesPayload*(): JsonNode =
  getUploadedScenePayload()

proc deviceScenesPayload*(): JsonNode =
  ## Every scene this frame holds, as the JSON its owner would export: the
  ## answer to the cloud's `scenes_get` (docs/cloud-frames.md).
  ## `{"scenes": [...], "skipped_compiled": 0}`.
  ##
  ## The uploaded set comes first and wins an id both stores hold, as in the
  ## frame's scene registry: it is what the frame was last handed (a local
  ## upload, or a provider's push). `skipped_compiled` stays on the wire for
  ## the readers written before 2026.12.0, which had compiled scenes to count:
  ## every scene is interpreted now, an old "compiled" stamp included.
  var scenes = newJArray()
  var seen: seq[string] = @[]

  proc consider(scene: JsonNode) =
    if scene == nil or scene.kind != JObject:
      return
    let sceneId = scene{"id"}.getStr("")
    if sceneId.len == 0 or sceneId in seen:
      return
    seen.add(sceneId)
    scenes.add(scene)

  {.gcsafe.}:
    for scene in getUploadedScenePayload():
      consider(scene)
  for scene in loadScenePayload():
    consider(scene)
  result = %*{"scenes": scenes, "skipped_compiled": 0}
