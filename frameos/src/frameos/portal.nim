import os, json, strformat, strutils, times, threadpool, locks, tables
import std/[algorithm, monotimes]
import frameos/config
import frameos/hdmi_panels
import frameos/types
import frameos/scenes
import frameos/channels
from frameos/events import isSceneSettings
import frameos/server/hotspot_listener
import frameos/utils/process
import frameos/utils/system
import frameos/network/backend as netbackend
import frameos/network/supplicant as wpa
import frameos/cloud/device_flow
import frameos/cloud/enrollment
import frameos/cloud/link_state
import frameos/privileged
import frameos/network_state
from frameos/utils/http_client import BoundedHttpResponse, boundedRequest, forgetResolvedHosts
from frameos/cloud/contract import isIanaZone
from frameos/setup import setupTimezone
import drivers/drivers as frameDrivers

const
  nmHotspotName = "frameos-hotspot"
  nmConnectionName = "frameos-wifi"
  nmHotspotAddress = "10.42.0.1/24"
  # nmcli is invoked with --wait 15; anything slower than this is wedged
  portalCommandTimeoutMs = 60 * 1000
  clockSyncTimeoutMs = 120 * 1000
  hotspotStartAttempts = 6
  hotspotStartRetryDelayMs = 5000
  hotspotDeviceWaitAttempts = 12
  hotspotDeviceWaitDelayMs = 2500
  rangeScanAttempts = 5
  rangeScanDelayMs = 2000

var logger: Logger
var lastErrorLock: Lock
var lastError: string
initLock(lastErrorLock)

type
  PortalRunHook = proc(cmd: string): (string, int) {.gcsafe, nimcall.}
  PortalNmcliConnectHook = proc(args: seq[string]): tuple[rc: int, output: string] {.gcsafe, nimcall.}
  PortalSleepHook = proc(ms: int) {.gcsafe, nimcall.}
  PortalAutoTimeoutEnabledHook = proc(): bool {.gcsafe, nimcall.}
  # The supplicant backend writes/reads config files; injecting them keeps the
  # tests off the real filesystem the same way the run hook keeps them off
  # real processes.
  PortalWriteFileHook = proc(path, content: string, mode: int): bool {.gcsafe, nimcall.}
  PortalReadFileHook = proc(path: string): string {.gcsafe, nimcall.}
  PortalPathExistsHook = proc(path: string): bool {.gcsafe, nimcall.}

  PortalSetupOptions* = object
    ssid*: string
    password*: string
    # "cloud" | "backend" | "none": what controls this frame after setup.
    controlMode*: string
    # Whether the request named a control mode at all. A minimal POST /setup
    # (Wi-Fi and hostname only — a script, an older portal page) must not
    # move the frame off its backend or drop a queued cloud claim: without
    # this flag the derived default ran the "none" branch, which clears
    # serverHost, and a backend-managed frame came out of setup orphaned.
    controlModeExplicit*: bool
    cloudUrl*: string
    claimToken*: string
    serverHost*: string
    serverPort*: string
    # "http" | "https"; empty keeps the scheme the frame already has.
    serverScheme*: string
    hostname*: string
    # IANA zone; empty keeps the frame's current zone.
    timeZone*: string
    device*: string
    width*: int
    height*: int
    vcom*: float
    partial*: bool
    partialMaxAreaPercent*: float
    partialMaxRefreshesBeforeFull*: int
    httpUploadUrl*: string
    runDriverSetup*: bool
    adminEnabled*: bool
    adminUser*: string
    adminPass*: string

  SetupDisplayOption* = object
    value: string
    label: string
    driver: string
    steps: seq[string]
    width: int
    height: int
    partialSupported: bool
    partialMaxAreaPercent: float
    partialMaxRefreshesBeforeFull: int
    vcomRequired: bool
    httpUploadUrlRequired: bool

proc defaultPortalRunHook(cmd: string): (string, int) {.gcsafe, nimcall.} =
  runShellCapture(cmd, timeoutMs = portalCommandTimeoutMs)

proc defaultPortalNmcliConnectHook(args: seq[string]): tuple[rc: int, output: string] {.gcsafe, nimcall.} =
  # nmcli is passed --wait 15, so it should finish well within the timeout
  let res = runProcessPiped("sudo", args, timeoutMs = portalCommandTimeoutMs,
                            maxOutputBytes = 1024 * 1024)
  (rc: res.exitCode, output: res.output & res.errorOutput)

proc permissionsFromMode(mode: int): set[FilePermission] =
  if (mode and 0o400) != 0: result.incl(fpUserRead)
  if (mode and 0o200) != 0: result.incl(fpUserWrite)
  if (mode and 0o100) != 0: result.incl(fpUserExec)
  if (mode and 0o040) != 0: result.incl(fpGroupRead)
  if (mode and 0o020) != 0: result.incl(fpGroupWrite)
  if (mode and 0o010) != 0: result.incl(fpGroupExec)
  if (mode and 0o004) != 0: result.incl(fpOthersRead)
  if (mode and 0o002) != 0: result.incl(fpOthersWrite)
  if (mode and 0o001) != 0: result.incl(fpOthersExec)

proc defaultPortalWriteFileHook(path, content: string, mode: int): bool {.gcsafe, nimcall.} =
  ## wpa_supplicant.conf and hostapd.conf carry the Wi-Fi passphrase in
  ## clear: a plain writeFile followed by a chmod left them world-readable
  ## for the window in between (and the plain write follows a symlink). A
  ## non-executable mode goes through writeFileAtomically, whose temporary
  ## inode is born with the final mode; the one executable file written
  ## here (the udhcpc script, no secrets) keeps the simple path.
  try:
    let dir = parentDir(path)
    if dir.len > 0 and not dirExists(dir):
      createDir(dir)
    if (mode and 0o111) == 0:
      writeFileAtomically(path, content,
        private = (mode and 0o077) == 0,
        groupReadableOnly = (mode and 0o007) == 0)
    else:
      writeFile(path, content)
      setFilePermissions(path, permissionsFromMode(mode))
    true
  except CatchableError:
    false

proc defaultPortalReadFileHook(path: string): string {.gcsafe, nimcall.} =
  try:
    readFile(path)
  except CatchableError:
    ""

proc defaultPortalPathExistsHook(path: string): bool {.gcsafe, nimcall.} =
  fileExists(path) or dirExists(path)

# What crosses to a threadpool worker. `spawn` copies its arguments into the
# task: a `ref` would carry ORC's non-atomic refcount across threads (the
# same class of race that took the admin panel down on 2026-09-06,
# server/auth.nim). The runtime's one FrameOS outlives every thread the
# portal starts, so the worker gets its raw address and reads it back through
# a cursor — no refcount traffic on either side. Everything else that rides
# along (a MonoTime, an object of strings) is a plain value and is copied.
type RuntimeHandle* = distinct pointer

proc runtimeHandle*(frameOS: FrameOS): RuntimeHandle =
  RuntimeHandle(cast[pointer](frameOS))

template frameOSOf(handle: RuntimeHandle): FrameOS =
  cast[FrameOS](pointer(handle))

proc hotspotAutoTimeoutLoop(handle: RuntimeHandle, startedAt: MonoTime, timeoutSeconds: float,
                            wifiCountry: string) {.gcsafe, nimcall.}

var portalRunHook: PortalRunHook = defaultPortalRunHook
var portalNmcliConnectHook: PortalNmcliConnectHook = defaultPortalNmcliConnectHook
var portalSleepHook: PortalSleepHook = proc(ms: int) {.gcsafe, nimcall.} = sleep(ms)
var portalAutoTimeoutEnabledHook: PortalAutoTimeoutEnabledHook = proc(): bool {.gcsafe, nimcall.} = true
var portalWriteFileHook: PortalWriteFileHook = defaultPortalWriteFileHook
var portalReadFileHook: PortalReadFileHook = defaultPortalReadFileHook
var portalPathExistsHook: PortalPathExistsHook = defaultPortalPathExistsHook
## Called once per network-check attempt with a one-line human status
## ("Checking network… attempt 3, 12 s"); the boot screen (frameos.nim) hooks
## it so an HDMI frame shows the wait instead of a black panel. nil = silent.
var networkCheckProgressHook*: proc(status: string) {.gcsafe.} = nil
## Called repeatedly while the network check waits between attempts — the
## boot screen animates its mark from here. Returns the seconds it wants to
## wait before the next call; <= 0 means "no more ticks during this wait".
## nil = plain sleep.
var networkCheckTickHook*: proc(): float {.gcsafe.} = nil

## The supplicant backend's join is re-attempted from the network check loop
## at most this often (a fresh join is a 15 s association wait plus DHCP).
## Counted from process start: the boot join itself runs at startup.
const stationRepairIntervalSeconds* = 20
var lastStationRepair = getMonoTime()

proc effectiveWifiCountry*(frameConfig: FrameConfig): string {.gcsafe.} =
  ## frame.json's network.wifiCountry, else the `wifi_country` a cloud SD
  ## card left in the pending enrollment (the enrollment that would write it
  ## into frame.json needs the network first). "" when neither says.
  ## `frameConfig` is one the calling thread owns: the runtime's own on its
  ## thread, a portalRequestConfig on the connect thread.
  if frameConfig != nil and frameConfig.network != nil:
    result = wpa.normalizeCountryCode(frameConfig.network.wifiCountry)
    if result.len > 0:
      return
  try:
    let pending = loadPendingEnrollment()
    if pending != nil and pending.kind == JObject:
      result = wpa.normalizeCountryCode(pending{"wifi_country"}.getStr(""))
  except CatchableError:
    result = ""

proc waitBetweenNetworkAttempts*(ms: int) =
  ## `portalSleepHook(ms)`, sliced by the tick hook when one is installed so
  ## the boot screen keeps moving through a 60 s backoff.
  var remaining = ms
  while remaining > 0:
    var slice = remaining
    if not networkCheckTickHook.isNil:
      var tick = 0.0
      try:
        tick = networkCheckTickHook()
      except CatchableError:
        discard
      if tick > 0:
        slice = min(remaining, max(int(tick * 1000), 50))
    portalSleepHook(slice)
    remaining -= slice

proc getLastError*(): string =
  {.gcsafe.}:
    withLock lastErrorLock:
      return lastError & ""

proc rememberError*(msg: string) =
  {.gcsafe.}:
    let stripped = strip(msg)
    withLock lastErrorLock:
      lastError = stripped[0 ..< min(stripped.len, 160)] # 160‑char cap

proc isHotspotActive*(frameOS: FrameOS): bool =
  frameOS.network.hotspotStatus == HotspotStatus.enabled

proc setLogger*(l: Logger) = logger = l

proc networkCheckGet(url: string): BoundedHttpResponse =
  ## The network check's one request. std/httpclient's timeout leaves the
  ## connect out, and a firewall that drops what goes to the internet then
  ## holds each address of the host for the kernel's own two minutes: a check
  ## of 20 s took 138 s on a Pi Zero W (#392). This client bounds every phase.
  ## A lookup that failed before the lease was in is not an answer for the
  ## next try, so nothing is kept between them.
  forgetResolvedHosts()
  boundedRequest(url, timeoutMs = 5000, maxSeconds = 10)

proc pLog(ev: string, extra: JsonNode = %*{}) =
  {.gcsafe.}:
    let payload = copy(extra); payload["event"] = %*(ev)
    if logger != nil: logger.log(payload)
    else: echo "[portal] ", ev, " ", $extra

# Shell‑safe single‑quote wrapper (POSIX)
proc shQuote(s: string): string =
  "'" & s.replace("'", "'\"'\"'") & "'"

proc masked*(s: string): string =
  ## Log-safe stand-in for a secret (Wi-Fi PSK, admin password, claim token).
  ## Fixed width and no prefix: these logs leave the device (cloud telemetry,
  ## backend log shipping), and two characters plus the exact length was a
  ## real head start on a short passphrase.
  if s.len == 0: "" else: "********"

proc maskedPasswordArgs*(args: seq[string]): seq[string] =
  ## Copy of args with the value following any "password" argument masked,
  ## safe to include in logs.
  result = args
  for i in 0 ..< max(result.len - 1, 0):
    if result[i] == "password":
      result[i + 1] = masked(result[i + 1])

proc door(verb: PrivilegedVerb, args: JsonNode = nil,
          timeoutMs = portalCommandTimeoutMs): (string, int) {.gcsafe.} =
  ## The privileged door (frameos/privileged.nim) for what the root-only
  ## code paths below do with `sudo`: on a Buildroot frame the runtime is
  ## the `frameos` user and asks the root worker instead. Same (output, rc)
  ## shape as `run` so the parsers do not care which one answered.
  let res = requestPrivileged(verb, args, timeoutMs)
  pLog("portal:privileged", %*{"verb": $verb, "ok": res.ok, "rc": res.exitCode,
                               "error": res.error, "output": res.output.strip()})
  if res.ok or res.error.len == 0:
    return (res.output, if res.ok: 0 else: max(res.exitCode, 1))
  # A refused or timed-out request has its reason in `error`, not in the
  # (usually empty) output; callers that surface the failure need it.
  (res.error & (if res.output.strip().len > 0: "\n" & res.output else: ""), max(res.exitCode, 1))

proc run(cmd: string, loggedCmd: string = ""): (string, int) {.gcsafe.} =
  ## Execute a shell command (through /bin/sh -c) and log the result.
  ## Pass loggedCmd when the command or its OUTPUT carries secrets: the log
  ## line then shows loggedCmd and no output at all. The log stream leaves the
  ## device (backend log POST, cloud get_logs), so a keyfile read back with
  ## `cat` must never be echoed into it.
  let (output, rc) = portalRunHook(cmd)
  if loggedCmd.len > 0:
    pLog("portal:exec", %*{"cmd": loggedCmd, "rc": rc, "output": "[redacted]", "outputBytes": output.len})
  else:
    pLog("portal:exec", %*{"cmd": cmd, "rc": rc, "output": output.strip()})
  (output, rc)

# ---------------------------------------------------------------------------
# Network backend selection
#
# 64-bit frames run NetworkManager; the armv6 buildroot image (Pi Zero W) has
# no NetworkManager at all, so nmcli is missing and the same code has to drive
# wpa_supplicant/hostapd instead. The backend is detected once, logged once,
# and can be pinned for debugging.
# ---------------------------------------------------------------------------

var networkBackendLock: Lock
initLock(networkBackendLock)
var networkBackendResolved = false
var networkBackendKind = nbUnknown
var networkBackendProbe: NetworkToolProbe
var networkBackendOverride = ""
var networkWifiDevice = ""

proc networkContext(): NetworkContext {.gcsafe.} =
  ## Wires the backends to the portal's bounded runner and its hooks, so every
  ## child process still goes through frameos/utils/process.nim.
  NetworkContext(
    run: proc(cmd, loggedCmd: string): NetCmdResult {.gcsafe.} =
      let res = run(cmd, loggedCmd)
      (output: res[0], rc: res[1]),
    sleep: proc(ms: int) {.gcsafe.} =
      {.gcsafe.}: portalSleepHook(ms),
    log: proc(ev: string, extra: JsonNode) {.gcsafe.} =
      pLog(ev, extra),
    writeFile: proc(path, content: string, mode: int): bool {.gcsafe.} =
      {.gcsafe.}: portalWriteFileHook(path, content, mode),
    readFile: proc(path: string): string {.gcsafe.} =
      {.gcsafe.}: portalReadFileHook(path),
    pathExists: proc(path: string): bool {.gcsafe.} =
      {.gcsafe.}: portalPathExistsHook(path),
  )

proc setNetworkBackendOverride*(value: string) =
  ## Config-level pin (frameos.json network.networkBackend). The
  ## FRAMEOS_NETWORK_BACKEND env var wins over it.
  {.gcsafe.}:
    withLock networkBackendLock:
      networkBackendOverride = value.strip()

proc effectiveBackendOverride(): string =
  {.gcsafe.}:
    let fromEnv = getEnv("FRAMEOS_NETWORK_BACKEND", "").strip()
    if fromEnv.len > 0:
      return fromEnv
    withLock networkBackendLock:
      return networkBackendOverride & ""

proc resolveNetworkBackend(): NetworkBackendKind {.gcsafe.} =
  {.gcsafe.}:
    withLock networkBackendLock:
      if networkBackendResolved:
        return networkBackendKind

    let ctx = networkContext()
    let probe = probeNetworkTools(ctx)
    let choice = chooseNetworkBackend(effectiveBackendOverride(), probe)

    withLock networkBackendLock:
      networkBackendProbe = probe
      # nbUnknown means nothing was detected at all. Keep driving the nmcli
      # path (historical behaviour) but shout about it: a raw
      # "sh: nmcli: not found" explains nothing.
      networkBackendKind = if choice.kind == nbUnknown: nbNetworkManager else: choice.kind
      networkBackendResolved = true
      result = networkBackendKind

    pLog("portal:networkBackend", %*{
      "backend": $result,
      "detected": $choice.kind,
      "reason": choice.reason,
      "override": effectiveBackendOverride(),
      "nmcli": probe.hasNmcli,
      "networkManagerRunning": probe.nmRunning,
      "wpaSupplicant": probe.hasWpaSupplicant,
      "hostapd": probe.hasHostapd,
      "dhcpClients": probe.dhcpClients,
    })
    if choice.error.len > 0:
      pLog("portal:networkBackend:error", %*{"error": choice.error})
      rememberError(choice.error)

proc activeNetworkBackend*(): NetworkBackendKind {.gcsafe.} =
  resolveNetworkBackend()

proc networkToolProbe(): NetworkToolProbe {.gcsafe.} =
  discard resolveNetworkBackend()
  {.gcsafe.}:
    withLock networkBackendLock:
      result = networkBackendProbe

proc resetNetworkBackendForTest*() =
  {.gcsafe.}:
    withLock networkBackendLock:
      networkBackendResolved = false
      networkBackendKind = nbUnknown
      networkBackendProbe = NetworkToolProbe()
      networkBackendOverride = ""
      networkWifiDevice = ""

proc parseIntParam(value: string, fallback: int): int =
  try:
    result = parseInt(value.strip())
  except ValueError:
    result = fallback

proc parseFloatParam(value: string, fallback: float): float =
  try:
    result = parseFloat(value.strip())
  except ValueError:
    result = fallback

proc parseBoolParam(value: string): bool =
  value.strip().toLowerAscii() in ["1", "true", "yes", "on", "enabled"]

proc sanitizeHostnameBase(raw: string): string =
  var value = raw.strip().toLowerAscii()
  for prefix in ["https://", "http://"]:
    if value.startsWith(prefix):
      value = value[prefix.len .. ^1]
  if value.endsWith(".local"):
    value = value[0 ..< value.len - ".local".len]
  if value.contains(":"):
    value = value.split(":", 1)[0]
  if value.contains("/"):
    value = value.split("/", 1)[0]

  var lastWasDash = false
  for c in value:
    if c in {'a'..'z'} or c in {'0'..'9'}:
      result.add(c)
      lastWasDash = false
    elif c in {'-', '_', '.', ' '}:
      if result.len > 0 and not lastWasDash:
        result.add('-')
        lastWasDash = true

  result = result.strip(chars = {'-'})
  if result.len > 63:
    result = result[0 ..< 63].strip(chars = {'-'})

proc hostnameBaseFromFrameHost(host: string): string =
  sanitizeHostnameBase(host)

proc randomHostnameSuffix(): string =
  for path in ["/proc/sys/kernel/random/boot_id", "/etc/machine-id"]:
    try:
      let raw = readFile(path).strip().toLowerAscii()
      for c in raw:
        if c in {'a'..'z'} or c in {'0'..'9'}:
          result.add(c)
          if result.len >= 6:
            return
    except CatchableError:
      discard

  let fallback = $(int(epochTime() * 1000))
  if fallback.len <= 6:
    return fallback
  fallback[fallback.len - 6 .. ^1]

proc setupHostnameValue(frameConfig: FrameConfig): string =
  result = hostnameBaseFromFrameHost(frameConfig.frameHost)
  if result.len == 0 or result in ["frame", "localhost"]:
    result = "frame-" & randomHostnameSuffix()

proc frameHostFromHostname(hostname: string): string =
  let base = sanitizeHostnameBase(hostname)
  if base.len == 0:
    return "frame.local"
  base & ".local"

proc normalizedWaveshareVariant(device: string): string =
  const prefix = "waveshare."
  if device == "waveshare.rpi_zero_photopainter_7in3e":
    return "EPD_7in3e"
  if not device.startsWith(prefix) or device.len <= prefix.len:
    return ""
  result = device[prefix.len .. ^1]
  if result == "epd7in5_V2":
    result = "EPD_7in5_V2"
  elif result == "epd2in13_V3":
    result = "EPD_2in13_V3"

const hyperPixel4Devices = [
  "pimoroni.hyperpixel4",
  "pimoroni.hyperpixel4_touch",
  "pimoroni.hyperpixel4sq",
  "pimoroni.hyperpixel4sq_touch",
]

proc driverNameForDevice(device: string): string =
  if isHdmiDevice(device):
    return "frameBuffer"
  if device == "http.upload":
    return "httpUpload"
  if device == "pimoroni.hyperpixel2r":
    return "inkyHyperPixel2r"
  if device in hyperPixel4Devices:
    return "hyperPixel4"
  if device in ["pimoroni.inky_impression", "pimoroni.inky_python"]:
    return "inkyPython"
  if device.startsWith("pimoroni.inky_"):
    return "inky"
  let variant = normalizedWaveshareVariant(device)
  if variant.len > 0:
    return "waveshare_" & variant
  ""

proc addUniqueDriverName(names: var seq[string], name: string) =
  let trimmed = name.strip()
  if trimmed.len > 0 and trimmed notin names:
    names.add(trimmed)

proc availableDriverNames(): seq[string] =
  let generatedNames = frameDrivers.availableDriverNames()
  var diskNames: seq[string] = @[]
  let driversDir = getAppDir() / "drivers"
  if dirExists(driversDir):
    for kind, path in walkDir(driversDir):
      if kind == pcFile and path.endsWith(".so"):
        diskNames.addUniqueDriverName(splitFile(path).name)

  if diskNames.len > 0:
    if generatedNames.len > 0:
      for name in generatedNames:
        if name in diskNames:
          result.addUniqueDriverName(name)
    else:
      for name in diskNames:
        result.addUniqueDriverName(name)
  else:
    for name in generatedNames:
      result.addUniqueDriverName(name)
  result.sort(proc(a, b: string): int = cmpIgnoreCase(a, b))

proc isNativeInkyDevice(device: string): bool =
  device in [
    "pimoroni.inky_impression_7_3",
    "pimoroni.inky_impression_7_color",
    "pimoroni.inky_impression_5_7",
    "pimoroni.inky_impression_5_7_color",
    "pimoroni.inky_impression_4_7_color",
    "pimoroni.inky_impression_4",
    "pimoroni.inky_impression_4_2025",
    "pimoroni.inky_impression_4_spectra6",
    "pimoroni.inky_impression_7",
    "pimoroni.inky_impression_7_2025",
    "pimoroni.inky_impression_13",
    "pimoroni.inky_impression_13_2025",
    "pimoroni.inky_phat_4",
    "pimoroni.inky_phat_4_color",
    "pimoroni.inky_phat_jd79661",
    "pimoroni.inky_phat_black",
    "pimoroni.inky_phat_red",
    "pimoroni.inky_phat_red_ht",
    "pimoroni.inky_phat_yellow",
    "pimoroni.inky_phat_ssd1608",
    "pimoroni.inky_phat_ssd1608_black",
    "pimoroni.inky_phat_ssd1608_red",
    "pimoroni.inky_phat_ssd1608_yellow",
    "pimoroni.inky_what_4",
    "pimoroni.inky_what_4_color",
    "pimoroni.inky_what_jd79668",
    "pimoroni.inky_what_black",
    "pimoroni.inky_what_red",
    "pimoroni.inky_what_red_ht",
    "pimoroni.inky_what_yellow",
    "pimoroni.inky_what_legacy_yellow",
    "pimoroni.inky_what_ssd1683",
    "pimoroni.inky_what_ssd1683_black",
    "pimoroni.inky_what_ssd1683_red",
    "pimoroni.inky_what_ssd1683_yellow",
  ]

proc isInkyButtonDevice(device: string): bool =
  device in [
    "pimoroni.inky_impression",
    "pimoroni.inky_impression_7_3",
    "pimoroni.inky_impression_7_color",
    "pimoroni.inky_impression_5_7",
    "pimoroni.inky_impression_5_7_color",
    "pimoroni.inky_impression_4_7_color",
    "pimoroni.inky_impression_4",
    "pimoroni.inky_impression_4_2025",
    "pimoroni.inky_impression_4_spectra6",
    "pimoroni.inky_impression_7",
    "pimoroni.inky_impression_7_2025",
    "pimoroni.inky_impression_13",
    "pimoroni.inky_impression_13_2025",
  ]

proc isWaveshareNoSpiVariant(variant: string): bool =
  variant in ["EPD_12in48", "EPD_12in48b", "EPD_12in48b_V2", "EPD_13in3e"]

proc isWaveshareBootConfigSpiVariant(variant: string): bool =
  variant == "EPD_10in3"

proc waveshareBootConfigLines(variant: string): seq[string] =
  if variant == "EPD_10in3":
    return @["dtoverlay=spi0-0cs", "#dtparam=spi=on"]
  if variant == "EPD_13in3e":
    return @["gpio=7=op,dl", "gpio=8=op,dl"]
  @[]

proc partialDefaultsForDevice(device: string): tuple[supported: bool, area: float, refreshes: int] =
  if device == "waveshare.EPD_7in5_V2":
    return (supported: true, area: 15.0, refreshes: 30)
  if device == "waveshare.EPD_13in3b":
    return (supported: true, area: 100.0, refreshes: 5)
  (supported: false, area: 0.0, refreshes: 0)

proc setupStepsForDevice(device: string): seq[string] =
  if device == "framebuffer":
    return @["Use the Linux framebuffer output.", "Detect the framebuffer resolution during device setup."]
  if isHdmiDevice(device):
    return @["Write the panel's HDMI timings into boot config.", "Use the Linux framebuffer output.",
      "Read touches from the panel's USB cable as pointer events."]
  if device == "http.upload":
    return @["Upload rendered PNG images to an HTTP endpoint."]
  if device == "pimoroni.hyperpixel2r":
    return @[
      "Write the display block for this board into boot config (the kernel's HyperPixel overlay on a Pi 5, firmware DPI otherwise).",
      "Use the native HyperPixel 2.1 Round driver.",
      "Enable the touch controller and read touches as pointer events (not on a Pi 5).",
    ]
  if device in hyperPixel4Devices:
    result = @["Write the display block for this board into boot config (the kernel's HyperPixel overlay on a Pi 5, firmware DPI otherwise).", "Use the native HyperPixel 4.0 driver."]
    if device.endsWith("_touch"):
      result.add("Enable the touch controller and read touches as pointer events.")
    return
  if isNativeInkyDevice(device):
    result = @["Enable SPI.", "Add dtoverlay=spi0-0cs to boot config.", "Use the native Pimoroni Inky driver."]
    if isInkyButtonDevice(device):
      result.add("Configure Pimoroni button GPIO defaults.")
    return
  if device in ["pimoroni.inky_impression", "pimoroni.inky_python"]:
    result = @["Enable SPI.", "Enable I2C.", "Use the Pimoroni Inky Python driver."]
    if device == "pimoroni.inky_impression":
      result.add("Configure Pimoroni button GPIO defaults.")
    return
  let variant = normalizedWaveshareVariant(device)
  if variant.len > 0:
    if isWaveshareNoSpiVariant(variant):
      result = @["Disable generic SPI setup for this Waveshare panel."]
    elif isWaveshareBootConfigSpiVariant(variant):
      result = @["Apply Waveshare-specific boot config instead of generic SPI setup."]
    else:
      result = @["Enable SPI."]
    for line in waveshareBootConfigLines(variant):
      result.add("Set boot config: " & line)
    result.add("Use the Waveshare " & variant & " driver.")
    return
  @["Use the selected display driver."]

proc nativeDeviceDimensions(device: string): tuple[width: int, height: int] =
  case device
  of "pimoroni.inky_impression_7_3", "pimoroni.inky_impression_7_color",
      "pimoroni.inky_impression_7", "pimoroni.inky_impression_7_2025":
    (width: 800, height: 480)
  of "pimoroni.inky_impression_5_7", "pimoroni.inky_impression_5_7_color":
    (width: 600, height: 448)
  of "pimoroni.inky_impression_4_7_color":
    (width: 640, height: 400)
  of "pimoroni.inky_impression_4", "pimoroni.inky_impression_4_2025",
      "pimoroni.inky_impression_4_spectra6":
    (width: 600, height: 400)
  of "pimoroni.inky_impression_13", "pimoroni.inky_impression_13_2025":
    (width: 1600, height: 1200)
  of "pimoroni.inky_phat_black", "pimoroni.inky_phat_red",
      "pimoroni.inky_phat_red_ht", "pimoroni.inky_phat_yellow":
    (width: 212, height: 104)
  of "pimoroni.inky_phat_4", "pimoroni.inky_phat_4_color",
      "pimoroni.inky_phat_jd79661", "pimoroni.inky_phat_ssd1608",
      "pimoroni.inky_phat_ssd1608_black", "pimoroni.inky_phat_ssd1608_red",
      "pimoroni.inky_phat_ssd1608_yellow":
    (width: 250, height: 122)
  of "pimoroni.inky_what_4", "pimoroni.inky_what_4_color",
      "pimoroni.inky_what_jd79668", "pimoroni.inky_what_black",
      "pimoroni.inky_what_red", "pimoroni.inky_what_red_ht",
      "pimoroni.inky_what_yellow", "pimoroni.inky_what_legacy_yellow",
      "pimoroni.inky_what_ssd1683", "pimoroni.inky_what_ssd1683_black",
      "pimoroni.inky_what_ssd1683_red", "pimoroni.inky_what_ssd1683_yellow":
    (width: 400, height: 300)
  of "pimoroni.hyperpixel2r":
    (width: 480, height: 480)
  of "pimoroni.hyperpixel4", "pimoroni.hyperpixel4_touch":
    (width: 480, height: 800)
  of "pimoroni.hyperpixel4sq", "pimoroni.hyperpixel4sq_touch":
    (width: 720, height: 720)
  of "waveshare.rpi_zero_photopainter_7in3e":
    (width: 800, height: 480)
  else:
    let (_, panel) = findHdmiPanel(device)
    (width: panel.width, height: panel.height)

proc labelForDevice(device: string): string =
  case device
  of "framebuffer":
    "HDMI / Framebuffer"
  of "http.upload":
    "HTTP upload"
  of "pimoroni.inky_impression":
    "Pimoroni Inky Impression - all others (Python driver)"
  of "pimoroni.inky_python":
    "Pimoroni Inky other (Python driver)"
  of "pimoroni.hyperpixel2r":
    "Pimoroni HyperPixel 2.1 Round"
  of "pimoroni.hyperpixel4":
    "Pimoroni HyperPixel 4.0"
  of "pimoroni.hyperpixel4_touch":
    "Pimoroni HyperPixel 4.0 Touch"
  of "pimoroni.hyperpixel4sq":
    "Pimoroni HyperPixel 4.0 Square"
  of "pimoroni.hyperpixel4sq_touch":
    "Pimoroni HyperPixel 4.0 Square Touch"
  of "waveshare.rpi_zero_photopainter_7in3e":
    "Waveshare RPi Zero PhotoPainter - 7.3\""
  else:
    let (isPanel, panel) = findHdmiPanel(device)
    if isPanel:
      panel.label
    elif device.startsWith("waveshare."):
      "Waveshare " & normalizedWaveshareVariant(device).replace("_", " ")
    elif device.startsWith("pimoroni."):
      "Pimoroni " & device["pimoroni.".len .. ^1].replace("_", " ")
    else:
      device

proc addDisplayOption(options: var seq[SetupDisplayOption], option: SetupDisplayOption) =
  for existing in options:
    if existing.value == option.value:
      return
  options.add(option)

proc makeDisplayOption(device, driverName: string): SetupDisplayOption =
  let dims = nativeDeviceDimensions(device)
  let partial = partialDefaultsForDevice(device)
  result = SetupDisplayOption(
    value: device,
    label: labelForDevice(device),
    driver: driverName,
    steps: setupStepsForDevice(device),
    width: dims.width,
    height: dims.height,
    partialSupported: partial.supported,
    partialMaxAreaPercent: partial.area,
    partialMaxRefreshesBeforeFull: partial.refreshes,
    vcomRequired: device == "waveshare.EPD_10in3",
    httpUploadUrlRequired: device == "http.upload",
  )

proc setupDisplayOptions*(frameConfig: FrameConfig): seq[SetupDisplayOption] =
  var drivers = availableDriverNames()
  let currentDriver = driverNameForDevice(frameConfig.device)
  if drivers.len == 0 and currentDriver.len > 0:
    drivers.add(currentDriver)

  if "frameBuffer" in drivers:
    result.addDisplayOption(makeDisplayOption("framebuffer", "frameBuffer"))
    for panel in HdmiPanels:
      result.addDisplayOption(makeDisplayOption(panel.device, "frameBuffer"))
  if "httpUpload" in drivers:
    result.addDisplayOption(makeDisplayOption("http.upload", "httpUpload"))

  if "inkyHyperPixel2r" in drivers:
    result.addDisplayOption(makeDisplayOption("pimoroni.hyperpixel2r", "inkyHyperPixel2r"))

  if "hyperPixel4" in drivers:
    for device in hyperPixel4Devices:
      result.addDisplayOption(makeDisplayOption(device, "hyperPixel4"))

  if "inkyPython" in drivers:
    for device in ["pimoroni.inky_impression", "pimoroni.inky_python"]:
      result.addDisplayOption(makeDisplayOption(device, "inkyPython"))

  if "inky" in drivers:
    for device in [
      "pimoroni.inky_impression_4_2025",
      "pimoroni.inky_impression_4",
      "pimoroni.inky_impression_4_7_color",
      "pimoroni.inky_impression_4_spectra6",
      "pimoroni.inky_impression_5_7",
      "pimoroni.inky_impression_5_7_color",
      "pimoroni.inky_impression_7_3",
      "pimoroni.inky_impression_7_color",
      "pimoroni.inky_impression_7",
      "pimoroni.inky_impression_7_2025",
      "pimoroni.inky_impression_13",
      "pimoroni.inky_impression_13_2025",
      "pimoroni.inky_phat_4",
      "pimoroni.inky_phat_4_color",
      "pimoroni.inky_phat_jd79661",
      "pimoroni.inky_phat_black",
      "pimoroni.inky_phat_red",
      "pimoroni.inky_phat_red_ht",
      "pimoroni.inky_phat_yellow",
      "pimoroni.inky_phat_ssd1608",
      "pimoroni.inky_phat_ssd1608_black",
      "pimoroni.inky_phat_ssd1608_red",
      "pimoroni.inky_phat_ssd1608_yellow",
      "pimoroni.inky_what_4",
      "pimoroni.inky_what_4_color",
      "pimoroni.inky_what_jd79668",
      "pimoroni.inky_what_black",
      "pimoroni.inky_what_red",
      "pimoroni.inky_what_red_ht",
      "pimoroni.inky_what_yellow",
      "pimoroni.inky_what_legacy_yellow",
      "pimoroni.inky_what_ssd1683",
      "pimoroni.inky_what_ssd1683_black",
      "pimoroni.inky_what_ssd1683_red",
      "pimoroni.inky_what_ssd1683_yellow",
    ]:
      result.addDisplayOption(makeDisplayOption(device, "inky"))

  for driver in drivers:
    if driver.startsWith("waveshare_") and driver.len > "waveshare_".len:
      let variant = driver["waveshare_".len .. ^1]
      result.addDisplayOption(makeDisplayOption("waveshare." & variant, driver))
      if variant == "EPD_7in3e":
        result.addDisplayOption(makeDisplayOption("waveshare.rpi_zero_photopainter_7in3e", driver))

  if result.len == 0 and frameConfig.device.len > 0:
    result.addDisplayOption(makeDisplayOption(frameConfig.device, currentDriver))

proc displayOptionsJson(options: seq[SetupDisplayOption]): JsonNode =
  result = newJObject()
  for option in options:
    var steps = newJArray()
    for step in option.steps:
      steps.add(%step)
    result[option.value] = %*{
      "label": option.label,
      "driver": option.driver,
      "width": option.width,
      "height": option.height,
      "partialSupported": option.partialSupported,
      "partialMaxAreaPercent": option.partialMaxAreaPercent,
      "partialMaxRefreshesBeforeFull": option.partialMaxRefreshesBeforeFull,
      "vcomRequired": option.vcomRequired,
      "httpUploadUrlRequired": option.httpUploadUrlRequired,
    }
    result[option.value]["steps"] = steps

proc defaultDeviceConfig(): DeviceConfig =
  DeviceConfig(
    vcom: 0.0,
    partial: false,
    partialMaxAreaPercent: 0.0,
    partialMaxRefreshesBeforeFull: 0,
    httpUploadUrl: "",
    httpUploadHeaders: @[],
    pins: PinOverrides(rst: -1, dc: -1, cs: -1, busy: -1, sclk: -1, mosi: -1, pwr: -1),
  )

proc deviceConfigOf(frameConfig: FrameConfig): DeviceConfig =
  ## The config's device section, or the defaults when it has none. Read
  ## only: the callers work on a private config (portalRequestConfig), never
  ## on the runtime's, so nothing is assigned back into it.
  if frameConfig == nil or frameConfig.deviceConfig.isNil:
    return defaultDeviceConfig()
  frameConfig.deviceConfig

proc applyDeviceConfigDefaults(device: string, deviceConfig: JsonNode) =
  ## Fills the pin defaults of the one board that needs them into the
  ## frame.json payload. The runtime picks them up from the reload.
  if device != "waveshare.rpi_zero_photopainter_7in3e" or deviceConfig == nil or deviceConfig.kind != JObject:
    return

  var pins = deviceConfig{"pins"}
  if pins == nil or pins.kind != JObject:
    pins = newJObject()

  for (key, fallback) in [("rst", 17), ("dc", 25), ("cs", 8), ("busy", 24), ("sclk", 11), ("mosi", 10), ("pwr", 27)]:
    if pins{key} == nil:
      pins[key] = %fallback
  deviceConfig["pins"] = pins

proc gpioButtonsForDeviceJson(device: string): JsonNode =
  result = newJArray()
  var pairs: seq[tuple[pin: int, label: string]] = @[]
  if isInkyButtonDevice(device):
    let cPin = if device in ["pimoroni.inky_impression_13", "pimoroni.inky_impression_13_2025"]: 25 else: 16
    pairs = @[(5, "A"), (6, "B"), (cPin, "C"), (24, "D")]
  for pair in pairs:
    result.add(%*{"pin": pair[0], "label": pair[1]})

proc applyGpioButtonsForDevice(data: JsonNode, device: string) =
  let buttons = gpioButtonsForDeviceJson(device)
  if buttons.len == 0:
    return
  data["gpioButtons"] = buttons

proc loggableSetupParams*(params: Table[string, string]): JsonNode =
  result = newJObject()
  for key, value in params:
    if key in ["password", "adminPass", "claimToken"]:
      result[key] = %masked(value)
    else:
      result[key] = %value

proc pendingCloudEnrollment(): JsonNode {.gcsafe.} =
  ## nil unless a claim-token enrollment is queued (boot personalization or a
  ## previous portal run).
  loadPendingEnrollment()

proc cloudLinkIsManaged(): bool {.gcsafe.} =
  {.gcsafe.}:
    withLock cloudLinkLock:
      let state = loadCloudLinkState()
      return state{"mode"}.getStr("") == "managed"

proc defaultControlMode*(frameConfig: FrameConfig): string {.gcsafe.} =
  ## What the setup form should preselect: a queued (or completed) cloud
  ## enrollment wins, then a configured self-hosted backend; a frame with
  ## neither — including the release-image "localhost" placeholder — runs
  ## standalone until the user picks something.
  if pendingCloudEnrollment() != nil or cloudLinkIsManaged() or pendingLinkCodeQueued():
    return "cloud"
  if otherControlPlaneActive(frameConfig):
    return "backend"
  "none"

proc portalRequestConfig*(frameOS: FrameOS): FrameConfig =
  ## The frame's config for one setup request (config.nim, requestConfig).
  ## The setup path used to read the runtime's live FrameConfig and even
  ## assign into it (`frameAdminAuth`, `deviceConfig`) from the worker that
  ## took POST /setup.
  requestConfig(if frameOS == nil: nil else: frameOS.frameConfig)

proc reloadLiveConfig(frameOS: FrameOS) =
  ## After frame.json was written: the runtime's config follows the file,
  ## through the same raw swap the runner's reload uses (nothing of the
  ## outgoing config is freed, so a reader mid-field never sees freed
  ## memory). Replaces the field-by-field writes persistPortalSetup used to
  ## make into the live config from the worker thread.
  if frameOS == nil or frameOS.frameConfig == nil:
    return
  updateFrameConfigFrom(frameOS.frameConfig, readConfig())

proc adminUiPreselected*(frameConfig: FrameConfig): bool =
  ## Whether the setup form's "Enable admin UI" box starts ticked. Ticked
  ## when the admin UI is already on, and on a frame that has never had an
  ## admin password (first boot): the panel is how the frame gets managed
  ## without a backend, so the form asks for a password rather than hiding
  ## the option behind an unticked box. Someone who set a password and then
  ## switched the panel off finds it off.
  let adminAuth = if frameConfig.frameAdminAuth == nil: %*{} else: frameConfig.frameAdminAuth
  let adminUser = adminAuth{"user"}.getStr("admin")
  let hasAdminPass = adminAuth{"pass"}.getStr("").len > 0
  if not hasAdminPass:
    return true
  adminAuth{"enabled"}.getBool(false) and adminUser.len > 0

proc setupOptionsProblem*(options: PortalSetupOptions, frameConfig: FrameConfig): string =
  ## What is wrong with a setup submission, or "" — the server-side check
  ## behind the form's `required` marks. Persisting "admin UI on" with no
  ## password used to silently write it OFF: the page said Saved, the
  ## panel stayed locked out.
  if options.adminEnabled:
    let existing = if frameConfig.frameAdminAuth == nil: %*{} else: frameConfig.frameAdminAuth
    if options.adminUser.strip().len == 0:
      return "Admin user is required when the admin UI is enabled"
    if options.adminPass.len == 0 and existing{"pass"}.getStr("").len == 0:
      return "Admin password is required when the admin UI is enabled"
  ""

proc parseSetupOptions*(params: Table[string, string], frameConfig: FrameConfig): PortalSetupOptions =
  let device = params.getOrDefault("device", frameConfig.device)
  let deviceConfig = deviceConfigOf(frameConfig)
  let adminAuth = if frameConfig.frameAdminAuth == nil: %*{} else: frameConfig.frameAdminAuth
  var controlMode = params.getOrDefault("controlMode", "").strip().toLowerAscii()
  let controlModeExplicit = controlMode in ["cloud", "backend", "none"]
  if not controlModeExplicit:
    controlMode = defaultControlMode(frameConfig)
  let pending = pendingCloudEnrollment()
  let defaultCloudUrl =
    if pending != nil: pending{"provider_url"}.getStr(DEFAULT_CLOUD_PROVIDER_URL)
    else: DEFAULT_CLOUD_PROVIDER_URL
  result = PortalSetupOptions(
    ssid: params.getOrDefault("ssid", ""),
    password: params.getOrDefault("password", ""),
    controlMode: controlMode,
    controlModeExplicit: controlModeExplicit,
    cloudUrl: params.getOrDefault("cloudUrl", defaultCloudUrl).strip(),
    claimToken: params.getOrDefault("claimToken", "").strip(),
    serverHost: params.getOrDefault("serverHost", frameConfig.serverHost),
    serverPort: params.getOrDefault("serverPort", $(if frameConfig.serverPort > 0: frameConfig.serverPort else: 8989)),
    serverScheme: params.getOrDefault("serverScheme", "").strip().toLowerAscii(),
    hostname: params.getOrDefault("hostname", setupHostnameValue(frameConfig)),
    timeZone: (block:
      # Only an IANA-shaped name is ever written or handed to the root side;
      # anything else keeps the zone the frame already has.
      let requested = params.getOrDefault("timeZone", "").strip()
      if requested.len > 0 and isIanaZone(requested): requested else: frameConfig.timeZone),
    device: device,
    width: parseIntParam(params.getOrDefault("width", $frameConfig.width), frameConfig.width),
    height: parseIntParam(params.getOrDefault("height", $frameConfig.height), frameConfig.height),
    vcom: parseFloatParam(params.getOrDefault("vcom", $deviceConfig.vcom), deviceConfig.vcom),
    partial: parseBoolParam(params.getOrDefault("partial", "")),
    partialMaxAreaPercent: parseFloatParam(
      params.getOrDefault("partialMaxAreaPercent", $deviceConfig.partialMaxAreaPercent),
      deviceConfig.partialMaxAreaPercent,
    ),
    partialMaxRefreshesBeforeFull: parseIntParam(
      params.getOrDefault("partialMaxRefreshesBeforeFull", $deviceConfig.partialMaxRefreshesBeforeFull),
      deviceConfig.partialMaxRefreshesBeforeFull,
    ),
    httpUploadUrl: params.getOrDefault("httpUploadUrl", deviceConfig.httpUploadUrl),
    runDriverSetup: parseBoolParam(params.getOrDefault("runDriverSetup", "")),
    adminEnabled: parseBoolParam(params.getOrDefault("adminEnabled", "")),
    adminUser: params.getOrDefault("adminUser", adminAuth{"user"}.getStr("admin")).strip(),
    adminPass: params.getOrDefault("adminPass", ""),
  )
  let defaults = partialDefaultsForDevice(device)
  if defaults.supported:
    if result.partialMaxAreaPercent <= 0:
      result.partialMaxAreaPercent = defaults.area
    if result.partialMaxRefreshesBeforeFull <= 0:
      result.partialMaxRefreshesBeforeFull = defaults.refreshes

proc writeHostname(hostname: string): bool =
  ## Applies the hostname the owner typed. Through the privileged door the
  ## answer is authoritative, so a refusal fails the setup (and names why)
  ## instead of leaving a frame that reports success but is not reachable
  ## under the name it just promised. The legacy sudo path has no such
  ## answer (passwordless sudo is not a given there) and stays best-effort.
  let base = sanitizeHostnameBase(hostname)
  if base.len == 0:
    return true
  if privilegedDoorAvailable():
    let (output, rc) = door(pvSetHostname, %*{"hostname": base})
    if rc != 0:
      let message = output.strip()
      rememberError("Could not set the hostname" & (if message.len > 0: ": " & message else: "."))
      pLog("portal:setup:hostnameError", %*{"hostname": base, "rc": rc})
      return false
    return true
  result = true
  try:
    writeFile("/etc/hostname", base & "\n")
  except CatchableError:
    discard run("printf " & shQuote(base & "\n") & " | sudo tee /etc/hostname >/dev/null || true")
  discard run("printf " & shQuote(base & "\n") & " | sudo tee /boot/frameos-hostname >/dev/null 2>/dev/null || true")
  discard run("sudo hostname " & shQuote(base) & " || true")

proc runDriverSetupFromSavedConfig*(frameOS: FrameOS, options: PortalSetupOptions): bool {.gcsafe.} =
  if not options.runDriverSetup:
    return true
  let binary = getAppFilename()
  let appDir = getAppDir()
  if binary.len == 0 or appDir.len == 0:
    rememberError("Display setup failed: runtime path not available.")
    return false
  var device = ""
  {.gcsafe.}:
    device = portalRequestConfig(frameOS).device
  pLog("portal:setup:driverSetup:start", %*{"device": device})
  let (output, rc) =
    if privilegedDoorAvailable():
      door(pvApplyDriverSetup, %*{"rebootIfRequired": true}, timeoutMs = 15 * 60 * 1000)
    else:
      run("cd " & shQuote(appDir) & " && sudo -n " & shQuote(binary) & " driver-setup --reboot-if-required")
  if rc == 0:
    pLog("portal:setup:driverSetup:done", %*{"device": device})
    return true
  let message = output.strip()
  rememberError("Display setup failed" & (if message.len > 0: ": " & message else: "."))
  pLog("portal:setup:driverSetup:error", %*{"device": device, "rc": rc})
  false

proc persistPortalSetup*(frameOS: FrameOS, options: PortalSetupOptions): bool =
  ## Writes the form into frame.json and reloads the runtime's config from
  ## it. Runs on the mummy worker that took POST /setup: every read here is
  ## of this thread's own parse of the file (portalRequestConfig), and the
  ## live config changes only through reloadLiveConfig's swap at the end —
  ## never field by field from this thread.
  let frameConfig = portalRequestConfig(frameOS)
  let filename = getConfigFilename()
  let device = options.device.strip()
  let oldFrameHost = frameConfig.frameHost
  let frameHost = frameHostFromHostname(options.hostname)
  let hostnameBase = hostnameBaseFromFrameHost(frameHost)
  var serverPort = parseIntParam(options.serverPort, frameConfig.serverPort)
  if serverPort <= 0 or serverPort > 65535:
    serverPort = if frameConfig.serverPort > 0: frameConfig.serverPort else: 8989
  # The scheme is stated, never left to the port: the form's choice, else
  # the one the frame already runs with (which setConfigDefaults seeded from
  # the port for a frame.json from before the key). A scheme or port typed
  # into the host ("https://backend:8443") wins over both fields.
  var serverScheme = if options.serverScheme in ["http", "https"]: options.serverScheme else: frameConfig.serverScheme
  let typedServer = splitServerAddress(options.serverHost)
  if typedServer.port > 0: serverPort = typedServer.port
  if typedServer.scheme.len > 0: serverScheme = typedServer.scheme

  try:
    var data =
      if filename.len > 0 and fileExists(filename):
        parseFile(filename)
      else:
        newJObject()
    if data == nil or data.kind != JObject:
      data = newJObject()

    var serverHost = frameConfig.serverHost
    if not options.controlModeExplicit:
      # Nothing about the control plane changes: serverHost, the queued
      # claim and the panel link code all stay as they are.
      discard
    elif options.controlMode == "backend":
      if typedServer.host.len > 0:
        serverHost = typedServer.host
        data["serverHost"] = %serverHost
    else:
      # Cloud-enrolled and standalone frames must not carry a serverHost: a
      # non-loopback value means "a self-hosted backend owns this frame" and
      # blocks cloud enrollment (enrollment.nim, otherControlPlaneActive).
      serverHost = ""
      data["serverHost"] = %""
    data["serverPort"] = %serverPort
    data["serverScheme"] = %normalizeServerScheme(serverScheme, serverPort)

    data["frameHost"] = %frameHost
    if options.timeZone.strip().len > 0 and isIanaZone(options.timeZone.strip()):
      data["timeZone"] = %options.timeZone.strip()
    # The image ships as "FrameOS Setup"; a card that has just been given a
    # hostname is named after it (the same rule cloud enrollment applies —
    # a backend that adopted such a card showed "FrameOS Setup", 2026-09-08).
    let currentName = data{"name"}.getStr("").strip()
    if currentName.len == 0 or currentName == oldFrameHost or currentName in ImagePlaceholderNames:
      data["name"] = %hostnameBase

    if device.len > 0:
      data["device"] = %device

    let dims = nativeDeviceDimensions(device)
    var width = options.width
    var height = options.height
    if width <= 0 and dims.width > 0:
      width = dims.width
    if height <= 0 and dims.height > 0:
      height = dims.height
    if width > 0:
      data["width"] = %width
    if height > 0:
      data["height"] = %height

    var deviceConfig = data{"deviceConfig"}
    if deviceConfig == nil or deviceConfig.kind != JObject:
      deviceConfig = newJObject()
    deviceConfig["vcom"] = %options.vcom
    deviceConfig["partial"] = %options.partial
    deviceConfig["partialMaxAreaPercent"] = %options.partialMaxAreaPercent
    deviceConfig["partialMaxRefreshesBeforeFull"] = %options.partialMaxRefreshesBeforeFull
    deviceConfig["uploadUrl"] = %options.httpUploadUrl.strip()
    applyDeviceConfigDefaults(device, deviceConfig)
    data["deviceConfig"] = deviceConfig

    applyGpioButtonsForDevice(data, device)

    let existingAdmin = if frameConfig.frameAdminAuth == nil: %*{} else: frameConfig.frameAdminAuth
    let adminUser = options.adminUser.strip()
    let adminPass =
      if options.adminPass.len > 0:
        options.adminPass
      else:
        existingAdmin{"pass"}.getStr("")
    if options.adminEnabled and adminUser.len > 0 and adminPass.len > 0:
      data["frameAdminAuth"] = %*{"enabled": true, "user": adminUser, "pass": adminPass}
    else:
      data["frameAdminAuth"] = %*{"enabled": false, "user": adminUser, "pass": ""}

    # Atomic and private: this runs from the first-boot POST /setup with
    # frameAdminAuth.pass in clear, so a power cut mid-write must leave the
    # old frame.json, not a truncated one the frame cannot boot from — and
    # the file must never sit at 0644.
    writePrivateFile(filename, pretty(data, indent = 4) & "\n")
    reloadLiveConfig(frameOS)
    if not writeHostname(hostnameBase):
      return false

    if not options.controlModeExplicit:
      discard
    elif options.controlMode == "cloud":
      if options.claimToken.len > 0:
        # A fresh claim code replaces whatever enrollment was queued; blank
        # keeps the boot-provisioned one. The hub thread redeems it once the
        # network is up (connectToWifi nudges it).
        if not writePendingEnrollment(options.claimToken, options.cloudUrl, hostnameBase):
          rememberError("Failed to save the cloud claim code.")
          pLog("portal:setup:cloudEnrollError", %*{"providerUrl": options.cloudUrl})
          return false
      elif pendingCloudEnrollment() == nil and not cloudLinkIsManaged():
        # No claim code at all: queue a panel-displayed link code instead
        # (docs/cloud-frames.md, flow B). Once online, the hub thread starts
        # a device flow and the display shows the code + QR to claim this
        # frame — reading it off the panel is the ownership proof.
        if not writePendingLinkCode(options.cloudUrl):
          rememberError("Failed to queue the cloud link code.")
          pLog("portal:setup:linkCodeError", %*{"providerUrl": options.cloudUrl})
          return false
    else:
      # Picking a backend or standalone retires a queued panel link code.
      clearPendingLinkCode()

    pLog("portal:setup:persisted", %*{
      "controlMode": options.controlMode,
      "serverHost": serverHost,
      "serverPort": serverPort,
      "serverScheme": data["serverScheme"].getStr(""),
      "frameHost": frameHost,
      "device": data{"device"}.getStr(""),
      "width": data{"width"}.getInt(0),
      "height": data{"height"}.getInt(0),
      "adminEnabled": data["frameAdminAuth"]{"enabled"}.getBool(false),
    })
    rememberError("")
    true
  except CatchableError as e:
    rememberError("Failed to save setup: " & e.msg)
    pLog("portal:setup:persistError", %*{"error": e.msg})
    false

proc parseWifiInterfaceFromNmcli(output: string): string =
  for line in output.splitLines():
    let parts = line.split(':')
    if parts.len < 2:
      continue
    if parts[1] != "wifi":
      continue
    if parts.len >= 3 and parts[2] == "unavailable":
      continue
    if parts[0].len > 0:
      return parts[0]
  return ""

proc nmDeviceStatus(): (string, int) {.gcsafe.} =
  if privilegedDoorAvailable():
    return door(pvNmDeviceStatus)
  run("sudo nmcli -t -f DEVICE,TYPE,STATE device status 2>/dev/null || true")

proc nmGetWifiDevice(): string =
  let (output, rc) = nmDeviceStatus()
  if rc != 0:
    return "wlan0"

  let activeDevice = parseWifiInterfaceFromNmcli(output)
  if activeDevice.len > 0:
    return activeDevice

  for line in output.splitLines():
    let parts = line.split(':')
    if parts.len < 2 or parts[1] != "wifi" or parts[0].len == 0:
      continue
    if parts.len >= 3 and parts[2] == "unavailable":
      continue
    return parts[0]
  return "wlan0"

proc supplicantWifiDevice(): string {.gcsafe.} =
  ## `iw dev` output does not change while the frame runs, so detect once.
  {.gcsafe.}:
    withLock networkBackendLock:
      if networkWifiDevice.len > 0:
        return networkWifiDevice & ""
    let device = wpa.detectWifiDevice(networkContext())
    withLock networkBackendLock:
      networkWifiDevice = device
      return networkWifiDevice & ""

proc getWifiDevice*(): string =
  case activeNetworkBackend()
  of nbSupplicant: supplicantWifiDevice()
  else: nmGetWifiDevice()

proc getReadyWifiDevice(): string =
  if activeNetworkBackend() == nbSupplicant:
    # There is no "managed and ready" concept without NetworkManager: the
    # interface either exists or it does not.
    return supplicantWifiDevice()
  let (output, rc) = nmDeviceStatus()
  if rc != 0:
    return ""
  parseWifiInterfaceFromNmcli(output)

proc waitForReadyWifiDevice(): string =
  for attempt in 1..hotspotDeviceWaitAttempts:
    result = getReadyWifiDevice()
    if result.len > 0:
      return
    pLog("portal:startAp:wifiDeviceWait",
         %*{"attempt": attempt, "attempts": hotspotDeviceWaitAttempts})
    if attempt < hotspotDeviceWaitAttempts:
      portalSleepHook(hotspotDeviceWaitDelayMs)

proc scannedNetworks(frameOS: FrameOS): seq[string] =
  if activeNetworkBackend() == nbSupplicant:
    return wpa.availableNetworks(networkContext(), supplicantWifiDevice(), networkToolProbe())

  if privilegedDoorAvailable():
    # nm-wifi-list answers ACTIVE:SSID rows; the SSID may itself contain ':'.
    let (output, rc) = door(pvNmWifiList)
    if rc != 0:
      return @[]
    for line in output.splitLines():
      let sep = line.find(':')
      let ssid = (if sep >= 0: line[sep + 1 .. ^1] else: line).strip()
      if ssid.len > 0 and ssid notin result:
        result.add ssid
    return
  let (output, rc) = run("sudo nmcli --terse --fields SSID device wifi list 2>/dev/null || true")
  if rc != 0:
    return @[]
  for line in output.splitLines():
    let ssid = line.strip()
    if ssid.len > 0 and ssid notin result:
      result.add ssid

proc availableNetworks*(frameOS: FrameOS): seq[string] =
  ## Return a list of nearby Wi-Fi SSIDs. Same shape from either backend: the
  ## portal UI must not care which one is active. The frame's own setup
  ## hotspot is what the phone is connected to while it looks at this list —
  ## a scan sees it too, and offering it back as a network to join is a trap
  ## (2026-09-06, Zero 2 W: "FrameOS-Setup" listed between the home SSIDs).
  let frameConfig = portalRequestConfig(frameOS)
  let ownSsid = if frameConfig.network != nil: frameConfig.network.wifiHotspotSsid.strip() else: ""
  for ssid in scannedNetworks(frameOS):
    if ownSsid.len > 0 and ssid == ownSsid:
      continue
    result.add ssid

proc hotspotRunning(frameOS: FrameOS): bool =
  if activeNetworkBackend() == nbSupplicant:
    result = wpa.hotspotRunning(networkContext())
  elif privilegedDoorAvailable():
    let (output, _) = door(pvNmConnections, %*{"active": true})
    result = false
    for line in output.splitLines():
      if line.strip() == nmHotspotName:
        result = true
  else:
    let (output, _) = run("sudo nmcli --colors no -t -f NAME connection show --active | grep '^" &
                       nmHotspotName & "$' || true")
    result = output.strip().len > 0
  frameOS.network.hotspotStatus = if result: HotspotStatus.enabled else: HotspotStatus.disabled

proc hotspotUp*(frameOS: FrameOS): bool =
  ## Whether the radio is the setup hotspot now, one this runtime did not
  ## raise included (NetworkManager and hostapd keep theirs through a restart
  ## of FrameOS). One on its way up or down is left to who is at it.
  if frameOS.network.hotspotStatus in {HotspotStatus.starting, HotspotStatus.stopping}:
    return false
  hotspotRunning(frameOS)

proc anyWifiConfigured(frameOS: FrameOS): bool =
  if activeNetworkBackend() == nbSupplicant:
    return wpa.anyWifiConfigured(networkContext(), supplicantWifiDevice())
  if privilegedDoorAvailable():
    let (output, _) = door(pvNmConnections)
    for line in output.splitLines():
      let name = line.strip()
      if name.len > 0 and name != "lo":
        return true
    return false
  let (output, _) = run("sudo nmcli --colors no -t -f NAME connection show | grep -v '^lo$' || true")
  result = output.strip().len > 0

proc activeConnectionStatus*(frameOS: FrameOS): JsonNode =
  ## Current SSID / connection state, in one shape for both backends.
  if activeNetworkBackend() == nbSupplicant:
    return wpa.logJson(wpa.status(networkContext(), supplicantWifiDevice(), networkToolProbe()))
  var nameOutput = ""
  var ssidOutput = ""
  if privilegedDoorAvailable():
    let (names, _) = door(pvNmConnections, %*{"active": true})
    for line in names.splitLines():
      if line.strip().len > 0:
        nameOutput = line
        break
    let (wifi, _) = door(pvNmWifiList)
    for line in wifi.splitLines():
      if line.startsWith("yes:"):
        ssidOutput = line
        break
  else:
    nameOutput = run("sudo nmcli --colors no -t -f NAME connection show --active | head -n1 || true")[0]
    ssidOutput = run(
      "sudo nmcli --colors no -t -f ACTIVE,SSID device wifi list 2>/dev/null | grep '^yes:' | head -n1 || true")[0]
  let connectionName = nameOutput.strip()
  var ssid = ssidOutput.strip()
  if ssid.startsWith("yes:"):
    ssid = ssid["yes:".len .. ^1]
  %*{
    "connected": connectionName.len > 0 and connectionName != nmHotspotName,
    "ssid": ssid,
    "state": (if connectionName.len > 0: "COMPLETED" else: ""),
    "ip": "",
  }

proc stopAp*(frameOS: FrameOS) {.gcsafe.} =
  ## Tear down the hotspot
  when defined(android):
    # The app owns Wi-Fi on Android: no hostapd, no NetworkManager.
    return
  if not hotspotRunning(frameOS):
    pLog("portal:stopAp:notStarted")
    return
  pLog("portal:stopAp")
  frameOS.network.hotspotStatus = HotspotStatus.stopping
  if activeNetworkBackend() == nbSupplicant:
    wpa.stopHotspot(networkContext(), supplicantWifiDevice())
  elif privilegedDoorAvailable():
    discard door(pvNmHotspotStop)
  else:
    discard run("sudo nmcli connection down " & shQuote(nmHotspotName) & " || true")
    discard run("sudo nmcli connection delete " & shQuote(nmHotspotName) & " || true")
  frameOS.network.hotspotStatus = HotspotStatus.disabled
  if frameOS.server != nil:
    stopHotspotListener(frameOS.server.mummy)
  pLog("portal:stopAp:done")

proc finishStartedHotspot(frameOS: FrameOS, frameConfig: FrameConfig, showScene = true): bool {.gcsafe.} =
  ## Shared by both backends: once the AP is up the rest of the portal
  ## (hotspot listener, hotspot scene, auto-timeout) behaves identically.
  frameOS.network.hotspotStatus = HotspotStatus.enabled
  if frameOS.server != nil:
    let listeners = startHotspotListener(frameOS.server.mummy, frameConfig)
    pLog("portal:startAp:listener", %*{"port": listeners.port, "address": listeners.address,
                                        "captivePort": listeners.captivePort})
  let hotspotStarted = getMonoTime()
  frameOS.network.hotspotStartedAt = epochTime()
  pLog("portal:startAp:done")
  if showScene:
    sendEvent("setCurrentScene", %*{"sceneId": "system/wifiHotspot".SceneId}, eoSystem)
  if portalAutoTimeoutEnabledHook():
    # The timeout thread outlives this call: it gets the two values it needs,
    # not a config.
    spawn hotspotAutoTimeoutLoop(runtimeHandle(frameOS), hotspotStarted,
                                 frameConfig.network.wifiHotspotTimeoutSeconds,
                                 effectiveWifiCountry(frameConfig))
  true

proc startApSupplicant(frameOS: FrameOS, frameConfig: FrameConfig, showScene: bool) {.gcsafe.} =
  let device = supplicantWifiDevice()
  if device.len == 0:
    frameOS.network.hotspotStatus = HotspotStatus.error
    pLog("portal:startAp:noWifiDevice")
    pLog("portal:startAp:error")
    return

  for attempt in 1..hotspotStartAttempts:
    let res = wpa.startHotspot(networkContext(), device,
                               frameConfig.network.wifiHotspotSsid,
                               frameConfig.network.wifiHotspotPassword,
                               networkToolProbe())
    if res.ok:
      pLog("portal:startAp:supplicant", %*{"device": device, "dhcp": res.message})
      discard finishStartedHotspot(frameOS, frameConfig, showScene)
      return
    rememberError(res.message)
    pLog("portal:startAp:supplicantFailed",
         %*{"device": device, "error": res.message, "attempt": attempt, "attempts": hotspotStartAttempts})
    if attempt < hotspotStartAttempts:
      portalSleepHook(hotspotStartRetryDelayMs)

  frameOS.network.hotspotStatus = HotspotStatus.error
  pLog("portal:startAp:error")

proc startAp*(frameOS: FrameOS, frameConfig: FrameConfig, showScene = true) {.gcsafe.} =
  ## Bring up the setup hotspot with the name and password in `frameConfig`.
  ## That config is one the calling thread owns: the runtime's own at boot,
  ## the connect thread's portalRequestConfig after a failed join, where a
  ## string read off the live config could tear under a reload (AGENTS.md,
  ## "Refs do not cross threads").
  ## `showScene`: the screen that tells a phone how to join comes up with it;
  ## the frame page raising it again after a failed join stays up instead.
  when defined(android):
    # Android has no hostapd to drive and the app owns the radio.
    return
  if hotspotRunning(frameOS):
    pLog("portal:startAp:alreadyRunning")
    return
  pLog("portal:startAp")
  frameOS.network.hotspotStatus = HotspotStatus.starting
  let useDoor = privilegedDoorAvailable()
  if not useDoor:
    discard run("sudo rfkill unblock wifi || true")

  if activeNetworkBackend() == nbSupplicant:
    startApSupplicant(frameOS, frameConfig, showScene)
    return

  if useDoor:
    discard door(pvNmRadioOn)
  else:
    discard run("sudo nmcli radio wifi on || true")

  let wifiHotspotSsid = frameConfig.network.wifiHotspotSsid
  let wifiHotspotPassword = frameConfig.network.wifiHotspotPassword
  let maskedHotspotPassword = masked(wifiHotspotPassword)

  if useDoor:
    # One verb does the add / modify / up sequence below as root
    # (privileged_worker.nim, nm-hotspot-start); the psk goes as an argv
    # entry to nmcli there and never through a shell.
    for attempt in 1..hotspotStartAttempts:
      let wifiDevice = waitForReadyWifiDevice()
      if wifiDevice.len == 0:
        frameOS.network.hotspotStatus = HotspotStatus.error
        pLog("portal:startAp:noWifiDevice", %*{"attempt": attempt, "attempts": hotspotStartAttempts})
        pLog("portal:startAp:error")
        return
      let (_, rc) = door(pvNmHotspotStart, %*{
        "device": wifiDevice, "ssid": wifiHotspotSsid, "psk": wifiHotspotPassword,
      })
      if rc == 0:
        discard finishStartedHotspot(frameOS, frameConfig, showScene)
        return
      pLog("portal:startAp:retry", %*{"attempt": attempt, "attempts": hotspotStartAttempts})
      if attempt < hotspotStartAttempts:
        portalSleepHook(hotspotStartRetryDelayMs)
    frameOS.network.hotspotStatus = HotspotStatus.error
    pLog("portal:startAp:error")
    return

  proc buildHotspotAddCmd(wifiDevice: string): string =
    fmt"sudo nmcli connection add type wifi ifname {shQuote(wifiDevice)} " &
      fmt"con-name {shQuote(nmHotspotName)} autoconnect no ssid {shQuote(wifiHotspotSsid)}"

  proc buildHotspotModifyCmd(password: string): string =
    fmt"sudo nmcli connection modify {shQuote(nmHotspotName)} " &
      "802-11-wireless.mode ap 802-11-wireless.band bg " &
      fmt"802-11-wireless-security.key-mgmt wpa-psk " &
      fmt"802-11-wireless-security.psk {shQuote(password)} " &
      fmt"ipv4.method shared ipv4.addresses {shQuote(nmHotspotAddress)} ipv6.method ignore"

  proc buildHotspotUpCmd(): string =
    fmt"sudo nmcli --wait 15 connection up {shQuote(nmHotspotName)}"

  # The refs are arguments, not captured: a closure's environment holds a
  # counted one, and letting it go files the runtime's own FrameOS among this
  # thread's cycle roots (AGENTS.md, "Refs do not cross threads").
  proc startConfiguredHotspot(frameOS: FrameOS, frameConfig: FrameConfig, wifiDevice: string,
                              showScene: bool): bool =
    if run("sudo nmcli device set " & shQuote(wifiDevice) & " managed yes || true")[1] != 0:
      frameOS.network.hotspotStatus = HotspotStatus.error
      pLog("portal:startAp:managedFailed", %*{"device": wifiDevice})
      pLog("portal:startAp:error")
      return false

    if run(buildHotspotAddCmd(wifiDevice))[1] != 0:
      pLog("portal:startAp:addFailed", %*{"device": wifiDevice})
      return false

    if run(buildHotspotModifyCmd(wifiHotspotPassword),
           loggedCmd = buildHotspotModifyCmd(maskedHotspotPassword))[1] != 0:
      pLog("portal:startAp:modifyFailed", %*{"device": wifiDevice})
      return false

    if run(buildHotspotUpCmd())[1] != 0:
      pLog("portal:startAp:activateFailed", %*{"device": wifiDevice})
      return false

    discard run("sudo nmcli connection modify " & shQuote(nmHotspotName) & " 802-11-wireless.ap-isolation 1 || true")
    return finishStartedHotspot(frameOS, frameConfig, showScene)

  for attempt in 1..hotspotStartAttempts:
    discard run("sudo nmcli connection delete " & shQuote(nmHotspotName) & " 2>/dev/null || true")
    let wifiDevice = waitForReadyWifiDevice()
    if wifiDevice.len == 0:
      frameOS.network.hotspotStatus = HotspotStatus.error
      pLog("portal:startAp:noWifiDevice", %*{"attempt": attempt, "attempts": hotspotStartAttempts})
      pLog("portal:startAp:error")
      return

    if startConfiguredHotspot(frameOS, frameConfig, wifiDevice, showScene):
      return

    pLog("portal:startAp:retry", %*{"attempt": attempt, "attempts": hotspotStartAttempts})
    if attempt < hotspotStartAttempts:
      portalSleepHook(hotspotStartRetryDelayMs)

  frameOS.network.hotspotStatus = HotspotStatus.error
  pLog("portal:startAp:error")


proc restoreStation*(frameOS: FrameOS, wifiCountry: string) {.gcsafe.} =
  ## Back on the saved network after `stopAp`. NetworkManager autoconnects once
  ## the AP profile is down; the supplicant backend has to be told. Without
  ## this a frame whose boot join was merely slow spent the hotspot's 5 minutes
  ## offline and then had no network at all until the next reboot.
  if activeNetworkBackend() != nbSupplicant:
    return
  let device = supplicantWifiDevice()
  let res = wpa.repairStation(networkContext(), device, networkToolProbe(), wifiCountry)
  pLog("portal:stopAp:stationRestored", %*{"device": device, "ok": res.ok, "detail": res.message})
  frameOS.network.status = if res.ok: NetworkStatus.connected else: NetworkStatus.error
  if res.ok:
    requestEnrollmentNudge()

proc awaitNetworkInRange*(frameOS: FrameOS, ssid: string) {.gcsafe.} =
  ## After `stopAp`: the radio saw nothing while it was the hotspot, and a join
  ## to a network it has not seen yet fails at once. Returns when `ssid` is
  ## heard, or after a few scans (a hidden one never is).
  for attempt in 1..rangeScanAttempts:
    {.cast(gcsafe).}: # as the page's scan calls it, on the same worker
      if ssid in availableNetworks(frameOS):
        return
    if attempt < rangeScanAttempts:
      portalSleepHook(rangeScanDelayMs)

proc hotspotAutoTimeoutLoop(handle: RuntimeHandle, startedAt: MonoTime, timeoutSeconds: float,
                            wifiCountry: string) {.gcsafe, nimcall.} =
  ## Its own thread: the timeout and the Wi-Fi country arrive as values,
  ## copied from the config of the thread that raised the hotspot.
  let frameOS {.cursor.} = frameOSOf(handle)
  let raisedAt = frameOS.network.hotspotStartedAt
  while true:
    portalSleepHook(1000)
    if frameOS.network.hotspotStatus != HotspotStatus.enabled:
      return
    if frameOS.network.hotspotStartedAt != raisedAt:
      return # let go and raised again since: that one has a timeout of its own
    if timeoutSeconds <= 0:
      return # disabled or mis-configured - bail out immediately

    if (getMonoTime() - startedAt) >= initDuration(milliseconds = int(timeoutSeconds * 1000)):
      pLog("portal:stopAp:autoTimeout")
      stopAp(frameOS)
      restoreStation(frameOS, wifiCountry)
      # Somebody typing a network's password on the frame page keeps the page.
      var onPage = false
      {.cast(gcsafe).}:
        onPage = isSceneSettings(getLastPublicSceneState()[0].string)
      if not onPage:
        sendEvent("setCurrentScene", %*{"sceneId": getFirstSceneId()}, eoSystem)
      return

proc attemptConnectSupplicant(frameConfig: FrameConfig, ssid, password: string): bool {.gcsafe.} =
  ## No post-connect grace sleep here (unlike the nmcli path): wpa.connect
  ## only returns once the DHCP client has actually produced an address.
  let device = supplicantWifiDevice()
  let res = wpa.connect(networkContext(), device, ssid, password, effectiveWifiCountry(frameConfig),
                        networkToolProbe())
  pLog("portal:connect:supplicant",
       %*{"device": device, "ssid": ssid, "ok": res.ok, "detail": res.message})
  if not res.ok:
    rememberError(res.message)
  res.ok

proc attemptConnect*(frameOS: FrameOS, frameConfig: FrameConfig, ssid, password: string,
    showFirstScene = true): bool {.gcsafe.} =
  ## Joins `ssid`. `frameConfig` is the calling thread's own (startAp says
  ## why); only the supplicant backend reads it, for the Wi-Fi country.
  ## `showFirstScene`: the frame goes to its first scene after, as the setup
  ## portal wants; the settings panel's frame page stays up instead.
  frameOS.network.status = NetworkStatus.connecting

  if activeNetworkBackend() == nbSupplicant:
    result = attemptConnectSupplicant(frameConfig, ssid, password)
    frameOS.network.status = if result: NetworkStatus.connected else: NetworkStatus.error
    if showFirstScene:
      sendEvent("setCurrentScene", %*{"sceneId": getFirstSceneId()}, eoSystem)
    return

  if privilegedDoorAvailable():
    let wifiDevice = getWifiDevice()
    let (doorOutput, doorRc) = door(pvNmWifiConnect, %*{"ssid": ssid, "psk": password, "device": wifiDevice})
    result = doorRc == 0
    pLog("portal:exec", %*{"cmd": "privileged nm-wifi-connect ssid=" & ssid & " psk=" & masked(password),
                          "rc": doorRc, "output": doorOutput.strip()})
    frameOS.network.status = if result: NetworkStatus.connected else: NetworkStatus.error
    if frameOS.network.status == NetworkStatus.connected:
      portalSleepHook(5000) # give DHCP etc a moment
    if showFirstScene:
      sendEvent("setCurrentScene", %*{"sceneId": getFirstSceneId()}, eoSystem)
    return

  discard run(fmt"sudo -n nmcli connection delete '{nmConnectionName}' 2>/dev/null || true")
  let wifiDevice = getWifiDevice()

  var rc = 1
  var output = ""
  var nmcliArgs = @[
    "--wait", "15", # abort if not connected in 15 s
    "device", "wifi", "connect", ssid,
    "password", password,
    "ifname", wifiDevice, "name", nmConnectionName,
  ]
  let sudoArgs = @["-n", "nmcli"] & nmcliArgs # -n = never prompt for pwd
  let connectResult = portalNmcliConnectHook(sudoArgs)
  rc = connectResult.rc
  output = connectResult.output
  var loggedCommand = "sudo " & $maskedPasswordArgs(sudoArgs)

  if rc != 0:
    nmcliArgs = @[
      "--wait", "15",
      "device", "wifi", "connect", ssid,
      "password", password,
      "name", nmConnectionName,
    ]
    let fallbackArgs = @["-n", "nmcli"] & nmcliArgs
    let fallbackResult = portalNmcliConnectHook(fallbackArgs)
    rc = fallbackResult.rc
    output = fallbackResult.output
    loggedCommand = "sudo " & $maskedPasswordArgs(fallbackArgs)

  pLog("portal:exec",
       %*{"cmd": loggedCommand, "rc": rc, "output": output.strip()})

  result = (rc == 0)
  frameOS.network.status = if result: NetworkStatus.connected else: NetworkStatus.error

  if frameOS.network.status == NetworkStatus.connected:
    portalSleepHook(5000) # give DHCP etc a moment

  if showFirstScene:
    sendEvent("setCurrentScene", %*{"sceneId": getFirstSceneId()}, eoSystem)

# Immediately sync the clock so HTTPS certificates validate
const clockSyncMarkerPath = "/run/systemd/timesync/synchronized"
const clockSyncWaitMs = 45 * 1000

proc waitForClockSync*(maxMs = clockSyncWaitMs): bool {.gcsafe.} =
  ## True once timesyncd has marked the clock synchronized (it touches
  ## /run/systemd/timesync/synchronized on every successful sync), polling for
  ## up to `maxMs`. Sliced through the tick hook so the boot screen keeps
  ## moving while a frame with no RTC waits for its first NTP answer.
  let deadline = getMonoTime() + initDuration(milliseconds = maxMs)
  while true:
    if fileExists(clockSyncMarkerPath):
      return true
    if getMonoTime() >= deadline:
      return false
    {.gcsafe.}:
      waitBetweenNetworkAttempts(1000)

proc syncClock*() =
  ## Tries the best available tool on the current distro. On a systemd host a
  ## running timesyncd is left alone and waited for: restarting it on every
  ## retry (2026-09-04, Cloud-5) killed the sync it was about to complete.
  if privilegedDoorAvailable():
    discard door(pvSyncClock, timeoutMs = clockSyncTimeoutMs)
    return
  try:
    # Any systemd host: systemd-timesyncd, started if it is not running
    if fileExists("/run/systemd/system"):
      if runShellWithParentStreams("systemctl is-active --quiet systemd-timesyncd.service",
                                   timeoutMs = clockSyncTimeoutMs).exitCode != 0:
        discard runShellWithParentStreams("sudo systemctl start systemd-timesyncd.service",
                                          timeoutMs = clockSyncTimeoutMs)
      discard waitForClockSync()
    # Classic Debian / Raspberry Pi OS: one‑shot ntpd
    elif findExe("ntpd") != "":
      discard runShellWithParentStreams("sudo ntpd -gq",
                                        timeoutMs = clockSyncTimeoutMs) # exits after first successful poll
    # BusyBox systems (rare): fall back to sntp
    elif findExe("sntp") != "":
      discard runShellWithParentStreams("sudo sntp -sS pool.ntp.org",
                                        timeoutMs = clockSyncTimeoutMs)
  except CatchableError:
    echo "⚠️  Time‑sync failed – will retry later"

var portalSyncClockHook*: proc() {.gcsafe, nimcall.} = nil
  ## A test's stand-in for the setup form's clock sync.

proc localNetworkAddress*(frameOS: FrameOS): string {.gcsafe.} =
  ## The frame's address on a network it has joined, by Wi-Fi or cable, or "".
  ## What decides the setup hotspot once the network check has failed: the
  ## check asks for the internet, and a network that is kept off it (one for
  ## IoT devices) is still the frame's network. Raising the hotspot there took
  ## a working Wi-Fi away for five minutes at every start (#392).
  if hotspotRunning(frameOS):
    return ""
  wpa.parseLocalAddress(portalRunHook("ip -4 addr show 2>/dev/null || true")[0])

proc keepsNetworkWithoutInternet*(frameOS: FrameOS): bool {.gcsafe.} =
  ## After a failed check: whether the frame stays on the network it is on.
  let address = localNetworkAddress(frameOS)
  result = address.len > 0
  if result:
    pLog("networkCheck", %*{"status": "no_internet", "address": address,
                            "action": "staying on the local network"})

proc logNetworkDiagnostics*(reason: string) {.gcsafe.} =
  ## Snapshot of resolver + interface state for the log, taken when the
  ## network check fails. "Temporary failure in name resolution" on a frame
  ## that plainly has an address used to be undiagnosable from the logs: the
  ## check only ever said "error" and then raised the hotspot.
  let (output, _) = portalRunHook(networkDiagnosticsCommand())
  pLog("networkCheck:diagnostics", %*{"reason": reason, "output": output.strip()})

proc connectToWifi*(frameOS: FrameOS, options: PortalSetupOptions) {.gcsafe.} =
  # This thread's own parse: the connect thread is not the runtime's.
  var frameConfig: FrameConfig
  {.gcsafe.}:
    frameConfig = portalRequestConfig(frameOS)

  stopAp(frameOS) # close hotspot before connecting
  # The system zone follows the form (clocks on the panel were all UTC after
  # a hotspot setup, 2026-09-07): the frame's own copy is already in
  # frameConfig, this links /etc/localtime through the door as root.
  if options.timeZone.strip().len > 0:
    {.cast(gcsafe).}:
      discard setupTimezone(options.timeZone.strip()) # logs its own outcome
    pLog("portal:setup:timezone", %*{"zone": options.timeZone.strip()})
  # The "Saved!" page polls /setup/status and only moves on once this is
  # `connected`: between the hotspot going down and the join landing the
  # phone may still reach the old 10.42.0.1 address for a moment.
  frameOS.network.status = NetworkStatus.connecting
  noteNetworkCheck(NetworkStatus.connecting)

  proc finishJoin() =
    pLog("portal:connect:configPersisted",
         %*{"serverHost": frameConfig.serverHost, "serverPort": frameConfig.serverPort,
             "frameHost": frameConfig.frameHost, "device": frameConfig.device})
    rememberError("")
    # Any cloud enrollment queued before this point failed with network
    # errors and sits in backoff; the network is up now.
    requestEnrollmentNudge()
    discard runDriverSetupFromSavedConfig(frameOS, options)
    sendEvent("setCurrentScene", %*{"sceneId": getFirstSceneId()}, eoSystem)

  if attemptConnect(frameOS, frameConfig, options.ssid, options.password):
    if portalSyncClockHook.isNil: syncClock() else: portalSyncClockHook()
    for attempt in 0..<4:
      try:
        let response = networkCheckGet(frameConfig.network.networkCheckUrl)
        if response.status.startsWith("200"):
          frameOS.network.status = NetworkStatus.connected
          noteNetworkCheck(NetworkStatus.connected)
          log(%*{"event": "networkCheck", "status": "success"})
          finishJoin()
          return
        else:
          log(%*{"event": "networkCheck", "status": "failed", "response": response.status})
          frameOS.network.status = NetworkStatus.error
          noteNetworkCheck(NetworkStatus.error, "HTTP " & response.status)
          rememberError("Network check failed. Please try again." &
                        fmt" (HTTP {response.status})")
          portalSleepHook(3000 * (attempt + 1)) # wait before retrying
      except CatchableError as e:
        log(%*{"event": "networkCheck", "status": "error", "error": e.msg})
        frameOS.network.status = NetworkStatus.error
        noteNetworkCheck(NetworkStatus.error, e.msg)
        rememberError("Network check failed: " & e.msg)
        portalSleepHook(3000 * (attempt + 1)) # wait before retrying

    log(%*{"event": "portal:connect:netCheckFailed"})
    logNetworkDiagnostics("portal connect")
    if keepsNetworkWithoutInternet(frameOS):
      # The join worked, which is what the form asked for. The status screen
      # keeps saying that there is no internet (noteNetworkCheck, above).
      frameOS.network.status = NetworkStatus.connected
      finishJoin()
    else:
      startAp(frameOS, frameConfig) # fall back to AP
  else:
    log(%*{"event": "portal:connectFailed"})
    frameOS.network.status = NetworkStatus.error
    noteNetworkCheck(NetworkStatus.error, "Wi-Fi join failed")
    rememberError("Wifi connection failed. Check your credentials.")
    startAp(frameOS, frameConfig)

proc connectToWifiDetached*(handle: RuntimeHandle, options: PortalSetupOptions) {.gcsafe, nimcall.} =
  ## The `spawn` entry point for POST /setup: the runtime by handle (see
  ## RuntimeHandle), the form as a value.
  let frameOS {.cursor.} = frameOSOf(handle)
  connectToWifi(frameOS, options)

type NetworkCheck* = object
  ## What the boot's network check needs, as values: on a touch screen it runs
  ## on a thread of its own (startNetworkCheckBehind), and the runtime's
  ## config stays on the runtime's thread.
  url*: string
  timeoutSeconds*: float
  country*: string
  localOnly*: bool
    ## "Wait for network before rendering" is off and the check runs for the
    ## boot hotspot alone: being on a network answers it, nothing is fetched.

proc networkCheckOf*(frameConfig: FrameConfig): NetworkCheck =
  NetworkCheck(url: frameConfig.network.networkCheckUrl,
               timeoutSeconds: frameConfig.network.networkCheckTimeoutSeconds,
               country: effectiveWifiCountry(frameConfig),
               localOnly: not frameConfig.network.networkCheck)

proc runNetworkCheck*(handle: RuntimeHandle, check: NetworkCheck): bool =
  ## Probes `check.url` until it answers 200 or `check.timeoutSeconds` run
  ## out, repairing the station on the way (`localOnly`: until the frame has
  ## an address on a network). On the runtime's thread at boot
  ## (checkNetwork) or on the boot check's own (startNetworkCheckBehind).
  let frameOS {.cursor.} = frameOSOf(handle)
  let url = check.url
  let timeout = check.timeoutSeconds
  var timer = getMonoTime()
  var attempt = 1
  var diagnosticsLogged = false
  # One clock sync per check. Before 2026-09-04 every certificate failure
  # kicked timesyncd again 3 s later, nine times inside the 30 s budget, so a
  # frame with no RTC battery could never sync and booted into its hotspot.
  var clockSyncTried = false
  # A station repair that just succeeded earns one probe past the deadline:
  # the repair itself can run the clock out, and giving up on an address
  # that is seconds old would be the very failure it just fixed.
  var probeAfterRepair = false
  frameOS.network.status = NetworkStatus.connecting
  noteNetworkCheck(NetworkStatus.connecting)
  pLog("networkCheck", if check.localOnly: %*{"localOnly": true} else: %*{"url": url})
  while true:
    if check.localOnly:
      # Before the deadline is looked at: a repair may have run the clock out.
      let address = localNetworkAddress(frameOS)
      if address.len > 0:
        frameOS.network.status = NetworkStatus.connected
        # The status screen's "Internet" row: nobody asked.
        noteNetworkCheck(NetworkStatus.idle)
        pLog("networkCheck", %*{"attempt": attempt, "status": "on_network", "address": address})
        return true
    if not networkCheckProgressHook.isNil:
      let elapsedSeconds = int((getMonoTime() - timer).inSeconds)
      let progress = if attempt == 1: "Checking network…"
                     else: &"Checking network… attempt {attempt}, {elapsedSeconds} s of {int(timeout)} s"
      try:
        networkCheckProgressHook(progress)
      except CatchableError:
        discard
    if not probeAfterRepair and (getMonoTime() - timer) >= initDuration(milliseconds = int(timeout*1000)):
      frameOS.network.status = NetworkStatus.timeout
      noteNetworkCheck(NetworkStatus.timeout, &"check timed out after {int(timeout)} s")
      pLog("networkCheck", %*{"status": "timeout", "seconds": timeout})
      logNetworkDiagnostics("timeout")
      return false
    probeAfterRepair = false
    if not check.localOnly:
      try:
        let response = networkCheckGet(url)
        if response.status.startsWith("200"):
          frameOS.network.status = NetworkStatus.connected
          noteNetworkCheck(NetworkStatus.connected)
          pLog("networkCheck", %*{"attempt": attempt, "status": "success"})
          return true
        else:
          frameOS.network.status = NetworkStatus.error
          noteNetworkCheck(NetworkStatus.error, "HTTP " & response.status)
          pLog("networkCheck", %*{"attempt": attempt, "status": "failed",
              "response": response.status})
      except CatchableError as e:
        frameOS.network.status = NetworkStatus.error
        noteNetworkCheck(NetworkStatus.error, e.msg)

        # Error with SSL certificates. Most likely means the clock is wrong after a long downtime
        # (or a cold boot with no RTC battery). Sync it once and wait for the sync to land; that
        # wait is the network's proof of life, not its failure, so it does not eat the budget.
        let certificateProblem = e.msg.contains("certificate verify failed") or e.msg.contains("error:0A000086")
        if certificateProblem and not clockSyncTried:
          clockSyncTried = true
          pLog("networkCheck", %*{"attempt": attempt, "status": "error", "error": e.msg,
              "action": "syncing clock and trying again"})
          let syncStarted = getMonoTime()
          syncClock()
          timer = timer + (getMonoTime() - syncStarted)
          waitBetweenNetworkAttempts(1000)
          continue
        pLog("networkCheck", %*{"attempt": attempt, "status": "error", "error": e.msg})
        if not diagnosticsLogged:
          diagnosticsLogged = true
          logNetworkDiagnostics("first error: " & e.msg)

    # If no wifi configured (first boot?), bail and show the AP
    if attempt == 1:
      if not anyWifiConfigured(frameOS):
        frameOS.network.status = NetworkStatus.error
        noteNetworkCheck(NetworkStatus.error, "no Wi-Fi network configured")
        pLog("networkCheck", %*{"status": "wifi_not_configured"})
        return false
      else:
        frameOS.network.status = NetworkStatus.connecting
        pLog("networkCheck", %*{"status": "wifi_connecting"})

    # The supplicant backend joins once, at startup, with a 15 s association
    # budget. A check that keeps failing while the station is down is the
    # cue to try the join again - not every attempt (a supplicant mid-way
    # through associating must not be kicked), but as often as a fresh join
    # takes. NetworkManager retries on its own.
    if activeNetworkBackend() == nbSupplicant and attempt >= 2 and
        (getMonoTime() - lastStationRepair) >= initDuration(seconds = stationRepairIntervalSeconds):
      let device = supplicantWifiDevice()
      let ctx = networkContext()
      let probe = networkToolProbe()
      if not wpa.stationUp(ctx, device, probe):
        lastStationRepair = getMonoTime()
        let res = wpa.repairStation(ctx, device, probe, check.country)
        pLog("portal:networkBackend:stationRepair", %*{"attempt": attempt,
                           "device": device, "ok": res.ok, "detail": res.message})
        if res.ok:
          # Straight back to the probe: the address is seconds old.
          probeAfterRepair = true
          attempt += 1
          continue

    waitBetweenNetworkAttempts(min(attempt, 60) * 1000)
    attempt += 1
  return false

proc checkNetwork*(self: FrameOS): bool =
  # Runs at boot on the runtime's own thread (frameos.nim), before anything
  # can reload the config, so it reads the runtime's config directly.
  # A "bootOnly" hotspot needs the connectivity probe even when networkCheck
  # ("wait for network before rendering") is switched off.
  when defined(android):
    # The runtime is the app's child and already has its sockets and its
    # resolver: there is nothing to join and so nothing to probe.
    return false
  if (not self.frameConfig.network.networkCheck and self.frameConfig.network.wifiHotspot != "bootOnly") or
      self.frameConfig.network.networkCheckTimeoutSeconds <= 0:
    return false
  runNetworkCheck(runtimeHandle(self), networkCheckOf(self.frameConfig))

proc pinNetworkBackend*(frameOS: FrameOS) =
  ## The configured backend, before anything touches the radio (the frame
  ## page's scan included). On the runtime's thread.
  when defined(android):
    # Bionic has neither backend, and the app is the one that joins networks.
    return
  if frameOS.frameConfig != nil and frameOS.frameConfig.network != nil:
    setNetworkBackendOverride(frameOS.frameConfig.network.networkBackend)

proc joinSavedNetwork*(country: string) {.gcsafe.} =
  ## ensureNetworkBackendReady's slow half: applies the Wi-Fi regulatory
  ## domain and, on the supplicant backend, joins the saved network (up to a
  ## 15 s association wait and a lease). Any thread, once the backend is pinned.
  if activeNetworkBackend() != nbSupplicant:
    # NetworkManager never sets a regulatory domain; the kernel stays in the
    # world domain (no channel 12/13) unless someone says otherwise.
    wpa.applyRegulatoryDomain(networkContext(), country, networkToolProbe())
    return
  let res = wpa.ensureStation(networkContext(), supplicantWifiDevice(), networkToolProbe(), country)
  pLog("portal:networkBackend:station", %*{"ok": res.ok, "detail": res.message})
  # The repair clock starts when this join finished, not when the process did.
  lastStationRepair = getMonoTime()

proc ensureNetworkBackendReady*(frameOS: FrameOS) {.gcsafe.} =
  ## Called once at startup: pins the configured backend, logs which one won,
  ## applies the Wi-Fi regulatory domain, and - on the supplicant backend -
  ## does what NetworkManager autoconnect would have done, i.e. brings the
  ## saved network back up after a reboot.
  when defined(android):
    # Bionic has neither backend, and the app is the one that joins networks.
    return
  pinNetworkBackend(frameOS)
  joinSavedNetwork(effectiveWifiCountry(frameOS.frameConfig))

# Link watchdog (network/supplicant.nim decides, this runs it)
# ---------------------------------------------------------------------------

var linkWatchdogThread: Thread[RuntimeHandle]
var linkWatchdogStarted = false

proc quietNetworkContext(): NetworkContext {.gcsafe.} =
  ## networkContext() without a `portal:exec` line per command, for the
  ## watchdog's look at the link once a minute: thousands of lines a day
  ## would bury the rest of the log, and the log leaves the device. What the
  ## watchdog decides is logged, and its repairs use the ordinary context.
  result = networkContext()
  result.run = proc(cmd, loggedCmd: string): NetCmdResult {.gcsafe.} =
    let (output, rc) = portalRunHook(cmd)
    (output: output, rc: rc)

proc routerAnswers(router: string): bool {.gcsafe.} =
  ## One ping, no sudo. A missing `ping` (rc 127) reads as no answer, so the
  ## router is never armed and only a station that is down gets repaired.
  if not wpa.isIpv4Literal(router):
    return false
  portalRunHook("ping -c 1 -W 2 " & router & " >/dev/null 2>&1")[1] == 0

proc observeLink(frameOS: FrameOS, ctx: NetworkContext, device: string,
                 probe: NetworkToolProbe): wpa.LinkObservation {.gcsafe.} =
  if frameOS.network.hotspotStatus in {HotspotStatus.enabled, HotspotStatus.starting, HotspotStatus.stopping}:
    return wpa.LinkObservation(hotspot: true)
  result.router = wpa.stationRouter(ctx, device)
  result.routerAnswered = routerAnswers(result.router)
  # An answer is proof the station is up; only a miss pays for wpa_cli.
  result.stationUp = result.routerAnswered or wpa.stationUp(ctx, device, probe)
  if not result.stationUp:
    result.noWifiConfig = not wpa.anyWifiConfigured(ctx, device)

proc isWirelessInterface(device: string): bool {.gcsafe.} =
  if not validInterfaceName(device):
    return false
  let path = "/sys/class/net/" & device
  dirExists(path / "wireless") or symlinkExists(path / "phy80211") or dirExists(path / "phy80211")

proc observeNmLink(frameOS: FrameOS, ctx: NetworkContext): tuple[device: string, seen: wpa.LinkObservation] {.gcsafe.} =
  ## Under NetworkManager, from the routing table alone: no nmcli, no sudo
  ## and no door once a minute. Its default route goes when the link does, so
  ## one that is there is a station NetworkManager takes for up.
  result.seen.rejoins = true
  if frameOS.network.hotspotStatus in {HotspotStatus.enabled, HotspotStatus.starting, HotspotStatus.stopping}:
    result.seen.hotspot = true
    return
  let (output, _) = ctx.run("ip -4 route show default 2>/dev/null || true", "")
  let (device, router) = wpa.wirelessDefaultRoute(output, isWirelessInterface)
  result.device = device
  result.seen.router = router
  result.seen.stationUp = router.len > 0
  result.seen.routerAnswered = routerAnswers(router)

proc nmReconnect*(device: string): wpa.SupplicantOpResult {.gcsafe.} =
  ## Associate and ask for a lease again, on the connection that is up.
  ## `connection up` and never `device disconnect`, which keeps NetworkManager
  ## from connecting by itself until somebody does. A join slower than
  ## `--wait` goes on without us, and the next checks see how it went.
  if not validInterfaceName(device):
    return wpa.SupplicantOpResult(ok: false, message: "no Wi-Fi interface")
  var output: string
  var rc: int
  if privilegedDoorAvailable():
    (output, rc) = door(pvNmReconnect, %*{"device": device})
  else:
    let (shown, _) = run("sudo -n nmcli -t -f GENERAL.CON-UUID device show " & shQuote(device) & " 2>/dev/null || true")
    let uuid = parseNmConnectionUuid(shown)
    if uuid.len == 0:
      return wpa.SupplicantOpResult(ok: false, message: "no connection is up on " & device)
    (output, rc) = run("sudo -n nmcli --wait 15 connection up uuid " & uuid & " ifname " & shQuote(device))
  wpa.SupplicantOpResult(ok: rc == 0, message: output.strip())

proc linkWatchdogLoop(handle: RuntimeHandle) {.thread.} =
  ## Its own thread for the life of the runtime. It gets the FrameOS as a
  ## raw handle (see RuntimeHandle) and reads one enum through it; the
  ## country comes from a fresh frame.json read at repair time, so a country
  ## changed since boot is the one a restart applies.
  let frameOS {.cursor.} = frameOSOf(handle)
  let started = getMonoTime()
  let supplicant = activeNetworkBackend() == nbSupplicant
  var state = wpa.LinkWatchdog()
  while true:
    let probe = networkToolProbe()
    var device: string
    var seen: wpa.LinkObservation
    if supplicant:
      device = supplicantWifiDevice()
      seen = observeLink(frameOS, quietNetworkContext(), device, probe)
    else:
      (device, seen) = observeNmLink(frameOS, quietNetworkContext())
    let now = float((getMonoTime() - started).inMilliseconds) / 1000.0
    case wpa.linkWatchdogStep(state, seen, now)
    of wpa.lwaNone:
      discard
    of wpa.lwaArmed:
      pLog("portal:linkWatchdog:armed", %*{"device": device, "router": seen.router})
    of wpa.lwaLost:
      pLog("portal:linkWatchdog:lost", %*{"device": device, "router": seen.router,
                                          "stationUp": seen.stationUp})
    of wpa.lwaRecovered:
      pLog("portal:linkWatchdog:recovered", %*{"device": device, "router": seen.router})
    of wpa.lwaRepair:
      var res: wpa.SupplicantOpResult
      if supplicant:
        var country = ""
        # A parse of frame.json this thread owns, never the runtime's config.
        {.gcsafe.}:
          country = effectiveWifiCountry(requestConfig(nil))
        let ctx = networkContext()
        # Up but cut off needs a fresh join; down gets repairStation, which
        # asks for a lease first when the association is still there.
        res = if seen.stationUp: wpa.restartStation(ctx, device, probe, country)
              else: wpa.repairStation(ctx, device, probe, country)
      else:
        res = nmReconnect(device)
      let failedChecks = state.failures
      wpa.noteLinkRepair(state, now)
      pLog("portal:linkWatchdog:repair", %*{
        "device": device, "router": seen.router, "stationUp": seen.stationUp,
        "failedChecks": failedChecks, "ok": res.ok, "detail": res.message,
        "repairs": state.repairs, "nextRepairInSeconds": int(state.nextRepairAt - now)})
      if res.ok:
        requestEnrollmentNudge()
    portalSleepHook(wpa.linkWatchdogIntervalMs)

proc startLinkWatchdog*(frameOS: FrameOS) =
  ## Once, after the boot network check: its first look then finds the
  ## router the check just reached, and a link that dies a minute later is
  ## a miss against a router that answered.
  when defined(android):
    # No supplicant to repair, and the link is the app's.
    return
  if linkWatchdogStarted:
    return
  # (No network tool at all is taken for NetworkManager: nothing to repair with.)
  if activeNetworkBackend() != nbSupplicant and not networkToolProbe().hasNmcli:
    return
  linkWatchdogStarted = true
  pLog("portal:linkWatchdog:start", %*{"backend": $activeNetworkBackend(),
                                        "intervalSeconds": wpa.linkWatchdogIntervalMs div 1000,
                                        "failuresBeforeRepair": wpa.linkWatchdogFailuresBeforeRepair})
  createThread(linkWatchdogThread, linkWatchdogLoop, runtimeHandle(frameOS))

# The boot's check beside the scene (a touch screen, boot_network.nim)
# ---------------------------------------------------------------------------

type BootCheckBehind = object
  handle: RuntimeHandle
  check: NetworkCheck
  hotspot: bool

var bootCheckThread: Thread[BootCheckBehind]

proc bootCheckBehindLoop(args: BootCheckBehind) {.thread.} =
  ## What frameos.nim's boot does before its first render, done after it: the
  ## supplicant's join, the check, the hotspot when it fails, the watchdog.
  {.cast(gcsafe).}:
    let frameOS {.cursor.} = frameOSOf(args.handle)
    joinSavedNetwork(args.check.country)
    if args.check.timeoutSeconds > 0 and runNetworkCheck(args.handle, args.check):
      # The scene drew before the network: once more with it.
      sendEvent("render", newJObject(), eoSystem)
    elif keepsNetworkWithoutInternet(frameOS):
      # No internet, but a network a scene may well live on.
      sendEvent("render", newJObject(), eoSystem)
    elif args.hotspot:
      startAp(frameOS, portalRequestConfig(frameOS))
    startLinkWatchdog(frameOS)

proc startNetworkCheckBehind*(frameOS: FrameOS, hotspot: bool) =
  ## The boot's network check on a thread of its own, the scene already up.
  ## On the runtime's thread: the backend is pinned and the check's values
  ## read here.
  pinNetworkBackend(frameOS)
  pLog("networkCheck", %*{"status": "behind", "hotspot": hotspot})
  createThread(bootCheckThread, bootCheckBehindLoop,
               BootCheckBehind(handle: runtimeHandle(frameOS), check: networkCheckOf(frameOS.frameConfig),
                               hotspot: hotspot))

proc setPortalHooksForTest*(
  runHook: PortalRunHook = nil,
  nmcliConnectHook: PortalNmcliConnectHook = nil,
  sleepHook: PortalSleepHook = nil,
  autoTimeoutEnabledHook: PortalAutoTimeoutEnabledHook = nil,
  writeFileHook: PortalWriteFileHook = nil,
  readFileHook: PortalReadFileHook = nil,
  pathExistsHook: PortalPathExistsHook = nil
) =
  if runHook != nil: portalRunHook = runHook
  if nmcliConnectHook != nil: portalNmcliConnectHook = nmcliConnectHook
  if sleepHook != nil: portalSleepHook = sleepHook
  if autoTimeoutEnabledHook != nil: portalAutoTimeoutEnabledHook = autoTimeoutEnabledHook
  if writeFileHook != nil: portalWriteFileHook = writeFileHook
  if readFileHook != nil: portalReadFileHook = readFileHook
  if pathExistsHook != nil: portalPathExistsHook = pathExistsHook

proc resetPortalHooksForTest*() =
  portalRunHook = defaultPortalRunHook
  networkCheckProgressHook = nil
  networkCheckTickHook = nil
  portalNmcliConnectHook = defaultPortalNmcliConnectHook
  portalSleepHook = proc(ms: int) {.gcsafe, nimcall.} = sleep(ms)
  portalAutoTimeoutEnabledHook = proc(): bool {.gcsafe, nimcall.} = true
  portalWriteFileHook = defaultPortalWriteFileHook
  portalReadFileHook = defaultPortalReadFileHook
  portalPathExistsHook = defaultPortalPathExistsHook
  portalSyncClockHook = nil
  resetNetworkBackendForTest()

proc htmlEscape(input: string): string =
  result = input.replace("&", "&amp;")
    .replace("<", "&lt;")
    .replace(">", "&gt;")
    .replace("\"", "&quot;")
    .replace("'", "&apos;")

const styleBlock* = """
<style>
body{font-family:system-ui,-apple-system,"Segoe UI",Helvetica,Arial,sans-serif;margin:0;min-height:100vh;display:flex;align-items:center;justify-content:center;background-color:#111827;color:#f9fafb}
.card{background:color-mix(in oklch,#1f2937 70%,oklch(27.8% 0.033 256.848) 30%);padding:2rem 2.5rem;border-radius:.5rem;width:100%;max-width:36rem;box-shadow:0 2px 6px rgba(0,0,0,.35)}
h1{margin:0 0 1rem;font-size:1.5rem;font-weight:600;line-height:1.2}
p,li{font-size:.875rem;color:#d1d5db;margin:0 0 1rem}
label{display:block;font-weight:500;font-size:.875rem;margin-bottom:.25rem}
input:not([type=checkbox]),select{box-sizing:border-box;width:100%;padding:.5rem .75rem;font-size:.875rem;color:#f9fafb;background-color:#111827;border:1px solid #374151;border-radius:.375rem;margin-bottom:1rem;margin-top:.5rem;}
input[type=checkbox]{width:auto;margin:0 .5rem 0 0}
input:focus,select:focus{outline:none;border-color:#4a4b8c;box-shadow:0 0 0 1px #4a4b8c}
a{text-decoration:none;color:#8283bf;} a:hover{text-decoration:underline;}
button{display:block;width:100%;padding:.5rem;font-size:.875rem;font-weight:500;color:#fff;background-color:#4a4b8c;border:none;border-radius:.375rem;cursor:pointer;text-align:center}
button:hover{background-color:#484984}
button:focus{outline:none;box-shadow:0 0 0 1px #484984}
details{border-top:1px solid #374151;padding-top:1rem;margin-top:1rem}
details:first-of-type{border-top:0;margin-top:0;padding-top:0}
summary{font-size:.875rem;font-weight:600;cursor:pointer;margin-bottom:1rem}
.row{display:grid;grid-template-columns:1fr 1fr;gap:.75rem}
.inline{display:flex;align-items:center;margin:.5rem 0 1rem}
.muted{font-size:.8125rem;color:#9ca3af;margin-top:-.5rem}
.secondary{width:auto;display:inline-block;background:#374151;padding:.5rem .75rem;margin-top:.5rem}
.reveal{margin:-.5rem 0 1rem}
.after-field{margin-top:-.5rem}
.muted.after-button{margin-top:.75rem}
.secondary:hover{background:#4b5563}
.steps{margin:.5rem 0 1rem;padding-left:1.25rem}
.hidden{display:none}
select{appearance:none;background-image:url("data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg' viewBox='0 0 20 20'%3E%3Cpath fill='%23d1d5db' d='M5.23 7.21a.75.75 0 0 1 1.06 0L10 10.92l3.71-3.71a.75.75 0 1 1 1.06 1.06l-4.24 4.24a.75.75 0 0 1-1.06 0L5.23 8.27a.75.75 0 0 1 0-1.06z'/%3E%3C/svg%3E");background-repeat:no-repeat;background-position:right .75rem center;background-size:1rem}
</style>"""

proc layout*(inner: string): string =
  fmt"""<!doctype html><html lang="en"><head><meta name="viewport" content="width=device-width, initial-scale=1" />
<meta charset="utf-8"><title>FrameOS Setup</title>{styleBlock}</head>
<body><div class="card">{inner}</div></body></html>"""

proc setupHtml*(frameOS: FrameOS): string =
  ## The setup form. Reads a private config (portalRequestConfig), never
  ## the runtime's.
  let frameConfig = portalRequestConfig(frameOS)
  let deviceConfig = deviceConfigOf(frameConfig)
  let adminAuth = if frameConfig.frameAdminAuth == nil: %*{} else: frameConfig.frameAdminAuth
  let adminUser = adminAuth{"user"}.getStr("admin")
  let hasAdminPass = adminAuth{"pass"}.getStr("").len > 0
  let adminChecked = if adminUiPreselected(frameConfig): " checked" else: ""
  let adminPassExistingAttr = if hasAdminPass: "1" else: "0"
  let adminPassPlaceholder =
    if hasAdminPass:
      "Leave blank to keep current password"
    else:
      "Required when admin UI is enabled"
  let options = setupDisplayOptions(frameConfig)

  var currentDevice = frameConfig.device
  var currentOption = SetupDisplayOption()
  var foundCurrent = false
  for option in options:
    if option.value == currentDevice:
      currentOption = option
      foundCurrent = true
      break
  if not foundCurrent and options.len > 0:
    currentDevice = options[0].value
    currentOption = options[0]

  var optionsHtml = ""
  for option in options:
    let selected = if option.value == currentDevice: " selected" else: ""
    optionsHtml &= fmt"""<option value="{htmlEscape(option.value)}"{selected}>{htmlEscape(option.label)}</option>"""

  let displayWidth = if frameConfig.width > 0: frameConfig.width elif currentOption.width > 0: currentOption.width else: 800
  let displayHeight = if frameConfig.height > 0: frameConfig.height elif currentOption.height > 0: currentOption.height else: 480
  let framePort = if frameConfig.framePort > 0: frameConfig.framePort else: 8787
  let serverHost = frameConfig.serverHost
  let serverPort = if frameConfig.serverPort > 0: frameConfig.serverPort else: 8989
  let serverScheme = normalizeServerScheme(frameConfig.serverScheme, serverPort)
  let serverHttpSelected = if serverScheme == "https": "" else: " selected"
  let serverHttpsSelected = if serverScheme == "https": " selected" else: ""

  let pending = pendingCloudEnrollment()
  let hasPendingClaim = pending != nil
  let controlMode = defaultControlMode(frameConfig)
  let cloudUrl =
    if hasPendingClaim: pending{"provider_url"}.getStr(DEFAULT_CLOUD_PROVIDER_URL)
    else: DEFAULT_CLOUD_PROVIDER_URL
  let cloudSelected = if controlMode == "cloud": " selected" else: ""
  let backendSelected = if controlMode == "backend": " selected" else: ""
  let noneSelected = if controlMode == "none": " selected" else: ""
  let cloudFieldsClass = if controlMode == "cloud": "" else: " class=\"hidden\""
  let backendFieldsClass = if controlMode == "backend": "" else: " class=\"hidden\""
  let serverDetailsOpen = if controlMode == "cloud": " open" else: ""
  let claimPending = if hasPendingClaim: "1" else: "0"
  let claimPlaceholder =
    if hasPendingClaim: "Already provisioned - leave blank to keep"
    else: "FRCT_..."
  let pendingNote =
    if hasPendingClaim:
      "<p class=\"muted\">A claim code is already on this frame; it enrolls with the cloud below once online.</p>"
    else:
      ""
  let partialChecked = if deviceConfig.partial: " checked" else: ""
  let partialArea = if deviceConfig.partialMaxAreaPercent > 0: deviceConfig.partialMaxAreaPercent else: currentOption.partialMaxAreaPercent
  let partialRefreshes =
    if deviceConfig.partialMaxRefreshesBeforeFull > 0:
      deviceConfig.partialMaxRefreshesBeforeFull
    else:
      currentOption.partialMaxRefreshesBeforeFull

  # The post-setup URL's pieces around the hostname, so the hint below the
  # field is a real link that follows what is typed.
  let linkScheme = if frameConfig.httpsProxy != nil and frameConfig.httpsProxy.enable: "https" else: "http"
  let linkPort =
    if linkScheme == "https":
      (if frameConfig.httpsProxy != nil and frameConfig.httpsProxy.port > 0: frameConfig.httpsProxy.port else: 443)
    else: framePort
  let hostnameLinkPrefix = linkScheme & "://"
  let hostnameLinkSuffix = ".local" &
    (if (linkScheme == "http" and linkPort == 80) or (linkScheme == "https" and linkPort == 443): "" else: ":" & $linkPort) & "/"
  let currentTimeZone = if frameConfig.timeZone.strip().len > 0: frameConfig.timeZone.strip() else: "UTC"
  let body = fmt"""
<h1>Set up your Frame</h1>
<p>If the connection fails, reconnect to this access point and try again.</p>
<p id="err" style="color:#f87171">{htmlEscape(getLastError())}</p>
<form method="post" action="/setup">
  <details open>
    <summary>Wi-Fi</summary>
    <label><a href='#' onclick='updateNetworks();return false;' style='float:right'>Reload</a>Wi-Fi SSID
      <select id="ssid" name="ssid" required>
        <option disabled selected>Loading...</option>
      </select>
    </label>
    <label>Password<input id="wifi-password" type="password" name="password" autocomplete="off"></label>
    <label class="inline reveal"><input type="checkbox" data-reveal="wifi-password">Show password</label>
  </details>

  <details open>
    <summary>Frame</summary>
    <label>Hostname
      <input id="hostname" type="text" name="hostname"
             value="{htmlEscape(setupHostnameValue(frameConfig))}" required>
    </label>
    <button class="secondary after-field" type="button" id="random-hostname">Randomize</button>
    <p class="muted after-button">After reconnecting, open <a id="hostname-link" href="{htmlEscape(hostnameLinkPrefix)}{htmlEscape(setupHostnameValue(frameConfig))}{htmlEscape(hostnameLinkSuffix)}">{htmlEscape(hostnameLinkPrefix)}{htmlEscape(setupHostnameValue(frameConfig))}{htmlEscape(hostnameLinkSuffix)}</a>.</p>
    <label>Time zone
      <select id="timezone" name="timeZone" data-current="{htmlEscape(currentTimeZone)}">
        <option value="{htmlEscape(currentTimeZone)}" selected>{htmlEscape(currentTimeZone)}</option>
      </select>
    </label>
    <p class="muted">Clocks and schedules on the frame follow this zone.</p>
  </details>

  <details open>
    <summary>Display</summary>
    <label>Driver
      <select id="device" name="device" required>
        {optionsHtml}
      </select>
    </label>
    <ul class="steps" id="driver-steps"></ul>
    <label class="inline"><input type="checkbox" name="runDriverSetup" value="1" checked>Run display setup before connecting</label>
    <div class="row">
      <label>Width
        <input id="width" type="number" min="1" name="width" value="{displayWidth}">
      </label>
      <label>Height
        <input id="height" type="number" min="1" name="height" value="{displayHeight}">
      </label>
    </div>
    <div id="partial-fields" class="hidden">
      <label class="inline"><input type="checkbox" name="partial" value="1"{partialChecked}>Partial refresh</label>
      <div class="row">
        <label>Max area %
          <input id="partial-area" type="number" min="0" max="100" step="0.1"
                 name="partialMaxAreaPercent" value="{partialArea}">
        </label>
        <label>Max partials
          <input id="partial-refreshes" type="number" min="0"
                 name="partialMaxRefreshesBeforeFull" value="{partialRefreshes}">
        </label>
      </div>
    </div>
    <div id="vcom-field" class="hidden">
      <label>VCOM
        <input type="number" step="0.01" name="vcom" value="{deviceConfig.vcom}">
      </label>
    </div>
    <div id="http-upload-field" class="hidden">
      <label>Upload URL
        <input type="url" name="httpUploadUrl"
               placeholder="http://example.local/frame.png"
               value="{htmlEscape(deviceConfig.httpUploadUrl)}">
      </label>
    </div>
  </details>

  <details open>
    <summary>Admin access</summary>
    <label class="inline"><input id="admin-enabled" type="checkbox" name="adminEnabled" value="1"{adminChecked}>Enable admin UI</label>
    <label>Admin User
      <input id="admin-user" type="text" name="adminUser" value="{htmlEscape(adminUser)}">
    </label>
    <label>Admin Password
      <input id="admin-pass" type="password" name="adminPass"
             data-existing="{adminPassExistingAttr}"
             placeholder="{htmlEscape(adminPassPlaceholder)}">
    </label>
    <label class="inline reveal"><input type="checkbox" data-reveal="admin-pass">Show password</label>
  </details>

  <details{serverDetailsOpen}>
    <summary>Manage this frame</summary>
    <label>Manage via
      <select id="control-mode" name="controlMode">
        <option value="cloud"{cloudSelected}>FrameOS Cloud</option>
        <option value="backend"{backendSelected}>Self-hosted backend</option>
        <option value="none"{noneSelected}>Nothing (standalone)</option>
      </select>
    </label>
    <div id="cloud-fields"{cloudFieldsClass}>
      {pendingNote}
      <label>Cloud URL
        <input type="text" name="cloudUrl" value="{htmlEscape(cloudUrl)}">
      </label>
      <label>Claim code
        <input id="claim-token" type="text" name="claimToken" autocomplete="off"
               data-pending="{claimPending}"
               placeholder="{htmlEscape(claimPlaceholder)}">
      </label>
      <p class="muted">Claim codes come from "Add frame" in your cloud account.
        Leave this empty to show a link code on the display instead: claim the
        frame by scanning it once the frame is online.</p>
    </div>
    <div id="backend-fields"{backendFieldsClass}>
      <label>Server Host
        <input id="server-host" type="text" name="serverHost"
              placeholder="my.frameos.server"
              value="{htmlEscape(serverHost)}">
      </label>

      <label>Server Port
        <input type="number" min="1" max="65535"
              name="serverPort"
              value="{serverPort}">
      </label>

      <label>Server Scheme
        <select name="serverScheme">
          <option value="http"{serverHttpSelected}>http (plain)</option>
          <option value="https"{serverHttpsSelected}>https (TLS)</option>
        </select>
      </label>
    </div>
  </details>

  <button type="submit" style="margin-top:1rem">Save &amp; Connect</button>
</form>
"""
  let script = """
<script>
const displayMeta = __DISPLAY_META__;
const sel = document.getElementById('ssid');
const deviceSel = document.getElementById('device');
const widthInput = document.getElementById('width');
const heightInput = document.getElementById('height');
const partialFields = document.getElementById('partial-fields');
const partialArea = document.getElementById('partial-area');
const partialRefreshes = document.getElementById('partial-refreshes');
const vcomField = document.getElementById('vcom-field');
const uploadField = document.getElementById('http-upload-field');
const stepsEl = document.getElementById('driver-steps');
const adminEnabled = document.getElementById('admin-enabled');
const adminUser = document.getElementById('admin-user');
const adminPass = document.getElementById('admin-pass');
const controlModeSel = document.getElementById('control-mode');
const cloudFields = document.getElementById('cloud-fields');
const backendFields = document.getElementById('backend-fields');
const serverHostInput = document.getElementById('server-host');
const claimTokenInput = document.getElementById('claim-token');

function updateControlUi() {
  const mode = controlModeSel.value;
  cloudFields.classList.toggle('hidden', mode !== 'cloud');
  backendFields.classList.toggle('hidden', mode !== 'backend');
  serverHostInput.required = mode === 'backend';
  // Optional either way: with no claim code, saving queues a link code that
  // the frame shows on its own display once online.
  claimTokenInput.required = false;
}

function currentDeviceMeta() {
  return displayMeta[deviceSel.value] || {};
}

function updateDriverUi(applyDefaults = false) {
  const meta = currentDeviceMeta();
  if (applyDefaults) {
    if (meta.width > 0) widthInput.value = meta.width;
    if (meta.height > 0) heightInput.value = meta.height;
  }
  stepsEl.innerHTML = '';
  (meta.steps || []).forEach(step => {
    const item = document.createElement('li');
    item.textContent = step;
    stepsEl.appendChild(item);
  });
  partialFields.classList.toggle('hidden', !meta.partialSupported);
  if (meta.partialSupported) {
    if (!partialArea.value || Number(partialArea.value) <= 0) partialArea.value = meta.partialMaxAreaPercent || 0;
    if (!partialRefreshes.value || Number(partialRefreshes.value) <= 0) partialRefreshes.value = meta.partialMaxRefreshesBeforeFull || 0;
  }
  vcomField.classList.toggle('hidden', !meta.vcomRequired);
  uploadField.classList.toggle('hidden', !meta.httpUploadUrlRequired);
}

function updateAdminUi() {
  const enabled = adminEnabled.checked;
  adminUser.required = enabled;
  adminPass.required = enabled && adminPass.dataset.existing !== '1';
}

function randomHostname() {
  const bytes = new Uint8Array(3);
  if (window.crypto && window.crypto.getRandomValues) {
    window.crypto.getRandomValues(bytes);
  } else {
    for (let i = 0; i < bytes.length; i++) bytes[i] = Math.floor(Math.random() * 256);
  }
  document.getElementById('hostname').value = 'frame-' + Array.from(bytes, b => b.toString(16).padStart(2, '0')).join('');
}

function setOptions(list, current) {
  sel.innerHTML = '';
  list.forEach(s => {
    const o = document.createElement('option');
    o.value = s;
    o.textContent = s;
    sel.appendChild(o);
  });
  if (current && list.includes(current)) sel.value = current;
}

function loadCached() {
  try {
    const cached = JSON.parse(localStorage.getItem('wifiSsids') || '[]');
    if (Array.isArray(cached) && cached.length) {
      setOptions(cached);
    }
  } catch (e) {
    console.error(e);
  }
}

function updateNetworks() {
  fetch('/wifi')
    .then(r => r.json())
    .then(d => {
      const unique = [...new Set(d.networks.filter(n => n.trim()))]
        .sort((a, b) => a.localeCompare(b, undefined, { sensitivity: 'base' }));
      localStorage.setItem('wifiSsids', JSON.stringify(unique));
      const current = sel ? sel.value : null;
      setOptions(unique, current);
    })
    .catch(console.error);
}

loadCached();
updateNetworks();
setInterval(updateNetworks, 10000);
setTimeout(updateNetworks, 1000);
setTimeout(updateNetworks, 4000);
deviceSel.addEventListener('change', () => updateDriverUi(true));
adminEnabled.addEventListener('change', updateAdminUi);
controlModeSel.addEventListener('change', updateControlUi);
document.getElementById('random-hostname').addEventListener('click', randomHostname);
const hostnameLink = document.getElementById('hostname-link');
const hostnameLinkPrefix = __HOSTNAME_LINK_PREFIX__;
const hostnameLinkSuffix = __HOSTNAME_LINK_SUFFIX__;
function updateHostnameLink() {
  const base = (document.getElementById('hostname').value || '').trim().toLowerCase()
    .replace(/[^a-z0-9-]+/g, '-').replace(/^-+|-+$/g, '') || 'frame';
  const url = hostnameLinkPrefix + base + hostnameLinkSuffix;
  hostnameLink.href = url;
  hostnameLink.textContent = url;
}
document.getElementById('hostname').addEventListener('input', updateHostnameLink);
document.getElementById('random-hostname').addEventListener('click', updateHostnameLink);
updateHostnameLink();
// Time zones: the browser knows the IANA list and its own zone; a frame that
// still says UTC is almost certainly one nobody has set yet, so the phone's
// zone is offered as the default there.
(function () {
  const select = document.getElementById('timezone');
  const current = select.dataset.current || 'UTC';
  let zones = [];
  try { zones = Intl.supportedValuesOf('timeZone'); } catch (e) { zones = []; }
  let guess = '';
  try { guess = Intl.DateTimeFormat().resolvedOptions().timeZone || ''; } catch (e) { guess = ''; }
  const chosen = (current === 'UTC' || current === 'Etc/UTC') && guess ? guess : current;
  const all = new Set(zones);
  all.add('UTC');
  if (current) all.add(current);
  if (guess) all.add(guess);
  select.innerHTML = '';
  Array.from(all).sort().forEach(zone => {
    const o = document.createElement('option');
    o.value = zone;
    o.textContent = zone;
    if (zone === chosen) o.selected = true;
    select.appendChild(o);
  });
})();
document.querySelectorAll('input[data-reveal]').forEach(box => {
  box.addEventListener('change', () => {
    const field = document.getElementById(box.dataset.reveal);
    if (field) field.type = box.checked ? 'text' : 'password';
  });
});
updateDriverUi(false);
updateAdminUi();
updateControlUi();
</script>"""
    .replace("__DISPLAY_META__", $displayOptionsJson(options))
    .replace("__HOSTNAME_LINK_PREFIX__", $(%hostnameLinkPrefix))
    .replace("__HOSTNAME_LINK_SUFFIX__", $(%hostnameLinkSuffix))
  layout(body & script)

proc postSetupFrameUrl*(frameConfig: FrameConfig): string =
  let scheme = if frameConfig.httpsProxy != nil and frameConfig.httpsProxy.enable: "https" else: "http"
  let host = if frameConfig.frameHost.strip().len > 0: frameConfig.frameHost.strip() else: "frame.local"
  var port =
    if scheme == "https":
      if frameConfig.httpsProxy != nil and frameConfig.httpsProxy.port > 0: frameConfig.httpsProxy.port else: 443
    else:
      if frameConfig.framePort > 0: frameConfig.framePort else: 8787
  let portSuffix =
    if (scheme == "http" and port == 80) or (scheme == "https" and port == 443): "" else: ":" & $port
  result = scheme & "://" & host & portSuffix & "/"

proc postSetupFrameUrl*(frameOS: FrameOS): string =
  ## Read off this thread's own parse (portalRequestConfig): the status and
  ## confirm pages run on a mummy worker.
  postSetupFrameUrl(portalRequestConfig(frameOS))

proc plainHttpFrameUrl(frameConfig: FrameConfig): string =
  ## The http:// twin of postSetupFrameUrl for a frame whose public URL is
  ## https: a browser will not fetch a self-signed https origin from the
  ## "Saved!" page, while the plain port still answers /setup/status.
  let host = if frameConfig.frameHost.strip().len > 0: frameConfig.frameHost.strip() else: "frame.local"
  let port = if frameConfig.framePort > 0: frameConfig.framePort else: 8787
  result = "http://" & host & (if port == 80: "" else: ":" & $port) & "/"

proc isSetupHotspotOrigin*(origin: string): bool =
  ## The one cross-origin reader /setup/status admits: the "Saved!" page
  ## served from the hotspot address (http://10.42.0.1[:port]).
  let hotspotIp = nmHotspotAddress.split('/')[0]
  let lower = origin.strip().toLowerAscii()
  lower == "http://" & hotspotIp or lower.startsWith("http://" & hotspotIp & ":")

proc setupStatusJson*(frameOS: FrameOS, includeError = true): JsonNode =
  ## What the "Saved!" page polls, from both the hotspot origin and the
  ## frame's LAN address. `error` (the last setup failure: it can name the
  ## home SSID, driver-setup output, filesystem paths) is included only while
  ## the hotspot is up — the window in which the page that needs it exists.
  let check = lastNetworkCheck()
  result = %*{
    "hotspot": isHotspotActive(frameOS),
    "network": $frameOS.network.status,
    # What the page waits for. Not checked, being on the network is enough.
    "internet": check.status == NetworkStatus.connected or
      (check.status == NetworkStatus.idle and frameOS.network.status == NetworkStatus.connected),
    "frameUrl": postSetupFrameUrl(frameOS),
  }
  let lastError = getLastError()
  if includeError:
    result["error"] = %lastError
  else:
    result["error"] = %(if lastError.len > 0: "setup reported an error; see the frame log" else: "")

proc confirmHtml*(frameOS: FrameOS, ssid = ""): string =
  let frameConfig = portalRequestConfig(frameOS)
  let frameUrl = postSetupFrameUrl(frameConfig)
  let adminUrl = frameUrl & "admin"
  let hotspotSsid = if frameConfig.network != nil: frameConfig.network.wifiHotspotSsid else: ""
  var probeUrls = @[frameUrl & "setup/status"]
  if frameUrl.startsWith("https://"):
    probeUrls.add plainHttpFrameUrl(frameConfig) & "setup/status"
  let cloudNote =
    if pendingCloudEnrollment() != nil:
      "<p>A cloud claim code is queued: once online, the frame enrolls itself " &
      "and appears in your FrameOS Cloud account, usually within a minute.</p>\n"
    else:
      ""
  let joining =
    if ssid.strip().len > 0: "joining “" & htmlEscape(ssid.strip()) & "”"
    else: "joining Wi-Fi"
  layout(
    "<h1>Saved!</h1>\n" &
    "<p id=\"progress\">The frame is " & joining & ". Reconnect this device to the same network — " &
      "this page follows the frame over as soon as it can reach it at <a href=\"" &
      htmlEscape(frameUrl) & "\">" & htmlEscape(frameUrl) & "</a>.</p>\n" &
    # A captive-portal sheet is a restricted browser that may not run this
    # page's timers, and it closes once the hotspot is gone: the link above
    # is the way over, and it has to read right without the script.
    "<noscript><p>Once this device is back on your network, open <a href=\"" & htmlEscape(frameUrl) & "\">" &
      htmlEscape(frameUrl) & "</a>.</p></noscript>\n" &
    "<p id=\"setup-error\" class=\"hidden\" style=\"color:#f87171\"></p>\n" &
    cloudNote &
    "<p>If you enabled the admin UI, open <a href=\"" & htmlEscape(adminUrl) & "\">" & htmlEscape(adminUrl) & "</a>.</p>\n" &
    "<p>If you left display setup enabled, the frame applies driver setup after joining Wi-Fi. If setup requires a reboot, the frame restarts automatically.</p>\n" &
    """
<h2>Troubleshooting</h2>
<ul>
  <li>Wait about 60 seconds - your device can stay stuck on the setup network for a short time.</li>
  <li>If the "<span id="hotspot-ssid"></span>" access-point reappears, the Wi-Fi credentials were likely wrong.</li>
  <li>Reconnect to the access-point and run the setup again, double-checking SSID and password.</li>
</ul><script>
// Two polls, every few seconds, until one of them settles it:
//  - the frame's LAN address (frameUrl + setup/status). While this device is
//    still on the hotspot it either fails or answers with the hotspot's own
//    "connecting" state; once the device is back on the home network and the
//    frame has passed its connectivity check, it answers `internet: true`
//    and we move over. Cross-origin, so that route sends
//    Access-Control-Allow-Origin: *.
//  - this origin (the hotspot). If the frame gives up and brings the hotspot
//    back, the device tends to rejoin it by itself; the error the frame
//    remembered is shown here with a link back to the form.
const frameUrl = __FRAME_URL__;
const probeUrls = __PROBE_URLS__;
document.getElementById('hotspot-ssid').textContent = __HOTSPOT_SSID__;
let moved = false;
function fetchJson(url) {
  return window.fetch(url, { cache: 'no-store', mode: 'cors', credentials: 'omit' }).then(r => r.json());
}
function probeFrame() {
  probeUrls.forEach(url => {
    fetchJson(url).then(d => {
      if (moved || d.hotspot || !d.internet) return;
      moved = true;
      document.getElementById('progress').textContent = 'The frame is online. Opening ' + frameUrl + ' …';
      window.location.href = frameUrl;
    }).catch(() => {});
  });
}
function probeHotspot() {
  fetchJson('/setup/status').then(d => {
    const el = document.getElementById('setup-error');
    if (d.hotspot && d.error) {
      el.innerHTML = '';
      el.appendChild(document.createTextNode(d.error + ' '));
      const a = document.createElement('a');
      a.href = '/';
      a.textContent = 'Try again';
      el.appendChild(a);
      el.classList.remove('hidden');
    }
  }).catch(() => {});
}
window.setInterval(() => { probeFrame(); probeHotspot(); }, 5000);
window.setTimeout(probeFrame, 1500);
</script>"""
      .replace("__FRAME_URL__", $(%frameUrl))
      .replace("__PROBE_URLS__", $(%probeUrls))
      .replace("__HOTSPOT_SSID__", $(%hotspotSsid)))
