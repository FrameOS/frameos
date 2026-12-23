## The settings panel's frame page on a Linux frame (system/sceneSettings,
## docs/scene-settings.md "The frame page"): the facts it shows and what it
## sets. The ESP32's twin is embedded/esp32/main/fos_frame_settings.c.
##
## - Wi-Fi goes through the portal's own code (portal.nim: NetworkManager or
##   wpa_supplicant, whichever the image runs), on a thread of its own: a
##   scan or a join takes seconds, and the runner draws the panel meanwhile.
## - The rotation and the scale go through the persist a cloud `set_settings`
##   takes (server/api.nim), then a reload or a restart, whichever the change
##   needs. One `settings:frame` line says what was set, for a backend to
##   adopt (app/utils/frame_settings_adopt.py); the cloud follows the hello's
##   hardware report (cloud/enrollment.nim hardwarePayload).
## - Bluetooth keyboards and mice go through BlueZ on a worker of their own
##   (bluetooth_linux.nim), offered where the evdev driver reads what they
##   type: the ESP32's facts and actions, so the page is one page.
## - The page is offered while the frame's control plane leaves
##   `frameSettingsOnScreen` on, or an unlock file is on the boot partition
##   (frame_settings_lock.nim).
##
## Threads: the hooks run on the runner thread and read the config the hooks
## are handed at install (a value: the frame.json on disk, read again, is the
## truth). The worker gets the runtime by handle (portal.nim RuntimeHandle)
## and hands back plain values under `factsLock`. No ref crosses.

import std/[algorithm, json, locks, os, osproc, strutils, times]
import frameos/types
import frameos/channels
import frameos/config
import frameos/events_gen
import frameos/portal as netportal
import frameos/frame_settings_lock
import frameos/cloud/link_state
import frameos/local_access
from frameos/cloud/device_flow import activeLinkCode, writePendingLinkCode, pendingLinkCodeQueued,
  clearPendingLinkCode, loadPendingLinkCode, dropPanelLinkAtStart, PANEL_LINK_SECONDS, cloudRequest
from frameos/cloud/hub_client import refreshLocalNetworkPolicy
from frameos/cloud/enrollment import otherControlPlaneActive, loadPendingEnrollment, requestEnrollmentNudge
import frameos/server/api
import frameos/frame_service_keys
from frameos/utils/system import readFileNoFollow, writePrivateFile
from frameos/upgrade import installedFrameOSVersion
import frameos/about_linux
import frameos/epaper_waveforms
import frameos/frame_settings_hooks
import frameos/frame_access_key
from frameos/utils/url import frameLink, linkHost, primaryIpAddress, publicBaseUrl
import frameos/sound
from frameos/tones import playTones
import frameos/input_sources
when not defined(android):
  import frameos/bluetooth_linux

const
  MaxNetworks = 64 ## as many as the ESP32 lists
  ServiceKeysPath* = "./state/service_keys.json"
    ## The service keys typed on the frame page (frame_service_keys.nim): under state/,
    ## which no deploy rewrites, as the frame's own and no plane's.
  ScanFreshSeconds = 30.0 ## a scan when the page comes up, unless one is this fresh

var brightnessPath* = "./state/brightness"
  ## The backlight's percent set on the frame page, put back at every start
  ## (the kernel forgets it): under state/, the frame's own and no plane's.

type
  JobKind = enum jkStatus, jkScan, jkJoin, jkUnlink, jkHotspotOn, jkHotspotOff
  Job = object
    kind: JobKind
    ssid, password: string

  WifiFacts = object
    ## What the worker last found, as values.
    known: bool       ## a status has been read
    device: string    ## "" = no Wi-Fi to set here
    connected: bool
    hotspot: bool
    ssid, hotspotSsid, ip: string
    networks: seq[string]
    scannedAt: float
    scanning, joining: bool
    asked: string     ## the network the last join was for, until the frame is on it
    switching: string ## the setup hotspot on its way: "on", "off", or ""
    note: string      ## what the last join could not do

var
  factsLock: Lock
  facts: WifiFacts
  jobs: Channel[Job]
  worker: Thread[netportal.RuntimeHandle]
  workerStarted = false
  pageOpen = false ## guarded by factsLock: redraw on news only while it shows
  runtime: netportal.RuntimeHandle
  liveConfig: pointer
    ## The runtime's FrameConfig, uncounted (portal.nim's RuntimeHandle says
    ## why): it lives as long as the process, and only the runner writes it.

initLock(factsLock)

proc nowSeconds(): float = epochTime()

proc byName(a, b: string): int = cmp(a.toLowerAscii(), b.toLowerAscii())

proc addressOf(device: string): string =
  ## The device's IPv4 address, from `ip` (iproute2 and busybox both).
  if device.len == 0:
    return ""
  try:
    let (output, rc) = execCmdEx("ip -4 addr show dev " & quoteShell(device))
    if rc != 0:
      return ""
    for line in output.splitLines():
      let parts = line.strip().splitWhitespace()
      if parts.len >= 2 and parts[0] == "inet":
        return parts[1].split('/')[0]
  except CatchableError:
    discard

proc news() =
  ## Something changed under the page: draw it again if it shows.
  var open = false
  withLock factsLock:
    open = pageOpen
  if open:
    sendEvent(evRender, newJObject(), eoSystem)

proc readStatus(handle: netportal.RuntimeHandle) {.gcsafe.} =
  {.cast(gcsafe).}:
    let frameOS {.cursor.} = cast[FrameOS](pointer(handle))
    let device = netportal.getWifiDevice()
    var status: JsonNode
    try:
      status = netportal.activeConnectionStatus(frameOS)
    except CatchableError:
      status = %*{}
    let hotspot = netportal.hotspotUp(frameOS)
    let ssid = status{"ssid"}.getStr()
    let connected = status{"connected"}.getBool() and not hotspot
    let ip = if connected: addressOf(device) else: ""
    let hotspotSsid = block:
      let config = netportal.portalRequestConfig(frameOS)
      if config != nil and config.network != nil: config.network.wifiHotspotSsid else: ""
    withLock factsLock:
      facts.known = true
      facts.device = device
      facts.connected = connected
      facts.hotspot = hotspot
      # On the hotspot the network the radio is on is the hotspot: never one to
      # join, and the page would offer it as the frame's own.
      if hotspot:
        if facts.ssid == hotspotSsid: facts.ssid = ""
      elif ssid.len > 0 or not connected:
        facts.ssid = ssid
      if connected and not facts.joining and facts.ssid == facts.asked:
        facts.asked = ""
      facts.hotspotSsid = hotspotSsid
      facts.ip = ip

proc scan(handle: netportal.RuntimeHandle) {.gcsafe.} =
  {.cast(gcsafe).}:
    let frameOS {.cursor.} = cast[FrameOS](pointer(handle))
    var names: seq[string]
    try:
      names = netportal.availableNetworks(frameOS)
    except CatchableError:
      names = @[]
    names.sort(byName)
    if names.len > MaxNetworks:
      names.setLen(MaxNetworks)
    withLock factsLock:
      facts.networks = names
      facts.scannedAt = nowSeconds()
      facts.scanning = false

proc join(handle: netportal.RuntimeHandle, ssid, password: string) {.gcsafe.} =
  {.cast(gcsafe).}:
    let frameOS {.cursor.} = cast[FrameOS](pointer(handle))
    var ok = false
    try:
      let config = netportal.portalRequestConfig(frameOS)
      # A frame on its setup hotspot lets it go first, as the portal's form
      # does, and raises it again when the join fails.
      let hotspot = netportal.hotspotUp(frameOS)
      if hotspot:
        netportal.stopAp(frameOS)
        netportal.awaitNetworkInRange(frameOS, ssid)
      # The panel stays up: no switch to the first scene after the join.
      ok = netportal.attemptConnect(frameOS, config, ssid, password, showFirstScene = false)
      if ok:
        requestEnrollmentNudge()
      elif hotspot:
        netportal.startAp(frameOS, config, showScene = false)
    except CatchableError:
      ok = false
    withLock factsLock:
      facts.joining = false
      facts.note = if ok: "" else: "Could not join \xe2\x80\x9c" & ssid & "\xe2\x80\x9d"
      if ok:
        facts.ssid = ssid
    log(%*{"event": "settings:frame:wifi", "origin": "panel", "ok": ok})

proc switchHotspot(handle: netportal.RuntimeHandle, on: bool) {.gcsafe.} =
  ## The setup hotspot raised or let go from the frame page. On, the frame
  ## leaves its network and shows how a phone joins the hotspot, until a join
  ## works, the hotspot's time is up or it is turned off here; off, it goes
  ## back to the network it had.
  {.cast(gcsafe).}:
    let frameOS {.cursor.} = cast[FrameOS](pointer(handle))
    var ok = false
    try:
      let config = netportal.portalRequestConfig(frameOS)
      if on:
        netportal.startAp(frameOS, config)
        ok = netportal.hotspotUp(frameOS)
      else:
        netportal.stopAp(frameOS)
        ok = not netportal.hotspotUp(frameOS)
      if ok != on:
        netportal.restoreStation(frameOS, netportal.effectiveWifiCountry(config))
    except CatchableError:
      ok = false
    withLock factsLock:
      facts.switching = ""
      facts.note = if ok: "" elif on: "Could not turn the setup hotspot on"
                   else: "Could not turn the setup hotspot off"
    log(%*{"event": "settings:frame:hotspot", "origin": "panel", "on": on, "ok": ok})

proc unlink() {.gcsafe.} =
  ## The frame page's Unlink, asked twice there (docs/scene-settings.md
  ## "Unlinking"), on the worker: the plane being left hears it first, then
  ## the frame forgets it, as the admin page's Disconnect (the cloud) and a
  ## Save that clears the server (a backend) do. The scenes stay.
  # Nothing shared: each read is its own parse, and the config is a private copy.
  {.cast(gcsafe).}:
    var
      cloudLinked = false
      providerUrl = ""
      accessToken = ""
    withLock cloudLinkLock:
      let state = loadCloudLinkState()
      if isManagedLink(state) or state{"status"}.getStr() == "connected":
        cloudLinked = true
        providerUrl = providerUrlFromState(state)
        accessToken = state{"access_token"}.getStr()
    if cloudLinked:
      if accessToken.len > 0:
        try:
          discard cloudRequest(providerUrl, "/api/backends/unlink", accessToken = accessToken, body = %*{})
        except CatchableError:
          discard # it leaves while the cloud is down too
      withLock cloudLinkLock:
        let state = loadCloudLinkState()
        resetLinkState(state)
        saveCloudLinkState(state)
      clearPendingLinkCode()
      refreshLocalNetworkPolicy(requestFrameConfig())
      log(%*{"event": "settings:frame:unlink", "origin": "panel", "plane": "cloud"})
      sendEvent(evRender, newJObject(), eoSystem)
      return
    let payload = %*{"server_host": ""}
    let preview = previewFrameApiUpdate(payload)
    if preview.existing{"serverHost"}.getStr().len == 0:
      return
    let notice = backendChangeNotice(preview.existing, preview.next)
    if notice != nil:
      log(notice)
      discard notifyPreviousBackend(preview.existing, notice)
    persistFrameApiUpdate(payload)
    log(%*{"event": "settings:frame:unlink", "origin": "panel", "plane": "backend"})
    sendEvent(evRestart, newJObject(), eoSystem)

proc workerLoop(handle: netportal.RuntimeHandle) {.thread.} =
  while true:
    let job = jobs.recv()
    case job.kind
    of jkStatus: readStatus(handle)
    of jkScan:
      readStatus(handle)
      scan(handle)
    of jkJoin:
      join(handle, job.ssid, job.password)
      readStatus(handle)
    of jkHotspotOn, jkHotspotOff:
      switchHotspot(handle, job.kind == jkHotspotOn)
      readStatus(handle)
    of jkUnlink:
      try:
        unlink()
      except Exception as error:
        log(%*{"event": "settings:frame:unlink:error", "origin": "panel", "error": error.msg})
    news()

proc queue(job: sink Job) =
  if not workerStarted:
    jobs.open()
    createThread(worker, workerLoop, runtime)
    workerStarted = true
  jobs.send(job)

# ------------------------------------------------------------------ the hooks

var
  hookConfig {.threadvar.}: FrameConfig
  hookGeneration {.threadvar.}: int

proc runnerConfig(): FrameConfig =
  ## The runner thread's own copy of frame.json (readConfig: nothing shared),
  ## read again whenever the live one moved (a save here, a deploy, a push).
  {.cast(gcsafe).}:
    let generation = currentFrameConfigGeneration()
    if hookConfig.isNil or generation != hookGeneration:
      try:
        hookConfig = readConfig()
        hookGeneration = generation
      except CatchableError:
        discard
    hookConfig

proc managedBy(config: FrameConfig): string =
  try:
    if isManagedLink(loadCloudLinkState()):
      return "FrameOS Cloud"
  except CatchableError:
    discard
  if config != nil and config.serverHost.len > 0 and config.serverApiKey.len > 0:
    return "FrameOS backend"

proc cloudLinkFacts(): tuple[managed, connecting, connected: bool, providerUrl: string] =
  ## The cloud link as the page needs it: enrolled, a device flow under way,
  ## linked at all (a direct link that manages nothing still holds the
  ## frame's one link), and the provider a new link goes to.
  try:
    withLock cloudLinkLock:
      let state = loadCloudLinkState()
      result.managed = isManagedLink(state)
      result.connecting = state{"status"}.getStr() == "connecting"
      result.connected = state{"status"}.getStr() == "connected"
      result.providerUrl = providerUrlFromState(state)
  except CatchableError:
    result.providerUrl = DEFAULT_CLOUD_PROVIDER_URL

proc linkFacts(config: FrameConfig, f: WifiFacts, result: JsonNode) =
  ## Connecting a control plane from the frame page (docs/scene-settings.md
  ## "Connecting the frame"): offered to a frame no plane holds and that has a
  ## panel to show the code on (it is a presence code: the runner keeps no
  ## picture while one shows, so a frame that is only a picture could never
  ## show it), and, while one is under way, its code, where it is entered and
  ## what the page's QR code says: the cloud's page with the code in it, or
  ## the frame's address and code, which the backend's Adopt frame form takes
  ## pasted.
  let
    cloud = cloudLinkFacts()
    code = activeLinkCode()
    adoptCode = if pendingLocalAccessScope() == LocalAccessScopeAdopt: activeLocalAccessCode() else: ""
    linking = code.active or cloud.connecting or pendingLinkCodeQueued()
  if adoptCode.len > 0:
    let
      host = if f.connected and f.ip.len > 0: f.ip else: config.frameHost
      where = if config.framePort in [0, 80]: host else: host & ":" & $config.framePort
    result["link"] = %*{"to": "backend", "code": adoptCode, "where": where, "qr": where & " " & adoptCode}
  elif linking:
    var where = code.verificationUri
    if where.len == 0: where = code.verificationUriComplete.split('?')[0]
    let scheme = where.find("://")
    if scheme >= 0: where = where[scheme + 3 .. ^1]
    result["link"] = %*{"to": "cloud", "code": code.userCode, "where": where,
      "qr": if code.verificationUriComplete.len > 0: code.verificationUriComplete else: code.verificationUri}
    # Where it goes, which the page shows and lets be changed, and why the
    # queued link has no code if it stopped or has had no answer
    # (device_flow.nim deviceFlowTick).
    let pending = loadPendingLinkCode()
    var server = cloud.providerUrl
    if pending != nil:
      let queued = normalizeProviderUrl(pending{"provider_url"}.getStr())
      if queued.len > 0: server = queued
      if not code.active and pending{"failed"}.getStr().len > 0:
        result["link"]["failed"] = pending{"failed"}
        result["link"]["detail"] = %pending{"detail"}.getStr()
    result["link"]["server"] = %server
  if not linking and adoptCode.len == 0 and (cloud.managed or cloud.connected or managedBy(config).len > 0):
    # Leaving the plane that manages it (the page asks twice).
    result["actions"].add %"unlink"
  if linking or adoptCode.len > 0 or cloud.managed or cloud.connected or f.hotspot or
      managedBy(config).len > 0 or loadPendingEnrollment() != nil or not localAccessPanelDevice(config.device):
    return
  # A serverHost alone is a frame waiting to be adopted (the setup portal's
  # "backend" mode), which only the backend's adoption finishes; the cloud
  # refuses to enroll it (enrollment.nim otherControlPlaneActive).
  if not otherControlPlaneActive(config):
    result["actions"].add %"linkCloud"
  result["actions"].add %"adopt"

proc localApiFacts(config: FrameConfig, f: WifiFacts, manager: string, result: JsonNode) =
  ## The frame's own HTTP API (docs/local-api.md): where it answers and who
  ## may call it, and, while somebody at the frame asked for it, its access
  ## key and the control page's link with the key in it. The key is offered
  ## only where there is a panel to show it on: a frame that is only a
  ## picture would hand it to whoever fetches the picture. A backend keeps
  ## the key itself and deploys it, so there a new one is made in the backend.
  var ip = primaryIpAddress()
  if ip.len == 0 and f.connected: ip = f.ip
  let api = %*{"url": publicBaseUrl(config, linkHost(config, ip)), "access": config.frameAccess}
  result["localApi"] = api
  if config.frameAccess == "public" or not localAccessPanelDevice(config.device):
    return
  if config.frameAccessKey.len == 0 and not liveConfig.isNil:
    # Minted at the start and not written down (frame_access_key.nim).
    let live {.cursor.} = cast[FrameConfig](liveConfig)
    config.frameAccessKey = live.frameAccessKey
  if config.frameAccessKey.len == 0:
    return
  result["actions"].add %"showAccessKey"
  if accessKeyShowing():
    api["key"] = %config.frameAccessKey
    api["link"] = %frameLink(config, true, ip)
  if manager != "FrameOS backend":
    result["actions"].add %"newAccessKey"

proc newAccessKey() =
  ## Another access key in place of the frame's: the old one opens nothing
  ## from here on. In frame.json first, so what the page shows is what the
  ## next start has too.
  let config = runnerConfig()
  if config.isNil or managedBy(config) == "FrameOS backend" or config.frameAccess == "public" or
      not localAccessPanelDevice(config.device):
    return
  var note = ""
  try:
    let key = newFrameAccessKey()
    persistFrameAccessKey(key)
    if not liveConfig.isNil:
      let live {.cursor.} = cast[FrameConfig](liveConfig)
      withLiveConfigLock:
        live.frameAccessKey = key
    noteFrameConfigChanged()
    showAccessKey()
    log(%*{"event": "settings:frame:accessKey", "origin": "panel"})
  except CatchableError as error:
    note = "Could not save a new access key"
    log(%*{"event": "settings:frame:accessKey:error", "origin": "panel", "error": error.msg})
  withLock factsLock:
    facts.note = note

proc accessKeyAction(action: string): bool =
  ## The Local API section's buttons; false for any other action.
  case action
  of "showAccessKey": showAccessKey()
  of "hideAccessKey": hideAccessKey()
  of "newAccessKey": newAccessKey()
  else: return false
  sendEvent(evRender, newJObject(), eoSystem)
  true

proc linuxFrameSettingsRead*(): JsonNode {.nimcall, gcsafe, raises: [].} =
  {.cast(gcsafe).}:
    try:
      let config = runnerConfig()
      if config == nil or not framePageOffered(config):
        return nil
      var f: WifiFacts
      when not defined(android):
        withLock factsLock:
          f = facts
      result = %*{"rotate": config.rotate, "renderScale": config.renderScale,
        "version": installedFrameOSVersion(), "actions": ["restart"]}
      let bright = backlightPercent()
      if bright >= 0:
        result["brightness"] = %bright
      # The sound (docs/audio.md): the level as the runtime has it now (a bar
      # being dragged is not in frame.json yet), the outputs and the route.
      # Only where there is something to hear it on, or one was chosen.
      let live {.cursor.} = if liveConfig.isNil: config else: cast[FrameConfig](liveConfig)
      let outputs = soundOutputsJson()
      if outputs.len > 0:
        let sound = live.soundSettings()
        result["volume"] = %sound.volume
        result["muted"] = %sound.muted
        result["soundOutputs"] = outputs
        result["soundMedia"] = %sound.media
        result["soundFeedback"] = %sound.feedback
        # The mixer: every source by its key at its own level.
        result["soundSources"] = soundSourcesJson()
      # The microphones (docs/audio.md "Microphones"): where there is one, or
      # one was chosen. A Pi has no voice chat: no `soundVoice`.
      let inputs = soundInputsJson(live)
      if inputs.len > 0:
        let microphone = live.microphoneSettings()
        result["soundInputs"] = inputs
        result["microphoneOff"] = %microphone.off
        result["inputGain"] = %microphone.gain
        result["soundRecord"] = %microphone.record
      # A panel with an experimental waveform (docs/epaper-waveforms.md)
      # offers the ones it has; the page has the words and the credits.
      let
        panel = panelOfDevice(config.device)
        waves = epaperWaveformsForPanel(panel)
      if waves.len > 1:
        result["epaperWaveform"] = %epaperWaveformForPanel(config.deviceConfig.epaperWaveform, panel).id
        result["epaperWaveformOptions"] = %config.deviceConfig.epaperWaveformOptions
        var ids = newJArray()
        for wave in waves:
          ids.add %wave.id
        result["epaperWaveforms"] = ids
      let manager = managedBy(config)
      if manager.len > 0:
        result["managedBy"] = %manager
      # Android owns the radio (the app joins networks and shows their state),
      # so the page keeps rotation and scale and offers no Wi-Fi block.
      when not defined(android):
        if f.note.len > 0:
          result["note"] = %f.note
        if not f.known or f.device.len > 0:
          let state =
            if f.joining: "connecting"
            elif f.hotspot: "hotspot"
            elif f.connected: "connected"
            elif f.ssid.len == 0: "unset"
            else: "off"
          var wifi = %*{"state": state, "ssid": (if f.joining: f.asked else: f.ssid), "scanning": f.scanning,
            # The runtime never holds the password (NetworkManager or the
            # supplicant does): an empty one is an open network.
            "password": false, "networks": f.networks}
          if f.hotspot:
            wifi["hotspot"] = %f.hotspotSsid
          # Picked, and not joined (yet): what the page's field goes on saying.
          if f.asked.len > 0:
            wifi["asked"] = %f.asked
          if f.switching.len > 0:
            wifi["switching"] = %f.switching
          elif f.known and not f.joining:
            result["actions"].add %(if f.hotspot: "hotspotOff" else: "hotspotOn")
          if f.connected and f.ip.len > 0:
            wifi["ip"] = %f.ip
          result["wifi"] = wifi
        # Bluetooth keyboards and mice, where the evdev driver opens them as
        # they connect (an e-paper Pi's image loads none: nothing would read
        # what they type). Absent with no BlueZ or no adapter.
        if "evdev" in inputSourceNames():
          let bluetooth = bluetoothFacts()
          if bluetooth != nil:
            result["bluetooth"] = bluetooth
          if f.note.len == 0 and bluetoothNote().len > 0:
            result["note"] = %bluetoothNote()
      # What the frame is (about_linux.nim), and where the plane that
      # manages it is.
      var about = linuxAboutFacts(f.device)
      if manager == "FrameOS backend":
        about["server"] = %(normalizeServerScheme(config.serverScheme, config.serverPort) & "://" &
          config.serverHost & ":" & $config.serverPort)
      elif manager.len > 0:
        about["server"] = %cloudLinkFacts().providerUrl
      result["about"] = about
      linkFacts(config, f, result)
      localApiFacts(config, f, manager, result)
    except Exception:
      result = nil

proc endPendingLinks() =
  ## A link under way ends: a device flow still waiting for its code to be
  ## entered (or one queued, or stopped), and an adoption code. Never a link
  ## made, never a local network access code.
  clearPendingLinkCode()
  withLock cloudLinkLock:
    let state = loadCloudLinkState()
    if state{"status"}.getStr() == "connecting" and not isManagedLink(state):
      resetLinkState(state)
      saveCloudLinkState(state)
  clearLocalAccessChallenge(LocalAccessScopeAdopt)

proc linuxFrameSettingsAction*(action: string) {.nimcall, gcsafe, raises: [].} =
  {.cast(gcsafe).}:
    try:
      if action == "close":
        hideAccessKey() # it is on the screen only while its page is
      if accessKeyAction(action):
        return
      when defined(android):
        # Nothing else here has a job: Wi-Fi is the app's (the page offers no Wi-Fi
        # block), and the update buttons are drawn only with an update state,
        # which this host does not report.
        return
      case action
      of "open":
        var fresh = false
        withLock factsLock:
          pageOpen = true
          if not facts.joining:
            facts.asked = "" # what an earlier visit could not join
          fresh = facts.scanning or nowSeconds() - facts.scannedAt < ScanFreshSeconds
          if not fresh:
            facts.scanning = true
        queue(Job(kind: if fresh: jkStatus else: jkScan))
        when not defined(android):
          if "evdev" in inputSourceNames():
            bluetoothPageOpen(true)
      of "scan":
        withLock factsLock:
          facts.scanning = true
        queue(Job(kind: jkScan))
      of "close":
        withLock factsLock:
          pageOpen = false
        when not defined(android):
          bluetoothPageOpen(false)
        # Left the page, however (Back, the scene's settings, another scene,
        # a window beside it): a pairing code lives only while its page is up
        # (docs/scene-settings.md "Connecting the frame").
        endPendingLinks()
      of "hotspotOn", "hotspotOff":
        var busy = false
        withLock factsLock:
          busy = facts.joining or facts.switching.len > 0
          if not busy:
            facts.switching = if action == "hotspotOn": "on" else: "off"
            facts.note = ""
        if not busy:
          queue(Job(kind: if action == "hotspotOn": jkHotspotOn else: jkHotspotOff))
          sendEvent(evRender, newJObject(), eoSystem)
      of "unlink":
        queue(Job(kind: jkUnlink))
      of "linkCloud", "adopt", "cancelLink":
        # Connecting a control plane (docs/scene-settings.md "Connecting the
        # frame"): whatever was under way ends (a device flow still waiting
        # for its code to be approved, an adoption code; never a link made or
        # a local network access code), and the one asked for starts. The hub
        # thread runs the device flow (device_flow.nim deviceFlowTick): no
        # network on the runner. The page shows either code.
        endPendingLinks()
        let config = runnerConfig()
        let cloud = cloudLinkFacts()
        if action != "cancelLink" and config != nil and localAccessPanelDevice(config.device) and
            not cloud.managed:
          if action == "adopt":
            discard startLocalAccessChallenge(LocalAccessScopeAdopt)
          elif otherControlPlaneActive(config) or
              not writePendingLinkCode(cloud.providerUrl, epochTime() + PANEL_LINK_SECONDS.float):
            return
          log(%*{"event": "settings:frame:" & action, "origin": "panel"})
        sendEvent(evRender, newJObject(), eoSystem)
      else:
        # The Bluetooth card's buttons (bluetooth_linux.nim).
        when not defined(android):
          discard bluetoothAction(action)
    except Exception:
      discard

proc applyCloudUrl(typed: string) =
  ## The cloud's address from the Connect page (docs/scene-settings.md
  ## "Connecting the frame"): where a link goes from now on (the link
  ## state's provider_url, as the admin page's link sets it), "" for
  ## FrameOS Cloud's own. A link waiting for its code starts over against it;
  ## an established one is never moved.
  var url = typed.strip()
  if url.len > 0 and "://" notin url:
    url = "https://" & url
  url = if url.len == 0: DEFAULT_CLOUD_PROVIDER_URL else: normalizeProviderUrl(url)
  let problem = if url.len == 0: "The address must be an http(s) URL" else: providerTransportProblem(url)
  if problem.len > 0:
    withLock factsLock:
      facts.note = problem
    return
  var moved = false
  withLock cloudLinkLock:
    let state = loadCloudLinkState()
    if isManagedLink(state) or state{"status"}.getStr() == "connected":
      return
    if providerUrlFromState(state) != url:
      if state{"status"}.getStr() == "connecting":
        resetLinkState(state)
      state["provider_url"] = %url
      saveCloudLinkState(state)
      moved = true
  let pending = loadPendingLinkCode()
  if pending != nil and (moved or pending{"provider_url"}.getStr() != url):
    # Its clock keeps running: a new address is no new time for the code.
    discard writePendingLinkCode(url, pending{"until"}.getFloat(0))
  withLock factsLock:
    facts.note = ""
  log(%*{"event": "settings:frame:cloudUrl", "origin": "panel", "cloudUrl": url})
  sendEvent(evRender, newJObject(), eoSystem)

proc linuxFrameSettingsApply*(changes: JsonNode) {.nimcall, gcsafe, raises: [].} =
  {.cast(gcsafe).}:
    try:
      let cloudUrl = changes{"cloudUrl"}
      if not cloudUrl.isNil and cloudUrl.kind == JString:
        applyCloudUrl(cloudUrl.getStr())
      # The backlight: at once, kept when the finger lifts (no `live`).
      let bright = changes{"brightness"}
      if not bright.isNil and bright.kind == JInt and setBacklightPercent(bright.getInt()) and
          not changes{"live"}.getBool():
        writeFile(brightnessPath, $bright.getInt())
      # The sound (docs/audio.md): the volume as the backlight, heard at once
      # and kept when the finger lifts, with one note at it then; the mute;
      # where each kind of sound goes. Each said in its own line.
      if not liveConfig.isNil:
        let live {.cursor.} = cast[FrameConfig](liveConfig)
        let volume = changes{"volume"}
        let muted = changes{"muted"}
        if (not volume.isNil and volume.kind in {JInt, JFloat}) or (not muted.isNil and muted.kind == JBool):
          let now = live.soundSettings()
          let level = if volume.isNil or volume.kind notin {JInt, JFloat}: now.volume
                      else: clamp(int(volume.getFloat()), 0, 100)
          let mute = if muted.isNil or muted.kind != JBool: now.muted else: muted.getBool()
          let lifted = not changes{"live"}.getBool()
          if level != now.volume or mute != now.muted or lifted:
            live.setFrameSound(level, mute, "panel", save = lifted)
          if lifted and not mute and level > 0 and not volume.isNil:
            discard playTones("1760:40")
        let media = changes{"soundMedia"}
        let feedback = changes{"soundFeedback"}
        if (not media.isNil and media.kind == JString) or (not feedback.isNil and feedback.kind == JString):
          let now = live.soundSettings()
          let toMedia = if media.isNil or media.kind != JString: now.media else: media.getStr()
          let toFeedback = if feedback.isNil or feedback.kind != JString: now.feedback else: feedback.getStr()
          if (toMedia != now.media or toFeedback != now.feedback) and toMedia.len <= 64 and toFeedback.len <= 64:
            live.setSoundRoute(toMedia, toFeedback, "panel")
        # One source's level (the mixer's bar and mute: kept when the finger
        # lifts) and its Stop.
        let level = changes{"sourceLevel"}
        if not level.isNil and level.kind == JObject and level{"source"}.getStr().len > 0:
          let source = level{"source"}.getStr()
          let now = sourceLevel(source)
          let to = if level{"volume"}.kind in {JInt, JFloat}: clamp(int(level{"volume"}.getFloat()), 0, 100)
                   else: now.level
          let mute = if level{"muted"}.kind == JBool: level{"muted"}.getBool() else: now.muted
          setSourceLevel(source, to, mute, "panel", save = not level{"live"}.getBool())
        let stop = changes{"stopSource"}
        if not stop.isNil and stop.kind == JString:
          discard stopSource(stop.getStr(), "panel")
        # The microphone's switch and gain, and which input records.
        let off = changes{"microphoneOff"}
        let gain = changes{"inputGain"}
        if (not off.isNil and off.kind == JBool) or (not gain.isNil and gain.kind in {JInt, JFloat}):
          let now = live.microphoneSettings()
          let toOff = if off.isNil or off.kind != JBool: now.off else: off.getBool()
          let toGain = if gain.isNil or gain.kind notin {JInt, JFloat}: now.gain else: int(gain.getFloat())
          if toOff != now.off or toGain != now.gain:
            live.setMicrophone(toOff, toGain, "panel")
        let record = changes{"soundRecord"}
        if not record.isNil and record.kind == JString and record.getStr().len <= 64:
          let now = live.microphoneSettings()
          if record.getStr() != now.record:
            live.setInputRoute(record.getStr(), now.voice, "panel")
      # Android owns the radio (the app joins networks and shows their state).
      when not defined(android):
        if not changes{"wifiSsid"}.isNil or not changes{"wifiPassword"}.isNil:
          # A password alone is for the saved network.
          var
            ssid = changes{"wifiSsid"}.getStr()
            same = false
          let password = changes{"wifiPassword"}.getStr()
          withLock factsLock:
            if ssid.len == 0:
              ssid = if facts.asked.len > 0: facts.asked else: facts.ssid
            same = ssid.len == 0 or facts.connected and facts.ssid == ssid and password.len == 0
            if not same:
              facts.joining = true
              facts.asked = ssid
              facts.note = ""
          if not same:
            queue(Job(kind: jkJoin, ssid: ssid, password: password))
        # Bluetooth on or off at once, and again at every start.
        let bluetooth = changes{"bluetooth"}
        if not bluetooth.isNil and bluetooth.kind == JBool:
          bluetoothSetOn(bluetooth.getBool())
      # The rotation and the scale that differ from the frame's, through the
      # persist a cloud push takes.
      let config = runnerConfig()
      var payload = newJObject()
      let rotate = changes{"rotate"}
      if not rotate.isNil and rotate.kind == JInt and rotate.getInt() in [0, 90, 180, 270] and
          (config.isNil or rotate.getInt() != config.rotate):
        payload["rotate"] = rotate
      let scale = changes{"renderScale"}
      if not scale.isNil and scale.kind in {JInt, JFloat} and scale.getFloat() >= 0 and scale.getFloat() <= 4 and
          (config.isNil or scale.getFloat() != config.renderScale):
        payload["render_scale"] = %scale.getFloat()
      # A waveform the panel offers (docs/epaper-waveforms.md): the driver
      # takes it at init, so the save restarts the frame (previewFrameApiUpdate).
      let wave = changes{"epaperWaveform"}
      if not wave.isNil and wave.kind == JString and not config.isNil:
        let picked = epaperWaveform(wave.getStr())
        if picked.id == wave.getStr() and (picked.code == 0 or panelOfDevice(config.device) in picked.panels) and
            picked.id != normalizeEpaperWaveform(config.deviceConfig.epaperWaveform):
          payload["epaper_waveform"] = %picked.id
      # Its options (docs "Options"): text the driver reads at the same init,
      # kept as typed. Only on a panel that offers a waveform.
      let waveText = changes{"epaperWaveformOptions"}
      if not waveText.isNil and waveText.kind == JString and not config.isNil and
          waveText.getStr().len <= EpaperWaveformOptionsMax and
          waveText.getStr() != config.deviceConfig.epaperWaveformOptions and
          epaperWaveformsForPanel(panelOfDevice(config.device)).len > 1:
        payload["epaper_waveform_options"] = waveText
      if payload.len == 0:
        return
      let preview = previewFrameApiUpdate(payload)
      if not preview.change.any:
        return
      persistFrameApiUpdate(payload)
      var line = %*{"event": "settings:frame", "source": "linux", "origin": "panel"}
      if payload.hasKey("rotate"):
        line["rotate"] = payload["rotate"]
      if payload.hasKey("render_scale"):
        line["renderScale"] = payload["render_scale"]
      if payload.hasKey("epaper_waveform"):
        line["epaperWaveform"] = payload["epaper_waveform"]
      if payload.hasKey("epaper_waveform_options"):
        line["epaperWaveformOptions"] = payload["epaper_waveform_options"]
      log(line)
      if not payload.hasKey("rotate") and not payload.hasKey("epaper_waveform") and
          not payload.hasKey("epaper_waveform_options") and not liveConfig.isNil:
        # The scale alone: every render reads it off the live config, so it is
        # set there and drawn now. A reload would rebuild every scene, this
        # page among them, which would come back empty.
        let live {.cursor.} = cast[FrameConfig](liveConfig)
        withLiveConfigLock:
          live.renderScale = payload["render_scale"].getFloat()
        noteFrameConfigChanged()
        sendEvent(evRender, newJObject(), eoSystem)
      else:
        # The runtime's own consequence of new settings, as after a cloud push.
        sendEvent(if preview.change.restart: evRestart else: evReload, newJObject(), eoSystem)
    except Exception as error:
      log(%*{"event": "settings:frame:error", "origin": "panel", "error": error.msg})

proc linuxServiceKeysLoad*(): string {.nimcall, gcsafe, raises: [].} =
  try:
    if fileExists(ServiceKeysPath):
      result = readFileNoFollow(ServiceKeysPath, 4 * MaxServiceKeysBytes)
  except Exception:
    result = ""

proc linuxServiceKeysSave*(text: string): bool {.nimcall, gcsafe, raises: [].} =
  {.cast(gcsafe).}:
    try:
      createDir(parentDir(ServiceKeysPath))
      writePrivateFile(ServiceKeysPath, text)
      result = true
    except Exception as error:
      try:
        log(%*{"event": "settings:frame:keys:error", "origin": "panel", "error": error.msg})
      except Exception:
        discard

proc setLiveConfigForTest*(config: FrameConfig) =
  liveConfig = cast[pointer](config)

proc installFrameSettingsHooks*(frameOS: FrameOS) =
  ## Once, at startup, before the runner draws anything. The runtime's one
  ## FrameOS outlives every thread, so the worker takes it by handle.
  runtime = netportal.runtimeHandle(frameOS)
  liveConfig = cast[pointer](frameOS.frameConfig)
  # The page is not up after a start: a link it asked for ends here.
  dropPanelLinkAtStart()
  # Bluetooth as the frame page last left it.
  when not defined(android):
    startBluetoothHost()
  # The backlight as the frame page last left it.
  try:
    discard setBacklightPercent(parseInt(readFile(brightnessPath).strip()))
  except CatchableError:
    discard
  # A volume key or the frame page's Sounds keep their change in frame.json
  # as a plane's push would (sound.nim).
  soundSaver = proc (payload: JsonNode) {.nimcall, gcsafe.} =
    {.cast(gcsafe).}:
      persistFrameApiUpdate(payload)
  frameSettingsRead = linuxFrameSettingsRead
  frameSettingsApply = linuxFrameSettingsApply
  frameSettingsAction = linuxFrameSettingsAction
  serviceKeysLoad = linuxServiceKeysLoad
  serviceKeysSave = linuxServiceKeysSave
